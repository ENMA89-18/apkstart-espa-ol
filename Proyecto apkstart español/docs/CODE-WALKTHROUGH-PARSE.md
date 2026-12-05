# Recorrido del código de la pila de análisis sin conexión de ApkStart (WIP)

> Destinatarios: ingenieros que se incorporan al proyecto y siguen desarrollando la cadena «APK → icono → acceso directo».
> Forma de lectura: solo se leyó código + grep de los puntos de llamada, sin ejecutar ningún comando que cambie el estado.
> Versión de referencia: `package.json` version `0.3.5` (electron ^33.4.11, node >=20).
> Todos los `archivo:línea` corresponden a la instantánea actual del espacio de trabajo; tras cambiar algo, actualízalos de paso.

Archivos recorridos (`src/core/*.js` son 29 en total, y aquí solo se cubre el grupo de análisis/iconos/asociación/versión/registro):

| Archivo | Líneas | Ubicación en una frase |
|---|---|---|
| `src/core/zip.js` | 236 | Lector de ZIP que solo usa `zlib` (versión en memoria + versión en streaming por fd) |
| `src/core/axml.js` | 167 | Analizador del XML binario de AndroidManifest.xml |
| `src/core/arsc.js` | 233 | Analizador reducido de resources.arsc (restablece las referencias @0x7f) |
| `src/core/png.js` | 132 | Codificador PNG sin dependencias + icono de marca generado por programa |
| `src/core/apk.js` | 190 | Punto de entrada de los metadatos del APK, `parseApk()` |
| `src/core/shortcut.js` | 183 | Generación de ICO de varios tamaños + escritura de .lnk |
| `src/core/assoc.js` | 68 | Asociación de archivos .apk bajo HKCU |
| `src/core/version.js` | 36 | Comparación de números de versión (aparte para evitar una dependencia circular) |
| `src/core/logfile.js` | 52 | Escritura por adición + rotación por tamaño (módulo pequeño de registro/herramientas) |
| `src/core/display.js` | 59 | Cálculo puro de la adaptación de pantalla (nota: es también un módulo pequeño de «utilidades puras») |

---

## 1. `src/core/zip.js`

### Responsabilidad
Un lector de ZIP mínimo implementado con el `zlib` integrado de Node: solo analiza el directorio central y descomprime cada entrada bajo demanda; además hay una versión en streaming basada en descriptores de archivo, pensada específicamente para las imágenes del sistema de varios GB.

### Interfaz pública
```js
const { ZipArchive, ZipFile } = require('./zip');

new ZipArchive(buffer /*: Buffer, paquete entero */)
  .entries        // Map<string, {name, flags, method, compSize, uncompSize, localOffset}>  ← campo público, que el exterior lee directamente
  .has(name)      // → boolean
  .names()        // → string[]
  .find(re)       // (RegExp) → string[] (nombres de entrada que coinciden)
  .read(name)     // → Buffer | null (si la entrada no existe devuelve null; si la cabecera local está dañada/el método de compresión no se admite, hace throw)
  .pipeTo(name, dest /*: Writable */)  // → Promise<number> (resuelve con el tamaño sin comprimir, para verificar los bytes escritos en disco)

new ZipFile(filePath /*: string */)
  .size           // bytes del archivo
  .entries        // igual que arriba
  .has / .names / .find          // igual que arriba
  .close()        // idempotente; deja fd en null
  .read(name)     // → Buffer (si no existe hace throw, no devuelve null — ¡no es coherente con ZipArchive!)
  .pipeTo(name, dest)  // → Promise<number>
```
> Ojo: la interfaz es asimétrica: `ZipArchive.read` devuelve `null` si falta la entrada, mientras que `ZipFile.read` lanza `La entrada no existe`. En `apk.js` el resultado de `zip.read(...)` tiene una comprobación de nulo `if (data && ...)` porque se usa el primero.

### Implementación interna clave

**ZipArchive — lectura del paquete entero en memoria (no es streaming)**
- El constructor toma directamente el `Buffer` que da quien llama (`zip.js:14`), y por sí mismo no toca el disco. Por eso «si se lee el paquete entero en memoria» depende de quien llama: `apk.js:78` usa `fs.readFileSync`, y `installer.js:27` también → **la ruta de análisis de APK reside 100 % en memoria como paquete entero**.
- `_parse()` (`zip.js:20`): desde el final, `buf.length-22`, escanea hacia atrás buscando `EOCD_SIG`, con límite inferior `buf.length - 65557` (`zip.js:23`, = 22 bytes de EOCD + 65535 bytes de comentario máximo). Una vez encontrado, `total` se toma en `+10` (u16) y el desplazamiento del directorio central en `+16` (u32).
- Bucle del directorio central (`zip.js:32-47`): avanza de 46 + nameLen + extraLen + commentLen, y los desplazamientos de campo 8/10/20/24/28/30/32/42 coinciden con la especificación PKZIP; los nombres se decodifican siempre como UTF-8 (`zip.js:42`), y **no se trata el bit 11 de los GP flags**.
- `read()` (`zip.js:54`): primero verifica la firma de la cabecera de archivo local `LOC_SIG`, y después calcula el inicio de los datos con el nameLen/extraLen de la **cabecera local** (`zip.js:61-63`; no se pueden usar las longitudes del directorio central, pues pueden diferir); `method 0` devuelve `Buffer.from(raw)` (**hace una copia**, `zip.js:65`); `method 8` usa `zlib.inflateRawSync` (`zip.js:66`).
- `pipeTo()` (`zip.js:80`): corta `raw` en porciones de 1 MB y las alimenta a `createInflateRaw`, y cuando `write()` devuelve false continúa con `once('drain')` (`zip.js:105-116`); `dest.on('finish')` y `dest.on('error')` comparten `done`, y al tener éxito resuelve `e.uncompSize` (quien llama puede usarlo para verificar los bytes). **Ojo: los datos ya están en memoria, y el troceado solo evita que zlib se trague GB de datos de golpe; no ahorra memoria.**

**ZipFile — fd + ventana de cola**
- Construcción: `fs.openSync(path,'r')` + `statSync` (`zip.js:134-135`), y si `_parse()` falla hace `close()` automáticamente antes de lanzar (`zip.js:137`, para evitar fugas de fd).
- Solo lee de la cola `min(size, 22 + 65557 + 4096)` bytes (`zip.js:152`, como máximo 69675B) para escanear el EOCD; si el directorio central no está en esa ventana (comentario larguísimo, etc.), lee aparte `readAt(cdOffset, min(eocdAbs-cdOffset, 64MB))` (`zip.js:166-172`).
- `_readAt` (`zip.js:145`): `Buffer.alloc(len)` + **una sola** `fs.readSync`. POSIX permite lecturas cortas y aquí no hay bucle de reintento → en teoría un directorio central de 64 MB podría truncarse en silencio (en archivos locales de Windows normalmente no se dispara; hay que tener cuidado con unidades de red/virtuales).
- `read()` (`zip.js:206`) lee la `compSize` entera en memoria y después hace inflate — **las entradas grandes siguen chocando con el límite de 2 GB**; `pipeTo()` (`zip.js:214`) sí es streaming: `createReadStream(null,{fd, autoClose:false, start, end})`, donde `end` es un **intervalo cerrado** (`zip.js:203` ya es `start+compSize-1`).
- `_range()` (`zip.js:195`) lee cada vez 30 bytes de cabecera local para verificar la firma, y devuelve `{e,start,end}`.

**En qué líneas está exactamente el límite de 2 GB**
| Ubicación | Significado |
|---|---|
| `zip.js:75-79` (comentario) | Registra expresamente que «las entradas de nivel GB no se pueden inflar de una vez, y chocarían con el límite de 2 GB de un solo Buffer de Node»; esa es la razón de que exista `pipeTo` |
| `zip.js:37` / `zip.js:180` | `uncompSize` y `compSize` se leen con `readUInt32LE` → **no hay Zip64**, y las entradas de >4GiB leerán un valor truncado/con alias |
| `zip.js:29-30` / `161-162` | `total` es u16 (con >65535 entradas no se sostiene), y `cdOffset` es u32 (con Zip64 es `0xffffffff` y cae en la rama de «desplazamiento anómalo» de `zip.js:166`, que lanza un error) |
| `zip.js:208` | `ZipFile.read()` reserva de una vez un Buffer para la `compSize` entera → una sola entrada >2GB da directamente `ERR_BUFFER_TOO_LARGE` |
| `apk.js:78` | `readFileSync` lee el paquete entero → un solo APK >2GB (o >`buffer.constants.MAX_LENGTH`) falla ya en la fase de lectura, sin llegar siquiera a la capa zip |

### Trampas e invariantes
1. **El nameLen/extraLen de la cabecera local y el del directorio central deben leerse cada uno por separado** (`zip.js:61-63`, `198-202`). Pueden diferir (sobre todo con data descriptor o relleno de alineación), y usar los valores del directorio central para calcular el inicio de los datos locales es la forma más habitual de estropearlo.
2. **El data descriptor (GP bit 3) no necesita tratamiento especial**: porque el tamaño comprimido se toma del directorio central (`zip.js:36/179`), y que los tres campos de la cabecera local sean 0 no importa. En esto es más robusto que muchos analizadores ZIP en streaming.
3. **No se comprueba el bit de cifrado**: `flags` solo se guarda (`zip.js:34`) y nunca se juzga el bit 0; las entradas cifradas fallan en forma de «inflate falló», con un mensaje de error que no apunta a la causa real.
4. **Un directorio central truncado hace que falten entradas en silencio**: el `break` de `zip.js:176` sale directamente, sin lanzar error, cuando `off+46 > cd.length` o la firma no es correcta. El síntoma es «el APK tiene lib/ y sin embargo abis sale vacío».
5. `ZipArchive.entries` es un `Map` público, y `apk.js:31`, `apk.js:44` y `provision.js:608` hacen directamente `entries.get(name)` para leer `uncompSize`, de modo que cambiar la estructura de datos afectaría a tres sitios.
6. El `dest` de `pipeTo` debe ser un flujo escribible creado por quien llama (`provision.js:611` y `updater.js:239` son ambos `fs.createWriteStream`), y la función no hace close de dest, solo espera `finish`.
7. `ZipFile` debe hacer `close()` al terminar (`provision.js:619` usa `finally`, y `updater.js:249` también), si no, se produce una fuga de fd.
8. La decodificación de nombres es siempre `utf8`, y los ZIP antiguos con nombres de archivo en GBK saldrían ilegibles, pero en el escenario APK las rutas son todas ASCII y no tiene efecto real.

### Quién lo llama
`ZipArchive`：
- `src/core/apk.js:8` (require), `apk.js:79` (la ruta principal de `parseApk`)
- `src/core/installer.js:12`, `installer.js:27` (`parseBundle`, que divide .apks/.xapk)
- `src/core/provision.js:15`, `provision.js:595` (los paquetes pequeños usan la versión en memoria)
- `test/run-tests.js:29`, `57`; `test/run-tests.js:119`, `124` (fixture real)
- `test/engine-test.js:167`、`194`
- `test/auto-test.js:277`、`319`

