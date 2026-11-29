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

    /// Última revisión aplicada del feed (None = nunca se ha sincronizado).
    pub fn leer_cursor(conn: &mut PooledConnection) -> Result<Option<i64>, AppError> {
        let row: Option<(Option<i64>,)> =
            conn.query_first("SELECT REVISION FROM WEB_SYNC_CURSOR WHERE ID = 1", ())?;
        Ok(row.and_then(|(revision,)| revision))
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
