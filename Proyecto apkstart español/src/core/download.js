'use strict';
/**
 * Descargador: admite redirecciones, reanudación, devolución de llamada de progreso y verificación SHA-256
 * Solo depende de http/https, y se puede usar tanto en el proceso principal como en pruebas de Node puro.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { URL } = require('url');

const UA = 'ApkStart/0.2 (Windows; +https://github.com/apkstart)';

function openStream(url, { method = 'GET', headers = {}, redirects = 0 } = {}) {
  return new Promise((resolve, reject) => {
    if (redirects > 6) return reject(new Error('Demasiadas redirecciones'));
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.request(url, {
      method,
      timeout: 30000,
      headers: { 'User-Agent': UA, 'Accept-Encoding': 'identity', ...headers },
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).href;
        return resolve(openStream(next, { method, headers, redirects: redirects + 1 }));
      }
      resolve(res);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('Tiempo de conexión agotado')); });
    req.end();
  });
}

async function head(url) {
  try {
    const res = await openStream(url, { method: 'HEAD' });
    res.resume();
    return {
      status: res.statusCode,
      size: Number(res.headers['content-length']) || 0,
      type: res.headers['content-type'] || '',
    };
  } catch (e) {
    return { status: 0, size: 0, error: e.message };
  }
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (c) => h.update(c));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}

/**
 * Descarta todos los restos que deja una descarga fallida (archivo a medias + archivo auxiliar de bloques).
 *
 * La causa raíz de la «descarga repetida sin parar»: antes todas las rutas de fallo solo lanzaban una excepción sin borrar el archivo, y en tmp se quedaba
 * siempre un zip a medias + .chunks.json. La siguiente vez, al ver el archivo ya existente, se reanudaba con Range, y
 * en cuanto el tamaño total que daba el servidor/la fuente o el modo de bloques no coincidía con el anterior, no se podían ensamblar los bytes correctos → fallaba otra vez →
 * dejaba otro trozo... y cada vez que se abría se volvía a descargar el mismo paquete. La reanudación en sí no es un error, pero debe limitarse a los casos «confirmados
 * como reanudables»; en cuanto esta vez se juzga como fallo, todo el paquete se invalida y la próxima vez se empieza limpio.
 */
function discardPartial(dest) {
  for (const p of [dest, `${dest}.chunks.json`, `${dest}.part`]) {
    try { fs.rmSync(p, { force: true }); } catch (_) { /* si está en uso, se deja */ }
  }
}

/**
 * Descarga a un archivo local (con reanudación automática).
 * @param {string} url
 * @param {string} dest
 * @param {object} opt { onProgress({got,total,percent,speed}), signal, expectSha256, timeoutMs }
 */
