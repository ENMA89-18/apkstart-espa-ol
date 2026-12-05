'use strict';
/**
 * Proceso principal de ApkStart
 * Responsabilidades: ventana / bandeja / instancia única / despacho de línea de comandos (doble clic en un apk, inicio desde acceso directo del escritorio) / IPC
 */
const { app, BrowserWindow, ipcMain, dialog, Tray, Menu, shell, nativeImage, screen, globalShortcut } = require('electron');
const fs = require('fs');
const path = require('path');

const store = require('./core/store');
const { Runtime } = require('./core/engine');
const { Installer } = require('./core/installer');
const { Sharer } = require('./core/sharer');
const { parseApk } = require('./core/apk');
const { drawAppIcon } = require('./core/png');

// Logo de marca (generado por build/render-logo.js); si falta, se recurre al icono antiguo dibujado por programa
const LOGO_DIR = path.join(__dirname, 'ui', 'assets');
const LOGO_FILE = path.join(LOGO_DIR, 'logo.png');
const APPICON_FILE = path.join(LOGO_DIR, 'appicon.ico');
function loadBrandIcon(size) {
  try {
    if (fs.existsSync(LOGO_FILE)) {
      const img = nativeImage.createFromPath(LOGO_FILE);
      return size ? img.resize({ width: size, height: size, quality: 'best' }) : img;
    }
  } catch (_) { /* se recurre al icono dibujado por programa */ }
  return nativeImage.createFromBuffer(drawAppIcon(size || 256));
}
const assoc = require('./core/assoc');
const windowctl = require('./core/windowctl');
const display = require('./core/display');
const { WinAgent } = require('./core/agent');
const pointer = require('./core/pointer');
const { AppWindow, TITLEBAR_H } = require('./core/appwin');
const { NotifyBridge } = require('./core/notify');
const { AndroidSettings } = require('./core/android');
const { Updater } = require('./core/updater');
const leftovers = require('./core/leftovers');

// En Windows, con la ventana tapada, capturePage devuelve un fotograma antiguo; las capturas automatizadas necesitan desactivar el cálculo de oclusión
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

/**
 * Cuando la unidad del sistema está casi llena, mueve la caché propia de Chromium (Cache / GPUCache / Local Storage …)
 * a la unidad donde está la «carpeta de datos de Android».
 * Por defecto esas cachés se escriben en %APPDATA%\apkstart — con solo unos cientos de MB libres en C, incluso el inicio puede fallar,
 * y el usuario suele haber movido ya los datos de Android a otra unidad mientras la caché sigue ocupando C.
 * Hay que establecerlo antes de app ready; después no tiene efecto.
 */
function relocateUserDataIfCrowded() {
  try {
    const doctor = require('./core/doctor');
    const freeMB = doctor.freeDiskMB(store.DATA_DIR);
    const avd = String(store.getSettings().runtime.avdDir || '').trim();
    if (!avd) return;
    const avdFree = doctor.freeDiskMB(avd);
    if (freeMB >= 2048 || avdFree <= freeMB * 2) return;
    const target = path.join(avd, 'appdata');
    fs.mkdirSync(target, { recursive: true });
    app.setPath('userData', target);
  } catch (_) { /* si no se puede colocar, se mantiene el valor por defecto; no afecta al inicio */ }
}
relocateUserDataIfCrowded();

// La ventana de la aplicación incrusta el emulador con SetParent como subventana. Chromium usa por defecto
// una capa semitransparente de DirectComposition (Intermediate D3D Window /
// WS_EX_NOREDIRECTIONBITMAP) para dibujar la página; DWM la compone a nivel de ventana
// y tapa directamente la subventana incrustada — el síntoma es «la pantalla está toda negra pero Android sí está funcionando».
// La interfaz exterior solo tiene una barra de título de 38 px y una máscara de inicio, así que la composición por software va sobrada;
// al desactivar la aceleración por hardware, Chromium dibuja directamente en el HWND y la jerarquía de subventanas por fin surte efecto.
// Para comparar el efecto, se puede iniciar con APKSTART_HWACCEL=1.
if (process.env.APKSTART_HWACCEL !== '1') app.disableHardwareAcceleration();

const APP_ROOT = path.join(__dirname, '..');
const IS_DEV = process.argv.includes('--dev');

/**
 * Registro ligero en archivo: una vez empaquetada la app no hay consola; si algo falla, el usuario puede enviar app.log.
 * Solo registra los puntos clave y las excepciones; en el camino normal, ni miles de líneas lo desbordarían.
 */
function appLog(line) {
  try {
    const dir = path.join(store.DATA_DIR, 'logs');
    const limit = store.getSettings().engine.logLimitKB || 2048;
    require('./core/logfile').append(path.join(dir, 'app.log'), `${new Date().toISOString()} ${line}`, limit);
  } catch (_) { /* un fallo del registro no debe afectar al flujo principal */ }
}
process.on('uncaughtException', (e) => appLog(`UNCAUGHT ${e && (e.stack || e.message)}`));
process.on('unhandledRejection', (e) => appLog(`REJECT ${e && (e.stack || e.message || e)}`));

/**
 * Toma automática del control en la versión completa (entorno integrado):
 * El paquete de distribución trae junto a ApkStart.exe una carpeta runtime/ (emulator + platform-tools + AEHD + imagen de compatibilidad ARM).
 * En el primer inicio (cuando aún no existe settings.json) se apunta runtime.dir directamente a ella y se activa el modo de compatibilidad,
 * de modo que el usuario no necesita descargar ni configurar nada, y funciona nada más instalar. Después puede volver a la versión en línea desde Ajustes.
 */
function bootstrapBundledRuntime() {
  try {
    const exeDir = path.dirname(process.execPath);
    // La versión portátil coloca el entorno junto al exe; el portable de electron-builder extrae los recursos a
    // resources/, y el exe del proceso y resources están al mismo nivel, así que se miran varias ubicaciones candidatas.
    const candidates = [
      path.join(exeDir, 'runtime'),
      path.join(path.dirname(exeDir), 'runtime'),
      path.join(process.resourcesPath || '', 'runtime'),
      path.join(process.resourcesPath || '', 'app', 'runtime'),
    ];
    // El entorno integrado solo exige «un emulator + cualquier imagen de sistema completa», sin fijar la versión de API:
    // la versión de un solo archivo puede traer una imagen AOSP más pequeña, y fijar API34 haría que se juzgue erróneamente que no hay entorno.
    const hasImage = (dir) => {
      const root = path.join(dir, 'system-images');
      let apis = [];
      try { apis = fs.readdirSync(root); } catch (_) { return false; }
      for (const api of apis) {
        let tags = [];
        try { tags = fs.readdirSync(path.join(root, api)); } catch (_) { continue; }
        for (const tag of tags) {
          let abis = [];
          try { abis = fs.readdirSync(path.join(root, api, tag)); } catch (_) { continue; }
          for (const abi of abis) {
            const d = path.join(root, api, tag, abi);
            // En la versión de un solo archivo la imagen se guarda comprimida (system.img.xz / .gz) y se descomprime en el primer inicio.
            // Si aquí solo se aceptara system.img, «el paquete trae una imagen» se juzgaría como «no la trae» y se iría a descargar por la red.
            const hasSys = ['system.img', 'system.img.xz', 'system.img.gz']
              .some((f) => fs.existsSync(path.join(d, f)));
            if (hasSys && fs.existsSync(path.join(d, 'kernel-ranchu'))) return true;
          }
        }
      }
      return false;
    };
    const bundled = candidates.find((dir) =>
      fs.existsSync(path.join(dir, 'emulator', 'emulator.exe')) && hasImage(dir));
    if (!bundled) return;

    const s = store.getSettings();
    // La versión antigua solo tomaba el control cuando settings.json no existía: si el usuario instalaba primero la versión en línea y luego descomprimía la completa,
    // se quedaba siempre en el asistente de despliegue de «faltan componentes». Ahora se toma el control siempre que la carpeta actual del entorno no tenga emulator.
    const explicit = String(s.runtime.dir || '').trim();
    const current = explicit || path.join(store.DATA_DIR, 'runtime');
    const currentExe = path.join(current, 'emulator', 'emulator.exe');
    // Cuando la versión portátil se mueve/actualiza (se descomprime en una carpeta nueva), settings sigue guardando la ruta antigua:
    // solo hay que aceptar el «runtime bajo la carpeta del EXE de esta ejecución»; si no, se seguirían usando los componentes del paquete antiguo
    // (se comprobó en la práctica: al emulator del paquete antiguo le faltaba emulator-check → falló la detección de aceleración → se volvió a la emulación por software TCG).
    const sameTree = path.resolve(current).toLowerCase()
      .startsWith(path.resolve(exeDir).toLowerCase());
    const currentOk = fs.existsSync(currentExe) && sameTree;
    // Una carpeta elegida por el propio usuario (fuera del árbol del EXE, por ejemplo D:\ApkStartRuntime u otra unidad)
    // se respeta siempre: puede que la eligiera justo para ahorrar espacio en C o para que varias versiones portátiles compartan un mismo entorno.
    // La versión antigua la sobrescribía aquí incondicionalmente con el runtime integrado junto al exe, y el síntoma era
    // «cambié la carpeta de datos del entorno en Ajustes y aun así descarga en la carpeta antigua / AppData» (issue #23).
    if (explicit && !sameTree && fs.existsSync(currentExe)) {
      if (s.engine.gpuMode === 'swiftshader_indirect' || s.engine.memoryMB === 4096) {
        store.saveSettings({ engine: { gpuMode: 'auto', autoMemory: true, memoryMB: 0, cores: 0 } });
      }
      return;
    }
    // Si ya hay un entorno utilizable (incluida la versión en línea), se respeta: los datos de usuario del AVD están en esa carpeta y no se pueden mover a escondidas
    if (currentOk) {
      // pero aun así se vuelven a activar los parámetros automáticos; los valores fijos antiguos de 4G/4 núcleos/modo de GPU obsoleto no pueden seguir usándose
      if (s.engine.gpuMode === 'swiftshader_indirect' || s.engine.memoryMB === 4096) {
        store.saveSettings({ engine: { gpuMode: 'auto', autoMemory: true, memoryMB: 0, cores: 0 } });
      }
      return;
    }
    // El modo de compatibilidad solo se activa si el paquete trae una imagen de Google Play; la imagen AOSP trae bibliotecas nativas x86_64
    let playBundled = false;
    try {
      const root = path.join(bundled, 'system-images');
      for (const api of fs.readdirSync(root)) {
        for (const tag of fs.readdirSync(path.join(root, api))) {
          if (/playstore|google_apis/i.test(tag)) playBundled = true;
        }
      }
    } catch (_) { /* se ignora */ }
    store.saveSettings({
      runtime: { dir: bundled, compatImage: playBundled },
      engine: { gpuMode: 'auto', autoMemory: true },
    });
  } catch (_) { /* si falla la toma de control no se bloquea el inicio; se pasa a la guía en línea */ }
}
bootstrapBundledRuntime();

// En escenarios automatizados como la captura de humo se omite la detección del registro (para no depender de reg.exe)
const NO_SHELL_PROBE = process.argv.includes('--smoke') || process.env.APKSTART_NO_SHELL_PROBE === '1';
const ICON_PNG = loadBrandIcon().toPNG();

let mainWindow = null;
let tray = null;
let runtime = null;
// «Qué ventanas cuentan como nuestras» se asigna en whenReady (véase agentScope). Se coloca a nivel de módulo porque
// runLaunch / el temporizador de precalentamiento se definen antes que ese código, y un const de su cierre no es visible fuera de su ámbito.
let armAgent = async () => ({ ok: false });
let installer = null;
let sharer = null;
let quitting = false;
let winAgent = null;
let appWin = null;
let notifier = null;
let androidSet = null;
let updater = null;
let updateBusy = false;
let updateInfo = null;

// ---------------- Análisis de la línea de comandos ----------------

