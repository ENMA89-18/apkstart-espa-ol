'use strict';
/**
 * Capas al estilo contenedor: imagen base de solo lectura + entorno recortado + capa temporal recuperable
 *
 * Analogía (igual que Docker):
 *   system-images/  = capa base de solo lectura (base layer), compartida por todas las aplicaciones y todas las sesiones, que nunca se copia
 *   avd/*.avd/      = capa fina escribible (thin layer: diferencial qcow2 + instantánea quickboot), que solo guarda los cambios
 *   _tmp/ snapshots = capa de trabajo (scratch layer) recuperable
 *
 * Este módulo solo hace «inventario» y «recuperación según una lista explícita»; por defecto es dryRun y no toca los archivos personales del usuario.
 */
const fs = require('fs');
const path = require('path');

function walk(dir, out = [], depth = 0) {
  if (depth > 6) return out;
  let items = [];
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const it of items) {
    const p = path.join(dir, it.name);
    if (it.isDirectory()) walk(p, out, depth + 1);
    else {
      try { out.push({ path: p, size: fs.statSync(p).size }); } catch (_) { /* ignore */ }
    }
  }
  return out;
}

function dirSize(dir) { return walk(dir).reduce((n, f) => n + f.size, 0); }
const exists = (p) => { try { return fs.existsSync(p); } catch (_) { return false; } };

/**
 * Hace el inventario de lo que ocupa el entorno y lista los elementos «que se pueden recuperar con seguridad».
 * @returns {{total:number, groups:Array, candidates:Array}}
 */
function analyze(root, { keepAvd = 'apkstart.avd', aggressive = false, keepSnapshots = false } = {}) {
  const groups = [];
  const candidates = [];
  if (!exists(root)) return { total: 0, groups, candidates };

  const groupOf = (name, dir) => {
    const size = dirSize(dir);
    groups.push({ name, size });
    return size;
  };
  const add = (p, size, reason, kind = 'file') => candidates.push({ path: p, size, reason, kind });

  groupOf('motor emulator', path.join(root, 'emulator'));
  groupOf('Imagen del sistema (capa base de solo lectura)', path.join(root, 'system-images'));
  groupOf('Capa escribible del AVD / instantáneas', path.join(root, 'avd'));
  groupOf('platform-tools', path.join(root, 'platform-tools'));

  // 1) QEMU solo necesita un destino, x86_64; los binarios de las otras 7 arquitecturas del paquete son puro desperdicio
  const qemuDir = path.join(root, 'emulator', 'qemu', 'windows-x86_64');
  if (exists(qemuDir)) {
    for (const f of walk(qemuDir)) {
      if (/qemu-system-(aarch64|armel|i386)/i.test(path.basename(f.path))) {
        add(f.path, f.size, 'Destino de QEMU que no es x86_64; el entorno no lo usa');
      }
    }
  }

  // 2) Textos de licencia / carpetas redundantes dentro del paquete de la imagen
  for (const f of walk(path.join(root, 'system-images'))) {
    if (/^(NOTICE\.txt|source\.properties)$/i.test(path.basename(f.path)) && f.size > 1024 * 1024) {
      add(f.path, f.size, 'Archivo de documentación de gran tamaño dentro del paquete de imagen');
    }
  }

  // 3) Se conserva una sola imagen del sistema: cuando la imagen API 34 Play está en su sitio, todas las imágenes antiguas de API 30 quedan obsoletas
  const play34 = path.join(root, 'system-images', 'android-34', 'google_apis_playstore', 'x86_64', 'system.img');
  if (exists(play34)) {
    const legacy = path.join(root, 'system-images', 'android-30');
    if (exists(legacy)) add(legacy, dirSize(legacy), 'Imagen antigua de API 30 (con una capa de traducción ARM obsoleta)', 'dir');
  }
  const stray = path.join(root, 'x86_64');
  if (exists(stray)) add(stray, dirSize(stray), 'Carpeta de imagen duplicada generada por una extracción errónea', 'dir');

  // 4) AVD inactivos: el producto solo usa apkstart; los apkstart-arm / -houdini y similares que quedaron del periodo de pruebas se pueden limpiar
  const avdHome = path.join(root, 'avd');
  if (exists(avdHome)) {
    for (const e of fs.readdirSync(avdHome, { withFileTypes: true })) {
      if (!e.isDirectory() || !e.name.endsWith('.avd') || e.name === keepAvd) continue;
      add(path.join(avdHome, e.name), dirSize(path.join(avdHome, e.name)),
        'AVD inactivo (incluye una imagen antigua de datos de usuario de 8-16 GB)', 'dir');
    }
    // 5) Archivos de bloqueo: si quedan, provocan «AVD is already running»
    for (const f of walk(avdHome)) {
      if (/\.lock$/i.test(f.path)) add(f.path, f.size, 'Archivo de bloqueo residual de una salida anómala anterior');
    }
    // 6) Instantánea de inicio rápido: ram.img ≈ la memoria asignada a la máquina virtual, y debe descartarse si está dañada o cambia la configuración
    const activeAvd = path.join(avdHome, keepAvd);
    if (exists(activeAvd) && !keepSnapshots) {
      for (const e of fs.readdirSync(activeAvd, { withFileTypes: true })) {
        // La instantánea normal + las instantáneas antiguas que quedaron renombradas cuando falló el borrado, se pueden recuperar
        if (!e.isDirectory() || !/^snapshots(\.stale-\d+)?$/.test(e.name)) continue;
        const p = path.join(activeAvd, e.name);
        add(p, dirSize(p), 'Instantánea antigua de quickboot (se recreará automáticamente tras cambiar la configuración)', 'dir');
      }
    }
  }

  // 7) Caché de descargas / ISO que dejó QEMU
  for (const d of ['_tmp', 'images']) {
    const p = path.join(root, d);
    if (exists(p)) {
      const size = dirSize(p);
      if (size > 0) add(p, size, d === '_tmp' ? 'Archivos temporales de descarga' : 'Archivos antiguos residuales de QEMU/ISO', 'dir');
    }
  }

  // 8) Recorte agresivo: solo se activa al construir el paquete de distribución.
  // Ojo: Qt6WebEngineCoreAndroidEmu.dll es una dependencia de carga de qemu-system-x86_64.exe,
  // y en las pruebas, si se borra directamente no arranca, así que nunca debe entrar en la lista; qsn/netsim también pueden ser invocados bajo demanda por las funciones de instantánea y red, y se conservan por prudencia.
  if (aggressive) {
    const extras = [
      ['emulator/crashreport.exe', 'Herramienta de informe de fallos (no se necesita en ejecución sin interfaz)'],
    ];
    for (const [rel, reason] of extras) {
      const p = path.join(root, rel);
      if (exists(p)) add(p, fs.statSync(p).size, reason);
    }
  }

  const total = groups.reduce((n, g) => n + g.size, 0);
  return { total, groups, candidates };
}

