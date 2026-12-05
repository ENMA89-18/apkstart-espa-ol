# ApkStart v0.3.8

> En una frase: se añadió una **atractiva tarjeta de bienvenida al iniciar** (que al iniciar con Windows avisa de que todo está listo), se arregló que **algunos usuarios no podían buscar actualizaciones**, se añadió la **limpieza de restos de versiones antiguas**, y se embelleció toda la interfaz.

## Uno. Novedad: la tarjeta de bienvenida al iniciar

Al iniciar con Windows o al abrir ApkStart, aparece una tarjeta de bienvenida ligera:

- Arriba, una cabecera con degradado de marca + un saludo dinámico (buenos días / buenas tardes / es muy tarde…);
- Tres indicadores a simple vista: **aplicaciones instaladas / estado del entorno Android / puerto del dispositivo**;
- Dos consejos de lo más útil en ese momento (cuando no hay aplicaciones instaladas, cómo instalarlas; cuando las hay, cómo manejar las ventanas);
- Cuando se detecta una versión nueva, se avisa directamente aquí, sin volver a mostrar un globo aparte en la esquina inferior derecha;
- Abajo se puede marcar **«No volver a mostrar al iniciar»**, o pulsar directamente «Abrir ajustes».

Reglas de aparición: siempre al iniciar con Windows; al abrirlo a mano, como máximo una vez al día; una vez marcada la casilla, no vuelve a aparecer.

## Dos. Corrección: algunos usuarios no podían buscar actualizaciones

**Causa**: la información de versión dependía de las API de las dos plataformas. La API anónima de GitHub solo permite 60 peticiones por IP y hora; la API anónima de Gitee es aún más estricta, y en las pruebas, con unas pocas peticiones seguidas ya devolvía `403 Rate Limit Exceeded`. En una red de empresa / de campus / tras el NAT de un operador, es muy fácil que las dos fuentes queden limitadas, y la interfaz solo mostraba «Error al buscar actualizaciones».

**Corrección**:

- Nuevo **respaldo que no depende de la API**: se sigue directamente la redirección 302 de `releases/latest` para obtener el número de versión (va por CDN y no consume cuota de API), y la dirección de descarga se compone según la convención de publicación;
- Se admiten las direcciones canónicas `/releases/download/<tag>/<nombre-de-archivo>` tanto de GitHub como de Gitee (en las pruebas, Gitee redirige con un 302 al enlace directo del adjunto y se descargan todos los bytes);
- Cuando falla la búsqueda, la interfaz ya no queda en blanco, sino que ofrece un botón **«Abrir página de descarga»**; `app:updateOpen` ahora también admite `gitee.com`, para que los usuarios de China no queden bloqueados.

## Tres. Novedad: limpiar restos de versiones antiguas

Ajustes → Integración con el sistema → **«Limpiar restos de versiones antiguas»**:

- Analiza las **carpetas de programa de versiones antiguas** (`ApkStart-vX.Y.Z-win64-portable` y similares en la misma carpeta, que deben contener de verdad `ApkStart.exe`, y nunca se toca la versión que se está ejecutando);
- Analiza las **entradas de desinstalación del registro ya inválidas** (entradas muertas cuyo `InstallLocation` o desinstalador ya no existen);
- Analiza los **paquetes temporales que deja la descarga de actualizaciones** (`%APPDATA%\apkstart\update` y los `ApkStart-*.zip` y similares en la carpeta temporal);
- Primero muestra la lista y el espacio liberable, y solo tras confirmar se borra, informando con sinceridad de «cuántos elementos estaban en uso y no se borraron».

Solo se hace una limpieza demostrablemente segura, que **no toca los datos del usuario ni la versión actual**.

## Cuatro. Se ocultan los pequeños avisos emergentes del inicio

- Se eliminó la notificación del sistema «Nueva versión disponible» del inicio, que ahora se reúne en la tarjeta de bienvenida;
- Antes los avisos del inicio estaban repartidos en varios toast / globos, y ahora solo hay esta tarjeta;
- La lógica de supresión de las ventanas negras de consola se mantiene (las ventanas de consola de emulator / netsimd / adb siguen ocultándose).

## Cinco. Embellecimiento de la interfaz

- Nueva paleta de colores: color de marca verde esmeralda + fondo neutro suave, con un resplandor de marca muy tenue en el fondo;
- La barra de título pasa a tener textura de **cristal esmerilado**, y el icono de la ventana cambia a una marca vectorial (en tamaño pequeño sigue reconociéndose como el «botón de reproducción», y ya no es un cuadrado oscuro borroso);
- Tarjetas de aplicación: esquinas más redondeadas, elevación al pasar el ratón + contorno de color de marca, iconos con sombra;
- Botones: el botón principal con degradado + brillo interior, y los secundarios más ligeros;
- Se rehacen de forma unificada los cuadros modales, los títulos de grupo, las barras de desplazamiento y la barra de estado;
- La tarjeta de bienvenida usa el mismo lenguaje de diseño (cabecera con degradado + resplandor + textura de puntos).

## Seis. Pruebas reales

- `npm test`: **113 elementos superados** (8 + 25 + 80).
- Verificación con captura de humo: la interfaz principal y la tarjeta de bienvenida se renderizan con normalidad (véase la captura en la página de publicaciones).
- «Limpiar restos de versiones antiguas» encontró en el equipo de desarrollo 6 carpetas de versiones antiguas, de unos 1,3 GB, y la versión en ejecución se excluyó correctamente.

## Siete. Cómo actualizar

- Versión portátil: descomprimir sobreescribiendo; la carpeta de datos (por defecto `%APPDATA%\apkstart`) no cambia.
- Versión instalada: instalar directamente encima.
