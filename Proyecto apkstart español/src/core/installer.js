'use strict';
/**
 * Capa de orquestación de instalar / iniciar / desinstalar
 * Encadena en una sola línea de producción «analizar el APK → instalar en el entorno → guardar metadatos locales → generar el acceso directo del escritorio».
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');
const { parseApk } = require('./apk');
const { ZipFile } = require('./zip');
const { iconToIco, writeShortcut, removeShortcut, safeFileName } = require('./shortcut');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** El APK solo tiene bibliotecas nativas ARM (así son la gran mayoría de las aplicaciones chinas) */
function isArmOnly(meta) {
  return !!(meta && meta.abis && meta.abis.length && !meta.abis.some((a) => /x86/i.test(a)));
}

/**
 * Paquete de instalación dividido (.apks / .xapk): extrae los APK fragmentados que contiene a una carpeta temporal solo ASCII.
 * Usa el lector de ZIP en versión de archivo + escritura en disco por streaming: los paquetes divididos suelen superar los 2 GB, y leer todo en memoria fallaría.
 * Devuelve { meta, files, cleanup }; meta procede del APK base que contiene AndroidManifest.
 */
async function parseBundle(filePath) {
  const zip = new ZipFile(filePath);
  const dir = path.join(os.tmpdir(), 'apkstart-bundle', crypto.createHash('sha1')
    .update(filePath).digest('hex').slice(0, 12));
  const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ } };
  try {
    const apkNames = zip.names().filter((n) => /\.apk$/i.test(n));
    if (!apkNames.length) throw new Error('No se encontraron APK divididos en este paquete (puede que no sea .apks/.xapk)');
    fs.mkdirSync(dir, { recursive: true });
    const files = [];
    for (let i = 0; i < apkNames.length; i++) {
      const target = path.join(dir, `split-${i}.apk`);
      // Un solo fragmento también puede ser de varios cientos de MB: se descomprime por streaming, sin pasar por Buffer
      // eslint-disable-next-line no-await-in-loop
      await zip.pipeTo(apkNames[i], fs.createWriteStream(target));
      files.push(target);
    }
    let meta = null;
    for (const f of files) {
      try { meta = parseApk(f); break; } catch (_) { /* este fragmento no tiene manifiesto */ }
    }
    if (!meta) throw new Error('Error al analizar el APK base del paquete dividido');
    return { meta, files, cleanup };
  } catch (e) {
    cleanup();
    throw e;
  } finally {
    zip.close();
  }
}

function accentOf(pkg) {
  let h = 0;
  for (let i = 0; i < pkg.length; i++) h = (h * 31 + pkg.charCodeAt(i)) >>> 0;
  const hue = h % 360;
  return `hsl(${hue} 62% 52%)`;
}

class Installer {
  constructor(runtime, ctx) {
    this.runtime = runtime;
    this.ctx = ctx; // { launcherTarget, launcherArgs, cwd, isDev, desktopDir }
  }

  shortcutTarget() {
    const { launcherTarget, launcherArgs } = this.ctx;
    return { target: launcherTarget, baseArgs: launcherArgs || '' };
  }

  iconFile(pkg) { return store.iconPath(pkg); }

  icoFile(pkg) { return path.join(store.ICON_DIR, `${pkg}.ico`); }

  shortcutPath(app) {
    const s = store.getSettings();
    const dir = s.shortcutDir && s.shortcutDir.trim() ? s.shortcutDir : this.ctx.desktopDir;
    return path.join(dir, `${safeFileName(app.label)}.lnk`);
  }

  /**
   * Escritorio + menú Inicio, dos copias.
   * El índice de búsqueda de Windows indexa los .lnk de «Menú Inicio \ Programas»; si solo estuvieran en el escritorio no se encontrarían;
   * en algunos equipos el escritorio está redirigido por OneDrive, y la copia del menú Inicio garantiza que la entrada no se pierda.
   */
  shortcutPaths(app) {
    const out = [this.shortcutPath(app)];
    if (this.ctx.startMenuDir && store.getSettings().createStartMenuShortcut !== false) {
      // Se coloca en una subcarpeta propia: así el índice de búsqueda de Windows puede indexarla, y no se sobrescribe el acceso directo de una aplicación de terceros con el mismo nombre
      // (en las pruebas, «Hongguo, series cortas gratuitas» ya estaba ocupado en el menú Inicio por otro asistente de escritorio)
      out.push(path.join(this.ctx.startMenuDir, 'ApkStart', `${safeFileName(app.label)}.lnk`));
    }
    return [...new Set(out)];
  }