async function download(url, dest, opt = {}) {
  const { onProgress = () => {}, signal, expectSha256, retries = 2 } = opt;
  fs.mkdirSync(path.dirname(dest), { recursive: true });

  let attempt = 0;
  try {
  for (;;) {
    attempt++;
    const existing = fs.existsSync(dest) ? fs.statSync(dest).size : 0;
    const headers = {};
    if (existing > 0) headers.Range = `bytes=${existing}-`;

    // eslint-disable-next-line no-await-in-loop
    const res = await openStream(url, { headers });

    if (res.statusCode === 416) {
      res.resume();
      // Ya descargado por completo
      break;
    }
    if (res.statusCode !== 200 && res.statusCode !== 206) {
      res.resume();
      if (attempt <= retries) { await new Promise((r) => setTimeout(r, 1500)); continue; }
      discardPartial(dest);   // reintentos agotados: no dejar el archivo dañado para que la próxima reanudación lo use
      throw new Error(`Error de descarga HTTP ${res.statusCode}: ${url}`);
    }

    const total = res.statusCode === 206
      ? existing + (Number(res.headers['content-length']) || 0)
      : Number(res.headers['content-length']) || 0;

    if (res.statusCode === 200 && existing > 0) {
      // El servidor no admite reanudación, se escribe desde el principio
      fs.rmSync(dest, { force: true });
    }

    try {
      await new Promise((resolve, reject) => {
        const startSize = res.statusCode === 206 ? existing : 0;
        let got = startSize;
        let lastTick = Date.now();
        let lastBytes = got;
        const ws = fs.createWriteStream(dest, { flags: startSize > 0 ? 'a' : 'w' });

        // Igual que en la descarga por bloques: hay que garantizar que la promise siempre se resuelva (settle).
        // Cuando la conexión se queda en silencio (bloqueada/limitada), res no emite ni end ni error, pipe nunca llega a finish,
        // y toda la descarga se queda colgada aquí; el usuario ve la barra de progreso quieta y sin ningún error.
        const idleMs = Number(opt.idleMs) > 0 ? Number(opt.idleMs) : 30000;
        let settled = false;
        let idle = null;
        const finish = (err) => {
          if (settled) return;
          settled = true;
          if (idle) clearTimeout(idle);
          try { ws.destroy(); } catch (_) { /* ignore */ }
          if (err) reject(err); else resolve();
        };
        const kick = () => {
          if (settled) return;
          if (idle) clearTimeout(idle);
          idle = setTimeout(() => {
            res.destroy();
            finish(new Error('Conexión estancada (mucho tiempo sin datos)'));
          }, idleMs);
        };
        kick();

        const onAbort = () => { res.destroy(new Error('Cancelado')); };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        res.on('data', (c) => {
          got += c.length;
          kick();
          const now = Date.now();
          if (now - lastTick > 400) {
            const speed = (got - lastBytes) / ((now - lastTick) / 1000);
            lastTick = now;
            lastBytes = got;
            onProgress({
              got, total,
              percent: total ? Math.min(100, (got / total) * 100) : 0,
              speed,
              eta: total && speed > 0 ? Math.max(0, (total - got) / speed) : null,
            });
          }
        });
        res.pipe(ws);
        ws.on('finish', () => finish());
        ws.on('error', (e) => finish(e));
        res.on('error', (e) => finish(e));
        res.on('close', () => { if (!res.complete) finish(new Error('Conexión interrumpida')); });
      });
    } catch (e) {
      discardPartial(dest);   // interrupción / tiempo agotado / fallo de escritura: dejar el archivo a medias solo haría que la próxima reanudación siguiera fallando
      throw e;
    }

    break;
  }

  // Cierre: asegura que la barra de progreso llegue al 100 %
  const finalSize = fs.existsSync(dest) ? fs.statSync(dest).size : 0;
  onProgress({ got: finalSize, total: finalSize, percent: 100, speed: 0, eta: 0 });

  if (expectSha256) {
    const actual = await sha256File(dest);
    if (actual.toLowerCase() !== expectSha256.toLowerCase()) {
      discardPartial(dest);
      throw new Error(`Error de verificación: se esperaba ${expectSha256.slice(0, 12)}… y se obtuvo ${actual.slice(0, 12)}…`);
    }
  }
  return { file: dest, size: fs.statSync(dest).size };
  } catch (e) {
    // Si openStream hace reject directamente (conexión rechazada / fallo de DNS / tiempo agotado), no entra en el tramo
    // try/catch de la escritura — se cubre de forma unificada en el nivel más externo: cualquier excepción descarta primero los restos.
    discardPartial(dest);
    throw e;
  }
}

/**
 * Descarga por bloques en paralelo (exclusiva para archivos grandes).
 * Una sola conexión TCP en algunos espejos se limita a decenas de KB/s, y los bloques concurrentes mejoran notablemente el rendimiento real.
 * Solo se paraleliza cuando «el archivo de destino no existe»; si ya hay un archivo parcial, se vuelve a la reanudación de un solo flujo, para evitar perder el estado de los bloques.
 */
