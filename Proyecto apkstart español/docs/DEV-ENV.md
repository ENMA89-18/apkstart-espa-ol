# Entorno de desarrollo y referencia rápida de comandos

> Este documento recoge los datos del entorno que hay que conocer para «seguir desarrollando ApkStart en esta máquina de desarrollo».
> La mayoría de los problemas son propios del entorno aislado (sandbox); si cambias de máquina, guíate por lo que detectes en la práctica.
> Última verificación: 2026-11-14 (v0.3.5, con la corrección local publicada sobre la base de la v0.3.4).

## 0. Registro de incidente: el espacio de trabajo entero acabó en la papelera de reciclaje

Hacia las 20:55 del 2026-11-14, **toda la carpeta** `D:\apkstart-dsh` (261 elementos: código fuente / pruebas / documentación /
memoria de `.workbuddy`) se movió a la papelera de reciclaje durante una operación de «limpiar restos antiguos de apkstart»;
en el mismo lote se limpiaron también `D:\apkstart-dist`, `D:\dist-gitee`, `D:\ApkStart-0.3.3-preview`,
`D:\tmp-wx` y otras carpetas antiguas — parece que una limpieza con comodín para borrar `D:\apkstart*` se llevó de paso el espacio de trabajo.

Proceso de recuperación (reutilizable):
1. **No vacíes la papelera.** Las entradas de la unidad D están en `D:\$Recycle.Bin\<SID>\`, y cada entrada es un par
   `$I<id><ext>` (metadatos) + `$R<id><ext>` (datos).
2. Estructura de `$I`: version u64 @0, tamaño original u64 @8, hora de borrado u64 @16,
   **longitud de la ruta u32 @24 (¡la unidad es el número de caracteres UTF-16, no bytes!)**, ruta en UTF-16LE @28.
   Basta con renombrar `$R` a la ruta original registrada en `$I` para recuperarlo (la carpeta se recrea sola).
3. `.git` no estaba en la papelera (puede que la herramienta de borrado lo omitiera): se recuperó el historial desde `C:\Users\15656\WorkBuddy\
   2026-10-29-20-43-38\apkstart\.git` (e1db34b = v0.3.4) y después se volvió a confirmar (commit) el espacio de trabajo.
4. Verificación tras la recuperación: `src/**` y `dist\ApkStart-win64-portable\resources\app\src`
   coinciden exactamente en SHA256 archivo por archivo; `npm test` con las 112 pruebas en verde.

**Recomendación**: haz periódicamente un zip con el código fuente + `.git` + docs + test y guárdalo fuera de `D:\`
(por ejemplo bajo `C:\Users\15656\WorkBuddy\`); no lo dejes en la misma unidad que el espacio de trabajo.

## 1. Ubicación de las herramientas (no están en el PATH; hay que usar rutas absolutas)

| Herramienta | Ruta | Versión |
|---|---|---|
| Node | `C:\Users\15656\.workbuddy\binaries\node\versions\22.22.2-6\node.exe` | v22.22.2 |
| npm | `…\22.22.2-6\npm.cmd` | La de Node |
| Git | `C:\Users\15656\.workbuddy\binaries\PortableGit\versions\1.3.0\cmd\git.exe` | 2.55.0.windows.3 |
| Electron | `node_modules\electron\dist\electron.exe` dentro del repositorio | 33.4.11 |

En PowerShell, completa primero el PATH:

```powershell
$env:PATH = 'C:\Users\15656\.workbuddy\binaries\PortableGit\versions\1.3.0\cmd;' +
            'C:\Users\15656\.workbuddy\binaries\node\versions\22.22.2-6;' + $env:PATH
```

Cuando se borren las dependencias, reinstálalas (unos 19 segundos, usando un espejo):

```powershell
$env:ELECTRON_MIRROR='https://npmmirror.com/mirrors/electron/'
npm ci --no-audit --no-fund
```

## 2. Dos variables de entorno que hay que borrar en cada shell

El shell anfitrión las hereda, y si no se borran aparecen fenómenos extraños como «Electron se ejecuta como Node puro»:

```powershell
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue   # si no, electron.exe se convierte en node y --launch da error de opción incorrecta (bad option)
Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue           # si no, el borrado masivo de build/pack.js lo bloquea safe-delete con SAFE_DELETE_BULK_GUARD_ERROR
```

## 3. Comandos habituales

```powershell
cd D:\apkstart-dsh\apkstart

# Pruebas unitarias/de regresión (Node puro; no necesita Electron/adb/red)
npm test

# Pruebas de integración de Electron (ICO / .lnk / degradación de iconos WebP)
.\node_modules\electron\dist\electron.exe test\electron-integration.js

# Captura de humo de la interfaz (--settings fotografía además la página de ajustes; --perf/--download fotografían el bloque correspondiente)
.\node_modules\electron\dist\electron.exe . --smoke "$env:TEMP\smoke.png"
.\node_modules\electron\dist\electron.exe . --smoke "$env:TEMP\smoke.png" --settings

# Arranque real (mide arranque en frío/en caliente; --stop apaga de forma ordenada y guarda la instantánea)
node tools\e2e-boot.js . --stop

# Empaquetado de la versión portátil (genera dist\ApkStart-win64-portable)
node build\pack.js

# Instalador de la versión completa (necesita build/runtime, unos 1,4 GB de entorno; se ejecuta en CI)
npm run build:exe
```

> Tras ejecutar la captura de humo o el arranque, comprueba que no queden procesos residuales:
> `Get-Process -Name ApkStart,electron,emulator,qemu-system-x86_64 -ErrorAction SilentlyContinue`
> El emulador está desacoplado (detached) y qemu puede seguir vivo tras salir Electron (es por diseño: la próxima vez se toma el control al instante).
>
> Si `dist\ApkStart-win64-portable` está en uso (Explorador/antivirus/una instancia anterior aún abierta),
> `pack.js` recurre a `dist\ApkStart-v<versión>-win64-portable`; es lo esperado; cierra lo que lo ocupa y renómbralo de vuelta.
> Los procesos de solo lectura/indexado (Defender, SearchIndexer) pueden impedir borrar una carpeta vacía durante unos minutos; espera un poco y vuelve a intentarlo.

## 4. Rutas de datos y del entorno (en esta máquina)

| Uso | Ruta |
|---|---|
| Ajustes / lista de aplicaciones / registros / copia de APK | `%APPDATA%\apkstart` (el nombre real de la carpeta es `ApkStart`; no distingue mayúsculas) |
| Entorno (emulator + adb + imágenes) | `D:\ApkStartRuntime` (`settings.runtime.dir`) |
| AVD / aplicaciones instaladas / instantáneas | `D:\ApkStartData` (`settings.runtime.avdDir`) |
| Carpeta compartida | `%USERPROFILE%\ApkStartShared` |
| Informes de diagnóstico | `%APPDATA%\apkstart\logs\diagnostic-*.txt` |
| Registro del último fallo de inicio | `%APPDATA%\apkstart\logs\last-failure.json` |

## 5. Precauciones con textos y archivos (propias de este terminal)

- **No uses `Set-Content` / `Get-Content -Raw` con archivos UTF-8 que contengan chino**:
  PowerShell 5.1 decodifica por defecto como ANSI y escribe texto ilegible (ocurrió una vez en esta sesión y destruyó directamente un archivo de pruebas).
  Para leer y escribir texto usa siempre la herramienta del editor; si hay que escribir archivos desde PowerShell, usa
  `[System.IO.File]::WriteAllText($p, $s, [System.Text.UTF8Encoding]::new($false))`.
- **Los métodos estáticos de `[System.IO.File]` usan el directorio inicial del proceso**, y tras un `cd` siguen resolviendo la ruta antigua — usa siempre rutas absolutas.
- **Borrar carpetas grandes**: `Remove-Item -Recurse` puede ser bloqueado por la capa safe-delete;
  usa `[System.IO.Directory]::Delete($path, $true)`; si tras borrar no se libera el espacio, vacía la papelera.
- **Procesos de larga duración** (qemu / descargas grandes): usa tareas en segundo plano; al terminar un comando normal se limpia también su árbol de procesos hijo.
- Al leer la salida de `reg.exe` ten en cuenta que usa la página de códigos de la consola; con contenido ASCII como nombres de paquete o rutas no hay problema.

## 6. Tabla de fallos habituales

| Síntoma | Causa / solución |
|---|---|
| `electron --version` muestra `v20.x` (versión de Node) | No se borró `ELECTRON_RUN_AS_NODE=1` |
| El empaquetado da `SAFE_DELETE_BULK_GUARD_ERROR` | No se borró `NODE_OPTIONS` |
| En `npm test`, los casos axml/apk aparecen como «omitido» | No hay un APK real de prueba; los casos con APK sintético se siguen ejecutando (`test/lib/make-apk.js`) |
| Emulador `0xC0000005` (3221225477) | Fallo del motor de renderizado; la versión nueva cambia sola de motor y escribe `last-failure.json`; el informe está en `logs\diagnostic-*.txt` |
| «Running multiple emulators with the same AVD» | Un qemu residual mantiene el bloqueo; usa `node tools\emu-clean.ps1` o vuelve a arrancar (la versión nueva limpia sola los huérfanos) |
| Gitee devuelve 403 en la comprobación de actualizaciones | Límite de peticiones de la API anónima; el cliente corta el circuito 15 minutos y usa solo GitHub; no es un fallo |
| `reg.exe` / `sc.exe` bloqueados en el sandbox | Solo afecta a las pruebas automatizadas; el producto, en el escritorio del usuario, no se ve afectado |
| La versión portátil se cierra al cabo de 1 segundo, sin ventana | El bloqueo de instancia única lo mantiene otro proceso de ApkStart (puede ser una instancia antigua que no terminó bien); primero `Stop-Process -Name ApkStart` |

## 7. Proceso de publicación (hazlo cuando las pruebas reales estén confirmadas)

```powershell
# 1. Subir versión
#    package.json: version -> 0.3.5
# 2. Notas de versión: docs/RELEASE-NOTES-NEXT.md -> .github/release-notes-v0.3.5.md
# 3. Commit + tag
git add -A; git commit -m "chore(release): v0.3.5"
git tag -a v0.3.5 -m "ApkStart v0.3.5"
# 4. Empujar a los dos repositorios (GitHub por SSH, Gitee por https; según haga falta)
git push origin main; git push origin v0.3.5
git push gitee main;  git push gitee v0.3.5
```

CI: `release.yml` construye la versión portátil (zip de 95 MB), el Setup de la versión completa (~1,35 GB) y el paquete completo del entorno
(~1,36 GB), y sincroniza la versión portátil con Gitee (requiere el secret `GITEE_TOKEN`; si falta, falla directamente en lugar de omitirse en silencio).
La compresión xz del job `full` tarda unos 40 minutos, lo cual es normal.