`ZipFile`：
- `src/core/provision.js:15`, `595` (>64MB usa la versión de archivo)
- `src/core/updater.js:21`, `230` (`_extract`, descompresión del paquete de actualización)
- `test/auto-test.js:277`, `320` (comparación de coherencia con `ZipArchive`)

`pipeTo`：
- `src/core/provision.js:611`, `src/core/updater.js:239`, `src/core/zip.js:80` (el propio archivo)

### Cobertura de pruebas
- `test/run-tests.js:30` «Se puede analizar la estructura de paquete comprimido del package.json del propio proyecto» — el nombre engaña, y en realidad se fabrica a mano un zip stored mínimo (`run-tests.js:32-57`), que solo cubre `has` + `read`.
- `test/engine-test.js:166` «La descompresión ZIP integrada funciona» — cubre indirectamente `ZipArchive` + `pipeTo` a través de `Provisioner.extractZip` (`provision.js:591`).
- `test/auto-test.js:275` «ZipFile y ZipArchive dan el mismo resultado de análisis para el mismo paquete comprimido (incluye deflate y pipeTo en streaming)» — el único caso que a la vez comprime stored/deflate, `read`/`pipeTo` y las dos clases, y `auto-test.js:278-315` ensambla los bytes por sí mismo.
- **Huecos**: no hay Zip64, ni «directorio central truncado», ni bit de cifrado, ni casos de `find()`; la ruta de entradas grandes de `ZipFile.read()` no tiene cobertura.

---

## 2. `src/core/axml.js`

### Responsabilidad
Analiza el `AndroidManifest.xml` compilado del APK (XML binario / AXML) como un árbol DOM normal, para que la capa superior consulte por etiqueta/atributo.

### Interfaz pública
```js
const { parseAxml, attr, attrValue, children, ANDROID_NS, TYPE_REFERENCE } = require('./axml');

parseAxml(buffer /*: Buffer */)   // → node (la raíz es manifest; si no es AXML o el manifiesto está vacío hace throw)
// node = { name: string, attrs: Attr[], children: node[], parent: node|null }
// Attr = {
//   ns: string,        // '' significa sin espacio de nombres (nsIdx = 0xffffffff)
//   prefix: string,    // lo mantienen los eventos de inicio/fin del espacio de nombres, y se toma el prefix «declarado en último lugar»
//   name: string,      // nombre del atributo (grupo de cadenas)
//   value: string|number|boolean|null,  // tiene prioridad rawValue, y después se interpreta según dataType
//   refId: number|null,   // solo tiene valor con dataType=TYPE_REFERENCE(0x01) (sin signo)
//   dataType: number,  // valor original de Res_value.dataType
//   typed: string|number|boolean|null,  // null en el caso de reference, y en el resto igual que value
// }

attr(node, name, ns = ANDROID_NS)   // → Attr | null; pasar ns=null significa no limitar el espacio de nombres
attrValue(node, name, ns = ANDROID_NS)  // → Attr.typed | null
children(node, name)                // → node[] (filtra por nombre de etiqueta, sin recorrer recursivamente)
ANDROID_NS = 'http://schemas.android.com/apk/res/android'
TYPE_REFERENCE = 0x01
```

### Implementación interna clave

**`readStringPool(buf, start)`（`axml.js:26-62`）**
- Cabecera: `type@0`, `headerSize@2`, `chunkSize@4`, `count@8`, `flags@16`, `stringsStart@20`; `isUtf8 = flags & 0x100` (`axml.js:34`).
- La tabla de desplazamientos va justo detrás de la cabecera: `start + headerSize + i*4` (`axml.js:38`); la base de las cadenas es `start + stringsStart` (`axml.js:40`).
- El grupo UTF-8 debe leer **dos** longitudes variables: primero la «longitud UTF-16» (de 1 a 2 bytes, `axml.js:47-48`) y después la «longitud en bytes UTF-8» (`axml.js:50-51`), y el corte usa **la segunda**. El grupo UTF-16 tiene en cambio una longitud de 1 a 2 u16 y la unidad es el code unit (corte `len*2`, `axml.js:58`).
- Devuelve `{ strings, chunkSize }`, y quien llama solo toma `strings` (`axml.js:88`).

**`parseAxml(buffer)`（`axml.js:67-150`）**
- Verificación de la cabecera `RES_XML_TYPE(0x0003)` (`axml.js:69`), `pos = readUInt16LE(2)` (headerSize), `total = readUInt32LE(4)` (`axml.js:72-73`).
- Bucle chunk a chunk `while (pos + 8 <= total && pos < buf.length)` (`axml.js:81`), lee `type/headerSize/chunkSize`, y con `chunkSize <= 0` hace `break` directamente para evitar un bucle infinito (`axml.js:85`).
- Espacios de nombres: `nsStack` guarda el uri y `prefixByUri` anota uri→prefix (`axml.js:76-77`); en START se hace push + set a la vez, y en END solo pop (`axml.js:89-97`). **Cuando un mismo uri se declara varias veces, el prefix es «el último pisa al anterior»**, y `prefixByUri` nunca se limpia.
- START_ELEMENT（`axml.js:98`）：
  ```js
  nameIdx   = readUInt32LE(pos + 20)
  attrStart = readUInt16LE(pos + 24)   // desplazamiento relativo a ResXMLTree_attrExt
  attrSize  = readUInt16LE(pos + 26)   // tamaño de un atributo, normalmente 20
  attrCount = readUInt16LE(pos + 28)
  const attrBase = pos + 16 + attrStart;   // ★ axml.js:106
  ```
- Cada atributo ocupa 20 bytes: `ns@0`, `name@4`, `rawValue@8`, `value.size@12`, `value.res0@14`, `value.dataType@15`, `value.data@16` (`axml.js:109-113`).
- Orden de obtención del valor: **si rawValue existe se usa la cadena del grupo** (`axml.js:120-121`) → si no, `TYPE_STRING` toma `data` como índice del grupo (`122-123`) → `TYPE_REFERENCE` solo anota `refId` (`124-126`) → boolean (`127-128`) → dec/hex (`129-130`, `| 0` lo convierte en 32 bits con signo).
- Construcción del árbol: el nuevo nodo tiene `parent` apuntando a la cima de la pila, se hace push en el nodo padre y después él mismo entra en la pila (`axml.js:104`, `139-140`); END_ELEMENT solo saca un nivel (`141-142`).
- Cierre: busca en `root.children` el llamado `manifest`, y si no lo encuentra toma el primero (`axml.js:147`); si no hay ninguno lanza «el manifiesto del APK está vacío» (`148`).

### Trampas e invariantes

1. **La base de `attributeStart` (`axml.js:105-106`) es la línea que más fácilmente se estropea de todo el archivo.**
   La cabecera de `ResXMLTree_node` es de 16 bytes (type 2 + headerSize 2 + chunkSize 4 + lineNumber 4 + comment 4), `ResXMLTree_attrExt` empieza en chunk+16, y `attributeStart` es un **desplazamiento relativo a attrExt** (valor normal 20 = el sizeof del propio attrExt). Por tanto la fórmula correcta es `pos + 16 + attrStart`.
   Cambiarla por `pos + attrStart` o `pos + headerSize + attrStart` no provoca ningún cierre, solo **extrae en silencio nombres de atributo/espacios de nombres desplazados**, y externamente se manifiesta así: el nombre de la aplicación vuelve al nombre del paquete, el icono va por el respaldo heurístico y `package` pasa a `undefined`. Por ahora **no hay ninguna aserción ni caso de bytes sintéticos** que lo proteja.

2. **El atributo `package` no tiene espacio de nombres**: en `apk.js:88` se obtiene con `attrValue(manifest,'package',null)`; la rama `ns===null` de `attr()` (`axml.js:154`) existe justo para esto.

3. **Hay que probar tanto `rawValue` como `dataType`**: cosas como `android:label` o `android:name` suelen tener `rawValue = 0xffffffff` y `dataType = 0x03`, y leer solo raw da null. A la inversa, algunas cadenas de herramientas escriben raw y no el tipo, por lo que el orden no puede invertirse.

4. **La diferencia entre `typed` y `value` es deliberada**: cuando hay `refId`, `typed = null` (`axml.js:136`), para garantizar que `attrValue()` no devuelva como cadena «el número del id de recurso». Toda la lógica de las capas superiores (`apk.js:111`, `apk.js:141`) mira primero `refId` y después `typed`.

5. **No hay protección para `chunkSize < 8`** (solo `<= 0`, `axml.js:85`), y un AXML malformado en teoría puede girar en el sitio; en el escenario APK no ocurre, pero habría que añadirlo si en el futuro se analizan archivos arbitrarios subidos por el usuario.

6. **Los chunks no admitidos se saltan en silencio**: CDATA(0x0104) no tiene rama y se pasa con `pos += chunkSize` (`axml.js:144`). `RES_XML_RESOURCE_MAP(0x0180)` también solo se salta — por eso el nombre de atributo se toma del nombre del grupo de cadenas y no del attr id del resource map. Esto basta para este proyecto (se consulta por nombre), pero **al cambiar de idioma/de resources los nombres de atributo pueden quedar ofuscados como `a`/`b`** (así son los APK con refuerzo/ofuscación de recursos, y entonces solo se puede hacer la búsqueda inversa por el id del resource map).

7. Solo se extrae el subárbol de `manifest`, y los nodos hermanos posteriores al END del espacio de nombres ya no interesan.

### Quién lo llama
- `parseAxml`: `src/core/apk.js:9` (require), `apk.js:86` (manifiesto), `apk.js:54` (el XML de iconos adaptables también reutiliza el mismo analizador)
- `attr`：`src/core/apk.js:62`（`attr(node,'drawable')`）
- `attrValue`: `apk.js:18`, `19` (action/category del intent-filter), `88`, `91`, `92`, `96`, `97`, `124`, `125`
- `children`：`apk.js:16`、`19`、`95`、`99`、`121`
- `ANDROID_NS`: **solo se importa en `apk.js:9` sin ningún uso** (importación muerta); quien de verdad lo usa es el parámetro por defecto de `attr()` (`axml.js:152`)
- Pruebas: `test/run-tests.js:80` (require), `run-tests.js:120`
- Ningún otro módulo lo consume directamente (`arsc.js` escribió por su cuenta otra copia del grupo de cadenas)

### Cobertura de pruebas
- `test/run-tests.js:118` «El nodo raíz de AXML es manifest» — **depende del fixture de APK real** (`run-tests.js:86-100` busca `APKSTART_TEST_APK` / `test/fixtures/sample.apk` / `Documents/*.apk`); si no lo encuentra se omite todo el tramo (`run-tests.js:130-132`).
- No hay casos a nivel de bytes de AXML sintético → en una máquina sin fixture (CI) `axml.js` equivale a cobertura cero, y errores de desplazamiento como el de `attributeStart` no se detectarían.
- Las exportaciones de `attr` / `attrValue` / `children` / `ANDROID_NS` / `TYPE_REFERENCE` no tienen pruebas unitarias directas.

---

## 3. `src/core/arsc.js`

### Responsabilidad
Analizador reducido de `resources.arsc`: restablece las referencias `@0x7f...` del Manifest como cadena del nombre de la aplicación y ruta del archivo del icono.

