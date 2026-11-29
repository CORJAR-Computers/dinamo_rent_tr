# Handoff — Fase B de la sincronización Web → ERP

- **Fecha de corte:** 29 de noviembre de 2026
- **Repositorio:** `D:\dinamo_rent_tr` (`CORJAR-Computers/dinamo_rent_tr`)
- **Rama:** `main` — **los cambios de esta fase están en el árbol de trabajo y SIN COMMITEAR**
- **Estado:** implementada y verde en local (`svelte-check`, `vitest`, `eslint`); depende de que la
  Fase A esté migrada y desplegada en la web para que el feed responda `200`.

> La Fase A (el lado web: `GET /api/sync/events`, emisión de la revisión y observabilidad) vive en
> `D:\Proyectos\Dinamo_Rent_a_Car WEB` y su traspaso está en `docs/HANDOFF_FASE_A_SYNC_ERP.md` de ese
> repositorio, con el contrato del endpoint en `docs/RUNBOOK_FASE_A_SYNC_ERP.md`.

---

## 1. Qué hace

El mostrador está detrás de NAT: la web no puede empujarle eventos. Así que el ERP **pregunta** cada
30 s por lo nuevo desde su cursor local y aplica lo que llega:

- `GET {base}/api/sync/events?since=<cursor>&limit=100` con la cabecera `x-sync-token`.
- Reservas web nuevas → se importan como reservas locales (con cliente y vehículo).
- Reservas ya importadas → se refresca el **token de garantía**, para poder cobrar en mostrador y para
  enterarse de que una tarjeta murió (`EXPIRADO` / `CANCELADO`) antes de intentar el cobro.
- El cursor se guarda en Firebird, así que reiniciar la app no reimporta lo ya aplicado.

`?pending=true` se mantiene como respaldo: si el feed falla, el ciclo cae al flujo clásico y no deja
el botón inservible.

---

## 2. Archivos

### Nuevos (sin rastrear en git)

| Archivo | Papel |
| --- | --- |
| `src/lib/api/syncWebPoller.ts` | poller de 30 s, un solo ciclo en vuelo, aviso a oyentes |
| `src-tauri/migrations/0029_sync_web_pago.sql` | `WEB_RESERVA_PAGO` (token espejo) y `WEB_SYNC_CURSOR` |
| `src-tauri/src/services/sync_web.rs` | `guardar_pago`, `obtener_pago`, `leer_cursor`, `guardar_cursor` |
| `src-tauri/src/repositories/sync_web.rs` | acceso a Firebird de las dos tablas |
| `src-tauri/src/commands/sync_web.rs` | comandos Tauri `sync_web_*` |
| `src-tauri/tests/sync_web_integration.rs` | test de integración del espejo de pago y el cursor |

### Modificados

| Archivo | Cambio |
| --- | --- |
| `src/lib/api/syncWeb.ts` | `consultarEventos`, `sincronizarEventos` (cursor, importación por evento, `feedFallido`), proyección del pago a `WEB_RESERVA_PAGO` |
| `src/routes/+layout.svelte` | arranca/detiene el poller según la sesión (`$effect` sobre `session.isAuthenticated`) |
| `src/routes/reservas/+page.svelte` | «Sincronizar ahora» usa el mismo ciclo; banner `avisoFeedWeb`; `verificarPendientesWeb()` entra en la carga paralela |
| `src-tauri/src/core/migrations.rs` | registra `0029_sync_web_pago` |
| `src-tauri/src/{commands,services,repositories}/mod.rs`, `src-tauri/src/lib.rs` | declara y registra los módulos y comandos nuevos |

---

## 3. Cómo funciona un ciclo

1. `+layout.svelte` llama `iniciarPollerSyncWeb(() => session.token)` cuando hay sesión; primer ciclo a
   los 2 s y luego cada `INTERVALO_POLLER_MS = 30_000`. Al cerrar sesión se detiene.
2. El tick se omite si `document.hidden` (pestaña en segundo plano) o si no hay sesión.
3. **Un solo ciclo a la vez:** si un tick llega mientras el anterior sigue en vuelo, se reutiliza esa
   misma promesa en lugar de solapar importaciones que podrían duplicar clientes.
4. `sincronizarEventos` lee el cursor (`WEB_SYNC_CURSOR`, fila `ID = 1`).
   - **Sin cursor guardado** (primera pasada tras actualizar el ERP): solo importa lo que la web marca
     `synced = false` y fija la línea base en la última revisión, para no reimportar el histórico que ya
     tiene su reserva local.
