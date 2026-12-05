# Recorrido del código de ApkStart (para quien se incorpora al desarrollo)

> Dirigido a ingenieros que van a seguir escribiendo código en este proyecto. El objetivo no es repetir el README, sino responder a tres preguntas:
> **en qué capas se divide el código, qué cadena recorre realmente cada acción clave y dónde es más fácil tropezar al cambiar algo**.
>
> Fecha de generación: 2026-11-14 · versión correspondiente **v0.3.5** (desarrollo continuado sobre la v0.3.4, basada en el commit `e1db34b`) · repositorio `RoutineMiku/apkstart`
> Base del recorrido: `src/**` suma 41 archivos y unas 14.845 líneas (js/html/css/ps1), `npm test` = **70 superadas / 0 fallidas**.
>
> **Cómo leer este conjunto de documentos**
> - Lee primero este (visión general + cadenas de llamadas clave + mapa de problemas, unas 360 líneas);
> - Para cambiar «instalar paquete / análisis / iconos / accesos directos» → `CODE-WALKTHROUGH-PARSE.md`;
> - Para cambiar «descarga / despliegue / cambio de fuente / actualización en línea / reglas de rutas» → `CODE-WALKTHROUGH-RUNTIME.md`;
> - Para cambiar «arranque / incrustación de ventanas / asignación del ratón» → los apartados 2.3~2.6 de este documento + `docs/ARCHITECTURE.md`.

---

## 0. Resumen en una página

| Pregunta | Respuesta |
|---|---|
| Qué es | Un «ejecutor de aplicaciones Android» para Windows: shell de Electron + un entorno Android propio (Google Android Emulator / virtualización de sistema completo con QEMU), que instala cada aplicación Android como un icono de escritorio y la abre como una ventana independiente de Windows |
| Arquitectura en una frase | **El proceso principal de Electron orquesta, `core/*` aporta las capacidades de dominio, el agente de ventanas en PowerShell hace el trabajo sucio de Win32 y la capa de renderizado solo hace la interfaz** |
| Qué no hace | No escribe su propio hipervisor, no traduce kernel de Linux/GPU, no monta NTFS (la carpeta compartida se sustituye por sincronización), no depende de emuladores de terceros |
| Dependencias clave | Entorno sin dependencias de terceros, con análisis escrito a mano (zip/AXML/ARSC/PNG/ICO); solo `@napi-rs/lzma` (descomprimir imágenes .xz) + Electron |
| Dónde están los datos | Datos del código `%APPDATA%\apkstart` (settings.json / apps.json / icons / apks / logs), entorno `runtime.dir` (cambiable de unidad), AVD `runtime.avdDir` (cambiable de unidad) |
| De dónde sale la versión | `package.json:version`, que lee `app.getVersion()`; el CI lanza la publicación según el tag `v*` |

---

## 1. Estructura del repositorio

```
apkstart/
├─ src/
│  ├─ main.js                1790 líneas  Proceso principal de Electron: ventana/bandeja/instancia única/CLI/IPC/ciclo de vida
│  ├─ preload.js              130 líneas  Puente seguro contextBridge (la única entrada de la capa de renderizado)
│  ├─ ui/                            Capa de renderizado (HTML/CSS/JS nativos, sin framework)
│  │  ├─ index.html / app.js         Interfaz principal (lista de aplicaciones + ventana de ajustes), app.js 1490 líneas
│  │  ├─ shell.html / shell.js/css   Marco de la ventana de la aplicación (barra de título de 38 px + máscara de inicio)
│  │  └─ assets/                     logo / appicon.ico / códigos QR
│  └─ core/                          Capa de dominio (lo más puro posible en Node, sin dependencia de Electron)
│     ├─ Orquestación  installer.js engine.js container.js
│     ├─ Entorno       emulator.js provision.js userdata.js doctor.js layers.js
│     ├─ Dispositivo   adb.js android.js sharer.js notify.js display.js
│     ├─ Ventanas      appwin.js agent.js win/agent.ps1 win/priority.ps1 windowctl.js pointer.js
│     ├─ Análisis      zip.js axml.js arsc.js apk.js png.js shortcut.js assoc.js
│     └─ Descarga/actualización  download.js sources.js updater.js store.js logfile.js
├─ build/                    Cadena de empaquetado (pack.js / prepare-runtime.js / slim-runtime.js / zip.js / seed/)
├─ test/                     run-tests.js(8) + engine-test.js(11) + auto-test.js(53) + un montón de scripts de sonda en equipo real
├─ tools/                    Scripts de publicación y de comprobación en equipo real (publish-gitee.js, check-*.js, e2e-boot.js)
├─ docs/                     ARCHITECTURE.md, images/, promo/, este documento
├─ engine/                   Caché de descarga del entorno (en gitignore, solo hay un README)
└─ .github/workflows/        ci.yml (pruebas con dos Node), release.yml (versión portátil + completa + sincronización con Gitee)
```

**Dirección de las llamadas entre capas** (solo se permite que las capas superiores dependan de las inferiores):

```
ui/*  ──preload(contextBridge)──▶  main.js
main.js ──▶ installer.js / engine.js / appwin.js / updater.js / sharer.js …
installer.js ──▶ apk.js ──▶ zip.js / axml.js / arsc.js / png.js / shortcut.js
engine.js ──▶ emulator.js ──▶ provision.js(rutas/protección de disco) + userdata.js(ext4) + adb.js
appwin.js ──▶ agent.js ──TCP JSON──▶ win/agent.ps1(C# P/Invoke)
Todas las capas ──▶ store.js (persistencia de ajustes/lista)
```

---

## 2. Cadenas de llamadas clave (míralas antes de tocar el código)

### 2.1 Doble clic en un APK → instalado y con icono de escritorio

