# Política de privacidad de ApkStart / Privacy Policy

Última actualización: 2026-11-16

## Español (traducción del texto en chino simplificado)

ApkStart es un ejecutor de aplicaciones Android que funciona en tu propio equipo. Nuestro principio es simple: **no recopilamos, no subimos y no compartimos tus datos personales.**

### 1. Qué no recopilamos

- No recopilamos datos de identidad como cuentas, nombres, correos electrónicos o números de teléfono (esta aplicación no tiene sistema de cuentas).
- No recopilamos identificadores de dispositivo, ID de publicidad ni información de ubicación.
- No integramos ningún SDK de estadísticas, seguimiento, informes de fallos ni publicidad.
- No enviamos ningún dato a nuestros servidores (esta aplicación no tiene servidores propios).

### 2. Datos guardados en tu equipo

Los datos siguientes solo se guardan en tu propio ordenador y no salen del dispositivo:

| Ubicación | Contenido |
|---|---|
| `%USERPROFILE%\ApkStart\data` | Imagen del sistema Android, aplicaciones instaladas, datos de las aplicaciones, instantáneas |
| `%USERPROFILE%\ApkStartShared` | Carpeta compartida que se sincroniza en ambos sentidos con `/sdcard/ApkStartShared` de Android |

Desinstalar la versión de Microsoft Store no borra automáticamente las carpetas anteriores; puedes borrarlas a mano en cualquier momento.

### 3. Comportamiento de red

- **Versión de Microsoft Store**: el paquete de instalación ya incluye todo el entorno; el primer inicio solo hace una descompresión local y no descarga ningún contenido ejecutable; las actualizaciones de la aplicación las gestiona Microsoft Store.
- **Instalador / versión portátil**: solo se accede a las listas de Release de GitHub / Gitee cuando pulsas «Buscar actualizaciones»; en el primer inicio, la versión ligera descarga el paquete comprimido del entorno desde la Release del proyecto. Las peticiones solo contienen el número de versión y las cabeceras HTTP estándar necesarias para la descarga.
- El acceso a la red de las propias aplicaciones Android lo decide cada aplicación; usa el NAT en modo usuario de QEMU, que reutiliza la red del anfitrión, y ApkStart no censura, reenvía ni conserva ese contenido.

### 4. Terceros

Las aplicaciones Android que ejecutes con ApkStart las proporcionan sus respectivos desarrolladores, y el tratamiento de datos que hacen se rige por sus propias políticas de privacidad. ApkStart no controla ni representa a esas aplicaciones de terceros.

### 5. Menores

Esta aplicación no está dirigida a menores de 13 años ni recopila a propósito información de menores.

### 6. Cambios y contacto

Si la política cambia, se actualizará esta página y se modificará la fecha de «Última actualización».
Para cualquier cuestión, abre un issue en https://github.com/RoutineMiku/apkstart/issues

---

## English

ApkStart is a locally-running Android app runner. Our principle is simple: **we do not collect, upload, or share your personal data.**

- No account system, no identity data, no device identifiers, no advertising ID, no location.
- No analytics, telemetry, crash-reporting, or advertising SDKs.
- No data is sent to any server operated by us — we do not operate one.

Local data (never leaves your device):

| Path | Content |
|---|---|
| `%USERPROFILE%\ApkStart\data` | Android system image, installed apps, app data, snapshots |
| `%USERPROFILE%\ApkStartShared` | Shared folder synced with `/sdcard/ApkStartShared` inside Android |

Network behaviour:
- **Microsoft Store build**: all runtime components are bundled; first launch only extracts locally. Updates are delivered by Microsoft Store.
- **Installer / portable build**: GitHub and Gitee Release endpoints are contacted only when you check for updates; the lightweight build downloads the runtime package on first launch. Requests contain only the version and standard HTTP headers.
- Network access from Android apps is decided by those apps. Traffic uses QEMU user-mode NAT over the host network; ApkStart does not inspect or retain it.

Third-party apps you run are provided by their own developers and governed by their own privacy policies.

Contact: open an issue at https://github.com/RoutineMiku/apkstart/issues
