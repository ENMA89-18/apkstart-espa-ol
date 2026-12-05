# Recorrido del código de la pila del entorno (sources / download / provision / updater / store / layers / utilidades)

> Versión del código: `package.json` = **0.3.5**, `main` = `src/main.js`.
> Los números de línea corresponden a la copia de trabajo actual (`D:\apkstart-dsh\apkstart`); los archivos pueden haber cambiado, así que antes de citar conviene volver a comprobar el número de línea a partir del nombre de la función.
> Alcance de la lectura: `src/core/{sources,download,provision,updater,store,layers,logfile,notify,android,display}.js`,
> y de paso los llamadores `src/main.js` / `src/core/{engine,emulator,installer}.js` y `test/`.
> Este documento solo describe hechos del código; «✓» = hay prueba, «✗» = sin cobertura.

Dirección de las dependencias (importante, para evitar `require` circulares):

```
main.js ──> engine.js ──> provision.js ──> sources.js ──> version.js
   │            │              │  │
   │            │              │  └──> download.js
   │            │              └─────> store.js / doctor.js / zip.js
   │            ├──> emulator.js ──> provision.js / logfile.js
   │            └──> layers.js ──> store.js (require diferido dentro de summary)
   ├──> updater.js ──> sources.js / download.js / zip.js / version.js
   ├──> installer.js ──> store.js / provision.js (a través de runtime.provisioner)
   └──> android.js / notify.js / display.js / logfile.js
```

El motivo de que `version.js` exista por separado está escrito en `version.js:2-4`: evitar que `updater ↔ sources` se requieran mutuamente y formen un ciclo.

---

## 1. `src/core/sources.js` — doble fuente GitHub / Gitee + espejo + medición de velocidad + caché con cortacircuito

### Responsabilidad
Abstrae «leer la información de versión» y «obtener la dirección de descarga» como un conjunto de URL candidatas ordenadas por **velocidad medida en bytes reales**, y hace un cortacircuito de corta duración con las fuentes limitadas o que dan error.

### Interfaz pública

| Exportación | Firma | Descripción |
|---|---|---|
| `Sources` | `new Sources(settingsFn)` | `settingsFn: () => settings`, que se lee en el momento de cada decisión (no se cachean los ajustes) |
| `Sources#blockedReason` | `(id: 'github'\|'gitee') => string\|null` | `null` = disponible; si no, devuelve el motivo legible `Omitida temporalmente (no se volverá a intentar durante N minutos)` (230-234) |
| `Sources#fetchReleases` | `() => Promise<Array<{source,name,web,rel?,error?}>>` | Según `sourcePreference` decide si pregunta a un lado o a los dos, concurrentemente con `Promise.all` (237-271); las pruebas pueden sobrescribirlo |
| `Sources#latest` | `({force=false}) => Promise<Merged>` | Información de versión ya fusionada (véase abajo), con caché de 10 minutos (277-364) |
| `Sources#candidates` | `(assetOrUrl: string\|{url}\|{urls:[]}) => string[]` | Primero la fuente de origen y después los espejos, sin duplicados y conservando el orden (371-393) |
| `Sources#rank` | `(urls, {onProgress}) => Promise<string[]>` | Ordena por velocidad medida cacheada durante 30 minutos, de mayor a menor; con ≤1 dirección vuelve directamente (399-432) |
| `Sources#reset` | `() => void` | Vacía la caché de velocidades + la caché de versión + el cortacircuito (435-439) |
| `SOURCES` | `{github:{id,name,api,web}, gitee:{...}}` | Constante, con el owner fijado en 22-24 |
| `measure` | `(url, {bytes=256*1024, timeoutMs=9000}) => Promise<{url,ok,got,ms,ttfb,speed,error?}>` | Descarga de verdad 256 KB para medir el rendimiento (108-157) |
| `withMirror` | `(url, prefix) => string` | Completa la barra final del prefijo; si no es `http(s)://` devuelve `''` (160-164) |
| `mirrorList` | `(settings) => string[]` | El prefijo personalizado es el único que surte efecto → después los espejos integrados cuando `autoMirror!==false` (207-213) |
| `KNOWN_MIRRORS` | `['https://ghfast.top/','https://gh-proxy.com/']` | 42-45 |

Estructura que devuelve `latest()` (350-361):

```js
{
  version, tag, name, notes, htmlUrl, publishedAt,
  assets: [{ name, size, url, urls: string[], sizes: { [url]: bytes },
             parts?: [{index,size,urls:[]}], partial?: bool, source }],
  sources: [{ source, name, tag }],      // fuentes que participaron en la fusión
  unreachable: [{ source, name, error }],
  bySource,                              // fuente ganadora
  stale?: true, staleReason?             // todas las fuentes caídas pero hay un resultado antiguo a mano (296)
}
```

### Implementación clave

**1) Obtención de la versión = preguntar a los dos lados a la vez + degradar a la interfaz de lista (248-269)**
- Primero `${api}/releases/latest` y, si falla, `${api}/releases?per_page=10` y se toma la primera que no sea `draft`;
- Un repositorio privado de Gitee responde **404 "Not Found Project"** (y no 401), y en ese caso se puede indicar el `runtime.giteeToken` de solo lectura (243-246 compone `access_token`);
- Solo `403/429` se anotan en el cortacircuito, con `_blockMs = 15min` (226, 263). **El cortacircuito también se vuelve a anotar dentro de `latest()`** (286-290), y el comentario explica que es para que «quién proporciona el resultado» sea sustituible en las pruebas (así lo inyecta auto-test).

**2) Estrategia de fusión**
- El número de versión toma el más alto con `cmpVer` (299), y después **solo se conservan los recursos de esa misma versión** (307-310);
- Lista blanca de recursos: `/^ApkStart/i` (316), que excluye el paquete de código fuente que Gitee cuelga automáticamente;
- Los recursos del mismo nombre de distintas fuentes se fusionan en `urls[]`, y **el `sizes{}` se anota por dirección** (334-348): los bytes que comprimen las dos fuentes son distintos y jamás se pueden promediar;
- Cuando en la misma versión hay a la vez un paquete completo y fragmentos, se **prefiere el paquete completo** (326-327);
- Si todas las fuentes fallan pero existe `_relCache.value` → se devuelve el resultado antiguo marcado `stale` (292-298), para que la interfaz no dé error directamente.

**3) Tres capas de caché**

| Caché | Campo | TTL | Invalidación |
|---|---|---|---|
| Medición de velocidad | `_rankCache: Map<url,{at,ok,speed}>` | 30min (219) | `reset()`; `ok=false` también se cachea y al ordenar cuenta como -1 (418-421) |
| Versión | `_relCache: {at,key,value}` | 10min (223) | `key` no coincide (cambió `sourcePreference`) / `force` / `reset()` |
| Cortacircuito | `_blocked: Map<sourceId, untilMs>` | 15min (226) | `reset()` |

**4) La medición de velocidad es «en serie» (408-417)**: el comentario deja claro que en paralelo se disputarían el ancho de banda, y lo medido pasaría a ser «quién se lo lleva con más fuerza». El coste en el peor caso es `número de candidatos × 9s` (el `timeoutMs` de `measure`).

**5) El rendimiento solo cuenta el tiempo «después de recibir el primer byte» (120-122)**: `span = now - (firstAt || t0)`, que excluye el coste fijo de TLS/DNS; si no, una fuente de «alta latencia pero mucho ancho de banda» se juzgaría erróneamente como lenta.

**6) Reconstrucción de fragmentos `groupParts` (172-204)**: `xxx.zip.part1/.part2` → recurso lógico `{name, size=Σ, parts:[{index,size,urls:[]}], partial:true}`; si falta una dirección o la numeración no es consecutiva → `broken`, y `list` lo filtra; la lista `broken` se devuelve pero `latest()` **no la expone hacia fuera**.

### Trampas e invariantes

- **100 MiB por archivo en Gitee** (comentarios de 172-204, `.github/release.yml:36-44,78-100`): si se supera se corta en `.part1/.part2`; `updater._downloadParts` se encarga de volver a unirlos.
- **Las entradas de recursos de Gitee no tienen `size`** (198-201): por eso la «integridad» solo exige «fragmentos consecutivos + cada fragmento con dirección», y no se puede exigir `size>0`; cuando el tamaño es desconocido el progreso se muestra según los bytes recibidos.
- **El paquete de código fuente `v1.2.3.zip` / `.tar.gz` se cuela entre los recursos** (313-316): lo frena la lista blanca `^ApkStart`; una coincidencia por sufijo como `\.zip$` descargaría el paquete de código fuente como paquete de actualización.
- **El espejo solo puede aplicarse a direcciones de GitHub** (366-369, 385-390): ghfast / gh-proxy solo hacen de proxy de GitHub, y concatenarlo con Gitee solo da 403, con una medición de velocidad de más en vano.
- **Los recursos del mismo nombre deben conservar todas las direcciones** (329-333): antes se deduplicaba por nombre, «usando el primero que llegaba»; con GitHub delante se descartaba la dirección de Gitee → la elección automática de fuente degeneraba en usar solo GitHub.
- `SAMPLE_BYTES = 256KB` (52), pero el comentario de `provision.installRuntimePack:532` aún dice «128KB» — **el comentario está desfasado; la implementación es de 256KB**.
- En `measure`, lo que devuelve `openUrl` es `res` (el flujo), y en `done()` el `req.destroy()` cierra el flujo y no el objeto de la petición (el `req = res` de 115-132); funciona, pero el nombre induce a error.
- `groupParts` también juzga `broken` un `part0` (que empieza en 0) (196 exige `index === i+1`).
- Invariante: el primer elemento de `candidates()` es siempre la **URL original de la fuente de origen** (380-382), y `rank()` solo ordena cuando `length>1` (401); esa es la garantía de que «en el peor caso todavía se pueda descargar directamente».

### Quién lo llama
- `src/core/provision.js:16`（require）、`:145`（`new Sources(() => store.getSettings())`）、`:149-151`（`get sources`）、`:535`（`rank`）、`:588`（`candidates`，`_downloadUrls`）。
- `src/core/updater.js:23,47` (`new Sources(this.settings)`), `:74` (`latest`), `:140-141` (`candidates`+`rank`), `:191-196` (cada fragmento hace su propio `candidates`+`rank`).
- `src/main.js:819-825`: si en Ajustes se cambia `sourcePreference/mirrorPrefix/autoMirror` → `updater.sources.reset()` + `provisioner.sources.reset()`. **Ojo**: aquí no se vacían `provisioner._cache.pack / emulatorUrl / sysimgUrl / playUrl` (véanse las trampas del §3).