```
Doble clic en .apk desde el Explorador
 → HKCU\Software\Classes\ApkStart.apk (registrado por assoc.js, sin administrador)
 → ApkStart.exe "C:\x\a.apk"
 → main.js parseArgs() → runInstall(filePath)              main.js:537
     ├ Antirreentrada: installBusy (varios clics/arrastres solo ejecutan una vez)   main.js:540
     ├ installer.install()                                 installer.js:141
     │   ├ /\.(apks|xapk)$/ → parseBundle() (extrae fragmentos a una carpeta temporal)  installer.js:26
     │   ├ parseApk()  →  zip.js → axml.js → arsc.js        apk.js:75
     │   ├ isArmOnly(meta) && sin imagen Play →
     │   │     ensureCompatImage() + switchToCompat()        installer.js:159
     │   └ runtime.ensure()  → véase 2.3
     ├ installer.finishInstall()                            installer.js:179
     │   ├ emulator.invalidateSnapshot() (tras instalar, la instantánea antigua queda invalidada)
     │   ├ adb install -r -g -t (si falla con NO_MATCHING_ABIS, cambia solo a la imagen de compatibilidad y reintenta)
     │   ├ Icono guardado en disco como PNG + iconToIco() (el WebP lo decodifica el proceso de renderizado)  main.js:213 decodeIcon
     │   ├ Copia de seguridad del APK en apks/ (para reinstalar automáticamente más adelante)
     │   ├ resolveLauncher(): se toma como válido el LAUNCHER que resuelve el sistema    adb.js
     │   ├ store.upsertApp()
     │   └ createShortcut(): dos .lnk, escritorio + menú Inicio        installer.js:286
     └ Notificación / actualización de la caché de iconos del Explorador
```

**Por qué `resolveLauncher` debe ejecutarse después de instalar**: la «Activity principal» que se resuelve dentro del APK muchas veces no es el verdadero LAUNCHER (en Hongguo, series cortas, es `SplashActivity` y no `MainFragmentActivity`), y usar el punto de entrada equivocado se salta la inicialización → cierre inesperado a los 3~8 segundos. Véase `docs/ARCHITECTURE.md`.

### 2.2 Doble clic en el icono de escritorio → aparece la ventana de la aplicación

```
<nombre-de-la-app>.lnk → ApkStart.exe --launch <pkg> (el lnk lo escribe shortcut.js, con AppUserModelId)
 → main.js parseArgs() solo reconoce la forma com.foo.bar              main.js:201
 → ¿Ya hay una instancia? second-instance → runLaunch()                 main.js:1477
 → runLaunch(pkg)                                          main.js:606
     ├ openAppWindow(): abre al instante una ventana con solo barra de título + máscara de inicio  main.js:286
     ├ armAgent(): primero envía scope al agente de ventanas y activa la «supresión residente»  main.js:1547
     ├ installer.launch()                                  installer.js:385
     │   ├ runtime.ensure() (véase 2.3)
     │   ├ beforeStart → prepareForeground() (inmersivo/animaciones desactivadas/pliegue del bloqueo de pantalla)
     │   ├ ¿La aplicación no está en el entorno actual? Se reinstala automáticamente desde el APK de copia de seguridad        installer.js:404
     │   ├ grantRuntimePermissions()
     │   └ startApp() + staysAlive() (ventana de 25 s / supervivencia continua de 4 s)
     │        Si falla, 3 reintentos → pm clear + completar permisos → se lanza una vez más
     │        Si se cae con evidence(APP_CRASHED) → cambia solo a la imagen de compatibilidad y vuelve a empezar
     ├ appWin.embed(): SetParent incrusta la ventana del emulador        appwin.js:213
     └ runtime.beginApp(pkg): detiene las demás Apps, sube la prioridad, activa sincronización/notificaciones  engine.js:901
```

**La incrustación no es «proyectar» la imagen**, sino hacer `SetParent` de la propia subventana Qt del emulador a la ventana anfitriona de Electron y después `SetWindowPos` según el rectángulo del área de cliente. Por tanto:
- La imagen es de renderizado nativo, a 60 fps nativos, y el ratón y el teclado entran directamente en el guest;
- Hay que usar `app.disableHardwareAcceleration()`; si no, la capa DirectComposition de Chromium tapa la subventana (`main.js:72`);
- Al cerrar la ventana hay que hacer **primero park (SetParent(NULL)+SW_HIDE) y después destruir al anfitrión**; si no, Windows vuelve a colgar la subventana del escritorio (`appwin.js:318` / `agent.ps1:990`).

### 2.3 `runtime.ensure()`: qué hace realmente un arranque

`engine.js:796 _ensureInner()`, que prueba por orden y **vuelve en cuanto un paso tiene éxito**:

1. `client.isOnline()` → si ya hay un dispositivo en línea: se reutiliza directamente con `prepare()`;
2. `adoptExisting()` (`engine.js:708`) → se escanean los puertos de los emuladores aún vivos (`tasklist` + `netstat` para encontrar los puertos de escucha de qemu, sin adivinar 5554), tras `adb kill-server` se hace `connect` + `getprop sys.boot_completed` uno por uno, y el que se pueda tomar se reutiliza directamente;
3. Si en `adb devices` ya hay un `emulator-NNNN` → se reutiliza;
4. Si el proceso existe pero el dispositivo está sin conexión → `emulator.stop()` y empezar de nuevo;
5. `engine.mode === 'attach'` → se sondean los puertos habituales de WSA/MuMu/LDPlayer/Nox/MEmu (camino avanzado);
6. Camino por defecto:
   - `provisioner.materializeImages()` expande la imagen del sistema `.xz/.gz` (si ya está expandida pasa al instante);
   - `checkEnv()` juzga si adb/emulator/sysimg están completos;
   - `killOrphanEmulators()` limpia los qemu residuales (si no, el bloqueo del AVD da FATAL);
   - `bootEmulator()` → `emulator.start()` (véase 2.4) → tras el éxito `prepare()` (ensureFreeform + perro guardián) → a los 20 s, en reposo, se guarda la instantánea.

La capa exterior de `ensure()` es una **Promise idempotente** (`engine.js:787`): cuando coinciden el precalentamiento y un clic del usuario solo se lanza una máquina, para evitar que se disputen el bloqueo del AVD.

