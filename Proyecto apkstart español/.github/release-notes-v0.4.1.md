# ApkStart v0.4.1

> En una frase: se localizó y se eliminó de raíz el conjunto de síntomas «bordes negros al girar / la aplicación no llena / los clics no funcionan / no se puede pulsar aceptar» — en realidad tenían **una sola causa**: la ventana incrustada del emulador y la capa web de Electron eran ventanas hermanas, y la capa web estaba siempre al frente.

## Uno. La verdadera causa raíz

Con una prueba de impacto de `WindowFromPoint` en el centro de la imagen se descubrió que lo que se devolvía **no era la ventana del emulador**, sino `Chrome_RenderWidgetHostHWND` (la capa de renderizado web de Electron).

Es decir: el fondo negro de la capa web estaba siempre encima de la imagen de Android, y se tragaba todos los eventos del ratón. De ahí que aparecieran a la vez:

| Lo que ve el usuario | Causa real |
|---|---|
| La imagen tiene bordes negros / no llena | El fondo negro de la capa web tapa la imagen incrustada, o solo deja ver una parte |
| Los clics no funcionan / no se corresponden | El ratón pulsa sobre la capa web y no llega nunca a Android |
| No se puede pulsar «Aceptar y continuar» | Lo mismo (`adb input tap` sí puede pulsar, porque usa coordenadas lógicas y se salta el anfitrión) |
| Más evidente tras girar / pasar a pantalla completa | Cambiar el tamaño de la ventana dispara un redibujado de Chromium, que vuelve a subirse al frente |

En la v0.3.9 intenté con `SetWindowRgn` recortar para empujar fuera de la imagen esa franja de 8 px de la barra de título, y en cambio **rompí la prueba de impacto de la subventana Qt/GL**, y hice que la region no coincidiera con el tamaño de la ventana tras un resize — este fue justo el origen directo de los problemas de esta versión.

## Dos. Corrección

1. **Se elimina el recorte con `SetWindowRgn`**, y en `Embed()` se limpia expresamente la region que pudiera haber dejado una versión antigua. Ese desbordamiento de la franja de la barra de título lo cubre de forma natural la barra de título que dibuja el propio anfitrión.
2. **La ventana del emulador se cuelga como subventana de la capa de renderizado web** (y no como subventana hermana del anfitrión). El orden Z y la prueba de impacto del ratón de una subventana tienen de forma natural prioridad sobre la ventana padre, y la capa web ya nunca tapará la imagen ni se tragará los clics.
   - En el momento de embed la capa web puede no estar aún creada, así que tanto en `Fit()` como en el escaneo residente se hizo un reacoplamiento, para garantizar que surta efecto.
3. **Se acota `HideStrayWindows`**: solo oculta las clases de ventana emergente claras (ventanas de herramientas de Qt / consola), y jamás toca `QWindowIcon` / `subWin` (que son el LCD que se está mostrando), para evitar ocultar la imagen por error y dejarla toda negra.
4. **Tras terminar el arranque se sube la ventana al frente** (topmost un instante y luego se retira): evita que otras ventanas (el navegador, etc.) la tapen y provoquen «pantalla negra + no se puede pulsar».
5. **Tamaño de la ventana al girar**:
   - En estado maximizado `setContentSize` no surte efecto, así que ahora primero se hace `unmaximize` y después se cambia el tamaño; si no, la imagen horizontal se mete en una ventana vertical = bordes negros / no llena;
   - El tamaño objetivo se limita al área útil de la pantalla;
   - Tras cambiar `wm size`, Qt vuelve a maquetar varias veces, así que se pasa a 6 rondas consecutivas de `Fit` para converger, eliminando por completo los bordes negros residuales.

## Tres. Pruebas reales (esta vez es interacción real de extremo a extremo, no una simulación con adb)

- Con el **ratón real** se pulsa «Aceptar y continuar» → se entra en `MainFragmentActivity` → se sigue hasta la página de reproducción `ShortSeriesActivity`;
- Con `PrintWindow` se captura la ventana anfitriona: la imagen de Android **llena toda la zona bajo la barra de título, sin bordes negros ni espacios en blanco alrededor**, y el vídeo / me gusta / comentarios / selección de episodios / los cuatro botones de la barra de título funcionan todos con normalidad;
- `WindowFromPoint` en el centro de la imagen devuelve la ventana del emulador (antes de la corrección devolvía la capa web);
- `npm test`: **115 elementos superados** (8 + 25 + 82), con dos pruebas de regresión nuevas que fijan que «la ventana incrustada debe colgar bajo la capa web y no debe llevar region».

## Cuatro. Refuerzo de ingeniería

- `agent.ps1` mantiene el BOM UTF-8 (si se pierde, PowerShell 5.1 lee como ANSI los comentarios no ASCII, y la compilación de `Add-Type` falla → falla el inicio del agente de ventanas);
- Nueva prueba de regresión: se verifica que existan `SetParent(emu, parent)` / `FindChromeRender`, que no exista `CreateRectRgn(0, clipTop)`, y que embed limpie la region.

## Cinco. Cómo actualizar

- Versión portátil: descomprimir sobreescribiendo; la carpeta de datos (por defecto `%APPDATA%\apkstart`) no cambia.
- Versión instalada: instalar directamente encima.