### Cobertura de pruebas (`test/auto-test.js`)
- ✓ `:843` las direcciones candidatas incluyen el prefijo de espejo, y el prefijo personalizado tiene prioridad sobre los espejos públicos
- ✓ `:864` el resultado de la medición se ordena por velocidad, y si todo falla se mantiene el orden original sin perder direcciones utilizables (y se verifica `reset()`)
- ✓ `:878` el paquete de código fuente que Gitee adjunta automáticamente (`v1.2.3.zip`) nunca puede tomarse por un paquete de instalación
- ✓ `:901` los recursos de Gitee no tienen `size`: el grupo de fragmentos debe seguir siendo válido
- ✓ `:926` el recurso fragmentado debe llegar hasta `updater.asset`
- ✓ `:949` al fusionar versiones solo cuentan los recursos de la misma versión
- ✓ `:976` cuando el paquete completo del mismo nombre está en ambos lados se conservan las dos direcciones
- ✓ `:1282` el resultado de la versión se cachea 10 minutos, y `force` fuerza una nueva consulta
- ✓ `:1300` el cortacircuito por 403 salta + texto de `blockedReason` + `reset()` lo levanta
- ✓ `:1323` cuando ninguna fuente es alcanzable se vuelve al resultado anterior (`stale`)

---

## 2. `src/core/download.js` — un flujo / bloques / paralelo multifuente + reanudación + perro guardián

### Responsabilidad
Un descargador de cuatro capas que solo depende de `http/https/fs`: reanudación de un solo flujo → bloques de una sola fuente → bloques multifuente (suma de ancho de banda) → cambio de fuente sucesivo; todas con perro guardián de inactividad y la protección de «garantizar el settle».

### Interfaz pública

| Exportación | Firma | Devuelve |
|---|---|---|
| `openStream` | `(url, {method='GET', headers={}, redirects=0}) => Promise<IncomingMessage>` | Sigue 301/302/303/307/308 (≤6 saltos), tiempo de inactividad del socket de 30 s (15-36) |
| `head` | `(url) => Promise<{status,size,type,error?}>` | Nunca lanza; al fallar `status:0` (38-50) |
| `sha256File` | `(file) => Promise<hex>` | 52-60 |
| `download` | `(url, dest, opt) => Promise<{file,size}>` | `opt = {onProgress,signal,expectSha256,retries=2,idleMs=30000}` |
| `downloadParallel` | `(url, dest, opt) => Promise<{file,size,parallel:n}>` | `opt += {connections=8,minChunk=1MB,retries=3}` |
| `downloadAny` | `(urls, dest, opt) => Promise<{file,size,url}>` | Prueba por orden, y si todas fallan lanza un error agregado (314-326) |
| `downloadMulti` | `(urls, dest, opt) => Promise<{file,size,parallel,sources,multi,resumed}>` | `opt += {minChunk=2MB,retries=6,idleMs=20000,slowAfterMs=45000,slowBps=120*1024}`（338-548） |
| `downloadAnyParallel` | `(urls, dest, opt) => Promise<{file,size,url}>` | Usa por orden `downloadParallel` (551-563) |

Cuerpo de la devolución de llamada `onProgress`: `{got,total,percent,speed,eta}` (`downloadMulti` añade además `sources`).

### Implementación clave

**1) `download()`: un solo flujo + reanudación (68-173)**
- Antes de cada intento `statSync(dest).size` → `Range: bytes=existing-` (75-77);
- `416` se considera «ya completo», y se hace `break` directamente (82-86);
- `200` con `existing>0` = el servidor no admite reanudación → `rmSync` y reescribir (97-100);
- Si no es 200/206: como máximo `retries=2` reintentos, con **espera fija de 1500 ms** (87-90);
- Perro guardián de inactividad `idleMs` (por defecto 30 s): `kick()` lo reinicia cada vez que llegan datos, y al agotarse `res.destroy()` + `finish(Error('Conexión estancada (mucho tiempo sin datos)'))` (112-130). El comentario (109-111) deja constancia: cuando la conexión se queda en silencio `res` no emite ni `end` ni `error`, `pipe` nunca llega a `finish`, y toda la descarga se cuelga sin ningún error;
- `signal.abort` → `res.destroy(new Error('Cancelado'))` (132-133);
- Al terminar se fuerza `onProgress({percent:100})` (162-163); si `expectSha256` no coincide → se borra el archivo + se lanza un error (165-171).

**2) `downloadParallel()`: bloques de una sola fuente (180-311)**
- Si ya hay un archivo no vacío → se vuelve directamente a `download()`, para evitar perder el estado de los bloques (188-191);
- Detección de Range: `Range: bytes=0-0`, solo con 206 + `content-range` se paraleliza; con `total < minChunk*2` también se vuelve a un solo flujo (193-210);
- `n = min(connections, ceil(total/minChunk))`，`per = ceil(total/n)`（212-213）；
- Primero se crea un archivo vacío con `ftruncateSync(fd,total)`, y cada bloque escribe en su posición con `fs.writeSync(fd, buf, 0, len, pos)` (219-220, 268);
- Cada bloque tiene como máximo `retries=3`, con espera `800 * tries` ms (285-300);
- Al terminar se verifica `size === total`, y si no se lanza «Descarga incompleta» (307-310).

**3) `downloadMulti()`: bloques multifuente (338-548)**
1. `list = deduplicar(urls)`; si solo hay una → `downloadParallel` (350-352);
2. Con `Promise.all` se sondea de forma concurrente el tamaño total de `content-range` de cada dirección (355-365); si ninguna admite Range → `downloadAnyParallel` (367-370);
3. **El tamaño total de referencia se toma de `usable[0].total`**, es decir, el primero ordenado por `rank()` (la fuente más rápida), y no `Math.max` (371-377); solo se mezclan las fuentes con `total === ese valor` (378-381);
4. `n = clamp(2..connections, ceil(total/minChunk))`, y los bloques se asignan a las fuentes por turnos con `i % same.length` (384, 409-416);
5. **Archivo auxiliar (sidecar) de reanudación por bloques** `${dest}.chunks.json` (391-405): solo se acepta si `m.total===total && m.n===n && tamaño de dest===total`; si no, se borra el archivo + el sidecar y se vuelve a descargar. Los bloques completados hacen `doneSet.add(c.start)` + `saveMeta()` (518-520);
6. Al reanudar, los bloques ya completados cuentan en `got`, y el progreso no vuelve a 0 (425-427);
7. **Cambio de fuente por baja velocidad**: cuando un bloque lleva `slowAfterMs=45s` y la media está por debajo de `slowBps=120KB/s`, y `c.rotates < 2` → `res.destroy()` + se lanza «velocidad demasiado baja en esta fuente… se reintenta con otra fuente», conservando `c.pos` (446-451, 492-503). El comentario nombra el fenómeno: **«atascado en el 95 % sin moverse»**;
8. Cada bloque tiene `retries=6` (el comentario dice: 3 no bastan cuando «dos de las tres fuentes se paran de vez en cuando»), y al fallar `c.src += 1` cambia de fuente, con espera `600 * tries` (523-534);
9. Al salir por fallo se hace `saveMeta()` y se vuelve a lanzar (526-528), y tras el éxito `rmSync(meta)` (542).

**10) La doble garantía de «garantizar el settle»**: `fetchChunk` mantiene por su cuenta `settled` + `finish()`, y el perro guardián llama directamente a `finish`, porque `res.destroy(err)` a veces solo emite `close` y no `error` (466-480).

### Trampas e invariantes

- **La multifuente solo puede mezclar fuentes cuyo «tamaño total declarado coincide»** (371-381), pues si no se ensamblaría un archivo dañado; cuando los tamaños difieren (GitHub/Gitee comprimen cada uno por su cuenta) solo se va por la más rápida.
- **`c.rotates` debe inicializarse explícitamente a 0** (comentario de 415): `undefined < 2` es `false`, y la lógica de cambio de fuente nunca se dispararía (un bug histórico).
- **En cada petición solo se permite cambiar de fuente una vez** (459-463): tras destruir la misma conexión aún pueden llegar paquetes ya almacenados en búfer, lo que dispararía de nuevo el cambio de fuente y saltaría una de más.
- **La reanudación solo vale para `download()` y `downloadMulti`**, y `downloadParallel`, al ver un archivo a medias, degrada a un solo flujo (188-191) — es una decisión de diseño, no un bug.
- `provision.installQemu:1100` pasa `{ resume: true }`, pero `download()` no tiene ninguna opción `resume` (69) y la reanudación es automática: **ese parámetro es inútil/un resto histórico**.
- `downloadMulti` no trata `opt.signal` (solo lo hace `download()`), y por ahora la descarga multifuente solo se puede cancelar por tiempo agotado/lanzando un error.
- La rama `416` de `download()` hace `break` y toma el «archivo ya existente» por un archivo completo (82-86); si `existing > total` (la vez anterior se escribió mal) no se autorrepara, y solo `expectSha256` lo cubre.
- El `timeout: 30000` de `openStream` es el tiempo de inactividad del socket, y **no hay un tiempo de conexión (connect) aparte**; cuando el DNS se cuelga se confía en los temporizadores de `measure/rank` del nivel exterior.
- El UA es `ApkStart/0.2` en `download.js:13` y `ApkStart/0.3` en `sources.js:64`, dos valores inconsistentes (sin efecto funcional, solo en registros/estadísticas del servidor).
- Invariante: el `onProgress` de todas las funciones de descarga recibe siempre una llamada con `percent:100` antes de terminar con éxito (163, 308, 545), de modo que la interfaz no se queda en el 99 %.

### Quién lo llama
- `src/core/provision.js:14` (require), `:434` `downloadAny` (adb), `:541` `downloadMulti` (paquete completo del entorno), `:912` `downloadAnyParallel` (emulator), `:1010` (imagen Play), `:1052` (aehd), `:1143` (ISO), `:628-629`/`:1071-1072` `openStream` (para obtener el índice/la página de directorio), `:1226-1228` `head` (`probeSources`).
- `src/core/updater.js:20,150` (`downloadMulti` del paquete de actualización), `:198` (`downloadAnyParallel` de cada fragmento).
- `test/engine-test.js:32`; `test/boot-test.js:23,38` (descarga real del ISO, mediante `test:boot`).

### Cobertura de pruebas
`test/engine-test.js`
- ✓ `:83` descarga completa + seguir redirecciones
- ✓ `:89` reanudación (ya existe un archivo a medias)
- ✓ `:101` sondeo HEAD + SHA256
- ✓ `:108` un fallo de verificación SHA256 limpia el archivo
- ✓ `:118` descarga por bloques en paralelo: el contenido ensamblado de varias conexiones coincide
- ✓ `:133` cuando la fuente no admite Range se vuelve automáticamente a un solo flujo