### 2.4 `emulator.start()`: el bucle de arranque con degradación automática

El núcleo de `emulator.js` es «`doctor.planVariants()` genera hasta 4 juegos de parámetros → se prueban uno a uno → cada juego se juzga con probe → si el proceso se cae o hay un registro fatal se pasa al siguiente»:

- Los parámetros los deduce `doctor.chooseProfile()` (memoria/núcleos/LCD/GPU/partición data/puertos), y `liteMode` reduce las vCPU a 1/4 de los núcleos físicos (2~3);
- `gpuMode=auto` elige el backend según la versión de emulator (la 37.x usa `host`, las antiguas `swiftshader_indirect`), con `software` como último recurso;
- `badGpu` recuerda el backend que «se cayó en el último arranque» (la key lleva la versión de emulator, y al actualizar se invalida sola);
- En cada ronda probe envía **un solo** comando adb (`getprop sys.boot_completed; pm path android`), y tras 6 rondas con error se autorrepara con `resetAdbServer()`;
- **La partición `/data` la fabrica el propio ApkStart** (`userdata.js` + `ensureDataPartition()`, `emulator.js:348`): el `userdata.img` de la imagen oficial es solo un marcador de 1 MB lleno de ceros, y lanzar directamente `emulator.exe` se salta el formateo → el guest cae en un bucle de reinicios de recovery. Por eso en el primer inicio se escribe a mano un ext4 con bloques de 4 KB (con `FILETYPE|ENCRYPT`, `ext_attr`), y después se amplía a la capacidad configurada con el `qemu-img resize` + `resize2fs` incluidos.

### 2.5 Reglas de almacenamiento/rutas (aquí están todos los issues relacionados con cambiar de unidad)

| Concepto | Ubicación en el código | Por defecto | ¿Se puede cambiar de unidad? |
|---|---|---|---|
| Carpeta de datos del código `DATA_DIR` | `store.js:10` | `%APPDATA%\apkstart` | No (la caché se mueve a la unidad del AVD cuando C va justa, con `relocateUserDataIfCrowded()`, `main.js:50`) |
| Raíz del entorno `paths().root` | `provision.js` | `DATA_DIR\runtime` | Sí: `runtime.dir` |
| Carpeta del AVD `paths().avdHome` | `provision.js` | `DATA_DIR\avd` | Sí: `runtime.avdDir` |
| Carpeta de expansión de la imagen del sistema `paths().sysImgRoot` | `provision.js` | `DATA_DIR\system-images` | Sigue a la raíz del entorno (**debe tener las mismas reglas que el destRoot de `materializeImages`**; por no tenerlas se llegó a guardar dos copias en la unidad C) |
| Carpeta compartida | `store.js:99` | `%USERPROFILE%\ApkStartShared` | Sí: `sharedDir` |

### 2.6 El agente de ventanas (`agent.ps1`): por qué existe

El `windowsHide` de Node no alcanza las ventanas de consola de `qemu` / `netsimd` que el propio emulator lanza desacopladas (las ventanas pertenecen a `conhost.exe` y el pid no coincide). Por eso hay un **proceso PowerShell residente** con C# incrustado + P/Invoke, que se dirige por TCP local con un JSON por línea:

| Comando | Función |
|---|---|
| `scope {dirs, pid}` | Declara «los procesos de qué carpetas cuentan como nuestros» + el pid del proceso principal. **Sin scope no se toca ni una ventana** |
| `embed {host,x,y,w,h}` | `SetParent` + `SetWindowPos` para incrustar en la ventana anfitriona; si el pid del anfitrión no es el del proceso principal se rechaza (`host-not-ours`) |
| `fit` | Reacomoda la subventana siguiendo el resize/move de la ventana anfitriona |
| `park` | Separa + oculta (hay que hacerlo antes de destruir al anfitrión) |
| `boothide on/off` | Supresión residente: periódicamente hace `ShowWindow(0)` a la ventana principal del emulador/barra de herramientas/ventanas negras de consola, saltándose la ya incrustada |
| `hook on/off {right,wheel,side}` | Gancho global del ratón (clic derecho atrás / rueda agrupada / botones laterales), **solo se instala con la ventana de la aplicación en primer plano y se desinstala en cuanto pierde el foco** |
| `rotate` / `hide` / `show` / `probe` / `windows` / `consoles` / `quit` | El resto |

**La lección central de la v0.3.4: el nombre de clase no es una identidad; la ruta del proceso sí.** La versión antigua reconocía las ventanas por `QWindowIcon`, y WeChat 4.x es justo Qt6 con exactamente el mismo nombre de clase → «al abrir ApkStart, desaparece la ventana de WeChat». Ahora todas las decisiones pasan primero por `IsOurs(pid)` (`agent.ps1:168`), y las ventanas negras de consola siguen la cadena de procesos padre de conhost + título que contiene la carpeta de scope (`agent.ps1:219`).

---

## 3. Responsabilidades de cada capa e interfaces clave

### 3.1 `main.js` (orquestación del proceso principal)

| Bloque | Líneas | Descripción |
|---|---|---|
| Decisiones previas al inicio | 40-72 | `relocateUserDataIfCrowded()` (mover la caché cuando C va justa), `disableHardwareAcceleration()` |
| Toma de control automática de la versión completa | 97-171 | Si junto al exe hay `runtime/` + cualquier imagen completa → se escribe solo `runtime.dir` y se activa el modo de compatibilidad; exige `sameTree` (solo se acepta el árbol de la carpeta del EXE de esta ejecución), para evitar que tras mover la versión portátil se siga usando el paquete antiguo |
| Instancia única + parámetros | 196-209, 1473-1482 | `--launch <pkg>` / `<path.apk>` / `--autostart`; second-instance reparte a la instancia en ejecución |
| Bandeja | 468-530 | Acceso directo a las 8 primeras aplicaciones, cambio de pantalla completa, recrear accesos directos, buscar actualizaciones, salir |
| Instalación | 537-573 | `runInstall()`: antirreentrada + el error solo muestra una notificación del sistema |
| Inicio | 606-662 | `runLaunch()`: véase 2.2 |
| Actualización | 579-604 | `runUpdate()`: `updater.prepare()` → `apply()` → salir para que el script tome el control |
| IPC | 702-1469 | Unos 120 canales, agrupados por dominio (apps/apk/settings/display/runtime/provision/doctor/android/update/window/shell) |
| Ciclo de vida | 1484-1790 | En `whenReady` se ensamblan todos los objetos; `before-quit` sale en dos fases (primero park de las ventanas y después la salida real) |

