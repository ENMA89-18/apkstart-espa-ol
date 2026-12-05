'use strict';
/**
 * Sincroniza con Gitee una versión publicada.
 *
 * Por qué hace falta este script: el límite de un archivo adjunto de las versiones de Gitee es de 100 MB (en la práctica 104.857.600 bytes,
 * y una subida de 104.800.000 tiene éxito). El paquete portátil comprimido con 7-Zip pesa unos 99,6 MB, y ahora se puede subir directamente
 * un zip completo que el usuario descomprime con un clic — ya no se corta en part1/part2 (ese tipo de paquete hay que unirlo en orden,
 * y quien lo descarga a mano no puede usarlo en absoluto). Solo cuando de verdad supera el límite se recurre a los fragmentos, y el actualizador de la aplicación
 * reconoce las dos formas.
 * El Setup de la versión instalada (1,4 GB) y el paquete completo del entorno (1,4 GB) superan el límite con mucho y siguen en GitHub —
 * la aplicación trata «qué fuente tiene el recurso» como una unión, y eso no afecta a la actualización.
 *
 * Uso:
 *   GITEE_TOKEN=xxxx node tools/publish-gitee.js v0.3.3 D:/dist
 *     v0.3.3   el tag que se va a publicar (debe ser un tag ya subido a Gitee)
 *     D:/dist  en la carpeta debe estar ApkStart-v0.3.3-win64-portable.zip (opcional, también se puede indicar con --zip)
 *
 *   node tools/publish-gitee.js v0.3.3 --zip D:/x.zip --notes notes.md
 */
const fs = require('fs');
const path = require('path');

const OWNER = 'daily-miku';
const REPO = 'apkstart';
const API = `https://gitee.com/api/v5/repos/${OWNER}/${REPO}`;
const HARD_LIMIT = 100 * 1024 * 1024;  // límite de un archivo adjunto de Gitee (100 MiB, comprobado en la práctica)
const PART_LIMIT = 99 * 1024 * 1024;   // tamaño de cada fragmento cuando de verdad hay que fragmentar, dejando 1 MB para la cabecera multipart

function arg(name, def = '') {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : def;
}

async function api(method, p, body) {
  const token = process.env.GITEE_TOKEN;
  if (!token) throw new Error('Falta la variable de entorno GITEE_TOKEN');
  const url = `${API}${p}${p.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(token)}`;
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* puede ser una respuesta vacía */ }
  if (!res.ok) throw new Error(`${method} ${p} → ${res.status} ${text.slice(0, 300)}`);
  return json || {};
}

/** Corta un archivo grande; devuelve el array de rutas resultante */
function splitFile(file, limit) {
  const size = fs.statSync(file).size;
  if (size <= limit) return [];
  const fd = fs.openSync(file, 'r');
  const out = [];
  try {
    let index = 1;
    let offset = 0;
    while (offset < size) {
      const len = Math.min(limit, size - offset);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, offset);
      const p = `${file}.part${index}`;
      fs.writeFileSync(p, buf);
      out.push(p);
      offset += len;
      index += 1;
    }
  } finally {
    fs.closeSync(fd);
  }
  return out;
}

/**
 * Sube un solo archivo adjunto.
 * El paquete completo de 95 MB se envía de una vez con un POST (Gitee no tiene interfaz de subida por fragmentos), y en los enlaces de China es muy fácil que
 * falle con fetch failed a mitad — antes aquí no había reintentos, y una sola fluctuación obligaba a repetir todo el comando,
 * y repetirlo exige además borrar bien los adjuntos antiguos, lo que da mucho trabajo. Por eso aquí hay 3 reintentos + espera creciente.
 */
async function upload(releaseId, file, attempts = 3) {
  const token = process.env.GITEE_TOKEN;
  const name = path.basename(file);
  const buf = fs.readFileSync(file);
  let lastErr = null;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      const fd = new FormData();
      fd.append('access_token', token);
      fd.append('file', new Blob([buf]), name);
      // eslint-disable-next-line no-await-in-loop
      const res = await fetch(`${API}/releases/${releaseId}/attach_files`, { method: 'POST', body: fd });
      // eslint-disable-next-line no-await-in-loop
      const text = await res.text();
      if (res.ok) return JSON.parse(text);
      // Un 4xx (salvo 429) no merece reintento: un token caducado, un conflicto de nombre de archivo y similares tampoco se arreglan reenviando
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        throw new Error(`Falló la subida de ${name}: ${res.status} ${text.slice(0, 200)}`);
      }
      lastErr = new Error(`${res.status} ${text.slice(0, 120)}`);
    } catch (e) {
      lastErr = e;
      if (/^Falló la subida de /.test(e.message)) throw e;
    }
    if (i < attempts) {
      const wait = i * 8;
      console.warn(`   El intento ${i} de subida falló (${lastErr.message}), se reintenta en ${wait} segundos…`);
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
  }
  throw new Error(`Falló la subida de ${name} (tras ${attempts} intentos): ${lastErr && lastErr.message}`);
}

