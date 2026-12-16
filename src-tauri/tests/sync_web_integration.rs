//! sync_web_integration.rs — Puente Web/ERP (Fase B) contra una COPIA del
//! `.fdb` de desarrollo (la BD real nunca se toca aquí).
//!
//! Cubre:
//!   1. La migración 0029 crea `WEB_RESERVA_PAGO` y `WEB_SYNC_CURSOR`.
//!   2. `guardar_pago` es un upsert por `ID_WEB`: repetir el evento refresca el
//!      token sin duplicar la fila ni perder el `ID_RESERVA` local.
//!   3. El cursor es persistente y rechaza revisiones negativas.
//!   4. `guardar_pago` valida identificador/código vacíos.
//!   5. La cola `WEB_SYNC_ACK_PENDIENTE` (migración 0030) persiste el ACK que
//!      no llegó, es un upsert por `ID_WEB` y se vacía al confirmarse.

use std::path::PathBuf;
use std::sync::Arc;

use rsfbclient::{Execute, Queryable};
use serial_test::serial;

use dinamo_rent_lib::core::config::AppConfig;
use dinamo_rent_lib::core::db::{create_pool, Pool};
use dinamo_rent_lib::core::migrations::run_migrations;
use dinamo_rent_lib::repositories::sync_web::{
    AckPendiente, PagoWeb, SyncWebRepository, ACCION_CANCELACION_NO_APLICADA, MAX_INTENTOS_ACK,
};
use dinamo_rent_lib::services::sync_web::SyncWebService;

