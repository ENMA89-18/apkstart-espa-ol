'use strict';
/**
 * Actualización en línea: obtiene la última versión de GitHub Releases (RoutineMiku/apkstart), la descarga y reemplaza en el sitio.
 *
 * Hay que atender las tres formas de distribución:
 *   - Versión instalada (NSIS): descarga `ApkStart-x.y.z-Setup.exe` e instala en silencio (/S);
 *   - Versión ligera (zip portátil, el entorno se descarga bajo demanda): descarga `ApkStart-vX-win64-portable.zip`,
 *     lo descomprime y sobrescribe la carpeta del programa — la carpeta del entorno (%APPDATA%\apkstart\runtime), las aplicaciones instaladas
 *     y las instantáneas están todas en la carpeta del usuario, y reemplazar los archivos del programa no las toca;
 *   - Versión completa (portátil pero con runtime): igual que la ligera, solo que en la carpeta hay además resources\runtime.
 *
 * El reemplazo no se puede hacer dentro de este proceso (el exe está en uso), así que se genera un script de PowerShell
 * que se entrega con EncodedCommand a un proceso independiente: espera a que este proceso termine → copia los archivos → vuelve a lanzar.
 * Se pasa el script en base64 en lugar de escribir un archivo .ps1 para esquivar el viejo problema de «cuando la ruta contiene caracteres chinos el script se decodifica como GBK»
 * (PowerShell 5.1 interpreta como ANSI los scripts sin BOM).
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { downloadAnyParallel, downloadMulti } = require('./download');
const { ZipFile } = require('./zip');
const { cmpVer } = require('./version');
const { Sources } = require('./sources');

const OWNER = 'RoutineMiku';
const REPO = 'apkstart';

/** Cadena entre comillas simples de PowerShell: un ' dentro debe escribirse '' */
function psq(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

class Updater {
  /**
   * @param {{currentVersion:string, exePath:string, isPackaged:boolean, dataDir:string,
   *          onProgress?:Function}} o
   */
  constructor(o) {
    this.current = o.currentVersion || '0.0.0';
    this.exePath = o.exePath;
    this.installDir = path.dirname(o.exePath || '');
    this.isPackaged = !!o.isPackaged;
    this.dataDir = o.dataDir;
    this.onProgress = o.onProgress || (() => {});
    this.settings = typeof o.settings === 'function' ? o.settings : () => (o.settings || {});
    // settings() lo usa sources: decide «si se usa GitHub o Gitee» y «si hay prefijo de espejo»
    this.sources = new Sources(this.settings);
    this.latest = null;
    this._last = null;
  }

  /** Forma de instalación: versión instalada (con desinstalador) o paquete portátil */
  get flavor() {
    try {
      const un = fs.readdirSync(this.installDir).find((n) => /^Uninstall .*\.exe$/i.test(n));
      if (un) return 'setup';
    } catch (_) { /* ignore */ }
    return 'portable';
  }

  get updateDir() {
    return path.join(this.dataDir, 'update');
  }

  /**
   * Buscar actualizaciones: se consulta a GitHub / Gitee a la vez, se toma el número de versión más alto y los recursos se toman como unión.
   * La dirección de descarga concreta se vuelve a ordenar con una medición real de velocidad dentro de prepare().
   */
  /**
   * @param {{force?:boolean}} [opts] con force=true se omite la caché de versión de 10 minutos
   *        (cuando el usuario pulsa expresamente «Buscar actualizaciones» debe obtener el resultado más reciente; la comprobación silenciosa del inicio usa la caché)
   */
  async check(opts = {}) {
    const merged = await this.sources.latest({ force: !!opts.force });
    const pick = (re) => merged.assets.find((a) => re.test(String(a.name || '')));
    // En la release cuelgan a la vez el «paquete portátil» y el «paquete completo del entorno» (ApkStart-runtime-*.zip).
    // La coincidencia de respaldo con .zip debe excluir el paquete completo del entorno: si alguna publicación solo tuviera el paquete completo del entorno
    // y no el portátil, la lógica antigua lo descomprimiría como paquete de actualización en la carpeta del programa (1,5 GB de archivos de más, y el programa dañado).
    const isRuntimePack = (a) => /runtime/i.test(String((a && a.name) || ''));

    const wantSetup = this.flavor === 'setup';
    const asset = wantSetup
      ? (pick(/Setup\.exe$/i) || merged.assets.find((a) => /\.exe$/i.test(a.name) && !isRuntimePack(a)))
      : (pick(/portable.*\.zip$/i) || pick(/win64.*\.zip$/i)
        || merged.assets.find((a) => /\.zip$/i.test(a.name) && !isRuntimePack(a)));

    this.latest = {
      version: merged.version,
      tag: merged.tag,
      name: merged.name,
      notes: merged.notes,
      htmlUrl: merged.htmlUrl,
      publishedAt: merged.publishedAt,
      // Ojo con incluir parts: los paquetes fragmentados de Gitee no tienen una url única, y si se pierde parts queda «hay recurso pero sin dirección»
      asset: asset
        ? {
          name: asset.name,
          size: asset.size,
          url: asset.url,
          // El recurso del mismo nombre está tanto en GitHub como en Gitee: se llevan las dos direcciones, y en prepare() se mide la velocidad y se elige la más rápida.
          // sizes es «el tamaño de cada dirección por separado» — los bytes que comprimen las dos fuentes no son los mismos.
          urls: asset.urls,
          sizes: asset.sizes,
          source: asset.source,
          parts: asset.parts,
          partial: asset.partial,
        }
        : null,
      assets: merged.assets,
      // La última versión de cada fuente / cuál no es alcanzable: la interfaz puede mostrar con sinceridad «qué fuente se usó esta vez»
      sources: merged.sources,
      unreachable: merged.unreachable,
      flavor: this.flavor,
      hasUpdate: cmpVer(merged.tag, this.current) > 0,
      current: this.current,
      canAutoApply: !!asset && (!!asset.url || !!(asset.parts && asset.parts.length)),
    };
    this._last = this.latest;
    return this.latest;
  }

  /**
   * Descarga y prepara la «carga útil»: la versión portátil se descomprime en update/<ver>/payload, y la instalada deja directamente Setup.exe.
   * @returns {Promise<{mode:'zip'|'setup', payload:string, version:string}>}
   */
  async prepare(info) {
    const it = info || this.latest;
    if (!it || !it.asset) throw new Error('Esta versión no tiene un paquete instalable automáticamente; descárgala manualmente desde la página de publicaciones de GitHub');
    const dir = path.join(this.updateDir, it.version);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, it.asset.name);
    let total = it.asset.size || 0;
    const conns = Math.max(1, Math.min(16, Number((this.settings().runtime || {}).downloadConnections) || 8));

    // El límite de un archivo adjunto de Gitee es de 100 MB, así que al publicar el paquete se corta en .part1/.part2.
    // Cada fragmento mide la velocidad por separado y elige fuente (parte puede venir de Gitee y parte de un espejo de GitHub),
    // y al terminar se vuelven a unir en orden en el paquete completo — para el usuario sigue siendo solo «descargar + descomprimir».
    if (it.asset.parts && it.asset.parts.length) {
      await this._downloadParts(it.asset, file, conns, total);
    } else {
      this.onProgress({ stage: 'download', percent: 1, message: `Descargando ${it.asset.name}…` });
      // Direcciones candidatas = sitio de origen + prefijo de espejo; primero se descargan 256 KB de cada una para medir la velocidad real y luego se descarga por bloques desde la más rápida.
      // Es la única forma fiable de elegir ruta cuando «GitHub directo da decenas de KB/s y el espejo puede dar varios MB/s»:
      // adivinar por dominio no sirve, la diferencia entre distintas horas del mismo día es enorme.
      const cands = this.sources.candidates(it.asset);
      const ranked = await this.sources.rank(cands, { onProgress: (p) => this.onProgress(p) }).catch(() => cands);
      // El tamaño total usado para el progreso debe ser el de la fuente «que de verdad se está descargando»: los paquetes de GitHub y Gitee no son los mismos bytes
      // (compresores distintos, pueden diferir en varios MB), y si se toma el equivocado se mostraría siempre el 92 % y de repente saltaría a completado.
      const sizes = it.asset.sizes || {};
      for (const u of ranked) {
        if (sizes[u]) { total = sizes[u]; break; }
      }
      // downloadMulti: los bloques se descargan a la vez desde «GitHub directo» y desde el «espejo», sumando el ancho de banda;
      // cuando solo hay una fuente disponible o la otra no admite Range, vuelve por sí mismo a bloques de una sola fuente.
      await downloadMulti(ranked, file, {
        connections: conns,
        onProgress: (pr) => {
          const pct = pr.percent != null ? pr.percent : (total ? Math.round((pr.got / total) * 100) : 0);
          const mb = `${(pr.got / 1048576).toFixed(1)} MB${total ? ` / ${(total / 1048576).toFixed(1)} MB` : ''}`;
          const sp = Number(pr.speed) > 0 ? ` · ${(pr.speed / 1048576).toFixed(2)} MB/s` : '';
          this.onProgress({
            stage: 'download',
            percent: Math.max(1, Math.min(99, pct)),
            message: `Descargando ${mb}${sp}`,
            speed: pr.speed,
          });
        },
      });
    }

    if (/\.zip$/i.test(file)) {
      const out = path.join(dir, 'payload');
      fs.rmSync(out, { recursive: true, force: true });
      fs.mkdirSync(out, { recursive: true });
      await this._extract(file, out);
      this.onProgress({ stage: 'ready', percent: 100, message: 'Paquete de actualización descomprimido' });
      return { mode: 'zip', payload: out, version: it.version };
    }
    this.onProgress({ stage: 'ready', percent: 100, message: 'Instalador descargado' });
    return { mode: 'setup', payload: file, version: it.version };
  }

  /**
   * Descarga y ensambla el paquete fragmentado.
   * @param {{name:string, size:number, parts:Array<{index:number,size:number,urls:string[]}>}} asset
   */
  async _downloadParts(asset, target, conns, total) {
    const dir = path.dirname(target);
    let doneBytes = 0;
    const fd = fs.openSync(target, 'w');
    try {
      for (const part of asset.parts) {
        const tmp = path.join(dir, `${asset.name}.${part.index}.tmp`);
        const cands = [];
        for (const u of part.urls) {
          for (const c of this.sources.candidates(u)) if (!cands.includes(c)) cands.push(c);
        }
        // eslint-disable-next-line no-await-in-loop
        const ranked = await this.sources.rank(cands, {
          onProgress: (p) => this.onProgress({ ...p, percent: Math.max(1, Math.min(99, Math.round((doneBytes / (total || 1)) * 100))) }),
        }).catch(() => cands);
        // eslint-disable-next-line no-await-in-loop
        await downloadAnyParallel(ranked, tmp, {
          connections: conns,
          onProgress: (pr) => {
            const got = doneBytes + (pr.got || 0);
            const pct = total ? Math.round((got / total) * 100) : 0;
            const sp = Number(pr.speed) > 0 ? ` · ${(pr.speed / 1048576).toFixed(2)} MB/s` : '';
            this.onProgress({
              stage: 'download',
              percent: Math.max(1, Math.min(99, pct)),
              message: `Descargando ${(got / 1048576).toFixed(1)} MB${total ? ` / ${(total / 1048576).toFixed(1)} MB` : ''}`
                + ` (parte ${part.index}/${asset.parts.length})${sp}`,
              speed: pr.speed,
            });
          },
        });
        const buf = fs.readFileSync(tmp);
        if (part.size && buf.length !== part.size) {
          throw new Error(`La parte ${part.index} tiene un tamaño incorrecto (${buf.length} ≠ ${part.size}); se abortó, puedes reintentar`);
        }
        fs.writeSync(fd, buf, 0, buf.length, doneBytes);
        doneBytes += buf.length;
        fs.rmSync(tmp, { force: true });
      }
    } finally {
      fs.closeSync(fd);
    }
    if (total && doneBytes !== total) {
      throw new Error(`El paquete de actualización ensamblado tiene un tamaño incorrecto (${doneBytes} ≠ ${total}); se abortó, puedes reintentar`);
    }
  }

  async _extract(zipPath, dest) {
    const zf = new ZipFile(zipPath);
    try {
      const names = zf.names().filter((n) => !n.endsWith('/'));
      let i = 0;
      for (const n of names) {
        i += 1;
        const target = path.join(dest, n.replace(/\\/g, '/'));
        if (!target.startsWith(path.resolve(dest))) continue;   // protección contra zip-slip
        fs.mkdirSync(path.dirname(target), { recursive: true });
        await zf.pipeTo(n, fs.createWriteStream(target));
        if (i % 20 === 0) {
          this.onProgress({
            stage: 'extract',
            percent: Math.min(99, Math.round((i / names.length) * 100)),
            message: `Descomprimiendo ${i}/${names.length}`,
          });
        }
      }
    } finally {
      try { zf.close(); } catch (_) { /* ignore */ }
    }
  }

  /**
   * Genera y lanza el script de «reemplazar + reiniciar», tras lo cual quien llama se encarga de cerrar la aplicación.
   * @param {{mode:'zip'|'setup', payload:string, version:string}} job
   * @param {{waitPid?:number, spawn?:boolean}} [opts] en las pruebas se puede indicar otro pid / no iniciar de verdad
   */
  apply(job, opts = {}) {
    const exe = this.exePath;
    const dir = this.installDir;
    const logFile = path.join(this.updateDir, 'update.log');
    fs.mkdirSync(this.updateDir, { recursive: true });
    const waitPid = opts.waitPid || process.pid;

    const lines = [
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `$log = ${psq(logFile)}`,
      `function Note($m) { Add-Content -Path $log -Value ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m) }`,
      `Note 'updater start'`,
      // Se espera a que este proceso termine de verdad (como máximo 90 segundos); si no, el exe/dll siguen en uso
      `try { Wait-Process -Id ${waitPid} -Timeout 90 } catch { }`,
      `Start-Sleep -Milliseconds 700`,
    ];

    if (job.mode === 'zip') {
      lines.push(
        `$src = ${psq(job.payload)}`,
        `$dst = ${psq(dir)}`,
        `$ok = $false`,
        `for ($i = 1; $i -le 12; $i++) {`,
        `  Copy-Item -Path (Join-Path $src '*') -Destination $dst -Recurse -Force`,
        `  $probe = Join-Path $dst ${psq(path.basename(exe))}`,
        `  if (Test-Path $probe) { $ok = $true; Note "copy pass $i ok"; break }`,
        `  Note "copy pass $i failed, retry"; Start-Sleep -Milliseconds 600`,
        `}`,
        `if (-not $ok) { Note 'copy failed' }`,
        // Los archivos que ya se eliminaron en la versión nueva no desaparecen por sobrescribir, pero conservarlos es inofensivo;
        // solo se limpia la carpeta de descompresión de esta vez, para no ocupar en vano varios cientos de MB.
        `Remove-Item -Path $src -Recurse -Force`,
      );
    } else {
      lines.push(
        `Note 'run installer'`,
        `$p = Start-Process -FilePath ${psq(job.payload)} -ArgumentList '/S' -PassThru -Wait`,
        `Note ("installer exit " + $p.ExitCode)`,
        `Start-Sleep -Milliseconds 800`,
      );
    }

    lines.push(
      `if (Test-Path ${psq(exe)}) { Start-Process -FilePath ${psq(exe)}; Note 'relaunched' }`,
      `Note 'updater done'`,
      `Start-Sleep -Milliseconds 400`,
      `Remove-Item -Path ${psq(path.join(this.updateDir, job.version))} -Recurse -Force`,
      // Si fallan las sentencias de limpieza del final (la carpeta ya se borró / un antivirus la está usando), no debe hacer creer a quien llama que la actualización falló
      `exit 0`,
    );

    const script = lines.join('\r\n');
    fs.writeFileSync(path.join(this.updateDir, 'apply.log.ps1'), script, 'utf8');
    if (opts.spawn === false) return script;
    // -EncodedCommand usa base64 UTF-16LE: aunque aparezcan rutas en chino en el script no se estropean por una decodificación GBK
    const b64 = Buffer.from(script, 'utf16le').toString('base64');
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    // Aquí **no se puede** usar detached: algunos antivirus / directivas de sandbox bloquean directamente los «procesos de consola desacoplados»,
    // y el síntoma es que el script directamente no se ejecuta, sin decir nada (la interfaz de actualización se queda en «Reemplazando el programa y reiniciando»).
    // En Windows, que termine el proceso padre no mata a los procesos hijo normales, así que un «proceso hijo normal + unref» también puede seguir trabajando
    // después de que salgamos, con aún mejor compatibilidad.
    const child = spawn(ps, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-WindowStyle', 'Hidden', '-EncodedCommand', b64,
    ], { stdio: 'ignore', windowsHide: true });
    child.unref();
    return true;
  }

  /** En escenarios en que no se puede abrir la interfaz (o no hay recursos instalables automáticamente), se entrega la página de publicaciones al navegador */
  static repoUrl() {
    return `https://github.com/${OWNER}/${REPO}/releases`;
  }
}

module.exports = { Updater, cmpVer, OWNER, REPO };