**Convención de nombres IPC**: `dominio:acción`; la capa de renderizado solo puede llamar mediante `window.apkstart.*` que expone `preload.js`, y los eventos enviados están en una lista blanca (`preload.js:120`).

### 3.2 `core/engine.js` (ciclo de vida del entorno)

Exporta `class Runtime`: `ensure / prewarm / boot / stop / adoptExisting / beginApp / endApp / status / diagnostics / cleanup / dispose`.
Invariantes clave:

- `ensure()` y `prewarm()` son ambas Promises idempotentes;
- `dispose()` **nunca mata qemu a la fuerza** (matarlo trunca la instantánea quickboot que se está escribiendo → la próxima vez solo cabe el arranque en frío);
- Una instancia tomada no tiene identificador proc local, y `vmRunning` debe mirar además `adb isOnline()`; si no, el perro guardián nunca podría recuperarla;
- El perro guardián de inactividad hace una ronda cada 60 s: solo se detiene cuando vence `idleShutdownMinutes` y no hay ninguna App activa.

### 3.3 `core/emulator.js` (adaptador del emulador)

Responsabilidades: creación del AVD/generación de parámetros/lanzamiento del proceso/probe/instantáneas/prioridad/puertos/limpieza de huérfanos/partición de datos. Hacia fuera: `start/stop/running/scheduleSnapshotSave/saveSnapshotNow/cancelSnapshotSave/invalidateSnapshot/ensureDataPartition/resizeDataPartition/dataInfo/setPriority/killOrphanProcesses/resetAdbServer/versions`.
Los puntos delicados se concentran en el comentario de la cabecera del archivo (`emulator.js:330-347`): el tamaño de bloque debe ser 4096, el bit `encrypt` debe reponerse el último, `ram.bin` frente a `ram.img`, y `emulator.exe` es solo un lanzador.

### 3.4 `core/adb.js` (operaciones del dispositivo)

`class AdbClient`：`isOnline/shell/exec/install/installMultiple/uninstall/startApp/forceStop/clearData/runningPackages/wmSize/setOrientation/keyBack/keyForward/input/prepareForeground/grantRuntimePermissions/dismissPermissionDialog/resolveLauncher/ensureFreeform/devices/connect/killServer`。
Clave para el rendimiento: el **canal de entrada de `adb shell` residente** (`input()` usa `echo __APKSTART_<id>__` para la respuesta/contrapresión), de modo que el clic derecho = atrás y la rueda ya no lanzan un proceso adb por cada paso.

### 3.5 `core/installer.js`

Véase 2.1. Dos rutas de «autorreparación» adicionales que conviene recordar: `switchToCompat()` (tras cambiar de imagen, reinstala las aplicaciones ya instaladas desde el APK de copia de seguridad) y `ensureShortcuts()` (al iniciar, completa los iconos/accesos directos que las versiones antiguas no llegaron a crear).

### 3.6 `src/ui/`

- `app.js`: una máquina de estados en un solo archivo (el objeto `state` + un montón de funciones render), sin framework; todas las llamadas al backend son `await window.apkstart.xxx()`;
- Progreso de instalación: en `installFiles()` un toast fijo (sticky) + evento `install:progress`, **al fallar primero `off()` y después `dismiss()`** (el antiguo «el mensaje de fallo se repite sin fin» era justo esto);
- `shell.html/js`: marco de la ventana de la aplicación, con solo los cuatro botones de girar/minimizar/maximizar/cerrar + la máscara de inicio.

### 3.7 Persistencia `core/store.js`

`getSettings()` hace cada vez `deepMerge(DEFAULT_SETTINGS, valor en disco)` y **fuerza la migración** de tres configuraciones históricas (`headless=false` / `hideAfterLaunch=false` / `freeform=false`);
`saveSettings()` escribe tmp + rename (escritura atómica) y se ocupa de la traducción `resourceMode` → `liteMode/priorityMode/renderSize`.
`apps.json` es un array `{ apps: [...] }`, y `upsertApp` fusiona por `package`.

---

## 4. Cadena de construcción / publicación

| Comando | Script | Producto |
|---|---|---|
| `npm run pack` | `build/pack.js` | `dist/ApkStart-win64-portable/` (~226 MB descomprimido, y el entorno se descarga en el primer inicio) |
| `node build/zip.js <dir> <zip>` | `build/zip.js` | Compresión con 7-Zip `-mx=9` + autoverificación con el analizador de zip propio; **si supera 100 MiB falla directamente** (límite de un archivo de Gitee) |
| `npm run runtime` | `build/prepare-runtime.js` | `build/runtime/` (emulator adelgazado + imágenes xz/gz + `build/seed/userdata.img.gz`) |
| `npm run build:exe` | Los dos pasos anteriores + `electron-builder --win nsis` | `dist/release/ApkStart-<ver>-Setup.exe` (~1,32 GB, con el entorno integrado) |
| `npm test` | `run-tests.js` + `engine-test.js` + `auto-test.js` | 70 pruebas de Node puro |
| `npm run test:boot` | `test/boot-test.js` | Arranque real de un guest Alpine, que verifica los parámetros de QEMU/creación de disco/apagado ordenado |
| `npm run selftest` | `scripts/selftest.js` | Aceptación de extremo a extremo sobre el dispositivo ya instalado (adb/versión/freeform/carpeta compartida; con `--apk` recorre instalar→iniciar→captura completo) |

