## Qué resuelve esta versión

### 1. Abrir ApkStart hacía desaparecer la ventana de WeChat (y de otras aplicaciones Qt)

Este era el problema más grave de la versión anterior. El agente de ventanas reconocía sus propias ventanas por el **nombre de clase de ventana**:

- `FindEmulator()` reconocía las ventanas cuya clase «contiene `QWindowIcon`» — que es el nombre de clase de **todas las ventanas de nivel superior de Qt**;
- `HideToolWindows()` reconocía las ventanas cuya clase «contiene `QWindowTool`» — y los menús de Qt, el panel de emoticonos
  y las ventanitas flotantes usan justo `QWindowToolSaveBits`;
- La supresión residente escanea cada 120 ms y, al encontrarlas, hace `ShowWindow(h, 0)`; `embed` / `park` además les hacen `SetParent`.

WeChat 4.x resulta ser Qt 6 (en `Weixin.dll` hay cadenas `QWindowToolSaveBits` / `Qt6`),
y la clase de su ventana principal es `Qt51514QWindowIcon` — exactamente igual que la del emulador. Así ocurría que «al abrir ApkStart,
la ventana de WeChat desaparecía / quedaba incrustada en ApkStart como un bloque negro».

**Comparación medida en la misma máquina** (WeChat 4.1.7.59, ventana principal 296×388):

| Versión | Estado de la ventana de WeChat |
|---|---|
| 0.3.3 | `hidden` a los 3,7 segundos de iniciar, y después las 74 muestras estaban ocultas |
| 0.3.4 | `visible` en todo momento en las dos rondas de 45 s / 280 s, oculta 0 veces |

**La corrección: el nombre de clase no es una identidad; la ruta del proceso sí.**

- Nuevo comando `scope`: antes de suprimir/incrustar, el proceso principal envía «nuestras carpetas» (la carpeta raíz del entorno + la carpeta
  `engine` incluida en el paquete) y el pid del proceso principal;
- Toda decisión sobre ventanas pasa primero por `IsOurs(pid)`: el ejecutable del proceso debe estar dentro de esas carpetas;
- **Sin scope no se toca ni una ventana** — es mejor dejar escapar una ventana negra que ocultar jamás las ventanas de otros;
- Las ventanas negras de consola ya no se reconocen con una coincidencia difusa como «el título contiene emulator/qemu/netsim», sino que se exige que la cadena de procesos padre de conhost
  llegue a la carpeta del entorno, o que en el título aparezca la ruta absoluta de la carpeta del entorno;
- `embed` verifica que el pid de la ventana anfitriona sea igual al pid del proceso principal; si no, se rechaza (para evitar incrustar la ventana en la aplicación de otro tras reciclarse un identificador);
- En el gancho del ratón se añaden `IsWindow(_host)` y la verificación del pid del anfitrión, y cuando el identificador deja de ser válido todo se deja pasar;
- El giro (Ctrl+←/→) solo envía la tecla global cuando la propia ventana está en primer plano, y si no, directamente no la envía;
- Tras recrearse el proceso agente se vuelve a enviar scope; si no, el agente nuevo no se atreve a tocar nada.

### 2. También en Gitee hay un paquete completo que se descomprime con doble clic (ya no part1/part2)

- Cambio de compresor: `Compress-Archive` (deflate de .NET) → 7-Zip `-mx=9`, la misma carpeta **de 105,2 MB a 99,8 MB**;
- Se borra del paquete `d3dcompiler_47.dll` (desde Windows 8.1 `System32` trae una DLL del mismo nombre, y en las pruebas el renderizado no cambia),
  ahorrando otros 2,1 MB; `vk_swiftshader` / `vulkan-1` se conservan — sirven de respaldo cuando el controlador de GPU no está disponible;
- Resultado final **95,0 MiB**, dentro del límite de un archivo de Gitee (100 MB), que se descarga y se descomprime directamente;
- Nuevo `build/zip.js`: tras comprimir, contrasta el número de entradas y el total de bytes descomprimidos con el propio analizador de zip de la aplicación, y
  **si supera 100 MiB hace fallar el CI directamente** — si en el futuro el paquete engorda, fallará en el acto, en lugar de volver en silencio a los paquetes fragmentados.

### 3. La «elección automática de la mejor de las dos fuentes» en realidad no estaba funcionando

Los recursos del mismo nombre se deduplicaban por nombre, usando el primero que llegaba: GitHub iba delante y **la dirección del mismo nombre de Gitee se descartaba directamente**.
Una vez que el paquete completo dejó de fragmentarse, equivalía a ir siempre solo por GitHub.

- Los recursos del mismo nombre ahora se fusionan en `urls`, y el `size` se anota por separado para cada dirección (los bytes que comprimen las dos fuentes ya eran distintos de por sí);
- Antes de descargar se mide la velocidad y se elige la mejor; el «solo mezclar fuentes de tamaño declarado igual» de `downloadMulti` pasa a tomar como referencia el
  tamaño total de **la fuente más rápida** (antes se tomaba siempre `Math.max`, lo que equivalía a ir siempre a descargar de la fuente de mayor tamaño);
- De los cuatro candidatos medidos en esta máquina (GitHub directo / ghfast / gh-proxy / Gitee) el más rápido fue Gitee,
  95,2 MB / 48 segundos (unos 2 MB/s).

### 4. Otros

- La decisión de «montar guardia» del agente solo reconoce los procesos de su propio entorno; los de otros emuladores (el emulator.exe que traen MuMu / LDPlayer)
  ya no hacen que el agente monte guardia 3 minutos más;
- Los scripts de herramientas (`check-agent` / `check-console` / `check-windows` / `check-launch-clean` /
  `check-quit-clean`) también incorporan scope.

## Registro de verificación

| Elemento | Resultado |
|---|---|
| Pruebas unitarias + de integración | run-tests 3 / auto-test **70 superadas, 0 fallidas** |
| Extremo a extremo (entorno real + AVD real + APK de Hongguo) | instalar → abrir → incrustar todo superado; la ventana de la aplicación aparece en 0,5 segundos; ventanas filtradas acumuladas **0** |
| Convivencia con WeChat (4.1.7.59) | durante todo el proceso de arranque del emulador / instalación de la aplicación / incrustación, la ventana de WeChat hidden **0** veces |
| Paquete completo de Gitee | 95,18 MiB, `Expand-Archive` lo descomprime en 5,2 segundos, y el md5 de los 69 archivos coincide con la carpeta de origen |
| Descarga real desde Gitee | 95,2 MB / 48 segundos, estructura del zip completa |

## Descarga

- Versión ligera `ApkStart-v0.3.4-win64-portable.zip` (**95 MB**, se descomprime y se usa, y el entorno se descarga en el primer inicio):
  tanto en GitHub como en Gitee es **un zip completo**, y ya no hace falta unir fragmentos.
- Versión completa `ApkStart-0.3.4-Setup.exe` (unos 1,35 GB, con adb / emulador / imagen del sistema integrados, y se puede usar sin conexión una vez instalada):
  su tamaño supera el límite de un archivo de Gitee, así que solo está en GitHub.
