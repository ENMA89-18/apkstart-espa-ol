'use strict';
/**
 * Motor del entorno: la máquina virtual QEMU + Android-x86 que trae ApkStart
 *
 * Principios de diseño:
 *  - Totalmente autosuficiente por defecto (builtin): adb / QEMU / imagen del sistema los gestiona el propio ApkStart, sin depender de ningún emulador de terceros
 *  - Todas las operaciones sobre Android pasan por adb, por lo que el motor es sustituible
 *  - La máquina virtual se inicia bajo demanda y se libera sola al quedar inactiva; una vez iniciada se queda residente y se reutiliza, de modo que instalar/abrir aplicaciones casi no tiene espera
 */
const { spawn, execFile } = require('child_process');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { AdbClient } = require('./adb');
const store = require('./store');
const { Provisioner } = require('./provision');
const { EmulatorEngine } = require('./emulator');
const doctor = require('./doctor');
const container = require('./container');

const LOG_DIR = path.join(store.DATA_DIR, 'logs');
const MONITOR_PORT = 5556;
const EMU_PORT = 5554;
const EMU_SERIAL = `emulator-${EMU_PORT}`;

/** ¿Hay alguien escuchando en el puerto TCP? (sirve para juzgar si el emulador que dejó la vez anterior sigue ahí) */
function portAlive(port, timeout = 150) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const fin = (v) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (_) { /* ignore */ }
      resolve(v);
    };
    sock.setTimeout(timeout, () => fin(false));
    sock.once('connect', () => fin(true));
    sock.once('error', () => fin(false));
  });
}

const ATTACH_ENDPOINTS = [
  { name: 'Windows Subsystem for Android', serial: '127.0.0.1:58526' },
  { name: 'LDPlayer', serial: '127.0.0.1:5555' },
  { name: 'MuMu Player', serial: '127.0.0.1:7555' },
  { name: 'Nox', serial: '127.0.0.1:62001' },
  { name: 'MEmu', serial: '127.0.0.1:21503' },
];

class Runtime {
  constructor(appRoot) {
    this.appRoot = appRoot;
    this.provisioner = new Provisioner(appRoot);
    this.emulator = new EmulatorEngine(appRoot);
    this.vmProc = null;
    this.vmStarting = false;
    this.installing = false;
    this.lastActivity = Date.now();
    this._watchdog = null;
    this._freeformReady = false;
    this._client = null;
    this._bootLog = [];
    this._activeApps = new Set();  // sesión de contenedor: ventanas de aplicación abiertas actualmente
    this.emuSerial = EMU_SERIAL;   // el puerto se elige de forma dinámica, y el serial cambia con él
    store.ensureDirs();
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
  }

  get settings() { return store.getSettings(); }

  /** ¿Está en ejecución el motor emulator? */
  get emuRunning() { return this.emulator.running(); }

  // ---------------- Base ----------------

  adbPath() {
    const s = this.settings;
    const p = this.provisioner.paths();
    if (s.adbPath && fs.existsSync(s.adbPath)) return s.adbPath;
    if (fs.existsSync(p.adbExe)) return p.adbExe;
    const local = path.join(this.appRoot, 'tools', 'platform-tools', 'adb.exe');
    if (fs.existsSync(local)) return local;
    return AdbClient.resolveAdb('', this.appRoot);
  }

  client(serial) {
    const useSerial = serial
      || (this.settings.engine.mode === 'attach' ? this.settings.device : this.emuSerial);
    const adbPath = this.adbPath();
    if (!this._client || this._client.serial !== useSerial || this._client.adbPath !== adbPath) {
      // Al cambiar de puerto / de adb no se debe dejar en segundo plano el adb shell residente anterior ocupando la conexión
      if (this._client && this._client.disposeInput) this._client.disposeInput();
      this._client = new AdbClient({ adbPath, serial: useSerial });
    }
    return this._client;
  }

  touch() { this.lastActivity = Date.now(); }

  log(line) {
    this._bootLog.push({ t: Date.now(), line });
    if (this._bootLog.length > 300) this._bootLog.shift();
  }

  // ---------------- Estado ----------------

  async status() {
    const env = await this.provisioner.checkEnv();
    const s = this.settings;
    const client = this.client();
    const result = {
      mode: s.engine.mode,
      installed: !!s.runtime.installed,
      env,
      engineKind: env.engine,
      emulatorOk: env.emulator.ok,
      emulatorVersion: env.emulator.version,
      sysimgOk: env.sysimg.ok,
      sysimgNote: env.sysimg.note,
      accel: env.accel,
      vmRunning: this.emulator.running() || !!(this.vmProc && !this.vmProc.killed),
      vmStarting: this.vmStarting,
      installing: this.installing,
      adbOk: env.adb.ok,
      adbVersion: env.adb.version,
      qemuOk: env.qemu.ok,
      qemuVersion: env.qemu.version,
      deviceOnline: false,
      android: '',
      sdk: 0,
      freeform: false,
      ready: false,
      needsSetup: null,
      error: '',
      serial: this.emuSerial,
      autoProfile: this.emulator.profile ? doctor.describeProfile(this.emulator.profile) : '',
      diagnosis: this.emulator.lastDiagnosis || null,
      attempts: this.emulator.attempts || [],
      // «Por qué no arrancó la última vez»: si no hay nada en memoria se recurre al registro guardado en disco, y la página de ajustes/el diagnóstico pueden mostrar la causa real
      lastFailure: (this.emulator.lastFailure ? this.emulator.lastFailure() : null),
    };

    if (!env.adb.ok) {
      result.needsSetup = 'adb';
      result.error = 'Falta adb: pulsa «Completar todo» para descargarlo automáticamente';
      return result;
    }

    try {
      result.deviceOnline = await client.isOnline();
      if (result.deviceOnline) {
        const [android, sdk, ff] = await Promise.all([
          client.androidVersion().catch(() => ''),
          client.sdkInt().catch(() => 0),
          client.shell('settings get global enable_freeform_support').catch(() => '0'),
        ]);
        result.android = android;
        result.sdk = sdk;
        result.freeform = String(ff).trim() === '1' || this._freeformReady;
      }
    } catch (e) {
      result.error = e.message;
    }

    if (result.deviceOnline) result.ready = true;
    else if (!env.emulator.ok) result.needsSetup = 'emulator';
    else if (!env.sysimg.ok) result.needsSetup = 'sysimg';
    // Ya no se trata «no hay aceleración por hardware» como un paso bloqueante: doctor vuelve automáticamente a la emulación por software
    // y, si el arranque falla, reintenta con combinaciones de GPU/aceleración/memoria en orden.
    else result.needsSetup = 'boot';

    result.phase = result.deviceOnline
      ? 'ready'
      : this.installing
        ? 'installing'
        : result.vmRunning
          ? 'booting'
          : 'idle';

    return result;
  }

  /** Modo avanzado: detecta un entorno existente en este equipo (en una ruta no predeterminada) */
  async probe() {
    const adbPath = this.adbPath();
    const one = (ep) => new Promise((resolve) => {
      const c = new AdbClient({ adbPath, serial: ep.serial });
      const timer = setTimeout(() => resolve(null), 4000);
      c.isOnline().then((online) => {
        clearTimeout(timer);
        if (!online && ep.serial.includes(':')) return c.connect().then((ok) => (ok ? ep : null));
        return online ? ep : null;
      }).then(resolve).catch(() => { clearTimeout(timer); resolve(null); });
    });
    const found = await Promise.all(ATTACH_ENDPOINTS.map(one));
    return found.filter(Boolean);
  }

