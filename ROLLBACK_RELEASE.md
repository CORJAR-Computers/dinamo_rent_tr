# Rollback de una release mala — Dinamo Rent ERP

> Procedimiento operativo para cuando una versión **ya publicada** (tag `vX.Y.Z` en
> `github.com/CORJAR-Computers/dinamo_rent_tr`) sale con un fallo grave: cómo **cortar la
> propagación** del auto-update, **qué ven los equipos que ya actualizaron** y cómo
> devolverlos a una versión buena. Complementa a `RELEASE_CHECKLIST.md` (publicar),
> `DEPLOYMENT_CLIENTES.md` §4 (backup y rollback por equipo) e `INSTALACION_OPERACIONES.md` §6.
>
> **Regla de oro:** lo primero que se corta es el updater, no la release. Mientras
> `latest.json` siga apuntando a la versión mala, cada equipo que abra la app puede
> instalarla; cada minuto cuenta equipos.

---

## 0. Principios

1. **Cortar antes que diagnosticar.** Marcar la release mala como *pre-release* (o *draft*)
   tarda 30 segundos y detiene el 100 % de las instalaciones nuevas por updater.
2. **No se puede "desactualizar" por updater.** La app solo instala versiones **mayores**
   (`semver` remoto > instalado). Un rollback automático no existe: los equipos que ya
   actualizaron se arreglan con una versión **nueva** (fix forward) o **a mano** (reinstalar).
3. **La BD no se toca sin copia.** Los datos viven en `%APPDATA%\com.corjar.dinamorent\`
   y las migraciones son **solo hacia adelante**: una versión mala puede dejar el schema
   más nuevo que el que la versión anterior espera.
4. **Nada de borrar.** La release mala y su tag se conservan durante el incidente
   (los logs, capturas y enlaces de soporte los referencian). Se archivan al final.
5. **Una versión publicada no se reutiliza si ya hay equipos con ella.** Republicar
   `1.2.5` con un binario corregido solo arregla a quien **no** llegó a actualizar; a quien
   ya está en `1.2.5` no le llega nada nunca (misma versión = no hay actualización).

---

## 1. Triaje (primeros 10 minutos)

| Pregunta | Por qué importa | Dónde se mira |
|---|---|---|
| ¿Cuántos equipos **ya** tienen la versión mala? | Decide entre fix forward y rollback manual | §3.1 (verificador de despliegue) |
| ¿El fallo **corrompe o migra** la BD? | Si sí, es incidente P1: copia de la BD **antes** de tocar nada | `src-tauri/src/db/migrations`, Event Log del equipo |
| ¿La release se anunció (Slack/Teams, share, `INSTALACION_OPERACIONES.md`)? | Hay que retirar el enlace manual también | §5.1 |
| ¿Está afectada la firma o los assets? | Sin `.sig`/`latest.json` el update falla en silencio | §2.2 |

Salidas posibles del triaje:

- **Fallo funcional, la release arranca** → cortar propagación + preparar fix forward.
- **Fallo que impide arrancar/corrompe datos** → cortar propagación + rollback manual en
  los equipos afectados (§4.2) + fix forward para el resto.
- **Fallo solo en un equipo** → no es release mala: es soporte puntual
  (`DEPLOYMENT_CLIENTES.md` §3).

---

## 2. Cortar la propagación del updater

### 2.1 Cómo funciona la cadena (para entender el corte)

- La app llama a `check()` del plugin updater **3 s después de arrancar** (y con el botón
  «Buscar actualización» de la barra superior) contra
  `https://github.com/CORJAR-Computers/dinamo_rent_tr/releases/latest/download/latest.json`.
- Ese `/releases/latest/` **no es un archivo fijo**: GitHub redirige a la release
  publicada más reciente que **no sea draft ni pre-release**. El `latest.json` que se sirve
  es el asset de **esa** release.
- Conclusión: basta con que la release mala deje de ser "la última publicada" para que el
  endpoint vuelva a servir el `latest.json` de la versión anterior, que declara una versión
  **menor** que la instalada → `check()` devuelve `null` → **no aparece ningún diálogo**.

### 2.2 Procedimiento (GitHub UI, 30 s)

1. Abrir `https://github.com/CORJAR-Computers/dinamo_rent_tr/releases` → la release mala →
   **Edit**.
2. Marcar **«Set as a pre-release»** (recomendado) y guardar.
   - *Alternativa más drástica:* **«Save as draft»**. Oculta la release entera (página y
     descargas de assets, que pasan a requerir sesión). Úsalo si además no quieres que
     nadie pueda descargarse el instalador malo desde el enlace directo.
   - *Nunca* marcar como pre-release la release **buena** anterior.
