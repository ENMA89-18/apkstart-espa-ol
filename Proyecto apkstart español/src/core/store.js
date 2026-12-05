'use strict';
/**
 * Persistencia local: lista de aplicaciones + ajustes
 * Carpeta de datos: %APPDATA%\apkstart
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const DATA_DIR = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'apkstart');
const ICON_DIR = path.join(DATA_DIR, 'icons');
const APK_DIR = path.join(DATA_DIR, 'apks');
const APPS_FILE = path.join(DATA_DIR, 'apps.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

const DEFAULT_SETTINGS = {
  adbPath: '',
  device: '127.0.0.1:5555',
  engine: {
    mode: 'builtin',         // builtin (entorno propio, por defecto) | attach (conectar a un entorno existente, avanzado)
    qemuPath: '',
    systemImage: '',
    memoryMB: 0,             // 0 = lo decide doctor automáticamente según la memoria de la máquina
    cores: 0,                // 0 = automático
    autoMemory: true,        // cero configuración: deduce automáticamente los parámetros de memoria/núcleos/disco/renderizado
    idleShutdownMinutes: 15,
    startVisible: true,
    // Debe llevar ventana: en modo sin interfaz SurfaceFlinger no genera VSYNC, el proceso de la aplicación está vivo pero en pantalla no hay nada.
    // El emulador con ventana tiene 60 fps nativos + ratón y teclado nativos, y ApkStart solo se encarga de disfrazarlo de ventana de aplicación.
    headless: false,
    gpuMode: 'auto',         // auto = elige el backend según la versión de emulator y degrada nivel a nivel
    // El backend de renderizado que la última vez «se cayó nada más lanzarse» (formato `<versión de emulator>|<gpu>`); en modo auto la próxima vez se pone al final,
    // para no esperar en vano más de 20 segundos en cada arranque antes de retroceder al renderizado por software. Se invalida solo al actualizar el entorno.
    badGpu: '',
    forceTcg: false,         // reservado para resolución avanzada de problemas; en el camino normal doctor ya vuelve automáticamente
    audio: true,             // sonido de las aplicaciones Android (avisos/vídeo). Desactivarlo ahorra un poco de CPU
    // ---- Contenedor ligero (por defecto todo activado para ahorrar recursos; el usuario puede desactivarlo uno a uno) ----
    liteMode: true,          // acota la cuota de vCPU, para evitar que qemu ocupe todos los núcleos físicos y ralentice Windows
    // Estrategia en una frase: save (ahorro) / balanced (equilibrado) / smooth (fluido, prioridad a vídeo·juegos).
    // En la interfaz solo se expone esta opción, y al guardar se traduce automáticamente a liteMode / priorityMode / renderSize,
    // y abajo se siguen conservando los interruptores de detalle para los usuarios avanzados.
    resourceMode: 'balanced',
    // Capacidad de la partición de datos (GB): aquí se instalan las aplicaciones, la caché de juegos y sus paquetes de actualización.
    // 0 = automático (según el espacio libre del disco se dan 6/8 GB). Al aumentarla se **amplía en el sitio** la próxima vez que se abra Android, sin perder las aplicaciones instaladas.
    dataPartitionGB: 0,
    // Resolución de renderizado: cuanto más baja, más fluido y más ahorro de energía; auto = según el estado de la aceleración se elige 720x1280 / 540x960
    renderSize: 'auto',
    // Aceleración de red: asigna al emulador un DNS público de China. El 10.0.2.3 predeterminado de Android pasa por el DNS del anfitrión,
    // y con VPN / red de empresa / ciertos operadores la resolución puede tardar cientos de milisegundos, y las aplicaciones de vídeo se notan entrecortadas en la primera pantalla.
    fastDns: true,
    // Instantánea: la instantánea de memoria quickboot hace que el segundo inicio tarde solo unos segundos, a cambio de un ram.bin de unos 2~3 GB más
    // en el disco. Se puede desactivar si el disco va justo (solo afecta a la velocidad de inicio, no a los datos de las aplicaciones).
    keepSnapshot: true,
    // Límite del registro (KB): al superarlo se hace una copia con rotación, para evitar que el uso prolongado llene el disco
    logLimitKB: 2048,
    // Botones del ratón: el izquierdo lo asigna el emulador de forma nativa a «confirmar/tocar», sin necesidad de interruptor.
    // El clic derecho = atrás y la rueda suave requieren ganchos de bajo nivel, pero solo se instalan con la ventana de la aplicación en primer plano y se desinstalan al perder el foco.
    mouseRightBack: true,    // clic derecho = atrás de Android (intercepta el pulsado accidental de Qt, que toma «el clic derecho también como toque»)
    mouseWheelMode: 'smooth', // smooth = agrupa e inyecta un único deslizamiento | native = se deja a Qt | off = no se trata
    mouseSideButtons: false, // botones laterales atrás/adelante: desactivado por defecto, y solo al activarlo se instala una asignación más
    deepTrim: false,         // recorte profundo de los paquetes de segundo plano del sistema (Play Store/asistente, etc.); por defecto no se toca el sistema
    // balanced = cede ante el primer plano | performance = qemu Normal | game = qemu High + entrada de baja latencia
  priorityMode: 'balanced',
    // Precalentamiento: tras iniciar ApkStart deja el entorno Android arrancado en segundo plano, y la primera vez que se pulsa una aplicación casi no hay espera.
    // A cambio ocupa unos 1 GB de memoria residente (la misma contrapartida que WSA / la versión para PC de Yingyongbao), y se puede desactivar en cualquier momento.
    prewarm: true,
  },
  runtime: {
    dir: '',                 // vacío = %APPDATA%\apkstart\runtime
    qemuUrl: '',             // dirección del paquete de instalación de QEMU indicada a mano
    isoUrl: '',              // dirección de la imagen del sistema indicada a mano
    isoPath: '',             // ruta de la imagen del sistema (ISO)
    diskPath: '',            // disco virtual donde se instala el sistema
    diskSizeGB: 24,
    headless: false,         // no muestra la ventana de la máquina virtual (solo para depuración)
    installMode: 'guided',   // guided (instalación manual guiada) | auto (instalación automática experimental)
    emulatorUrl: '',         // dirección del paquete emulator indicada a mano (vacío = se resuelve automáticamente la última versión desde el índice del SDK)
    sysimgUrl: '',           // dirección del paquete de la imagen del sistema indicada a mano
    compatImage: false,      // modo de compatibilidad ARM: usa la imagen Google Play (con native bridge integrado, puede instalar aplicaciones solo ARM)
    deployFailedAt: 0,       // marca de tiempo del último fallo de despliegue automático (0 = sin fallo). Tras un fallo, durante 30 min no se vuelve a descargar automáticamente
    // Paquete completo del entorno de la versión ligera: por defecto se descarga del GitHub Release de este proyecto (misma fuente que «Actualización del programa»),
    // y si no se puede obtener se vuelve automáticamente a la descarga por componentes desde dl.google.com. Aquí se puede cambiar a la dirección de un espejo propio.
    preferGithubRuntime: true,
    runtimePackUrl: '',
    // Prefijo de espejo de aceleración de GitHub (opcional). La conexión directa a GitHub Releases desde China suele ser de solo decenas de KB/s;
    // con un prefijo de espejo como https://ghfast.top/ se redirigen las peticiones de downloads.
    // Vacío = conexión directa (también se prueba antes con bloques de 8 hilos, que pueden saturar el ancho de banda).
    mirrorPrefix: '',
    // Concurrencia de descarga: número de conexiones de la descarga por bloques. Por defecto 8; con red débil/limitada se puede subir a 16.
    downloadConnections: 8,
    // Elección de la fuente de actualización/descarga. auto = se consulta a la vez a GitHub y Gitee y se mide la velocidad real de
    // 128 KB de cada dirección de descarga, usando la más rápida; también se puede forzar a usar solo un lado (útil cuando una red de empresa solo permite un dominio).
    sourcePreference: 'auto',
    // Probar automáticamente los espejos públicos de aceleración de GitHub (ghfast / gh-proxy). Si se desactiva, solo se usa conexión directa + prefijo personalizado.
    // Estos dos son servicios de terceros que solo reenvían archivos release públicos, sin implicar información de cuentas.
    autoMirror: true,
    // La interfaz de releases de Gitee exige access_token incluso para repositorios públicos (sin token da 404 directamente),
    // y si se quiere usar Gitee como fuente de actualización se indica aquí un token de solo lectura; si se deja vacío solo se usa GitHub + espejos.
    giteeToken: '',
  },
  sharedDir: path.join(os.homedir(), 'ApkStartShared'),
  deviceSharedDir: '/sdcard/ApkStartShared',
  autoConnect: true,
  createShortcutOnInstall: true,
  createStartMenuShortcut: true, // acceso directo del menú Inicio = hace que la búsqueda de Windows encuentre la aplicación
  shortcutDir: '',           // vacío = escritorio
  freeform: false,           // comparte una sola ventana del entorno, y ya no usa la ventanita freeform de Android
  hideAfterLaunch: false,    // el proceso principal debe quedar residente; si no, al salir mataría el entorno Android
  notifyOnInstall: true,
  autoStart: true,           // inicio con Windows, activado por defecto, sin que el usuario tenga que configurar nada
  autoDeploy: true,          // en el primer uso completa todo el despliegue automáticamente, sin dividirlo en 1~5 pasos
  // Tarjeta de bienvenida al iniciar: lastDate registra la fecha de la última aparición automática (al abrirla a mano, como máximo una vez al día),
  // disabled = el usuario marcó «no volver a mostrar automáticamente».
  welcome: { lastDate: '', disabled: false },
  display: {
    mode: 'window',          // window (ventana vertical, se puede estirar libremente) | fullscreen (se adapta automáticamente a la pantalla)
    portrait: '900x1600',    // resolución vertical del modo ventana, cuyo tamaño se puede cambiar en Ajustes
    density: 0,              // 0 = se deduce automáticamente según la resolución
    rememberBounds: true,    // recuerda la posición/tamaño de la ventana de cada aplicación
    autoFullscreenOnLaunch: false,
    // Horizontal = cambia el panel físico del AVD a 1280x720 y reinicia (la única forma de obtener derecha + a pantalla completa).
    // Se persiste aquí, y tras reiniciar ApkStart se sigue arrancando con esta orientación.
    landscape: false,
  },
};

function ensureDirs() {
  for (const d of [DATA_DIR, ICON_DIR, APK_DIR]) {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  }
}

function readJson(file, fallback) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    // Se quita el posible BOM de UTF-8. Con BOM, JSON.parse lanza un error directamente, y toda la configuración
    // vuelve en silencio a los valores por defecto — el usuario ve «se han perdido todos los ajustes» sin saber en absoluto por qué.
    // Este archivo lo tocan la página de ajustes, las herramientas de sincronización e incluso la edición manual del usuario, y debe tolerar el BOM.
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch (_) {
    return fallback;
  }
}

function writeJson(file, data) {
  ensureDirs();
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function deepMerge(base, patch) {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Política de recursos → interruptores concretos.
 *   save     : 2 vCPU + prioridad baja + 540x960, para portátiles antiguos / dejarlo en segundo plano;
 *   balanced : vCPU = la mitad de los núcleos físicos (2~4) + cede ante el primer plano + 720x1280;
 *   smooth   : sin límite de vCPU + misma prioridad que el primer plano + 720x1280, prioridad a vídeo y juegos.
 * La resolución por ahora no sube a 1080p: la huella de la instantánea quickboot está ligada a ella, y cambiarla una vez obliga a un nuevo arranque en frío, mientras que 720p
 * en una ventana con proporción de móvil ya no se distingue, y el rendimiento sí baja un escalón.
 */
