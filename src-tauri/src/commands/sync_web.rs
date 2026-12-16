//! commands/sync_web.rs — Puente Web/ERP (Fase B)
//!
//! Token de pago por reserva web y cursor del feed incremental. La descarga
//! del feed la hace el frontend (está detrás de NAT: la web no puede empujar);
//! aquí solo se valida y se persiste en Firebird.

use tauri::State;

use crate::core::error::ErrorPayload;
use crate::repositories::sync_web::{AckPendiente, CancelacionWebNoAplicada, PagoWeb};
use crate::services::sync_web::SyncWebService;
use crate::services::AppState;

use super::{conn, require_session};

type Cmd<T> = Result<T, ErrorPayload>;

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncWebConfig {
    pub url: String,
    pub token: String,
}

/// Configuración de sincronización web leída desde `[web_sync]` en `config.ini`.
#[tauri::command]
pub fn sync_web_obtener_config(
    state: State<'_, AppState>,
    session_id: String,
) -> Cmd<SyncWebConfig> {
    require_session(&state, &session_id)?;
    Ok(SyncWebConfig {
        url: state.config.web_sync_url.clone(),
        token: state.config.web_sync_token.clone(),
    })
}

/// Guarda (upsert) el token de pago de una reserva web.
#[tauri::command]
pub fn sync_web_guardar_pago(
    state: State<'_, AppState>,
    session_id: String,
    pago: PagoWeb,
) -> Cmd<PagoWeb> {
    require_session(&state, &session_id)?;
    let mut c = conn(&state)?;
    SyncWebService::guardar_pago(&mut c, pago).map_err(|e| e.to_payload())
}

/// Pago guardado de una reserva web (None = nunca se importó).
#[tauri::command]
pub fn sync_web_obtener_pago(
    state: State<'_, AppState>,
    session_id: String,
    id_web: String,
) -> Cmd<Option<PagoWeb>> {
    require_session(&state, &session_id)?;
    let mut c = conn(&state)?;
    SyncWebService::obtener_pago(&mut c, &id_web).map_err(|e| e.to_payload())
}

/// Pago vinculado a una reserva local (búsqueda directa por ID_RESERVA).
#[tauri::command]
pub fn sync_web_obtener_pago_por_reserva(
    state: State<'_, AppState>,
    session_id: String,
    id_reserva: i64,
) -> Cmd<Option<PagoWeb>> {
    require_session(&state, &session_id)?;
    let mut c = conn(&state)?;
    SyncWebService::obtener_pago_por_reserva(&mut c, id_reserva).map_err(|e| e.to_payload())
}

/// ACK de importación que no llegó a la web, para reintentarlo al inicio del ciclo.
#[tauri::command]
pub fn sync_web_listar_acks_pendientes(
    state: State<'_, AppState>,
    session_id: String,
) -> Cmd<Vec<AckPendiente>> {
    require_session(&state, &session_id)?;
    let mut c = conn(&state)?;
    SyncWebService::listar_acks_pendientes(&mut c).map_err(|e| e.to_payload())
}

/// Anota (upsert) un ACK pendiente de confirmar.
#[tauri::command]
pub fn sync_web_guardar_ack_pendiente(
    state: State<'_, AppState>,
    session_id: String,
    ack: AckPendiente,
) -> Cmd<AckPendiente> {
    require_session(&state, &session_id)?;
    let mut c = conn(&state)?;
    SyncWebService::guardar_ack_pendiente(&mut c, ack).map_err(|e| e.to_payload())
}

/// Quita de la cola un ACK ya confirmado por la web.
#[tauri::command]
pub fn sync_web_borrar_ack_pendiente(
    state: State<'_, AppState>,
    session_id: String,
    id_web: String,
) -> Cmd<()> {
    require_session(&state, &session_id)?;
    let mut c = conn(&state)?;
    SyncWebService::borrar_ack_pendiente(&mut c, &id_web).map_err(|e| e.to_payload())
}

/// Vínculos web con su token de garantía (para saber si es cobrable).
#[tauri::command]
pub fn sync_web_listar_pagos(state: State<'_, AppState>, session_id: String) -> Cmd<Vec<PagoWeb>> {
    require_session(&state, &session_id)?;
    let mut c = conn(&state)?;
    SyncWebService::listar_pagos(&mut c).map_err(|e| e.to_payload())
}

/// Cancelaciones web que no se pudieron aplicar, para la pantalla de reservas.
#[tauri::command]
pub fn sync_web_cancelaciones_no_aplicadas(
    state: State<'_, AppState>,
    session_id: String,
    limite: Option<i64>,
) -> Cmd<Vec<CancelacionWebNoAplicada>> {
    require_session(&state, &session_id)?;
    let mut c = conn(&state)?;
    SyncWebService::cancelaciones_no_aplicadas(&mut c, limite.unwrap_or(20))
        .map_err(|e| e.to_payload())
}

/// Deja en la bitácora (`auditoria`) el resultado de una cancelación web.
///
/// Sin `motivo` la anulación se aplicó. Con `motivo`, la reserva local quedó
/// como estaba (renta activa, rechazo del mostrador) y esa decisión también hay
/// que poder reconstruir: el espejo del pago solo guarda el estado final.
#[tauri::command]
pub fn sync_web_registrar_cancelacion(
    state: State<'_, AppState>,
    session_id: String,
    id_reserva: i64,
    codigo: String,
    motivo: Option<String>,
) -> Cmd<()> {
    let sesion = require_session(&state, &session_id)?;
    let codigo = codigo.trim();
    if id_reserva <= 0 || codigo.is_empty() {
        return Err(crate::core::error::AppError::Validation(
            "Falta la reserva local o el código web de la cancelación.".into(),
        )
        .to_payload());
    }
    // Un mensaje de error nunca debe decidir el tamaño de la fila de auditoría.
    let motivo = motivo
        .map(|m| m.trim().chars().take(300).collect::<String>())
        .filter(|m| !m.is_empty());
    let (accion, mensaje) = match motivo {
        Some(m) => (
            "CANCELACION WEB NO APLICADA",
            format!("reserva={id_reserva}, web={codigo}, motivo={m}"),
        ),
        None => (
            "CANCELAR RESERVA WEB",
            format!("reserva={id_reserva}, web={codigo}"),
        ),
    };
    let mut c = conn(&state)?;
    crate::core::audit::log_audit(&mut c, &sesion.username, accion, &mensaje, "local")
        .map_err(|e| e.to_payload())
}

/// Cursor local del feed de eventos (None = sin sincronizar nunca).
#[tauri::command]
pub fn sync_web_leer_cursor(
    state: State<'_, AppState>,
    session_id: String,
) -> Cmd<Option<i64>> {
    require_session(&state, &session_id)?;
    let mut c = conn(&state)?;
    SyncWebService::leer_cursor(&mut c).map_err(|e| e.to_payload())
}

/// Guarda el cursor tras aplicar un lote de eventos.
#[tauri::command]
pub fn sync_web_guardar_cursor(
    state: State<'_, AppState>,
    session_id: String,
    revision: i64,
) -> Cmd<i64> {
    require_session(&state, &session_id)?;
    let mut c = conn(&state)?;
    SyncWebService::guardar_cursor(&mut c, revision).map_err(|e| e.to_payload())
}