### Interfaz pública
```js
const { ResTable, TYPE_REFERENCE } = require('./arsc');

new ResTable(buffer /*: Buffer, el resources.arsc entero */)
  .globalStrings   // string[]: grupo de cadenas a nivel de archivo (value.data es el índice aquí)
  .packages        // Array<{ id:number, typeStrings:string[], keyStrings:string[],
                   //         types: Map<number /*typeId*/, Array<{id, config, entries: Map<number, {dataType,data} >}>> }>
  .resolve(ref /*: number, 0xPPTTEEEE*/, prefer /*: 'string'|'file'|'any' = 'any' */, depth = 0)
                   // → string | number | boolean | null
TYPE_REFERENCE = 0x01   // exportado pero sin usuarios externos en el proyecto
```

### Implementación interna clave

**Tres capas de estructura (`arsc.js:9-15`)**
`ResTable`(0x0002) → `ResTable_package`(0x0200) → `ResTable_type`(0x0201). `RES_TABLE_TYPE_SPEC_TYPE`(0x0202) tiene constante pero nunca se trata.

**`readStringPool(buf,start)`（`arsc.js:23-46`）**
Es **una copia y pega de la misma lógica** que `axml.js:26` (doble rama UTF-8/UTF-16, dos longitudes varint). Las dos deben mantenerse sincronizadas.

**`_parse()`（`arsc.js:87-106`）**
- Verifica `RES_TABLE_TYPE` (`89`), `total@+4`, `pkgCount@+8` (se lee pero en el bucle solo se controla con `pos<total`, y `pkgCount` en realidad no se usa para contar).
- Solo toma **el primer** grupo de cadenas como `globalStrings` (condición `this.globalStrings.length === 0` de `99-100`), de modo que los grupos de los paquetes siguientes no se toman por error por el grupo global.

**`_parsePackage(start,size)`（`arsc.js:108-139`）**
- Campos: `id@+8`, `typeStrings@+268`, `keyStrings@+276`, `headerSize@+2` (`111-113`) — es la disposición fija de `ResTable_package` (name[128] en UTF-16 ocupa 12..268).
- Los dos grupos de cadenas se leen dentro de `try/catch` (`117-120`), y si fallan solo se pierden los nombres de tipo/clave, **sin afectar a `resolve`** (es una tolerancia a fallos deliberada; véanse los invariantes abajo).
- Bucle de sub-chunks `while (pos + 8 <= end)`, que solo trata `RES_TABLE_TYPE_TYPE` (`125-137`), agrupado por `typeId` en un `Map<number, chunk[]>` (cada config distinta del mismo typeId ocupa una entrada).

**`_parseType(start)`（`arsc.js:141-179`）**
- Cabecera: `headerSize@+2`, `id@+8` (u8), `flags@+9` (u8), `entryCount@+12` (u32), `entriesStart@+16` (u32), `config@+20`.
- La tabla de desplazamientos empieza en `start + headerSize`, y los datos de las entradas en `start + entriesStart` (`151-152`).
- Tres codificaciones:
  - `FLAG_SPARSE(0x01)`: cada elemento son 4 bytes `{idx:u16, offset:u16}`, y **la unidad de offset es de 4 bytes** (el `*4` de `157-158`)
  - `FLAG_OFFSET16(0x02)`: `offset:u16`, y `0xffff` significa vacío, **igualmente `*4`** (`165-167`)
  - Normal: `offset:u32`, y `0xffffffff` significa vacío (`172-173`)
- Los tres `*4` son la codificación compact entry de Android, y si se quitan todo queda desplazado.

**`_readValue(at)`（`arsc.js:181-192`）**
- `ResTable_entry`: `size@0` (u16), `flags@2` (u16); `flags & 0x0001` = `FLAG_COMPLEX` (bag/map, aquí están los estilos, arrays y attr) → **devuelve directamente null** (`186`).
- `valueAt = at + entrySize` (`187`, entrySize puede ser 8 o 16), y `dataType@+3`, `data@+4` de `Res_value` (`189-190`).
- No se verifica `Res_value.size` (por convención 8), ni se hace ninguna comprobación de límites más allá de `at+8` (solo en `183`).

**`parseConfig` / `score`**
- Disposición de `ResTable_config`: `size@0`, `imsi@4`, `locale(language@8,country@10)`, `screenType(orientation@12,touchscreen@13,**density@14**)`, `input@16`, `screenSize@20`, `version(**sdkVersion@24**)`, `screenConfig(screenLayout@28,**uiMode@29**)` (`48-59`).
- `isDefault = !language && !country && density===0 && !sdkVersion` (`60`) — **no cuenta `uiMode`**, así que una config que solo lleve `uiMode` se tomará por default.
- Puntuación (`65-77`):
  - `prefer='file'`: `s += density` (prioridad a la alta densidad), y `anydpi(0xfffe)` resta además `-500` (por miedo a obtener un icono adaptable en xml, comentario `69`)
  - Los demás: sin prioridad de densidad, `language` −40, `sdkVersion/1000`, `uiMode` −20 (es decir, se prefiere la config por defecto «sin idioma, sdk bajo, sin uiMode»)

**`resolve(ref,prefer,depth)`（`arsc.js:200-230`）**
- Con `depth > 6` o `ref` igual a 0 devuelve directamente null (para evitar referencias circulares, `201`).
- Desglose: `pkgId = ref>>>24`, `typeId = (ref>>>16)&0xff`, `entryIdx = ref&0xffff` (`202-204`).
- **Si no encuentra el paquete retrocede a `packages[0]`** (`206`) — un APK de varios paquetes (bibliotecas compartidas 0x02/0x03) puede consultar el paquete equivocado.
- Entre todas las config del mismo typeId elige la de mayor `score` (`211-217`).
- `TYPE_STRING` → `globalStrings[data]` (`220-222`, si es undefined devuelve null); `TYPE_REFERENCE` → recursión (`224-226`); boolean/dec/hex se devuelven directamente (`227-228`); los demás null (como `TYPE_DIMENSION` o los colores, que aquí no se analizan).

### Trampas e invariantes

1. **`globalStrings` debe ser el grupo a nivel de archivo**: `value.data` es el índice del grupo global; los `typeStrings/keyStrings` de dentro del paquete solo sirven para mostrar en depuración. Por eso el `try/catch` de `_parsePackage` que se traga los errores es seguro — `resolve` no depende de él. **Al cambiar el código, no hagas que `resolve` use `keyStrings`.**
2. **Las constantes de `score()` son valores empíricos**: `anydpi` resta 500, `language` resta 40. El objetivo es que «las aplicaciones chinas tomen primero los recursos por defecto y los iconos tomen primero la mayor densidad»; pero el precio es que **el nombre de la aplicación puede salir en inglés** (`values/` es el valor por defecto, y `values-zh/` se penaliza). Por ahora solo se busca «que se pueda mostrar», sin hacer coincidir con el idioma del sistema.
3. **Los recursos `FLAG_COMPLEX` nunca se pueden obtener**: si `android:icon` apunta a un recurso bag como `<bitmap>`/`<shape>` devuelve null, y entonces cae en el respaldo heurístico de `apk.js`.
4. **El `*4` de los desplazamientos sparse/de 16 bits no se puede omitir** (`158`, `167`).
5. **`pkgCount` se lee pero no se usa** (`92`): el recorrido de chunks de nivel superior se apoya en `pos<total`, y si en el archivo se cuelan chunks que no son paquetes tampoco se equivoca, pero `pkgCount` es una variable muerta.
6. No hay `ResTable_typeSpec`, ni overlayable/staged alias, ni coincidencia de locale, ni paquete dinámico `0x00`.
7. La constante `TYPE_REFERENCE` se exporta pero nadie la usa (`arsc.js:233`), y es ruido de API.

### Quién lo llama
- `ResTable`: `src/core/apk.js:10` (require), `apk.js:104` (se construye dentro de `try/catch`, y si falla se degrada a `res=null`)
- `resolve`: `apk.js:65` (`drawable` del icono adaptable), `apk.js:111` (`label`, `'string'`), `apk.js:141` (`icon`/`roundIcon`, `'file'`), `arsc.js:225` (recursión propia)
- Pruebas: `test/run-tests.js:81` (require), `run-tests.js:126`
- `TYPE_REFERENCE`: ningún consumidor en todo el proyecto

### Cobertura de pruebas
- `test/run-tests.js:123` «resources.arsc se puede analizar» — solo afirma `res.packages.length > 0`, y también depende del fixture de APK real, y sin fixture se omite.
- No hay casos de `resolve()` (ni una sola aserción de que «tal ref se resuelva a la cadena/ruta esperada»), ni de FLAG_SPARSE / FLAG_OFFSET16 / FLAG_COMPLEX.
- Conclusión: **las pruebas de `arsc.js` son las más escasas de esta cadena**, y la lógica es la más difícil (tres codificaciones de entry + puntuación de config).

---

## 4. `src/core/png.js`

### Responsabilidad
**Codificador** PNG sin dependencias + dibujo programático del icono de marca de ApkStart (para no meter material binario en el repositorio y facilitar además el cambio del color del tema).

> Ojo con la dirección: solo hay codificación (RGBA → PNG), **no hay decodificación**. Para decodificar WebP/PNG se depende por completo del `nativeImage` de Electron / Chromium (véase la sección 6).

### Interfaz pública
```js
const { encodePng, drawAppIcon } = require('./png');

encodePng(width, height, rgba /*: Uint8Array, longitud obligatoriamente = w*h*4, orden RGBA */)  // → Buffer(PNG)
drawAppIcon(size = 256)  // → Buffer(PNG)，size×size
```

### Implementación interna clave
- **CRC32** (`png.js:8-22`): polinomio reflejado estándar `0xedb88320`, tabla de 256 entradas guardada en `Int32Array`; `crc32()` devuelve el valor sin signo `>>> 0`.
- **chunk()** (`png.js:24-31`): `[len BE][type ascii][data][crc BE]`, y el CRC cubre type+data.
- **`encodePng`**（`png.js:34-55`）：
  - IHDR de 13 bytes: `width/height` BE, bitDepth=8, colorType=6 (RGBA), compression/filter/interlace todos a 0 (`png.js:36-40`)
  - Datos en bruto `raw = (width*4+1)*height`, con el primer byte de cada fila escrito con filter 0 (None) y el resto copiado con `Buffer.from(rgba.buffer, byteOffset + y*stride, stride)` (`png.js:43-48`) — **exige que el `byteOffset` de `rgba` sea un desplazamiento válido**, y pasar una vista `Uint8ClampedArray` también sirve
  - Un único IDAT, `zlib.deflateSync(raw, {level:9})` (`png.js:52`), y `level:9` en 256×256 tarda unas decenas de milisegundos
- **`drawAppIcon`**（`png.js:80-130`）：
  - Supermuestreo 4×: `SS=4`, `S=size*4`; `acc = Float32Array(size*size*4)` acumula el color (`png.js:83`)
  - Formas: rectángulo redondeado con `pad = 6%` y radio `24%` (`85-86`), juzgado con `roundRectAlpha()` (`59-65`, «se ajusta el punto al rectángulo interior y se calcula la distancia al centro de círculo más cercano»); triángulo con `pointInTriangle()` (`67-74`, tres productos vectoriales con el mismo signo implican dentro)
  - Colores: degradado diagonal `t = (x/S)*0.6 + (y/S)*0.4` → `r 20..34 / g 26..44 / b 33..57`; triángulo de color sólido `#3ddc84` = (61,220,132) (`105-111`)
  - El muestreo solo acumula las muestras dentro de la caja (el `if (!inBox) continue;` de `102`), y fuera de la caja el alpha se queda en 0; al final se divide todo por `n = SS*SS = 16` (`122-127`) → los bordes obtienen una cobertura de 0..255, que es el antialiasing