3. **No** borrar la release, el tag ni los assets todavía.
4. Verificar (solo lectura):

```bash
# ¿A qué tag redirige "latest" ahora? Debe ser la última versión BUENA.
curl -sSI https://github.com/CORJAR-Computers/dinamo_rent_tr/releases/latest | grep -i '^location:'

# ¿Qué versión declara el latest.json servido? Debe ser la buena, no la mala.
curl -sSL https://github.com/CORJAR-Computers/dinamo_rent_tr/releases/latest/download/latest.json \
  | python -c "import json,sys; d=json.load(sys.stdin); print(d['version']); [print(' ',k,'->',v['url'].rsplit('/',1)[-1]) for k,v in d['platforms'].items()]"
```

Referencia real (30-11-2026, v1.2.4 como última buena): `location: .../releases/tag/v1.2.4`
y `latest.json` con `version 1.2.4` y tres claves:

| Clave | Apunta a | Equipo que la resuelve |
|---|---|---|
| `windows-x86_64` | instalador genérico (en 1.2.4: MSI) | instalaciones antiguas sin token de bundle |
| `windows-x86_64-nsis` | `*-setup.exe` (NSIS) | instalación NSIS (token `NSS`) |
| `windows-x86_64-msi` | `*.msi` | instalación MSI (token `MSI`) |

5. Comprobar que las URLs del `latest.json` bueno responden **200** (si alguna da 404, el
   corte deja a la flota sin ruta de actualización: es un incidente en sí mismo).

### 2.3 Efecto y tiempos

- **Inmediato** para quien abra la app a partir de ese momento (el chequeo es por arranque).
- GitHub puede cachear la resolución de `/releases/latest` unos minutos: si sigue sirviendo
  la versión mala, esperar y repetir; `?t=<timestamp>` en la URL evita cachés intermedias.
- **Nadie auto-instala sin consentimiento**: el updater descarga y ejecuta el instalador solo
  cuando el usuario pulsa «Instalar ahora». Cortar la propagación evita los diálogos nuevos;
  no cancela una descarga ya iniciada en ese equipo.

### 2.4 Lo que NO hay que hacer

| Acción | Por qué no |
|---|---|
| Borrar el tag `v1.2.5` o los assets | Rompe la trazabilidad del incidente y las URLs que citan los logs; no acelera nada |
| Re-ejecutar `release.yml` (workflow_dispatch) sobre el tag malo | Vuelve a publicar la misma versión mala |
| Bajar `version` en `tauri.conf.json` / `package.json` para "engañar" al updater | La decisión la toma la versión del `latest.json` remoto, no la local |
| Publicar la corrección como `v1.2.5` (misma versión) | A los equipos que ya están en 1.2.5 no les llega nunca |
| Publicar sin `TAURI_SIGNING_PRIVATE_KEY` | Saldría sin `.sig`/`latest.json`: flota sin updater |

---

## 3. Qué ven los equipos que ya actualizaron

### 3.1 Inventario: quién actualizó

