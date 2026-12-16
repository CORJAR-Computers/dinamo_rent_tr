//! repositories/sync_web.rs — Puente Web/ERP (Fase B del plan de integración)
//!
//! - `WEB_RESERVA_PAGO`: token de garantía de PlacetoPay por reserva web, más
//!   el ID de la reserva local creada al importarla (idempotencia: si el
//!   evento se repite, solo se refresca el pago).
//! - `WEB_SYNC_CURSOR`: fila única (ID = 1) con la última revisión aplicada del
//!   feed `/api/sync/events`; el poller de 30 s reanuda desde ahí.
//!
//! `TOKEN_VALID_UNTIL` se persiste como texto ISO-8601 (lo que envía la web):
//! sin conversiones de zona horaria, el mostrador lo muestra o lo reenvía tal
//! cual a `/api/payments/collect`.

use rsfbclient::{Execute, Queryable};
use serde::{Deserialize, Serialize};

use crate::core::error::AppError;
use crate::core::PooledConnection;

/// Token de pago de una reserva web (serializable al frontend, camelCase).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PagoWeb {
    /// ID de la reserva en la web (cuid de PostgreSQL).
    pub id_web: String,
    /// Código legible de la reserva en la web (p. ej. DIN-2026-0001).
    pub codigo: String,
    /// ID de la reserva local (Firebird) creada al importarla; None = aún no.
    pub id_reserva: Option<i64>,
    pub token: Option<String>,
    pub token_status: Option<String>,
    pub token_valid_until: Option<String>,
    pub token_franchise: Option<String>,
    pub card_brand: Option<String>,
    pub card_last4: Option<String>,
    /// Estado de la reserva en la web (CONFIRMADA, PAGADA, PENDIENTE…).
    pub estado_web: Option<String>,
}

/// Columnas del SELECT (alineadas con `PagoWebRow`).
pub const SELECT_COLS: &str = "ID_WEB, CODIGO, ID_RESERVA, TOKEN, TOKEN_STATUS, \
     TOKEN_VALID_UNTIL, TOKEN_FRANCHISE, CARD_BRAND, CARD_LAST4, ESTADO_WEB";

#[allow(clippy::type_complexity)]
pub type PagoWebRow = (
    String,
    String,
    Option<i64>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
);

impl PagoWeb {
    fn from_row(row: PagoWebRow) -> Self {
        let (
            id_web,
            codigo,
            id_reserva,
            token,
            token_status,
            token_valid_until,
            token_franchise,
            card_brand,
            card_last4,
            estado_web,
        ) = row;
        Self {
            id_web,
            codigo,
            id_reserva,
            token,
            token_status,
            token_valid_until,
            token_franchise,
            card_brand,
            card_last4,
            estado_web,
        }
    }
}

/// Cancelación web que el mostrador no pudo aplicar (fila de `auditoria`).
#[derive(Debug, Clone, Default, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CancelacionWebNoAplicada {
    /// Reserva local (Firebird) que la web pidió anular.
    pub id_reserva: i64,
    /// Código legible de la reserva en la web.
    pub codigo: String,
    /// Por qué no se anuló (renta activa, rechazo del mostrador…).
    pub motivo: String,
    /// Cuándo se decidió no tocarla (timestamp de la bitácora).
    pub fecha: String,
}

/// Acción de `auditoria` con la que se anota una cancelación no aplicada.
pub const ACCION_CANCELACION_NO_APLICADA: &str = "CANCELACION WEB NO APLICADA";

/// Lee `reserva=<id>, web=<código>, motivo=<texto>`; lo que no encaje se descarta.
fn cancelacion_desde_bitacora(mensaje: &str, fecha: &str) -> Option<CancelacionWebNoAplicada> {
    let resto = mensaje.trim().strip_prefix("reserva=")?;
    let (id, resto) = resto.split_once(", web=")?;
    let (codigo, motivo) = resto.split_once(", motivo=")?;
    let id_reserva: i64 = id.trim().parse().ok()?;
    let motivo = motivo.trim();
    if id_reserva <= 0 || motivo.is_empty() {
        return None;
    }
    Some(CancelacionWebNoAplicada {
        id_reserva,
        codigo: codigo.trim().to_string(),
        motivo: motivo.to_string(),
        fecha: fecha.trim().to_string(),
    })
}

/// ACK de importación que no llegó a la web (una fila por reserva web).
///
/// Se reintenta al inicio de cada ciclo: sin esta cola, un primer envío
/// perdido dejaba la reserva web en `synced = false` para siempre.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AckPendiente {
    /// ID de la reserva en la web (cuid de PostgreSQL).
    pub id_web: String,
    /// Código legible, solo para mensajes del mostrador.
    pub codigo: String,
    /// Reserva local (Firebird) que hay que confirmar: `RES-FB-<id>`.
    pub id_reserva: i64,
    /// Cliente local, para vincular el maestro en la web.
    pub id_cliente: Option<i64>,
    /// Envíos fallidos acumulados entre ciclos. Lo calcula el servicio al
    /// guardar (el valor que envíe el frontend se ignora).
    pub intentos: i32,
    pub ultimo_error: Option<String>,
}