  /** La imagen de compatibilidad se descarga bajo demanda «la primera vez que aparece una aplicación ARM», y como capa base compartida de solo lectura se descarga una sola vez */
  async ensureCompatImage(onProgress) {
    const prov = this.runtime.provisioner;
    if (prov.playImageInfo().ok) return true;
    onProgress({ stage: 'runtime', message: 'Primera instalación de una aplicación ARM: descargando la imagen de compatibilidad (unos 1,5 GB, solo una vez)…' });
    await prov.installPlayImage((p) => onProgress({ stage: 'runtime', message: p.message, percent: p.percent }));
    if (!prov.playImageInfo().ok) throw new Error('Error al descargar la imagen de compatibilidad; comprueba la red e inténtalo de nuevo');
    return true;
  }

  /** Cambiar de imagen obliga a reiniciar el entorno; tras reiniciar, las aplicaciones ya instaladas se vuelven a cargar desde la copia local del APK */
  async switchToCompat(onProgress) {
    const apps = store.getApps();
    store.saveSettings({ runtime: { compatImage: true } });
    onProgress({ stage: 'runtime', message: 'Cambiando a la imagen de compatibilidad y reiniciando el entorno…' });
    try { await this.runtime.stop(); } catch (_) { /* ignore */ }
    // Se espera a que el dispositivo antiguo desaparezca de la lista de adb, para que ensure() no lo tome por una instancia reutilizable
    for (let i = 0; i < 12; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const ds = await this.runtime.client().devices().catch(() => []);
      if (!ds.some((d) => /^emulator-\d+$/.test(d.serial))) break;
      // eslint-disable-next-line no-await-in-loop
      await sleep(1000);
    }
    const rt = await this.runtime.ensure({ onLog: (m) => onProgress({ stage: 'runtime', message: m }) });
    if (!rt.ok) {
      const err = new Error(rt.error || 'El entorno no está disponible tras cambiar a la imagen de compatibilidad');
      err.needsSetup = rt.needsSetup || 'provision';
      throw err;
    }
    for (const app of apps) {
      if (!app.apkPath || !fs.existsSync(app.apkPath)) continue;
      try {
        if (app.bundle) {
          // eslint-disable-next-line no-await-in-loop
          const b = await parseBundle(app.apkPath);
          // eslint-disable-next-line no-await-in-loop
          await rt.client.installMultiple(b.files);
          b.cleanup();
        } else {
          // eslint-disable-next-line no-await-in-loop
          await rt.client.install(app.apkPath);
        }
        onProgress({ stage: 'runtime', message: `Restaurando la aplicación instalada ${app.label}…` });
      } catch (_) { /* el fallo de restaurar una aplicación no bloquea las demás */ }
    }
    return rt;
  }

  async install(filePath, onProgress = () => {}) {
    onProgress({ stage: 'parse', message: 'Analizando APK…' });
    let meta;
    let bundle = null;
    if (/\.(apks|xapk)$/i.test(filePath)) {
      bundle = await parseBundle(filePath);
      meta = bundle.meta;
    } else {
      meta = parseApk(filePath);
    }
    onProgress({
      stage: 'parse-done',
      message: `Identificada: ${meta.label} (${meta.package})`,
      meta: { label: meta.label, package: meta.package, versionName: meta.versionName },
    });

    try {
      // Cero configuración: las aplicaciones que solo contienen bibliotecas ARM completan automáticamente la imagen con capa de traducción ARM, y el usuario no tiene que activar ningún interruptor
      if (isArmOnly(meta) && !this.runtime.provisioner.playImageInfo().ok) {
        await this.ensureCompatImage(onProgress);
        const switched = await this.switchToCompat(onProgress);
        return this.finishInstall(switched, meta, filePath, bundle, onProgress);
      }

      onProgress({ stage: 'runtime', message: 'Preparando el entorno Android…' });
      const rt = await this.runtime.ensure({ onLog: (m) => onProgress({ stage: 'runtime', message: m }) });
      if (!rt.ok) {
        const err = new Error(rt.error || 'Entorno no disponible');
        err.needsSetup = rt.needsSetup || 'provision';
        throw err;
      }
      return await this.finishInstall(rt, meta, filePath, bundle, onProgress);
    } finally {
      if (bundle) bundle.cleanup();
    }
  }

