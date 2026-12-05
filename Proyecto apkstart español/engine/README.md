# Carpeta del motor del entorno (colocación manual, opcional)

**Desde la versión 0.2, ApkStart es totalmente autosuficiente**: adb, QEMU y la imagen del sistema los descarga y despliega la propia aplicación en
`%APPDATA%\apkstart\runtime\`, y no hace falta preparar nada a mano.

Esta carpeta solo sirve en los dos casos siguientes:

## 1. Colocar QEMU manualmente (la fuente de descarga está bloqueada / quieres una versión concreta)

```
engine/qemu/
├─ qemu-system-x86_64.exe
├─ qemu-img.exe
└─ … (el resto de archivos de QEMU)
```

Dirección de las compilaciones oficiales de QEMU para Windows: https://qemu.weilnetz.de/w64/
(`qemu-w64-setup-*.exe` es un instalador NSIS; ApkStart lo instala en silencio en la carpeta del entorno con `/S /D=`;
también puedes descomprimir el instalador con 7-Zip y colocar el contenido en la ubicación indicada arriba)

## 2. Colocar adb manualmente

```
tools/platform-tools/
└─ adb.exe
```

Dirección de descarga: https://developer.android.com/tools/releases/platform-tools

## Imagen del sistema

- Recomendada: Android-x86 9.0-r2 (x86_64), que se puede descargar directamente desde la aplicación (varias imágenes, reanudación de descargas)
- O importar: cualquier imagen de disco con Android ya instalado (qcow2 / raw / vmdk), eligiéndola en «Entorno de ejecución → Importar»
- Tras importarla, ApkStart arranca directamente desde el disco, sin pasos de instalación

## Aceleración por hardware

QEMU usa la aceleración WHPX: Panel de control → «Activar o desactivar las características de Windows» → marca «Plataforma de máquina virtual» → reinicia.
Si no está activada, ApkStart vuelve automáticamente a la emulación puramente por software (TCG) y el primer inicio es más lento.