async function downloadParallel(url, dest, opt = {}) {
  const {
    connections = 8,
    onProgress = () => {},
    minChunk = 1024 * 1024,
    retries = 3,
  } = opt;

  // Ya hay un archivo parcial → se entrega a la reanudación de un solo flujo
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    return download(url, dest, opt);
  }

  // Se detecta si admite Range
  let total = 0;
  let supportsRange = false;
  try {
    const probe = await openStream(url, { headers: { Range: 'bytes=0-0' } });
    const cr = probe.headers['content-range'];
    if (probe.statusCode === 206 && cr) {
      supportsRange = true;
      total = Number(/\/(\d+)$/.exec(cr)[1]) || 0;
    } else {
      total = Number(probe.headers['content-length']) || 0;
    }
    probe.destroy();
  } catch (_) { /* si falla la detección, se usa un solo flujo */ }

  if (!supportsRange || !total || total < minChunk * 2) {
    return download(url, dest, opt);
  }

  const n = Math.max(1, Math.min(connections, Math.ceil(total / minChunk)));
  const per = Math.ceil(total / n);
  const idleMs = Number(opt.idleMs) > 0 ? Number(opt.idleMs) : 20000;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.rmSync(dest, { force: true });

  // Primero se crea un archivo vacío y se posiciona en el último byte, para que los write posteriores no se salgan de rango
  const fd = fs.openSync(dest, 'w');
  fs.ftruncateSync(fd, total);

  const chunks = Array.from({ length: n }, (_, i) => {
    const start = i * per;
    const end = Math.min(total - 1, start + per - 1);
    return { start, end, pos: start, done: false, tries: 0 };
  });

  let got = 0;
  let lastTick = Date.now();
  let lastBytes = 0;
  const tick = () => {
    const now = Date.now();
    if (now - lastTick < 400) return;
    const speed = (got - lastBytes) / ((now - lastTick) / 1000);
    lastTick = now;
    lastBytes = got;
    onProgress({
      got, total,
      percent: Math.min(100, (got / total) * 100),
      speed,
      eta: speed > 0 ? Math.max(0, (total - got) / speed) : null,
    });
  };

  const fetchChunk = async (c) => {
    const res = await openStream(url, { headers: { Range: `bytes=${c.pos}-${c.end}` } });
    if (res.statusCode !== 206) {
      res.resume();
      throw new Error(`Petición de bloque rechazada, HTTP ${res.statusCode}`);
    }
    await new Promise((resolve, reject) => {
      // Hay que cubrir por nuestra cuenta que «la promise nunca se resuelva»: res.destroy(err) en algunos casos solo emite
      // close y no error, y sin este guard un bloque entero se colgaría, y toda la descarga quedaría parada ahí sin moverse.
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(idle);
        if (err) reject(err); else resolve();
      };
      let idle = setTimeout(() => { res.destroy(); finish(new Error('Conexión estancada (mucho tiempo sin datos)')); }, idleMs);
      const kick = () => {
        clearTimeout(idle);
        idle = setTimeout(() => { res.destroy(); finish(new Error('Conexión estancada (mucho tiempo sin datos)')); }, idleMs);
      };
      res.on('data', (buf) => {
        try {
          fs.writeSync(fd, buf, 0, buf.length, c.pos);
        } catch (e) {
          res.destroy();
          return finish(e);
        }
        c.pos += buf.length;
        got += buf.length;
        kick();
        tick();
      });
      res.on('end', () => finish());
      res.on('error', (e) => finish(e));
      res.on('close', () => finish(new Error('Conexión interrumpida')));
    });
    return c.pos > c.end;
  };

  try {
    await Promise.all(chunks.map(async (c) => {
      for (;;) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const ok = await fetchChunk(c);
          if (ok) return;
          throw new Error('El bloque no se recibió completo');
        } catch (e) {
          c.tries += 1;
          if (c.tries >= retries) throw new Error(`Error al descargar un bloque (${c.start}-${c.end}): ${e.message}`);
          // eslint-disable-next-line no-await-in-loop
          await new Promise((r) => setTimeout(r, 800 * c.tries));
        }
      }
    }));
  } catch (e) {
    try { fs.closeSync(fd); } catch (_) { /* ignore */ }
    discardPartial(dest);   // se invalida todo el paquete, sin dejar un archivo a medias para la próxima reanudación
    throw e;
  }
  fs.closeSync(fd);

  const size = fs.statSync(dest).size;
  onProgress({ got: size, total: size, percent: 100, speed: 0, eta: 0 });
  if (size !== total) {
    discardPartial(dest);
    throw new Error(`Descarga incompleta: ${size}/${total} bytes`);
  }
  return { file: dest, size, parallel: n };
}

/** Prueba varias fuentes por orden; en cuanto una tiene éxito, devuelve */
async function downloadAny(urls, dest, opt = {}) {
  const errors = [];
  for (const u of urls) {
    discardPartial(dest);   // antes de cambiar de fuente se limpia el archivo a medias de la fuente anterior (los bytes de fuentes distintas no se pueden mezclar)
    try {
      // eslint-disable-next-line no-await-in-loop
      const r = await download(u, dest, opt);
      return { ...r, url: u };
    } catch (e) {
      errors.push(`${u} → ${e.message}`);
      discardPartial(dest);
    }
  }
  throw new Error(`Todas las fuentes de descarga fallaron:\n${errors.join('\n')}`);
}