`.github/workflows/ci.yml`: Windows × Node 20/22 ejecuta `npm test` + `test/pointer-hook-logic.ps1` (para evitar que se rompa la asignación del ratón).
`.github/workflows/release.yml`: tag `v*` → job `build` (zip de la versión portátil → GitHub Release → sincronización con Gitee; si falta `GITEE_TOKEN` falla directamente en lugar de omitirse en silencio) + job `full` (ensamblar el entorno → xz → Setup NSIS → subir a la Release + zip del paquete completo del entorno).

**Lista de comprobación de publicación** (resumida de las trampas históricas):
1. Hay que subir el número de versión en `package.json` (si no, el cliente juzga «ya es la última»);
2. Si se escribe `.github/release-notes-<tag>.md` se usa, y si no `--generate-notes`;
3. El job `full` tarda ~40 minutos (compresión xz de 1,1 GB);
4. Gitee con `tools/publish-gitee.js`, con prioridad para el paquete completo y fragmentando solo si supera el límite;
5. Tras publicar, comprobar que «el paquete publicado == el código»: mirar si el `agent.ps1` dentro del zip contiene `SetScope`/`IsOurs`, y la versión de `package.json`.

---

## 5. Pruebas y herramientas de verificación en equipo real

- **Regresión de Node puro** (obligatoria en CI): `test/auto-test.js` cubre la matriz de parámetros de doctor, la máquina de estados del contenedor, el descargador/doble fuente, la lógica de pointer, la rotación del registro, etc.;
- **Sondas en equipo real** (se ejecutan a mano en la máquina local, no se pueden ejecutar en el sandbox): `tools/check-windows.js` (fuga de ventanas durante todo el arranque), `check-console.js` (ventanas negras), `check-launch-clean.js` (instalar+abrir+incrustar), `check-quit-clean.js` (restos tras salir), `check-update.js` (API real de GitHub), `e2e-boot.js` (tiempos de arranque en frío/en caliente);
- **Prueba de humo de la interfaz**: `electron . --smoke out.png`, junto con `--settings` / `--perf` / `--download` para fotografiar cada zona de la página de ajustes;
- **Pruebas de lógica en PS**: `test/pointer-hook-logic.ps1` maneja por reflexión la devolución de llamada del gancho; `agent-compile.ps1` solo verifica que el C# compile.

> Entorno de pruebas real de esta máquina de desarrollo: **Node 22.22.2 / npm (`.workbuddy/binaries/node`)**, **PortableGit 2.55**, Electron 33.4.11 (`node_modules/electron/dist`), entorno `D:\ApkStartRuntime` (emulator 37.3.9.0 + AEHD Operational), AVD `D:\ApkStartData`, datos `%APPDATA%\apkstart`.

---

## 6. El mapa de problemas actual (lo que más conviene mirar primero al incorporarse)

### 6.1 Bugs calientes conocidos (correspondientes a issues de GitHub)

| Issue | Fenómeno | Ubicación localizada en el código |
|---|---|---|
| #21 Instalar 2GB+ se atasca | Un APK grande da error y «en la esquina inferior derecha se queda girando» | `apk.js:78` `fs.readFileSync(filePath)` lee el paquete entero y choca con el límite de un solo Buffer de Node; debería usarse el `ZipFile` que ya hay en `zip.js` (lectura en streaming por fd del directorio central) |
| #20 / #25 No arranca (0xC0000005) | Tras imprimir Userspace boot properties, el emulator da `exit 3221225477` | Los dos casos son NVIDIA + emulator 37.3.9.0 + `-gpu host`; la versión del entorno de esta máquina es la misma, y se puede reproducir en el sitio |
| #26 La instalación es demasiado lenta/se atasca en preparar el entorno | El primer despliegue se detiene en la descarga | `provision.installRuntimePack()` / ruta de descarga pieza a pieza de la fuente oficial; cortacircuito por limitación de Gitee |
| #23 La versión portátil con carpeta del entorno indicada sigue descargando en AppData | Reglas de rutas inconsistentes | La conexión entre `paths().root` y `materializeImages` / `sysImgRoot` (véase 2.5) |
| #27 / #28 Ventanas de WeChat, UU Remote ocultadas | Ya corregido en la v0.3.4 (scope/IsOurs) | `agent.ps1:168`, basta con que el usuario actualice |
| PR #18 / #22 | Duplican la implementación ya fusionada | #18 fue sustituido por `b3fc7c2`; el orden de parámetros de `_qemuImg` de #22 ya se corrigió en `emulator.js:403` |

### 6.2 Defectos de implementación confirmados (verificados línea a línea durante el recorrido, sin corregir)

