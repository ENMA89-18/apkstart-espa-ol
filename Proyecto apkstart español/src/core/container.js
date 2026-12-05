'use strict';
/**
 * Contenedor a nivel de aplicación (capa de cálculo puro)
 *
 * La base de ApkStart es una máquina virtual de sistema completo QEMU, y no puede, como WSA / Zhuoyitong, «cargar solo los pocos servicios del sistema que
 * necesita una App concreta» — el kernel de Linux, zygote y system_server deben arrancar enteros.
 * Pero lo «pesado» que percibe el usuario no viene de esos servicios residentes, sino de:
 *   1. Cada vez que se abre una App se vuelve a arrancar un Android completo (arranque en frío de 40~142 segundos, con CPU/disco al máximo);
 *   2. Todas las Apps abiertas antes se quedan en segundo plano consumiendo memoria, usando la red y manteniendo wakelocks;
 *   3. Cuando no hay ninguna App en primer plano, qemu sigue compitiendo por la CPU con el escritorio con prioridad Normal;
 *   4. La sincronización de archivos y el sondeo de notificaciones siguen funcionando aunque no haya ninguna App abierta.
 *
 * Aquí se convierte lo que de verdad se puede recortar en comandos orquestables y comprobables con pruebas unitarias:
 *   - El entorno solo se arranca una vez, y después «abrir una App» = am start + acoplar la ventana (de lo que se encarga Runtime.beginApp);
 *   - Al abrir una App nueva se detienen los procesos de las demás Apps de usuario, dejando solo el entorno de ejecución que necesita la actual;
 *   - Al cerrar la última App se pone Android en idle, se limpian los procesos en segundo plano y se baja la prioridad de qemu;
 *   - Los paquetes del sistema por defecto no se tocan en absoluto (detener GMS haría que las Apps que dependen de notificaciones push/inicio de sesión mostraran errores una y otra vez),
 *     y solo cuando el usuario activa expresamente el «recorte profundo» se desactiva un pequeño grupo de paquetes de segundo plano claramente inútiles.
 *
 * Este archivo no depende de adb / Electron: todo son funciones puras, lo que facilita las pruebas de regresión.
 */

/** No se pueden recortar en ningún caso: tocarlos provoca directamente pantalla negra en la interfaz o la caída de las aplicaciones */
const NEVER_TRIM = [
  'android',
  'com.android.systemui',
  'com.android.settings',
  'com.android.inputmethod.latin',
  'com.google.android.inputmethod.latin',
  'com.android.webview',
  'com.google.android.webview',
  'com.google.android.gms',
  'com.google.android.gsf',
  'com.android.providers.settings',
  'com.android.server.telecom',
];

/** Solo el «recorte profundo» los desactiva: estos paquetes solo hacen actualizaciones en segundo plano/fondos de pantalla/impresión, y detenerlos no afecta a abrir Apps */
const OPTIONAL_SYSTEM = [
  'com.android.vending',                    // Play Store (análisis de actualizaciones en segundo plano)
  'com.google.android.setupwizard',         // asistente de configuración inicial
  'com.android.printspooler',               // servicio de impresión
  'com.android.wallpapercropper',
  'com.android.dreams.basic',               // salvapantallas
  'com.android.providers.calendar',
  'com.android.providers.contacts',
  'com.android.managedprovisioning',
  'com.android.statementservice',
  'com.android.backupconfirm',
];

/** Paquetes que claramente pertenecen al sistema/framework: se omiten en el recorte de sesión para evitar matarlos por error */
const SYSTEM_PREFIXES = [
  'android', 'com.android.', 'com.google.android.',
  'com.qualcomm.', 'com.qti.', 'vendor.', 'com.mediatek.',
];

/** Solo los nombres de paquete Android legítimos pueden componerse dentro de un comando shell, para evitar inyecciones si la lista se contamina */
const SAFE_PKG = /^[A-Za-z][A-Za-z0-9_.]+$/;

function isSystemPackage(pkg) {
  const p = String(pkg || '').trim();
  if (!p) return true;
  if (!SAFE_PKG.test(p)) return true;
  return SYSTEM_PREFIXES.some((pre) => p === pre || p.startsWith(pre));
}

