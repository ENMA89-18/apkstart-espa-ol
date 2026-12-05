'use strict';
/**
 * Ventana de aplicación: una aplicación Android en ejecución = una ventana limpia de Windows.
 *
 * En la ventana solo hay arriba una barra de título de 38 px (girar / minimizar / maximizar / cerrar),
 * y todo el bloque de imagen de debajo es la ventana del emulador incrustada (SetParent), así que no se ve el escritorio de Android,
 * ni la barra de herramientas lateral propia del emulador, ni aparece un segundo icono en la barra de tareas.
 */
const { BrowserWindow, screen, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');
const { hookOptions } = require('./pointer');
const store = require('./store');

const TITLEBAR_H = 38;
/**
 * La ventana del emulador trae de serie un margen interior gris de 8 px (el espacio en blanco del borde de Qt),
 * y la imagen real del LCD empieza en +8 px. Si se agranda la subventana 16 px en total y se desplaza 8 px hacia arriba a la izquierda,
 * ese borde gris queda justo empujado fuera del área de cliente y la imagen se pega limpiamente por todos los lados.
 */
const EMU_PAD = 8;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function iconUrl(p) {
  if (!p || !fs.existsSync(p)) return '';
  return `file:///${p.replace(/\\/g, '/').replace(/ /g, '%20')}?v=${fs.statSync(p).mtimeMs}`;
}

class AppWindow {
  constructor({ agent, setOrientation, mouseHook = false, pointerConfig = null }) {
    this.agent = agent;
    this.setOrientation = setOrientation || null;
    // El gancho global del ratón solo se instala cuando «la ventana de la aplicación está en primer plano + al menos una asignación está activada».
    // pointerConfig se pasa como función: si en Ajustes se cambia el interruptor, surte efecto en el siguiente focus, sin reiniciar.
    this.mouseHook = mouseHook;
    this.pointerConfig = pointerConfig;
    this.win = null;
    this.pkg = null;
    this.state = { label: '', tip: '', ready: false, landscape: false };
    this._fitTimer = null;
    this._closedCb = null;
  }

  get isOpen() { return !!(this.win && !this.win.isDestroyed()); }

  /** Tamaño objetivo del contenido de la ventana en vertical / horizontal (se escala automáticamente para caber en la pantalla) */
  static sizeFor(area, portrait, landscape) {
    const p = portrait || { w: 540, h: 960 };
    // Se deja margen de sobra: barra de título 38 + 24 arriba y abajo, 40 a cada lado
    const availH = Math.max(360, (area.h || 1040) - TITLEBAR_H - 48);
    const availW = Math.max(300, (area.w || 1920) - 80);
    const k = landscape
      ? Math.min(availW / p.h, availH / p.w)
      : Math.min(availH / p.h, availW / p.w);
    const w = Math.round((landscape ? p.h : p.w) * k);
    const h = Math.round((landscape ? p.w : p.h) * k);
    // Doble seguro: nunca se supera el área útil de la pantalla; si no, el sistema lo recortaría y parecería «bordes negros / no llena»
    return {
      w: Math.max(320, Math.min(w, Math.round(availW))),
      h: Math.max(360, Math.min(h, Math.round(availH))),
    };
  }

  _area() {
    const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const a = d.workArea || d.bounds;
    return { x: a.x, y: a.y, w: a.width, h: a.height };
  }

  _scale() {
    try {
      const b = this.win ? this.win.getBounds() : this._area();
      return screen.getDisplayMatching(b).scaleFactor || 1;
    } catch (_) {
      return 1;
    }
  }

  /**
   * Abre (o reutiliza) la ventana de la aplicación.
   * @param {object} o { pkg, label, iconPath, portrait, fullscreen, onClosed }
   */
  open(o) {
    const { pkg, label, iconPath, portrait, fullscreen } = o;
    this._closedCb = o.onClosed || null;
    if (this.isOpen && this.pkg === pkg) {
      this.win.show();
      this.win.focus();
      return this.win;
    }
    this.close({ keepApp: true });

    this.pkg = pkg;
    this.portrait = portrait || { w: 540, h: 960 };
    this.state = { label: label || 'Aplicación', tip: 'Iniciando el entorno Android…', ready: false, landscape: false };

    const area = this._area();
    const size = AppWindow.sizeFor(area, this.portrait, false);
    const w = Math.max(320, size.w);
    const h = Math.max(420, size.h + TITLEBAR_H);

    const iconFile = iconPath && fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : undefined;

    this.win = new BrowserWindow({
      width: w,
      height: h,
      minWidth: 320,
      minHeight: 420,
      x: Math.round(area.x + (area.w - w) / 2),
      y: Math.round(area.y + (area.h - h) / 2),
      show: false,
      frame: false,
      thickFrame: true,
      resizable: true,
      maximizable: true,
      backgroundColor: '#0b0c0e',
      title: label || 'ApkStart',
      icon: iconFile,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: false,
        backgroundThrottling: false,
      },
    });

    this.win.loadFile(path.join(__dirname, '..', 'ui', 'shell.html'));
    // El título de la página cambia el título de la ventana al <title> de shell.html, y la barra de tareas ya no reconoce de qué aplicación se trata;
    // aquí se impide, para que el título del SO sea siempre el nombre de la aplicación (el globo de la barra de tareas y Alt+Tab dependen de él).
    this.win.webContents.on('page-title-updated', (e) => {
      e.preventDefault();
      try { this.win.setTitle(label || 'ApkStart'); } catch (_) { /* puede que la ventana ya esté destruida */ }
    });
    this.win.once('ready-to-show', () => {
      this.win.show();
      this._push();
    });

    // Al maximizar en Electron, el tamaño de la ventana tarda varios pasos en estabilizarse (animación del SO, recálculo de DPI),
    // y un fit con antirrebote único de 40 ms suele capturar un estado intermedio, con el resultado de que la imagen incrustada ocupa solo una franja arriba a la izquierda
    // y a la derecha queda un gran espacio vacío — es justo el «no llena tras maximizar» de la captura del usuario.
    // Se cambia a varias rondas consecutivas de ajuste hasta converger, y en cada ronda se recalcula con el getContentBounds más reciente.
    const refit = () => this.scheduleFit(6);
    this.win.on('resize', refit);
    this.win.on('move', refit);
    this.win.on('maximize', refit);
    this.win.on('unmaximize', refit);
    this.win.on('restore', () => {
      this.agent.show().catch(() => {});
      this.scheduleFit(6);
    });
    this.win.on('minimize', () => { this.agent.hide().catch(() => {}); });
    this.win.on('close', () => { this._closing = true; });
    this.win.on('closed', () => {
      if (this._selfClose) return;   // close() termina por su cuenta cuando park se ha completado
      this.win = null;
      const pkg = this.pkg;
      this.pkg = null;
      this._closing = false;
      // Las vías de cierre que no pasan por close() (Alt+F4, cerrar desde la barra de tareas, apagado del sistema) también deben detener la aplicación Android
      // y separar la ventana del emulador. Si no, la ventana desaparece pero la aplicación sigue en segundo plano, y cuando el usuario la vuelve a abrir
      // se cambia directamente a ella porque «ya está en ejecución», con la apariencia de «no se puede cerrar».
      if (pkg && this._onCloseApp) {
        try { this._onCloseApp(pkg); } catch (_) { /* ignore */ }
      }
      Promise.resolve(this.agent && this.agent.park()).catch(() => {}).then(() => {
        if (this._closedCb) this._closedCb(pkg);
      });
    });
    // El gancho global solo se instala cuando «la ventana de la aplicación está realmente en primer plano» y al menos una asignación del ratón está activada;
    // al perder el foco/cerrar se desinstala al instante, y nunca se deja que ApkStart ralentice en segundo plano el ratón de todo el sistema.
    this.win.on('focus', () => this._syncHook(true));
    this.win.on('blur', () => this._syncHook(false));

    if (fullscreen) this.win.maximize();
    return this.win;
  }

  _pointerOptions() {
    const getter = this.pointerConfig || this.mouseHook;
    const raw = typeof getter === 'function' ? getter() : getter;
    return hookOptions(raw);
  }

  _syncHook(active) {
    const opts = this._pointerOptions();
    // En modo juego/baja latencia no se instala en absoluto el gancho global del ratón: WH_MOUSE_LL hace una llamada de retorno síncrona
    // por cada evento del ratón del escritorio, lo que aumenta claramente la latencia del puntero; lo que necesita un FPS es que la ventana Qt reciba directamente la entrada en bruto.
    const game = !!(store.getSettings().engine && store.getSettings().engine.priorityMode === 'game');
    const on = !!active && opts.enabled && !game;
    if (this.agent && typeof this.agent.setHook === 'function') {
      this.agent.setHook(on, opts).catch(() => {});
    }
  }

  /** Se cambió la asignación del ratón en Ajustes: se vuelve a sincronizar según el foco actual (sin reinstalar el hilo del gancho) */
  refreshPointer() {
    const focused = this.isOpen && !!this.win.isFocused();
    if (!focused) {
      // La ventana no está en primer plano: solo se desinstala, para que el gancho no gire en vacío en segundo plano
      if (this.agent && typeof this.agent.setHook === 'function') {
        this.agent.setHook(false).catch(() => {});
      }
      return;
    }
    this._syncHook(true);
  }

  setState(patch) {
    this.state = { ...this.state, ...patch };
    this._push();
  }

  _push() {
    if (!this.isOpen) return;
    try {
      this.win.webContents.send('shell:state', {
        ...this.state,
        iconUrl: this.iconUrl || '',
      });
    } catch (_) { /* puede que la ventana se acabe de cerrar */ }
  }

  setIcon(p) { this.iconUrl = iconUrl(p); this._push(); }

  /**
   * Incrusta la ventana del emulador en la ventana actual y la extiende por toda la zona bajo la barra de título.
   * La supresión residente no se cierra: se salta «la que ya está incrustada en nuestra ventana», y las demás ventanas (incluidas las ventanas negras de consola de qemu /
   * netsimd) se siguen reprimiendo — cerrarla les daría otra oportunidad de asomarse.
   * A veces la ventana del emulador aún no está creada (en máquinas en que la restauración de la instantánea es demasiado rápida), y aquí se reintenta dos veces.
   */
  async embed() {
    if (!this.isOpen) return false;
    let last = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (!this.isOpen) return false;
      const hwnd = this._hwnd();
      if (!hwnd) return false;
      // eslint-disable-next-line no-await-in-loop
      const r = await this.agent.embed(hwnd, this._rect()).catch((e) => ({ ok: false, error: e.message }));
      last = r;
      if (r && r.ok) return true;
      // eslint-disable-next-line no-await-in-loop
      await sleep(attempt < 2 ? 300 : 800);
    }
    // Se saca la causa del fallo hacia fuera: la capa superior la escribirá en app.log, y cuando haya un problema se verá de un vistazo si fue «no se encontró la ventana del emulador»
    // o «falló SetParent», sin tener que adivinar.
    this.lastEmbedError = last ? (last.error || `emu=${last.emu}`) : 'no-response';
    return false;
  }

  async fitNow() {
    if (!this.isOpen) return;
    await this.agent.fit(this._rect()).catch(() => {});
  }

  /** El rectángulo que debe ocupar la subventana del emulador (píxeles físicos, con el margen interior de 8 px ya empujado fuera de la zona visible) */
  _rect() {
    const sf = this._scale();
    const b = this.win.getContentBounds();
    const top = Math.round(TITLEBAR_H * sf);
    return {
      x: -EMU_PAD,
      y: top - EMU_PAD,
      w: Math.round(b.width * sf) + EMU_PAD * 2,
      h: Math.round((b.height - TITLEBAR_H) * sf) + EMU_PAD * 2,
      // El -EMU_PAD anterior se pega sobre la barra de título, y se deja que el agente de ventanas lo recorte (véase clipTop de agent.fit)
      clipTop: EMU_PAD,
    };
  }

  /**
   * @param {number} rounds Cuántas rondas consecutivas de ajuste (cuando cambia el tamaño de la ventana, cada ronda recalcula los bounds más recientes)
   */
  scheduleFit(rounds = 1) {
    if (!this.isOpen) return;
    if (this._fitTimer) clearTimeout(this._fitTimer);
    const run = async (left) => {
      await this.fitNow().catch(() => {});
      if (left > 1) {
        this._fitTimer = setTimeout(() => run(left - 1), 160);
      } else {
        this._fitTimer = null;
      }
    };
    this._fitTimer = setTimeout(() => run(Math.max(1, rounds)), 40);
  }

  _hwnd() {
    try {
      const buf = this.win.getNativeWindowHandle();
      const v = buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0));
      return v.toString();
    } catch (_) {
      return null;
    }
  }

  /**
   * Cambio horizontal/vertical (botón de girar de la barra de título) = cambiar de verdad el «panel físico» a horizontal o vertical.
   *
   * Por qué hay que hacerlo así (trampas ya pisadas):
   *   - Cambiar wm size: solo cambia la resolución lógica de Android, y el LCD físico del emulador sigue siendo vertical,
   *     Qt pega la imagen arriba a la izquierda -> imagen tumbada 90°, solo una franja, bordes negros alrededor y coordenadas de clic desplazadas;
   *   - Cambiar wm density: el tamaño del framebuffer no cambia, la imagen no llena, y al maximizar queda un gran espacio vacío a la derecha;
   *   - adb emu rotate: solo gira el contenido de la imagen, y el sistema sigue siendo vertical.
   * La única forma de obtener una pantalla horizontal «derecha + a pantalla completa» es cambiar hw.lcd.width/height a
   * 1280x720 y reiniciar el emulador. El reinicio tarda unos 30~60 segundos, así que aquí solo se hace una vez y se da un aviso claro.
   *
   * @param {(next:boolean)=>Promise<boolean>} [onRestart] Implementación del reinicio que inyecta la capa superior
   */
  async rotate(onRestart) {
    if (!this.isOpen) return this.state.landscape;
    const next = !this.state.landscape;
    this.setState({ tip: next ? 'Cambiando a horizontal (reiniciando el entorno Android, unos 30-60 segundos)…' : 'Volviendo a vertical (reiniciando el entorno Android, unos 30-60 segundos)…', ready: false });
    if (typeof onRestart === 'function') {
      const ok = await onRestart(next).catch(() => false);
      if (ok) {
        this.state.landscape = next;
        this._push();
        // El tamaño del panel cambió y la proporción de la ventana cambia con él; se ajusta en varias rondas hasta converger
        for (let i = 0; i < 5; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          await sleep(400);
          // eslint-disable-next-line no-await-in-loop
          await this.fitNow();
        }
        this.setState({ ready: true, tip: '' });
        return next;
      }
    }
    // Si no se inyectó la implementación del reinicio (o falla), se recurre al plan de density, con el que al menos se puede cambiar la disposición
    if (this.setOrientation) await this.setOrientation(next).catch(() => {});
    this.state.landscape = next;
    this.setState({ ready: true, tip: '' });
    return next;
  }

  /** Cuando hace falta, cambia a la orientación indicada (pantalla completa = horizontal, ventana = vertical) */
  async setLandscape(want) {
    if (!this.isOpen) return this.state.landscape;
    if (!!this.state.landscape === !!want) return this.state.landscape;
    return this.rotate();
  }

  toggleMaximize() {
    if (!this.isOpen) return;
    if (this.win.isMaximized()) this.win.unmaximize();
    else this.win.maximize();
    this.scheduleFit();
  }

  minimize() { if (this.isOpen) this.win.minimize(); }

  /**
   * Cierra la ventana. Por defecto detiene también esta aplicación Android (para ahorrar memoria), pero conserva el motor, y la próxima vez que se abra es instantáneo.
   *
   * El orden es importante: primero hay que «separar y ocultar» la ventana del emulador de la ventana anfitriona, y después destruir al anfitrión.
   * Al revés, Windows volvería a colgar del escritorio la subventana de otro proceso y mantendría su visibilidad original,
   * y en el escritorio del usuario aparecería de la nada una ventana negra "Android Emulator - apkstart5554".
   */
  close({ keepApp = false } = {}) {
    if (!this.isOpen) return;
    const win = this.win;
    const pkg = this.pkg;
    this._syncHook(false);
    if (!keepApp && pkg && this._onCloseApp) this._onCloseApp(pkg);
    this._selfClose = true;
    this.win = null;
    this.pkg = null;
    const done = () => {
      try { win.destroy(); } catch (_) { /* ignore */ }
      this._selfClose = false;
      this._closing = false;
      if (this._closedCb) this._closedCb(pkg);
    };
    Promise.resolve(this.agent && this.agent.park()).catch(() => {}).then(done, done);
  }

  onCloseApp(cb) { this._onCloseApp = cb; }
}

module.exports = { AppWindow, TITLEBAR_H };
