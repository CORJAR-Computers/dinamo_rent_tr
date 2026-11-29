//! services/sync_web.rs — Puente Web/ERP: validación del token y del cursor
//!
//! El frontend es quien habla con la web (fetch al feed `/api/sync/events`);
//! este servicio solo valida y persiste lo que llega, para que la importación
//! sea idempotente y el cursor no retroceda por datos corruptos.

use crate::core::error::AppError;
use crate::core::PooledConnection;
use crate::repositories::sync_web::{PagoWeb, SyncWebRepository};

pub struct SyncWebService;

/// Texto normalizado: trim, vacío -> None y recorte al ancho de la columna.
fn texto(valor: &Option<String>, max: usize) -> Option<String> {
    valor
        .as_ref()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .map(|v| v.chars().take(max).collect())
}

impl SyncWebService {
    /// Guarda (upsert) el token de una reserva web y devuelve lo persistido.
    pub fn guardar_pago(
        conn: &mut PooledConnection,
        pago: PagoWeb,
    ) -> Result<PagoWeb, AppError> {
        let id_web = pago.id_web.trim();
        if id_web.is_empty() {
            return Err(AppError::Validation(
                "La reserva web no trae identificador.".into(),
            ));
        }
        let codigo = pago.codigo.trim();
        if codigo.is_empty() {
            return Err(AppError::Validation(
                "La reserva web no trae código.".into(),
            ));
        }

        let limpio = PagoWeb {
            id_web: id_web.chars().take(64).collect(),
            codigo: codigo.chars().take(32).collect(),
            id_reserva: pago.id_reserva.filter(|id| *id > 0),
            token: texto(&pago.token, 255),
            token_status: texto(&pago.token_status, 20),
            token_valid_until: texto(&pago.token_valid_until, 30),
            token_franchise: texto(&pago.token_franchise, 30),
            card_brand: texto(&pago.card_brand, 30),
            card_last4: texto(&pago.card_last4, 4),
            estado_web: texto(&pago.estado_web, 20),
        };

        SyncWebRepository::guardar_pago(conn, &limpio)?;
        Ok(limpio)
    }

    /// Pago ya guardado de esa reserva web (None = nunca se importó).
    pub fn obtener_pago(
        conn: &mut PooledConnection,
        id_web: &str,
    ) -> Result<Option<PagoWeb>, AppError> {
        SyncWebRepository::obtener_pago(conn, id_web.trim())
    }

    /// Cursor local del feed (None = primera sincronización: el llamador fija
    /// la línea base sin reimportar las reservas históricas ya sincronizadas).
    pub fn leer_cursor(conn: &mut PooledConnection) -> Result<Option<i64>, AppError> {
        SyncWebRepository::leer_cursor(conn)
    }

    /// Guarda el cursor; nunca acepta una revisión negativa.
    pub fn guardar_cursor(
        conn: &mut PooledConnection,
        revision: i64,
    ) -> Result<i64, AppError> {
        if revision < 0 {
            return Err(AppError::Validation(
                "El cursor de sincronización no puede ser negativo.".into(),
            ));
        }
        SyncWebRepository::guardar_cursor(conn, revision)?;
        Ok(revision)
    }
}