function parseArgs(argv) {
  const args = argv.slice(IS_DEV ? 2 : 1).filter((a) => !a.startsWith('--allow-file-access'));
  const out = { apk: null, launch: null, silent: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--launch') {
      // Electron mete en argv sus propios interruptores y la ruta de la app; solo se aceptan nombres de paquete con forma com.foo.bar
      const v = args.slice(i + 1).find((x) => x && /^[a-zA-Z][\w]*(\.[\w]+)+$/.test(x));
      if (v) { out.launch = v; out.silent = true; }
    } else if (a === '--silent' || a === '--autostart') out.silent = true;
    else if (/\.(apk|xapk|apks)$/i.test(a) && !a.startsWith('--')) out.apk = a;
  }
  return out;
}

/** Chromium puede decodificar WebP, nativeImage no; se usa una ventana oculta para convertir el icono del APK a PNG */
let decodeWindow = null;
async function decodeIcon(raw) {
  if (!decodeWindow || decodeWindow.isDestroyed()) {
    decodeWindow = new BrowserWindow({ show: false, width: 2, height: 2, skipTaskbar: true });
    await decodeWindow.loadURL('about:blank');
  }
  const mime = /^RIFF/.test(raw.toString('ascii', 0, 4)) ? 'image/webp' : 'image/png';
  const js = `(async () => {
    const img = new Image();
    img.src = 'data:${mime};base64,${raw.toString('base64')}';
    await img.decode();
    const s = Math.min(256, Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas'); c.width = s; c.height = s;
    c.getContext('2d').drawImage(img, 0, 0, s, s);
    return c.toDataURL('image/png');
  })()`;
  const url = await decodeWindow.webContents.executeJavaScript(js);
  return Buffer.from(String(url).split(',')[1] || '', 'base64');
}

/** Inicio con Windows: activado por defecto, el usuario no necesita marcarlo en Ajustes */
function applyAutoStart() {
  if (!app.isPackaged) return; // en desarrollo no se escribe en el registro
  const on = !!store.getSettings().autoStart;
  try {
    // Hay que dar name explícitamente; si no, la entrada de inicio del registro se llamaría "electron.app.Electron"
    app.setLoginItemSettings({
      openAtLogin: on,
      name: 'ApkStart',
      path: process.execPath,
      args: ['--autostart'],
    });
    // Se elimina la entrada que dejó una versión antigua (sin name) para evitar un doble inicio
    app.setLoginItemSettings({ openAtLogin: false, name: 'electron.app.Electron' });
  } catch (_) { /* se ignora si una directiva de grupo lo prohíbe */ }
}

// ---------------- Modo de pantalla: completa adaptable / ventana vertical ajustable ----------------

function displaySettings() { return store.getSettings().display || {}; }

function screenRect() {
  const d = screen.getPrimaryDisplay();
  const a = d.workArea || d.bounds;
  return { x: a.x || 0, y: a.y || 0, w: a.width || 1920, h: a.height || 1080 };
}

let currentAppPkg = null;
let wheelRouter = null;
const deviceSize = { value: null };

/** La inyección de la rueda necesita conocer la resolución del lado Android; se cachea una vez y se invalida al girar la pantalla o reiniciar el entorno */
async function getDeviceSize() {
  if (deviceSize.value) return deviceSize.value;
  try { deviceSize.value = await runtime.client().wmSize(); } catch (_) { /* el entorno aún no ha arrancado */ }
  if (!deviceSize.value || !deviceSize.value.width || !deviceSize.value.height) {
    const p = portraitSize();
    deviceSize.value = { width: p.w, height: p.h };
  }
  return deviceSize.value;
}

function portraitSize() {
  const d = displaySettings();
  return display.portraitSize(d.portrait || '540x960');
}

/** Tras cambiar en Ajustes la asignación del ratón, sincroniza de inmediato la configuración del gancho según el foco de la ventana actual */
function refreshPointerMapping() {
  if (appWin && appWin.isOpen) appWin.refreshPointer();
  else if (winAgent && winAgent.hooked) winAgent.setHook(false).catch(() => {});
}

/**
 * Girar = cambiar el tamaño del panel físico y reiniciar el emulador.
 *
 * Es la única forma de obtener una pantalla horizontal «derecha + a pantalla completa» (las otras tres vías ya se probaron y fallan):
 *   - wm size: solo cambia la resolución lógica; el LCD físico sigue siendo vertical -> la imagen queda tumbada 90° y ocupa solo una franja arriba a la izquierda;
 *   - wm density: el tamaño del framebuffer no cambia -> la imagen no llena la ventana y, al maximizar, queda un gran espacio vacío a la derecha;
 *   - adb emu rotate: solo gira el contenido de la imagen; el sistema sigue siendo vertical.
 * Solo cambiando hw.lcd.width/height a horizontal y reiniciando, Qt abre la ventana con un panel horizontal y la imagen sale derecha y a pantalla completa.
 */
async function restartForOrientation(landscape) {
  if (!appWin || !appWin.isOpen) return false;
  const pkg = appWin.pkg;
  store.saveSettings({ display: { landscape: !!landscape } });
  send('runtime:log', landscape ? 'Cambiando a horizontal: reiniciando el entorno Android…' : 'Volviendo a vertical: reiniciando el entorno Android…');
  try {
    // Primero se separa la ventana incrustada, para no dejar una ventana negra en el escritorio durante el reinicio
    try { await appWin.agent.detach(); } catch (_) { /* ignore */ }
    await runtime.stop({ graceful: false }).catch(() => {});
    appLog(`rotate -> landscape=${landscape} restarting runtime`);
    const rt = await runtime.ensure({
      onLog: (m) => { send('runtime:log', m); appLog(`  rt ${m}`); },
    });
    if (!rt || !rt.ok) return false;
    await runtime.waitForNetwork({ onLog: () => {}, timeoutMs: 25000 }).catch(() => null);
    if (pkg) {
      const app = store.getApp(pkg);
      if (app) {
        await rt.client.install(app.apkPath).catch(() => {});
        await rt.client.startApp(app.package, app.activity, {}).catch(() => {});
      }
    }
    await new Promise((r) => setTimeout(r, 1500));
    const embedded = await appWin.embed().catch(() => false);
    if (!embedded) {
      setTimeout(() => { if (appWin.isOpen) appWin.embed().catch(() => {}); }, 1500);
      setTimeout(() => { if (appWin.isOpen) appWin.embed().catch(() => {}); }, 4000);
    }
    appWin.scheduleFit(6);
    return true;
  } catch (e) {
    appLog(`rotate restart failed: ${e && e.message}`);
    return false;
  }
}

/** Abre (o reutiliza) esa «una aplicación, una ventana limpia» */
function openAppWindow(pkg, tip) {
  const rec = store.getApp(pkg);
  const land = !!displaySettings().landscape;
  const p0 = portraitSize();
  appWin.open({
    pkg,
    label: (rec && rec.label) || pkg,
    iconPath: rec && rec.icoPath,
    // En horizontal la ventana se abre con proporción horizontal; si no, meter una imagen horizontal en una ventana vertical deja amplios bordes negros
    portrait: land ? { w: p0.h, h: p0.w } : p0,
    fullscreen: displaySettings().mode === 'fullscreen',
  });
  appWin.setIcon(rec && rec.icoPath);
  // Al abrir se inicializa con la orientación guardada (la orientación del panel físico se decide en doctor.lcdFor)
  appWin.setState({
    tip: tip || 'Iniciando el entorno Android…',
    ready: false,
    landscape: !!displaySettings().landscape,
  });
  currentAppPkg = pkg;
}

async function toggleDisplayMode() {
  const next = store.saveSettings({
    display: { mode: displaySettings().mode === 'fullscreen' ? 'window' : 'fullscreen' },
  });
  const full = next.display.mode === 'fullscreen';
  if (appWin && appWin.isOpen) {
    if (full) appWin.win.maximize();
    else appWin.win.unmaximize();
    appWin.scheduleFit(6);
    // Pantalla completa = horizontal: se cambia el panel físico y se reinicia el entorno; si no, solo se agranda la imagen vertical y queda un gran espacio vacío a la derecha
    if (!!displaySettings().landscape !== full) {
      appWin.rotate(restartForOrientation).catch(() => {});
    }
  }
  return next.display.mode;
}

/** En el primer uso instala de una vez adb / emulator / imagen del sistema, sin dividirlo en 1~5 pasos */
let deploying = false;
async function autoDeploy({ force = false } = {}) {
  if (deploying || !store.getSettings().autoDeploy) return { ok: false, error: 'skipped' };
  // Enfriamiento tras fallo de descarga: antes, mientras checkEnv() siguiera echando en falta componentes, cada inicio de ApkStart volvía a
  // descargar el paquete de 1,5 GB del entorno, y el usuario veía «descarga repetida sin parar».
  // Tras un fallo se anota una marca de tiempo y durante 30 minutos no se reintenta automáticamente; cuando el usuario pulsa manualmente «Completar todo»,
  // force=true permite reintentar al instante. Si tiene éxito o se fuerza a mano, se borra el enfriamiento.
  const COOLDOWN_MS = 30 * 60 * 1000;
  const lastFail = Number(store.getSettings().runtime.deployFailedAt || 0);
  if (!force && lastFail && Date.now() - lastFail < COOLDOWN_MS) {
    appLog(`autoDeploy en enfriamiento (último fallo el ${new Date(lastFail).toISOString()}); se omite el reintento automático`);
    return { ok: false, error: 'cooldown', cooldown: true, until: lastFail + COOLDOWN_MS };
  }
  deploying = true;
  const progress = (p) => send('provision:progress', { ...p, component: p.component || 'all' });
  let succeeded = false;
  try {
    const env = await runtime.provisioner.checkEnv();
    const needEngine = !env.emulator.ok || !env.sysimg.ok;
    // La versión ligera usa primero «el paquete completo del entorno en el GitHub de este proyecto»: un solo archivo con emulator + imagen del sistema,
    // con la fuente de descarga y la de actualización unificadas en GitHub (en China es mucho más estable que dl.google.com).
    // Si no se puede obtener el paquete completo (sin red / aún no se ha publicado ese recurso / limitación de peticiones), se instala pieza a pieza desde la fuente oficial.
    if (needEngine && store.getSettings().runtime.preferGithubRuntime !== false) {
      try {
        progress({ message: 'Descargando el entorno desde GitHub…' });
        await runtime.provisioner.installRuntimePack(progress);
        const afterPack = await runtime.provisioner.checkEnv();
        if (afterPack.emulator.ok && afterPack.sysimg.ok) {
          succeeded = true;
          return { ok: true, source: 'github' };
        }
        progress({ message: 'El paquete del entorno está incompleto; se completa desde la fuente oficial…' });
      } catch (e) {
        progress({ message: `Entorno de GitHub no disponible (${e.message}); se usa la fuente oficial…` });
      }
    }
    if (!env.adb.ok) {
      progress({ message: 'Preparando adb…' });
      await runtime.provisioner.installAdb(progress);
    }
    if (!env.emulator.ok) {
      progress({ message: 'Preparando el entorno Android…' });
      await runtime.provisioner.installEmulator(progress);
    }
    if (!env.sysimg.ok) {
      progress({ message: 'Preparando la imagen del sistema Android…' });
      await runtime.provisioner.installSystemImage(progress);
    }
    const after = await runtime.provisioner.checkEnv();
    succeeded = !!(after.adb.ok && after.emulator.ok && after.sysimg.ok);
    return { ok: succeeded };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    // Solo un «fallo real» entra en enfriamiento; si el despliegue tiene éxito se borra el registro de fallos anterior.
    try {
      store.saveSettings({ runtime: { deployFailedAt: succeeded ? 0 : Date.now() } });
    } catch (_) { /* si no se pueden escribir los ajustes, no afecta al resultado de esta vez */ }
    deploying = false;
  }
}

function launcherInfo() {
  if (app.isPackaged) {
    return { target: process.execPath, args: '', cwd: path.dirname(process.execPath) };
  }
  return { target: process.execPath, args: `"${APP_ROOT}"`, cwd: APP_ROOT };
}