/**
 * Descarga simultánea desde varias fuentes: corta el archivo en varios bloques y **descarga bloques distintos a la vez desde fuentes distintas**, sumando el ancho de banda.
 *
 * Por qué hace falta: el límite de velocidad por conexión de GitHub es muy habitual, y los sitios espejo suelen tener también su propio límite;
 * con 8 conexiones apuntando a la misma dirección, el techo es el límite de esa dirección. Si se dan 4 a GitHub
 * y 4 al espejo, se suman los límites de ambos y en las pruebas puede ser más del doble de rápido.
 *
 * Premisa de seguridad: solo se mezclan fuentes cuyo «tamaño total declarado coincide»; de lo contrario podría salir un archivo dañado;
 * si una fuente falla a mitad, sus bloques cambian automáticamente a la siguiente dirección disponible y se reintentan (sin rehacer todo el paquete).
 */
async function downloadMulti(urls, dest, opt = {}) {
  const {
    connections = 8,
    onProgress = () => {},
    minChunk = 2 * 1024 * 1024,
    // Número de reintentos de cada bloque. 3 no basta en un enlace en el que «dos de las tres fuentes se paran de vez en cuando»:
    // con el paquete de entorno de 1,4 GB, en cuanto un bloque agota los reintentos, se invalida el paquete entero y se vuelve a descargar. Se dan 6 (dos rondas por fuente).
    // El reintento continúa desde el punto de corte (c.pos se conserva) y no vuelve a descargar los bytes ya recibidos.
    retries = 6,
  } = opt;
  const idleMs = Number(opt.idleMs) > 0 ? Number(opt.idleMs) : 20000;

  const list = [...new Set((urls || []).filter(Boolean))];
  if (!list.length) throw new Error('No hay direcciones de descarga disponibles');
  if (list.length === 1) return downloadParallel(list[0], dest, opt);

  // 1) Sondeo en paralelo: tamaño total + si admite Range
  const probes = await Promise.all(list.map(async (u) => {
    try {
      const res = await openStream(u, { headers: { Range: 'bytes=0-0' } });
      const cr = res.headers['content-range'];
      const total = res.statusCode === 206 && cr ? Number(/\/(\d+)$/.exec(cr)[1]) || 0 : 0;
      res.destroy();
      return { url: u, total, ranged: !!total };
    } catch (_) {
      return { url: u, total: 0, ranged: false };
    }
  }));

  const usable = probes.filter((p) => p.ranged && p.total > 0);
  if (!usable.length) {
    return downloadAnyParallel(list, dest, opt);
  }
  // Solo se mezclan fuentes cuyo «tamaño total declarado coincide»; si no, saldría un archivo dañado.
  // La referencia es **el tamaño total de la fuente más rápida medida** (el orden de usable es el orden de velocidad ya ordenado por rank(),
  // y el sondeo es Promise.all pero devuelve los resultados en el orden de entrada):
  // los paquetes que comprimen GitHub y Gitee cada uno tienen un número de bytes distinto (que difiera unos MB es lo normal),
  // y antes se tomaba siempre Math.max, lo que equivale a descargar siempre de la fuente de mayor tamaño — en la red de China
  // resultaba que «se excluía el paquete más rápido de Gitee y se obligaba a usar el lento de GitHub».
  const total = usable[0].total;
  const same = usable.filter((p) => p.total === total);
  if (same.length === 1 || total < minChunk * 2) {
    return downloadParallel(same[0].url, dest, opt);
  }

  // 2) Se corta en bloques y las fuentes se asignan por turnos
  const n = Math.max(2, Math.min(connections, Math.ceil(total / minChunk)));
  const per = Math.ceil(total / n);
  fs.mkdirSync(path.dirname(dest), { recursive: true });

  // Reanudación por bloques: un paquete de 1,4 GB en un enlace en el que «el espejo se para de vez en cuando» tiene fácilmente algún bloque que agota los reintentos,
  // y una vez invalidado y vuelto a descargar todo el paquete, el usuario tiene que esperar otros diez y pico minutos. Aquí se anota en un
  // archivo auxiliar (sidecar) «qué bloques ya se han descargado», y la próxima vez (misma ruta, mismo modo de bloques) solo se completan los que faltan.
  const meta = `${dest}.chunks.json`;
  let doneSet = new Set();
  let resume = false;
  try {
    const m = JSON.parse(fs.readFileSync(meta, 'utf8'));
    if (m && m.total === total && m.n === n && fs.existsSync(dest) && fs.statSync(dest).size === total) {
      doneSet = new Set(m.done || []);
      resume = true;
    }
  } catch (_) { /* si no hay sidecar, se descarga todo desde cero */ }

  if (!resume) {
    fs.rmSync(dest, { force: true });
    fs.rmSync(meta, { force: true });
  }
  const fd = resume ? fs.openSync(dest, 'r+') : fs.openSync(dest, 'w');
  if (!resume) fs.ftruncateSync(fd, total);

  const chunks = Array.from({ length: n }, (_, i) => ({
    start: i * per,
    end: Math.min(total - 1, i * per + per - 1),
    pos: i * per,
    src: i % same.length,
    tries: 0,
    rotates: 0,   // debe inicializarse explícitamente: undefined < 2 es false, y el cambio de fuente nunca se dispararía
  })).filter((c) => !doneSet.has(c.start));

  const saveMeta = () => {
    try {
      fs.writeFileSync(meta, JSON.stringify({ total, n, done: [...doneSet] }));
    } catch (_) { /* si no se puede escribir el sidecar no afecta a la descarga */ }
  };

  // Al reanudar se cuentan los bloques ya completados en el progreso, para que el porcentaje que ve el usuario no vuelva a empezar de 0
  let got = resume ? [...doneSet].reduce((sum, start) => (
    sum + (Math.min(total - 1, start + per - 1) - start + 1)
  ), 0) : 0;
  let lastTick = Date.now();
  let lastBytes = got;
  const tick = (force) => {
    const now = Date.now();
    if (!force && now - lastTick < 400) return;
    const speed = (got - lastBytes) / Math.max(0.001, (now - lastTick) / 1000);
    lastTick = now;
    lastBytes = got;
    onProgress({
      got,
      total,
      percent: Math.min(100, (got / total) * 100),
      speed,
      eta: speed > 0 ? Math.max(0, (total - got) / speed) : null,
      sources: same.length,
    });
  };

  // Cambio de fuente por baja velocidad: cuando un bloque solo llega a decenas de KB/s desde una fuente, esperar a que termine
  // arrastraría toda la descarga a «atascada al 95 %». Si pasa slowAfterMs y la velocidad media está por debajo de slowBps, se interrumpe y se pasa a la siguiente fuente
  // (continuando desde el punto de corte, sin perder datos). Cada bloque cambia como máximo 2 veces, para evitar saltos de ida y vuelta entre varias fuentes lentas.
  const slowAfterMs = Number(opt.slowAfterMs) > 0 ? Number(opt.slowAfterMs) : 45000;
  const slowBps = Number(opt.slowBps) > 0 ? Number(opt.slowBps) : 120 * 1024;

  const fetchChunk = async (c) => {
    const url = same[c.src % same.length].url;
    const res = await openStream(url, { headers: { Range: `bytes=${c.pos}-${c.end}` } });
    if (res.statusCode !== 206) {
      res.resume();
      throw new Error(`Bloque rechazado, HTTP ${res.statusCode}`);
    }
    const startPos = c.pos;
    const startedAt = Date.now();
    // Una vez destruida la misma conexión aún pueden llegar paquetes ya almacenados en búfer, lo que dispararía otra vez el cambio de fuente y saltaría una fuente de más,
    // por eso en cada petición solo se permite cambiar una vez.
    let rotated = false;
    await new Promise((resolve, reject) => {
      // Perro guardián de inactividad + «garantizar el settle»: la conexión se establece pero no llega ni un solo byte (el habitual
      // «TCP conecta pero bloqueado/limitado»), y esperar solo al tiempo de espera del socket son 30 segundos; además res.destroy(err)
      // puede emitir solo close y no error, con lo que la promise nunca se rechaza — el síntoma es un bloque colgado y
      // toda la descarga parada ahí (se comprobó en la práctica). Por eso el propio perro guardián llama a finish.
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(idle);
        if (err) reject(err); else resolve();
      };
      let idle = setTimeout(() => { res.destroy(); finish(new Error('Conexión estancada (mucho tiempo sin datos)')); }, idleMs);
      const kick = () => {
        clearTimeout(idle);
        idle = setTimeout(() => { res.destroy(); finish(new Error('Conexión estancada (tiempo agotado sin datos)')); }, idleMs);
      };
      res.on('data', (buf) => {
        try {
          fs.writeSync(fd, buf, 0, buf.length, c.pos);
        } catch (e) {
          res.destroy();
          return finish(e);
        }
        c.pos += buf.length;
        got += buf.length;
        kick();
        tick(false);
        // Aún sin terminar y ya tan lento que es inaceptable → se cambia de fuente (c.pos ya avanzó, la próxima vez continúa desde el punto de corte)
        const took = Date.now() - startedAt;
        if (!rotated && took > slowAfterMs && (c.rotates || 0) < 2 && c.pos <= c.end) {
          const bps = (c.pos - startPos) / (took / 1000);
          if (bps < slowBps) {
            rotated = true;
            c.rotates = (c.rotates || 0) + 1;
            // Aquí no se avanza c.src: el cambio de fuente lo hace de forma unificada el catch de abajo; si no, un solo fallo saltaría dos fuentes
            res.destroy();
            finish(new Error(`Velocidad demasiado baja en esta fuente (${(bps / 1024).toFixed(0)} KB/s); se reintenta con otra fuente`));
          }
        }
      });
      res.on('end', () => finish());
      res.on('error', (e) => finish(e));
      res.on('close', () => finish(new Error('Conexión interrumpida')));
    });
    return c.pos > c.end;
  };

  try {
    await Promise.all(chunks.map(async (c) => {
      for (;;) {
        try {
          // eslint-disable-next-line no-await-in-loop
          if (await fetchChunk(c)) {
            doneSet.add(c.start);
            saveMeta();
            return;
          }
          throw new Error('El bloque no se recibió completo');
        } catch (e) {
          c.tries += 1;
          if (c.tries >= retries) {
            // Reintentos agotados: en este archivo ya se mezclaron «bloques descargados de fuentes distintas», y aunque se reanudara
            // no se podrían ensamblar los bytes correctos. Se invalidan el paquete entero + el sidecar, y la próxima vez se empieza limpio.
            // Antes aquí solo se hacía saveMeta() para conservarlo, y el resultado era continuar cada vez desde el bloque dañado → descarga infinita.
            discardPartial(dest);
            throw new Error(`Fallo de bloque (${c.start}-${c.end}): ${e.message}`);
          }
          // Se prueba con otra fuente: que un espejo se descontrole no debe arrastrar toda la descarga
          c.src += 1;
          // eslint-disable-next-line no-await-in-loop
          await new Promise((r) => setTimeout(r, 600 * c.tries));
        }
      }
    }));
  } catch (e) {
    try { fs.closeSync(fd); } catch (_) { /* ignore */ }
    discardPartial(dest);
    throw e;
  }
  fs.closeSync(fd);
  fs.rmSync(meta, { force: true });

  const size = fs.statSync(dest).size;
  tick(true);
  if (size !== total) {
    discardPartial(dest);
    throw new Error(`Descarga incompleta: ${size}/${total} bytes`);
  }
  return { file: dest, size, parallel: n, sources: same.length, multi: true, resumed: resume };
}

/** Prueba varias fuentes por orden (versión por bloques en paralelo); en cuanto una tiene éxito, devuelve */
async function downloadAnyParallel(urls, dest, opt = {}) {
  const errors = [];
  for (const u of urls) {
    discardPartial(dest);   // antes de cambiar de fuente se limpia el archivo a medias de la fuente anterior
    try {
      // eslint-disable-next-line no-await-in-loop
      const r = await downloadParallel(u, dest, opt);
      return { ...r, url: u };
    } catch (e) {
      errors.push(`${u} → ${e.message}`);
      discardPartial(dest);
    }
  }
  throw new Error(`Todas las fuentes de descarga fallaron:\n${errors.join('\n')}`);
}

module.exports = {
  download, downloadAny, downloadParallel, downloadAnyParallel, downloadMulti,
  head, sha256File, openStream, discardPartial,
};
