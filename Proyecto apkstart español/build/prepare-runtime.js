'use strict';
/**
 * Prepara engine/ como un entorno «distribuible con el paquete»: build/runtime/
 *
 * El paso clave es la compresión de system.img. El system.img de AOSP es una imagen dispersa de 3,1 GB,
 * de la cual la gran mayoría son ceros, y tras gzip queda en solo ~580 MB. El tamaño de la versión de un solo archivo está casi entero ahí.
 * Sumando emulator (unos 340 MB tras adelgazarlo) + Electron + platform-tools, el paquete completo queda en ~1,0~1,1 GB.
 * Sin comprimir, la versión de distribución pasaría de 1,4 GB.
 * A cambio, el primer inicio tarda 1~2 minutos en expandirla en la carpeta del usuario (solo una vez);
 * la lógica de expansión está en materializeImages() de src/core/provision.js.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'engine');
const OUT = path.join(ROOT, 'build', 'runtime');
const MARK = path.join(OUT, '.prepared');
// Plantilla inicial de /data preinstalada (ext4 ya formateado, comprimido con xz). Véase el comentario junto a userdata.img más abajo.
const SEED_USERDATA = path.join(__dirname, 'seed', 'userdata.img.gz');

function sizeOf(p) {
  try { return fs.statSync(p).size; } catch (_) { return 0; }
}

async function gzipFile(src, dest) {
  await pipeline(
    fs.createReadStream(src),
    zlib.createGzip({ level: 6 }),
    fs.createWriteStream(dest),
  );
}

/** Las imágenes grandes usan XZ (LZMA2): ahorra otro ~25 % respecto a gzip -6 (system.img 1,5 GB→~1,1 GB).
 *  Por defecto en el nivel extremo 9e; el CI de dos núcleos puede usar XZ_PRESET=6 para reducir el tiempo a 1/3 (tamaño +3 %).
 *
 *  Notas de implementación (trampas ya pisadas):
 *   - Se usa el lzma de python (monohilo, estable). El createCompressStream de @napi-rs/lzma en algunos
 *     entornos se cuelga con 0 bytes (en la práctica 18 minutos colgado sin salida), y solo sirve como último respaldo y con tiempo límite.
 *   - [La verdadera causa de que el CI se colgara 3 horas] el archivo de origen debe canalizarse (pipe) al stdin del proceso hijo y cerrarse al terminar de leer.
 *     En el lado de python está `shutil.copyfileobj(sys.stdin.buffer, z)`, y si no recibe EOF espera entrada para siempre,
 *     sin escribir un solo byte en stdout y sin que el proceso termine nunca. Entonces solo se había conectado p.stdout, y en local, como ya había un .xz,
 *     se esquivó por «omitir la recompresión repetida», pero en un directorio nuevo del CI se cae seguro.
 *   - Además un perro guardián: si el compresor sufre otro imprevisto se mata y se recurre a gzip, y la cadena de empaquetado nunca se cuelga indefinidamente.
 *   - Si no se encuentra python / falla la compresión → gzip -9 (tamaño algo mayor pero nunca se cuelga),
 *     y materializeImages en ejecución elige el descompresor por la extensión, reconociendo ambos productos.
 */