/**
 * Recuperación. Hay que pasar explícitamente apply:true; quien llama (la interfaz/el script de compilación) se encarga de mostrar primero la lista y obtener la confirmación.
 * Restricción de seguridad: todo destino debe estar dentro de root, y no se permite borrar el propio root.
 */
function prune(root, { apply = false, keepAvd, aggressive = false, keepSnapshots = false, onRemove = () => {} } = {}) {
  const report = analyze(root, { keepAvd, aggressive, keepSnapshots });
  const rootAbs = path.resolve(root);
  const removed = [];
  let saved = 0;
  for (const c of report.candidates) {
    const p = path.resolve(c.path);
    if (p === rootAbs || !p.startsWith(rootAbs + path.sep)) continue;
    if (!exists(p)) continue;
    if (apply) {
      try {
        fs.rmSync(p, c.kind === 'dir' ? { recursive: true, force: true } : { force: true });
        removed.push(c);
        saved += c.size;
        onRemove(c);
      } catch (_) { /* los archivos en uso se omiten y se limpian la próxima vez */ }
    }
  }
  return { ...report, apply, removed, saved, after: apply ? report.total - saved : report.total };
}

/** Un breve resumen para la página de ajustes */
function summary(root) {
  const a = analyze(root);
  const mb = (n) => (n >= 1048576 * 1024
    ? `${(n / 1073741824).toFixed(2)} GB`
    : `${(n / 1048576).toFixed(0)} MB`);
  // Además de la carpeta del entorno, lo que más le importa al usuario es «cuánto disco ocupa esto en total»:
  // el AVD (datos de aplicaciones + instantáneas), la caché de APK, los iconos y los registros se cuentan todos.
  const store = require('./store');
  const extra = [
    { key: 'avd', label: 'Datos de Android (aplicaciones + instantáneas)', path: path.join(store.DATA_DIR, 'avd') },
    { key: 'apk', label: 'Caché de instaladores APK', path: store.APK_DIR },
    { key: 'icons', label: 'Caché de iconos de escritorio', path: store.ICON_DIR },
    { key: 'logs', label: 'Registros', path: path.join(store.DATA_DIR, 'logs') },
  ].map((g) => ({ ...g, size: dirSize(g.path) })).filter((g) => g.size > 0);

  const extraTotal = extra.reduce((n, g) => n + g.size, 0);
  const totalAll = a.total + extraTotal;
  return {
    total: totalAll,
    totalText: mb(totalAll),
    runtimeText: mb(a.total),
    groups: [
      { key: 'runtime', label: 'Entorno (motor + imagen del sistema)', size: a.total, text: mb(a.total) },
      ...extra.map((g) => ({ ...g, text: mb(g.size) })),
    ],
    reclaimable: a.candidates.reduce((n, c) => n + c.size, 0),
    reclaimableText: mb(a.candidates.reduce((n, c) => n + c.size, 0)),
    count: a.candidates.length,
  };
}

module.exports = { analyze, prune, summary, walk, dirSize };