/** Copia recursivamente el contenido de una carpeta (best-effort, no borra el origen; sirve para trasladar de una vez los archivos antiguos al cambiar la ruta de la carpeta compartida) */
function copyDirContents(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    try {
      if (entry.isDirectory()) copyDirContents(s, d);
      else fs.copyFileSync(s, d);
    } catch (_) { /* el fallo de un archivo no afecta al resto */ }
  }
}

/** Activa con permisos de administrador una característica opcional de Windows (como VirtualMachinePlatform / HypervisorPlatform) */
function enableWindowsFeature(feature) {
  return new Promise((resolve) => {
    const inner = `Enable-WindowsOptionalFeature -Online -FeatureName '${feature}' -NoRestart -All`;
    const ps = `Start-Process -FilePath powershell.exe -Verb RunAs -Wait `
      + `-ArgumentList @('-NoProfile','-NonInteractive','-Command',${JSON.stringify(inner)})`;
    const { spawn } = require('child_process');
    const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    proc.on('exit', (code) => resolve({ ok: code === 0, restart: true, code }));
    proc.on('error', () => resolve({ ok: false, error: 'No se pudo iniciar PowerShell' }));
  });
}

// ---------------- Ventana principal ----------------

function createWindow({ show = true } = {}) {
  mainWindow = new BrowserWindow({
    width: 1140,
    height: 740,
    minWidth: 900,
    minHeight: 560,
    show: false,
    backgroundColor: '#f7f8fa',
    frame: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#f7f8fa', symbolColor: '#2b3138', height: 44 },
    icon: nativeImage.createFromBuffer(ICON_PNG),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'ui', 'index.html'));
  if (show) mainWindow.once('ready-to-show', () => mainWindow.show());

  // En las pruebas de humo, los errores del proceso de renderizado se imprimen en stdout: si la interfaz sale en blanco o los botones no responden,
  // lo más probable es que, tras cambiar algún id, app.js haya lanzado una excepción que en una ejecución normal no se ve.
  if (process.argv.includes('--smoke')) {
    mainWindow.webContents.on('console-message', (_e, level, message, line, source) => {
      if (level >= 2) console.log(`[renderer] ${message} (${String(source).split('/').pop()}:${line})`);
    });
  }

  // Los enlaces externos siempre se entregan al navegador del sistema (cuenta oficial/GitHub, etc.); nunca se deja que la ventana de la aplicación navegue
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith('file://')) return;
    e.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  });

  mainWindow.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    mainWindow.hide();
    notify('ApkStart sigue ejecutándose en segundo plano', 'Haz clic en el icono de la bandeja para volver a abrirlo; con clic derecho en la bandeja puedes salir.');
  });

  if (IS_DEV) mainWindow.webContents.openDevTools({ mode: 'detach' });
  return mainWindow;
}

