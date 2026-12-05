# ApkStart v0.4.3

> En una frase: se pasa **girar/pantalla completa** de «cambiar la resolución en ejecución» a «cambiar el tamaño del panel físico», y el horizontal por fin sale **derecho y llena la pantalla**; además se arregla la lentitud de todo el equipo y se añade el **modo de juego / baja latencia** (pensado para FPS).

## Uno. Girar / pantalla completa: ahora de verdad queda derecho y llena la pantalla

### Por qué antes nunca iba bien

La imagen del emulador procede de un «panel LCD físico»; Qt abre la ventana según el tamaño del panel y pega la imagen arriba a la izquierda. Los tres métodos anteriores eran caminos equivocados, y cada uno corresponde a un fenómeno de tu captura:

| Método | Resultado |
|---|---|
| Cambiar `wm size` en ejecución | Solo cambia la resolución lógica de Android, y el panel físico sigue siendo vertical → la imagen se **tumba 90°**, ocupa solo una franja arriba a la izquierda y las coordenadas de clic se desplazan |
| Cambiar `wm density` en ejecución | El tamaño del framebuffer no cambia → la imagen **no llena**, y al maximizar queda un gran espacio en blanco a la derecha |
| `adb emu rotate` | Solo gira el contenido de la imagen, y en el sistema sigue siendo vertical |

### Cómo se hace ahora

**Girar = cambiar `hw.lcd.width/height` y reiniciar el emulador** (unos 30–60 segundos, y solo ocurre una vez al pulsar girar):

- Panel vertical `720x1280`, panel horizontal `1280x720`;
- Además se bloquea `wm user-rotation` según la orientación (horizontal bloquea 1, vertical bloquea 0) + se desactiva la rotación automática por sensores — cuando el panel pasa a horizontal pero la rotation sigue siendo 0, la imagen se tumba;
- La orientación se persiste en Ajustes, y al volver a abrir ApkStart se sigue arrancando con esa orientación;
- **El botón de pantalla completa = pasar a horizontal**: ventana maximizada + panel físico girado a horizontal, y ya no es agrandar la imagen vertical.

### Dos bugs reales que se corrigen de paso

1. **`-no-skin` sobrescribía `-skin`**: los parámetros de inicio llevaban los dos a la vez, y `-no-skin` hacía que el tamaño del panel volviera al valor antiguo de `config.ini` — esa era la causa directa de «en Ajustes cambié a horizontal y en realidad sigue vertical». Se eliminó `-no-skin`.
2. **No llenaba tras maximizar**: al maximizar en Electron la ventana anfitriona pasa a 1936×1048, pero la capa de renderizado de Chrome interna se queda en el tamaño antiguo (en las pruebas 532×984), y la ventana del emulador cuelga bajo la capa de renderizado y la recorta la ventana padre. Ahora Fit **primero estira la capa de renderizado hasta llenar el área de cliente del anfitrión** y luego pega el emulador a ese tamaño; el escaneo de ventanas también se autorrepara una vez en cada ronda, de modo que se recupera incluso si se pierde el evento resize de JS.

## Dos. Lentitud: tres costes que ralentizaban todo el equipo

1. **Frecuencia del escaneo de ventanas**: antes, durante los 90 segundos previos al arranque se enumeraban las ventanas de todo el escritorio cada 120 ms (4 `EnumWindows` + consulta de rutas de proceso por ronda), consumiendo CPU de forma continua. Ahora son 250 ms durante los primeros 10 segundos y después **1500 ms**; en modo juego baja aún más, a **3000 ms**.
2. **Prioridad del emulador**: el modo balanced por defecto ponía qemu en BelowNormal, y al cerrar la aplicación incluso lo bajaba a **Idle** (el mínimo) — con lo que Android perdía muchos fotogramas. Ahora, al cerrar la aplicación ya no se baja incondicionalmente a Idle.
3. **Gancho global del ratón**: `WH_MOUSE_LL` hace una llamada de retorno síncrona por cada evento del ratón del escritorio, lo que aumenta claramente la latencia del puntero. **En el modo juego no se instala en absoluto**.

## Tres. Novedad: modo de juego / baja latencia

Ajustes → Rendimiento y recursos → **Prioridad de la máquina virtual → «Juegos / baja latencia»**:

- El proceso del emulador sube a prioridad **High**, y el renderizado y la entrada de Android obtienen la CPU en primer lugar;
- Se desactiva el gancho global del ratón, y el puntero va por el camino de entrada nativo;
- El escaneo de ventanas baja a 3000 ms, reduciendo las interferencias del lado anfitrión;
- La política de recursos «Fluido» ahora también entra directamente en este modo (prioridad a vídeo/juegos).

La contrapartida es que el resto de programas del equipo irán algo más lentos, por eso por defecto sigue siendo «Equilibrado».

## Cuatro. Refuerzos de paso

- `settings.json` ahora tolera el **BOM UTF-8**. Antes, en cuanto el archivo llevaba BOM, `JSON.parse` lanzaba un error directamente y toda la configuración volvía en silencio a los valores por defecto — el usuario veía «se perdieron todos los ajustes» sin poder averiguar la causa (yo mismo caí en ello al probar).
- Nuevas pruebas de regresión: el horizontal debe depender de `lcdFor({landscape})` y no usar ya `wm size` en ejecución; el modo ventana debe usar `-skin` y no llevar `-no-skin`; el modo juego debe ser High y no instalar el gancho global.

## Cinco. Pruebas reales

- `npm test`: **117 elementos superados** (8 + 25 + 84).
- Horizontal medido: `wm size` = `Physical size: 1280x720`, `user_rotation=1`, la imagen del guest **derecha, con el diseño correcto y sin bordes negros**; tras maximizar, el área de cliente del anfitrión 1920×1032 y la capa de renderizado estirada a la par.
- Vertical medido: `720x1280`, `rotation=0`, la imagen derecha y llenando la pantalla.

## Seis. Cómo actualizar

- Versión portátil: descomprimir sobreescribiendo; la carpeta de datos (por defecto `%APPDATA%\apkstart`) no cambia.
- Versión instalada: instalar directamente encima.
