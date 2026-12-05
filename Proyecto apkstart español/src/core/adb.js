'use strict';
/**
 * Envoltorio del cliente adb
 * Solo hace la parte que necesita apkstart: instalar / iniciar / detener / desinstalar / sincronizar archivos / capturar pantalla
 */
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const COMMON_ADB_PATHS = [
  path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk', 'platform-tools', 'adb.exe'),
  'C:\\Android\\platform-tools\\adb.exe',
  'C:\\adb\\adb.exe',
  'C:\\LDPlayer\\LDPlayer9\\adb.exe',
  'C:\\Program Files\\Netease\\MuMuPlayer-12.0\\shell\\adb.exe',
  'C:\\Program Files\\BlueStacks_nxt\\HD-Adb.exe',
];

/**
 * Traduce a un texto que el usuario pueda entender la causa original de fallo de pm install.
 * Conserva al final el código de error original para facilitar la búsqueda y la resolución de problemas.
 */
function friendlyInstallError(raw) {
  const code = /INSTALL_[A-Z_]+/.exec(raw);
  const tag = code ? code[0] : '';
  const table = {
    INSTALL_FAILED_NO_MATCHING_ABIS:
      'Error de instalación: esta aplicación solo incluye bibliotecas nativas ARM (como la mayoría de las aplicaciones chinas), '
      + 'y la imagen del sistema actual no tiene capa de traducción ARM. ApkStart cambiará automáticamente a la imagen de compatibilidad con la capa de traducción más reciente y lo reintentará.',
    INSTALL_FAILED_OLDER_SDK:
      'Error de instalación: la aplicación requiere una versión de Android superior a la del entorno actual (se necesita una imagen de sistema más reciente).',
    INSTALL_PARSE_FAILED_NO_CERTIFICATES:
      'Error de instalación: el APK no tiene una firma válida y no se puede instalar.',
    INSTALL_PARSE_FAILED_INCONSISTENT_CERTIFICATES:
      'Error de instalación: la firma no coincide con la de la versión instalada; desinstala primero la versión anterior y vuelve a instalar.',
    INSTALL_FAILED_VERSION_DOWNGRADE:
      'Error de instalación: el dispositivo ya tiene una versión más reciente y no se puede sobrescribir con una anterior.',
    INSTALL_FAILED_INSUFFICIENT_STORAGE:
      'Error de instalación: no hay suficiente espacio en disco para el entorno; libera espacio e inténtalo de nuevo.',
    INSTALL_FAILED_INVALID_APK:
      'Error de instalación: el archivo APK está dañado o incompleto (puede que la descarga no terminara); vuelve a obtenerlo.',
    INSTALL_FAILED_INVALID_URI: 'Error de instalación: la ruta del APK contiene caracteres especiales; mueve el archivo a una ruta solo con caracteres ingleses y vuelve a intentarlo.',
    INSTALL_FAILED_ALREADY_EXISTS: 'Error de instalación: ya existe una aplicación con el mismo nombre y distinta firma; desinstálala primero.',
    INSTALL_FAILED_UPDATE_INCOMPATIBLE: 'Error de instalación: la firma no coincide con la de la versión instalada; desinstala primero la versión anterior.',
    INSTALL_FAILED_DEPRECATED_SDK_VERSION:
      'Error de instalación: es una aplicación para versiones muy antiguas de Android (targetSdk demasiado bajo) y Android 14 bloquea su instalación por defecto. '
      + 'ApkStart lo reintentará automáticamente con el parámetro oficial de omisión.',
    INSTALL_FAILED_TEST_ONLY: 'Error de instalación: es un paquete solo para pruebas; se reintentó automáticamente con el parámetro de paquetes de prueba.',
    INSTALL_FAILED_MISSING_SHARED_LIBRARY: 'Error de instalación: la aplicación depende de características del dispositivo (como bibliotecas de un fabricante concreto) que no existen en este entorno.',
    INSTALL_FAILED_USER_RESTRICTION: 'Error de instalación: el sistema ha restringido la instalación; reinicia el entorno e inténtalo de nuevo.',
    INSTALL_FAILED_CONFLICTING_PROVIDER: 'Error de instalación: conflicto de ContentProvider con una aplicación existente; desinstala la aplicación en conflicto.',
    INSTALL_FAILED_INTERNAL_ERROR: 'Error de instalación: error interno del sistema (frecuente por falta de espacio o porque el arranque no ha terminado); reinicia el entorno e inténtalo de nuevo.',
  };
  const msg = table[tag];
  return msg ? `${msg} (${tag})` : `Error de instalación: ${raw}`;
}

