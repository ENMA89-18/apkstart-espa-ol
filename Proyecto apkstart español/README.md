# ApkStart

<p align="center"><img src="docs/images/logo.png" alt="Logo de ApkStart" width="160" /></p>

[![CI](https://github.com/RoutineMiku/apkstart/actions/workflows/ci.yml/badge.svg)](https://github.com/RoutineMiku/apkstart/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/RoutineMiku/apkstart?include_prereleases&sort=semver)](https://github.com/RoutineMiku/apkstart/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-0078D6.svg)](#)

**Un ejecutor de aplicaciones Android para Windows: las aplicaciones Android se instalan y se usan como si fueran programas nativos de Windows.**

- 🖱️ **Doble clic en un .apk para instalarlo**: tras registrar la asociación de archivos .apk, al hacer doble clic en un APK desde el Explorador se analiza → se instala → se crea el icono de escritorio, sin tener que abrir en ningún momento la interfaz de un emulador.
- 🧩 **Un icono de escritorio por aplicación**: el icono se extrae sin conexión del interior del APK y se convierte en un ICO de varios tamaños; hacer doble clic en el icono del escritorio = iniciar directamente esa aplicación, con la misma experiencia que abrir un programa nativo de Windows.
- 🪟 **Cada aplicación es una ventana**: el entorno de ejecución se inicia en modo **con ventana** (en modo sin interfaz, Android no genera VSYNC: el proceso de la aplicación está vivo pero la pantalla está vacía). ApkStart cambia el título de esa ventana, le pone el icono real de la aplicación y la coloca con proporción vertical, y el resultado es una ventana de aplicación independiente. La **pantalla completa** ocupa toda la altura de la pantalla y se centra; el **modo ventana** se puede arrastrar y redimensionar libremente y recuerda el tamaño de cada aplicación.
- 🔍 **Windows la encuentra al buscar**: tras la instalación se crean a la vez accesos directos en el escritorio y en el menú Inicio (`Programas\ApkStart\`); basta con buscar el nombre de la aplicación en el menú Inicio para llegar a ella, y la barra de tareas las agrupa por aplicación.
- 📁 **Intercambio de datos**: `%USERPROFILE%\ApkStartShared` ↔ `/sdcard/ApkStartShared` dentro de Android se sincronizan continuamente en ambos sentidos; los archivos que guarda una aplicación Android aparecen directamente en el equipo.
- 🪶 **Extremadamente ligero**: la capa exterior no tiene ninguna dependencia de terceros (incluso el análisis de ZIP / PNG / ICO / AXML está escrito a mano), el entorno de ejecución se inicia solo cuando hace falta y se libera automáticamente al quedar inactivo; también puede reutilizar por completo un entorno Android que ya tengas en tu equipo, sin ocupar nada adicional.

![Interfaz principal](docs/images/app.png)

```
┌──────────────────────────────────────────────────────────────┐
│  Icono de escritorio (icono real de la app, .lnk)            │
│      │  doble clic                                           │
│      ▼                                                       │
│  ApkStart.exe --launch <nombre-del-paquete>                  │
│      │  ¿Entorno sin iniciar? → se inicia solo               │
│      │  (Android Emulator + API34)                           │
│      ▼                                                       │
│  Se inicia por el punto de entrada LAUNCHER que resuelve el  │
│  sistema (no por la Activity principal del APK)              │
│      │  Observa 18 s; si se cierra: reintenta / restablece   │
│      │  datos / concede permisos                             │
│      ▼                                                       │
│  Ventana del emulador = ventana de la app (título, icono,    │
│  proporción vertical, pantalla completa centrada)            │
└──────────────────────────────────────────────────────────────┘
```

## Descarga y uso (sin compilar)

Las dos fuentes tienen el mismo contenido; en China se recomienda Gitee:

- GitHub: [github.com/RoutineMiku/apkstart/releases](https://github.com/RoutineMiku/apkstart/releases)
- Gitee: [gitee.com/daily-miku/apkstart/releases](https://gitee.com/daily-miku/apkstart/releases) (conexión directa mucho más rápida en China)

Paquetes de instalación:

- **`ApkStart-v*-Setup.exe`** (unos 1,3 GB): **un único EXE incluye todo el entorno de ejecución** (adb / Android Emulator / imagen del sistema). Al terminar la instalación, en el primer inicio la imagen se expande automáticamente en la carpeta del usuario y **a partir de ahí no se vuelve a descargar nada**. Se instala en la carpeta del usuario actual y no requiere permisos de administrador.
- También hay una versión ligera, `ApkStart-v*-win64-portable.zip` (**95 MB**, unos 226 MB una vez descomprimida): el entorno de ejecución se descarga en segundo plano solo en el primer inicio. La fuente de descarga del entorno es la **GitHub Release de este mismo proyecto** (el paquete completo `ApkStart-runtime-*.zip`), no dl.google.com; solo si no se puede obtener el paquete completo se recurre automáticamente a la fuente oficial.

### Actualización en línea (elige automáticamente la fuente más rápida)

Ajustes → **Actualización del programa** → «Buscar actualizaciones», o clic derecho en la bandeja → «Buscar actualizaciones». Cuando se detecta una nueva versión, pulsa «Actualizar ahora».

- La versión instalada descarga `ApkStart-v*-Setup.exe` y lo instala en silencio;
- La versión ligera descarga `ApkStart-v*-win64-portable.zip`, lo descomprime y sobrescribe la **carpeta del programa**; la carpeta del entorno (`%APPDATA%\apkstart\runtime`), las aplicaciones instaladas y las instantáneas no están en la carpeta del programa, así que actualizar no hace perder nada;
- El reemplazo lo realiza un script de PowerShell independiente (espera a que termine el proceso principal → sobrescribe → vuelve a iniciar), por lo que **no aparece el aviso «cierra el programa manualmente»** ni queda ninguna ventana del emulador en el escritorio.

La cadena de actualización no depende ciegamente de GitHub, sino que **elige la fuente en el momento, midiendo**:

1. Consulta a la vez la última versión en GitHub y en Gitee y se queda con la de número más alto (que una fuente agote el tiempo o esté bloqueada no afecta a la otra);
2. Enumera como candidatos «conexión directa a la fuente / recurso del mismo nombre en Gitee / prefijo de espejo» y descarga realmente 256 KB de cada dirección para medir la velocidad,
   contando solo el rendimiento «después de recibir el primer byte» (no se cuenta el tiempo del handshake; de lo contrario, una fuente de alta latencia y mucho ancho de banda se juzgaría erróneamente como lenta);
3. Las ordena por velocidad medida y descarga en paralelo por bloques desde la más rápida; si falla, pasa automáticamente a la siguiente.

En «Fuentes de descarga y actualización», dentro de Ajustes, se puede forzar el uso de un solo lado (útil en redes corporativas que solo permiten un dominio),
desactivar los espejos públicos de aceleración o usar un prefijo de espejo propio. El límite de Gitee para un archivo adjunto es de 100 MB;
el paquete portátil, comprimido con deflate de 7-Zip (`-mx=9`), pesa **95,0 MB**, así que en Gitee también es
un paquete completo que se descomprime con doble clic (antes había que partirlo en `.part1/.part2` y unirlo a mano; esa versión quedó obsoleta).
Los paquetes del mismo nombre en las dos fuentes no pesan exactamente lo mismo; el cliente elige una sola fuente según la medición y descarga todo de ella, sin mezclar partes.

Los dos repositorios son públicos y la lista de versiones de Gitee se puede leer de forma anónima, sin necesidad de introducir ningún token.
(Solo cuando Gitee limita las peticiones y devuelve 403/429 hace falta indicar en Ajustes un token de solo lectura para aumentar la cuota.)


**Comportamiento por defecto desde el primer momento** (no hace falta buscarlo en Ajustes):

- Se inicia con Windows y permanece en la bandeja; con doble clic en el icono del escritorio se entra directamente en la aplicación.
- Tras instalar un APK se crean automáticamente los accesos directos en el **escritorio y en el menú Inicio**, de modo que la búsqueda de Windows encuentra el nombre de la aplicación; los que faltaran de versiones antiguas se restituyen al iniciar.
- La ventana de la aplicación se renderiza de forma nativa (no es una proyección): la **pantalla completa** ocupa toda la altura de la pantalla, se centra y mantiene la proporción del móvil sin deformarse; el **modo ventana** se mantiene en vertical, se puede arrastrar y redimensionar libremente, y el tamaño de cada aplicación se recuerda por separado. Pulsa `F11` en cualquier momento o haz clic derecho en la bandeja para cambiar.
- Tras la instalación se conceden automáticamente los permisos de ejecución que pide la aplicación, de modo que no se queda atascada en el cuadro de autorización del sistema; si la aplicación se cierra sola, se reintenta automáticamente y, si es necesario, se restablecen los datos de la aplicación y se vuelve a iniciar.
- **La red usa directamente la del equipo anfitrión**: en el lado de Android se usa el NAT en modo usuario de QEMU y la salida reutiliza la tarjeta de red física del anfitrión, por lo que **no se crea ninguna tarjeta de red virtual ni conmutador virtual en Windows** (no hace falta instalar controladores ni aparece un adaptador de red extra). No hay que descargar nada para tener conexión ni cambiar ningún ajuste de red.

## Compilar desde el código fuente

```powershell
# 1. Instalar dependencias (incluye el entorno de ejecución de Electron)
npm install

# 2. Iniciar y completar el despliegue del entorno (descarga única de adb / Android Emulator / imagen del sistema)
npm start

# 3. (Opcional) Registrar la instalación con doble clic en .apk
npm run assoc:on

# 4. Empaquetar la versión portátil (sin instalación, se puede distribuir directamente)
npm run pack
# Resultado: dist/ApkStart-win64-portable/ApkStart.exe
# 5. Comprimir en zip para publicar (hay que usar este script, no Compress-Archive: pesa 5 MB más y no cabe en Gitee)
node build/zip.js dist/ApkStart-win64-portable ApkStart-win64-portable.zip
```

### EXE de un solo archivo (con el entorno completo incluido; tras instalar ya no se necesita conexión)

Si quieres «enviar un solo EXE que la otra persona ejecute con doble clic sin esperar descargas», usa este camino:

```powershell
# Primero prepara engine/ como un entorno distribuible (system.img comprimido al máximo con xz/LZMA2, de 3,1 GB a unos 1,1 GB;
# además se recorta de emulator lo que no se usa: QEMU para arm64, el backend Vulkan, paquetes de idiomas, herramientas qsn/autocomprobación y recursos de VR)
npm run runtime

# Después se empaqueta como EXE instalable (destino nsis de electron-builder, se instala en la carpeta del usuario actual)
npm run build:exe
# Resultado: dist/release/ApkStart-<versión>-Setup.exe
```

Composición del tamaño (medido): Electron unos 180 MB, emulator adelgazado unos 480 MB, imagen del sistema comprimida con xz unos 1,1 GB,
y el instalador final unos 1,32 GB (unos 490 MB menos que con la opción gzip). El límite inferior duro que ya no se puede comprimir más está en system.img
(es el propio sistema Android, y es una imagen protegida con verity, por lo que no se pueden recortar desde fuera los componentes de GMS).
La red usa por defecto el NAT del anfitrión y no crea tarjetas de red virtuales, así que tampoco depende de ningún controlador adicional.

En el primer inicio se expande la imagen xz en `%APPDATA%\apkstart\system-images` (unos 20 segundos, solo una vez),
y a partir de entonces se reutiliza siempre. El AVD y las aplicaciones instaladas se guardan de forma fija en `%APPDATA%\apkstart\avd`,
de modo que no se pierden aunque la versión portátil se descomprima cada vez en una carpeta temporal.

## Sobre el entorno de ejecución: totalmente independiente, no depende de ningún emulador de terceros

ApkStart es un proyecto **autosuficiente**: los componentes del entorno de ejecución los descarga, verifica y gestiona él mismo (se encuentran en `%APPDATA%\apkstart\runtime`).
La versión ligera descarga por defecto el paquete completo de la **GitHub Release de este proyecto** (`ApkStart-runtime-*.zip`) y solo recurre a las fuentes oficiales de la tabla siguiente si no puede obtenerlo:

| Componente | Origen | Tamaño | Función |
|---|---|---|---|
| adb (platform-tools) | fuente oficial dl.google.com | ~8 MB | Instalar/iniciar aplicaciones Android |
| Android Emulator | fuente oficial dl.google.com (descarga paralela con 8 hilos) | ~440 MB | Motor del entorno (incluye modelos de dispositivo y traducción de GPU) |
| Imagen universal del sistema Android 14 (Google Play x86_64) | fuente oficial dl.google.com | imagen original ~3,1 GB (~1,1 GB tras xz) | La única capa base: ejecuta aplicaciones x86, aplicaciones que solo traen bibliotecas ARM y GMS; la imagen es el sistema, no hay que instalar nada |
| Controlador AEHD (opcional) | fuente oficial dl.google.com | ~0,2 MB | Aceleración por hardware (o usar la «Plataforma de máquina virtual» WHPX de Windows) |

La primera vez que se usa, la página «Entorno de ejecución» guía todo el despliegue anterior (**Completar todo**):
1. adb, el motor del entorno y la imagen del sistema se descargan automáticamente (en pruebas, más de 10 MB/s desde la fuente oficial);
2. al terminar el despliegue, el sistema **arranca automáticamente**, y a partir de ahí, con doble clic en el icono del escritorio se inicia sin que el usuario note nada.

![Asistente de despliegue del entorno](docs/images/setup.png)

**Compatibilidad con dispositivos (se gestiona automáticamente, sin intervención)**

- Sin aceleración por hardware se vuelve automáticamente a la emulación por software; si el arranque falla, se reintenta automáticamente con hasta 4 conjuntos de parámetros, siguiendo el orden «motor de renderizado → método de aceleración → memoria / arranque en frío».
- `-gpu` se elige automáticamente según la versión del motor (la 37.x usa `software`; las antiguas, `swiftshader_indirect`) y ya no se usan los modos obsoletos.
- La memoria y el número de núcleos se deducen automáticamente de la memoria física (2–4 GB / 2–4 núcleos); la partición de datos baja de 16 GB a 4 GB; el puerto se elige dinámicamente entre los libres, las rutas con caracteres chinos se convierten automáticamente a rutas cortas y los archivos de bloqueo del AVD se limpian solos.
- Las causas de los fallos se traducen a mensajes legibles con sugerencias de reparación; en Ajustes se puede «Exportar informe de diagnóstico».
- La descarga de archivos grandes usa por defecto **bloques con 8 hilos + reanudación**, y las fuentes que no admiten Range vuelven automáticamente a un único flujo.
- Los usuarios avanzados también pueden cambiar en Ajustes a «Conectar a un entorno existente» (reutiliza el puerto adb de WSA y similares), pero es solo una opción, no una dependencia.
- Ruta avanzada: también puedes usar «Conectar a un entorno existente» en Ajustes para reutilizar el puerto adb de otros emuladores de tu equipo (WSA / MuMu, etc.) que ya estén en marcha.

**Ejecución tipo contenedor, de bajo coste**

- **Capa base de solo lectura**: `system-images/` tiene una sola copia para todo el equipo, compartida por todas las aplicaciones; ya no se guardan a la vez dos imágenes (AOSP + compatibilidad).
- **Capa escribible delgada**: cada AVD usa datos de usuario diferenciales + instantáneas quickboot con nombre; al cerrar la última ventana de aplicación (en reposo) el estado de la memoria se guarda como instantánea, de modo que el siguiente arranque se hace restaurando en lugar de en frío.
- **Precalentamiento en reposo (activado por defecto)**: como WSA o la versión para PC de Yingyongbao, ApkStart arranca el entorno Android en segundo plano nada más iniciarse (con la ventana oculta todo el tiempo), de modo que al pulsar una aplicación solo queda un `am start`; a cambio, en reposo ocupa unos 1 GB de memoria, y se puede desactivar en Ajustes.
- **Arranque en frío más rápido**: los resultados de la detección de la aceleración y de la versión del motor se guardan en caché en disco (se invalidan según la huella del exe), se omite la enumeración innecesaria de procesos con `wmic`, la comprobación del arranque pasa a intervalos adaptativos (desde 350 ms), y los comandos de preparación del lado guest se fusionan en un solo viaje de adb; cada inicio espera entre 5 y 10 segundos menos.
- **`/data` lo fabrica el propio ApkStart**: el `userdata.img` de la imagen oficial del sistema es solo un marcador de 1 MB lleno de ceros, y el formateo real lo hacían las herramientas del SDK; lanzar `emulator.exe` directamente se salta ese paso, así que `/data` no se monta y el guest cae en un bucle de reinicios en recovery, cuyo síntoma es «esperas varios minutos y sigue sin abrir». Ahora, en el primer inicio, se genera un ext4 con bloques de 4 KB, con `ENCRYPT` (cifrado a nivel de archivo) y `ext_attr` (etiquetas SELinux), y se amplía a la capacidad configurada con los `qemu-img` + `resize2fs` incluidos. En pruebas, el arranque en frío tarda ~23 segundos y con acierto de instantánea ~10 segundos.
- Verificación de integridad de las instantáneas: se detectan y limpian los restos vacíos que deja un guardado interrumpido (un `snapshot.pb` de solo unas decenas de bytes); el emulator nuevo escribe `ram.bin` (el antiguo, `ram.img`) y se reconocen ambos nombres, de modo que ya no se confunde con un resto vacío y se borra una instantánea de 3 GB recién guardada.
- **Las ventanas de comandos no aparecen nunca**: la ventana de consola de qemu pertenece a `conhost.exe`, cuyo pid no coincide con el de qemu, y con una lista blanca de pid no se puede ocultar ni una; además, el demonio de red del emulador, `netsimd`, abre por su cuenta otra ventana negra. Ahora se hace así: «se activa la supresión residente **antes** de iniciar el emulador + respaldo por clase/título de ventana (emulator / qemu / netsim) + un barrido cada 120 ms durante los primeros 90 segundos tras el arranque».
- **Al abrir el programa solo se ve la interfaz del programa**: la ventana principal del emulador (`Android Emulator - apkstart5554`) nunca aparece sola en el escritorio: o se suprime y se oculta, o ya está incrustada con `SetParent` en la ventana de la aplicación. Al cerrar la ventana de la aplicación se la **separa primero** de la ventana anfitriona y se oculta, y **después** se destruye la anfitriona (si el orden fuera el inverso, Windows la volvería a colgar del escritorio y la mostraría); tras salir de la aplicación, el agente de ventanas sigue «vigilando» hasta 3 minutos, para evitar que un emulador cerrado en pleno arranque muestre su ventana negra decenas de segundos después.
- **Descarga bajo demanda**: la imagen universal solo se completa cuando aparece una aplicación con bibliotecas nativas solo ARM; los paquetes divididos `.apks` / `.xapk` se instalan automáticamente con `install-multiple`.
- **Recuperable**: en la compilación se recortan los destinos de QEMU que no son x86_64 (unos 400 MB); en la página de Ajustes se pueden limpiar imágenes antiguas, instantáneas antiguas, archivos de bloqueo y AVD residuales.

## Estructura de directorios

```
apkstart/
├─ src/
│  ├─ main.js              Proceso principal: ventana/bandeja/instancia única/despacho de línea de comandos/IPC
│  ├─ preload.js           Puente seguro
│  ├─ ui/                  Capa de renderizado (HTML/CSS/JS nativos, sin framework)
│  └─ core/
│     ├─ zip.js            Lector de ZIP minimalista (descompresión bajo demanda)
│     ├─ axml.js           Análisis de XML binario de Android
│     ├─ arsc.js           Análisis de la tabla de recursos resources.arsc (recupera nombre de la app / ruta del icono)
│     ├─ apk.js            Metadatos del APK: paquete/versión/Activity de inicio/icono/ABI
│     ├─ png.js            Codificador PNG sin dependencias + dibujo de iconos de programa
│     ├─ shortcut.js       Generación de ICO de varios tamaños + accesos directos .lnk
│     ├─ assoc.js          Asociación de archivos .apk (HKCU, sin administrador)
│     ├─ adb.js            Cliente adb (instalar/iniciar/sincronizar/capturar pantalla/…)
│     ├─ engine.js         Gestión del entorno: detección/alojamiento del emulador/liberación en reposo
│     ├─ sharer.js         Sincronización bidireccional de la carpeta compartida equipo ↔ Android
│     ├─ installer.js      Orquestación del flujo de instalación
│     └─ store.js          Persistencia de la lista de aplicaciones y de los ajustes
├─ engine/                 Caché de descarga de los componentes del entorno (emulator / system-images / platform-tools)
├─ tools/platform-tools/   Ubicación de un adb portátil
├─ test/                   Pruebas unitarias + pruebas de integración de Electron + capturas de humo
├─ build/pack.js           Empaquetado de la versión portátil
└─ scripts/assoc.js        Interruptor de línea de comandos para la asociación .apk
```

## Línea de comandos

```
ApkStart.exe                      Abre la interfaz principal
ApkStart.exe <ruta\to.apk>        Instala un APK
ApkStart.exe --launch <paquete>   Inicia directamente una aplicación (los accesos directos del escritorio usan este parámetro)
```

## Pruebas

```powershell
npm test                                   # Pruebas unitarias de Node puro + pruebas de la cadena del motor (no requiere red)
npm run test:boot                          # Prueba de arranque real: con un guest Alpine de 61 MB verifica los parámetros de QEMU / la creación de disco / el apagado ordenado
npm run selftest                           # Autocomprobación del entorno: con Android ya instalado, verifica de una vez instalar → iniciar → capturar pantalla → carpeta compartida
electron test/electron-integration.js      # Prueba de integración de ICO / accesos directos
electron . --smoke test\shot.png           # Inicia la aplicación y captura la pantalla (prueba de humo de la interfaz)
```

`npm run selftest` es el «comando de aceptación» una vez instalado el sistema: comprueba en orden sobre el dispositivo actual la conexión adb,
la versión de Android, la compatibilidad con freeform y la sincronización bidireccional de la carpeta compartida; si añades `--apk alguna-app.apk`, recorre además completo
instalar → iniciar en ventana independiente → confirmar primer plano → capturar pantalla.

## Decisiones de diseño (explicadas con honestidad)

- **No es un hipervisor implementado desde cero**: el kernel de Android, la traducción de GPU y el entorno ART son proyectos de ingeniería de varios años; este proyecto decide apoyarse en AOSP/QEMU/adb y concentrar el esfuerzo en la «experiencia de aplicación nativa», que es justo la idea de arquitectura que comparten productos como la versión para PC de Yingyongbao o Google Play Games para PC.
- **La carpeta compartida es sincronización, no montaje**: sin root, Windows no puede montar un directorio NTFS en el lado de Android, así que se usa una sincronización bidireccional con latencia de segundos para lograr una experiencia equivalente.
- **Aplicaciones solo ARM / aplicaciones de ByteDance**: al activar el «modo de compatibilidad ARM» en Ajustes se cambia a la imagen de **Android 14 (API 34) con Google Play** (que incluye la capa de traducción ndk_translation más reciente), y las aplicaciones que solo traen bibliotecas nativas ARM se pueden instalar y ejecutar. **En pruebas, Hongguo, la aplicación de series cortas gratuitas (com.phoenix.read, solo arm64-v8a), se instala, entra en el feed de recomendaciones y reproduce vídeo correctamente**: en la imagen antigua de API 30, el manejador de señales no estándar que incluyen las aplicaciones de ByteDance activaba una aserción protectora de la capa de traducción (`DoBadTrampoline` SIGABRT), y la capa de traducción nueva de la imagen de Android 14 lo ha corregido. Algunas aplicaciones incorporan detecciones antiemulación más profundas (como exigir sensores o banda base reales) y aún pueden verse limitadas; cuando falla la instalación o la aplicación se cierra al iniciar, ApkStart da una explicación en texto legible.

| Ejecutando Hongguo (series cortas gratuitas) en modo de compatibilidad (Android 14 · aceleración por hardware AEHD) |
|:---:|
| ![Hongguo en ejecución en el modo de compatibilidad de ApkStart](docs/images/compat-hongguo-playing.png) |

## Sobre el autor

ApkStart está desarrollado y mantenido por **RoutineMiku**.

- GitHub: <https://github.com/RoutineMiku/apkstart>
- Cuenta oficial de WeChat: escanea el código para seguirla

<p align="center"><img src="docs/images/brand.png" alt="Panel «Acerca de»: código QR de la cuenta oficial y enlaces del proyecto" width="560" /></p>

<p align="center"><i>Powered by <b>RoutineMiku</b></i></p>

## Contribuir

Se agradecen los Issues y los PR. La capa exterior se mantiene sin dependencias de terceros; antes de enviar, ejecuta `npm test`; los detalles están en [CONTRIBUTING.md](CONTRIBUTING.md).

## Licencia

[MIT](LICENSE). Los paquetes de distribución solo incluyen el código propio de ApkStart y el entorno de ejecución de Electron; no distribuyen imágenes del sistema Android, binarios de QEMU ni componentes de Google, que el usuario descarga bajo demanda desde las fuentes oficiales en el primer inicio de su equipo, conforme a sus respectivas licencias.