| # | Ubicación | Defecto | Impacto |
|---|---|---|---|
| 1 | `apk.js:78` / `installer.js:27` | `fs.readFileSync` lee el APK entero | Con 2GB+ revienta seguro (issue #21); analizar un paquete grande en un equipo de poca memoria también es peligroso |
| 2 | `zip.js` entero | **No hay Zip64** (`zip.js:29-30,37,161-162,180`) | Con más de 65535 entradas se pierden entradas en silencio; una sola entrada de más de 4GiB da directamente `RangeError` (la imagen del sistema / el paquete de actualización antes o después se topan con ello) |
| 3 | `assoc.js:62-63` | El «conservar la asociación original del usuario» que prometía el comentario no existe, y al desinstalar se vacía incondicionalmente el valor predeterminado de `.apk` | Se borra la asociación de APK que el usuario tenía; el módulo no tiene ninguna prueba |
| 4 | `logfile.js:19-21` | Con `bak === file` se borra primero y luego se hace rename | Con nombres de archivo que no sean `*.log` se pierde el registro (`appLog` es justo `app.log`, por eso no ha estallado) |
| 5 | `provision.js:531` + `sources.js:412` | Al empezar el despliegue se fija `percent:1`, y después se mide **en serie** la velocidad de cada dirección con hasta 9 s | 4 candidatos = 30 s+ sin progreso → el usuario cree que «se atascó en preparar el entorno» (issue #26) |
| 6 | `provision.js:575-576` / `:790` | El fallo de expansión de `.xz` lo tragan dos capas de `catch` | El progreso se detiene en el 99 % y luego vuelve a «completar con la fuente oficial», descargando en vano otro juego de 1,4 GB |
| 7 | `provision.js:262-277` | A la tabla `need` de `guardDisk` le falta la entrada `'runtime'`, y solo estima 1536 MB | El paquete completo + la expansión son en realidad unos 5 GB, y aun superando la protección puede llenarse el disco |
| 8 | `updater.js:80` | La coincidencia de respaldo de la versión portátil `/\.zip$/i` | Cuando una versión solo tiene `ApkStart-runtime-*.zip`, se toma por error por paquete de actualización y se descomprime en la carpeta del programa |
| 9 | `main.js:165-168` | `bootstrapBundledRuntime()` sobrescribe directamente el `runtime.dir` que el usuario fijó cuando «la carpeta de la versión portátil trae runtime» | «Fijé la carpeta del entorno y aun así descarga en AppData» (issue #23) |
| 10 | `main.js:213` / `shortcut.js:120` | El icono WebP depende de la decodificación en un BrowserWindow oculto | En escenarios de Node puro / sin GUI se degrada en silencio a la imagen provisional de marca, y «fallo de decodificación» y «sin icono» no se pueden distinguir |
| 11 | `apk.js:29,67` | La lista blanca de formatos de icono solo tiene `.png`/`.webp`, y no recorre recursivamente el `<bitmap>` del XML | Los iconos `.jpg` y las combinaciones adaptive-icon extraen la imagen equivocada |
| 12 | `arsc.js:65-77` | La puntuación de config son constantes puestas a ojo (`anydpi` resta 500, `language` resta 40) | Una aplicación china puede obtener el nombre en inglés; los tres tipos de codificación de entry no tienen pruebas, y al fallar vuelve en silencio al valor por defecto |

### 6.3 Problemas estructurales (para una fase posterior)

1. **Unificar la ruta de archivos grandes**: `apk.js` / `installer.parseBundle()` pasan al `ZipFile` existente (por fd en streaming, desde `zip.js:128`) — el pico de memoria baja de «el tamaño del archivo» a «unos pocos MB», y de paso se resuelve el límite de 2 GB. Ojo: la semántica de `read()` de las dos clases es distinta (`ZipArchive` devuelve null / `ZipFile` lanza error), y al sustituir hay que añadir la comprobación `has()`;
2. **Añadir Zip64**: cuando el EOCD tiene `0xffff/0xffffffff`, localizar el EOCD de Zip64 (`0x06064b50`) y el locator (`0x07064b50`), y cambiar 4 campos a u64;
3. **Dividir los archivos grandes**: el registro de IPC de `main.js` (1790 líneas) dividido por dominios en `src/main/ipc/*.js`; `emulator.js` (1064 líneas) dividido en tres bloques «matriz de parámetros / instantáneas / partición de datos»;
4. **Capacidad de diagnóstico insuficiente** (en los informes de #20/#25 había `attempts: []`, `bootLog: []`): cuando falle, escribir `emulator.attempts` y la cola de emulator.log en el informe de diagnóstico, y traducir el código de salida a un texto legible (`3221225477` = 0xC0000005 violación de acceso);
5. **Capa de compatibilidad de GPU**: `-gpu host` se cae con algunos controladores NVIDIA + emulator 37.3.9, y sobre el mecanismo `badGpu` se puede añadir una regla «código de salida 0xC0000005 → degradar automáticamente y recordarlo»;
6. **Huecos de pruebas** (ordenados por riesgo): AXML/ARSC sin casos de bytes sintéticos (cuando falta el fixture de APK real se omite todo el tramo → cobertura cero en CI), `arsc.resolve()` sin ninguna aserción, `.apks/.xapk` sin casos, `assoc.js` sin cobertura, `pngToIco`/`writeShortcut` no están en `npm test`;
7. **Los recursos de Gitee no coinciden con los de GitHub** (la v0.3.4 solo tenía el paquete portátil en Gitee): el proceso de publicación ya tiene `publish-gitee.js`, pero el CI necesita el secret `GITEE_TOKEN` para no fallar.

### 6.4 Los puntos de la cadena de despliegue donde más fácil es que haya problemas (referencia rápida de 11 puntos)

| Fenómeno (visto por el usuario) | Ubicación en el código | Mecanismo |
|---|---|---|
| Atascado en «preparar el entorno» al 1~3 % | `provision.js:531` + `sources.js:412` | Medición de velocidad en serie, sin progreso en bytes |
| Se detiene en el 99 % y vuelve a «usar la fuente oficial» | `provision.js:575-576,790` | El fallo de expansión de `.xz` se traga |
| «Fijé la carpeta del entorno y aun así descarga en AppData» | `provision.js:217-224,726` + `main.js:165-168` | Tres ramas de `sysImgRoot` siguen usando la carpeta antigua + la toma de control de la versión completa sobrescribe el ajuste |
| Hay disco de sobra y dice que no hay espacio | `provision.js:262-277` | El guard solo estima 1,5 GB |
| El progreso se atasca al 95 % | `download.js:446-503` | Bloque final arrastrado por una fuente lenta; ya se añadió el cambio de fuente por baja velocidad + garantía de settle |
| Tras cortarse la conexión se invalida toda la descarga | `download.js:155,188-191` | Al ver un archivo a medias se degrada a un solo flujo |
| La actualización se atasca en «Reemplazando el programa» | `updater.js:271,280-285,315-323` | El script de sobrescritura **no puede ser detached**, y los antivirus lo bloquean |
| La carpeta del programa tiene 1,5 GB de archivos de más | `updater.js:80` | El paquete completo del entorno se tomó por un paquete de actualización |
| Una versión de Gitee no tiene paquete de instalación | `release.yml` + `sources.js:172-204` | Si falta el token falla directamente; los fragmentos deben ser part1..N consecutivos |
| Tras cambiar de fuente sigue yendo a la dirección antigua | `main.js:819-825` | `provision._cache.*` no tiene punto de invalidación y hay que reiniciar |
| El AVD se juzga «ya en uso» | `layers.js:87-90` + `engine.js:856` | Quedan `*.lock` residuales, que el panel de limpieza puede recuperar |

> **Tres «mira primero aquí» para quien se incorpora**
> 1. Una sola función basta para explicar el ochenta por ciento de los problemas de despliegue: `Provisioner.checkEnv()` (`provision.js:367`);
> 2. Las reglas de rutas están en un solo sitio: `Provisioner.paths()` (`provision.js:197`), y el código nuevo que coloque archivos del entorno debe tomar la ruta de ahí;
> 3. Las estrategias de descarga están todas concentradas en `Sources` + `downloadMulti`; no escribas otro juego aparte en `provision.js`.

### 6.5 Registro de correcciones locales (v0.3.5-dev, sin publicar ni hacer push)

Segunda ronda de desarrollo del 2026-11-14: solo se cambió el espacio de trabajo local, y `npm test` pasó de **98 a 113 elementos, todos en verde**
(run-tests 3→8 + engine-test 25 + auto-test 70→80, con casos de regresión nuevos de APK sintético / paquete dividido .xapk /
materializeImages / Zip64 / recursos de actualización / 0xC0000005 / límites del registro / guardado de fallos / composición del componente de inicio, etc.),
y se ejecutó una validación de extremo a extremo con un arranque en frío real (25 s) / arranque en caliente (5 s, con acierto de instantánea) / apagado ordenado (instantánea guardada);
**con un APK sintético de 2,15 GB medido: análisis en 18 ms y RSS del proceso 47 MB** (la ruta antigua necesitaba unos 2,2 GB de memoria contigua),
y `assoc` se probó con el registro real del equipo en un ciclo «copia de seguridad → registrar → desregistrar → restaurar»
(la asociación original del equipo era `MuMuPlayer.apk`, y se restauró tal cual).

| # | Qué se corrigió | Ubicación | Por qué |
|---|---|---|---|
| 1 | `parseApk` / `parseBundle` pasan a lectura en streaming del ZIP en versión de archivo | `apk.js:80-95`, `installer.js:27-60` | Los APK de 2GB+ ya no chocan con el límite de un solo Buffer de Node; cada fragmento de los paquetes divididos también se escribe en disco en streaming |
| 2 | ZIP admite Zip64 (EOCD locator + extra id=0x0001) | `zip.js:9-92`, `zip.js:151-236` | Con más de 65535 entradas ya no se trunca en silencio; las entradas enormes ya no se salen de rango ni pierden el desplazamiento |
| 3 | El tiempo límite de `adb install` crece según el tamaño del paquete (tope de 20 minutos) | `adb.js:105-114` | Un paquete de 2 GB con push + dexopt supera los 4 minutos fijos |
| 4 | Despliegue: la medición de velocidad pasa a llevar progreso (fuente i/n, 6 s por fuente) | `sources.js:408-424` | «Atascado en preparar el entorno» ya no es un tramo de 30 segundos sin progreso |
| 5 | El fallo de expansión de la imagen ya no se traga, y pasa a `.part` + renombrado atómico; el criterio de «ya expandido» pasa a ser no menor que el tamaño del comprimido (una imagen a medias se vuelve a descomprimir) | `provision.js:766-826` | La versión antigua, tras detenerse al 99 %, volvía a la fuente oficial y descargaba otros 1,4 GB; un system.img a medias se tomaba por terminado |
| 6 | `guardDisk('runtime')` añade una estimación de 5000 MB | `provision.js:262-268` | El pico de paquete completo + expansión es de unos 4,7 GB, y la estimación antigua solo era de 1,5 GB |
| 7 | La carpeta del entorno fijada a mano por el usuario ya no la sobrescribe el runtime integrado | `main.js:136-162` | Issue #23 «fijé la carpeta y aun así descarga en AppData» |
| 8 | El `.zip` de respaldo del actualizador excluye `ApkStart-runtime-*.zip` | `updater.js:73-88` | Evita que, cuando una publicación carece del paquete portátil, se descomprima como paquete del programa el paquete completo del entorno de 1,5 GB |
| 9 | Regla de diagnóstico 0xC0000005 + bajar GPU automáticamente + guardar el fallo en disco | `doctor.js:320-330`, `emulator.js` (`describeExitCode` / `_persistFailure` / `lastFailure` / `tailLogFile`), `engine.js:diagnostics` | Issue #20/#25: la causa raíz de `attempts: []`, `bootLog: []`, UNKNOWN en el informe era que los datos solo estaban en memoria |
| 10 | Al desinstalar, `assoc` restaura la asociación `.apk` que tenía el usuario | `assoc.js:40-135` | La implementación antigua vaciaba incondicionalmente el valor predeterminado (la protección que prometía el comentario no existía) |
| 11 | Guarda de límite `bak === file` en la rotación del registro | `logfile.js:15-30` | Con nombres de archivo que no son `.log` se borraba primero y luego se hacía rename, y se perdía el registro |
| 12 | Iconos: la lista blanca añade jpg, el XML de iconos se recorre recursivamente 3 niveles, la imagen provisional se distingue y se da un aviso suave | `apk.js:27-115`, `shortcut.js:109-140`, `installer.js:210-235,289-300` | Los iconos `.jpg`/adaptive-icon/layer-list ya no se convierten siempre en imagen provisional; cuando de verdad no se puede decodificar, se avisa al usuario |
| 13 | UI de fallo de instalación: los avisos de error se recogen de forma unificada con `install:error` y se limpia el «Instalando» girando | `ui/app.js:469-520,1446-1460`, `main.js:566` | En el issue #21, «dio error y en la esquina inferior derecha seguía cargando» |
| 14 | Nueva prueba de regresión de «APK sintético»: un manifiesto AXML fabricado + icono PNG + directorio ABI, que cubre la base de `attributeStart`, `package` sin espacio de nombres, atributos enteros y el análisis de la Activity de inicio; los paquetes divididos `.xapk` y `materializeImages` (expandir/omitir/imagen mala sin dejar nada a medias) tienen casos específicos aparte | `test/lib/make-apk.js`, `test/run-tests.js`, `test/auto-test.js` | Cuando falta el fixture de APK real, axml/apk tienen cobertura cero en el CI; la expansión de la imagen es el paso más frágil del despliegue |
| 15 | **Tras una instalación nueva, al pulsar el icono solo se veía el escritorio de Android**: `startApp` componía incondicionalmente `${pkg}/${activity}`, mientras que `resolveLauncher`/el registro de la instalación nueva guarda el componente completo `pkg/class` → el componente de `am start` pasaba a ser `pkg/pkg/class`, y el sistema lo cancelaba directamente (result code=-92). Se añadió `componentArg()` para unificar las dos formas, y `parseResolvedActivity()` tolera las líneas vacías finales/líneas priority | `adb.js:105-131,520`, `test/auto-test.js` | Es un **bug heredado descubierto en las pruebas reales** (en la v0.3.4 también existía), que solo afecta a «aplicaciones recién instaladas/reinstaladas»; el apps.json antiguo (nombres de clase sueltos) no lo dispara |

> Aún sin hacer (para la siguiente ronda): dividir el IPC de `main.js`, dividir `emulator.js`, hacer configurable la puntuación de config de `arsc`,
> sacar la bandeja/el menú de actualización de las 1790 líneas de `main.js`, y los casos de bytes sintéticos de `arsc.js` (`axml.js`/`apk.js`
> ya los cubre el caso de «APK sintético» de `test/run-tests.js`, y ya no dependen de un fixture externo).

---

## 7. Apéndice: referencia rápida de módulos

### 7.1 Firmas exportadas de `src/core`

| Módulo | Exportaciones principales |
|---|---|
| `store.js` | `DATA_DIR/ICON_DIR/APK_DIR`、`getSettings/saveSettings/getApps/saveApps/upsertApp/removeApp/getApp/iconPath/apkPath/ensureDirs/DEFAULT_SETTINGS` |
| `engine.js` | `class Runtime`、`MONITOR_PORT` |
| `emulator.js` | `class EmulatorEngine` |
| `provision.js` | `class Provisioner`（`paths/checkEnv/installAdb/installEmulator/installSystemImage/installPlayImage/installAehd/installQemu/materializeImages/installRuntimePack/guardDisk/emulatorAccel/hypervisor`） |
| `installer.js` | `class Installer`、`accentOf` |
| `adb.js` | `class AdbClient`、`friendlyInstallError`、`friendlyLaunchError` |
| `apk.js` | `parseApk` |
| `zip.js` | `class ZipArchive` (paquete entero en memoria), `class ZipFile` (streaming por fd) |
| `appwin.js` | `class AppWindow`、`TITLEBAR_H` |
| `agent.js` | `class WinAgent`、`AGENT_SCRIPT` |
| `doctor.js` | `hostInfo/freeDiskMB/gpuCandidates/lcdFor/shortPath/liteProfile/chooseProfile/overridesFromSettings/autoProfile/planVariants/isPortFree/snapshotKey/imageIdentity/diagnose/describeProfile/writeReport/vcRedistOk` |
| `updater.js` | `class Updater`（`check/prepare/apply`、`repoUrl`） |
| `sources.js` | Enumeración de doble fuente/medición de velocidad/caché/cortacircuito (detalles en `_wip-provision-stack.md`) |
| `download.js` | `downloadMulti` / un solo flujo / reanudación / perro guardián (detalles en el mismo documento) |
| `container.js` | `nextSessionState/buildSessionCommands/buildIdleCommands/buildRestoreCommands/NEVER_TRIM` |
| `pointer.js` | `pointerOptions/hookOptions/wheelToSwipe/WheelRouter/isInputCommand` |
| `layers.js` | `summary/prune` (inventario y recuperación de las capas del contenedor) |

### 7.2 Documentos relacionados

- `docs/ARCHITECTURE.md`: arquitectura y decisiones de diseño orientadas al usuario (incluye los capítulos «Modelo de contenedor» y «Asignación del ratón»);
- `docs/CODE-WALKTHROUGH-PARSE.md`: **recorrido archivo a archivo de la pila de análisis sin conexión** (zip / AXML / ARSC / PNG / apk / shortcut / assoc / version / logfile / display), con la firma de interfaz de cada archivo, trampas a nivel de línea, puntos de llamada, cobertura de pruebas y perfil de memoria;
- `docs/CODE-WALKTHROUGH-RUNTIME.md`: **recorrido archivo a archivo de la pila de descarga/despliegue/actualización** (sources / download / provision / updater / store / layers / notify / android), con la selección de la mejor de las dos fuentes, bloques de fuentes mezcladas, reanudación, reglas de rutas, el script de sobrescritura de actualizaciones y una tabla de consulta rápida de 14 problemas de despliegue.

### 7.3 Partes que solo se pueden verificar en un equipo real (que el sandbox/CI no cubre)

- Arranque completo y que las ventanas no se filtren: `tools/check-windows.js`, `check-console.js`, `check-launch-clean.js`, `check-quit-clean.js`;
- Tiempos de arranque en frío/en caliente: `tools/e2e-boot.js` (datos históricos: frío ~23 s, con acierto de instantánea ~5 s, incluida la sonda previa de extremo a extremo 30,7 s / 13,7 s);
- Cadena de actualización: `tools/check-update.js` (API real de GitHub + script de sobrescritura real);
- Asignación del ratón, incrustación, giro de pantalla: `test/pointer-hook-logic.ps1`, `test/embed-probe*.ps1`, `test/win-*.ps1`.