`test/auto-test.js` (levanta un servicio http local y sirve bytes reales)
- ✓ `:995` descarga paralela multifuente: cuando las dos fuentes tienen distinto tamaño se sigue a la más rápida
- ✓ `:1068` los distintos bloques se descargan de distintas fuentes, y los bytes ensamblados deben coincidir exactamente
- ✓ `:1108` tras un fallo, al reintentar solo se completan los bloques que faltan (sidecar)
- ✓ `:1155` si tras establecerse la conexión no llega ni un byte, debe agotar el tiempo y cambiar de fuente en lugar de colgarse
- ✓ `:1198` cuando una fuente solo llega a decenas de KB/s se cambia de fuente, en lugar de atascarse en el último % sin moverse
- ✓ `:1251` cuando solo hay una dirección disponible vuelve a los bloques de una sola fuente
- ✓ `:1033` el paquete de actualización fragmentado se vuelve a ensamblar en orden, y si el tamaño no coincide se aborta al instante (`updater._downloadParts`)

---

## 3. `src/core/provision.js` — autoarranque del entorno (adb / emulator / system image / qemu / aehd)

### Responsabilidad
Sin depender de emuladores de terceros, hace que adb, emulator, la imagen del sistema, AEHD, QEMU y el disco virtual pasen todos por «descarga→verificación→descompresión/instalación→escritura en disco», y gestiona de forma unificada dónde debe colocarse cada archivo (`paths()`), si hay espacio suficiente (`guardDisk`) y si están bien instalados (`checkEnv`).

### Interfaz pública (`class Provisioner`, exporta `{Provisioner, SOURCES, MIN_SIZE, absUrl, baseOf}`)

| Miembro | Firma | Descripción |
|---|---|---|
| `constructor` | `(appRoot)` | 140-146; internamente `_sources = new Sources(() => store.getSettings())` |
| `get sources` | `Sources` | 149-151, comparte con el updater el mismo juego de ajustes de espejo/medición de velocidad |
| `get root` | `string` | `settings.runtime.dir` o `%APPDATA%\apkstart\runtime` (192-195) |
| `paths()` | `Paths` | 197-245, véase la tabla de abajo |
| `ensureDirs()` | `Paths` | Crea root/qemu/platform-tools/images/_tmp/avdHome (247-253) |
| `guardDisk` | `(component, targetDir) => Promise<freeMB>` | Si no hay espacio, lanza directamente un error legible (262-277) |
| `hypervisor` | `() => Promise<{whpx,dll,hypervisorPresent,note}>` | Solo hace comprobaciones de archivos de nivel de milisegundos (281-296) |
| `adbVersion` / `qemuVersion` / `emulatorVersion` | `() => Promise<{ok,path,version}>` | Cada una con caché en memoria de 30 s (298-338, 687-714) |
| `inspectIso` | `(file) => {ok,iso9660,rawImage,size,reason,magic}` | Lee `CD001` en `0x8001` (341-365) |
| `checkEnv` | `() => Promise<Env>` | 367-424, el «estado» de la interfaz depende por completo de ella |
| `installAdb` | `(onProgress) => {ok,path,version}` | 428-456 |
| `resolveRuntimePack` | `() => {url,name,size,tag,page,from}` | 476-516, Gitee/GitHub buscan a la vez `ApkStart-runtime-*.zip` |
| `installRuntimePack` | `(onProgress) => {ok,name,tag}` | 522-580, despliegue en un clic de la versión ligera |
| `extractZip` | `(zipPath,destDir,{onEntry}) => destDir` | 591-622, por encima de 64 MB usa el zip en versión de archivo y las entradas grandes en streaming |
| `resolveEmulatorUrl` / `resolveSysimgUrl` / `resolvePlayUrl` / `resolveQemuUrl` | `() => Promise<string>` | Se resuelven dinámicamente desde el índice de Google/la página de directorio, con constantes de respaldo |
| `materializeImages` | `(onLog) => Promise<count>` | 722-794, `.img.xz/.gz` → `.img` (solo una vez) |
| `systemImageInfo` / `playImageInfo` | `() => {ok,dir,size,api,tag?,note?}` | 797-839 / 972-980 |
| `emulatorAccel` | `() => Promise<{ok,kind,note,...}>` | 845-902, `-accel-check` + caché en disco |
| `installEmulator` | `(onProgress) => {ok,path,version}` | 905-937 |
| `ensurePlatformTools` / `adbVersionPath` | `() / () => bool / string` | 940-955 / 957-963 |
| `installSystemImage` | `(onProgress)` | 966-969, equivalente a `installPlayImage` (solo hay una imagen base) |
| `installPlayImage` | `(onProgress) => playImageInfo` | 1004-1044, de paso limpia `android-30` |
| `installAehd` | `(onProgress) => {ok,dir,installer}` | 1047-1062, solo descarga y no instala |
| `installQemu` | `(onProgress) => {ok,path,version}` | 1090-1130, instalación silenciosa NSIS con `/S /D=` |
| `downloadIso` / `inspectImage` / `importIso` / `importDisk` | | 1134-1195 (ruta QEMU) |
| `createDisk` | `(sizeGB=24, onProgress)` | 1199-1220，`qemu-img create -f qcow2` |
| `probeSources` | `() => {adb,qemu,iso}` | 1224-1231, sondeo HEAD de tres URL fijas |
| `envCacheGet/Set`, `invalidateEnvCache`, `_envKey` | | 154-188, caché en disco de la detección del entorno |

`paths()` devuelve (225-245):

```js
{ root, qemuDir, qemuExe, qemuImg,
  adbDir, adbExe,
  emulatorDir, emulatorExe,
  sysImgRoot,                       // ★ véanse abajo las tres ramas
  sysImgDir: <sysImgRoot>/android-34/google_apis_playstore/x86_64,
  avdHome, aehdDir,
  imagesDir, iso, disk, tmp,
  sysTag:'google_apis_playstore', sysApi:'34', sysAbi:'x86_64' }
```

`checkEnv()` devuelve (387-423):

```js
{ adb:{ok,path,version,required}, emulator:{ok,path,version,required,note},
  sysimg:{ok,dir,size,api,required,note}, playImage:{ok,dir,size,...},
  accel:{ok,kind,note}, qemu:{ok,...}, iso:{ok,path,size,iso9660,reason,...},
  disk:{ok,path,size,note}, hypervisor:{...},
  ready, engine:'emulator'|'qemu'|'none', paths }
```
`ready = adb.ok && (emulatorReady || qemuReady)`；`emulatorReady = emulator.ok && (sysimg.ok || playImage.ok)`（384、420）。

### Implementación clave

**1) Las tres reglas de ruta de `paths()` (197-245) — la única autoridad sobre «en qué unidad acaba de verdad la imagen»**

- `root`: `settings.runtime.dir`, y si está vacío `%APPDATA%\apkstart\runtime` (192-195).
- `avdHome` (237): `settings.runtime.avdDir`; si no, **si root no está bajo `DATA_DIR`** se usa `<DATA_DIR>/avd`, y si lo está `<root>/avd` (202-209). Motivo (202-206): el entorno de la versión de un solo archivo se descomprime en una carpeta temporal, y poner allí el AVD equivale a perder las aplicaciones en cada salida.
- Las tres ramas de `sysImgRoot` (217-224):
  1. `<root>/system-images` ya existe → se usa (el resultado de descomprimir el paquete completo);
  2. Si no, `<DATA_DIR>/system-images` existe → se usa (disposición de usuarios antiguos/versión de un solo archivo);
  3. Si no existe en ninguno de los dos → **se coloca en `<root>/system-images`** (instalación nueva; el comentario explica que el ensamblado del entorno en CI depende de esto, y que `DATA_DIR` puede estar redirigido a una carpeta temporal).

**2) `materializeImages()`（722-794）**
- La carpeta de origen es siempre `<root>/system-images` (723), y la **carpeta de destino `this.paths().sysImgRoot`** (726); el comentario exige expresamente que las dos usen las mismas reglas, para que no ocurra lo de «el paquete completo descomprimido en la unidad D y la imagen vuelta a expandir en AppData de C» (en la práctica 1,2 GB + 3,3 GB coexistiendo).
- Recorrido: `.img.xz` tiene prioridad sobre `.img.gz` (el Map `found`, 729-741); los demás archivos (`kernel-ranchu` / `ramdisk.img` / `.img` sin comprimir) **deben copiarse también** (728, 751-760), pues si no el emulador avisa de «falta la imagen del sistema».
- Criterio de ya expandido: `fileSize(dest) > 32MB` se omite (765).
- La descompresión de `.xz` debe esquivar la entrada ESM del paquete (771-781): `require.resolve('@napi-rs/lzma')` toma la carpeta y después `require(dir/index.js)`; el comentario explica que el Node 20 de Electron no admite `require('stream-polyfill.mjs')`, y que `exports` no permite escribir directamente `/index.js`.
- El fallo de una sola imagen solo hace `onLog('Error al expandir la imagen: …')` (790) y **no se lanza hacia arriba**.

**3) `installRuntimePack()` (522-580) — el «un clic» de la versión ligera**
- `resolveRuntimePack()`: tiene prioridad el `settings.runtime.runtimePackUrl` personalizado (477-478, `size:0`); el resultado se cachea en `this._cache.pack`, **nunca se invalida** (479, 514);
- Pregunta a la vez a GitHub/Gitee `releases?per_page=15`, busca en `assets` `/^ApkStart-runtime-.*\.zip$/i`, y toma el tag más alto según `cmpVer` (487-515);
- `guardDisk('runtime', p.root)` (525) → **`'runtime'` no está en la tabla `need`**, y cae en el valor por defecto 512 MB + 1024 MB de colchón = 1536 MB (264-266);
- Medición de velocidad con `rank(this._downloadUrls(pack.url))` (534-536), y si falla vuelve a los candidatos originales;
- `downloadMulti(urls, tmp/runtime-pack.zip, {connections: settings.runtime.downloadConnections||8})`（529、541-555）；**
  Mapa de progreso `percent = clamp(1..90, pct*0.9)**` (551);
- Compuerta de tamaño: `< 200MB` lanza un error de «descarga incompleta del paquete completo del entorno, se puede reintentar para reanudar» (556);
- `extractZip(zip, p.root, {onEntry})` (559-565), con progreso 91→99;
- Se escribe la marca `<root>/.runtime-pack.json` (`{name,tag,at,from}`) y se borra el zip (566-571);
- **Inmediatamente** `materializeImages(...).catch(() => 0)` (573-576); el comentario explica que, si no, el `checkEnv()` siguiente juzgaría que no se instaló la imagen y se iría a Google a descargar otro juego de 1,4 GB;
- Devuelve `{ok,name,tag}`, con progreso 100.

