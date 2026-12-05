# Arquitectura

## Capas

```
┌─────────────────────────────────────────────────────────────┐
│ Presentación  src/ui (HTML/CSS/JS)  ←→  preload (contextBridge) │
├─────────────────────────────────────────────────────────────┤
│ Orquestación  src/main.js (ventana/bandeja/despacho de CLI)  │
│               installer.js (flujo de instalación)            │
├─────────────────────────────────────────────────────────────┤
│ Dominio       engine.js (ciclo de vida del entorno/detección/│
│               liberación en reposo)                          │
│               adb.js (operaciones del dispositivo)           │
│               sharer.js (intercambio de archivos)            │
├─────────────────────────────────────────────────────────────┤
│ Análisis sin conexión  zip.js → axml.js / arsc.js → apk.js   │
│               png.js / shortcut.js (iconos y accesos directos)│
├─────────────────────────────────────────────────────────────┤
│ Adaptación de motores  QEMU propio (WHPX/TCG) │ importación  │
│               de imagen del sistema │ entorno existente (opc.)│
└─────────────────────────────────────────────────────────────┘
```

## Flujos clave

### 1. Instalación con doble clic en un APK

```
Doble clic en .apk desde el Explorador
  → HKCU\Software\Classes\ApkStart.apk\shell\open\command
  → ApkStart.exe "C:\...\xxx.apk"
  → main.js parseArgs → runInstall
      1. apk.js: análisis sin conexión (zip → manifiesto AXML → arsc recupera label/icon)
      2. engine.ensure(): si el entorno no está listo, se inicia/detecta automáticamente
      3. adb install -r -g -t
      4. Icono → PNG (icons/) + ICO de varios tamaños (icons/*.ico)
      5. shell.writeShortcutLink genera el .lnk del escritorio (--launch <pkg>)
      6. store.upsertApp registra los metadatos
```

### 2. Inicio desde el icono del escritorio (experiencia nativa)

```
Doble clic en <nombre-de-la-app>.lnk
  → ApkStart.exe --launch <pkg>
  → El bloqueo de instancia única se fusiona con la instancia en ejecución (o se inicia una nueva en silencio)
  → adb am start --windowingMode 5 -n <pkg>/<activity>
  → Ventana freeform independiente
  → La ventana de la capa exterior se oculta/sale sola, sin dejar interfaz sobrante
```

### 3. Intercambio de datos

```
Equipo %USERPROFILE%\ApkStartShared  ⇄  Android /sdcard/ApkStartShared
  Sincronización incremental bidireccional (se decide por mtime+tamaño), sondeo cada 8 s + disparo en acciones clave
```

## Por qué no se usan bibliotecas existentes

| Necesidad | Enfoque habitual | Enfoque de ApkStart | Motivo |
|---|---|---|---|
| Leer metadatos del APK | aapt2 / apk-parser | zip+AXML+ARSC escritos a mano | Sin dependencias de tamaño, sin instalar SDK, sin procesos externos al iniciar |
| Convertir iconos a ICO | ImageMagick/sharp | Escalado con nativeImage + contenedor ICO escrito a mano | Evita una dependencia nativa de 80 MB |
| Asociación de archivos | El instalador escribe en HKLM | HKCU + SHChangeNotify | Sin administrador; se puede activar/desactivar en Ajustes cuando se quiera |
| Emulador | Empaquetar todo VirtualBox | Capa de adaptación de motores | Reutilizar un entorno existente sale gratis; la ruta QEMU conserva una imagen del sistema controlable |

## Diseño de estabilidad

- Todas las llamadas a adb llevan tiempo límite y normalización de errores (AdbError).
- La detección del entorno se hace en paralelo, con un límite de 4 s y degradación automática si falla.
- Perro guardián de QEMU en reposo: solo libera cuando no hay aplicaciones en primer plano y se supera el número de minutos configurado; mientras haya una aplicación en ejecución, nunca libera.
- La escritura de ajustes y de la lista de aplicaciones usa escritura atómica tmp+rename.

## Modelo de contenedor a nivel de aplicación (rendimiento)

### Límites frente a un «contenedor de verdad»

