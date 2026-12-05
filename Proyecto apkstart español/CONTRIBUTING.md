# Guía de contribución

Se aceptan Issues y Pull Requests. El principio de este proyecto es **capa exterior sin dependencias y comportamiento predecible**, así que lee primero las convenciones siguientes.

## Entorno de desarrollo

- Windows 10/11 x64
- Node.js ≥ 20
- `npm install && npm start`

## Autocomprobación antes de enviar

```powershell
npm test          # Pruebas unitarias de Node puro + pruebas de la cadena del motor (no requiere red ni máquina virtual)
```

Si el cambio afecta a la interfaz, conviene ejecutar además la captura de humo para confirmar que el diseño no se ha roto:

```powershell
electron . --smoke test\shot.png
```

## Convenciones de código

- **La capa exterior no incorpora dependencias de terceros en tiempo de ejecución.** El análisis de ZIP / AXML / ARSC / PNG / ICO de `src/core/` está escrito a mano;
  al añadir funciones, plantéate primero «¿se puede resolver con módulos integrados de Node?» y evita traer un paquete grande para una función pequeña.
- La capa de renderizado es HTML/CSS/JS nativo, sin framework de interfaz.
- Toda interacción con el lado Android pasa por `src/core/adb.js`; no construyas comandos adb sueltos por distintos sitios.
- El proceso principal y el de renderizado solo se comunican por los canales de la lista blanca que expone `preload.js`; mantén `contextIsolation` activado.
- Los comentarios y los textos de la interfaz se escriben en chino (en esta traducción al español, en español), y los identificadores en inglés.

## Convenciones de pruebas

- Si no se dispone de un APK real, las pruebas omiten automáticamente la parte de análisis de APK; para cubrirla, define la variable de entorno apuntando a cualquier APK:

```powershell
$env:APKSTART_TEST_APK="C:\path\to\any.apk"; npm test
```

- No accedas a Internet desde las pruebas. Para pruebas que necesiten comportamiento de red, levanta un servicio `http` local (consulta `test/engine-test.js`).

## Mensajes de commit

Usa el estilo Conventional Commits, por ejemplo:

```
feat(engine): permitir importar discos qcow2 desde una ruta personalizada
fix(axml): corregir el desplazamiento base de la tabla de atributos
docs: añadir instrucciones para activar WHPX
```

## Aspectos legales y límites

- Este proyecto no distribuye ninguna imagen del sistema Android, binarios de QEMU ni componentes de Google; todo lo descarga el usuario en su equipo cuando hace falta.
- No subas al repositorio APK comerciales, herramientas de crackeo ni ningún contenido que infrinja derechos de autor de terceros.
