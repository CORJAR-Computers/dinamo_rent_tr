# Handsoff — Dinamo Rent ERP (Tauri + SvelteKit + Firebird)

> Última actualización: **2026-12-08** · Estado: **todos los módulos operativos, validación verde · PR #48 (`feat/fase-b-sync-web`) mergeado en `main` (`3bd12ea`): Fase B + `[web_sync]` en `config.ini` · release v1.2.4 en producción · auto-update activo · CI en Node 24**
>
> **Estado actual en 6 líneas (29-nov-2026):**
>
> - **Web (Fase A):** desplegada en producción (`https://www.dinamorentacar.co/api/sync/events`), migraciones Neon aplicadas y sonda cada 10 min activa en Vercel Pro.
> - **ERP (Fase B):** implementada en rama `feat/fase-b-sync-web` (**PR #48**, CI verde: `Validación` + `Smoke E2E`), migración `0029` (`WEB_RESERVA_PAGO`, `WEB_SYNC_CURSOR`) y lectura de URL/token desde `[web_sync]` en `config.ini` (sin secreto en código).
> - **Tests:** Vitest **279/279** (30 archivos), `svelte-check` 0 errores, `eslint` 0 errores, `sync_web_integration` **3/3**.
> - **Siguiente paso operativo:** el PR #48 ya está en `main`; publicar la release (ver [`RELEASE_CHECKLIST.md`](RELEASE_CHECKLIST.md)), configurar `[web_sync].token` en `config.ini` del mostrador (o `DINAMO_WEB_SYNC_TOKEN` en el entorno; la URL ya cae por defecto en `https://www.dinamorentacar.co/api/sync`) y luego rotar `DESKTOP_SYNC_TOKEN` en Vercel.
> - **Nota documental:** las entradas históricas siguientes se conservan como bitácora; los detalles de Fase B viven en [`HANDOFF_FASE_B_SYNC_WEB.md`](HANDOFF_FASE_B_SYNC_WEB.md).

> **Instalación limpia validada de punta a punta (11-08, noche):** se cerró el hueco del
> release v1.0.0 en equipos nuevos (la app se colgaba esperando una BD inexistente).
> 🐛 **Bug 1 — la BD no se creaba**: el driver Firebird embedded NO crea el `.fdb` al
> conectar, así que en un equipo limpio `create_pool` quedaba esperando para siempre. Fix
> (**commit `418575b`**): `create_pool` ahora crea la BD (y su directorio padre, p. ej.
> `%APPDATA%` recién creado) con `CREATE DATABASE` antes de abrir el pool. Tests:
> `create_pool_crea_la_bd_si_no_existe` y `create_pool_crea_el_directorio_padre_de_la_bd`
> (migraciones 11/11 · `cargo test` 54/54).
> 🐛 **Bug 2 (descubierto en la validación E2E) — las migraciones no viajaban en el
> instalador**: `run_migrations` lee los `.sql` de `CARGO_MANIFEST_DIR/migrations` (ruta de la
> máquina de build) y el bundle solo empaqueta `resources/firebird` → aunque la BD se creara,
> el arranque fallaría en un PC sin el repo. Fix: las 16 migraciones ahora van **embebidas en
> el binario** (`MIGRACIONES_EMBEDIDAS`, `include_str!` en `core/migrations.rs`); el runner usa
> el directorio si existe (dev: editar sin recompilar) y, si no, el fallback embebido. El test
> `embebidas_cubren_todos_los_sql_del_directorio` impide que la lista se desincronice.
> 🔬 **Validación E2E (equipo limpio simulado):** binario de desarrollo nuevo
> `verificar_instalacion_limpia` (`cargo run --features dev --bin verificar_instalacion_limpia`),
> mismo patrón que `sync_dev` — replica el arranque de producción sin Tauri: `AppConfig::load`
> (genera `config.ini`) → `create_pool` (crea la BD) → `run_migrations` con un **directorio de
> migraciones inexistente** (fuerza el fallback embebido) → `seed_admin` (ahora `pub`) →
> **login real** `admin`/`admin123` (Argon2 + sesión) → **2º arranque idempotente** (mismas
> versiones). Resultado: ✅ `INSTALACIÓN LIMPIA VALIDADA DE PUNTA A PUNTA` — BD desde cero, 16
> versiones registradas, admin sembrado, login OK. `seed_admin` se expuso como `pub` solo para
> poder llamarla desde el binario (misma función del arranque real).
> ✅ **Release build COMPLETADO (11-08, 22:25):** tras el corte de luz que mató el primer
> intento (el exe quedó en 19:50, anterior a los fixes de las 20:56), se relanzó
> `npm run tauri build` completo desacoplado (`Start-Process`) y terminó sin el `os error 32`.
> Artefactos en `src-tauri/target/release/bundle/`:
> **`nsis/DinamoRent_1.0.0_x64-setup.exe`** (23,8 MB) y **`msi/DinamoRent_1.0.0_x64_en-US.msi`**
> (35,4 MB) · `dinamo-rent.exe` relinkeado a las 22:25 (v1.0.0, 12,2 MB) con las **16
> migraciones embebidas verificadas** (grep de 0001/0005/0010/0016 en el binario). Suites
> validadas antes del build: `cargo test --lib` **43/43** · `migraciones_integration` **11/11**.
> 🐛 **Bug 3 (descubierto con Windows Sandbox, 12-08) — la app moría en equipos limpios sin
> el runtime VC++**: `create_pool` carga `fbclient.dll` por ruta, pero el loader de Windows NO
> busca las dependencias de ese DLL (msvcp140/vcruntime140, icu*) en la carpeta del propio
> fbclient.dll — solo en el dir de la app, System32, Windows, cwd y PATH. En un Windows limpio
> sin el runtime VC++ en System32, la carga falla con `LoadLibraryExW failed` (error 126) →
> panic → abort `0xc0000409`. En la máquina de desarrollo funciona porque el runtime está en
> System32; el Sandbox (y cualquier cliente con instalación limpia) no lo tiene. Fix:
> `SetDllDirectoryW(firebird/)` una vez por proceso en `create_pool` (`core/db.rs`) — añade la
> carpeta al orden de búsqueda y el loader encuentra msvcp140/vcruntime140 que **ya viajan en
> `firebird/` del instalador**, sin depender de instalar el redistribuible. No hace falta
> descargar el VC++ redist en las máquinas de los clientes. Validado en **Windows Sandbox**
> (Windows limpio, sin runtime en System32): instalador reconstruido (12-08 00:48) → smoke
> test **OPERATIVO** — BD creada (2.9 MB), proceso vivo a los 12 s, Login OK con admin sembrado.
> Reproducible con `scripts/dinamorent-sandbox.wsb` + `scripts/smoke-test-sandbox.ps1`
> (resultado en `scripts/smoke-result.txt`).
> 🚀 **Release v1.0.1 publicada (12-08):** [github.com/CORJAR-Computers/dinamo_rent_tr/releases/tag/v1.0.1]
> — instaladores `DinamoRent_1.0.1_x64-setup.exe` (NSIS, 20 MB) y `.msi` (31 MB) construidos
> **por CI** (workflow `release.yml`, disparado por el tag `v1.0.1`) con los fixes de
> instalación limpia ya fusionados en main. Notas de la release documentan el bug.
> 🚀 **Release v1.0.2 publicada (14-08):** [github.com/CORJAR-Computers/dinamo_rent_tr/releases/tag/v1.0.2]
> — instaladores `DinamoRent_1.0.2_x64-setup.exe` (NSIS, ~21 MB) y `.msi` (~31 MB)
> construidos por CI. Añade IVA por renta (checkbox, migración 0019), auto-cálculo de
> días/horas al cerrar, cambio de vehículo sin cerrar la renta y combos con búsqueda
> (§7.2/§7.3). `release.yml` ahora genera el **body de la release con changelog automático**
> (commits entre tags) y el kit de operaciones (`verificar-despliegue.ps1` a la v1.0.2),
> la plantilla de anuncio y el resumen ejecutivo quedaron actualizados.
> 🚀 **Auto-actualización implementada (14-08):** feature del updater de Tauri v2
> commiteada (`f87fa8a` + docs/tools) — la app (v1.0.3+) chequea el `latest.json` de GitHub
> Releases al arrancar (`UpdateDisponible.svelte`, modal «Actualización disponible» con
> Instalar ahora / Más tarde) y verifica la **firma minisign** contra la pubkey embebida
> antes de instalar (`tauri.conf.json` → `plugins.updater`; `release.yml` firma con
> `TAURI_SIGNING_PRIVATE_KEY`). Verificación E2E local en verde
> (`scripts/verificar-updater-e2e.sh`: firma real → `latest.json` → `check()` detecta la
> v1.0.3 → `download()` verifica firma + bytes idénticos; las versiones del fixture se
> derivan de `tauri.conf.json` para no quedar fijas). ✅ **Publicado (14-08):** el secret
> `TAURI_SIGNING_PRIVATE_KEY` quedó configurado (contenido de `~/.tauri/dinamorent.key`,
> respaldado fuera del repo) y la **release v1.0.3 salió firmada** — los `.sig` y el
> `latest.json` validan criptográficamente contra la pubkey embebida (Ed25519/BLAKE2b
> sobre los artefactos reales). Las instalaciones **v1.0.2 no tienen updater**: se
> actualizan una vez a mano a la v1.0.3 (ver `RELEASE_CHECKLIST.md` e
> `INSTALACION_OPERACIONES.md` §6).
> 🚀 **Releases v1.0.4 → v1.0.9 publicadas (14-08, diagnóstico y documento):** la cadena
> arrancó con la **v1.0.4** (diagnóstico en producción: el toast de errores de BD ahora
> muestra el detalle real de Firebird — SQLCODE/columna/lock — y el logging se activa en
> release escribiendo a `%APPDATA%\com.corjar.dinamorent\logs\app.log`, 5 MB por archivo
> con rotación conservada). Con eso se capturó el **-303 `conversion error from string ""`**
> al crear/modificar rentas → fix en la **v1.0.5** (`normalizar()` convierte montos vacíos a
> `"0.00"` antes del `CAST(? AS DECIMAL)` en rentas/reservas/autos + test de regresión).
> La **v1.0.6** trajo el documento y formulario: contrato a 2 hojas (tipografía), `+57`
> automático a celulares del encabezado, cláusula 4 con la multa en blanco, póliza de lucro
> cesante 40/50/70 mil y el **campo Gasolina** (migración 0020, columna
> `VALOR_GASOLINA`; se muestra en la orden). La **v1.0.8** corrigió el INSERT de rentas
> (placeholders 34=34 tras el -804 que apareció al crear rentas). La **v1.0.9** dejó el
> contrato en 2 hojas definitivo (logo 70px + encabezado compacto), verificado con el PDF
> real vía CDP (printToPDF + `verificar-paginacion.mjs`: 2 páginas Carta, pie «Página X de
> Y»). La v1.0.7 quedó saltada (INSERT roto, reemplazada por la v1.0.8).
> 🚀 **Releases v1.0.10 → v1.0.12 publicadas (14-08, afinado del contrato):** la
> **v1.0.10** subió el margen inferior del contrato a 16mm (antes 8mm) con interlineado
> 0.94 y `orphans/widows: 2` — el contenido de la hoja 2 llegaba al borde del área
> imprimible y la impresión física cortaba el final (cláusulas de la póliza, foto multa y
> firmas). La **v1.0.11** normalizó el kilometraje al leer (`km_limpio` en
> `repositories/renta.rs`): el `CAST(double AS VARCHAR)` de Firebird serializaba
> `42000.000000000000` y ahora imprime `42000` (orden de renta e inspecciones). La
> **v1.0.12** dio espacio amplio a las firmas del contrato (44px sobre cada línea, antes
> 10px — imposible firmar), compensado con espaciados internos (cláusula adicional
> 40→18px, títulos 3→2px) y verificado con el PDF real: sigue en 2 hojas Carta con las
> firmas completas.
> 🐛 **Hallazgo del CI (12-08) — el feature `linking` de rsfbclient rompía el build de
> release**: el release v1.0.0 **nunca había pasado por CI** (se publicó con artefactos
> locales) y el primer build en GitHub Actions fallaba en el linkeo de `dinamo_rent_lib.dll`
> con LNK2019/LNK1120 (símbolos `isc_*`/`fb_interpret` sin resolver). Causa: el feature por
> defecto `linking` de `rsfbclient` exige `fbclient.lib` en build time; localmente compilaba
> porque la máquina de desarrollo tiene el SDK de Firebird, el runner limpio de GitHub no.
> Fix (**commit `4a0721b`**): `rsfbclient = { default-features = false, features =
["dynamic_loading"] }` — el proyecto solo usa carga dinámica (`.with_dyn_load`),
> `linking` sobraba. Verificado localmente (`cargo build --release --lib` linkea sin él) y
> CI verde en el segundo intento → **v1.0.1 es el primer instalador verificado íntegramente
> por CI**, reproducible en cualquier runner sin SDK de Firebird.

> ℹ️ **Comportamiento del CI (13-08):** `ci.yml` usa `concurrency: { group:
workflow-ref, cancel-in-progress: true }` → un push nuevo a la misma rama **cancela el run
> en curso** del push anterior. En una cadena de pushes rápida, los commits intermedios
> aparecen como `cancelled` y solo el **tope de la rama** queda con run completo (por eso los
> runs por `head_sha` de commits intermedios salen vacíos/cancelled). Es intencional (ahorra
> minutos de CI en pipelines obsoletos). **Para verificar el CI: revisar el run del HEAD**
> (o del pull_request), no el de commits intermedios. `release.yml` (por tag) no usa
> concurrency. Detalle documentado también en un comentario del propio `ci.yml`.

> **Atribución comparendos↔rentas (11-08):** cada comparendo ahora responde **quién tenía el
> vehículo el día de la multa** — cruce con rentas (misma placa, rango
> `[fecha_recogida, devolución real o retorno]` que contiene la fecha de la infracción, sin
> rentas Canceladas; `ROW_NUMBER()` deduplica si hubiera solape). Se muestra como columna
> **«Quién lo tenía»** en `/comparendos`, en la **notificación imprimible** (`OrdenComparendo`) y
> en la nueva **vista por vehículo** `/autos/[placa]` (línea de tiempo de rentas y multas, botón
> «Historial» en Autos). El Agente SIMIT **persiste la atribución** al importar
> (`renta_del_dia` → `comparendos.id_renta`/`id_cliente`; la alta manual hace lo mismo) y la
> migración **0016** hace el backfill de los comparendos existentes (aplicada a la BD dev — con
> los datos actuales `atribuidos=0`: las 7 rentas activas no cubren las fechas de las 27 multas,
> hecho de los datos, no fallo). Validación: suite Rust ✅ (migraciones 9/9 con test del backfill,
> comparendos 5/5) · vitest ✅ · `svelte-check` 0/0 · `eslint` 0.

> **Publicado en origin/main (11-08):** el trabajo del Agente SIMIT de estos días quedó
> empujado a `github.com/CORJAR-Computers/dinamo_rent_tr` (rama `main`) como **6 commits
> temáticos**: `9561b2a` Fase 1 (jar persistente + siembra de sesión + token de una solución +
> `sync_dev`), `1e7bf80` fixes (fechas DD/MM/YYYY y pre-check de fecha antes de dedup),
> `1e53fd6` herramientas de monitoreo/test (`check-simit`, `watch-simit`, `test-check-simit`,
> `verificar-excel-simit`), `aa24a4c` docs (`SIMIT_MIGRACION_PYTHON_RUST.md`, Handsoff) y
> `43c2f93`/`d82de75` chores (.gitignore de artefactos del portal y del runtime Freebuff).
> Empuje **fast-forward limpio**: el remoto estaba en `c20875d`, sin divergencia — no hizo falta
> `--force`, y el commit único original `5457376` quedó reescrito en los 4 temáticos (recuperable
> en el reflog local). Verificado contra el servidor con `git ls-remote` y la API de GitHub
> (HEAD remoto = `d82de75…`, cadena de padres intacta). La suite completa validó el árbol en
> verde antes de publicar: `cargo test` ✅ (lib 80 passed + 1 ignored) · vitest **197/197** ·
> `svelte-check` **0/0** · `eslint` **0**. Detalle de cada commit en `SIMIT_MIGRACION_PYTHON_RUST.md` §4/§6.

> **Herramientas de monitoreo y test del Agente SIMIT (11-08):** tras la validación E2E, el
> monitoreo del portal quedó consolidado en `scripts/`:
>
> - **`check-simit.mjs`** (`npm run check:simit`) — ante un **401 sin token** ya no declara el
>   portal caído: corre una **sonda E2E con token real** (PoW de UNA solución, Fase 1) y solo
>   reporta operativo si la consulta responde 200. El flujo quedó cubierto por el test
>   **`scripts/test-check-simit.mjs`** (`npm run test:check-simit`): servidor local que simula el
>   gateway selectivo, verifica 401→sonda E2E→operativo y el token `[a]`, y también el caso
>   negativo (401 con token real → `micro_caido`). Opción nueva **`--multas`**: incluye
>   `microservicio.e2e` (totalPendiente + detalle por multa) en el JSON.
> - **`watch-simit.mjs`** (`npm run watch:simit`) — vigilante periódico que pasa `--multas`,
>   persiste el último total pendiente en `data/simit_watch/ultimo_total.json` y **alerta cuando
>   el total pendiente de la flota cambia** entre corridas (consola + log + `cambioTotal` en el
>   JSON final).
> - **Verificación del jar en el agente real** — convertida en test de integración `#[ignore]`
>   `jar_portal_real_captura_cookies_adc` (`services/simit.rs`): corre siembra + captcha contra el
>   portal real y falla si el jar no captura `aiovg_rand_seed` + `ADC_CONN_*` + `ADC_REQ_*`
>   (en verde: mismas cookies que la sonda Node).
>   Suite al cierre: `cargo test --lib` **37 passed + 1 ignored** · `test-check-simit` ✅ ambos
>   escenarios. Detalle y referencias en `SIMIT_MIGRACION_PYTHON_RUST.md` §4 y §6.

> **E2E del Agente SIMIT validada contra el portal real (11-08):** el microservicio de consulta
> volvió a estar operativo y se validó el flujo completo sobre la BD dev con un binario de
> desarrollo nuevo (`src-tauri/src/bin/sync_dev.rs`, `cargo run --features dev --bin sync_dev` —
> mismo camino que «Sincronizar ahora», sin Tauri). Resultado: **21/21 placas consultadas, 30
> registros encontrados, 27 comparendos reales insertados** (reporte totalPendiente $21.225.939
> sobre los 30 encontrados; **deuda real en BD tras dedup: $19.212.789** — ver
> `SIMIT_MIGRACION_PYTHON_RUST.md` §4 «Sonda vs BD dev»), 0 errores; **2ª corrida: 0 insertados /
> 30 duplicados** (dedup confirmado); **reporte HTML** en
> `data/informes_simit/simit_*.html` y **export Excel** verificado con
> `scripts/verificar-excel-simit.mjs` (mismo mapeo que el botón de `/comparendos`: 30 filas 1:1,
> total pendiente correcto). 🐛 **2 bugs reales encontrados y corregidos en `simit.rs`**: (1) el
> SIMIT envía `fechaComparendo` en **DD/MM/YYYY** y el mapeo solo aceptaba ISO → **las 30 multas
> reales se descartaban** (primera corrida con el código viejo: 0 insertados); `parsear_fecha_hora`
> ahora normaliza a ISO (tests nuevos). (2) una fecha malformada **abortaba toda la
> sincronización** porque `ya_existe` → `existe_duplicado` llama `parse_fecha` antes del
> pre-check; el pre-check se movió ANTES (intención original: omitir el registro, no abortar).
> 🗑️ **Sonda temporal eliminada** (`scripts/simit-sonda-fase1.mjs`): cumplió su ciclo y quedó
> reemplazada por el propio `scripts/check-simit.mjs`, actualizado el 11-08 — ante un 401 sin
> token corre la sonda E2E con token real y usa el **token de una sola solución** (el gateway
> rechaza el array completo con 401 y acepta `[:1]` con 200; las cookies ADC ya no son el gate de
> hoy — el jar queda como hardening). Verificado en vivo: `check-simit` → **SIMIT operativo**
> (exit 0). Tests: simit 14/14 · `comparendos_integration` 4/4 · `informeExcel` 6/6. Detalle en
> `SIMIT_MIGRACION_PYTHON_RUST.md` §4.

> **Fase 1 del Agente SIMIT (10-08, noche):** se comparó el contrato HTTP del agente Rust contra el
> servicio Python de referencia (**API-Runt-simit**, `D:\Proyectos\API-Runt-simit-main`, con
> `debug_response.json` exitoso) — documento completo: **`SIMIT_MIGRACION_PYTHON_RUST.md`**.
> Hallazgo principal: el agente ureq **no tenía jar de cookies** (feature `cookies` de ureq 2.12.1
> NO está en los defaults; el proyecto usaba solo `json`) y el gateway ADC exige la cookie de
> sesión → el 401 «No se puede definir la política de seguridad». Implementado en `simit.rs`: jar
> persistente (`cookie_store`), **siembra de sesión** con `GET https://www.fcm.org.co/` (una vez
> por proceso + re-siembra ante 401), **token PoW de una sola solución** (como el Python `[:1]`) y
> **reintento con token fresco tras 401** (el token parece de un solo uso). Validación: `cargo
check --lib` 0/0 · `cargo test --lib` **37/37** (5 tests nuevos: jar compartido entre peticiones,
> siembra deja la cookie en el jar, 401 clasificado como `Unauthorized` con body, recorte del
> token) · clippy sin warnings nuevos. E2E sigue pendiente solo por disponibilidad del micro.
> ⚠️ racha larga del `os error 32` de Defender durante el build (8+ fallos seguidos, incluso con
> target fresco — inusual; ver README §4).

> **Revisión visual en la app real (10-08, noche):** se lanzó el binario Tauri (debug) con
> WebView2 remote-debugging y se revisaron los pendientes vía CDP (script
> `scripts/review-pendientes.mjs`, capturas en `static/preview-shots/revision-*.png`):
> (1) ✅ **modal de inspección de rentas** (Salida y Entrada) abre y conmuta bien (renta #18);
> (2) ✅ **calendario** carga sin errores; (3) ✅ **panel Agente SIMIT** operativo con estado real
> (última corrida 10-08 08:46, reporte HTML generado, errores 401 por placa — portal caído,
> esperado). Audit: 0 desbordes de layout, 0 imágenes rotas, 0 errores de consola.
> 🐛 **bug de zona horaria encontrado y corregido**: `formatDate`/`formatDateTime` usaban
> `new Date('YYYY-MM-DD')`, que interpreta la fecha como medianoche UTC y en Bogotá (UTC-5)
> retrocedía un día («9 de ago» en vez de «10 de ago») → afectaba al panel SIMIT y a cualquier
> fecha ISO de la app. Fix: helper `parseDate` en `src/lib/utils/format.ts` que construye las
> fechas sin hora como **hora local** (tests: +2 de regresión en `format.test.ts`, invariante
> independiente de la zona horaria del entorno; suite 192/192, `check` 0/0, `lint` 0).

> **Reintento SIMIT (10-08, tarde):** se recreó el test temporal y se re-verificó con el código ya
> corregido (headers Origin/Referer). El **microservicio de consulta sigue caído**: captcha PoW OK,
> consulta 401 de gateway en todas las placas, página principal 503, `simit2.fcm.org.co` 503 y
> `smbackoffice.fcm.org.co` inalcanzable → toda la infra SIMIT está caída salvo el captcha. BONUS:
> el preflight OPTIONS del endpoint expone un **WADL** (Jersey 2.32) que confirma el contrato del
> microservicio: recurso único `estadocuenta/consulta` POST JSON (método `findEstadoCuenta`), sin
> parámetros de auth en la API → el 401 viene de un gateway de seguridad EXTERNO que no logra
> «definir la política de seguridad» (coherente con el 503 general). La E2E sigue pendiente solo
> por disponibilidad del servidor.

> **Validación SIMIT contra el portal real (10-08, mañana):** por primera vez se probó el flujo HTTP
> real (el captcha qxcaptcha volvió a responder; el microservicio de consulta NO). Resultados:
> (1) ✅ el **captcha PoW se resuelve** contra el servidor real — el riesgo de **TLS fingerprinting NO
> se materializó** (probado con ureq/rustls, Node/undici y curl); (2) ✅ el **formato del token es 1:1
> con la referencia** manavarrp/SimitConsulta (`HashHelper.cs` + `captcha.ts`: orden
> question/time/nonce, array JSON, epoch UTC — verificado con test temporal y replicado en Node);
> (3) 🐛 **bug de contrato encontrado y corregido**: faltaban los headers `Origin: https://www.fcm.org.co`
> y `Referer: https://www.fcm.org.co/` (+ `Accept`, `Accept-Language`) que la referencia documenta como
> obligatorios («Sin Origin y Referer el servidor rechaza la petición») → añadidos en
> `services/simit.rs` (`con_headers_browser()`, aplicado a captcha y consulta; 9/9 tests unitarios
> verdes); (4) ❌ el **microservicio de consulta sigue caído**: página principal `503
Server-unavailable!` y el endpoint de consulta responde `401 {"codigo":5,"descripcion":"Autenticación
fallida: Acceso denegado. No se puede definir la política de seguridad."}` a **CUALQUIER** petición
> (con token válido de Rust, de Node/undici, o sin token) → fallo del gateway/auth, NO del contrato.
> La verificación end-to-end (insertar/dedup, sync de estado, reporte HTML, Excel) sigue pendiente
> hasta que el microservicio vuelva. Nota del gateway: expone auth por headers `token`/`ticket`
> (CORS `Access-Control-Allow-Headers`) y setea cookies ADC (`ADC_CONN_*`/`ADC_REQ_*`) — posible
> requisito adicional cuando el servicio esté arriba. Ver §3 (tarea PRIMERO en curso).

> **Agente SIMIT (09-08, tarde):** nuevo agente que consulta los comparendos/multas de toda la
> flota en el portal del SIMIT cada 2 h (configurable en `[simit]` de `config.ini`) mientras la
> app esté abierta. Resuelve el **captcha Proof-of-Work** de `qxcaptcha.fcm.org.co` (nonces
> primos cuyo SHA256 de `{"question":q,"time":t,"nonce":n}` empiece con `0000`, ×dificultad) y
> consulta el microservicio interno de `consultasimit.fcm.org.co` (contrato reconstruido por
> ingeniería inversa, ver referencia `manavarrp/SimitConsulta`). Los comparendos **nuevos** se
> insertan como Pendiente en `comparendos` deduplicando por el **número oficial** (columna nueva
> `numero_comparendo`, migración **0015**) o placa+fecha+monto; si el SIMIT reporta pagado un
> comparendo ya registrado, la BD **converge a Pagado**; al final genera un **reporte HTML
> imprimible** en `data/informes_simit/simit_*.html` y emite el evento `simit-sync-complete`.
> UI: panel «Agente SIMIT» en `/comparendos` (estado, última corrida, «Sincronizar ahora» y
> «Descargar Excel»). Detalle en §2. **Advertencia para mañana: el portal SIMIT estuvo caído
> («Server-unavailable») durante todo el desarrollo → el flujo HTTP real NO se probó de punta
> a punta**; el contrato se implementó fiel al código de referencia y hay riesgo de TLS
> fingerprinting en el captcha (ver §3, primera tarea pendiente).

> **Números de contrato secuenciales (08-08):** la renta ahora tiene `no_contrato`, un número
> de contrato **secuencial e independiente del id** de la renta, generado por el generator
> Firebird `GEN_RENTA_NO_CONTRATO` (migración `0003_no_contrato.sql`): el INSERT usa
> `NEXT VALUE FOR` (atómico, sin trigger) y la migración hizo backfill de las rentas existentes
> con `GEN_ID()` (columna `NOT NULL`, índice único `ix_rentas_no_contrato`). Se muestra con
> formato **`C-####`** (padding a 4, p. ej. `C-0042`) en los tres lugares: **listado de rentas**
> (columna «Contrato», con el id interno como subtexto), **orden de renta** (encabezado y pie)
> y **contrato imprimible** (`CONTRATO Nº: C-0042`). Viaja en la API como `noContrato`.

> **Avances del 07-08 al 08-08 (post-handsoff):** `reservas.test.ts` creado, documentos
> imprimibles de Reserva y Comparendo, Informes refactorizado a **rango de fechas**
> (`fecha_inicio`/`fecha_fin`) en vez de mes calendario, y **papel Carta/Letter para todos los
> documentos** (en Colombia el tamaño comercial es Carta, no A4). El contrato de renta pasó a
> ser un **documento independiente** (no embebido en la orden): `ContratoRenta.svelte` reescrito
> con el texto legal real de `Contrato_Dinamo.docx` (14 cláusulas + póliza + firmas) e impresión
> multi-página con el nuevo util `imprimirDocumento()` (clon al body, evita el recorte del
> `position: fixed`). Detalle en las secciones 2 y 3.

> **Consolidación de índices y migraciones (09-08):** serie de migraciones **0001-0014**
> (0001-0004 idempotentes, 0005-0009 auto-reparables, 0010-0013 de consolidación de índices:
> dedup `IX_`/`IDX_`, redundantes con las FKs, subsumidos por compuestos y el último
> `IX_AUDITORIA_USUARIO`, y **0014 de limpieza de tablas residuales de test** con guard de
> esquema exacto + `RDB$RELATION_TYPE = 0`, ver §5.2). Resultado verificado sobre la BD dev: **0 índices duplicados, 0
> subsumidos** (esquema canónico en README §Migraciones), `SET PLAN ON` sin full scans nuevos
> (placa → FK `RDB$FOREIGN38/34/36`; estado → compuestos) y `gstat -i` con **−17% de páginas de
> índice**. Además, el `os error 32` de cargo quedó resuelto con exclusiones de Windows
> (Defender + índice; ver README) y el ciclo completo `cargo test` + `npm run tauri dev` corre
> verde. Ciclo de trabajo de migraciones en la sección 5.

---

## 1. Estado general

Proyecto de renta de vehículos: frontend **SvelteKit 5** (`src/`), backend **Tauri/Rust**
(`src-tauri/`) con **Firebird 5** embebido y pool `r2d2` (`rsfbclient`).

| Validación                     | Resultado                                                                                                                     |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Vitest (frontend)              | **279/279** en 30 archivos                                                                                                    |
| `npm run check` (svelte-check) | **0 errores / 0 warnings**                                                                                                    |
| `npm run build` (vite)         | ✅                                                                                                                            |
| `cargo test` (Rust)            | ✅ unit + integraciones por módulo (`sync_web_integration` 3/3)                                                               |
| `cargo check --tests`          | ✅ 0 errores                                                                                                                  |
| `cargo clippy --lib`           | ✅ código nuevo limpio; quedan 6 warnings pre-existentes (migrations.rs ×2, informe.rs ×1, renta.rs ×2, services/renta.rs ×1) |
| `npm run lint`                 | ✅ **0 problemas**                                                                                                            |

**Regla crítica de rsfbclient:** solo implementa `FromRow` para tuplas de **≤26 elementos**
y `IntoParams` para tuplas de **≤15**. Cualquier SELECT largo debe partirse en dos consultas
(ver `repositories/renta.rs`: `SELECT_COLS_A` + `SELECT_COLS_B`) y los INSERT usar el macro
`params!` (posiciónal, longitud libre).

> **Sincronización Web → ERP (29-nov-2026):** la Fase B (feed incremental cada 30 s, cursor en
> Firebird, token de garantía en `WEB_RESERVA_PAGO` y lectura de `[web_sync]` desde `config.ini`)
> quedó commiteada en `feat/fase-b-sync-web` (**PR #48**, CI en verde). Traspaso completo en
> [`HANDOFF_FASE_B_SYNC_WEB.md`](HANDOFF_FASE_B_SYNC_WEB.md), procedimiento de release en
> [`RELEASE_CHECKLIST.md`](RELEASE_CHECKLIST.md) y resumen en §8.
> **Superado el 30-nov-2026:** sobre la Fase B ya mergeada se corrigieron dos fallos del cliente del
> feed —vínculo de los históricos por la marca `[ORIGEN: WEB - <código>]` y cursor que avanza aunque un
> evento falle— commit `a122ae9` en `fix/sync-web-poller-gaps`; detalle en §6 del handoff.

---

## 2. Módulos implementados (5 pendientes → 5 completos)

### ✅ Rentas (`/rentas`)

- **Backend:** `repositories/renta.rs` (CRUD + pagos + inspecciones, consulta dividida 26+15),
  `services/renta.rs` (totales con impuesto `business.impuesto_porcentaje`, cierre con
  devolución real, pagos/abono/saldo, inspecciones Salida/Entrada, cancelación),
  `commands/renta.rs`, registrado en `lib.rs`. Config: `business.impuesto_porcentaje=19` en `config.ini`.
- **Frontend:** `api.ts` (`rentaApi`), `+page.svelte` (listado con filtros, modal crear/editar con
  calculadora en vivo, modal cierre, modal pago, modal inspección con toggle Salida/Entrada),
  `OrdenRenta.svelte` (documento imprimible **Carta** con desglose completo, pagos, inspecciones).
  La impresión obtiene el detalle con `obtener_renta` (el listado no incluye pagos/inspecciones).
  **Impresión:** el modal de la orden tiene botón «Ver contrato (Carta)» que abre el contrato
  como **documento independiente** (modal propio).
- **Número de contrato:** campo `no_contrato` secuencial e independiente del id
  (generator `GEN_RENTA_NO_CONTRATO`, asignado en el INSERT con `NEXT VALUE FOR`; migración
  `0003_no_contrato.sql` con backfill + índice único). El frontend lo recibe como `noContrato`
  y el contrato imprimible lo muestra en «CONTRATO Nº».
- **Tests:** `tests/rentas_integration.rs` (8, incl. creación con abono inicial → saldo = total − abono,
  `no_contrato` secuencial +1 e independiente del id, edición de renta cerrada con recálculo y
  extensión de horas/días) · `src/routes/rentas/rentas.test.ts` (11,
  incl. impresión con pagos/inspecciones y apertura del contrato como documento independiente).
- **Nota:** la tabla `rentas` **no tiene `updated_at`** (solo `created_at`); los UPDATE no lo usan.
  No se debe agregar `updated_at = CURRENT_TIMESTAMP` a UPDATEs de `rentas`.
- **Edición de rentas cerradas** (solo Administrador): `RentaCierreEditDatos` permite corregir
  errores de digitación post-cierre. Campos editables: `valor_dia`, `valor_hora_extra`,
  `dias_calculados`, `horas_extras`, `descuento`, `observaciones` (motivo obligatorio).
  `RentaService::editar_cerrada()` reconstruye subtotal/impuestos/total/saldo con los valores
  (originales o editados), preserva el abono y registra auditoría detallada ANTES→DESPUÉS.
  Comando `editar_renta_cerrada` con `require_eliminacion`. Botón «Editar» visible solo en
  rentas con estado `Cerrada` y usuarios con permiso de eliminación.
- **Extensiones acumulables** (migración `0024_extensiones_renta.sql`): tablas de historial
  `extensiones_renta` (tipo horas/días, cantidad, valor_unitario, valor_total, observaciones,
  usuario, created_at). `RentaService::extender()` valida renta Activa, calcula nuevo retorno,
  acumula `horas_extras`/`dias_calculados` y `valor_dia_extra`, recalcula totales y registra
  auditoría `EXTENSION RENTA`. Múltiples extensiones son acumulables y cada una se persiste
  en el historial. Comando `extender_renta` + `listar_extensiones_renta`. Frontend: botón «Extender»
  (+) en rentas activas, modal con selector de tipo, cantidad, valor unitario, preview del
  nuevo retorno y tabla de historial de extensiones previas.
- **Checkbox «Cobrar Horas Extra»** (migración `0026_cobrar_horas_extra.sql`): campo `cobrar_horas_extra`
  (default 1) en tabla `rentas`. Controla si las horas extras se cobran al cierre o se otorgan
  como cortesía al cliente. Cuando está desactivado, `horas_extras = 0` en el cálculo del
  `subtotal` (tanto en `calcular_totales` al crear/editar como en `cerrar` al devolver).
  Frontend: checkbox en formulario de creación (default activo); `recalcularDias` y `calcularCierre`
  respetan el flag. Resuelve el bug donde `valor_hora_extra` se sumaba al total desde la creación.
- **Tests:** `tests/rentas_integration.rs` (14, incl. `renta_editar_cerrada_recalculo_totales`,
  `renta_extender_horas_y_dias` y cobrar_horas_extra) · `src/routes/rentas/rentas.test.ts` (16).

### ✅ Comparendos (`/comparendos`)

- **Backend:** `repositories/comparendo.rs`, `services/comparendo.rs` (valida placa existente en
  autos, estados Pendiente/Pagado, `marcar_pagado`), `commands/comparendo.rs`.
- **Frontend:** `api.ts` (`comparendoApi`), `+page.svelte` (filtros por estado/placa, CRUD, marcar pagado,
  **modal imprimible** con `OrdenComparendo.svelte`).
- **Tests:** `tests/comparendos_integration.rs` (4) · `src/routes/comparendos/comparendos.test.ts` (8).

### ✅ Agente SIMIT (comparendos automáticos por placa)

- **Backend:** `services/simit.rs` —
  - `resolver_captcha()`: `POST https://qxcaptcha.fcm.org.co/api.php` (form `endpoint=question`)
    → `{error, data:{question, recommended_difficulty}}`; PoW: `difficulty` nonces primos cuyo
    SHA256 hex de `{"question":q,"time":t,"nonce":n}` empiece con `0000` → token = array JSON
    de los objetos de verificación. Dependencia HTTP nueva: **`ureq` 2.12** (features `json`).
  - `consultar_placa(placa)`: `POST https://consultasimit.fcm.org.co/simit/microservices/
estado-cuenta-simit/estadocuenta/consulta` con `{"filtro":placa,"reCaptchaDTO":{"response":
token,"consumidor":"1"}}` → `multas[]` (comparendo, numeroComparendo, valorPagar,
    estadoComparendo, fechaComparendo, organismoTransito, infracciones[]). Se conservan
    comparendos y multas; estado mapeado (PAGA*/COBR* → «Pagado»; resto → «Pendiente»).
  - `sincronizar()`: lista `AutoRepository::placas_activas` (**excluye Vendido/Baja**), consulta
    cada placa con `simit.polite_delay_ms` (2,5 s) de espera, **deduplica** por
    `numero_comparendo` (fallback placa+fecha+monto, solo registros activos) y **sincroniza
    estado**: si el SIMIT reporta pagado un número ya registrado → `marcar_pagado_por_numero`.
    Las observaciones llevan trazabilidad (`Importado SIMIT (Comparendo|Multa) · N° … · organismo · código · descripción`).
    **Atribución**: al insertar un comparendo nuevo se resuelve la renta del día
    (`ComparendoRepository::renta_del_dia`) y se persiste `id_renta`/`id_cliente` — la base del
    cruce comparendos↔rentas (columna «Quién lo tenía», vista `/autos/[placa]` y notificación
    imprimible; backfill de los existentes en la migración **0016**).
  - Reporte: **HTML imprimible** en `data_dir/simit_report_dir/simit_AAAAMMDD_HHMM.html` con
    tarjetas de resumen, tabla (🆕 = nuevo en la BD) y errores por placa. `total_pendiente` =
    suma de **todos** los registros pendientes encontrados (no solo los nuevos).
  - Scheduler: hilo de fondo lanzado en `setup()` de `lib.rs` — la **primera corrida** espera
    `simit.start_delay_minutes` (default **10 min**; 0 = inmediata) para no competir con el
    arranque de la app, y después corre cada `simit.interval_hours` (2 h). **Chequeo DNS previo**
    a cada corrida (`portal_simit_accesible()`, espejo de `scripts/check-simit.mjs`): si los
    subdominios del portal no resuelven (SIMIT caído), la corrida se omite al instante y la
    siguiente consulta es en el ciclo normal (evita timeouts de 30 s por placa). Reintento a los
    60 s solo si falla a nivel de BD; errores por placa (SIMIT caído) se registran y la
    siguiente corrida es en el ciclo normal. Emite `simit-sync-complete` con el
    `ResultadoSincronizacion` serializable.
  - Concurrencia: claim **atómico** (`AtomicBool::compare_exchange`, `claimar()/liberar()`) para
    que la corrida programada y la manual nunca se solapen.
- **Comandos:** `commands/simit.rs` — `simit_sync_status` (estado en memoria: habilitado,
  intervalHours, ejecutando, última sincronización + resultado/errores) y `simit_sync_now`
  (async + `spawn_blocking`, las operaciones de BD son síncronas). Ambos pasan por `run_sync`,
  que incluye el **fast-fail DNS** (`portal_simit_accesible`): si el portal no resuelve,
  «Sincronizar ahora» falla al instante con un mensaje claro en vez de gastar timeouts de 30 s
  por placa. Estado manejado por Tauri vía `EstadoAgenteSimitManaged` (no amplía `AppState` →
  no toca los tests de integración).
- **Migración `0015_comparendo_numero_simit.sql`:** `comparendos.numero_comparendo VARCHAR(30)`
  - índice `IX_COMPARENDOS_NUMERO` (guards RDB$, idempotente). **YA aplicada a la BD dev**
    (vía test temporal `aplicar_migraciones_dev_temporal.rs`, eliminado después).
- **Config `[simit]`** (defaults en `core/config.rs` + `data/config.ini.example`): `enabled=true`,
  `interval_hours=2`, `polite_delay_ms=2500`, `report_dir=informes_simit`,
  `start_delay_minutes=10` (retraso de la primera corrida tras el arranque; 0 = inmediata).
- **Frontend:** `api.ts` (`simitApi` + tipos `RegistroSimit`/`ResultadoSincronizacion`/`InfoAgenteSimit`,
  con `startDelayMinutes` y `proximaSincronizacion`), `+page.svelte` de comparendos: panel con
  estado, última y **próxima corrida** (primera corrida tras `startDelayMinutes`), botón
  «Sincronizar ahora», «Descargar Excel» (reusa `exceljs`, columna «Nuevo»), escucha de `simit-sync-complete` con
  cleanup (`UnlistenFn`), y el formulario conserva `numeroComparendo` al editar (no rompe la deduplicación).
- **Tests:** 9 unit en `services/simit.rs` (sha256, primos, formato del JSON de verificación,
  PoW → nonces válidos crecientes, mapeo de estados, parseo de fechas/horas incl. ISO con `T`,
  mapeo de la respuesta completa, observaciones, escape HTML) · `comparendos_integration.rs` +1
  (round-trip de `numero_comparendo`, dedup por número y placa+fecha+monto, sync de estado,
  soft-delete excluye del dedup) · frontend: factories de `comparendos.test.ts` y
  `alertas.test.ts` actualizados con `numeroComparendo`.
- **Validación real (10-08 al 11-08, ver notas al inicio):** el 10-08 se probó el flujo HTTP por
  primera vez — ✅ captcha PoW aceptado (sin TLS fingerprinting), ✅ token 1:1 con la referencia,
  🐛 headers `Origin`/`Referer` añadidos (`con_headers_browser()`), ❌ micro caído ese día (401 a
  toda petición + 503). El **11-08 el micro volvió** y la E2E quedó **validada**: 21/21 placas,
  27 comparendos reales insertados (dedup en 2ª corrida: 0 nuevos / 30 duplicados), reporte HTML
  - Excel verificados; 🐛 **2 bugs corregidos** (fechas `fechaComparendo` en **DD/MM/YYYY** — las
    multas se descartaban — y orden del pre-check de fecha que abortaba la sincronización). Ver §3.

### ✅ Alertas (`/alertas`)

- **Sin backend nuevo:** consolida `autoApi.alertas` (vencimientos SOAT/tecno-mecánica/extintor/
  batería), `mantenimientoApi.alertasKm`, rentas activas por vencer (retorno ≤3 días) y comparendos
  pendientes. Filtro "solo críticas" + refrescar.
- **Tests:** `src/routes/alertas/alertas.test.ts` (4).

### ✅ Calendario (`/calendario`)

- **Sin backend nuevo:** `utils/calendario.ts` (funciones puras: `celdasDelMes` con semana
  iniciando lunes, `rangoCubreDia`, `detectarSolapamientos`). Página mensual con chips de renta
  (azul) / reserva (ámbar), conflicto en rojo, panel de detalle por día.
- **Tests:** `src/lib/utils/calendario.test.ts` (7) · `src/routes/calendario/calendario.test.ts` (5).

### ✅ Informes (`/informes`)

- **Backend:** `repositories/informe.rs` (sumas por **rango de fechas** `inicio`/`fin` con
  comparación directa en fechas + consultas por placa para utilidad), `services/informe.rs`
  (balance = pagos + abonos reservas − gastos − mantenimiento − comparendos; **utilidad por
  vehículo** = ingresos − costos por placa, ordenada desc), `commands/informe.rs`
  (`informe_mensual` con `fecha_inicio`/`fecha_fin` requeridos — ya no es por mes/año).
  **Optimización (Bloque 1):** los 6 totales del rango se consolidan en una sola query
  `UNION ALL` (`totales_rango`) y los 6 movimientos por placa en otra (`movimientos_por_placa`).
  El informe mensual pasa de **13 a 5 round-trips**. El comando `informe_mensual` es `async`
  con `spawn_blocking` para no bloquear el event loop de Tauri.
- **Frontend:** `api.ts` (`informeApi.mensual(sessionId, fechaInicio, fechaFin)`), `+page.svelte`
  (selector de **rango de fechas** con Fecha inicio/Fecha fin, tarjetas de balance, desglose por
  categoría con barras, tabla de rentas del rango, **tabla de utilidad por vehículo** con barras
  de rentabilidad y conteo rentables/en pérdida, **Imprimir/PDF** y **exportar `.xlsx` real**
  con SheetJS vía `utils/informeExcel.ts` — título/periodo, encabezados con color, formato de
  moneda `#,##0`, anchos de columna y totales en negrita).
- **Tests:** `tests/informes_integration.rs` (3, incl. utilidad = ingresos − costos y orden desc)
  · `src/routes/informes/informes.test.ts` (6, incl. que envía las fechas seleccionadas al backend).
- **Nota (semántica del reporte):** los abonos de reserva cuentan como ingreso y, si además se
  registran como pago de la renta resultante, se cuentan dos veces (coherente con el balance;
  el esquema no permite evitarlo). Pagos se imputan por su fecha; abonos, por la fecha de
  recogida de la reserva.

### ✅ Reservas — impresión (`OrdenReserva.svelte`)

- **Frontend:** `+page.svelte` de reservas incluye botón imprimir que abre modal con
  `reports/OrdenReserva.svelte` (orden **Carta** con itinerario, tarifas, saldo pendiente,
  firmas). Misma mecánica de impresión que Rentas (`imprimirDocumento()` + `.print-area`).
- **Tests:** `src/routes/reservas/reservas.test.ts` (2) — listado con estado y estado vacío.

### ✅ Contrato de renta (`ContratoRenta.svelte`)

- **Frontend:** `reports/ContratoRenta.svelte` — **documento independiente** de la orden de
  renta, en **papel Carta/Letter**. Texto legal real tomado de `Contrato_Dinamo.docx` (fuente
  de verdad): 14 cláusulas completas (objeto, estado del vehículo, pagos y garantías, plazo,
  obligaciones, compromisoria, penal, terminación, responsabilidad, lucro cesante, factura,
  daños a terceros, cobertura de póliza, fotomultas) + tabla del vehículo + póliza de lucro
  cesante con casillas + firmas ARRENDADOR/ARRENDATARIO + pie con datos de contacto. Se abre
  desde el botón «Ver contrato (Carta)» del modal de impresión de rentas.

### ✅ Impresión unificada (`utils/imprimir.ts` + `app.css`)

- **Bug corregido:** dos `.print-area` anidados (orden + contrato) con `position: fixed` en
  `@media print` → el contrato interno ganaba y solo se imprimía el contrato (y en 1 página
  recortada).
- **Solución:** `imprimirDocumento()` clona el `.print-area` a un contenedor raíz del `<body>`
  (`.print-clone`) fuera de la cadena de overflow del Modal, activa `body.printing-clone` y
  llama a `window.print()`. El clon fluye en posición estática → el navegador pagina de forma
  natural (contrato = 4 páginas Carta, orden = 2). Espera `document.fonts.ready` e imágenes
  antes de imprimir y limpia con `afterprint`.
- **Bug corregido en revisión (página 1 en blanco):** el clon se insertaba con `appendChild`
  (al final del `<body>`), y el layout de la app (sidebar + main) oculto con
  `visibility: hidden` —que **sí ocupa espacio**— consumía la primera hoja del PDF, dejándola
  en blanco y desplazando el documento a la página 2. Ahora el clon se inserta con
  `prepend` (primer hijo) y el CSS oculta el resto del layout con `display: none`
  (`body.printing-clone > *:not(.print-clone)`), no solo con `visibility`.
- **CSS:** `@page { size: letter }` (Carta, margen 0) + reset de contenedores con scroll propio
  (`max-height: none; overflow: visible`) para que tablas largas (p. ej. informes) no se
  recorten. Páginas migradas: rentas, reservas, comparendos, informes.

### ✅ Backups de la BD (`/backups` — Fase 8 del plan, completa el 19-08)

- **Backend:** `services/backup.rs` — scheduler automático en `[backup] schedule_times`
  (4 horarios por defecto: 09:00, 13:00, 19:00, 23:00, revisado cada `check_interval_ms`),
  rotación a `backup_max_copies` (10), **cifrado opcional** AES-256-GCM por chunks de 1 MiB
  (PBKDF2-SHA256 100k iteraciones, salt aleatorio de 16 B prefijado, magic `DRENC-01`;
  `encryption_enabled`/`encryption_password`) y **restauración** (staging descifrado/copia +
  `gbak -r` a temporal + rename atómico con reintentos; la app se relanza con
  `--restaurar-backup=<staging>` y el swap ocurre en el arranque, antes de abrir el pool).
  `commands/backup.rs` — `backup_estado`, `backup_ahora` y `backup_restaurar` (solo
  Administrador: los backups contienen TODA la BD).
- **Frontend:** `api.ts` (`backupApi`), `+page.svelte` en `/backups` — crear manual, estado
  (horarios, próxima/última corrida, última restauración, cifrado), listado de copias con
  tamaño y badge de cifrado, y **restaurar** (confirmación + contraseña si la copia está
  cifrada; la app se reinicia sola). Ítem «Backups» en ADMINISTRACIÓN del menú lateral y en
  la paleta Ctrl+K.
- **Tests:** 19 unitarios en `backup.rs` (formato/rotación/horarios/cifrado roundtrip y
  manipulación/staging/rename/reintentos) + `tests/backup_integration.rs` (4, con **gbak real**
  contra una copia de la BD: `.fbk` no byte-a-byte del `.fdb`, roundtrip cifrado, restauración
  plana y cifrada validadas abriendo un pool sobre la BD restaurada).
- **Nota:** el motor Embedded abre el `.fdb` en exclusiva por proceso → con la app corriendo
  la vía operativa del scheduler es el **fallback de copia** (el tradeoff ya documentado en
  `DEPLOYMENT_CLIENTES.md` §4.1); **restaurar exige reiniciar** la app (el swap ocurre al
  arrancar). Copy/rename/rotación llevan reintentos ante sharing violations transitorias
  (Windows Defender, fix `d28d796`).

---

## 3. Pendiente / mejoras sugeridas

- [x] **PRIMERO — Probar el Agente SIMIT contra el portal real.** _HECHO el 11-08 — E2E validada
      contra el portal real: 27 comparendos insertados (BD dev), dedup en 2ª corrida, reporte HTML +
      Excel verificados, 2 bugs corregidos (fechas DD/MM/YYYY y orden del pre-check) — resumen en la
      nota de portada y detalle en `SIMIT_MIGRACION_PYTHON_RUST.md` §4. Herramientas:
      `cargo run --features dev --bin sync_dev` (sincronización E2E sin Tauri, dump JSON en
      `data/simit_watch/sync_result.json`), `node scripts/verificar-excel-simit.mjs` (valida el
      export Excel contra el resultado) y el monitoreo/test de hoy (`check-simit` con sonda E2E y
      `--multas`, `watch-simit` con alerta de total, `test-check-simit`, test `#[ignore]` del jar) —
      resumen en la nota de portada._ Historial: el 10-08 se probó el flujo HTTP real por
      primera vez (el captcha qxcaptcha volvió a estar arriba):
      (1) ✅ **captcha PoW aceptado** — el riesgo de TLS fingerprinting NO se materializó (probado
      con ureq/rustls, Node/undici y curl); (2) ✅ **token 1:1 con la referencia** (HashHelper.cs /
      captcha.ts de manavarrp/SimitConsulta) y **bug de contrato corregido** (faltaban
      `Origin`/`Referer`/`Accept`/`Accept-Language` → `con_headers_browser()` en services/simit.rs);
      (3) ❌ el 10-08 el microservicio seguía caído (401 de gateway a CUALQUIER petición + 503 en la
      página principal; WADL del endpoint confirma el contrato POST JSON sin auth en la API). El
      11-08 el micro volvió: el 401 pasó a distinguir token válido (200) de inválido/sin token
      (401), y la sonda temporal `simit-sonda-fase1.mjs` (eliminada) + `check-simit.mjs`
      (actualizado: 401 sin token → sonda E2E con token real de UNA solución) confirmaron el flujo.
      Queda pendiente solo el repaso visual del panel del Agente SIMIT en la app real.
- [x] **Arreglar `npm run lint` (hecho 10-08):** `eslint.config.js` corregido — (1) el plugin
      `@typescript-eslint` se declara en TODOS los bloques que usan sus reglas (custom y tests;
      flat config scoping — causa del «could not find plugin»); (2) globals de navegador vía el
      paquete `globals` (añadido a devDependencies) para `.ts`/`.svelte` y globals node para
      `src/test/**`; (3) `no-undef` off en TS/Svelte (svelte-check cubre la detección; sin eso,
      las runes `$state`/`$effect` y el genérico `T` de DataTable daban no-undef); (4)
      `no-unused-vars` del core off (el de `@typescript-eslint` ya lo cubre respetando `^_`);
      (5) `.eslintignore` eliminado (deprecado; patrones ya en `ignores`). Deuda limpiada:
      vars de suscripción de `$effect` renombradas a `_est`/`_plac`/… (convención ya usada en
      rentas), `catch (e)` → `catch {}`, y muertos eliminados (import `onMount` de Modal,
      props `cliente`/`auto` de OrdenRenta + su caller en rentas, deriveds sin uso en autos,
      arg `r` de informeExcel). Validación: `npm run lint` 0 problemas, `npm run check` 0/0,
      `npm run test` 190/190, `npm run build` ✅ — el pre-commit (`bun run lint`) ya no bloquea.
- [x] **Configurar `business.impuesto_porcentaje`** en el `config.ini` real de producción (dev usa 19).
      _Hecho (10-08): el config real (`%APPDATA%\com.corjar.dinamorent\config.ini`) ya trae
      `impuesto_porcentaje = 19` en `[business]` (auto-generado con los defaults) y la app lo lee al
      arrancar. Para CAMBIAR la tasa en producción: editar esa clave en `[business]` del config.ini y
      reiniciar la app (sin rebuild; `AppConfig::save()` preserva la clave — no la pisa). Se documentó
      también en `data/config.ini.example`._
- [x] **Auditar índices** de `mantenimiento_vehiculos` y `informes` para los filtros por rango de
      fechas (pagos.fecha, reservas.fecha_recogida, gastos.fecha, comparendos.fecha_infraccion).
      _Hecho en 0010-0013 (dedup + consolidación; los `IDX_*_FECHA` de 0002 se conservan porque no
      están subsumidos) — ver sección 5 y README §Migraciones._
- [ ] **Revisión visual en Tauri**: la **orden de reserva, notificación de comparendo y orden
      de renta + contrato** ya se revisaron en navegador (dev server + mock de Tauri) con
      capturas en `static/preview-shots/*.png` y audit de layout (0 desbordes, 0 imágenes rotas).
      Además se verificó la **impresión PDF real** con Chrome headless: orden de renta en
      **Carta 612×792 (2 páginas)** y contrato en **Carta (4 páginas)** con el texto legal
      completo, revisado página por página (render a 120 dpi en `static/preview-shots/`:
      `contrato-real-pag1..4.png`) sin desbordes, texto cortado ni imágenes rotas.
      Quedan pendientes el **modal de inspección** de rentas, el **calendario** y el **panel del
      Agente SIMIT** en la app real (ver primera tarea de §3).
- [x] **Mostrar la versión REAL de la app en la barra de menú lateral.** El 14-08 el usuario
      reportó que el menú lateral muestra **v3.2.0** (versión heredada del proyecto anterior).
      _HECHO (18-08, commit `81c55a5` feat: version real de la app): comando Tauri `app_version`
      (backend, `package_info` → Cargo.toml / tauri.conf.json en el build) + store
      `src/lib/stores/app.svelte.ts`; `+layout.svelte` y `login/+page.svelte` renderizan la
      versión real (`v{version}`) en vez del literal, con test de integración (`15a2311`).
      Repaso visual completado._
- [-] **Setup wizard de primera ejecución y diálogo de config BD** — **descartados (19-08):**
  el proyecto es de **uso interno de Dinamo**; la instalación con defaults (auto-create del
  `.fdb` + `seed_admin` al arrancar, config en `data_dir`) es suficiente. Se retoman solo si
  hay despliegues externos. Con esto la **Fase 8 del plan quedó completa** (backups
  automáticos + cifrado + restauración — ver §2 «Backups de la BD»).

### v1.2.2 — Ronda de QA: fechas locales, cobros y salvaguardas (16-09)

- [x] **Fechas locales en toda la app**: `formatLocalDateISO()` (ya existente para informes) sustituye a `toISOString().slice(0,10)` en rentas, reservas, comparendos, autos, mantenimiento, gastos, logs y calendario. En UTC-5 tras las 7 PM se proponía la fecha de mañana; la más crítica: `defaultCierre()` de rentas proponía la devolución real de mañana. El «mañana» se calcula ahora con aritmética local (`new Date(y, m, d+1)`).
- [x] **Doble cobro en extensiones corregido**: `RentaService::extender` preserva `dias_calculados`/`horas_extras` como base contractual y valoriza la extensión solo en `valor_dia_extra` + `extensiones_renta`; `fecha_retorno`/`hora_retorno` sí se actualizan (calendario/disponibilidad). Coherente con `calcular_totales` y `ContratoRenta.svelte`. Test de integración con totales exactos (3×150.000 + 50.000 + 19% IVA = 595.000).
- [x] **Hardening de `extender`**: `checked_add_signed` (antes paniqueaba con cantidades extremas) + tope de desplazamiento de 5 años.
- [x] **Restauración de BD con doble salvaguarda**: copia preventiva `pre_restore_<ts>.bak` antes del swap y fast-fail de staging < 1 KB (antes de gbak y antes de la copia) — test `restaurar_staging_vacio_falla_sin_copias_pre_restore`.
- [x] **Gate de clippy obligatorio**: `cargo clippy --all-targets -- -D warnings` añadido a `scripts/test-completo.sh` (no lo corría) y `--all-targets` al pre-commit; CONTRIBUTING (bug de ruta corregido) y plantilla de PR alineados.
- [x] **aes 0.9.3 + cbc 0.2** (dependabot #31 + fix propio): el bump de aes 0.9 rompía la compilación porque `cbc 0.1` usa `cipher 0.4` y `aes 0.9` `cipher 0.5`. Con `cbc 0.2` convergen en `cipher 0.5` (una sola copia de aes/cipher en el lock). Migración mínima en `core::crypto` (trait `BlockModeDecrypt`, `decrypt_padded`, `new()` sin `Result`); 11 tests de crypto en verde — formatos PII/Argon2/backups intactos.
- [x] **Prettier en el CI**: `format:check` fallaba por 5 archivos sin formatear (syncWeb, format, format.test, reservas, api/index) — reformateados y `format:check` en verde.
- Validación de la ronda: vitest 254/254 · svelte-check 0/0 · cargo test 174 (92 lib + 82 integración, gbak real) · clippy -D warnings 0/0 · fmt limpio · release v1.2.2 publicada por CI con 5 assets firmados.

### v1.2.1 — Migración criptográfica y CI determinista (03-09)

- [x] **Migración de dependencias criptográficas** (rand 0.10, argon2 0.6, password-hash 0.6, hmac 0.13, aes-gcm 0.11): se migró el código de `core::crypto`, `core::security` y `services::backup` a las APIs nuevas SIN cambiar los formatos — el cifrado PII (AES-256-GCM), los hash Argon2 y los backups cifrados (PBKDF2 + GCM) existentes se siguen leyendo (cubierto por tests de legacy/round-trip). Suite completa en verde (91 lib + integración, clippy `-D warnings`, fmt con el toolchain del CI).
- [x] **Tests de backups deterministas**: `backup_integration` serializa sus 4 tests y reintenta la lectura de archivos recién escritos — elimina la carrera de Defender/os error 3/32 que hacía fallar de forma intermitente el CI en runners recién sembrados.
- [x] **log 0.4.34** (dependabot #24).
- [ ] **CI en rojo cerrados**: los 6 PRs de dependabot que fallaban (rsfbclient 0.28 con lockfile roto, svelte/testing/eslint/typescript con `lockfile frozen`) se cerraron; queda solo el green de `log` (mergeado).

### v1.2.0 — Renta management y reportes (02-09)

- [x] **Cierre de renta completo**: `valor_dia_extra` y `cobrar_horas_extra` editables al cerrar (y al editar una renta cerrada); la gasolina entra en el cálculo de extras y el contrato muestra el desglose completo (días base × tarifa, horas, días extra, otros cargos, descuento, total) — con tests unitarios y de integración.
- [x] **Reportes del contrato pulidos**: tarifa por hora impresa en la cláusula de penalidad y fecha/hora reales de entrega al cerrar (con tests).
- [x] **Migración de dependencias criptográficas** (rand 0.10, argon2 0.6, password-hash 0.6, hmac 0.13, aes-gcm 0.11): mismo formato de salida — el cifrado PII, los hash de contraseñas y los backups cifrados existentes se siguen leyendo sin cambios (suite completa en verde).

### v1.0.26 — Hardening de seguridad y fixes SQL

- [x] **Atomicidad en mantenimiento**: `crear()` y `actualizar()` envueltos en `conn.with_transaction()` para que INSERT de mantenimiento + sync de `autos.proximo_aceite` sean atómicos. `MantenimientoRepository` ahora acepta `C: Execute` genérico.
- [x] **Sesiones periódicas**: hilo de fondo que purga sesiones expiradas cada 5 minutos (`session_cleanup.rs`). `AppState.sessions` es `Arc<Mutex<SessionStore>>`.
- [x] **Auditoría completa**: `log_audit` en creación/edición de clientes, vehículos y reservas (6 acciones nuevas).
- [x] **Log injection prevention**: `sanitize_log()` escapa `\n`, `\r`, `\t`, `\u0000`, `\u001b` en `frontend_errors.log`. Carácter chino `位置` → `línea`.
- [x] **Unwrap seguros**: 6 Mutex `.unwrap()` en `simit.rs` → `.unwrap_or_else(|e| e.into_inner())`.
- [x] **SQL precedence fixes**: paréntesis en `buscar()` de cliente, auto y reserva; `deleted_at IS NULL` duplicados eliminados en auto, reserva, usuario.
- [x] **StatusBadge capitalize**: primera letra capitalizada correctamente.

## 4. Convenciones a respetar

1. **Patrón de módulo:** `repositories/X.rs` (queries Firebird con `CAST` a VARCHAR para montos/fechas)
   → `services/X.rs` (validación `validate_no_xss`, montos `Decimal`, estados en config) →
   `commands/X.rs` (thin wrapper: `require_session` → `conn` → servicio → `to_payload`).
   Registrar módulo en los tres `mod.rs` y comandos en `lib.rs` (`generate_handler!`).
2. **Tipos en tuplas:** `SelectCols` constantes alineadas con la tupla `Row` (comentario
   "mantener alineada"). Nunca tuplas >26 (FROMROW) ni >15 en `IntoParams` directo → usar `params!`.
3. **Montos como String** (`DECIMAL` → `CAST(... AS VARCHAR(12))`); el frontend formatea con
   `formatCOP`. El backend es la fuente de verdad de totales.
4. **RBAC:** comandos con `require_session` (todos) y `require_usuario_admin` (usuarios/auditoría).
   Guards frontend centralizados en `utils/guards.ts` (`validarSesion`, `guardSesion`, `haySesion`, `guardRole`).
5. **PII:** clientes se descifran en el backend con `db_encryption_key` (`pii_key` en caliente).
6. **Errores:** `AppError` → `to_payload()` → `{kind, message, detail}`; el frontend lanza `ApiError`.
7. **Tests:** integración Rust contra `data/dinamo_rent_v3.fdb` (serial, autos/clientes reales de
   solo lectura, limpieza de registros temporales). Frontend con mock de Tauri
   (`src/test/tauri.ts` + `register`), `session.setSession` en `beforeEach`.
8. **Tracing estructurado (Bloque 1):** `tracing` + `tracing-subscriber` con `EnvFilter`
   (`RUST_LOG=info,dinamo_rent_lib=debug`). Coexistencia con `tauri-plugin-log` via
   `tracing_log::LogTracer`. Spans etiquetados en `login`, `cerrar_renta` y `registrar_pago`
   para correlacionar logs con auditoría. El `tracing_subscriber` se inicializa en `lib.rs`
   ANTES del setup de Tauri.
9. **Repository DRY (Bloque 2):** `core::repository` centraliza helpers duplicados en 10
   repositorios: `map_fb_error` (genérica + FK-específica + Duplicate-específica), `opt_str`,
   `parse_fecha`, `parse_fecha_opt`, `parse_hora_opt` y macro `params!`. Los repositorios
   migrados (renta, cliente, mantenimiento) importan de `crate::core::repository`; los
   pendientes (auto, reserva, gasto, comparendo, usuario, empresa, auditoría) conservan
   helpers locales con `// TODO: migrar a core::repository`.
10. **Accesibilidad WCAG 2.1 (Bloque 4):** `Modal.svelte` implementa focus trap (Tab cicla
    entre elementos enfocables), autofocus al primer elemento, restauración del foco al cerrar
    y `aria-labelledby` con `id` dinámico. `FormField.svelte` genera ids estables para
    `<label for>`, `aria-describedby` (hint/error) y `aria-invalid` en campos con error.
    Layout incluye skip-link (`Saltar al contenido`) y `<main id="main-content">`.
    Página de error global `+error.svelte` (404/5xx) con botones reintentar/ir-al-dashboard.
    Navegación `<nav>` con `aria-label="Navegación principal"`.
11. **Normalización de texto (mayúsculas automáticas):** todos los campos de texto libre se
    convierten a MAYÚSCULAS en `services/X.rs::normalizar()` con el helper `core::validators::mayusculas()`
    (trim + `to_uppercase()`). **Excepciones** (se mantienen tal cual): `email`, `rol`, `web`, fechas,
    horas, montos y códigos postales. Los `<select>` del frontend (categoría/tipo en gastos y
    mantenimiento) transforman sus opciones a uppercase (`.map(c => c.toUpperCase())`) para que
    coincidan con los valores de la DB y el edit-form siempre muestre el valor correcto.
    Las **validaciones contra listas permitidas** (categoría de gastos, tipo de mantenimiento)
    son **case-insensitive**: compara `trim().to_uppercase()` del valor contra la lista
    uppercased, para que no fallen con valores de config.ini en camelCase.
    `TIPO_CAMBIO_ACEITE` en mantenimiento también se compara case-insensitive para que la
    sincronización de `proximo_aceite` funcione con el valor stored en mayúsculas.
12. **Inputs monetarios y contrato de tipos IPC:** los montos viajan como **String** end-to-end
    (convención 3). En la UI, los inputs de montos usan `inputmode="decimal"` (o
    `inputmode="numeric"` si solo aceptan enteros, p. ej. kilometraje de la inspección)
    **nunca `type="number"`** ligado con `bind:value` a un campo string: Svelte 5
    coerciona el valor del DOM a `number` y el payload viaja mal tipado (causa del
    incidente de `extender_renta`, corregido el 16-09). **Red de seguridad backend:**
    los campos monetarios de los DTOs de entrada llevan
    `#[serde(deserialize_with = "decimal_string")]` (u `option_decimal_string` en
    `Option<String>`) — definidos en `src-tauri/src/core/decimal_string.rs` — y
    aceptan string o número JSON sin perder precisión (`visit_u64`/`visit_i64`
    nativos, probado con 2^53+1); `null` → `""`/`None`. No validan negocio: un monto
    inválido llega al servicio, que responde con su mensaje de validación. Los campos
    `i64`/`f64`/`bool` NO llevan el atributo (allí el número es el tipo correcto).
    **Guardrail de desarrollo:** `invokeCmd` ejecuta `devTypeCheckArgs`
    (`src/lib/api/devGuard.ts`, solo `import.meta.env.DEV`), que advierte en consola
    (`[devGuard]`) en **ambas direcciones**: un campo string que viaja como `number`
    (tolerado por `decimal_string`) o un campo `i64`/`f64` que viaja como `string`
    (serde lo rechaza: `invalid type: string, expected i64`); nunca lanza ni muta
    el payload. El mapa de contratos NO se mantiene a mano: lo genera el binario
    `gen_devguard` (`bun run gen:devguard`; clasifica cada campo con sondas serde:
    ¿el DTO acepta `999`? ¿acepta `"1"`?) en `src/lib/api/devGuard.generated.ts`, y
    el test `devGuard.sync.test.ts` rompe la suite si el generado queda obsoleto
    (fuente Rust más nueva que el generado → regenerar). Al añadir un campo
    monetario/numérico nuevo basta anotarlo en el DTO Rust y correr `bun run gen:devguard`.

---

### 4.1 Dependencias y tooling

- **Dependabot** (`.github/dependabot.yml`): actualizaciones semanales (lunes) de npm (frontend),
  Cargo (backend) y mensuales de GitHub Actions. Grupos: svelte, testing, eslint (npm);
  firebird, crypto (cargo). Prefijos de commit: `chore(deps)`, `chore(ci)`.
- **ts-rs** (`Cargo.toml`): genera tipos TypeScript en `src/lib/types/generated/` a partir de
  `#[derive(TS)]` en structs Rust. Los tipos generados (`Renta`, `Pago`, `Inspeccion`,
  `RentaDatos`) se actualizan con `cargo test`. El frontend puede importarlos con
  `import type { Pago } from '#lib/types/generated/Pago'`.
- **domain/ scaffold** (`src-tauri/src/domain/`): documentación de la futura migración a value
  objects (Dinero, Placa, RangoFechas). No hay código de producción — solo guía para
  migración incremental (Fases 1-4 documentadas en `domain/README.md`).
- **Store BusinessLists** (`src/lib/stores/business.svelte.ts`): cachea `businessApi.listas()`
  con TTL de 5 min. Las rutas (rentas, autos, clientes, reservas) usan `businessLists.ensure(sid())`
  en vez de llamar a la API directamente. `invalidate()` fuerza recarga. Se resetea en logout.
- **Async spawn_blocking** (Bloque 1): `listar_rentas` e `informe_mensual` son `async` y
  ejecutan queries en `tauri::async_runtime::spawn_blocking` para no bloquear el event loop.
  Patrón: `pool.clone()` → closure con `pool.get()` → `spawn_blocking` → `await`.

## 5. Migraciones de base de datos — ciclo de trabajo

El esquema Firebird se gestiona con un runner propio (`src-tauri/src/core/migrations.rs`) que
aplica en orden los scripts de `src-tauri/migrations/` no ejecutados y registra cada versión en
`schema_migrations`. Serie actual: **0001-0027** (propósito de cada una y esquema canónico de
índices en el README §Migraciones). La **0015** (columna `comparendos.numero_comparendo` +
índice) da soporte a la deduplicación del Agente SIMIT; ya está aplicada a la BD dev. La
**0016** (`atribucion_comparendo_renta.sql`, DML idempotente) vincula los comparendos sin
renta/cliente con la renta que cubría el vehículo el día de la infracción (misma lógica que
`renta_del_dia`); aplicada a la BD dev (con datos actuales: 0 de 27 comparendos en rango).

Después vinieron la **0017** (`empresa_config.sql`, datos de la empresa en una tabla de una
fila para el setup inicial; el logo se guarda como archivo en `<data_dir>/logos/`), la **0018**
(`empresa_ciudad.sql`, columna `CIUDAD` explícita — antes se derivaba de la dirección con una
heurística), la **0019** (`renta_cobra_iva.sql`, flag `COBRA_IVA` por renta, default 1 para
conservar el comportamiento de las existentes) y la **0020** (`renta_valor_gasolina.sql`, cargo
por gasolina en la renta, default 0). El Agente SIMIT trajo la **0021** (`comparendo_origen_simit.sql`,
procedencia persistente `origen` 'SIMIT'/'Manual' + `ultimo_visto_simit` + índice) y la **0022**
(`agente_simit_ultimo_resultado.sql`, último resultado de la sincronización persistido para que
el filtro «Solo nuevos» sobreviva al reinicio). La **0023** (`renta_comision.sql`) añade la
comisión por renta (`TIENE_COMISION`/`COMISION`/`VALOR_NETO`) sin tocar el total que cobra al
cliente. Todas son idempotentes (patrón 5.2) y ya están aplicadas a la BD dev. La **0024**
(`extensiones_renta.sql`) crea la tabla de historial de extensiones de rentas (horas o días
extras acumulables) con índice, ambos con guards `RDB$RELATIONS`/`RDB$INDICES`. La **0025**
(`audit_inmutable.sql`) crea excepciones nombradas (`EXC_AUDIT_NO_UPDATE`, `EXC_AUDIT_NO_DELETE`)
y triggers `BEFORE UPDATE`/`BEFORE DELETE` sobre `auditoria` que lanzan `EXCEPTION` para
bloquear modificaciones (append-only, no-repudio). Patrón: `EXECUTE BLOCK` con guard en
`RDB$EXCEPTIONS`/`RDB$TRIGGERS` + `EXECUTE STATEMENT` con el DDL. La tabla queda
inmutable salvo desactivación explícita del trigger (`ALTER TRIGGER ... INACTIVE`).

La **0026** (`cobrar_horas_extra.sql`) añade la columna `COBRAR_HORAS_EXTRA` (SMALLINT, default 1) a la tabla `rentas`. Controla si las horas extras se cobran al cierre de una renta: cuando el operador desmarca el checkbox de «Cobrar Horas Extra» en el formulario de creación, las horas excedentes se ignoran (cortesía al cliente). Reescrita desde la versión original que usaba `SET TERM` (incompatible con el migration runner); ahora usa `EXECUTE BLOCK` + `EXECUTE STATEMENT` con guards idempotentes.

La **0027** (`soft_delete_entities.sql`) completa la migración de hard-delete a soft-delete para las 4 entidades que aún usaban `DELETE FROM`: **usuarios**, **reservas**, **clientes** y **autos**. Agrega la columna `DELETED_AT` (TIMESTAMP, default NULL) + índice por tabla, alineándolas con las 5 entidades que ya lo tenían (rentas, pagos, gastos, comparendos, mantenimiento — desde la 0006). Patrón: `EXECUTE BLOCK` con guard `RDB$RELATION_FIELDS` / `RDB$INDICES` (idempotente). Los repositories ahora usan `UPDATE SET deleted_at = CURRENT_TIMESTAMP` en vez de `DELETE FROM`, y todos los SELECT filtran `WHERE deleted_at IS NULL`. Excepción: `obtener_para_autenticacion` NO filtra por `deleted_at` porque el login usa el flag `activo` para autorización (soft-delete es solo para retención de datos). Cada eliminación registra auditoría via `log_audit` con acciones `ELIMINAR RESERVA` / `ELIMINAR CLIENTE` / `ELIMINAR VEHICULO` / `USUARIO ELIMINADO`.

### 5.1 Cómo añadir una migración nueva (000N)

1. Crear `src-tauri/migrations/000N_descripcion.sql` — número siguiente con padding a 4 dígitos
   y sufijo descriptivo (`0004_no_contrato_anual.sql`, `0013_consolidar_indices_auditoria.sql`).
2. **Registrar la migración en `MIGRACIONES_EMBEDIDAS`** (`core/migrations.rs`): la entrada
   `(nombre, include_str!("..."))` es la que llega al binario de release (el bundle no
   empaqueta `migrations/`, ver nota de portada 11-08). El test unitario
   `embebidas_cubren_todos_los_sql_del_directorio` FALLA si falta o sobra una — es la red de
   seguridad del fallback.
3. **Nunca DDL "pelado"**: cada objeto va dentro de un `EXECUTE BLOCK` con guard contra el
   catálogo (patrón en 5.2). Es obligatorio por el diseño del runner: cada sentencia se ejecuta
   en **autocommit** y, si una migración falla a mitad, su versión **NO se registra** y el
   siguiente arranque la reintenta — los guards omiten lo ya creado y crean lo que falta, así que
   las instalaciones a medias se auto-reparan solas.
4. Si la migración **deja de crear** un objeto que otra creaba (p. ej. 0012 quitó de 0001 los
   índices que después dropea), edita también la migración creadora para que las instalaciones
   nuevas nunca lo creen — y actualiza los tests (5.3).
5. Encabezado de comentario: propósito, tablas/columnas afectadas y por qué es idempotente.
6. Validar con `cargo test --test migraciones_integration` (5.3) y, al final, arranque real
   (`npm run tauri dev`) para que se aplique a la BD dev.

### 5.2 Patrón EXECUTE BLOCK + guard

```sql
EXECUTE BLOCK
AS
BEGIN
  IF (NOT EXISTS(SELECT 1 FROM RDB$RELATION_FIELDS
                 WHERE RDB$RELATION_NAME = 'X' AND RDB$FIELD_NAME = 'COL')) THEN
    EXECUTE STATEMENT 'ALTER TABLE x ADD col ...';
END;
```

Guards por objeto (catálogo Firebird):

| Objeto                        | Catálogo                                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Tabla (crear)                 | `RDB$RELATIONS.RDB$RELATION_NAME`                                                                            |
| Tabla (DROP residual de test) | `RDB$RELATIONS` + `RDB$SYSTEM_FLAG = 0` + `RDB$RELATION_TYPE = 0` + esquema exacto vía `RDB$RELATION_FIELDS` |
| Columna                       | `RDB$RELATION_FIELDS` (relation+field); NOT NULL → `RDB$NULL_FLAG = 1`                                       |
| Índice                        | `RDB$INDICES.RDB$INDEX_NAME`                                                                                 |
| Índice por columnas           | `RDB$INDEX_SEGMENTS` (`FIELD_NAME` + `FIELD_POSITION`)                                                       |
| Constraint CHECK              | `RDB$RELATION_CONSTRAINTS.RDB$CONSTRAINT_NAME`                                                               |
| Generator                     | `RDB$GENERATORS.RDB$GENERATOR_NAME`                                                                          |
| Trigger                       | `RECREATE TRIGGER` (crea o recrea, sin guard)                                                                |

**DROP condicional (consolidación de índices, patrón 0011-0013):** solo se elimina un índice si
queda OTRO índice no-sistema de la misma tabla que cubra la columna como **primer segmento**
(`RDB$FIELD_POSITION = 0`) y esté **activo** (`COALESCE(RDB$INDEX_INACTIVE, 0) = 0`) — nunca se
deja una búsqueda sin índice.

**DROP de tabla residual (patrón 0014):** solo se elimina una tabla de test si es **tabla real
no-sistema** (`RDB$SYSTEM_FLAG = 0` **y** `RDB$RELATION_TYPE = 0` — las vistas también viven en
`RDB$RELATIONS` y un `DROP TABLE` sobre una fallaría) y coincide **exactamente** con el esquema
residual esperado (conteo de columnas + `EXISTS` por nombre, recuperado del catálogo original
vía git HEAD). Una tabla futura con el mismo nombre pero otro esquema **NO** se dropea
(seguridad ante colisión; el tradeoff residual — nombre + esquema idénticos — está documentado
en la cabecera de 0014).

Reglas de oro:

- Comillas simples de los literales **duplicadas** (`''...''`) por ir dentro del literal de
  `EXECUTE STATEMENT`.
- **NUNCA `--` dentro de un literal**: `split_sql_statements` recorta los comentarios de cada
  línea sin mirar si están dentro de una cadena → truncaría la sentencia en silencio.
- Triggers con varias sentencias no caben (el splitter respeta bloques BEGIN...END pero no `;`
  internos): cuerpo de UNA sentencia (ver 0007).
- **`isql` NO ejecuta `EXECUTE BLOCK`** (error -104, limitación de la herramienta): validar
  siempre por el runner, nunca por isql.

### 5.3 Validación

```bash
cd src-tauri && cargo test --test migraciones_integration
```

Los **11 tests** corren contra una **copia temporal** de la BD dev (la real nunca se toca) y contra
una BD nueva vacía: versiones registradas (incluida la nueva) + 2ª ejecución no-op (idempotencia),
instalación fresca desde cero, auto-reparación de instalaciones a medias (crash en 0001/0003-0004),
`has_initial_schema` (exige las 4 tablas núcleo + `pagos`), la **seguridad ante colisión de
0014** (tablas creadas antes de migrar: el esquema residual exacto se dropea, una tabla con el
mismo nombre pero esquema distinto sobrevive) y la **creación de la BD por `create_pool`** en
instalación limpia (archivo inexistente y directorio padre inexistente — el fix del release
v1.0.0, ver nota de portada).

Al añadir una migración hay que actualizar en `migraciones_integration.rs`: el conteo
`versiones_aplicadas(&pool).len()` (actual: **15**), las listas de versiones de los tests de
registro y las assertions de columnas/índices afectados (copia dev y BD fresca). Después, la
suite completa (`cargo test`) y `npm run tauri dev` (aplica la migración a la BD dev real en el
arranque; verificar el catálogo al cerrar).

> **Nota 09-08:** la 0015 se aplicó a la BD dev con un test temporal de una sola ejecución
> (`tests/aplicar_migraciones_dev_temporal.rs`, creado, ejecutado con `cargo test --test ...` y
> **eliminado**). Es el atajo equivalente a `npm run tauri dev` cuando solo se necesita migrar.

---

## 6. Herramientas de operación (scripts)

Scripts distribuibles para el equipo de operaciones, independientes de la app (Python 3.10+
con `firebird-driver`, `cryptography` y `openpyxl`; corren contra la BD de una instalación).

### 6.1 Importador de Autos/Clientes — `scripts/importar_autos_clientes.py`

Lleva datos de **AUTOS** y **CLIENTES** a la BD de una instalación DinamoRent desde un dump SQL
o desde una hoja de cálculo. Caso de uso: el cliente tiene una copia de su BD (exportada a
SQL) o los datos están recopilados en Excel y hay que poblar la instalación.

| Modo                 | Fuente                                                              | Notas                                                                                 |
| -------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `--sql dump.sql`     | Sentencias `INSERT INTO autos (...)` / `INSERT INTO clientes (...)` | El resto del archivo se ignora — sirve cualquier dump con INSERTs                     |
| `--excel datos.xlsx` | Hojas `autos` y `clientes` (primera fila = encabezados)             | Acepta encabezados en español o iguales a la columna de la BD (sin tildes/mayúsculas) |

**Comportamiento (upsert idempotente):** clave = **placa** (autos, PK) y **no_doc** (clientes,
índice único; si viene vacío se inserta siempre). Si la clave existe → actualiza; si no →
inserta. Re-ejecutar **no duplica** (segunda pasada reporta 0 nuevos / N actualizados). El `id`
de clientes lo genera la BD (IDENTITY) — el importador lo salta.

**PII cifrados** con la clave del destino (`db_encryption_key` del `config.ini` — mismo esquema
`v1:{nonce_b64}:{ct_b64}` AES-256-GCM que `core/crypto.rs`): `celular`, `celular2`, `email`,
`dir_residencia`, `dir_temporal`, `no_licencia`. Desde SQL, si el valor ya viene cifrado
(`v1:...`) se intenta un **roundtrip** con la clave del destino: si descifra → se re-cifra
(coherencia garantizada); si no → se conserva con un aviso (asume misma clave). Desde Excel
siempre se cifra (los datos vienen en claro).

**Transaccional:** por defecto es **DRY-RUN** (no escribe nada). Con `--commit` aplica en una
**transacción** (autos + clientes + auditoría `IMPORTACION_DATOS`) o revierte todo si algo
falla. Opciones: `--db RUTA` (BD destino), `--ini RUTA` (config.ini con la clave PII),
`--hoja-autos/--hoja-clientes`, `--quiet`.

```bash
# Cliente con copia de BD en SQL
python scripts/importar_autos_clientes.py --sql dump_clientes.sql --commit

# Datos recopilados en Excel
python scripts/importar_autos_clientes.py --excel datos.xlsx --commit
```

**Validación (12-08):** probado sobre **copias temporales** de la BD dev (la real quedó
intacta, verificado 22 autos / 42 clientes): SQL y Excel con dry-run → commit (2 autos + 2
clientes) → PII verificados cifrados (`v1:`) → re-ejecución idempotente (0 nuevos / 2+2
actualizados) → auditoría registrada. Fixtures de ejemplo en `scripts/fixtures/`
(`dump_autos_clientes.sql`, `generar_excel_ejemplo.py` → `datos_autos_clientes.xlsx`).

> 🐛 **Bug del no_doc numérico (corregido 13-08, commit `3f8a38b`):** el parser de SQL
> convertía un NO_DOC numérico de 10 dígitos (p. ej. `'1052070892'`) en `date(1052,7,8)` —
> desde Python 3.11+ `date.fromisoformat` acepta formatos compactos (`YYYYMMDD`) y en 3.14
> toma los primeros 8 dígitos e ignora el resto, corrompiendo la clave de upsert de
> clientes. El guard `len(s2)==10` era insuficiente. Fix: `parse_sql_value` solo convierte
> fechas con ISO estricto `YYYY-MM-DD` (guiones en las posiciones 4 y 7) y datetimes solo
> con componente de hora. Descubierto al correr el **dry-run con los datos reales de la
> flota** (22 autos + 42 clientes): resultado 0 nuevos / 64 existentes — sin cambios
> pendientes de aplicar. **Test de regresión:** `scripts/test_importar_autos_clientes.py`
> (16 casos unittest, sin BD, `python scripts/test_importar_autos_clientes.py`): el no_doc
> de 10 dígitos debe seguir siendo string end-to-end por `parse_sql_inserts`.

### 6.2 Verificación de despliegue — `scripts/verificar-despliegue.ps1`

Post-instalación en el equipo del cliente: comprueba exe **v1.0.15** instalado, **arranca la
app** y verifica que siga viva 10 s (el check crítico — el bug del v1.0.0 moría ahí), y luego
valida los datos que crea el **primer arranque** (`%APPDATA%\com.corjar.dinamorent`: `config.ini`

- `dinamo_rent_v3.fdb`). Veredicto `OK` / `FALLOS` con checks numerados, exit 0/1.

> **Orden de checks (fix 12-08):** primero se arranca la app y después se comprueban los
> datos — la carpeta `%APPDATA%\com.corjar.dinamorent` se crea en el primer arranque (el
> propio fix de instalación limpia), así que comprobarla antes producía FALLOS falsos.
> Validado de punta a punta en Windows Sandbox con la v1.0.1 oficial: **VEREDICTO OK (6/6)**.
> Harness reutilizable: `scripts/verificar-despliegue-sandbox.ps1` +
> `scripts/dinamorent-sandbox-verificar.wsb`. Ver `DEPLOYMENT_CLIENTES.md` para el plan completo.

> **Modo `-DryRun` (17-08):** `-DryRun` ejecuta los mismos chequeos y el veredicto reales
> contra un ambiente simulado en `%TEMP%` (exe, carpeta de datos y BD fake), sin tocar la
> máquina real; `-SimularFallo` fuerza el camino de FALLOS. Validado de punta a punta en el
> host: caso OK (6/6, exit 0) y caso FALLOS (4 fallos con detalles, exit 1).

También de esta línea: `scripts/dinamorent-sandbox.wsb` + `scripts/smoke-test-sandbox.ps1`
(smoke test del instalador en Windows limpio, ver nota de portada 12-08).

### 6.3 Dejar lista la BD de desarrollo desde cero (2026-08-14)

Receta validada en un clon nuevo (sin `data/config.ini` ni `data/dinamo_rent_v3.fdb`).
Deja la BD dev (`data/dinamo_rent_v3.fdb`) funcional para que `cargo test --tests`
corra completo en verde — sin esto, las suites con flota fallan con un mensaje que
indica correr el setup (antes se omitían silenciosamente):

> **Automatizada:** `bash scripts/setup-bd-dev.sh` ejecuta los 7 pasos de esta
> receta de punta a punta (idempotente; `--verificar` corre `cargo test --tests`
> al final). Los pasos siguientes son el detalle manual de lo que hace el script.

1. **Arrancar el entorno**: `cd src-tauri && cargo run --features dev --bin sync_dev -- --solo-total`
   — crea `data/config.ini` desde defaults, crea la BD y aplica las 19 migraciones
   (no toca el portal SIMIT; solo lectura).
2. **Paquetes Python** (los necesita el importador):
   `python -m pip install firebird-driver cryptography`.
3. **Clave PII**: el importador se niega a correr con `db_encryption_key` vacía. Generar
   una clave Fernet y escribirla en `data/config.ini` (`[security] db_encryption_key`):
   `python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"`
   — clave local al clon, nunca al repo.
4. **Sembrar flota de prueba**: `python scripts/importar_autos_clientes.py
--sql scripts/fixtures/dump_autos_clientes.sql --db data/dinamo_rent_v3.fdb`
   — primero dry-run (sin `--commit`) y luego `--commit` (transaccional). Inserta 2 autos +
   2 clientes con PII cifrada y auditoría `IMPORTACION_DATOS`. Necesario para el test 0016
   (`expect("hay autos en la BD dev")`) y para que las suites de rentas corran de verdad
   en vez de omitirse.
5. **Admin**: `cargo run --features dev --bin verificar_instalacion_limpia` siembra el
   usuario admin (el seed solo ocurre en el arranque de la app); luego
   `cargo run --features dev --bin dev_reset_admin` lo deja en **`Admin123!`** — la
   contraseña que espera `auth_integration` (sin reset queda `admin123` de fábrica y
   `login_ok_admin` falla).
6. **Historial de auditoría**: sembrar un evento `LOGIN OK` y uno `LOGIN FALLIDO` en
   `auditoria` (el test `auditoria_acciones_y_usuarios` los exige).
7. **Identidad de rentas**: limpiar las rentas artefacto de tests previos y avanzar el
   IDENTITY de `rentas` (p. ej. a 1000) — el test
   `renta_no_contrato_secuencial_independiente_del_id` asume `no_contrato != id`, lo que
   requiere historial dev previo (en BD virgen ambos arrancan en 1).

Resultado: `cargo test --tests` en verde (lib 80 + integración: migraciones 11/11, rentas 8/8
y el resto de suites). Nota (14-08): el flake de
`services::simit::consulta_401_clasifica_como_unauthorized` (mock HTTP bajo paralelismo) se
arregló con agente propio por test + `#[serial]` + mock con timeouts — estresado en verde
(27 corridas consecutivas + carga real con builds en paralelo).

### 6.4 Smoke E2E en dev con BD aislada — `npm run smoke:dev` (2026-09-17)

Mientras que `npm run smoke:app` corre contra la BD que haya (y omite la extensión si la
renta en pantalla no fue creada por el smoke, por base monetaria desconocida),
`smoke:dev` garantiza el escenario completo de cobro de punta a punta:

1. Compila app + seed_ci (`cargo build --features dev --bins`; el feature
   `dev` es vacío y solo excluye esos binarios del bundle de release — sin él
   `cargo build` no produce `seed_ci.exe`, corrida 287).
2. Configura la política HKLM de WebView2
   (`HKLM\SOFTWARE\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments`,
   valor `*` → `--remote-debugging-port=<CDP_PORT> --remote-allow-origins=*`):
   en procesos elevados WebView2 150+ ignora las variables de entorno de CDP
   y la política de registro es lo único que honra (postmortem §6.5).
3. Crea un data_dir temporal (`scripts/.tmp-smoke-data`, ignorado por git),
   borra `.svelte-kit` heredado (vite lo recrea con permisos del proceso
   actual) y lo siembra con `seed_ci <dir>` DIRECTO — mismo token del
   orquestador que la app: la memoria compartida de Firebird Embedded falla
   ("Wrong file for memory mapping") si los procesos que tocan la BD corren
   con tokens distintos (postmortem §6.5). La BD arranca con
   admin/autos/clientes pero **sin rentas** → `/rentas` arranca vacía y el
   smoke entra al branch de renta de prueba (5 días × $150.000, sin IVA — la
   única base conocida que permite asertar totales).
4. Levanta vite (dev server), lanza el EXE compilado con `DINAMO_DATA_DIR`
   apuntando al data_dir, espera el puerto CDP (7 min de margen, fail-fast
   si la app muere antes) y corre `smoke-test-app.mjs`.
   Flujo: renta de prueba → pago → **extensión decimal** (+2 h × $25.000,5 = $50.001
   → total $800.001 SIN doble cobro; segunda extensión acumulativa $850.001) →
   orden y contrato (PDFs) → gate anti-`[devGuard]` (falla ante cualquier aviso
   del guardrail).
5. Limpia: app/seed por árbol de PID y nombre de imagen, CDP y vite por
   puerto (esperando que queden libres), restauración de la clave HKLM de
   WebView2 y borrado del data_dir (`--mantener` lo conserva para
   inspección; Windows puede retener el `.fdb` unos segundos). En no-Windows
   hay una rama simple: seed + `tauri dev` con el CDP por variable de
   entorno.

Mantenimiento: si cambian labels/placeholders del modal de nueva renta o del modal de
extensión, actualizar el branch de renta de prueba de `scripts/smoke-test-app.mjs`
(los dos inputs de fecha comparten `type="date"` — seleccionar por índice, no por
selector único; la placa es un `SearchSelect`: combobox + `li[role="option"]`).

En CI (job `smoke-e2e`): los PDFs de orden/contrato y las capturas de los modales se
publican como artefacto `smoke-artefactos` en corridas **exitosas** (retención 3 días;
el diagnóstico de fallos va como `smoke-diagnostico`, 7 días). El job excluye el
workspace y los procesos `node`/`cargo`/`rustc` de Windows Defender antes de compilar.
El smoke tolera el arranque frío: ventana de login de 2 min con fallback de
contraseñas, eventos `change` en los inputs, verificación de época de página (el
full-reload de vite en arranque frío puede arrasar el formulario a mitad del
llenado — flake del run #300) y diagnóstico si falla (URL, cuerpo y consola de
la página + captura). Además del run por push/PR, un workflow nocturno
(`smoke-nocturno.yml`, 03:00 UTC) ejecuta el mismo job vía `workflow_call` con
`solo_smoke=true` para detectar flakes de entorno en horario desatendido; los
badges de ambos workflows están en el README.

### 6.5 Postmortem — saga del smoke E2E en CI (17→18-09-2026)

Más de una decena de corridas rojas entre los runs #273 y #296, con dos síntomas que
parecían independientes: WebView2 no abría el puerto CDP 9222 y Firebird Embedded
abortaba con `Wrong file for memory mapping` (SQLCODE -901). Cronología condensada:

| Runs            | Estrategia probada                                                                                                                                            | Resultado                                                           |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| #273-#277       | degradar todo el árbol (`tauri dev` vía runas)                                                                                                                | `EPERM` en `.svelte-kit` (creado por el checkout elevado)           |
| #285            | degradar solo la app (`runas /trustlevel:0x20000`)                                                                                                            | la app arranca, pero WebView2 elevado ignora CDP                    |
| #286            | seed elevado + app degradada                                                                                                                                  | seed OK; Firebird falla al mapear en la app                         |
| #288, #291-#293 | seed degradado (+ ACLs Everyone, locks únicos en el VHD)                                                                                                      | seed muere siempre al crear la BD                                   |
| #289            | tarea programada `schtasks /RL LIMITED /IT`                                                                                                                   | seed OK; app viva pero muda, sin CDP                                |
| #290            | delegar el lanzamiento a `explorer.exe`                                                                                                                       | runners sin UAC: todo corre elevado; no hay token medio que heredar |
| #292-#293       | locks únicos por corrida                                                                                                                                      | `expected D:\…fb50_trace already mapped \Device\HarddiskVolume6\…`  |
| #294-#296       | locks/temp en volumen real C:, seed elevado, app degradada                                                                                                    | el mapeo cross-token sigue fallando en ambas direcciones            |
| **#297-#299**   | **política HKLM de WebView2 + seed y app directos**                                                                                                           | ✅ verde estable                                                    |
| #300            | _post-saga:_ flake de login — full-reload de vite (optimización de deps en arranque frío) arrasó el formulario a mitad del intento con la contraseña correcta | fix de tolerancia al reload → **#301 verde**                        |

**Causa raíz 1 — WebView2 ignora CDP en procesos elevados.** Los runners de GitHub
Actions corren con UAC deshabilitado: no existe token de integridad media en la
máquina. Desde WebView2 150+, por endurecimiento de Microsoft, el runtime descarta
`--remote-debugging-port` llegado por variable de entorno cuando el proceso es
elevado. **Lección:** en CI elevado, inyectar los argumentos CDP por la **política
oficial** (`HKLM\SOFTWARE\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments`,
valor `*` → `--remote-debugging-port=9222 --remote-allow-origins=*`) y restaurar la
clave al finalizar. Es lo único que el runtime honra en esa situación.

**Causa raíz 2 — degradar el token rompe Firebird, no lo arregla.** Firebird Embedded
mapea en memoria compartida la BD y su tabla de locks (`FIREBIRD_LOCK`) y **compara
las rutas mapeadas como strings**. En los runners `D:\a` es un VHD: la misma ruta
física se resuelve a veces como `D:\a\...` y a veces como
`\Device\HarddiskVolume6\a\...`, y el mismatch dispara el error. Ni locks únicos
(#292-#293) ni mover locks/temp al volumen real C: (#294-#296) bastaron: con tokens
cruzados (recurso creado por un token, mapeado por otro) o con el token restringido
de `runas`, el mapeo falla siempre. Además, en runner sin UAC `runas` ni siquiera
baja la integridad (solo restringe SIDs), así que tampoco servía para WebView2.
**Lección:** no pelear la memoria compartida de un motor embebido entre tokens
distintos; correr todo el humo con el token del orquestador y resolver el CDP por
registro.

**Causa raíz 3 — ruido ambiental (histórico, ya mitigado).** Defender en tiempo real
de los runners produce `EPERM (-4048)` espurios en la carrera con vite/cargo →
excluir el workspace y los procesos `node`/`cargo`/`rustc` antes de compilar. El
árbol `.svelte-kit` heredado del checkout elevado rompía vite degradado → borrarlo
antes de lanzar. El login era intermitente por timing → fallback de contraseñas +
eventos `change` (#299); y en arranque frío vite puede optimizar dependencias y
hacer un **full-reload** que arrasa el formulario a mitad del llenado (run #300:
el único intento con la contraseña correcta quedó con el campo usuario vacío y
los siguientes probaron contraseñas de fábrica inválidas) → época de página
(`window.__smokeEpoca`) + verificación de valores tras rellenar, re-relleno si la
página cambió y reintento final con la contraseña sembrada (#301).

**Descartado con evidencia (no reintentar):** degradación vía `runas`, tarea
programada `schtasks /RL LIMITED /IT`, delegación a `explorer.exe`, locks únicos por
corrida, grants `icacls Everyone`, reubicación de locks/temp a C:. Ninguno resolvió
los dos problemas a la vez; la política HKLM + ejecución directa sí.

**Lecciones transversales:**

- Cada iteración costaba 7-13 min de CI más build local: **validar hipótesis en local
  antes de quemar corridas** (probar en vivo el token real que produce
  `explorer.exe` ahorró al menos una corrida; aun así se subieron varias con la misma
  premisa equivocada).
- Diagnosticar con evidencia del entorno (`whoami /groups` dentro del batch) en vez
  de asumir: "elevado vs medio" no significa lo mismo en un runner sin UAC que en una
  máquina dev.
- El humo pasó en local durante TODA la saga: la brecha local/CI era el dato
  constante. Cuando local y CI divergen, sospechar del entorno (UAC, VHD, Defender)
  antes que del código.
- Un error críptico puede tener **dos causas apiladas** (rutas no canónicas + tokens
  cruzados): cambiar una sola variable por corrida y llevar el cuadro completo por
  run fue lo que permitió separarlas.
- Un fallo tras estabilizar merece el mismo tratamiento de evidencia: el run #300
  falló con un commit **solo de documentación** y la tentación era buscar la causa
  en lo último tocado; era un flake residual del login (reload de vite). Diagnóstico
  primero, culpar después. Cuidado extra con flakes de dev servers: la optimización
  de dependencias de vite recarga la página y destruye cualquier estado de UI que
  el test acababa de preparar (mitigar con epoch/versionado de página, no con sleeps).
- El análisis detallado de la fase final vive en `soluciones smoke E2E.md`
  (documento local, NO versionado en el repo); esta sección es la referencia
  operativa autosuficiente. La checklist reutilizable derivada de estas
  lecciones está en §6.6.

### 6.6 Checklist de depuración de CI (extraída del postmortem §6.5)

Para cualquier fallo de CI que no sea un test rojo obvio. Recorrer las fases en
orden; no saltar a la "solución obvia" sin completar la fase de evidencia.

**Fase 1 — Evidencia antes que hipótesis**

- [ ] Leer el log COMPLETO del paso fallido (`gh run view <run> --log-failed`),
      no el resumen: el mensaje exacto y su contexto mandan. Si el grep trunca,
      extraer por ventanas de líneas.
- [ ] Determinar el entorno REAL del runner donde corre el proceso afectado:
      token (elevado / medio / restringido), ¿UAC habilitado?, volumen del
      workspace (¿VHD?), antivirus activo. `whoami /groups` DENTRO del proceso
      afectado — no del orquestador ni por asumir.
- [ ] Inventario de diferencias local vs CI: filesystem, tokens, antivirus,
      variables de entorno, versiones de runtime.
- [ ] Descartar ruido ambiental barato: EPERM intermitente → antivirus en
      tiempo real; archivos creados por un paso elevado y usados por uno
      degradado (p. ej. `.svelte-kit`); puertos ocupados / procesos zombie de
      corridas anteriores.

**Fase 2 — Hipótesis y diseño del experimento**

- [ ] Un solo cambio por corrida, con cuadro run → estrategia → resultado. Fue
      lo único que permitió separar las dos causas apiladas del postmortem.
- [ ] Sospechar causas apiladas: un error críptico puede tener 2+ causas
      independientes (rutas no canónicas + tokens cruzados, en este caso).
- [ ] Preferir el mecanismo oficial/soportado (política de registro,
      configuración documentada del runtime) antes que trucos de token
      (`runas`, `schtasks`, `explorer`): los trucos dependen de supuestos del
      entorno que en CI suelen ser falsos (p. ej. runner sin UAC no tiene
      token medio que heredar).
- [ ] Para recursos compartidos entre procesos (memoria mapeada, locks,
      sockets): verificar que TODOS los procesos que los tocan corran con el
      MISMO token y que las rutas se comparen de forma canónica.

**Fase 3 — Validar en local antes de quemar la corrida**

- [ ] Cada iteración cuesta 7-13 min de CI + build local: si la hipótesis no
      está validada con una prueba mínima EN VIVO en local, no subir.
- [ ] Ejercitar en local el camino exacto que correrá CI (mismo token, mismas
      rutas, mismas banderas), no el camino cómodo de siempre.
- [ ] Instrumentar antes de lanzar: logs a archivo, marcadores de fase,
      diagnóstico del entorno (whoami, firebird.log, consola del navegador,
      capturas) para que cada fallo traiga su propia evidencia.

**Fase 4 — Cierre**

- [ ] Documentar en Handsoff: cronología, causa raíz, lista de "descartado con
      evidencia — no reintentar" y lección (ver §6.5 como plantilla).
- [ ] Actualizar comentarios desactualizados en scripts y workflows: las
      referencias a estrategias viejas confunden la próxima depuración.
- [ ] Limpiar residuos: procesos, puertos, claves de registro temporales
      (restaurar), directorios `.tmp-*`.

**Señales de alarma (síntoma → sospecha primero)**

| Síntoma                                                         | Sospechar de                                                                                              |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Pasa en local, falla en CI                                      | entorno: token, UAC, VHD, antivirus                                                                       |
| `Wrong file for memory mapping` / errores de recurso compartido | tokens distintos tocando el mismo recurso, o rutas no canónicas (`D:\...` vs `\Device\HarddiskVolume...`) |
| Proceso vivo pero mudo (sin output, sin puerto)                 | contexto de sesión o política del runtime (p. ej. WebView2 ignora CDP elevado)                            |
| Fallo intermitente al compilar                                  | antivirus en tiempo real (EPERM espurios)                                                                 |
| "Antes funcionaba"                                              | residuos de una corrida anterior tapando el error real                                                    |

## 7. Setup inicial de la empresa (white-label / branding dinámico)

La app permite a cada empresa configurar su identidad visual y datos de contacto
sin tocar código: **nombre, NIT, dirección, ciudad, teléfono, email, web y logo**.

- **Migración 0017** (`0017_empresa_config.sql`): tabla `EMPRESA_CONFIG` de una
  fila (ID = 1). El logo se guarda como ARCHIVO en `<data_dir>/logos/empresa.*`
  (el binario no viaja por Firebird); en la tabla solo se persiste el nombre
  del archivo; null = sin logo.
- **Migración 0018** (`0018_empresa_ciudad.sql`): columna `CIUDAD VARCHAR(100)`
  en `EMPRESA_CONFIG` (idempotente, patrón 0015). Antes la ciudad se derivaba
  de la dirección con una heurística frágil (la penúltima parte entre comas);
  ahora es un campo explícito del setup.
- **Backend**: `repositories/empresa.rs` + `services/empresa.rs` +
  `commands/empresa.rs`:
  - `empresa_publica` (sin sesión) — nombre + logo para el login y el menú lateral.
  - `obtener_empresa` (sesión activa) — configuración completa (página /empresa
    e impresiones).
  - `guardar_empresa` (roles_con_usuarios, por defecto solo Administrador) —
    persiste datos + logo (data URL → archivo; PNG/JPG/WebP/SVG, máx 2 MB) y
    registra auditoría (`CONFIG_EMPRESA`).
- **Ciudad en el contrato**: la cláusula compromisoria del ContratoRenta
  ("cámara de comercio de {ciudad} / domicilio en {ciudad}") usa la ciudad
  configurada; si no hay ninguna, conserva 'Cartagena' (la del contrato
  original). El store resuelve `ciudadMostrar` en 3 niveles: configurada →
  derivada de la dirección → `FALLBACK_CIUDAD`.
- **Frontend**: página `/empresa` (menú ADMINISTRACIÓN → Empresa, solo admin)
  con vista previa del logo; store `src/lib/stores/empresa.svelte.ts` con
  fallbacks estáticos (`FALLBACK_*`) y branding dinámico en login, menú lateral
  y las 4 impresiones (ContratoRenta, OrdenRenta, OrdenReserva,
  OrdenComparendo). El ContratoRenta omite los campos vacíos (renderizado
  condicional) para no imprimir huecos ni datos ajenos.
- **Uso**: Administrador → Empresa → cargar logo y datos → Guardar. El branding
  se refleja en caliente (login, menú y documentos). Para un clon comercial solo
  hay que ajustar los `FALLBACK_*` del store: el clon **DynaRent** los tiene
  VACÍOS para que cada empresa compradora configure los suyos en el primer uso.

### 7.1 Iconos oficiales del clon DynaRent (2026-08-12)

El clon comercial (`D:\Proyectos\DynaRent`) usa los iconos oficiales de la marca,
no los de Dinamo:

- **Logo UI** (login y menú lateral): `static/dynarent.png` (banner 2816×1536)
  vía `FALLBACK_LOGO = '/dynarent.png'` en el store.
- **Icono de la app (Tauri)**: set completo `src-tauri/icons/` regenerado desde
  `static/dynarent.ico` con `bun tauri icon` (32x32, 128x128, icon.ico/icns/png,
  Square*, StoreLogo, 64x64 y los sets Android/iOS).
- **Favicon web**: `static/favicon.ico` = copia de `dynarent.ico`.
- Se eliminaron el SVG provisional (`LogoDynaRent.svg`) y los duplicados de la
  raíz del clon; el logo queda solo en `static/`.

⚠️ El `origin` del clon apunta a `D:/dinamo_rent_tr` (ruta local) — **no hacer
`git push` dentro del clon**; al distribuir hay que crear un repo nuevo
(ej. `CORJAR-Computers/dynarent`) y cambiar el remote.

### 7.2 Ajustes del módulo de rentas (2026-08-13)

Tres cambios de negocio en el flujo de rentas:

1. **IVA por renta (checkbox)** — El IVA dejó de aplicarse siempre. El
   formulario tiene un checkbox «Cobrar IVA» (migración `0019`: columna
   `COBRA_IVA` en `rentas`, `DEFAULT 1` para conservar el comportamiento de las
   rentas existentes al cerrarse; las nuevas nacen con el checkbox desactivado).
   El porcentaje sigue viniendo de `business.impuesto_porcentaje` de config.ini
   y se expone al frontend vía `BusinessLists.impuestoPorcentaje` para la vista
   previa en vivo. El resumen de la orden (`OrdenRenta`) omite la fila IVA
   cuando es $0.

2. **Cálculo automático de días/horas en el cierre** — Con la devolución real
   (fecha+hora) y la recogida (fecha+hora), el sistema calcula solo:
   cada 24 h = 1 día; el excedente de **hasta 3 h** se cobra como horas extras
   (redondeadas hacia arriba); si el excedente **supera 3 h** se cobra el día
   completo (`HORAS_TOLERANCIA_DIA_COMPLETO = 3` en `services/renta.rs` y el
   espejo `calcularCierre()` en la página). El modal de cierre llena días/horas
   automáticamente (siguen siendo editables) y ahora permite fijar el **valor de
   la hora extra final**. Si faltan horas en alguno de los extremos, se conserva
   el valor original de la renta.

3. **Cambiar vehículo sin cerrar la renta** — Nueva acción «Cambiar vehículo»
   en rentas activas: libera el auto anterior (solo si estaba `Rentado` y no
   está en otra renta activa), asigna el nuevo y lo marca `Rentado`, todo en una
   transacción con auditoría (`CAMBIO AUTO`). Comando
   `cambiar_auto_renta` + `RentaService::cambiar_auto`. El selector de placa del
   modal de edición queda deshabilitado al editar (el cambio se hace desde la
   nueva acción). El vehículo nuevo debe existir y estar `Disponible`.

Validación: `cargo test` (48 lib + 8 rentas + 11 migraciones + resto), vitest
233/233, svelte-check 0/0 y lint ✅. La migración `0019` quedó aplicada al dev
DB vía `verificar_instalacion_limpia`.

### 7.3 — Combos con búsqueda (SearchSelect)

Para listas grandes de clientes y vehículos, los `<select>` tradicionales (scroll
interminable) se reemplazaron por un combobox con filtro por escritura:

- **Componente nuevo `src/lib/components/SearchSelect.svelte`** — input de texto
  que abre la lista al enfocar; al escribir filtra en vivo (ignora mayúsculas y
  tildes); navegación con flechas + Enter/Esc; cierre con clic fuera; opción
  vacía para deseleccionar; límite de coincidencias con aviso «X más…».
  Patrón ARIA combobox (`role=combobox`/`listbox`/`option`).
- **Cliente** (rentas y reservas): filtra por **nombre** y por **número de
  documento** (`tipoDoc` + `noDoc` en la segunda línea de cada opción).
- **Vehículo** (rentas, reservas, comparendos, mantenimiento y gastos): filtra
  por **placa, marca, modelo, tipo o color**.
- Los handlers del formulario se mantuvieron (`onClienteChange`/`onPlacaChange`
  ahora reciben el valor `string`); en reservas el combo de placa sigue
  respetando la categoría seleccionada; en mantenimiento se conserva el
  autocompletado del km de aceite al cambiar de placa.

Tests: `SearchSelect.test.ts` (7 casos: apertura, filtro por nombre con tildes,
filtro por documento, selección con clic y con teclado, deselección, sin
coincidencias). Los tests de página que tocaban los `<select>` viejos ahora
interactúan con el combobox (rentas, comparendos, mantenimiento).

Validación: vitest 233/233, svelte-check 0/0, lint ✅.

### 7.4 — Cálculo unificado de días/horas + formulario de reserva estilo renta + seed CI

**Cálculo de días y horas extra unificado** (`src/lib/utils/calcularDiasHoras.ts`):
antes, el formulario de renta y reserva calculaba días solo por fecha (ignorando
las horas), mientras el cierre de renta aplicaba la regla completa (>3 h de
excedente = día completo). Eso producía totales incoherentes entre lo estimado
al crear y lo cobrado al cerrar. Ahora:

- **Regla única** (espejo del backend `calcular_dias_horas` de renta.rs):
  cada 24 h = 1 día; excedente ≤ 3 h → horas extras (redondeadas hacia arriba);
  excedente > 3 h → día completo. Sin horas → diferencia de días calendario
  (comportamiento histórico de los formularios).
- Aplicado en: formulario de renta, cierre de renta (refactorizado a usar el
  helper) y formulario de reserva. Las horas de recogida/retorno ahora disparan
  `recalcularDias` (`onchange`), no solo las fechas.
- Tests: `calcularDiasHoras.test.ts` (6 casos: sin horas, 24 h exactas, excedente
  ≤ 3 h, excedente > 3 h, retorno anterior, fechas faltantes).

**Formulario de reserva rediseñado estilo renta**: el modal pasó de una cuadrícula
de 2 columnas a un layout de 2 paneles igual al de renta — izquierda con secciones
numeradas e iconos (1 Cliente, 2 Vehículo, 3 Itinerario, 4 Tarifas y totales) y
derecha con resumen en vivo sticky (total, abono, saldo) + observaciones +
acciones. El botón «Nuevo» de cliente y el `ClienteFormModal` embebido ya
existían y se conservan.

**Seed de BD mínima para CI** (`src-tauri/src/bin/seed_ci.rs`): siembra
`data/dinamo_rent_v3.fdb` determinista (config → pool → migraciones → admin
`Admin123!` → 2 autos → 2 clientes) para que `cargo test --tests` se EJECUTE
completo en CI (antes solo se compilaba con `--no-run`). Idempotente (upsert por
placa/no_doc); persiste una clave PII de desarrollo si config.ini viene vacía
(los tests de rotación la exigen). `ci.yml` ahora corre `seed_ci` + `cargo test
--tests` siempre. Ajustes necesarios para BD fresca: el test de auditoría inserta
su propio «LOGIN FALLIDO» (no asume historia) y el test de secuencia de contrato
prueba la independencia del id borrando físicamente las rentas (el soft-delete no
baja el MAX).

Validación: vitest 239/239, svelte-check 0/0, lint ✅, build ✅, cargo test
--tests ✅ contra BD fresca (seed_ci) y contra la BD dev.

### 7.5 — Crear renta desde una reserva (precarga del formulario)

Nueva acción «Crear renta» en las filas de reservas **Confirmada** o **Pendiente**
(no en Cancelada/Completada): navega a `/rentas?desdeReserva=<id>`. La página de
rentas lee el query param en `onMount`, carga la reserva con `obtener_reserva` y
abre el modal de **nueva** renta precargado con:

- **Cliente**: `idCliente` + nombre + nacionalidad.
- **Vehículo**: placa asignada (el km de salida se autocompleta del auto).
- **Itinerario**: fechas, horas y lugares de recogida/retorno.
- **Tarifas**: valor día, valor hora adicional, días calculados, horas extras y
  abono de la reserva.
- **Trazabilidad**: `idReserva` enlazado (el backend ya lo valida: solo rechaza 0).

El query param se limpia con `goto('/rentas', { replaceState: true })` para que
un refresh no re-dispare la precarga. Si la reserva no se puede cargar, muestra
un toast de error.

Infra de tests: nuevo stub `src/test/stubs/state.ts` (`$app/state` → `page.url`
lee `window.location` de jsdom) con su alias en `vitest.config.ts`.

Tests: reservas — «Crear renta» navega a `/rentas?desdeReserva=<id>` y no aparece
para reservas canceladas/completadas; rentas — con `?desdeReserva=7` el modal se
abre solo y la renta guardada lleva idReserva, placa, fechas, tarifas, abono y
km autocompletado.

Validación: vitest 242/242, svelte-check 0/0, lint ✅, build ✅.

#### Completar la reserva automáticamente

Al crear la renta con `idReserva`, el backend **completa la reserva en la misma
transacción** del INSERT: `RentaService::crear` valida que la reserva exista y
esté **Confirmada** (rechaza Cancelada y la ya Completada), inserta la renta y
marca la reserva como «Completada» — todo o nada. Si el INSERT falla, la reserva
no cambia de estado.

Para lograrlo, `RentaRepository::insertar` y `ReservaRepository::cambiar_estado`
se hicieron **genéricos sobre `Execute`** (aceptan `PooledConnection` o
`Transaction`), con `&mut **conn` en los call-sites pooled. La UI ya oculta el
botón «Crear renta» para Completada/Cancelada, así que al volver a la lista la
reserva muestra el badge «Completada» y la acción desaparece.

Tests de integración nuevos (BD dev y BD fresca de CI):
`renta_creada_desde_reserva_completa_la_reserva` (completa + rechaza reuso) y
`renta_desde_reserva_cancelada_rechazada` (reserva cancelada no genera renta).
Validación: cargo test --tests ✅, vitest 242/242 ✅, svelte-check 0/0 ✅, lint ✅.

### 7.6 — CI en Node 24 y fin de los flakes de los tests SIMIT (2026-08-17)

**CI: actions a runtime Node 24.** GitHub deprecó Node.js 20 en los runners
(changelog 2025-09-19) y las actions `checkout@v4`, `setup-node@v4` y
`setup-python@v5` corrían forzadas en Node 24 con una anotación de advertencia
en cada corrida. Se bumparon en `ci.yml` y `release.yml`:

- `actions/checkout@v4` → `@v5` (runtime node24).
- `actions/setup-node@v4` → `@v5` (runtime node24); el `node-version: '24'` instalado no cambia.
- `actions/setup-python@v5` → `@v6` (runtime node24, solo ci.yml); el `python-version: '3.12'` no cambia.
- `tauri-apps/tauri-action@v0` **se mantiene**: es el uso documentado oficial (sin v1) y solo
  corre en release.yml por tag.

Verificado en GitHub: el CI del HEAD tras el bump pasó verde (7m8s) y `gh run view` ya no
muestra el bloque ANNOTATIONS de deprecación.

**Flake de los tests SIMIT con servidor TCP local eliminado.** Los unit tests
`cookie_jar_compartido_entre_peticiones`, `sembrar_cookies_sitio_siembra_el_jar` (y la race
latente de `consulta_401_clasifica_como_unauthorized`) fallaban intermitentemente en CI:
el socket **aceptado** hereda el modo no bloqueante del listener en Windows, así que el
primer `read()` devolvía `WouldBlock` (os error 10035), el hilo del servidor de test
paniqueaba con "timeout leyendo el request" y el cliente ureq recibía una conexión
abortada (os error 10053). Fix en el helper compartido `servidor_http` de `simit.rs`:

- `stream.set_nonblocking(false)` tras el accept → el read bloquea y `SO_RCVTIMEO` (10 s)
  hace de deadline real.
- `WouldBlock`/`Interrupted` se **reintentan** (5 ms) hasta el deadline en vez de paniquear;
  `TimedOut` sigue siendo el único panic legítimo.

Validación: simit 14/14, 5 corridas consecutivas verdes, lib 80/80, y el CI del push en verde.

---

## 8. Sincronización Web → ERP — Fase B (29-nov-2026)

La app consume el feed incremental de la web (`GET /api/sync/events`) cada 30 s y guarda en Firebird el
cursor (`WEB_SYNC_CURSOR`) y el token de garantía de cada reserva web (`WEB_RESERVA_PAGO`, migración
`0029`). El backend suma el servicio `services/sync_web.rs` (pago y cursor), su repositorio y los
comandos `sync_web_*`; el frontend, `src/lib/api/syncWeb.ts` (feed, con respaldo al flujo clásico
`?pending=true`), `src/lib/api/syncWebPoller.ts` (poller de 30 s, un solo ciclo en vuelo) y un banner de
aviso en `/reservas` cuando el feed falla.

**Estado al cierre de la fase: implementada y verde en local, pero SIN COMMITEAR** (8 archivos
modificados + 6 nuevos sobre `main`) y con el Rust pendiente de compilar en esa sesión. Traspaso
completo —decisiones, verificación, deuda y cómo probarlo— en
[`HANDOFF_FASE_B_SYNC_WEB.md`](HANDOFF_FASE_B_SYNC_WEB.md).

> **Superado el 30-nov-2026 (párrafo anterior y §3 de este documento):** la Fase B quedó mergeada
> (`PR #48`) y sobre ella se corrigieron dos fallos del cliente del feed: el vínculo de las reservas
> históricas por la marca `[ORIGEN: WEB - <código>]` (antes quedaban con `id_reserva` nulo y se
> duplicaban al llegar el primer evento nuevo) y el cursor, que ahora avanza aunque un evento falle en
> lugar de repetir el lote cada 30 s. Commit `a122ae9` en `fix/sync-web-poller-gaps`; tests en
> `src/lib/api/syncWeb.test.ts` (Vitest 284/284) y detalle en §6 de
> [`HANDOFF_FASE_B_SYNC_WEB.md`](HANDOFF_FASE_B_SYNC_WEB.md).