function resourcePreset(mode) {
  switch (String(mode || '')) {
    case 'save':
      return { resourceMode: 'save', liteMode: true, priorityMode: 'balanced', renderSize: '540x960' };
    case 'smooth':
      return { resourceMode: 'smooth', liteMode: false, priorityMode: 'game', renderSize: '720x1280' };
    case 'balanced':
    default:
      return { resourceMode: 'balanced', liteMode: true, priorityMode: 'balanced', renderSize: 'auto' };
  }
}

const store = {
  DATA_DIR, ICON_DIR, APK_DIR,

  getSettings() {
    const s = deepMerge(DEFAULT_SETTINGS, readJson(SETTINGS_FILE, {}));
    // La versión antigua se ejecutaba por defecto sin interfaz: el proceso de la aplicación podía arrancar pero en pantalla no había ventana, equivalente a «no se abre».
    // Se migra incondicionalmente al modo con ventana, y ya no se permite desactivarlo mediante la configuración antigua.
    s.engine.headless = false;
    // La versión antigua, al salir de la capa exterior, mataba todo el entorno Android, con lo que al abrir el icono del escritorio parpadeaba y desaparecía.
    s.hideAfterLaunch = false;
    // La versión antigua usaba la ventanita freeform de Android; ahora toda la ventana del emulador es la ventana de la aplicación,
    // y la aplicación debe llenar esta pantalla; si no, aparecería «una ventanita dentro de la ventana».
    s.freeform = false;
    return s;
  },

  saveSettings(patch) {
    const next = deepMerge(this.getSettings(), patch);
    // Cuando solo se cambió la «política de recursos», se traduce a los tres interruptores concretos, para evitar que dos configuraciones digan cosas distintas
    if (patch && patch.engine && patch.engine.resourceMode) {
      Object.assign(next.engine, resourcePreset(next.engine.resourceMode));
    }
    writeJson(SETTINGS_FILE, next);
    return next;
  },

  getApps() {
    const data = readJson(APPS_FILE, { apps: [] });
    return Array.isArray(data.apps) ? data.apps : [];
  },

  saveApps(apps) {
    writeJson(APPS_FILE, { apps });
  },

  upsertApp(app) {
    const apps = this.getApps();
    const i = apps.findIndex((a) => a.package === app.package);
    if (i >= 0) apps[i] = { ...apps[i], ...app };
    else apps.push(app);
    this.saveApps(apps);
    return app;
  },

  removeApp(pkg) {
    const apps = this.getApps().filter((a) => a.package !== pkg);
    this.saveApps(apps);
  },

  getApp(pkg) {
    return this.getApps().find((a) => a.package === pkg) || null;
  },

  iconPath(pkg) {
    return path.join(ICON_DIR, `${pkg}.png`);
  },

  apkPath(pkg, version = 'cur') {
    return path.join(APK_DIR, `${pkg}-${version}.apk`);
  },

  ensureDirs,
  DEFAULT_SETTINGS,
};

module.exports = store;