function findPython() {
  const { spawnSync } = require('child_process');
  for (const cmd of ['python', 'python3', 'py']) {
    try {
      const r = spawnSync(cmd, ['-c', 'import lzma;print("ok")'], {
        encoding: 'utf8', windowsHide: true, timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (r.status === 0 && /ok/.test(String(r.stdout))) return cmd;
    } catch (_) { /* se prueba con el siguiente */ }
  }
  return null;
}

async function xzFile(src, dest) {
  const preset = Math.max(0, Math.min(9, Number(process.env.XZ_PRESET || 9)));
  const extreme = preset >= 9 && process.env.XZ_NO_EXTREME !== '1';
  const pyPreset = extreme ? '9|lzma.PRESET_EXTREME' : String(preset);
  const dictSize = preset >= 9 ? (1 << 27) : preset >= 6 ? (1 << 26) : (1 << 23);
  // Por defecto 2 horas (3 GB / 2 núcleos / preset 6, en la práctica ~40 min); al agotarse se mata y se recurre a gzip.
  const timeoutMs = Math.max(5000, Number(process.env.XZ_TIMEOUT_MS || 2 * 60 * 60 * 1000));
  const py = findPython();
  if (py) {
    const { spawn } = require('child_process');
    const p = spawn(py, ['-c', [
      'import lzma,sys,shutil',
      `flt=[{"id":lzma.FILTER_LZMA2,"preset":${pyPreset},"dict_size":${dictSize}}]`,
      'z=lzma.LZMAFile(sys.stdout.buffer,mode="wb",format=lzma.FORMAT_XZ,filters=flt)',
      'shutil.copyfileobj(sys.stdin.buffer,z); z.close()',
    ].join(';')], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });

    // Primero se engancha el listener, para evitar que el proceso hijo termine antes de que hagamos await y se pierda el evento close.
    const exited = new Promise((resolve) => {
      p.on('close', resolve);
      p.on('error', () => resolve(-1));
    });
    const watchdog = setTimeout(() => {
      console.log(`  (la compresión xz superó ${Math.round(timeoutMs / 60000)} minutos, se termina y se usa gzip -9)`);
      try { p.kill(); } catch (_) { /* ya había terminado */ }
    }, timeoutMs);

    let ok = false;
    try {
      // Clave: stdin es la entrada del compresor. Cuando pipeline termina de leer src hace end(p.stdin),
      // y solo cuando python recibe EOF vuelca el último bloque XZ y sale con normalidad.
      const streams = [
        pipeline(fs.createReadStream(src), p.stdin),
        pipeline(p.stdout, fs.createWriteStream(dest)),
      ];
      // Si falla cualquiera de las dos vías (EPIPE / fallo de escritura) se termina el proceso hijo al instante, sin esperar al perro guardián.
      streams.forEach((s) => s.catch(() => { try { p.kill(); } catch (_) { /* noop */ } }));
      const settled = await Promise.allSettled(streams);
      const code = await exited;
      ok = code === 0 && settled.every((r) => r.status === 'fulfilled') && sizeOf(dest) > 0;
    } catch (_) {
      ok = false;
    } finally {
      clearTimeout(watchdog);
    }
    if (ok) return;
    // Dejar medio .xz contaminaría el producto, y hay que borrarlo antes de pasar al respaldo.
    try { fs.rmSync(dest, { force: true }); } catch (_) { /* ignore */ }
    console.log(`  (${py} falló al comprimir, se usa gzip -9)`);
  } else {
    console.log('  (no se encontró python, se usa gzip -9 (tamaño algo mayor pero fiable))');
  }
  // Respaldo: gzip -9 (no es xz; materializeImages en ejecución elige el descompresor por la extensión)
  await pipeline(
    fs.createReadStream(src),
    zlib.createGzip({ level: 9 }),
    fs.createWriteStream(dest.replace(/\.xz$/i, '.gz')),
  );
}

async function main() {
  const force = process.argv.includes('--force');
  if (fs.existsSync(MARK) && !force) {
    console.log('build/runtime ya está actualizado (añade --force para reconstruir)');
    return;
  }
  if (!fs.existsSync(SRC)) {
    console.error('Falta la carpeta engine/, no se puede preparar el entorno');
    process.exit(1);
  }
  fs.mkdirSync(OUT, { recursive: true });

  // 1. Se copian directamente emulator / platform-tools (sin productos históricos)
  for (const dir of ['emulator', 'platform-tools']) {
    const s = path.join(SRC, dir);
    if (!fs.existsSync(s)) continue;
    console.log(`Copiando ${dir}…`);
    fs.cpSync(s, path.join(OUT, dir), { recursive: true });
  }

  // 1.5 Adelgazamiento: se borran los archivos que con los parámetros de inicio fijos nunca se cargarán (unos -400 MB)
  if (!process.argv.includes('--no-slim')) {
    console.log('Adelgazando el entorno…');
    const { slim } = require('./slim-runtime');
    slim(OUT, { aggressive: !process.argv.includes('--safe-slim') });
  }

  // 2. Imagen del sistema: las imágenes grandes se comprimen en .xz (materializeImages en ejecución las descomprime en streaming) y el resto se incluye tal cual
  const imgRoot = path.join(SRC, 'system-images');
  let compressed = 0;
  if (fs.existsSync(imgRoot)) {
    for (const api of fs.readdirSync(imgRoot)) {
      for (const tag of fs.readdirSync(path.join(imgRoot, api))) {
        for (const abi of fs.readdirSync(path.join(imgRoot, api, tag))) {
          const from = path.join(imgRoot, api, tag, abi);
          const to = path.join(OUT, 'system-images', api, tag, abi);
          fs.mkdirSync(to, { recursive: true });
          for (const f of fs.readdirSync(from)) {
            const src = path.join(from, f);
            if (!fs.statSync(src).isFile()) continue;
            // NOTICE.txt es el texto de licencia de GMS (~20 MB), que no hace falta para ejecutar
            if (/^NOTICE\.txt$/i.test(f)) continue;
            // userdata.img usa la plantilla ext4 preinstalada del repositorio (seed):
            // la de la sys-img oficial es de 1 MB todo ceros, y cuando emulator amplía, e2fsck da seguro code=8,
            // la partición se queda en 1 MB → el guest da invalid magic → /data de solo lectura → una instalación nueva no arranca nunca.
            // La plantilla solo se genera una vez en tiempo de compilación (mke2fs) y después viaja con el código, de modo que el CI no necesita cadena de herramientas adicional.
            if (/^userdata\.img$/i.test(f) && fs.existsSync(SEED_USERDATA)) {
              fs.copyFileSync(SEED_USERDATA, path.join(to, 'userdata.img.gz'));
              console.log('userdata.img usa la plantilla ext4 preinstalada (build/seed)');
              compressed += 1;
              continue;
            }
            if (/^(system|vendor|cache|userdata)\.img$/i.test(f) && sizeOf(src) > 32 * 1024 * 1024) {
              // Las imágenes grandes se comprimen una copia y la original no entra en el paquete; si ya existe un producto comprimido (de tamaño razonable) se omite la recompresión repetida
              const xz = path.join(to, `${f}.xz`);
              const gz = path.join(to, `${f}.gz`);
              // El producto de la ruta de respaldo gzip es .gz, y también hay que reconocerlo; si no, cada reconstrucción volvería a comprimir 3 GB.
              // El umbral se pone en >1 MB y no en relación de compresión: vendor.img.gz es de solo ~21 MB y userdata.img es casi todo ceros,
              // y con un umbral grande fijo o con la «relación de compresión» se juzgarían inválidos estos productos legítimos y se recomprimirían.
              const existing = [xz, gz].find((p) => sizeOf(p) > 1024 * 1024);
              if (existing) {
                console.log(`Omitido ${f} (ya existe ${path.extname(existing)} ${(sizeOf(existing) / 1048576).toFixed(1)} MB)`);
                compressed += 1;
                continue;
              }
              console.log(`Comprimiendo ${f} (${(sizeOf(src) / 1073741824).toFixed(2)} GB) → XZ 9e (más lento, una sola vez)…`);
              // eslint-disable-next-line no-await-in-loop
              await xzFile(src, xz);
              compressed += 1;
            } else {
              fs.copyFileSync(src, path.join(to, f));
            }
          }
        }
      }
    }
  }

  fs.writeFileSync(MARK, new Date().toISOString());
  const gzCount = compressed;
  let total = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else total += sizeOf(p);
    }
  };
  walk(OUT);
  console.log(`Terminado: build/runtime (${(total / 1073741824).toFixed(2)} GB, se comprimieron ${gzCount} imágenes grandes)`);
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
// Para que las pruebas de regresión lo llamen directamente (no dispara el flujo de preparación del paquete completo de main)
module.exports = { xzFile, gzipFile, findPython };