#[allow(clippy::type_complexity)]
pub type AckPendienteRow = (
    String,
    String,
    i64,
    Option<i64>,
    Option<i32>,
    Option<String>,
);

/// Cuántas filas devuelve la cola: el ciclo del poller no puede crecer sin tope.
pub const MAX_ACKS_POR_CICLO: i64 = 200;

/// Intentos antes de dejar de reintentar un ACK.
///
/// Una credencial inválida o una web caída mucho tiempo fallaba para siempre y
/// el poller la reintentaba cada 30 s. Al llegar aquí la fila sigue en la tabla
/// (se puede inspeccionar), pero sale de la cola y deja de gastar peticiones.
pub const MAX_INTENTOS_ACK: i32 = 10;

impl AckPendiente {
    fn from_row(row: AckPendienteRow) -> Self {
        let (id_web, codigo, id_reserva, id_cliente, intentos, ultimo_error) = row;
        Self {
            id_web,
            codigo,
            id_reserva,
            id_cliente,
            intentos: intentos.unwrap_or(0),
            ultimo_error,
        }
    }
}

pub struct SyncWebRepository;

impl SyncWebRepository {
    /// Inserta o actualiza el pago de una reserva web (PK: ID_WEB).
    pub fn guardar_pago(conn: &mut PooledConnection, pago: &PagoWeb) -> Result<(), AppError> {
        let sql = "UPDATE OR INSERT INTO WEB_RESERVA_PAGO \
                   (ID_WEB, CODIGO, ID_RESERVA, TOKEN, TOKEN_STATUS, TOKEN_VALID_UNTIL, \
                    TOKEN_FRANCHISE, CARD_BRAND, CARD_LAST4, ESTADO_WEB, UPDATED_AT) \
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP) \
                   MATCHING (ID_WEB)";
        conn.execute(
            sql,
            (
                pago.id_web.clone(),
                pago.codigo.clone(),
                pago.id_reserva,
                pago.token.clone(),
                pago.token_status.clone(),
                pago.token_valid_until.clone(),
                pago.token_franchise.clone(),
                pago.card_brand.clone(),
                pago.card_last4.clone(),
                pago.estado_web.clone(),
            ),
        )?;
        Ok(())
    }

    /// Pago guardado de una reserva web, si ya se importó alguna vez.
    pub fn obtener_pago(
        conn: &mut PooledConnection,
        id_web: &str,
    ) -> Result<Option<PagoWeb>, AppError> {
        let sql = format!("SELECT {SELECT_COLS} FROM WEB_RESERVA_PAGO WHERE ID_WEB = ?");
        let row: Option<PagoWebRow> = conn.query_first(&sql, (id_web.to_string(),))?;
        Ok(row.map(PagoWeb::from_row))
    }

    /// Pago vinculado a una reserva local concreta.
    ///
    /// `listar_pagos` tiene tope de 1000 filas; la devolución de garantía no puede
    /// depender de que su fila quede dentro de ese tope.
    pub fn obtener_pago_por_reserva(
        conn: &mut PooledConnection,
        id_reserva: i64,
    ) -> Result<Option<PagoWeb>, AppError> {
        let sql = format!(
            "SELECT FIRST 1 {SELECT_COLS} FROM WEB_RESERVA_PAGO              WHERE ID_RESERVA = ? ORDER BY UPDATED_AT DESC, ID_WEB DESC"
        );
        let row: Option<PagoWebRow> = conn.query_first(&sql, (id_reserva,))?;
        Ok(row.map(PagoWeb::from_row))
    }

    /// Vínculos web con su token, del más reciente al más antiguo.
    ///
    /// El mostrador necesita saber si la garantía de una reserva sigue cobrable
    /// antes de prometer un cobro: una consulta por fila visible sería un
    /// round-trip por reserva.
    pub fn listar_pagos(conn: &mut PooledConnection) -> Result<Vec<PagoWeb>, AppError> {
        let sql = format!(
            "SELECT FIRST 1000 {SELECT_COLS} FROM WEB_RESERVA_PAGO \
             ORDER BY UPDATED_AT DESC, ID_WEB"
        );
        let filas: Vec<PagoWebRow> = conn.query(&sql, ())?;
        Ok(filas.into_iter().map(PagoWeb::from_row).collect())
    }