**4) `extractZip()`（591-622）**
- `fileSize > 64MB` → `new ZipFile(path)` (no se mete el paquete entero en memoria); si no, `new ZipArchive(fs.readFileSync(...))`;
- Una sola entrada con `uncompSize > 64MB` va en streaming con `zip.pipeTo()`, y las demás con `fs.writeFileSync(zip.read())`;
- `finally { zip.close() }`（618-620）。

**5) `checkEnv()` (367-424)**: `Promise.all` lanza 5 sondeos (adb/qemu/hypervisor/emulator/accel), y después se superponen `inspectIso`, `fileSize(disk)`, `systemImageInfo()`, `playImageInfo()`; `sysimg.ok` se define como `systemImageInfo().ok || playImageInfo().ok` (381-399).

**6) Caché en disco de la detección del entorno (126-188)**
- Archivo: `%APPDATA%\apkstart\cache\env.json` (129-131);
- key = `ruta del exe + exe(size:mtime) + aehd.sys(size:mtime) + si existe WinHvPlatform.dll` (154-162);
- TTL: la conclusión de disponible 6 h (126), y **la de no disponible solo se cree 10 minutos** (127, el usuario puede haber ido justo a activar la virtualización);
- Cuando falla el arranque, emulator llama a `invalidateEnvCache()` (`emulator.js:848,886`).

**7) `emulatorAccel()` (845-902)**: analiza el texto de `-accel-check`; tres reglas de respaldo: falta `emulator-check` pero hay `aehd.sys` → se juzga disponible (879-883, el comentario explica «para evitar que se juzgue erróneamente sin aceleración y se fuerce `-accel off`, ya que la emulación por software se cae directamente en algunas máquinas»); `hasAehdFile && /aehd/` → disponible (884); `hv.dll && /whpx/` → disponible (886); si no, `viaTcg: true` (888-897).

**8) Protección de disco `guardDisk()` (262-277)**

| component | need(MB) | + buffer 1024MB |
|---|---|---|
| adb | 64 | 1088 |
| emulator | 600 | 1624 |
| sysimg / playimg | 1800 | 2824 |
| qemu | 320 | 1344 |
| iso | 1100 | 2124 |
| aehd | 64 | 1088 |
| No listado (como `'runtime'`) | 512 | **1536** |

Si no hay espacio lanza: «Espacio insuficiente en el disco de destino: este componente necesita unos N MB… cambia la "Carpeta de datos del entorno" a una unidad con más espacio (Ajustes → Integración con el sistema → Carpeta de datos del entorno → Examinar)».

### Trampas e invariantes

- **El destino de la imagen debe coincidir con `paths().sysImgRoot`**: `installPlayImage` descomprime en `p.sysImgRoot` (1023), el destino de `materializeImages` es `paths().sysImgRoot` (726), y `playImageInfo` consulta `p.sysImgRoot` (974). Cualquier código nuevo que componga por su cuenta `<DATA_DIR>/system-images` reproducirá lo de «fijé la carpeta del entorno y aun así descarga en AppData».
- **La estimación de `guardDisk('runtime')` se queda corta**: 512+1024=1536 MB, cuando en realidad es «paquete de 1,5 GB + zip en disco + system.img de 3,3 GB descomprimido + expansión de .xz». Los equipos con disco pequeño fallarán en la fase de descompresión y dejarán archivos a medias (`installRuntimePack` no tiene lógica para limpiar el zip a medias, y confía en la siguiente reanudación).
- **`this._cache.pack` / `emulatorUrl` / `sysimgUrl` / `playUrl` no tienen punto de invalidación**: `main.js:819-825` solo hace `sources.reset()`. Si el usuario cambia en Ajustes `sourcePreference` o la dirección del paquete completo, dentro del mismo proceso se sigue usando la dirección antigua (`runtimePackUrl` es la excepción, porque cada vez se lee primero de los ajustes, 477).
- **El fallo de `materializeImages` lo tragan dos sitios**: su propio `.catch(e => onLog(...))` (790) ＋ el `.catch(() => 0)` del llamador (576). Si `@napi-rs/lzma` falta/lo bloquea un antivirus → la imagen nunca se expande → `checkEnv().sysimg.ok === false` → en cada inicio se vuelve a seguir el camino de «descargar el entorno» (típico «atascado en preparar el entorno»).
- **El fallo de `emulatorVersion()` no se cachea** (687-714): con `ok:false` hace return directamente, sin `envCacheSet` y sin la caché en memoria de 30 s; cada `checkEnv()` hará `execFile(emulator.exe -version)` hasta 20 s. Solo la ruta de éxito escribe caché (707-710).
- **La caché de `emulatorVersion` solo está en memoria/en disco, y `_cache.emulatorVerAt` solo se establece cuando hay éxito**, de modo que la ruta de fallo hace que el sondeo de estado lance procesos una y otra vez.
- **`extractZip` no verifica zip-slip**: `path.join(destDir, name)` se concatena directamente (606); `updater._extract` tiene la protección `startsWith(path.resolve(dest))` (updater:237), y los dos lados son inconsistentes. El paquete completo del entorno y el paquete de actualización proceden ambos de la release de este proyecto, con riesgo bajo, pero quien se incorpore no debe usar `extractZip` con entradas no confiables.
- **La dirección personalizada de `resolveRuntimePack()` tiene `size: 0`**, y el progreso de descarga solo puede basarse en el sondeo o en los bytes recibidos; en `installRuntimePack` el `total` también es 0 por ello, y el texto `mb` carecerá del «/ tamaño total».
- **`installAdb` descomprime en `p.root`** (446), y el nivel superior del zip es `platform-tools/`; `installEmulator` igual (926). Por eso root es a la vez `ANDROID_SDK_ROOT` (comentario de 232-234).
- **`ensurePlatformTools()` (939-955)**: emulator exige que bajo el SDK root exista `platform-tools`, y si no da FATAL; copia 3 archivos (`adb.exe` + dos dll) desde `engine/platform-tools`, `tools/platform-tools` o la carpeta donde está `settings.adbPath`.
- **`installAehd` solo descarga** (1047-1062), y la instalación requiere administrador: `main.js:1121-1200` usa `silent_install.bat` + UAC.
- **Instalación de QEMU**: NSIS `/S /D=<dir>`, con `/D` obligatoriamente al final y sin comillas (1112-1116); tras `setTimeout` de 600 s se mata a la fuerza (1119).
- **`systemImageInfo()` (797-839)**: primero busca en `paths().sysImgDir` y después enumera todos los `android-*/tag/abi` bajo `sysImgRoot`, `<root>/system-images` y `<appRoot>/engine/system-images` (por API descendente); cualquier juego con `system.img > 300MB` y `kernel-ranchu` cuenta como ok. Es el punto de compatibilidad de que «la versión completa puede traer solo una imagen AOSP más pequeña».
- **Relación entre `playImageInfo()` y `sysimg.ok`**: `checkEnv().sysimg.ok` combina las dos con «o» (390-399), pero `engine.ensure()` usa `env.sysimg.ok` (`engine.js:852`), así que con solo la imagen Play también se puede arrancar.
- **Invariante**: el `onProgress` de todos los `install*` informa con la forma `{stage:'download'|'extract'|'install'|'done', percent}`, `main.js:317` añade de forma unificada `component`, y en el lado de la UI `app.js:357 updateStepProgress` solo lee `percent/message`.
- Las versiones de respaldo fijadas en `SOURCES` caducarán (`emulator-windows_x64-16847572.zip`, `x86_64-34_r14.zip`, 27-41), y solo se usan cuando no se puede obtener el índice.

### Quién lo llama
- `src/core/engine.js:16,54`（`new Provisioner(appRoot)`）、`:79,202,393,995`（`paths()`）、`:109,235,368,635,849,996`（`checkEnv`）、`:264,761`（`emulatorAccel`）、`:639`（`createDisk`）、`:848`（`materializeImages`）、`:1017,1021`（`paths().root` → layers）、`:873`（`needsSetup`）。
- `src/core/emulator.js:17,29`、`:53,225`（`paths`/`ensureDirs`）、`:56,63`（`systemImageInfo`）、`:62,723`（`playImageInfo`）、`:659`（`adbVersionPath`）、`:761-762`（`emulatorAccel`+`emulatorVersion`）、`:848,886`（`invalidateEnvCache`）。
- `src/core/installer.js:95-99` (`playImageInfo` + `installPlayImage`, que se descarga bajo demanda la primera vez que aparece una aplicación ARM); `:159,169,190,489` (juicio con `playImageInfo`).
- `src/main.js`: `:314-354` (flujo principal de `autoDeploy`), `:707` (`paths().root` para la UI), `:824` (`sources.reset`), `:898,932,939,946,953,964,977` (autocomprobación/diagnóstico), `:1076-1269` (los IPC `provision:*`), `:1330,1542` (`avdHome`/`root`), `:1631` (`checkEnv` antes del precalentamiento).
- `test/engine-test.js:146-220,391-401`、`test/auto-test.js:1347-1350`、`test/boot-test.js:44`。

### Cobertura de pruebas
`test/engine-test.js`
- ✓ `:149` la carpeta del entorno por defecto está bajo la carpeta de datos
- ✓ `:156` comprobación de entorno vacío: adb no está listo, la estructura de componentes está completa
- ✓ `:166` la descompresión ZIP integrada funciona
- ✓ `:197` las url relativas del índice del SDK se completan como direcciones absolutas (`absUrl`/`baseOf`)
- ✓ `:211` las direcciones de emulator / imagen del sistema resueltas son URL absolutas descargables
- ✓ `:244` verificación de imagen: distingue ISO9660 válida / dañada / sin terminar de descargar (`inspectIso`)
- ✓ `:391` `playImageInfo` verifica la integridad de la imagen de compatibilidad API 34

`test/auto-test.js`
- ✓ `:1339` **ubicación de la imagen del sistema: una instalación nueva debe caer en la carpeta del entorno** (cubre las tres ramas de `paths().sysImgRoot`)

`test/boot-test.js:44` arranca un `checkEnv` real + arranque en equipo real (`npm run test:boot`, funciona también sin red pero necesita el ISO).

**Sin cobertura**: `installRuntimePack`, `resolveRuntimePack`, `materializeImages`, `installAdb/installEmulator/installPlayImage/installAehd/installQemu` y `guardDisk` no tienen ninguna prueba unitaria (todos requieren red real/archivos grandes).

---

## 4. `src/core/updater.js` — actualización en línea (check / prepare / apply)

