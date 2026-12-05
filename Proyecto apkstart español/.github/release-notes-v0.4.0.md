# ApkStart v0.4.0

> En una frase: se arregla la regresión de «Hongguo no abre / se queda siempre en negro», con un solo clic en la bandeja se abre la interfaz principal, se da otra vuelta a la velocidad de inicio y se suprimen de forma unificada las ventanas sobrantes en ejecución.

## Uno. Corrección: Hongguo no abre / se queda siempre en negro (una regresión de la v0.3.9)

**Causa**: para «esperar a que la red esté lista antes de lanzar la aplicación», la versión anterior llamaba en el flujo de inicio a una lógica de espera con **reintento por arranque en frío**. Cuando la red iba lenta «detenía la máquina virtual → arranque en frío», justo cuando la aplicación iba a hacer `adb install` / `am start` — el dispositivo desaparecía por el camino, y entonces:

```
adb.exe: device 'emulator-5554' not found
launch failed com.phoenix.read
```

**Corrección**:

- **En el camino de inicio solo se espera y nunca se reinicia**: se espera como máximo 20 segundos, y si no llega, se inicia primero la aplicación (que la página tarde un poco no importa; lo que no puede ocurrir es fallar directamente);
- El trabajo pesado, como el arranque en frío/restablecimiento, solo se hace cuando el usuario pulsa expresamente «Reparar red»;
- `waitForNetwork` ya no se rinde en cuanto ve `device-offline` — en una máquina virtual recién reiniciada, durante varias decenas de segundos adb aún no está en línea, y ahora se da una gracia de 45 segundos (por eso las versiones anteriores juzgaban erróneamente «reparación fallida»).

**Además se corrigió bien «Reparar red»**: en las pruebas, esta imagen solo tiene red de forma estable en el arranque posterior a `-wipe-data`, así que ahora se restablecen directamente los datos (la lista de aplicaciones se conserva y se reinstalan al abrirlas), y cuando la conexión tiene éxito se **guarda enseguida una instantánea** — así, la próxima vez que se restaure desde la instantánea se recupera también el estado de la tarjeta de red.

Verificado: tras la reparación el registro de inicio muestra `Red de la máquina virtual lista (10.0.2.16)`, al pulsar «Aceptar y continuar» se entra en `MainFragmentActivity`, y la portada muestra con normalidad las series y el flujo de recomendaciones.

## Dos. Bandeja: un solo clic abre la interfaz principal

Antes solo estaba enlazado el doble clic, y como el usuario no veía reacción al hacer un solo clic, creía que el icono de la bandeja estaba roto. Ahora un solo clic abre directamente la ventana principal (el clic derecho sigue siendo el menú, y el doble clic sigue igual).

## Tres. Velocidad de inicio

- El camino de inicio ya no hace reintentos con arranque en frío, eliminando esperas de 3 a 5 minutos;
- La espera de red baja de 60 segundos a **20 segundos**, y cuando el dispositivo se desconecta vuelve al instante en lugar de girar en vacío;
- Tras arreglar la red se guarda una instantánea de «red normal», y a partir de entonces cada vez se restaura desde la instantánea: en las pruebas, el inicio completo (arranque→red→instalación→incrustación) tarda unos **48 segundos**, de los cuales el arranque unos 20 segundos.

## Cuatro. Ventanas sobrantes en ejecución

El agente de ventanas añade una capa de respaldo: oculta de forma unificada todas las ventanas visibles de nivel superior sobrantes creadas por **procesos pertenecientes a nuestra carpeta del entorno** (cuadros de aviso de Qt, diálogos de fallo, barras de volumen, ventanas de registro, etc.), conservando solo la ventana principal del emulador que debe incrustarse en el anfitrión. La implementación anterior nombraba una por una las clases, y cada vez que se escapaba una había un parpadeo.

## Cinco. Refuerzo de ingeniería

- `agent.ps1` vuelve a llevar el **BOM UTF-8**. Antes, al guardarlo de la forma habitual se perdía el BOM, y PowerShell 5.1 leía como ANSI los comentarios no ASCII, lo que podía fusionar un comentario con la línea de código siguiente y hacer fallar la compilación de `Add-Type` (el síntoma era «falla el inicio del agente de ventanas / la ventana de la aplicación no se incrusta»).
- Nueva prueba de regresión: **el script del agente de ventanas debe llevar BOM UTF-8**, y si se vuelve a perder la prueba fallará directamente.

## Seis. Pruebas reales

- `npm test`: **114 elementos superados** (8 + 25 + 81).
- Hongguo: iniciar → aceptar → la portada muestra correctamente el flujo de vídeos (confirmado por captura).
- Con un solo clic en la bandeja se abre la interfaz principal.

## Siete. Cómo actualizar

- Versión portátil: descomprimir sobreescribiendo; la carpeta de datos (por defecto `%APPDATA%\apkstart`) no cambia.
- Versión instalada: instalar directamente encima.
