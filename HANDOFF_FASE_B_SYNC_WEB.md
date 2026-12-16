# Handoff — Fase B de la sincronización Web → ERP

- **Fecha de corte:** 29 de noviembre de 2026
- **Última revisión:** 30 de noviembre de 2026 — ver **§6** (correcciones posteriores al cierre)
- **Repositorio:** `D:\dinamo_rent_tr` (`CORJAR-Computers/dinamo_rent_tr`)
- **Rama:** al cierre de la fase, `main` con los cambios en el árbol y **SIN COMMITEAR**; hoy la Fase B
  está mergeada (`PR #48`) y las correcciones de §6 viven en `fix/sync-web-poller-gaps` (commits
  `a122ae9` y `597bbfd`).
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

### Alcance del token (7-dic-2026)

`x-sync-token` autentica **solo** los endpoints de sincronización: `POST {base}` (ACK),
`GET {base}?pending=true`, `GET {base}?code=…` y `GET {base}/events`. No abre ninguna otra ruta del
servidor web.

Las tareas programadas —`/api/cron/p2p-check-pending`, `/api/cron/sync-feed-health` y
`/api/cron/purgar-fotos`— exigen **`Authorization: Bearer $CRON_SECRET`** y responden `401` si se
intentan disparar con el token del mostrador (separación de alcance: ese token lee reservas con PII y
datos de tarjeta, así que no debe además ejecutar tareas que mueven pagos o purgas). Este ERP no las
llama: las programa Vercel desde el `vercel.json` de la web.

`CRON_SECRET` **no** va en `config.ini`: ese fichero viaja a cada mostrador y quedaría legible en todos
los puestos. Si alguna vez hace falta un disparo manual, se pasa como variable de entorno puntual en
la máquina que lo haga, nunca versionado ni en el `.ini` de los mostradores.

---

## 2. Archivos

### Nuevos (sin rastrear en git)

| Archivo                                       | Papel                                                           |
| --------------------------------------------- | --------------------------------------------------------------- |
| `src/lib/api/syncWebPoller.ts`                | poller de 30 s, un solo ciclo en vuelo, aviso a oyentes         |
| `src-tauri/migrations/0029_sync_web_pago.sql` | `WEB_RESERVA_PAGO` (token espejo) y `WEB_SYNC_CURSOR`           |
| `src-tauri/src/services/sync_web.rs`          | `guardar_pago`, `obtener_pago`, `leer_cursor`, `guardar_cursor` |
| `src-tauri/src/repositories/sync_web.rs`      | acceso a Firebird de las dos tablas                             |
| `src-tauri/src/commands/sync_web.rs`          | comandos Tauri `sync_web_*`                                     |
| `src-tauri/tests/sync_web_integration.rs`     | test de integración del espejo de pago y el cursor              |

### Modificados

| Archivo                                                                         | Cambio                                                                                                                             |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `src/lib/api/syncWeb.ts`                                                        | `consultarEventos`, `sincronizarEventos` (cursor, importación por evento, `feedFallido`), proyección del pago a `WEB_RESERVA_PAGO` |
| `src/routes/+layout.svelte`                                                     | arranca/detiene el poller según la sesión (`$effect` sobre `session.isAuthenticated`)                                              |
| `src/routes/reservas/+page.svelte`                                              | «Sincronizar ahora» usa el mismo ciclo; banner `avisoFeedWeb`; `verificarPendientesWeb()` entra en la carga paralela               |
| `src-tauri/src/core/migrations.rs`                                              | registra `0029_sync_web_pago`                                                                                                      |
| `src-tauri/src/{commands,services,repositories}/mod.rs`, `src-tauri/src/lib.rs` | declara y registra los módulos y comandos nuevos                                                                                   |

---

## 3. Cómo funciona un ciclo

1. `+layout.svelte` llama `iniciarPollerSyncWeb(() => session.token)` cuando hay sesión; primer ciclo a
   los 2 s y luego cada `INTERVALO_POLLER_MS = 15 * 60_000` (15 min, para que Neon vuelva a
   dormir entre ciclos). Al cerrar sesión se detiene.
2. El tick se omite si `document.hidden` (pestaña en segundo plano) o si no hay sesión.
   Fuera de la ventana horaria de atención —`enVentanaPoller`, 04:30–21:30 hora local, cierre
   exclusivo— tampoco se consulta el feed: el temporizador se reprograma para las 04:30
   (`msHastaSiguienteDisparo`). «Sincronizar ahora» sigue funcionando a cualquier hora.
3. **Un solo ciclo a la vez:** si un tick llega mientras el anterior sigue en vuelo, se reutiliza esa
   misma promesa en lugar de solapar importaciones que podrían duplicar clientes.