### Responsabilidad
Obtiene la última versión de los Releases de GitHub/Gitee de este repositorio, elige el recurso según la forma de instalación, descarga y ensambla la carga útil, y genera un script de sobrescritura en PowerShell que, tras salir el proceso, ejecuta «reemplazar + reiniciar».

### Interfaz pública (exporta `{Updater, cmpVer, OWNER, REPO}`)

| Miembro | Firma | Descripción |
|---|---|---|
| `constructor` | `({currentVersion, exePath, isPackaged, dataDir, settings?, onProgress?})` | 38-50；`this.installDir = dirname(exePath)`，`this.sources = new Sources(settings)` |
| `get flavor` | `'setup' \| 'portable'` | 53-59: si bajo `installDir` hay `Uninstall *.exe` → `setup` |
| `get updateDir` | `<dataDir>/update` | 61-63 |
| `check` | `({force=false}) => Promise<Latest>` | 73-115, véase abajo |
| `prepare` | `(info?) => Promise<{mode:'zip'\|'setup', payload, version}>` | 121-176 |
| `_downloadParts` | `(asset, target, conns, total)` | 182-227, descarga por fragmentos + unión en orden |
| `_extract` | `(zipPath, dest)` | 229-251, con protección zip-slip, entrada a entrada en streaming |
| `apply` | `(job, {waitPid?, spawn?}) => true \| script` | 258-325; con `spawn:false` solo devuelve el script (para pruebas) |
| `static repoUrl()` | `() => 'https://github.com/RoutineMiku/apkstart/releases'` | 328-330 |
| `cmpVer` | re-exportado desde `version.js` | 333 |

`check()` devuelve (82-112):

```js
{ version, tag, name, notes, htmlUrl, publishedAt,
  asset: { name, size, url, urls[], sizes{}, source, parts?, partial? } | null,
  assets, sources, unreachable,
  flavor, hasUpdate, current, canAutoApply }
```
Elección de `asset` (77-80):
- `setup`: `/Setup\.exe$/i` → respaldo `/win.*\.exe$/i`
- `portable`：`/portable.*\.zip$/i` → `/win64.*\.zip$/i` → **`/\.zip$/i`**
`hasUpdate = cmpVer(merged.tag, current) > 0`（109）；`canAutoApply = !!asset && (asset.url || asset.parts?.length)`（111）。

### Implementación clave

**1) `check()` (73-115)** solo hace «metadatos + elegir recurso», y la dirección de descarga solo se mide en `prepare()`. `force` se pasa tal cual a `sources.latest`.

**2) `prepare()`（121-176）**
- Carpeta de la carga útil `<dataDir>/update/<version>/`;
- Si hay `asset.parts` → `_downloadParts` (133-134);
- Si no, `candidates(asset)` → `rank()` → `downloadMulti(ranked, file, {connections})` (136-163);
- **Cómo se toma el tamaño total del progreso**: `sizes[url]` se busca en el orden de `ranked` y se toma el primero conocido (142-147); el comentario explica que equivocarse haría «mostrar siempre el 92 % y saltar de repente a completado»;
- `.zip` → se descomprime en `payload/` → `{mode:'zip',payload:out}`; lo demás → `{mode:'setup',payload:file}` (166-175).

**3) `_downloadParts()` (182-227)**: cada fragmento hace por separado `candidates + rank` (una parte puede ir por Gitee y otra por un espejo), `downloadAnyParallel` a `<name>.<index>.tmp`, verifica `part.size` (si se conoce, 211-216), escribe en orden en disco con `fs.writeSync(fd, buf, 0, len, doneBytes)`, y por último verifica `doneBytes === total` (224-226). Cada fragmento entero se lee con `readFileSync` a memoria (213) — fragmentos ≤100MiB, aceptable.

**4) `apply()` (258-325) — el tramo más crítico de la cadena de actualización**
El script generado (`lines`, 265-307) hace, por orden:
1. `$ErrorActionPreference='SilentlyContinue'`, y `Note()` escribe en `<updateDir>/update.log`;
2. `Wait-Process -Id <waitPid> -Timeout 90` + `Sleep 700ms`（270-272）；
3. `mode==='zip'`: `Copy-Item -Recurse -Force` **como máximo 12 rondas**, y en cada una usa «si existe el exe de destino» como sonda y, si falla, `Sleep 600ms` (275-290); después `Remove-Item $src` (la carpeta de descompresión, 289);
4. `mode==='setup'`: `Start-Process -ArgumentList '/S' -Wait` y se registra el código de salida (291-298);
5. Se vuelve a lanzar el `exe` (300-301);
6. `Remove-Item <updateDir>/<version> -Recurse -Force`, y por último **`exit 0`** (304-306; el comentario: un fallo de limpieza no debe hacer creer a quien llama que la actualización falló).

Forma de lanzamiento (309-324):
- Primero el script se guarda en `update/apply.log.ps1` para facilitar la resolución de problemas (310);
- La ejecución real usa `-EncodedCommand` (base64 UTF-16LE, 313), y el comentario explica que **esquiva que PS 5.1 decodifique como ANSI/GBK los scripts sin BOM**, lo que estropeaba las rutas en chino;
- **No puede ser `detached`** (315-318): algunos antivirus/sandbox bloquean los «procesos de consola desacoplados», y el síntoma es que el script directamente no se ejecuta (en la interfaz «Reemplazando el programa y reiniciando» se queda atascado); se usa un proceso hijo normal + `child.unref()`;
- `spawn(ps, ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-EncodedCommand',b64], {stdio:'ignore', windowsHide:true})`。

### Trampas e invariantes

- **La versión instalada frente a la portátil se decide por «si en la carpeta de instalación hay `Uninstall *.exe`»** (53-59), sin ninguna otra marca; NSIS hace una instalación silenciosa por encima, y la portátil se sobrescribe por copia.
- **La sobrescritura no borra los archivos que sobran de versiones antiguas** (comentario de 287-288), solo limpia la carpeta de descompresión de esta vez; por eso «una dll borrada que queda» podría afectar a la versión nueva (por ahora se juzga inofensivo).
- **Tras `apply()` quien llama debe salir**: `main.js:594-596`, tras `apply(job)` hace `app.quit()` a los 900 ms; el script espera como máximo 90 s.
- **Gitee 100MiB → `.part1/.part2`** (comentario de 130-134); `sources.latest` ya ha convertido los fragmentos en un recurso lógico, y `check()` debe llevar `parts` hasta el final (88-101), cosa que protege específicamente auto-test:926.
- **`sizes` se anota por dirección**, y no se puede resolver con un único `asset.size` (142-147, sources:339-347).
- **Posible falso juicio: la coincidencia de respaldo por defecto `/\.zip$/i` toma el paquete completo del entorno por un paquete de actualización** (80). En la misma release hay a la vez `ApkStart-vX-win64-portable.zip` y `ApkStart-runtime-vX.zip` (`.github/workflows/release.yml:44,187`), y por ahora solo no hay problema porque primero acierta la regex `portable`; en cuanto se renombre el paquete portátil, `/\.zip$/i` elegirá el paquete completo del entorno de 1,5 GB y sobrescribirá la carpeta del programa.
- **`prepare` no verifica la integridad del zip descargado**, y solo `_extract` expone el error; cuando el tamaño descargado no coincide con `total`, `downloadMulti` lanza (download:546).
- **La actualización solo se comprueba una vez empaquetado**: `main.js:1665 if (app.isPackaged)`; en modo desarrollo no se consulta.
- Invariante: `apply()` debe llamarse después de que `prepare()` tenga éxito (`prepare` lanza un error si no hay carga útil, y `main.js:592` lo captura y hace `sendProgress({stage:'error'})`).
- `flavor` hace `readdirSync(installDir)` cada vez, sin caché (53-59) — una llamada de alta frecuencia producirá E/S de disco; por ahora solo se usa en check/UI.

### Quién lo llama
- `src/main.js:38` (require), `:1503-1511` (construcción, inyectando `settings`/`onProgress`), `:579-604` (`runUpdate`: `check`→`prepare`→`apply`→`quit`), `:496,584,588` (bandeja/comprobación manual + `repoUrl()`), `:1447` (`app:updateCheck`, con `force` verdadero por defecto), `:1456` (`app:updateOpen`), `:1461` (`app:updateApply`), `:1667` (comprobación silenciosa a los 8 s de iniciar).
- `src/preload.js:71-72` (`updateCheck` / `updateApply`); `src/ui/app.js`, sección «Actualización del programa» de la página de ajustes.

### Cobertura de pruebas (`test/auto-test.js`)
- ✓ `:820` la comparación de versiones compara numéricamente tramo a tramo (`cmpVer`)
- ✓ `:828` la forma de instalación decide qué recurso elegir + juicio de `flavor`
- ✓ `:926` el recurso fragmentado debe llegar hasta `updater.asset` (si no, `prepare` da «no hay direcciones de descarga disponibles»)
- ✓ `:1033` el paquete de actualización fragmentado se vuelve a ensamblar en orden, y si el tamaño no coincide se aborta al instante (`_downloadParts`)
- Cobertura indirecta: `:843/:864/:878/:901/:949/:976` (`sources`), `:995/:1068/:1108/:1155/:1198/:1251` (`downloadMulti`)
- **Sin cobertura**: el contenido del script que genera `apply()` (no hay aserción que capture `apply.log.ps1`), el zip-slip de `_extract`, la elección de `sizes` de `prepare`.

---

## 5. `src/core/store.js` — persistencia de ajustes y de la lista de aplicaciones

### Responsabilidad
Un almacenamiento JSON de «fusión de valores por defecto al leer + escritura atómica»: `%APPDATA%\apkstart\{settings.json,apps.json,icons/,apks/}`.

### Interfaz pública (`module.exports = store`)

| Miembro | Firma | Descripción |
|---|---|---|
| `DATA_DIR` / `ICON_DIR` / `APK_DIR` | `string` | 10-14；`DATA_DIR = %APPDATA%\apkstart` |
| `getSettings()` | `() => Settings` | 175-186: `deepMerge(DEFAULT_SETTINGS, contenido en disco)` + **migración forzada** |
| `saveSettings(patch)` | `(patch) => Settings` | 188-196: `deepMerge(actual, patch)`, y si existe `engine.resourceMode` lo traduce a tres interruptores |
| `getApps()` | `() => App[]` | 198-201, un archivo dañado vuelve a `[]` |
| `saveApps(apps)` | `(apps) => void` | 203-205 |
| `upsertApp(app)` | `(app) => app` | 207-214, fusiona por `package` |
| `removeApp(pkg)` / `getApp(pkg)` | | 216-223 |
| `iconPath(pkg)` / `apkPath(pkg,version='cur')` | `=> string` | 225-231 |
| `ensureDirs()` | `() => void` | 119-123 |
| `DEFAULT_SETTINGS` | objeto constante | 16-117, referenciado directamente por las pruebas y por doctor |