    /// Cancelaciones web que el mostrador NO pudo aplicar, de la más reciente a
    /// la más vieja.
    ///
    /// No viven en `WEB_RESERVA_PAGO`: el espejo solo guarda el estado final, no
    /// por qué se decidió no tocar la reserva. La fila de `auditoria` sí, así
    /// que esto la relee para que el operador la vea en la pantalla de reservas
    /// en lugar de tener que buscarla en la bitácora.
    pub fn cancelaciones_no_aplicadas(
        conn: &mut PooledConnection,
        limite: i64,
    ) -> Result<Vec<CancelacionWebNoAplicada>, AppError> {
        let limite = limite.clamp(1, 50);
        let sql = format!(
            "SELECT FIRST {limite} CAST(mensaje AS VARCHAR(2000)), CAST(fecha AS VARCHAR(30)) \
             FROM auditoria WHERE accion = ? ORDER BY fecha DESC, id DESC"
        );
        let filas: Vec<(Option<String>, String)> =
            conn.query(&sql, (ACCION_CANCELACION_NO_APLICADA.to_string(),))?;
        Ok(filas
            .into_iter()
            .filter_map(|(mensaje, fecha)| {
                cancelacion_desde_bitacora(mensaje.as_deref().unwrap_or_default(), &fecha)
            })
            .collect())
    }

    /// Última revisión aplicada del feed (None = nunca se ha sincronizado).
    pub fn leer_cursor(conn: &mut PooledConnection) -> Result<Option<i64>, AppError> {
        let row: Option<(Option<i64>,)> =
            conn.query_first("SELECT REVISION FROM WEB_SYNC_CURSOR WHERE ID = 1", ())?;
        Ok(row.and_then(|(revision,)| revision))
    }

    /// Anota (upsert por `ID_WEB`) un ACK que no llegó a la web.
    pub fn guardar_ack_pendiente(
        conn: &mut PooledConnection,
        ack: &AckPendiente,
    ) -> Result<(), AppError> {
        let sql = "UPDATE OR INSERT INTO WEB_SYNC_ACK_PENDIENTE \
                   (ID_WEB, CODIGO, ID_RESERVA, ID_CLIENTE, INTENTOS, ULTIMO_ERROR, UPDATED_AT) \
                   VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP) MATCHING (ID_WEB)";
        conn.execute(
            sql,
            (
                ack.id_web.clone(),
                ack.codigo.clone(),
                ack.id_reserva,
                ack.id_cliente,
                ack.intentos,
                ack.ultimo_error.clone(),
            ),
        )?;
        Ok(())
    }

    /// ACK pendientes, del más antiguo al más reciente (tope de filas).
    pub fn listar_acks_pendientes(
        conn: &mut PooledConnection,
    ) -> Result<Vec<AckPendiente>, AppError> {
        let sql = format!(
            "SELECT FIRST {MAX_ACKS_POR_CICLO} ID_WEB, CODIGO, ID_RESERVA, ID_CLIENTE, \
             INTENTOS, ULTIMO_ERROR FROM WEB_SYNC_ACK_PENDIENTE \
             WHERE COALESCE(INTENTOS, 0) < {MAX_INTENTOS_ACK} \
             ORDER BY UPDATED_AT, ID_WEB"
        );
        let filas: Vec<AckPendienteRow> = conn.query(&sql, ())?;
        Ok(filas.into_iter().map(AckPendiente::from_row).collect())
    }

    /// Intentos acumulados de un ACK (0 si la fila no existe todavía).
    pub fn intentos_ack(conn: &mut PooledConnection, id_web: &str) -> Result<i32, AppError> {
        let row: Option<(Option<i32>,)> = conn.query_first(
            "SELECT INTENTOS FROM WEB_SYNC_ACK_PENDIENTE WHERE ID_WEB = ?",
            (id_web.to_string(),),
        )?;
        Ok(row.and_then(|(intentos,)| intentos).unwrap_or(0))
    }

    /// Quita de la cola un ACK ya confirmado por la web.
    pub fn borrar_ack_pendiente(conn: &mut PooledConnection, id_web: &str) -> Result<(), AppError> {
        conn.execute(
            "DELETE FROM WEB_SYNC_ACK_PENDIENTE WHERE ID_WEB = ?",
            (id_web.to_string(),),
        )?;
        Ok(())
    }

    /// Persiste el cursor del feed (fila única ID = 1).
    pub fn guardar_cursor(conn: &mut PooledConnection, revision: i64) -> Result<(), AppError> {
        conn.execute(
            "UPDATE OR INSERT INTO WEB_SYNC_CURSOR (ID, REVISION, UPDATED_AT) \
             VALUES (1, ?, CURRENT_TIMESTAMP) MATCHING (ID)",
            (revision,),
        )?;
        Ok(())
    }
}
