'use strict';
/**
 * Autoadaptación al dispositivo / autodiagnóstico (base sin configuración)
 *
 * Objetivo: que en ninguna máquina el usuario tenga que ajustar ningún parámetro.
 *  - chooseProfile()  deduce los parámetros de inicio según la memoria física, la CPU, el disco, el estado de la aceleración y la versión de emulator;
 *  - planVariants()   da el plan de reintentos «degradando sucesivamente tras fallar el arranque» (GPU → aceleración → memoria → arranque en frío);
 *  - diagnose()       traduce el stderr en inglés de emulator a sugerencias de reparación aplicables;
 *  - shortPath()      trata las rutas de instalación con caracteres chinos/espacios (el QEMU de emulator es extremadamente sensible a las rutas no ASCII).
 *
 * Este módulo son funciones puras + detección de solo lectura: no escribe ajustes ni lanza Android, lo que facilita las pruebas unitarias.
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ASCII = /^[\x20-\x7e]*$/;
const isAsciiPath = (p) => ASCII.test(String(p || ''));

function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

/** Perfil de este equipo (de nivel de milisegundos, solo lectura) */
function hostInfo() {
  const totalMB = Math.round(os.totalmem() / 1048576);
  const freeMB = Math.round(os.freemem() / 1048576);
  const cores = Math.max(1, (os.cpus() || []).length || 2);
  const home = os.homedir();
  return {
    platform: process.platform,
    arch: process.arch,
    totalMB,
    freeMB,
    cores,
    home,
    homeAscii: isAsciiPath(home),
    tmp: os.tmpdir(),
    rdp: /RDP/i.test(String(process.env.SESSIONNAME || '')) || !!process.env.CLIENTNAME,
  };
}

/** Espacio libre (MB) de la unidad donde está la carpeta; si no se puede obtener devuelve 0 */
function freeDiskMB(dir) {
  try {
    let d = path.resolve(dir || '.');
    for (let i = 0; i < 6 && !fs.existsSync(d); i += 1) d = path.dirname(d);
    const st = fs.statfsSync(d);
    return Math.floor((st.bavail * st.bsize) / 1048576);
  } catch (_) {
    return 0;
  }
}

function versionNumbers(v) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

/**
 * Desde emulator 36.4.9, swiftshader_indirect se marca como obsoleto y se añade -gpu software.
 * En la 37.x, pasar swiftshader_indirect provoca fallo de inicialización de GL / salida directa (con grandes diferencias según el dispositivo).
 * Por eso hay que elegir los candidatos según la versión, y cada candidato debe tener una vía de retirada.
 */
function gpuCandidates(emulatorVersion) {
  const [major, minor, patch] = versionNumbers(emulatorVersion);
  const modern = major > 36 || (major === 36 && (minor > 4 || (minor === 4 && patch >= 9)));
  return modern
    // El orden es «la prioridad de intento del modo automático»:
    // 1) host        —— renderiza con la tarjeta gráfica real; es lo que menos CPU consume y lo más ágil;
    // 2) swangle     —— renderizado por software de ANGLE sobre SwiftShader. Es mucho más amable que el software/swiftshader a secas
    //                  con la capa de composición de Android WebView (el «pantalla negra al entrar en la interfaz principal tras pulsar aceptar» de
    //                  Hongguo/Douyin se debía a que el renderizado por software a secas no supera la composición de WebView), por eso va en segundo lugar;
    // 3) software    —— SwiftShader puro como respaldo: compatibilidad OK, pero la composición de WebView tiende a la pantalla negra, y solo se usa al final;
    // 4) swiftshader —— respaldo con el nombre antiguo.
    // Ojo: safeGpu (respaldo TCG con la aceleración desactivada) sigue usando software, para garantizar «lento pero lo más compatible».
    ? ['host', 'swangle', 'software', 'swiftshader']
    : ['host', 'swiftshader_indirect', 'swiftshader'];
}

