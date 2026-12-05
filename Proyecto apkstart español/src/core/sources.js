'use strict';
/**
 * Gestión unificada de orígenes de descarga: doble fuente (GitHub / Gitee) + prefijo de espejo.
 *
 * La conexión directa a GitHub desde China tiene dos trampas:
 *   1. api.github.com suele tardar decenas de segundos en responder, o incluso agotar el tiempo directamente — el síntoma es «buscar actualizaciones da vueltas»;
 *   2. La descarga de recursos (objects.githubusercontent.com) tiene límite de velocidad por conexión, a menudo en torno a 100 KB/s —
 *      un paquete de entorno de 1,5 GB tardaría 4 horas en bajar.
 *
 * Por eso aquí no se presupone «cuál es la fuente principal», sino que cada vez se mide la velocidad con bytes reales:
 *   - Información de versión: se consulta a GitHub / Gitee **a la vez**, y se usa la de quien dé primero una versión más alta;
 *   - Dirección de descarga: se enumeran todas, «conexión directa a GitHub / recurso del mismo nombre en Gitee / concatenación con prefijo de espejo»,
 *     se descargan de verdad 128 KB de cada dirección, se ordenan por velocidad medida y se toma la más rápida.
 *
 * El resultado de la medición se cachea 30 minutos en memoria (dentro del mismo proceso, comprobar actualizaciones repetidamente o descargar varios componentes no requiere medir de nuevo).
 */
const https = require('https');
const http = require('http');
const { URL } = require('url');
const { cmpVer } = require('./version');

const OWNER_GH = 'RoutineMiku';
const OWNER_GITEE = 'daily-miku';
const REPO = 'apkstart';

const SOURCES = {
  github: {
    id: 'github',
    name: 'GitHub',
    api: `https://api.github.com/repos/${OWNER_GH}/${REPO}`,
    web: `https://github.com/${OWNER_GH}/${REPO}`,
  },
  gitee: {
    id: 'gitee',
    name: 'Gitee',
    api: `https://gitee.com/api/v5/repos/${OWNER_GITEE}/${REPO}`,
    web: `https://gitee.com/${OWNER_GITEE}/${REPO}`,
  },
};

/** Prefijos de aceleración de GitHub conocidos como válidos. Solo participan en la medición cuando el usuario activa autoMirror y no ha personalizado nada. */
const KNOWN_MIRRORS = [
  'https://ghfast.top/',
  'https://gh-proxy.com/',
];

/**
 * Bytes de muestra de una medición de velocidad.
 * 128 KB es demasiado poco: solo el handshake + TLS ya cuestan cientos de milisegundos, y la «velocidad» medida en realidad mide sobre todo la latencia,
 * con lo que una fuente de «alta latencia pero mucho ancho de banda» se juzgaría erróneamente como lenta. 256 KB separa ambas cosas, y el tráfico es aceptable.
 */
const SAMPLE_BYTES = 256 * 1024;

function openUrl(url, { timeout = 10000, headers = {}, redirects = 0, followRedirect = true } = {}) {
  return new Promise((resolve, reject) => {
    if (redirects > 6) return reject(new Error('Demasiadas redirecciones'));
    let u;
    try { u = new URL(url); } catch (_) { return reject(new Error('Dirección no válida')); }
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.request(url, {
      method: 'GET',
      timeout,
      headers: {
        'User-Agent': 'ApkStart/0.3 (Windows)',
        'Accept-Encoding': 'identity',
        ...headers,
      },
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && followRedirect) {
        res.resume();
        const next = new URL(res.headers.location, url).href;
        openUrl(next, { timeout, headers, redirects: redirects + 1, followRedirect }).then(resolve, reject);
        return;
      }
      resolve(res);
    });
    req.on('timeout', () => req.destroy(new Error('Tiempo de conexión agotado')));
    req.on('error', reject);
    req.end();
  });
}

