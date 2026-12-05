'use strict';
/**
 * Agente de ventanas de Windows: se comunica con el proceso residente de src/core/win/agent.ps1.
 *
 * Por qué no se lanza un PowerShell cada vez: cuando la ventana sigue al ratón al arrastrar, cambia de tamaño con frecuencia,
 * y lanzar un powershell.exe cada vez cuesta 150~300 ms, con lo que el arrastre iría a tirones.
 * Aquí solo se inicia una vez y después se usa TCP de bucle local (un JSON por línea), con un viaje de ida y vuelta de <2 ms.
 *
 * El agente se encarga opcionalmente del gancho de ratón WH_MOUSE_LL: clic derecho = atrás / rueda = deslizar / botones laterales = adelante y atrás.
 * Ese gancho es global e interviene en todos los eventos del ratón del sistema, por lo que solo se instala cuando «la ventana de la aplicación está en primer plano»
 * y hay al menos una asignación activada, y se desinstala en cuanto pierde el foco; la devolución de llamada solo procesa los 7 mensajes que nos interesan.
 * Véase setHook(on, opts).
 */
const { spawn } = require('child_process');
const net = require('net');
const path = require('path');
const fs = require('fs');
const { EventEmitter } = require('events');

const SCRIPT = path.join(__dirname, 'win', 'agent.ps1');
const CALL_TIMEOUT = 6000;

