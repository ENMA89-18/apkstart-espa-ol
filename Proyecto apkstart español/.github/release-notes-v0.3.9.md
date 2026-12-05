# ApkStart v0.3.9

> En una frase: el **cambio horizontal/vertical** pasa de «girar la imagen» a un verdadero **cambio de diseño móvil / tableta**, y se arreglaron que la pantalla completa no pasara a horizontal, los clics que no funcionaban y los bordes negros que aparecían al pulsar los botones de la barra de título; además se añadió la **recuperación de almacenamiento**.

## Uno. Horizontal/vertical / pantalla completa: ahora es un verdadero cambio de diseño

**El problema de antes**: al pulsar girar (o pantalla completa), toda la imagen se tumbaba hacia un lado en sentido horario/antihorario, la aplicación no se volvía a maquetar y no se lograba enderezarla; la pantalla completa tampoco pasaba sola a horizontal.

**La causa raíz**: la implementación antigua era «cambiar un poco `wm size` y hacer que el agente de ventanas enviara Ctrl+← al emulador». Ctrl+← solo gira **la imagen del emulador** 90°, y el diseño del lado Android no cambia en absoluto — de ahí lo de «la imagen tumbada». Además, en la configuración que generaba el AVD estaba fijado `hw.sensors.orientation=no`, y Android no permitía rotar en absoluto, así que solo se podía disimular girando la imagen.

**Cómo se hace ahora**:

- Solo se cambia el **tamaño lógico de pantalla** (`wm size`), para que Android vuelva a maquetar según el nuevo ancho:
  - Vertical 720×1280 @320dpi ≈ **360dp de ancho → diseño móvil**;
  - Horizontal 1280×720 @320dpi ≈ **640dp de ancho → diseño tableta/en columnas** (Android toma 600dp como umbral de tableta);
- Al mismo tiempo `wm user-rotation lock 0`, para garantizar que la imagen esté siempre derecha y ya no aparezca «tumbada»;
- **Se eliminó el paso de girar la imagen**, y la imagen y el diseño son siempre coherentes;
- La ventana recalcula la proporción según la nueva resolución y vuelve a ajustarse, sin dejar bordes negros;
- **El botón de pantalla completa ahora pasa automáticamente a horizontal (diseño tableta)**, y al salir de la pantalla completa vuelve automáticamente al diseño vertical de móvil; el cambio de «Modo de pantalla» en Ajustes también surte efecto;
- La configuración del AVD pasa a `hw.sensors.orientation=yes` + `hw.sensors.accelerometer=yes`, de modo que las máquinas nuevas ya no quedarán bloqueadas en vertical.

## Dos. Corrección: aparecían bordes negros al pulsar los cuatro botones de la barra de título

La ventana Qt del emulador es un marco más grande que el LCD real (8 px de borde gris alrededor). Para que el borde gris no aparezca en la imagen, antes se desbordaba toda la subventana 8 px hacia arriba/izquierda — esos 8 px quedaban justo sobre el borde inferior de la barra de título; y al pulsar un botón el agente de ventanas subía la ventana del emulador al frente, y esa parte desbordada dibujaba un **borde negro** debajo de la barra de título.

**Corrección**: se añadió a la ventana incrustada del emulador un **recorte de región de ventana** (`SetWindowRgn`), que recorta directamente esos 8 px desbordados sobre la barra de título. Así, por mucho que se eleve, ya no puede dibujar sobre la barra de título.

## Tres. Corrección: clics que no funcionaban / no se podía pulsar «Aceptar y continuar»

Este punto tiene el mismo origen que los dos anteriores: tras girar la imagen 90°, la asignación de coordenadas del agente de ventanas seguía siendo «vertical», y la posición de los clics quedaba desplazada en conjunto, lo que parecía «pulso y no pasa nada». Una vez corregido el cambio de diseño, los clics vuelven a funcionar.

De paso se redujo el coste de «esperar a tener conexión»: el reintento con arranque en frío pasa a **hacerse una sola vez por proceso**, y la primera espera baja de 60 s a 25 s — antes, abrir una vez podía obligar a esperar varios minutos de más, y ahora en condiciones normales pasa en pocos segundos.

## Cuatro. Optimización del almacenamiento

«Limpiar restos de versiones antiguas» ahora recupera además las **instantáneas de inicio rápido obsoletas**:

- El `default_boot` que dejaron las versiones antiguas (un ram.img de unos **3 GB**);
- Los restos `*.stale-*` que quedan cuando no se pueden borrar y se renombran;
- La instantánea que se está usando actualmente (`apkstart`) nunca se toca.

En el equipo de desarrollo se midieron en total unos **4,65 GB** recuperables (6 carpetas de programa de versiones antiguas + 1 instantánea obsoleta).

## Cinco. Pruebas reales

- `npm test`: **113 elementos superados** (8 + 25 + 80).
- Tras `wm size 1280x720` el framebuffer pasó a medir **1280×720**, y la imagen quedó derecha (confirmado por captura).
- Ventana de la aplicación incrustada `embedded=true`; tras cerrar la ventana `pidof` está vacío (la corrección de la versión anterior sigue vigente).

## Seis. Cómo actualizar

- Versión portátil: descomprimir sobreescribiendo; la carpeta de datos (por defecto `%APPDATA%\apkstart`) no cambia.
- Versión instalada: instalar directamente encima.