La app no reporta telemetría. Se detecta equipo a equipo con el verificador, que falla
justo en la versión esperada:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verificar-despliegue.ps1
# En un equipo con la versión mala:  [FALLO] Version 1.2.4 - ProductVersion=1.2.5.0
```

Comprobación rápida sin el script (sin arrancar la app, no toca datos):

```powershell
(Get-Item "$env:LOCALAPPDATA\DinamoRent\dinamo-rent.exe").VersionInfo.ProductVersion
```

Registrar en una tabla: equipo, versión, instalador (NSIS/MSI), si ya tocó la BD, contacto.

### 3.2 Comportamiento del updater en ese equipo

Con la propagación ya cortada, un equipo en la versión mala:

- **No recibe ningún mensaje.** No hay diálogo de "actualización disponible" ni aviso de
  rollback; tampoco existe canal de anuncios remoto dentro de la app. El aviso es manual
  (teléfono/WhatsApp/visita).
- Si alguien pulsa «Buscar actualización», verá el toast
  **«Ya tienes la versión más reciente.»** — es correcto técnicamente (no hay versión
  superior publicada) y engañoso en la práctica: avisar a soporte de que ese mensaje
  **no** significa "estás bien".
- La app sigue funcionando con el fallo que traiga la versión mala, hasta que se publique
  una versión **mayor** (fix forward) o se reinstale a mano.
- Si el equipo está **sin internet**, nada cambia: ni actualizó ni volverá a intentarlo.

### 3.3 Datos: lo que la versión mala ya hizo

- Al primer arranque, la versión mala aplicó **sus** migraciones (tabla `schema_migrations`,
  solo hacia adelante, sin migraciones inversas).
- Reinstalar la versión anterior **no desmigra** la BD: la app vieja arranca contra un schema
  más nuevo. Suele funcionar si las migraciones son aditivas, pero **no está garantizado** y
  no es un rollback limpio.
- Rollback limpio = **restaurar la copia previa** de la BD (§4.3). El primer arranque de la
  versión anterior re-aplicará las migraciones que falten.
- La mala versión puede haber escrito datos nuevos (rentas, pagos) **después** de la copia:
  restaurar el backup los pierde. Decidir explícitamente con el cliente antes de hacerlo.

---

## 4. Recuperación

### 4.1 Fix forward (recomendado en casi todos los casos)

Ventaja: arregla a **toda** la flota por el mismo canal, sin visitas y sin tocar la BD.

1. Rama de fix **desde el tag de la versión mala** (no desde `main` si `main` ya avanzó con
   cosas a medio hacer): `git switch -c fix/1.2.6 v1.2.5`.
2. Corregir + prueba local: `cargo test`, `npm test`, `npm run check`, y el verificador
   `-DryRun` / `-DryRun -SimularFallo`.
3. Bump en los **tres** archivos (`package.json`, `src-tauri/Cargo.toml`,
   `src-tauri/tauri.conf.json`) a `1.2.6` y actualizar el check de versión de
   `scripts/verificar-despliegue.ps1` + `RELEASE_CHECKLIST.md` §7.
4. Commit + tag `v1.2.6` + push del tag → `release.yml` publica (esto **requiere
   autorización explícita**: es publicar producción).
5. Verificar la release nueva (§2.2, ahora con `version 1.2.6`) y que las URLs den 200.
6. Validar detección/firma sin tocar equipos:

```bash
cd src-tauri && cargo run --features dev --bin updater_e2e -- \
  --endpoint https://github.com/CORJAR-Computers/dinamo_rent_tr/releases/latest/download/latest.json \
  --expect-version 1.2.6 \
  --expect-file ./DinamoRent_1.2.6_x64-setup.exe
```

> Con `updaterJsonPreferNsis: true` en `release.yml`, la clave genérica
> `windows-x86_64` apunta al **NSIS**, así que `--expect-file` debe ser el `*-setup.exe`.
> (En la v1.2.4, publicada antes de ese flag, la genérica apuntaba al MSI: no copiar el
> `--expect-file` de releases viejas.)

7. Prueba de campo en **un** equipo de cada tipo de instalación (NSIS y MSI): abrir la app,
   aceptar, reiniciar, y `verificar-despliegue.ps1` → `VEREDICTO: OK` con la versión nueva.

Desde aquí la flota se corrige sola al arrancar; los equipos apagados lo harán la próxima
vez que abran la app.

### 4.2 Rollback real (volver a la versión anterior, a mano)

Solo cuando no se puede esperar al fix forward (app que no arranca, dato corrupto). **Por
equipo**, con el usuario presente.

1. **Copiar la BD** (app cerrada):

```powershell
Stop-Process -Name dinamo-rent -ErrorAction SilentlyContinue
Copy-Item "$env:APPDATA\com.corjar.dinamorent\dinamo_rent_v3.fdb" `
          "D:\backups\dinamo_$(Get-Date -Format yyyyMMdd_HHmmss)_pre-rollback.fdb"
```

   Si el cifrado de backups está activo o hay dudas de integridad, mejor `gbak` (§4.3).

2. **Desinstalar la versión mala** (Windows Installer **no** permite bajar de versión
   encima; NSIS normalmente sí, pero desinstalar evita sorpresas):

```powershell
# NSIS (ruta del desinstalador que deja el instalador)
& "$env:LOCALAPPDATA\DinamoRent\uninstall.exe" /S
# MSI
msiexec /x "{ProductCode-de-la-1.2.5}" /qn /norestart
```

   Para obtener el `ProductCode` (y la versión realmente registrada):

```powershell
Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
                 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*' |
  Where-Object { $_.DisplayName -like '*Dinamo*' } |
  Select-Object DisplayName, DisplayVersion, PSChildName
```

3. **Instalar la versión buena** desde los assets de su release (siguen publicados):

```powershell
# NSIS silencioso
Start-Process -Wait -FilePath ".\DinamoRent_1.2.4_x64-setup.exe" -ArgumentList "/S"
# MSI
msiexec /i ".\DinamoRent_1.2.4_x64_en-US.msi" /qn /norestart
```