### Implementación clave

- **Escritura atómica** (133-138): escribe `<file>.tmp` → `renameSync`, para evitar un JSON a medias.
- **`deepMerge` (140-150)**: solo recorre recursivamente objetos normales, y los arrays y escalares se sobrescriben directamente; `base[k]` debe ser un objeto para recorrer.
- **Migración al leer (175-186) — tres sobrescrituras forzadas, sin campo de versión**:
  - `s.engine.headless = false` (179): ejecutar sin interfaz en la versión antigua ≠ no poder abrir la ventana;
  - `s.hideAfterLaunch = false` (181): al salir el shell, la versión antigua mataba todo el entorno;
  - `s.freeform = false` (184): en la versión antigua la ventanita freeform se convertía en «una ventana dentro de la ventana».
  Como se sobrescribe en cada lectura, un `true` en un settings.json antiguo queda invalidado para siempre (lo afirma auto-test:455).
- **Traducción de la política de recursos (160-170, 191-193)**: `save`→`liteMode:true/priorityMode:balanced/renderSize:540x960`; `smooth`→`false/performance/720x1280`; `balanced`→`true/balanced/auto`. Solo se dispara cuando aparece `patch.engine.resourceMode`, para evitar chocar con los interruptores de detalle.
- **Las «restricciones de hecho» de los valores por defecto** (escritas en comentarios; no las borres al leer):
  - `engine.headless:false` (28-30): en modo sin interfaz SurfaceFlinger no genera VSYNC, y la aplicación está viva pero sin imagen;
  - `engine.badGpu:''` (32-34): anota el `<versión de emulator>|<gpu>` que «se cae nada más lanzarse», y se invalida solo al actualizar el entorno;
  - `runtime.dir:''`（68）= `%APPDATA%\apkstart\runtime`；
  - `runtime.downloadConnections:8`（88）；
  - `runtime.sourcePreference:'auto'`（91）、`autoMirror:true`（94）、`giteeToken:''`（97）；
  - `runtime.compatImage:false` (78) — **prácticamente obsoleto**: `provision.checkEnv:381-384` ya no depende de él, y toma la imagen Play como imagen principal a la vez;
  - `engine.logLimitKB:2048` (55), `engine.prefetch` no existe, `engine.prewarm:true` (65);
  - `display.portrait:'900x1600'` (112), pero `main.js:276` usa `d.portrait || '540x960'` (el valor por defecto no es coherente, y en la práctica prevalece el 900x1600 que existe en settings).
- **A `DEFAULT_SETTINGS` le falta `runtime.avdDir`**: `provision.paths():207` lee `runtime.avdDir`, que para un usuario nuevo es `undefined`; solo existe tras escribirlo la UI (`ui/app.js:1203`). Del mismo modo, `runtime.installed` lo lee `engine.js:870` pero no está en los valores por defecto.

### Trampas e invariantes

- **`getSettings()` hace `readFileSync + JSON.parse` en cada llamada, sin caché en memoria** (175-186). Y `provision.paths()` lee settings de 2 a 4 veces por llamada (193, 207, 209, etc.), y `checkEnv()` se llama en muchos sitios por el sondeo de estado → lecturas de archivos pequeños de alta frecuencia. Si se quiere optimizar el rendimiento, este es el primer punto por el que empezar.
- **`saveSettings` escribe «el objeto completo ya fusionado»** (189-194), así que settings.json incluirá todos los valores por defecto de ese momento; los valores por defecto añadidos tras una actualización no se escriben, y solo se fusionan al leer — por eso la migración puede colocarse en la lectura.
- La migración es **forzada y unidireccional** (179-184); si en el futuro se quiere permitir que el usuario vuelva a activar headless, hay que cambiar esto y no la UI.
- El `renameSync` de `writeJson` falla entre volúmenes distintos (no hay problema cuando `os.tmpdir` y `DATA_DIR` están en el mismo volumen; en las pruebas, tras cambiar `APPDATA` sigue en el mismo volumen).
- Forma de aislar las pruebas: cambiar `process.env.APPDATA` y **volver a hacer require** (`auto-test.js:11,1344-1347`); `DATA_DIR` es una constante evaluada al cargar el módulo, y cambiar env dentro del mismo proceso no surte efecto — hay que tenerlo en cuenta al escribir pruebas.

### Quién lo llama
- `src/core/provision.js:12,145,192,197-237,452,1159,1187,1193,1217`。
- `src/core/engine.js:15,1017-1021` (`store.DATA_DIR`), `src/core/emulator.js:16`, `src/core/installer.js:10`, `src/core/sharer.js:10`, `src/core/layers.js:162` (require diferido dentro de `summary`).
- `src/main.js`: en todo el flujo (migración al iniciar, `app:info`, `settings:get/set`, y `bootstrabBundledRuntime:97-171` hace directamente `saveSettings({runtime:{dir}})`).
- `test/engine-test.js:147`、`test/auto-test.js:456,700,1346,1374,1386`、`test/boot-test.js:21`。

### Cobertura de pruebas
- ✓ `auto-test.js:455` migración forzada de la configuración antigua: el modo sin interfaz y «salir tras iniciar» ya no surten efecto
- ✓ `auto-test.js:1373` la política de recursos se cambia en un solo sitio y se traduce automáticamente a vCPU/prioridad/resolución
- ✓ `auto-test.js:1385` la capacidad de la partición de datos es configurable, y por defecto ya no es un número fijo
- ✓ `engine-test.js:149` la carpeta del entorno por defecto está bajo la carpeta de datos (depende de `DATA_DIR`)
- **Sin cobertura**: `upsertApp/removeApp/apkPath/iconPath`, la atomicidad de `writeJson`.

---

## 6. `src/core/layers.js` — inventario / recuperación de las capas del contenedor

### Responsabilidad
Trata la carpeta del entorno como capas de imagen para hacer un **inventario de solo lectura** y una **recuperación según una lista explícita** (por defecto `dryRun`), y ofrece a la página de ajustes un resumen de «cuánto disco ocupa todo en total».

### Interfaz pública (exporta `{analyze, prune, summary, walk, dirSize}`)

| Exportación | Firma | Descripción |
|---|---|---|
| `walk` | `(dir, out=[], depth=0) => [{path,size}]` | Lista recursiva de archivos, con **profundidad máxima 6** (15-27) |
| `dirSize` | `(dir) => bytes` | 29 |
| `analyze` | `(root, {keepAvd='apkstart.avd', aggressive=false, keepSnapshots=false}) => {total,groups,candidates}` | 36-127 |
| `prune` | `(root, {apply=false, keepAvd, aggressive, keepSnapshots, onRemove}) => {…analyze, apply, removed, saved, after}` | 133-152 |
| `summary` | `(root) => {total,totalText,runtimeText,groups,reclaimable,reclaimableText,count}` | 155-184 |

Elementos de `candidates[]`: `{path, size, reason, kind:'file'|'dir'}`.

### Implementación clave

**1) Las 8 categorías recuperables de `analyze()` (en el orden del código)**

| # | Líneas | Objetivo | reason |
|---|---|---|---|
| 0 | 48-51 | `emulator/`, `system-images/`, `avd/`, `platform-tools/` | Solo agrupa por tamaño (`groups`), no borra |
| 1 | 53-61 | `emulator/qemu/windows-x86_64/qemu-system-{aarch64,armel,i386}*` | Destinos de QEMU que no son x86_64 |
| 2 | 63-68 | `system-images/**/{NOTICE.txt,source.properties}` y >1MB | Archivos de documentación de gran tamaño dentro del paquete de imagen |
| 3 | 70-77 | `system-images/android-30` (solo cuando existe el `system.img` de API34 play), `<root>/x86_64` | Imagen antigua / carpeta con extracción desplazada |
| 4 | 79-86 | `name !== keepAvd` en `avd/*.avd` | AVD inactivo (incluye 8-16GB de datos de usuario) |
| 5 | 87-90 | `avd/**/*.lock` | Archivos de bloqueo residuales de una salida anómala anterior |
| 6 | 91-100 | `avd/<keepAvd>/snapshots` o `snapshots.stale-N` (cuando `keepSnapshots=false`) | Instantánea quickboot antigua |
| 7 | 103-110 | `<root>/_tmp`, `<root>/images` | Archivos temporales de descarga / restos antiguos de QEMU·ISO |
| 8 | 112-123 | `emulator/crashreport.exe` con `aggressive` | Solo para construir el paquete de distribución |

**2) Restricciones de seguridad de `prune()` (139-141)**
```js
const p = path.resolve(c.path), rootAbs = path.resolve(root);
if (p === rootAbs || !p.startsWith(rootAbs + path.sep)) continue;   // no sale de root, no borra root
```
Con `apply=false` **no se toca ni un archivo** (142-149), solo se devuelve la lista; si falla el borrado (en uso) se omite en silencio y se limpia la próxima vez (148).

**3) `summary()` (155-184)**: el `analyze` del entorno + 4 carpetas adicionales (`avd`, `APK_DIR`, `ICON_DIR`, `logs`), filtra los grupos de 0 bytes, y por encima de 1 GB convierte la unidad a GB.

### Trampas e invariantes

- **La lista negra de `aggressive` es una restricción dura** (comentario de 112-114): `Qt6WebEngineCoreAndroidEmu.dll` es una dependencia de tiempo de carga de `qemu-system-x86_64.exe`, y **no se puede borrar jamás**; `qsn/netsim` se conservan por prudencia.
- **`keepAvd` está fijado por defecto en `'apkstart.avd'`**, y debe coincidir con el `AVD_NAME` de `emulator.js`; si se renombra hay que sincronizar los dos sitios.
- **Con el entorno en marcha hay que pasar `keepSnapshots:true`**: `engine.cleanup()` pasa `keepSnapshots: this.vmRunning` (`engine.js:1019-1023`); si no, al borrar la instantánea de la sesión actual se dañaría la máquina en ejecución.
- La profundidad 6 de `walk` es para evitar bucles de enlaces simbólicos/que carpetas muy profundas rompan la pila; los archivos de más de 6 niveles no cuentan en el tamaño (se subestima).
- Los `candidates` de `analyze` **no incluyen** «el userdata/instantánea del AVD activo (cuando `keepSnapshots=true`)», y esa es la garantía de que «las aplicaciones ya instaladas no se limpian» (lo afirma auto-test:174).
- El `after` de `prune` es simplemente `total - saved`, sin volver a escanear, y cuando el borrado real falla difiere ligeramente de la realidad.