  // ---------------- Iniciar / detener la máquina virtual ----------------

  buildArgs({ install = false, headless = false } = {}) {
    const s = this.settings;
    const p = this.provisioner.paths();
    const hv = this._hv || { whpx: false };
    const disk = s.runtime.diskPath || p.disk;
    const iso = s.runtime.isoPath || p.iso;
    const accel = hv.whpx ? 'whpx' : 'tcg';

    const args = [
      '-name', 'ApkStart Runtime',
      '-machine', `q35,accel=${accel}`,
      '-cpu', hv.whpx ? 'host' : 'max',
      '-smp', String(Math.max(2, s.engine.cores || 4)),
      '-m', String(s.engine.memoryMB || 4096),
      '-rtc', 'base=localtime',
      '-netdev', 'user,id=net0,hostfwd=tcp:127.0.0.1:5555-:5555',
      '-device', 'virtio-net-pci,netdev=net0',
      '-vga', 'std',
      '-usb', '-device', 'usb-tablet',
      '-monitor', `tcp:127.0.0.1:${MONITOR_PORT},server,nowait`,
    ];

    if (headless || s.runtime.headless) args.push('-display', 'none');

    if (install) {
      args.push('-boot', 'order=d');
      args.push('-cdrom', iso);
    } else {
      args.push('-boot', 'order=c');
    }
    args.push('-drive', `file=${disk},if=virtio,format=qcow2,cache=writeback`);
    return args;
  }

  async boot({ install = false, onLog = () => {} } = {}) {
    const env = await this.provisioner.checkEnv();
    this._hv = env.hypervisor;

    // Preferido: el emulator oficial (trae modelo de dispositivo y traducción de GPU, y da la mejor experiencia)
    if (env.emulator.ok && env.sysimg.ok) {
      return this.bootEmulator({ env, onLog });
    }

    return this.bootQemu({ install, env, onLog });
  }

