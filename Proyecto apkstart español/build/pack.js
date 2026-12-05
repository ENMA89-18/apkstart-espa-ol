'use strict';
/**
 * Empaquetado de la versión portátil: genera dist/ApkStart-win64-portable/
 *   ApkStart.exe (es electron.exe renombrado) + resources/app (el código fuente de esta aplicación)
 * No necesita instalador, se descomprime y se usa; cuando más adelante se enlace electron-builder para generar el instalador, se podrá reutilizar la misma estructura de carpetas.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
// Permite indicar la carpeta de salida (para cuando la carpeta destino está ocupada por una instancia en ejecución: se construye primero en otro sitio y luego se reemplaza)
let OUT = process.env.APKSTART_PACK_OUT
  ? path.resolve(process.env.APKSTART_PACK_OUT)
  : path.join(ROOT, 'dist', 'ApkStart-win64-portable');
const ELECTRON_DIST = path.join(ROOT, 'node_modules', 'electron', 'dist');

function copy(src, dest) {
  fs.cpSync(src, dest, { recursive: true });
}

console.log('Empaquetando la versión portátil →', OUT);
// Si el destino ya existe no se borra todo el árbol: en algunos entornos se bloquean los borrados masivos, y si falla a mitad del empaquetado se perdería
// la última versión utilizable. En su lugar primero se renombra la carpeta antigua para conservarla y luego se construye de cero; si está en uso se cambia de carpeta automáticamente.
if (fs.existsSync(OUT)) {
  try {
    const backup = `${OUT}.prev-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.renameSync(OUT, backup);
    console.log('Versión anterior conservada →', backup);
  } catch (_) {
    // Algunos entornos (antivirus / índice de búsqueda / Explorador) mantienen durante mucho tiempo identificadores sobre la carpeta,
    // y renombrar la carpeta entera da seguro EBUSY; entonces se pasa a una carpeta con número de versión, con un producto igualmente utilizable y sin repetir nombre.
    OUT = path.join(ROOT, 'dist', `ApkStart-v${require(path.join(ROOT, 'package.json')).version}-win64-portable`);
    console.log('La carpeta antigua está en uso, se cambia la salida a →', OUT);
  }
}
fs.mkdirSync(path.join(OUT, 'resources', 'app'), { recursive: true });

// 1. Entorno de ejecución de Electron
console.log('Copiando el entorno de Electron…');
copy(ELECTRON_DIST, OUT);
fs.rmSync(path.join(OUT, 'resources', 'default_app.asar'), { force: true });

// 1.1 Adelgazamiento de los paquetes de idiomas: Electron trae 55 idiomas, en total 41 MB, y nosotros solo usamos la interfaz en chino.
//     Solo se conservan zh-CN / zh-TW / en-US y se borran los demás (-39 MB, el paquete entero un 15 % más pequeño).
const KEEP_LOCALES = new Set(['zh-CN.pak', 'zh-TW.pak', 'en-US.pak']);
let localeSaved = 0;
try {
  const locDir = path.join(OUT, 'locales');
  for (const f of fs.readdirSync(locDir)) {
    if (KEEP_LOCALES.has(f)) continue;
    localeSaved += (() => { try { return fs.statSync(path.join(locDir, f)).size; } catch (_) { return 0; } })();
    fs.rmSync(path.join(locDir, f), { force: true });
  }
} catch (_) { /* si no hay carpeta locales tampoco afecta */ }

// 1.2 Archivos que nadie abrirá: registro de cambios, símbolos de depuración, algunos pak inútiles (de 0,1~9 MB cada uno)
for (const rel of ['LICENSES.chromium.html.bak', 'vk_swiftshader_icd.json.bak']) {
  fs.rmSync(path.join(OUT, rel), { force: true });
}

// 1.3 Bibliotecas de ejecución que se pueden omitir:
//     d3dcompiler_47.dll se encarga de compilar el HLSL de ANGLE a instrucciones de GPU, pero desde Windows 8.1
//     System32 trae por sí mismo una DLL del mismo nombre, y si LoadLibrary no encuentra la del paquete usará con naturalidad la del sistema.
//     En la práctica, tras borrarla el renderizado de la interfaz/iconos/fuentes es totalmente normal (la comparación de capturas --smoke no muestra diferencias). Reduce 2,1 MB.
//     Ojo: vk_swiftshader.dll / vulkan-1.dll no se pueden borrar — cuando el controlador de GPU no está disponible, Chromium
//     los usa como respaldo por software, y si se borran sale pantalla en blanco.
let pruneSaved = 0;
for (const rel of ['d3dcompiler_47.dll']) {
  const p = path.join(OUT, rel);
  try {
    pruneSaved += fs.statSync(p).size;
    fs.rmSync(p, { force: true });
  } catch (_) { /* no existía de todos modos */ }
}

// 2. El propio programa
console.log('Copiando la aplicación…');
const appDir = path.join(OUT, 'resources', 'app');
for (const item of ['package.json', 'src', 'LICENSE']) {
  const src = path.join(ROOT, item);
  if (fs.existsSync(src)) copy(src, path.join(appDir, item));
}

// 3. Carpetas opcionales
// Bajo engine/ solo se distribuyen con el paquete los contenidos de tipo documentación; los componentes grandes del entorno (emulator, system-images,
// platform-tools, avd) los descarga automáticamente la aplicación de la fuente oficial en el primer inicio, y no entran en el instalador.
// tools/ son scripts de autocomprobación del tiempo de desarrollo (prueba real de la ventana negra, medición de velocidad), que el usuario no necesita, y ya no se distribuyen con el paquete.
const ENGINE_SKIP = new Set(['emulator', 'system-images', 'platform-tools', 'avd', 'aehd', '_dl', 'qemu']);
for (const opt of ['engine']) {
  const src = path.join(ROOT, opt);
  if (!fs.existsSync(src)) continue;
  const dest = path.join(appDir, opt);
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (opt === 'engine' && ENGINE_SKIP.has(entry.name)) continue;
    fs.cpSync(path.join(src, entry.name), path.join(dest, entry.name), { recursive: true });
  }
}

// 4. Renombrar el programa principal
fs.renameSync(path.join(OUT, 'electron.exe'), path.join(OUT, 'ApkStart.exe'));

// 5. Información de versión
const pkg = require(path.join(ROOT, 'package.json'));
fs.writeFileSync(path.join(OUT, 'VERSION.txt'), `ApkStart ${pkg.version}\nFecha de compilación: ${new Date().toLocaleString('zh-CN')}\n`);

// 6. Informe de tamaño: se imprime en cada empaquetado, para evitar que más adelante engorde en silencio otra vez
function dirSize(dir) {
  let n = 0;
  try {
    for (const it of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, it.name);
      n += it.isDirectory() ? dirSize(p) : fs.statSync(p).size;
    }
  } catch (_) { /* ignore */ }
  return n;
}
const totalMB = dirSize(OUT) / 1048576;
console.log(
  `Terminado. Paquete entero ${totalMB.toFixed(0)} MB (los paquetes de idiomas ahorraron ${(localeSaved / 1048576).toFixed(0)} MB, `
  + `las bibliotecas de ejecución redundantes ahorraron ${(pruneSaved / 1048576).toFixed(1)} MB).`,
);
console.log('Comprimir: node build/zip.js dist/ApkStart-win64-portable <salida.zip>');
console.log(`Ejecuta ${path.join(OUT, 'ApkStart.exe')} y ya se puede usar.`);