5. Por cada elemento del feed: importa o actualiza, y **avanza el cursor solo hasta el último evento
   aplicado con éxito**. Si uno falla, se detiene ahí y el siguiente ciclo lo reintenta.
6. Cada ciclo notifica a sus oyentes (`suscribirCicloSyncWeb`), y `/reservas` recarga la tabla cuando
   hubo importaciones.

---

## 4. Base de datos (migración 0029)

`WEB_RESERVA_PAGO` — espejo del pago de la web, una fila por reserva web:

| Columna | Nota |
| --- | --- |
| `ID_WEB` (PK) | id de la reserva en la web → idempotencia del feed |
| `ID_RESERVA` | reserva local creada al importar; si ya está, el evento repetido solo actualiza el pago |
| `TOKEN`, `TOKEN_STATUS`, `TOKEN_VALID_UNTIL`, `TOKEN_FRANCHISE` | instrumento de garantía |
| `CARD_BRAND`, `CARD_LAST4`, `ESTADO_WEB`, `UPDATED_AT` | apoyo para el panel |

`TOKEN_VALID_UNTIL` se guarda como **texto ISO-8601**, tal cual lo envía la web: evita conversiones de
zona horaria y el mostrador lo muestra o lo reenvía sin tocarlo.

`WEB_SYNC_CURSOR` — fila única (`ID = 1`) con `REVISION` (BIGINT) y `UPDATED_AT`.

La migración usa el patrón del proyecto (`EXECUTE BLOCK` con guardas contra `RDB$RELATIONS` /
`RDB$INDICES`, sin `SET TERM`), así que es idempotente y la puede correr el runner.

---

## 5. Verificación ejecutada (29-nov-2026)

| Comprobación | Resultado |
| --- | --- |
| `npm run check` (svelte-check) | **0 errores, 0 warnings** |
| `npx vitest run` | **30 archivos, 279 tests en verde** |
| `npm run lint` (eslint) | **sin problemas** |
| `cargo test` / `cargo check --tests` | **no re-ejecutado en esta sesión** (el test de integración nuevo no se ha validado contra Firebird) |

> Nota de exactitud: el recuento de §1 de `Handsoff.md` (190/190 en 25 archivos) quedó desfasado; el
> número real hoy es 279/279 en 30 archivos.

---

## 6. Deuda y pendientes

- [ ] **Commitear la fase.** Todo está en el árbol de trabajo sobre `main`: `8` archivos modificados y
      `6` nuevos. Conviene una rama (`feat/fase-b-sync-web`) y commits separados (migración + Rust,
      cliente del feed, poller, UI) antes de que se mezcle con otros cambios.
- [ ] **Validar el Rust.** `cargo check --tests` y `cargo test --test sync_web_integration`; el módulo
      no se ha compilado en esta sesión.
- [ ] **Credenciales y URL por configuración.** `DEFAULT_WEB_SYNC_URL` sigue apuntando a
      `https://dinamo-rent-a-car.vercel.app/api/sync` y `DEFAULT_WEB_SYNC_TOKEN` es un **literal en el
      código** (`dinamo-desktop-sync-secret-2026`). Para producción: URL a
      `https://www.dinamorentacar.co/api/sync` (el cliente añade `/events`) y el token desde
      `localStorage`/configuración, sin secreto versionado. Mientras el literal exista, cualquiera con
      el instalador conoce el token que abre el feed.
- [ ] **Falta test del cliente TS.** Ni `syncWeb.ts` ni `syncWebPoller.ts` tienen tests de vitest; lo
      cubierto en esta fase es el lado Rust.
- [ ] **Dependencia de la Fase A.** Hasta que la web tenga la migración aplicada y desplegada, el feed
      responde `500`/`404` y el ciclo cae a `?pending=true` mostrando el aviso en `/reservas`.

---

## 7. Cómo probarlo

Con el feed de la web ya desplegado:

```bash
npm run check
npx vitest run
npm run tauri dev
```

En `/reservas`: comprobar que no aparece el banner de aviso, que «Sincronizar ahora» informa «Todo al
día» cuando no hay novedades, y que una reserva web nueva entra sola en menos de 30 s sin pulsar nada.
Para el token: una reserva web con pago tokenizado debe aparecer con su tarjeta en el panel de la
reserva local.

Si el feed no está disponible, el banner de `/reservas` muestra el motivo (`avisoFeedWeb`) y se limpia
solo cuando un ciclo completo vuelve a salir bien.