4. `sincronizarEventos` lee el cursor (`WEB_SYNC_CURSOR`, fila `ID = 1`).
   - **Sin cursor guardado** (primera pasada tras actualizar el ERP): solo importa lo que la web marca
     `synced = false` y fija la línea base en la última revisión, para no reimportar el histórico que ya
     tiene su reserva local.
5. Por cada elemento del feed: importa o actualiza y **avanza el cursor** con la revisión del evento
   aunque falle —el error se registra en `errores` y el lote no se repite cada 30 s (ver §6.2). Al
   cerrar la página, el cursor salta a `nextSince` y se guarda en Firebird.
6. Cada ciclo notifica a sus oyentes (`suscribirCicloSyncWeb`), y `/reservas` recarga la tabla cuando
   hubo importaciones.

---

## 4. Base de datos (migración 0029)

`WEB_RESERVA_PAGO` — espejo del pago de la web, una fila por reserva web:

| Columna                                                         | Nota                                                                                    |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `ID_WEB` (PK)                                                   | id de la reserva en la web → idempotencia del feed                                      |
| `ID_RESERVA`                                                    | reserva local creada al importar; si ya está, el evento repetido solo actualiza el pago |
| `TOKEN`, `TOKEN_STATUS`, `TOKEN_VALID_UNTIL`, `TOKEN_FRANCHISE` | instrumento de garantía                                                                 |
| `CARD_BRAND`, `CARD_LAST4`, `ESTADO_WEB`, `UPDATED_AT`          | apoyo para el panel                                                                     |

`TOKEN_VALID_UNTIL` se guarda como **texto ISO-8601**, tal cual lo envía la web: evita conversiones de
zona horaria y el mostrador lo muestra o lo reenvía sin tocarlo.

`WEB_SYNC_CURSOR` — fila única (`ID = 1`) con `REVISION` (BIGINT) y `UPDATED_AT`.

La migración usa el patrón del proyecto (`EXECUTE BLOCK` con guardas contra `RDB$RELATIONS` /
`RDB$INDICES`, sin `SET TERM`), así que es idempotente y la puede correr el runner.

---

## 5. Verificación ejecutada (29-nov-2026)

| Comprobación                         | Resultado                                                                                           |
| ------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `npm run check` (svelte-check)       | **0 errores, 0 warnings**                                                                           |
| `npx vitest run`                     | **30 archivos, 279 tests en verde**                                                                 |
| `npm run lint` (eslint)              | **sin problemas**                                                                                   |
| `cargo test` / `cargo check --tests` | **no re-ejecutado en esta sesión** (el test de integración nuevo no se ha validado contra Firebird) |

> Nota de exactitud: el recuento de §1 de `Handsoff.md` (190/190 en 25 archivos) quedó desfasado; el
> número real al cierre de la fase fue 279/279 en 30 archivos.
>
> **Superada el 30-nov-2026:** tras los arreglos de §6 el recuento es 284/284 en 31 archivos (con
> `syncWeb.test.ts` ya en el repo).

---

## 6. Correcciones posteriores al cierre de Fase B (30-nov-2026)

Dos fallos del cliente del feed aparecieron al revisar el backfill con datos históricos reales. Ambos
viven en `src/lib/api/syncWeb.ts`, están cubiertos por `src/lib/api/syncWeb.test.ts` y se commitearon
sobre la rama `fix/sync-web-poller-gaps`: `a122ae9` (`fix(sync): vincular reservas historicas por
marca de origen y avanzar el cursor`) y, para el id huérfano de 6.1, `597bbfd` (`fix(sync): reimportar
reservas web cuyo pago apunta a una reserva local eliminada`).

### 6.1 Vínculo por marca de origen (`[ORIGEN: WEB - <código>]`)

- **Síntoma:** las reservas históricas con `desktopRef` legacy (`DESK-######`, anterior al ACK
  `RES-FB-<id>`) quedaban con `WEB_RESERVA_PAGO.id_reserva = NULL` en la primera pasada, y el primer
  evento nuevo de esa misma reserva creaba una **reserva duplicada** en Firebird.
- **Causa:** el único vínculo que se intentaba era el `desktopRef`. La búsqueda del backend
  (`repositories/reserva.rs`, `listar_con_filtros`) solo cubre nombre, placa y nacionalidad —nunca
  `observaciones`—, así que la marca que escribe `importarReserva` era invisible para el cliente.
- **Arreglo:** `idReservaLocalDeWeb` resuelve primero el `desktopRef` moderno y, si no hay, busca el
  código en un índice `código web → id local` construido una vez por ciclo desde la marca de origen de
  `reservaApi.listar()`. La reserva recién creada se anota en ese índice para que el evento no la cree
  otra vez si falla el guardado del pago.
