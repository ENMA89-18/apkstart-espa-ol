'use strict';
/**
 * Autocomprobación del entorno (no necesita abrir la interfaz)
 *
 *   npm run selftest                 # solo revisa el entorno existente
 *   npm run selftest -- --apk a.apk  # recorre además instalar → iniciar → captura → carpeta compartida
 *
 * Uso: una vez instalado Android, confirma con un solo comando que la cadena «doble clic para instalar una aplicación, ventana independiente, intercambio de datos»
 * se cumple de verdad en la máquina actual, y cuando hay un problema permite localizarlo en un paso concreto.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const store = require('../src/core/store');
const { Runtime } = require('../src/core/engine');
const { Sharer } = require('../src/core/sharer');
const { parseApk } = require('../src/core/apk');

const argv = process.argv.slice(2);
const argOf = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : '';
};
const APK = argOf('--apk');
// Vacío = se sigue el camino del producto, lanzando automáticamente el entorno integrado y usando un serial dinámico; solo si se indica se conecta a un dispositivo externo
const SERIAL = argOf('--serial') || '';

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  const mark = ok === null ? '○' : ok ? '✓' : '✗';
  console.log(`  ${mark} ${name}${detail ? `  —  ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function step(name, fn) {
  process.stdout.write('');
  try {
    const detail = await fn();
    record(name, true, detail || '');
    return true;
  } catch (e) {
    record(name, e && e.skipped ? null : false, e.message);
    return false;
  }
}

(async () => {
  console.log('\nAutocomprobación del entorno de ApkStart');
  console.log(`Dispositivo: ${SERIAL}`);
  console.log('─'.repeat(64));

  console.log('\n[Componentes]');
  const runtime = new Runtime(path.join(__dirname, '..'));
  const prov = runtime.provisioner;

  let env = null;
  await step('adb disponible', async () => {
    env = await prov.checkEnv();
    if (!env.adb.ok) throw new Error('adb no está instalado, ejecuta primero «Completar todo»');
    return `v${env.adb.version}`;
  });
  await step('Android Emulator listo', async () => {
    if (!env.emulator.ok) throw new Error('El motor del entorno no está instalado, ejecuta primero «Completar todo»');
    return `v${env.emulator.version}`;
  });
  await step('Imagen del sistema completa', async () => {
    if (!env.sysimg.ok) throw new Error(env.sysimg.note || 'falta la imagen');
    return `Android ${env.sysimg.api} · ${(env.sysimg.size / 1073741824).toFixed(2)}GB`;
  });
  record('Aceleración por hardware', env.accel.ok ? true : null,
    env.accel.ok ? env.accel.note : 'vuelve automáticamente a la emulación por software (funciona, pero es claramente lenta)');

  console.log('\n[Dispositivo]');
  let client = runtime.client(SERIAL || undefined);
  const online = await step('Entorno listo', async () => {
    if (SERIAL) {
      await client.connect().catch(() => false);
      if (!await client.isOnline()) throw new Error(`El dispositivo externo no está en línea: ${SERIAL}`);
      return SERIAL;
    }
    const r = await runtime.ensure({ onLog: () => {} });
    if (!r.ok) throw new Error(r.error || 'entorno no disponible');
    client = r.client;
    return client.serial;
  });

  if (!online) {
    console.log('\nDispositivo no listo, se omiten los elementos siguientes.');
  } else {
    await step('Versión de Android', async () => {
      const [ver, sdk, abi] = await Promise.all([
        client.androidVersion(), client.sdkInt(), client.shell('getprop ro.product.cpu.abi').catch(() => ''),
      ]);
      if (!ver) throw new Error('no se puede leer la versión del sistema');
      return `Android ${ver} (API ${sdk}) · ${String(abi).trim()}`;
    });
    await step('Resolución de pantalla', async () => {
      const s = await client.wmSize();
      if (!s) throw new Error('wm size no devuelve nada');
      return `${s.width}×${s.height}`;
    });
    await step('Ventana independiente freeform', async () => {
      const ok = await client.ensureFreeform();
      if (!ok) throw new Error('No se puede activar freeform (puede que el sistema no admita varias ventanas)');
      return 'Activado';
    });

    console.log('\n[Carpeta compartida]');
    await step('Sincronización bidireccional', async () => {
      const sharer = new Sharer(runtime);
      await client.shellMkdir(store.getSettings().deviceSharedDir);
      const localDir = store.getSettings().sharedDir;
      fs.mkdirSync(localDir, { recursive: true });
      const probe = path.join(localDir, `selftest-${Date.now()}.txt`);
      const payload = `apkstart selftest ${new Date().toISOString()}`;
      fs.writeFileSync(probe, payload);

      const up = await sharer.sync();
      if (up.errors && up.errors.length) throw new Error(up.errors[0]);
      const remote = `${store.getSettings().deviceSharedDir}/${path.basename(probe)}`;
      const back = await client.shell(`cat "${remote}" 2>/dev/null`);
      if (!String(back).includes('apkstart selftest')) throw new Error('equipo → dispositivo no sincronizado');

      const reverse = path.join(localDir, `selftest-from-device-${Date.now()}.txt`);
      await client.shell(`echo device-side > "${store.getSettings().deviceSharedDir}/${path.basename(reverse)}"`);
      await sharer.sync();
      if (!fs.existsSync(reverse) || !fs.readFileSync(reverse, 'utf8').includes('device-side')) {
        throw new Error('dispositivo → equipo no sincronizado');
      }
      fs.rmSync(probe, { force: true });
      fs.rmSync(reverse, { force: true });
      await client.shell(`rm -f "${remote}"`);
      return 'subida + bajada correctas';
    });

    if (APK) {
      console.log('\n[Cadena de la aplicación]');
      let meta = null;
      await step('Analizar APK', async () => {
        meta = parseApk(APK);
        return `${meta.label} (${meta.package} v${meta.versionName})`;
      });
      if (meta) {
        await step('Instalar en el dispositivo', async () => {
          await client.install(APK);
          const installed = await client.isInstalled(meta.package);
          if (!installed) throw new Error('pm path no encontró el paquete');
          return 'pm path verificado';
        });
        await step('Inicio en ventana independiente', async () => {
          await client.startApp(meta.package, meta.launchActivity, { freeform: true });
          await sleep(4000);
          const top = await client.shell('dumpsys activity activities | grep -E "mResumedActivity|topResumedActivity"');
          if (!String(top).includes(meta.package)) throw new Error('la aplicación no está en primer plano');
          return meta.package;
        });
        await step('Captura de pantalla', async () => {
          const png = await client.screenshot();
          const out = path.join(__dirname, '..', 'test', 'out');
          fs.mkdirSync(out, { recursive: true });
          const file = path.join(out, 'selftest.png');
          fs.writeFileSync(file, png);
          if (png.length < 4096) throw new Error('el contenido de la captura es anómalo');
          return file;
        });
      }
    } else {
      console.log('\n[Cadena de la aplicación] no se indicó --apk, se omite');
    }
  }

  // El entorno que lanza la propia autocomprobación hay que detenerlo de forma activa: si no, las tuberías stdio de los procesos hijo del emulator
  // mantienen vivo el bucle de eventos de Node, y el comando parece «colgado»
  if (!SERIAL && runtime.emulator.running()) {
    await runtime.stop({}).catch(() => {});
  }

  const failed = results.filter((r) => r.ok === false);
  console.log('\n' + '─'.repeat(64));
  console.log(`Resultado: ${results.filter((r) => r.ok === true).length} superadas, ${failed.length} fallidas, `
    + `${results.filter((r) => r.ok === null).length} omitidas`);
  if (failed.length) {
    console.log('Elementos fallidos:');
    failed.forEach((f) => console.log(`  · ${f.name}：${f.detail}`));
    process.exit(1);
  }
  console.log('Todas las comprobaciones superadas ✅\n');
  process.exit(0);
})().catch((e) => {
  console.error('\nLa autocomprobación terminó de forma anómala:', e.message);
  process.exit(1);
});
