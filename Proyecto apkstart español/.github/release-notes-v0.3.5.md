# Notas de la versión de ApkStart v0.3.5

> Esta versión corrige, sobre la base de la v0.3.4, una serie de defectos confirmados en la revisión del código, todos verificados en un equipo real.

## Qué resuelve esta versión

### 1. No se podían instalar APK de más de 2 GB (#21)
La versión antigua, al analizar el APK, leía el archivo entero en memoria, y a partir de 2 GB chocaba directamente con el límite de un solo Buffer de Node,
con el síntoma de «pulsar instalar, salta un error en inglés y en la esquina inferior derecha se queda girando».

- El análisis pasa a usar un **lector de ZIP en versión de archivo**: solo lee el directorio central, y el manifiesto/tabla de recursos/icono se leen bajo demanda,
  con lo que el pico de memoria baja del «tamaño del paquete de instalación» a «unos pocos MB»;
- Los paquetes divididos `.apks` / `.xapk` también se extraen en streaming (cada fragmento se escribe en disco a medida que se descomprime),
  y al fallar se limpia la carpeta temporal;
- El tiempo límite de `adb install` pasa de 4 minutos fijos a **crecer según el tamaño del paquete** (un paquete de 2 GB unos 5 minutos, con tope de 20 minutos),
  para evitar que un paquete grande en un disco lento se juzgue erróneamente como fallido;
- Los avisos de fallo de instalación salen todos por la salida de eventos del proceso principal, y se limpia el aviso girando de «Instalando…»,
  de modo que tras un error ya no queda una barra de progreso girando.

### 2. Compatibilidad ZIP con paquetes grandes de imagen / de actualización

- Nuevo soporte de **ZIP64** (EOCD locator + campo de extensión id=0x0001):
  cuando el número de entradas supera 65535 ya no se pierden entradas en silencio, y los desplazamientos/tamaños de las entradas enormes también se leen del campo de extensión.

### 3. En el despliegue, «atascado en preparar el entorno» / «se queda en el 99 % y vuelve a descargar otro juego de imágenes»

- La elección de fuente por medición de velocidad pasa de «30 segundos sin ninguna respuesta» a **informar del progreso uno por uno** (fuente i/n),
  con un máximo de 6 segundos de espera por fuente; un puerto inaccesible solo la manda al final y no afecta a la descarga;
- Antes de descargar el paquete completo del entorno se avisa con «Obteniendo información de versión del entorno…»;
- Un fallo al expandir la imagen del sistema **ya no se traga en silencio**: se informa claramente del error con el nombre del archivo,
  y ya no ocurre lo de «el progreso se detiene en el 99 % → vuelve a usar la fuente oficial y descarga otros 1,4 GB»;
- La expansión de la imagen pasa a **escribir primero un `.part` y renombrarlo después de forma atómica**: un corte de luz / cerrar el programa a mitad ya no deja un
  system.img a medias que «parece terminado»;
- El criterio de «ya expandido» pasa de «mayor de 32 MB» a «no menor que el tamaño del paquete comprimido»,
  y una imagen a medias se vuelve a expandir;
- La protección de disco añade la estimación del paquete completo del entorno (paquete comprimido de 1,5 GB + 3,3 GB expandidos, con el pico coexistiendo),
  y si falta espacio se da por adelantado un aviso accionable, en lugar de fallar a mitad de la descarga.

### 4. Cambié en Ajustes la «carpeta de datos del entorno» y aun así descargaba en la carpeta antigua (#23)

Cuando junto a la carpeta del programa portátil hay un `runtime/`, la versión antigua, al iniciar, sobrescribía el `runtime.dir` que el usuario había fijado a mano
con ese runtime integrado. Ahora: **siempre que el usuario haya indicado expresamente una carpeta y dentro haya un emulator,
se respeta en todos los casos**; solo se toma el control automáticamente cuando «nunca se configuró» o «la carpeta configurada ya no es utilizable».

### 5. La actualización en línea podía tomar el paquete completo del entorno de 1,5 GB por un paquete del programa