- **Límites de rendimiento**: `size=256` → `S=1024`, 1.048.576 iteraciones con 1~2 pruebas geométricas cada una; una sola llamada es del orden de 5–15 ms. `size=512` son 4M de iteraciones (unas 4 veces más). `main.js:175` calcula una vez `ICON_PNG` al iniciar y lo cachea, así que no es una ruta caliente.

### Trampas e invariantes
1. **`acc` debe ser `Float32Array`**: con 16 muestras acumuladas, un `Uint8Array` se desborda/se trunca a 255 y salen bloques de color. También sirve Uint16, pero hay que sincronizar la línea de la división.
2. `encodePng` supone `rgba.length >= w*h*4` y **no verifica la longitud**; una más corta hace que `copy` lance RangeError, y una más larga se ignora.
3. Solo admite RGBA8 / filter 0 / un único IDAT — es un codificador de «lo suficiente», y si se quiere añadir optimización de filter (Paeth) hay que reescribir el bucle de relleno de `raw`.
4. Las coordenadas de `drawAppIcon` son todas relativas a `S` (el espacio supermuestreado), así que cambiar `SS` no afecta a la composición; cambiar `size` solo afecta a la nitidez/el tiempo.
5. Esta es la fuente del «icono provisional de marca», y también la entrada del tercer nivel de respaldo de `iconToIco` (`shortcut.js:128-129`), de modo que en **cualquier escenario en que falle la extracción del icono**, lo que el usuario ve en su escritorio es este triángulo verde.

### Quién lo llama
- `drawAppIcon`: `src/main.js:15` (require), `main.js:28` (respaldo de `loadBrandIcon()`, que se usa cuando `LOGO_FILE` no existe)
- `src/core/shortcut.js:128` (require), `129` (ICO provisional)
- `encodePng`: solo `png.js:129` (dentro de `drawAppIcon`) + pruebas
- Pruebas: `test/run-tests.js:63` (require), `66`, `73`; `test/auto-test.js:496`, `497`; `test/electron-integration.js:22`, `27`

### Cobertura de pruebas
- `test/run-tests.js:64` «El codificador PNG produce una firma válida e IHDR» — comprueba la firma `0x89 0x50`, `IHDR` y longitud > 50, **sin verificar el CRC ni los píxeles**.
- `test/run-tests.js:71` «El icono de la aplicación se puede dibujar en cualquier tamaño» — con 16/32/64/256 el ancho de salida es igual al de entrada.
- `test/auto-test.js:494` usa indirectamente `drawAppIcon(64)` como material del PNG-in-ICO.
- Huecos: **la corrección de píxeles** de `drawAppIcon` no tiene ninguna aserción (solo se prueban los tamaños); los parámetros de entrada anómalos de tamaño/longitud de `encodePng` no se prueban.

---

## 5. `src/core/apk.js` (punto de entrada principal)

### Responsabilidad
Extrae sin conexión los metadatos del APK: nombre del paquete / versión / nombre de la aplicación / Activity de inicio / icono / ABI. No depende de aapt, adb ni de la red.

### Interfaz pública
```js
const { parseApk, quickCheck } = require('./apk');

parseApk(filePath /*: string */) → {
  ok: true,
  filePath,          // se devuelve tal cual
  sizeBytes,         // el size de fs.statSync
  package: string,   // obligatorio, si no hace throw
  label: string,     // con espacios colapsados + trim + truncado a 60 caracteres
  versionName: string,   // por defecto '1.0'
  versionCode: number,   // 0 cuando no es number
  minSdk: number,        // por defecto 0
  targetSdk: number,     // por defecto 0
  launchActivity: string|null,
  abis: string[],        // ['arm64-v8a', ...], y [] si no hay lib/
  iconPng: Buffer|null,  // bytes originales del icono (¡PNG o WebP! el nombre del campo engaña)
  iconFile: string|null, // ruta dentro del APK, como 'res/mipmap-xxxhdpi-v4/ic_launcher.png'
}   // cualquier fallo hace throw (no devuelve ok:false)

quickCheck(filePath /*: string */) → boolean   // solo lee los 4 primeros bytes para juzgar 'PK', y ante cualquier excepción devuelve false
```

### Implementación interna clave (`parseApk`, `apk.js:75-175`)

1. `fs.statSync` → con `size < 1024` lanza «archivo demasiado pequeño» (`76-77`).
2. `const buf = fs.readFileSync(filePath)` (`78`) → **el paquete entero entra en memoria**, que es el paso más pesado de toda la cadena.
3. `new ZipArchive(buf)`（`79`）。
4. Debe haber `AndroidManifest.xml`, y si no avisa «puede que sea un paquete dividido .apks/.xapk» (`81-83`).
5. `zip.read` + `parseAxml`（`85-86`）。
6. `package`: **primero se busca sin espacio de nombres** (`88`, `attrValue(manifest,'package',null)`), y después se vuelve al espacio de nombres por defecto (forma de respaldo).
7. `versionName` por defecto `'1.0'`, y `versionCode` solo acepta number (`91-93`).
8. `minSdkVersion` / `targetSdkVersion` de `uses-sdk` se normalizan con `| 0` (`95-97`) — `null | 0 === 0`.
9. Del nodo `application` se toma el primero, y como respaldo un objeto vacío (`99`).
10. Tabla de recursos: solo si existe `resources.arsc` se construye `ResTable`, **todo dentro de un try/catch** (`103-105`) → si arsc está dañado, `res=null`, y todas las resoluciones de `refId` posteriores fallan y caen automáticamente en los valores por defecto.
11. Nombre de la aplicación (`108-117`): `attr(app,'label')` → `res.resolve(refId,'string')` → si no, se usa `typed` cuando es string → si no, **el último segmento del nombre del paquete con la inicial en mayúscula**.
12. Activity de inicio (`120-134`):
    - Candidatos = `activity` + `activity-alias` (`121`)
    - `isLauncherActivity` (`15-25`): **dentro de un mismo `intent-filter`** debe haber a la vez `android.intent.action.MAIN` y `android.intent.category.LAUNCHER` (no vale una combinación entre filters)
    - Completar el nombre: si empieza por `.` → `package + n`; si no contiene `.` → `package.n`; si no, tal cual (`127-129`)
    - Cuando es `activity-alias` y lleva `targetActivity`, se **sobrescribe** con el target (`130-132`; el juicio usa el nombre del nodo `launcher.name === 'activity-alias'`)
13. Icono (`137-152`): `icon` tiene prioridad y `roundIcon` es respaldo (`138`) → `res.resolve(refId,'file')` o cadena `typed` → verificación con `zip.has(file)` → si es `.xml` va por `iconFromAdaptiveXml`, y si no se hace directamente `zip.read(file)` → por último, si `!icon`, `pickIconFromZip`.
14. ABI (`155-158`): de las entradas con prefijo `lib/` se toma el 2.º segmento sin duplicados.
15. Objeto devuelto (`160-174`).

**`iconFromAdaptiveXml(zip, xmlBuffer, res)`（`apk.js:51-73`）**
- Analiza el XML del icono adaptable, busca los **nodos hijos directos** en el orden `['foreground','background','monochrome']` (`58-60`), y también acepta que el propio nodo raíz sea uno de ellos (la segunda mitad de `60`)
- Toma `android:drawable`: `refId` → `res.resolve(...,'file')`, y si no la cadena `typed` (`62-66`)
- **Solo acepta `.png`/`.webp`** (`67`) y debe cumplirse `zip.has(file)` (`68`), y solo con `data.length > 100` lo devuelve (`70`)
- No recorre recursivamente `<inset>`, `<layer-list>` ni `<bitmap>`; si el propio análisis del XML falla devuelve null (`53-57`)

**`pickIconFromZip(zip)` (`apk.js:27-48`, respaldo heurístico)**
- Candidatos: `/^res\/.*\.(png|webp)$/i` (`29`)
- Puntuación = `entries.get(n).uncompSize`, los **bytes sin comprimir** (no el tamaño en píxeles), multiplicado por un peso según el nombre:
  - `ic_launcher|app_icon|ic_app` ×6（`33`）
  - `_round|_foreground|_background` ×0.4（`34`）
  - `xxxhdpi` ×1.6 / `xxhdpi` ×1.4 / `xhdpi` ×1.2（`35-37`）
- Tras ordenar de forma descendente solo se prueban los 30 primeros (`41`), y solo se acepta con `data.length > 100` (`44`); si no, null.

### Trampas e invariantes
1. **`readFileSync` del paquete entero (`apk.js:78`)**: analizar un APK de 500 MB hace que el proceso ocupe 500 MB más de memoria residente; con `>2GB` da directamente `ERR_FS_FILE_TOO_LARGE`. Con `.apks`/`.xapk` por `installer.parseBundle` es peor (el ZIP exterior también se lee entero, después se escribe cada split en disco y cada uno hace su propio `parseApk`).
2. **El nombre del campo `iconPng` engaña**: lo que devuelve `apk.js:172` son los **bytes originales del icono**, que pueden ser WebP (`res/mipmap-*/ic_launcher.webp`). Por eso `shortcut.iconToIco` debe hacer un respaldo de tres niveles, y que `installer.js:208-209` lo guarde como `.png` es también «nombre de archivo .png con contenido que puede ser WebP» — Chromium/nativeImage lo identifican por el número mágico al leerlo y se puede mostrar, pero al abrirlo con herramientas externas no será coherente.
3. **`launchActivity` es solo «lo declarado en el APK»**: `installer.js:227-234` comenta expresamente que «la Activity principal que se resuelve dentro del APK muchas veces no es el verdadero punto de entrada LAUNCHER», y tras instalar se sobrescribe con `client.resolveLauncher(pkg)`. **No añadas lógica de inicio aquí.**
4. **Tratamiento del target de `activity-alias`**: `130-132` usa `launcher.name` (el nombre de la etiqueta); si un mismo activity tiene a la vez un alias y una declaración real, cuando ambos coinciden se toma el que se encuentre primero; el orden es `activity` delante y `activity-alias` detrás (`121`).
5. **`apk.js:38` de `pickIconFromZip`** es código muerto heredado: `if (/\//.test(n.split('/')[1] || '')) { /* noop */ }`, que no hace nada y se puede borrar sin riesgo.
6. **La puntuación usa `uncompSize`**: una imagen de «alta relación de compresión y píxeles enormes» (una pantalla de inicio de color sólido) puede quedar detrás porque comprimida es pequeña; un icono de color sólido también puede ir por delante de una foto. Es un defecto natural de la heurística.
7. **Respaldo de `label`**: `a.b.c` → `C`, así que el nombre de paquete `com.example.game` se mostrará como `Game`. Cuando falla el análisis de arsc, las aplicaciones chinas degradan al segmento en inglés, lo cual es una degradación aceptable.
8. **Cuando `res` es null no se lanza error**, y `label`/`icon` vuelven a los valores por defecto — esa ruta de tolerancia a fallos hace que «el analizador de ARSC está roto» se manifieste como «el icono es feo y el nombre sale en inglés», y no como un error. Al investigar hay que mirar primero si `iconFile` lo eligió el respaldo.
9. `quickCheck` (`178-188`) **no tiene ningún llamador en `src/`** (solo lo usan las pruebas), es código muerto; el canal IPC `apk:parse` (`main.js:756`) solo lo expone `preload.js:10`, y `src/ui/app.js` no lo consume (la UI en realidad va por `installApk`, `ui/app.js:484`).