### Quién lo llama
- `src/core/engine.js:1017`（`usage()` → `summary`）、`:1019-1023`（`cleanup()` → `prune`）。
- `src/main.js:1004` (`runtime:usage` → `runtime.usage()` → `summary`), `:1056-1071` (`runtime:cleanup`: primero `apply:false` para obtener la lista → doble confirmación con `dialog.showMessageBox` → `apply:true`).
- `src/ui/app.js` (panel «Ocupación/limpieza» de la página de ajustes, mediante `runtime:usage`/`runtime:cleanup`).
- `test/auto-test.js:25,157,167,171`。

### Cobertura de pruebas
- ✓ `auto-test.js:139` inventario de lo recuperable: QEMU que no es x86_64, imágenes antiguas, AVD antiguos, archivos de bloqueo, instantáneas antiguas (incluye que dryRun no borra, y que tras `apply` se conservan el AVD activo y el QEMU x86_64)
- **Sin cobertura**: las 4 carpetas adicionales de `summary()`, la rama `aggressive`, el límite de profundidad.

---

## 7. Cuatro utilidades pequeñas

### 7.1 `src/core/logfile.js` — registro con rotación por tamaño

| Exportación | Firma | Descripción |
|---|---|---|
| `rotate` | `(file, limitKB) => bool` | 15-26: `size < limit` devuelve false; si no, borra el `.1.log` antiguo → `rename` a `.1.log` |
| `append` | `(file, line, limitKB=2048) => bool` | 33-45: hace una rotación **en la primera vez de cada proceso + cada 200 líneas** (39), y `appendFileSync` añade el salto de línea |
| `trimNow` | `(file, limitKB=2048) => bool` | 48-50: comprueba una vez incondicionalmente al iniciar |

- Responsabilidad: `app.log` / `emulator.log`, con append prolongado, acabarían llenándose (cabecera 2-9), y solo se conserva **una** copia `.1.log`.
- Trampas: `limitKB` se limita a ≥256KB con `Math.max(256, ...)` (39, 49); `counters` es un `Map` a nivel de módulo, que se pone a cero al reiniciar el proceso; `rotate` usa `renameSync`, y en Windows, si el archivo está en uso, falla y devuelve false (en silencio).
- Quién lo llama: `src/main.js:85` (`appLog`, `logs/app.log`), `src/core/emulator.js:577` (registro del emulador).
- Prueba: ✓ `auto-test.js:1404` cuando el registro supera el límite rota automáticamente, y solo se conserva una copia de seguridad.

### 7.2 `src/core/notify.js` — notificaciones de Android → notificaciones de Windows

| Exportación | Firma | Descripción |
|---|---|---|
| `parseRecords` | `(texto de dumpsys) => [{pkg,key,title,text}]` | 34-63 |
| `NotifyBridge` | `new NotifyBridge({getClient,getAppLabel,getAppIcon,onOpen})` | `start()/stop()`, internamente `setInterval(_tick, POLL_MS=2500)` (11, 77-89) |

Implementación clave:
- Cada 2,5 s `client.shell('dumpsys notification --noredact', {timeout:12000})` (97), **primero `isOnline()`** (96);
- Filtrado: lista blanca `SYSTEM_PKGS` + `com.android.providers.*` + `launcher` (18-32); se omiten `FLAG_ONGOING_EVENT(0x2)` y `FLAG_FOREGROUND_SERVICE(0x40)` (43-45);
- El primer `_tick` solo toma la línea base `primed`, para evitar que en el instante de arrancar salten todas las notificaciones históricas (99-104); cuando `seen` supera 500 entradas se recorta a 300 (113);
- Al pulsar `note.on('click')` → `onOpen(pkg)` (130);
- `require('electron')` en el nivel superior del módulo (9) → **las pruebas de Node puro no pueden ejecutarlo**, por eso `test/notify-test.js` se ejecuta con electron.

Quién lo llama: `src/main.js:36,682-697` (`startNotifier()`, que solo arranca `onContainerActive(true)` cuando el contenedor tiene ventanas de aplicación, `:670-678` hace `stop()` al cerrarse; `:1772` hace stop al salir).
Prueba: `test/notify-test.js` (llama a `parseRecords` con un volcado real `test/notif.txt`, **no está en `npm test`**); `NotifyBridge` en sí no tiene cobertura.

### 7.3 `src/core/android.js` — interruptores de ajustes de Android (sin necesidad de entrar en el escritorio)

| Exportación | Descripción |
|---|---|
| `ACTIONS` | 11 constantes de action `android.settings.*` (7-19) |
| `AndroidSettings` | `new AndroidSettings(runtime)`; métodos `status()`, `setWifi`, `setAirplane`, `setVolume`, `setAnimations`, `setFontScale`, `setDensity`, `tune({pkg})`, `open(action)`, `permissions(pkg)`, `grantAll(pkg)` |

Implementación clave:
- `client()` hace `await runtime.ensure()` en cada llamada (24-28), y si falla lanza «Entorno no listo»;
- `_sh(commands)` une varios comandos con `; ` en **un solo** `adb shell` (30-34), con tiempo límite de 20 s;
- `status()` usa `echo "k=$(...)"` para obtener de una vez 7 valores y luego los analiza con regex (37-61);
- `tune()`: desactiva tres animaciones + `max_cached_processes=32` + opcionalmente `deviceidle whitelist +pkg` (111-121);
- `permissions()` analiza el tramo `runtime permissions:` de `dumpsys package` y lo cierra por la sangría (131-145); `grantAll()` hace `pm grant` uno por uno, ignorando los fallos (147-156);
- Rangos de valores: `fontScale 0.85~1.3`, `density 120~640`, `volume 0~100` (79-108).

Quién lo llama: `src/main.js:1501` (`androidSet = new AndroidSettings(runtime)`), `:1404-1434` (los IPC `android:status/set/open/tune/permissions/grantAll`); `src/preload.js` los expone a la página de ajustes.
Prueba: **✗ sin cobertura** (requiere un adb real).

### 7.4 `src/core/display.js` — cálculo puro de la adaptación de pantalla

| Exportación | Firma | Descripción |
|---|---|---|
| `densityFor` | `(w,h,manual) => dpi` | con `manual>0` se limita a 120~640; si no, `min(w,h)/2.57` limitado a 200~480 (7-10) |
| `portraitSize` | `(str) => {w,h}` | Analiza `900x1600`, y si no es válido/es horizontal devuelve `{900,1600}` (12-18) |
| `defaultBounds` | `(area) => {x,y,w,h}` | Alto `area.h*0.84`, ancho 9:16, centrado (20-28) |
| `fullscreenBounds` | `(portrait, area) => {x,y,w,h}` | Llena el alto, calcula el ancho según la proporción vertical y centra horizontalmente (36-46) |
| `sizeFor` | `(mode, portrait, area) => {w,h}` | **Los dos modos devuelven el preajuste vertical** (55-57) |

Invariante clave (escrito en los comentarios): la proporción de aspecto de la ventana del emulador **queda bloqueada por el LCD al arrancar**, y un `SW_MAXIMIZE` directo solo da una ventana pegada a la izquierda y de ancho inalterado; por eso la «pantalla completa» = maximizar la ventana **sin cambiar la resolución de Android** (48-54), y cambiar de modo no requiere reiniciar el entorno.

Quién lo llama: `src/main.js:32` (require), `:274-277` (`portraitSize()` lee `display.portrait`) — **solo `portraitSize` se usa en el código de ejecución**; `densityFor/defaultBounds/fullscreenBounds/sizeFor` por ahora solo los llaman las pruebas (`appwin.js:46` tiene su propia copia `AppWindow.sizeFor`).
Prueba: ✓ `auto-test.js:465` adaptación de pantalla: ventana/pantalla completa comparten la resolución vertical, y la proporción 9:16 de la ventana se puede estirar (cubre 4 funciones).

---

## 8. Cadena completa de descarga / despliegue / actualización

### 8.1 Diagrama de flujo en texto

```
【El usuario pulsa «Completar todo»】
src/ui/app.js:371  deployAll()
   ├─ setStepBusy('all',true)  → texto del botón «Preparando…» (app.js:334)
   ├─ api.autoDeploy()         → preload.js:45  invoke('runtime:autoDeploy')
   └─ IPC runtime:autoDeploy   → main.js:870
        └─ autoDeploy()        → main.js:314  (con un bloqueo de exclusión mutua deploying, main.js:313/315)

【Flujo principal de autoDeploy main.js:314-354】
 1. env = provisioner.checkEnv()                           main.js:319
 2. needEngine = !env.emulator.ok || !env.sysimg.ok        main.js:320
 3. if needEngine && settings.runtime.preferGithubRuntime:
      installRuntimePack(progress)                          provision.js:522
        ├─ resolveRuntimePack()                             provision.js:476
        │    ├─ ¿runtimePackUrl personalizado? se usa directamente                :477
        │    ├─ GET concurrente a GitHub / Gitee releases?per_page=15  :487
        │    └─ busca en assets /^ApkStart-runtime-.*\.zip$/, toma el más alto con cmpVer  :497-515
        ├─ guardDisk('runtime', root)   [512+1024=1536MB]    :525 → :262
        ├─ sources.rank(sources.candidates(url))  medición de velocidad en serie   :534-536 → sources.js:399
        ├─ downloadMulti(urls, _tmp/runtime-pack.zip)        :541 → download.js:338
        │    ├─ Sondeo Range concurrente → solo se mezclan fuentes de «tamaño total coincidente»   download.js:355-381
        │    ├─ Bloques con 8 hilos asignados por turnos + sidecar .chunks.json     download.js:391-416
        │    └─ Perro guardián de inactividad 20 s / cambio de fuente a baja velocidad 45 s&<120KB/s      download.js:449-503
        ├─ Compuerta de tamaño <200MB → lanza «descarga incompleta del paquete completo»            :556
        ├─ extractZip(zip, root)   >64MB usa ZipFile en streaming     :559 → :591
        ├─ Escribe <root>/.runtime-pack.json y borra el zip              :566-571
        └─ materializeImages()  .img.xz/.gz → .img           :573-576 → :722
      afterPack = checkEnv()                                 main.js:328
      if emulator.ok && sysimg.ok → return {ok:true,source:'github'}
      else → se sigue con el completado desde la fuente oficial (main.js:330)
 4. Respaldo componente a componente desde la fuente oficial (solo cuando el paso anterior falla/está incompleto):
      installAdb()          provision.js:428  → downloadAny  platform-tools.zip
      installEmulator()     provision.js:905  → downloadAnyParallel + extractZip + ensurePlatformTools
      installSystemImage()  provision.js:966  → installPlayImage(:1004) → downloadAnyParallel + extractZip
 5. after = checkEnv()；ok = adb.ok && emulator.ok && sysimg.ok   main.js:347-348
 6. finally deploying=false                                 main.js:351-353

【La UI continúa con el arranque app.js:381-387】
 api.runtimeStart() → main.js:880 → runtime.ensure()        desde engine.js:787
   ├─ provisioner.materializeImages(onLog).catch(()=>{})     engine.js:848
   ├─ checkEnv()                                             engine.js:849
   ├─ killOrphanEmulators()                                  engine.js:856
   └─ boot()  si falla, diagnóstico de doctor + reintento con variantes (GPU/accel/memoria bajando nivel a nivel)

【Las dos cadenas en segundo plano tras el inicio】
 A. Despliegue automático (retraso de 20 s) main.js:1657-1661 → autoDeploy()   ← la misma función que la UI
 B. Comprobación de actualizaciones (con retraso de 8 s una vez empaquetado) main.js:1665-1676
      updater.check()                     updater.js:73
        └─ sources.latest({force})        sources.js:277
             ├─ fetchReleases() GitHub/Gitee en paralelo            :237
             ├─ 403/429 → cortacircuito de 15 min                          :286-290
             ├─ si todo falla → resultado anterior + stale                  :292-298
             └─ fusión de recursos de la misma versión (urls[] + sizes{}), parts conservados  :304-348
      info.hasUpdate → notify + send('update:state')

【El usuario pulsa «Actualizar ahora»】
 main.js:579 runUpdate()  (exclusión mutua updateBusy)
   ├─ updater.prepare(info)                              updater.js:121
   │    ├─ ¿parts?  _downloadParts()  cada fragmento mide velocidad+descarga+une en orden por separado  :182
   │    └─ si no    candidates→rank→downloadMulti          :140-163
   │    └─ .zip → _extract a update/<ver>/payload         :166-173
   ├─ updater.apply(job)                                  updater.js:258
   │    ├─ Genera el script PS (Wait-Process 90s → copiar/instalación silenciosa → reiniciar → limpiar → exit 0)
   │    ├─ Se guarda en update/apply.log.ps1 (resolución de problemas)               :310
   │    └─ spawn powershell -EncodedCommand (**no detached**) + unref  :319-323
   └─ setTimeout(900ms) → quitting=true; app.quit()        main.js:596
        └─ El script espera a que el proceso salga → sobrescribe la carpeta de instalación → Start-Process exe → borra update/<ver>
```