Huawei Zhuoyitong / WSA / Anbox son **contenedores o capas de compatibilidad**: el núcleo del anfitrión se comparte con el guest,
los servicios del sistema se levantan bajo demanda y, en teoría, se podrían cargar solo los servicios de los que depende una aplicación concreta.
La base de ApkStart es Google Android Emulator (virtualización de sistema completo con QEMU):
el núcleo de Linux, zygote y system_server tienen que arrancar enteros una vez, así que **no se puede «cargar solo los servicios del sistema que necesita una aplicación»**, y eso no se puede sortear con código de capas superiores.

Pero lo «pesado» que percibe el usuario no viene de esos servicios residentes, sino de otras cuatro cosas.
Si se resuelven, la experiencia pasa a ser equivalente a «abrir cada vez solo el entorno que necesita la aplicación»:

| Carga real | Cómo se trata | Dónde se implementa |
| --- | --- | --- |
| Cada aplicación que se abre vuelve a arrancar Android completo (40~142 s, CPU/disco al máximo) | El entorno se arranca una sola vez y permanece residente; el qemu desacoplado sigue vivo al salir de ApkStart, y la próxima vez `adoptExisting()` toma el control + instantánea quickboot, de modo que abrir una aplicación solo hace `am start` + acoplar la ventana | `engine.js` / `emulator.js` |
| Las aplicaciones abiertas antes se quedan en segundo plano consumiendo memoria y red | Al abrir una aplicación nueva se hace `am force-stop` a las demás aplicaciones de usuario; al cerrar la última ventana, `am kill-all` + `deviceidle force-idle` | `container.js` / `Runtime.beginApp()` / `endApp()` |
| qemu con prioridad Normal compite por CPU con el escritorio de Windows | Tras iniciar baja a `BelowNormal` y, con el contenedor en reposo, a `Idle`; las vCPU se reducen a 1/4 de los núcleos físicos (2~3 núcleos) | `win/priority.ps1` / `doctor.liteProfile()` |
| Sin aplicaciones, la sincronización, las notificaciones y la inspección de ventanas siguen sondeando a plena velocidad | La sincronización de archivos y el puente de notificaciones solo se activan cuando hay ventanas de aplicación; la inspección de ventanas se limita a los 8 segundos posteriores al acoplamiento; el bucle principal del socket pasa a sondeo corto de 50 ms | `main.js` / `win/agent.ps1` |

### Sobre «convertir el APK a x86»

Este paso **no se hace cada vez que se abre**, y ya está integrado:
- La imagen del sistema es x86_64, así que los APK nativos x86 se ejecutan directamente;
- Los APK solo ARM dependen del native bridge de la imagen (la capa de traducción binaria ARM→x86 que incluye la imagen de Google Play),
  que se encarga **en el momento de la instalación** y se invoca bajo demanda durante la ejecución;
- Por eso ApkStart no necesita, ni debería, volver a «traducir» en cada inicio.
  «Traducir en cada apertura» sería precisamente el diseño más lento.

### Causa raíz de la deriva del ratón / lentitud de todo el equipo (ya corregida)

`win/agent.ps1` usaba antes un gancho global de ratón de bajo nivel `WH_MOUSE_LL` para implementar «botón lateral = atrás»,
pero lo instalaba en el hilo de servicio de ventanas, que a la vez estaba bloqueado en `sock.Poll(4000)`.
Cada evento de ratón de Windows tenía que esperar de forma síncrona a que ese hilo volviera, hasta 4 segundos;
el gancho tampoco se desinstalaba al cerrar la ventana, así que mientras ApkStart siguiera vivo ralentizaba todo el sistema.
Sumado a los picos de E/S de la inicialización de la primera vez (`.xz` expandiéndose / `e2fsck` / `resize2fs`),
el primer plano casi no conseguía recursos.

Corrección:
- El gancho ya no queda residente incondicionalmente: solo se instala en un **hilo de mensajes dedicado** (bucle `GetMessage`), y solo cuando
  la ventana de la aplicación está en primer plano y hay al menos una asignación de ratón activada; se desinstala al perder el foco o cerrarse; la devolución de llamada solo procesa
  7 mensajes objetivo y deja pasar el resto (incluidos todos los eventos del botón izquierdo) con una sola llamada a `CallNextHookEx`;
- El bucle principal del servicio pasa de `Poll(4000)` a `Poll(50)`;
- `EnumWindows` + `SetWindowPos(SWP_FRAMECHANGED)` pasan de «cada 2 segundos de forma permanente» a
  «dentro de los 8 segundos posteriores al acoplamiento, y sin forzar ya el recálculo del área no cliente»;
