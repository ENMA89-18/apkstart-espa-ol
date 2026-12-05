'use strict';
/**
 * Motor Emulator: maneja el Android Emulator oficial de Google como entorno de ejecución de ApkStart.
 *
 * La mayor diferencia con la versión antigua: aquí ya no se supone que «un único conjunto de parámetros funcione en todos los equipos».
 *  1. Con doctor.chooseProfile() se deducen automáticamente los parámetros según memoria/CPU/disco/estado de aceleración/versión del motor;
 *  2. Si el inicio falla, se reintenta degradando según planVariants() (backend de GPU → emulación por software → arranque en frío con memoria mínima);
 *  3. Se eligen puertos libres de forma dinámica, se limpia el bloqueo del AVD, las rutas con caracteres chinos se convierten en rutas cortas y las instantáneas se invalidan tras cambiar la imagen;
 *  4. Instantánea quickboot + partición de datos pequeña, para conseguir «como un contenedor»: capa base de solo lectura compartida y restauración en segundos.
 *
 * La devolución de llamada probe la proporciona la capa superior (Runtime) y sirve para juzgar si Android está realmente listo.
 */
const { spawn, spawnSync, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const store = require('./store');
const { Provisioner } = require('./provision');
const doctor = require('./doctor');
const userdata = require('./userdata');

const AVD_NAME = 'apkstart';
const SNAPSHOT_NAME = 'apkstart';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Traduce a lenguaje humano los códigos de salida de emulator/qemu en Windows.
 * 0xC0000005 (3221225477) es el más común entre los fallos: violación de acceso; en la práctica suele deberse a que el
 * controlador de la tarjeta gráfica / el backend Vulkan se cae justo al arrancar el guest, y se evita cambiando a renderizado por software.
 */
function describeExitCode(code) {
  // Cuando el proceso termina por una señal, code es null (en Windows ocurre tanto con taskkill como con adb emu kill),
  // y no puede tomarse como 0 para informar «salida normal», pero tampoco es una anomalía; se devuelve una cadena vacía para que quien llama la muestre tal cual.
  if (code == null) return '';
  switch (Number(code)) {
    case 0: return 'Salida normal';
    case 1: return 'Error de parámetros de inicio o del entorno';
    case 3221225477: return '0xC0000005 violación de acceso, fallo del motor de renderizado';
    case 3221225725: return '0xC00000FD desbordamiento de pila';
    case 3221225781: return '0xC0000135 falta una DLL (biblioteca VC++ / un antivirus eliminó componentes del entorno)';
    case 3221225506: return '0xC0000022 acceso denegado (problema de controlador o de permisos)';
    case 3221225595: return '0xC000007B arquitectura de la imagen incompatible o DLL dañada';
    default: return '';
  }
}

class EmulatorEngine {
  constructor(appRoot) {
    this.appRoot = appRoot;
    this.provisioner = new Provisioner(appRoot);
    this.proc = null;
    this._log = [];
    this.port = 5554;
    this.adbPort = Number(process.env.ANDROID_ADB_SERVER_PORT) || 5044;
    this.profile = null;
    this.attempts = [];
    this.lastDiagnosis = null;
    this.lastExitCode = null;
    // El ram.bin de la instantánea ≈ la memoria asignada a la máquina virtual (2-4 GB).
    // Un equipo cuyo arranque en frío ya es rápido no debería pagar varios GB de disco por ello; solo se guarda cuando de verdad es «lento».
    this.snapshotWorthSaving = null;
  }

  log(line) {
    this._log.push({ t: Date.now(), line });
    if (this._log.length > 600) this._log.shift();
  }

  get settings() { return store.getSettings(); }

  /**
   * Guarda en disco el «último fallo de inicio».
   * La versión antigua solo lo guardaba en memoria (this.attempts); cuando el usuario reiniciaba ApkStart y luego exportaba el informe de diagnóstico,
   * el informe quedaba en blanco con attempts: [], bootLog: [] y solo se podía rebuscar en los registros — esa fue también
   * la causa directa de los issues #20/#25, «adjunté el informe pero no se ve la causa».
   */
  _persistFailure(extra = {}) {
    try {
      const dir = path.join(store.DATA_DIR, 'logs');
      fs.mkdirSync(dir, { recursive: true });
      const data = {
        at: new Date().toISOString(),
        exitCode: this.lastExitCode,
        exitMeaning: describeExitCode(this.lastExitCode),
        diagnosis: this.lastDiagnosis,
        attempts: this.attempts,
        ...extra,
      };
      fs.writeFileSync(path.join(dir, 'last-failure.json'), JSON.stringify(data, null, 2), 'utf8');
    } catch (_) { /* un fallo al guardar en disco no afecta al flujo principal */ }
  }

  /** Lee de vuelta el último registro de fallo (para el informe de diagnóstico / avisos previos al arranque) */
  lastFailure() {
    try {
      return JSON.parse(fs.readFileSync(path.join(store.DATA_DIR, 'logs', 'last-failure.json'), 'utf8'));
    } catch (_) { return null; }
  }

  _clearFailure() {
    try { fs.rmSync(path.join(store.DATA_DIR, 'logs', 'last-failure.json'), { force: true }); } catch (_) { /* ignore */ }
  }

  get serial() { return `emulator-${this.port}`; }

  /** Carpeta de emulator.exe y de la imagen del sistema (prioriza la carpeta del entorno del usuario, con respaldo en engine/ dentro del repositorio) */
  locate() {
    const p = this.provisioner.paths();
    const emuCandidates = [p.emulatorExe, path.join(this.appRoot, 'engine', 'emulator', 'emulator.exe')];
    const emulatorExe = emuCandidates.find((c) => fs.existsSync(c)) || '';
    const img = this.provisioner.systemImageInfo();
    return { emulatorExe, sysImgDir: img.dir, sysImgOk: img.ok, root: emulatorExe ? path.dirname(path.dirname(emulatorExe)) : p.root };
  }

  /** Elegir imagen: si hay una imagen universal (API 34 Play) se usa esa, y ya no se obliga al usuario a cambiar de «modo de compatibilidad» */
  imageChoice() {
    const play = this.provisioner.playImageInfo();
    const base = this.provisioner.systemImageInfo();
    if (play.ok) {
      return { compat: true, api: play.api, tag: play.tag, dir: play.dir, abi: 'x86_64' };
    }
    return { compat: false, api: base.api, tag: base.tag, dir: base.dir, abi: base.abi || this.provisioner.paths().sysAbi };
  }

  /**
   * Invalida la instantánea quickboot.
   * La instantánea guarda a la vez la memoria y la imagen de disco; si tras instalar una aplicación nueva o borrar datos se sigue cargando la instantánea antigua,
   * el usuario verá que «la aplicación recién instalada desaparece al reiniciar».
   */
  invalidateSnapshot() {
    this.cancelSnapshotSave();
    this._snapSaved = false;
    try {
      const snapDir = path.join(this.provisioner.paths().avdHome, `${AVD_NAME}.avd`, 'snapshots');
      fs.rmSync(snapDir, { recursive: true, force: true });
      return true;
    } catch (_) {
      return false;
    }
  }

  /**
   * Limpia el bloqueo que dejó una salida anómala anterior.
   * Ojo: hardware-qemu.ini.lock es un **directorio**, no un archivo, y un rmSync(force) al estilo bsdtar no puede borrarlo,
   * con lo que el emulador sigue informando "Running multiple emulators with the same AVD" y no arranca
   * (pasa tras un cierre forzado una sola vez); hay que borrarlo recursivamente.
   */
  clearLocks(avdDir) {
    try {
      for (const f of fs.readdirSync(avdDir)) {
        if (!/\.lock$/i.test(f)) continue;
        try {
          fs.rmSync(path.join(avdDir, f), { recursive: true, force: true });
        } catch (_) { /* si está en uso se omite y se limpia la próxima vez */ }
      }
    } catch (_) { /* ignore */ }
  }

  /**
   * Si en la carpeta del AVD hay de verdad una instantánea quickboot **completa**.
   * Comprobar solo que «la carpeta no esté vacía» no basta: cuando se interrumpe un guardado queda una cáscara vacía con un snapshot.pb de solo 12 bytes,
   * el emulator intenta cargarla, falla (el registro dice "does not have the requested snapshot") y vuelve al arranque en frío,
   * con unos segundos de espera en vano. Aquí se verifica por tamaño de archivo y, de paso, se limpian las cáscaras vacías y el default_boot que dejó la versión antigua (3 GB cada uno).
   */
  hasSnapshot() {
    const base = path.join(this.provisioner.paths().avdHome, `${AVD_NAME}.avd`, 'snapshots', SNAPSHOT_NAME);
    const size = (p) => { try { return fs.statSync(p).size; } catch (_) { return 0; } };
    const pb = size(path.join(base, 'snapshot.pb'));
    // El emulator nuevo (37.x) escribe ram.bin y las versiones antiguas escriben ram.img.
    // Reconocer solo ram.img tiene consecuencias muy graves: una instantánea de 3 GB recién guardada se tomaría por una cáscara vacía y se borraría,
    // así que cada vez se pasa -no-snapshot-load y siempre se hace arranque en frío — esta es la mitad de la causa de «abre muy lento».
    const ram = Math.max(size(path.join(base, 'ram.bin')), size(path.join(base, 'ram.img')));
    if (pb > 1024 && ram > 1024 * 1024) return true;
    if (pb === 0 && ram === 0) return false;   // el directorio no tenía nada, no borres en vano
    try { fs.rmSync(base, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    this._cleanLegacySnapshots();
    return false;
  }

  /** Limpia las carpetas de instantánea que dejaron las versiones antiguas o los renombrados fallidos (el ram.img dentro de default_boot puede llegar a 3 GB) */
  _cleanLegacySnapshots() {
    const dir = path.dirname(path.join(this.provisioner.paths().avdHome, `${AVD_NAME}.avd`, 'snapshots', SNAPSHOT_NAME));
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { return; }
    for (const name of names) {
      if (name === SNAPSHOT_NAME) continue;
      if (/^default_boot$|\.stale-\d+$/i.test(name)) {
        try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); } catch (_) { /* ignore */ }
      }
    }
  }

  /**
   * Limpia los emuladores huérfanos que mantienen el bloqueo del AVD.
   * emulator.exe es solo un lanzador, y el qemu real se lanza como un proceso independiente (detached),
   * así que matar únicamente el identificador proc que tenemos suele dejar un huérfano reteniendo multiinstance.lock,
   * y el siguiente inicio terminaría con FATAL "Running multiple emulators with the same AVD".
   * Se limpia según dos fuentes: «el pid del bloqueo del AVD» + «los qemu/emulator cuya línea de comandos lleva el nombre de este AVD».
   */
  async killOrphanProcesses({ onLog = () => {} } = {}) {
    if (process.platform !== 'win32') return 0;
    const avdDir = path.join(this.provisioner.paths().avdHome, `${AVD_NAME}.avd`);

    // Ruta rápida (se recorre en cada arranque en frío):
    //  - Si no hay .lock → no puede haber un emulator vivo ocupando este AVD, se devuelve directamente;
    //  - Si hay lock pero nadie escucha en el puerto → es solo el directorio residual de un cierre forzado anterior, basta con limpiarlo.
    // Antes se ejecutaba wmic en cualquier caso (1~3 segundos, además de consumir mucha CPU), lo que ralentizaba claramente el arranque en frío.
    let locks = [];
    try { locks = fs.readdirSync(avdDir).filter((f) => /\.lock$/i.test(f)); } catch (_) { locks = []; }
    if (!locks.length) return 0;
    if (!(await this._anyEmulatorPortAlive())) {
      this.clearLocks(avdDir);
      return 0;
    }

    const pids = new Set();
    // 1) El pid que el propio emulator escribe en el archivo de bloqueo (lo más fiable)
    try {
      const f = path.join(avdDir, 'hardware-qemu.ini.lock', 'pid');
      if (fs.existsSync(f) && fs.statSync(f).isFile()) {
        const pid = parseInt(fs.readFileSync(f, 'utf8').trim(), 10);
        if (pid) pids.add(pid);
      }
    } catch (_) { /* ignore */ }
    // 2) Respaldo: buscar los qemu vivos por nombre de proceso + puerto (tasklist/netstat es un orden de magnitud más rápido que wmic)
    try {
      const [tl, ns] = await Promise.all([
        new Promise((res) => execFile('tasklist', ['/FO', 'CSV', '/NH'], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (e, o) => res(e ? '' : String(o || '')))),
        new Promise((res) => execFile('netstat', ['-ano', '-p', 'TCP'], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (e, o) => res(e ? '' : String(o || '')))),
      ]);
      const qemuPids = new Set();
      for (const line of tl.split('\n')) {
        const m = /^"([^"]+)","(\d+)"/.exec(line.trim());
        if (m && /qemu|emulator/i.test(m[1])) qemuPids.add(m[2]);
      }
      for (const line of ns.split('\n')) {
        const m = /:(\d+)\s+\S+\s+LISTENING\s+(\d+)/i.exec(line);
        if (m && qemuPids.has(m[2])) pids.add(Number(m[2]));
      }
    } catch (_) { /* si no se puede obtener la lista de procesos, solo se confía en el pid del archivo de bloqueo */ }
    pids.delete(process.pid);
    if (!pids.size) {
      this.clearLocks(avdDir);
      return 0;
    }
    onLog(`Limpiando ${pids.size} procesos residuales del emulador`);
    await Promise.all([...pids].map((pid) => new Promise((r) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => r());
    })));
    await sleep(1200);
    this.clearLocks(avdDir);
    return pids.size;
  }

  /** ¿Hay algún puerto de consola del emulator escuchando entre 5554 y 5620? (si se rechaza la conexión, vuelve al instante, con un coste mínimo) */
  async _anyEmulatorPortAlive() {
    const net = require('net');
    const probe = (port) => new Promise((resolve) => {
      const sock = net.connect({ host: '127.0.0.1', port });
      let done = false;
      const fin = (v) => { if (done) return; done = true; try { sock.destroy(); } catch (_) { /* ignore */ } resolve(v); };
      sock.setTimeout(120, () => fin(false));
      sock.once('connect', () => fin(true));
      sock.once('error', () => fin(false));
    });
    for (let port = 5554; port <= 5620; port += 2) {
      // eslint-disable-next-line no-await-in-loop
      if (await probe(port)) return true;
    }
    return false;
  }

  /**
   * Preparar el AVD: escribir config.ini. En cada inicio se reescribe según la configuración automática actual, para que los reintentos degradados surtan efecto al instante.
   */
  ensureAvd({
    memoryMB = 2048, cores = 2, gpu = 'software', dataMB = 4096,
    heapMB = 256, accel = 'auto', snapshot = true, wipe = false, lcd = null,
  } = {}) {
    const p = this.provisioner.ensureDirs();
    const home = p.avdHome;
    const avdDir = path.join(home, `${AVD_NAME}.avd`);
    fs.mkdirSync(avdDir, { recursive: true });
    this.clearLocks(avdDir);

    // Resolución de pantalla: con aceleración por hardware, 720x1280@320 da una imagen nítida y un texto sin borrosidad;
    // con emulación puramente por software baja a 540x960 para priorizar la tasa de fotogramas (el área es solo el 56 %, y la diferencia a simple vista es mucho menor que la de fluidez).
    const screen = lcd || doctor.lcdFor({ accelOk: this.profile ? this.profile.accelOk : accel !== 'off' });

    const choice = this.imageChoice();
    const tag = choice.tag;
    const api = choice.api;
    const tagDisplay = choice.compat ? 'Google Play (compatible con ARM)' : 'AOSP';

    fs.writeFileSync(
      path.join(home, `${AVD_NAME}.ini`),
      `avd.ini.encoding=UTF-8\npath=${avdDir.replace(/\\/g, '/')}\ntarget=android-${api}\n`,
    );

    const cfgPath = path.join(avdDir, 'config.ini');
    const wantImg = choice.dir
      ? `${choice.dir.replace(/\\/g, '/')}/`
      : `system-images/android-${api}/${tag}/${choice.abi}/`;
    this.wipePending = false;
    if (fs.existsSync(cfgPath)) {
      const prev = fs.readFileSync(cfgPath, 'utf8');
      const prevTag = /tag\.id=(.+)$/m.exec(prev);
      const prevImg = /image\.sysdir\.1=(.+)$/m.exec(prev);
      // Se compara la «identidad de la imagen» y no la ruta absoluta: la misma imagen en otra unidad/carpeta no cuenta como imagen distinta,
      // porque si no, con solo cambiar la carpeta del entorno se borrarían todas las aplicaciones instaladas (véase el comentario de doctor.imageIdentity).
      const prevId = prevImg ? doctor.imageIdentity(prevImg[1].trim()) : '';
      const wantId = doctor.imageIdentity(wantImg);
      if ((prevTag && prevTag[1].trim() !== tag) || (prevId && prevId !== wantId)) {
        // El userdata antiguo es incompatible con la imagen nueva (bucle de arranque de APEX), hay que reconstruirlo
        this.wipePending = true;
      }
    }

    // Si cambia la huella de la configuración → la instantánea quickboot antigua fallará seguro al cargarse o producirá pantalla negra, y se invalida de forma proactiva.
    // Ojo: aquí solo se invalida la **instantánea**, y de ningún modo se puede aprovechar para hacer -wipe-data — los datos de usuario son las aplicaciones instaladas y las partidas guardadas.
    const key = `${doctor.snapshotKey({
      dataMB, emulatorVersion: this._emuVersion || '', api, tag,
    }, choice.dir)}|${screen.w}x${screen.h}@${screen.dpi}`;
    const keyFile = path.join(avdDir, 'snapshot.key');
    let prevKey = '';
    try { prevKey = fs.readFileSync(keyFile, 'utf8').trim(); } catch (_) { /* primera vez */ }
    const snapshotStale = !!(prevKey && prevKey !== key);
    if (this.wipePending || snapshotStale || wipe) {
      // El borrado puede ser bloqueado por el sistema/antivirus (la carpeta de instantáneas suele tener varios GB).
      // Si falla, se renombra para que el emulator deje de cargarla; nunca se interrumpe el inicio por un fallo de limpieza.
      const snapDir = path.join(avdDir, 'snapshots');
      try {
        fs.rmSync(snapDir, { recursive: true, force: true });
      } catch (_) {
        try { fs.renameSync(snapDir, `${snapDir}.stale-${Date.now()}`); } catch (__) { /* ignore */ }
      }
    }
    // Solo cuando «cambió la imagen» (cambio de tag / sysdir) hace falta -wipe-data: el userdata antiguo no es compatible con el APEX de la imagen nueva,
    // y si no se reconstruye se queda siempre en el bucle de arranque. Cambiar la capacidad / la resolución / el backend de renderizado no cuenta.
    fs.writeFileSync(keyFile, key, 'utf8');

    // hw.cpu.arch debe ser el propio ABI (x86_64 no puede recortarse a x86)
    const cpuArch = choice.abi === 'arm64-v8a' ? 'arm64'
      : choice.abi === 'armeabi-v7a' ? 'arm' : choice.abi;

    const cfg = [
      `AvdId=${AVD_NAME}`,
      'avd.ini.displayname=ApkStart',
      'avd.ini.encoding=UTF-8',
      `abi.type=${choice.abi}`,
      `hw.cpu.arch=${cpuArch}`,
      `hw.cpu.ncore=${cores}`,
      `hw.ramSize=${memoryMB}`,
      `vm.heapSize=${heapMB}`,
      `image.sysdir.1=${wantImg}`,
      `tag.id=${tag}`,
      `tag.display=${tagDisplay}`,
      // La versión antigua fijaba 16G, lo que generaba archivos gigantes con discos pequeños o cuotas y ralentizaba el primer arranque
      `disk.dataPartition.size=${dataMB}M`,
      'hw.gpu.enabled=yes',
      `hw.gpu.mode=${gpu}`,
      'hw.keyboard=yes',
      'hw.lcd.width=' + screen.w,
      'hw.lcd.height=' + screen.h,
      'hw.lcd.density=' + screen.dpi,
      'hw.mainKeys=no',
      'ShowDeviceFrame=no',
      `PlayStore.enabled=${choice.compat}`,
      // La instantánea la controla por completo la línea de comandos -snapshot apkstart: se usa un nombre propio para no cargar por error
      // el default_boot que dejó la versión antigua (era el estado de memoria de la imagen API30, y cargarlo conduce seguro a un bucle de arranque).
      'hw.sdCard=no',
      'hw.audioInput=none',
      'hw.camera.back=none',
      'hw.camera.front=none',
      'hw.gps=no',
      // Los sensores de orientación/aceleración deben estar desactivados: si se activan, Android gira automáticamente según el sensor y convierte
      // el contenido vertical en horizontal (toda la imagen tumbada 90°, texto en vertical, bordes negros alrededor). El cambio de disposición ahora depende solo de
      // wm density (cambiar smallestWidth); no hace falta ni se permite que intervengan los sensores.
      'hw.sensors.orientation=no',
    ].join('\n') + '\n';
    fs.writeFileSync(cfgPath, cfg);

    // La partición /data debe ser primero «realmente utilizable»; si no, todo lo demás es esperar en vano (véase el comentario de ensureDataPartition)
    const data = this.ensureDataPartition(avdDir, dataMB);

    return {
      home, avdDir, ini: path.join(home, `${AVD_NAME}.ini`), image: choice,
      wipePending: this.wipePending, screen, data,
    };
  }

  /**
   * Garantiza que la partición userdata sea un ext4 **realmente utilizable** — es la base de «abrir una aplicación y llegar al escritorio en 30 segundos».
   *
   * Por qué hay que hacerlo uno mismo (las tres razones salieron de pruebas reales):
   *  1. El userdata.img del paquete de la imagen del sistema es un marcador de 1 MB lleno de ceros, y el formateo real lo hace avdmanager llamando al
   *     mke2fs del SDK. ApkStart escribe directamente config.ini y lanza el emulator, saltándose ese paso → /data todo ceros →
   *     el kernel dice "Invalid ext4 superblock on /dev/block/vdc" → el guest cae en un bucle de reinicios de recovery →
   *     adbd nunca se conecta → el probe de la capa superior se queda en pending hasta agotar los 240 s. Síntoma original: abrir una aplicación requería esperar varios minutos.
   *  2. El e2fsck/resize2fs que trae el emulator es la versión cygwin de e2fsprogs 1.42.12, que **no reconoce la característica
   *     encrypt**; con ese bit puesto sale directamente con exit 8 y se niega a trabajar, así que «ampliar el sistema de archivos» debe ir antes de reponer ese bit.
   *  3. El sistema de archivos debe ser ≥ el tamaño de la partición: si solo se le dan 64 MB, la extracción de APEX + dexopt lo llenan al instante,
   *     después todos los setxattr devuelven ENOSPC → las etiquetas de SELinux no se pueden escribir → netd/media/tombstoned
   *     terminan juntos con exit 1 → el arranque se queda en la animación de inicio y adb se queda offline para siempre.
   */
  ensureDataPartition(avdDir, dataMB = 4096) {
    const emulatorExe = this.locate().emulatorExe;
    if (!emulatorExe || !fs.existsSync(emulatorExe)) return { ok: false, reason: 'no-emulator' };
    try { fs.mkdirSync(avdDir, { recursive: true }); } catch (_) { /* ignore */ }
    const emuDir = path.dirname(emulatorExe);
    const img = path.join(avdDir, 'userdata-qemu.img');
    const wantBytes = Math.max(1024, Math.round(dataMB || 4096)) * 1024 * 1024;
    let size = 0;
    try { size = fs.statSync(img).size; } catch (_) { /* no existe */ }

    if (size > 0 && userdata.hasExt4Superblock(img)) {
      // Solo cuando el archivo es lo bastante grande + el sistema de archivos ha crecido de verdad hasta ese tamaño, se considera «sin necesidad de tocar nada».
      // Mirar solo el tamaño del archivo pasaría por alto un fallo real: qemu-img amplió el archivo pero resize2fs falló,
      // y entonces el archivo es de 6 GB y Android solo tiene 64 MB — lo que el usuario ve es «al instalar un juego dice que no hay espacio».
      const fsBytes = userdata.fsBytes(img);
      const fsOk = fsBytes >= Math.min(size, wantBytes) * 0.95;
      if (size >= wantBytes && fsOk) return { ok: true, created: false, size, fsBytes };
      // La configuración de capacidad aumentó (o el sistema de archivos no creció lo suficiente): se amplía en el sitio, sin reconstruir y conservando las aplicaciones instaladas
      try {
        userdata.clearEncryptFlag(img);
        if (size < wantBytes) this._qemuImg('resize', img, wantBytes);
        this._resize2fs(img);
        userdata.setEncryptFlag(img);
        const grown = userdata.fsBytes(img);
        this.log(`Ampliación de userdata: archivo ${size} → ${wantBytes}, sistema de archivos ${fsBytes} → ${grown}`);
        return { ok: true, created: false, grown: true, size: wantBytes, fsBytes: grown };
      } catch (e) {
        this.log(`Error al ampliar userdata (se sigue usando la partición actual): ${e.message}`);
        // La partición antigua sigue siendo utilizable, pero hay que informar con sinceridad a quien llama de que «esta vez no se amplió»; no se puede hacer que la página de ajustes muestre éxito
        return { ok: false, created: false, size, fsBytes, error: e.message };
      }
    }

    // Primera vez / marcador lleno de ceros que dejó una versión antigua / imagen dañada: se fabrica una completamente nueva
    try {
      fs.rmSync(img, { force: true });
      fs.rmSync(`${img}.qcow2`, { force: true });
      // Primero sin el bit encrypt (el e2fsck/resize2fs antiguo solo trabaja así)
      fs.writeFileSync(img, userdata.buildEmptyExt4({ sizeMB: 64, encrypt: false }));
      this._qemuImg('resize', img, wantBytes);
      this._resize2fs(img);
      userdata.setEncryptFlag(img);
      this.log(`userdata reconstruido: ${(wantBytes / 1024 / 1024 / 1024).toFixed(1)}GB ext4 (bloques de 4K, compatible con FBE)`);
      return { ok: true, created: true, size: wantBytes };
    } catch (e) {
      // Al mejor esfuerzo: aunque falle la ampliación, hay que reponer el bit encrypt para que FBE pueda inicializarse (la partición quedará algo pequeña)
      try { userdata.setEncryptFlag(img); } catch (_) { /* ignore */ }
      this.log(`Error al reconstruir userdata: ${e.message}`);
      return { ok: false, created: true, error: e.message };
    }
  }

  /** El qemu-img.exe que trae el emulator: amplía el archivo de imagen en bruto hasta el tamaño objetivo (disperso, instantáneo)
   *  Ojo con el orden de los parámetros: `qemu-img <comando> -f raw <archivo> <tamaño>`.
   *  Si se pone -f antes del comando, lo toma como parámetro global y da directamente unrecognized option. */
  _qemuImg(op, ...rest) {
    const exe = path.join(path.dirname(this.locate().emulatorExe), 'qemu-img.exe');
    const r = spawnSync(exe, [op, '-f', 'raw', ...rest], {
      cwd: path.dirname(exe), windowsHide: true, encoding: 'utf8',
    });
    if (r.status !== 0) throw new Error(`qemu-img ${op} falló: ${(r.stderr || '').trim() || r.status}`);
  }

  /** El resize2fs.exe que trae el emulator (versión cygwin; debe ejecutarse desde el directorio bin64 para encontrar las DLL) */
  _resize2fs(img) {
    const bin = path.join(path.dirname(this.locate().emulatorExe), 'bin64');
    const exe = path.join(bin, 'resize2fs.exe');
    if (!fs.existsSync(exe)) throw new Error('Falta resize2fs.exe');
    const r = spawnSync(exe, [img], {
      cwd: bin, windowsHide: true, encoding: 'utf8', timeout: 180000,
    });
    if (r.status !== 0) throw new Error(`resize2fs falló: ${(r.stderr || '').trim() || r.status}`);
  }

  /** El emulator depende de estas variables de entorno para localizar el SDK / AVD; las rutas con caracteres chinos se convierten siempre en rutas cortas 8.3 */
  env(root, plan = {}) {
    const safeRoot = doctor.shortPath(root);
    // El directorio del AVD debe coincidir con provisioner.paths().avdHome: con un entorno integrado de solo lectura (junto al EXE,
    // resources/runtime), root/avd no existe ni es escribible, y el AVD tiene que ir a la carpeta de datos del usuario.
    const avdHome = doctor.shortPath(this.provisioner.paths().avdHome);
    const adbPort = String(plan.adbPort || process.env.ANDROID_ADB_SERVER_PORT || '5044');
    return {
      ...process.env,
      ANDROID_SDK_ROOT: safeRoot,
      ANDROID_HOME: safeRoot,
      ANDROID_AVD_HOME: avdHome,
      ANDROID_EMULATOR_HOME: avdHome,
      ANDROID_ADB_SERVER_PORT: adbPort,
      ANDROID_EMULATOR_USE_SYSTEM_LIBS: '',
      ...(plan.accel === 'off' ? { ANDROID_I_WANT_MY_TCG: 'yes' } : {}),
    };
  }

  buildArgs({
    headless = true, accel = 'auto', port = 5554,
    gpu = 'software', memoryMB = 2048, cores = 2,
    snapshot = true, wipe = false, lcd = null,
  } = {}) {
    const args = [
      '-avd', AVD_NAME,
      '-port', String(port),
      // Audio: activado por defecto (para que los avisos y el sonido de vídeo de las aplicaciones Android se oigan).
      // Solo cuando el usuario lo desactiva explícitamente en Ajustes se pasa -no-audio para ahorrar un poco de CPU.
      ...(this.settings?.engine?.audio === false ? ['-no-audio'] : []),
      '-no-boot-anim',
      '-no-metrics',
      // Desactiva el informe de fallos: en cuanto existe un informe de fallo anterior, el emulator muestra un cuadro modal de «consentimiento para subir»,
      // el hilo principal queda bloqueado y nunca arranca (en el registro aparece como Showing crashdialog to get consent).
      '-crash-report-mode', 'disabled',
      '-gpu', gpu,
      '-memory', String(memoryMB),
      '-cores', String(cores),
    ];
    // Red: el emulador AOSP usa por defecto el NAT en modo usuario de QEMU (-netdev user); el lado Android obtiene una
    // dirección virtual 10.0.2.x, y la salida reutiliza directamente la tarjeta de red física del anfitrión mediante NAT.
    // Este modo [no] crea en Windows ninguna tarjeta de red virtual / conmutador virtual
    // (eso solo ocurre con -netdev tap o con puente, que nunca activamos).
    // Así, las aplicaciones Android usan «un dispositivo detrás del NAT del anfitrión», la pila de red del anfitrión no se toca para nada,
    // no hay que instalar controladores ni aparece un adaptador de red adicional.
    // Se declara explícitamente sin límite de velocidad: el valor por defecto ya es full, pero con algunas combinaciones de -gpu / -net se arrastra
    // la configuración conservadora del emulador, y las aplicaciones de vídeo (Hongguo, Douyin) notan claramente un retraso en la primera pantalla.
    args.push('-netdelay', 'none', '-netspeed', 'full');
    // DNS: Android usa por defecto 10.0.2.3 (que reenvía al DNS del anfitrión). Cuando el anfitrión usa VPN / red de empresa / ciertos operadores,
    // una sola resolución puede tardar cientos de milisegundos, y se manifiesta como «la página da vueltas mucho antes de empezar a cargar». Se da un DNS público
    // de China como primera opción, y si falla el sistema sigue recurriendo al de respaldo. El usuario puede desactivarlo en Ajustes (caso de dominios de red interna).
    if (this.settings?.engine?.fastDns !== false) {
      args.push('-dns-server', '223.5.5.5,119.29.29.29');
    }
    if (lcd) args.push('-skin', `${lcd.w}x${lcd.h}`);
    if (headless) {
      args.push('-no-window');
    } else {
      // Ojo: **ya no se puede pasar -no-skin**. Sobrescribiría el -skin de arriba y haría que el tamaño del panel volviera
      // al valor antiguo de config.ini — el síntoma es «en Ajustes cambié a horizontal y en realidad sigue vertical»,
      // y «la imagen solo ocupa una franja arriba a la izquierda». El tamaño del panel debe decidirlo -skin.
      // El marco del dispositivo de todos modos no se dibuja (ShowDeviceFrame=no + el grupo de parámetros style de abajo).
      // Ojo: no se puede usar -qt-hide-window. Haría que el emulador **no cree** esa ventana Qt en absoluto,
      // y el agente de ventanas justamente usa SetParent para incrustar esa ventana en la ventana de la aplicación y mostrar la imagen —
      // con él, el probe nunca encuentra la ventana y el usuario ve una ventana de aplicación completamente negra.
      // La ocultación de la ventana la hace la supresión residente del agente de ventanas (véase QuietSweep en win/agent.ps1).
    }
    // Solo se pasa -snapshot cuando la instantánea realmente existe: con un AVD nuevo (o cuando la instantánea se acaba de invalidar), si se pasara,
    // qemu se quedaría esperando un estado de memoria inexistente, con el proceso vivo pero sin arrancar nunca —
    // la capa superior solo vería «tiempo de arranque agotado», cambiaría de parámetros y reintentaría, y entonces el bloqueo del AVD lo detendría hasta convertirlo en
    // "Running multiple emulators with the same AVD"。
    // El parámetro de instantánea decide si «el próximo arranque tarda 8 segundos o 90», y este es el segundo punto fatal:
    // la implementación antigua pasaba «-no-snapshot si no hay instantánea», pero -no-snapshot desactiva también el **guardado al salir**,
    // de modo que tras el primer arranque en frío nunca se llegaba a generar instantánea y cada vez que el usuario abría la app era un arranque completo.
    // Lo correcto es -no-snapshot-load: esta vez no se carga (para no esperar una instantánea inexistente),
    // pero al salir se escribe igualmente el estado de memoria como apkstart, y la próxima vez se restaura directamente.
    // La instantánea ocupa un ram.bin de unos 2~3 GB (los usuarios con poco disco pueden desactivarla; solo afecta a la velocidad de arranque)
    const wantSnapshot = this.settings?.engine?.keepSnapshot !== false;
    if (wipe) {
      // Al restablecer los datos no se puede cargar la instantánea antigua (los datos ya no encajan), pero **hay que permitir guardar una nueva**:
      // reparar la red depende de la cadena «tras el restablecimiento el primer arranque tiene red → se guarda enseguida la instantánea → la próxima vez se restaura»,
      // y la forma antigua empujaba aquí -no-snapshot, que desactivaba también el guardado, y la instantánea nunca llegaba a guardarse.
      args.push('-no-snapshot-load');
    } else if (!wantSnapshot) {
      args.push('-no-snapshot');
    } else if (snapshot !== false) {
      args.push('-snapshot', SNAPSHOT_NAME);
      // La autorreparación de red exige este arranque en frío: la instantánea puede haberse guardado cuando «no había red», y al restaurarla sigue sin haberla.
      if (!this.hasSnapshot() || this._coldBoot) args.push('-no-snapshot-load');
    } else {
      args.push('-no-snapshot');
    }
    if (wipe) args.push('-wipe-data');
    if (accel === 'off') args.push('-accel', 'off');
    return args;
  }

  /** Lanza un solo proceso (no espera al arranque; la espera del arranque está en el bucle probe de start()) */
  spawnOnce(plan, { headless, onLog, logFile }) {
    const loc = this.locate();
    const env = this.env(loc.root, plan);
    const args = this.buildArgs({
      headless, accel: plan.accel, port: plan.port, gpu: plan.gpu,
      memoryMB: plan.memoryMB, cores: plan.cores,
      snapshot: plan.snapshot, wipe: plan.wipe, lcd: plan.lcd,
    });
    this._logWrite(logFile, `\n--- ${new Date().toISOString()} ${plan.label} ---\n${loc.emulatorExe} ${args.join(' ')}\n`);

    const proc = spawn(loc.emulatorExe, args, {
      cwd: path.dirname(loc.emulatorExe),
      env,
      windowsHide: true,
      // detached: hace que el emulador sea independiente del grupo de procesos de ApkStart.
      // Al salir, Electron cierra el objeto job que él mismo creó y mata de paso a los procesos hijo —
      // y el síntoma era «cerrar ApkStart y volver a abrirlo implica otro arranque en frío de más de 20 segundos». Al independizarlo, el emulador se conserva,
      // y en el siguiente inicio se toma el control directamente (véase Runtime.adoptExisting), con lo que abrir una aplicación es instantáneo.
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.proc = proc;
    try { proc.unref(); } catch (_) { /* ignore */ }

    const pipe = (stream) => {
      stream.setEncoding('utf8');
      let buf = '';
      stream.on('data', (chunk) => {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const l of lines) {
          if (!l.trim()) continue;
          this.log(l.trim());
          this._logWrite(logFile, `${l.trim()}\n`);
        }
      });
    };
    pipe(proc.stdout);
    pipe(proc.stderr);
    proc.on('exit', (code) => {
      this.lastExitCode = code;
      const meaning = describeExitCode(code);
      this.log(`emulator exit ${code}${meaning ? ` (${meaning})` : ''}`);
      this._logWrite(logFile, `emulator exit ${code}${meaning ? ` (${meaning})` : ''}\n`);
      this.proc = null;
      onLog(`El entorno ha terminado (code=${code}${meaning ? `, ${meaning}` : ''})`);
    });
    proc.on('error', (e) => {
      this.log(`spawn error: ${e.message}`);
      this._logWrite(logFile, `spawn error: ${e.message}\n`);
      this.proc = null;
    });

    // qemu es un proceso independiente (detached); se espera a que arranque de verdad y entonces se baja su prioridad.
    // Si no se baja, 2~4 hilos de vCPU competirían por la CPU con el escritorio de Windows con prioridad Normal,
    // y lo que el usuario nota más a simple vista es «en cuanto abro ApkStart el ratón va a saltos y todo el equipo se vuelve lento».
    const perf = this.settings?.engine?.priorityMode === 'performance';
    setTimeout(() => {
      this.setPriority(perf ? 'normal' : 'below').catch(() => {});
    }, 3500).unref?.();
    return { proc, args };
  }

  /** Escribe el registro del emulador: con rotación por tamaño, para evitar llenar el disco con el uso prolongado */
  _logWrite(file, text) {
    const limit = Math.max(2048, Number(this.settings?.engine?.logLimitKB || 2048) * 4);
    require('./logfile').append(file, text, limit);
  }

  /** Situación real de la imagen /data actual (para mostrar en la página de ajustes; se puede consultar sin iniciar Android) */
  dataInfo() {
    const dir = path.join(this.provisioner.paths().avdHome, `${AVD_NAME}.avd`);
    const img = path.join(dir, 'userdata-qemu.img');
    let bytes = 0;
    try { bytes = fs.statSync(img).size; } catch (_) { /* todavía no se ha creado */ }
    return {
      avdDir: dir,
      imageBytes: bytes,
      imageGB: bytes ? Number((bytes / 1073741824).toFixed(1)) : 0,
      configuredGB: Number(this.settings?.engine?.dataPartitionGB || 0),
    };
  }

  /**
   * Amplía de inmediato la partición /data al tamaño indicado (hay que asegurarse de que el emulador esté detenido; si no, la imagen está en uso).
   * Sigue la ruta de ampliación en el sitio de ensureDataPartition: qemu-img resize + resize2fs,
   * sin reconstruir y sin perder las aplicaciones instaladas ni las partidas guardadas.
   */
  resizeDataPartition(dataMB) {
    const dir = path.join(this.provisioner.paths().avdHome, `${AVD_NAME}.avd`);
    return this.ensureDataPartition(dir, dataMB);
  }

  /**
   * Ajusta la prioridad de los procesos qemu/emulator de este equipo (solo los que llevan el nombre de este AVD en la línea de comandos).
   * level: idle (contenedor en espera) | below (hay una aplicación en primer plano) | normal (prioridad al rendimiento).
   */
  setPriority(level = 'below') {
    if (process.platform !== 'win32') return Promise.resolve(0);
    const script = path.join(__dirname, 'win', 'priority.ps1');
    if (!fs.existsSync(script)) return Promise.resolve(0);
    return new Promise((resolve) => {
      execFile('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', script, '-Avd', AVD_NAME, '-Level', level,
      ], { windowsHide: true, timeout: 15000 }, (_err, out) => {
        const m = /CHANGED=(\d+)/.exec(String(out || ''));
        resolve(m ? Number(m[1]) : 0);
      });
    });
  }

  /** Mata a la fuerza el intento actual (incluido el árbol de procesos hijo de qemu) */
  async killAttempt() {
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      try { proc.kill(); } catch (_) { /* ignore */ }
      if (process.platform === 'win32' && proc.pid) {
        try { spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch (_) { /* ignore */ }
      }
    }
    await sleep(800);
    // El identificador proc suele haber desaparecido ya (emulator.exe sale tras arrancar y qemu es un proceso independiente detached),
    // y si no se hace además una limpieza por nombre de proceso, la siguiente ronda quedaría bloqueada por el bloqueo del AVD y terminaría en FATAL.
    await this.killOrphanProcesses().catch(() => {});
  }

  /**
   * Reconstruye el adb server en el puerto dedicado.
   *
   * Este es el principal culpable de «abrir una aplicación tarda dos minutos»; la implementación histórica solo hacía kill-server y volvía:
   * en el instante de arrancar, el emulator intenta conectarse al adb daemon del puerto ANDROID_ADB_SERVER_PORT,
   * y si no puede **ya no vuelve a registrar este dispositivo** — en adb devices o no aparece emulator-5554,
   * o se queda para siempre en offline (en el registro es esa frase "Unable to connect to adb daemon on port: 5044").
   * Así, el probe de la capa superior no consigue nunca sys.boot_completed, espera 3 minutos en vano hasta agotar el tiempo y reintenta,
   * cada reintento es un arranque en frío completo, y además la instantánea no se puede guardar porque «el dispositivo no está en línea», lo que forma un bucle sin salida.
   *
   * Por eso hay que hacer primero kill (limpiar el registro de dispositivos antiguos) y luego start, y esperar a que el puerto esté realmente escuchando antes de volver.
   */
  /** Para que la capa superior reinicie una vez el server cuando el transporte adb se atasca (offline / unauthorized) */
  async resetAdbServer() {
    const port = Number(process.env.ANDROID_ADB_SERVER_PORT) || this.adbPort || 5044;
    return this._resetAdbServer(port);
  }

  async _resetAdbServer(adbPort) {
    let adb = 'adb';
    try { adb = this.provisioner.adbVersionPath() || 'adb'; } catch (_) { /* se usa el del PATH */ }
    const env = { ...process.env, ANDROID_ADB_SERVER_PORT: String(adbPort) };
    const run = (args, timeout) => new Promise((resolve) => {
      try {
        execFile(adb, args, { timeout, windowsHide: true, env }, () => resolve());
      } catch (_) { resolve(); }
    });
    await run(['kill-server'], 6000);
    await run(['start-server'], 12000);
    // adb start-server en algunas máquinas vuelve muy rápido de forma síncrona, pero el puerto aún no está realmente en listen,
    // aquí se espera hasta poder conectar (como máximo ~3 segundos; normalmente unas decenas de milisegundos).
    const net = require('net');
    for (let i = 0; i < 25; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const alive = await new Promise((resolve) => {
        const sock = net.connect({ host: '127.0.0.1', port: Number(adbPort) });
        let done = false;
        const fin = (v) => { if (done) return; done = true; try { sock.destroy(); } catch (_) { /* ignore */ } resolve(v); };
        sock.setTimeout(150, () => fin(false));
        sock.once('connect', () => fin(true));
        sock.once('error', () => fin(false));
      });
      if (alive) return true;
      // eslint-disable-next-line no-await-in-loop
      await sleep(120);
    }
    return false;
  }

  /**
   * Espera el caso de «salir enseguida tras el spawn».
   * Cuando hay un error de parámetros o falta una DLL, el emulator suele salir en menos de 1 segundo; si el proceso sigue vivo se vuelve al instante,
   * sin necesidad de esperar en vano un tiempo fijo de 2,5 segundos — al restaurar una instantánea, ese tiempo basta para que el arranque haga la mitad del trabajo.
   */
  _waitSpawnSettled(ms = 900) {
    const proc = this.proc;
    if (!proc) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const onExit = () => fin(true);
      const fin = (exited) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { proc.removeListener('exit', onExit); } catch (_) { /* ignore */ }
        resolve(exited);
      };
      const timer = setTimeout(() => fin(false), ms);
      proc.once('exit', onExit);
    });
  }

  /**
   * Hace que «el próximo inicio» sea obligatoriamente un arranque en frío (sin cargar la instantánea de inicio rápido).
   *
   * La instantánea guarda también el estado de la tarjeta de red: si se guardó cuando «no había red», cada restauración posterior
   * seguirá sin red. En la autorreparación de red, hacer primero un arranque en frío permite esquivar esa instantánea defectuosa.
   */
  forceColdBootOnNextStart() { this._coldBoot = true; }

  /**
   * Hace que «el próximo inicio» lleve -wipe-data (solo lo usa «Reparar red» cuando fallan varios intentos).
   * «Borrar el archivo de imagen de userdata» no equivale al `-wipe-data` del emulator, y hay que usar este último.
   */
  forceWipeOnNextStart() { this._forceWipe = true; }

  /**
   * Comprueba si dentro de la máquina virtual hay realmente conexión a Internet.
   *
   * Por qué hace falta este paso: la configuración Wi-Fi de la máquina virtual Android se guarda en /data, y cuando se corrompe (el síntoma típico es
   * que en `cmd wifi list-networks` el mismo AndroidWifi aparece dos veces y los id de red chocan),
   * wlan0 se queda para siempre en NO-CARRIER sin obtener IP. Entonces, «las páginas que necesitan conexión» dentro de las aplicaciones son una pantalla
   * negra — el «Hongguo se queda en negro tras pulsar aceptar» que veían los usuarios salió justo así, y no tiene nada que ver con la GPU ni el renderizado.
   *
   * @param {string} [adbPath] Ejecutable de adb indicado explícitamente (Runtime tiene una resolución más autorizada)
   * @returns {Promise<{ok:boolean, reason:string, gateway?:string, ip?:string}>}
   */
  async checkNetwork(adbPath = '', { waitMs = 0, interval = 3000 } = {}) {
    const fs = require('fs');
    const path = require('path');
    let adb = adbPath || '';
    if (!adb) {
      try { adb = this.provisioner.adbVersionPath() || ''; } catch (_) { adb = ''; }
    }
    if (!adb) {
      // adbVersionPath() solo consulta el «archivo de versión», que en muchas formas de instalación está vacío;
      // es más seguro buscar directamente el platform-tools integrado según la carpeta raíz del entorno.
      try { adb = path.join(this.locate().root, 'platform-tools', 'adb.exe'); } catch (_) { adb = ''; }
    }
    if (!adb || !fs.existsSync(adb)) adb = 'adb';
    const port = Number(process.env.ANDROID_ADB_SERVER_PORT) || this.adbPort || 5044;
    const env = { ...process.env, ANDROID_ADB_SERVER_PORT: String(port) };
    const sh = (cmd, timeout = 8000) => new Promise((resolve) => {
      try {
        execFile(adb, ['-s', this.serial, 'shell', cmd], { timeout, windowsHide: true, env }, (e, out) => {
          resolve(e ? '' : String(out || ''));
        });
      } catch (_) { resolve(''); }
    });
    // La tabla de rutas múltiples de Android hace que la tabla principal de `ip route` parezca vacía (la ruta por defecto está en la tabla de cada interfaz),
    // y el uid del shell no está en el grupo de red de las aplicaciones, de modo que `ping` suele dar falsos "Network is unreachable",
    // aunque el Wi-Fi en realidad esté conectado y las aplicaciones naveguen con normalidad. Por eso aquí solo se acepta «si se ha obtenido una dirección IPv4»,
    // y además se contrasta con el estado de conexión de `cmd wifi status`, sin usar ping para decidir.
    const addr = await sh('ip -o addr');
    const ips = [];
    const re = /inet ((?:\d{1,3}\.){3}\d{1,3})\//g;
    let m = re.exec(addr);
    while (m) {
      const ip = m[1];
      if (!/^127\./.test(ip)) ips.push(ip);
      m = re.exec(addr);
    }
    const wifi = await sh('cmd wifi status');
    const connected = /Wifi is connected/i.test(wifi);
    if (!ips.length) {
      // La asociación Wi-Fi + DHCP suele completarse decenas de segundos después de sys.boot_completed.
      // Si quien llama dio waitMs se sigue esperando; no hay que concluir en este instante que «no hay red».
      if (waitMs > 0) {
        const t0 = Date.now();
        while (Date.now() - t0 < waitMs) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise((r) => setTimeout(r, interval));
          // eslint-disable-next-line no-await-in-loop
          const again = await this.checkNetwork(adbPath, { waitMs: 0 });
          if (again.ok) return again;
        }
      }
      return { ok: false, reason: connected ? 'no-ip-address' : 'wifi-not-connected', addrs: ips };
    }
    const ip = ips[0];
    const gw = /^10\.0\.2\./.test(ip) ? '10.0.2.2' : ip.replace(/\.\d+$/, '.1');
    return { ok: true, reason: '', gateway: gw, ip, wifiConnected: connected };
  }

  /**
   * Inicio + reintento automático.
   * @param {Function} probe Devolución de llamada asíncrona que devuelve 'ok' | 'pending' | 'fatal'
   */
  async start({ headless = false, onLog = () => {}, probe = null, maxAttempts = 4 } = {}) {
    if (this.proc && !this.proc.killed) {
      return { ok: true, reused: true, serial: this.serial, port: this.port };
    }

    const loc = this.locate();
    if (!loc.emulatorExe) throw new Error('El motor del entorno no está instalado; primero complétalo en la página «Entorno de ejecución»');
    const choice = this.imageChoice();
    if (choice.compat ? !this.provisioner.playImageInfo().ok : !this.provisioner.systemImageInfo().ok) {
      throw new Error('La imagen del sistema no está lista; primero descarga la imagen de Android en la página «Entorno de ejecución»');
    }

    const s = this.settings;
    // Antes de arrancar se mira el disco: el emulador escribe en el AVD (partición de datos + instantánea, varios GB),
    // y solo el espacio libre del disco donde está decide si puede arrancar; la carpeta del entorno solo escribe registros y requiere mucho menos.
    // Antes se tomaba el mínimo de ambos, y el resultado era que «la carpeta de datos ya se movió a la unidad D y en C solo quedan 400 MB»
    // se juzgaba erróneamente como disco insuficiente — mover de unidad equivalía a no haberla movido.
    const avdHome = this.provisioner.paths().avdHome;
    const avdFreeMB = doctor.freeDiskMB(avdHome);
    const diskMB = doctor.freeDiskMB(loc.root);
    const needMB = 2500;
    if (avdFreeMB && avdFreeMB < needMB) {
      const msg = `Espacio en disco insuficiente: en la unidad de la carpeta de datos de Android (${avdHome}) quedan solo ${(avdFreeMB / 1024).toFixed(1)} GB, `
        + `el entorno necesita al menos ${(needMB / 1024).toFixed(1)} GB libres. En «Ajustes → Integración con el sistema → Carpeta de datos de Android» `
        + 'cámbiala a una unidad con espacio suficiente (por ejemplo D:) o libera espacio en el disco. Tus aplicaciones y partidas guardadas no se borrarán automáticamente.';
      this.log(msg);
      onLog(msg);
      return { ok: false, error: msg, needsSpace: true, attempts: [] };
    }
    if (diskMB && diskMB < 300) {
      const msg = `En la unidad de la carpeta del entorno (${loc.root}) quedan solo ${(diskMB / 1024).toFixed(1)} GB, `
        + 'ni siquiera caben los registros y archivos temporales. Libera espacio o cambia también la «Carpeta de datos del entorno» a otra unidad.';
      this.log(msg);
      onLog(msg);
      return { ok: false, error: msg, needsSpace: true, attempts: [] };
    }
    const adbPort = await doctor.freeAdbPort(Number(process.env.ANDROID_ADB_SERVER_PORT) || 5044);
    // Hace que todas las llamadas a adb de este proceso y el emulator usen el mismo puerto de server
    process.env.ANDROID_ADB_SERVER_PORT = String(adbPort);
    this.adbPort = adbPort;

    // Estas cuatro cosas no dependen entre sí y se hacen en paralelo: antes era en serie «comprobar aceleración → versión → sondear puerto → limpiar el adb server»,
    // con 3~5 segundos de espera en vano antes del arranque en frío, justo el rato en que el usuario mira el cuadro de carga tras abrir la aplicación.
    // El adb server de la ejecución anterior puede seguir con registros de dispositivos antiguos (que dejarían offline al emulador nuevo),
    // así que hay que seguir limpiando el server, aunque no hace falta esperarlo por separado.
    const [accelInfo, verInfo, startPort] = await Promise.all([
      this.provisioner.emulatorAccel(),
      this.provisioner.emulatorVersion(),
      doctor.freePortPair(5554),
      this._resetAdbServer(adbPort),
    ]);
    const emuVersion = verInfo.version || '';
    this._emuVersion = emuVersion;

    // Comparte la misma entrada con la página de ajustes / el informe de diagnóstico, para garantizar que lo que «se muestra» es lo que «se ejecuta de verdad»
    const profile = doctor.autoProfile({
      settings: s, accel: accelInfo, emulatorVersion: emuVersion, diskMB,
      port: startPort, adbPort,
    });
    this.profile = profile;
    const variants = doctor.planVariants(profile).slice(0, maxAttempts);

    // Recuerda el backend de GPU que «se cae nada más lanzarse» y la próxima vez lo deja para el final.
    // En la práctica: en una AMD Radeon 780M, `-gpu host` supera la comprobación de hardware del propio emulator,
    // pero a los diez y pico segundos de arrancar la VM el proceso termina directamente con exit 1 (en el registro solo se ve "AEHD is operational"),
    // y cada vez hay que esperar en vano más de 20 segundos antes de retroceder a swangle. La key incluye la versión del emulator,
    // de modo que al actualizar el entorno se le da otra oportunidad automáticamente.
    const badGpuKey = this.settings.engine.badGpu || '';
    const [badVer, badGpu] = badGpuKey.includes('|') ? badGpuKey.split('|') : ['', ''];
    if (badGpu && badVer === emuVersion) {
      const rank = (v) => (v.gpu === badGpu ? 1 : 0);
      variants.sort((a, b) => rank(a) - rank(b));
      if (variants[0] && variants[0].gpu === badGpu && variants.length > 1) {
        onLog(`La última vez, el motor de renderizado ${badGpu} falló nada más iniciar; esta vez se prueba primero con ${variants[1].gpu}`);
      }
    }

    const logFile = path.join(store.DATA_DIR, 'logs', 'emulator.log');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    this._logWrite(logFile, `\n\n=== ${new Date().toISOString()} START ${doctor.describeProfile(profile)} ===\n`);

    // Las especificaciones de pantalla se mantienen iguales durante todo el arranque; si no, cada reintento cambiaría de resolución y vaciaría las instantáneas sin parar.
    // La resolución viene del profile de doctor (la «calidad de imagen» se puede cambiar en Ajustes), y con auto se elige según el estado de la aceleración.
    const screen = (profile && profile.lcd) || doctor.lcdFor({ accelOk: accelInfo.ok });
    this.attempts = [];
    this.lastDiagnosis = null;
    let lastError = '';

    // Antes del arranque en frío se limpian los huérfanos: cuando el qemu de la ejecución anterior sigue reteniendo el bloqueo del AVD,
    // todos los intentos terminan al instante con FATAL "Running multiple emulators with the same AVD".
    // eslint-disable-next-line no-await-in-loop
    await this.killOrphanProcesses({ onLog }).catch(() => {});

    for (let i = 0; i < variants.length; i += 1) {
      const base = variants[i];
      // La ocupación de puertos también provoca fallos, así que en cada reintento se vuelve a sondear
      // eslint-disable-next-line no-await-in-loop
      const port = i === 0 ? startPort : await doctor.freePortPair(startPort + (i * 2));
      const plan = { ...base, port, adbPort, lcd: screen };
      this.port = port;
      // En cada ronda se reinicia el código de salida: el 0xC0000005 de la ronda anterior no debe arrastrarse al diagnóstico de la siguiente
      this.lastExitCode = null;
      // El registro también se divide por rondas: el registro en memoria se acumula entre rondas, y si la línea de fallo de la ronda 1 se queda al final,
      // la ronda 2 (por ejemplo un conflicto de puertos tras cambiar de backend) se diagnosticaría erróneamente como el mismo fallo.
      const logStart = this._log.length;
      onLog(`Iniciando el entorno (intento ${i + 1}/${variants.length} · ${plan.label})…`);

      // eslint-disable-next-line no-await-in-loop
      const avd = this.ensureAvd({
        ...plan,
        // _forceWipe también debe participar en «borrar la instantánea antigua»: tras restablecer los datos la instantánea antigua falla seguro al cargarse
        // (en la práctica da Failed to load snapshot y retrocede al arranque en frío), y hay que limpiarla primero y reconstruirla después.
        wipe: plan.wipe || !!this.wipePending || !!this._forceWipe,
      });
      // Punto de enganche: la capa superior (main) lo usa para activar la supresión de ventanas negras **antes** de lanzar el emulador.
      // La ventana de consola aparece a las pocas decenas de milisegundos del spawn, y un escaneo posterior de refuerzo hace parpadear sin remedio,
      // así que aquí hay que activarla primero y lanzar el proceso después.
      if (this.onBeforeSpawn) {
        // eslint-disable-next-line no-await-in-loop
        try { await this.onBeforeSpawn(); } catch (_) { /* ignore */ }
      }
      // eslint-disable-next-line no-await-in-loop
      const forceWipe = !!this._forceWipe;
      this._forceWipe = false;
      // _coldBoot solo vale para este spawn, para evitar que todos los arranques posteriores degeneren en arranques en frío largos
      this.spawnOnce({ ...plan, wipe: plan.wipe || avd.wipePending || forceWipe }, { headless, onLog, logFile });
      this._coldBoot = false;

      // Un error de parámetros / una DLL ausente hace que salga al instante
      // eslint-disable-next-line no-await-in-loop
      const dead = await this._waitSpawnSettled(2200);
      if (dead || !this.proc) {
        const d = doctor.diagnose(this._attemptLines(logStart, 60));
        this.attempts.push({ plan: plan.label, diagnosis: d.code, exitCode: this.lastExitCode });
        this.lastDiagnosis = d;
        lastError = `${d.title}: ${d.hint}`;
        // Disco lleno no es un problema que se arregle «cambiando de parámetros»: seguir reintentando solo falla una y otra vez,
        // y además históricamente el último juego de parámetros llevaba wipe, que borraba también los datos del usuario. Se termina directamente y se informa con sinceridad del error.
        if (d.code === 'DISK_FULL') {
          onLog('Espacio en disco insuficiente; se detienen los reintentos (no se tocan tus aplicaciones ni partidas guardadas).');
          this._persistFailure({ profile, why: 'disk-full' });
          return { ok: false, error: lastError, needsSpace: true, attempts: this.attempts, exitCode: this.lastExitCode };
        }
        // Las conclusiones sobre aceleración/imagen pueden ser datos antiguos de la caché; se invalidan para que se vuelvan a detectar en el próximo inicio
        if (['ACCEL', 'GPU_INIT', 'GPU_MODE', 'IMAGE', 'DLL', 'ACCESS_VIOLATION'].includes(d.code)) {
          try { this.provisioner.invalidateEnvCache(); } catch (_) { /* ignore */ }
        }
        onLog(`${d.title}; se reintenta automáticamente con otros parámetros…`);
        this._noteGpuFailure(plan);
        continue;
      }

      if (!probe) {
        return { ok: true, serial: this.serial, port, accel: accelInfo, logFile, profile, attempts: this.attempts };
      }

      const started = Date.now();
      const timeout = plan.bootTimeoutMs || 240000;
      let ok = false;
      let fatal = false;
      let sawBooting = false;
      // La restauración de una instantánea suele arrancar en pocos segundos; un intervalo fijo de 3 segundos significa esperar de media 1,5 segundos de más hasta «descubrir»
      // que ya está listo. Aquí se empieza en 200 ms y se va ampliando poco a poco hasta 1,2 segundos: al principio del arranque se detecta al instante,
      // y en un arranque largo no se gasta CPU en sondear.
      let interval = 200;
      let lastNotice = 0;
      // eslint-disable-next-line no-await-in-loop
      while (Date.now() - started < timeout) {
        if (!this.proc) { fatal = true; break; }
        let state = 'pending';
        try {
          // eslint-disable-next-line no-await-in-loop
          state = await probe({ serial: this.serial, port, adbPort });
        } catch (_) { state = 'pending'; }
        if (state === 'ok') { ok = true; break; }
        if (state === 'fatal') { fatal = true; break; }
        // Mientras adb pueda ejecutar shell, es que el kernel ya está arrancando, y los mensajes normales de Vulkan/EGL del registro no cuentan como fallo
        if (state === 'booting') sawBooting = true;
        // Si a los 45 segundos sigue sin haber ninguna conexión y el registro muestra un error fatal explícito → se cambia de plan antes de tiempo, sin esperar 4 minutos en vano
        if (!sawBooting && Date.now() - started > 45000) {
          const d = doctor.diagnose(this._attemptLines(logStart, 80));
          if (['GPU_INIT', 'ACCEL', 'GPU_MODE', 'IMAGE', 'DLL', 'MEMORY', 'ACCESS_VIOLATION'].includes(d.code)) {
            this.lastDiagnosis = d;
            try { this.provisioner.invalidateEnvCache(); } catch (_) { /* ignore */ }
            fatal = true;
            break;
          }
        }
        // Una línea de progreso cada 15 segundos: antes se decidía con «módulo» y, con intervalos adaptativos, salían dos o tres líneas repetidas seguidas de
        if (Date.now() - lastNotice > 15000) {
          lastNotice = Date.now();
          onLog(`Arrancando… ${Math.round((Date.now() - started) / 1000)}s`);
        }
        // eslint-disable-next-line no-await-in-loop
        await sleep(interval);
        interval = Math.min(1200, Math.round(interval * 1.6));
      }

      if (ok) {
        const bootMs = Date.now() - started;
        // Esta vez sí arrancó: se borra el registro del fallo anterior, para que en el futuro el «diagnóstico» no desentierre cuentas viejas
        this._clearFailure();
        // Hay que guardar siempre la instantánea quickboot: el proceso del emulador termina junto con la salida de ApkStart (el objeto job de Electron
        // mata también a los procesos hijo), y que exista o no una instantánea en el próximo inicio decide directamente si son 25 segundos o 7.
        // Al terminar de instalar una aplicación nueva, el installer invalida la instantánea, para evitar que «la aplicación desaparezca tras reiniciar».
        this.snapshotWorthSaving = true;
        onLog(`Entorno listo (${Math.round(bootMs / 1000)}s, ${plan.label})`);
        // Arrancar no significa que se pueda usar: de paso se comprueba la red. Si la máquina virtual no tiene red, las páginas que la necesitan se quedan en negro,
        // y el usuario solo dirá «esta aplicación se queda en negro», sin poder asociarlo con la red. Aquí se consulta de forma proactiva y se explica con claridad.
        let network = null;
        try { network = await this.checkNetwork(); } catch (_) { /* un fallo de la comprobación no cuenta como fallo de inicio */ }
        if (network && !network.ok) {
          onLog('⚠ La máquina virtual Android no tiene red ahora mismo: las aplicaciones que necesitan conexión (como Hongguo o las de series cortas) se quedarán en negro al abrirlas. '
            + 'Puedes repararlo con «Ajustes → Reparar red», que restablece los datos de Android (la lista de aplicaciones se conserva y se reinstalan al abrirlas).');
        }
        return {
          ok: true, serial: this.serial, port, accel: accelInfo, logFile,
          profile, attempts: this.attempts, bootMs, quickBoot: true, network,
        };
      }

      const attemptLines = this._attemptLines(logStart, 80);
      const d = fatal ? (this.lastDiagnosis || doctor.diagnose(attemptLines)) : doctor.diagnose(attemptLines);
      this.attempts.push({ plan: plan.label, diagnosis: d.code, timeout: !fatal, exitCode: this.lastExitCode });
      this.lastDiagnosis = d;
      lastError = fatal ? `${d.title}: ${d.hint}` : 'Tiempo de arranque agotado (puede que el primer arranque sea lento o que la aceleración por hardware no esté activa)';
      onLog(`${lastError}; se reintenta automáticamente con otros parámetros…`);
      this._noteGpuFailure(plan);
      // eslint-disable-next-line no-await-in-loop
      await this.killAttempt();
    }

    const d = this.lastDiagnosis || doctor.diagnose(this.recentLog(120));
    const report = doctor.writeReport({
      dataDir: store.DATA_DIR, profile, logLines: this.recentLog(300),
      extra: {
        attempts: this.attempts,
        diagnosis: d,
        image: choice,
        exitCode: this.lastExitCode,
        exitMeaning: describeExitCode(this.lastExitCode),
      },
    });
    const err = new Error(
      `El entorno no pudo iniciarse tras varios intentos (${d.title}).\n${d.hint}\n\n`
      + `Intentos: ${this.attempts.map((a) => `${a.plan} → ${a.diagnosis}`).join('; ')}\n`
      + `Informe de diagnóstico: ${report.file}`,
    );
    err.diagnosis = d;
    err.report = report.file;
    err.attempts = this.attempts;
    this._persistFailure({ profile, why: 'boot-failed', report: report.file });
    throw err;
  }

  running() { return !!(this.proc && !this.proc.killed); }

  /**
   * Guarda la instantánea quickboot (el próximo arranque restaura directamente el estado de memoria, como el inicio rápido de WSA/Yingyongbao).
   *
   * El momento es importante: la implementación anterior la guardaba 6 segundos después de arrancar, justo cuando competía con el usuario que abría la aplicación por la E/S de disco
   * (la instantánea escribe de 1 a 3 GB), y la sensación era incluso de más lentitud. Ahora se guarda «cuando está inactivo», y Runtime lo dispara
   * al cerrar la última ventana de aplicación; si antes de apagar aún no dio tiempo a guardarla, también se completa una vez.
   */
  async saveSnapshotNow(adbPath, { timeout = 45000 } = {}) {
    if (!adbPath) return false;
    const ok = await this._saveViaAdb(adbPath, { timeout });
    // El comando save del emulator puede responder OK a mitad de la escritura en disco, y aquí se vuelve a confirmar por la integridad del archivo,
    // y solo cuenta cuando snapshot.pb se ha escrito de verdad en disco (si no, la próxima carga fallará y se esperarán unos segundos en vano).
    if (!ok) return false;
    return this.hasSnapshot();
  }

  /**
   * Programa un «guardado de la instantánea cuando esté inactivo».
   * Se programa una sola vez; si al llegar la hora el contenedor aún tiene aplicaciones en primer plano, se aplaza hasta que esté realmente inactivo.
   */
  scheduleSnapshotSave(adbPath, { delay = 20000, isIdle = () => true } = {}) {
    if (!adbPath) return;
    if (this._snapTimer) clearTimeout(this._snapTimer);
    const arm = (ms) => {
      this._snapTimer = setTimeout(async () => {
        this._snapTimer = null;
        if (!this.running()) return;
        if (!isIdle()) { arm(15000); return; }
        // Si el espacio libre en disco no basta para escribir la instantánea (tamaño de la memoria + 1 GB de margen) se omite: forzarla solo llenaría el disco,
        // y haría fallar directamente el siguiente arranque. La instantánea solo afecta a la velocidad de inicio; no escribirla no afecta a los datos.
        const freeMB = require('./doctor').freeDiskMB(store.DATA_DIR);
        const needMB = Math.round(Number(this.profile?.memoryMB || 3072) * 1.15) + 1024;
        if (freeMB && freeMB < needMB) {
          this.log(`Se omite el guardado de la instantánea: espacio libre en disco ${(freeMB / 1024).toFixed(1)}GB < necesarios ${(needMB / 1024).toFixed(1)}GB`);
          return;
        }
        await this.saveSnapshotNow(adbPath).catch(() => false);
        this._snapSaved = true;
      }, ms);
      if (this._snapTimer.unref) this._snapTimer.unref();
    };
    arm(delay);
  }

  cancelSnapshotSave() {
    if (this._snapTimer) clearTimeout(this._snapTimer);
    this._snapTimer = null;
  }

  /** Parada ordenada: en máquinas lentas primero guarda la instantánea quickboot, luego apaga por la consola y por último mata el árbol de procesos */
  async stop({ adbPath } = {}) {
    if (!this.proc) {
      // Una instancia tomada no tiene identificador proc, pero en el puerto sí hay una máquina en marcha, y no se puede volver directamente con true y marcharse
      if (!(await this._anyEmulatorPortAlive())) return true;
    }
    this.cancelSnapshotSave();
    const serial = this.serial;
    if (adbPath && this.snapshotWorthSaving !== false) {
      // Se guarda una vez más antes de apagar: cuando la ruta de inactividad no llegó a guardar (por ejemplo, el usuario sale nada más terminar de instalar una aplicación),
      // el siguiente arranque aún puede restaurar desde la instantánea en lugar de volver a hacer un arranque en frío.
      // Escribir 3 GB de memoria a disco tarda de varios a más de veinte segundos; hay que dar tiempo de sobra, para que no se mate la instantánea a medio escribir.
      await this._saveViaAdb(adbPath, { timeout: 60000 });
    }
    if (adbPath) {
      await new Promise((resolve) => {
        execFile(adbPath, ['-s', serial, 'emu', 'kill'],
          { timeout: 10000, windowsHide: true }, () => resolve());
      });
    }
    // Se espera a que termine por sí mismo el proceso de «escritura en disco → salida». Antes se esperaban 6 segundos fijos y se mataba a la fuerza,
    // cortando justo la escritura de la instantánea y dejando una cáscara vacía con ram.img pero sin snapshot.pb.
    //
    // Ojo: no se puede esperar a this.proc: emulator.exe es solo un lanzador y sale solo tras hacer spawn de qemu,
    // y tomar su exit como «apagado completado» entraría al instante en la rama de muerte forzada. Aquí se toma como referencia el puerto de la consola.
    for (let i = 0; i < 100 && (await this._consoleAlive()); i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(300);
    }
    await this.killAttempt();
    return true;
  }

  /**
   * Anota el backend de GPU que «se cae nada más lanzarse» y la próxima vez lo deja para el final.
   * Solo vale en modo auto: cuando el usuario indica explícitamente un backend se respeta su elección y no se cambia a escondidas.
   */
  _noteGpuFailure(plan) {
    try {
      const gpu = plan && plan.gpu;
      if (!gpu) return;
      // El renderizado por software es la opción de último recurso: ya es la más lenta/estable, y no hay una alternativa peor a la que retroceder
      if (/software|swiftshader|swangle/.test(gpu)) return;
      if ((this.settings.engine.gpuMode || 'auto') !== 'auto') return;
      store.saveSettings({ engine: { badGpu: `${this._emuVersion || ''}|${gpu}` } });
    } catch (_) { /* ignore */ }
  }

  /** Si en el puerto de consola de esta instancia (5554) sigue habiendo alguna máquina en marcha — para juzgar «si se ha cerrado del todo» */
  _consoleAlive() {
    const net = require('net');
    const port = this.port || 5554;
    return new Promise((resolve) => {
      const sock = net.connect({ host: '127.0.0.1', port });
      let done = false;
      const fin = (v) => { if (done) return; done = true; try { sock.destroy(); } catch (_) { /* ignore */ } resolve(v); };
      sock.setTimeout(200, () => fin(false));
      sock.once('connect', () => fin(true));
      sock.once('error', () => fin(false));
    });
  }

  /** Dispara con adb un guardado de la instantánea (si falla devuelve false y quien llama decide si reintentar) */
  _saveViaAdb(adbPath, { timeout = 45000 } = {}) {
    return new Promise((resolve) => {
      execFile(adbPath, ['-s', this.serial, 'emu', 'avd', 'snapshot', 'save', SNAPSHOT_NAME],
        { timeout, windowsHide: true }, (err) => resolve(!err));
    });
  }

  recentLog(n = 40) { return this._log.slice(-n).map((x) => x.line); }

  /**
   * Toma solo las líneas de registro producidas por «este intento de arranque».
   * El registro en memoria se acumula entre rondas (el informe de diagnóstico necesita ver todos los intentos), pero la conclusión del diagnóstico solo debe mirar la ronda actual:
   * si no, el `emulator exit 3221225477` de la ronda 1 haría que cualquier fallo de la ronda 2 se juzgara como el mismo fallo.
   * Cuando esta ronda no tiene ninguna línea de registro (el proceso ni siquiera arrancó), se vuelve a la cola completa, para dar al menos una conclusión.
   */
  _attemptLines(from, max = 80) {
    const lines = this._log.slice(Math.max(0, from || 0)).map((x) => x.line);
    return lines.length ? lines.slice(-max) : this.recentLog(max);
  }

  /**
   * Lee las últimas n líneas del final del archivo emulator.log (se usa cuando el búfer en memoria está vacío).
   * Cuando el usuario reinicia ApkStart y luego exporta el informe de diagnóstico, el this._log en memoria ya está vacío,
   * y por eso el informe de la versión antigua solo tenía un UNKNOWN — la causa real del fallo estaba toda en el archivo de registro.
   */
  tailLogFile(n = 300) {
    try {
      const file = path.join(store.DATA_DIR, 'logs', 'emulator.log');
      const size = fs.statSync(file).size;
      const take = Math.min(size, 2 * 1024 * 1024);
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(take);
        fs.readSync(fd, buf, 0, take, size - take);
        const lines = buf.toString('utf8').split(/\r?\n/);
        // Si se lee desde el principio la primera línea puede estar truncada; se descarta
        if (take < size) lines.shift();
        return lines.slice(-n);
      } finally { fs.closeSync(fd); }
    } catch (_) { return []; }
  }
}

module.exports = { EmulatorEngine, AVD_NAME, SNAPSHOT_NAME };
