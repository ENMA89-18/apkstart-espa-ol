# ApkStart v0.3.7

> En una frase: se arregló el **botón de cerrar de la esquina superior derecha de la ventana de la aplicación (cerrarla debe terminar de verdad la aplicación Android)**, y la **red de la máquina virtual** pasa de «depender de la suerte» a «autorrepararse»; además en el CI ya está configurado el token de sincronización con Gitee.

## Uno. Corrección: los botones de la ventana en la esquina superior derecha, ahora cerrar termina de verdad la aplicación

**Problema**: al pulsar ⨯ de la barra de título, la ventana desaparecía pero la aplicación Android seguía ejecutándose en segundo plano; al volver a abrir esa aplicación parecía «que nunca se había cerrado».

**Causa**: `shell:close` llamaba directamente a `win.close()` de Electron, saltándose la lógica de cierre de `AppWindow.close()`. El evento `closed` de la ventana solo limpiaba el estado interno, **sin hacer `force-stop` a la aplicación Android ni separar la ventana del emulador del anfitrión**. Con Alt+F4 / cerrar desde la barra de tareas ocurría lo mismo.

**Corrección**:

- El botón ⨯ pasa a usar `appWin.close()`: primero separa y oculta la ventana del emulador, y después detiene la aplicación Android con `am force-stop`;
- El evento `closed` también incorpora el mismo cierre (cubre Alt+F4, cierre desde la barra de tareas, apagado del sistema y otras vías);
- La lógica de girar / minimizar / maximizar se mantiene como estaba, sin cambios.

**Verificado**: tras enviar `WM_CLOSE` a la ventana de la aplicación, `pidof com.phoenix.read` pasó de `5152` a **vacío**, y el primer plano volvió al escritorio de Android — la aplicación salió de verdad.

## Dos. Red: ya no depende de la suerte, sino que se autorrepara

La versión anterior ya localizó que «Hongguo en negro tras aceptar» = la máquina virtual sin red. Pero entonces solo se «esperaba un poco más», y un arranque en el que el Wi-Fi no llegaba a asociarse seguía agotando el tiempo.

Esta versión cambia el tratamiento de la red a **escalar automáticamente de menor a mayor coste**:

1. **Antes de iniciar la aplicación se espera a la red** (hasta 60 s, con el progreso visible en el registro);
2. Si no llega, se hace **un arranque en frío de la máquina virtual** (`-no-snapshot-load`, esquivando la instantánea de inicio rápido que puede haberse guardado cuando «no había red»), y se espera hasta 180 s más;
3. En cuanto hay red se **guarda enseguida la instantánea**, para que en la próxima restauración se recupere también el estado de la tarjeta de red;
4. «Ajustes → Reparar red» usa el mismo proceso, y solo cuando fallan los dos primeros pasos se **restablecen los datos de Android** (la lista de aplicaciones se conserva y se reinstalan al abrirlas, pero se perderán las sesiones/registros dentro de las aplicaciones).

> Sobre «subir la versión de Android»: esta vez no se cambió la imagen. El motivo es que cambiar de imagen obliga a todos los usuarios a volver a descargar 1,5 GB,
> y en las pruebas la raíz del problema está en **la asociación Wi-Fi lenta/que a veces no se asocia en el emulador**, y no en la versión de Android en sí;
> con «esperar + autorreparación por arranque en frío» se cubre el mismo escenario sin aumentar el tamaño. Si más adelante se demuestra que la imagen de alguna versión es más estable,
> se publicará aparte una versión con la migración.

## Tres. CI: el token de la sincronización con Gitee ya está configurado

El secret de Actions `GITEE_TOKEN` del repositorio de GitHub ya está escrito, y a partir de ahora, al publicar con una etiqueta `v*`,
el flujo de trabajo de la Release sincronizará automáticamente la versión portátil con Gitee, sin tener que ejecutar el script a mano.

## Cuatro. Pruebas reales

- `npm test`: **113 elementos superados** (8 + 25 + 80).
- Tras cerrar la ventana, `pidof com.phoenix.read` está vacío (la aplicación salió de verdad).
- Registro de red lista: `Red de la máquina virtual lista (10.0.2.16)`, y a continuación la portada de Hongguo se renderiza con normalidad.

## Cinco. Cómo actualizar

- Versión portátil: descomprimir sobreescribiendo; la carpeta de datos (por defecto `%APPDATA%\apkstart`) no cambia.
- Versión instalada: instalar directamente encima.