- El primer despliegue se retrasa 20 segundos para no competir por E/S con el arranque en frío.

### Asignación de ratón (izquierdo confirma / derecho atrás / rueda desliza)

En la ventana de la aplicación está incrustada la subventana Qt del emulador, y el comportamiento nativo y el mapeo son los siguientes:

| Entrada | Comportamiento nativo de Qt | Qué hace ApkStart |
| --- | --- | --- |
| Botón izquierdo | Toque con el dedo / mantener y arrastrar = deslizar | **No se intercepta en absoluto**, se deja pasar directamente; esto es «confirmar» |
| Botón derecho | También se toma como un toque, fácil de pulsar sin querer | Se interceptan `WM_RBUTTONDOWN/UP/DBLCLK` y se envía `input keyevent 4` (atrás) |
| Rueda | Cada paso envía un evento táctil por separado, la imagen da tirones | Se interceptan `WM_MOUSEWHEEL/MOUSEHWHEEL` y se agrupan en una ventana de 60~90 ms en un solo `input swipe` |
| Botones laterales | Ninguno | Opcional: asignados a atrás / adelante (desactivado por defecto) |

La agrupación de la rueda ocurre en `win/agent.ps1` (`PushWheel` / `FlushWheel`) y la traducción en
`core/pointer.js` (`WheelRouter` → `wheelToSwipe`). La inyección usa el **`adb shell` residente** de `AdbClient.input()`,
con `echo __APKSTART_<id>__` para la respuesta y la contrapresión,
sin lanzar un proceso adb con `execFile` por cada paso de la rueda ni dejar los comandos de deslizamiento haciendo cola larga en el shell.
Las coordenadas se asignan según la posición normalizada del cursor dentro del LCD; la rueda horizontal genera deslizamientos horizontales y, al girar la pantalla, la resolución se actualiza sola.

El gancho solo se instala con la ventana de la aplicación en primer plano y se desinstala al volver al escritorio o cerrar la ventana; si se desactivan los tres elementos (atrás con clic derecho, rueda suave y
botones laterales), no se instala ningún gancho global.

### Opciones configurables (Ajustes → Botones del ratón / Rendimiento y contenedor ligero)

| Opción | Por defecto | Descripción |
| --- | --- | --- |
| `engine.mouseRightBack` | `true` | Clic derecho = atrás de Android; al desactivarlo se restablece el comportamiento de Qt de «el clic derecho también cuenta como toque» |
| `engine.mouseWheelMode` | `smooth` | `smooth` agrupa e inyecta / `native` lo deja a Qt paso a paso / `off` no intercepta |
| `engine.mouseSideButtons` | `false` | Botones laterales atrás / adelante; si las tres opciones están desactivadas no se instala el gancho global |
| `engine.liteMode` | `true` | Reduce la cuota de vCPU; al desactivarlo se asignan automáticamente más núcleos según la configuración de la máquina |
| `engine.priorityMode` | `balanced` | Con `performance`, qemu usa prioridad Normal |
| `engine.deepTrim` | `false` | Además aplica `pm disable-user` a un grupo de paquetes de segundo plano del sistema; al desactivarlo se restaura automáticamente con `pm enable` |

El recorte profundo evita deliberadamente tocar componentes imprescindibles como `gms` / `systemui` / webview / métodos de entrada
(véase `container.NEVER_TRIM`), para que las aplicaciones que dependen de notificaciones push e inicio de sesión no muestren errores repetidos.

### Ciclo de vida de una sesión

```
Arranque en frío (solo la primera vez, o tras borrar el AVD)
  materializeImages → e2fsck/resize2fs → boot_completed → saveSnapshot
        ↓
Abrir la aplicación A: ensure() toma el control del entorno residente → am start A → se acopla la ventana
            → beginApp(A): detiene las demás aplicaciones de usuario, sube la prioridad, activa sincronización/notificaciones
        ↓
Cambiar a la aplicación B: beginApp(B) → am start B (sin reiniciar Android)
        ↓
Cerrar la última ventana: endApp() → force-stop → am kill-all → deviceidle
            → qemu baja a Idle → se detienen sincronización/notificaciones (el contenedor queda en espera, sin apagarse)
        ↓
Inactividad superior a idleShutdownMinutes: el perro guardián apaga el entorno
(las instancias tomadas antes no se podían liberar por no tener un identificador de proceso local; ya corregido)
```