### Quién lo llama
- `parseApk`：
  - `src/main.js:14`（require）、`main.js:756`（IPC `apk:parse`）
  - `src/preload.js:10`（`window.apkstart.parseApk`）
  - `src/core/installer.js:11` (require), `installer.js:40` (buscar el base dentro del paquete dividido), `installer.js:149` (ruta principal de instalación)
  - `scripts/selftest.js:18`、`142`
  - Pruebas: `test/run-tests.js:82`, `106`; `test/electron-integration.js:24`, `55`
- `quickCheck`: **solo se usa en `test/run-tests.js:103-104`**
- Indirecto (`installer.install`): `src/main.js:758` (IPC `apk:install`) ← `src/ui/app.js:484`

### Cobertura de pruebas
- `test/run-tests.js:103` «quickCheck reconoce la cabecera PK»
- `test/run-tests.js:107` «Se obtienen nombre de paquete / versión / Activity de inicio» — afirma que `package` coincide con `^[\w.]+$`, que hay `versionName`, y que `launchActivity` contiene `.`
- `test/run-tests.js:113` «Se obtiene un icono utilizable» — `iconPng.length > 100` y `label` no vacío
- Las tres anteriores **dependen del fixture de APK real**, y sin fixture se omite todo el tramo (`run-tests.js:130-132`) → en CI equivale a no haber probado nada
- `test/electron-integration.js:54-62` recorre con un APK real «icono de APK → ICO de varios tamaños», y al fallar el registro dice «el icono puede ser de un formato distinto de webp/jpg»
- Huecos: `.apks`/`.xapk` (`installer.parseBundle`) no tienen ningún caso; los casos negativos de `activity-alias`, sin arsc y sin icono tampoco se prueban

---

## 6. `src/core/shortcut.js`

### Responsabilidad
Convierte el icono del APK en un ICO de varios tamaños y escribe los `.lnk` del escritorio/menú Inicio de Windows; un respaldo de tres niveles garantiza que el acceso directo tenga **siempre** icono.

### Interfaz pública
```js
const {
  pngToIco, pngBytesToIco, iconToIco,
  writeShortcut, removeShortcut, safeFileName, ICO_SIZES,
} = require('./shortcut');

ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256]   // 9 niveles, exportado pero sin consumidores externos en el proyecto

pngToIco(pngBuffer)                  // → Buffer(ICO, DIB de varios tamaños) | null; ★ dentro hace require('electron'), y en Node puro lanza TypeError
pngBytesToIco(png)                   // → Buffer(ICO, PNG-in-ICO de un solo tamaño) | null; utilizable en Node puro
iconToIco(raw, { decode } = {})      // async → Buffer(ICO) | null; respaldo de tres niveles
writeShortcut({                      // → string (el shortcutPath escrito con éxito)
  shortcutPath, target, args?, iconIcoPath?, description?, cwd?, appUserModelId?,
})                                   // si falla hace throw (tres textos de error, véase abajo)
removeShortcut(p)                    // → boolean, traga las excepciones
safeFileName(name)                   // → string, sustituye caracteres no válidos + colapsa espacios + trunca a 60 caracteres, y si queda vacío 'Android App'
```

### Implementación interna clave

**`buildDib(bgra, size)`（`shortcut.js:13-33`）**
- `BITMAPINFOHEADER` de 40 bytes escrito a mano: `biSize=40`, `biWidth=size`, `biHeight=size*2` (dos tramos XOR + AND), `biPlanes=1`, `biBitCount=32`, `BI_RGB`, `biSizeImage=size*size*4` (`14-21`)
- El mapa de bits XOR **invierte el orden de filas de abajo hacia arriba** (`25-28`, el eje y de ICO/DIB apunta hacia arriba)
- Máscara AND de 1bpp, filas alineadas a 4 bytes, **todo a 0** (`30-31`, el comentario explica «se deja al canal alfa»)

**`pngToIco(pngBuffer)` (`shortcut.js:39-73`) — la ruta DIB de varios tamaños**
- `require('electron')` está dentro de la función (`40`), `nativeImage.createFromBuffer`, y si `isEmpty()` devuelve null (`41-42`)
- Para cada uno de los 9 tamaños se hace `resize({quality:'best'})` → `buildDib(img.toBitmap(), s)` (`45-51`)
- `img.toBitmap()` en Windows es **BGRA**, justo el orden que necesita el DIB, sin intercambio de canales
- ICONDIR: `reserved=0, type=1, count=n`, y cada elemento de 16 bytes: `width/height` u8, `colorCount=0`, `reserved=0`, `planes=1`, `bitCount=32`, `bytesInRes`, `imageOffset` (`53-72`)
- **Los bytes de ancho/alto se escriben como 0 cuando `>=256`** (`61-62`) — en el directorio ICO un byte 0 significa 256

**`pngBytesToIco(png)` (`shortcut.js:83-101`) — la ruta PNG-in-ICO**
- Verificación: `Buffer` con `length >= 24` y `[1,4)` igual a `'PNG'` (`84`), se leen de IHDR `w@16` y `h@20` en BE, y `w/h` distintos de cero y `<= 1024` (`85-87`)
- ICONDIR fijo de 22 bytes (6 + 16), `bytesInRes = png.length`, `imageOffset = 22` (`88-99`), y el área de datos son **directamente los bytes del PNG original** (sin recodificar y sin perder alfa)
- Es válido desde Vista, por eso el comentario dice «la antigua ruta DIB aquí fallaría por completo» (`80-82`)

**`iconToIco(raw, {decode})` (`shortcut.js:109-133`) respaldo de tres niveles**
1. Si `nativeImage.createFromBuffer(raw)` puede decodificarlo (PNG/JPEG reales) → `img.toPNG()` → `pngToIco` (`111-118`). **`toPNG()` es necesario**, porque raw puede ser JPEG, y `pngToIco` acepta tanto PNG como JPEG pero el DIB necesita píxeles
2. Si hay una devolución de llamada `decode` → `await decode(raw)` da un PNG → `pngBytesToIco` (`120-126`). El WebP va por esta vía (lo decodifica Chromium)
3. Provisional: `drawAppIcon(256)` → `pngBytesToIco` (`127-132`)
4. Si todo falla devuelve null

**`writeShortcut(opt)`（`shortcut.js:144-169`）**
- Si la carpeta no existe se hace `mkdirSync(recursive)`, y si falla lanza «la carpeta de accesos directos no es escribible» (`146-151`)
- **Si el .lnk ya existe se hace primero `unlinkSync`** (`152-154`)
- `shell.writeShortcutLink(path,'create',{target,args,icon,iconIndex:0,description,cwd,appUserModelId})` (`155-163`), y `icon` por defecto usa `target`
- Si devuelve false lanza «error al crear el acceso directo» (`164`)
- **Verificación por relectura**: si `fs.existsSync(shortcutPath)` es falso lanza «el acceso directo no se guardó en disco» (`165-167`) — el comentario (`138-141`) registra esta trampa: cuando un antivirus lo bloquea o el escritorio está redirigido a una unidad en la nube sin sesión, «devuelve true pero el archivo no existe»

**`safeFileName`（`shortcut.js:75-77`）**
`[\\/:*?"<>|]` → `_`, `\s+` → espacio, trim, `slice(0,60)`, y si queda vacío `'Android App'`. Los nombres reservados de Windows (CON/PRN/NUL…) **no se tratan**.

### Trampas e invariantes
1. **`pngToIco` no puede ejecutarse en Node puro**: `require('electron')` en Node devuelve la **cadena con la ruta** de electron.exe, el `nativeImage` desestructurado es `undefined` y `createFromBuffer` da directamente TypeError (la función no tiene try/catch). Por eso todos los casos de `pngToIco` están en `test/electron-integration.js` (que se ejecuta con `electron test/...`), mientras que `npm test` solo prueba `pngBytesToIco`/`iconToIco`.
2. **Las dos ramas del ternario de `shortcut.js:46-48` tienen un código exactamente igual** (solo difiere el comentario), lo que equivale a un `resize` incondicional. Es un caso de «el comentario explica una rama que no existe», y se puede limpiar. La intención real que expresa el comentario es: **ampliar una imagen pequeña es mejor que carecer de ese tamaño** (interpola un icono de 64px a 256px, que sale borroso pero no deja un hueco de icono vacío).
3. **Invariante de tamaño de `pngBytesToIco`**: el ancho/alto del directorio es un solo byte, y `>=256` se escribe como 0 (=256). Si se pasa un PNG de 512×512, el directorio **dirá 256 mientras los datos son 512**, y algunos shells se negarán a mostrarlo. Por ahora lo garantiza quien llama: el `decodeIcon` de `main.js:223` lo limita con `Math.min(256, ...)`, y `pngToIco` tampoco pasa de 256. **Esta restricción es implícita, y es lo que más fácilmente se pisa al añadir nuevos llamadores.**
4. **La máscara AND del DIB es toda 0**: depende del canal alfa de 32bpp. Los shells antiguos estilo XP tratan el alfa de 32bpp de forma incoherente, pero en Win10/11 no hay problema.
5. **`writeShortcut` borra primero y crea después**: se pierden atributos del .lnk original como «anclar a la barra de tareas» o «ejecutar como administrador». `installer.createShortcut` lo recrea en cada reinstalación, por lo que lo que el usuario anclara a mano puede dejar de valer (lo que se ancla es el AUMID, y normalmente aún se puede recuperar).
6. **`icon: opt.iconIcoPath || opt.target`**: si falla la generación del ico se usa el icono del exe, y no aparece un icono «en blanco».
7. **`appUserModelId` es opcional** (`162`), y desde `installer.js:299` se pasa «un AUMID por aplicación» para agrupar la barra de tareas — el comentario está en `installer.js:299`, y `writeShortcut` solo lo transmite.
8. `removeShortcut` traga todas las excepciones y devuelve false; `installer.uninstall` no comprueba el valor devuelto (`installer.js:373-374`).

### Quién lo llama
- `pngToIco`: `src/main.js:1310` (require), `1311` (se calcula al momento cuando falta el ICO de marca); `shortcut.js:115` (dentro de `iconToIco`); `test/electron-integration.js:23`, `29`, `56`
- `pngBytesToIco`：`shortcut.js:123`、`129`；`test/auto-test.js:495`、`498`、`502`
- `iconToIco`: `src/core/installer.js:13` (require), `212` (al instalar), `346` (al completar iconos que faltan); `test/auto-test.js:495`, `505`, `507`
- `writeShortcut`：`installer.js:13`、`292`（`createShortcut`）；`test/electron-integration.js:23`、`35`
- `removeShortcut`: `installer.js:13`, `373`, `374` (desinstalación)
- `safeFileName`: `installer.js:13`, `75` (ruta del escritorio), `88` (ruta del menú Inicio), `319` (ruta de respaldo)
- `ICO_SIZES`: solo lo usa `shortcut.js:45`; sin consumidores externos de la exportación
- Contexto de llamada: `ctx.decodeIcon` lo define `main.js:213`, y `main.js:1498` lo inyecta en `Installer`