Cifras de temporización clave (todas son constantes puntuales; al incorporarse, no las reduzcas sin más):
- Retraso de `autoDeploy` **20 s** (`main.js:1661`, comentario: en el arranque en frío disco/CPU ya están al máximo);
- Retraso de la comprobación de actualizaciones **8 s** y solo con `app.isPackaged` (`main.js:1665-1675`);
- En `apply`, `Wait-Process -Timeout 90`, copia **12 rondas ×600ms**, limpieza 400 ms tras reiniciar (`updater.js:271-306`);
- Tras volver `apply`, la aplicación sale a los **900 ms** (`main.js:596`);
- `downloadMulti`: inactividad del bloque **20 s**, umbral de baja velocidad **45 s + 120KB/s**, **6** reintentos por bloque, tope de **2** cambios de fuente;
- `download` (un solo flujo): inactividad **30 s**, **2** reintentos ×1,5 s ante respuestas no 2xx.

### 8.2 Los puntos de esta cadena donde más fácil es que haya problemas

| # | Fenómeno (visto por el usuario) | Ubicación en el código | Mecanismo / notas |
|---|---|---|---|
| 1 | **«Atascado en preparar el entorno»**, con la barra de progreso mucho tiempo en el 1~3 % | `provision.js:531` (`percent:1` fijo) + `sources.js:412-417` (medición de velocidad **en serie**, ≤9 s por dirección) + `sources.js:52` (256KB por vez) | Con 4 candidatos (directo + 2 espejos + Gitee) son 30 s+ «sin ningún progreso en bytes». Cuanto peor la red y más candidatos, más parece una caída |
| 2 | El progreso **se queda mucho tiempo en el 99 %**, y después vuelve a «completar con la fuente oficial» | `provision.js:575-576` (`materializeImages(...).catch(()=>0)`) + `:790` (el fallo de una imagen solo hace onLog) | El fallo de expansión de `.xz` lo tragan dos capas de catch → `checkEnv().sysimg.ok=false` → `autoDeploy` va por `main.js:330` y vuelve a descargar otro juego de 1,4 GB; en el siguiente inicio volverá a intentar la expansión |
| 3 | Errores raros relacionados con `@napi-rs/lzma` | `provision.js:771-781` (`require.resolve('@napi-rs/lzma')` y después require de `index.js` por ruta de archivo) | Si al empaquetar no se incluye el binario de lzma/lo comprime asar → `Cannot find module`; el comentario explica por qué no se puede hacer directamente `require('@napi-rs/lzma')` (polyfill ESM) |
| 4 | **«Fijé la carpeta del entorno y aun así descarga en AppData»** | `provision.js:217-224` (tres ramas de `sysImgRoot`), `:726` (destino de `materializeImages`), `:237` (`avdHome`), `store.js:67-98` (`runtime.dir` vacío por defecto), `main.js:97-171` (`bootstrapBundledRuntime` **sobrescribe** `runtime.dir`) | ① Un usuario antiguo ya tiene `<DATA_DIR>/system-images` → la rama 2 sigue usándola y no la mueve; ② cuando junto al exe de la versión portátil hay `runtime/`, `bootstrapBundledRuntime` en `main.js:165-168` hace directamente `saveSettings({runtime:{dir: bundled}})`, y la carpeta fijada a mano por el usuario se sobrescribe (solo con `sameTree && existe emulator.exe` se respeta el ajuste antiguo, `:144-148`); ③ el AVD tiene además su propio ajuste `avdDir`, que puede estar en una unidad distinta a la del entorno |
| 5 | Hay disco de sobra y dice «espacio insuficiente», o al revés, falla a mitad de la descompresión | `provision.js:262-277` (la tabla `need` 264-265 no tiene `'runtime'`), `main.js:940` (umbral de autocomprobación 8192MB) | `guardDisk('runtime')` solo estima 1536MB, y el paquete completo + la expansión necesitan ~5GB; tras pasar el guard aún puede llenarse el disco |
| 6 | El progreso **se atasca al 95 % sin moverse** (issue histórico) | Contramedidas ya existentes: `download.js:446-451,492-503` (cambio de fuente por baja velocidad), `:466-480` (garantizar settle); la ruta de un solo flujo sigue teniendo solo `idleMs=30s` (`:112`) | Bloque final arrastrado por una fuente lenta; el sidecar (`.chunks.json`) garantiza que el reintento solo complete los bloques que faltan, sin volver a descargar el paquete entero |
| 7 | Tras «conexión interrumpida / estancada» se invalida toda la descarga | `download.js:155` (`close` y `!complete` → reject), `:526-528` (los reintentos del bloque se agotan → lanza + guarda el sidecar) | Por diseño se puede reanudar; pero `downloadParallel` degrada a un solo flujo al ver un archivo a medias (`:188-191`), y el multihilo degenera en un solo hilo |
| 8 | La actualización se atasca en «Reemplazando el programa y reiniciando» | `updater.js:315-323` (comentario de compatibilidad de **no poder ser detached**), `:271` (Wait-Process 90s), `:280-285` (copia de 12 rondas) | Un antivirus bloquea el «proceso desacoplado» → el script no se ejecuta; o la desinstalación/instalación la frena el UAC; `update/update.log` es el único testigo |
| 9 | Tras actualizar, en la carpeta del programa hay archivos raros de 1,5 GB | `updater.js:80` (coincidencia de respaldo de la versión portátil `/\.zip$/i`) | Si una versión solo tiene `ApkStart-runtime-vX.zip` y no el recurso `portable`, se toma por paquete de actualización y se descomprime en la carpeta de instalación |
| 10 | En Gitee «hay una versión sin paquete de instalación» | `.github/workflows/release.yml:36-44,78-100` (compuerta de 100MiB + `GITEE_TOKEN` ausente falla directamente); lado consumidor `sources.js:172-204`, `updater.js:182-227` | Es un problema de tiempo de compilación, pero el fenómeno aparece aquí; los fragmentos deben ser `part1..N` consecutivos, y si no se descarta todo el grupo (`sources.js:196-203`) |
| 11 | Tras cambiar de fuente/prefijo de espejo sigue yendo a la dirección antigua | `main.js:819-825` solo hace `sources.reset()`; los `_cache.*` de `provision.js:479,514,642,664,984` no tienen punto de invalidación | Hay que reiniciar el proceso para que surta efecto del todo |
| 12 | El sondeo de estado llena la CPU/los procesos | `provision.js:687-714` (el fallo de `emulatorVersion` no se cachea), `:298-315` (caché de adb de 30 s), `:845-902` (accel 30 s + en disco 6h/10min) | Cuando no hay emulator instalado, cada `checkEnv` hace `execFile` para sondear varias rutas |
| 13 | El AVD se juzga «ya en uso» y no arranca | `layers.js:87-90` (lista de archivos de bloqueo), `main.js:963-969` (la autocomprobación detecta `.lock`), `engine.js:856` (`killOrphanEmulators`) | Quedaron `*.lock` residuales de una salida anómala anterior, que el panel de limpieza puede recuperar |
| 14 | En el primer inicio se pierden «las aplicaciones instaladas/los datos» | `store.js:179-184` (tres migraciones forzadas), `engine.js:848` (`materializeImages`), `doctor.snapshotKey`/`imageIdentity` (huella de la instantánea, `auto-test.js:88,98`) | La migración es unidireccional; la huella de la instantánea **no incluye el tamaño de la partición de datos** (`auto-test:1395`), y ampliar no borra los datos |

### 8.3 Tres «mira primero aquí» para quien se incorpora

1. **Una sola función basta para explicar el ochenta por ciento de los problemas de despliegue**: `Provisioner.checkEnv()` (`provision.js:367`). Decide a la vez el «qué falta» de la UI, las ramas de `autoDeploy`, si `engine.ensure()` va por emulator o por qemu, y el contenido del informe de diagnóstico.
2. **Las reglas de rutas están en un solo sitio**: `Provisioner.paths()` (`provision.js:197`). Cualquier código nuevo que coloque archivos del entorno debe tomar la ruta de aquí, y no componer por su cuenta `DATA_DIR`.
3. **Las estrategias de descarga están todas concentradas en `Sources` + `downloadMulti`**: para añadir una fuente basta con entrar en `candidates()`; para añadir lógica de «limitación de velocidad/elección de la mejor» solo hay que cambiar `rank()` y la condición de mezcla de fuentes de `downloadMulti`, y no escribir otro juego aparte en `provision.js`.