En la release cuelgan a la vez el paquete portátil y `ApkStart-runtime-*.zip`. La coincidencia `.zip` de respaldo de la versión antigua
no excluía este último, y si en alguna publicación se olvidaba subir el paquete portátil, el actualizador descomprimía el paquete completo del entorno en la carpeta del programa.
Ahora la coincidencia de respaldo excluye expresamente los recursos `runtime`; cuando no hay recursos utilizables se avisa con sinceridad «ve a descargarlo a mano a la página de publicaciones».

### 6. Tras un fallo de arranque, el informe de diagnóstico no mostraba la causa (#20 / #25)

La versión antigua guardaba el «registro de intentos de inicio / conclusión del diagnóstico» solo en memoria, y cuando el usuario reiniciaba ApkStart y luego exportaba el informe,
en él había `attempts: []` y `UNKNOWN`, y solo se podía pedir al autor que rebuscara en los registros.

- Cuando falla el inicio se guardan en disco **attempts / conclusión del diagnóstico / código de salida** en
  `%APPDATA%\apkstart\logs\last-failure.json` (se borra cuando el siguiente arranque tiene éxito);
- El informe de diagnóstico incluye el registro guardado, el significado del código de salida y la cola de `emulator.log`
  (si el registro en memoria está vacío se leen directamente de archivo las últimas 300 líneas);
- Nueva **regla de diagnóstico para `0xC0000005` (decimal 3221225477)**: se juzga como «fallo del motor de renderizado»
  y se sugiere actualizar el controlador de la tarjeta gráfica / bajar la calidad de imagen, en lugar del ambiguo «el entorno no pudo completar el arranque»;
- Ante ese tipo de fallo se **reintenta automáticamente con un motor de renderizado más conservador y se recuerda**
  (`engine.badGpu`, que se invalida según la versión de emulator), y en el siguiente arranque ya no se choca primero con él;
- El panel del entorno en Ajustes muestra directamente «Falló el último arranque: …», sin esperar a exportar el informe.

### 7. Desinstalar ApkStart borraba la asociación de archivos .apk que el usuario ya tenía

La versión antigua, al quitar la asociación, vaciaba incondicionalmente el programa predeterminado de `.apk` (el «solo cuando sigue apuntando a nosotros» prometido por el comentario del código
no estaba implementado). Ahora:

- Al registrar, el programa predeterminado que había se anota en `HKCU\Software\ApkStart\assocPrev`;
- Al quitar la asociación se **restaura primero** ese valor; solo se vacía si no hay registro y el valor actual sigue apuntando a ApkStart;
- Verificado en el equipo: la asociación original era `MuMuPlayer.apk`, y tras registrar → quitar se restauró tal cual.

### 8. Iconos: formatos distintos de WebP y «se usó la imagen provisional sin decirlo»

- A los formatos candidatos de icono se añaden `jpg/jpeg`;
- El XML de iconos adaptables / `layer-list` ahora busca mapas de bits de forma recursiva (hasta 3 niveles),
  y ya no cae siempre en la imagen provisional de marca;
- Cuando de verdad no se puede decodificar, el aviso de instalación completada dice claramente «no se pudo interpretar el icono, el acceso directo usa temporalmente un icono provisional»,
  en lugar de dejar al usuario mirando un triángulo verde y adivinando.

### 9. Tras una instalación nueva, al pulsar el icono del escritorio solo se veía el escritorio de Android

Un bug heredado descubierto en las pruebas (también existía en la v0.3.4): tras instalar la aplicación, el punto de entrada que se guardaba en `apps.json` era
un «componente completo» (`com.foo.bar/com.foo.bar/.MainActivity`), y al iniciar se volvía a anteponer el nombre del paquete,
con lo que `am start -n` recibía `com.foo.bar/com.foo.bar/com.foo.bar/.MainActivity`,
y el sistema cancelaba directamente el inicio (el registro dice `result code=-92`) — y en la ventana aparecía el escritorio de Android.

- Nuevo `componentArg()`: un componente completo se usa tal cual, y solo se completa el nombre del paquete cuando es un nombre de clase suelto; admite los dos tipos de datos históricos;
- `parseResolvedActivity()` pasa a recorrer todas las líneas (la salida de `resolve-activity` suele terminar con líneas vacías),
  y ya no se juzga erróneamente «no se puede resolver» porque la última línea sea una cadena vacía;