### Cobertura de pruebas
- `test/auto-test.js:494` «PNG-in-ICO y el respaldo de iconos WebP pueden producir un ICO utilizable» — afirma la cabecera ICO `type=1/count=1`, que `bytesInRes` iguala la longitud del PNG, que `ico.slice(22)` es exactamente igual al PNG original, que una entrada no válida devuelve null, que WebP sin decode vuelve al provisional y que con decode usa la imagen real. **Es el caso mejor cubierto de este archivo.**
- `test/electron-integration.js` (`electron test/electron-integration.js`, **no está en `npm test`**): pasos «Generar ICO», «Crear .lnk», «Borrar .lnk», «Icono de APK → ICO de varios tamaños», con el resultado escrito en `test/out/result.json`.
- Huecos: la estructura de bytes DIB de `pngToIco` no tiene aserciones (solo en la integración de Electron «se puede generar y >1000 bytes»); los nombres reservados/demasiado largos/caracteres no válidos de `safeFileName` no tienen prueba unitaria; la rama de `writeShortcut` de «devuelve true pero no se guardó en disco» no se puede construir en las pruebas.

---

## 7. `src/core/assoc.js`

### Responsabilidad
Registra/desregistra la asociación de archivos `.apk` bajo `HKCU\Software\Classes` (sin permisos de administrador), de modo que un doble clic en un APK → `apkstart.exe "%1"`.

### Interfaz pública
```js
const { registerAssociation, unregisterAssociation, PROGID } = require('./assoc');
PROGID = 'ApkStart.apk'

registerAssociation(exePath /*: string, obligatorio */, iconPath /*?: string */, extraArgs /*?: string */)
  // → { ok: true, progId: 'ApkStart.apk' }   ★ siempre ok:true, aunque falle cada reg
unregisterAssociation() → { ok: true }        // igual que arriba
```

### Implementación interna clave
- `reg(args)` (`assoc.js:11-18`): `execFileSync('reg', args, {windowsHide:true, stdio:'pipe'})`, **traga todas las excepciones y devuelve false**, sin propagarlas. → Todas las escrituras en el registro son «al mejor esfuerzo», y quien llama no obtiene información de los fallos.
- `notifyShell()` (`assoc.js:20-33`): PowerShell `Add-Type` P/Invoke llama a `SHChangeNotify(0x08000000=SHCNE_ASSOCCHANGED, 0, NULL, NULL)` para que el Explorador actualice los iconos/asociaciones; `timeout: 8000`, y si falla se ignora (comentario `32`).
- `registerAssociation` (`assoc.js:40-56`) escribe 6 entradas:
  1. Valor predeterminado de `HKCU\Software\Classes\.apk` = `ApkStart.apk`
  2. En `.apk\OpenWithProgids` se añade `ApkStart.apk` (valor vacío `REG_NONE`, `46`, la forma correcta para que aparezca en la lista «Abrir con»)
  3. Valor predeterminado de `ApkStart.apk` + `FriendlyTypeName` = «Paquete de aplicación Android»
  4. `DefaultIcon` = `"<icon>",0`
  5. Valor predeterminado de `shell\open` = «Instalar en ApkStart»
  6. `shell\open\command` = `"<exePath>" <extraArgs> "%1"`（`43`）
- Composición de `command` (`assoc.js:43`): **de las comillas de `extraArgs` se encarga quien llama** (en modo desarrollo hay que pasar la carpeta de la aplicación). Puntos de llamada reales: `main.js:1315` pasa `l.args` (`launcherInfo()` ya lo trae entre comillas), y `scripts/assoc.js:22` pasa `"<appDir>"`.
- `unregisterAssociation` (`assoc.js:58-66`): borra el valor de `OpenWithProgids` → borra todo el subárbol `ApkStart.apk` → **incondicionalmente** vacía el valor predeterminado de `.apk` → notifica al shell.

### Trampas e invariantes
1. **★★ El comentario y la implementación no coinciden (defecto real)**: `assoc.js:62` dice «solo vaciar el valor predeterminado cuando .apk sigue apuntando a nosotros», pero `assoc.js:63` es `reg(['add', ...EXT, '/ve', '/d', '', '/f'])` **sin ninguna condición**. Consecuencia: si el usuario tenía `.apk` asociado a otra herramienta de descompresión (o al «tipo desconocido» por defecto del sistema), al quitar la asociación se vacía el valor predeterminado y la asociación original se pierde sin copia de seguridad ni restauración. Corrección: primero leer con `reg query` el valor predeterminado actual y vaciarlo solo si es igual a `PROGID`.
2. **El valor devuelto no aporta información**: `registerAssociation` devuelve siempre `ok:true`, así que el IPC de `main.js:1315` no puede distinguir «éxito» de «todo bloqueado por una directiva». Si la UI quisiera mostrar un aviso de éxito, sería falso.
3. **`notifyShell` depende de PowerShell + `Add-Type`**: en máquinas sin PowerShell/con directivas restringidas falla en silencio, y la asociación no se actualiza (el usuario tendría que volver a iniciar sesión o actualizar a mano). `timeout: 8000` bloquea de forma síncrona el proceso principal, y en el peor caso se atasca 8 segundos.
4. **La responsabilidad de las comillas de `extraArgs` es de quien llama** (`assoc.js:43`), y pasar una ruta con espacios sin comillas compone una línea de comandos incorrecta.
5. Solo escribe en HKCU y no toca HKLM — esa es la clave de «no necesita administrador», y también significa que **con varios usuarios cada uno tiene que registrarla por su cuenta**.
6. `PROGID` está fijado como `'ApkStart.apk'`, y junto con `EXT='.apk'` forma el contrato del registro; si se renombra, los restos registrados por versiones antiguas no se podrán limpiar con `unregisterAssociation` (que solo borra el árbol de `PROGID`).

### Quién lo llama
- `registerAssociation`：`src/main.js:30`（require）、`main.js:1315`（IPC `assoc:register`）；`scripts/assoc.js:10`、`21`
- `unregisterAssociation`: `main.js:1318` (IPC `assoc:unregister`), `main.js:1351` (dentro de `try/catch` en el flujo de desinstalación); `scripts/assoc.js:26`
- `PROGID`: `main.js:1297` (`assoc:status` juzga que está asociado según si la salida de `reg query` lo contiene)
- UI: `src/ui/app.js:754-755` solo consume el campo `registered` de `assoc:status`

### Cobertura de pruebas
**Ninguna.** `grep -r assoc test/` no da ningún resultado, y ni `auto-test.js` ni `engine-test.js` ni `run-tests.js` tienen casos de registro (porque cambian el estado). `scripts/assoc.js` es un interruptor manual. Es el único módulo de todo el grupo «sin ninguna verificación automatizada».

---

## 8. `src/core/version.js`

### Responsabilidad
Comparación de números de versión. Se separa en un módulo pequeño **para evitar la dependencia circular `updater` ↔ `sources`** (comentario de `version.js:3`).

### Interfaz pública
```js
const { parseVer, cmpVer } = require('./version');

parseVer(v)     // → Array<number|string>: quita el prefijo 'v', corta por [.+-], convierte a Number los tramos puramente numéricos y filtra los tramos vacíos
cmpVer(a, b)    // → 1 (a>b) | -1 (a<b) | 0 (iguales)
```

### Implementación interna clave
- `parseVer` (`version.js:7-13`): `String(v||'')` → `replace(/^v/i,'')` → `split(/[.+-]/)` → los tramos numéricos pasan a `Number`, los no numéricos se conservan como cadena → `.filter(x => x !== '')`.
  - `'v0.3.2'` → `[0,3,2]`；`'0.3.2-preview'` → `[0,3,2,'preview']`；`'1.0.0+build'` → `[1,0,0,'build']`。
- `cmpVer` (`version.js:16-34`): toma la longitud del más largo y compara tramo a tramo; **si uno se agota antes → el más corto es menor** (`23-24`); si ambos son number se compara numéricamente, y si no con `String()` en orden lexicográfico (`25-31`).

### Trampas e invariantes
1. **`cmpVer('1.0','1.0.0') === -1`, no 0** (la semántica de `23-24`). Al usarlo en `updater.hasUpdate` (`updater.js:109`), «actual 1.0 / remota 1.0.0» se juzgará como que hay actualización — por ahora los números de versión siempre tienen tres tramos y no se dispara, pero **no lo uses para juzgar «igualdad»**.
2. **No es semver**: los tramos de prerrelease se comparan como cadenas → `'preview' > 'beta'` (orden lexicográfico), `'rc1' > 'rc'`; `1.0.0+build` por tener un tramo más resulta **mayor que** `1.0.0` (en semver los build metadata deberían ignorarse). Basta para el uso de «ordenar los tags de las releases de GitHub/Gitee».
3. Los tramos numéricos usan `Number()`, así que `'01'` y `'1'` son iguales; `'1.10' > '1.9'` es correcto (comparación numérica).
4. Una cadena vacía / `null` → `[]`, y comparada con cualquier versión no vacía da `-1`.
5. El módulo es deliberadamente de cero dependencias (solo exporta dos funciones puras), y que cualquiera añada una dependencia volvería a introducir el ciclo.

### Quién lo llama
- `cmpVer`：
  - `src/core/provision.js:17` (require), `513` (`cands.sort((a,b) => cmpVer(b.tag, a.tag))`, para elegir la versión de la imagen)
  - `src/core/sources.js:20` (require), `299` (la lista de releases en orden descendente por tag)
  - `src/core/updater.js:22` (require), `109` (`hasUpdate: cmpVer(merged.tag, this.current) > 0`), `333` (**reexporta** `cmpVer`, de modo que los consumidores de `updater.js` pueden saltarse version.js)
- `parseVer`: solo `version.js:17-18` (dentro de `cmpVer`)
- Pruebas: `test/auto-test.js:821` lo importa desde `../src/core/updater` (por la reexportación), no desde `version.js` directamente

### Cobertura de pruebas
- `test/auto-test.js:820` «La comparación de versiones compara numéricamente tramo a tramo, y el prefijo v / varios tramos son correctos» — 4 aserciones: `v0.3.2 > 0.3.1`, el prefijo `v` es igual, `0.10.0 > 0.9.9` (evita la comparación como cadena), `1.0.0 < 1.0.1`.
- Huecos: `1.0` frente a `1.0.0`, los tramos de prerrelease, `+build` y los valores vacíos no tienen casos.

---

## 9. `src/core/logfile.js`

### Responsabilidad
Adición ligera de registro + rotación por tamaño (solo se conserva una copia de seguridad `.1.log`), para evitar que `app.log` / `emulator.log` crezcan sin límite y se coman el disco.

### Interfaz pública
```js
const { append, rotate, trimNow } = require('./logfile');

append(file, line, limitKB = 2048)   // → boolean (true=escrito con éxito; con cualquier excepción false, el registro nunca lanza)
rotate(file, limitKB)                // → boolean (true=esta vez se ejecutó la rotación)
trimNow(file, limitKB = 2048)        // → boolean (= rotate, pero sin pasar por el contador; ★ no tiene llamadores en src)
```