  /** Instalación propiamente dicha + guardar metadatos en disco + acceso directo; si falla, se reintenta una vez con reparación automática */
  async finishInstall(rt, meta, filePath, bundle, onProgress) {
    const client = rt.client;
    const existing = store.getApp(meta.package);
    // Tras instalar, el estado de disco de la instantánea quickboot antigua queda obsoleto, y conservarla haría que «la aplicación instalada desaparezca al reiniciar»
    try { this.runtime.emulator?.invalidateSnapshot(); } catch (_) { /* ignore */ }
    onProgress({ stage: 'install', message: existing ? 'Actualizando la aplicación…' : 'Instalando la aplicación…' });
    try {
      if (bundle) await client.installMultiple(bundle.files);
      else await client.install(filePath);
    } catch (e) {
      // Si llegados a este punto sigue dando ABI incompatible: significa que el entorno actual es una imagen AOSP, y se cambia automáticamente a la imagen de compatibilidad y se instala de nuevo
      if (e.code === 'NO_MATCHING_ABIS' && !this.runtime.provisioner.playImageInfo().ok) {
        await this.ensureCompatImage(onProgress);
        const rt2 = await this.switchToCompat(onProgress);
        onProgress({ stage: 'install', message: 'Imagen de compatibilidad cambiada; reinstalando…' });
        if (bundle) await rt2.client.installMultiple(bundle.files);
        else await rt2.client.install(filePath);
      } else {
        throw e;
      }
    }
    this.runtime.touch();

    // Guardar el icono en disco. Muchos iconos de APK son WebP, que nativeImage no puede decodificar, y se deja a la decodificación del proceso de renderizado +
    // el respaldo de la imagen provisional de marca, para garantizar que el .lnk siempre lleve icono (antes icoPath era siempre null).
    // iconFallback registra que «no se pudo decodificar el icono real y se usó el provisional» — esto debe avisarse al usuario como advertencia suave,
    // porque si no, el escritorio solo tendría un triángulo verde y el usuario creería que ApkStart se equivocó de icono.
    let iconPath = null;
    let icoPath = null;
    let iconFallback = '';
    if (meta.iconPng) {
      try {
        iconPath = store.iconPath(meta.package);
        fs.writeFileSync(iconPath, meta.iconPng);
      } catch (_) { /* ignore */ }
      try {
        const ico = await iconToIco(meta.iconPng, {
          decode: this.ctx.decodeIcon,
          onFallback: (why) => { iconFallback = why; },
        });
        if (ico) {
          icoPath = this.icoFile(meta.package);
          fs.writeFileSync(icoPath, ico);
        }
      } catch (_) { /* un fallo del icono no afecta a la instalación */ }
    }

    // Copia de seguridad del APK, para poder reinstalarlo/recuperarlo más adelante
    let apkCopy = null;
    try {
      apkCopy = store.apkPath(meta.package, meta.versionCode.toString(36));
      fs.copyFileSync(filePath, apkCopy);
    } catch (_) { /* ignore */ }

    // El punto de entrada de inicio se toma del resultado resuelto por el sistema: la «Activity principal» resuelta dentro del APK suele no ser
    // el verdadero punto de entrada LAUNCHER, y arrancar directamente con ella se salta la página de inicialización de la aplicación y provoca cierres.
    let launchActivity = meta.launchActivity;
    try {
      client.clearLauncherCache?.(meta.package);
      const resolved = await client.resolveLauncher(meta.package);
      if (resolved) launchActivity = resolved;
    } catch (_) { /* se conserva el resultado del análisis del APK */ }

    const app = {
      package: meta.package,
      label: meta.label,
      versionName: meta.versionName,
      versionCode: meta.versionCode,
      activity: launchActivity,
      abis: meta.abis,
      minSdk: meta.minSdk,
      sizeBytes: meta.sizeBytes,
      iconPath,
      icoPath,
      apkPath: apkCopy,
      bundle: !!bundle,
      accent: existing ? existing.accent : accentOf(meta.package),
      installedAt: existing ? existing.installedAt : Date.now(),
      updatedAt: Date.now(),
      launchCount: existing ? existing.launchCount || 0 : 0,
      lastLaunchAt: existing ? existing.lastLaunchAt || 0 : 0,
      shortcutPath: existing ? existing.shortcutPath || null : null,
      bounds: existing ? existing.bounds || null : null,
      pinned: existing ? !!existing.pinned : false,
    };

    store.upsertApp(app);

    const settings = store.getSettings();
    if (settings.createShortcutOnInstall) {
      onProgress({ stage: 'shortcut', message: 'Creando el acceso directo del escritorio…' });
      try {
        app.shortcutPath = this.createShortcut(app);
        store.upsertApp({ package: app.package, shortcutPath: app.shortcutPath });
      } catch (e) {
        onProgress({ stage: 'shortcut-warn', message: `Error al crear el acceso directo: ${e.message}` });
      }
    }

    // Aviso de compatibilidad: cuando solo hay bibliotecas nativas ARM, el entorno x86 necesita la capa de traducción
    const warnings = [];
    if (meta.minSdk && meta.minSdk > 34) {
      warnings.push(`Esta aplicación requiere Android ${meta.minSdk}+, superior al entorno actual, por lo que puede no funcionar correctamente.`);
    }
    if (iconFallback === 'placeholder') {
      warnings.push('No se pudo interpretar el icono de la aplicación (puede ser un icono adaptable de formato especial); el acceso directo usa temporalmente un icono provisional.');
    } else if (iconFallback === 'webp-decode-failed') {
      warnings.push('No se pudo decodificar el icono (WebP) de la aplicación; el acceso directo usa temporalmente un icono provisional.');
    }
    client.batteryOptimizeOff(meta.package).catch(() => {});
    // Al instalar la aplicación se invalidó la instantánea antigua, y aquí se vuelve a programar una: cuando esté inactivo se guarda el estado de «aplicación nueva ya instalada»,
    // si no, el siguiente arranque tendría que ser un arranque en frío de nuevo (más de 20 segundos).
    try { this.runtime.scheduleSnapshotSave?.(12000); } catch (_) { /* ignore */ }

    onProgress({ stage: 'done', message: `${app.label} instalada`, app });
    return { app, warnings, engine: rt.engine };
  }