/** Obtiene un pequeño fragmento de JSON (con redirecciones, tiempo límite y límite de tamaño) */
async function getJson(url, timeout = 10000) {
  const res = await openUrl(url, { timeout });
  if (res.statusCode < 200 || res.statusCode >= 300) {
    res.resume();
    throw new Error(`${new URL(url).host} ${res.statusCode}`);
  }
  const chunks = [];
  let len = 0;
  await new Promise((resolve, reject) => {
    res.on('data', (c) => {
      len += c.length;
      if (len > 4 * 1024 * 1024) { res.destroy(); resolve(); return; }
      chunks.push(c);
    });
    res.on('end', resolve);
    res.on('error', reject);
  });
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * Descarga de verdad un pequeño fragmento de bytes para medir la velocidad.
 * @returns {Promise<{url:string, ok:boolean, speed:number, got:number, ms:number, error?:string}>}
 */
function measure(url, { bytes = SAMPLE_BYTES, timeoutMs = 9000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let firstAt = 0;
    let got = 0;
    let settled = false;
    let req = null;
    const done = (ok, error) => {
      if (settled) return;
      settled = true;
      try { req?.destroy(); } catch (_) { /* ignore */ }
      const now = Date.now();
      // El rendimiento solo cuenta el tiempo «después de empezar a recibir bytes»: los cientos de milisegundos de handshake TLS + DNS son un coste fijo
      // que apenas afecta al tiempo total de un paquete de 1,4 GB, y mezclarlos en la velocidad desviaría el juicio.
      const span = Math.max(1, now - (firstAt || t0));
      resolve({
        url,
        ok: ok && got > 0,
        got,
        ms: now - t0,
        ttfb: firstAt ? firstAt - t0 : 0,
        speed: ok && got > 0 ? (got / span) * 1000 : 0,
        error,
      });
    };
    const timer = setTimeout(() => done(got > 0), timeoutMs);
    if (timer.unref) timer.unref();

    openUrl(url, {
      timeout: timeoutMs,
      headers: { Range: `bytes=0-${bytes - 1}` },
    }).then((res) => {
      req = res;
      if (res.statusCode >= 400) {
        res.resume();
        clearTimeout(timer);
        done(false, `HTTP ${res.statusCode}`);
        return;
      }
      res.on('data', (c) => {
        if (!firstAt) firstAt = Date.now();
        got += c.length;
        if (got >= bytes) { clearTimeout(timer); done(true); }
      });
      // El recurso en sí es más pequeño que la muestra: llegar a EOF también cuenta como éxito
      res.on('end', () => { clearTimeout(timer); done(got > 0); });
      res.on('error', (e) => { clearTimeout(timer); done(false, e.message); });
    }).catch((e) => { clearTimeout(timer); done(false, e.message); });
  });
}