### Implementación interna clave
- Comentario de motivación (`logfile.js:4-9`): el registro del kernel de cada arranque del emulator son decenas de KB, y abriendo y cerrando una docena de veces al día + el verbose de qemu → cientos de MB en unos meses.
- `counters = new Map()` (`13`): cuenta **dentro del proceso** por ruta de archivo, sin compartirse entre procesos.
- `rotate(file, limitKB)`（`15-26`）：
  - Si `statSync` falla (el archivo no existe) → el catch devuelve false (`23-25`)
  - `size < limitKB*1024` → false (`18`), es decir, **solo rota cuando supera el límite**
  - Nombre de la copia: `file.replace(/\.log$/i, '.1.log')` (`19`); primero `rmSync(bak,{force:true})` y luego `renameSync(file,bak)` → siempre queda una sola copia
- `append(file, line, limitKB)`（`33-45`）：
  - `mkdirSync(dirname, {recursive:true})` (`35`, garantiza que la carpeta exista aunque se escriba el registro)
  - El contador suma 1; **solo cuando `n===1` (la primera vez dentro del proceso) o `n%200===0`** se hace `rotate` (`39`, comentario `38`: `statSync` es muy barato pero no hace falta hacerlo en cada línea)
  - `appendFileSync(file, line.endsWith('\n') ? line : line+'\n')` (`40`, añade el salto de línea automáticamente)
  - Mínimo forzado: `Math.max(256, Number(limitKB) || 2048)` (`39` / `49`) — el límite mínimo es 256KB
  - Toda la función va dentro de un try/catch, y al fallar devuelve false (`41-44`)

### Trampas e invariantes
1. **★ Cuando el nombre del archivo no termina en `.log` se pierde el registro**: `bak === file`, así que `rmSync(bak)` borra el archivo y `renameSync` falla porque el origen no existe (ENOENT) → devuelve false, y **el registro original ya se ha borrado**. Por ahora las dos llamadas pasan `*.log` (`app.log`, `emulator.log`), por eso no ha estallado; cualquier llamada nueva debe respetar el contrato implícito de «el nombre del archivo termina en .log».
2. **La rotación ocurre antes del append** (`39` está antes que `40`): tras rotar se escribe de inmediato en el archivo nuevo, el registro es continuo, y no ocurre que «se pierda esta línea tras rotar».
3. **El contador es a nivel de proceso**: tras reiniciar el proceso principal se vuelve a contar desde 1 → en cada inicio se hace sí o sí un `statSync`, con comportamiento correcto (y eso significa que **si pasa mucho tiempo sin reiniciar** como máximo se dejan sin comprobar 199 líneas).
4. **Varios escritores sin bloqueo**: si el proceso principal y (en el futuro) un proceso hijo escriben el mismo archivo, `rotate` tiene una condición de carrera (A borra bak, B también borra, A hace rename con éxito, B falla en el rename → el registro de B se escribe en el archivo nuevo, lo cual en realidad es aceptable).
5. **La semántica de `limitKB` es «umbral de rotación» y no «límite duro»**: el `line` de un solo append puede ser arbitrariamente largo (el emulator escribe de una vez decenas de KB de salida de arranque), y tras rotar el archivo aún puede superar con mucho el umbral hasta la siguiente comprobación.
6. **`trimNow` es código muerto** (`48-50`, cero llamadas en todo el proyecto): estaba pensado para «limpiar primero al iniciar», y en la práctica la rama `n===1` de `append` ya lo cubre.
7. El `limitKB` que pasan los llamadores no es uniforme: `main.js:84` usa `settings.engine.logLimitKB`; `emulator.js:576` usa `logLimitKB * 4` (y además `Math.max(2048, ...)`) — el mismo ajuste se multiplica por 4 en dos sitios, y hay que recordarlo al leer el número de la página de ajustes.

### Quién lo llama
- `append`：
  - `src/main.js:85` (`appLog()`, `limit = store.getSettings().engine.logLimitKB || 2048`, véase `main.js:84`)
  - `src/core/emulator.js:577` (`_logWrite()`, `limit = max(2048, logLimitKB*4)`, véase `emulator.js:576`)
  - Ojo: en los dos casos es **`require('./logfile')` dentro de la función** (carga diferida), y no al principio del módulo
- `rotate`: `logfile.js:39` (el propio archivo), `test/auto-test.js:1408`
- `trimNow`: ninguno
- Pruebas: `test/auto-test.js:1405`

### Cobertura de pruebas
- `test/auto-test.js:1404` «Cuando el registro supera el límite rota automáticamente, y solo se conserva una copia de seguridad» — escribe 300KB, `rotate(f,256)`, y afirma que el archivo pasa a `rot.1.log`.
- Huecos: la ruta de conteo/rotación automática de `append` (`n===1`, `n%200`) no tiene casos; `trimNow` tampoco; la ruta de pérdida de datos con nombres de archivo que no son `.log` tampoco.

---

## 10. Apéndice: `src/core/display.js` (otro módulo pequeño de utilidades puras)

Aunque no pertenece a la cadena de análisis, es otro módulo pequeño de «cálculo puro sin dependencias y comprobable con pruebas unitarias» dentro de `src/core`, y conviene conocerlo al hacerse cargo.

- **Responsabilidad**: cálculo puro de la adaptación de pantalla (no depende de Electron/adb), rectángulos de ventana en pantalla completa/ventana y resolución de Android (`display.js:2-6`).
- **Interfaz**: `densityFor(w,h,manual)` → number (con manual>0 se limita a 120..640, y si no `min(w,h)/2.57` limitado a 200..480, `7-10`); `portraitSize(str)` → `{w,h}` (regex `^(\d{3,4})x(\d{3,4})$`, y si no es vertical/está fuera de rango vuelve a `900x1600`, `12-18`); `defaultBounds(area)` → `{x,y,w,h}` (alto 84 %, ancho = alto·9/16, centrado, `20-28`); `fullscreenBounds(portrait,area)` (llena el alto, calcula el ancho según la proporción vertical y centra horizontalmente, `36-46`); `sizeFor(mode,portrait,area)` (`55-57`).
- **Trampa clave**: `sizeFor` **ignora por completo el parámetro `mode`** (`55-57`, devuelve siempre el preajuste vertical). No es un bug: el comentario (`48-54`) explica que la proporción de aspecto de la ventana del emulador queda bloqueada por el LCD al arrancar, y cambiar la resolución de Android deformaría la imagen; la «pantalla completa» solo maximiza la ventana.
- **Quién lo llama**: `src/main.js:32` (require), `main.js:276` (`display.portraitSize(d.portrait || '540x960')`); pruebas `test/auto-test.js:465`.
- **Pruebas**: `auto-test.js:465` «Adaptación de pantalla: ventana/pantalla completa comparten la resolución vertical, y la proporción 9:16 de la ventana se puede estirar», que cubre `sizeFor`/`defaultBounds`/`fullscreenBounds`/`densityFor`.

---

# 11. Visión general de la pila de análisis sin conexión

## 11.1 Entradas y cadena de llamadas

**Cuatro entradas**
| Entrada | Cadena |
|---|---|
| Análisis de vista previa de la UI | `ui/app.js` → `preload.js:10` `parseApk` → `main.js:756` `apk:parse` → `parseApk` |
| Instalación desde la UI (la ruta principal real) | `ui/app.js:484` `api.installApk` → `main.js:758` `apk:install` → `installer.install` (`installer.js:141`) → `parseApk` (`149`) o `parseBundle` (`146`) |
| Doble clic en .apk (asociación de archivos) | el `command` que escribe `assoc.js` → `apkstart.exe "%1"` → `main.js:206` `parseArgs` reconoce `.apk` → flujo de instalación |
| Autocomprobación por línea de comandos | `scripts/selftest.js:142` → `parseApk` |

**Cadena de llamadas en texto a partir de `parseApk(filePath)`**

```
parseApk(filePath)                                   apk.js:75
├─ fs.statSync(filePath)                            apk.js:76   → sizeBytes
├─ fs.readFileSync(filePath)                        apk.js:78   ← 【el paquete entero entra en memoria】
├─ new ZipArchive(buf)                              apk.js:79   → zip.js:13
│  ├─ _parse()                                      zip.js:20
│  │  ├─ Escaneo hacia atrás desde la cola buscando EOCD (ventana de 65557B)               zip.js:23-26
│  │  ├─ total@+10 / cdOffset@+16                   zip.js:29-30
│  │  └─ Bucle del directorio central → entries(Map)                zip.js:32-47
│  ├─ has('AndroidManifest.xml')                    apk.js:81   (si no → lanza «puede que sea .apks/.xapk»)
│  ├─ read('AndroidManifest.xml')                   apk.js:85   → zip.js:54（inflateRawSync）
│  └─ (solo con el icono de respaldo se lee la imagen)                    apk.js:43
├─ parseAxml(manifestBuf)                           apk.js:86   → axml.js:67
│  ├─ readStringPool (doble rama UTF-8/UTF-16)         axml.js:88  → 26
│  ├─ START_ELEMENT + attr×N (20B cada uno, base +16)    axml.js:98-140
│  └─ Devuelve el nodo manifest                            axml.js:147
├─ attrValue(manifest,'package', ns=null)           apk.js:88
├─ new ResTable(zip.read('resources.arsc'))         apk.js:104  → arsc.js:79 (try/catch, si falla→null)
│  ├─ Grupo de cadenas global (solo se toma el primero)                    arsc.js:99-100
│  ├─ packages[].types: Map<typeId, config[]>       arsc.js:101-103 / 141
│  └─ resolve(ref, 'string'|'file')                 arsc.js:200 → score() elige la config
│     ├─ label：  resolve(labelRef,'string')        apk.js:111
│     ├─ icon：   resolve(iconRef,'file')           apk.js:141
│     └─ Adaptable: iconFromAdaptiveXml → parseAxml → resolve → zip.read   apk.js:51-73
├─ isLauncherActivity(activity|activity-alias)      apk.js:122 → 15
├─ !icon → pickIconFromZip(zip)                     apk.js:152 → 27 (puntuación por nombre+uncompSize)
├─ abis = los lib/<abi>/ de zip.names() sin duplicados           apk.js:155
└─ return { package,label,versionName,versionCode,minSdk,targetSdk,
            launchActivity,abis,iconPng,iconFile }  apk.js:160-174

──────────────────── lado installer (metainformación → icono → ICO → .lnk) ────────────────────

installer.finishInstall(rt, meta, ...)               installer.js:179
├─ store.iconPath(pkg) → <ICON_DIR>/<pkg>.png guardado en disco    installer.js:208-209 (¡el contenido puede ser WebP!)
├─ iconToIco(meta.iconPng, {decode: ctx.decodeIcon}) installer.js:212 → shortcut.js:109
│  ├─ ① nativeImage.createFromBuffer → pngToIco     shortcut.js:112-116 → 39
│  │     └─ resize ×9(16..256) → buildDib → ICONDIR  shortcut.js:13 / 45-72
│  ├─ ② decodeIcon(raw) (BrowserWindow oculto + canvas) main.js:213-229
│  │     └─ canvas.toDataURL('image/png') → pngBytesToIco  shortcut.js:83
│  └─ ③ drawAppIcon(256) → pngBytesToIco            shortcut.js:127-129 → png.js:80
├─ Escribe <ICON_DIR>/<pkg>.ico                           installer.js:214-215
├─ store.upsertApp(app)                              installer.js:259
└─ createShortcut(app)                               installer.js:265 / 286
   ├─ safeFileName(label) → dos rutas, escritorio / menú Inicio   installer.js:75 / 88
   └─ writeShortcut({target,args,iconIcoPath,...})   installer.js:292 → shortcut.js:144
      └─ shell.writeShortcutLink + relectura con fs.existsSync shortcut.js:155-167
```