  createShortcut(app) {
    const { target, baseArgs } = this.shortcutTarget();
    const args = `${baseArgs ? baseArgs + ' ' : ''}--launch "${app.package}"`.trim();
    const ico = app.icoPath && fs.existsSync(app.icoPath) ? app.icoPath : undefined;
    const paths = this.shortcutPaths(app);

    const write = (shortcutPath) => writeShortcut({
      shortcutPath,
      target,
      args,
      iconIcoPath: ico,
      description: `${app.label} — ejecutada con ApkStart`,
      cwd: this.ctx.cwd,
      // Un AUMID por aplicación: la barra de tareas las agrupa por aplicación y no se amontonan todas bajo ApkStart
      appUserModelId: `RoutineMiku.ApkStart.${app.package}`.slice(0, 128),
    });

    let first = null;
    let startMenuPath = null;
    const errors = [];
    paths.forEach((p, i) => {
      try {
        write(p);
        if (!first) first = p;
        if (i === 1) startMenuPath = p;
      } catch (e) {
        errors.push(`${p}: ${e.message}`);
      }
    });

    // Si fallan todas las rutas principales (la carpeta de accesos directos personalizada no es escribible / la bloquea un antivirus):
    // se vuelve al escritorio y se intenta otra vez — si hay un icono en el escritorio, el usuario podrá encontrar la aplicación.
    if (!first) {
      const fallback = path.join(this.ctx.desktopDir, `${safeFileName(app.label)}.lnk`);
      try {
        write(fallback);
        first = fallback;
      } catch (e) {
        errors.push(`${fallback}: ${e.message}`);
      }
    }
    if (!first) throw new Error(errors.join('; ') || 'Error al crear el acceso directo');
    // También se guarda la ruta de la copia del menú Inicio, para borrarla junto con todo al desinstalar
    if (startMenuPath || first) {
      store.upsertApp({ package: app.package, startMenuPath });
    }
    return first;
  }

