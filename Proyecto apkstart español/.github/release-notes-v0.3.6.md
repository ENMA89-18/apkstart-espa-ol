# ApkStart v0.3.6

> En una frase: **se arregló el «Hongguo se queda en negro después de pulsar "Aceptar y continuar"»**. La verdadera causa era que el Wi-Fi de la máquina virtual Android tardaba en conectarse y la aplicación cargaba la portada sin red, quedando en la página solo un fondo negro — no tiene nada que ver con la tarjeta gráfica ni con el motor de renderizado.

## Uno. Hongguo en negro tras pulsar «Aceptar» — la causa real y la corrección

### El diagnóstico erróneo de la versión anterior

La v0.3.5 atribuyó la pantalla negra al backend de GPU (swangle / software), y eso era **un error**. Por supuesto, cambiar de backend no sirvió de nada.

### La causa real localizada ahora en las pruebas

Revisando capa a capa con adb:

- `cmd wifi status`: `Wifi is not connected`; `ip -o addr show wlan0`: **sin ninguna IP**;
- es decir, **la máquina virtual no tenía red en ese momento**;
- el aviso de privacidad de Hongguo es una página local y por eso se mostraba con normalidad; tras pulsar «Aceptar y continuar» hay que pedir los datos de la portada,
  y al no obtener datos se renderiza como un bloque entero de fondo negro — lo que el usuario ve es «pantalla negra tras aceptar»;
- y `sys.boot_completed` solo indica que el sistema ha arrancado, mientras que **la asociación Wi-Fi + DHCP a menudo tarda todavía de unas decenas de segundos a más de dos minutos**.
  La aplicación arrancaba antes de que la red estuviera lista, todas las peticiones de la portada fallaban y la página se quedaba en negro.

Prueba medida: en la misma máquina virtual, consultando justo después de arrancar daba «sin IP», y al consultar uno o dos minutos después pasaba a
`wlan0 inet 10.0.2.16/24` + `Wifi is connected to "AndroidWifi"`, y entonces la portada de Hongguo iba totalmente normal.

### Corrección de esta versión

1. **Antes de lanzar la aplicación se espera a que la red esté lista**: `installer.launch` espera hasta 150 segundos antes de `am start`,
   y en el registro se escribe `Esperando a que la máquina virtual Android tenga red… Ns`, y solo cuando está lista se lanza de verdad la aplicación — así se evita de raíz
   la pantalla negra de «la aplicación arrancó antes que la red».
2. **Comprobación de red tras el arranque**: en cuanto el arranque tiene éxito se comprueba si la máquina virtual obtuvo IP, y cuando no hay red el registro escribe claramente la causa,
   sin dejar al usuario adivinando frente a una pantalla negra.
3. **Ajustes → Reparar red** (botón nuevo): reparación en un clic. Consiste en restablecer los datos de usuario de Android y volver a arrancar,
   y después esperar hasta que la red esté lista (como máximo 4 minutos), y tras el éxito guardar el estado de «red normal» como instantánea de inicio rápido.
   - **La lista de aplicaciones se conserva**, y al abrirlas se reinstalan automáticamente, sin tener que reinstalar el APK a mano;
   - Los datos de ejecución dentro de las aplicaciones, como las sesiones iniciadas y el historial de series, se perderán y habrá que volver a iniciar sesión;
   - Solo afecta al AVD actual; la imagen del sistema y la caché de APK del equipo no se tocan.

> Si Hongguo se queda ahora en negro: primero prueba a abrir Hongguo directamente (esta versión espera automáticamente a la red); si sigue en negro, pulsa «Ajustes → Reparar red».

## Dos. La corrección de «Limpiar caché» de la versión anterior sigue en vigor

El `includeSnapshots` + «Restablecer datos de Android» de la v0.3.5 no se tocaron y siguen disponibles.

## Tres. Limitaciones conocidas

- Esa imagen de Android 14 (`google_apis_playstore`) tiene un problema de origen: al hacer un arranque en frío sobre **datos de usuario ya existentes**,
  el Wi-Fi suele quedarse siempre en `NO-CARRIER` sin obtener IP; el arranque posterior a restablecer los datos sí conecta con normalidad.
  Por eso «Reparar red» restablece los datos y guarda enseguida una instantánea para conservar el estado utilizable.
- La imagen de Play Store no permite `adb root`, y no se puede borrar por separado la configuración Wi-Fi dañada.

## Cuatro. Registro de pruebas reales

- Tras la corrección: al pulsar «Aceptar y continuar» → se entra en `MainFragmentActivity`, y la portada muestra con normalidad la lista de series y el flujo de recomendaciones
  (confirmado por captura, no es pantalla negra).
- En la misma máquina virtual, tras esperar a que la red esté lista: `wlan0 inet 10.0.2.16/24`, `Wifi is connected to "AndroidWifi"`.
- `npm test`: **113 elementos superados** (8 + 25 + 80).

## Cinco. Cómo actualizar

- Versión portátil: descomprimir sobreescribiendo; la carpeta de datos (por defecto `%APPDATA%\apkstart`) no cambia.
- Versión instalada: instalar directamente encima.