- **Índice de un solo ciclo:** se descarta al empezar cada `sincronizarEventos` / `sincronizarReservas`
  (`olvidarIndiceOrigenWeb()`). Un TTL de 30 s se quedaba obsoleto dentro de la misma ventana, y
  reutilizarlo entre ciclos lo dejaba sin las reservas creadas por el ciclo anterior.
- **Sin id nulo:** en la primera pasada solo se persiste el pago si la reserva local quedó resuelta; una
  fila con `id_reserva` nulo marcaba la reserva como «importada» sin vínculo.
- **Id huérfano (`597bbfd`):** si la reserva local se elimina
  (baja lógica, invisible para `listar_reservas`), el `id_reserva` guardado apuntaba a una fila
  inexistente y la reserva web se saltaba para siempre. El índice guarda ahora también los ids vivos y
  `idReservaLocalVivo` valida tanto el `id_reserva` del pago como el `desktopRef`; sin vínculo vivo, la
  reserva se reimporta y el pago se reapunta al id nuevo.

### 6.2 El cursor avanza ante eventos fallidos

- **Síntoma:** un evento que lanzaba (p. ej. Firebird no disponible) detenía el cursor ahí y el ciclo
  siguiente —cada 30 s— volvía a pedir el mismo lote; en la primera pasada, todo el histórico.
- **Arreglo:** el cursor avanza una vez por evento (`syncRevision`) y una vez por página
  (`eventos.nextSince`), siempre con `Math.max` y aunque el evento falle. El fallo se registra en
  `errores` para corregirlo a mano, pero no se reencola; el resto del lote se aplica igual: un evento
  roto no impide importar los siguientes.
- **Corte del bucle:** sin avance real (`cursor <= desde`) o sin `hasMore`/`count`, el ciclo termina,
  para no entrar en bucle infinito si el servidor devolviera `hasMore` sin mover `nextSince`.
- **Qué NO cambia:** el flujo clásico `?pending=true` no usa cursor; si el feed falla, se sigue usando
  como respaldo tal cual.

### 6.3 Pruebas (30-nov-2026)

| Caso                                                                           | Test en `src/lib/api/syncWeb.test.ts`                                                           |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Histórico `DESK-*` vinculado por marca, sin duplicar al llegar un evento nuevo | «vincula la reserva histórica por su marca de origen y no la duplica al llegar un evento nuevo» |
| Fila de pago con `id_reserva` nulo escrita por la versión anterior             | «repara una fila de pago con id_reserva nulo escrita por la versión anterior»                   |
| Pago apuntando a una reserva local ya eliminada                                | «reimporta la reserva cuando el pago apunta a una reserva local ya eliminada»                   |
| Evento roto que no repite el lote ni bloquea al resto                          | «salta el evento que falla y avanza el cursor para no repetir el lote en cada ciclo»            |
| Pago perdido que no duplica la reserva (índice reconstruido por ciclo)         | «reconstruye el índice en cada ciclo: un pago perdido no duplica la reserva»                    |

Verificación ejecutada: `npx vitest run` → **31 archivos, 284 tests en verde**; `npm run check` →
**0 errores / 0 avisos**; `prettier --check` y `eslint` limpios en los archivos tocados. El test de
integración Rust (`sync_web_integration`) no se re-ejecutó: estos arreglos son solo de TypeScript.

---

## 7. Deuda y pendientes

- [x] **Commitear la fase.** _Resuelto:_ rama `feat/fase-b-sync-web` mergeada en `main` (`PR #48`, CI
      en verde). Al cierre de esta nota eran `8` archivos modificados y `6` nuevos en el árbol.
- [ ] **Validar el Rust.** `cargo check --tests` y `cargo test --test sync_web_integration`; el módulo
      no se ha compilado en esta sesión.
- [ ] **Credenciales y URL por configuración.** `DEFAULT_WEB_SYNC_URL` sigue apuntando a
      `https://dinamo-rent-a-car.vercel.app/api/sync` y `DEFAULT_WEB_SYNC_TOKEN` es un **literal en el
      código** (`dinamo-desktop-sync-secret-2026`). Para producción: URL a
      `https://www.dinamorentacar.co/api/sync` (el cliente añade `/events`) y el token desde
      `localStorage`/configuración, sin secreto versionado. Mientras el literal exista, cualquiera con
      el instalador conoce el token que abre el feed.
- [x] **Falta test del cliente TS.** _Resuelto:_ `src/lib/api/syncWeb.test.ts` cubre el backfill y el
      avance del cursor (ver §6.3). `syncWebPoller.ts` sigue sin tests propios.
- [ ] **Dependencia de la Fase A.** Hasta que la web tenga la migración aplicada y desplegada, el feed
      responde `500`/`404` y el ciclo cae a `?pending=true` mostrando el aviso en `/reservas`.

---

## 8. Cómo probarlo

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