/** Ruta corta 8.3 de Windows: con un nombre de usuario / carpeta de instalación en chino, emulator no encuentra los archivos */
/**
 * Especificación de pantalla. Con landscape=true da un panel realmente horizontal (1280x720).
 *
 * Por qué hay que cambiar el tamaño del panel y no wm size en tiempo de ejecución: el LCD del emulador es un «panel físico»,
 * y Qt abre la ventana según el tamaño del panel y pega la imagen arriba a la izquierda. Cambiar wm size en ejecución solo cambia la
 * resolución lógica de Android, y el panel físico sigue siendo vertical — el resultado es la imagen tumbada 90°, ocupando solo una franja arriba a la izquierda,
 * con grandes bordes negros alrededor y coordenadas de clic desplazadas. Solo cambiando hw.lcd.width/height de verdad a horizontal y reiniciando
 * se obtiene una pantalla horizontal «derecha + a pantalla completa».
 */
function lcdFor({ accelOk = true, crisp = true, landscape = false } = {}) {
  const base = accelOk && crisp ? { w: 720, h: 1280, dpi: 320 } : { w: 540, h: 960, dpi: 240 };
  return landscape ? { w: base.h, h: base.w, dpi: base.dpi } : base;
}

function shortPath(p) {
  if (process.platform !== 'win32' || !p || isAsciiPath(p)) return p;
  try {
    const out = execFileSync('cmd.exe', ['/d', '/s', '/c', `for %I in ("${p}") do @echo %~sI`], {
      encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const line = String(out).split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop();
    if (line && isAsciiPath(line) && fs.existsSync(line)) return line;
  } catch (_) { /* si 8.3 está desactivado se mantiene la ruta original */ }
  return p;
}

/**
 * Deduce los parámetros de inicio sin configuración.
 * Si el usuario indica explícitamente engine.memoryMB / cores / gpuMode en Ajustes, se toman como límite/sobrescritura,
 * pero ya no se hunde una máquina con poca memoria usando 4G/4 núcleos fijos solo porque «no se ha configurado».
 */
/**
 * Cuota de «contenedor ligero»: solo limita lo que más afecta a la sensación del anfitrión — el número de vCPU.
 *
 * La lógica antigua daba 4 núcleos a una máquina de 16, y los 4 hilos vCPU de qemu ocupaban los núcleos físicos de forma prolongada,
 * de modo que el escritorio de Windows, el ratón y el navegador solo podían pelear por las porciones de tiempo sobrantes, con el síntoma de «va lento en cuanto se abre».
 * En la práctica, ejecutar una App de Android con 2 vCPU ya sobra, y dar más solo ralentiza al anfitrión.
 *
 * La memoria y la resolución se dejan intencionadamente sin tocar: el límite de memoria ya es de 2~3G, y bajar la resolución haría cambiar la huella de la
 * instantánea quickboot, con un arranque en frío cada vez que se cambia de modo, lo cual no compensa.
 *
 * Función pura; cuando settings es null devuelve null (para que no cambie el comportamiento de los llamadores antiguos / las pruebas unitarias).
 */
function liteProfile({ host = hostInfo(), engine = {} } = {}) {
  if (engine && engine.liteMode === false) return null;
  const cores = engine && engine.resourceMode === 'save'
    ? 2
    // La lógica antigua era floor(núcleos/4) y luego limitar a 2~3 — una máquina de 8 núcleos solo daba 2 vCPU, y la decodificación de vídeo por software
    // (de aplicaciones como Hongguo/Douyin) iba como una presentación de diapositivas. Ahora es «la mitad de los núcleos físicos, con tope 4»:
    // 8 núcleos dan 4 y 4 núcleos dan 2; el escritorio sigue teniendo núcleos de sobra y el vídeo también tiene suficiente.
    : clamp(Math.floor((host.cores || 2) / 2), 2, 4);
  return { cores, priority: 'below' };
}

function chooseProfile({
  host = hostInfo(), accel, emulatorVersion = '', diskMB = 0,
  port = 5554, adbPort = 5044, overrides = {}, settings = null,
} = {}) {
  const accelOk = !!(accel && accel.ok);
  // 3 GB bastan para Android 14 y las aplicaciones habituales; más solo aumenta el consumo de memoria y el tamaño de la instantánea quickboot
  let memoryMB = clamp(Math.floor((host.totalMB * 0.22) / 256) * 256, 2048, 3072);
  // Modo «ahorro de recursos»: con cargas ligeras como ver vídeos/leer novelas no hacen falta 3G, y se baja el tope a 2G.
  // El efecto directo es que la memoria residente de qemu baja unos 1 GB y la instantánea quickboot también 1 GB menos (y el disco se beneficia al sincronizar).
  // Solo se acota cuando el usuario no indicó la memoria a mano; el valor manual siempre tiene prioridad.
  const rmode = settings && settings.engine && settings.engine.resourceMode;
  if (rmode === 'save' && !overrides.memoryMB) {
    memoryMB = clamp(memoryMB, 2048, 2048);
  }
  // Si la memoria física disponible no basta se baja; Android 14 necesita al menos 2G, y por debajo de eso solo puede ejecutarse lentamente con TCG
  if (host.freeMB && host.freeMB < memoryMB + 1024) {
    memoryMB = Math.max(2048, Math.floor((host.freeMB * 0.5) / 256) * 256);
  }
  if (overrides.memoryMB) memoryMB = clamp(Number(overrides.memoryMB) || memoryMB, 1536, 8192);

  let cores = clamp(Math.floor(host.cores / 2), 2, 4);
  if (overrides.cores) cores = clamp(Number(overrides.cores) || cores, 1, 8);
  // Solo cuando el usuario no indicó el número de núcleos a mano lo acota el modo ligero; el valor manual siempre tiene prioridad
  const lite = settings ? liteProfile({ host, engine: settings.engine || {} }) : null;
  if (lite && !overrides.cores) cores = Math.min(cores, lite.cores);

  const disk = diskMB || freeDiskMB(host.tmp);
  // Capacidad de /data: la propia aplicación, los paquetes de recursos de los juegos y sus «paquetes de actualización» ocupan este espacio, y 4 GB se llena con demasiada facilidad
  // (el síntoma es que al actualizar dentro de la aplicación avisa de «espacio en disco insuficiente»). Por defecto se dan 6/8 GB según el espacio libre del disco,
  // y el usuario también puede indicarlo directamente en Ajustes (al aumentarlo, la próxima vez que arranque se amplía en el sitio, sin perder datos).
  const wantGB = Number((settings && settings.engine && settings.engine.dataPartitionGB) || 0);
  const autoDataMB = disk && disk < 12288 ? 4096 : 6144;
  const dataMB = wantGB > 0 ? clamp(Math.round(wantGB * 1024), 2048, 65536) : autoDataMB;

  const gpus = gpuCandidates(emulatorVersion);
  const gpu = overrides.gpuMode && gpus.includes(overrides.gpuMode) ? overrides.gpuMode : gpus[0];

  // Resolución de renderizado: con auto se elige según el estado de la aceleración (la emulación por software baja a 540x960 para asegurar la fluidez)
  // La orientación horizontal tiene prioridad: la decide el «tamaño del panel físico», que hay que escribir en el AVD y reiniciar para que surta efecto,
  // así que aquí primero se fija la orientación según settings.display.landscape y luego se superpone renderSize.
  const wantLandscape = !!(settings && settings.display && settings.display.landscape);
  const wantLcd = String((settings && settings.engine && settings.engine.renderSize) || 'auto');
  const lcd = /^\d{3,4}x\d{3,4}$/.test(wantLcd)
    ? (() => {
      const [w0, h0] = wantLcd.split('x').map(Number);
      // Si la resolución indicada explícitamente por el usuario no coincide con la orientación actual, se corrige según la orientación (en horizontal se toma el lado largo como ancho)
      const long = Math.max(w0, h0);
      const short = Math.min(w0, h0);
      const w = wantLandscape ? long : short;
      const h = wantLandscape ? short : long;
      return { w, h, dpi: short <= 540 ? 240 : (short <= 720 ? 320 : 420) };
    })()
    : lcdFor({ accelOk, landscape: wantLandscape });

  return {
    memoryMB,
    cores,
    heapMB: memoryMB >= 3072 ? 384 : 256,
    dataMB,
    lcd,
    gpu,
    gpuCandidates: gpus,
    accel: accelOk ? 'auto' : 'off',
    accelOk,
    port,
    adbPort,
    snapshot: true,
    lite: !!lite,
    // La emulación pura por software sin aceleración sí puede arrancar en Windows, pero el arranque en frío de Android 14 puede tardar 5-10 minutos
    bootTimeoutMs: accelOk ? 240000 : 600000,
    emulatorVersion,
    host,
  };
}

/**
 * Convierte los ajustes de usuario de «Parámetros avanzados» en overrides.
 * 0 / auto / sin configurar se consideran siempre «no sobrescribir», y se sigue por la deducción automática;
 * solo surte efecto cuando el usuario desactiva expresamente la memoria automática y rellena un valor concreto.
 */
function overridesFromSettings(engine = {}) {
  const e = engine || {};
  const manual = e.autoMemory === false;
  return {
    memoryMB: manual ? Number(e.memoryMB) || 0 : 0,
    cores: manual ? Number(e.cores) || 0 : 0,
    gpuMode: e.gpuMode && e.gpuMode !== 'auto' ? e.gpuMode : '',
  };
}

/**
 * Entrada unificada para mostrar / diagnosticar: calcula, sin iniciar Android, parámetros coincidentes con los del arranque real.
 * Antes la página de ajustes llamaba directamente a chooseProfile() (sin versión ni estado de aceleración), y en equipos con la 37.x
 * mostraba por error los obsoletos swiftshader_indirect / emulación por software, que no coincidían con los parámetros realmente en uso.
 */
function autoProfile({ settings = {}, accel, emulatorVersion = '', diskMB = 0, port = 5554, adbPort = 5044 } = {}) {
  return chooseProfile({
    accel, emulatorVersion, diskMB, port, adbPort, settings,
    overrides: overridesFromSettings(settings && settings.engine),
  });
}

/**
 * Matriz de reintentos tras un fallo: de la «óptima» a la «más conservadora», como máximo 4 veces.
 * Sucesivamente: cambiar el backend de GPU → desactivar la aceleración por hardware y usar TCG → bajar la memoria y forzar un arranque en frío que borre la instantánea.
 */
function planVariants(profile) {
  const out = [];
  const gpus = profile.gpuCandidates || [];
  const firstGpu = profile.gpu || gpus[0] || 'software';
  const safeGpu = gpus.find((g) => /software|swiftshader/.test(g)) || firstGpu;
  const ordered = [firstGpu, ...gpus.filter((g) => g !== firstGpu && /swiftshader|swangle/.test(g))].slice(0, 2);
  for (const gpu of ordered) {
    out.push({ ...profile, gpu, label: `${gpu} / ${profile.accel === 'auto' ? 'aceleración por hardware' : 'emulación por software'}`, wipe: false, snapshot: true });
  }
  out.push({
    ...profile,
    gpu: safeGpu,
    accel: 'off',
    label: 'Emulación por software sin aceleración (lenta, pero la más compatible)',
    wipe: false,
    snapshot: false,
  });
  out.push({
    ...profile,
    gpu: safeGpu,
    accel: 'off',
    memoryMB: 2048,
    cores: 2,
    dataMB: Math.min(profile.dataMB, 2048),
    label: 'Arranque en frío conservador (memoria mínima + borrar instantánea)',
    // Aquí **de ningún modo se puede** hacer wipe: antes estaba escrito wipe:true, y cuando el disco se llena todos los intentos fallan,
    // por lo que los reintentos consecutivos «limpiaban la instantánea + limpiaban los datos» incluso de las aplicaciones instaladas y las partidas guardadas del usuario —
    // así fue como ocurrió el caso de «el disco se llenó y al abrir ApkStart habían desaparecido todas las aplicaciones».
    // Cuando hace falta reconstruir userdata, lo decide por su cuenta ensureDataPartition (que solo reconstruye cuando la imagen está dañada),
    // y no depende del -wipe-data de los parámetros de inicio.
    wipe: false,
    snapshot: false,
    lastResort: true,
  });
  // Deduplicación (la misma combinación gpu/accel/wipe no se prueba dos veces) — pero «el último nivel» debe conservarse:
  // es el único plan que «no carga la instantánea», y en una máquina con poca memoria puede tener parámetros exactamente iguales a los del nivel anterior.
  const seen = new Set();
  return out.filter((v) => {
    const k = `${v.gpu}|${v.accel}|${!!v.wipe}|${v.memoryMB}|${v.snapshot !== false ? 'snap' : 'nosnap'}|${v.lastResort ? 'last' : ''}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Detecta un par de puertos libres (el puerto de consola de emulator + el de registro de adb deben ser un par/impar adyacentes) */
function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

async function freePortPair(start = 5554) {
  for (let p = start; p <= start + 40; p += 2) {
    // eslint-disable-next-line no-await-in-loop
    if (await isPortFree(p) && await isPortFree(p + 1)) return p;
  }
  return start;
}

/**
 * Puerto del adb server: fijo, sin reutilizar sondeos.
 * Antes era "buscar un puerto libre hacia arriba desde 5044", pero el propio adb server es un proceso residente que ocupa ese puerto,
 * así que cada vez que se iniciaba ApkStart aparecía un adb server más (en una sesión se midieron 6),
 * y además el puerto cambiaba continuamente, y en el siguiente inicio, al intentar tomar el control del emulador anterior, no coincidía.
 * 5044 es el puerto dedicado de ApkStart (el adb del propio usuario está en 5037), y se fija directamente.
 */
async function freeAdbPort(start = 5044) {
  return Number(process.env.APKSTART_ADB_PORT) || start;
}

/**
 * Huella de configuración: solo cuando cambian «imagen / partición de datos / versión del motor» se invalida la instantánea.
 * Intencionadamente no incluye GPU, método de aceleración ni memoria — son parámetros que los reintentos automáticos cambian con frecuencia,
 * y si se incluyeran harían que cada reintento disparase -wipe-data, vaciando las aplicaciones ya instaladas del usuario.
 */
/**
 * La «huella de configuración» de la instantánea quickboot: solo estos cambios invalidan la instantánea antigua (tras cargarla, pantalla negra/no arranca).
 *
 * Intencionadamente **no incluye dataMB**: tras ampliar la partición de datos la instantánea antigua sigue siendo utilizable (qemu la volverá a montar
 * con el nuevo tamaño de partición), y meterlo en la huella tendría la consecuencia de «el usuario solo quería ampliar, y resulta que la instantánea se invalida + arranque en frío +
 * se borran los datos» — se comprobó una vez en la práctica, con el coste de perder todas las aplicaciones del equipo.
 */
function snapshotKey(plan, imageDir) {
  return crypto.createHash('sha1').update([
    imageIdentity(imageDir), plan.emulatorVersion || '', plan.api || '', plan.tag || '',
  ].join('|')).digest('hex').slice(0, 16);
}

/**
 * La «identidad» de la imagen del sistema: solo se conserva la parte posterior a `system-images/...`.
 *
 * Da igual en qué unidad esté la imagen; la misma imagen en otra carpeta no debe tomarse por «se cambió de imagen» —
 * si no, cuando el usuario pasa el entorno de la unidad C a la D (algo que nosotros mismos recomendamos en Ajustes),
 * el sysdir del AVD no coincide con la ruta nueva → se juzga que la imagen cambió → -wipe-data → se pierden todas las aplicaciones instaladas.
 * Esta trampa se pisa de verdad en la práctica, así que en los dos sitios (configuración del AVD, huella de la instantánea) hay que usar la identidad y no la ruta absoluta.
 */
function imageIdentity(dir) {
  const p = String(dir || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const i = p.indexOf('system-images/');
  if (i >= 0) return p.slice(i);
  return p.split('/').slice(-3).join('/');
}

const RULES = [
  {
    code: 'ACCESS_VIOLATION',
    // En Windows emulator/qemu termina con 0xC0000005 (decimal 3221225477):
    // en la práctica es frecuente cuando «el controlador de la tarjeta gráfica / el backend Vulkan se cae justo cuando el guest va a arrancar»,
    // y no tiene que ver con la CPU, la memoria ni la imagen (en la misma máquina, cambiar a -gpu software suele bastar).
    // Debe ir antes de GPU_INIT: el registro del fallo suele llevar también información de inicialización del renderizado, y juzgar primero el fallo es más preciso.
    re: /emulator exit 3221225477|exit code 3221225477|0xC0000005|STATUS_ACCESS_VIOLATION/i,
    title: 'Fallo del motor de renderizado (0xC0000005, violación de acceso)',
    hint: 'Se reintentó automáticamente con un motor de renderizado más conservador y se recordará para no probar primero este otro la próxima vez. '
      + 'Si se repite, actualiza el controlador de la tarjeta gráfica; o bien baja la calidad de imagen en Ajustes → Rendimiento y recursos y desactiva el escritorio remoto o el paso directo de GPU a máquinas virtuales, y vuelve a probar.',
  },
  {
    code: 'GPU_INIT',
    // Solo se hace coincidir en contexto de «fallo»: en un registro normal también aparecen las cadenas Vulkan/EGL/ANGLE, y no se pueden juzgar por error como error fatal
    re: /Failed to initialize GL emulation|Could not initialize (OpenGL|emulated framebuffer)|Failed to create .*GLES|EGL_(BAD|NOT_INITIALIZED|CONTEXT_LOST)|Failed to (load|initialize) .*vulkan|vulkan.*(failed|error)|ANGLE.*(fail|error)/i,
    title: 'Error al inicializar el motor de renderizado de la tarjeta gráfica',
    hint: 'Se cambió automáticamente a renderizado por software y se reintentó. Si sigue fallando, actualiza el controlador de la tarjeta gráfica o desactiva el escritorio remoto o el paso directo de GPU a máquinas virtuales y vuelve a probar.',
  },
  {
    code: 'GPU_MODE',
    re: /Unknown option|invalid .*-gpu|Unrecognized .*gpu|Unsupported gpu/i,
    title: 'El entorno actual no admite este modo de GPU',
    hint: 'Se eligió automáticamente un modo de GPU compatible según la versión del entorno y se reintentó (las versiones antiguas usan swiftshader_indirect; las nuevas, software).',
  },
  {
    code: 'ACCEL',
    re: /x86_64 emulation currently requires hardware acceleration|acceleration.*not (installed|available|supported)|WHPX.*(not|failed)|AEHD.*(not|failed)|ERROR_ACCESS_DENIED|加速.*不可用|aceleraci[oó]n.*no disponible/i,
    title: 'Aceleración por hardware no disponible',
    hint: 'Se volvió automáticamente a la emulación por software (el primer arranque será notablemente más lento). Para un uso fluido, marca «Plataforma de máquina virtual» en «Características de Windows» o instala el controlador AEHD y reinicia.',
  },
  {
    code: 'MEMORY',
    re: /Cannot allocate memory|not enough memory|commit charge|Failed to allocate|out of memory|内存不足|memoria insuficiente|error de asignaci[oó]n de memoria/i,
    title: 'Error de asignación de memoria',
    hint: 'Se redujeron automáticamente la memoria y los núcleos asignados a Android. Cierra los programas que consuman mucha memoria y vuelve a intentarlo.',
  },
  {
    code: 'PORT_BUSY',
    re: /port.*(in use|busy)|Address already in use|bind.*failed|Failed to (setup|bind) .*console/i,
    title: 'Puerto del emulador ocupado',
    hint: 'Se cambió automáticamente a un puerto libre. Si se repite, cierra otros emuladores como Nox, MuMu o BlueStacks, o reinicia el equipo.',
  },
  {
    code: 'AVD_LOCK',
    re: /already running|lock file|\.lock|AVD is in use|emulator is running/i,
    title: 'Quedó un archivo de bloqueo de la ejecución anterior',
    hint: 'Se limpió automáticamente el archivo de bloqueo del AVD y se volvió a iniciar.',
  },
  {
    code: 'IMAGE',
    re: /system\.img.*(missing|not found|corrupt)|kernel-ranchu.*(missing|not found)|invalid magic|Failed to open .*\.img|APEX.*(fail|error|loop)|boot loop|verity.*fail/i,
    title: 'Imagen del sistema ausente o dañada / incompatible con los datos de usuario antiguos',
    hint: 'Se reinició automáticamente con datos de usuario limpios. Si sigue fallando, elimina la imagen en «Entorno de ejecución» y descárgala de nuevo.',
  },
  {
    code: 'DLL',
    re: /0xc0000135|STATUS_DLL_NOT_FOUND|missing DLL|Qt6.*not found|MSVCP140|VCRUNTIME|无法启动此程序|no se puede iniciar este programa|The code execution cannot proceed/i,
    title: 'Un antivirus eliminó componentes del entorno o falta la biblioteca VC++',
    hint: 'Añade la carpeta de ApkStart a la lista blanca del antivirus, vuelve a descomprimir el paquete de instalación e instala la biblioteca de Microsoft VC++ 2015-2022.',
  },
  {
    code: 'DISK_FULL',
    re: /No space left|disk full|not enough space|磁盘空间不足|espacio en disco insuficiente/i,
    title: 'Espacio en disco insuficiente; no se puede iniciar Android',
    hint: 'Cambia la carpeta del entorno (Ajustes → Integración con el sistema → Carpeta de datos del entorno) a una unidad con espacio suficiente, '
      + 'o desactiva «Conservar la instantánea de inicio rápido» / reduce la partición de datos en Ajustes. Los datos de Android no se borrarán automáticamente.',
  },
  {
    code: 'NON_ASCII',
    re: /Unicode|non-ASCII|路径.*(无效|找不到)|ruta.*(no v[aá]lida|no se encuentra)|cannot find the path/i,
    title: 'La ruta de instalación contiene caracteres chinos o especiales',
    hint: 'Se cambió automáticamente a la ruta corta de Windows. Si sigue fallando, mueve ApkStart a una carpeta con nombre solo en inglés (por ejemplo C:\\ApkStart).',
  },
  {
    // Tras un cierre forzado anterior, en el directorio del AVD quedan hardware-qemu.ini.lock / multiinstance.lock,
    // y el emulador se niega siempre a arrancar, dando un mensaje que se malinterpreta fácilmente como un problema de CPU. Debe ir antes de la regla de CPU.
    code: 'AVD_LOCK',
    re: /Running multiple emulators with the same AVD|AVD .*is already running|hardware-qemu\.ini\.lock/i,
    title: 'La ejecución anterior no terminó correctamente y quedó un archivo de bloqueo',
    hint: 'ApkStart limpiará automáticamente el bloqueo residual y lo reintentará; si se repite, comprueba si otro emulador está usando el mismo entorno.',
  },
  {
    code: 'CPU_FEATURE',
    re: /host doesn't support requested feature|CPUID.*not supported|unsupported CPU|missing.*(AVX|SSE4|xsave)/i,
    title: 'La CPU no tiene el conjunto de instrucciones que exige el entorno',
    hint: 'En algunas CPU antiguas este aviso es solo una advertencia y el sistema aún arranca; si de verdad no arranca, actualiza el motor en «Entorno de ejecución» a una versión antigua compatible o usa un equipo con VT-x/AVX.',
  },

  {
    code: 'SNAPSHOT',
    re: /snapshot|Quick Boot|ram\.img|Saving state/i,
    title: 'Instantánea de inicio rápido dañada',
    hint: 'Se descartó automáticamente la instantánea antigua y se hizo un arranque en frío; la próxima salida normal volverá a generar la instantánea.',
  },
];

/** Traduce el registro a {code,title,hint}, para mostrarlo en la interfaz y para las decisiones de reintento automático */
function diagnose(lines) {
  const text = (Array.isArray(lines) ? lines.join('\n') : String(lines || '')).slice(-24000);
  for (const r of RULES) {
    if (r.re.test(text)) return { code: r.code, title: r.title, hint: r.hint };
  }
  return {
    code: 'UNKNOWN',
    title: 'El entorno no pudo completar el arranque',
    hint: 'Se reintentó automáticamente con varias combinaciones de parámetros. Puedes pulsar «Exportar informe de diagnóstico» y enviar el registro al autor para localizar el problema.',
  };
}

/** Un resumen de una línea legible para humanos, que se pone en la página de ajustes para que los usuarios avanzados sepan qué se eligió automáticamente */
function describeProfile(p) {
  return `Auto: ${(p.memoryMB / 1024).toFixed(1)}GB de memoria · ${p.cores} núcleos · ${p.gpu} renderizado · `
    + `${p.accelOk ? 'aceleración por hardware' : 'emulación por software'} · ${p.snapshot ? 'instantánea bajo demanda' : 'arranque en frío'}`
    + `${p.lite ? ' · contenedor ligero' : ''} · puerto ${p.port}`;
}

/** Exporta el informe de diagnóstico (texto plano, cómodo para enviar por correo/pegar en un issue) */
function writeReport({ dataDir, profile, logLines = [], extra = {} }) {
  const dir = path.join(dataDir, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `diagnostic-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`);
  const d = diagnose(logLines);
  const body = [
    'Informe de diagnóstico de ApkStart',
    `Generado: ${new Date().toLocaleString()}`,
    '',
    '== Equipo ==',
    JSON.stringify(hostInfo(), null, 2),
    '',
    '== Configuración automática ==',
    JSON.stringify(profile || {}, null, 2),
    describeProfile(profile || chooseProfile()),
    '',
    '== Diagnóstico ==',
    `${d.code}: ${d.title}`,
    d.hint,
    '',
    '== Información adicional ==',
    JSON.stringify(extra, null, 2),
    '',
    '== Registro del entorno (últimas 300 líneas) ==',
    ...(Array.isArray(logLines) ? logLines.slice(-300) : String(logLines || '').split('\n')),
  ].join('\n');
  fs.writeFileSync(file, body, 'utf8');
  return { file, diagnosis: d };
}

/**
 * Detecta si está instalada la biblioteca de ejecución de Microsoft VC++ 2015-2022 x64.
 * El emulador de Android (Qt6) y qemu dependen de ella; si falta, en «otros equipos» directamente no arrancan
 * (dan 0xc0000135 / falta MSVCP140). En la versión instalada ya integramos vc_redist.x64.exe,
 * y aquí solo se detecta, para dar un aviso claro antes del inicio y una entrada de instalación en un clic.
 */
function vcRedistOk() {
  if (process.platform !== 'win32') return true;
  // Primero se miran las DLL: msvcp140 / vcruntime140 son justo los dos archivos de los que dependen realmente Qt6 y qemu.
  // Decidir por archivos evita lanzar reg.exe (algunos antivirus lo bloquean y además ralentiza la autocomprobación cada 60 s),
  // y tampoco da el falso aviso de «no instalado» porque una herramienta de limpieza haya borrado una clave del registro.
  const sys = path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32');
  try {
    if (fs.existsSync(path.join(sys, 'msvcp140.dll'))
      && fs.existsSync(path.join(sys, 'vcruntime140.dll'))) return true;
  } catch (_) { /* se recurre al registro como respaldo */ }

  const key = 'HKLM\\SOFTWARE\\Microsoft\\VisualStudio\\14.0\\VC\\Runtimes\\x64';
  for (const k of [key, key.replace('SOFTWARE\\', 'SOFTWARE\\WOW6432Node\\')]) {
    try {
      const out = execFileSync('reg', ['query', k, '/v', 'Installed'],
        { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      if (/Installed\s+REG_DWORD\s+0x1/i.test(out)) return true;
    } catch (_) { /* la clave no existe = no instalado */ }
  }
  return false;
}

module.exports = {
  hostInfo, freeDiskMB, isAsciiPath, shortPath, lcdFor, liteProfile,
  versionNumbers, gpuCandidates, chooseProfile, planVariants,
  overridesFromSettings, autoProfile,
  freePortPair, freeAdbPort, snapshotKey, imageIdentity,
  diagnose, describeProfile, writeReport, vcRedistOk,
};
