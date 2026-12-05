---
title: Escribí un lanzador de aplicaciones Android para Windows — doble clic en un .apk y ya funciona, y además hace funcionar las aplicaciones de ByteDance
cover: ./assets/wechat-cover.jpg
description: Sale ApkStart v0.2.2, un lanzador de aplicaciones Android para Windows, de código abierto y gratuito. La nueva «versión completa» integra el motor y la imagen de compatibilidad de Android 14, y se descomprime y se usa con doble clic, sin descargas ni configuración.
author: RoutineMiku
source_url: https://github.com/RoutineMiku/apkstart/releases/tag/v0.2.2
sourceUrl: https://github.com/RoutineMiku/apkstart/releases/tag/v0.2.2
digest: Lanzador de aplicaciones Android para Windows, de código abierto y gratuito; la versión completa v0.2.2 integra el motor y la imagen de compatibilidad de Android 14, y se descomprime y se usa con doble clic.
need_open_comment: 1
only_fans_can_comment: 0
---

# Doble clic en un .apk y la aplicación Android corre en tu PC

Abrir una aplicación Android en Windows suele significar pasar por esto: descargar un emulador de varios GB → instalar el entorno → buscar el APK → arrastrarlo al emulador → soportar ventanas emergentes y ventiladores a tope. Y al terminar aún puede salirte un `INSTALL_FAILED_NO_MATCHING_ABIS` — este paquete solo tiene bibliotecas nativas ARM y no se puede instalar.

Así que me hice uno yo mismo: **ApkStart**.

Es un lanzador de aplicaciones Android para Windows extremadamente ligero: le asocias los `.apk` y **se instalan con doble clic**, se genera automáticamente el acceso directo del escritorio, cada aplicación tiene su propia ventana independiente, y entre el PC y Android hay una carpeta compartida para arrastrar archivos en ambos sentidos.

![Interfaz principal de ApkStart](./assets/app.png)

## Cuatro características, listas nada más instalar

**① Instalación con doble clic.** Tras asociar los `.apk`, un doble clic los instala, lee automáticamente el nombre y el icono de la aplicación y deja el acceso directo del escritorio en un paso, sin abrir ninguna consola de emulador.

**② Ventanas independientes.** Cada aplicación corre en su propia ventana redimensionable (`am start --windowingMode 5`), sin molestarse entre sí, y se distribuyen como los programas nativos de Windows.

**③ Intercambio de archivos.** `%USERPROFILE%\ApkStartShared` está conectada con la carpeta compartida interna de Android: arrastras archivos del PC y la aplicación los puede abrir directamente.

**④ Motor oficial + aceleración por hardware.** Por debajo están el Android Emulator oficial de Google y el controlador AEHD, con descarga paralela de 8 hilos desde la fuente oficial, componentes del entorno que el propio programa verifica y gestiona, y una capa exterior sin dependencias de terceros.

## v0.2.2 — esta vez se quita del todo lo «complicado»

La nueva versión hace dos cosas.

**Una, la versión completa lista para usar.** Antes, el primer inicio requería pulsar «Despliegue en un clic» para descargar el motor y la imagen (unos 2 minutos). Ahora la versión completa empaqueta todo eso en el instalador: el motor del entorno, platform-tools, el controlador AEHD y la imagen de compatibilidad de Android 14 con capa de traducción ARM. Se descomprime, doble clic en `ApkStart.exe`, los cuatro chequeos en verde y directo a la interfaz principal — **cero descargas, cero configuración**.

**Dos, hacer funcionar las aplicaciones de ByteDance.** Antes, paquetes que solo traen arm64-v8a, como Hongguo (series cortas), se caían en la antigua imagen de API 30 al aceptar el acuerdo de privacidad (`DoBadTrampoline` de `libndk_translation`). Con la imagen de Android 14, la nueva capa de traducción lo resuelve: probado, la instalación funciona, entra al feed de recomendaciones, los vídeos se reproducen con normalidad y al deslizar para cambiar de vídeo no se cae.

![Hongguo reproduciéndose en ApkStart](./assets/compat-hongguo-playing.png)

Basta activar con un clic el «modo de compatibilidad ARM» en Ajustes, y las aplicaciones solo-ARM normales también salen beneficiadas. Algunas aplicaciones con detecciones antiemulación más profundas (que verifican sensores reales / banda base) aún pueden verse limitadas, y lo digo con sinceridad.

![Panel de ajustes y sección «Acerca de»](./assets/brand.png)

## Descarga — dos versiones, a elegir

> El cuerpo de un artículo de la cuenta oficial de WeChat no admite adjuntar archivos de instalación, así que aquí se pone un **código QR que lleva directo al instalador**: basta mantenerlo pulsado para reconocerlo y descargar; también puedes ir al final y pulsar **«Leer el texto original»** para entrar en la página de la Release de GitHub.

![Escanea para descargar ApkStart v0.2.2](./assets/download-qr.png)

| Versión | Tamaño | Para quién |
| --- | --- | --- |
| Ligera `win64-portable.zip` | 0,11 GB | En el primer inicio pulsa «Despliegue en un clic», y se instalan solos el motor y la imagen, en unos 2 minutos |
| **Completa `win64-full.7z.001` (recomendada)** | 1,35 GB | Trae integrados todos los componentes y la imagen de compatibilidad ARM; se descomprime y se usa con doble clic, sin descargas ni configuración |

La versión completa es un 7z en volúmenes; descomprime el `.001` con 7-Zip / WinRAR / Bandizip; la versión actual solo tiene un volumen. Las dos versiones son portátiles, sin instalar con administrador.

El proyecto es totalmente de código abierto, en <https://github.com/RoutineMiku/apkstart>. Se agradecen las estrellas, los Issues y los PR; para publicar nuevas versiones basta poner un tag, y GitHub Actions construye y publica automáticamente los dos paquetes.

## Sobre el autor

**ApkStart está desarrollado y mantenido por RoutineMiku**, Powered by RoutineMiku.

Los códigos QR de la cuenta oficial de WeChat y de Douyin están debajo, y también dentro del programa en «Ajustes → Acerca de»; si tienes algún problema, ven a buscarme.

![Código QR de la cuenta oficial de WeChat](./assets/wechat-qr.jpg)

![Código QR de Douyin](./assets/douyin-qr.jpg)

Cuenta de Douyin **RoutineMiku (日常MIKU)**, enlace del perfil: <https://v.douyin.com/9TIIxVCANig/>

---

*El proyecto usa licencia MIT. Los componentes del entorno de la versión ligera los descarga el usuario desde la fuente oficial de Google bajo demanda; la versión completa los empaqueta por comodidad, y los componentes relacionados se rigen por sus respectivas licencias.*