  /**
   * Inicia Android con el emulator oficial.
   * A diferencia de QEMU+ISO, aquí no existe el paso de "instalar el sistema": la propia imagen es el sistema y el primer inicio ya arranca.
   */
  async bootEmulator({ env, onLog = () => {} } = {}) {
    if (this.vmStarting) {
      const started = Date.now();
      while (this.vmStarting && Date.now() - started < 300000) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => setTimeout(r, 500));
      }
      const c = this.client();
      if (await c.isOnline()) {
        await this.prepare(c);
        return { ok: true, client: c, reused: true };
      }
    }

    const accel = env && env.accel ? env.accel : await this.provisioner.emulatorAccel();
    if (!accel.ok) {
      onLog('No se detectó aceleración por hardware: se usará emulación por software (el primer arranque será notablemente más lento; no hace falta configurar nada)');
    }

    this.vmStarting = true;
    try {
      // El probe se deja al bucle de arranque de EmulatorEngine: cuando el proceso termina o hay un registro fatal, este cambia de parámetros y reintenta
      // En cada ronda solo se envía un comando adb: antes eran tres arranques de proceso (get-state + getprop + pm path),
      // y al restaurar una instantánea una sola ronda ya suponía una diferencia de 300~500 ms, justo en la sensación de «abrir la aplicación».
      let probeStart = Date.now();
      let errStreak = 0;
      let lastHeal = 0;
      const probe = async ({ serial }) => {
        if (!this.emulator.running()) return 'fatal';
        if (!this._probeClient || this._probeClient.serial !== serial) {
          this._probeClient = new AdbClient({ adbPath: this.adbPath(), serial });
        }
        const c = this._probeClient;
        try {
          const out = String(await c.shell('getprop sys.boot_completed; pm path android', { timeout: 8000 }));
          const lines = out.split(/\r?\n/).map((l) => l.trim());
          const booted = lines[0] === '1' || /^1$/.test(lines[0] || '');
          const pmReady = lines.some((l) => /^package:/.test(l));
          errStreak = 0;
          if (booted && pmReady) return 'ok';
          return booted ? 'pending' : 'booting';
        } catch (_) {
          errStreak += 1;
          // El transporte adb a veces se atasca en offline / unauthorized (otro adb server se llevó el puerto,
          // o se interrumpió el handshake); entonces cada ronda de shell da error y el probe se queda en pending para siempre —
          // la capa superior solo ve «tiempo de arranque agotado» y espera 240 segundos en vano. Tras 6 rondas con error se reinicia el server una vez para autorrepararse.
          const now = Date.now();
          if (errStreak >= 6 && now - probeStart > 25000 && now - lastHeal > 30000) {
            lastHeal = now;
            onLog('Conexión adb anómala; se reinicia el servidor adb y se sigue esperando…');
            await this.emulator.resetAdbServer().catch(() => {});
            this._probeClient = null;
          }
          return 'pending';
        }
      };

      const st = await this.emulator.start({
        headless: this.settings.engine.headless !== false,
        onLog,
        probe,
      });
      // Cuando start() falla, «devuelve {ok:false}» en lugar de lanzar una excepción (disco insuficiente, fallo tras varios reintentos, etc.).
      // La implementación antigua no miraba este campo y devolvía hacia arriba ok:true — la capa superior creía que «ya estaba listo»,
      // luego adb soltaba un montón de device not found y el usuario veía «al abrir no pasa nada» en lugar de la causa real.
      if (!st || st.ok === false) {
        return {
          ok: false,
          error: (st && st.error) || 'El entorno Android no pudo iniciarse',
          needsSpace: !!(st && st.needsSpace),
          attempts: (st && st.attempts) || [],
          diagnosis: this.emulator.lastDiagnosis,
          exitCode: st && st.exitCode,
        };
      }
      this.lastActivity = Date.now();
      this.emuSerial = st.serial || this.emulator.serial;
      const client = this.client(this.emuSerial);
      await this.prepare(client);
      // La instantánea pasa a «guardarse cuando esté inactivo»: guardarla de inmediato escribe 1~3 GB y compite por la E/S de disco con la aplicación que el usuario acaba de abrir
      this._armSnapshotSave(20000);
      return { ok: true, client, engine: 'emulator', serial: this.emuSerial, profile: st.profile, network: st.network || null };
    } catch (e) {
      // Los reintentos automáticos/la conclusión del diagnóstico se lanzan tal cual a la interfaz, para no envolverlos en un «Error al iniciar» ambiguo
      return { ok: false, error: e.message, diagnosis: e.diagnosis, report: e.report, attempts: e.attempts };
    } finally {
      this.vmStarting = false;
    }
  }

  // ---------------- Precalentamiento (dejar el entorno residente, como WSA) ----------------

  /** Guarda la instantánea quickboot cuando está inactivo: solo escribe en disco cuando no hay ventanas de aplicación, para no competir por la E/S con el inicio de aplicaciones */
  _armSnapshotSave(delay = 20000) {
    if (!this.emulator.running()) return;
    this.emulator.scheduleSnapshotSave(this.adbPath(), {
      delay,
      isIdle: () => this._activeApps.size === 0,
    });
  }

  /** Para que lo llamen desde fuera el instalador y similares: tras instalar una aplicación vuelve a guardar una instantánea, de modo que el siguiente arranque siga siendo instantáneo */
  scheduleSnapshotSave(delay = 12000) { this._armSnapshotSave(delay); }

  /**
   * Precalentamiento: antes de que el usuario abra una aplicación, deja el entorno Android arrancado en segundo plano.
   * WSA / la versión para PC de Yingyongbao siguen la misma idea — el entorno permanece residente y al pulsar el icono solo queda un am start.
   *  - Totalmente silencioso: sin ventanas emergentes ni errores, y un fallo no afecta a la apertura normal de aplicaciones;
   *  - Idempotente: si está arrancando o ya está listo reutiliza la misma Promise y no lanza una segunda máquina;
   *  - Ahorro de recursos: al terminar el arranque baja qemu a la prioridad mínima y lo deja en espera.
   */
  prewarm({ onLog = () => {} } = {}) {
    if (this._prewarmPromise) return this._prewarmPromise;
    if (this._activeApps.size > 0) return Promise.resolve({ ok: true, skipped: 'busy' });
    // El modo avanzado reutiliza un entorno ajeno ya en marcha, y no debe además abrir uno propio por el usuario
    if (this.settings.engine.mode === 'attach') return Promise.resolve({ ok: false, skipped: 'attach' });
    const t0 = Date.now();
    const p = (async () => {
      try {
        const env = await this.provisioner.checkEnv();
        if (!(env.adb.ok && env.emulator.ok && env.sysimg.ok)) return { ok: false, skipped: 'not-ready' };
        const r = await this.ensure({ onLog: (m) => onLog(`Precalentamiento: ${m}`) });
        if (r && r.ok) {
          // Durante el precalentamiento el usuario puede haber abierto ya una aplicación: en ese caso no se la puede dejar con prioridad idle
          if (this._activeApps.size === 0) await this.emulator.setPriority('idle').catch(() => {});
          const ms = Date.now() - t0;
          this.log(`Precalentamiento completado (${Math.round(ms / 1000)}s)`);
          return { ok: true, bootMs: ms };
        }
        return { ok: false, error: r && r.error };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    })();
    this._prewarmPromise = p;
    const clear = () => { if (this._prewarmPromise === p) this._prewarmPromise = null; };
    p.then(clear, clear);
    return p;
  }

  async bootQemu({ install = false, env, onLog = () => {} } = {}) {
    if (!env.qemu.ok) throw new Error('QEMU no está instalado; completa primero el despliegue del entorno');
    if (install && !env.iso.ok) throw new Error('La imagen del sistema (ISO) no está lista');

    const p = this.provisioner.paths();
    const disk = this.settings.runtime.diskPath || p.disk;
    if (!install && !fs.existsSync(disk)) throw new Error('Aún no se ha instalado Android en el disco virtual');

    this.vmStarting = true;
    const args = this.buildArgs({ install });
    const logFile = path.join(LOG_DIR, install ? 'qemu-install.log' : 'qemu.log');
    const out = fs.openSync(logFile, 'a');
    fs.writeSync(out, `\n\n=== ${new Date().toISOString()} ${install ? 'INSTALL' : 'BOOT'} ===\n${env.qemu.path} ${args.join(' ')}\n`);

    onLog(`Iniciando el entorno (${env.hypervisor.whpx ? 'aceleración por hardware WHPX' : 'emulación por software pura'})…`);
    if (!env.hypervisor.whpx) onLog(env.hypervisor.note);

    const proc = spawn(env.qemu.path, args, {
      cwd: path.dirname(env.qemu.path),
      windowsHide: true,
      stdio: ['ignore', out, out],
    });
    this.vmProc = proc;
    this.installing = install;
    this.lastActivity = Date.now();

    proc.on('error', (e) => {
      this.log(`spawn error: ${e.message}`);
      onLog(`Error al iniciar: ${e.message}`);
      this.vmProc = null;
      this.vmStarting = false;
    });
    proc.on('exit', (code) => {
      this.log(`qemu exit ${code}`);
      onLog(`El entorno ha terminado (code=${code})`);
      this.vmProc = null;
      this.vmStarting = false;
      this.installing = false;
    });

    await new Promise((r) => setTimeout(r, 1500));
    this.vmStarting = false;
    if (!this.vmProc) throw new Error(`Error al iniciar QEMU; consulta el registro: ${logFile}`);

    // Modo de instalación: el ISO contiene un instalador de Linux, sin adb, y no se puede tratar como «esperar a adb»
    if (install) {
      onLog('El instalador se ha iniciado; completa la instalación en la ventana de la máquina virtual siguiendo la guía');
      return { ok: true, install: true, needsManualInstall: true };
    }

    const client = this.client('127.0.0.1:5555');
    const timeout = env.hypervisor.whpx ? 180000 : 900000;
    const linked = await this.waitAdb(client, timeout, onLog);
    if (!linked) {
      return {
        ok: false,
        error: 'La máquina virtual se ha iniciado, pero adb no pudo conectarse: activa «Opciones de desarrollador → ADB over network» dentro de la máquina virtual y vuelve a intentarlo',
      };
    }
    const ready = await this.waitAndroidReady(client, Math.max(60000, timeout / 2), onLog);
    if (!ready.ok) {
      return {
        ok: false,
        error: ready.stage === 'kernel'
          ? 'El kernel de Android no terminó de arrancar; revisa el registro del entorno (puede que la imagen esté dañada o que la aceleración no esté activa)'
          : 'Android ha arrancado pero los servicios del sistema no están listos (puede estar detenido en la pantalla de configuración inicial; completa el asistente en la ventana de la máquina virtual)',
      };
    }
    await this.prepare(client);
    return { ok: true, client };
  }

  /**
   * Espera a que Android esté realmente utilizable: adb en línea ≠ sistema utilizable.
   * Hay que esperar a sys.boot_completed=1 y a que el gestor de paquetes responda; si no, am start falla directamente.
   */
  async waitAndroidReady(client, timeoutMs, onLog = () => {}) {
    const start = Date.now();
    let bootCompleted = false;
    let lastNotice = 0;
    while (Date.now() - start < timeoutMs) {
      /* eslint-disable no-await-in-loop */
      const online = await client.isOnline();
      if (!online) {
        await client.connect().catch(() => false);
      } else {
        if (!bootCompleted) {
          const v = await client.shell('getprop sys.boot_completed').catch(() => '');
          if (String(v).trim() === '1') {
            bootCompleted = true;
            onLog(`El kernel de Android se ha iniciado; esperando a que los servicios del sistema estén listos… (${Math.round((Date.now() - start) / 1000)}s)`);
          }
        }
        if (bootCompleted) {
          const pm = await client.shell('pm path android').catch(() => '');
          if (/package:/.test(pm)) {
            onLog(`Android listo (${Math.round((Date.now() - start) / 1000)}s)`);
            return { ok: true, ms: Date.now() - start };
          }
        }
      }
      if (Date.now() - lastNotice > 15000) {
        lastNotice = Date.now();
        onLog(bootCompleted
          ? `Esperando a los servicios del sistema… ${Math.round((Date.now() - start) / 1000)}s`
          : `Arrancando Android… ${Math.round((Date.now() - start) / 1000)}s`);
      }
      /* eslint-enable no-await-in-loop */
      await new Promise((r) => setTimeout(r, 2000));
    }
    return { ok: false, stage: bootCompleted ? 'services' : 'kernel', ms: Date.now() - start };
  }

  async waitAdb(client, timeoutMs, onLog = () => {}) {
    const start = Date.now();
    let lastNotice = 0;
    const needConnect = String(client.serial || '').includes(':')
      && !/^emulator-/.test(client.serial);
    while (Date.now() - start < timeoutMs) {
      // emulator-5554 y similares los registra el propio emulator, y no hace falta adb connect
      if (needConnect) {
        // eslint-disable-next-line no-await-in-loop
        await client.connect().catch(() => false);
      }
      // eslint-disable-next-line no-await-in-loop
      if (await client.isOnline()) return true;
      if (Date.now() - lastNotice > 20000) {
        lastNotice = Date.now();
        onLog(`Esperando a que Android arranque… ${Math.round((Date.now() - start) / 1000)}s`);
      }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 2000));
    }
    return false;
  }

  async prepare(client) {
    if (!this._freeformReady) {
      try { this._freeformReady = await client.ensureFreeform(); } catch (_) { /* ignore */ }
    }
    this.startWatchdog();
  }

  /** Parada ordenada: emulator apaga por la consola, QEMU por el monitor */
  async stop({ graceful = true } = {}) {
    const adbPath = this.adbPath();
    if (this.emulator.running()) {
      await this.emulator.stop({ adbPath });
      return true;
    }
    // El emulador tomado (adoptExisting) no tiene identificador proc en este proceso, y la lógica antigua devolvía directamente
    // return false — con el resultado de que el perro guardián de inactividad nunca podía apagarlo y el contenedor ocupaba siempre CPU/memoria.
    // Esta ruta ahora apaga con la consola de adb y, si hace falta, remata matando por puerto.
    //
    // Ojo: emulator.exe es solo un lanzador y sale solo tras hacer spawn de qemu, por lo que la máquina «lanzada por nosotros»
    // también acaba muchas veces en esta rama. Antes de apagar hay que hacer un saveSnapshotNow adicional; si no, la instantánea nunca se guarda
    // y cada vez que el usuario abre es un arranque en frío completo (la diferencia de 25 segundos frente a 8 está justo en este paso).
    let online = false;
    try { online = await this.client().isOnline(); } catch (_) { /* ignore */ }
    if (online && this.emuSerial) {
      if (adbPath && this.emulator.snapshotWorthSaving !== false) {
        await this.emulator.saveSnapshotNow(adbPath, { timeout: 60000 }).catch(() => false);
      }
      await this.client().exec(['emu', 'kill'], { timeout: 8000 }).catch(() => {});
      for (let i = 0; i < 10; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => setTimeout(r, 400));
        // eslint-disable-next-line no-await-in-loop
        const still = await this.client().isOnline().catch(() => false);
        if (!still) break;
      }
      const still = await this.client().isOnline().catch(() => false);
      if (still) {
        const m = /:(\d+)$/.exec(this.emuSerial);
        const port = m ? Number(m[1]) - 1 : this.emulator.port;
        const pid = await this.pidOnPort(port);
        if (pid) {
          await new Promise((resolve) => {
            execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
          });
        }
      }
      this._activeApps.clear();
      return true;
    }
    if (!this.vmProc) return false;
    if (graceful) {
      try { await this.monitorCmd('system_powerdown'); } catch (_) { /* ignore */ }
      for (let i = 0; i < 16; i++) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => setTimeout(r, 500));
        if (!this.vmProc) return true;
      }
      try { await this.monitorCmd('quit'); } catch (_) { /* ignore */ }
      await new Promise((r) => setTimeout(r, 800));
    }
    if (this.vmProc) {
      try { this.vmProc.kill(); } catch (_) { /* ignore */ }
      this.vmProc = null;
    }
    return true;
  }

  // ---------------- QEMU monitor ----------------

  monitorCmd(cmd, { timeout = 4000 } = {}) {
    return new Promise((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: MONITOR_PORT });
      let buf = '';
      let sent = false;
      const done = (err, data) => {
        try { sock.destroy(); } catch (_) { /* ignore */ }
        if (err) reject(err); else resolve(data);
      };
      sock.setTimeout(timeout, () => done(new Error('Tiempo de espera agotado del monitor')));
      sock.on('error', (e) => {
        // Tras ejecutar comandos como quit, QEMU corta la conexión por sí mismo (ECONNRESET/EPIPE), lo cual es normal
        if (sent && /ECONNRESET|EPIPE/i.test(e.code || String(e))) done(null, buf);
        else done(e);
      });
      sock.on('data', (c) => {
        buf += c.toString();
        if (!sent && buf.includes('(qemu)')) {
          sent = true;
          sock.write(`${cmd}\n`);
          setTimeout(() => done(null, buf), 300);
        }
      });
      sock.on('connect', () => {
        if (!cmd) setTimeout(() => done(null, buf), 250);
      });
    });
  }

  async sendKey(keys, delay = 140) {
    for (const k of keys) {
      // eslint-disable-next-line no-await-in-loop
      await this.monitorCmd(`sendkey ${k}`);
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  // ---------------- Instalar el sistema en el disco virtual ----------------

  async startInstaller({ onLog = () => {} } = {}) {
    const env = await this.provisioner.checkEnv();
    if (!env.iso.ok) {
      throw new Error(env.iso.reason || 'Primero descarga o importa la imagen del sistema Android (ISO)');
    }
    if (!env.disk.ok) await this.provisioner.createDisk(this.settings.runtime.diskSizeGB || 24, () => {});
    this.installing = true;
    const r = await this.boot({ install: true, onLog });
    if (!r.ok) throw new Error(r.error || 'Error al iniciar el entorno de instalación');
    return r;
  }

  /** Tras terminar la instalación: cierra el instalador → escribe una marca → a partir de entonces arranca directamente desde el disco */
  async markInstalled() {
    if (this.installing) {
      try { await this.stop({ graceful: true }); } catch (_) { /* ignore */ }
    }
    store.saveSettings({ runtime: { installed: true } });
    this.installing = false;
    return true;
  }

  // ---------------- ensure ----------------

  /**
   * Toma el control del emulador que dejó la ejecución anterior.
   * Cada emulador tiene su propio puerto de consola (5554/5556/…) y el puerto de adb es +1.
   * Si el puerto conecta y system ya tiene boot_completed, se usa directamente como nuestro entorno,
   * de modo que «cerrar ApkStart y volver a abrir una aplicación» sea instantáneo, en lugar de arrancar otra máquina en frío.
   */
  /**
   * Encuentra todos los puertos de consola de emulador que siguen vivos.
   * No se puede «probar en orden desde 5554»: el puerto deriva hacia arriba con los arranques sucesivos (5554→5556→5558…),
   * y probar un rango fijo siempre deja alguno sin probar, y si se escapa se abre otra máquina nueva. Aquí se buscan directamente por nombre de proceso
   * todos los puertos TCP en los que escucha qemu, de forma que no se escapa ninguno.
   */
  async emulatorPorts() {
    const run = (cmd, args) => new Promise((resolve) => {
      const { execFile } = require('child_process');
      execFile(cmd, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
        resolve(err ? '' : String(out || ''));
      });
    });
    const ports = new Set();
    try {
      const tl = await run('tasklist', ['/FO', 'CSV', '/NH']);
      const pids = new Set();
      for (const line of tl.split('\n')) {
        const m = /^"([^"]+)","(\d+)"/.exec(line.trim());
        if (m && /qemu|emulator/i.test(m[1])) pids.add(m[2]);
      }
      if (!pids.size) return [];
      const ns = await run('netstat', ['-ano', '-p', 'TCP']);
      for (const line of ns.split('\n')) {
        const m = /:(\d+)\s+\S+\s+LISTENING\s+(\d+)/i.exec(line);
        if (m && pids.has(m[2])) ports.add(Number(m[1]));
      }
    } catch (_) { /* se vuelve al sondeo de puertos */ }

    if (ports.size) {
      // Tanto el puerto de consola (par) como el de adb (+1) están en escucha, y solo se conserva el puerto de consola
      const all = [...ports].sort((a, b) => a - b);
      const consoles = all.filter((p) => ports.has(p + 1));
      return consoles.length ? consoles : all;
    }
    // Respaldo: si no hay información del proceso qemu, se sondea directamente (si se rechaza la conexión vuelve al instante, con un coste muy bajo)
    const found = [];
    for (let port = 5554; port <= 5620; port += 2) {
      // eslint-disable-next-line no-await-in-loop
      if (await portAlive(port, 120)) found.push(port);
    }
    return found;
  }

  async adoptExisting({ onLog = () => {} } = {}) {
    const alive = await this.emulatorPorts();
    if (!alive.length) {
      onLog('No se encontró un entorno anterior; se prepara un arranque en frío');
      return null;
    }
    onLog(`Se encontraron ${alive.length} entornos residuales (puertos ${alive.join(', ')}); se intenta tomar el control`);

    // En el adb server puede quedar el registro offline del proceso anterior (ocurre cuando el emulador reinició adbd),
    // y hay que limpiarlo antes de conectar; si no, get-state devuelve siempre offline y se juzgaría erróneamente "no listo" y se mataría una máquina que estaba bien.
    await this.client().exec(['kill-server'], { withSerial: false, timeout: 8000 }).catch(() => {});

    for (const port of alive) {
      const serial = `127.0.0.1:${port + 1}`;
      const c = this.client(serial);
      let booted = '';
      for (let i = 0; i < 6 && booted !== '1'; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await c.connect().catch(() => false);
        // eslint-disable-next-line no-await-in-loop
        const state = (await c.exec(['get-state'], { timeout: 5000 }).then((r) => r.stdout).catch(() => '')).trim();
        if (state === 'device') {
          // eslint-disable-next-line no-await-in-loop
          booted = (await c.shell('getprop sys.boot_completed', { timeout: 6000 }).catch(() => '')).trim();
        }
        if (booted !== '1') await new Promise((r) => setTimeout(r, 700));
      }
      if (booted !== '1') {
        onLog(`Se encontró el entorno anterior (${serial}) pero no está listo; se cierra y se vuelve a arrancar`);
        // El directorio del AVD tiene un bloqueo: dejar esta máquina haría que la instancia nueva saliera directamente, con el síntoma de "no hay forma de arrancarlo".
        // Si ni siquiera adb puede conectar, solo queda localizar el proceso por el puerto de consola y matarlo a la fuerza.
        const pid = await this.pidOnPort(port);
        if (pid) {
          await new Promise((resolve) => {
            const { execFile } = require('child_process');
            execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
          });
        }
        await new Promise((r) => setTimeout(r, 1200));
        continue;
      }
      this.emuSerial = serial;
      this.emulator.port = port;
      store.saveSettings({ device: serial });
      onLog(`Se tomó el control del entorno en ejecución (${serial})`);
      // eslint-disable-next-line no-await-in-loop
      await this.prepare(c);
      return { ok: true, client: c, engine: 'emulator', reused: true };
    }
    return null;
  }

  /** Qué proceso está escuchando en un puerto TCP (para matar a la fuerza un emulador colgado) */
  async pidOnPort(port) {
    return new Promise((resolve) => {
      const { execFile } = require('child_process');
      execFile('netstat', ['-ano', '-p', 'TCP'], { windowsHide: true }, (err, stdout) => {
        if (err || !stdout) return resolve(0);
        const line = stdout.split('\n').find((l) => new RegExp(`:${port}\\s`).test(l) && /LISTENING/i.test(l));
        const m = line && /(\d+)\s*$/.exec(line.trim());
        return resolve(m ? Number(m[1]) : 0);
      });
    });
  }

  /**
   * Limpia los emuladores huérfanos que dejó la ejecución anterior y que no se tomaron.
   * Al cerrar ApkStart el emulator es detached y qemu sigue vivo; en el siguiente inicio sigue reteniendo el bloqueo del AVD,
   * con el síntoma de que el arranque en frío termina directamente en FATAL "Running multiple emulators with the same AVD".
   * La implementación se concentra en EmulatorEngine, y la ruta de reintento (killAttempt) usa también la misma lógica.
   */
  async killOrphanEmulators({ onLog = () => {} } = {}) {
    return this.emulator.killOrphanProcesses({ onLog });
  }

  /**
   * Punto de entrada idempotente: el precalentamiento y el clic del usuario pueden ocurrir a la vez y comparten una sola Promise,
   * para evitar que cada lado juzgue «no está en línea» y lance cada uno una máquina (conflicto de bloqueo del AVD + doble memoria).
   */
  async ensure({ onLog = () => {} } = {}) {
    if (this._ensurePromise) return this._ensurePromise;
    const p = this._ensureInner({ onLog });
    this._ensurePromise = p;
    const clear = () => { if (this._ensurePromise === p) this._ensurePromise = null; };
    p.then(clear, clear);
    return p;
  }

  async _ensureInner({ onLog = () => {} } = {}) {
    const client = this.client();
    if (await client.isOnline()) {
      await this.prepare(client);
      return { ok: true, client, engine: 'builtin', reused: true };
    }

    // Al salir ApkStart la vez anterior, el emulador se conserva (la próxima vez abre al instante), pero el proceso nuevo no tiene su
    // identificador y el adb server puede haberse reiniciado — con solo isOnline() se juzgaría "no hay entorno",
    // y se abriría otro nuevo. Aquí primero se toma el control del emulador que sigue vivo, para evitar abrir máquinas duplicadas que consuman memoria.
    const adopted = await this.adoptExisting({ onLog });
    if (adopted) return adopted;

    // Emulator que dejó la sesión anterior / lanzado por otro proceso: aunque cambie de puerto también se reutiliza, y nunca se abre uno duplicado
    try {
      const devices = await client.devices();
      const running = devices.find((d) => /^emulator-\d+$/.test(d.serial) && d.state === 'device');
      if (running) {
        this.emuSerial = running.serial;
        const m = /(\d+)$/.exec(running.serial);
        if (m) this.emulator.port = Number(m[1]);
        const c2 = this.client(running.serial);
        await this.prepare(c2);
        return { ok: true, client: c2, engine: 'emulator', reused: true };
      }
    } catch (_) { /* si no se encuentra, se lanza con normalidad */ }

    // El proceso sigue pero el dispositivo está sin conexión (casi seguro atascado en el arranque): se detiene primero y se vuelve a lanzar, para no esperar en vano
    if (this.emulator.running()) {
      onLog('Se detectó un entorno bloqueado; reiniciándolo…');
      await this.emulator.stop({ adbPath: this.adbPath() });
    }

    const s = this.settings;

    // Modo avanzado: conectar a un entorno existente
    if (s.engine.mode === 'attach') {
      onLog('Buscando entornos existentes…');
      const found = await this.probe();
      if (found.length) {
        store.saveSettings({ device: found[0].serial });
        const c2 = this.client(found[0].serial);
        if (await c2.isOnline()) {
          await this.prepare(c2);
          return { ok: true, client: c2, engine: found[0].name };
        }
      }
      return { ok: false, needsSetup: 'attach', error: 'No se encontró ningún entorno existente utilizable' };
    }

    // Por defecto: entorno propio
    // La imagen de la versión de un solo archivo está comprimida, así que primero se expande (si ya estaba expandida pasa al instante).
    // Si falla la expansión no se debe tragar el error: si no, después checkEnv() solo diría «falta la imagen del sistema»,
    // y el usuario creería que no se había descargado, en lugar de que falló la descompresión (disco lleno / archivo dañado).
    await this.provisioner.materializeImages(onLog).catch((e) => {
      onLog(`Error al expandir la imagen del sistema: ${e.message}`);
      this.log(`materialize failed: ${e.message}`);
    });
    const env = await this.provisioner.checkEnv();

    // Ruta emulator: la imagen es el sistema, y no existe el paso de "instalar en el disco"
    if (env.emulator.ok && env.sysimg.ok) {
      // Al cerrar ApkStart puede quedar un emulador sin tomar (el qemu detached sigue vivo),
      // que mantiene el bloqueo del AVD y hace que el arranque en frío termine directamente en FATAL "Running multiple emulators with the same AVD".
      // Si falla la toma de control, primero se limpian esos huérfanos y luego se hace el arranque en frío, para garantizar que «cerrar y volver a abrir» siempre funcione.
      await this.killOrphanEmulators({ onLog }).catch(() => {});
      try {
        const r = await this.boot({ onLog });
        if (r.ok) return { ok: true, client: r.client, engine: 'emulator', profile: r.profile, network: r.network || null };
        return {
          ok: false, error: r.error, env,
          diagnosis: r.diagnosis, report: r.report, attempts: r.attempts, exitCode: r.exitCode,
        };
      } catch (e) {
        return { ok: false, error: e.message, env };
      }
    }

    // Ruta QEMU (el usuario aporta su ISO y ya la instaló en el disco virtual)
    if (!s.runtime.installed) {
      return {
        ok: false,
        needsSetup: env.emulator.ok ? 'sysimg' : 'provision',
        error: env.emulator.ok
          ? 'Falta la imagen del sistema: pulsa «Descargar imagen del sistema»'
          : 'Los componentes del entorno aún no se han desplegado por completo',
        env,
      };
    }

    try {
      const r = await this.boot({ onLog });
      if (r.ok) return { ok: true, client: r.client, engine: 'builtin' };
      return { ok: false, error: r.error };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  // ---------------- Sesión de contenedor a nivel de aplicación ----------------

  /**
   * Implementación concreta de «abrir como un contenedor»:
   * El entorno Android solo se arranca una vez y permanece residente (instantánea quickboot + toma de control con adoptExisting),
   * y después cada apertura de una App es solo am start + acoplar la ventana existente, sin volver a ejecutar todo el sistema.
   * Aquí se hacen además tres cosas que reducen la presión sobre el sistema:
   *   - Se detienen los procesos de las demás Apps del usuario, para que en el entorno solo se ejecute lo que necesita la App actual;
   *   - Cuando hay ventana se le da a qemu una prioridad de «ceder ante el primer plano»;
   *   - La sincronización de archivos / el sondeo de notificaciones solo se activan cuando hay ventanas (la capa de interfaz los recibe mediante la devolución de llamada onActive).
   */
  async beginApp(pkg, { onActive = () => {} } = {}) {
    const first = this._activeApps.size === 0;
    this._activeApps.add(pkg);
    this.touch();
    const state = container.nextSessionState([...this._activeApps], 'open', pkg);
    const s = this.settings;
    const mode = (s.engine && s.engine.priorityMode) || 'balanced';
    // Nivel de planificación cuando hay una aplicación en primer plano. balanced usa normal (no below):
    // below dejaría a qemu hambriento cuando el sistema está ocupado, con el síntoma de pérdida de fotogramas en la decodificación de vídeo y clics que tardan en responder —
    // esta es precisamente la causa principal de «el clic no responde con fluidez». normal es solo el mismo nivel que el escritorio, y no consume CPU/memoria/GPU adicionales.
    const level = mode === 'game' ? 'game' : 'normal';

    if (first) {
      // Va a abrirse una aplicación: se aplaza el «guardado de la instantánea en reposo», para no competir por el disco al iniciar la aplicación
      this.emulator.cancelSnapshotSave();
    }
    // Cada vez que se abre/vuelve a una aplicación se asegura que la prioridad esté en su sitio: endApp baja a idle el qemu inactivo,
    // y si al volver no se sube otra vez, se quedaría con prioridad baja → al pulsar la respuesta va lenta. setPriority es idempotente,
    // y cuando ya está en el valor objetivo el script no cambia nada internamente y el coste es mínimo.
    await this.emulator.setPriority(level).catch(() => {});
    if (first) {
      try { onActive(true); } catch (_) { /* un fallo al iniciar el sondeo no afecta a la apertura de la aplicación */ }
    }

    const installed = store.getApps().map((a) => a && a.package).filter(Boolean);
    const plan = container.buildSessionCommands({
      pkg,
      installed,
      deep: !!(s.engine && s.engine.deepTrim),
      // Justo después de am start, limpiar el segundo plano ahora podría dañar un proceso que está pasando a primer plano; la limpieza se deja para endApp
      killBackground: false,
    });
    if (plan.commands.length) {
      await this.client().shell(plan.commands.join(' ; '), { timeout: 20000 }).catch(() => '');
    }
    this.log(container.describeSession(state, plan));
    return { ...state, plan };
  }

  /**
   * Cierra una ventana de aplicación: detiene su proceso; si es la última ventana, el contenedor pasa al estado de espera
   * «residente pero casi sin consumir recursos» (limpiar el segundo plano + Android idle + qemu con prioridad reducida).
   * No se apaga ni se borra el AVD — la próxima vez que se abra sigue siendo instantáneo.
   */
  async endApp(pkg, { onIdle = () => {} } = {}) {
    this._activeApps.delete(pkg);
    await this.client().forceStop(pkg).catch(() => {});
    const state = container.nextSessionState([...this._activeApps], 'close', pkg);
    if (state.idle) {
      const s = this.settings;
      const cmds = container.buildIdleCommands({ deep: !!(s.engine && s.engine.deepTrim) });
      await this.client().shell(cmds.join(' ; '), { timeout: 15000 }).catch(() => '');
      // En modo game, aunque no haya ventanas de aplicación por el momento se mantiene la prioridad alta,
      // porque si no, la próxima vez que se abra hay que volver a elevar privilegios y la primera entrada tendrá un retraso notable.
      const keepHigh = (s.engine && s.engine.priorityMode) === 'game';
      await this.emulator.setPriority(keepHigh ? 'normal' : 'idle').catch(() => {});
      // Ahora es cuando más inactivo está: se guarda el estado de memoria como instantánea, para que el próximo arranque se restaure en lugar de hacerse en frío
      this._armSnapshotSave(8000);
      try { onIdle(true); } catch (_) { /* ignore */ }
      this.log('Contenedor en espera (Android residente, 0 procesos de aplicaciones, qemu con la prioridad más baja)');
    }
    return state;
  }

  get activeApps() { return [...this._activeApps]; }
  get containerIdle() { return this._activeApps.size === 0; }

  /** Para que, al cambiar el «recorte profundo» en la página de ajustes, se restauren los paquetes del sistema desactivados */
  async restoreSystemApps() {
    const cmds = container.buildRestoreCommands();
    await this.client().shell(cmds.join(' ; '), { timeout: 20000 }).catch(() => '');
    return true;
  }

  setGuestPriority(level) { return this.emulator.setPriority(level); }

  // ---------------- Liberación por inactividad ----------------

  startWatchdog() {
    if (this._watchdog) return;
    this._watchdog = setInterval(async () => {
      const s = this.settings;
      const limit = (s.engine.idleShutdownMinutes || 0) * 60000;
      if (!limit) return;
      // El emulador tomado no tiene identificador proc local y vmRunning será false:
      // antes aquí se hacía return directamente, y el contenedor nunca se liberaba. Ahora se mira además si adb está en línea.
      if (!this.vmRunning) {
        const online = await this.client().isOnline().catch(() => false);
        if (!online) return;
      }
      if (this._activeApps.size > 0 || Date.now() - this.lastActivity < limit) return;
      try {
        const running = await this.client().runningPackages();
        const alive = running.filter((p) => !/launcher|systemui|settings|inputmethod|android\.systemui/i.test(p));
        if (alive.length === 0) await this.stop();
        else this.lastActivity = Date.now();
      } catch (_) { /* ignore */ }
    }, 60000);
    if (this._watchdog.unref) this._watchdog.unref();
  }

  get vmRunning() { return this.emulator.running() || !!(this.vmProc && !this.vmProc.killed); }

  // ---------------- Diagnóstico / adelgazamiento (para que lo llame la interfaz) ----------------

  async diagnostics() {
    const env = this.provisioner.paths();
    const checked = await this.provisioner.checkEnv();
    const profile = this.emulator.profile || doctor.autoProfile({
      settings: this.settings,
      accel: checked.accel,
      emulatorVersion: checked.emulator.version || '',
      diskMB: doctor.freeDiskMB(store.DATA_DIR),
    });
    // Los attempts en memoria solo valen en esta sesión; cuando el usuario reinicia y luego exporta el informe, está vacío.
    // Entonces se recurre al último registro de fallo guardado en disco y se adjunta la cola de emulator.log — si no, el informe
    // solo tendría un UNKNOWN y no se vería la causa real (los issues #20/#25 tropezaron justo aquí).
    const persisted = this.emulator.lastFailure ? this.emulator.lastFailure() : null;
    const liveAttempts = this.emulator.attempts || [];
    const attempts = liveAttempts.length ? liveAttempts : ((persisted && persisted.attempts) || []);
    const diagnosis = this.emulator.lastDiagnosis || (persisted && persisted.diagnosis) || null;
    const exitCode = this.emulator.lastExitCode != null ? this.emulator.lastExitCode
      : (persisted ? persisted.exitCode : null);
    let logLines = this.emulator.recentLog(300);
    if (!logLines.length && this.emulator.tailLogFile) logLines = this.emulator.tailLogFile(300);
    return doctor.writeReport({
      dataDir: store.DATA_DIR,
      profile,
      logLines,
      extra: {
        attempts,
        diagnosis,
        exitCode,
        exitMeaning: persisted && persisted.exitMeaning ? persisted.exitMeaning : '',
        lastFailure: persisted,
        runtimeDir: env.root,
        serial: this.emuSerial,
        bootLog: this.bootLog,
      },
    });
  }

  usage() { return require('./layers').summary(this.provisioner.paths().root); }

  /**
   * Recupera del entorno las imágenes antiguas / AVD antiguos / archivos de bloqueo / instantáneas.
   * La causa raíz de «pulsar limpiar y que no se limpie nada»: con el entorno en marcha, keepSnapshots excluía la instantánea de inicio rápido del AVD actual
   * (un ram.img de unos GB), y en un entorno de un solo AVD casi no había nada que limpiar.
   * Ahora quien llama puede pasar explícitamente includeSnapshots: primero se detiene el entorno y luego se recorta, y la instantánea sí se recupera de verdad.
   */
  async cleanup({ apply = false, aggressive = false, includeSnapshots = false } = {}) {
    let stoppedVm = false;
    if (includeSnapshots && this.vmRunning) {
      await this.stop().catch(() => {});
      stoppedVm = true;
    }
    const report = require('./layers').prune(this.provisioner.paths().root, {
      apply, aggressive, keepSnapshots: !includeSnapshots && this.vmRunning,
    });
    // Si durante la fase de vista previa se detuvo la máquina, se avisa al usuario: tras limpiar puede reiniciar el entorno a mano
    return { ...report, apply, stoppedVm };
  }

  /**
   * Restablecimiento completo de los datos de Android (vacía la partición de usuario /data + las aplicaciones instaladas + la instantánea de inicio rápido),
   * y deja el AVD en el estado limpio de «recién instalado el sistema, sin ninguna app de terceros».
   * Esta acción borra de verdad una imagen de datos de usuario de 8–16 GB y requiere doble confirmación (de la que se encarga la interfaz), y solo toca
   * el AVD activo actual (apkstart.avd), sin tocar la imagen base de solo lectura ni los demás AVD.
   * Se conservan config.ini / hardware-qemu.ini, el AVD sigue siendo válido, y la próxima vez que se abra una aplicación se hará un arranque en frío y se recrearán los datos.
   * @returns {{ok:boolean, reclaimed:number, avdDir:string, error?:string}}
   */
  async resetAndroidData() {
    const fs = require('fs');
    const path = require('path');
    try {
      if (this.vmRunning) await this.stop().catch(() => {});
      const avdDir = path.join(this.provisioner.paths().avdHome, 'apkstart.avd');
      let reclaimed = 0;
      if (fs.existsSync(avdDir)) {
        for (const e of fs.readdirSync(avdDir, { withFileTypes: true })) {
          const p = path.join(avdDir, e.name);
          // Se borra: la imagen de datos de usuario (con el diferencial qcow2 + la base), la instantánea de inicio rápido, los archivos/directorios de bloqueo residuales.
          // Se conserva: config.ini / hardware-qemu.ini / AVD.conf / cache.img / encryptionkey* / initrd /
          //       modem_simulator / los *.ini / *.txt / *.cache — son la identidad y la infraestructura del AVD,
          //       y si se borran el AVD queda directamente inválido o el siguiente arranque es anómalo. La próxima vez que se abra una aplicación el emulador reconstruirá /data con la semántica -wipe-data.
          const isUserdata = /^userdata(-qemu)?(-[0-9]+)?\.img(\.qcow2)?$/.test(e.name)
            || /^userdata\.img(\.qcow2)?\.\d+$/.test(e.name);
          const isSnapshot = /^snapshots(\.stale-\d+)?$/.test(e.name);
          const isLock = /\.lock$/.test(e.name);
          if (!e.isDirectory() && !isUserdata && !isLock) continue;
          if (e.isDirectory() && !isSnapshot && !isLock) continue;
          try {
            if (e.isDirectory()) {
              const s = require('./layers').dirSize(p);
              fs.rmSync(p, { recursive: true, force: true });
              reclaimed += s;
            } else {
              const s = fs.statSync(p).size;
              fs.rmSync(p, { force: true });
              reclaimed += s;
            }
          } catch (_) { /* lo que está en uso se omite por ahora y se limpia la próxima vez */ }
        }
      }
      // Cuando se borra la imagen de datos de usuario, también hay que limpiar el registro de «aplicaciones instaladas» del lado del usuario,
      // porque si no el escritorio/lanzador seguiría mostrando aplicaciones que en realidad ya no existen.
      try { store.saveApps([]); } catch (_) { /* ignore */ }
      return { ok: true, reclaimed, avdDir };
    } catch (e) {
      return { ok: false, reclaimed: 0, avdDir: '', error: e.message };
    }
  }

  /**
   * Espera a que la máquina virtual tenga red.
   *
   * En la práctica: `sys.boot_completed` solo indica que el sistema ha arrancado; la asociación Wi-Fi + DHCP aún tarda
   * de una decena de segundos a más de un minuto en obtener 10.0.2.16. Aplicaciones como Hongguo piden los datos de la portada nada más entrar,
   * y sin red la página se renderiza como un bloque entero de fondo negro (el aviso de privacidad es una página local y por eso se ve bien),
   * y lo que el usuario ve es «se queda en negro tras pulsar aceptar y continuar». Por eso, antes de lanzar la aplicación se espera a que la red esté lista.
   *
   * @returns {Promise<{ok:boolean,reason:string,ip?:string,gateway?:string}>}
   */
  async waitForNetwork({ timeoutMs = 90000, onLog = () => {}, adbPath = '' } = {}) {
    const t0 = Date.now();
    let last = null;
    let lastNotice = 0;
    let offlineSince = 0;
    while (Date.now() - t0 < timeoutMs) {
      const online = await this.client().isOnline().catch(() => false);
      if (!online) {
        // En una máquina virtual recién reiniciada, durante un tiempo ni siquiera adb está en línea, y no se puede abandonar nada más ver offline
        // (antes era así: tras restablecer los datos devolvía enseguida device-offline y se juzgaba «reparación fallida»).
        if (!offlineSince) offlineSince = Date.now();
        if (Date.now() - offlineSince > 45000) return { ok: false, reason: 'device-offline' };
      } else {
        offlineSince = 0;
        // eslint-disable-next-line no-await-in-loop
        last = await this.emulator.checkNetwork(adbPath || this.adbPath()).catch(() => null);
        if (last && last.ok) return last;
      }
      if (Date.now() - lastNotice > 10000) {
        lastNotice = Date.now();
        onLog(`Esperando a que la máquina virtual Android tenga red… ${Math.round((Date.now() - t0) / 1000)}s`);
      }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 3000));
    }
    return last || { ok: false, reason: 'timeout' };
  }

  /**
   * Repara «la máquina virtual Android no tiene red».
   * En la gran mayoría de los casos solo ocurre que la asociación Wi-Fi es más lenta que la finalización del arranque, y reiniciando y esperando un poco se arregla,
   * **sin necesidad** de borrar los datos del usuario; solo cuando se agota el tiempo de espera se sugiere al usuario seguir con «Restablecer datos de Android».
   *
   * @returns {Promise<{ok:boolean, network?:object, boot?:boolean, error?:string}>}
   */
  /**
   * Asegura que la máquina virtual tenga red: primero espera y, si no llega, hace un arranque en frío (esquivando una instantánea que quizá se guardó «sin red») y vuelve a esperar.
   * Es el remedio de fondo para «Hongguo se queda en negro tras aceptar»: la aplicación solo debe iniciarse cuando la red esté lista.
   *
   * @returns {Promise<{ok:boolean,reason?:string,ip?:string,gateway?:string}>}
   */
  async ensureNetwork({ onLog = () => {}, firstWaitMs = 25000, secondWaitMs = 90000 } = {}) {
    let net = await this.waitForNetwork({ onLog, timeoutMs: firstWaitMs });
    if (net && net.ok) return net;
    // El arranque en frío es caro (decenas de segundos) y solo se hace una vez por proceso: si no, cada vez que se abra una aplicación habría que repetirlo,
    // y lo que el usuario notaría es «abrir tarda varios minutos».
    if (this._netColdBootTried) return net;
    this._netColdBootTried = true;
    onLog('La red sigue sin estar lista; se hace un arranque en frío de la máquina virtual (sin cargar la instantánea) y se reintenta…');
    try {
      await this.stop({ graceful: false }).catch(() => {});
      this.emulator.forceColdBootOnNextStart();
      const boot = await this.ensure({ onLog });
      if (!boot || !boot.ok) return { ok: false, reason: 'boot-failed' };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
    net = await this.waitForNetwork({ onLog, timeoutMs: secondWaitMs });
    if (net && net.ok) {
      // En cuanto la red es normal se guarda enseguida la instantánea, para que al restaurar se recupere también el estado de la tarjeta de red
      try { await this.emulator.saveSnapshotNow(this.adbPath(), { timeout: 90000 }); } catch (_) { /* ignore */ }
    }
    return net;
  }

  /**
   * Repara «la máquina virtual Android no tiene red».
   * Orden: arranque en frío (sin tocar datos) → esperar la red → solo si sigue sin funcionar se restablecen los datos (se perderán los datos dentro de las aplicaciones).
   *
   * @returns {Promise<{ok:boolean, network?:object, boot?:boolean, wiped?:boolean, error?:string}>}
   */
  async repairNetwork({ onLog = () => {} } = {}) {
    try {
      // Restablecer los datos directamente: en la práctica es la única forma estable de que esta imagen tenga red.
      // (Hacer primero un arranque en frío y esperar 3 minutos es esperar en vano — un arranque en frío sobre datos de usuario existentes ni siquiera consigue conectar el Wi-Fi.)
      onLog('Reparando la red de la máquina virtual: se restablecen los datos de Android y se vuelve a arrancar (la lista de aplicaciones se conserva y se reinstalan al abrirlas)…');
      if (this.vmRunning) await this.stop({ graceful: false }).catch(() => {});
      // Se da un poco de tiempo a que el qemu / netsimd anterior termine de salir limpiamente; si no, -wipe-data chocaría con el bloqueo del AVD
      await new Promise((r) => setTimeout(r, 2500));
      this.emulator.forceWipeOnNextStart();
      const boot = await this.ensure({ onLog });
      if (!boot || !boot.ok) {
        return { ok: false, error: (boot && boot.error) || 'La máquina virtual no pudo iniciarse', boot: false, wiped: true };
      }
      const network = await this.waitForNetwork({ onLog, timeoutMs: 240000 });
      if (network && network.ok) {
        // Se guarda de inmediato el estado de «red normal» como instantánea: al restaurar la próxima vez se recupera también el estado de la tarjeta de red,
        // y si no, al cerrar y volver a abrir se volvería a quedar sin red.
        try { await this.emulator.saveSnapshotNow(this.adbPath(), { timeout: 90000 }); } catch (_) { /* ignore */ }
        onLog(`Red recuperada (${network.ip || ''} puerta de enlace ${network.gateway || 'accesible'}); se guardó una instantánea válida.`);
      } else {
        onLog('Tras el restablecimiento sigue sin haber conexión. Comprueba si la red o el cortafuegos de este equipo están bloqueando el emulador (netsimd usa el puerto de bucle local).');
      }
      return { ok: !!(network && network.ok), network, boot: true, wiped: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  dispose() {
    if (this._watchdog) clearInterval(this._watchdog);
    if (this._client && this._client.disposeInput) this._client.disposeInput();
    this.emulator.cancelSnapshotSave();
    // Aquí [no se debe] matar qemu a la fuerza:
    //  1) Matarlo a la fuerza trunca la instantánea quickboot que se está escribiendo, dejando solo una cáscara vacía con un ram.img de varios GB,
    //     y en el siguiente arranque la carga falla → arranque en frío completo, que es la causa directa de «cada vez que abro hay que esperar dos minutos»;
    //  2) Si se deja vivo, la próxima vez que se abra ApkStart se puede tomar el control directamente y la aplicación abre al instante (el mismo comportamiento que WSA / la versión para PC de Yingyongbao).
    // Al desinstalar se sigue otro camino (app:removeSelf limpia explícitamente los procesos).
    if (this.vmProc) {
      try { this.vmProc.kill(); } catch (_) { /* ignore */ }
      this.vmProc = null;
    }
  }

  get bootLog() { return this._bootLog.slice(-60); }
}

module.exports = { Runtime, MONITOR_PORT };