  /** Completa los accesos directos e iconos que faltan: las versiones antiguas solo crearon la copia del escritorio, y en aquel momento el icono WebP no se convirtió bien */
  async ensureShortcuts() {
    const made = [];
    // Si el usuario desactivó expresamente «crear automáticamente tras instalar» y esta aplicación no tenía ninguna entrada, no se completa por iniciativa propia,
    // porque si no, aunque el interruptor esté apagado no se evitaría que se recreen al iniciar.
    const auto = store.getSettings().createShortcutOnInstall !== false;
    for (const app of store.getApps()) {
      if (!auto && !app.shortcutPath && !app.startMenuPath) continue;
      let dirty = false;
      if ((!app.icoPath || !fs.existsSync(app.icoPath)) && app.iconPath && fs.existsSync(app.iconPath)) {
        try {
          const ico = await iconToIco(fs.readFileSync(app.iconPath), { decode: this.ctx.decodeIcon });
          if (ico) {
            const p = this.icoFile(app.package);
            fs.writeFileSync(p, ico);
            store.upsertApp({ package: app.package, icoPath: p });
            app.icoPath = p;
            dirty = true;
          }
        } catch (_) { /* un fallo al completar el icono no afecta a la entrada */ }
      }
      const missing = this.shortcutPaths(app).filter((p) => !fs.existsSync(p));
      if (!missing.length && !dirty) continue;
      try {
        // Cuando el icono acaba de generarse, aunque el .lnk exista hay que reconstruirlo, para que el acceso directo use el icono real de la aplicación
        const madePath = this.createShortcut(app);
        store.upsertApp({ package: app.package, shortcutPath: madePath });
        made.push(app.label);
      } catch (_) { /* el fallo de uno no bloquea el inicio */ }
    }
    return made;
  }

  async uninstall(pkg, { removeShortcut: rm = true } = {}) {
    const app = store.getApp(pkg);
    const rt = await this.runtime.ensure();
    if (rt.ok) await rt.client.uninstall(pkg).catch(() => {});
    if (app && rm) {
      removeShortcut(app.shortcutPath);
      removeShortcut(app.startMenuPath);
    }
    if (app) {
      try { if (app.iconPath && fs.existsSync(app.iconPath)) fs.unlinkSync(app.iconPath); } catch (_) {}
      try { if (app.icoPath && fs.existsSync(app.icoPath)) fs.unlinkSync(app.icoPath); } catch (_) {}
      try { if (app.apkPath && fs.existsSync(app.apkPath)) fs.unlinkSync(app.apkPath); } catch (_) {}
    }
    store.removeApp(pkg);
    return true;
  }

