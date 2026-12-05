## Qué resuelve esta versión

### 1. Descarga lenta: la verdadera causa es «todos los hilos están apiñados en una dirección bloqueada»

Medido en esta máquina: con 8 hilos contra GitHub solo se logran **0,23 MB/s**, y una actualización de 113 MB tarda **493 segundos**;
en ese mismo momento, dos conexiones directas daban **cero bytes** (TCP conecta pero sin datos), y solo funcionaba el espejo.

- **Fragmentos en paralelo desde varias fuentes**: el archivo se corta en bloques y los distintos bloques se descargan a la vez desde «GitHub directo / ghfast / gh-proxy», sumando el ancho de banda.
  Medido en la misma máquina: **113 MB pasaron de 493 segundos a 77 segundos** (unos 1,5 MB/s, incluyendo la medición de velocidad y la descompresión).
- **Cambio de fuente por baja velocidad**: cuando un bloque baja a decenas de KB/s se interrumpe automáticamente, se cambia de fuente y se continúa desde el punto de corte — antes se «quedaba atascado en el 95 % sin moverse».
- **Reanudación por bloques**: si el paquete de entorno de 1,4 GB falla a mitad de la descarga, al volver a ejecutar solo se completan los bloques que faltan, sin empezar de nuevo.
- **Perro guardián de estancamiento**: si la conexión se establece pero no llegan bytes en 20 segundos, se descarta esa conexión y se pasa a la siguiente fuente,
  sin esperar en vano los 30 segundos del tiempo de espera del socket que bloqueaban todo el paquete.
- **Se mide y se elige en el momento**: de cada dirección candidata se descargan de verdad 256 KB para medir la velocidad, y solo se cuenta el rendimiento «después de recibir el primer byte»
  (si se incluyeran los cientos de milisegundos del handshake, una fuente de «alta latencia pero mucho ancho de banda» se juzgaría erróneamente como lenta); se mide en serie para que no se disputen el ancho de banda.

### 2. Doble fuente: GitHub y Gitee eligen automáticamente la mejor

- Los dos repositorios son ahora públicos: GitHub `RoutineMiku/apkstart` y Gitee `daily-miku/apkstart`.
- La comprobación de versión consulta a las dos a la vez y toma la de número más alto; que una fuente agote el tiempo o esté bloqueada no afecta a la otra.
- El límite de un archivo adjunto de las versiones de Gitee es de 100 MB, así que el paquete portátil se publica allí como `.part1/.part2`,
  y el cliente elige fuente para cada fragmento, los descarga y los vuelve a unir en el paquete completo (verifica el tamaño de cada fragmento, y si falta uno se aborta).
- Las llamadas anónimas a Gitee tienen límite de frecuencia: se añadió una caché de versión de 10 minutos + un cortacircuito de 15 minutos para 403/429,
  y cuando las dos fuentes están caídas se vuelve al último resultado marcándolo `stale`, de modo que la interfaz no da error directamente.

### 3. Ya no se borran por error los datos del usuario

- **Cuando el disco se llena ya no se borran datos automáticamente**: antes el último nivel de la matriz de reintentos llevaba `-wipe-data`, y con el disco lleno todos los niveles fallaban,
  de modo que los reintentos consecutivos borraban juntas las aplicaciones y las partidas guardadas. Ahora ningún reintento automático puede borrar datos, y si no hay espacio en disco se detiene directamente y te dice qué hacer.
- **Cambiar de unidad la imagen no cuenta como cambiar de imagen**: cuando mueves la carpeta del entorno de la unidad C a la D (justo lo que se recomienda en Ajustes),
  antes se juzgaba «la imagen cambió» → `-wipe-data` → se perdían todas las aplicaciones instaladas. Ahora se compara por identidad de la imagen, y cambiar de unidad no toca los datos.
- Corregido el orden de parámetros de **`qemu-img resize`**: antes ocurría que «el archivo crecía a 6 GB pero el sistema de archivos seguía con 64 MB»,
  Android se llenaba al escribir y todos los servicios se caían con ENOSPC en `setxattr`. Ahora además se autorrepara al iniciar comparándolos.

### 4. Otros

- Los fallos de instalación ya no inundan la pantalla: pulsar varias veces el mismo APK solo ejecuta una instalación; los avisos de fallo dan una conclusión accionable según el tipo
  (partición insuficiente / paquete ARM / conflicto de firma / degradación de versión).
- Recursos y disco controlables: tres niveles de política de recursos (ahorro / equilibrado / fluido), tres niveles de calidad de imagen,
  la partición de datos de Android ajustable de 4 a 24 GB con ampliación en el sitio (sin perder las aplicaciones instaladas), y la carpeta de datos de Android se puede apuntar por separado a otra unidad.
- Tamaño: la versión portátil pesa 230 MB (se recortaron 52 paquetes de idiomas que no se usan, ahorrando 39 MB).
- El registro rota por tamaño y ya no crece sin límite; la sincronización de la carpeta compartida ya no mueve una y otra vez el mismo archivo.

## Verificación en un equipo real (la misma máquina, Windows 11 + imagen Android 14 Play)

| Elemento | Resultado |
|---|---|
| Arranque en frío hasta poder abrir aplicaciones | **23–25 segundos** (la primera vez, incluida la detección, unos 32 segundos) |
| Acierto de la instantánea quickboot | **5 segundos** |
| Instalar un APK y abrir la aplicación | la ventana de la aplicación aparece en **1,5 segundos** (instantánea en caliente) |
| Ventanas del emulador/consola visibles durante los 45 segundos de arranque | **0** |
| Ventanas que quedan en el escritorio tras salir de ApkStart | **0** |

## Instalación

- **Versión completa** `ApkStart-*-Setup.exe`: trae el entorno incluido y se usa nada más instalar (unos 1,4 GB).
- **Versión ligera** `ApkStart-*-win64-portable.zip`: se descomprime y se usa, y en el primer inicio descarga automáticamente el entorno
  (ahora elige la fuente más rápida y reanuda las descargas).

El contenido de los dos repositorios es el mismo; en China se recomienda Gitee.
