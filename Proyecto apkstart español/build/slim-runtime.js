'use strict';
/**
 * Adelgazamiento del entorno: borra del emulador los archivos que «nuestra forma de arrancar nunca cargará».
 *
 * El criterio son los parámetros de inicio fijos de emulator.js:
 *   - Solo se incluye la imagen x86_64 (API30 AOSP)  → qemu-system-aarch64.exe no se usa
 *   - -gpu software (renderizado por software swiftshader) → los backends vulkan / gles_angle no se usan
 *   - La interfaz solo conserva la barra de título de 38 px → los paquetes de idiomas de la interfaz propia del emulador y el panel WebEngine no se usan
 *
 * Los netsimd / netsim / nimble_bridge relacionados con la red se conservan siempre:
 * se encargan de la vía de datos de wifi / bluetooth, y sin ellos las aplicaciones no tendrían Internet, que es el mínimo para «que funcione».
 *
 * Uso:
 *   node build/slim-runtime.js build/runtime          # nivel seguro (por defecto)
 *   node build/slim-runtime.js build/runtime --aggressive   # borra además QtWebEngine (-169 MB)
 *   node build/slim-runtime.js build/runtime --dry-run
 */
const fs = require('fs');
const path = require('path');

/**
 * Nivel seguro: borra lo que de verdad no se cargará (unos -190 MB).
 * Límites confirmados con reversiones puntuales en la práctica (importante, no añadir a la ligera):
 *   - Qt6WebEngineCoreAndroidEmu.dll es una dependencia dura de emulator.exe (importación estática), y si se borra no arranca → se conserva
 *   - lib64/gles_angle aporta vk_swiftshader, del que depende el renderizado por software swiftshader → se conserva
 *   - Borrar lib64/vulkan solo hace volver al renderizado por software (comprobado que arranca + renderiza con normalidad), pero conservarlo tampoco pesa mucho → se borra y ahorra 103 MB
 */
const SAFE = [
  ['emulator/qemu/windows-x86_64/qemu-system-aarch64.exe', 'binario QEMU de arm64 (solo se distribuye la imagen x86_64)'],
  // Ojo: no se puede borrar entera la carpeta emulator/lib64/vulkan — vulkan-1.dll es el cargador de -gpu host,
  // y si se borra, host fallará directamente y solo quedará el renderizado por software (en la práctica debe conservarse en la AMD 780M). Solo se borran las piezas grandes:
  ['emulator/lib64/vulkan/layers', 'Capas de validación de Vulkan (no se usan con el renderizado host, -20 MB)'],
  ['emulator/lib64/vulkan/glslangValidator.exe', 'Herramienta de validación de shaders (no se usa en ejecución, -7 MB)'],
  ['emulator/lib64/vulkan/libvulkan_lvp.dll', 'Respaldo de Vulkan por software lavapipe (no se usa si hay controlador de tarjeta gráfica del sistema, -53 MB)'],
  ['emulator/lib64/vulkan/lvp_icd.json', 'Descripción ICD de lavapipe (-1 KB)'],
  ['emulator/lib64/vulkan/vk_swiftshader.dll', 'SwiftShader Vulkan (la carpeta gles_angle tiene una copia idéntica, -23 MB)'],
  ['emulator/lib64/qt/translations', 'Paquetes de idiomas de la interfaz del emulador (solo queda la barra de título de 38 px)'],
  // Ojo: no se puede borrar emulator-check.exe — emulator -accel-check lo usa para detectar AEHD/WHPX,
  // y si falta se juzgará "sin aceleración por hardware" y se retrocederá a la emulación por software TCG (en la práctica el arranque pasó de 42 s a más de 10 minutos).
  ['emulator/qsn.exe', 'Asistente de notificación de instantáneas de QEMU (emulator.exe no hace ninguna referencia, comprobado con strings, -34 MB)'],
  ['emulator/resources/Toren1BD_Main.png', 'Textura de entorno panorámico VR (Hongguo no la usa, -3,7 MB)'],
  ['emulator/resources/Toren1BD_Decor.png', 'Textura decorativa panorámica VR (-3,5 MB)'],
  ['emulator/resources/Toren1BD.obj', 'Modelo 3D panorámico VR (-3,5 MB)'],
  ['emulator/resources/macroPreviews', 'Imágenes de vista previa de macros (-2,7 MB)'],
  ['emulator/resources/default360.mp4', 'Vídeo panorámico 360° por defecto (-2,4 MB)'],
];

/** El nivel agresivo por ahora está vacío: WebEngine es una dependencia dura y gles_angle una dependencia del renderizado por software, y no nos atrevemos a borrar ninguno */
const AGGRESSIVE = [];

function sizeOf(p) {
  let s = 0;
  try {
    const st = fs.statSync(p);
    if (!st.isDirectory()) return st.size;
    for (const e of fs.readdirSync(p, { withFileTypes: true })) s += sizeOf(path.join(p, e.name));
  } catch (_) { /* se ignora */ }
  return s;
}

function slim(root, { aggressive = false, dryRun = false, log = console.log } = {}) {
  if (!fs.existsSync(path.join(root, 'emulator', 'emulator.exe'))) {
    throw new Error(`${root} no es una carpeta de entorno (falta emulator/emulator.exe)`);
  }
  const list = aggressive ? SAFE.concat(AGGRESSIVE) : SAFE;
  let freed = 0;
  for (const [rel, why] of list) {
    const p = path.join(root, rel);
    if (!fs.existsSync(p)) continue;
    const n = sizeOf(p);
    if (!dryRun) {
      try {
        fs.rmSync(p, { recursive: true, force: true });
      } catch (e) {
        log(`  Omitido ${rel}: ${e.message}`);
        continue;
      }
    }
    freed += n;
    log(`  Borrado ${rel} (${(n / 1048576).toFixed(0)} MB) — ${why}`);
  }
  log(`${dryRun ? 'Liberable' : 'Liberado'} ${(freed / 1048576).toFixed(0)} MB`);
  return freed;
}

module.exports = { slim };

if (require.main === module) {
  const root = path.resolve(process.argv[2] || path.join(__dirname, 'runtime'));
  const aggressive = process.argv.includes('--aggressive');
  const dryRun = process.argv.includes('--dry-run');
  console.log(`Objetivo del adelgazamiento: ${root} (nivel ${aggressive ? 'agresivo' : 'seguro'})`);
  slim(root, { aggressive, dryRun });
}
