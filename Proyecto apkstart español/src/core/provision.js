'use strict';
/**
 * Autoarranque del entorno (Provisioning)
 *
 * ApkStart no depende de ningún emulador de terceros: adb, QEMU y la imagen del sistema los descarga, verifica y gestiona él mismo.
 * Todos los archivos del entorno se guardan bajo %APPDATA%\apkstart\runtime, lo que garantiza que se pueda escribir en cualquier ubicación de instalación.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawn, execFile } = require('child_process');
const store = require('./store');
const doctor = require('./doctor');
const { download, downloadAny, downloadAnyParallel, downloadMulti, head, discardPartial } = require('./download');
const { ZipArchive, ZipFile } = require('./zip');
const { Sources } = require('./sources');
const { cmpVer } = require('./version');

const IS_WIN = process.platform === 'win32';

const SOURCES = {
  adb: [
    'https://dl.google.com/android/repository/platform-tools-latest-windows.zip',
  ],
  qemuIndex: 'https://qemu.weilnetz.de/w64/',
  qemuFallback: [
    'https://qemu.weilnetz.de/w64/qemu-w64-setup-20260811.exe',
  ],
  // Índice oficial del SDK de Google: las direcciones reales de emulator y de la imagen del sistema se resuelven dinámicamente desde aquí, sin fijar números de versión
  sdkIndex: 'https://dl.google.com/android/repository/repository2-3.xml',
  sysImgIndexes: [
    'https://dl.google.com/android/repository/sys-img/android/sys-img2-3.xml',
    'https://dl.google.com/android/repository/sys-img/google_apis/sys-img2-3.xml',
  ],
  aehdFallback: 'https://dl.google.com/android/repository/aehd-windows_v2.2.zip',
  // Respaldo: versión conocida que se usa directamente cuando el índice no está disponible
  emulatorFallback: 'https://dl.google.com/android/repository/emulator-windows_x64-16847572.zip',
  sysimgFallback: 'https://dl.google.com/android/repository/sys-img/google_apis_playstore/x86_64-34_r14.zip',
  // Imagen de compatibilidad ARM (versión Google Play, con native bridge integrado)
  playImgIndex: 'https://dl.google.com/android/repository/sys-img/google_apis_playstore/sys-img2-3.xml',
  playImgFallback: 'https://dl.google.com/android/repository/sys-img/google_apis_playstore/x86_64-34_r14.zip',
  // Android-x86 9.0-r2 (x86_64): solo se usa cuando el usuario ya aportó su propio ISO
  iso: [
    'https://master.dl.sourceforge.net/project/android-x86/Release%209.0/android-x86_64-9.0-r2.iso?viasf=1',
    'https://nchc.dl.sourceforge.net/project/android-x86/Release%209.0/android-x86_64-9.0-r2.iso',
    'https://phoenixnap.dl.sourceforge.net/project/android-x86/Release%209.0/android-x86_64-9.0-r2.iso',
    'https://downloads.sourceforge.net/project/android-x86/Release%209.0/android-x86_64-9.0-r2.iso',
  ],
  isoSizeHint: 900 * 1024 * 1024,
  // La versión ligera (sin entorno) obtiene de aquí el «paquete completo del entorno»: el GitHub Release del propio proyecto.
  // Antes la versión ligera tenía que descargar por separado emulator / imagen del sistema desde dl.google.com, y con la red de China se solía
  // quedar en decenas de KB/s o incluso dar 404 directamente; con el paquete completo + el GitHub de este proyecto, la fuente de descarga y la de actualización
  // son el mismo sitio, y si algo falla solo hay que arreglarlo en un lugar.
  ghReleaseApi: 'https://api.github.com/repos/RoutineMiku/apkstart/releases',
  ghReleasePage: 'https://github.com/RoutineMiku/apkstart/releases',
  // Espejo de Gitee con el mismo contenido: desde China, api.github.com conectado directamente suele tardar decenas de segundos en responder, y Gitee unos cientos de milisegundos.
  // Se consultan los dos lados, y se usa el que primero entregue «la versión más alta con paquete completo del entorno».
  giteeReleaseApi: 'https://gitee.com/api/v5/repos/daily-miku/apkstart/releases',
  giteeReleasePage: 'https://gitee.com/daily-miku/apkstart/releases',
};

/**
 * El <url> del índice del SDK es una ruta relativa, y el directorio base es distinto en cada caso:
 *   repository2-3.xml      → https://dl.google.com/android/repository/
 *   sys-img/android/*.xml  → https://dl.google.com/android/repository/sys-img/android/
 * Por eso el directorio base se toma siempre como «el directorio donde está el propio archivo de índice». Antes, usar directamente el nombre del archivo como URL lanzaba Invalid URL.
 */
const REPO_BASE = 'https://dl.google.com/android/repository/';

function baseOf(indexUrl) {
  const s = String(indexUrl || '');
  const i = s.lastIndexOf('/');
  return i > 0 ? s.slice(0, i + 1) : REPO_BASE;
}

function absUrl(u, base = REPO_BASE) {
  const s = String(u || '').trim();
  if (!s) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
  return base + s.replace(/^\/+/, '');
}

/**
 * Se conserva una sola «imagen base universal».
 * La versión antigua usaba por defecto AOSP API30 + una imagen opcional de compatibilidad API34 Play, lo que provocaba:
 *   - Al instalar aplicaciones ARM chinas fallaba sin remedio, y había que cambiar de imagen a mano (barrera de uso);
 *   - Dos imágenes de 0,6~3 GB cada una, y la carpeta del entorno llegaba fácilmente a más de diez GB;
 *   - Cambiar de imagen requería wipe-data y se perdían todas las aplicaciones instaladas.
 * Ahora se unifica en Android 14 Google Play x86_64: las aplicaciones x86, las ARM y GMS pueden ejecutarse,
 * y en todo el equipo solo se guarda una capa base de solo lectura (compartida al estilo contenedor), que se descarga una sola vez bajo demanda.
 */
const PLAY_SYSIMG = { api: '34', tag: 'google_apis_playstore', abi: 'x86_64' };
const DEFAULT_SYSIMG = PLAY_SYSIMG;

const MIN_SIZE = {
  adb: 5 * 1024 * 1024,
  qemu: 60 * 1024 * 1024,
  iso: 400 * 1024 * 1024,
  disk: 1024 * 1024,
  emulator: 200 * 1024 * 1024,
  sysimg: 300 * 1024 * 1024,
  aeHD: 64 * 1024,
};

function run(cmd, args, { timeout = 60000, cwd, windowsHide = true } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, cwd, windowsHide, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? (err.code ?? 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err });
    });
  });
}

function fileSize(p) {
  try { return fs.statSync(p).size; } catch (_) { return 0; }
}

/**
 * Comprobación de integridad tras la descarga. Si no pasa, **se borra este archivo incompleto**.
 *
 * Antes aquí solo se lanzaba el error sin borrar el archivo, y en tmp se quedaba siempre un zip a medias. La próxima vez,
 * download() veía el archivo ya existente y reanudaba con Range — si el servidor/la fuente había cambiado, los bytes de la reanudación
 * no encajaban con la primera mitad, fallaba otra vez y dejaba otro trozo... lo que el usuario veía era «descarga repetida sin parar».
 */
function assertComplete(file, minBytes, label) {
  const size = fileSize(file);
  if (size >= minBytes) return size;
  discardPartial(file);
  throw new Error(`${label} descarga incompleta (${(size / 1048576).toFixed(1)} MB); se limpió, inténtalo de nuevo`);
}

/**
 * Caché en disco del resultado de la detección del entorno.
 *
 * `emulator -version` y `emulator -accel-check` tienen que lanzar cada vez un proceso emulator nuevo,
 * lo que en Windows se midió en 1~3 segundos; y estos dos resultados son constantes mientras «el motor/el controlador no cambien».
 * Antes solo se cacheaba 30 segundos en memoria, lo que equivale a volver a pagarlo en cada arranque en frío, y esos segundos caían justo en
 * el momento en que el usuario abría la aplicación. Aquí se guarda en %APPDATA% con una huella de «tamaño del exe + fecha de modificación + fecha del controlador AEHD + componente WHPX»,
 * y cualquier cambio de software o hardware la invalida automáticamente.
 */
const ENV_CACHE_TTL = 6 * 60 * 60 * 1000;
const ENV_CACHE_NEG_TTL = 10 * 60 * 1000; // el estado de aceleración «no disponible» solo se cree 10 min: el usuario puede haber ido justo a activar la virtualización

function envCacheFile() {
  return path.join(store.DATA_DIR, 'cache', 'env.json');
}