/// Borra el .fdb temporal al salir del scope (panic-safe).
struct LimpiarTemporal(PathBuf);
impl Drop for LimpiarTemporal {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Copia la BD de desarrollo a un archivo temporal y devuelve su pool migrado.
fn pool_sobre_copia() -> (Pool, LimpiarTemporal) {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let src = manifest.join("../data/dinamo_rent_v3.fdb");
    assert!(src.exists(), "BD de desarrollo no encontrada: {src:?}");
    let tmp = std::env::temp_dir().join(format!(
        "dinamo_rent_sync_web_{}.fdb",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::copy(&src, &tmp).expect("copiar .fdb a temporal");
    let limpieza = LimpiarTemporal(tmp.clone());

    let mut cfg = AppConfig::load(&manifest.join("../data"), &manifest.join("resources"), &manifest);
    cfg.db_path = tmp;
    let pool = create_pool(&Arc::new(cfg)).expect("pool embedded");
    run_migrations(&pool, &manifest.join("migrations")).expect("migraciones sobre la copia");
    (pool, limpieza)
}

fn pago(id_web: &str, id_reserva: Option<i64>, token: &str, estado: &str) -> PagoWeb {
    PagoWeb {
        id_web: id_web.into(),
        codigo: "DIN-TEST-0001".into(),
        id_reserva,
        token: Some(token.into()),
        token_status: Some(estado.into()),
        token_valid_until: Some("2026-12-31T23:59:59.000Z".into()),
        token_franchise: Some("VISA".into()),
        card_brand: Some("Visa".into()),
        card_last4: Some("4242".into()),
        estado_web: Some("PAGADA".into()),
    }
}

#[test]
#[serial]
fn migracion_0029_crea_tablas_del_puente() {
    let (pool, _limpieza) = pool_sobre_copia();
    let mut conn = pool.get().expect("conn");

    let mut tabla = |nombre: &str| -> bool {
        let r: Option<(i64,)> = conn
            .query_first(
                "SELECT COUNT(*) FROM RDB$RELATIONS WHERE RDB$RELATION_NAME = ?",
                (nombre.to_string(),),
            )
            .expect("consulta catálogo");
        r.map(|(c,)| c > 0).unwrap_or(false)
    };
    assert!(tabla("WEB_RESERVA_PAGO"), "falta WEB_RESERVA_PAGO");
    assert!(tabla("WEB_SYNC_CURSOR"), "falta WEB_SYNC_CURSOR");

    let version: Option<(i64,)> = conn
        .query_first(
            "SELECT COUNT(*) FROM schema_migrations WHERE version = '0029_sync_web_pago.sql'",
            (),
        )
        .expect("contar versión");
    assert_eq!(version.map(|(c,)| c).unwrap_or(0), 1);
}

#[test]
#[serial]
fn listar_pagos_devuelve_los_vinculos_con_su_token() {
    let (pool, _limpieza) = pool_sobre_copia();
    let mut conn = pool.get().expect("conn");

    SyncWebService::guardar_pago(
        &mut conn,
        pago("cmtest0000000000000000002", Some(1_234), "tok-a", "OK"),
    )
    .expect("guardar pago con reserva");
    SyncWebService::guardar_pago(
        &mut conn,
        pago("cmtest0000000000000000003", None, "tok-b", "EXPIRADO"),
    )
    .expect("guardar pago sin reserva");

    let pagos = SyncWebService::listar_pagos(&mut conn).expect("listar pagos");
    let primero = pagos
        .iter()
        .find(|p| p.id_web == "cmtest0000000000000000002")
        .expect("el pago con reserva debe aparecer");
    assert_eq!(primero.id_reserva, Some(1_234));
    assert_eq!(primero.token_status.as_deref(), Some("OK"));

    // El vínculo sin reserva local también se lista: el mostrador lo usa para
    // no ofrecer un cobro que no tiene contrato detrás.
    let segundo = pagos
        .iter()
        .find(|p| p.id_web == "cmtest0000000000000000003")
        .expect("el pago sin reserva debe aparecer");
    assert_eq!(segundo.id_reserva, None);
}

#[test]
#[serial]
fn obtener_pago_por_reserva_encuentra_el_vinculo() {
    let (pool, _limpieza) = pool_sobre_copia();
    let mut conn = pool.get().expect("conn");

    SyncWebService::guardar_pago(
        &mut conn,
        pago("cmtest0000000000000000101", Some(55_001), "tok-r", "OK"),
    )
    .expect("guardar pago con reserva");
    SyncWebService::guardar_pago(
        &mut conn,
        pago("cmtest0000000000000000102", Some(55_002), "tok-s", "OK"),
    )
    .expect("guardar otro pago con reserva");

    let encontrado = SyncWebService::obtener_pago_por_reserva(&mut conn, 55_001)
        .expect("obtener pago por reserva")
        .expect("el pago de la reserva debe existir");
    assert_eq!(encontrado.id_web, "cmtest0000000000000000101");
    assert_eq!(encontrado.id_reserva, Some(55_001));
    assert_eq!(encontrado.token.as_deref(), Some("tok-r"));

    // Otra reserva no devuelve la fila ajena, y un id inválido no consulta.
    let otro = SyncWebService::obtener_pago_por_reserva(&mut conn, 99_999)
        .expect("buscar reserva sin pago");
    assert!(otro.is_none());
    let invalido =
        SyncWebService::obtener_pago_por_reserva(&mut conn, 0).expect("id inválido no falla");
    assert!(invalido.is_none());
}

#[test]
#[serial]
fn cancelaciones_no_aplicadas_se_leen_de_la_bitacora() {
    use dinamo_rent_lib::core::audit::log_audit;

    let (pool, _limpieza) = pool_sobre_copia();
    let mut conn = pool.get().expect("conn");

    // Una anulación aplicada y una que no: solo la segunda debe salir en el panel.
    log_audit(
        &mut conn,
        "sync-web",
        "CANCELAR RESERVA WEB",
        "reserva=11, web=DIN-2026-0001",
        "web",
    )
    .expect("bitácora: anulada");
    log_audit(
        &mut conn,
        "sync-web",
        ACCION_CANCELACION_NO_APLICADA,
        "reserva=987654, web=DIN-2026-0002, motivo=renta activa en el mostrador",
        "web",
    )
    .expect("bitácora: no aplicada");
    // Una fila con otro formato no debe romper el listado ni colarse como si lo fuera.
    log_audit(
        &mut conn,
        "sync-web",
        ACCION_CANCELACION_NO_APLICADA,
        "texto libre de una versión anterior",
        "web",
    )
    .expect("bitácora: fuera de formato");

    let filas = SyncWebService::cancelaciones_no_aplicadas(&mut conn, 20).expect("listar");
    let fila = filas
        .iter()
        .find(|c| c.id_reserva == 987_654)
        .expect("la cancelación no aplicada debe aparecer");
    assert_eq!(fila.codigo, "DIN-2026-0002");
    assert_eq!(fila.motivo, "renta activa en el mostrador");
    assert!(
        !fila.fecha.is_empty(),
        "la hora de la decisión viaja al mostrador"
    );
    assert!(
        !filas.iter().any(|c| c.id_reserva == 11),
        "una anulación aplicada no es una cancelación pendiente"
    );
}

#[test]
#[serial]
fn pago_upsert_por_id_web_conserva_id_reserva() {
    let (pool, _limpieza) = pool_sobre_copia();
    let mut conn = pool.get().expect("conn");
    let id_web = "cmtest0000000000000000001";

    // Primer evento: la reserva aún no existe en mostrador (sin ID local).
    let guardado = SyncWebService::guardar_pago(&mut conn, pago(id_web, None, "tok-1", "OK"))
        .expect("guardar pago inicial");
    assert_eq!(guardado.id_web, id_web);

    let leido = SyncWebRepository::obtener_pago(&mut conn, id_web)
        .expect("obtener pago")
        .expect("el pago debe existir");
    assert_eq!(leido.token.as_deref(), Some("tok-1"));
    assert_eq!(leido.id_reserva, None);

    // Segundo evento (importación hecha): refresca token y fija el ID local.
    SyncWebService::guardar_pago(
        &mut conn,
        pago(id_web, Some(987_654), "tok-2", "EXPIRADO"),
    )
    .expect("upsert del pago");

    let leido = SyncWebRepository::obtener_pago(&mut conn, id_web)
        .expect("obtener pago tras upsert")
        .expect("el pago sigue existiendo");
    assert_eq!(leido.token.as_deref(), Some("tok-2"));
    assert_eq!(leido.token_status.as_deref(), Some("EXPIRADO"));
    assert_eq!(leido.id_reserva, Some(987_654));
    assert_eq!(leido.token_franchise.as_deref(), Some("VISA"));

    // El upsert no duplica: sigue habiendo UNA fila para esa reserva web.
    let n: Option<(i64,)> = conn
        .query_first(
            "SELECT COUNT(*) FROM WEB_RESERVA_PAGO WHERE ID_WEB = ?",
            (id_web.to_string(),),
        )
        .expect("contar filas");
    assert_eq!(n.map(|(c,)| c).unwrap_or(0), 1, "upsert sin duplicados");

    // Validación: sin identificador no se escribe nada.
    let err = SyncWebService::guardar_pago(&mut conn, pago("   ", None, "tok-3", "OK"))
        .expect_err("id_web vacío debe rechazarse");
    assert_eq!(err.to_payload().kind, "validation");

    conn.execute(
        "DELETE FROM WEB_RESERVA_PAGO WHERE ID_WEB = ?",
        (id_web.to_string(),),
    )
    .expect("limpiar pago de prueba");
}

#[test]
#[serial]
fn migracion_0030_crea_la_cola_de_ack() {
    let (pool, _limpieza) = pool_sobre_copia();
    let mut conn = pool.get().expect("conn");

    let tabla: Option<(i64,)> = conn
        .query_first(
            "SELECT COUNT(*) FROM RDB$RELATIONS WHERE RDB$RELATION_NAME = ?",
            ("WEB_SYNC_ACK_PENDIENTE".to_string(),),
        )
        .expect("consulta catálogo");
    assert!(tabla.map(|(c,)| c > 0).unwrap_or(false), "falta la cola de ACK");

    let version: Option<(i64,)> = conn
        .query_first(
            "SELECT COUNT(*) FROM schema_migrations WHERE version = '0030_web_sync_ack.sql'",
            (),
        )
        .expect("contar versión");
    assert_eq!(version.map(|(c,)| c).unwrap_or(0), 1);
}

#[test]
#[serial]
fn cola_de_ack_es_upsert_y_se_vacia_al_confirmarse() {
    let (pool, _limpieza) = pool_sobre_copia();
    let mut conn = pool.get().expect("conn");
    let id_web = "cmtest0000000000000000002";

    let cola = SyncWebService::listar_acks_pendientes(&mut conn).expect("cola inicial");
    assert!(cola.is_empty(), "la migración deja la cola vacía");

    let ack = AckPendiente {
        id_web: id_web.into(),
        codigo: "DIN-TEST-0002".into(),
        id_reserva: 987_654,
        id_cliente: Some(77),
        intentos: 1,
        ultimo_error: Some("HTTP 503".into()),
    };
    SyncWebService::guardar_ack_pendiente(&mut conn, ack).expect("encolar ACK");

    // Segundo fallo del mismo ACK: actualiza la fila, no la duplica.
    	let reintento = AckPendiente {
		id_web: id_web.into(),
		codigo: "DIN-TEST-0002".into(),
		id_reserva: 987_654,
		id_cliente: Some(77),
		intentos: 2,
		ultimo_error: Some("timeout".into()),
	};
    SyncWebService::guardar_ack_pendiente(&mut conn, reintento).expect("reencolar ACK");

    let cola = SyncWebService::listar_acks_pendientes(&mut conn).expect("leer cola");
    assert_eq!(cola.len(), 1, "una sola fila por reserva web");
    assert_eq!(cola[0].id_reserva, 987_654);
    assert_eq!(cola[0].id_cliente, Some(77));
    assert_eq!(cola[0].intentos, 2);
    assert_eq!(cola[0].ultimo_error.as_deref(), Some("timeout"));

    // Validaciones: sin reserva web o sin reserva local no se escribe nada.
    let sin_web = AckPendiente {
        id_web: "   ".into(),
        id_reserva: 1,
        ..Default::default()
    };
    assert_eq!(
        SyncWebService::guardar_ack_pendiente(&mut conn, sin_web)
            .expect_err("id_web vacío")
            .to_payload()
            .kind,
        "validation"
    );
    let sin_local = AckPendiente {
        id_web: "cmtest0000000000000000003".into(),
        id_reserva: 0,
        ..Default::default()
    };
    assert_eq!(
        SyncWebService::guardar_ack_pendiente(&mut conn, sin_local)
            .expect_err("id_reserva inválido")
            .to_payload()
            .kind,
        "validation"
    );

    SyncWebService::borrar_ack_pendiente(&mut conn, id_web).expect("borrar ACK confirmado");
    assert!(SyncWebService::listar_acks_pendientes(&mut conn)
        .expect("cola vacía")
        .is_empty());
}

#[test]
#[serial]
fn los_ack_agotados_salen_de_la_cola() {
    let (pool, _limpieza) = pool_sobre_copia();
    let mut conn = pool.get().expect("conn");
    let id_web = "cmtest0000000000000000007";
    let ack = AckPendiente {
        id_web: id_web.into(),
        codigo: "DIN-TEST-0007".into(),
        id_reserva: 555,
        id_cliente: None,
        intentos: 0,
        ultimo_error: Some("HTTP 401".into()),
    };

    // El contador lo pone el backend: nueve envíos fallidos = nueve intentos.
    for _ in 0..(MAX_INTENTOS_ACK - 1) {
        SyncWebService::guardar_ack_pendiente(&mut conn, ack.clone()).expect("encolar ACK");
    }
    let cola = SyncWebService::listar_acks_pendientes(&mut conn).expect("leer cola");
    assert_eq!(cola.len(), 1);
    assert_eq!(cola[0].intentos, MAX_INTENTOS_ACK - 1);

    // El intento que llega al tope la deja fuera: no se reintenta más.
    SyncWebService::guardar_ack_pendiente(&mut conn, ack.clone()).expect("encolar hasta el tope");
    assert!(
        SyncWebService::listar_acks_pendientes(&mut conn)
            .expect("leer cola")
            .is_empty(),
        "una credencial inválida no puede reintentarse para siempre"
    );

    // La fila sigue en la tabla (se puede inspeccionar) y reencolarla no
    // reinicia el contador.
    let filas: Option<(i64,)> = conn
        .query_first(
            "SELECT COUNT(*) FROM WEB_SYNC_ACK_PENDIENTE WHERE ID_WEB = ?",
            (id_web.to_string(),),
        )
        .expect("contar filas");
    assert_eq!(filas.map(|(c,)| c).unwrap_or(0), 1);

    SyncWebService::guardar_ack_pendiente(&mut conn, ack).expect("reencolar agotado");
    assert_eq!(
        SyncWebRepository::intentos_ack(&mut conn, id_web).expect("leer intentos"),
        MAX_INTENTOS_ACK + 1
    );

    conn.execute(
        "DELETE FROM WEB_SYNC_ACK_PENDIENTE WHERE ID_WEB = ?",
        (id_web.to_string(),),
    )
    .expect("limpiar ACK de prueba");
}

#[test]
#[serial]
fn cursor_local_persiste_y_rechaza_negativos() {
    let (pool, _limpieza) = pool_sobre_copia();
    let mut conn = pool.get().expect("conn");

    // Sin fila: None = primera sincronización (el llamador fija la línea base).
    assert_eq!(
        SyncWebService::leer_cursor(&mut conn).expect("cursor inicial"),
        None
    );

    SyncWebService::guardar_cursor(&mut conn, 41).expect("guardar cursor");
    assert_eq!(
        SyncWebService::leer_cursor(&mut conn).expect("leer cursor"),
        Some(41)
    );

    // Upsert de la fila única: avanzar no duplica ni retrocede por accidente.
    SyncWebService::guardar_cursor(&mut conn, 57).expect("avanzar cursor");
    assert_eq!(
        SyncWebService::leer_cursor(&mut conn).expect("leer cursor"),
        Some(57)
    );

    let n: Option<(i64,)> =
        conn.query_first("SELECT COUNT(*) FROM WEB_SYNC_CURSOR", ())
            .expect("contar cursores");
    assert_eq!(n.map(|(c,)| c).unwrap_or(0), 1, "una sola fila de cursor");

    let err = SyncWebService::guardar_cursor(&mut conn, -5)
        .expect_err("una revisión negativa debe rechazarse");
    assert_eq!(err.to_payload().kind, "validation");
    assert_eq!(
        SyncWebService::leer_cursor(&mut conn).expect("cursor intacto"),
        Some(57),
        "un valor inválido no debe tocar el cursor"
    );

    conn.execute("DELETE FROM WEB_SYNC_CURSOR", ())
        .expect("limpiar cursor de prueba");
}