class WinAgent extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.sock = null;
    this.port = 0;
    this.ready = null;
    this.buf = '';
    this.pending = [];
    this.dead = false;
    this.hooked = false;
    this.hookConf = null;
  }

  get available() { return process.platform === 'win32' && fs.existsSync(SCRIPT); }

  /** Inicia el agente y espera a que TCP conecte (idempotente) */
  ensure() {
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve, reject) => {
      if (!this.available) { reject(new Error('El agente de ventanas no está disponible')); return; }
      let out = '';
      let settled = false;
      const proc = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-Port', '0',
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

      this.proc = proc;
      const fail = (e) => {
        if (settled) return;
        settled = true;
        this.ready = null;
        reject(e instanceof Error ? e : new Error(String(e)));
      };

      const onData = (chunk) => {
        out += chunk.toString('utf8');
        const m = /PORT=(\d+)/.exec(out);
        if (!m || settled) return;
        settled = true;
        this.port = Number(m[1]);
        this._connect().then(resolve).catch(fail);
      };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', (d) => { out += d.toString('utf8'); });
      proc.on('error', fail);
      proc.on('exit', () => {
        const wasReady = !!this.sock;
        this.proc = null;
        this.sock = null;
        this.ready = null;
        this.hooked = false;
        this.hookConf = null;
        this._failAll('El agente de ventanas ha terminado');
        if (wasReady) this.emit('exit');
        fail(new Error('Error al iniciar el agente de ventanas'));
      });
      setTimeout(() => { if (!settled) fail(new Error('Tiempo de espera agotado al iniciar el agente de ventanas')); }, 15000);
    });
    return this.ready;
  }

  _connect() {
    return new Promise((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: this.port }, () => resolve(this));
      sock.setEncoding('utf8');
      sock.setNoDelay(true);
      sock.on('data', (d) => this._onData(d));
      sock.on('error', (e) => { reject(e); });
      sock.on('close', () => {
        this.sock = null;
        this.ready = null;
        this._failAll('Se perdió la conexión con el agente de ventanas');
      });
      this.sock = sock;
      this.buf = '';
    });
  }

  _onData(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg = null;
      try { msg = JSON.parse(line); } catch (_) { continue; }
      // Los eventos llevan carga útil (dx/dy/nx/ny de la rueda); los listeners antiguos simplemente ignoran los parámetros sobrantes
      if (msg.ev) { this.emit(msg.ev, msg); continue; }
      const p = this.pending.shift();
      if (p) { clearTimeout(p.timer); p.resolve(msg); }
    }
  }

  _failAll(reason) {
    const list = this.pending;
    this.pending = [];
    for (const p of list) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
  }

  /** Envía un comando y espera la respuesta */
  async call(obj, timeout = CALL_TIMEOUT) {
    await this.ensure();
    if (!this.sock) throw new Error('El agente de ventanas no está conectado');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Tiempo de espera agotado del agente de ventanas: ${obj.cmd}`)), timeout);
      this.pending.push({ resolve, reject, timer });
      this.sock.write(`${JSON.stringify(obj)}\n`);
    });
  }

  // ---------------- Métodos de conveniencia ----------------

  /**
   * Declara «los procesos de qué carpetas cuentan como nuestros».
   * Debe llamarse antes de bootHide / embed: el agente de ventanas solo puede tocar las ventanas creadas por esos procesos.
   * Si no se pasa (o se pasa vacío) el agente no toca ninguna ventana — es mejor dejar escapar de vez en cuando una ventana negra,
   * que ocultar o incrustar jamás las ventanas de otras aplicaciones Qt (WeChat 4.x es Qt6, MuMu, reproductores de música).
   * @param {string[]} dirs carpeta raíz del entorno / carpeta engine incluida en el paquete
   * @param {number} [appPid] pid del proceso principal: el agente solo permite incrustar ventanas en una ventana de este proceso,
   *        y con ello decide si «la ventana actual del evento del ratón es nuestra» (para evitar que se recicle y reutilice un identificador)
   */
  async scope(dirs, appPid) {
    const list = (Array.isArray(dirs) ? dirs : [dirs]).filter(Boolean);
    const req = { cmd: 'scope', dirs: list.join(';') };
    if (Number(appPid) > 0) req.pid = Number(appPid);
    return this.call(req, 4000).catch(() => ({ ok: false, n: 0 }));
  }

  /** Incrusta la ventana del emulador en la ventana anfitriona y la coloca en x,y,w,h (coordenadas del área de cliente del anfitrión) */
  async embed(hostHwnd, rect) {
    return this.call({
      cmd: 'embed', host: String(hostHwnd),
      x: Math.round(rect.x), y: Math.round(rect.y),
      w: Math.round(rect.w), h: Math.round(rect.h),
    });
  }

  async fit(rect) {
    return this.call({
      cmd: 'fit',
      x: Math.round(rect.x), y: Math.round(rect.y),
      w: Math.round(rect.w), h: Math.round(rect.h),
      // La ventana Qt del emulador tiene un marco exterior de EMU_PAD más que el LCD; hacemos que se desborde hacia arriba/izquierda para
      // empujar ese marco fuera del área de cliente; la franja que se desborda sobre la barra de título se recorta (si no, al pulsar los botones de la barra de título asomaría un borde negro).
      clipTop: Math.round(rect.clipTop || 0),
    }, 3000);
  }

  async rotate(dir = 'left') { return this.call({ cmd: 'rotate', dir }, 8000); }
  async hide() { return this.call({ cmd: 'hide' }, 3000); }
  async show() { return this.call({ cmd: 'show' }, 3000); }
  /** Avisa al agente de que entre en modo de baja latencia: reduce mucho la frecuencia de escaneo de ventanas y deja la CPU para el renderizado de Android */
  async setPerformanceMode(on) { return this.call({ cmd: 'perf', on: on ? 1 : 0 }, 3000); }
  async detach() { return this.call({ cmd: 'detach' }, 5000); }
  async probe() { return this.call({ cmd: 'probe' }, 4000); }
  /** Lista las ventanas de nivel superior visibles actualmente (para verificar «solo hay la interfaz del programa / solo la ventana de la aplicación Android») */
  async windows() { return this.call({ cmd: 'windows' }, 4000); }

  /**
   * «Separa + oculta» la ventana sospechosa principal.
   * Hay que llamarlo antes de destruir la ventana anfitriona: cuando se destruye la ventana padre, Windows vuelve a colgar del escritorio las subventanas de otro proceso
   * y mantiene su visibilidad original — así aparece de la nada en el escritorio la ventana negra de Android Emulator.
   * Cuando el agente está muy ocupado (puede estar compilando C#) tampoco puede retrasar el cierre de la ventana, así que aquí se da un límite duro de 700 ms.
   */
  async park(maxWaitMs = 700) {
    const call = this.call({ cmd: 'park' }, 2000).catch(() => ({ ok: false }));
    if (!maxWaitMs) return call;
    return Promise.race([
      call,
      new Promise((resolve) => setTimeout(() => resolve({ ok: false, timeout: true }), maxWaitMs)),
    ]);
  }

  /**
   * Activa la «supresión residente»: la ventana principal del emulador (QWindowIcon) + la barra de herramientas + las ventanas negras de consola de qemu / netsimd
   * no pueden mostrarse en absoluto, salvo la que está incrustada en nuestra ventana.
   * Esta es la clave de «al abrir el programa solo se ve la interfaz del programa»: emulator lanza los procesos hijo de consola desacoplados (detached) de qemu / netsimd,
   * a los que windowsHide de Node no llega, y solo puede reprimirlos periódicamente el agente de ventanas.
   * Ahora el emulador además lleva -qt-hide-window (la ventana se oculta nada más crearse), con doble seguro: ni siquiera parpadea el primer fotograma.
   *
   * maxWaitMs: el propio agente hay que compilarlo al momento y arrancarlo (unos cientos de milisegundos, y con una anomalía puede ser de diez y pico segundos). El punto de llamada está
   * «antes de lanzar el emulador», y no se puede retrasar el arranque porque el agente no se inicie, por eso aquí se da un límite duro.
   * @param {number} maxWaitMs
   */
  async bootHide(maxWaitMs = 3000) {
    const call = this.call({ cmd: 'boothide', on: 1 }, 4000).catch(() => ({ ok: false }));
    if (!maxWaitMs) return call;
    return Promise.race([
      call,
      new Promise((resolve) => setTimeout(() => resolve({ ok: false, timeout: true }), maxWaitMs)),
    ]);
  }

  /** Desactiva la supresión residente (normalmente ya no hace falta: tras incrustar, la supresión salta sola la ventana incrustada) */
  async bootShow() {
    return this.call({ cmd: 'boothide', on: 0 }, 4000).catch(() => ({ ok: false }));
  }

  /**
   * Interruptor del gancho global del ratón (idempotente).
   * Solo se instala con la ventana de la aplicación en primer plano y al menos una asignación activada; cuando cambia opts no se reinstala el hilo,
   * solo se envía el nuevo interruptor al agente residente, para evitar instalar y desinstalar el gancho repetidamente cuando la ventana cambia de foco / se modifican los ajustes.
   * @param {boolean} on
   * @param {{rightBack?:boolean, wheel?:boolean, side?:boolean}} opts
   */
  async setHook(on, opts = {}) {
    const want = !!on;
    const conf = {
      right: !!(opts && opts.rightBack),
      wheel: !!(opts && opts.wheel),
      side: !!(opts && opts.side),
    };
    // En estado desactivado por defecto no se lanza un proceso PowerShell solo para «desactivar» (arranque en frío sin coste)
    if (!want && !this.hooked) return { ok: true, hooked: false };
    const sameConf = this.hookConf
      && this.hookConf.right === conf.right
      && this.hookConf.wheel === conf.wheel
      && this.hookConf.side === conf.side;
    if (want === this.hooked && sameConf) return { ok: true, hooked: this.hooked };
    const req = { cmd: 'hook', on: want ? 1 : 0, right: conf.right ? 1 : 0, wheel: conf.wheel ? 1 : 0, side: conf.side ? 1 : 0 };
    if (!want) {
      this.hooked = false;
      this.hookConf = null;
      return this.call(req, 3000).catch(() => ({ ok: false, hooked: false }));
    }
    const r = await this.call(req, 3000).catch(() => null);
    this.hooked = !!(r && r.hooked !== false);
    this.hookConf = this.hooked ? conf : null;
    return { ok: this.hooked, hooked: this.hooked };
  }

  dispose() {
    // Primero se desinstala el gancho global y luego se termina el proceso: aunque se mate el agente a la fuerza, no se deja ningún gancho residual en el sistema
    if (this.hooked && this.sock) {
      try { this.sock.write('{"cmd":"hook","on":0}\n'); } catch (_) { /* ignore */ }
    }
    this.hooked = false;
    this.hookConf = null;
    try { this.sock?.end(); } catch (_) { /* ignore */ }
    try { this.sock?.destroy(); } catch (_) { /* ignore */ }
    // Intencionadamente no se mata el proceso del agente: tras desconectarse entra por sí mismo en el estado de «guardia» (véase
    // _lingerUntil de agent.ps1). El emulador puede seguir arrancando y mostrar su ventana decenas de segundos después; si en ese momento
    // el agente ya hubiera muerto, en el escritorio se quedaría una ventana negra de Android Emulator. Cuando el proceso del emulador desaparece,
    // el agente sale por sí mismo, con un máximo de 3 minutos de guardia.
    this.sock = null;
    this.proc = null;
    this.ready = null;
  }
}

module.exports = { WinAgent, AGENT_SCRIPT: SCRIPT };