function showWindow() {
  if (!mainWindow) createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function notify(title, body) {
  if (store.getSettings().notifyOnInstall === false) return;
  try {
    const { Notification } = require('electron');
    if (Notification.isSupported()) new Notification({ title, body, icon: nativeImage.createFromBuffer(ICON_PNG) }).show();
  } catch (_) { /* ignore */ }
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

// ---------------- Bandeja ----------------

function buildTray() {
  const icon = loadBrandIcon(16);
  try {
    tray = new Tray(icon);
  } catch (_) {
    return;
  }
  const refresh = () => {
    const apps = store.getApps().slice(0, 8);
    const menu = Menu.buildFromTemplate([
      { label: 'Abrir ApkStart', click: () => showWindow() },
      { type: 'separator' },
      ...(apps.length
        ? apps.map((a) => ({ label: a.label, click: () => runLaunch(a.package) }))
        : [{ label: 'Aún no hay aplicaciones instaladas', enabled: false }]),
      { type: 'separator' },
      {
        label: displaySettings().mode === 'fullscreen' ? 'Volver a ventana vertical' : 'Pantalla completa (adaptada a la pantalla)',
        click: () => { toggleDisplayMode(); },
      },
      { label: 'Recrear accesos directos del escritorio y del menú Inicio', click: () => { installer.ensureShortcuts().catch(() => {}); } },
      { label: 'Sincronizar carpeta compartida', click: () => sharer.sync() },
      { label: 'Ajustes', click: () => { showWindow(); send('ui:navigate', 'settings'); } },
      {
        label: updateInfo && updateInfo.hasUpdate ? `Nueva versión disponible: ${updateInfo.tag}` : 'Buscar actualizaciones',
        click: async () => {
          showWindow();
          send('ui:navigate', 'settings');
          const info = await updater.check().catch(() => null);
          if (info) { updateInfo = info; send('update:state', info); }
          if (info && info.hasUpdate && info.asset) {
            const r = await dialog.showMessageBox(mainWindow || undefined, {
              type: 'question',
              title: 'Nueva versión disponible',
              message: `ApkStart ${info.tag} ya está publicada; la versión actual es la v${app.getVersion()}. ¿Actualizar ahora?`,
              detail: (info.notes || '').slice(0, 600),
              buttons: ['Actualizar ahora', 'Más tarde'],
              defaultId: 0,
              cancelId: 1,
            });
            if (r.response === 0) runUpdate();
          } else if (info && !info.hasUpdate) {
            notify('Ya tienes la última versión', `ApkStart v${app.getVersion()}`);
          }
        },
      },
      { type: 'separator' },
      {
        label: 'Salir',
        click: async () => {
          try { appWin.close({ keepApp: true }); } catch (_) { /* ignore */ }
          quitting = true;
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(menu);
  };
  tray.setToolTip('ApkStart — ejecutor de aplicaciones Android');
  // La convención de la bandeja de Windows es que un solo clic abra la ventana principal (el doble clic, por supuesto, también).
  // Antes solo se enlazaba double-click, y al hacer un solo clic no pasaba nada, así que el usuario creía que el icono de la bandeja estaba roto.
  // El menú solo aparece con el clic derecho, así que aquí showWindow con un solo clic no entra en conflicto con el menú.
  tray.on('click', () => showWindow());
  tray.on('double-click', () => showWindow());
  refresh();
  setInterval(refresh, 5000).unref?.();
}

// ---------------- Acciones principales ----------------

let installBusy = null;   // ruta del archivo que se está instalando: hacer doble clic repetido en un APK pasa por second-instance, y no puede instalarse en paralelo
let lastInstallErr = { msg: '', at: 0 };

async function runInstall(filePath) {
  showWindow();
  // Si ese mismo paquete ya se está instalando (el usuario pulsó varias veces el icono / lo arrastró varias veces) → se avisa una sola vez, sin repetir la instalación
  if (installBusy) {
    if (installBusy === filePath) {
      send('toast', { type: 'info', message: 'Este APK se está instalando; espera un momento…' });
      return { ok: false, error: 'Instalación en curso' };
    }
    send('toast', { type: 'info', message: 'Ya hay una instalación en curso; espera a que termine.' });
    return { ok: false, error: 'Ya hay una instalación en curso' };
  }
  installBusy = filePath;
  send('install:start', { file: filePath });
  try {
    const result = await installer.install(filePath, (p) => send('install:progress', p));
    send('install:done', result);
    // El icono de escritorio recién creado debe hacer que el Explorador se actualice al instante; si no, el usuario creerá que «no se creó el acceso directo»
    windowctl.refreshShell().catch(() => {});
    notify('Instalación completada', `${result.app.label} instalada${result.app.shortcutPath ? '; acceso directo del escritorio creado' : ''}`);
    return result;
  } catch (e) {
    send('install:error', { message: e.message, file: filePath });
    if (e.needsSetup) send('ui:navigate', 'setup');
    // El mismo error solo muestra una notificación del sistema cada 8 segundos: en reintentos consecutivos no se llena de avisos la esquina inferior derecha
    const now = Date.now();
    if (e.message !== lastInstallErr.msg || now - lastInstallErr.at > 8000) {
      lastInstallErr = { msg: e.message, at: now };
      // Con la ventana en primer plano el usuario ya ve el aviso en la interfaz, así que no hace falta mostrar además una notificación del sistema
      if (!mainWindow || !mainWindow.isVisible() || mainWindow.isMinimized()) {
        notify('Error de instalación', e.message.slice(0, 120));
      }
    }
    throw e;
  } finally {
    installBusy = null;
  }
}

/**
 * Descarga e instala la nueva versión, y después el script update-apply se encarga de «reemplazar + reiniciar».
 * La interfaz y el menú de la bandeja comparten este mismo camino.
 */
async function runUpdate() {
  if (updateBusy) return { ok: false, error: 'Actualización en curso' };
  updateBusy = true;
  const sendProgress = (p) => send('update:progress', p);
  try {
    const info = updateInfo && updateInfo.hasUpdate ? updateInfo : await updater.check();
    updateInfo = info;
    if (!info.hasUpdate) return { ok: false, error: 'Ya es la última versión' };
    if (!info.asset) {
      shell.openExternal(info.htmlUrl || Updater.repoUrl()).catch(() => {});
      return { ok: false, error: 'Esta versión no tiene un paquete instalable directamente; se abrió la página de publicaciones de GitHub', manual: true };
    }
    sendProgress({ stage: 'download', percent: 0, message: 'Preparando la descarga…' });
    const job = await updater.prepare(info);
    sendProgress({ stage: 'apply', percent: 100, message: 'Reemplazando el programa y reiniciando…' });
    updater.apply(job);
    // Se da un momento a la interfaz para mostrar «a punto de reiniciar» y luego se sigue el flujo normal de salida (before-quit oculta la ventana del emulador)
    setTimeout(() => { quitting = true; app.quit(); }, 900);
    return { ok: true, version: info.version, mode: job.mode };
  } catch (e) {
    sendProgress({ stage: 'error', percent: 0, message: e.message });
    return { ok: false, error: e.message };
  } finally {
    updateBusy = false;
  }
}

async function runLaunch(pkg) {
  const t0 = Date.now();
  const mark = (s) => appLog(`launch ${pkg} ${s} +${Date.now() - t0}ms`);
  appLog(`launch start ${pkg}`);
  try {
    // 1) Primero se abre la «ventana de la aplicación» y se muestra la animación de inicio: durante todo el proceso no se ve el escritorio de Android ni la ventana del emulador
    openAppWindow(pkg, 'Iniciando el entorno Android…');
    // En la fase de arranque se ocultan la ventana principal del emulador + las ventanas de consola negras de qemu / netsimd, para que no aparezca ningún destello.
    // La supresión es residente (tras embed salta automáticamente la ventana incrustada; véase appwin.embed).
    // Aquí hay que hacer await: si se sigue sin esperar a que la supresión surta efecto, la ventana negra asomará en el instante de inicio.
    if (winAgent) { try { await armAgent(winAgent); } catch (_) { /* ignore */ } }
    if (mainWindow && mainWindow.isVisible() && !IS_DEV) mainWindow.hide();

    const r = await installer.launch(pkg, {
      onLog: (m) => { send('runtime:log', m); appLog(`  rt ${m}`); },
      onMark: mark,
      beforeStart: async (rt) => {
        mark('engine ready');
        appWin.setState({ tip: 'Abriendo la aplicación…' });
        // Inmersivo + animaciones desactivadas + bloqueo de pantalla plegado: se hace una sola vez, y después cada inicio entra al instante
        await rt.client.prepareForeground().catch(() => {});
        mark('foreground ready');
      },
    });
    mark('app started');

    // 2) Solo cuando la aplicación realmente sigue viva se incrusta la imagen en la ventana (si no, el usuario vería un destello del escritorio o de la página de fallo)
    const embedded = await appWin.embed();
    if (!embedded) appLog(`embed failed: ${appWin.lastEmbedError || 'unknown'}`);
    mark(`embedded=${embedded}`);
    // Una vez incrustada, se saca la ventana de debajo de las demás. Si no, las ventanas superiores (navegador, etc.) taparían la imagen de Android
    // y el usuario vería «pantalla negra / imagen que no llena», además de no poder hacer clic en la aplicación (todo lo absorbe la ventana superior).
    // Se pone topmost un instante y se quita enseguida: solo se usa el «siempre visible» una vez para subir el orden Z al frente, sin acaparar la capa superior de forma prolongada.
    if (appWin.isOpen) {
      try {
        appWin.win.show();
        appWin.win.setAlwaysOnTop(true);
        appWin.win.moveTop();
        appWin.win.focus();
        setTimeout(() => {
          if (appWin.isOpen) {
            try { appWin.win.setAlwaysOnTop(false); } catch (_) { /* la ventana ya se cerró */ }
          }
        }, 700);
      } catch (_) { /* puede que la ventana se acabe de cerrar */ }
    }
    appWin.setState({ ready: true, tip: '' });
    // Si la incrustación falla (la ventana del emulador aún no está creada) se reintenta dos veces más: lo que el usuario ve es una ventana negra,
    // y reponerla en segundo plano la devuelve a la normalidad sin que el usuario tenga que reabrirla a mano.
    if (!embedded) {
      setTimeout(() => { if (appWin.isOpen) appWin.embed().catch(() => {}); }, 1500);
      setTimeout(() => { if (appWin.isOpen) appWin.embed().catch(() => {}); }, 4000);
    }
    // Sesión de contenedor: el entorno ya está listo; aquí solo se hace «recorte por aplicación + activar el sondeo en segundo plano»,
    // sin volver a arrancar Android para esta app. El gancho de asignación del ratón lo decide el evento focus de la ventana
    // según los ajustes, y se desinstala al perder el foco.
    deviceSize.value = null;
    appWin.refreshPointer();
    await runtime.beginApp(pkg, { onActive: onContainerActive }).catch(() => {});
    // Modo juego/baja latencia: hace que el agente de ventanas reduzca la frecuencia de escaneo, para evitar la lentitud de todo el equipo causada por EnumWindows sobre todo el escritorio
    if (winAgent) {
      const game = store.getSettings().engine?.priorityMode === 'game';
      winAgent.setPerformanceMode(game).catch(() => {});
    }
    send('app:launched', { package: pkg, engine: r.engine });
    appLog(`launch ok ${pkg} embedded=${embedded}`);
    return { ok: true, embedded };
  } catch (e) {
    appLog(`launch failed ${pkg}: ${e && (e.stack || e.message)}`);
    try { appWin.close({ keepApp: true }); } catch (_) { /* ignore */ }
    // Aunque falle el inicio, se sigue manteniendo oculta la ventana del emulador (que no asome como «ventana independiente del emulador»),
    // y la próxima vez que se pulse la aplicación se seguirá el mismo camino de ocultar → embed.
    if (winAgent) armAgent(winAgent).catch(() => {});
    showWindow();
    send('toast', { type: 'error', message: `Error al iniciar: ${e.message}` });
    return { ok: false, error: e.message };
  }
}

/**
 * Interruptor de las tareas en segundo plano según el contenedor tenga o no ventanas de aplicación.
 * La sincronización de archivos recorre cada 8 segundos la carpeta compartida y ejecuta un adb find/stat; el puente de notificaciones también sondea;
 * antes empezaban incondicionalmente en cuanto arrancaba ApkStart, aunque no hubiera ninguna aplicación Android abierta.
 * Ahora solo se activan cuando de verdad hay aplicaciones en el contenedor, y se detienen en cuanto se cierra la última ventana.
 */
function onContainerActive(on) {
  if (on) {
    sharer?.start(8000);
    startNotifier();
  } else {
    sharer?.stop();
    notifier?.stop();
  }
}

/** Puente de notificaciones: solo sondea cuando hay ventanas de aplicación y se detiene al cerrarlas, para evitar funcionar en vacío */
function startNotifier() {
  if (!notifier) {
    notifier = new NotifyBridge({
      getClient: () => runtime.client(),
      getAppLabel: (pkg) => (store.getApp(pkg) || {}).label || pkg,
      getAppIcon: (pkg) => (store.getApp(pkg) || {}).icoPath || '',
      onOpen: (pkg) => {
        if (appWin && appWin.isOpen && appWin.pkg === pkg) {
          appWin.win.show();
          appWin.win.focus();
        } else {
          runLaunch(pkg).catch(() => {});
        }
      },
    });
  }
  notifier.start();
}

// ---------------- IPC ----------------

function registerIpc() {
  ipcMain.handle('app:info', () => ({    version: app.getVersion(),
    isDev: IS_DEV,
    dataDir: store.DATA_DIR,
    runtimeDir: runtime.provisioner.paths().root,
    diskFreeMB: (() => {
      try { return require('./core/doctor').freeDiskMB(runtime.provisioner.paths().root); } catch (_) { return 0; }
    })(),
    exe: process.execPath,
    packaged: app.isPackaged,
  }));

  // Forma de inicio (inicio con Windows / doble clic): la tarjeta de bienvenida decide con ello si aparece automáticamente
  ipcMain.handle('app:startupInfo', () => {
    const a = parseArgs(process.argv);
    return {
      autostart: process.argv.includes('--autostart') || !!a.silent,
      launch: a.launch || null,
      smoke: process.argv.includes('--smoke'),
      version: app.getVersion(),
      isPackaged: app.isPackaged,
    };
  });

  // Elegir carpeta (para mover el entorno/imagen/aplicaciones instaladas a una unidad que no sea la del sistema)
  ipcMain.handle('dialog:openDir', async (_e, defaultPath) => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: 'Elegir carpeta para los datos',
      defaultPath: defaultPath || store.DATA_DIR,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return null;
    return r.filePaths[0];
  });

  ipcMain.handle('apps:list', async () => {
    const apps = store.getApps();
    const settings = store.getSettings();
    let running = [];
    try {
      const c = runtime.client();
      if (await c.isOnline()) running = await c.runningPackages();
    } catch (_) { /* se ignora si el entorno no está iniciado */ }
    return apps
      .map((a) => ({
        ...a,
        running: running.includes(a.package),
        iconUrl: a.iconPath && fs.existsSync(a.iconPath)
          ? `file:///${a.iconPath.replace(/\\/g, '/').replace(/ /g, '%20')}`
          : null,
        shortcutExists: a.shortcutPath ? fs.existsSync(a.shortcutPath) : false,
      }))
      .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.lastLaunchAt || 0) - (a.lastLaunchAt || 0) || a.label.localeCompare(b.label, 'zh'));
  });

  ipcMain.handle('apk:pick', async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: 'Elegir el APK que se va a instalar',
      filters: [{ name: 'Aplicación Android', extensions: ['apk', 'apks', 'xapk'] }],
      properties: ['openFile', 'multiSelections'],
    });
    if (r.canceled) return [];
    return r.filePaths;
  });

  ipcMain.handle('apk:parse', async (_e, filePath) => parseApk(filePath));

  ipcMain.handle('apk:install', async (_e, filePath) => {
    const r = await runInstall(filePath);
    return { ok: true, app: r.app, warnings: r.warnings };
  });

  ipcMain.handle('app:launch', async (_e, pkg) => runLaunch(pkg));

  ipcMain.handle('app:uninstall', async (_e, pkg) => {
    await installer.uninstall(pkg);
    return { ok: true };
  });

  ipcMain.handle('app:shortcut', async (_e, pkg) => {
    const appRecord = store.getApp(pkg);
    if (!appRecord) throw new Error('La aplicación no existe');
    const p = installer.createShortcut(appRecord);
    store.upsertApp({ package: pkg, shortcutPath: p });
    return { ok: true, path: p };
  });

  ipcMain.handle('app:clearData', async (_e, pkg) => {
    const rt = await runtime.ensure();
    if (!rt.ok) throw new Error(rt.error);
    await rt.client.clearData(pkg);
    return { ok: true };
  });

  ipcMain.handle('app:pin', async (_e, { pkg, pinned }) => {
    store.upsertApp({ package: pkg, pinned: !!pinned });
    return { ok: true };
  });

  ipcMain.handle('app:revealApk', async (_e, pkg) => {
    const a = store.getApp(pkg);
    if (a?.apkPath && fs.existsSync(a.apkPath)) shell.showItemInFolder(a.apkPath);
  });

  ipcMain.handle('apk:reveal', async () => {
    fs.mkdirSync(store.APK_DIR, { recursive: true });
    shell.openPath(store.APK_DIR);
  });

  ipcMain.handle('settings:get', () => store.getSettings());
  ipcMain.handle('settings:set', (_e, patch) => {
    const next = store.saveSettings(patch);
    if (patch && patch.autoStart !== undefined) applyAutoStart();
    if (patch && patch.display && appWin && appWin.isOpen) {
      // El tamaño base de la pantalla vertical cambió: solo afecta al tamaño de las ventanas que se abran después, sin interrumpir la aplicación en ejecución
      appWin.portrait = portraitSize();
    }
    // Al abrir los «accesos directos del menú Inicio» se completan al instante, sin esperar a la próxima instalación
    if (patch && (patch.createStartMenuShortcut === true || patch.createShortcutOnInstall === true)) {
      installer.ensureShortcuts().catch(() => {});
    }
    // La asignación del ratón cambió: se reinstala/desinstala el gancho al instante según el foco actual, sin esperar al próximo cambio de ventana
    if (patch && patch.engine && (
      'mouseRightBack' in patch.engine || 'mouseWheelMode' in patch.engine || 'mouseSideButtons' in patch.engine
    )) {
      refreshPointerMapping();
    }
    // Cambió la fuente de actualización / el prefijo de espejo / la dirección del paquete completo: la conclusión anterior de «cuál es más rápida» deja de valer, y se vacía la caché de medición de velocidad;
    // las direcciones del paquete completo del entorno / motor / imagen siguen en la caché provisioner._cache, y si no se borran hay que reiniciar el proceso para que surtan efecto.
    if (patch && patch.runtime && (
      'sourcePreference' in patch.runtime || 'mirrorPrefix' in patch.runtime
      || 'autoMirror' in patch.runtime || 'runtimePackUrl' in patch.runtime
      || 'emulatorUrl' in patch.runtime || 'sysimgUrl' in patch.runtime
    )) {
      try {
        updater?.sources?.reset();
        runtime?.provisioner?.sources?.reset();
        runtime?.provisioner?.invalidateEnvCache?.();
      } catch (_) { /* ignore */ }
    }
    return next;
  });

  /**
   * Modificar la carpeta compartida de este equipo: migra de una vez los archivos que hubiera en la carpeta antigua a la nueva (best-effort, sin borrar los archivos antiguos),
   * y luego guarda los ajustes. Sharer lee dinámicamente store.getSettings().sharedDir en cada sincronización, así que surte efecto sin reiniciar.
   */
  ipcMain.handle('settings:setSharedDir', async (_e, dir) => {
    if (!dir || !dir.trim()) return { ok: false, error: 'La carpeta no puede estar vacía' };
    const newDir = dir.trim();
    const oldDir = store.getSettings().sharedDir;
    try {
      if (oldDir && oldDir !== newDir) copyDirContents(oldDir, newDir);
      fs.mkdirSync(newDir, { recursive: true });
      store.saveSettings({ sharedDir: newDir });
      return { ok: true, oldDir, newDir };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // ---------------- Modo de pantalla / accesos directos / Completar todo ----------------

  ipcMain.handle('display:state', () => ({
    ...displaySettings(),
    screen: screenRect(),
    current: currentAppPkg,
  }));

  ipcMain.handle('display:set', async (_e, patch) => {
    const next = store.saveSettings({ display: patch || {} });
    if (appWin && appWin.isOpen) {
      appWin.portrait = portraitSize();
      const full = next.display.mode === 'fullscreen';
      if (full && !appWin.win.isMaximized()) appWin.win.maximize();
      if (!full && appWin.win.isMaximized()) appWin.win.unmaximize();
      // Pantalla completa = disposición de tableta en horizontal (véase la explicación de toggleDisplayMode)
      appWin.setLandscape(full).catch(() => {});
      appWin.scheduleFit();
    }
    return next.display;
  });

  ipcMain.handle('display:toggle', () => toggleDisplayMode());

  ipcMain.handle('shortcut:rebuild', async () => ({ ok: true, fixed: await installer.ensureShortcuts() }));
  // Cuando el usuario pulsa manualmente «Completar todo», se fuerza el reintento y se omite el enfriamiento por fallo
  ipcMain.handle('runtime:autoDeploy', (_e, opts = {}) => autoDeploy({ force: !!opts.force }));
  // Al desactivar el «recorte profundo» se restauran los paquetes del sistema que se habían desactivado con pm disable-user
  ipcMain.handle('settings:restoreSystem', async () => runtime.restoreSystemApps());
  // Cambió la asignación del ratón: solo se sincroniza la configuración y ya no se desinstala incondicionalmente (el clic derecho = atrás / la rueda pueden seguir necesitando el gancho)
  ipcMain.handle('settings:refreshPointer', async () => { refreshPointerMapping(); return true; });
  // Compatibilidad con la interfaz antigua: la semántica ha cambiado a «volver a sincronizar según los ajustes»
  ipcMain.handle('settings:unhook', async () => { refreshPointerMapping(); return true; });

  ipcMain.handle('runtime:status', async () => runtime.status());
  ipcMain.handle('runtime:probe', async () => runtime.probe());
  ipcMain.handle('runtime:start', async () => {
    const r = await runtime.ensure({ onLog: (m) => send('runtime:log', m) });
    return r.ok ? { ok: true, engine: r.engine } : { ok: false, error: r.error, needsSetup: r.needsSetup };
  });
  ipcMain.handle('runtime:stop', async () => {
    await runtime.stop();
    return { ok: true };
  });
  ipcMain.handle('runtime:log', () => runtime.bootLog);

  // ---------------- Diagnóstico / adelgazamiento ----------------

  ipcMain.handle('doctor:profile', async () => {
    const doctor = require('./core/doctor');
    // Si ya está arrancado se usan los parámetros reales en ejecución; si no, también hay que deducirlos con «la versión real del motor + el estado real de la aceleración»,
    // porque si no la página de ajustes mostraría los obsoletos swiftshader_indirect / emulación por software, que no coinciden con lo que realmente se ejecuta.
    let p = runtime.emulator.profile;
    if (!p) {
      const env = await runtime.provisioner.checkEnv();
      p = doctor.autoProfile({
        settings: store.getSettings(),
        accel: env.accel,
        emulatorVersion: env.emulator.version || '',
        diskMB: doctor.freeDiskMB(store.DATA_DIR),
      });
    }
    return { profile: p, text: doctor.describeProfile(p) };
  });

  ipcMain.handle('doctor:report', async () => {
    const r = await runtime.diagnostics();
    shell.showItemInFolder(r.file);
    return r;
  });

  /**
   * Verificación automática de problemas del sistema: antes del inicio y durante la ejecución comprueba automáticamente las causas raíz habituales de «no se instala, no arranca»
   * y da sugerencias de reparación aplicables (se muestran en el banner de la portada + el panel de ajustes, con reparación en un clic por problema).
   */
  ipcMain.handle('doctor:selfCheck', async () => {
    const doctor = require('./core/doctor');
    const issues = [];
    // Estos dos valores se asignan dentro de try y se devuelven fuera de él, así que hay que declararlos fuera del ámbito
    let accel = { ok: false };
    let free = 0;
    try {
      if (!doctor.vcRedistOk()) {
        issues.push({
          code: 'vcRedist', severity: 'error', title: 'Falta la biblioteca VC++ (x64)',
          hint: 'El entorno Android depende de Microsoft VC++ 2015-2022; si falta, el emulador no podrá iniciarse (0xc0000135).', fix: 'vcRedist',
        });
      }
      accel = await runtime.provisioner.emulatorAccel().catch(() => ({ ok: false }));
      if (!accel.ok) {
        issues.push({
          code: 'accel', severity: 'warn', title: 'Aceleración por hardware no activada',
          hint: (accel.note || 'Se usará emulación por software (funciona pero es muy lento). Activa la virtualización para obtener el mejor rendimiento.'), fix: 'virtualization',
        });
      }
      free = doctor.freeDiskMB(runtime.provisioner.paths().root);
      if (free && free < 8192) {
        issues.push({
          code: 'disk', severity: free < 2048 ? 'error' : 'warn', title: 'Poco espacio en disco para el entorno',
          hint: `«${runtime.provisioner.paths().root}»: queda solo ${free} MB libres en esa unidad; el entorno y las imágenes podrían llenar el disco.`, fix: 'disk',
        });
      }
      const rtDir = runtime.provisioner.paths().root;
      if (!doctor.isAsciiPath(rtDir)) {
        issues.push({
          code: 'pathRuntime', severity: 'warn', title: 'La carpeta del entorno contiene caracteres chinos o especiales',
          hint: 'Algunos componentes del entorno no toleran rutas con caracteres chinos y pueden provocar fallos de inicio. Se recomienda cambiar a una carpeta con nombre solo en inglés.', fix: 'path',
        });
      }
      const env = await runtime.provisioner.checkEnv().catch(() => ({}));
      if (!env.adb || !env.adb.ok) {
        issues.push({ code: 'adb', severity: 'error', title: 'Faltan las herramientas adb', hint: 'No se puede conectar con el entorno Android.', fix: 'deploy' });
      }
      if (!env.emulator || !env.emulator.ok) {
        issues.push({ code: 'emulator', severity: 'error', title: 'Motor del entorno no instalado', hint: 'Primero hay que desplegar el motor del entorno (unos 440 MB).', fix: 'deploy' });
      }
      if (!env.sysimg || !env.sysimg.ok) {
        issues.push({ code: 'sysimg', severity: 'warn', title: 'Imagen del sistema no lista', hint: 'Primero hay que descargar la imagen del sistema Android (unos 1,5 GB).', fix: 'deploy' });
      }
      // Archivo de bloqueo residual: hace que el próximo inicio se interprete como «AVD ya en uso» y termine en FATAL
      const avdHome = runtime.provisioner.paths().avdHome;
      let locked = false;
      try { for (const f of fs.readdirSync(avdHome)) { if (/\.lock$/i.test(f)) { locked = true; break; } } } catch (_) { /* ignore */ }
      if (locked) {
        issues.push({ code: 'lock', severity: 'warn', title: 'Se detectó un archivo de bloqueo residual de la sesión anterior', hint: 'Puede hacer que el próximo inicio se interprete como «AVD ya en uso».', fix: 'lock' });
      }
    } catch (_) { /* un fallo de la autocomprobación no impide el uso */ }
    return { issues, accel, free };
  });

  // Biblioteca de ejecución de Microsoft VC++ 2015-2022 x64: el emulador de Android (Qt6) y qemu dependen de ella.
  // Si falta, en «otros equipos» directamente no arrancan (0xc0000135 / falta MSVCP140).
  function vcRedistInstaller() {
    const p = runtime.provisioner.paths();
    const cands = [
      path.join(p.root, 'vc_redist.x64.exe'),
      path.join(process.resourcesPath || '', 'runtime', 'vc_redist.x64.exe'),
    ];
    return cands.find((c) => c && fs.existsSync(c)) || null;
  }
  ipcMain.handle('runtime:vcRedist', () => {
    const doctor = require('./core/doctor');
    return { ok: doctor.vcRedistOk(), path: vcRedistInstaller() };
  });
  ipcMain.handle('runtime:installVcRedist', async () => {
    const file = vcRedistInstaller();
    if (!file) return { ok: false, reason: 'no-installer' };
    const { spawn } = require('child_process');
    await new Promise((resolve) => {
      // Instalación con elevación mediante RunAs (VC++ es un componente de sistema y requiere administrador); /quiet instala en silencio y /norestart no reinicia
      const ps = spawn('powershell.exe', ['-NoProfile', '-Command',
        `Start-Process -FilePath "${file}" -ArgumentList '/quiet','/norestart' -Verb RunAs -Wait`],
      { windowsHide: true, stdio: 'ignore' });
      ps.on('exit', () => resolve());
      ps.on('error', () => resolve());
    });
    const doctor = require('./core/doctor');
    return { ok: doctor.vcRedistOk() };
  });

  ipcMain.handle('runtime:usage', () => runtime.usage());

  // Cuadro de confirmación genérico (la capa de renderizado pasa siempre por aquí, para no montar a mano el texto del diálogo en cada sitio)
  ipcMain.handle('app:confirm', async (_e, opts = {}) => {
    const { response } = await dialog.showMessageBox(mainWindow || undefined, {
      type: opts.type || 'question',
      title: opts.title || 'Confirmar',
      message: opts.message || '',
      detail: opts.detail || '',
      buttons: ['Cancelar', opts.okLabel || 'Aceptar'],
      defaultId: 1,
      cancelId: 0,
      noLink: true,
    });
    return { response };
  });

  // Capacidad de la partición de datos (/data): aquí se instalan las aplicaciones, los juegos y sus paquetes de actualización.
  // El aviso de «espacio insuficiente al actualizar un juego» casi siempre se debe a que esto es demasiado pequeño; la ampliación se hace en el sitio y no pierde datos.
  ipcMain.handle('runtime:dataInfo', () => {
    const doctor = require('./core/doctor');
    const info = runtime.emulator.dataInfo();
    return { ...info, freeDiskMB: doctor.freeDiskMB(runtime.provisioner.paths().root) };
  });

  ipcMain.handle('runtime:setDataSize', async (_e, gb) => {
    const want = Math.max(0, Math.min(64, Number(gb) || 0));
    store.saveSettings({ engine: { dataPartitionGB: want } });
    if (!want) {
      const info = runtime.emulator.dataInfo();
      return { ok: true, auto: true, ...info };
    }
    const mb = Math.round(want * 1024);
    // Cuando qemu está usando la imagen no se puede modificar; primero se detiene el contenedor (las aplicaciones se cerrarán con él, lo cual es lo esperado)
    let stopped = false;
    try {
      const online = await runtime.client().isOnline().catch(() => false);
      if (runtime.emulator.running() || online) {
        await runtime.stop().catch(() => {});
        stopped = true;
      }
    } catch (_) { /* ignore */ }
    try {
      const r = runtime.emulator.resizeDataPartition(mb);
      appLog(`data partition -> ${want}GB: ${JSON.stringify(r)}`);
      if (r && r.ok) notify('Partición de datos ajustada', `Espacio disponible en Android: aproximadamente ${want} GB${stopped ? ' (entorno reiniciado)' : ''}`);
      return { ok: !!(r && r.ok), stopped, ...r, ...runtime.emulator.dataInfo() };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('runtime:cleanup', async (_e, opts = {}) => {
    // Doble confirmación explícita: primero se da la lista y solo se borra de verdad cuando el usuario confirma; y solo se limpia la carpeta del entorno del propio ApkStart
    const pass = { apply: false, aggressive: !!opts.aggressive, includeSnapshots: !!opts.includeSnapshots };
    if (!opts.apply) return runtime.cleanup(pass);
    const preview = await runtime.cleanup(pass);
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['Cancelar', `Limpiar ${preview.candidates.length} elementos`],
      defaultId: 0,
      cancelId: 0,
      title: 'Confirmar limpieza de la caché del entorno',
      message: `Se liberarán unos ${(preview.candidates.reduce((n, c) => n + c.size, 0) / 1048576).toFixed(0)} MB`,
      detail: (opts.includeSnapshots
        ? 'Primero se detendrá el entorno y luego se eliminarán las imágenes antiguas, la instantánea de inicio rápido del AVD actual, los archivos de bloqueo y la caché de los AVD inactivos. Las aplicaciones instaladas se conservan (solo se borra la instantánea). '
        : 'Solo se eliminan las imágenes antiguas, las instantáneas antiguas, los archivos de bloqueo y la caché de los AVD inactivos; las aplicaciones instaladas se conservan. ')
        + 'Esta acción no se puede deshacer; se recomienda exportar antes el informe de diagnóstico.',
    });
    if (response !== 1) return { ...preview, cancelled: true };
    return runtime.cleanup({ apply: true, aggressive: !!opts.aggressive, includeSnapshots: !!opts.includeSnapshots });
  });

  // Restablecimiento completo de los datos de Android: vacía la partición de usuario /data + las aplicaciones instaladas + la instantánea de inicio rápido,
  // y deja el AVD en el estado limpio de «recién instalado el sistema». Borra de verdad varios GB de datos; la interfaz debe pedir una segunda confirmación.
  ipcMain.handle('runtime:resetData', async () => {
    try {
      const r = await runtime.resetAndroidData();
      if (!r.ok) return { ok: false, error: r.error };
      return { ok: true, reclaimed: r.reclaimed, reclaimedMB: Math.round(r.reclaimed / 1048576) };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // Reparar la red de la máquina virtual: restablece /data (conserva la lista de aplicaciones; las aplicaciones se reinstalan solas al abrirlas).
  // Caso típico: todas las páginas con conexión dentro de Android se quedan en negro, cuando en realidad wlan0 no se ha levantado y no hay ruta por defecto.
  ipcMain.handle('runtime:repairNetwork', async () => {
    try {
      const r = await runtime.repairNetwork({
        onLog: (m) => send('toast', { message: m, kind: 'info', timeout: 6000 }),
      });
      return r;
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // Solo hace la comprobación de red, sin tocar ningún dato (la página de ajustes la usa para mostrar el estado actual)
  ipcMain.handle('runtime:checkNetwork', async () => {
    try {
      const network = await runtime.emulator.checkNetwork(runtime.adbPath());
      return { ok: !!network.ok, network };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // ---------------- Restos de versiones antiguas ----------------

  /** Solo analiza, no borra: primero entrega a la interfaz «lo que se puede encontrar» tal cual, y es el usuario quien decide */
  ipcMain.handle('leftovers:scan', () => {
    try {
      const installDir = path.dirname(app.getPath('exe'));
      const dataDir = store.DATA_DIR;
      let avdHome = '';
      try { avdHome = runtime.provisioner.paths().avdHome; } catch (_) { avdHome = ''; }
      return { ok: true, ...leftovers.scan({ installDir, dataDir, avdHome }) };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('leftovers:clean', (_e, items) => {
    try {
      const installDir = path.dirname(app.getPath('exe'));
      const r = leftovers.clean(Array.isArray(items) ? items : [], { installDir });
      appLog(`leftovers cleaned: ${r.removed.length} removed, ${r.failed.length} failed`);
      return { ok: true, ...r, freedMB: Math.round(r.freedBytes / 1048576) };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // ---------------- Autoarranque del entorno ----------------

  ipcMain.handle('provision:installEmulator', async () => {
    try {
      const r = await runtime.provisioner.installEmulator(
        (p) => send('provision:progress', { ...p, component: 'emulator' }),
      );
      return { ok: true, ...r };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('provision:installSysimg', async () => {
    try {
      const r = await runtime.provisioner.installSystemImage(
        (p) => send('provision:progress', { ...p, component: 'sysimg' }),
      );
      return { ok: true, ...r };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('provision:installPlayImage', async () => {
    try {
      const r = await runtime.provisioner.installPlayImage(
        (p) => send('provision:progress', { ...p, component: 'playimg' }),
      );
      return { ok: true, ...r };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('provision:installAehd', async () => {
    try {
      const r = await runtime.provisioner.installAehd(
        (p) => send('provision:progress', { ...p, component: 'aehd' }),
      );
      return { ok: true, ...r };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  /** Instala con elevación el controlador AEHD: muestra el UAC y, cuando el usuario confirma, instala en silencio */
  ipcMain.handle('provision:enableAccel', async () => {
    try {
      const p = runtime.provisioner.paths();
      const bat = path.join(p.aehdDir, 'silent_install.bat');
      if (!fs.existsSync(bat)) {
        const r = await runtime.provisioner.installAehd(
          (x) => send('provision:progress', { ...x, component: 'aehd' }),
        );
        if (!fs.existsSync(bat)) throw new Error(r.error || 'Paquete del controlador AEHD no listo');
      }

      await new Promise((resolve, reject) => {
        const { spawn: sp } = require('child_process');
        const esc = bat.replace(/'/g, "''");
        const ps = `try { $p = Start-Process -FilePath '${esc}' -WorkingDirectory '${path.dirname(bat).replace(/'/g, "''")}' -Verb RunAs -Wait -PassThru; exit $p.ExitCode } catch { exit 2 }`;
        const proc = sp('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
          windowsHide: true,
        });
        proc.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(
          code === 2 ? 'Se canceló la autorización de administrador (hay que pulsar «Sí» para instalar el controlador)' : `Error al instalar el controlador (código de salida ${code})`,
        ))));
        proc.on('error', (e) => reject(e));
      });

      const accel = await runtime.provisioner.emulatorAccel();
      return { ok: accel.ok, accel, error: accel.ok ? '' : accel.note };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  /**
   * Activar automáticamente la virtualización: el usuario no necesita ir a mano al panel de «Características de Windows».
   * Se prefiere activar la función «Plataforma de máquina virtual» (WHPX) que trae el sistema; si ni siquiera existe esa DLL (sistema antiguo),
   * se recurre a instalar y activar el controlador AEHD de Google. Ambas vías requieren elevación de administrador.
   */
  ipcMain.handle('provision:enableVirtualization', async () => {
    try {
      const accel = await runtime.provisioner.emulatorAccel();
      if (accel.ok) return { ok: true, already: true, accel, note: 'La aceleración por hardware ya está disponible; no hace falta hacer nada más' };

      const hv = await runtime.provisioner.hypervisor();
      if (hv.dll) {
        // El sistema trae WinHvPlatform.dll: se activa la función «Plataforma de máquina virtual» (puede requerir reinicio)
        const r = await enableWindowsFeature('VirtualMachinePlatform');
        const r2 = await enableWindowsFeature('HypervisorPlatform').catch(() => ({ ok: false }));
        const ok = r.ok || r2.ok;
        const after = await runtime.provisioner.emulatorAccel();
        return {
          ok,
          restartNeeded: r.restart || r2.restart,
          accel: after,
          note: ok
            ? (r.restart ? 'Se activó la «Plataforma de máquina virtual»; reinicia el equipo para obtener el mejor rendimiento' : 'La «Plataforma de máquina virtual» está activada; la aceleración por hardware se aplica al instante')
            : (r.error || r2.error || 'No se pudo activar la función de virtualización del sistema'),
        };
      }

      // Sin el componente WHPX: se usa el controlador AEHD (de Google, listo para usar tras instalarlo)
      const ae = await runtime.provisioner.installAehd(
        (x) => send('provision:progress', { ...x, component: 'aehd' }),
      ).catch((e) => ({ ok: false, error: e.message }));
      if (!ae.ok) return { ok: false, error: ae.error || 'Error al preparar el paquete del controlador AEHD' };
      const bat = path.join(runtime.provisioner.paths().aehdDir, 'silent_install.bat');
      await new Promise((resolve, reject) => {
        const { spawn: sp } = require('child_process');
        const esc = bat.replace(/'/g, "''");
        const ps = `try { $p = Start-Process -FilePath '${esc}' -WorkingDirectory '${path.dirname(bat).replace(/'/g, "''")}' -Verb RunAs -Wait -PassThru; exit $p.ExitCode } catch { exit 2 }`;
        const proc = sp('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
        proc.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(
          code === 2 ? 'Se canceló la autorización de administrador (hay que pulsar «Sí» para instalar el controlador)' : `Error al instalar el controlador (código de salida ${code})`,
        ))));
        proc.on('error', (e) => reject(e));
      });
      const after = await runtime.provisioner.emulatorAccel();
      return { ok: after.ok, accel: after, note: after.ok ? 'Aceleración por hardware AEHD activada' : after.note };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('provision:installAdb', async () => {
    try {
      const r = await runtime.provisioner.installAdb((p) => send('provision:progress', { ...p, component: 'adb' }));
      return { ok: true, ...r };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('provision:installQemu', async () => {
    try {
      const r = await runtime.provisioner.installQemu((p) => send('provision:progress', { ...p, component: 'qemu' }));
      return { ok: true, ...r };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('provision:downloadIso', async () => {
    try {
      const r = await runtime.provisioner.downloadIso((p) => send('provision:progress', { ...p, component: 'iso' }));
      return { ok: true, ...r };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('provision:createDisk', async (_e, sizeGB) => {
    try {
      const r = await runtime.provisioner.createDisk(sizeGB || store.getSettings().runtime.diskSizeGB || 24,
        (p) => send('provision:progress', { ...p, component: 'disk' }));
      return { ok: true, ...r };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('provision:importIso', async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: 'Elegir imagen del sistema Android-x86 / Bliss OS',
      filters: [{ name: 'Imagen del sistema', extensions: ['iso', 'img'] }],
      properties: ['openFile'],
    });
    if (r.canceled) return { ok: false, canceled: true };
    try {
      return { ok: true, ...runtime.provisioner.importIso(r.filePaths[0]) };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('provision:importDisk', async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: 'Elegir el disco virtual con Android ya instalado',
      filters: [{ name: 'Disco virtual', extensions: ['qcow2', 'img', 'vmdk', 'raw'] }],
      properties: ['openFile'],
    });
    if (r.canceled) return { ok: false, canceled: true };
    try {
      const info = runtime.provisioner.importDisk(r.filePaths[0]);
      store.saveSettings({ runtime: { installed: true } });
      return { ok: true, ...info };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('provision:check', async () => runtime.provisioner.checkEnv());
  ipcMain.handle('provision:probeSources', async () => runtime.provisioner.probeSources());

  ipcMain.handle('runtime:startInstaller', async () => {
    try {
      await runtime.startInstaller({ onLog: (m) => send('runtime:log', m) });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('runtime:markInstalled', async () => {
    await runtime.markInstalled();
    return { ok: true };
  });

  ipcMain.handle('runtime:resetInstall', async () => {
    store.saveSettings({ runtime: { installed: false } });
    return { ok: true };
  });

  ipcMain.handle('assoc:status', () => {
    // Entorno de humo/sin shell: no se detecta el registro (reg.exe puede estar bloqueado por directivas)
    if (NO_SHELL_PROBE) return { registered: false, skipped: true };
    const { execFileSync } = require('child_process');
    try {
      const out = execFileSync('reg', ['query', 'HKCU\\Software\\Classes\\.apk', '/ve'], { windowsHide: true, encoding: 'utf8' });
      return { registered: out.includes(assoc.PROGID) };
    } catch (_) {
      return { registered: false };
    }
  });

  ipcMain.handle('assoc:register', () => {
    const l = launcherInfo();
    const icoPath = path.join(store.ICON_DIR, 'apkstart.ico');
    if (!fs.existsSync(icoPath)) {
      // Se prefiere el ICO de marca de varios tamaños distribuido en el paquete; si falta, se calcula al momento a partir del PNG del logo
      if (fs.existsSync(APPICON_FILE)) fs.copyFileSync(APPICON_FILE, icoPath);
      else {
        const { pngToIco } = require('./core/shortcut');
        const ico = pngToIco(ICON_PNG);
        if (ico) fs.writeFileSync(icoPath, ico);
      }
    }
    return assoc.registerAssociation(l.target, icoPath, l.args);
  });

  ipcMain.handle('assoc:unregister', () => assoc.unregisterAssociation());

  ipcMain.handle('share:sync', async () => sharer.sync({ onLog: (m) => send('runtime:log', m) }));
  ipcMain.handle('share:open', async () => {
    const dir = store.getSettings().sharedDir;
    fs.mkdirSync(dir, { recursive: true });
    shell.openPath(dir);
  });

  /** Limpia el archivo de bloqueo del AVD que quedó de la vez anterior: haría que el próximo inicio se interprete erróneamente como «AVD ya en uso» y terminara en FATAL */
  ipcMain.handle('app:clearLocks', async () => {
    try {
      const avdHome = runtime.provisioner.paths().avdHome;
      let removed = 0;
      for (const f of fs.readdirSync(avdHome)) {
        if (/\.lock$/i.test(f)) {
          try { fs.rmSync(path.join(avdHome, f), { force: true }); removed++; } catch (_) { /* ignore */ }
        }
      }
      return { ok: true, removed };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  /**
   * Desinstalación en un clic del propio ApkStart:
   * 1) Primero se quita la asociación de archivos .apk (para que, tras desinstalar, un doble clic en un APK no apunte a un programa ya borrado)
   * 2) Versión instalada: se inicia el desinstalador NSIS (que solicita por sí mismo administrador/confirmación) y a continuación se cierra este programa
   * 3) Versión portátil (sideload / sin instalación): no hay uninstaller.exe; se devuelve un aviso para que el usuario borre a mano la carpeta del programa y la de datos
   */
  ipcMain.handle('app:removeSelf', async () => {
    try {
      try { await assoc.unregisterAssociation(); } catch (_) { /* un fallo al quitar la asociación no afecta a la desinstalación */ }
      const exeDir = path.dirname(process.execPath);
      const uninstaller = path.join(exeDir, 'uninstaller.exe');
      if (!fs.existsSync(uninstaller)) {
        return { ok: true, portable: true, dataDir: store.DATA_DIR, exeDir };
      }
      const { spawn } = require('child_process');
      // Antes de desinstalar se cierra el emulador residente: qemu bloquea los exe/dll de resources\runtime,
      // y si NSIS no puede borrarlos quedaría media carpeta de instalación. Esto solo se aplica a «desinstalar de verdad» y no afecta a la salida diaria.
      try { await runtime?.emulator?.killOrphanProcesses(); } catch (_) { /* ignore */ }
      // Primero se hace salir a este programa y después un proceso independiente lanza el desinstalador con 2 segundos de retraso:
      // el exe en ejecución bloquea archivos de la carpeta de instalación, y lanzar el desinstalador directamente suele dejar restos sin borrar.
      const cmd = `ping 127.0.0.1 -n 3 >nul & start "" "${uninstaller}"`;
      spawn('cmd.exe', ['/c', cmd], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      setTimeout(() => app.quit(), 300);
      return { ok: true, portable: false };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('shell:open', (_e, url) => shell.openExternal(url));

  ipcMain.handle('window:minimize', () => mainWindow?.minimize());
  ipcMain.handle('window:maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.handle('window:close', () => mainWindow?.close());
  ipcMain.handle('window:hide', () => mainWindow?.hide());

  // ---------------- Ventana de la aplicación (solo girar / minimizar / maximizar / cerrar) ----------------

  const winOf = (e) => BrowserWindow.fromWebContents(e.sender);

  ipcMain.handle('shell:state', () => ({ ...appWin.state, iconUrl: appWin.iconUrl || '' }));
  ipcMain.handle('shell:minimize', (e) => winOf(e)?.minimize());
  ipcMain.handle('shell:maximize', (e) => {
    const w = winOf(e);
    if (!w) return;
    if (w.isMaximized()) w.unmaximize();
    else w.maximize();
    appWin.scheduleFit();
  });
  // Cerrar debe pasar por appWin.close(): primero separa la ventana del emulador del anfitrión y luego detiene la aplicación Android.
  // La implementación antigua llamaba directamente a win.close(), saltándose ese cierre ordenado — la ventana desaparecía, pero el proceso del lado Android seguía ejecutándose,
  // que es lo que el usuario describía como «al pulsar cerrar no se cierra la aplicación».
  ipcMain.handle('shell:close', () => {
    if (appWin && appWin.isOpen) { appWin.close(); return { ok: true }; }
    return { ok: false };
  });
  ipcMain.handle('shell:rotate', () => appWin.rotate(restartForOrientation));
  ipcMain.handle('shell:back', async () => { await runtime.client().keyBack(); });
  ipcMain.handle('shell:forward', async () => { await runtime.client().keyForward(); });

  // ---------------- Ajustes del sistema Android (sin entrar en el escritorio de Android) ----------------

  ipcMain.handle('android:status', async () => {
    try { return { ok: true, ...(await androidSet.status()) }; } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('android:set', async (_e, { key, value }) => {
    try {
      switch (key) {
        case 'wifi': return { ok: true, ...(await androidSet.setWifi(!!value)) };
        case 'airplane': return { ok: true, ...(await androidSet.setAirplane(!!value)) };
        case 'volume': return { ok: true, ...(await androidSet.setVolume(value)) };
        case 'animations': return { ok: true, ...(await androidSet.setAnimations(!!value)) };
        case 'fontScale': return { ok: true, ...(await androidSet.setFontScale(value)) };
        case 'density': return { ok: true, ...(await androidSet.setDensity(value)) };
        default: return { ok: false, error: `Ajuste desconocido: ${key}` };
      }
    } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('android:open', async (_e, action) => {
    try { return { ok: true, ...(await androidSet.open(action)) }; } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('android:tune', async (_e, pkg) => {
    try { return { ok: true, ...(await androidSet.tune({ pkg })) }; } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('android:permissions', async (_e, pkg) => {
    try { return { ok: true, rows: await androidSet.permissions(pkg) }; } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('android:grantAll', async (_e, pkg) => {
    try { return { ok: true, ...(await androidSet.grantAll(pkg)) }; } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('app:foreground', () => {
    if (appWin && appWin.isOpen) { appWin.win.show(); appWin.win.focus(); return true; }
    return false;
  });

  // ---------------- Actualización en línea ----------------

  ipcMain.handle('app:updateCheck', async (_e, opts = {}) => {
    try {
      // El usuario pulsa «Buscar actualizaciones» → se omite la caché y se vuelve a consultar siempre a las dos fuentes
      const info = await updater.check({ force: opts.force !== false });
      updateInfo = info;
      return { ok: true, ...info };
    } catch (e) {
      return { ok: false, error: e.message, current: app.getVersion() };
    }
  });

  ipcMain.handle('app:updateOpen', (_e, url) => {
    // Las páginas de publicaciones de GitHub y Gitee se pueden abrir directamente: cuando falla la búsqueda de actualizaciones, la interfaz se apoya en esto
    // para que el usuario vaya a descargar a mano; permitir solo github.com dejaría fuera a los usuarios de China.
    const raw = String(url || '');
    const ok = /^https:\/\/(github\.com|gitee\.com)\//i.test(raw);
    const target = ok ? raw : Updater.repoUrl();
    shell.openExternal(target).catch(() => {});
    return { ok: true, target };
  });

  ipcMain.handle('app:updateApply', () => runUpdate());

  ipcMain.handle('app:updateCancel', () => { updateBusy = false; return { ok: true }; });

  ipcMain.handle('app:restart', () => {
    setTimeout(() => { quitting = true; app.quit(); }, 200);
    return { ok: true };
  });
}

// ---------------- Ciclo de vida ----------------

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_evt, argv) => {
    const args = parseArgs(argv);
    if (args.launch) { runLaunch(args.launch); return; }
    if (args.apk) { runInstall(args.apk).catch(() => {}); return; }
    showWindow();
  });

  app.whenReady().then(async () => {
    store.ensureDirs();
    runtime = new Runtime(APP_ROOT);
    // Al iniciar se deja de inmediato una línea de rastro: si hay un problema, el usuario envía app.log y se ven la versión y la carpeta de datos
    appLog(`start v${app.getVersion()} data=${store.DATA_DIR} pid=${process.pid}`);
    const l = launcherInfo();
    installer = new Installer(runtime, {
      launcherTarget: l.target,
      launcherArgs: l.args,
      cwd: l.cwd,
      isDev: IS_DEV,
      desktopDir: app.getPath('desktop'),
      // El índice de búsqueda de Windows indexa los .lnk del menú Inicio; si solo estuvieran en el escritorio, «la búsqueda no encontraría la aplicación»
      startMenuDir: path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
      decodeIcon,
    });
    sharer = new Sharer(runtime);
    androidSet = new AndroidSettings(runtime);

    updater = new Updater({
      currentVersion: app.getVersion(),
      exePath: process.execPath,
      isPackaged: app.isPackaged,
      dataDir: store.DATA_DIR,
      // Para que el actualizador pueda leer los ajustes de «solo GitHub / solo Gitee / elegir automáticamente la más rápida» y el prefijo de espejo
      settings: () => store.getSettings(),
      onProgress: (p) => send('update:progress', p),
    });

    // Agrupador de rueda: los desplazamientos de una ventana de tiempo solo inyectan un input swipe, a través del adb shell residente.
    wheelRouter = new pointer.WheelRouter({
      getSize: getDeviceSize,
      inject: (cmd) => runtime.client().input(cmd),
    });

    // Agente de ventanas: solo se encarga de incrustar la ventana del emulador. El gancho global del ratón solo se instala según la configuración cuando la ventana de la aplicación está en primer plano.
    winAgent = new WinAgent();
    appWin = new AppWindow({
      agent: winAgent,
      // Girar requiere cambiar la resolución lógica de Android, y se deja al cliente adb
      setOrientation: async (landscape) => {
        deviceSize.value = null;
        return runtime.client().setOrientation(landscape);
      },
      // Se pasa un getter: si en Ajustes se cambian los botones, surte efecto en el siguiente focus/actualización de la ventana, sin reiniciar
      pointerConfig: () => pointer.pointerOptions(store.getSettings()),
    });
    appWin.onCloseApp((pkg) => {
      // Cerrar la ventana = detener esta aplicación; al cerrar la última ventana el contenedor queda en espera (baja prioridad, se detiene el sondeo),
      // pero el entorno Android se conserva y la próxima vez abre al instante en lugar de hacer un arranque en frío.
      runtime?.endApp(pkg, { onIdle: onContainerActive }).catch(() => {});
    });

    // «Qué ventanas cuentan como nuestras» = carpeta del entorno + carpeta engine incluida en el paquete.
    // El agente de ventanas solo puede tocar las ventanas creadas por esos procesos — ninguna otra aplicación Qt (WeChat 4.x es Qt6,
    // con exactamente la misma clase de ventana que el emulador) debe tocarse; véase SetScope en agent.ps1.
    const agentScope = () => {
      const dirs = [];
      try { dirs.push(runtime.provisioner.root); } catch (_) { /* ignore */ }
      try { dirs.push(path.join(APP_ROOT, 'engine')); } catch (_) { /* ignore */ }
      return dirs.filter(Boolean);
    };
    // El ámbito vive en la memoria del proceso agente y se pierde cuando se recrea, por eso se vuelve a enviar antes de cada supresión de arranque
    armAgent = async (agent) => {
      if (!agent) return { ok: false };
      const dirs = agentScope();
      // El segundo parámetro es el pid de este proceso: con él el agente se niega a incrustar ventanas en una ventana que «no es nuestra»
      await agent.scope(dirs, process.pid).catch(() => null);
      if (!dirs.length) appLog('agent scope vacío: no se suprime ninguna ventana (para no afectar a otros programas)');
      return agent.bootHide().catch(() => ({ ok: false }));
    };

    // Cuando el proceso agente termina inesperadamente se recrea, y los listeners de eventos deben volver a engancharse (la versión antigua perdía aquí
    // el clic derecho = atrás y la rueda, con el síntoma de «tras usarlo un rato deja de responder»).
    const attachAgentEvents = (agent) => {
      agent.on('back', () => { runtime.client().keyBack().catch(() => {}); });
      agent.on('forward', () => { runtime.client().keyForward().catch(() => {}); });
      agent.on('wheel', (m) => {
        if (pointer.pointerOptions(store.getSettings()).wheel === 'smooth') wheelRouter.push(m);
      });
      agent.on('exit', () => {
        const next = new WinAgent();
        winAgent = next;
        appWin.agent = next;
        attachAgentEvents(next);
        // El agente nuevo no tiene información de ámbito; sin este paso no se atreve a tocar ninguna ventana
        armAgent(next).catch(() => {});
      });
    };
    attachAgentEvents(winAgent);

    // La «compuerta» de la supresión de ventanas de comandos debe abrirse antes de crear el proceso del emulador.
    // La implementación antigua «esperaba 4 segundos a que ApkStart arrancara y luego ocultaba», pero para entonces el emulador ya había creado
    // la ventana de consola de qemu — lo que el usuario veía era un recuadro negro que parpadeaba una vez.
    runtime.emulator.onBeforeSpawn = async () => {
      if (!winAgent) return;
      await armAgent(winAgent);
    };
    // El agente de ventanas es un proceso PowerShell residente; su arranque en frío tarda unos 300~600 ms.
    // Se lanza con antelación, en lugar de empezar a esperar justo cuando de verdad hay que ocultar la ventana.
    winAgent.ensure().then(() => armAgent(winAgent)).catch(() => {});

    registerIpc();
    createWindow({ show: !parseArgs(process.argv).silent });
    buildTray();
    applyAutoStart();

    // Espacio libre: con menos de 3 GB Android directamente no puede arrancar (fallan tanto la escritura de la imagen como la de la instantánea).
    // En lugar de que el usuario se quede sin saber por qué «no abre», es mejor decirle sin rodeos dónde cambiarlo.
    {
      const doctor = require('./core/doctor');
      const freeMB = doctor.freeDiskMB(store.DATA_DIR);
      if (freeMB && freeMB < 3072) {
        appLog(`LOW_DISK free=${freeMB}MB dir=${store.DATA_DIR}`);
        setTimeout(() => {
          notify('Espacio en disco insuficiente', `Quedan solo ${(freeMB / 1024).toFixed(1)} GB. Ve a «Ajustes → Integración con el sistema» y cambia la carpeta de datos de Android o la del entorno a otra unidad, o libera espacio en el disco.`);
          send('toast', { type: 'error', message: `Quedan solo ${(freeMB / 1024).toFixed(1)} GB; puede que Android no arranque (puedes cambiar de unidad en Ajustes → Integración con el sistema)` });
        }, 3000).unref?.();
      }
    }

    // Las versiones antiguas solo habían creado el acceso directo del escritorio / el icono era null: se completa automáticamente al iniciar, sin intervención del usuario
    installer.ensureShortcuts().then((fixed) => {
      if (fixed && fixed.length) {
        windowctl.refreshShell().catch(() => {});
        notify('Accesos directos restituidos', fixed.join(', '));
      }
    }).catch(() => {});

    // F11 pantalla completa / cambio de ventana; el atajo global solo es válido mientras ApkStart está vivo
    try {
      globalShortcut.register('F11', () => { toggleDisplayMode(); });
    } catch (_) { /* ignore */ }

    const args = parseArgs(process.argv);
    if (args.apk) runInstall(args.apk).catch(() => {});
    else if (args.launch) await runLaunch(args.launch);

    // Precalentamiento: como WSA / la versión para PC de Yingyongbao, deja el entorno Android residente.
    // Al abrir ApkStart lo arranca en segundo plano (con la ventana oculta todo el tiempo), de modo que al pulsar una aplicación solo queda un am start.
    // Solo se precalienta si «ya se ha instalado alguna aplicación + hay un entorno utilizable», para evitar ocupar memoria en vano en el primer uso o en escenarios de pura gestión.
    const prewarmEnabled = store.getSettings().engine.prewarm !== false;
    if (prewarmEnabled && !args.launch && store.getApps().length > 0) {
      // 1,2 segundos bastan para que la ventana dibuje el primer fotograma. Antes se esperaban 4 segundos, y el usuario ya había pulsado la aplicación;
      // como resultado, «abrir» y «precalentar» se disputaban el mismo bloqueo del AVD y todo iba incluso más lento.
      setTimeout(async () => {
        try {
          const env = await runtime.provisioner.checkEnv();
          if (!(env.adb.ok && env.emulator.ok && env.sysimg.ok)) {
            appLog(`prewarm skipped: not ready (adb=${env.adb.ok} emu=${env.emulator.ok} img=${env.sysimg.ok})`);
            return;
          }
          // En la fase de arranque se ocultan la ventana del emulador y la consola de qemu; el usuario no debe ver ninguna ventana
          // Ojo con el await: si no se espera a que surta efecto antes de hacer spawn, la ventana negra asomará sin remedio.
          if (winAgent) { try { await armAgent(winAgent); } catch (_) { /* ignore */ } }
          const t0 = Date.now();
          appLog('prewarm start');
          const r = await runtime.prewarm({ onLog: (m) => appLog(`prewarm ${m}`) });
          if (r && r.ok) appLog(`prewarm ready in ${Date.now() - t0}ms`);
          else {
            appLog(`prewarm failed: ${r && (r.error || r.skipped)}`);
            // Aunque falle el precalentamiento se sigue manteniendo oculta la ventana del emulador: puede que solo sea lento y arranque pasado un rato,
            // y el usuario no debe ver un emulador en el escritorio por culpa de un «fallo de precalentamiento».
            if (winAgent) armAgent(winAgent).catch(() => {});
          }
        } catch (e) { appLog(`prewarm error: ${e && e.message}`); /* un fallo del precalentamiento no afecta a las aperturas posteriores */ }
      }, 1200).unref?.();
    } else {
      appLog(`prewarm off (enabled=${prewarmEnabled} launch=${!!args.launch} apps=${store.getApps().length})`);
    }

    // El despliegue de componentes del primer uso se retrasa 20 segundos: durante el arranque en frío el disco/CPU ya están al máximo,
    // y descargar y descomprimir además en paralelo solo haría que el escritorio fuera más lento. Si de verdad hay que abrir una aplicación, ensure() ya se encarga de prepararlo.
    setTimeout(() => {
      autoDeploy().then((r) => {
        if (r && r.ok) send('toast', { type: 'ok', message: 'El entorno se ha preparado automáticamente' });
      }).catch(() => {});
    }, 20000).unref?.();

    // A los 8 segundos de iniciar se comprueba en silencio si hay una versión nueva (solo tiene sentido ya empaquetado). Si se encuentra una versión nueva solo se avisa,
    // y nunca se descarga automáticamente — actualizar es algo que solo se hace cuando el usuario pulsa «Actualizar ahora».
    if (app.isPackaged) {
      setTimeout(() => {
        updater.check().then((info) => {
          updateInfo = info;
          send('update:state', info);
          if (info.hasUpdate) {
            appLog(`update available ${info.tag} (current v${app.getVersion()}, asset=${info.asset ? info.asset.name : 'none'})`);
            // Ya no se muestra una notificación del sistema por separado: los avisos del inicio se reúnen en la «tarjeta de bienvenida» dentro de la aplicación,
            // para evitar que al iniciarse con Windows aparezca además un globo en la esquina inferior derecha (uno de los «pequeños avisos emergentes» que los usuarios reportaron).
          }
        }).catch((e) => appLog(`update check failed: ${e.message}`));
      }, 8000).unref?.();
    }

    // La sincronización de archivos / el sondeo de notificaciones ya no quedan residentes incondicionalmente: solo se ejecutan cuando el contenedor tiene de verdad ventanas de aplicación
    // (véase onContainerActive).

    // Prueba de humo: captura la pantalla y sale, para verificar de forma automatizada que la interfaz se renderiza bien
    if (process.argv.includes('--smoke') && mainWindow) {
      const out = process.argv[process.argv.indexOf('--smoke') + 1] || 'smoke.png';
      mainWindow.webContents.once('did-finish-load', () => {
        setTimeout(async () => {
          try {
            if (process.argv.includes('--setup')) {
              // El panel del entorno se ha integrado en Ajustes: --setup y --settings son equivalentes, y abren directamente los ajustes para la captura
              await mainWindow.webContents.executeJavaScript(
                "document.getElementById('btnSettings').click(); true;",
              );
              await new Promise((r) => setTimeout(r, 2500));
            }
            if (process.argv.includes('--settings')) {
              const opened = await mainWindow.webContents.executeJavaScript(`
                (async () => {
                  document.getElementById('btnSettings').click();
                  for (let i = 0; i < 50; i++) {
                    await new Promise((r) => setTimeout(r, 100));
                    if (document.getElementById('settingsMask').classList.contains('on')) return true;
                  }
                  return false;
                })()
              `);
              console.log('[smoke] settings opened =', opened);
              await new Promise((r) => setTimeout(r, 600));
              const dbg = await mainWindow.webContents.executeJavaScript(
                "JSON.stringify({ on: document.getElementById('settingsMask').classList.contains('on'), qr: !!document.querySelector('#aboutGroup img'), qrH: (document.querySelector('#aboutGroup img')||{}).naturalHeight, ver: (document.getElementById('aboutVer')||{}).textContent, note: (document.getElementById('setupNote')||{}).textContent })",
              );
              console.log('[smoke] dom =', dbg);
            }
            // La ventana puede estar tapada y devolver un fotograma antiguo: se fuerza un redibujado + se toman dos fotogramas seguidos y se queda con el segundo
            const snap = async (file) => {
              mainWindow.webContents.invalidate();
              await mainWindow.webContents.capturePage().catch(() => null);
              await new Promise((r) => setTimeout(r, 400));
              const im = await mainWindow.webContents.capturePage();
              fs.writeFileSync(file, im.toPNG());
              console.log('[smoke] saved', file);
            };
            await snap(out);
            if (process.argv.includes('--perf')) {
              // Se fotografía la sección «Rendimiento y uso de recursos» (el bloque con más controles de la página de ajustes)
              await mainWindow.webContents.executeJavaScript(
                "document.getElementById('perfGroup').scrollIntoView({ block: 'start' }); true;",
              );
              await snap(out.replace(/\.png$/i, '-perf.png'));
            }
            if (process.argv.includes('--download')) {
              // Se fotografía la sección «Fuentes de descarga y actualización»
              await mainWindow.webContents.executeJavaScript(
                "document.getElementById('downloadGroup').scrollIntoView({ block: 'start' }); true;",
              );
              await snap(out.replace(/\.png$/i, '-download.png'));
            }
            if (process.argv.includes('--settings')) {
              // Se fotografía además la sección «Acerca de» (código QR / GitHub / Powered by)
              await mainWindow.webContents.executeJavaScript(
                "document.getElementById('aboutGroup').scrollIntoView({ block: 'center' }); true;",
              );
              await snap(out.replace(/\.png$/i, '-about.png'));
            }
          } catch (e) {
            console.error('[smoke] Error al capturar pantalla', e);
          }
          quitting = true;
          app.quit();
        }, 6500);
      });
    }

    app.on('activate', () => showWindow());
  });

  app.on('window-all-closed', () => {
    // Al cerrar la ventana normalmente solo se oculta en la bandeja (el evento close ya está interceptado);
    // si se llega hasta aquí es que de verdad se va a salir, y hay que dejarlo pasar; si no, el proceso quedaría residente y ocuparía el bloqueo de instancia única.
    if (quitting) app.exit(0);
  });

  let quitReady = false;
  app.on('before-quit', (e) => {
    quitting = true;
    // Antes de salir hay que hacer que el agente de ventanas «separe + oculte» la ventana del emulador. Este paso es asíncrono
    // (hay que esperar la respuesta del agente), así que el primer before-quit se intercepta y, cuando termina el cierre ordenado, se sale de verdad.
    // Sin este paso, en cuanto se destruye la ventana anfitriona Windows vuelve a colgar la subventana del emulador del escritorio y la muestra —
    // el síntoma es «tras cerrar ApkStart, en el escritorio queda una ventana negra de Android Emulator».
    if (!quitReady) {
      e.preventDefault();
      quitReady = true;
      sharer?.stop();
      notifier?.stop();
      try { appWin?.close({ keepApp: true }); } catch (_) { /* ignore */ }
      const finish = () => {
        try { winAgent?.dispose(); } catch (_) { /* ignore */ }
        try { wheelRouter?.dispose(); } catch (_) { /* ignore */ }
        runtime?.dispose();
        // La ventana oculta de decodificación de iconos también cuenta como ventana; si no se cierra, window-all-closed no se dispara nunca
        try { if (decodeWindow && !decodeWindow.isDestroyed()) decodeWindow.destroy(); } catch (_) { /* ignore */ }
        app.quit();
      };
      setTimeout(finish, 400);
      return;
    }
    try { winAgent?.dispose(); } catch (_) { /* ignore */ }
    try { wheelRouter?.dispose(); } catch (_) { /* ignore */ }
    runtime?.dispose();
    try { if (decodeWindow && !decodeWindow.isDestroyed()) decodeWindow.destroy(); } catch (_) { /* ignore */ }
  });
}
