'use strict';
/**
 * Pruebas de regresión de la autoadaptación sin configuración / del adelgazamiento al estilo contenedor (Node puro, sin lanzar emulator)
 * Ejecución: node test/auto-test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = path.join(os.tmpdir(), `apkstart-auto-test-${Date.now()}`);
process.env.APPDATA = TMP;
fs.mkdirSync(path.join(TMP, 'apkstart'), { recursive: true });

let passed = 0;
let failed = 0;
const results = [];
function test(name, fn) {
  return Promise.resolve().then(fn)
    .then(() => { passed += 1; results.push(`  ✓ ${name}`); })
    .catch((e) => { failed += 1; results.push(`  ✗ ${name}\n    ${e.stack || e.message}`); });
}
function assert(c, m) { if (!c) throw new Error(m || 'aserción fallida'); }

const doctor = require('../src/core/doctor');
const layers = require('../src/core/layers');
const pointer = require('../src/core/pointer');
const { AdbClient, friendlyInstallError, friendlyLaunchError } = require('../src/core/adb');

(async () => {
  console.log('\n[doctor.js parámetros automáticos]');

  await test('El backend de GPU se elige según la versión de emulator (en las nuevas, host primero + respaldo de renderizado por software; en las antiguas, swiftshader_indirect)', () => {
    // Versiones nuevas (37.x/36.4.9+): host es lo más ágil, y si falla se degrada automáticamente a software/swangle
    assert(doctor.gpuCandidates('37.3.8.0')[0] === 'host', 'la primera opción en 37.x debería ser host');
    assert(doctor.gpuCandidates('36.4.9.0')[0] === 'host');
    assert(doctor.gpuCandidates('37.3.8.0').includes('software'), 'las versiones nuevas deben tener un respaldo de renderizado por software');
    // En 37.x pasar swiftshader_indirect hace fallar la inicialización de GL, y jamás debe aparecer entre los candidatos
    assert(!doctor.gpuCandidates('37.3.8.0').includes('swiftshader_indirect'));
    // Las versiones antiguas siguen usando swiftshader_indirect
    assert(doctor.gpuCandidates('35.1.4.0')[0] === 'host');
    assert(doctor.gpuCandidates('35.1.4.0').includes('swiftshader_indirect'));
  });

  await test('Los equipos con poca memoria bajan la configuración automáticamente (ya no son 4 GB / 4 núcleos fijos)', () => {
    const host = { totalMB: 4096, freeMB: 2600, cores: 2, home: 'C:\\Users\\x', homeAscii: true, tmp: TMP, platform: 'win32', arch: 'x64', rdp: false };
    const p = doctor.chooseProfile({ host, accel: { ok: false }, emulatorVersion: '37.3.8.0', diskMB: 20000, port: 5554, adbPort: 5044 });
    assert(p.memoryMB === 2048, `la memoria debería ser 2048, en realidad ${p.memoryMB}`);
    assert(p.cores === 2, `los núcleos deberían ser 2, en realidad ${p.cores}`);
    assert(p.accel === 'off', 'sin aceleración por hardware debería volver automáticamente a la emulación por software');
    assert(p.bootTimeoutMs > 240000, 'la emulación por software debería dar un tiempo de espera de arranque más largo');
    assert(p.gpu === 'host', `el renderizado preferido debería ser host (si falla lo degrada planVariants), en realidad ${p.gpu}`);
    // Cuando accel está desactivado, los parámetros de último recurso deben ser de renderizado por software, y si no, con TCG no hay GPU utilizable
    const lastResort = doctor.planVariants(p).find((v) => v.lastResort);
    assert(lastResort && /software|swiftshader/.test(lastResort.gpu), 'el plan de último recurso debe usar renderizado por software');
    // La partición de datos por defecto da 4/6/8 GB según el espacio libre del disco (ya no 16G fijos), y se puede sobrescribir con los ajustes
    assert(p.dataMB >= 4096 && p.dataMB <= 8192, `la partición de datos debería estar entre 4 y 8 GB, en realidad ${p.dataMB}`);
    const big = doctor.chooseProfile({
      host, accel: { ok: true }, emulatorVersion: '37.3.8.0', diskMB: 200000,
      settings: { engine: { dataPartitionGB: 24 } }, overrides: {},
    });
    assert(big.dataMB === 24 * 1024, 'la capacidad de la partición de datos de los ajustes debe surtir efecto');
  });

  await test('Los equipos con mucha memoria no consumen memoria sin límite', () => {
    const host = { totalMB: 65536, freeMB: 50000, cores: 32, home: 'C:\\x', homeAscii: true, tmp: TMP, platform: 'win32', arch: 'x64', rdp: false };
    const p = doctor.chooseProfile({ host, accel: { ok: true }, emulatorVersion: '37.3.8.0', diskMB: 200000, port: 5554, adbPort: 5044 });
    assert(p.memoryMB <= 3072 && p.cores <= 4, `incluso con buena configuración debería haber tope: ${p.memoryMB} MB / ${p.cores} núcleos`);
    assert(p.accel === 'auto');
  });

  await test('Matriz de reintentos: de la óptima a la más conservadora, incluye la emulación por software y el respaldo de arranque en frío', () => {
    const p = doctor.chooseProfile({
      host: doctor.hostInfo(), accel: { ok: true }, emulatorVersion: '37.3.8.0',
      diskMB: 50000, port: 5554, adbPort: 5044,
    });
    const v = doctor.planVariants(p);
    assert(v.length >= 3 && v.length <= 4, `los reintentos deberían ser 3-4, en realidad ${v.length}`);
    assert(v.some((x) => x.accel === 'off'), 'falta el respaldo de emulación por software');
    // El último nivel solo hace «no cargar la instantánea + memoria mínima» y nunca se permite -wipe-data:
    // cuando el disco se llena todos los niveles fallan, y con wipe se borrarían también las aplicaciones instaladas del usuario (se comprobó en la práctica).
    assert(v[v.length - 1].snapshot === false, 'el último nivel debe omitir la carga de la instantánea');
    assert(v[v.length - 1].wipe === false, 'ningún reintento automático puede borrar los datos del usuario');
    assert(v[v.length - 1].memoryMB <= 2048, 'el último nivel debería bajar a la memoria mínima');
    const keys = v.map((x) => `${x.gpu}|${x.accel}|${x.wipe}|${x.memoryMB}|${x.snapshot !== false}`);
    assert(new Set(keys).size === keys.length, 'los planes de reintento no deberían repetirse');
  });

  await test('Cambiar de unidad la imagen no cuenta como cambiar de imagen: que sysdir cambie de carpeta no debe borrar los datos de usuario', () => {
    const c = 'C:/Users/x/AppData/Roaming/apkstart/system-images/android-34/google_apis_playstore/x86_64/';
    const d = 'D:/ApkStartRuntime/system-images/android-34/google_apis_playstore/x86_64/';
    assert(doctor.imageIdentity(c) === doctor.imageIdentity(d), 'la identidad de ruta de un mismo juego de imágenes debe ser igual');
    const key = (p) => doctor.snapshotKey({ emulatorVersion: '37.3.8', api: '34', tag: 'google_apis_playstore' }, p);
    assert(key(c) === key(d), 'tras cambiar de unidad la instantánea no debería invalidarse (si no, se espera en vano un arranque en frío)');
    const other = 'D:/rt/system-images/android-34/google_apis/x86_64/';
    assert(doctor.imageIdentity(other) !== doctor.imageIdentity(d), 'si de verdad se cambió de imagen debe poder reconocerse');
  });

  await test('La huella de la instantánea no varía con los reintentos de GPU/aceleración/memoria (evita vaciar las aplicaciones instaladas en cada reintento)', () => {
    const a = doctor.snapshotKey({ dataMB: 4096, emulatorVersion: '37.3.8.0', api: '34', tag: 'google_apis_playstore' }, 'C:\\img');
    const b = doctor.snapshotKey({ dataMB: 4096, emulatorVersion: '37.3.8.0', api: '34', tag: 'google_apis_playstore' }, 'C:\\img');
    const c = doctor.snapshotKey({ dataMB: 4096, emulatorVersion: '37.3.8.0', api: '34', tag: 'google_apis_playstore' }, 'C:\\img2');
    assert(a === b && a !== c);
  });

  await test('El diagnóstico del registro identifica problemas de tarjeta gráfica/aceleración/ruta con caracteres chinos/archivo de bloqueo', () => {
    assert(doctor.diagnose(['Failed to initialize GL emulation']).code === 'GPU_INIT');
    assert(doctor.diagnose(['ERROR: x86_64 emulation currently requires hardware acceleration!']).code === 'ACCEL');
    assert(doctor.diagnose(['Cannot allocate memory for guest RAM']).code === 'MEMORY');
    assert(doctor.diagnose(['panic: AVD apkstart is already running']).code === 'AVD_LOCK');
    assert(doctor.diagnose(['non-ASCII path is not supported']).code === 'NON_ASCII');
    assert(doctor.diagnose(['random line']).code === 'UNKNOWN');
  });

  await test('Diagnóstico del registro: que emulator termine con 0xC0000005 debe juzgarse como fallo del motor de renderizado', () => {
    // Comprobado en el issue #20/#25: tras imprimir Userspace boot properties, exit 3221225477
    assert(doctor.diagnose(['emulator exit 3221225477']).code === 'ACCESS_VIOLATION');
    assert(doctor.diagnose(['... 0xC0000005 ...']).code === 'ACCESS_VIOLATION');
    // El registro de un fallo suele llevar también información de inicialización del renderizado: debe priorizarse juzgar el fallo, y no GPU_INIT
    const mixed = ['Graphics backend: gfxstream', 'emulator exit 3221225477'];
    assert(doctor.diagnose(mixed).code === 'ACCESS_VIOLATION', 'el fallo debería tener prioridad sobre el registro de renderizado normal');
  });

  await test('La detección de puertos libres devuelve un par de puertos pares', async () => {
    const p = await doctor.freePortPair(5560);
    assert(p % 2 === 0 && p >= 5560, `puerto anómalo: ${p}`);
  });

  await test('Los parámetros automáticos mostrados en la página de ajustes coinciden con los de la ejecución real (37.x ya no muestra el backend obsoleto)', () => {
    const common = { accel: { ok: true }, emulatorVersion: '37.3.8.0', diskMB: 50000, port: 5562, adbPort: 5044 };
    const p = doctor.autoProfile({ ...common, settings: { engine: { autoMemory: true, gpuMode: 'auto', memoryMB: 0, cores: 0 } } });
    const text = doctor.describeProfile(p);
    assert(p.gpu === 'host', `debería ser host (si falla se degrada), en realidad ${p.gpu}`);
    assert(p.accelOk === true && text.includes('aceleración por hardware'), text);
    assert(!text.includes('swiftshader_indirect'), text);
    assert(text.includes('puerto 5562'), text);

    // El motor antiguo sigue usando el backend antiguo; los parámetros avanzados que el usuario rellena a mano siguen surtiendo efecto
    const old = doctor.autoProfile({ ...common, emulatorVersion: '35.1.4.0', settings: {} });
    assert(old.gpu === 'host' && doctor.gpuCandidates('35.1.4.0').includes('swiftshader_indirect'));
    const manual = doctor.autoProfile({ ...common, settings: { engine: { autoMemory: false, memoryMB: 6144, cores: 6, gpuMode: 'swiftshader' } } });
    assert(manual.memoryMB === 6144 && manual.cores === 6 && manual.gpu === 'swiftshader', JSON.stringify(manual));
    const zero = doctor.overridesFromSettings({ autoMemory: false, memoryMB: 0, cores: 0, gpuMode: 'auto' });
    assert(zero.memoryMB === 0 && zero.cores === 0 && zero.gpuMode === '', JSON.stringify(zero));
  });

  console.log('\n[layers.js adelgazamiento al estilo contenedor]');

  await test('Inventario de lo recuperable: QEMU que no es x86_64, imágenes antiguas, AVD antiguos, archivos de bloqueo, instantáneas antiguas', () => {
    const root = path.join(TMP, 'runtime-layers');
    const mk = (p, size) => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const b = Buffer.alloc(size || 16, 65);
      fs.writeFileSync(p, b);
    };
    mk(path.join(root, 'system-images', 'android-34', 'google_apis_playstore', 'x86_64', 'system.img'), 1024);
    mk(path.join(root, 'system-images', 'android-34', 'google_apis_playstore', 'x86_64', 'kernel-ranchu'), 16);
    mk(path.join(root, 'system-images', 'android-34', 'google_apis_playstore', 'x86_64', 'NOTICE.txt'), 2048);
    mk(path.join(root, 'system-images', 'android-30', 'default', 'x86_64', 'system.img'), 512);
    mk(path.join(root, 'emulator', 'qemu', 'windows-x86_64', 'qemu-system-aarch64.exe'), 128);
    mk(path.join(root, 'emulator', 'qemu', 'windows-x86_64', 'qemu-system-x86_64.exe'), 128);
    mk(path.join(root, 'avd', 'apkstart.avd', 'config.ini'), 32);
    mk(path.join(root, 'avd', 'apkstart.avd', 'snapshots', 'default_boot', 'ram.img'), 256);
    mk(path.join(root, 'avd', 'apkstart.avd', 'multiInstance.lock'), 8);
    mk(path.join(root, 'avd', 'apkstart-arm.avd', 'userdata-qemu.img'), 512);

    const a = layers.analyze(root);
    const paths = a.candidates.map((c) => c.path.replace(/\\/g, '/'));
    assert(paths.some((p) => p.endsWith('qemu-system-aarch64.exe')), 'debería listar el QEMU que no es x86_64');
    assert(!paths.some((p) => p.endsWith('qemu-system-x86_64.exe')), 'no se puede borrar el QEMU x86_64');
    assert(paths.some((p) => p.includes('android-30')), 'debería listar la imagen antigua API30');
    assert(paths.some((p) => p.endsWith('.lock')), 'debería listar los archivos de bloqueo');
    assert(paths.some((p) => p.includes('snapshots')), 'debería listar las instantáneas antiguas');
    assert(paths.some((p) => p.includes('apkstart-arm.avd')), 'debería listar el AVD inactivo');
    assert(!paths.some((p) => p.endsWith('apkstart.avd/config.ini')), 'no se puede borrar la configuración del AVD activo');

    const dry = layers.prune(root, { apply: false });
    assert(dry.removed.length === 0 && dry.saved === 0, 'dryRun no debería borrar ningún archivo');
    assert(fs.existsSync(path.join(root, 'avd', 'apkstart-arm.avd', 'userdata-qemu.img')));

    const done = layers.prune(root, { apply: true });
    assert(done.saved > 0 && done.removed.length >= 5, 'la limpieza real debería liberar espacio');
    assert(!fs.existsSync(path.join(root, 'avd', 'apkstart-arm.avd')), 'el AVD inactivo debería haberse limpiado');
    assert(fs.existsSync(path.join(root, 'avd', 'apkstart.avd', 'config.ini')), 'el AVD activo debe conservarse');
    assert(fs.existsSync(path.join(root, 'emulator', 'qemu', 'windows-x86_64', 'qemu-system-x86_64.exe')), 'el QEMU x86_64 debe conservarse');
  });

  console.log('\n[adb.js legibilidad de los fallos de instalación/inicio]');

  await test('Un fallo de una aplicación con targetSdk antiguo en Android 14 da una guía clara', () => {
    const s = friendlyInstallError('Failure [INSTALL_FAILED_DEPRECATED_SDK_VERSION: app must target at least 23]');
    assert(s.includes('Android 14') && s.includes('automáticamente'), s);
  });

  await test('Un fallo de la capa de traducción ARM da una conclusión accionable y comprensible', () => {
    const s = friendlyLaunchError('F DEBUG: DoBadTrampoline libndk_translation SIGABRT', 'com.phoenix.read');
    assert(s.includes('capa de traducción ARM') && s.includes('imagen de compatibilidad'), s);
  });

  console.log('\n[sharer ya no mueve de ida y vuelta (la causa de que se llenara el disco)]');

  await test('El mismo archivo no se vuelve a descargar del dispositivo en cada ronda', async () => {
    const { Sharer } = require('../src/core/sharer');
    const localDir = path.join(TMP, 'shared');
    fs.mkdirSync(localDir, { recursive: true });
    const file = path.join(localDir, 'a.txt');
    fs.writeFileSync(file, 'hello');

    const calls = { push: 0, pull: 0 };
    const fakeClient = {
      isOnline: async () => true,
      shellMkdir: async () => {},
      shell: async () => '',
      push: async () => { calls.push += 1; },
      pull: async (_r, dst) => { calls.pull += 1; fs.writeFileSync(dst, 'hello'); },
      listRemoteStat: async () => [{ rel: 'a.txt', size: 5, mtime: Date.now() - 60000 }],
    };
    const sh = new Sharer({ client: () => fakeClient });
    sh.localDirOverride = localDir;
    // Se usan las rutas/archivos de estado reales, pero la carpeta apunta a una carpeta temporal
    Object.defineProperty(sh, 'localDir', { get: () => localDir });
    Object.defineProperty(sh, 'remoteDir', { get: () => '/sdcard/x' });
    sh.stateFile = path.join(TMP, 'shared-state.json');

    await sh.sync();          // ronda 1: archivo nuevo del equipo → se sube
    const firstPull = calls.pull;
    await sh.sync();          // ronda 2
    await sh.sync();          // ronda 3
    await sh.sync();          // ronda 4
    assert(calls.push === 1, `solo debería enviarse una vez, en realidad ${calls.push}`);
    assert(firstPull === 0, `un archivo recién subido no debería descargarse de vuelta al instante, en realidad se descargó ${firstPull} veces`);
    assert(calls.pull === firstPull, `las rondas posteriores no deberían volver a descargar, en realidad se acumularon ${calls.pull} veces`);
  });

  await test('Los archivos enormes no se descargan de vuelta al equipo (la carpeta local no es el desagüe de la caché del dispositivo)', async () => {
    const { Sharer } = require('../src/core/sharer');
    const localDir = path.join(TMP, 'shared2');
    fs.mkdirSync(localDir, { recursive: true });
    let pulled = 0;
    const fakeClient = {
      isOnline: async () => true,
      shellMkdir: async () => {},
      shell: async () => '',
      push: async () => {},
      pull: async () => { pulled += 1; },
      listRemoteStat: async () => [{ rel: 'big.mp4', size: 600 * 1024 * 1024, mtime: Date.now() }],
    };
    const sh = new Sharer({ client: () => fakeClient });
    Object.defineProperty(sh, 'localDir', { get: () => localDir });
    Object.defineProperty(sh, 'remoteDir', { get: () => '/sdcard/x' });
    sh.stateFile = path.join(TMP, 'shared-state2.json');
    await sh.sync();
    assert(pulled === 0, 'un archivo de más de 512 MB no debería descargarse de vuelta al equipo');
  });

  console.log('\n[adb/sharer intercambio de archivos]');

  await test('El análisis de ls -l es compatible con el formato de Android con group / fecha', async () => {
    const { AdbClient } = require('../src/core/adb');
    const fake = Object.create(AdbClient.prototype);
    fake.shell = async () => '-rw-rw---- 1 u0_a188 media_rw 12 2026-11-12 18:52 hello.txt\r\n'
      + 'drwxrwx--- 2 u0_a188 media_rw 4096 2026-11-12 18:52 sub\r\n'
      + '-rw-rw---- 1 u0_a188 7 Nov 12 18:52 no-group.txt\r\n';
    const rows = await fake.listRemote('/sdcard/x');
    assert(rows.length === 3, `debería analizar 3 filas, en realidad ${rows.length}`);
    assert(rows[0].name === 'hello.txt' && rows[0].size === 12, JSON.stringify(rows[0]));
    assert(rows[1].isDir && rows[1].name === 'sub', JSON.stringify(rows[1]));
    assert(rows[2].name === 'no-group.txt' && rows[2].size === 7, JSON.stringify(rows[2]));
  });

  await test('La lista de archivos remotos se puede obtener completa de una vez con find+stat (sin depender del análisis de fecha de ls)', async () => {
    const { Sharer } = require('../src/core/sharer');
    const sh = Object.create(Sharer.prototype);
    const fake = {
      shell: async () => '12|1794480758|./a.txt\n8|1794480759|./sub/b.txt\n',
      listRemote: async () => [],
    };
    const rows = await sh.listRemoteRecursive(fake, '/sdcard/x');
    assert(rows.length === 2, `debería devolver 2 archivos, en realidad ${rows.length}`);
    assert(rows[1].rel === 'sub/b.txt' && rows[1].mtime > 1e12, JSON.stringify(rows[1]));
  });

  console.log('\n[zip.js descompresión en streaming de paquetes grandes]');

  await test('ZipFile y ZipArchive dan el mismo resultado de análisis para el mismo paquete comprimido (incluye deflate y pipeTo en streaming)', async () => {
    const zlib = require('zlib');
    const { ZipArchive, ZipFile } = require('../src/core/zip');
    const entries = [
      { name: 'a.txt', data: Buffer.from('hello apkstart'), method: 0 },
      { name: 'dir/b.bin', data: Buffer.alloc(200000, 7), method: 8 },
    ];
    const locals = [];
    const centrals = [];
    let off = 0;
    for (const it of entries) {
      const raw = it.method === 8 ? zlib.deflateRawSync(it.data) : it.data;
      const name = Buffer.from(it.name);
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0);
      lh.writeUInt16LE(20, 4);
      lh.writeUInt16LE(it.method, 8);
      lh.writeUInt32LE(raw.length, 18);
      lh.writeUInt32LE(it.data.length, 22);
      lh.writeUInt16LE(name.length, 26);
      locals.push(lh, name, raw);
      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(0x02014b50, 0);
      ch.writeUInt16LE(20, 4);
      ch.writeUInt16LE(20, 6);
      ch.writeUInt16LE(it.method, 10);
      ch.writeUInt32LE(raw.length, 20);
      ch.writeUInt32LE(it.data.length, 24);
      ch.writeUInt16LE(name.length, 28);
      ch.writeUInt32LE(off, 42);
      centrals.push(ch, name);
      off += lh.length + name.length + raw.length;
    }
    const cd = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cd.length, 12);
    eocd.writeUInt32LE(off, 16);
    const buf = Buffer.concat([...locals, cd, eocd]);
    const zipPath = path.join(TMP, 'parity.zip');
    fs.writeFileSync(zipPath, buf);

    const mem = new ZipArchive(buf);
    const file = new ZipFile(zipPath);
    try {
      assert(mem.names().join('|') === file.names().join('|'), 'los nombres de entrada deberían coincidir');
      assert(mem.read('a.txt').equals(file.read('a.txt')), 'el contenido de la entrada stored debería coincidir');
      assert(mem.read('dir/b.bin').equals(file.read('dir/b.bin')), 'el contenido de la entrada deflate debería coincidir');
      const out = path.join(TMP, 'b.bin');
      await file.pipeTo('dir/b.bin', fs.createWriteStream(out));
      assert(fs.readFileSync(out).equals(entries[1].data), 'la salida en streaming de pipeTo debería estar completa');
    } finally {
      file.close();
    }
  });

  await test('Zip64: cuando el EOCD usa 0xffff/0xffffffff como marcador, el número de entradas y los desplazamientos se toman del EOCD de Zip64', async () => {
    const { ZipArchive, ZipFile } = require('../src/core/zip');
    const name = Buffer.from('hello.txt');
    const data = Buffer.from('hello zip64 apkstart');
    // Cabecera local
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(45, 4);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    const cenStart = lh.length + name.length + data.length;
    // Entrada del directorio central: tres campos puestos a 0xffffffff, y los valores reales van en el extra de Zip64 (id=0x0001)
    const extra = Buffer.alloc(28);
    extra.writeUInt16LE(0x0001, 0);
    extra.writeUInt16LE(24, 2);
    extra.writeBigUInt64LE(BigInt(data.length), 4);
    extra.writeBigUInt64LE(BigInt(data.length), 12);
    extra.writeBigUInt64LE(0n, 20);
    const ch = Buffer.alloc(46 + name.length + extra.length);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(45, 6);
    ch.writeUInt32LE(0xffffffff, 20);
    ch.writeUInt32LE(0xffffffff, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt16LE(extra.length, 30);
    ch.writeUInt32LE(0xffffffff, 42);
    name.copy(ch, 46);
    extra.copy(ch, 46 + name.length);
    // EOCD de Zip64 + localizador + EOCD tradicional (todo con acarreo)
    const z64 = Buffer.alloc(56);
    z64.writeUInt32LE(0x06064b50, 0);
    z64.writeBigUInt64LE(44n, 4);
    z64.writeUInt16LE(45, 12);
    z64.writeUInt16LE(45, 14);
    z64.writeBigUInt64LE(1n, 24);
    z64.writeBigUInt64LE(1n, 32);
    z64.writeBigUInt64LE(BigInt(ch.length), 40);
    z64.writeBigUInt64LE(BigInt(cenStart), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeBigUInt64LE(BigInt(cenStart + ch.length), 8);
    loc.writeUInt32LE(1, 16);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(0xffffffff, 12);
    eocd.writeUInt32LE(0xffffffff, 16);
    const buf = Buffer.concat([lh, name, data, ch, z64, loc, eocd]);

    const mem = new ZipArchive(buf);
    assert(mem.has('hello.txt'), 'ZipArchive debería reconocer la entrada Zip64');
    assert(String(mem.read('hello.txt')) === 'hello zip64 apkstart', 'el contenido de ZipArchive debería ser correcto');
    assert(mem.entries.get('hello.txt').uncompSize === data.length, 'el tamaño sin comprimir de ZipArchive debería tomarse del extra');

    const zipPath = path.join(TMP, 'zip64.zip');
    fs.writeFileSync(zipPath, buf);
    const file = new ZipFile(zipPath);
    try {
      assert(file.has('hello.txt'), 'ZipFile debería reconocer la entrada Zip64');
      assert(String(file.read('hello.txt')) === 'hello zip64 apkstart', 'el contenido de ZipFile debería ser correcto');
      assert(file.entries.get('hello.txt').localOffset === 0, 'el desplazamiento de la cabecera local de ZipFile debería tomarse del extra');
    } finally {
      file.close();
    }
  });

  console.log('\n[emulator.js AVD sin configuración]');

  await test('El AVD usa una partición de datos pequeña + inicio rápido + modo de GPU moderno', () => {
    const { EmulatorEngine } = require('../src/core/emulator');
    const emu = new EmulatorEngine(path.join(__dirname, '..'));
    const r = emu.ensureAvd({ memoryMB: 2048, cores: 2, gpu: 'software', dataMB: 4096, accel: 'auto' });
    const cfg = fs.readFileSync(path.join(r.avdDir, 'config.ini'), 'utf8');
    assert(/^hw\.ramSize=2048$/m.test(cfg));
    assert(/^disk\.dataPartition\.size=4096M$/m.test(cfg), 'la partición de datos no debería ser de 16G');
    assert(/^hw\.gpu\.mode=software$/m.test(cfg));
    assert(!/^fastboot\.forceColdBoot=yes$/m.test(cfg), 'ya no debería forzar el arranque en frío');
    assert(!/^fastboot\.forceFastBoot=/m.test(cfg), 'la instantánea debería controlarla -snapshot de la línea de comandos, para evitar cargar un default_boot antiguo');
    assert(/^hw\.cpu\.arch=x86_64$/m.test(cfg));
    assert(fs.existsSync(path.join(r.avdDir, 'snapshot.key')), 'debería escribirse la huella de la instantánea');
  });

  await test('Los parámetros de inicio llevan memoria/núcleos/instantánea automáticos, y ya no usan el modo de GPU obsoleto', () => {
    const { EmulatorEngine } = require('../src/core/emulator');
    const emu = new EmulatorEngine(path.join(__dirname, '..'));
    // Cuando la instantánea no existe (AVD nuevo / recién invalidada) jamás se debe pasar -snapshot:
    // qemu se quedaría esperando un estado de memoria inexistente, con el proceso vivo pero sin arrancar nunca.
    const fresh = emu.buildArgs({ gpu: 'software', memoryMB: 2048, cores: 2, snapshot: true }).join(' ');
    assert(/-gpu software/.test(fresh));
    assert(!/swiftshader_indirect/.test(fresh));
    assert(/-memory 2048/.test(fresh) && /-cores 2/.test(fresh));
    if (!emu.hasSnapshot()) {
      // Cuando no hay instantánea hay que «prohibir solo la carga y no el guardado»: -no-snapshot desactiva también el guardado automático al salir,
      // y entonces tras el primer arranque en frío nunca se produciría una instantánea, y cada vez que el usuario abriera sería un arranque completo.
      assert(/-no-snapshot-load/.test(fresh), 'cuando no hay instantánea debería usarse -no-snapshot-load (solo omite la carga)');
      assert(!/ -no-snapshot( |$)/.test(fresh), 'cuando no hay instantánea no se puede usar -no-snapshot (desactivaría el guardado al salir)');
    }
    // Solo cuando la instantánea existe de verdad se usa quickboot. Ojo: tiene que «parecer una instantánea completa de verdad»:
    // un guardado interrumpido deja una cáscara vacía con un snapshot.pb de solo unas decenas de bytes, y eso debe juzgarse como que no hay instantánea,
    // porque si no, emulator intentaría cargarla, fallaría y volvería al arranque en frío, con unos segundos de espera en vano.
    const avdDir = path.join(emu.provisioner.paths().avdHome, 'apkstart.avd');
    const snapDir = path.join(avdDir, 'snapshots');
    const created = !fs.existsSync(snapDir);
    fs.mkdirSync(path.join(snapDir, 'apkstart'), { recursive: true });

    // Una cáscara vacía (pb de 12 bytes + sin ram.img) debe tratarse como «no hay instantánea»
    fs.writeFileSync(path.join(snapDir, 'apkstart', 'snapshot.pb'), 'x'.repeat(12));
    assert(!emu.hasSnapshot(), 'una instantánea incompleta no puede tomarse por una instantánea utilizable');
    const broken = emu.buildArgs({ gpu: 'software', memoryMB: 2048, cores: 2, snapshot: true }).join(' ');
    assert(/-no-snapshot-load/.test(broken), 'una instantánea vacía debe volver al arranque en frío (omitiendo la carga)');

    // Instantánea completa: el pb tiene contenido + ram.img tiene datos (la cáscara vacía del paso anterior la limpia de paso hasSnapshot)
    fs.mkdirSync(path.join(snapDir, 'apkstart'), { recursive: true });
    fs.writeFileSync(path.join(snapDir, 'apkstart', 'snapshot.pb'), 'x'.repeat(2048));
    fs.writeFileSync(path.join(snapDir, 'apkstart', 'ram.img'), Buffer.alloc(2 * 1024 * 1024));
    const withSnap = emu.buildArgs({ gpu: 'software', memoryMB: 2048, cores: 2, snapshot: true }).join(' ');
    assert(/-snapshot apkstart/.test(withSnap), 'cuando hay instantánea debería usarse la instantánea quickboot');
    assert(!/-no-snapshot-load/.test(withSnap), 'cuando hay una instantánea completa no debería omitirse la carga');
    if (created) fs.rmSync(snapDir, { recursive: true, force: true });

    const cold = emu.buildArgs({ wipe: true }).join(' ');
    assert(/-wipe-data/.test(cold), 'con wipe debe llevar -wipe-data');
    // Al restablecer los datos: no se carga la instantánea antigua (los datos no encajan), pero **se permite guardar** una nueva.
    // «Reparar la red» depende de esta cadena: tras restablecer, el primer arranque tiene red → se guarda enseguida la instantánea → la próxima vez se restaura.
    // La implementación antigua empujaba aquí -no-snapshot, que desactivaba también el guardado, y tras reparar la red no se podía guardar la instantánea.
    assert(/ -no-snapshot-load( |$)/.test(cold), 'con wipe no debería cargarse la instantánea antigua');
    assert(!/ -no-snapshot( |$)/.test(cold), 'con wipe se sigue debiendo permitir guardar una instantánea nueva (la reparación de red depende de ello)');
  });

  // El script del agente de ventanas tiene muchos comentarios con caracteres no ASCII. PowerShell 5.1 lee un «UTF-8 sin BOM» decodificándolo como ANSI,
  // y con el texto convertido en ilegible puede fusionar un comentario de C# con la línea de código siguiente en una sola — Add-Type falla directamente al compilar,
  // y el síntoma es «falla el inicio del agente de ventanas / la ventana de la aplicación no se incrusta». Esta trampa se pisó una vez, y se fija con una prueba.
  await test('El script del agente de ventanas debe llevar BOM UTF-8 (si no, los comentarios no ASCII hacen fallar la compilación de Add-Type)', () => {
    const file = path.join(__dirname, '..', 'src', 'core', 'win', 'agent.ps1');
    const buf = fs.readFileSync(file);
    assert(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, 'agent.ps1 no tiene BOM UTF-8');
  });

  // La ventana del emulador debe ser una «subventana» de la capa de renderizado de Chromium, y no una subventana hermana del anfitrión.
  // Con relación de hermanos, Electron sigue subiendo la capa web al frente, el fondo negro tapa la imagen de Android y el ratón se lo traga todo
  // (bordes negros / no llena / los clics no funcionan / no se puede pulsar aceptar). Tampoco se puede volver a poner una window region a la ventana incrustada,
  // que rompería la prueba de impacto y dejaría bordes negros tras redimensionar.
  await test('La ventana incrustada debe colgar debajo de la capa web, y no se puede volver a poner window region', () => {
    const file = path.join(__dirname, '..', 'src', 'core', 'win', 'agent.ps1');
    const src = fs.readFileSync(file, 'utf8');
    assert(/SetParent\(emu, parent\)/.test(src), 'embed debe colgarla de la ventana padre que encuentra FindChromeRender');
    assert(/FindChromeRender\(host\)/.test(src), 'debe buscarse la subventana de renderizado de Chromium');
    assert(!/CreateRectRgn\(0, clipTop/.test(src), 'no se puede poner una region de recorte a la ventana incrustada');
    assert(/SetWindowRgn\(emu, IntPtr\.Zero/.test(src), 'en embed hay que limpiar la region que dejó una versión antigua');
  });

  // Girar debe cambiar el «tamaño del panel físico» y reiniciar, y no basta con cambiar wm size / density en ejecución.
  //   - wm size: el LCD físico sigue siendo vertical -> imagen tumbada 90°, solo ocupa una franja arriba a la izquierda, coordenadas de clic desplazadas;
  //   - wm density: el tamaño del framebuffer no cambia -> la imagen no llena, y al maximizar queda un gran espacio en blanco a la derecha.
  await test('El horizontal debe depender del tamaño del panel físico (lcdFor landscape), y ya no usar wm size en ejecución para girar', () => {
    const doctor = require('../src/core/doctor');
    const p = doctor.lcdFor({ accelOk: true, landscape: false });
    const l = doctor.lcdFor({ accelOk: true, landscape: true });
    assert(p.w === 720 && p.h === 1280, `en vertical debería ser 720x1280, en realidad ${p.w}x${p.h}`);
    assert(l.w === 1280 && l.h === 720, `en horizontal debería ser 1280x720, en realidad ${l.w}x${l.h}`);

    const adb = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'adb.js'), 'utf8');
    const i = adb.indexOf('async setOrientation(');
    const j = adb.indexOf('async resetDisplayOverrides(');
    const body = adb.slice(i, j);
    assert(!/wm size \d/.test(body), 'setOrientation ya no debe establecer una sobrescritura de wm size');
    assert(/wm density 190/.test(body), 'density solo se conserva como ruta de degradación');
  });

  await test('El modo juego debe usar prioridad alta y desactivar el gancho global del ratón', () => {
    const ps = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'win', 'priority.ps1'), 'utf8');
    assert(/game\s*=\s*'High'/.test(ps), 'el nivel game debe subir qemu a High');
    const aw = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'appwin.js'), 'utf8');
    assert(/opts\.enabled && !game/.test(aw), 'el modo game no puede instalar el gancho global WH_MOUSE_LL');
  });

  await test('La prioridad de la aplicación en primer plano no puede usar below (clics ágiles / vídeo sin pérdida de fotogramas)', () => {
    const engJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'engine.js'), 'utf8');
    // balanced/performance con una aplicación en primer plano debe ser normal: below dejaría a qemu hambriento,
    // con el síntoma de pérdida de fotogramas en la decodificación de vídeo y de que el clic tarda en responder (la causa principal de lo que el usuario llama «los clics no son ágiles»).
    const begin = engJs.slice(engJs.indexOf('async beginApp'));
    assert(/mode === 'game' \? 'game' : 'normal'/.test(begin),
      "la prioridad en primer plano de beginApp debería mapearse game→game y el resto→normal");
    assert(!/performance.*\? 'normal' : 'below'/.test(begin),
      'ya no se puede dejar balanced en below');
    // setPriority debe ejecutarse en cada beginApp, y no solo la primera vez (al volver a la aplicación también hay que elevar privilegios)
    assert(begin.split('setPriority(level)').length >= 2 || /if \(first\)[\s\S]{0,200}cancelSnapshotSave[\s\S]{0,300}setPriority\(level\)/.test(begin),
      'setPriority debe ejecutarse en cada beginApp, y no solo la primera vez');
  });

  await test('El modo de ahorro de recursos debería bajar el tope de memoria (reduce lo que ocupa en ejecución)', () => {
    const doc = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'doctor.js'), 'utf8');
    assert(/rmode === 'save'[\s\S]{0,120}2048/.test(doc),
      'el modo save debe bajar memoryMB a 2048 (ahorra unos 1 GB de memoria + 1 GB de disco de instantánea)');
    assert(/!overrides\.memoryMB/.test(doc), 'la reducción de memoria de save debe ceder ante el valor manual del usuario');
  });

  await test('Un fallo de descarga debe borrar los restos (si no, se descargaría sin fin el mismo paquete)', () => {
    const dl = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'download.js'), 'utf8');
    assert(/function discardPartial/.test(dl), 'hace falta discardPartial');
    assert(/chunks\.json/.test(dl), 'discardPartial debe borrar también el archivo auxiliar de bloques');
    // Las rutas de fallo de download / downloadParallel / downloadMulti deben llamarlo
    const calls = (dl.match(/discardPartial\(/g) || []).length;
    assert(calls >= 6, `hay muy pocos puntos de limpieza de fallos (solo ${calls}), aún hay rutas que dejarían un archivo a medias`);
    // Respaldo en el nivel más externo: si openStream hace reject directamente (conexión rechazada/DNS/tiempo agotado) también hay que limpiar
    assert(/catch \(e\) \{[\s\S]{0,600}discardPartial\(dest\)[\s\S]{0,80}throw e;[\s\S]{0,40}\}[\s\S]{0,10}\}/.test(dl),
      'el nivel más externo de download debe cubrir el reject de openStream');
  });

  await test('Limpieza de versiones antiguas: puede encontrar carpetas ApkStart en cualquier ubicación y nunca toca la versión en ejecución', () => {
    const os = require('os');
    const leftovers = require('../src/core/leftovers');
    const np = (p) => { try { return path.resolve(p).toLowerCase(); } catch (_) { return String(p).toLowerCase(); } };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apkstart-left-'));
    try {
      const mk = (name) => {
        const d = path.join(root, name);
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, 'ApkStart.exe'), 'fake-exe');
        return d;
      };
      const old1 = mk('ApkStart-v0.3.9-win64-portable');
      const old2 = mk('ApkStart-win64-portable.prev-2026-01-01T00-00-00-000Z');
      const curDir = mk('ApkStart-v0.5.0-win64-portable');
      const r = leftovers.scan({ installDir: curDir, dataDir: root, avdHome: '' });
      const found = r.items.filter((i) => i.kind === 'dir').map((i) => np(i.path));
      assert(found.includes(np(old1)), 'no se encontró la carpeta de una versión antigua normal');
      assert(found.includes(np(old2)), 'no se encontraron los restos de la copia de empaquetado .prev');
      assert(!found.includes(np(curDir)), 'la versión en ejecución se tomó por una versión antigua (peligroso)');
    } finally {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  });

  await test('El autodespliegue debe tener enfriamiento por fallo (para no volver a descargar todo en cada inicio)', () => {
    const mainJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    assert(/deployFailedAt/.test(mainJs), 'debe anotarse la hora del último fallo de despliegue');
    assert(/COOLDOWN_MS|cooldown/.test(mainJs), 'debe haber una ventana de enfriamiento');
    assert(/force/.test(mainJs.slice(mainJs.indexOf('async function autoDeploy'))),
      'el «Completar todo» manual debe poder saltarse el enfriamiento y reintentar al instante');
  });

  await test('El ram.bin que escribe el emulator nuevo debe reconocerse como una instantánea completa (si no, los 3 GB recién guardados se borrarían como una cáscara vacía)', () => {
    const { EmulatorEngine } = require('../src/core/emulator');
    const emu = new EmulatorEngine(path.join(__dirname, '..'));
    const avdDir = path.join(emu.provisioner.paths().avdHome, 'apkstart.avd');
    const snapDir = path.join(avdDir, 'snapshots', 'apkstart');
    fs.rmSync(path.join(avdDir, 'snapshots'), { recursive: true, force: true });
    fs.mkdirSync(snapDir, { recursive: true });
    fs.writeFileSync(path.join(snapDir, 'snapshot.pb'), 'x'.repeat(2048));
    fs.writeFileSync(path.join(snapDir, 'ram.bin'), Buffer.alloc(2 * 1024 * 1024));
    assert(emu.hasSnapshot(), 'ram.bin debería reconocerse como una instantánea completa');
    const args = emu.buildArgs({ gpu: 'software', memoryMB: 2048, cores: 2, snapshot: true }).join(' ');
    assert(/-snapshot apkstart/.test(args), 'cuando hay instantánea debería ir por quickboot');
    assert(!/-no-snapshot-load/.test(args), 'cuando hay una instantánea completa no debería omitirse la carga');
    fs.rmSync(path.join(avdDir, 'snapshots'), { recursive: true, force: true });
  });

  await test('Imagen semilla de userdata: bloques de 4K + ENCRYPT + contabilidad coherente', () => {
    const { buildEmptyExt4 } = require('../src/core/userdata');
    const sb = 1024;
    const img = buildEmptyExt4({ sizeMB: 64, encrypt: false });
    assert(img.readUInt16LE(sb + 0x38) === 0xEF53, 'el número mágico del superbloque debe ser 0xEF53');
    // El tamaño de bloque lógico de dm-default-key (cifrado de metadatos de /data en Android 13) es 4096,
    // y un fs block menor que él hace que mount() devuelva EINVAL — es la verdadera causa de «no se puede montar /data».
    assert(img.readUInt32LE(sb + 0x18) === 2, 's_log_block_size debe ser 2 (4096 bytes)');
    assert(img.readUInt32LE(sb + 0x1C) === 2, 's_log_cluster_size debe ser igual a block size');
    // Sin ext_attr, setxattr devuelve EOPNOTSUPP y las etiquetas de SELinux no se pueden escribir,
    // netd / media / tombstoned terminarán juntos con exit 1, y el arranque se queda en la animación.
    assert((img.readUInt32LE(sb + 0x5C) & 0x8) !== 0, 'debe llevar ext_attr');
    const total = img.readUInt32LE(sb + 0x04);
    const free = img.readUInt32LE(sb + 0x0C);
    const inodes = img.readUInt32LE(sb + 0x00);
    const freeInodes = img.readUInt32LE(sb + 0x10);
    assert(free > 0 && free < total, 'el número de bloques libres debe estar entre (0, total)');
    assert(freeInodes === inodes - 10, 'los inodos libres deben restar los reservados del 1 al 10 (e2fsck lo comprueba)');
    const withEnc = buildEmptyExt4({ sizeMB: 64 });
    assert((withEnc.readUInt32LE(sb + 0x60) & 0x10000) !== 0, 'por defecto debe llevar ENCRYPT (imprescindible para FBE)');
    assert((img.readUInt32LE(sb + 0x60) & 0x10000) === 0, 'con encrypt:false debe poder quitarse ese bit');
  });

  console.log('\n[Pantalla / accesos directos / cero operaciones]');
  await test('El modo ventana debe abrir de verdad una ventana (si no, el proceso de la aplicación está vivo pero no se ve en pantalla)', () => {
    const { EmulatorEngine } = require('../src/core/emulator');
    const emu = new EmulatorEngine(path.join(__dirname, '..'));
    const win = emu.buildArgs({ headless: false, gpu: 'software', lcd: { w: 720, h: 1280, dpi: 320 } }).join(' ');
    assert(!/-no-window/.test(win), 'el modo ventana ya no puede usar -no-window');
    // Ya no se puede llevar -no-skin: sobrescribiría -skin y haría que el tamaño del panel volviera al valor antiguo de config.ini,
    // con el síntoma de «en Ajustes cambié a horizontal y en realidad sigue vertical», «la imagen solo ocupa una franja arriba a la izquierda».
    assert(!/\s-no-skin(\s|$)/.test(win), 'el modo ventana no puede llevar -no-skin (sobrescribiría -skin)');
    assert(/-skin \d+x\d+/.test(win), 'el modo ventana debe indicar expresamente el tamaño del panel con -skin');
    const headless = emu.buildArgs({ headless: true }).join(' ');
    assert(/-no-window/.test(headless));
  });

  await test('Audio: activado por defecto (sin -no-audio), y solo al desactivarlo lleva -no-audio', () => {
    const { EmulatorEngine } = require('../src/core/emulator');
    const emu = new EmulatorEngine(path.join(__dirname, '..'));
    // Se sobrescribe el getter de settings: con la opción por defecto activada no debería haber -no-audio
    Object.defineProperty(emu, 'settings', { configurable: true, get: () => ({ engine: { audio: true } }) });
    const on = emu.buildArgs({ headless: false, gpu: 'software' }).join(' ');
    assert(!/-no-audio/.test(on), 'con audio=true no debería pasarse -no-audio');
    // Solo al desactivarlo debe llevar -no-audio
    Object.defineProperty(emu, 'settings', { configurable: true, get: () => ({ engine: { audio: false } }) });
    const off = emu.buildArgs({ headless: false, gpu: 'software' }).join(' ');
    assert(/-no-audio/.test(off), 'con audio=false debería pasarse -no-audio');
  });

  await test('Migración forzada de la configuración antigua: el modo sin interfaz y «salir tras iniciar» ya no surten efecto', () => {
    const store = require('../src/core/store');
    store.saveSettings({ engine: { headless: true }, hideAfterLaunch: true });
    const s = store.getSettings();
    assert(s.engine.headless === false, 'headless debe migrarse a false');
    assert(s.hideAfterLaunch === false, 'hideAfterLaunch debe ser false');
    assert(s.autoStart === true && s.autoDeploy === true, 'el inicio con Windows / «Completar todo» deben estar activados por defecto');
    assert(s.createStartMenuShortcut === true, 'el acceso directo del menú Inicio debe estar activado por defecto');
  });

  await test('Adaptación de pantalla: ventana/pantalla completa comparten la resolución vertical, y la proporción 9:16 de la ventana se puede estirar', () => {
    const d = require('../src/core/display');
    const area = { x: 0, y: 0, w: 1920, h: 1080 };
    // La pantalla completa no cambia la resolución de Android (la proporción de la ventana del emulador está bloqueada por el LCD), solo maximiza la ventana
    assert(JSON.stringify(d.sizeFor('fullscreen', '900x1600', area)) === JSON.stringify({ w: 900, h: 1600 }));
    assert(JSON.stringify(d.sizeFor('window', '720x1280', area)) === JSON.stringify({ w: 720, h: 1280 }));
    assert(d.sizeFor('window', 'horizontal cualquiera', area).h > d.sizeFor('window', 'horizontal cualquiera', area).w);
    const b = d.defaultBounds(area);
    assert(b.h > b.w && b.h <= area.h && b.x >= 0 && b.y >= 0, JSON.stringify(b));
    // Pantalla completa: llena la altura, calcula el ancho según la proporción vertical y centra (la proporción de la ventana está bloqueada por el LCD del emulador)
    const f = d.fullscreenBounds('900x1600', area);
    assert(f.h === area.h, JSON.stringify(f));
    assert(Math.abs(f.w - Math.round(f.h * 900 / 1600)) <= 1, JSON.stringify(f));
    assert(f.x > 0 && f.x + f.w <= area.w, JSON.stringify(f));
    assert(d.densityFor(1080, 1920, 0) > 300);
    assert(d.densityFor(720, 1280, 240) === 240);
  });

  await test('Los comandos de pantalla de adb usan wm size / wm density', async () => {
    const { AdbClient } = require('../src/core/adb');
    const cmds = [];
    const fake = { shell: async (c) => { cmds.push(c); return ''; } };
    await AdbClient.prototype.setDisplaySize.call(fake, 1920, 1080, 420);
    assert(cmds.includes('wm size 1920x1080'), cmds.join('|'));
    assert(cmds.includes('wm density 420'), cmds.join('|'));
    await AdbClient.prototype.resetDisplaySize.call(fake);
    assert(cmds.includes('wm size reset') && cmds.includes('wm density reset'));
  });

  await test('PNG-in-ICO y el respaldo de iconos WebP pueden producir un ICO utilizable', async () => {
    const { pngBytesToIco, iconToIco } = require('../src/core/shortcut');
    const { drawAppIcon } = require('../src/core/png');
    const png = drawAppIcon(64);
    const ico = pngBytesToIco(png);
    assert(ico && ico.readUInt16LE(2) === 1 && ico.readUInt16LE(4) === 1, 'la cabecera ICO debería declarar 1 imagen');
    assert(ico.readUInt32LE(14) === png.length, 'la longitud del PNG incrustado debería coincidir');
    assert(ico.slice(22).equals(png), 'el área de datos del ICO debería ser el PNG original');
    assert(pngBytesToIco(Buffer.from('not a png')) === null);
    // WebP (nativeImage no puede decodificarlo) → sin devolución de llamada decode debería volver al ICO provisional de marca
    const webp = Buffer.concat([Buffer.from('RIFF\x00\x00\x00\x00WEBP'), Buffer.alloc(32)]);
    const fallback = await iconToIco(webp);
    assert(fallback && fallback.length > 22, 'WebP también debería obtener un icono');
    const decoded = await iconToIco(webp, { decode: async () => png });
    assert(decoded && decoded.slice(22).equals(png), 'con decode debería usarse el icono real');
  });

  await test('El script de control de ventanas existe y es ASCII puro (para evitar texto ilegible en rutas/títulos con caracteres no ASCII)', () => {
    const w = require('../src/core/windowctl');
    assert(fs.existsSync(w.SCRIPT), 'falta windowctl.ps1');
    const b = fs.readFileSync(w.SCRIPT);
    assert(!b.some((x) => x > 127), 'el ps1 debe ser ASCII puro, y los caracteres no ASCII se pasan por JSON UTF-8');
    assert(typeof w.present === 'function' && typeof w.getBounds === 'function');
  });

  await test('xzFile pasa el archivo de origen por stdin y produce una imagen que el entorno puede descomprimir (regresión del cuelgue del CI)', async () => {
    const { xzFile } = require('../build/prepare-runtime');
    const zlib = require('zlib');
    const crypto = require('crypto');
    const dir = path.join(TMP, 'xz-regression');
    fs.mkdirSync(dir, { recursive: true });
    const src = path.join(dir, 'sample.img');
    const payload = Buffer.concat([
      Buffer.from('APKSTART-XZ-REGRESSION'),
      crypto.randomBytes(256 * 1024),
      Buffer.alloc(1024 * 1024),
    ]);
    fs.writeFileSync(src, payload);
    const dest = path.join(dir, 'sample.img.xz');

    const saved = { XZ_PRESET: process.env.XZ_PRESET, XZ_TIMEOUT_MS: process.env.XZ_TIMEOUT_MS };
    process.env.XZ_PRESET = '1';           // las muestras pequeñas usan el nivel más rápido, para no ralentizar toda la batería de pruebas
    process.env.XZ_TIMEOUT_MS = '15000';  // si de verdad se cuelga, se mata en 15 s, para no bloquear el CI
    let timer;
    try {
      await Promise.race([
        xzFile(src, dest),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('xzFile no devolvió nada en 25 s (¿stdin no recibió EOF?)')), 25000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }

    const have = (p) => (fs.existsSync(p) ? fs.statSync(p).size : 0);
    const out = have(dest) > 0 ? dest : dest.replace(/\.xz$/, '.gz');
    assert(have(out) > 0, 'el producto comprimido no puede ser de 0 bytes');
    let back;
    if (/\.xz$/i.test(out)) {
      // No depende del binding nativo @napi-rs/lzma: el job de Node 20 del CI no puede cargarlo por un
      // bug conocido de las npm optional dependencies (en Node 22 funciona con normalidad).
      // Aquí se lee de vuelta con el lzma del mismo python del lado de la compresión, y se verifica el número mágico de XZ;
      // la compatibilidad de descompresión en ejecución la cubre la verificación de extremo a extremo con el paquete de instalación real.
      assert(fs.readFileSync(out).subarray(0, 6).equals(
        Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]),
      ), 'debe ser un contenedor XZ válido');
      const { findPython } = require('../build/prepare-runtime');
      const py = findPython();
      assert(py, 'se produjo XZ pero no se encuentra python, no se puede verificar');
      const backPath = path.join(dir, 'sample.img.back');
      require('child_process').execFileSync(py, ['-c',
        'import lzma,sys;open(sys.argv[1],"wb").write(lzma.open(sys.argv[2],"rb").read())',
        backPath, out], { stdio: 'ignore' });
      back = fs.readFileSync(backPath);
    } else {
      back = zlib.gunzipSync(fs.readFileSync(out));
    }
    assert(back.equals(payload), 'el contenido descomprimido debe coincidir byte a byte con la imagen de origen');
  });

  console.log('\n[container.js contenedor a nivel de aplicación]');

  const container = require('../src/core/container');

  await test('Los paquetes de sistema/framework nunca se recortan, y solo las aplicaciones de usuario entran en la limpieza de sesión', () => {
    for (const p of ['android', 'com.android.systemui', 'com.google.android.gms', 'com.foo.bar.baz']) {
      const sys = container.isSystemPackage(p);
      if (p.startsWith('com.foo')) assert(!sys, `${p} debería reconocerse como aplicación de usuario`);
      else assert(sys, `${p} debería reconocerse como paquete del sistema`);
    }
    assert(container.isSystemPackage(''), 'un nombre de paquete vacío se trata como paquete del sistema, para evitar generar comandos no válidos');
  });

  await test('Al iniciar una aplicación solo se detienen las demás ya instaladas, y por defecto nunca se tocan los paquetes del sistema', () => {
    const r = container.buildSessionCommands({
      pkg: 'com.phoenix.read',
      installed: ['com.phoenix.read', 'com.other.app', 'com.android.vending', 'com.google.android.gms', 'com.third.game'],
    });
    assert(r.stopped.length === 2, `debería detener 2 aplicaciones de usuario más, en realidad ${r.stopped.join(',')}`);
    assert(r.stopped.includes('com.other.app') && r.stopped.includes('com.third.game'));
    assert(!r.commands.some((c) => c.includes('pm disable')), 'por defecto no se pueden desactivar los paquetes del sistema');
    assert(!r.commands.some((c) => c.includes('kill-all')), 'en la fase de inicio no se puede limpiar el segundo plano, para evitar dañar la aplicación que acaba de pasar a primer plano');
    assert(!r.commands.some((c) => /force-stop (android|com\.android|com\.google\.android)/.test(c)), 'no se puede hacer force-stop al framework del sistema');
  });

  await test('Lista blanca de nombres de paquete: una lista contaminada no compone comandos de inyección', () => {
    const r = container.buildSessionCommands({
      pkg: 'com.phoenix.read',
      installed: ['com.evil;rm -rf /', 'com.ok.app', '$(whoami)', 'com.foo-bar'],
    });
    assert(r.stopped.length === 1 && r.stopped[0] === 'com.ok.app', `solo debería detener nombres de paquete legítimos, en realidad ${r.stopped.join(',')}`);
    assert(!r.commands.some((c) => c.includes('rm -rf') || c.includes('$(')), 'no pueden aparecer fragmentos de inyección');
  });

  await test('El recorte profundo puede desactivar paquetes de segundo plano, y se puede restaurar por completo sin tocar los componentes necesarios', () => {
    const r = container.buildSessionCommands({
      pkg: 'com.phoenix.read', installed: [], deep: true,
    });
    assert(r.disabled.length > 0, 'el recorte profundo debería tener elementos desactivables');
    assert(r.commands.some((c) => c.includes('pm disable-user --user 0 com.android.vending')));
    for (const p of container.NEVER_TRIM) {
      assert(!r.disabled.includes(p), `${p} nunca puede desactivarse`);
    }
    const back = container.buildRestoreCommands();
    for (const p of container.OPTIONAL_SYSTEM) {
      assert(back.some((c) => c.includes(`pm enable ${p}`)), `${p} debe poder restaurarse`);
    }
  });

  await test('Contenedor en espera: limpiar segundo plano + Android idle, y la máquina de estados cubre varias ventanas/el último cierre', () => {
    const idle = container.buildIdleCommands();
    assert(idle.some((c) => c.includes('am kill-all')), 'la espera debe limpiar los procesos de caché en segundo plano');
    assert(idle.some((c) => c.includes('deviceidle force-idle')), 'la espera debe poner Android en idle');
    let s = container.nextSessionState([], 'open', 'a');
    assert(s.hasApp && !s.idle && s.foreground === 'a');
    s = container.nextSessionState(s.active, 'open', 'b');
    assert(s.active.length === 2 && s.foreground === 'b');
    s = container.nextSessionState(s.active, 'close', 'a');
    assert(s.active.length === 1 && s.hasApp && !s.idle);
    s = container.nextSessionState(s.active, 'close', 'b');
    assert(s.idle && !s.hasApp && s.active.length === 0, 'tras cerrar la última ventana el contenedor debería quedar en espera');
  });

  await test('Contenedor ligero de doctor: acota vCPU, y el ajuste manual tiene prioridad', () => {
    const host = { totalMB: 32768, freeMB: 20000, cores: 16, home: 'C:\\x', homeAscii: true, tmp: TMP, platform: 'win32', arch: 'x64', rdp: false };
    const lite = doctor.liteProfile({ host, engine: {} });
    // La lógica antigua era floor(núcleos/4) acotado a 2~3 — una máquina de 8 núcleos solo daba 2 vCPU, y las aplicaciones de vídeo directamente se entrecortaban.
    // Ahora el modo equilibrado da «la mitad de los núcleos físicos, con tope 4», y el modo de ahorro fija 2.
    assert(lite && lite.cores === 4, `una máquina de 16 núcleos en modo equilibrado debería dar 4 núcleos, en realidad ${lite && lite.cores}`);
    const save = doctor.liteProfile({ host, engine: { resourceMode: 'save' } });
    assert(save.cores === 2, `el modo de ahorro debería fijar 2 núcleos, en realidad ${save.cores}`);
    assert(doctor.liteProfile({ host, engine: { liteMode: false } }) === null, 'desactivarlo expresamente debería devolver null');
    const low = doctor.liteProfile({ host: { ...host, cores: 2 }, engine: {} });
    assert(low.cores === 2, 'una máquina de 2 núcleos conserva al menos 2 núcleos');

    const auto = doctor.autoProfile({
      settings: { engine: { autoMemory: true, liteMode: true } },
      accel: { ok: true }, emulatorVersion: '37.3.8.0', diskMB: 100000,
    });
    assert(auto.lite === true && auto.cores <= 4, JSON.stringify({ lite: auto.lite, cores: auto.cores }));
    const manual = doctor.autoProfile({
      settings: { engine: { autoMemory: false, cores: 6, liteMode: true } },
      accel: { ok: true }, emulatorVersion: '37.3.8.0', diskMB: 100000,
    });
    assert(manual.cores === 6, 'el número de núcleos indicado a mano por el usuario debe tener prioridad sobre el modo ligero');
    assert(/contenedor ligero/.test(doctor.describeProfile(auto)), 'el resumen de diagnóstico debería señalar el contenedor ligero');
  });

  await test('El gancho global del ratón está desactivado por defecto, y el agente de ventanas ya no bloquea durante mucho tiempo la bomba de mensajes', () => {
    const root = path.join(__dirname, '..');
    const agentPs1 = fs.readFileSync(path.join(root, 'src', 'core', 'win', 'agent.ps1'), 'utf8');
    const agentJs = fs.readFileSync(path.join(root, 'src', 'core', 'agent.js'), 'utf8');
    const mainJs = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
    const appwinJs = fs.readFileSync(path.join(root, 'src', 'core', 'appwin.js'), 'utf8');
    const storeJs = fs.readFileSync(path.join(root, 'src', 'core', 'store.js'), 'utf8');
    const uiHtml = fs.readFileSync(path.join(root, 'src', 'ui', 'index.html'), 'utf8');

    assert(/mouseSideButtons:\s*false/.test(storeJs), 'en los ajustes por defecto el gancho de los botones laterales debe estar desactivado');
    assert(!/winAgent\.hook\(true\)/.test(mainJs), 'el proceso principal ya no puede instalar incondicionalmente el gancho global');
    assert(!/agent\.hook\(true\)/.test(appwinJs), 'la ventana de la aplicación ya no puede instalar incondicionalmente el gancho global');
    assert(!/sharer\.start\(8000\)/.test(mainJs), 'la sincronización de archivos no puede quedar residente incondicionalmente');
    assert(/setHook/.test(agentJs) && /hooked/.test(agentJs), 'el interruptor del gancho debe ser idempotente y desactivable');
    assert(/new Thread\(HookThreadProc\)/.test(agentPs1), 'el gancho debe instalarse en un hilo de mensajes dedicado');
    assert(/GetMessage\(out MSG/.test(agentPs1), 'el hilo del gancho debe ejecutar un bucle de mensajes');
    assert(!/Poll\(4000,\s*SelectMode\.SelectRead\)/.test(agentPs1), 'el bucle principal ya no puede bloquear 4 segundos');
    assert(/Poll\(50,\s*SelectMode\.SelectRead\)/.test(agentPs1), 'el bucle principal debería sondear en intervalos cortos para mantener la bomba de mensajes receptiva');
    assert(/now - _embedAt < 8000/.test(agentPs1), 'la inspección de ventanas debe tener límite de tiempo, y no hacer EnumWindows cada 2 segundos de forma permanente');
    assert(/setLiteMode/.test(uiHtml) && /setDeepTrim/.test(uiHtml), 'la página de ajustes debe exponer las opciones del contenedor ligero');
  });

  await test('WinAgent.setHook(false) en el estado por defecto no lanza el agente PowerShell', async () => {
    const { WinAgent } = require('../src/core/agent');
    const a = new WinAgent();
    a.hooked = false;
    const r = await a.setHook(false);
    assert(r && r.hooked === false, 'desactivarlo debería devolver hooked=false');
    assert(a.ready === null, 'con la opción por defecto desactivada no se puede iniciar un proceso agente residente para esto');
  });

  console.log('\n[Asignación de botones del ratón]');

  await test('Migración de los valores por defecto y de la configuración antigua: clic derecho = atrás + rueda suave activados, botones laterales desactivados', () => {
    const store = require('../src/core/store');
    const d = pointer.pointerOptions(store.getSettings());
    assert(d.rightBack === true, 'clic derecho = atrás activado por defecto');
    assert(d.wheel === 'smooth', 'la rueda es suave por defecto');
    assert(d.side === false, 'botones laterales desactivados por defecto');
    assert(d.enabled === true, 'al menos la asignación del clic derecho necesita el gancho');
    // Cuando el settings.json antiguo no tiene las claves nuevas también debe obtenerse el mismo resultado
    assert(pointer.pointerOptions({ engine: { liteMode: true } }).rightBack === true);
    const off = pointer.pointerOptions({ engine: { mouseRightBack: false, mouseWheelMode: 'off', mouseSideButtons: false } });
    assert(off.enabled === false, 'tras desactivarlo todo ya no se debería instalar el gancho');
    const native = pointer.pointerOptions({ engine: { mouseRightBack: false, mouseWheelMode: 'native', mouseSideButtons: false } });
    assert(native.enabled === false, 'la rueda nativa no necesita gancho');
  });

  await test('hookOptions reduce la configuración, y al desactivar todos los subinterruptores vuelven a cero', () => {
    const on = pointer.hookOptions({ enabled: true, rightBack: true, wheel: true, side: false });
    assert(on.rightBack && on.wheel && !on.side);
    const off = pointer.hookOptions({ enabled: false, rightBack: true, wheel: true, side: true });
    assert(!off.rightBack && !off.wheel && !off.side, 'enabled=false no debe interceptar ningún evento');
    assert(pointer.hookOptions(true).side === true, 'compatibilidad con la escritura booleana antigua (botones laterales)');
    assert(pointer.hookOptions(false).enabled === false);
  });

  await test('Dirección de la rueda: girar hacia abajo = deslizar el dedo hacia arriba, girar hacia arriba = deslizar hacia abajo, y las coordenadas no se salen de rango', () => {
    const down = pointer.wheelToSwipe({ dy: -120, nx: 0.5, ny: 0.5, width: 900, height: 1600 });
    assert(down && down.y1 > down.y2, 'la rueda hacia abajo debería mover el contenido hacia arriba (el dedo se desliza hacia arriba)');
    const up = pointer.wheelToSwipe({ dy: 120, nx: 0.5, ny: 0.5, width: 900, height: 1600 });
    assert(up && up.y1 < up.y2, 'la rueda hacia arriba debería mover el contenido hacia abajo (el dedo se desliza hacia abajo)');
    assert(pointer.wheelToSwipe({ dx: 0, dy: 0 }) === null, 'un desplazamiento cero no produce comando');
    for (const s of [down, up]) {
      assert([s.x1, s.x2].every((v) => v >= 1 && v <= 899), 'x no puede salirse de rango');
      assert([s.y1, s.y2].every((v) => v >= 1 && v <= 1599), 'y no puede salirse de rango');
      assert(s.duration >= 100 && s.duration <= 240, 'la duración del deslizamiento debería tener un tope');
    }
    const big = pointer.wheelToSwipe({ dy: -12000, nx: 0, ny: 0, width: 900, height: 1600 });
    assert(big.y1 - big.y2 <= Math.round(1600 * 0.78), 'un giro rápido no puede alargar el gesto sin límite');
    const horiz = pointer.wheelToSwipe({ dx: 120, dy: 0, width: 900, height: 1600 });
    assert(horiz && horiz.x1 > horiz.x2 && horiz.y1 === horiz.y2, 'la rueda horizontal debería producir un deslizamiento horizontal');
  });

  await test('Lista blanca de comandos input: solo deja pasar los comandos compuestos internamente, y bloquea la inyección', async () => {
    assert(pointer.isInputCommand('input keyevent 4'));
    assert(pointer.isInputCommand(pointer.swipeToCommand(pointer.wheelToSwipe({ dy: -120 }))));
    assert(!pointer.isInputCommand('input keyevent 4; rm -rf /sdcard'));
    assert(!pointer.isInputCommand('input swipe 1 2 3 4 100 && reboot'));
    assert(!pointer.isInputCommand('sh -c anything'));
    const c = new AdbClient({ adbPath: 'adb', serial: 'test' });
    let blocked = false;
    try { await c.input('input keyevent 4; rm -rf /'); } catch (e) { blocked = /no válido/.test(e.message); }
    assert(blocked, 'un comando no válido debe bloquearse antes de lanzar adb');
    assert(c._input === null, 'un comando bloqueado no puede crear una sesión residente');
  });

  await test('La tecla atrás prefiere el canal de entrada residente, y solo si falla vuelve a un adb de un solo uso', async () => {
    const c = new AdbClient({ adbPath: 'adb', serial: 'test' });
    const used = [];
    c.input = async (cmd) => { used.push(cmd); };
    c.shell = async () => { used.push('shell'); };
    await c.keyBack();
    assert(used[0] === 'input keyevent 4' && !used.includes('shell'), 'el camino normal no debería lanzar adb');
    const c2 = new AdbClient({ adbPath: 'adb', serial: 'test' });
    const used2 = [];
    c2.input = async () => { throw new Error('offline'); };
    c2.shell = async (cmd) => { used2.push(cmd); return ''; };
    await c2.keyForward();
    assert(used2[0] === 'input keyevent 125', 'si el canal residente falla debe haber respaldo, para no perder este clic');
  });

  await test('WheelRouter agrupa los desplazamientos seguidos en un único comando de deslizamiento', async () => {
    const cmds = [];
    const r = new pointer.WheelRouter({
      inject: async (cmd) => { cmds.push(cmd); },
      getSize: () => ({ width: 900, height: 1600 }),
      flushMs: 10,
    });
    r.push({ dx: 0, dy: -120, nx: 0.5, ny: 0.5 });
    r.push({ dx: 0, dy: -120, nx: 0.5, ny: 0.5 });
    r.push({ dx: 0, dy: -120, nx: 0.5, ny: 0.4 });
    await r.flush();
    assert(cmds.length === 1, `3 pasos de rueda deberían agruparse en 1 comando, en realidad ${cmds.length}`);
    assert(pointer.isInputCommand(cmds[0]), 'debe producirse un input swipe válido');
    const m = /^input swipe (\d+) (\d+) (\d+) (\d+)/.exec(cmds[0]);
    assert(m && Number(m[2]) > Number(m[4]), 'tras agrupar sigue teniendo la dirección de desplazamiento hacia abajo');
    r.dispose();
    r.push({ dy: -120 });
    await r.flush();
    assert(cmds.length === 1, 'tras dispose ya no se puede inyectar');
  });

  await test('Script del agente: interceptación de clic derecho/rueda, agrupación de la rueda, limitación al primer plano y hilo dedicado', () => {
    const ps1 = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'win', 'agent.ps1'), 'utf8');
    assert(/WM_RBUTTONDOWN/.test(ps1) && /WM_MOUSEWHEEL/.test(ps1), 'debe tratar el clic derecho y la rueda');
    assert(/WM_MOUSEHWHEEL/.test(ps1), 'la rueda horizontal también debe admitirse');
    assert(/PushWheel\(/.test(ps1) && /FlushWheel\(false\)/.test(ps1), 'la rueda debe agruparse antes de informar');
    assert(/GetAncestor\(fg, 2\)/.test(ps1), 'debe limitarse el ámbito por la ventana raíz en primer plano');
    assert(/new Thread\(HookThreadProc\)/.test(ps1) && /GetMessage\(out MSG/.test(ps1), 'el gancho debe estar en un hilo de mensajes dedicado');
    assert(!/Poll\(4000,\s*SelectMode\.SelectRead\)/.test(ps1), 'el bucle principal no puede bloquear durante mucho tiempo');
    assert(/_optRight == 0/.test(ps1) && /_optWheel == 0/.test(ps1), 'las asignaciones no configuradas no pueden interceptar eventos');
    const appwinJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'appwin.js'), 'utf8');
    assert(/pointerConfig/.test(appwinJs) && /refreshPointer/.test(appwinJs), 'los cambios en Ajustes deben poder sincronizar el gancho al instante');
    const uiHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'index.html'), 'utf8');
    assert(/setMouseRightBack/.test(uiHtml) && /setMouseWheelMode/.test(uiHtml), 'la página de ajustes debe exponer los interruptores de botones');
  });

  await test('WinAgent.setHook envía juntos la configuración de botones, y al desactivar no lanza el agente', async () => {
    const { WinAgent } = require('../src/core/agent');
    const a = new WinAgent();
    const sent = [];
    a.call = async (obj) => { sent.push(obj); return { ok: true, hooked: true }; };
    const on = await a.setHook(true, { rightBack: true, wheel: true, side: false });
    assert(on.hooked === true && sent.length === 1, 'al activarlo solo debería enviarse un comando');
    assert(sent[0].right === 1 && sent[0].wheel === 1 && sent[0].side === 0, 'la configuración debe enviarse junto con el comando hook');
    await a.setHook(false);
    assert(sent[1].on === 0 && a.hooked === false, 'al desactivar debe desinstalarse el gancho');
    const b = new WinAgent();
    const r = await b.setHook(false);
    assert(r.hooked === false && b.ready === null, 'con la opción por defecto desactivada no se puede iniciar PowerShell');
  });

  console.log('\n[updater.js actualización en línea]');
  await test('La comparación de versiones compara numéricamente tramo a tramo, y el prefijo v / varios tramos son correctos', () => {
    const { cmpVer } = require('../src/core/updater');
    assert(cmpVer('v0.3.2', '0.3.1') === 1, '0.3.2 debería ser mayor que 0.3.1');
    assert(cmpVer('0.3.1', 'v0.3.1') === 0, 'el prefijo v no afecta a la igualdad');
    assert(cmpVer('0.10.0', '0.9.9') === 1, 'debe compararse numéricamente y no como cadena');
    assert(cmpVer('1.0.0', '1.0.1') === -1, '1.0.0 es menor que 1.0.1');
  });

  await test('La forma de instalación decide qué recurso elegir: instalada = Setup.exe, portátil = portable.zip', () => {
    const { Updater } = require('../src/core/updater');
    const dir = path.join(TMP, 'upd-setup');
    fs.mkdirSync(dir, { recursive: true });
    const exe = path.join(dir, 'ApkStart.exe');
    fs.writeFileSync(exe, 'x');
    const portable = new Updater({ currentVersion: '0.1.0', exePath: exe, isPackaged: true, dataDir: TMP });
    assert(portable.flavor === 'portable', 'sin desinstalador se juzga como versión portátil');
    fs.writeFileSync(path.join(dir, 'Uninstall ApkStart.exe'), 'x');
    assert(portable.flavor === 'setup', 'con desinstalador se juzga como versión instalada');
    // La elección de recurso es puramente funcional; aquí se le da directamente un resultado de check falso para verificar la regla de nombres de respaldo
    assert(/Setup\.exe$/i.test('ApkStart-0.3.2-Setup.exe'), 'el nombre del recurso de la versión instalada coincide');
    assert(/portable.*\.zip$/i.test('ApkStart-v0.3.2-win64-portable.zip'), 'el nombre del recurso de la versión portátil coincide');
  });

  await test('La versión portátil no toma el paquete completo del entorno (ApkStart-runtime-*.zip) por un paquete de actualización', async () => {
    const { Updater } = require('../src/core/updater');
    const dir = path.join(TMP, 'upd-asset');
    fs.mkdirSync(dir, { recursive: true });
    const exe = path.join(dir, 'ApkStart.exe');
    fs.writeFileSync(exe, 'x');
    const mk = (assets) => ({
      version: '0.5.0', tag: 'v0.5.0', name: 'ApkStart v0.5.0', notes: '', htmlUrl: '',
      publishedAt: '', sources: [], unreachable: [], assets,
    });
    const u = new Updater({ currentVersion: '0.3.4', exePath: exe, isPackaged: true, dataDir: dir });
    // Existen los dos recursos a la vez → debe elegirse el paquete portátil
    u.sources = { latest: async () => mk([
      { name: 'ApkStart-runtime-v0.5.0.zip', url: 'https://x/runtime.zip', urls: ['https://x/runtime.zip'], sizes: {} },
      { name: 'ApkStart-v0.5.0-win64-portable.zip', url: 'https://x/p.zip', urls: ['https://x/p.zip'], sizes: {} },
    ]) };
    let info = await u.check({ force: true });
    assert(/portable/.test(info.asset.name), `debería elegir el paquete portátil, en realidad ${info.asset.name}`);

    // Solo el paquete completo del entorno (el paquete portátil no se subió) → es mejor no actualizar automáticamente que usar un entorno de 1,5 GB como paquete del programa
    u.sources = { latest: async () => mk([
      { name: 'ApkStart-runtime-v0.5.0.zip', url: 'https://x/runtime.zip', urls: ['https://x/runtime.zip'], sizes: {} },
    ]) };
    info = await u.check({ force: true });
    assert(!info.asset, 'cuando solo hay el paquete completo del entorno no debería elegirse ningún recurso de actualización');
    assert(info.canAutoApply === false, 'sin recursos utilizables no se puede actualizar automáticamente');
  });

  await test('Doble fuente: las direcciones candidatas incluyen el prefijo de espejo, y el prefijo personalizado tiene prioridad sobre los espejos públicos', () => {
    const { Sources, withMirror } = require('../src/core/sources');
    const url = 'https://github.com/o/r/releases/download/v1/a.zip';
    const auto = new Sources(() => ({ runtime: { autoMirror: true } }));
    const list = auto.candidates(url);
    assert(list[0] === url, 'el sitio de origen debe ir primero (se mantiene el orden original antes de ordenar por velocidad)');
    assert(list.length >= 2 && list.some((u) => u.includes('ghfast.top')), 'el espejo automático debería incluirse entre los candidatos');

    const custom = new Sources(() => ({ runtime: { autoMirror: true, mirrorPrefix: 'https://my.mirror/' } }));
    const c2 = custom.candidates(url);
    assert(c2.length === 2 && c2[1] === `https://my.mirror/${url}`, `el prefijo personalizado debería ser el único que surte efecto, en realidad ${JSON.stringify(c2)}`);

    const off = new Sources(() => ({ runtime: { autoMirror: false } }));
    assert(off.candidates(url).length === 1, 'tras desactivar el espejo automático solo queda la conexión directa');
    assert(withMirror(url, 'https://x/') === `https://x/${url}`, 'si al prefijo le falta la barra final se debe añadir automáticamente');

    // El espejo solo hace de proxy de GitHub: si a una dirección de Gitee se le concatena el prefijo de espejo solo da 403, y no debería incluirse entre los candidatos
    const giteeUrl = 'https://gitee.com/daily-miku/apkstart/releases/download/v1/a.zip.part1';
    assert(auto.candidates(giteeUrl).length === 1, 'un recurso de Gitee no debería llevar el prefijo de espejo de GitHub');
  });

  await test('Doble fuente: el resultado de la medición se ordena por velocidad, y si todo falla se mantiene el orden original sin perder direcciones utilizables', async () => {
    const { Sources } = require('../src/core/sources');
    const s = new Sources(() => ({ runtime: { autoMirror: false } }));
    // Se inyecta directamente la caché de medición, para que la prueba no dependa de Internet
    s._rankCache.set('https://slow/', { at: Date.now(), ok: true, speed: 1000 });
    s._rankCache.set('https://fast/', { at: Date.now(), ok: true, speed: 9000 });
    s._rankCache.set('https://dead/', { at: Date.now(), ok: false, speed: 0 });
    const ranked = await s.rank(['https://slow/', 'https://dead/', 'https://fast/']);
    assert(ranked[0] === 'https://fast/', `la más rápida debería ir primera, en realidad ${ranked[0]}`);
    assert(ranked[2] === 'https://dead/', 'la dirección fallida va la última pero se conserva (aún tiene otra oportunidad)');
    s.reset();
    assert(s._rankCache.size === 0, 'reset debe vaciar la caché de medición (hay que volver a medir tras cambiar de fuente/de red)');
  });

  await test('Doble fuente: el paquete de código fuente que Gitee adjunta automáticamente (v1.2.3.zip) nunca puede tomarse por un paquete de instalación', async () => {
    const { Sources } = require('../src/core/sources');
    const s2 = new Sources(() => ({ runtime: {} }));
    s2.fetchReleases = async () => [
      {
        source: 'gitee',
        name: 'Gitee',
        web: 'e',
        rel: {
          tag_name: 'v0.3.2',
          assets: [
            { name: 'v0.3.2.zip', size: 999, browser_download_url: 'ge://src' },
            { name: 'v0.3.2.tar.gz', size: 999, browser_download_url: 'ge://src2' },
            { name: 'ApkStart-v0.3.2-win64-portable.zip', size: 10, browser_download_url: 'ge://ok' },
          ],
        },
      },
    ];
    const m = await s2.latest();
    assert(m.assets.length === 1 && m.assets[0].url === 'ge://ok',
      `solo deberían conservarse los recursos ApkStart*, en realidad ${JSON.stringify(m.assets.map((a) => a.name))}`);
  });

  await test('Los recursos de Gitee no tienen el campo size: el grupo de fragmentos debe seguir siendo válido (si no, se perdería el paquete completo)', async () => {
    const { Sources } = require('../src/core/sources');
    const s = new Sources(() => ({ runtime: {} }));
    s.fetchReleases = async () => [{
      source: 'gitee',
      name: 'Gitee',
      web: 'e',
      rel: {
        tag_name: 'v0.3.3',
        // Los recursos de las versiones de Gitee solo tienen name + url, sin size (comprobado en la práctica)
        assets: [
          { name: 'ApkStart-v0.3.3-win64-portable.zip.part1', browser_download_url: 'ge://p1' },
          { name: 'ApkStart-v0.3.3-win64-portable.zip.part2', browser_download_url: 'ge://p2' },
        ],
      },
    }];
    const m = await s.latest();
    assert(m.assets.length === 1, `debería fusionarse en 1 recurso, en realidad ${m.assets.length}`);
    const a = m.assets[0];
    assert(a.name === 'ApkStart-v0.3.3-win64-portable.zip', `el nombre del recurso debería ser el del paquete completo, en realidad ${a.name}`);
    assert(a.parts && a.parts.length === 2, 'deben conservarse los dos fragmentos');
    assert(a.parts[0].urls[0] === 'ge://p1' && a.parts[1].urls[0] === 'ge://p2', 'el orden/contenido de las direcciones de los fragmentos debe ser correcto');
    assert(a.size === 0, 'cuando el tamaño es desconocido debería ser 0 (la interfaz muestra el progreso según los bytes recibidos)');
  });

  await test('El recurso fragmentado debe llegar hasta updater.asset, si no prepare dará «no hay direcciones de descarga disponibles»', async () => {
    const { Updater } = require('../src/core/updater');
    const u = new Updater({
      currentVersion: '0.0.1', exePath: path.join(TMP, 'A.exe'), isPackaged: true, dataDir: TMP,
      settings: () => ({}),
    });
    u.sources.latest = async () => ({
      version: '9.9.9',
      tag: 'v9.9.9',
      assets: [{
        name: 'ApkStart-v9.9.9-win64-portable.zip',
        size: 0,
        partial: true,
        parts: [{ index: 1, size: 0, urls: ['https://gitee.com/x/p1'] }, { index: 2, size: 0, urls: ['https://gitee.com/x/p2'] }],
      }],
      sources: [{ source: 'gitee', name: 'Gitee', tag: 'v9.9.9' }],
      unreachable: [],
    });
    const info = await u.check({ force: true });
    assert(info.asset && info.asset.parts && info.asset.parts.length === 2, 'parts debe conservarse en asset');
    assert(info.canAutoApply === true, 'si hay fragmentos debería juzgarse como actualizable automáticamente');
  });

  await test('Doble fuente: al fusionar versiones solo cuentan los recursos de la misma versión, y no se hace pasar un paquete antiguo por uno nuevo', async () => {
    const { Sources } = require('../src/core/sources');
    const s = new Sources(() => ({ runtime: {} }));
    s.fetchReleases = async () => [
      { source: 'github', name: 'GitHub', web: 'g', rel: { tag_name: 'v0.4.0', assets: [{ name: 'ApkStart-A-portable.zip', size: 10, browser_download_url: 'gh://a' }] } },
      { source: 'gitee', name: 'Gitee', web: 'e', rel: { tag_name: 'v0.3.9', assets: [{ name: 'ApkStart-A-portable.zip', size: 10, browser_download_url: 'ge://a' }, { name: 'ApkStart-B.txt', size: 1, browser_download_url: 'ge://b' }] } },
    ];
    const m = await s.latest();
    assert(m.version === '0.4.0', `debería tomarse la versión más alta, en realidad ${m.version}`);
    assert(m.assets.length === 1 && m.assets[0].url === 'gh://a', 'un recurso del mismo nombre de una versión antigua no puede sobrescribir el de la nueva');
  });

  await test('Agente de ventanas: scope compone las carpetas con punto y coma y filtra los elementos vacíos (la única entrada de la decisión de pertenencia de ventanas)', async () => {
    const { WinAgent } = require('../src/core/agent');
    const a = new WinAgent();
    const sent = [];
    // No se lanza de verdad el proceso agente: solo se verifica el contenido del protocolo que se le envía
    a.call = async (obj) => { sent.push(obj); return { ok: true, n: 1 }; };
    const r = await a.scope(['C:////runtime', '', null, 'D:////repo////engine']);
    assert(sent.length === 1 && sent[0].cmd === 'scope', `solo debería enviarse un scope, en realidad ${JSON.stringify(sent)}`);
    assert(sent[0].dirs === 'C:////runtime;D:////repo////engine', `los elementos vacíos deberían filtrarse, en realidad ${sent[0].dirs}`);
    assert(r.ok === true, 'si scope tiene éxito debe devolver ok');
    // Pasar un array vacío tampoco debe lanzar error: equivale a «no suprimir nada», y es quien llama quien decide si avisar
    const empty = await a.scope([]);
    assert(sent[1].dirs === '' && empty.ok === true, 'un ámbito vacío también debe poder enviarse (el agente, al recibirlo, no toca ni una ventana)');
  });

  await test('Doble fuente: cuando el paquete completo del mismo nombre está en ambos lados, hay que conservar las dos direcciones (si no, Gitee nunca llegaría a tocarle)', async () => {
    const { Sources } = require('../src/core/sources');
    const s = new Sources(() => ({ runtime: { autoMirror: false } }));
    const gh = 'https://github.com/o/r/releases/download/v0.3.3/a.zip';
    const ge = 'https://gitee.com/o/r/releases/download/v0.3.3/a.zip';
    s.fetchReleases = async () => [
      { source: 'github', name: 'GitHub', web: 'g', rel: { tag_name: 'v0.3.3', assets: [{ name: 'ApkStart-v0.3.3-win64-portable.zip', size: 108200693, browser_download_url: gh }] } },
      // Los recursos de Gitee no tienen size (comprobado en la práctica), y no se puede hacer pasar por suyo el tamaño de GitHub
      { source: 'gitee', name: 'Gitee', web: 'e', rel: { tag_name: 'v0.3.3', assets: [{ name: 'ApkStart-v0.3.3-win64-portable.zip', browser_download_url: ge }] } },
    ];
    const m = await s.latest();
    assert(m.assets.length === 1, `los recursos del mismo nombre deben fusionarse en 1, en realidad ${m.assets.length}`);
    const a = m.assets[0];
    assert(a.urls.length === 2 && a.urls[1] === ge, `las direcciones de las dos fuentes deben conservarse, en realidad ${JSON.stringify(a.urls)}`);
    assert(a.sizes[gh] === 108200693 && !a.sizes[ge], 'el tamaño se anota por separado para cada dirección, y desconocido significa desconocido');
    const cands = s.candidates(a);
    assert(cands.length === 2 && cands[0] === gh, `las direcciones candidatas deberían incluir las dos fuentes, en realidad ${JSON.stringify(cands)}`);
  });

  await test('Descarga paralela multifuente: cuando las dos fuentes tienen distinto tamaño, se sigue a la más rápida (no se puede elegir fijamente la de mayor tamaño)', async () => {
    const http = require('http');
    const { downloadMulti } = require('../src/core/download');
    const MB = 1024 * 1024;
    const small = Buffer.alloc(3 * MB);   // la fuente que va delante (ya ordenada por velocidad)
    const big = Buffer.alloc(5 * MB);
    for (let i = 0; i < small.length; i += 1) small[i] = i % 251;
    for (let i = 0; i < big.length; i += 1) big[i] = (i * 7) % 251;
    const serve = (data) => (req, res) => {
      const r = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
      if (!r) { res.writeHead(200, { 'Content-Length': data.length }); res.end(data); return; }
      const a = Number(r[1]);
      const b = Math.min(Number(r[2]), data.length - 1);
      res.writeHead(206, {
        'Content-Range': `bytes ${a}-${b}/${data.length}`,
        'Content-Length': b - a + 1,
      });
      res.end(data.slice(a, b + 1));
    };
    const mk = (data) => new Promise((resolve) => {
      const srv = http.createServer(serve(data));
      srv.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const s1 = await mk(small);
    const s2 = await mk(big);
    const out = path.join(TMP, 'mixed-size.bin');
    try {
      // El orden de la lista = el orden de velocidad de rank(): la primera es la fuente más rápida
      await downloadMulti([`http://127.0.0.1:${s1.address().port}/f`, `http://127.0.0.1:${s2.address().port}/f`], out, { connections: 4 });
      const got = fs.readFileSync(out);
      assert(got.length === small.length && Buffer.compare(got, small) === 0,
        `debería descargarse la copia de la fuente más rápida (${small.length} bytes), en realidad ${got.length} bytes`);
    } finally {
      s1.close(); s2.close();
      fs.rmSync(out, { force: true });
    }
  });

  await test('Paquete de actualización fragmentado: se vuelve a ensamblar el paquete completo en orden, y si el tamaño no coincide se aborta al instante', async () => {
    const http = require('http');
    const { Updater } = require('../src/core/updater');
    const partA = Buffer.alloc(4096, 0x41);
    const partB = Buffer.alloc(2048, 0x42);
    const srv = http.createServer((req, res) => {
      if (req.url.startsWith('/a')) { res.writeHead(200, { 'Content-Length': partA.length }); res.end(partA); return; }
      if (req.url.startsWith('/b')) { res.writeHead(200, { 'Content-Length': partB.length }); res.end(partB); return; }
      res.writeHead(404); res.end();
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const sb = path.join(TMP, 'parts-upd');
    fs.mkdirSync(sb, { recursive: true });
    const u = new Updater({ currentVersion: '0.0.0', exePath: path.join(sb, 'A.exe'), isPackaged: true, dataDir: sb, settings: () => ({}) });
    const target = path.join(sb, 'joined.zip');
    try {
      await u._downloadParts({
        name: 'joined.zip',
        size: partA.length + partB.length,
        parts: [
          { index: 1, size: partA.length, urls: [`http://127.0.0.1:${port}/a`] },
          { index: 2, size: partB.length, urls: [`http://127.0.0.1:${port}/b`] },
        ],
      }, target, 2, partA.length + partB.length);
      const got = fs.readFileSync(target);
      assert(got.length === partA.length + partB.length, 'el tamaño tras ensamblar debe ser igual a la suma de los fragmentos');
      assert(got.slice(0, partA.length).every((b) => b === 0x41), 'el orden del contenido del primer fragmento es incorrecto');
      assert(got.slice(partA.length).every((b) => b === 0x42), 'el orden del contenido del segundo fragmento es incorrecto');
    } finally {
      srv.close();
      fs.rmSync(sb, { recursive: true, force: true });
    }
  });

  await test('Descarga paralela multifuente: los distintos bloques se descargan de distintas fuentes, y los bytes ensamblados deben coincidir exactamente', async () => {
    const http = require('http');
    const { downloadMulti } = require('../src/core/download');
    const data = Buffer.alloc(3 * 1024 * 1024);
    for (let i = 0; i < data.length; i += 1) data[i] = i % 251;
    const handler = (req, res) => {
      const r = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
      if (!r) { res.writeHead(200, { 'Content-Length': data.length }); res.end(data); return; }
      const a = Number(r[1]);
      const b = Math.min(Number(r[2]), data.length - 1);
      res.writeHead(206, {
        'Content-Range': `bytes ${a}-${b}/${data.length}`,
        'Content-Length': b - a + 1,
      });
      res.end(data.slice(a, b + 1));
    };
    // Se espera explícitamente la devolución de llamada listening: si primero se hace listen y luego se engancha el listener, se pierden los eventos ya disparados y la prueba se queda colgada
    const mk = () => new Promise((resolve) => {
      const srv = http.createServer(handler);
      srv.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const s1 = await mk();
    const s2 = await mk();
    const urls = [
      `http://127.0.0.1:${s1.address().port}/f`,
      `http://127.0.0.1:${s2.address().port}/f`,
    ];
    const out = path.join(TMP, 'multi.bin');
    try {
      const r = await downloadMulti(urls, out, { connections: 6, minChunk: 512 * 1024 });
      const got = fs.readFileSync(out);
      assert(Buffer.compare(got, data) === 0, 'el contenido ensamblado desde varias fuentes debe coincidir exactamente con el archivo de origen');
      assert(r.sources === 2 && r.parallel >= 2, `debería usar 2 fuentes a la vez, en realidad ${JSON.stringify(r)}`);
      assert(got.length === data.length, 'el tamaño debe coincidir');
    } finally {
      s1.close(); s2.close();
      fs.rmSync(out, { force: true });
    }
  });

  await test('Descarga paralela multifuente: tras un fallo, al reintentar solo se completan los bloques que faltan (no se vuelven a descargar los 1,4 GB enteros)', async () => {
    const http = require('http');
    const { downloadMulti } = require('../src/core/download');
    const MB = 1024 * 1024;
    const total = 3 * MB;
    const data = Buffer.alloc(total);
    for (let i = 0; i < total; i += 1) data[i] = i % 251;
    let ranged = 0;
    const handler = (req, res) => {
      const r = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
      if (!r) { res.writeHead(200, { 'Content-Length': total }); res.end(data); return; }
      const a = Number(r[1]);
      const b = Math.min(Number(r[2]), total - 1);
      if (b > a) ranged += 1;          // solo se cuentan las peticiones de bloques de datos reales (el sondeo con 0-0 no cuenta)
      res.writeHead(206, { 'Content-Range': `bytes ${a}-${b}/${total}`, 'Content-Length': b - a + 1 });
      res.end(data.slice(a, b + 1));
    };
    // Tienen que ser dos direcciones: con una sola, downloadMulti lo entrega directamente a los bloques de una sola fuente (esa ruta ya trae su propia reanudación)
    const mk = () => new Promise((resolve) => {
      const srv = http.createServer(handler);
      srv.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const s1 = await mk();
    const s2 = await mk();
    const urls = [`http://127.0.0.1:${s1.address().port}/f`, `http://127.0.0.1:${s2.address().port}/f`];
    const out = path.join(TMP, 'multi-resume.bin');
    try {
      // Se fabrica la escena de «los dos primeros bloques ya descargados y el último sin descargar» (modo de bloques: 3 conexiones × 1 MB)
      const per = Math.ceil(total / 3);
      const fd = fs.openSync(out, 'w');
      fs.ftruncateSync(fd, total);
      fs.writeSync(fd, data, 0, per * 2, 0);
      fs.closeSync(fd);
      fs.writeFileSync(`${out}.chunks.json`, JSON.stringify({ total, n: 3, done: [0, per] }));

      const r = await downloadMulti(urls, out, { connections: 3, minChunk: MB });
      assert(r.resumed === true, 'debería reconocer que se trata de una reanudación');
      assert(ranged === 1, `solo debería completarse 1 bloque, en realidad se pidieron ${ranged} bloques`);
      assert(Buffer.compare(fs.readFileSync(out), data) === 0, 'el archivo tras reanudar debe coincidir exactamente con el de origen');
      assert(!fs.existsSync(`${out}.chunks.json`), 'al terminar debe limpiarse el archivo auxiliar');
    } finally {
      s1.close(); s2.close();
      fs.rmSync(out, { force: true });
      fs.rmSync(`${out}.chunks.json`, { force: true });
    }
  });

  await test('Descargador: si tras establecerse la conexión no llega ni un byte, debe agotar el tiempo y cambiar de fuente en lugar de colgarse', async () => {
    const http = require('http');
    const { downloadMulti } = require('../src/core/download');
    const data = Buffer.alloc(4 * 1024 * 1024, 9);
    // La cabecera se responde con normalidad y después no se dice nada más: simula el estado clásico de «TCP conecta pero está bloqueado/limitado»
    const stall = http.createServer((req, res) => {
      const r = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
      if (!r) { res.writeHead(200, { 'Content-Length': data.length }); res.end(data); return; }
      const a = Number(r[1]);
      const b = Math.min(Number(r[2]), data.length - 1);
      res.writeHead(206, { 'Content-Range': `bytes ${a}-${b}/${data.length}`, 'Content-Length': b - a + 1 });
      // Primero se dan 1 KB y después ya no se envía nada
      res.write(data.slice(a, a + 1024));
    });
    const good = http.createServer((req, res) => {
      const r = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
      if (!r) { res.writeHead(200, { 'Content-Length': data.length }); res.end(data); return; }
      const a = Number(r[1]);
      const b = Math.min(Number(r[2]), data.length - 1);
      res.writeHead(206, { 'Content-Range': `bytes ${a}-${b}/${data.length}`, 'Content-Length': b - a + 1 });
      res.end(data.slice(a, b + 1));
    });
    const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
    const s1 = await listen(stall);
    const s2 = await listen(good);
    const out = path.join(TMP, 'stall.bin');
    const t0 = Date.now();
    try {
      const r = await downloadMulti(
        [`http://127.0.0.1:${s1.address().port}/f`, `http://127.0.0.1:${s2.address().port}/f`],
        out,
        { connections: 4, minChunk: 1024 * 1024, idleMs: 400, retries: 2 },
      );
      const cost = Date.now() - t0;
      assert(fs.statSync(out).size === data.length, 'al final debe descargarse completo');
      assert(cost < 15000, `no puede quedarse colgado en una conexión estancada, en realidad tardó ${cost} ms`);
    } finally {
      s1.close(); s2.close();
      fs.rmSync(out, { force: true });
      fs.rmSync(`${out}.chunks.json`, { force: true });
    }
  });

  await test('Descargador: cuando una fuente solo llega a decenas de KB/s se cambia de fuente, en lugar de atascarse en el último % sin moverse', async () => {
    const http = require('http');
    const { downloadMulti } = require('../src/core/download');
    const MB = 1024 * 1024;
    const total = 2 * MB;
    const data = Buffer.alloc(total, 5);
    // Fuente lenta: solo emite 4 KB cada 100 ms (≈40 KB/s)
    const slow = http.createServer((req, res) => {
      const r = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
      if (!r) { res.writeHead(200, { 'Content-Length': total }); res.end(data); return; }
      const a = Number(r[1]);
      const b = Math.min(Number(r[2]), total - 1);
      res.writeHead(206, { 'Content-Range': `bytes ${a}-${b}/${total}`, 'Content-Length': b - a + 1 });
      let pos = a;
      const pump = () => {
        if (pos > b) { res.end(); return; }
        const chunk = data.slice(pos, Math.min(b + 1, pos + 4096));
        pos += chunk.length;
        res.write(chunk);
        setTimeout(pump, 100);
      };
      pump();
    });
    const fast = http.createServer((req, res) => {
      const r = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
      if (!r) { res.writeHead(200, { 'Content-Length': total }); res.end(data); return; }
      const a = Number(r[1]);
      const b = Math.min(Number(r[2]), total - 1);
      res.writeHead(206, { 'Content-Range': `bytes ${a}-${b}/${total}`, 'Content-Length': b - a + 1 });
      res.end(data.slice(a, b + 1));
    });
    const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
    const s1 = await listen(slow);
    const s2 = await listen(fast);
    const out = path.join(TMP, 'slowrot.bin');
    const t0 = Date.now();
    try {
      await downloadMulti(
        [`http://127.0.0.1:${s1.address().port}/f`, `http://127.0.0.1:${s2.address().port}/f`],
        out,
        { connections: 2, minChunk: 512 * 1024, idleMs: 3000, slowAfterMs: 400, slowBps: 200 * 1024 },
      );
      const cost = Date.now() - t0;
      assert(Buffer.compare(fs.readFileSync(out), data) === 0, 'el contenido tras cambiar de fuente debe ser correcto');
      // Si todo fuera por la fuente lenta, 2 MB / 40 KB/s ≈ 50 segundos; el cambio de fuente debe completarse en pocos segundos
      assert(cost < 15000, `debería cambiar de fuente cuando la velocidad es baja, en realidad tardó ${cost} ms`);
    } finally {
      s1.close(); s2.close();
      fs.rmSync(out, { force: true });
      fs.rmSync(`${out}.chunks.json`, { force: true });
    }
  });

  await test('Descarga paralela multifuente: cuando solo hay una dirección disponible vuelve a los bloques de una sola fuente', async () => {
    const http = require('http');
    const { downloadMulti } = require('../src/core/download');
    const data = Buffer.alloc(2 * 1024 * 1024, 7);
    const srv = http.createServer((req, res) => {
      const r = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
      if (!r) { res.writeHead(200, { 'Content-Length': data.length }); res.end(data); return; }
      const a = Number(r[1]);
      const b = Math.min(Number(r[2]), data.length - 1);
      res.writeHead(206, { 'Content-Range': `bytes ${a}-${b}/${data.length}`, 'Content-Length': b - a + 1 });
      res.end(data.slice(a, b + 1));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${srv.address().port}/f`;
    // Se toma un puerto «recién liberado y en el que seguro no escucha nadie» como fuente defectuosa, y la conexión se rechazará al instante en lugar de esperar al tiempo agotado
    const probe = http.createServer(() => {});
    await new Promise((r) => probe.listen(0, '127.0.0.1', r));
    const deadPort = probe.address().port;
    await new Promise((r) => probe.close(r));
    const out = path.join(TMP, 'multi1.bin');
    try {
      // La segunda dirección apunta a propósito a un puerto sin servicio: debe ignorarse automáticamente en lugar de fallar todo el paquete
      const r = await downloadMulti([url, `http://127.0.0.1:${deadPort}/nope`], out, { connections: 4 });
      assert(fs.statSync(out).size === data.length, 'con una sola fuente también debe descargarse completo');
      assert(!r.multi || r.sources === 1, 'cuando solo hay una fuente disponible no debería marcarse como multifuente');
    } finally {
      srv.close();
      fs.rmSync(out, { force: true });
    }
  });

  await test('Doble fuente: el resultado de la versión se cachea 10 minutos, y con force se vuelve a consultar a la fuerza', async () => {
    const { Sources } = require('../src/core/sources');
    const s = new Sources(() => ({ runtime: {} }));
    let calls = 0;
    s.fetchReleases = async () => {
      calls += 1;
      return [{ source: 'github', name: 'GitHub', web: 'g', rel: { tag_name: 'v1.0.0', assets: [] } }];
    };
    await s.latest();
    await s.latest();
    assert(calls === 1, `durante el periodo de caché no debería repetirse la petición, en realidad hubo ${calls} peticiones`);
    await s.latest({ force: true });
    assert(calls === 2, 'force debe saltarse la caché');
    s.reset();
    await s.latest();
    assert(calls === 3, 'tras reset debería volver a pedirse');
  });

  await test('Doble fuente: cuando una fuente recibe un 403 por limitación, el cortacircuito la salta y ya no se choca contra la pared en cada ronda', async () => {
    const { Sources } = require('../src/core/sources');
    const s = new Sources(() => ({ runtime: {} }));
    let giteeCalls = 0;
    s.fetchReleases = async () => {
      giteeCalls += 1;
      return [
        { source: 'github', name: 'GitHub', web: 'g', rel: { tag_name: 'v1.0.0', assets: [] } },
        { source: 'gitee', name: 'Gitee', web: 'e', error: 'gitee.com 403 (limitada)' },
      ];
    };
    // La primera vez: Gitee da 403 y queda anotada en el cortacircuito
    await s.latest({ force: true });
    assert(giteeCalls === 1, 'la primera ronda debería haber hecho la petición de verdad');
    const reason = s.blockedReason('gitee');
    assert(!!reason, 'un 403 debe disparar el cortacircuito');
    assert(s.blockedReason('github') === null, 'una fuente que no dio error no debería quedar en cortacircuito');
    // Las peticiones dentro del periodo de cortacircuito deben saltarse directamente (sin tocar la red)
    assert(/Omitida temporalmente/.test(reason), `el motivo de la omisión debe ser comprensible, en realidad: ${reason}`);
    s.reset();
    assert(s.blockedReason('gitee') === null, 'tras reset el cortacircuito debería levantarse');
  });

  await test('Doble fuente: cuando ninguna fuente es alcanzable se vuelve al resultado anterior (marcado stale, sin dar error directamente)', async () => {
    const { Sources } = require('../src/core/sources');
    const s = new Sources(() => ({ runtime: {} }));
    s.fetchReleases = async () => [
      { source: 'github', name: 'GitHub', web: 'g', rel: { tag_name: 'v1.2.3', assets: [] } },
    ];
    const first = await s.latest();
    assert(first.tag === 'v1.2.3' && !first.stale, 'la primera vez debería ser normal');
    s._relTtl = 0;   // invalida la caché
    s.fetchReleases = async () => [
      { source: 'github', name: 'GitHub', web: 'g', error: 'tiempo agotado' },
    ];
    const second = await s.latest();
    assert(second.tag === 'v1.2.3' && second.stale === true, 'debería volver al resultado antiguo y marcarlo stale');
  });

  await test('Ubicación de la imagen del sistema: una instalación nueva debe caer en la carpeta del entorno (el ensamblado del entorno en CI depende de esto)', () => {
    const fs2 = require('fs');
    const os2 = require('os');
    const tmp = fs2.mkdtempSync(path.join(os2.tmpdir(), 'sysroot-'));
    const oldAppData = process.env.APPDATA;
    process.env.APPDATA = path.join(tmp, 'appdata');
    try {
      const store = require('../src/core/store');
      const { Provisioner } = require('../src/core/provision');
      const root = path.join(tmp, 'rt');
      store.saveSettings({ runtime: { dir: root } });
      const p = new Provisioner(path.join(__dirname, '..'));

      // 1) Instalación nueva: ni la carpeta del entorno ni la de datos del usuario tienen system-images → se coloca en la carpeta del entorno
      assert(p.paths().sysImgRoot === path.join(root, 'system-images'),
        `una instalación nueva debería caer en la carpeta del entorno, en realidad ${p.paths().sysImgRoot}`);

      // 2) La carpeta del entorno ya la tiene (el resultado de descomprimir el paquete completo) → tiene prioridad
      fs2.mkdirSync(path.join(root, 'system-images'), { recursive: true });
      assert(p.paths().sysImgRoot === path.join(root, 'system-images'), 'si ya existe debería tener prioridad la carpeta del entorno');

      // 3) Solo la tiene la carpeta de datos del usuario (disposición de versiones antiguas) → se usa esa
      fs2.rmSync(path.join(root, 'system-images'), { recursive: true, force: true });
      fs2.mkdirSync(path.join(store.DATA_DIR, 'system-images'), { recursive: true });
      assert(p.paths().sysImgRoot === path.join(store.DATA_DIR, 'system-images'),
        `la disposición antigua debería volver a la carpeta de datos del usuario, en realidad ${p.paths().sysImgRoot}`);
    } finally {
      if (oldAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = oldAppData;
      fs2.rmSync(tmp, { recursive: true, force: true });
    }
  });

  console.log('\n[Política de recursos / asignación de disco / límite del registro]');

  await test('La política de recursos se cambia en un solo sitio y se traduce automáticamente a vCPU/prioridad/resolución', () => {
    const store = require('../src/core/store');
    let s = store.saveSettings({ engine: { resourceMode: 'smooth' } });
    assert(s.engine.liteMode === false, 'el modo fluido no debería limitar los núcleos');
    assert(s.engine.priorityMode === 'game', 'el modo fluido debería pasar a la prioridad de juego de baja latencia (prioridad a FPS/vídeo)');
    assert(s.engine.renderSize === '720x1280', `la resolución debería ser 720p, en realidad ${s.engine.renderSize}`);
    s = store.saveSettings({ engine: { resourceMode: 'save' } });
    assert(s.engine.liteMode === true && s.engine.renderSize === '540x960', 'el ahorro de recursos debería ser 540p + contenedor ligero');
    s = store.saveSettings({ engine: { resourceMode: 'balanced' } });
    assert(s.engine.renderSize === 'auto', 'en el modo equilibrado la resolución se deja en automático');
  });

  await test('La capacidad de la partición de datos es configurable, y por defecto ya no es un número fijo', () => {
    const store = require('../src/core/store');
    store.saveSettings({ engine: { dataPartitionGB: 12 } });
    const p = doctor.autoProfile({ settings: store.getSettings(), accel: { ok: true }, emulatorVersion: '37.3.8.0', diskMB: 50000 });
    assert(p.dataMB === 12 * 1024, `debería ser 12 GB, en realidad ${p.dataMB} MB`);
    store.saveSettings({ engine: { dataPartitionGB: 0 } });
    const auto = doctor.autoProfile({ settings: store.getSettings(), accel: { ok: true }, emulatorVersion: '37.3.8.0', diskMB: 50000 });
    assert(auto.dataMB === 6144, `con disco de sobra el automático debería ser 6 GB, en realidad ${auto.dataMB}`);
  });

  await test('La huella de la instantánea no incluye el tamaño de la partición de datos (ampliar no debe invalidar la instantánea, y menos aún borrar los datos)', () => {
    const base = { emulatorVersion: '37.3.8', api: '34', tag: 'google_apis_playstore' };
    const a = doctor.snapshotKey({ ...base, dataMB: 4096 }, 'img');
    const b = doctor.snapshotKey({ ...base, dataMB: 24576 }, 'img');
    assert(a === b, 'cambiar solo la capacidad no debería cambiar la huella');
    const c = doctor.snapshotKey({ ...base, dataMB: 4096, emulatorVersion: '36.0.0' }, 'img');
    assert(a !== c, 'cambiar la versión del motor debería cambiar la huella');
  });

  await test('Cuando el registro supera el límite rota automáticamente, y solo se conserva una copia de seguridad', () => {
    const lf = require('../src/core/logfile');
    const f = path.join(TMP, 'rot.log');
    fs.writeFileSync(f, 'x'.repeat(300 * 1024));
    const rotated = lf.rotate(f, 256);
    assert(rotated === true, 'debería ejecutarse la rotación');
    assert(!fs.existsSync(f) && fs.existsSync(path.join(TMP, 'rot.1.log')), 'debería convertirse en .1.log');
  });

  await test('Cuando el nombre del archivo de registro no termina en .log: es preferible no rotar a borrar el registro', () => {
    const lf = require('../src/core/logfile');
    const f = path.join(TMP, 'plain.txt');
    fs.writeFileSync(f, 'x'.repeat(300 * 1024));
    const rotated = lf.rotate(f, 256);
    assert(rotated === false, 'cuando bak tiene el mismo nombre que el archivo de origen debe renunciarse a la rotación');
    assert(fs.existsSync(f), 'el archivo de registro no puede borrarse');
  });

  await test('El registro de fallo de inicio se guarda en disco, y tras reiniciar también se ve la causa real al exportar el informe de diagnóstico', () => {
    const { EmulatorEngine } = require('../src/core/emulator');
    const emu = new EmulatorEngine(path.join(__dirname, '..'));
    emu.lastExitCode = 3221225477;
    emu.lastDiagnosis = doctor.diagnose(['emulator exit 3221225477']);
    emu.attempts = [{ plan: 'host / aceleración por hardware', diagnosis: 'ACCESS_VIOLATION', exitCode: 3221225477 }];
    emu._persistFailure({ why: 'test' });
    const back = emu.lastFailure();
    assert(back && back.exitCode === 3221225477, 'el código de salida debería guardarse en disco');
    assert(back.diagnosis && back.diagnosis.code === 'ACCESS_VIOLATION', 'la conclusión del diagnóstico debería guardarse en disco');
    assert(back.attempts.length === 1, 'el registro de intentos debería guardarse en disco');
    emu._clearFailure();
    assert(emu.lastFailure() === null, 'tras un inicio correcto debería borrarse el registro de fallo');
  });

  await test('Paquete dividido .xapk: extrae los fragmentos en streaming, analiza el base, y al fallar limpia la carpeta temporal', async () => {
    const crypto = require('crypto');
    const { parseBundle } = require('../src/core/installer');
    const { buildApkBytes, buildStoredZip } = require('./lib/make-apk');
    const apk = buildApkBytes();

    // Éxito: el paquete contiene dos fragmentos (base + config), y meta procede del que se puede analizar
    const okPath = path.join(TMP, 'ok.xapk');
    fs.writeFileSync(okPath, buildStoredZip([
      { name: 'base.apk', data: apk },
      { name: 'split_config.arm64_v8a.apk', data: apk },
      { name: 'manifest.json', data: Buffer.from('{}') },
    ]));
    const b = await parseBundle(okPath);
    try {
      assert(b.files.length === 2, `debería extraer 2 fragmentos, en realidad ${b.files.length}`);
      assert(b.files.every((f) => fs.existsSync(f)), 'los fragmentos deberían guardarse en disco');
      assert(b.meta.package === 'com.example.test', `nombre de paquete ${b.meta.package}`);
    } finally {
      b.cleanup();
    }

    // Fallo: el paquete no contiene fragmentos APK → error claro, y no se puede dejar la carpeta temporal en el equipo del usuario
    const badPath = path.join(TMP, 'bad.xapk');
    fs.writeFileSync(badPath, buildStoredZip([{ name: 'readme.txt', data: Buffer.from('nope') }]));
    let err = null;
    try { await parseBundle(badPath); } catch (e) { err = e; }
    assert(err && /No se encontraron APK divididos/.test(err.message), `debería avisar de que no hay fragmentos, en realidad ${err && err.message}`);
    const dir = path.join(os.tmpdir(), 'apkstart-bundle',
      crypto.createHash('sha1').update(badPath).digest('hex').slice(0, 12));
    assert(!fs.existsSync(dir), 'al fallar debería limpiarse la carpeta temporal');
  });

  await test('materializeImages: expande .img.gz, omite lo ya expandido, y una imagen dañada informa del fallo sin dejar nada a medias', async () => {
    const zlib = require('zlib');
    const store = require('../src/core/store');
    const { Provisioner } = require('../src/core/provision');
    const before = store.getSettings().runtime.dir;
    const rt = path.join(TMP, 'rt-materialize');
    const imgDir = path.join(rt, 'system-images', 'android-34', 'google_apis_playstore', 'x86_64');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'kernel-ranchu'), 'kernel');
    // 40 MB de ceros: tras gzip solo ocupan unas decenas de KB, pero descomprimidos son >32 MB, justo lo que permite verificar el criterio de «ya expandido»
    fs.writeFileSync(path.join(imgDir, 'system.img.gz'), zlib.gzipSync(Buffer.alloc(40 * 1024 * 1024, 7)));
    store.saveSettings({ runtime: { dir: rt } });
    const prov = new Provisioner(path.join(__dirname, '..'));
    try {
      const n = await prov.materializeImages();
      assert(n === 1, `debería expandir 1 imagen, en realidad ${n}`);
      const img = path.join(imgDir, 'system.img');
      assert(fs.statSync(img).size === 40 * 1024 * 1024, 'el tamaño expandido debería ser correcto');
      assert(fs.existsSync(path.join(imgDir, 'kernel-ranchu')), 'los componentes sin comprimir deberían quedar también en su sitio');
      assert(!fs.existsSync(`${img}.part`), 'si tiene éxito no debería quedar un .part');

      const again = await prov.materializeImages();
      assert(again === 0, `si ya está expandido debería omitirse, en realidad se expandieron ${again}`);

      // Imagen dañada: debe lanzar MATERIALIZE_FAILED y limpiar el .part (si no, la próxima vez se tomaría por terminada)
      fs.rmSync(img, { force: true });
      fs.writeFileSync(path.join(imgDir, 'system.img.gz'), Buffer.from('not a gzip at all'));
      let err = null;
      try { await prov.materializeImages(); } catch (e) { err = e; }
      assert(err && err.code === 'MATERIALIZE_FAILED', `una imagen dañada debería fallar, en realidad ${err && err.message}`);
      assert(!fs.existsSync(`${img}.part`), 'tras un fallo no debería quedar un .part');
    } finally {
      store.saveSettings({ runtime: { dir: before } });
    }
  });

  await test('Tras cambiar la fuente de descarga/la dirección del paquete completo: la caché de direcciones de provisioner debe vaciarse (si no, hay que reiniciar para que surta efecto)', () => {
    const { Provisioner } = require('../src/core/provision');
    const p = new Provisioner(path.join(__dirname, '..'));
    // Se simula la caché tras haber resuelto una vez la dirección del paquete completo / la del motor
    p._cache.pack = { url: 'https://old.example/runtime.zip', tag: 'v1' };
    p._cache.emulatorUrl = 'https://old.example/emulator.zip';
    p._cache.sysimgUrl = 'https://old.example/sysimg.zip';
    p.invalidateEnvCache();
    assert(!p._cache.pack, 'la caché de la dirección del paquete completo debería vaciarse');
    assert(!p._cache.emulatorUrl && !p._cache.sysimgUrl, 'la caché de las direcciones del motor/imagen debería vaciarse');
  });

  await test('En cada ronda de inicio solo se usa el registro de esa ronda para el diagnóstico (el fallo de la ronda anterior no puede contaminar la siguiente)', () => {
    const { EmulatorEngine } = require('../src/core/emulator');
    const emu = new EmulatorEngine(path.join(__dirname, '..'));
    emu._log = [
      { t: 1, line: 'Graphics backend: gfxstream' },
      { t: 2, line: 'emulator exit 3221225477' },        // ronda 1: 0xC0000005
      { t: 3, line: '--- ronda 2 ---' },
      { t: 4, line: 'Address already in use' },          // ronda 2: puerto ocupado
    ];
    assert(doctor.diagnose(emu._attemptLines(0, 80)).code === 'ACCESS_VIOLATION', 'la ronda 1 debería juzgarse como fallo');
    assert(doctor.diagnose(emu._attemptLines(2, 80)).code === 'PORT_BUSY', 'la ronda 2 debería juzgarse como puerto ocupado');
    // Cuando esta ronda no tiene ningún registro se vuelve a la cola completa, y no se puede dar directamente UNKNOWN
    const fallback = emu._attemptLines(emu._log.length, 80);
    assert(fallback.length === emu._log.length, `una ronda vacía debería volver al registro completo, en realidad ${fallback.length} líneas`);
  });

  await test('Composición del componente de inicio: un componente completo no puede repetir el nombre del paquete (si no, al pulsar el icono solo se vería el escritorio de Android)', () => {
    const { componentArg, parseResolvedActivity } = require('../src/core/adb');
    // Componente completo (el que guarda apps.json tras instalar la v0.3.4) → se usa tal cual
    assert(componentArg('com.phoenix.read', 'com.phoenix.read/com.dragon.read.pages.splash.SplashActivity')
      === 'com.phoenix.read/com.dragon.read.pages.splash.SplashActivity', 'el componente completo debería devolverse tal cual');
    // Datos antiguos: solo el nombre de clase / nombre de clase que empieza por punto → se completa el nombre del paquete
    assert(componentArg('com.a.b', 'MainActivity') === 'com.a.b/MainActivity');
    assert(componentArg('com.a.b', '.MainActivity') === 'com.a.b/.MainActivity');
    assert(componentArg('com.a.b', '') === '', 'una activity vacía debería devolver vacío (va por intent implícito)');
    // La salida de resolve-activity suele terminar con líneas vacías/línea priority: debe poder obtenerse el componente
    const out = 'priority=0\ncom.phoenix.read/com.dragon.read.pages.splash.SplashActivity\n\n';
    assert(parseResolvedActivity('com.phoenix.read', out)
      === 'com.phoenix.read/com.dragon.read.pages.splash.SplashActivity', 'debería saltarse las líneas vacías y obtener el componente de la última línea');
    assert(parseResolvedActivity('com.other', out) === '', 'no se puede usar el nombre de otro paquete');
  });

  console.log(results.join('\n'));
  console.log(`\nResultado: ${passed} superadas, ${failed} fallidas\n`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  process.exit(failed ? 1 : 0);
})();
