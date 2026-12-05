'use strict';
/**
 * Verificación de extremo a extremo de «al abrir una aplicación Android solo aparece la ventana de la aplicación Android»:
 *   1) Con un APPDATA de sandbox se inicia un ApkStart real, y `--apk` instala un APK de prueba (se lanzará el emulador);
 *   2) Después `--launch <nombre-del-paquete>` abre la aplicación;
 *   3) Durante todo el proceso se enumeran las ventanas visibles de nivel superior: no se permite que aparezcan la ventana principal del emulador (Android Emulator - …) ni las ventanas de consola
 *      de qemu / netsimd; la ventana de la aplicación debe aparecer (lo que demuestra que embed funcionó y la imagen está dentro de la ventana).
 *
 * Uso: node tools/check-launch-clean.js [apkPath]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { WinAgent } = require('../src/core/agent');

const ROOT = path.join(__dirname, '..');
// Igual que las otras dos pruebas de ventanas, admite indicar desde fuera la carpeta del entorno/datos (el entorno del usuario suele estar en la unidad D)
const ENGINE = path.resolve(process.env.APKSTART_RUNTIME || path.join(ROOT, 'engine'));
const AVD_DIR = process.env.APKSTART_AVD_HOME || '';
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const APK = process.argv[2] || path.join(os.tmpdir(), 'fdroid.apk');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const bad = (w) => {
  const t = String(w.title || '').toLowerCase();
  const c = String(w.cls || '');
  const isConsole = c.indexOf('ConsoleWindowClass') >= 0 || c.indexOf('CASCADIA_HOSTING') >= 0;
  if (isConsole) return t.indexOf('emulator') >= 0 || t.indexOf('netsim') >= 0 || t.indexOf('qemu') >= 0;
  return t.indexOf('android emulator') >= 0;
};

function launch(args, sandbox) {
  const env = { ...process.env, APPDATA: sandbox };
  delete env.ELECTRON_RUN_AS_NODE;
  const p = spawn(ELECTRON, ['.', ...args], {
    cwd: ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.stdout.on('data', () => {});
  p.stderr.on('data', () => {});
  return p;
}

(async () => {
  if (!fs.existsSync(APK)) throw new Error(`No se encuentra el APK de prueba: ${APK}`);
  const sandbox = path.join(os.tmpdir(), `apk-launch-${Date.now()}`);
  const appData = path.join(sandbox, 'apkstart');
  fs.mkdirSync(appData, { recursive: true });
  fs.writeFileSync(path.join(appData, 'settings.json'), JSON.stringify({
    runtime: { dir: ENGINE, avdDir: AVD_DIR }, engine: { prewarm: true },
  }));

  const agent = new WinAgent();
  await agent.ensure();
  await agent.scope([ENGINE]);

  let pass = true;
  const check = (c, m) => { console.log(`${c ? '✓' : '✗'} ${m}`); if (!c) pass = false; };

  // ---- 1) Instalación ----
  console.log('— Instalando el APK (la primera vez hay que arrancar en frío el emulador, unos 40~90 segundos)…');
  let p = launch(['--apk', APK], sandbox);
  let pkg = '';
  for (let i = 0; i < 240; i += 1) {
    await sleep(1000);
    try {
      const apps = JSON.parse(fs.readFileSync(path.join(appData, 'apps.json'), 'utf8')).apps || [];
      if (apps.length && apps[0].package) { pkg = apps[0].package; break; }
    } catch (_) { /* aún no se ha escrito */ }
    if (p.exitCode !== null) break;
  }
  check(!!pkg, `Instalación completada: ${pkg || '(tiempo agotado)'}`);
  // Hay que esperar a que la primera instancia **salga de verdad** antes de lanzar la segunda: si el bloqueo de instancia única sigue ahí, la segunda saldrá al instante,
  // y el síntoma es «la ventana nunca aparece» en lugar de un fallo de inicio (se comprobó en la práctica, y costó mucho encontrarlo).
  try { p.kill(); } catch (_) { /* ignore */ }
  for (let i = 0; i < 30 && p.exitCode === null; i += 1) await sleep(500);
  await sleep(2000);

  if (!pkg) {
    agent.dispose();
    console.log('\nResultado: fallo (no se llegó a instalar la aplicación, se omite lo siguiente)');
    process.exit(1);
  }

  // ---- 2) Abrir la aplicación ----
  console.log('— Abriendo la aplicación…');
  p = launch(['--launch', pkg], sandbox);
  let leaked = 0;
  let sawAppWin = false;
  const titles = new Set();
  // Arranque en frío 23 s + inicio de la aplicación ~17 s, se dejan 120 segundos de sobra; antes 60 segundos daba falsos fallos en máquinas lentas
  for (let i = 0; i < 240; i += 1) {
    await sleep(500);
    const r = await agent.call({ cmd: 'windows' }, 5000).catch(() => null);
    const list = ((r && r.list) || []);
    for (const w of list) if (w.title) titles.add(w.title);
    const hit = list.filter(bad);
    if (hit.length) {
      leaked += hit.length;
      console.log(`[${((i + 1) * 0.5).toFixed(1)}s] Ventanas anómalas visibles:`, JSON.stringify(hit));
    }
    // Ventana de la aplicación = una ventana normal que tiene título y no es del emulador/consola
    if (!sawAppWin) {
      sawAppWin = list.some((w) => {
        const t = String(w.title || '');
        return t && !bad(w) && !/ApkStart|WorkBuddy|Microsoft|Program Manager|设置|Configuración|Settings|Edge|输入体验|Experiencia de entrada/.test(t);
      });
      if (sawAppWin) console.log(`[${((i + 1) * 0.5).toFixed(1)}s] La ventana de la aplicación ha aparecido`);
    }
    if (sawAppWin && i > 40) break;
  }

  check(leaked === 0, `Las ventanas del emulador/consola nunca son visibles (acumulado ${leaked} veces)`);
  check(sawAppWin, `La ventana de la aplicación ha aparecido (lo que demuestra que la imagen está incrustada en la ventana y no es una ventana independiente del emulador)`);
  console.log('  Títulos de ventanas visibles:', JSON.stringify([...titles].slice(0, 12)));
  if (!pass) {
    console.log('--- final de app.log ---');
    try {
      const log = fs.readFileSync(path.join(appData, 'logs', 'app.log'), 'utf8').trim().split('\n');
      console.log(log.slice(-12).join('\n'));
    } catch (_) { console.log('(no hay app.log)'); }
  }

  try { p.kill(); } catch (_) { /* ignore */ }
  agent.dispose();
  await sleep(1500);
  if (pass) {
    try { fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 }); } catch (_) { /* ignore */ }
  } else {
    console.log(`  El sandbox se conserva en: ${sandbox}`);
  }
  console.log('');
  console.log(`Resultado: ${pass ? 'superado' : 'fallo'}`);
  process.exit(pass ? 0 : 1);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