/** Traduce el registro de fallo posterior al inicio a una causa comprensible */
function friendlyLaunchError(raw, pkg) {
  const t = String(raw || '');
  if (/DoBadTrampoline|libndk_translation|houdini|SIGABRT.*arm/i.test(t)) {
    return `${pkg || 'La aplicación'} se cerró al iniciar: la capa de traducción ARM no es compatible con el manejo de señales de esta aplicación. `
      + 'ApkStart cambiará automáticamente a la imagen de compatibilidad de Android 14 y lo reintentará.';
  }
  if (/UnsatisfiedLinkError|dlopen failed|couldn't find "lib|\.so.*not found/i.test(t)) {
    return `${pkg || 'La aplicación'} se cerró al iniciar: faltan bibliotecas nativas del dispositivo (la aplicación puede ofrecer solo versión ARM). `
      + 'Se cambiará automáticamente a la imagen de compatibilidad con capa de traducción ARM y se reintentará.';
  }
  if (/ClassNotFoundException|NoClassDefFoundError|AndroidRuntime/i.test(t)) {
    return `${pkg || 'La aplicación'} se cierra al iniciar (excepción interna de la aplicación; puede deberse al entorno del emulador o a la falta de servicios de Google).`;
  }
  if (/java\.lang\.SecurityException|Permission Denial/i.test(t)) {
    return `${pkg || 'La aplicación'} no se pudo iniciar: el sistema rechazó la solicitud de inicio (problema de permisos o de firma).`;
  }
  return `${pkg || 'La aplicación'} no se pudo iniciar${t ? `: ${t.slice(0, 240)}` : ' (el proceso no sigue activo)'}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Puntos de entrada de inicio ya resueltos (adbPath|pkg → activity), válidos 10 minutos */
const LAUNCHER_CACHE = new Map();

/**
 * El adb de Windows no trata de forma estable las rutas no ASCII (los nombres de usuario / carpetas de descargas en chino son muy comunes).
 * Antes de instalar se copia el APK a una carpeta temporal solo ASCII y se borra al terminar.
 */
function stageApk(apkPath) {
  const p = String(apkPath || '');
  if (/^[\x20-\x7e]*$/.test(p) && p.length < 200) return { path: p, staged: false };
  const dir = path.join(os.tmpdir(), 'apkstart-install');
  fs.mkdirSync(dir, { recursive: true });
  const name = `${crypto.createHash('sha1').update(p).digest('hex').slice(0, 12)}.apk`;
  const target = path.join(dir, name);
  fs.copyFileSync(p, target);
  return { path: target, staged: true };
}

function unstage(staged) {
  if (!staged) return;
  try { fs.rmSync(staged, { force: true }); } catch (_) { /* ignore */ }
}

/**
 * Compone la «Activity» en el componente completo que necesita am start -n.
 * Hay que admitir las dos formas:
 *   - Solo el nombre de clase (así lo guardaba el apps.json antiguo): `MainActivity` / `.MainActivity` → `<pkg>/<activity>`
 *   - Componente completo (la salida de `cmd package resolve-activity`): `com.a.b/.Main` → se usa tal cual
 * La implementación antigua componía incondicionalmente `${pkg}/${activity}`, y con un componente completo quedaba `pkg/pkg/class`,
 * am start lo cancelaba directamente (result code=-92) y el síntoma era «al pulsar el icono solo se ve el escritorio de Android».
 */
function componentArg(pkg, activity) {
  const a = String(activity || '').trim();
  if (!a) return '';
  if (a.includes('/')) return a;
  return `${pkg}/${a}`;
}

/** De la salida de `cmd package resolve-activity --brief` extrae el componente que pertenece a pkg (tolera líneas vacías finales/líneas priority) */
function parseResolvedActivity(pkg, out) {
  const lines = String(out || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const m = /^([\w.]+)\/([.\w$]+)$/.exec(lines[i]);
    if (m && m[1] === pkg) return `${m[1]}/${m[2]}`;
  }
  return '';
}

/**
 * El límite de tiempo de adb install estaba fijado en 240 s, pero con paquetes de más de 2 GB en un disco lento
 * «push + instalación + dexopt» supera fácilmente los 4 minutos: al agotarse se tomaba por un fallo de instalación,
 * y el usuario veía «el paquete grande no hizo nada / falló». Aquí se amplía según el tamaño del paquete, con un tope de 20 minutos.
 */
function installTimeoutMs(bytes) {
  const mb = Math.max(1, Number(bytes || 0) / 1048576);
  return Math.min(1200000, Math.max(240000, Math.round(60000 + mb * 120)));
}

class AdbError extends Error {
  constructor(message, stderr, code) {
    super(message);
    this.stderr = stderr;
    this.code = code;
  }
}

/**
 * Analiza la salida de `find -exec stat -c '%Y|%s|%n'`.
 * Devolver null indica que la salida no parece un resultado de stat (el dispositivo no lo admite).
 */
function parseStatList(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  const rows = [];
  for (const l of lines) {
    const m = /^(\d{9,})\|(\d+)\|(.+)$/.exec(l);
    if (!m) continue;
    const rel = m[3].replace(/^\.\//, '');
    if (!rel || rel.endsWith('/')) continue;
    rows.push({ rel, size: Number(m[2]), mtime: Number(m[1]) * 1000 });
  }
  // Hay salida pero no se puede analizar ni una sola línea → significa que no es formato stat
  if (!rows.length) return null;
  return rows;
}

class AdbClient {
  constructor({ adbPath, serial }) {
    this.adbPath = adbPath || 'adb';
    this.serial = serial || '';
    this._input = null;        // proceso `adb shell` residente
    this._inputSeq = 0;
    this._waiters = new Map(); // id -> { resolve, reject, timer, token }
  }

  static resolveAdb(explicit, appRoot) {
    const candidates = [
      explicit,
      appRoot && path.join(appRoot, 'tools', 'platform-tools', 'adb.exe'),
      ...COMMON_ADB_PATHS,
    ].filter(Boolean);
    for (const c of candidates) {
      try { if (fs.existsSync(c)) return c; } catch (_) { /* ignore */ }
    }
    return 'adb'; // se deja al PATH
  }

  _args(args, withSerial = true) {
    const a = [];
    if (withSerial && this.serial) a.push('-s', this.serial);
    return a.concat(args);
  }

  _adbEnv() {
    return { ...process.env, ANDROID_ADB_SERVER_PORT: process.env.ANDROID_ADB_SERVER_PORT || '5044' };
  }

  exec(args, { timeout = 30000, withSerial = true, binary = false } = {}) {
    return new Promise((resolve, reject) => {
      const finalArgs = this._args(args, withSerial);
      execFile(this.adbPath, finalArgs, {
        timeout,
        maxBuffer: 64 * 1024 * 1024,
        encoding: binary ? 'buffer' : 'utf8',
        windowsHide: true,
        // Comparte con el emulador del entorno el puerto del adb server dedicado (por defecto 5044), aislado del adb de WSA / de emuladores de terceros
        // en el 5037, para evitar que el registro se expulse repetidamente y el dispositivo quede offline
        env: this._adbEnv(),
      }, (err, stdout, stderr) => {
        if (err) {
          // El motivo del fallo de adb install se escribe en stdout y el código de salida no es 0;
          // la versión antigua solo miraba stderr, por lo que el usuario veía siempre una frase vaga de «fallo».
          const text = [stdout, stderr, err.message].filter(Boolean).join('\n').trim();
          const e = new AdbError(`adb ${finalArgs.join(' ')} falló: ${text}`, stderr, err.code);
          e.stdout = stdout;
          e.raw = text;
          return reject(e);
        }
        resolve({ stdout, stderr });
      });
    });
  }

  async shell(cmd, opts = {}) {
    const { stdout } = await this.exec(['shell', cmd], opts);
    return typeof stdout === 'string' ? stdout.trim() : stdout;
  }

  /**
   * Canal de entrada residente.
   * La rueda/atrás son entradas de alta frecuencia: ejecutar un adb con execFile por cada paso de la rueda lanzaría un montón de procesos,
   * y el escritorio se notaría claramente entrecortado. Aquí se reutiliza un único `adb shell`, con un comando por línea y al final un
   * echo con una marca de fin — así se sabe cuándo ha terminado de verdad el comando y se forma de manera natural una contrapresión,
   * sin que los comandos de deslizamiento formen una larga cola en el shell.
   */
  _inputSession() {
    const old = this._input;
    if (old && old.exitCode === null && !old.killed && old.stdin && old.stdin.writable) return old;
    if (old) this.disposeInput();

    const p = spawn(this.adbPath, this._args(['shell'], true), {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: this._adbEnv(),
    });
    this._input = p;
    let buf = '';
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        for (const [id, w] of this._waiters) {
          // La línea entera debe ser igual a la marca: algunos shell repiten (eco) toda la línea de comando,
          // y con contains se tomaría «lo que se acaba de escribir» por «ya ejecutado», con lo que los deslizamientos se acumularían.
          if (line === w.token) {
            this._waiters.delete(id);
            clearTimeout(w.timer);
            w.resolve(true);
            break;
          }
        }
      }
    });
    p.stderr.on('data', () => { /* se ignora: los avisos como dispositivo desconectado los cubre quien llama */ });
    p.stdin.on('error', () => { /* al desconectarse lo limpia exit de forma unificada */ });
    p.on('error', () => { this._failWaiters(new Error('Error al iniciar adb shell')); });
    p.on('exit', () => {
      if (this._input === p) this._input = null;
      this._failWaiters(new Error('adb shell ha terminado'));
    });
    return p;
  }

  _failWaiters(err) {
    for (const [, w] of this._waiters) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    this._waiters.clear();
  }

  /** Ejecuta un comando input de la lista blanca; si falla, recicla la sesión y quien llama puede volver a un adb de un solo uso */
  async input(cmd, { timeout = 4000 } = {}) {
    const { isInputCommand } = require('./pointer');
    if (!isInputCommand(cmd)) throw new Error('Comando de entrada no válido');
    const p = this._inputSession();
    const id = ++this._inputSeq;
    const token = `__APKSTART_${id}__`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._waiters.delete(id);
        this.disposeInput();
        reject(new Error('Tiempo de espera agotado en el comando input'));
      }, timeout);
      this._waiters.set(id, { resolve, reject, timer, token });
      try {
        p.stdin.write(`${cmd}; echo ${token}\n`);
      } catch (e) {
        this._waiters.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  disposeInput() {
    const p = this._input;
    this._input = null;
    for (const [, w] of this._waiters) {
      clearTimeout(w.timer);
      w.reject(new Error('El canal de entrada está cerrado'));
    }
    this._waiters.clear();
    if (p) {
      try { p.stdin.end(); } catch (_) { /* ignore */ }
      try { p.kill(); } catch (_) { /* ignore */ }
    }
  }

  async version() {
    const { stdout } = await this.exec(['version'], { withSerial: false });
    const m = /version\s+([\d.]+)/i.exec(stdout);
    return m ? m[1] : stdout.trim();
  }

  async connect() {
    if (!this.serial.includes(':')) return true;
    try {
      await this.exec(['connect', this.serial], { withSerial: false, timeout: 15000 });
    } catch (_) { /* puede que ya esté conectado */ }
    return this.isOnline();
  }

  async isOnline() {
    try {
      const { stdout } = await this.exec(['get-state'], { timeout: 8000 });
      return stdout.trim() === 'device';
    } catch (_) {
      // get-state no está disponible cuando no se especifica serial, y se recurre a la lista de devices
      try {
        const { stdout } = await this.exec(['devices'], { withSerial: false, timeout: 8000 });
        return stdout.split('\n').some((l) => l.startsWith(this.serial) && l.includes('device'));
      } catch (_) {
        return false;
      }
    }
  }

  async devices() {
    const { stdout } = await this.exec(['devices', '-l'], { withSerial: false });
    return stdout.split('\n').slice(1)
      .map((l) => l.trim())
      .filter((l) => l && l.includes('device') && !l.startsWith('*'))
      .map((l) => {
        const parts = l.split(/\s+/);
        return { serial: parts[0], state: parts[1], model: (l.match(/model:(\S+)/) || [])[1] || '' };
      })
      .filter((d) => d.state === 'device');
  }

  /**
   * Instala un solo APK, con degradación automática:
   *  - Por defecto se quita -g (conceder automáticamente todos los permisos hace caer PermissionController en algunas imágenes);
   *  - Se pasa --bypass-low-target-sdk-block, para resolver que Android 14 se niegue a instalar aplicaciones con targetSdk antiguo;
   *  - Si la versión de adb no reconoce ese parámetro / rutas con caracteres chinos / errores de transporte, se cambia automáticamente de forma de escribir y se reintenta;
   *  - NO_MATCHING_ABIS lanza un error con code, y se deja a la capa superior el cambio automático a la imagen de compatibilidad.
   */
  async install(apkPath) {
    if (!fs.existsSync(apkPath)) throw new Error(`El APK no existe: ${apkPath}`);
    const staged = stageApk(apkPath);
    const file = staged.path;
    const variants = [
      // -g concede automáticamente los permisos de ejecución, evitando los cuadros de autorización dentro de la aplicación; si alguna imagen no lo admite, se degrada quitándolo automáticamente
      ['install', '-r', '-t', '-g', '--bypass-low-target-sdk-block', file],
      ['install', '-r', '-t', '--bypass-low-target-sdk-block', file],
      ['install', '-r', '-t', file],
      ['install', '-r', file],
    ];
    let last = '';
    let timeout = 240000;
    try { timeout = installTimeoutMs(fs.statSync(file).size); } catch (_) { /* si no se puede obtener el tamaño se usa el valor por defecto */ }
    try {
      for (const args of variants) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const { stdout } = await this.exec(args, { timeout });
          if (/Failure|Error/i.test(stdout) && !/Success/i.test(stdout)) {
            throw new Error(String(stdout).trim());
          }
          return stdout.trim();
        } catch (e) {
          const raw = String(e.raw || e.stdout || e.message || '');
          last = raw;
          const tag = (/INSTALL_[A-Z_]+/.exec(raw) || [])[0] || '';

          if (tag === 'INSTALL_FAILED_NO_MATCHING_ABIS') {
            const err = new Error(friendlyInstallError(raw));
            err.code = 'NO_MATCHING_ABIS';
            err.raw = raw;
            throw err;
          }
          // Un adb antiguo no reconoce el parámetro nuevo / la marca de paquete de pruebas → se cambia de forma de escribir
          if (/Unknown option|unrecognized option|Unknown command/i.test(raw)) continue;
          if (tag === 'INSTALL_FAILED_TEST_ONLY' || tag === 'INSTALL_FAILED_DEPRECATED_SDK_VERSION') continue;
          // Errores de transporte (dispositivo desconectado, reinicio del adb server): se reintenta una vez
          if (/device (not found|offline)|closed|protocol fault|no devices/i.test(raw)) {
            // eslint-disable-next-line no-await-in-loop
            await sleep(1500);
            continue;
          }
          if (tag) {
            const err = new Error(friendlyInstallError(raw));
            err.code = tag;
            err.raw = raw;
            throw err;
          }
          // No se obtuvo un código de error claro: se prueba con la última forma de escribir
        }
      }
      const err = new Error(friendlyInstallError(last || 'Error de instalación; no se obtuvo una causa clara'));
      err.code = (/INSTALL_[A-Z_]+/.exec(last) || [])[0] || 'INSTALL_UNKNOWN';
      err.raw = last;
      throw err;
    } finally {
      unstage(staged.staged ? file : null);
    }
  }

  /** APK divididos (los varios fragmentos que salen de .apks / .xapk) se instalan con install-multiple */
  async installMultiple(apkPaths) {
    if (!apkPaths || !apkPaths.length) throw new Error('No hay APK divididos que instalar');
    const staged = apkPaths.map((p) => stageApk(p));
    const files = staged.map((s) => s.path);
    const totalBytes = staged.reduce((n, s) => n + (fs.existsSync(s.path) ? fs.statSync(s.path).size : 0), 0);
    const timeout = installTimeoutMs(totalBytes);
    try {
      for (const extra of [['-r', '-t', '--bypass-low-target-sdk-block'], ['-r', '-t']]) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const { stdout } = await this.exec(['install-multiple', ...extra, ...files], { timeout });
          if (/Failure|Error/i.test(stdout) && !/Success/i.test(stdout)) throw new Error(stdout);
          return stdout.trim();
        } catch (e) {
          const raw = String(e.raw || e.stdout || e.message || '');
          if (/Unknown option|unrecognized option/i.test(raw)) continue;
          if (/INSTALL_FAILED_NO_MATCHING_ABIS/.test(raw)) {
            const err = new Error(friendlyInstallError(raw));
            err.code = 'NO_MATCHING_ABIS';
            throw err;
          }
          throw new Error(friendlyInstallError(raw));
        }
      }
      throw new Error('Error al instalar el APK dividido');
    } finally {
      staged.forEach((s) => unstage(s.staged ? s.path : null));
    }
  }

  async uninstall(pkg) {
    try {
      await this.exec(['uninstall', pkg], { timeout: 60000 });
    } catch (e) {
      // Algunos dispositivos requieren indicar el user
      await this.exec(['shell', 'pm', 'uninstall', '--user', '0', pkg], { timeout: 60000 });
    }
  }

  async isInstalled(pkg) {
    const out = await this.shell(`pm path ${pkg}`);
    return /package:/.test(out);
  }

  async listPackages() {
    const out = await this.shell('pm list packages -3');
    return out.split('\n').map((l) => l.replace('package:', '').trim()).filter(Boolean);
  }

  /** Resuelve desde el sistema la Activity de inicio real (respaldo cuando no se puede resolver desde el manifiesto) */
  /** Tras actualizar la aplicación el punto de entrada puede cambiar; antes de resolver se saca este paquete de la caché */
  clearLauncherCache(pkg) {
    if (!pkg) { LAUNCHER_CACHE.clear(); return; }
    LAUNCHER_CACHE.delete(`${this.adbPath}|${pkg}`);
  }

  async resolveLauncher(pkg) {
    // Resolver la Activity de entrada requiere un viaje de ida y vuelta de adb (~200-400 ms), y dentro de una sesión de inicio no cambia.
    // Se cachea, y la segunda vez que se pulsa la misma aplicación se salta directamente; caduca sola a los 10 minutos, y reinstalar la aplicación tampoco usará una entrada equivocada.
    const key = `${this.adbPath}|${pkg}`;
    const hit = LAUNCHER_CACHE.get(key);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.value;
    try {
      const out = await this.shell(
        `cmd package resolve-activity --brief ${pkg}`, { timeout: 10000 },
      );
      const comp = parseResolvedActivity(pkg, out);
      if (comp) {
        LAUNCHER_CACHE.set(key, { value: comp, at: Date.now() });
        return comp;
      }
    } catch (_) { /* se recurre a monkey */ }
    return null;
  }

  /** Si la aplicación está realmente viva: que am start devuelva éxito ≠ que el proceso no se haya caído */
  async waitAppAlive(pkg, timeoutMs = 12000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      // eslint-disable-next-line no-await-in-loop
      const pid = await this.shell(`pidof ${pkg}`, { timeout: 6000 }).catch(() => '');
      if (String(pid).trim()) return { ok: true };
      // eslint-disable-next-line no-await-in-loop
      await sleep(1000);
    }
    let crash = '';
    try {
      crash = await this.shell(
        `logcat -d -t 250 -v brief AndroidRuntime:E DEBUG:E libc:E 2>/dev/null | `
        + `grep -i -E '${pkg}|FATAL|ndk_translation|SIGABRT|SIGSEGV|UnsatisfiedLink' | tail -n 30`,
        { timeout: 12000 },
      );
    } catch (_) { /* ignore */ }
    const text = String(crash || '').trim();
    // Sin registro de fallo no se puede afirmar que falló: algunas aplicaciones grandes tardan 20-40 segundos en el primer inicio
    return { ok: false, crash: text, uncertain: !text };
  }

  /**
   * Inicia la aplicación, con tres niveles de degradación:
   *   ventana freeform independiente → pantalla completa normal → respaldo monkey;
   * cada vez se verifica si el proceso está vivo, y si se cae se captura logcat y se lanza un error con code para que la capa superior cambie automáticamente de imagen.
   */
  async startApp(pkg, activity, { freeform = true, bounds = null, forceStop = false } = {}) {
    if (forceStop) await this.forceStop(pkg);
    // Hay que usar el punto de entrada LAUNCHER resuelto por el sistema, y no basta con la Activity principal resuelta dentro del APK:
    // en muchas aplicaciones (Hongguo, de series cortas, etc.) la página de inicio es la que hace la inicialización real, y entrar directamente en la Activity principal
    // lanza "had you called RpcService.init", con el síntoma de que al abrirse parpadea y desaparece.
    const resolved = (await this.resolveLauncher(pkg).catch(() => '')) || activity;
    // resolved puede ser un componente completo (pkg/class) o solo el nombre de clase (apps.json antiguo);
    // aquí se unifica en el componente completo que pide am start -n, para evitar que el sistema cancele pkg/pkg/class.
    const comp = componentArg(pkg, resolved);
    const intent = comp
      ? ['-n', comp]
      : ['-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-p', pkg];
    const modes = freeform
      ? [['--windowingMode', '5'], []]
      : [[]];
    let lastError = '';

    for (const mode of modes) {
      const parts = ['am', 'start', ...mode, '--activity-clear-top', ...intent];
      let out = '';
      try {
        // eslint-disable-next-line no-await-in-loop
        out = await this.shell(parts.join(' '), { timeout: 20000 });
      } catch (e) {
        lastError = String(e.message || e);
        continue;
      }
      if (/Error|Exception/i.test(out)) { lastError = out; continue; }

      if (bounds) this.resizeTaskOfPackage(pkg, bounds).catch(() => {});
      // eslint-disable-next-line no-await-in-loop
      const alive = await this.waitAppAlive(pkg, 6000);
      if (alive.ok) return out;
      if (alive.uncertain) return `${out}\n (la aplicación aún se está cargando)`;
      lastError = alive.crash || lastError;
      // Cuando el registro de fallo apunta claramente a la capa de traducción ARM no se reintenta, y se entrega directamente a la capa superior para que cambie a la imagen de compatibilidad
      if (/DoBadTrampoline|libndk_translation|UnsatisfiedLinkError|dlopen failed/i.test(alive.crash || '')) {
        const err = new Error(friendlyLaunchError(alive.crash, pkg));
        err.code = 'APP_CRASHED';
        err.crash = alive.crash;
        throw err;
      }
    }

    // respaldo monkey: en algunas imágenes am start -a/-c/-p no resuelve el launcher
    try {
      const out = await this.shell(
        `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`, { timeout: 20000 },
      );
      const alive = await this.waitAppAlive(pkg, 12000);
      if (alive.ok || alive.uncertain) return out;
      lastError = alive.crash || lastError;
    } catch (e) {
      // Si hay información de fallo clara se usa con prioridad; si no, se conserva el error de inicio original
      if (!lastError) lastError = String(e.message || e);
    }

    if (!lastError) return 'started';
    const err = new Error(friendlyLaunchError(lastError, pkg));
    err.code = 'APP_CRASHED';
    err.crash = lastError;
    throw err;
  }

  async forceStop(pkg) {
    try { await this.shell(`am force-stop ${pkg}`); } catch (_) { /* ignore */ }
  }

  async runningPackages() {
    try {
      const out = await this.shell('dumpsys activity activities | grep -E "mResumedActivity|ResumedActivity"');
      const pkgs = [...out.matchAll(/([a-zA-Z][\w.]+\/[.\w$]+)/g)].map((m) => m[1].split('/')[0]);
      return [...new Set(pkgs)];
    } catch (_) {
      return [];
    }
  }

  async taskIdOfPackage(pkg) {
    try {
      const out = await this.shell('dumpsys activity recents');
      const blocks = out.split('Recent #');
      for (const b of blocks) {
        if (!b.includes(pkg)) continue;
        const m = /taskId=(\d+)/.exec(b) || /^\d+/.exec(b);
        if (m) return Number(m[1] || m[0]);
      }
    } catch (_) { /* ignore */ }
    return null;
  }

  async resizeTaskOfPackage(pkg, bounds) {
    const id = await this.taskIdOfPackage(pkg);
    if (!id) return false;
    await this.shell(`am task resize ${id} ${bounds.left} ${bounds.top} ${bounds.right} ${bounds.bottom}`);
    return true;
  }

  /** Activa la compatibilidad con freeform (ventana independiente); si falla no afecta al flujo principal */
  async ensureFreeform() {
    // Se compone en un solo adb shell: 4 execFile independientes en Windows tardan 600 ms+,
    // y este tramo cae justo en la espera de «abrir la aplicación».
    const out = await this.shell(
      'settings put global enable_freeform_support 1 ; '
      + 'settings put global force_resizable_activities 1 ; '
      + 'settings put global development_settings_enabled 1 ; '
      + 'settings get global enable_freeform_support',
      { timeout: 12000 },
    ).catch(() => '0');
    return String(out).trim().split(/\r?\n/).pop().trim() === '1';
  }

  async wmSize() {
    const out = await this.shell('wm size');
    const m = /(\d+)x(\d+)/.exec(out.split('\n').pop() || out);
    return m ? { width: Number(m[1]), height: Number(m[2]) } : null;
  }

  async androidVersion() {
    return (await this.shell('getprop ro.build.version.release').catch(() => '')).trim();
  }

  async sdkInt() {
    const v = await this.shell('getprop ro.build.version.sdk').catch(() => '0');
    return Number(v.trim()) || 0;
  }

  async screenshot() {
    const { stdout } = await this.exec(['exec-out', 'screencap', '-p'], { binary: true, timeout: 20000 });
    return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  }

  async push(local, remote) {
    await this.exec(['push', local, remote], { timeout: 180000 });
  }

  async pull(remote, local) {
    await this.exec(['pull', remote, local], { timeout: 180000 });
  }

  async shellMkdir(remote) {
    await this.shell(`mkdir -p "${remote}"`);
  }

  async listRemote(remote) {
    const out = await this.shell(`ls -l "${remote}" 2>/dev/null`);
    return String(out).split('\n').map((line) => {
      const l = line.trim();
      if (!l || l.startsWith('total ')) return null;
      // El ls -l de Android tiene dos formatos, «con group» y «sin group», y la fecha puede ser
      // "2026-11-12 18:52" o "Nov 12 18:52"; con una regex fija no se analizaría nada.
      // El 2.º número tras los bits de permisos es el tamaño del archivo y el último segmento es el nombre.
      const parts = l.split(/\s+/);
      if (parts.length < 6 || !/^[\-dl]/.test(parts[0])) return null;
      const sizeIdx = parts.findIndex((p, i) => i >= 2 && /^\d+$/.test(p)
        && /(\d{4}-\d{2}-\d{2}|^[A-Za-z]{3}$)/.test(parts[i + 1] || ''));
      if (sizeIdx < 0) return null;
      const size = Number(parts[sizeIdx]);
      // El nombre del archivo va después del token «hora:minuto» (el tramo de fecha tiene 2-3 tokens, no es fijo)
      const timeIdx = parts.findIndex((p, i) => i > sizeIdx && /^\d{1,2}:\d{2}(:\d{2})?$/.test(p));
      const name = parts.slice((timeIdx >= 0 ? timeIdx : sizeIdx + 2) + 1).join(' ');
      return name ? { isDir: parts[0][0] === 'd', size, name } : null;
    }).filter(Boolean);
  }

  /**
   * Lista remota con mtime real (toybox stat).
   * La fecha de ls -l es «mes día hora:minuto» y no se puede convertir de forma fiable, con lo que la sincronización juzgaría erróneamente que «cada vez ha cambiado».
   * Devolver null indica que el dispositivo no admite stat, y quien llama debe volver a listRemote.
   */
  async listRemoteStat(remote) {
    let out = '';
    try {
      out = await this.shell(`cd "${remote}" 2>/dev/null && find . -type f -exec stat -c '%Y|%s|%n' {} + 2>/dev/null`);
    } catch (_) {
      return null;
    }
    const rows = parseStatList(out);
    if (!rows) return null;
    return rows;
  }

  /** Borra los datos de la aplicación */
  async clearData(pkg) {
    await this.shell(`pm clear ${pkg}`);
  }

  /** Exporta los datos de la aplicación (en Windows/versión de depuración se puede usar run-as; si no, se recurre a adb backup) */
  async exportAppData(pkg, localTarPath) {
    const remote = `/sdcard/apkstart-tmp-${pkg}.tar`;
    const cmd = `run-as ${pkg} tar -cf ${remote} . 2>/dev/null || (cd /data/data/${pkg} && tar -cf ${remote} .)`;
    await this.shell(cmd);
    await this.pull(remote, localTarPath);
    await this.shell(`rm -f ${remote}`).catch(() => {});
    return localTarPath;
  }

  async batteryOptimizeOff(pkg) {
    try { await this.shell(`dumpsys deviceidle whitelist +${pkg}`); } catch (_) { /* ignore */ }
  }

  /**
   * Concede de una vez los permisos de ejecución que solicita la aplicación.
   * Si no se conceden hay dos consecuencias: ① en el primer inicio sale el cuadro de autorización del sistema y el usuario ve «la aplicación no se abrió»;
   * ② tras borrar los datos (pm clear) los permisos se pierden, y la aplicación se queda detenida en la página de autorización.
   */
  async grantRuntimePermissions(pkg) {
    let dump = '';
    try {
      dump = await this.shell(`dumpsys package ${pkg}`, { timeout: 20000 });
    } catch (_) {
      return [];
    }
    const lines = String(dump).split(/\r?\n/);
    let inRuntime = false;
    const denied = [];
    for (const line of lines) {
      if (/^\s*runtime permissions:/.test(line)) { inRuntime = true; continue; }
      if (!inRuntime) continue;
      if (/^\s{0,6}\S/.test(line)) break; // se sale de la sección de runtime permissions
      const m = /^\s+([A-Za-z0-9_.]+):\s*granted=(\w+)/.exec(line);
      if (m && m[2] === 'false') denied.push(m[1]);
    }
    const granted = [];
    // La concesión se envía de una vez: cada pm grant en Windows es un proceso de 150 ms+,
    // cuatro o cinco permisos son 1 segundo, y esos comandos en sí no tienen ninguna dependencia entre sí.
    const cmds = [];
    for (const p of denied) cmds.push(`pm grant ${pkg} ${p}`);
    // Los permisos especiales pasan por appops; si no, seguirá apareciendo el cuadro emergente
    const ops = ['MANAGE_EXTERNAL_STORAGE', 'SYSTEM_ALERT_WINDOW', 'REQUEST_INSTALL_PACKAGES', 'WRITE_SETTINGS'];
    for (const op of ops) cmds.push(`cmd appops set ${pkg} ${op} allow`);
    if (cmds.length) {
      await this.shell(cmds.join(' ; '), { timeout: 20000 }).catch(() => '');
      granted.push(...denied);
    }
    return granted;
  }

  /**
   * Entra en el estado «esta es justo esta aplicación»:
   *  - Pliega la pantalla de bloqueo, para evitar que tras arrancar se quede en ella tapando la aplicación;
   *  - Oculta la barra de estado (conserva las teclas de navegación inferiores, para poder pulsar atrás/inicio cuando el ratón no está a mano);
   *  - Desactiva las animaciones del sistema, con una diferencia de sensación muy grande en equipos de pocos recursos.
   * Todos son comandos de nivel settings, de unos cientos de milisegundos, y llamarlos repetidamente no hace daño.
   */
  async prepareForeground() {
    // Antes se enviaban 7 comandos en serie, cada uno con un proceso adb nuevo (150~250 ms en Windows),
    // en total 1~1,7 segundos, todos cargados sobre la espera de «abrir la aplicación». Compuestos en un solo shell, solo queda un viaje de ida y vuelta.
    const cmds = [
      'wm dismiss-keyguard',
      'settings put global policy_control immersive.status=*',
      'settings put secure immersive_mode_confirmations confirmed',
      'settings put global window_animation_scale 0',
      'settings put global transition_animation_scale 0',
      'settings put global animator_duration_scale 0',
      'settings put system screen_off_timeout 2147483647',
      // Ojo: aquí ya no hay que escribir wm user-rotation / accelerometer_rotation.
      // La orientación la decide de forma unificada setOrientation / resetDisplayOverrides según el estado horizontal/vertical actual,
      // y fijar aquí lock 0 devolvería a vertical la orientación horizontal (imagen tumbada).
    ];
    await this.shell(cmds.join(' ; '), { timeout: 15000 }).catch(() => {});
    return true;
  }

  /** Asignación de clic derecho del ratón / botones laterales / atajos: pasa por el canal de entrada residente, y el clic derecho = atrás ya no tiene retrasos de ~100 ms */
  async _key(code) {
    try {
      await this.input(`input keyevent ${code}`);
    } catch (_) {
      // Cuando el entorno se acaba de reiniciar y el shell residente aún no ha conectado, se recurre a un adb de un solo uso, y este clic no se puede perder
      await this.shell(`input keyevent ${code}`, { timeout: 6000 }).catch(() => {});
    }
  }

  async keyBack() { return this._key(4); }
  async keyForward() { return this._key(125); }

  /**
   * Cambia entre «disposición de móvil / disposición de tableta».
   *
   * Clave: **nunca cambiar wm size**. Cambiar wm size modifica el tamaño físico del framebuffer del guest
   * (720x1280 -> 1280x720), mientras la ventana Qt incrustada mantiene su tamaño/orientación original, y la imagen queda
   * aplastada o tumbada 90° en conjunto, con la asignación de coordenadas del ratón también desordenada. Peor aún, la sobrescritura de wm size se persiste
   * en /data y sigue en vigor tras reiniciar — esa es la raíz de lo que los usuarios veían una y otra vez:
   * «bordes negros / no llena / no se puede hacer clic».
   *
   * Ahora solo se cambia la densidad lógica (wm density), y el framebuffer es siempre 720x1280 derecho:
   *   - 320dpi -> smallestWidth 360dp -> disposición de móvil
   *   - 190dpi -> smallestWidth 606dp (>=600dp) -> disposición de tableta / en columnas
   * El tamaño, la orientación y la asignación de clics no cambian en absoluto, así que no se tumba, no hay bordes negros y los clics siempre se corresponden.
   */
  async setOrientation(landscape) {
    try {
      // La rotación automática debe desactivarse (si no, los sensores girarían a su antojo), pero user_rotation debe fijarse según la orientación objetivo:
      // tras cambiar el panel físico a 1280x720, solo fijando user-rotation en 1 (90°)
      // Android maqueta según la orientación horizontal — si no, sigue renderizando el contenido vertical con rotation 0,
      // y al pegarlo Qt en la ventana horizontal queda «tumbado 90°».
      await this.shell('settings put system accelerometer_rotation 0; wm size reset', { timeout: 15000 });
      await this.shell(`wm user-rotation lock ${landscape ? 1 : 0}`, { timeout: 15000 });
      await this.shell(landscape ? 'wm density 190' : 'wm density reset', { timeout: 15000 });
      return true;
    } catch (_) {
      return false;
    }
  }

  /** Al iniciar se limpian los restos de sobrescrituras wm size / density de versiones antiguas (persistidas en /data, harían que se quedara tumbado siempre) */
  async resetDisplayOverrides(landscape = false) {
    try {
      await this.shell('wm size reset; wm density reset', { timeout: 15000 });
      await this.shell('settings put system accelerometer_rotation 0', { timeout: 15000 });
      await this.shell(`wm user-rotation lock ${landscape ? 1 : 0}`, { timeout: 15000 });
      return true;
    } catch (_) {
      return false;
    }
  }

  /** Resolución lógica actual (tras cambiar a horizontal, la ventana debe calcular la proporción de aspecto con ella) */
  async displaySize() {
    try {
      const out = await this.shell('wm size', { timeout: 8000 });
      const o = /Override size:\s*(\d+)x(\d+)/.exec(out);
      if (o) return { w: Number(o[1]), h: Number(o[2]) };
      const p = /Physical size:\s*(\d+)x(\d+)/.exec(out);
      if (p) return { w: Number(p[1]), h: Number(p[2]) };
    } catch (_) { /* ignore */ }
    return null;
  }

  /** Cuando el cuadro de autorización sigue al frente (se autorrepara aunque el usuario no esté ante el equipo), se cierra con la tecla atrás */
  async dismissPermissionDialog() {    try {
      const top = await this.shell('dumpsys activity activities', { timeout: 12000 });
      if (/GrantPermissionsActivity|permissioncontroller/i.test(String(top))) {
        await this.shell('input keyevent 4', { timeout: 6000 }).catch(() => {});
        return true;
      }
    } catch (_) { /* ignore */ }
    return false;
  }

  /**
   * Adaptación de pantalla: en pantalla completa cambia la resolución de Android al tamaño del monitor (el contenido se ajusta solo),
   * y en modo ventana restablece el preajuste vertical. Los comandos wm surten efecto en tiempo de ejecución y no hace falta reiniciar Android.
   */
  async setDisplaySize(width, height, density) {
    const w = Math.max(320, Math.round(Number(width) || 0));
    const h = Math.max(480, Math.round(Number(height) || 0));
    await this.shell(`wm size ${w}x${h}`);
    if (density) await this.shell(`wm density ${Math.max(120, Math.min(640, Math.round(density)))}`);
    return { w, h };
  }

  async resetDisplaySize() {
    await this.shell('wm size reset').catch(() => {});
    await this.shell('wm density reset').catch(() => {});
  }
}

module.exports = {
  AdbClient, AdbError, parseStatList, friendlyInstallError, friendlyLaunchError,
  componentArg, parseResolvedActivity,
};