(async () => {
  const tag = process.argv[2];
  if (!tag || !/^v\d/.test(tag)) {
    console.error('Uso: GITEE_TOKEN=xxx node tools/publish-gitee.js v0.3.3 [--zip ruta] [--notes archivo]');
    process.exit(1);
  }
  const dir = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : '';
  let zip = arg('--zip', '');
  if (!zip && dir) {
    const hit = fs.existsSync(dir)
      ? fs.readdirSync(dir).find((n) => /portable\.zip$/i.test(n))
      : '';
    if (hit) zip = path.join(dir, hit);
  }
  if (!zip || !fs.existsSync(zip)) {
    console.error(`No se encuentra el paquete portátil: ${zip || '(no indicado)'}. Indícalo con --zip, o pon el zip en ${dir}`);
    process.exit(1);
  }
  const notesFile = arg('--notes', '');
  const body = notesFile && fs.existsSync(notesFile)
    ? fs.readFileSync(notesFile, 'utf8')
    : `Paquete de la versión portátil (un solo zip, se descomprime y se usa; también se actualiza automáticamente desde la aplicación). La versión instalada completa y el paquete completo del entorno están en GitHub Releases.`;

  console.log('1) Buscar/crear la release', tag);
  const list = await api('GET', `/releases?per_page=50`);
  let rel = (Array.isArray(list) ? list : []).find((r) => r.tag_name === tag);
  if (!rel) {
    rel = await api('POST', '/releases', {
      tag_name: tag,
      name: tag,
      target_commitish: 'main',
      body,
    });
    console.log('   Creada con id =', rel.id);
  } else {
    console.log('   Ya existe con id =', rel.id);
  }

  // Cuando se vuelve a publicar la misma versión (se cambió el código y se volvió a empaquetar), hay que borrar primero los adjuntos antiguos; si no, en la página
  // quedarían colgados a la vez los dos juegos part1/part2 nuevo y antiguo, y cuál toma el cliente por el nombre depende totalmente de la suerte.
  if (process.argv.includes('--replace')) {
    console.log('2) Limpiar los adjuntos antiguos con el mismo nombre');
    const list = await api('GET', `/releases/${rel.id}/attach_files`);
    const olds = (Array.isArray(list) ? list : []).filter((a) => /^ApkStart-.*\.zip(\.part\d+)?$/i.test(a.name || ''));
    for (const a of olds) {
      // eslint-disable-next-line no-await-in-loop
      await api('DELETE', `/releases/${rel.id}/attach_files/${a.id}`);
      console.log('   Borrado', a.name);
    }
  }

  const zipSize = fs.statSync(zip).size;
  if (zipSize > HARD_LIMIT) {
    console.warn(`⚠️  El paquete portátil de ${(zipSize / 1048576).toFixed(1)} MB supera el límite de un archivo de Gitee y solo se puede cortar en fragmentos; `
      + 'quien lo descargue a mano tendrá que unirlos en orden para descomprimirlo; se recomienda comprimir mejor con `node build/zip.js` o adelgazar el paquete.');
  }
  console.log('3) Preparar la subida (primero el paquete completo, y solo si supera el límite se corta)');
  const parts = splitFile(zip, PART_LIMIT);
  const files = parts.length ? parts : [zip];

  // Una misma versión puede haber cambiado de forma de empaquetado (paquete completo ↔ fragmentos): se borra el adjunto del mismo nombre de la otra forma,
  // si no, en la release estarían colgados a la vez `x.zip` y `x.zip.part1/part2`, y cuál toma el cliente depende totalmente de la suerte.
  // --replace limpia incluso otros números de versión, mientras que aquí solo se limpia la otra forma de «este nombre de paquete actual».
  {
    const base = path.basename(zip).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const other = parts.length ? new RegExp(`^${base}$`, 'i') : new RegExp(`^${base}\\.part\\d+$`, 'i');
    const list = await api('GET', `/releases/${rel.id}/attach_files`);
    for (const a of Array.isArray(list) ? list : []) {
      if (!other.test(a.name || '')) continue;
      // eslint-disable-next-line no-await-in-loop
      await api('DELETE', `/releases/${rel.id}/attach_files/${a.id}`);
      console.log('   Borrado el adjunto antiguo de la forma anterior', a.name);
    }
  }

  for (const f of files) {
    console.log(`   Subiendo ${path.basename(f)} (${(fs.statSync(f).size / 1048576).toFixed(1)} MB)`);
    // eslint-disable-next-line no-await-in-loop
    await upload(rel.id, f);
  }
  for (const p of parts) fs.rmSync(p, { force: true });
  console.log(`\nTerminado: https://gitee.com/${OWNER}/${REPO}/releases/tag/${tag}`);
})().catch((e) => {
  console.error('Fallo:', e.message);
  process.exit(1);
});