- Verificado: tras reinstalar Hongguo y pulsar el icono del escritorio, `mCurrentFocus` cae correctamente en
  `com.phoenix.read/...SplashActivity`, y en la ventana está la interfaz de la propia aplicación (ya no el escritorio).

### 10. Límite de la rotación del registro

- Cuando el nombre del archivo de registro no termina en `.log`, la rotación «primero borra y luego renombra» y el registro se perdía;
  ahora se omite directamente la rotación (es preferible un registro algo más grande a perderlo).

### 11. Otros
- Nuevo fixture de prueba «APK sintético» (`test/lib/make-apk.js`): un manifiesto AXML binario fabricado + icono
  PNG + directorio ABI, de modo que la pila de análisis también tiene cobertura cuando falta el fixture de APK real;
- Casos de regresión nuevos/ampliados: Zip64, paquetes divididos .xapk, materializeImages,
  selección de recursos de actualización, diagnóstico de `0xC0000005`, límites del registro, guardado en disco del registro de fallos, degradación de iconos WebP;
- `npm test` pasa de 98 a **113 elementos, todos en verde**.

## Registro de verificación

| Elemento | Resultado |
|---|---|
| `npm test` | 113 superadas / 0 fallidas (8 + 25 + 80) |
| `electron test/electron-integration.js` | ICO / .lnk / degradación WebP, todo superado |
| Arranque en frío real | 25,0 s hasta estar listo (`sys.boot_completed=1`) |
| Acierto de instantánea | 5~6 s |
| Apagado ordenado | `code=0`, `hasSnapshot=true` |
| Análisis de un APK real | Hongguo, series cortas 7.4.3.32 / `res/b/a3.webp` / arm64-v8a, correcto |
| Análisis de un APK de 2,15 GB | completado en 18 ms, RSS del proceso 47 MB (la versión antigua tenía que leer los 2,2 GB enteros en memoria) |
| Instalación nueva + inicio desde el icono del escritorio | tras reinstalar Hongguo y pulsar el icono: `mCurrentFocus` = `com.phoenix.read/...SplashActivity`, y dentro de la ventana está la interfaz de la aplicación (antes de la corrección era el escritorio de Android) |
| Autocomprobación del entorno `npm run selftest -- --apk` | **13 elementos superados**: adb / motor / imagen / AEHD, Android 14 API34, freeform, sincronización bidireccional de la carpeta compartida, analizar→instalar→inicio en ventana independiente→captura |
| `tools/check-launch-clean.js` | instalar + abrir en todo el proceso: la ventana de la aplicación **aparece en 0,5 segundos**, y las ventanas del emulador/consola aparecen **0 veces** en total |
| Cadena de instalación | versión empaquetada, al arrastrar un APK de 153 MB: 22 s para completar análisis/instalación/icono/acceso directo; el Target/Args/Icon de los .lnk del escritorio + menú Inicio son todos correctos |
| Las ventanas no se filtran | `check-quit-clean`: durante todo el arranque + 8 segundos tras salir, **0** ventanas visibles del emulador/consola |
| Asociación en el registro | la asociación original del equipo era `MuMuPlayer.apk`, y tras registrar→quitar se restauró tal cual |
| Versión empaquetada | paquete portátil de 226 MB, la prueba de humo de la interfaz superada |

## Limitaciones conocidas

- La **causa raíz** de `0xC0000005` sigue estando del lado del controlador de la tarjeta gráfica / el backend Vulkan, y lo que hace esta versión es
  «cambiar automáticamente de backend + dejar clara la causa»; si en alguna máquina sigue fallando siempre, basta con enviar el nuevo informe de diagnóstico para localizarlo.
- La decodificación de iconos sigue sin admitir drawables `shape`/vectoriales (irán a la imagen provisional, y se avisará con sinceridad).
- La asociación de `.apk` se escribe en HKCU (sin administrador); si hay otros programas del sistema que reclaman la asociación una y otra vez,
  prevalece el ajuste «Aplicaciones predeterminadas» del sistema.