/** Aplica el prefijo de espejo a la dirección de un recurso de GitHub */
function withMirror(url, prefix) {
  if (!prefix || !/^https?:\/\//i.test(prefix)) return '';
  const p = prefix.endsWith('/') ? prefix : `${prefix}/`;
  return `${p}${url}`;
}

/**
 * El límite de un archivo adjunto de las versiones de Gitee es de 100 MB, y un paquete de instalación de 105~110 MB no cabe, por lo que al publicar se divide en
 * xxx.zip.part1 / xxx.zip.part2. Aquí se reconstruyen los fragmentos como un único recurso lógico:
 *   { name: 'xxx.zip', size: suma, parts: [{index, size, urls:[...]}] }
 * Los fragmentos deben ser consecutivos desde part1; si no, se consideran incompletos y se descartan (mejor usar el paquete completo que descargar uno dañado).
 */
function groupParts(assets) {
  const groups = new Map();
  const out = [];
  for (const a of assets) {
    const m = /^(.*)\.part(\d+)$/i.exec(String(a.name || ''));
    if (!m) { out.push(a); continue; }
    const base = m[1];
    const idx = Number(m[2]);
    let g = groups.get(base);
    if (!g) {
      g = { name: base, size: 0, parts: [], partial: true };
      groups.set(base, g);
      out.push(g);
    }
    let p = g.parts.find((x) => x.index === idx);
    if (!p) {
      p = { index: idx, size: Number(a.size) || 0, urls: [] };
      g.parts.push(p);
    }
    if (a.url && !p.urls.includes(a.url)) p.urls.push(a.url);
    if (!p.size) p.size = Number(a.size) || 0;
  }
  for (const g of groups.values()) {
    g.parts.sort((x, y) => x.index - y.index);
    const contiguous = g.parts.every((p, i) => p.index === i + 1);
    g.size = g.parts.reduce((n, p) => n + (Number(p.size) || 0), 0);
    // Ojo: las entradas de recursos de las versiones de Gitee solo tienen name/url, **sin size**.
    // Tomar «size>0» como condición de integridad haría que todo el grupo de fragmentos se juzgara incompleto y se descartara (se comprobó en la práctica),
    // por eso aquí solo se exige «fragmentos consecutivos + cada fragmento con dirección»; cuando el tamaño es desconocido, el progreso se muestra según los bytes recibidos.
    if (!contiguous || !g.parts.every((p) => p.urls.length)) g.broken = true;
  }
  return { list: out.filter((a) => !a.broken), broken: [...groups.values()].filter((g) => g.broken).map((g) => g.name) };
}

/** Lista mirrors: primero los personalizados por el usuario y después los integrados (si autoMirror está desactivado solo se usan los personalizados) */
function mirrorList(settings) {
  const r = (settings && settings.runtime) || {};
  const custom = String(r.mirrorPrefix || process.env.APKSTART_MIRROR || '').trim();
  if (custom) return [custom];
  if (r.autoMirror === false) return [];
  return KNOWN_MIRRORS.slice();
}

class Sources {
  constructor(settingsFn) {
    this.settings = typeof settingsFn === 'function' ? settingsFn : () => ({});
    this._rankCache = new Map();   // url -> {at, speed, ok}
    this._rankTtl = 30 * 60 * 1000;
    // Caché del resultado de la comprobación de versión: las llamadas anónimas a Gitee tienen un límite muy estricto (unas pocas seguidas ya dan 403),
    // y «si hay una versión nueva» tampoco necesita frescura de segundos.
    this._relCache = { at: 0, key: '', value: null };
    this._relTtl = 10 * 60 * 1000;
    // Cortacircuitos: cuando una fuente está limitada/da error, durante un tiempo se salta directamente, y no se vuelve a chocar contra la pared en cada inicio
    this._blocked = new Map();     // sourceId -> until(ms)
    this._blockMs = 15 * 60 * 1000;
  }

  /** Si esa fuente está en periodo de cortacircuito; devuelve null si está disponible y, si no, el motivo que se muestra al usuario */
  blockedReason(id) {
    const until = this._blocked.get(id) || 0;
    if (until <= Date.now()) return null;
    return `Omitida temporalmente (no se volverá a intentar durante ${Math.ceil((until - Date.now()) / 60000)} minutos)`;
  }

  /** Última release de cada fuente (en paralelo; el fallo de una no afecta a la otra) */
  /**
   * Respaldo que no depende de la API: sigue directamente la redirección 302 de `/releases/latest` para obtener el tag.
   *
   * Por qué es imprescindible: la API anónima de GitHub solo permite 60 peticiones por IP y hora,
   * y la API anónima de Gitee es aún más estricta (en las pruebas, con unos pocos clics seguidos ya da 403 Rate Limit Exceeded).
   * En una red de empresa/campus o tras el NAT de un operador, es fácil que al usuario le falle «buscar actualizaciones» —
   * mientras que la redirección web de `releases/latest` va por CDN y no consume cuota de API.
   *
   * Una vez obtenido el tag, el nombre de los recursos se puede componer según la convención de publicación:
   *   ApkStart-<tag>-win64-portable.zip / ApkStart-<version>-Setup.exe / ApkStart-runtime-<tag>.zip
   */
  async _releaseTagViaRedirect(id) {
    const s = SOURCES[id];
    const page = `${s.web}/releases/latest`;
    const res = await openUrl(page, { timeout: 9000, followRedirect: false });
    const loc = String(res.headers.location || '');
    try { res.resume(); } catch (_) { /* ignore */ }
    const m = /\/releases\/tag\/([^/?#]+)/i.exec(loc);
    return m ? decodeURIComponent(m[1]) : '';
  }

  /** Con el tag compone una release «mínimamente utilizable» (se usa cuando no hay API) */
  _syntheticRelease(id, tag) {
    const s = SOURCES[id];
    const ver = String(tag).replace(/^v/i, '');
    const names = [
      `ApkStart-${tag}-win64-portable.zip`,
      `ApkStart-${ver}-Setup.exe`,
      `ApkStart-runtime-${tag}.zip`,
    ];
    // Tanto GitHub como Gitee admiten direcciones canónicas del tipo /releases/download/<tag>/<nombre-de-archivo>
    // (en las pruebas, Gitee redirige con un 302 a la dirección de adjuntos de foruda.gitee.com y se descargan bien todos los bytes),
    // de modo que incluso sin API se puede componer una dirección de descarga utilizable. Los recursos que no existan en Gitee darán 404,
    // y la ordenación por velocidad posterior los saltará automáticamente.
    const assets = names.map((n) => ({
      name: n,
      size: 0,
      browser_download_url: `${s.web}/releases/download/${tag}/${n}`,
    }));
    return {
      tag_name: tag,
      name: tag,
      body: '',
      html_url: `${s.web}/releases/tag/${tag}`,
      published_at: '',
      assets,
      synthetic: true,
    };
  }

  async fetchReleases() {
    const prefs = String((this.settings().runtime || {}).sourcePreference || 'auto');
    const ids = prefs === 'github' || prefs === 'gitee' ? [prefs] : ['github', 'gitee'];
    // La interfaz de releases de un repositorio público se puede leer de forma anónima; si el repositorio es privado, Gitee responde 404
    // "Not Found Project" (y no 401), y solo en ese caso hace falta indicar aquí un token de solo lectura.
    // Además, las llamadas anónimas tienen límite de frecuencia, y los usuarios interesados pueden indicar un token para aumentar la cuota.
    const token = String((this.settings().runtime || {}).giteeToken || '').trim();
    const withToken = (id, url) => (id === 'gitee' && token
      ? `${url}${url.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(token)}`
      : url);

    const jobs = ids.map(async (id) => {
      const s = SOURCES[id];
      const skip = this.blockedReason(id);
      if (skip) return { source: id, name: s.name, web: s.web, error: skip };
      try {
        const rel = await getJson(withToken(id, `${s.api}/releases/latest`), 9000);
        return { source: id, name: s.name, web: s.web, rel };
      } catch (e) {
        // Si Gitee no tiene releases oficiales o GitHub está bloqueado, se recurre a la lista y se toma la primera
        try {
          const list = await getJson(withToken(id, `${s.api}/releases?per_page=10`), 9000);
          const first = (Array.isArray(list) ? list : []).find((r) => r && !r.draft);
          if (first) return { source: id, name: s.name, web: s.web, rel: first };
        } catch (_) { /* se sigue probando el respaldo que no depende de la API */ }
        // Respaldo cuando la API está limitada/bloqueada: la redirección web da el tag y los nombres de recursos se componen según la convención
        try {
          const tag = await this._releaseTagViaRedirect(id);
          if (tag) {
            return { source: id, name: s.name, web: s.web, rel: this._syntheticRelease(id, tag), degraded: true };
          }
        } catch (_) { /* tampoco funciona el respaldo */ }
        const limited = /\b(403|429)\b/.test(e.message);
        if (limited) this._blocked.set(id, Date.now() + this._blockMs);
        const hint = limited
          ? ' (limitada por exceso de peticiones; se pausa el uso de esta fuente durante un tiempo)'
          : (id === 'gitee' && !token ? ' (reintenta más tarde, o indica un token de solo lectura en Ajustes para aumentar la cuota)' : '');
        return { source: id, name: s.name, web: s.web, error: `${e.message}${hint}` };
      }
    });
    return Promise.all(jobs);
  }

  /**
   * Fusiona las últimas versiones de los dos lados: gana el número de versión más alto, pero **la lista de recursos se toma como unión**,
   * de modo que aunque Gitee solo tenga los metadatos y los recursos estén en GitHub, se puedan probar los dos caminos.
   */
  async latest({ force = false } = {}) {
    const pref = String((this.settings().runtime || {}).sourcePreference || 'auto');
    const cached = this._relCache;
    if (!force && cached.value && cached.key === pref && Date.now() - cached.at < this._relTtl) {
      return cached.value;
    }
    const all = await this.fetchReleases();
    // Las fuentes limitadas se anotan en el cortacircuito (se pone aquí y no dentro de fetchReleases para que «quién proporciona
    // el resultado» sea sustituible/comprobable, y a la vez garantizar que cualquier entrada que reciba un 403 dispare el cortacircuito)
    for (const x of all) {
      if (x && x.error && /\b(403|429)\b/.test(x.error)) {
        this._blocked.set(x.source, Date.now() + this._blockMs);
      }
    }
    const ok = all.filter((x) => x && x.rel);
    if (!ok.length) {
      const why = all.map((x) => `${x.name || x.source}: ${x.error || 'sin datos'}`).join('; ');
      // Todo ha fallado pero se tiene el resultado de la vez anterior: es mejor dar una información de versión «que puede ser antigua»,
      // que dejar que la interfaz dé error directamente — el usuario al menos puede ver la versión actual y la entrada a la página de publicaciones.
      if (cached.value) return { ...cached.value, stale: true, staleReason: why };
      throw new Error(`No se puede conectar con el servidor de actualizaciones (${why})`);
    }
    ok.sort((a, b) => cmpVer(b.rel.tag_name || b.rel.name, a.rel.tag_name || a.rel.name));
    const top = ok[0];
    const tag = String(top.rel.tag_name || top.rel.name || '');
    const version = tag.replace(/^v/i, '');

    // Solo cuentan los recursos de la misma versión (los recursos de una versión antigua de otra fuente no se pueden usar para instalar).
    // Cuando existen a la vez el paquete completo del mismo nombre y un grupo de fragmentos, se prefiere el paquete completo: los fragmentos hay que ensamblarlos, y es un punto de fallo más.
    let raw = [];
    for (const item of ok) {
      const t = String(item.rel.tag_name || item.rel.name || '').replace(/^v/i, '');
      if (t !== version) continue;
      for (const a of (item.rel.assets || [])) {
        const key = String(a.name || '');
        if (!key) continue;
        // Gitee cuelga automáticamente el «paquete de código fuente» como recurso (v0.3.2.zip / v0.3.2.tar.gz),
        // y eso no son paquetes de instalación; la regla de coincidencia `\.zip$` los descargaría como paquete de actualización — hay que excluirlos.
        // Nuestros propios recursos de publicación empiezan todos por ApkStart, y es más seguro usar una lista blanca con ese prefijo.
        if (!/^ApkStart/i.test(key)) continue;
        raw.push({
          name: key,
          size: Number(a.size) || 0,
          url: a.browser_download_url || a.url || '',
          source: item.source,
        });
      }
    }
    const grouped = groupParts(raw);
    const wholeNames = new Set(grouped.list.filter((a) => !a.partial).map((a) => a.name));
    raw = grouped.list.filter((a) => !(a.partial && wholeNames.has(a.name)));

    // El recurso del mismo nombre está en las dos fuentes (ahora es lo habitual, ya que el paquete completo no se divide en fragmentos): se conservan todas las direcciones como candidatas.
    // Antes era «deduplicar por nombre, usando el primero que llegue» — GitHub iba delante y se descartaba la dirección de Gitee,
    // y «elegir automáticamente la fuente con mejor red» degeneraba en usar solo GitHub. Ahora se elige por velocidad medida (véase rank()).
    // El tamaño de cada dirección se anota por separado: los paquetes de las dos fuentes no son los mismos bytes (distinto compresor/máquina de compilación, pueden diferir en varios MB),
    // y downloadMulti solo mezcla direcciones cuyo «tamaño total declarado coincide», así que nunca se puede promediar el tamaño de ambos.
    const assets = [];
    const byName = new Map();
    for (const a of raw) {
      const hit = byName.get(a.name);
      if (!hit) {
        const item = { ...a, urls: a.url ? [a.url] : [], sizes: {} };
        if (a.url && a.size) item.sizes[a.url] = a.size;
        byName.set(a.name, item);
        assets.push(item);
        continue;
      }
      if (a.url && !hit.urls.includes(a.url)) hit.urls.push(a.url);
      if (a.url && a.size) hit.sizes[a.url] = a.size;
      if (!hit.size && a.size) hit.size = a.size;
    }

    const result = {
      version,
      tag,
      name: top.rel.name || tag,
      notes: top.rel.body || '',
      htmlUrl: top.rel.html_url || top.web,
      publishedAt: top.rel.published_at || top.rel.created_at || '',
      assets,
      sources: ok.map((x) => ({ source: x.source, name: x.name, tag: x.rel.tag_name || x.rel.name || '' })),
      unreachable: all.filter((x) => x && x.error).map((x) => ({ source: x.source, name: x.name, error: x.error })),
      bySource: top.source,
    };
    this._relCache = { at: Date.now(), key: pref, value: result };
    return result;
  }

  /**
   * Direcciones candidatas de un recurso en todas las fuentes + espejos (sin duplicados y conservando el orden: primero la fuente de origen y luego los espejos).
   * El espejo solo se aplica a las direcciones de GitHub: ghfast / gh-proxy solo hacen de proxy de GitHub,
   * y concatenarlo con un enlace de Gitee solo daría un 403, con una medición de velocidad de más en vano.
   */
  candidates(assetOrUrl) {
    // Admite tres tipos de entrada: una sola dirección, un objeto de recurso (url), o un objeto de recurso fusionado (array urls, con las dos fuentes)
    const urls = (typeof assetOrUrl === 'string'
      ? [assetOrUrl]
      : (assetOrUrl && (assetOrUrl.urls && assetOrUrl.urls.length ? assetOrUrl.urls : [assetOrUrl.url])))
      .filter(Boolean);
    const out = [];
    if (!urls.length) return out;
    const mirrors = mirrorList(this.settings());
    for (const url of urls) {
      if (out.includes(url)) continue;
      out.push(url);
      let host = '';
      try { host = new URL(url).host.toLowerCase(); } catch (_) { continue; }
      const isGithub = /(^|\.)github\.com$/.test(host) || /(^|\.)githubusercontent\.com$/.test(host);
      if (!isGithub) continue;
      for (const m of mirrors) {
        const u = withMirror(url, m);
        if (u && !out.includes(u)) out.push(u);
      }
    }
    return out;
  }

  /**
   * Ordena las direcciones candidatas por velocidad medida. El resultado se cachea 30 minutos;
   * si fallan todas las mediciones se vuelve al orden original (para garantizar que «en el peor caso todavía se pueda descargar»).
   */
  async rank(urls, { onProgress } = {}) {
    const list = (urls || []).filter(Boolean);
    if (list.length <= 1) return list;
    const now = Date.now();
    const need = [];
    for (const u of list) {
      const c = this._rankCache.get(u);
      if (!c || now - c.at > this._rankTtl) need.push(u);
    }
    if (need.length) {
      onProgress?.({ stage: 'probe', message: `Midiendo la velocidad de ${need.length} fuentes de descarga…` });
      // Se mide en serie y no en paralelo: en paralelo se disputan el ancho de banda, y el puesto medido pasa a ser «quién se lleva más a la fuerza»
      // y no «quién es realmente más rápido». 256 KB por fuente, normalmente en torno a un segundo.
      // Cada fuente espera como máximo 6 segundos y se abandona (la versión antigua, 9 segundos × 4 fuentes = hasta 36 segundos sin ningún progreso en bytes,
      // y el usuario veía «atascado en preparar el entorno»); un fallo de medición solo la manda al final, sin afectar a que se pueda descargar.
      let i = 0;
      for (const u of need) {
        i += 1;
        let host = u;
        try { host = new URL(u).host; } catch (_) { /* si la dirección no es válida se muestra tal cual */ }
        onProgress?.({ stage: 'probe', message: `Midiendo la velocidad de la fuente ${i}/${need.length}: ${host}…` });
        // eslint-disable-next-line no-await-in-loop
        const r = await measure(u, { timeoutMs: 6000 });
        this._rankCache.set(u, { at: Date.now(), ok: r.ok, speed: r.speed });
      }
    }
    const score = (u) => {
      const c = this._rankCache.get(u);
      return c && c.ok ? c.speed : -1;
    };
    const sorted = list.slice().sort((a, b) => score(b) - score(a));
    const best = sorted[0];
    const s = score(best);
    if (s > 0) {
      onProgress?.({
        stage: 'probe',
        message: `Fuente más rápida elegida: ${new URL(best).host} (aprox. ${(s / 1048576).toFixed(2)} MB/s)`,
      });
    }
    return sorted;
  }

  /** Vacía la caché de medición de velocidad (se llama cuando el usuario cambia el prefijo de espejo / de red) */
  reset() {
    this._rankCache.clear();
    this._relCache = { at: 0, key: '', value: null };
    this._blocked.clear();
  }
}

module.exports = { Sources, SOURCES, measure, KNOWN_MIRRORS, withMirror, mirrorList };