4. **Decidir sobre la BD**: arrancar tal cual (más rápido, schema más nuevo) o restaurar la
   copia previa (§4.3, rollback limpio, pierde lo escrito después).
5. Verificar: `scripts\verificar-despliegue.ps1` → `VEREDICTO: OK` (incluye versión, arranque
   a 10 s, BD y WebView2) + login y datos a la vista del cliente.
6. **Marcar el equipo** como "no debe auto-actualizar a 1.2.5": no hay pin de versión en la
   app; la única protección es que 1.2.5 ya no sea la última publicada (§2) o publicar 1.2.6.

### 4.3 Restaurar solo la BD

- **Desde la app** (preferido): panel `/backups` → restaurar. La app crea una copia
  `pre_restore`, cierra y relanza con `--restaurar-backup=` para hacer el swap antes de abrir
  el pool de Firebird.
- **A mano**: `gbak -r` del kit empaquetado
  (`%LOCALAPPDATA%\DinamoRent\firebird\gbak.exe -r -user SYSDBA -password <pass> backup.fbk base.fdb`),
  siempre con la app cerrada.
- Backups automáticos: `%APPDATA%\com.corjar.dinamorent\Backups\Backup_Dinamo_<YYYYMMDD_HHMMSS>.fbk`,
  horarios 09:00/13:00/19:00/23:00, rotación a 10 copias. Si `encryption_enabled` está activo,
  el `.fbk` es AES-256-GCM (`DRENC-01`) y hace falta la contraseña para descifrarlo.

---

## 5. Checklist maestro (en este orden)

```
[ ] 1. Anuncio interno: "no publicar nada hasta nuevo aviso" + quién manda
[ ] 2. Release mala → Edit → «Set as a pre-release» (o draft)          [§2.2]
[ ] 3. Verificar /releases/latest → tag bueno y latest.json con la versión buena,
       URLs 200                                                        [§2.2]
[ ] 4. Retirar la difusión manual: enlaces del anuncio, share de instaladores,
       INSTALACION_OPERACIONES.md / RESUMEN_EJECUTIVO.md si ya apuntaban a la mala
[ ] 5. Inventario de equipos por versión (verificador)                  [§3.1]
[ ] 6. Copia de la BD en cada equipo afectado, ANTES de tocar nada      [§4.2 paso 1]
[ ] 7. Preparar fix forward (rama desde el tag malo, tests, bump 1.2.6) [§4.1]
[ ] 8. Publicar 1.2.6 (con autorización) y verificar latest.json/firma  [§4.1]
[ ] 9. updater_e2e contra el endpoint real + prueba de campo NSIS y MSI [§4.1]
[ ] 10. Equipos que no actualizaron: no hacer nada (les llega 1.2.6)
[ ] 11. Equipos que sí actualizaron: esperar el diálogo o reinstalar    [§3.2/§4.2]
[ ] 12. Postmortem: qué paso del RELEASE_CHECKLIST habría cazado el fallo
```

---

## 6. Errores que empeoran el incidente

- **Dejar `latest.json` apuntando a la mala "mientras se investiga"**: cada arranque es una
  instalación potencial.
- **Publicar el fix con el mismo número de versión**: nadie que ya actualizó lo recibe.
- **Restaurar la BD sin copia previa**: se pierde el estado al que habría que volver.
- **Reinstalar la versión buena sin desinstalar el MSI malo**: Windows Installer rechaza el
  downgrade y el equipo se queda igual (o a medias).
- **Tocar el tag o los assets durante el diagnóstico**: se pierde la evidencia y cualquier
  comparación de `sha256`.
- **No avisar a soporte del toast «Ya tienes la versión más reciente»**: se convierte en
  "falso negativo" en los tickets.

---

## 7. Después del incidente

- [ ] `RELEASE_CHECKLIST.md`: añadir el check que faltó (test, paginación, verificador,
      prueba de campo) en §1 o §6.
- [ ] Registrar en `CHANGELOG.md` la versión corregida y, si aplica, la retirada de la mala.
- [ ] Archivar (no borrar) la release mala: dejarla como pre-release con una nota en el body
      («retirada: ver v1.2.6»).
- [ ] Guardar el `latest.json` y los `sha256` de la versión mala en el ticket del incidente.
- [ ] Revisar si el fallo era cazable sin máquina real (`updater_e2e`, `-DryRun`, tests de
      integración) y añadirlo al CI si el coste es razonable.

---

> Este documento describe el procedimiento; **no se ha ejecutado ningún paso** de él: la
> release vigente sigue siendo la `v1.2.4` y no se ha modificado ninguna release, tag ni
> asset de GitHub.