/**
 * Comandos de recorte que se ejecutan al iniciar una App.
 * @param {object} o
 * @param {string} o.pkg            paquete que se va a abrir ahora
 * @param {string[]} o.installed    paquetes de Apps de usuario ya instalados en este equipo (la lista del store)
 * @param {boolean} o.deep          recorte profundo (desactivar paquetes de segundo plano del sistema), por defecto false
 * @param {boolean} o.killBackground si de paso se limpian los procesos de caché en segundo plano, por defecto false
 *   (limpiar el segundo plano en la fase de inicio podría dañar una App que acaba de pasar a primer plano; la limpieza la hace el comando de espera de endApp)
 * @returns {{commands:string[], stopped:string[], disabled:string[], kept:string[]}}
 */
function buildSessionCommands({
  pkg, installed = [], deep = false, killBackground = false,
} = {}) {
  const target = SAFE_PKG.test(String(pkg || '').trim()) ? String(pkg).trim() : '';
  const commands = [];
  const stopped = [];
  const disabled = [];
  const kept = [];

  for (const raw of installed) {
    const p = String(raw || '').trim();
    if (!p || p === target || isSystemPackage(p) || NEVER_TRIM.includes(p)) {
      if (p) kept.push(p);
      continue;
    }
    stopped.push(p);
    commands.push(`am force-stop ${p}`);
  }

  // Limpia los procesos en segundo plano cacheados por el sistema (sin incluir el primer plano ni los servicios persistent),
  // de modo que «dejar solo la App actual» no sea solo hacer force-stop al nombre del paquete, sino devolver de verdad la memoria.
  if (killBackground) commands.push('am kill-all 2>/dev/null || true');

  if (deep) {
    for (const p of OPTIONAL_SYSTEM) {
      if (NEVER_TRIM.includes(p)) continue;
      disabled.push(p);
      commands.push(`pm disable-user --user 0 ${p} 2>/dev/null || true`);
    }
    // En redes con tarifa medida se prohíben los datos en segundo plano, para evitar que la tienda/la sincronización despierten el sistema continuamente
    commands.push('settings put global restricted_background_data 1 2>/dev/null || true');
  }

  return { commands, stopped, disabled, kept };
}

/**
 * Tras cerrar la última App, deja el contenedor «girando en vacío pero sin consumir recursos».
 * No se apaga ni se destruye el AVD: la próxima vez que se abra sigue siendo instantáneo, solo que antes se cede la CPU/memoria a Windows.
 */
function buildIdleCommands({ deep = false } = {}) {
  const commands = [
    'am kill-all 2>/dev/null || true',
    'dumpsys deviceidle force-idle 2>/dev/null || true',
  ];
  if (deep) commands.push('settings put global restricted_background_data 1 2>/dev/null || true');
  return commands;
}

/** Recuperarse del recorte profundo (se llama cuando el usuario desactiva el interruptor, para garantizar que se pueda revertir) */
function buildRestoreCommands() {
  return [
    ...OPTIONAL_SYSTEM.map((p) => `pm enable ${p} 2>/dev/null || true`),
    'settings put global restricted_background_data 0 2>/dev/null || true',
  ];
}

/**
 * Máquina de estados de sesión: decide en qué estado debe quedar el contenedor tras un launch/close.
 * Función pura, para verificar con facilidad casos límite como «cambio entre varias ventanas» y «cierre de la última ventana».
 */
function nextSessionState(active, event, pkg) {
  const set = new Set(active || []);
  if (event === 'open') set.add(pkg);
  else if (event === 'close') set.delete(pkg);
  return {
    active: [...set],
    hasApp: set.size > 0,
    foreground: event === 'open' ? pkg : (set.size ? [...set][set.size - 1] : null),
    idle: set.size === 0,
  };
}

/** Un resumen de una línea para el registro/diagnóstico */
function describeSession(state, plan) {
  const n = state.active.length;
  if (!n) return 'Contenedor inactivo (Android sigue residente pero con prioridad reducida, 0 procesos de aplicaciones)';
  return `Contenedor activo: ${n} ventanas de aplicaciones${plan && plan.stopped && plan.stopped.length
    ? `, se detuvieron ${plan.stopped.length} aplicaciones en segundo plano` : ''}`;
}

module.exports = {
  NEVER_TRIM, OPTIONAL_SYSTEM, SYSTEM_PREFIXES,
  isSystemPackage, buildSessionCommands, buildIdleCommands,
  buildRestoreCommands, nextSessionState, describeSession,
};