function statKey(p) {
  try {
    const s = fs.statSync(p);
    return `${s.size}:${Math.round(s.mtimeMs)}`;
  } catch (_) { return ''; }
}

class Provisioner {
  constructor(appRoot) {
    this.appRoot = appRoot;
    this._hypervisor = null;
    this._cache = { adbVersion: '', qemuVersion: '' };
    this._sources = new Sources(() => store.getSettings());
  }

  /** Entrada unificada para doble fuente/espejos (la caché de medición de velocidad también está aquí, compartida por varios componentes) */
  get sources() {
    return this._sources;
  }

  /** Huella de la caché: si cambia el archivo del motor o el controlador de aceleración, se cambia la key */
  _envKey(exe) {
    const aehd = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'aehd.sys');
    return [
      String(exe || '').replace(/\\/g, '/').toLowerCase(),
      statKey(exe),
      statKey(aehd),
      fs.existsSync('C:\\Windows\\System32\\WinHvPlatform.dll') ? '1' : '0',
    ].join('|');
  }

  envCacheGet(exe) {
    try {
      const j = JSON.parse(fs.readFileSync(envCacheFile(), 'utf8'));
      if (!j || j.key !== this._envKey(exe)) return null;
      return j;
    } catch (_) { return null; }
  }

  envCacheSet(exe, patch) {
    try {
      const key = this._envKey(exe);
      let cur = {};
      try { cur = JSON.parse(fs.readFileSync(envCacheFile(), 'utf8')) || {}; } catch (_) { /* primera vez */ }
      const base = cur.key === key ? cur : { key, version: null, accel: null, accelAt: 0 };
      const next = { ...base, ...patch, key, at: Date.now() };
      fs.mkdirSync(path.dirname(envCacheFile()), { recursive: true });
      fs.writeFileSync(envCacheFile(), JSON.stringify(next));
    } catch (_) { /* si la caché no se puede escribir no afecta al flujo principal */ }
  }

  /** Se llama cuando falla el arranque (problemas de aceleración/imagen): el próximo inicio vuelve a detectar, para no seguir usando una conclusión errónea */
  invalidateEnvCache() {
    this._cache = { adbVersion: '', qemuVersion: '' };
    try { fs.rmSync(envCacheFile(), { force: true }); } catch (_) { /* ignore */ }
  }

  // ---------------- Rutas ----------------

  get root() {
    const r = store.getSettings().runtime.dir;
    return r && r.trim() ? r : path.join(store.DATA_DIR, 'runtime');
  }

  paths() {
    const root = this.root;
    const sysTag = DEFAULT_SYSIMG.tag;
    const sysApi = DEFAULT_SYSIMG.api;
    const sysAbi = DEFAULT_SYSIMG.abi;
    // El AVD (con datos de usuario, aplicaciones instaladas e instantánea quickboot) debe ir a un sitio escribible y que no se limpie.
    // El entorno de la versión de un solo archivo se extrae con el paquete a una carpeta temporal, y poner el AVD allí equivale a perder las aplicaciones en cada salida.
    // Siempre que la carpeta del entorno no esté dentro de %APPDATA%, el AVD se fija en la carpeta de datos del usuario.
    // Además: se permite indicar por separado en Ajustes la «carpeta de datos de Android» — que es donde de verdad se consume el disco
    // (partición de datos de 6~24 GB + instantánea de 2~3 GB); si solo se mueve el entorno y no esta, la unidad C se llena igualmente.
    const explicitAvd = String(store.getSettings().runtime.avdDir || '').trim();
    const writable = explicitAvd || path.join(store.DATA_DIR, 'avd');
    const insideData = root.toLowerCase().startsWith(store.DATA_DIR.toLowerCase());
    // Dónde se coloca la imagen del sistema: **tiene prioridad la carpeta del entorno**.
    // El orden anterior era «prioridad a la carpeta de datos del usuario», con la consecuencia de que — el usuario cambiaba la carpeta del entorno a la unidad D para ahorrar espacio en C,
    // y tras descomprimir el paquete completo de 1,4 GB en D, materializeImages volvía a expandir el system.img de 3,3 GB en
    // C://Users//...//AppData//Roaming//apkstart//system-images, y C se llenaba igualmente, además de que
    // la misma imagen quedaba guardada dos veces en dos sitios (en la práctica 1,2 GB + 3,3 GB a la vez).
    // Ahora: si en la carpeta del entorno ya hay system-images (el resultado de descomprimir el paquete completo), se usa;
    // solo si no hay se recurre a la carpeta de datos del usuario (las versiones antiguas y la versión de un solo archivo tienen esta disposición).
    const rootImg = path.join(root, 'system-images');
    const dataImg = path.join(store.DATA_DIR, 'system-images');
    // Tres casos:
    //  1) Si la carpeta del entorno ya tiene una imagen (el resultado de descomprimir el paquete completo) → se usa esa;
    //  2) Usuarios antiguos/versión de un solo archivo que pusieron la imagen en la carpeta de datos del usuario → se usa la de allí;
    //  3) Instalación nueva (no hay en ninguno de los dos) → se coloca en la carpeta del entorno, porque la carpeta de datos del usuario puede ser una carpeta temporal
    //     redirigida (el ensamblado del entorno en CI es justo ese caso, y escribirlo mal haría fallar directamente la verificación).
    const sysRoot = fs.existsSync(rootImg) ? rootImg : (fs.existsSync(dataImg) ? dataImg : rootImg);
    return {
      root,
      qemuDir: path.join(root, 'qemu'),
      qemuExe: path.join(root, 'qemu', 'qemu-system-x86_64.exe'),
      qemuImg: path.join(root, 'qemu', 'qemu-img.exe'),
      adbDir: path.join(root, 'platform-tools'),
      adbExe: path.join(root, 'platform-tools', 'adb.exe'),
      // Entorno emulator (oficial de Google): root hace además de ANDROID_SDK_ROOT
      emulatorDir: path.join(root, 'emulator'),
      emulatorExe: path.join(root, 'emulator', 'emulator.exe'),
      sysImgRoot: sysRoot,
      sysImgDir: path.join(sysRoot, `android-${sysApi}`, sysTag, sysAbi),
      avdHome: insideData ? path.join(root, 'avd') : writable,
      aehdDir: path.join(root, 'aehd'),
      imagesDir: path.join(root, 'images'),
      iso: path.join(root, 'images', 'android-x86.iso'),
      disk: path.join(root, 'images', 'android.qcow2'),
      tmp: path.join(root, '_tmp'),
      sysTag, sysApi, sysAbi,
    };
  }

  ensureDirs() {
    const p = this.paths();
    for (const d of [p.root, p.qemuDir, p.adbDir, p.imagesDir, p.tmp, p.avdHome]) {
      fs.mkdirSync(d, { recursive: true });
    }
    return p;
  }

  /**
   * Guardia de disco: antes de descargar / descomprimir un componente grande, comprueba que la unidad de destino tenga espacio libre suficiente.
   * Si no, a mitad de la descarga se llenaría la unidad del sistema, o fallaría directamente la descompresión (dejando archivos a medias).
   * Se reserva 1 GB de colchón: tras descomprimir el emulador/imagen, las instantáneas y la partición de datos del usuario siguen creciendo.
   * @param {string} component Nombre del componente (decide la estimación del espacio necesario)
   * @param {string} targetDir Carpeta de escritura (con ella se localiza la unidad)
   */
  async guardDisk(component, targetDir) {
    const need = {
      adb: 64, emulator: 600, sysimg: 1800, playimg: 1800, qemu: 320, iso: 1100, aehd: 64,
      // Paquete completo del entorno: archivo comprimido de 1,5 GB + imagen de ~3,3 GB expandida, cuyos picos coexisten
      runtime: 5000,
    }[component] || 512; // MB
    const buf = 1024; // reserva adicional de 1 GB (instantánea / partición de datos / archivos intermedios de descompresión)
    const dir = targetDir || this.root;
    const free = doctor.freeDiskMB(dir);
    if (free && free < need + buf) {
      throw new Error(
        `Espacio insuficiente en el disco de destino: este componente necesita unos ${need + buf} MB, pero en la unidad de «${dir}» solo quedan ${free} MB.\n`
        + 'Recomendación: cambia la «Carpeta de datos del entorno» a una unidad con más espacio (Ajustes → Integración con el sistema → Carpeta de datos del entorno → Examinar), '
        + 'o libera espacio en disco / desinstala aplicaciones que no uses y vuelve a intentarlo.',
      );
    }
    return free;
  }

  // ---------------- Comprobación del entorno ----------------

  async hypervisor() {
    if (this._hypervisor !== null) return this._hypervisor;
    if (!IS_WIN) { this._hypervisor = { whpx: false, note: 'Plataforma que no es Windows' }; return this._hypervisor; }
    // Solo se hacen comprobaciones de archivos de nivel de milisegundos. El veredicto autorizado sobre si "WHPX está disponible" lo da emulator -accel-check,
    // para evitar lanzar aquí PowerShell (arranque en frío de 1-2 segundos) y ralentizar cada sondeo de estado.
    const dll = fs.existsSync('C:\\Windows\\System32\\WinHvPlatform.dll');
    this._hypervisor = {
      whpx: false,          // se sobrescribe con el valor real mediante emulatorAccel()
      dll,
      hypervisorPresent: false,
      note: dll
        ? 'El componente de plataforma de máquina virtual existe (su disponibilidad la comprueba el motor del entorno)'
        : 'No se detectó el componente Windows Hypervisor Platform: marca «Plataforma de máquina virtual» en «Activar o desactivar las características de Windows» y reinicia',
    };
    return this._hypervisor;
  }

  async adbVersion() {
    // Caché de 30 s, para que el sondeo de estado no lance procesos externos con frecuencia
    if (this._adbCache && Date.now() - this._adbCache.at < 30000) return this._adbCache.value;
    const { adbExe, adbDir } = this.paths();
    const candidates = [adbExe, path.join(this.appRoot, 'tools', 'platform-tools', 'adb.exe')];
    for (const c of candidates) {
      if (!fs.existsSync(c)) continue;
      const r = await run(c, ['version'], { timeout: 10000 });
      if (r.ok) {
        const m = /version\s+([\d.]+)/i.exec(r.stdout);
        const v = { ok: true, path: c, version: m ? m[1] : r.stdout.split('\n')[0].trim() };
        this._adbCache = { at: Date.now(), value: v };
        return v;
      }
    }
    this._adbCache = { at: Date.now(), value: { ok: false, path: '', version: '' } };
    return this._adbCache.value;
  }

  async qemuVersion() {
    if (this._qemuCache && Date.now() - this._qemuCache.at < 30000) return this._qemuCache.value;
    const p = this.paths();
    const candidates = [
      p.qemuExe,
      store.getSettings().runtime.qemuPath,
      'C:\\Program Files\\qemu\\qemu-system-x86_64.exe',   // ubicación de instalación predeterminada de winget
      path.join(this.appRoot, 'engine', 'qemu', 'qemu-system-x86_64.exe'),
    ].filter(Boolean);
    for (const c of candidates) {
      if (!fs.existsSync(c)) continue;
      const r = await run(c, ['--version'], { timeout: 15000 });
      if (r.ok || r.stdout) {
        const m = /QEMU emulator version\s+(\S+)/i.exec(r.stdout);
        const v = { ok: true, path: c, version: m ? m[1] : (r.stdout || '').split('\n')[0].trim() };
        this._qemuCache = { at: Date.now(), value: v };
        return v;
      }
    }
    this._qemuCache = { at: Date.now(), value: { ok: false, path: '', version: '' } };
    return this._qemuCache.value;
  }

  /** Verifica el descriptor de volumen primario ISO9660 ("CD001" en el desplazamiento 0x8001), para evitar tomar una página de error/un archivo a medias por una imagen */
  inspectIso(file) {
    const size = fileSize(file);
    if (!size) return { ok: false, iso9660: false, size: 0, reason: 'No descargada' };
    let magic = '';
    try {
      const fd = fs.openSync(file, 'r');
      const b = Buffer.alloc(5);
      fs.readSync(fd, b, 0, 5, 0x8001);
      fs.closeSync(fd);
      magic = b.toString('latin1');
    } catch (_) { /* ignore */ }

    const iso9660 = magic === 'CD001';
    // Las imágenes raw/de disco ya instalado que importa el usuario no contienen sector de arranque ISO, y se admiten por tamaño
    const rawImage = !iso9660 && /\.(img|raw|qcow2)$/i.test(file) && size > MIN_SIZE.iso;
    const ok = size > MIN_SIZE.iso && (iso9660 || rawImage);

    let reason = '';
    if (!ok) {
      reason = size <= MIN_SIZE.iso
        ? `El archivo ocupa solo ${(size / 1048576).toFixed(1)} MB; la descarga no se completó`
        : 'El archivo no es una imagen ISO9660 válida (puede que se haya descargado una página de error o que el archivo esté dañado)';
    }
    return { ok, iso9660, rawImage, size, reason, magic };
  }

  async checkEnv() {
    const p = this.ensureDirs();
    const s = store.getSettings();
    const [adb, qemu, hv, emulator, accel] = await Promise.all([
      this.adbVersion(), this.qemuVersion(), this.hypervisor(),
      this.emulatorVersion(), this.emulatorAccel(),
    ]);

    const isoPath = s.runtime.isoPath || p.iso;
    const diskPath = s.runtime.diskPath || p.disk;
    const iso = this.inspectIso(isoPath);
    const diskSize = fileSize(diskPath);
    const sysimg = this.systemImageInfo();

    // La versión completa (entorno integrado) solo trae una imagen API 34 Google Play, que es a la vez la imagen principal y la de compatibilidad;
    // ya no depende del interruptor compatImage, para evitar que «la imagen esté ahí y sin embargo se juzgue como no desplegada por no haber marcado el interruptor»
    const compatReady = this.playImageInfo().ok;
    const emulatorReady = emulator.ok && (sysimg.ok || compatReady);
    const qemuReady = qemu.ok && diskSize > MIN_SIZE.disk;

    return {
      adb: { ...adb, required: true },
      emulator: { ...emulator, required: true, note: emulator.ok ? emulator.version : 'No instalado' },
      sysimg: {
        ok: sysimg.ok || compatReady,
        dir: sysimg.dir,
        size: sysimg.ok ? sysimg.size : (compatReady ? this.playImageInfo().size : 0),
        api: sysimg.ok ? sysimg.api : (compatReady ? PLAY_SYSIMG.api : sysimg.api),
        required: false,
        note: sysimg.ok
          ? `Android ${sysimg.api} (${(sysimg.size / 1073741824).toFixed(2)} GB)`
          : (compatReady ? `Android ${PLAY_SYSIMG.api} (imagen de compatibilidad ARM)` : (sysimg.note || 'No descargada')),
      },
      playImage: this.playImageInfo(),
      accel,
      qemu: { ...qemu, required: false },
      iso: {
        ok: iso.ok,
        path: isoPath,
        size: iso.size,
        iso9660: iso.iso9660,
        required: false,
        note: iso.size ? `${(iso.size / 1073741824).toFixed(2)} GB` : 'No descargada',
        reason: iso.reason,
      },
      disk: {
        ok: diskSize > MIN_SIZE.disk,
        path: diskPath,
        size: diskSize,
        required: false,
        note: diskSize ? `${(diskSize / 1073741824).toFixed(2)} GB` : 'Aún no creado',
      },
      hypervisor: hv,
      ready: !!(adb.ok && (emulatorReady || qemuReady)),
      engine: emulatorReady ? 'emulator' : (qemuReady ? 'qemu' : 'none'),
      paths: p,
    };
  }

  // ---------------- adb ----------------

  async installAdb(onProgress = () => {}) {
    const p = this.ensureDirs();
    await this.guardDisk('adb', p.root);
    const zipPath = path.join(p.tmp, 'platform-tools.zip');
    onProgress({ stage: 'download', message: 'Descargando Android platform-tools (unos 8 MB)…', percent: 2 });

    await downloadAny(SOURCES.adb, zipPath, {
      onProgress: (pr) => onProgress({
        stage: 'download',
        message: `Descargando adb… ${(pr.got / 1048576).toFixed(1)}MB / ${(pr.total / 1048576).toFixed(1)}MB`,
        percent: pr.percent,
        speed: pr.speed,
      }),
    });

    assertComplete(zipPath, MIN_SIZE.adb, 'paquete de instalación de adb');

    onProgress({ stage: 'extract', message: 'Descomprimiendo adb…', percent: 92 });
    await this.extractZip(zipPath, p.root);

    const v = await this.adbVersion();
    if (!v.ok) throw new Error('adb no se puede ejecutar tras descomprimirlo; comprueba si un antivirus lo ha bloqueado');

    fs.rmSync(zipPath, { force: true });
    store.saveSettings({ adbPath: v.path });
    this._cache.adbVersion = v.version;
    onProgress({ stage: 'done', message: `adb ${v.version} listo`, percent: 100 });
    return v;
  }

  /**
   * Descomprime con el analizador de ZIP propio (para no depender de herramientas de descompresión del sistema)
   * Las entradas grandes (system.img de varios GB) usan streaming y las pequeñas se leen de una vez, para no chocar con el límite de un solo Buffer de Node.
   */
  // ---------------- Paquete completo del entorno en el GitHub de este proyecto (versión ligera) ----------------

  async _fetchJson(url) {
    const text = await this._fetchText(url).catch(() => '');
    try { return JSON.parse(text); } catch (_) { return null; }
  }

  /**
   * Resuelve la dirección de descarga del «paquete completo del entorno».
   * Convención de nombre del recurso: ApkStart-runtime-<tag>.zip (lo genera .github/workflows/release.yml,
   * y su contenido es el mismo conjunto que build/runtime: emulator/ + platform-tools/ + aehd/ + system-images/).
   * Se consultan los dos lados, GitHub y Gitee, y se toma el de número de versión más alto; si no se encuentra se lanza un error, para que la capa superior vuelva
   * a la descarga por componentes de la fuente oficial de Google.
   */
  async resolveRuntimePack() {
    const custom = String(store.getSettings().runtime.runtimePackUrl || '').trim();
    if (custom) return { url: absUrl(custom), name: path.basename(custom.split('?')[0]), size: 0, tag: 'custom' };
    if (this._cache.pack) return this._cache.pack;

    const pref = String(store.getSettings().runtime.sourcePreference || 'auto');
    const apis = [];
    if (pref !== 'gitee') apis.push({ api: SOURCES.ghReleaseApi, page: SOURCES.ghReleasePage, name: 'GitHub' });
    if (pref !== 'github') apis.push({ api: SOURCES.giteeReleaseApi, page: SOURCES.giteeReleasePage, name: 'Gitee' });

    // Se consultan los dos lados a la vez; el fallo de uno no afecta al otro
    const lists = await Promise.all(apis.map(async (a) => {
      const j = await this._fetchJson(`${a.api}?per_page=15`).catch(() => null);
      return { ...a, list: Array.isArray(j) ? j : null };
    }));

    const cands = [];
    for (const item of lists) {
      if (!item.list) continue;
      for (const rel of item.list) {
        if (!rel || rel.draft) continue;
        const hit = (rel.assets || []).find((x) => /^ApkStart-runtime-.*\.zip$/i.test(x.name || ''));
        if (!hit) continue;
        cands.push({
          url: hit.browser_download_url || hit.url,
          name: hit.name,
          size: hit.size || 0,
          tag: String(rel.tag_name || rel.name || '').replace(/^v/i, ''),
          page: rel.html_url || item.page,
          from: item.name,
        });
      }
    }
    if (!cands.length) {
      const errs = lists.filter((x) => !x.list).map((x) => `${x.name} inaccesible`).join(', ');
      throw new Error(`Ninguna de las dos fuentes tiene el paquete completo del entorno${errs ? ` (${errs})` : ''}`);
    }
    cands.sort((a, b) => cmpVer(b.tag, a.tag));
    this._cache.pack = cands[0];
    return this._cache.pack;
  }

  /**
   * Despliegue en un clic de la versión ligera: descarga el paquete completo del entorno desde el GitHub de este proyecto y lo descomprime.
   * La imagen del sistema viene en el paquete como .xz y la expande materializeImages() en el primer arranque (solo una vez).
   */
  async installRuntimePack(onProgress = () => {}) {
    const p = this.ensureDirs();
    // Primero se da una línea de progreso: el tramo de buscar versión + medir velocidad no tiene recuento de bytes, y sin aviso el usuario creería que «se ha colgado».
    onProgress({ stage: 'download', message: 'Obteniendo información de versión del entorno…', percent: 1 });
    const pack = await this.resolveRuntimePack();
    await this.guardDisk('runtime', p.root);
    const zip = path.join(p.tmp, 'runtime-pack.zip');
    const total = pack.size || 0;
    const s = store.getSettings().runtime || {};
    const conn = Math.max(1, Math.min(16, Number(s.downloadConnections) || 8));

    onProgress({ stage: 'download', message: `Eligiendo la fuente de descarga más rápida (${pack.from || 'GitHub'} · ${pack.tag})…`, percent: 1 });
    // Candidatos = sitio de origen + prefijo de espejo. Primero se descargan 128 KB de cada uno para medir la velocidad real y luego se decide cuál usar:
    // «adivinar por dominio» en las pruebas se equivoca a menudo — la misma dirección da 30 KB/s por la mañana y 5 MB/s por la noche.
    const urls = await this.sources
      .rank(this._downloadUrls(pack.url), { onProgress: (pp) => onProgress({ stage: 'download', message: pp.message, percent: 1 }) })
      .catch(() => this._downloadUrls(pack.url));

    onProgress({ stage: 'download', message: `Descargando el entorno (unos 1,5 GB, solo una vez, ${conn} hilos)…`, percent: 2 });
    // Los bloques en paralelo (8 hilos) son mucho más rápidos que un solo flujo: GitHub limita con frecuencia la velocidad por conexión, y en las pruebas un solo flujo daba apenas
    // uno o dos cientos de KB/s, mientras que 8 hilos pueden saturar el ancho de banda local. Si se corta a mitad, se vuelve a un único flujo con reanudación.
    await downloadMulti(urls, zip, {
      connections: conn,
      onProgress: (pr) => {
        const pct = pr.percent != null ? pr.percent : (total ? Math.round((pr.got / total) * 100) : 0);
        const mb = `${(pr.got / 1048576).toFixed(1)} MB${total ? ` / ${(total / 1048576).toFixed(1)} MB` : ''}`;
        const sp = Number(pr.speed) > 0 ? ` · ${(pr.speed / 1048576).toFixed(2)} MB/s` : '';
        const eta = Number(pr.eta) > 0 ? ` · quedan aprox. ${Math.ceil(pr.eta / 60)} min` : '';
        onProgress({
          stage: 'download',
          message: `Descargando el entorno ${mb}${sp}${eta}`,
          percent: Math.max(1, Math.min(90, Math.round(pct * 0.9))),
          speed: pr.speed,
        });
      },
    });
    assertComplete(zip, 200 * 1024 * 1024, 'paquete completo del entorno');

    onProgress({ stage: 'extract', message: 'Descomprimiendo el entorno (aprox. 1 minuto)…', percent: 91 });
    await this.extractZip(zip, p.root, {
      onEntry: (name, done, all) => {
        if (done % 50 === 0) {
          onProgress({ stage: 'extract', percent: Math.min(99, 91 + Math.round((done / all) * 8)), message: `Descomprimiendo ${done}/${all}` });
        }
      },
    });
    try {
      fs.writeFileSync(path.join(p.root, '.runtime-pack.json'), JSON.stringify({
        name: pack.name, tag: pack.tag, at: new Date().toISOString(), from: pack.url,
      }));
      fs.rmSync(zip, { force: true });
    } catch (_) { /* si no se puede escribir la marca no afecta al uso */ }

    // El system.img del paquete completo está comprimido en .xz (igual que el instalador de la versión completa). Se expande de inmediato aquí,
    // porque si no, justo después checkEnv() juzgaría que «no se instaló la imagen del sistema» y se iría a Google a descargar otro 1,4 GB.
    // Si falla la expansión, el despliegue debe fallar e incluir la causa: la versión antigua hacía aquí un catch a 0, y el usuario veía que el progreso
    // se quedaba en el 99 % y luego saltaba a «completar con la fuente oficial», descargando en vano otro 1,4 GB.
    onProgress({ stage: 'extract', message: 'Expandiendo la imagen del sistema (aprox. 1 minuto, solo una vez)…', percent: 99 });
    await this.materializeImages((m) => onProgress({ stage: 'extract', message: m, percent: 99 }));

    onProgress({ stage: 'done', message: 'Entorno listo', percent: 100 });
    return { ok: true, name: pack.name, tag: pack.tag };
  }

  /**
   * Candidatos de dirección de descarga: primero la conexión directa y después los prefijos de espejo.
   * Se pasa por Sources, que lo unifica; la ventaja es que el «espejo automático (ghfast / gh-proxy)» y el prefijo personalizado del usuario
   * se mantienen en un solo sitio y pueden compartir con la descarga multihilo la misma caché de medición de velocidad.
   */
  _downloadUrls(url) {
    return this.sources.candidates(url);
  }

  async extractZip(zipPath, destDir, opts = {}) {
    // Los paquetes grandes (emulator / imagen del sistema) usan la versión de archivo: no se lee en memoria todo el zip de 1,5 GB,
    // de modo que incluso los equipos con poca memoria pueden descomprimir con estabilidad; los paquetes pequeños mantienen la versión en memoria, que es más rápida.
    const big = fileSize(zipPath) > 64 * 1024 * 1024;
    const zip = big ? new ZipFile(zipPath) : new ZipArchive(fs.readFileSync(zipPath));
    const STREAM_THRESHOLD = 64 * 1024 * 1024;
    const total = zip.names().length;
    let done = 0;

    try {
      for (const name of zip.names()) {
        if (name.endsWith('/')) {
          fs.mkdirSync(path.join(destDir, name), { recursive: true });
          continue;
        }
        const target = path.join(destDir, name);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const e = zip.entries.get(name);
        if (e.uncompSize > STREAM_THRESHOLD) {
          // eslint-disable-next-line no-await-in-loop
          await zip.pipeTo(name, fs.createWriteStream(target));
        } else {
          fs.writeFileSync(target, zip.read(name));
        }
        done += 1;
        if (opts.onEntry) opts.onEntry(name, done, total);
      }
    } finally {
      if (zip.close) zip.close();
    }
    return destDir;
  }

  // ---------------- Emulator (entorno oficial de Google) ----------------

  /** Descarga un fragmento de texto XML (con límite de tamaño; el archivo de índice ocupa unos 400 KB) */
  async _fetchText(url, limit = 2 * 1024 * 1024) {
    const { openStream } = require('./download');
    const res = await openStream(url);
    return new Promise((resolve, reject) => {
      let d = '';
      res.on('data', (c) => { d += c; if (d.length > limit) res.destroy(); });
      res.on('end', () => resolve(d));
      res.on('error', () => resolve(d));
    });
  }

  /** Resuelve dinámicamente desde el índice del SDK la dirección del paquete emulator de Windows más reciente */
  async resolveEmulatorUrl() {
    const cached = store.getSettings().runtime.emulatorUrl;
    if (cached && cached.trim()) return absUrl(cached);
    if (this._cache.emulatorUrl) return this._cache.emulatorUrl;
    try {
      const xml = await this._fetchText(SOURCES.sdkIndex);
      const block = /<remotePackage path="emulator"[\s\S]*?<\/remotePackage>/.exec(xml);
      if (block) {
        const base = baseOf(SOURCES.sdkIndex);
        const urls = [...block[0].matchAll(/<url>([^<]+)<\/url>/g)].map((m) => absUrl(m[1], base));
        const win = urls.find((u) => /windows_x64.*\.zip$/i.test(u));
        if (win) {
          this._cache.emulatorUrl = win;
          return win;
        }
      }
    } catch (_) { /* se recurre al respaldo */ }
    this._cache.emulatorUrl = SOURCES.emulatorFallback;
    return SOURCES.emulatorFallback;
  }

  /** Resuelve desde el índice sys-img la dirección de la imagen de sistema AOSP por defecto */
  async resolveSysimgUrl() {
    const cached = store.getSettings().runtime.sysimgUrl;
    if (cached && cached.trim()) return absUrl(cached, baseOf(SOURCES.sysImgIndexes[0]));
    if (this._cache.sysimgUrl) return this._cache.sysimgUrl;
    const want = `system-images;android-${DEFAULT_SYSIMG.api};${DEFAULT_SYSIMG.tag};${DEFAULT_SYSIMG.abi}`;
    for (const idx of [SOURCES.playImgIndex, ...SOURCES.sysImgIndexes]) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const xml = await this._fetchText(idx);
        const re = new RegExp(`<remotePackage path="${want.replace(/[;]/g, ';')}"[\\s\\S]*?</remotePackage>`);
        const block = re.exec(xml);
        if (block) {
          const base = baseOf(idx);
          const urls = [...block[0].matchAll(/<url>([^<]+)<\/url>/g)].map((m) => absUrl(m[1], base))
            .filter((u) => /x86_64.*\.zip$/i.test(u));
          if (urls.length) {
            this._cache.sysimgUrl = urls[urls.length - 1];
            return this._cache.sysimgUrl;
          }
        }
      } catch (_) { /* se pasa al siguiente índice */ }
    }
    this._cache.sysimgUrl = SOURCES.sysimgFallback;
    return SOURCES.sysimgFallback;
  }

  async emulatorVersion() {
    if (this._cache.emulatorVersion && this._cache.emulatorVerAt && Date.now() - this._cache.emulatorVerAt < 30000) {
      return this._cache.emulatorVersion;
    }
    const p = this.paths();
    const candidates = [p.emulatorExe, path.join(this.appRoot, 'engine', 'emulator', 'emulator.exe')];
    for (const c of candidates) {
      if (!fs.existsSync(c)) continue;
      // Detectado en la sesión anterior y sin cambios en el archivo del motor: se usa directamente el resultado guardado en disco (se ahorra el lanzamiento de un proceso de más de 1 s)
      const cached = this.envCacheGet(c);
      if (cached && cached.version && cached.version.ok && Date.now() - (cached.at || 0) < ENV_CACHE_TTL) {
        this._cache.emulatorVersion = cached.version;
        this._cache.emulatorVerAt = Date.now();
        return cached.version;
      }
      // eslint-disable-next-line no-await-in-loop
      const r = await run(c, ['-version'], { timeout: 20000 });
      const text = `${r.stdout}${r.stderr}`;
      const m = /Android emulator version\s+([\d.]+)/i.exec(text);
      if (m) {
        this._cache.emulatorVersion = { ok: true, path: c, version: m[1] };
        this._cache.emulatorVerAt = Date.now();
        this.envCacheSet(c, { version: this._cache.emulatorVersion });
        return this._cache.emulatorVersion;
      }
    }
    return { ok: false, path: '', version: '' };
  }

  /**
   * En el primer inicio expande en la carpeta del usuario la imagen comprimida que trae el paquete (solo una vez).
   * En la versión de un solo archivo, system.img es un .gz (de 3,1 GB a unos 580 MB), y sin expandir el emulador no se puede usar.
   * Se expande en %APPDATA% y no dentro del paquete: la carpeta del entorno de la versión portátil es una carpeta temporal nueva en cada inicio,
   * y colocarla ahí equivaldría a volver a descomprimir todo en cada arranque.
   */
  async materializeImages(onLog = () => {}) {
    const srcRoot = path.join(this.root, 'system-images');
    // El destino de la expansión debe seguir las mismas reglas que paths().sysImgRoot; si no, aparecería la
    // ocupación duplicada de «paquete completo descomprimido en D, imagen vuelta a expandir en APPDATA de C» (en la práctica 1,2 GB + 3,3 GB).
    const destRoot = this.paths().sysImgRoot;
    const jobs = [];
    const copies = []; // los archivos distintos de la imagen comprimida (kernel-ranchu / ramdisk / .img sin comprimir, etc.) deben copiarse también a la carpeta de expansión
    const found = new Map(); // dest -> job (si coexisten .xz/.gz de la misma imagen, tiene prioridad .xz)
    const walk = (dir, rel = '') => {
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { walk(p, path.join(rel, e.name)); continue; }
        // Admite .img.xz (LZMA2, un ~25 % más pequeño que .gz) y el antiguo .img.gz
        if (/\.img\.(xz|gz)$/i.test(e.name)) {
          const dest = path.join(destRoot, rel, e.name.replace(/\.img\.(xz|gz)$/i, '.img'));
          const job = { src: p, dest, xz: /\.xz$/i.test(e.name) };
          const prev = found.get(dest);
          if (!prev || (job.xz && !prev.xz)) found.set(dest, job);
        } else {
          copies.push({ src: p, dest: path.join(destRoot, rel, e.name) });
        }
      }
    };
    walk(srcRoot);
    jobs.push(...found.values());
    if (!jobs.length && !copies.length) return 0;

    // Primero se completan los archivos que no son imagen (el emulador localiza/arranca con kernel-ranchu y otros, y si faltan avisa de "falta la imagen del sistema")
    for (const c of copies) {
      try {
        if (path.resolve(c.src) === path.resolve(c.dest)) continue;   // se expande en el sitio, no hace falta copiar
        const have = fileSize(c.dest);
        if (have > 0 && have === fileSize(c.src)) continue;
        fs.mkdirSync(path.dirname(c.dest), { recursive: true });
        fs.copyFileSync(c.src, c.dest);
      } catch (e) { onLog(`Error al copiar los componentes de la imagen: ${e.message}`); }
    }

    let done = 0;
    const failures = [];
    for (const j of jobs) {
      const have = fileSize(j.dest);
      // Para juzgar que «ya se expandió» no basta con mirar 32 MB: la versión antigua no tenía .part, y tras una interrupción podía quedar
      // una imagen a medias de varios cientos de MB, que al pasar el umbral se tomaba por completa y al arrancar fallaba por imagen del sistema dañada.
      // La imagen real descomprimida siempre es mayor que el archivo comprimido, así que «menor que el tamaño del comprimido» = seguro que no terminó de expandirse.
      const srcSize = fileSize(j.src);
      if (have > 32 * 1024 * 1024 && (srcSize <= 0 || have >= srcSize)) continue;
      // Primero se descomprime en .part y solo cuando tiene éxito se renombra: si la descompresión se interrumpe a mitad (cierre del programa / corte de luz / disco lleno)
      // no se deja un system.img a medias que «parece completo»; si no, la próxima vez se saltaría la expansión
      // y al arrancar moriría por imagen dañada, y el usuario solo podría borrar los datos y empezar de cero.
      const part = `${j.dest}.part`;
      try { fs.rmSync(part, { force: true }); } catch (_) { /* ignore */ }
      fs.mkdirSync(path.dirname(j.dest), { recursive: true });
      onLog(`Primer inicio: expandiendo la imagen del sistema ${path.basename(j.dest)} (aprox. 1 minuto, solo una vez)`);
      try {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve, reject) => {
          const { pipeline, Readable } = require('stream');
          if (j.xz) {
            // Descompresión LZMA2: hay que referenciar directamente el index.js del binding nativo.
            // La entrada predeterminada del paquete, main.js / xz.js, hace internamente require('stream-polyfill.mjs'),
            // y el Node 20 de Electron no admite require(ESM), con lo que lanza un error; además exports no permite
            // escribir directamente '@napi-rs/lzma/index.js', así que se localiza el directorio con require.resolve y se referencia por ruta de archivo.
            const path0 = require('path');
            const lzmaDir = path0.dirname(require.resolve('@napi-rs/lzma'));
            const { xz } = require(path0.join(lzmaDir, 'index.js'));
            const webIn = Readable.toWeb(fs.createReadStream(j.src));
            const webOut = xz.decompressStream(webIn);
            pipeline(Readable.fromWeb(webOut), fs.createWriteStream(part), (err) => (err ? reject(err) : resolve()));
          } else {
            pipeline(
              fs.createReadStream(j.src),
              zlib.createGunzip(),
              fs.createWriteStream(part),
              (err) => (err ? reject(err) : resolve()),
            );
          }
        });
        fs.renameSync(part, j.dest);
        done += 1;
      } catch (e) {
        try { fs.rmSync(part, { force: true }); } catch (_) { /* ignore */ }
        // Ya no se puede tragar el error en silencio: quien llama (Completar todo / arranque) debe saber que la imagen no se expandió correctamente,
        // porque si no se «descargaría otro 1,4 GB de la fuente oficial» o el arranque fallaría directamente.
        failures.push(`${path.basename(j.dest)}: ${e.message}`);
        onLog(`Error al expandir la imagen: ${e.message}`);
      }
    }
    if (failures.length) {
      const err = new Error(`Error al expandir la imagen del sistema (${failures.join('; ')})`);
      err.code = 'MATERIALIZE_FAILED';
      err.failed = failures;
      throw err;
    }
    return done;
  }

  /** Si la imagen del sistema está completa (system.img es el indicador firme; si falta o es demasiado pequeño se considera que no terminó de descargarse) */
  systemImageInfo() {
    const p = this.paths();
    const roots = [p.sysImgRoot, path.join(this.root, 'system-images'), path.join(this.appRoot, 'engine', 'system-images')];
    // Primero se busca en la ubicación por defecto (API34 Play) y después se recurre a «cualquier imagen».
    // La versión de un solo archivo puede traer una sola imagen AOSP más pequeña, y fijar API34 haría que
    // la imagen estuviera en el paquete y se avisara "no descargada", obligando al usuario a descargar otra por la red.
    const preferred = [p.sysImgDir,
      path.join(this.appRoot, 'engine', 'system-images',
        `android-${DEFAULT_SYSIMG.api}`, DEFAULT_SYSIMG.tag, DEFAULT_SYSIMG.abi)];
    const candidates = [...preferred];
    for (const root of roots) {
      let apis = [];
      try { apis = fs.readdirSync(root).filter((d) => /^android-\d+$/.test(d)); } catch (_) { continue; }
      apis.sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
      for (const api of apis) {
        let tags = [];
        try { tags = fs.readdirSync(path.join(root, api)); } catch (_) { continue; }
        for (const tag of tags) {
          let abis = [];
          try { abis = fs.readdirSync(path.join(root, api, tag)); } catch (_) { continue; }
          for (const abi of abis) candidates.push(path.join(root, api, tag, abi));
        }
      }
    }
    let missing = null;
    for (const dir of candidates) {
      const system = path.join(dir, 'system.img');
      const kernel = path.join(dir, 'kernel-ranchu');
      const size = fileSize(system);
      const m = /system-images[\\/]android-(\d+)[\\/]([^\\/]+)[\\/]([^\\/]+)$/.exec(dir);
      const api = m ? Number(m[1]) : DEFAULT_SYSIMG.api;
      const tag = m ? m[2] : DEFAULT_SYSIMG.tag;
      const abi = m ? m[3] : DEFAULT_SYSIMG.abi;
      if (size > MIN_SIZE.sysimg && fs.existsSync(kernel)) {
        return { ok: true, dir, size, api, tag, abi };
      }
      if (!missing && fs.existsSync(dir)) {
        missing = { ok: false, dir, size, api, tag, abi, note: size ? 'Imagen incompleta' : 'Falta system.img' };
      }
    }
    if (missing) return missing;
    return { ok: false, dir: p.sysImgDir, size: 0, api: DEFAULT_SYSIMG.api, tag: DEFAULT_SYSIMG.tag, note: 'No descargada' };
  }

  /**
   * Estado de la aceleración por hardware.
   * El emulator admite en Windows dos aceleraciones: WHPX (función del sistema, requiere reinicio) y AEHD (controlador propio de Google, listo para usar tras instalarlo).
   */
  async emulatorAccel() {
    // El sondeo de estado ocurre cada pocos segundos, y -accel-check tiene que lanzar un proceso emulator, así que hay que cachearlo
    if (this._cache.accel && this._cache.accelAt && Date.now() - this._cache.accelAt < 30000) {
      return this._cache.accel;
    }
    const p = this.paths();
    const exe = fs.existsSync(p.emulatorExe) ? p.emulatorExe
      : path.join(this.appRoot, 'engine', 'emulator', 'emulator.exe');
    if (!fs.existsSync(exe)) return { ok: false, kind: 'none', note: 'emulator no instalado' };

    // Caché en disco: en el arranque en frío ya no se lanza un proceso emulator para esto.
    // La conclusión «no disponible» solo se cree 10 minutos — el usuario puede haber ido justo a activar la virtualización/instalar AEHD, y debe reflejarse al instante.
    const cached = this.envCacheGet(exe);
    if (cached && cached.accel) {
      const ttl = cached.accel.ok ? ENV_CACHE_TTL : ENV_CACHE_NEG_TTL;
      if (Date.now() - (cached.accelAt || 0) < ttl) {
        this._cache.accel = cached.accel;
        this._cache.accelAt = Date.now();
        return cached.accel;
      }
    }

    const aehdSys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'aehd.sys');
    const hasAehdFile = fs.existsSync(aehdSys) || fs.existsSync(path.join(p.aehdDir, 'aehd.sys'));
    const hv = await this.hypervisor();

    const r = await run(exe, ['-accel-check'], { timeout: 30000 });
    const text = `${r.stdout}${r.stderr}`;
    const usable = /accel:\s*\n?0\b/.test(text) && !/ERROR_ACCESS_DENIED|not installed/i.test(text);

    let result;
    if (usable) {
      const kind = hasAehdFile && /aehd/i.test(text) ? 'aehd' : 'whpx';
      result = { ok: true, kind, note: kind === 'whpx' ? 'Aceleración por hardware WHPX activada' : 'Aceleración por hardware AEHD activada' };
    } else if (/can't find the emulator-check|corrupted tools installation/i.test(text) && hasAehdFile) {
      // Algunos paquetes de entorno recortados omiten emulator-check.exe, con lo que -accel-check no puede dar conclusión.
      // En ese caso, siempre que el controlador AEHD esté instalado, se trata como «disponible»: al iniciar, el emulator monta él mismo el controlador,
      // y se evita que se juzgue erróneamente como sin aceleración y se fuerce -accel off (la emulación por software en algunas máquinas se cae directamente).
      result = { ok: true, kind: 'aehd', note: 'Aceleración por hardware AEHD activada (falta emulator-check; se determina por el controlador)' };
    } else if (hasAehdFile && /aehd/i.test(text) && !/ERROR_ACCESS_DENIED/i.test(text)) {
      result = { ok: true, kind: 'aehd', note: 'Aceleración por hardware AEHD activada' };
    } else if (hv.dll && /whpx/i.test(text) && !/error|denied/i.test(text)) {
      result = { ok: true, kind: 'whpx', note: 'Aceleración por hardware WHPX activada' };
    } else {
      result = {
        ok: false,
        kind: 'none',
        whpx: hv.whpx,
        aehdInstalled: hasAehdFile,
        viaTcg: true,
        note: 'Aceleración por hardware no activada: se usará emulación por software (funciona pero es muy lento). Se recomienda instalar el controlador AEHD o activar la «Plataforma de máquina virtual»',
      };
    }
    this._cache.accel = result;
    this._cache.accelAt = Date.now();
    this.envCacheSet(exe, { accel: result, accelAt: Date.now() });
    return result;
  }

  /** Descarga e instala emulator (el nivel superior del zip es emulator/, y se descomprime directamente en el SDK root) */
  async installEmulator(onProgress = () => {}) {
    const p = this.ensureDirs();
    await this.guardDisk('emulator', p.root);
    const url = await this.resolveEmulatorUrl();
    const zip = path.join(p.tmp, 'emulator.zip');
    onProgress({ stage: 'download', message: 'Descargando el motor del entorno (unos 440 MB, desde la fuente oficial de Google)…', percent: 1 });

    await downloadAnyParallel(this._downloadUrls(url), zip, {
      connections: 8,
      minChunk: 4 * 1024 * 1024,
      onProgress: (pr) => onProgress({
        stage: 'download',
        message: `Descargando el motor del entorno ${(pr.got / 1048576).toFixed(0)}MB / ${(pr.total / 1048576).toFixed(0)}MB`
          + (pr.speed ? ` (${(pr.speed / 1048576).toFixed(1)} MB/s)` : ''),
        percent: Math.round(pr.percent * 0.85),
        canResume: true,
      }),
    });
    assertComplete(zip, MIN_SIZE.emulator, 'motor del entorno');

    onProgress({ stage: 'extract', message: 'Descomprimiendo el motor del entorno…', percent: 88 });
    await this.extractZip(zip, p.root);
    fs.rmSync(zip, { force: true });

    // El SDK root debe tener además platform-tools, y si no el emulator se niega a arrancar
    this.ensurePlatformTools();

    const v = await this.emulatorVersion();
    if (!v.ok) throw new Error('emulator no se puede ejecutar tras descomprimirlo; comprueba si un antivirus lo ha bloqueado');
    this._cache.emulatorVersion = v.version;
    onProgress({ stage: 'done', message: `Motor del entorno ${v.version} listo`, percent: 100 });
    return v;
  }

  /** emulator exige que bajo el SDK root exista la carpeta platform-tools; si no, da FATAL directamente */
  ensurePlatformTools() {
    const p = this.paths();
    fs.mkdirSync(p.adbDir, { recursive: true });
    if (fs.existsSync(p.adbExe)) return true;
    const src = [
      path.join(this.appRoot, 'engine', 'platform-tools'),
      path.join(this.appRoot, 'tools', 'platform-tools'),
      path.dirname(this.adbVersionPath() || ''),
    ].find((d) => d && fs.existsSync(path.join(d, 'adb.exe')));
    if (!src) return false;
    for (const f of ['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll']) {
      const from = path.join(src, f);
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(p.adbDir, f));
    }
    return fs.existsSync(p.adbExe);
  }

  adbVersionPath() {
    try {
      const s = store.getSettings();
      if (s.adbPath && fs.existsSync(s.adbPath)) return s.adbPath;
    } catch (_) { /* ignore */ }
    return '';
  }

  /** Solo se descarga una imagen base universal (Android 14 Play x86_64), y ya no hay dos juegos «normal/compatibilidad» */
  async installSystemImage(onProgress = () => {}) {
    if (this.playImageInfo().ok) return this.playImageInfo();
    return this.installPlayImage(onProgress);
  }

  /** Si la imagen de compatibilidad ARM (versión Google Play) ya está en su sitio */
  playImageInfo() {
    const p = this.paths();
    const dir = path.join(p.sysImgRoot, `android-${PLAY_SYSIMG.api}`, PLAY_SYSIMG.tag, PLAY_SYSIMG.abi);
    const size = fileSize(path.join(dir, 'system.img'));
    if (size > MIN_SIZE.sysimg && fs.existsSync(path.join(dir, 'kernel-ranchu'))) {
      return { ok: true, dir, size, api: PLAY_SYSIMG.api, tag: PLAY_SYSIMG.tag };
    }
    return { ok: false, dir, size, note: size ? 'Imagen incompleta' : 'No descargada' };
  }

  /** Resuelve la dirección de la imagen de la versión Google Play (el <url> es relativo al directorio donde está el archivo de índice) */
  async resolvePlayUrl() {
    if (this._cache.playUrl) return this._cache.playUrl;
    try {
      const xml = await this._fetchText(SOURCES.playImgIndex);
      const want = `system-images;android-${PLAY_SYSIMG.api};${PLAY_SYSIMG.tag};${PLAY_SYSIMG.abi}`;
      const block = new RegExp(`<remotePackage path="${want}"[\\s\\S]*?</remotePackage>`).exec(xml);
      if (block) {
        const base = baseOf(SOURCES.playImgIndex);
        const urls = [...block[0].matchAll(/<url>([^<]+)<\/url>/g)].map((m) => absUrl(m[1], base))
          .filter((u) => /x86_64.*\.zip$/i.test(u));
        if (urls.length) {
          this._cache.playUrl = urls[urls.length - 1];
          return this._cache.playUrl;
        }
      }
    } catch (_) { /* se recurre al respaldo */ }
    this._cache.playUrl = SOURCES.playImgFallback;
    return this._cache.playUrl;
  }

  /** Descarga e instala la imagen de compatibilidad ARM (versión Google Play, unos 1,5 GB) */
  async installPlayImage(onProgress = () => {}) {
    const p = this.ensureDirs();
    await this.guardDisk('playimg', p.sysImgRoot);
    const url = await this.resolvePlayUrl();
    const zip = path.join(p.tmp, 'play-sysimg.zip');
    onProgress({ stage: 'download', message: 'Descargando la imagen de compatibilidad ARM (Android 14, unos 1,5 GB)…', percent: 1 });
    await downloadAnyParallel(this._downloadUrls(url), zip, {
      connections: 8,
      minChunk: 4 * 1024 * 1024,
      onProgress: (pr) => onProgress({
        stage: 'download',
        message: `Descargando imagen de compatibilidad ${(pr.got / 1048576).toFixed(0)}MB / ${(pr.total / 1048576).toFixed(0)}MB`
          + (pr.speed ? ` (${(pr.speed / 1048576).toFixed(1)} MB/s)` : ''),
        percent: Math.round(pr.percent * 0.8),
        canResume: true,
      }),
    });
    assertComplete(zip, MIN_SIZE.sysimg, 'imagen de compatibilidad');

    const dest = path.join(p.sysImgRoot, `android-${PLAY_SYSIMG.api}`, PLAY_SYSIMG.tag);
    fs.mkdirSync(dest, { recursive: true });
    onProgress({ stage: 'extract', message: 'Descomprimiendo la imagen de compatibilidad (3 GB, unos diez segundos)…', percent: 82 });
    await this.extractZip(zip, dest, {
      onEntry: (_n, i, total) => onProgress({
        stage: 'extract',
        message: `Descomprimiendo imagen de compatibilidad ${i}/${total}`,
        percent: 82 + Math.round((i / Math.max(1, total)) * 15),
      }),
    });
    fs.rmSync(zip, { force: true });

    const info = this.playImageInfo();
    if (!info.ok) throw new Error('Error de verificación de la imagen de compatibilidad tras descomprimirla');
    // La imagen de compatibilidad antigua (API 30) ya no se usa, y tras instalar correctamente se limpia para liberar espacio
    for (const old of ['android-30']) {
      const legacy = path.join(p.sysImgRoot, old, 'google_apis_playstore');
      if (fs.existsSync(legacy)) fs.rmSync(legacy, { recursive: true, force: true });
    }
    onProgress({ stage: 'done', message: 'Imagen de compatibilidad ARM lista; reinicia el entorno para aplicarla', percent: 100 });
    return info;
  }

  /** Descarga el controlador AEHD (archivo pequeño); su instalación requiere permisos de administrador y la gestiona el flujo de guía */
  async installAehd(onProgress = () => {}) {
    const p = this.ensureDirs();
    await this.guardDisk('aehd', p.aehdDir);
    const zip = path.join(p.tmp, 'aehd.zip');
    onProgress({ stage: 'download', message: 'Descargando el controlador AEHD…', percent: 10 });
    await downloadAnyParallel(this._downloadUrls(SOURCES.aehdFallback), zip, { connections: 2 });
    fs.mkdirSync(p.aehdDir, { recursive: true });
    await this.extractZip(zip, p.aehdDir);
    fs.rmSync(zip, { force: true });
    const has = fs.existsSync(path.join(p.aehdDir, 'aehd.Sys')) || fs.existsSync(path.join(p.aehdDir, 'aehd.sys'));
    if (!has) throw new Error('Error al descomprimir el paquete del controlador AEHD');
    this._cache.accel = null;
    this._cache.accelAt = 0;
    onProgress({ stage: 'done', message: 'Controlador AEHD listo; para instalarlo se necesitan permisos de administrador', percent: 100 });
    return { ok: true, dir: p.aehdDir, installer: path.join(p.aehdDir, 'silent_install.bat') };
  }

  // ---------------- QEMU ----------------

  /** Obtiene el nombre del archivo de instalación más reciente del directorio oficial (sin fijar número de versión) */
  async resolveQemuUrl() {
    const configured = store.getSettings().runtime.qemuUrl;
    if (configured && configured.trim()) return configured.trim();
    try {
      const { openStream } = require('./download');
      const res = await openStream(SOURCES.qemuIndex);
      const html = await new Promise((resolve, reject) => {
        let d = '';
        res.on('data', (c) => { d += c; if (d.length > 512 * 1024) res.destroy(); });
        res.on('end', () => resolve(d));
        res.on('error', reject);
      });
      const files = [...html.matchAll(/href="([^"]*qemu-w64-setup-(\d+)\.exe)"/g)]
        .map((m) => ({ file: m[1], ver: Number(m[2]) }))
        .sort((a, b) => b.ver - a.ver);
      if (files.length) {
        const f = files[0].file.replace(/^.*\//, '');
        return new URL(f, SOURCES.qemuIndex).href;
      }
    } catch (_) { /* se pasa a la fuente de respaldo */ }
    return SOURCES.qemuFallback[0];
  }

  async installQemu(onProgress = () => {}) {
    const p = this.ensureDirs();
    await this.guardDisk('qemu', p.root);
    const setup = path.join(p.tmp, 'qemu-setup.exe');

    onProgress({ stage: 'resolve', message: 'Buscando la última versión de QEMU…', percent: 1 });
    const url = await this.resolveQemuUrl();
    onProgress({ stage: 'download', message: `Descargando QEMU (unos 200 MB)…`, percent: 2, url });

    await download(url, setup, {
      resume: true,
      onProgress: (pr) => onProgress({
        stage: 'download',
        message: `Descargando QEMU… ${(pr.got / 1048576).toFixed(0)}MB / ${(pr.total / 1048576).toFixed(0)}MB`
          + (pr.speed ? ` (${(pr.speed / 1024).toFixed(0)} KB/s)` : ''),
        percent: pr.percent,
        canResume: true,
      }),
    });
    assertComplete(setup, MIN_SIZE.qemu, 'paquete de instalación de QEMU');

    onProgress({ stage: 'install', message: 'Instalando QEMU (en silencio)…', percent: 96 });
    // qemu-w64-setup es un instalador NSIS: /S instala en silencio y /D indica el directorio (debe ir el último y sin comillas)
    const target = p.qemuDir;
    fs.mkdirSync(target, { recursive: true });
    await new Promise((resolve) => {
      const proc = spawn(setup, ['/S', `/D=${target}`], { windowsHide: true, stdio: 'ignore' });
      proc.on('exit', () => resolve());
      proc.on('error', () => resolve());
      setTimeout(() => { try { proc.kill(); } catch (_) {} resolve(); }, 600000);
    });

    const v = await this.qemuVersion();
    if (!v.ok) {
      throw new Error('No se encontró qemu-system-x86_64.exe tras instalar QEMU: puedes descargar QEMU manualmente y descomprimirlo en engine/qemu/');
    }
    fs.rmSync(setup, { force: true });
    this._cache.qemuVersion = v.version;
    onProgress({ stage: 'done', message: `QEMU ${v.version} listo`, percent: 100 });
    return v;
  }

  // ---------------- Imagen del sistema ----------------

  async downloadIso(onProgress = () => {}) {
    const p = this.ensureDirs();
    const s = store.getSettings();
    const dest = s.runtime.isoPath || p.iso;
    await this.guardDisk('iso', path.dirname(dest));
    const custom = s.runtime.isoUrl && s.runtime.isoUrl.trim();
    const urls = custom ? [custom, ...SOURCES.iso] : SOURCES.iso;

    onProgress({ stage: 'download', message: 'Descargando Android-x86 9.0-r2 (unos 900 MB, en bloques con 8 hilos)…', percent: 1 });
    const r = await downloadAnyParallel(urls, dest, {
      connections: 8,
      onProgress: (pr) => onProgress({
        stage: 'download',
        message: `Descargando la imagen del sistema… ${(pr.got / 1048576).toFixed(0)}MB / ${(pr.total / 1048576).toFixed(0)}MB`
          + (pr.speed ? ` (${(pr.speed / 1024).toFixed(0)} KB/s)` : ''),
        percent: pr.percent,
        canResume: true,
      }),
    });

    const info = this.inspectIso(dest);
    if (!info.ok) {
      throw new Error(`Imagen del sistema no disponible: ${info.reason}${info.size && info.size < MIN_SIZE.iso ? '; puedes pulsar de nuevo para reanudar la descarga' : ''}`);
    }

    store.saveSettings({ runtime: { isoPath: dest } });
    onProgress({ stage: 'done', message: `Imagen del sistema lista (${(info.size / 1073741824).toFixed(2)} GB)`, percent: 100, path: dest });
    return { ...r, ...info };
  }

  /** Verifica la imagen/ISO importada por el usuario */
  inspectImage(file) {
    const size = fileSize(file);
    if (!size) throw new Error('El archivo no existe o está vacío');
    const fd = fs.openSync(file, 'r');
    const head4 = Buffer.alloc(4);
    fs.readSync(fd, head4, 0, 4, 0);
    fs.closeSync(fd);
    const magic = head4.toString('hex');
    let kind = 'unknown';
    if (magic === '514649fb') kind = 'qcow2';
    else if (head4.toString('ascii', 0, 4) === 'KDMV') kind = 'vmdk';
    else if (size > 400 * 1024 * 1024 && magic !== '00000000') kind = 'raw-or-iso';
    return { kind, size, path: file };
  }

  importIso(file) {
    const info = this.inspectIso(file);
    if (!info.ok) {
      const e = new Error(info.reason || 'Archivo de imagen no utilizable');
      e.invalidIso = true;
      throw e;
    }
    store.saveSettings({ runtime: { isoPath: file } });
    return { ok: true, ...info };
  }

  importDisk(file) {
    const info = this.inspectImage(file);
    store.saveSettings({ runtime: { diskPath: file } });
    return { ok: true, ...info };
  }

  // ---------------- Disco virtual ----------------

  async createDisk(sizeGB = 24, onProgress = () => {}) {
    const p = this.ensureDirs();
    const s = store.getSettings();
    const dest = s.runtime.diskPath || p.disk;
    if (fileSize(dest) > MIN_SIZE.disk) return { ok: true, path: dest, existed: true };

    onProgress({ stage: 'disk', message: `Creando disco virtual de ${sizeGB} GB…`, percent: 40 });
    const qemuImg = fs.existsSync(p.qemuImg)
      ? p.qemuImg
      : path.join(path.dirname(store.getSettings().runtime.qemuPath || ''), 'qemu-img.exe');

    const tool = fs.existsSync(qemuImg) ? qemuImg : null;
    if (tool) {
      const r = await run(tool, ['create', '-f', 'qcow2', dest, `${sizeGB}G`], { timeout: 120000 });
      if (!r.ok) throw new Error(`Error de qemu-img al crear el disco virtual: ${r.stderr || r.stdout}`);
    } else {
      throw new Error('No se encontró qemu-img.exe; instala QEMU primero');
    }
    store.saveSettings({ runtime: { diskPath: dest } });
    onProgress({ stage: 'done', message: 'Disco virtual creado', percent: 100, path: dest });
    return { ok: true, path: dest, size: fileSize(dest) };
  }

  // ---------------- Comprobación previa de alcance de la imagen del sistema ----------------

  async probeSources() {
    const [adb, qemu, iso] = await Promise.all([
      head(SOURCES.adb[0]),
      head(SOURCES.qemuFallback[0]),
      head(SOURCES.iso[0]),
    ]);
    return { adb, qemu, iso };
  }
}

module.exports = { Provisioner, SOURCES, MIN_SIZE, absUrl, baseOf };