## 11.2 Perfil de memoria y tiempo

| Fase | Forma de los datos | Coste máximo |
|---|---|---|
| `readFileSync` (`apk.js:78`) | El Buffer de todo el APK | ≈ tamaño del archivo (APK de 500MB → 500MB) |
| `ZipArchive._parse` | `Map` de metadatos del directorio central | ~100B por entrada; 10 mil entradas ≈ 1MB |
| `zip.read(manifest)` | Resultado del inflate | El Manifest suele ser de varias decenas de KB |
| `zip.read(resources.arsc)` | Resultado del inflate | Varios MB (las aplicaciones de grandes empresas pueden pasar de 10MB) |
| `ResTable._parse` | Árbol de `Map` de `packages[].types` | Proporcional al número de recursos; para una aplicación de cientos de MB, de unos MB a una docena de MB |
| `zip.read(icon)` | Bytes originales del icono | Normalmente < 1MB (un webp xxxhdpi, unas decenas de KB) |
| Todo el proceso | El Buffer antiguo no se recoge (lo retiene `zip.buf`) | **Hasta terminar el análisis el APK entero queda residente** |

Tiempo: un APK normal (del orden de 50MB) ≈ 100–300ms, que se gastan sobre todo en `inflateRawSync(resources.arsc)` y en el recorrido de entradas de `ResTable`; `drawAppIcon(256)` del orden de 10ms (y `main.js:175` solo lo calcula una vez al iniciar y lo cachea).

## 11.3 Los puntos más frágiles y que más merece la pena refactorizar (ordenados por «beneficio/riesgo»)

1. **`parseApk` lee el paquete entero en memoria (`apk.js:78`) — lo primero que hay que cambiar**
   El `ZipFile` existente ya puede leer solo el directorio central + leer las entradas bajo demanda en streaming, y `provision.js:594-595` es el precedente de «>64MB usa ZipFile». Si se cambia `parseApk` a `new ZipFile(filePath)` leyendo solo `AndroidManifest.xml` / `resources.arsc` / el icono, el pico de memoria baja de «el tamaño del archivo» a «unos pocos MB», y de paso se esquiva el límite de 2GB de Buffer. El cambio se limita a `apk.js:75-175` + un `finally close()`, y en `installer.parseBundle` basta con copiarlo (ahora `installer.js:27` también hace `readFileSync` del paquete entero).
   Ojo: la semántica de nulos de `zip.read` es distinta en las dos clases (`ZipArchive` devuelve null / `ZipFile` lanza error), y al sustituir hay que añadir la comprobación `has()`.

2. **No hay Zip64 (`zip.js:29-30`, `37`, `161-162`, `180`)**
   Cuando hay >65535 entradas, o una sola entrada >4GiB, o el EOCD tiene `cdOffset === 0xffffffff`:
   - `ZipArchive`: `zip.js:30` obtiene `offset = 0xffffffff`, y después el `readUInt32LE(offset)` de `zip.js:33` hace directamente `RangeError`, que sube desde el constructor (el mensaje de error no tiene nada que ver con «no es un ZIP válido», y es difícil de investigar);
   - `ZipFile`: `cdOffset > eocdAbs` entra en `zip.js:166-169`, `len` pasa a negativo → lanza «desplazamiento anómalo del directorio central de ZIP»; con `total === 0xffff` solo se analizan las 65535 primeras entradas, y las sobrantes se **pierden en silencio**.
   Un APK en sí rara vez pasa de 4GB, pero **la imagen del sistema/el paquete de actualización** (`provision.js` / `updater.js` usan el mismo código) antes o después se toparán con ello. Corrección: cuando en el EOCD aparezca `0xffff/0xffffffff`, localizar el EOCD de Zip64 (`0x06064b50`) y el localizador de Zip64 (`0x07064b50`), y cambiar `compSize/uncompSize/localOffset/cdOffset/total` a u64 (con `readBigUInt64LE` y luego a Number, ojo con la precisión de 2^53).

3. **La decodificación de WebP depende de la ventana oculta de Electron (`main.js:213-229` + `shortcut.js:120-126`)**
   Muchos iconos de APK son WebP, que `nativeImage` no puede decodificar, y solo se puede abrir un `BrowserWindow` + `canvas` + base64 (`raw.toString('base64')` multiplica la memoria por 1,33 de golpe, y además se suma la cadena del data URL). Tres problemas:
   - Sin GUI / headless / sin Electron (el `selftest` y las pruebas de Node puro) **se degrada en silencio a la imagen provisional de marca**, y el usuario ve el triángulo verde en lugar del icono real;
   - Los errores de `executeJavaScript` no se distinguen, y el fallo de decodificación de WebP y el fallo de creación de la ventana son el mismo «sin icono»;
   - Cada llamada hace un viaje de ida y vuelta al estilo IPC, y en una instalación por lotes es un cuello de botella claramente en serie.
   Sugerencia: integrar un decodificador WebP mínimo (o al menos distinguir en `iconToIco` entre «imagen provisional» y «fallo real de decodificación», y sacar la causa hasta los warnings de `installer`, para que la UI pueda avisar «no se pudo interpretar el icono»).

4. **La lista blanca de formatos de la extracción de iconos es demasiado estrecha (`apk.js:29`, `apk.js:67`)**
   Solo reconoce `.png`/`.webp`. Como consecuencia: los iconos `.jpg`/`.jpeg`, las combinaciones `<inset>`/`<layer-list>`/`<bitmap>` dentro de `<adaptive-icon>` y los recursos shape en `drawable` caen todos en el respaldo heurístico de `pickIconFromZip`, que puede extraer una imagen de inicio/de fondo (la puntuación solo mira `uncompSize` y el nombre del archivo). Sugerencia: añadir `jpe?g` a los candidatos; recorrer el XML un nivel recursivamente para tomar el primer `<bitmap android:src>`; y cambiar la puntuación a usar el tamaño real en píxeles obtenido de la cabecera PNG/WebP (`png.js` no tiene decodificador, pero leer la cabecera IHDR/VP8 son una docena de líneas).

5. **La elección de config de `arsc.js` es heurística (`arsc.js:65-77`)**
   `anydpi` resta 500, `language` resta 40, y `sdkVersion/1000` son todos constantes puestas a ojo; no hace coincidencia de locale (una aplicación china puede obtener el nombre en inglés) ni coincidencia exacta «por densidad de pantalla». Y las tres codificaciones de entry (sparse / offset16 / u32) **no tienen ninguna prueba** — cuando alguna versión de la cadena de herramientas de Android cambie la codificación, se manifestará como «todos los iconos y nombres pasan de repente a los valores por defecto», pero sin dar error (el try/catch de `apk.js:103-105` lo traga como `res=null`).
   Sugerencia: añadir a `ResTable` casos de bytes sintéticos, y llevar las constantes de `score()` a una configuración explícita.

6. **La base relativa de `attributeStart` no tiene ninguna defensa (`axml.js:105-106`)**
   La línea de toda la cadena que más fácilmente se estropea en un «refactor de pasada», y una vez estropeada **no da error, solo desplaza**. Se sugiere añadir un caso mínimo de bytes AXML escrito a mano de 20 líneas (grupo de cadenas + un start element + dos atributos), que afirme que `attr()` puede obtener `package` y `android:label`.

7. **`assoc.unregisterAssociation` vacía incondicionalmente el valor predeterminado de `.apk` (`assoc.js:62-63`)**
   La protección que prometía el comentario no existe, y borra la asociación `.apk` que tenía el usuario; además todo el módulo carece de pruebas. Para la corrección véase la trampa 1 de la sección 7.

8. **`logfile.rotate` con nombres de archivo que no son `*.log` borra primero y hace rename después (`logfile.js:19-21`)**
   Un caso límite de `bak === file` basta para perder el registro; se sugiere añadir una guarda explícita `if (bak === file) return false;`.

9. **El código de análisis del grupo de cadenas está duplicado (`axml.js:26` / `arsc.js:23`)**
   La lógica es exactamente la misma (incluido el punto fácil de equivocarse de las dos longitudes varint de UTF-8). Se sugiere extraerlo a `src/core/respool.js`, de modo que al corregir en un sitio surta efecto en los dos.

10. **Código muerto/exportaciones inútiles dispersos** (coste de limpieza bajo, pero confunden a quien se incorpora)
    `quickCheck` (`apk.js:178`, solo para pruebas), `trimNow` (`logfile.js:48`, cero llamadas), la exportación de `TYPE_REFERENCE` (`arsc.js:233`), la exportación de `ICO_SIZES` (`shortcut.js:182`), la importación sin usar de `ANDROID_NS` (`apk.js:9`), el noop de `apk.js:38`, el ternario de dos ramas iguales de `shortcut.js:46-48`, el `pkgCount` que se lee y no se usa en `arsc.js:92`, y el IPC `apk:parse` sin consumidor en la UI (`main.js:756` + `preload.js:10`).

## 11.4 Lista de huecos de pruebas (por riesgo)

`npm test` en realidad ejecuta `node test/run-tests.js && node test/engine-test.js && node test/auto-test.js` (`package.json:37`), y **`test/electron-integration.js` no está incluido** (hay que ejecutar a mano `electron test/electron-integration.js`).

| Hueco | Impacto |
|---|---|
| AXML / ARSC sin casos de bytes sintéticos, y cuando falta el fixture de APK real se omite todo el tramo (`run-tests.js:130-132`) | En CI `axml.js`/`arsc.js`/`apk.js` equivalen a cobertura cero |
| `arsc.resolve()` no tiene ninguna aserción | Las tres codificaciones de entry + la puntuación de config, completamente expuestas |
| `.apks` / `.xapk` (`installer.parseBundle`) sin casos | La ruta de paquetes divididos depende por completo de la verificación manual |
| `assoc.js` con cobertura cero | Nadie sabría si se escribe o se borra mal el registro |
| `pngToIco` / `writeShortcut` solo «funcionan» en la integración de Electron y no entran en `npm test` | Que `npm test` salga en verde no significa que el ICO/.lnk sirvan |
| La ruta de rotación automática de `logfile.append` no está probada | Solo se probó llamando directamente a `rotate` |
| Los límites de `safeFileName` / `cmpVer` no están probados | Nombres de archivo no válidos, `1.0` frente a `1.0.0` |
| Sin casos negativos de Zip64 / entradas enormes / directorio central truncado | Los problemas de archivos grandes solo se reproducen en producción |

---

*Este documento es un WIP: los números de línea se basan en la instantánea de 0.3.4, y tras cambiar los archivos relacionados hay que actualizarlos.*
