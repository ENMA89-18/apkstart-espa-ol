'use strict';
/**
 * Prueba de arranque real (se puede omitir por defecto; se ejecuta a mano con `npm run test:boot`)
 *
 * Con un ISO Alpine virt de 61 MB recorre los parámetros de inicio reales del producto:
 *   crear un disco virtual qcow2 → arrancar desde la unidad óptica → confirmar por el puerto serie que se llega al espacio de usuario → apagado ordenado
 *
 * Objetivo: lo que más se equivoca en la capa del motor es «los parámetros parecen correctos pero en una máquina real no arranca» (tipo de machine, accel,
 * orden de arranque, disco virtio, apagado ACPI). Aquí se fija con un QEMU real y un guest real.
 * No necesita imagen de Android ni aceleración por hardware.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// Se aísla la carpeta de datos: nunca se deben escribir en la configuración real del usuario las rutas de imagen/disco de la prueba
process.env.APPDATA = path.join(os.tmpdir(), `apkstart-boot-test-${Date.now()}`);
fs.mkdirSync(path.join(process.env.APPDATA, 'apkstart'), { recursive: true });

const store = require('../src/core/store');
const { Runtime } = require('../src/core/engine');
const { downloadParallel } = require('../src/core/download');

const ISO_URL = 'https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.20/releases/x86_64/alpine-virt-3.20.3-x86_64.iso';
const WORK = path.join(os.tmpdir(), 'apkstart-boot');
const ISO = path.join(WORK, 'alpine-virt.iso');
const DISK = path.join(WORK, 'boot-test.qcow2');
const SERIAL = path.join(WORK, 'serial.log');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(`  ${m}`);

async function ensureIso() {
  if (fs.existsSync(ISO) && fs.statSync(ISO).size > 50 * 1024 * 1024) return;
  fs.mkdirSync(WORK, { recursive: true });
  log('Descargando el ISO Alpine virt (unos 61 MB)…');
  await downloadParallel(ISO_URL, ISO, { connections: 8, minChunk: 4 * 1024 * 1024 });
}

(async () => {
  console.log('\n[Prueba de arranque real]');
  const runtime = new Runtime(path.join(__dirname, '..'));
  const env = await runtime.provisioner.checkEnv();
  if (!env.qemu.ok) {
    console.error('  Omitido: QEMU no está instalado');
    process.exit(0);
  }
  log(`QEMU ${env.qemu.version} · ${env.qemu.path}`);

  await ensureIso();
  log(`ISO ${(fs.statSync(ISO).size / 1048576).toFixed(0)}MB`);

  // 1) qemu-img crea el disco (verifica además la cadena de herramientas createDisk del producto)
  const img = path.join(path.dirname(env.qemu.path), 'qemu-img.exe');
  try { fs.rmSync(DISK, { force: true }); } catch (_) { /* ignore */ }
  const { execFileSync } = require('child_process');
  execFileSync(img, ['create', '-f', 'qcow2', DISK, '2G'], { windowsHide: true });
  log(`Disco virtual ${(fs.statSync(DISK).size / 1024).toFixed(0)}KB (disperso)`);

  // 2) Con los parámetros de inicio reales del producto
  runtime._hv = env.hypervisor;
  store.saveSettings({
    runtime: { isoPath: ISO, diskPath: DISK },
    engine: { memoryMB: 1024, cores: 2 },
  });
  const args = runtime.buildArgs({ install: true, headless: true });
  args.push('-serial', `file:${SERIAL}`, '-no-reboot');
  try { fs.rmSync(SERIAL, { force: true }); } catch (_) { /* ignore */ }

  log(`Iniciando: ${args.filter((a) => !a.includes('=')).slice(0, 8).join(' ')} …`);
  const proc = spawn(env.qemu.path, args, { stdio: 'ignore', windowsHide: true });
  let exited = false;
  proc.on('exit', () => { exited = true; });

  // 3) Se espera a que el guest llegue al espacio de usuario (que aparezca el prompt de login por el puerto serie significa que el arranque fue correcto)
  const start = Date.now();
  let booted = false;
  while (Date.now() - start < 180000) {
    if (exited) break;
    if (fs.existsSync(SERIAL)) {
      const txt = fs.readFileSync(SERIAL, 'latin1');
      if (/login:/i.test(txt)) { booted = true; break; }
    }
    await sleep(2000);
  }

  const elapsed = ((Date.now() - start) / 1000).toFixed(0);
  if (!booted) {
    const tail = fs.existsSync(SERIAL) ? fs.readFileSync(SERIAL, 'latin1').slice(-600) : '(sin salida por el puerto serie)';
    console.error(`  ✗ Falló el arranque (${elapsed}s):\n${tail}`);
    try { proc.kill(); } catch (_) { /* ignore */ }
    process.exit(1);
  }
  log(`✓ el guest llegó al espacio de usuario (${elapsed}s)`);

  // 4) Apagado ordenado: primero system_powerdown y, si se agota el tiempo, quit (es justo el comportamiento de stop() del producto)
  let graceful = false;
  try {
    await runtime.monitorCmd('system_powerdown');
    for (let i = 0; i < 20; i++) {
      if (exited) { graceful = true; break; }
      await sleep(500);
    }
    if (!exited) {
      log('el guest no respondió al apagado ACPI, se usa quit (el producto también lo hace así como respaldo)…');
      await runtime.monitorCmd('quit');
      for (let i = 0; i < 10; i++) {
        if (exited) break;
        await sleep(300);
      }
    }
  } catch (e) {
    log(`monitor anómalo: ${e.message}`);
  }
  if (!exited) { try { proc.kill(); } catch (_) { /* ignore */ } }
  log(exited ? `✓ máquina virtual cerrada (${graceful ? 'apagado ordenado ACPI' : 'respaldo quit'})` : '✗ falló el cierre de la máquina virtual');

  try { fs.rmSync(DISK, { force: true }); } catch (_) { /* ignore */ }
  console.log(`\nResultado: ${exited ? 'superado' : 'fallo'}\n`);
  process.exit(exited ? 0 : 1);
})().catch((e) => {
  console.error('  Anomalía:', e.message);
  process.exit(1);
});