  async launch(pkg, { onLog = () => {}, beforeStart = null, onMark = () => {} } = {}) {
    const app = store.getApp(pkg);
    const rt = await this.runtime.ensure({ onLog });
    onMark('ensure done');
    if (!rt.ok) {
      const err = new Error(rt.error || 'Entorno no disponible');
      err.needsSetup = rt.needsSetup;
      throw err;
    }
    // La resolución hay que cambiarla antes de lanzar la aplicación, para evitar que wm size provoque un cambio de configuración y se reconstruya la Activity recién iniciada
    if (beforeStart) await beforeStart(rt).catch((e) => onLog(`Se omite la adaptación de pantalla: ${e.message}`));
    // Se limpian las sobrescrituras de wm size / density y los ajustes de rotación automática que una versión antigua pudiera haber dejado en /data.
    // Esas sobrescrituras son persistentes, y si no se limpian, en cada inicio la imagen se giraría 90° y quedaría tumbada, con bordes negros,
    // y los clics del ratón no se corresponderían (lo que los usuarios reportaban como «bordes negros al girar / no llena / no se puede aceptar»).
    await rt.client.resetDisplayOverrides(!!(store.getSettings().display || {}).landscape).catch(() => {});
    // En el arranque en frío se hizo de paso la comprobación de red: si no hay red, se dice con claridad. Si no, el usuario solo vería «esta aplicación se queda siempre en negro»
    // y ni se le ocurriría que la máquina virtual no tiene red (una página con conexión que no obtiene datos es un bloque de fondo negro).
    // Corrección clave: la asociación Wi-Fi suele ser decenas de segundos más lenta que sys.boot_completed, y Hongguo pide los datos de la portada nada más entrar,
    // y sin red la portada se renderiza como un bloque entero de fondo negro — esta es la verdadera causa de «se queda en negro tras pulsar aceptar y continuar».
    // Por eso, antes de lanzar la aplicación se espera a que la red esté lista (hasta 90 segundos): mejor esperar unos segundos más que dar al usuario una pantalla negra.
    // Antes de lanzar se mira la red: **solo se espera, no se reinicia**.
    // Antes aquí se llamaba a ensureNetwork(), que con red lenta «detenía la máquina virtual → arranque en frío»,
    // y el resultado era que el dispositivo adb desaparecía en plena instalación y se convertía directamente en «Hongguo no abre».
    // En el camino de inicio nunca se puede hacer una acción destructiva así; si no se consigue esperar, se inicia primero, y como mucho la página tardará un poco en cargar.
    if (rt.engine === 'emulator' || rt.engine === 'builtin') {
      const net = await this.runtime.waitForNetwork({ onLog, timeoutMs: 20000 }).catch(() => null);
      if (net && net.ok) {
        onLog(`Red de la máquina virtual lista (${net.ip || ''})`);
      } else {
        onLog('La red de la máquina virtual aún no está lista; se inicia la aplicación igualmente (las páginas con conexión pueden tardar en cargar)');
      }
    }
    const settings = store.getSettings();
    const start = () => rt.client.startApp(app ? app.package : pkg, app ? app.activity : null, {
      freeform: settings.freeform,
      bounds: app ? app.bounds : null,
    });
    // Puede que la aplicación aún no esté instalada en el entorno actual (reconstrucción de imagen / datos borrados / primera vez), y lanzarla directamente daría
    // "Invalid packageName". Primero se instala desde la caché local y luego se inicia, de modo que «abrir la aplicación» siempre entra,
    // sin tener que instalarla antes a mano — esta es justo la experiencia que quiere «pulsar una aplicación instalada y entrar directamente al sistema».
    if (app && app.apkPath && fs.existsSync(app.apkPath)) {
      const pkgs = await rt.client.shell(`pm list packages ${pkg}`, { timeout: 8000 }).catch(() => '');
      if (!new RegExp(`package:${pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(pkgs)) {
        onLog('La aplicación aún no está instalada; instalándola automáticamente…');
        await rt.client.install(app.apkPath).catch((e) => onLog(`Error en la instalación automática: ${e.message}`));
      }
    }
    // Se observa durante 25 segundos y se exige «sobrevivir 5 segundos seguidos» para contar como inicio correcto.
    // Clave: el proceso "aún no ha arrancado" y "arrancó y ya no está" deben distinguirse. Antes, en cuanto pidof salía vacío se juzgaba fallo,
    // y las aplicaciones grandes (como Hongguo, que tarda más de diez segundos en el primer inicio) se reiniciaban con force-stop en pleno arranque,
    // y hasta tres rondas después apenas conseguían arrancar; la percepción del usuario era "al pulsar hay que esperar un minuto".
    const staysAlive = async () => {
      const t0 = Date.now();
      let aliveSince = 0;
      let seen = false;
      while (Date.now() - t0 < 25000) {
        // Primero se consulta y luego se duerme: en un contenedor residente el arranque en caliente suele ver el proceso en menos de 1 segundo,
        // y hacer sleep 1 segundo primero equivale a ralentizar a la fuerza un segundo el camino más rápido.
        // eslint-disable-next-line no-await-in-loop
        const pid = await rt.client.shell(`pidof ${pkg}`, { timeout: 6000 }).catch(() => '');
        if (!String(pid).trim()) {
          if (seen) return false; // arrancó y desapareció = se cayó de verdad
        } else {
          seen = true;
          if (!aliveSince) aliveSince = Date.now();
          if (Date.now() - aliveSince >= 4000) return true;
        }
        // eslint-disable-next-line no-await-in-loop
        await sleep(700);
      }
      return seen; // solo cuenta como fallo si nunca se vio el proceso
    };
    try {
      // Primero se asegura de que los permisos de ejecución estén completos: el -g de la instalación puede dejar de valer tras borrar los datos,
      // y cuando faltan permisos el sistema tapa la aplicación con el cuadro de autorización, y el usuario ve «al pulsar no pasa nada / no se abre».
      await rt.client.grantRuntimePermissions(pkg).catch(() => {});
      onMark('permissions granted');
      let ok = false;
      for (let attempt = 1; attempt <= 3 && !ok; attempt += 1) {
        if (attempt > 1) {
          // eslint-disable-next-line no-await-in-loop
          await rt.client.forceStop(pkg).catch(() => {});
          // Cuando el cuadro de autorización está al frente, la aplicación parece «no abrirse»; primero se completa la autorización y luego se cierra la ventana emergente
          // eslint-disable-next-line no-await-in-loop
          await rt.client.grantRuntimePermissions(pkg).catch(() => {});
          // eslint-disable-next-line no-await-in-loop
          await rt.client.dismissPermissionDialog().catch(() => {});
          // eslint-disable-next-line no-await-in-loop
          await sleep(600 * attempt);
        }
        let started = true;
        try {
          // eslint-disable-next-line no-await-in-loop
          await start();
        } catch (e) {
          // Solo con un registro de fallo claro se entrega a la capa exterior (puede que haya que cambiar a la imagen de compatibilidad); sin evidencia casi seguro que solo es un inicio lento, y basta reintentar
          if (e.code === 'APP_CRASHED' && e.crash) throw e;
          started = false;
        }
        onMark(`am start #${attempt} ${started ? 'ok' : 'fail'}`);
        // En cuanto arranca la Activity se bloquea la orientación. Se pone aquí porque el propio inicio de la aplicación provoca
        // cambios de configuración (reconstrucción de la Activity), y el user-rotation fijado antes del inicio puede ser restablecido a 0 por el sistema —
        // y una vez a 0, la imagen en un panel horizontal quedaría tumbada 90° (lo que el usuario ve como «no gira derecho»).
        if (started) {
          // eslint-disable-next-line no-await-in-loop
          await rt.client.setOrientation(!!(store.getSettings().display || {}).landscape).catch(() => {});
        }
        // eslint-disable-next-line no-await-in-loop
        ok = started ? await staysAlive() : false;
        onMark(`alive #${attempt} ${ok}`);
        if (!ok && attempt < 3) onLog(`La aplicación se cerró tras iniciar (intento ${attempt}); reintentando automáticamente…`);
      }
      if (!ok) {
        // Respaldo: una salida anómala deja datos «a medio inicializar», que hacen que a partir de entonces se caiga siempre.
        // Borrar una vez los datos de la aplicación y volver a lanzarla es lo que da más probabilidad de éxito (el usuario no tiene que ir a Ajustes a vaciar la caché).
        onLog('La aplicación se cierra repetidamente; restableciendo sus datos y reintentando…');
        await rt.client.shell(`pm clear ${pkg}`, { timeout: 20000 }).catch(() => '');
        await sleep(800);
        // pm clear borra también los permisos de ejecución, y hay que volver a concederlos; si no, se quedaría en el cuadro de autorización del sistema
        await rt.client.grantRuntimePermissions(pkg).catch(() => {});
        await start().catch((e) => {
          if (e.code === 'APP_CRASHED' && e.crash) throw e;
        });
        ok = await staysAlive();
        if (!ok) await rt.client.dismissPermissionDialog().catch(() => {});
      }
      if (!ok) {
        const err = new Error('La aplicación se cierra inmediatamente al iniciar; se reintentó y se restablecieron sus datos automáticamente, pero sigue sin funcionar');
        err.code = 'APP_UNSTABLE';
        throw err;
      }
    } catch (e) {
      if (e.code === 'APP_CRASHED' && !this.runtime.provisioner.playImageInfo().ok) {
        // El fallo viene de la capa de traducción ARM: se cambia automáticamente de imagen, se reinstala el APK de la copia de seguridad y se vuelve a iniciar una vez
        onLog('Se detectó un fallo de la capa de traducción ARM; cambiando automáticamente a la imagen de compatibilidad…');
        await this.ensureCompatImage(onLog ? (m) => onLog(m.message || '') : () => {});
        const rt2 = await this.switchToCompat((m) => onLog(m.message || ''));
        if (app && app.apkPath && fs.existsSync(app.apkPath)) {
          try { await rt2.client.install(app.apkPath); } catch (_) { /* se conserva el paquete original */ }
        }
        await rt2.client.startApp(app ? app.package : pkg, app ? app.activity : null, {
          freeform: settings.freeform,
          bounds: app ? app.bounds : null,
        });
      } else {
        throw e;
      }
    }
    this.runtime.touch();
    if (app) {
      store.upsertApp({
        package: app.package,
        launchCount: (app.launchCount || 0) + 1,
        lastLaunchAt: Date.now(),
      });
    }
    return { ok: true, engine: rt.engine };
  }
}

module.exports = { Installer, accentOf, parseBundle };
