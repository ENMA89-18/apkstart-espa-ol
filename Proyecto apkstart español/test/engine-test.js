'use strict';
/**
 * Pruebas del motor y de la cadena de autoarranque (no dependen de QEMU / adb / Android reales)
 * Cubre: descargador (incluida la reanudación), descompresión ZIP, comprobación del entorno, parámetros de inicio de QEMU, protocolo monitor
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');

// Se aísla la carpeta de datos de prueba, para no contaminar la configuración real del usuario
const TMP = path.join(os.tmpdir(), `apkstart-test-${Date.now()}`);
process.env.APPDATA = TMP;
fs.mkdirSync(path.join(TMP, 'apkstart'), { recursive: true });

let passed = 0;
let failed = 0;
const results = [];

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; results.push(`  ✓ ${name}`); })
    .catch((e) => { failed++; results.push(`  ✗ ${name}\n    ${e.message}`); });
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'aserción fallida'); }

(async () => {
  console.log('\n[download.js]');
  const { download, downloadParallel, head, sha256File } = require('../src/core/download');

  // Un servicio HTTP local simula la fuente de descarga (con reanudación por Range)
  const payload = Buffer.alloc(300 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;

  const server = http.createServer((req, res) => {
    if (req.url === '/big.bin') {
      const range = req.headers.range;
      if (range) {
        const start = Number(/bytes=(\d+)-/.exec(range)[1]);
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
          'Content-Length': payload.length - start,
        });
        return res.end(payload.subarray(start));
      }
      res.writeHead(200, { 'Content-Length': payload.length });
      return res.end(payload);
    }
    // Admite por completo Range con start-end (para la prueba de bloques en paralelo)
    if (req.url === '/ranged.bin') {
      server.rangeHits = (server.rangeHits || 0) + 1;
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
      if (!range) {
        res.writeHead(200, { 'Content-Length': payload.length, 'Accept-Ranges': 'bytes' });
        return res.end(payload);
      }
      const start = Number(range[1]);
      const end = Math.min(Number(range[2]), payload.length - 1);
      res.writeHead(206, {
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Content-Length': end - start + 1,
      });
      return res.end(payload.subarray(start, end + 1));
    }
    // Declara expresamente que no admite Range
    if (req.url === '/norange.bin') {
      res.writeHead(200, { 'Content-Length': payload.length, 'Accept-Ranges': 'none' });
      return res.end(payload);
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/big.bin' });
      return res.end();
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  await test('Descarga completa + seguir redirecciones', async () => {
    const dest = path.join(TMP, 'dl1.bin');
    await download(`http://127.0.0.1:${port}/redirect`, dest);
    assert(fs.statSync(dest).size === payload.length, 'el tamaño no coincide');
  });

  await test('Reanudación (ya existe un archivo a medias)', async () => {
    const dest = path.join(TMP, 'dl2.bin');
    fs.writeFileSync(dest, payload.subarray(0, 100000));
    let lastPercent = 0;
    await download(`http://127.0.0.1:${port}/big.bin`, dest, {
      onProgress: (p) => { lastPercent = p.percent; },
    });
    assert(fs.statSync(dest).size === payload.length, `tamaño tras reanudar ${fs.statSync(dest).size}`);
    assert(fs.readFileSync(dest).equals(payload), 'el contenido reanudado no coincide');
    assert(lastPercent > 50, 'no se informó del progreso');
  });

  await test('Sondeo HEAD + SHA256', async () => {
    const h = await head(`http://127.0.0.1:${port}/big.bin`);
    assert(h.size === payload.length, 'el tamaño de HEAD no coincide');
    const sum = await sha256File(path.join(TMP, 'dl1.bin'));
    assert(/^[0-9a-f]{64}$/.test(sum), 'formato sha256 anómalo');
  });

  await test('Un fallo de verificación SHA256 limpia el archivo', async () => {
    const dest = path.join(TMP, 'dl3.bin');
    let threw = false;
    try {
      await download(`http://127.0.0.1:${port}/big.bin`, dest, { expectSha256: 'deadbeef'.repeat(8) });
    } catch (_) { threw = true; }
    assert(threw, 'debería lanzar un error');
    assert(!fs.existsSync(dest), 'un fallo de verificación debería borrar el archivo');
  });

  await test('Descarga por bloques en paralelo: el contenido ensamblado de varias conexiones coincide', async () => {
    const dest = path.join(TMP, 'dl4.bin');
    server.rangeHits = 0;
    let maxPercent = 0;
    const r = await downloadParallel(`http://127.0.0.1:${port}/ranged.bin`, dest, {
      connections: 8,
      minChunk: 32 * 1024,
      onProgress: (p) => { maxPercent = Math.max(maxPercent, p.percent); },
    });
    assert(fs.readFileSync(dest).equals(payload), 'el contenido tras ensamblar los bloques no coincide');
    assert(r.parallel > 1, `no se activó el paralelismo: ${r.parallel}`);
    assert(server.rangeHits >= r.parallel, `pocas peticiones de bloque: ${server.rangeHits}`);
    assert(maxPercent > 0, 'no se informó del progreso');
  });

  await test('Cuando la fuente no admite Range se vuelve automáticamente a un solo flujo', async () => {
    const dest = path.join(TMP, 'dl5.bin');
    const r = await downloadParallel(`http://127.0.0.1:${port}/norange.bin`, dest, {
      connections: 8,
      minChunk: 32 * 1024,
    });
    assert(fs.readFileSync(dest).equals(payload), 'el contenido tras volver atrás no coincide');
    assert(!r.parallel, 'no debería ir en paralelo');
  });

  server.close();

  console.log('\n[provision.js]');
  const { Provisioner } = require('../src/core/provision');
  const store = require('../src/core/store');

  await test('La carpeta del entorno por defecto está bajo la carpeta de datos', async () => {
    const p = new Provisioner('C:/fake/app');
    assert(p.paths().root.startsWith(store.DATA_DIR), `ruta anómala: ${p.paths().root}`);
    assert(p.paths().qemuExe.endsWith('qemu-system-x86_64.exe'), 'ruta de qemu anómala');
    assert(p.paths().adbExe.endsWith('adb.exe'), 'ruta de adb anómala');
  });

  await test('Comprobación de entorno vacío: adb no está listo, la estructura de componentes está completa', async () => {
    const p = new Provisioner(path.join(TMP, 'nonexistent'));
    const env = await p.checkEnv();
    assert(env.adb.ok === false, 'adb no debería estar listo');
    // QEMU puede estar ya instalado a nivel de sistema (por ejemplo con winget en Program Files), y en ese caso debería encontrarse
    if (env.qemu.ok) assert(env.qemu.version, 'cuando qemu está listo debe llevar número de versión');
    assert(env.ready === false, 'no debería estar listo');
    assert(typeof env.hypervisor.whpx === 'boolean', 'falta la información del hipervisor');
  });

  await test('La descompresión ZIP integrada funciona', async () => {
    const { ZipArchive } = require('../src/core/zip');
    // Se construye un zip mínimo en modo stored
    const name = Buffer.from('platform-tools/adb.exe');
    const data = Buffer.from('fake-adb-binary');
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0);
    loc.writeUInt16LE(0, 8);
    loc.writeUInt32LE(data.length, 18);
    loc.writeUInt32LE(data.length, 14);
    loc.writeUInt16LE(name.length, 26);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt32LE(data.length, 20);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(46 + name.length, 12);
    eocd.writeUInt32LE(30 + name.length + data.length, 16);
    const zipPath = path.join(TMP, 'pt.zip');
    fs.writeFileSync(zipPath, Buffer.concat([loc, name, data, cen, name, eocd]));

    const out = path.join(TMP, 'unzip');
    const p = new Provisioner(TMP);
    await p.extractZip(zipPath, out);
    assert(fs.readFileSync(path.join(out, 'platform-tools', 'adb.exe')).toString() === 'fake-adb-binary', 'el contenido descomprimido no coincide');
    assert(new ZipArchive(fs.readFileSync(zipPath)).has('platform-tools/adb.exe'), 'lectura de zip anómala');
  });

  await test('Las url relativas del índice del SDK se completan como direcciones absolutas', async () => {
    const { absUrl, baseOf, SOURCES } = require('../src/core/provision');
    // repository2-3.xml (emulator) es relativa a la raíz del repositorio
    assert(absUrl('emulator-windows_x64-16847572.zip') === `${baseOf(SOURCES.sdkIndex)}emulator-windows_x64-16847572.zip`,
      'no se completó la ruta relativa de emulator');
    // El índice sys-img es relativo a sys-img/android/, y no se puede componer por error con la raíz del repositorio
    const sysBase = baseOf(SOURCES.sysImgIndexes[0]);
    assert(sysBase.endsWith('/sys-img/android/'), `carpeta base de sys-img anómala: ${sysBase}`);
    assert(absUrl('x86_64-30_r11.zip', sysBase) === 'https://dl.google.com/android/repository/sys-img/android/x86_64-30_r11.zip',
      'ruta relativa de sys-img mal completada');
    // Las direcciones absolutas se devuelven tal cual
    assert(absUrl('https://example.com/a.zip') === 'https://example.com/a.zip', 'se reescribió una dirección absoluta');
  });

  await test('Las direcciones de emulator / imagen del sistema resueltas son URL absolutas descargables', async () => {
    const p = new Provisioner(TMP);
    const emuUrl = await p.resolveEmulatorUrl();
    const imgUrl = await p.resolveSysimgUrl();
    for (const u of [emuUrl, imgUrl]) {
      assert(/^https?:\/\//i.test(u), `no es una URL absoluta: ${u}`);
      assert(/\.zip$/i.test(u), `no es un paquete zip: ${u}`);
    }
    assert(/windows_x64/i.test(emuUrl), `la plataforma del paquete de emulator no es la correcta: ${emuUrl}`);
  });

  await test('La configuración del AVD usa arquitectura de 64 bits (x86_64 no puede recortarse a x86)', async () => {
    const { EmulatorEngine } = require('../src/core/emulator');
    const emu = new EmulatorEngine(TMP);
    const r = emu.ensureAvd({ memoryMB: 2048, cores: 2 });
    const cfg = fs.readFileSync(path.join(r.avdDir, 'config.ini'), 'utf8');
    assert(/^hw\.cpu\.arch=x86_64$/m.test(cfg), `hw.cpu.arch debería ser x86_64, en realidad: ${cfg.match(/^hw\.cpu\.arch=.*$/m)}`);
    assert(/^abi\.type=x86_64$/m.test(cfg), 'abi.type debería ser x86_64');
    assert(/^image\.sysdir\.1=\S*system-images\//m.test(cfg), 'falta image.sysdir.1');
  });

  await test('Traducción de la causa del fallo de instalación: NO_MATCHING_ABIS da una guía comprensible', async () => {
    const { friendlyInstallError } = require('../src/core/adb');
    const out = friendlyInstallError(
      'Performing Streamed Install\nadb.exe: failed to install x.apk: '
      + 'Failure [INSTALL_FAILED_NO_MATCHING_ABIS: Failed to extract native libraries, res=-113]',
    );
    assert(out.includes('bibliotecas nativas ARM'), `debería explicar el problema de las bibliotecas nativas ARM: ${out}`);
    assert(out.includes('INSTALL_FAILED_NO_MATCHING_ABIS'), 'debería conservar el código de error original');
    const other = friendlyInstallError('Failure [INSTALL_FAILED_INVALID_APK: x]');
    assert(other.includes('dañado') || other.includes('incompleto'), `un error desconocido también debería ser legible: ${other}`);
  });

  await test('Verificación de imagen: distingue ISO9660 válida / dañada / sin terminar de descargar', async () => {
    const p = new Provisioner(TMP);
    const mk = (file, size, writeMagic) => {
      const fd = fs.openSync(file, 'w');
      fs.ftruncateSync(fd, size);
      if (writeMagic) {
        fs.writeSync(fd, Buffer.from([1]), 0, 1, 0x8000);
        fs.writeSync(fd, Buffer.from('CD001', 'latin1'), 0, 5, 0x8001);
      }
      fs.closeSync(fd);
      return file;
    };

    const good = mk(path.join(TMP, 'good.iso'), 450 * 1024 * 1024, true);
    const a = p.inspectIso(good);
    assert(a.ok && a.iso9660, `una ISO válida se juzgó inválida: ${a.reason}`);

    const broken = mk(path.join(TMP, 'broken.iso'), 450 * 1024 * 1024, false);
    const b = p.inspectIso(broken);
    assert(!b.ok && /ISO9660/.test(b.reason), `la imagen dañada no fue interceptada: ${JSON.stringify(b)}`);

    const partial = mk(path.join(TMP, 'partial.iso'), 2 * 1024 * 1024, true);
    const c = p.inspectIso(partial);
    assert(!c.ok && /no se completó/.test(c.reason), `la imagen sin terminar de descargar no fue interceptada: ${JSON.stringify(c)}`);

    for (const f of [good, broken, partial]) fs.rmSync(f, { force: true });
  });

  await test('Análisis de la lista stat remota (mtime real, para evitar retransmisiones infinitas)', async () => {
    const { parseStatList } = require('../src/core/adb');
    const rows = parseStatList('1794309868|1234|./a.txt\n1794309900|99|./sub/b.png');
    assert(rows && rows.length === 2, `cantidad analizada anómala: ${JSON.stringify(rows)}`);
    assert(rows[0].rel === 'a.txt' && rows[0].size === 1234, 'campos de la primera fila incorrectos');
    assert(rows[1].rel === 'sub/b.png', 'ruta relativa de la subcarpeta incorrecta');
    assert(rows[1].mtime === 1794309900000, 'mtime no se convirtió a milisegundos');
    assert(parseStatList('ls: /nope: No such file') === null, 'una salida que no es de stat debería devolver null para poder retroceder');
    assert(Array.isArray(parseStatList('')) && parseStatList('').length === 0, 'una carpeta vacía debería devolver un array vacío');
  });

  console.log('\n[engine.js]');
  const { Runtime } = require('../src/core/engine');

  await test('Parámetros de inicio de QEMU: el modo de instalación monta el ISO y arranca desde la unidad óptica', async () => {
    const rt = new Runtime(TMP);
    rt._hv = { whpx: true };
    store.saveSettings({
      runtime: { isoPath: 'C:/img/android.iso', diskPath: 'C:/img/disk.qcow2' },
      engine: { memoryMB: 4096, cores: 4 },
    });
    const args = rt.buildArgs({ install: true }).join(' ');
    assert(args.includes('-cdrom C:/img/android.iso'), 'falta -cdrom');
    assert(/order=d/.test(args), 'debería arrancar desde la unidad óptica');
    assert(/accel=whpx/.test(args), 'debería usar WHPX');
    assert(/-cpu host/.test(args), 'WHPX debería usar la CPU host');
    assert(/hostfwd=tcp:127\.0\.0\.1:5555-:5555/.test(args), 'falta la redirección del puerto adb');
    assert(args.includes('-monitor tcp:127.0.0.1:5556'), 'falta monitor');
    assert(/-m 4096/.test(args), 'parámetro de memoria incorrecto');
  });

  await test('Parámetros de inicio de QEMU: el inicio normal arranca desde el disco', async () => {
    const rt = new Runtime(TMP);
    rt._hv = { whpx: false };
    const args = rt.buildArgs({ install: false }).join(' ');
    assert(!args.includes('-cdrom'), 'no debería montar el ISO');
    assert(/order=c/.test(args), 'debería arrancar desde el disco duro');
    assert(/accel=tcg/.test(args), 'sin WHPX debería volver a TCG');
    assert(/-cpu max/.test(args), 'TCG debería usar la CPU max');
    assert(args.includes('if=virtio,format=qcow2'), 'parámetros de disco incorrectos');
  });

  await test('El modo headless oculta la ventana de la máquina virtual', async () => {
    const rt = new Runtime(TMP);
    rt._hv = { whpx: false };
    const args = rt.buildArgs({ headless: true }).join(' ');
    assert(args.includes('-display none'), 'no debería haber ventana');
  });

  await test('Protocolo monitor de QEMU: handshake y envío de comandos', async () => {
    // Se simula el monitor de QEMU: al conectar responde "(qemu) " y, al recibir un comando, responde ok
    const srv = net.createServer((sock) => {
      sock.write('QEMU 8.2.0 monitor - type \'help\' for more information\r\n(qemu) ');
      sock.on('data', (d) => {
        srv.lastCmd = d.toString().trim();
        sock.write('ok\r\n(qemu) ');
      });
    });
    await new Promise((r) => srv.listen(5556, '127.0.0.1', r));

    const rt = new Runtime(TMP);
    await rt.monitorCmd('system_powerdown');
    assert(srv.lastCmd === 'system_powerdown', `lo recibido en realidad: ${srv.lastCmd}`);
    await new Promise((r) => srv.close(r));
  });

  await test('Si el sistema no está instalado, ensure devuelve needsSetup', async () => {
    store.saveSettings({ runtime: { installed: false }, engine: { mode: 'builtin' } });
    const rt = new Runtime(TMP);
    // Se usa un adb falso para garantizar que isOnline falle rápido
    const r = await rt.ensure({ onLog: () => {} });
    assert(r.ok === false, 'no debería estar listo');
    assert(['provision', 'install'].includes(r.needsSetup), `needsSetup=${r.needsSetup}`);
  });

  await test('Cuando coinciden el precalentamiento y un clic solo se lanza una vez el entorno (idempotente, sin arrancar dos máquinas)', async () => {
    const rt = new Runtime(TMP);
    rt.provisioner.checkEnv = async () => ({ adb: { ok: true }, emulator: { ok: true }, sysimg: { ok: true } });
    rt.emulator.setPriority = async () => 0;
    let calls = 0;
    rt._ensureInner = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 60));
      return { ok: true, engine: 'emulator' };
    };
    // El precalentamiento (se ejecuta solo a los 4 segundos de iniciar) y el usuario abriendo una aplicación (ensure) pueden ocurrir a la vez
    const [a, b] = await Promise.all([rt.prewarm({}), rt.ensure({})]);
    assert(calls === 1, `el arranque subyacente se disparó ${calls} veces, debería lanzar una sola máquina emulada`);
    assert(a && a.ok && b && b.ok, 'los dos caminos deberían obtener un resultado de listo');
  });

  await test('Criterio de arranque listo: hay que esperar a boot_completed + gestor de paquetes', async () => {
    const rt = new Runtime(TMP);
    const calls = [];
    const fake = {
      isOnline: async () => true,
      connect: async () => true,
      shell: async (cmd) => {
        calls.push(cmd);
        if (cmd.includes('sys.boot_completed')) return '1';
        if (cmd.includes('pm path android')) return 'package:/system/framework/framework-res.apk';
        return '';
      },
    };
    const r = await rt.waitAndroidReady(fake, 5000, () => {});
    assert(r.ok, 'debería juzgarse como listo');
    assert(calls.some((c) => c.includes('sys.boot_completed')), 'no se comprobó boot_completed');
    assert(calls.some((c) => c.includes('pm path android')), 'no se comprobó el gestor de paquetes');
  });

  await test('Cuando el sistema no ha terminado de arrancar devuelve la fase (kernel)', async () => {
    const rt = new Runtime(TMP);
    const fake = { isOnline: async () => true, connect: async () => true, shell: async () => '0' };
    const r = await rt.waitAndroidReady(fake, 1200, () => {});
    assert(!r.ok && r.stage === 'kernel', `debería detenerse en la fase kernel: ${JSON.stringify(r)}`);
  });

  console.log('\n[provision.js imagen de compatibilidad / versión completa]');

  await test('playImageInfo verifica la integridad de la imagen de compatibilidad API 34', async () => {
    const dir = path.join(TMP, 'apkstart', 'runtime', 'system-images', 'android-34', 'google_apis_playstore', 'x86_64');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'kernel-ranchu'), 'k');
    const prov = new Provisioner(path.join(__dirname, '..'));
    fs.writeFileSync(path.join(dir, 'system.img'), Buffer.alloc(64));
    assert(!prov.playImageInfo().ok, 'una imagen demasiado pequeña no debería juzgarse como lista');
    fs.writeFileSync(path.join(dir, 'system.img'), Buffer.alloc(301 * 1024 * 1024));
    const info = prov.playImageInfo();
    assert(info.ok && info.api === '34' && info.tag === 'google_apis_playstore', `debería juzgarse lista la imagen de compatibilidad API 34: ${JSON.stringify(info)}`);
  });

  await test('Los recursos de marca de la versión completa y la entrada de contacto de Douyin están en su sitio', async () => {
    const root = path.join(__dirname, '..');
    assert(fs.existsSync(path.join(root, 'src', 'ui', 'assets', 'douyin-qr.jpg')), 'falta la imagen del código QR de Douyin');
    assert(fs.existsSync(path.join(root, 'build', 'fetch-runtime.js')), 'falta el script de ensamblado del entorno de la versión completa');
    const html = fs.readFileSync(path.join(root, 'src', 'ui', 'index.html'), 'utf8');
    assert(html.includes('douyin-qr.jpg'), 'la sección «Acerca de» no hace referencia al QR de Douyin');
    assert(html.includes('https://v.douyin.com/9TIIxVCANig/'), 'falta el enlace a la página de Douyin');
  });

  console.log(results.join('\n'));
  console.log(`\nResultado: ${passed} superadas, ${failed} fallidas\n`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  process.exit(failed ? 1 : 0);
})();
