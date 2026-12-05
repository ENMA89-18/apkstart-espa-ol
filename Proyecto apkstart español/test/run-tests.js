'use strict';
/**
 * Pruebas unitarias de Node puro (no dependen de Electron / adb / red)
 * Ejecución: npm test
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✗ ${name}\n    ${e.message}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'aserción fallida');
}

console.log('\n[zip.js]');
const { ZipArchive } = require('../src/core/zip');
test('Se puede analizar la estructura de paquete comprimido del package.json del propio proyecto', () => {
  // Se verifica el análisis con un zip mínimo construido en memoria (modo stored)
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0, 6);
  header.writeUInt16LE(0, 8); // stored
  const name = Buffer.from('hello.txt');
  const data = Buffer.from('hello apkstart');
  header.writeUInt16LE(name.length, 26);
  header.writeUInt32LE(data.length, 18);
  header.writeUInt32LE(data.length, 14);

  const cen = Buffer.alloc(46);
  cen.writeUInt32LE(0x02014b50, 0);
  cen.writeUInt16LE(0, 8);
  cen.writeUInt16LE(name.length, 28);
  cen.writeUInt32LE(data.length, 24);
  cen.writeUInt32LE(data.length, 20);
  cen.writeUInt32LE(0, 42); // local offset

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(46 + name.length, 12); // tamaño total del directorio central
  eocd.writeUInt32LE(30 + name.length + data.length, 16); // desplazamiento del directorio central

  const zip = new ZipArchive(Buffer.concat([header, name, data, cen, name, eocd]));
  assert(zip.has('hello.txt'), 'debería encontrar hello.txt');
  assert(zip.read('hello.txt').toString() === 'hello apkstart', 'el contenido debería coincidir');
});

console.log('\n[png.js]');
const { encodePng, drawAppIcon } = require('../src/core/png');
test('El codificador PNG produce una firma válida e IHDR', () => {
  const rgba = new Uint8Array(16 * 16 * 4).fill(128);
  const png = encodePng(16, 16, rgba);
  assert(png[0] === 0x89 && png[1] === 0x50, 'firma PNG');
  assert(png.toString('ascii', 12, 16) === 'IHDR', 'IHDR chunk');
  assert(png.length > 50, 'longitud razonable');
});
test('El icono de la aplicación se puede dibujar en cualquier tamaño', () => {
  for (const s of [16, 32, 64, 256]) {
    const png = drawAppIcon(s);
    const w = png.readUInt32BE(16);
    assert(w === s, `el ancho debería ser ${s}, en realidad ${w}`);
  }
});

console.log('\n[axml.js + arsc.js + apk.js]');
const { parseAxml } = require('../src/core/axml');
const { ResTable } = require('../src/core/arsc');
const { parseApk, quickCheck } = require('../src/core/apk');

// Fixture de prueba: se prefiere indicarlo con la variable de entorno APKSTART_TEST_APK,
// y si no se intenta con ubicaciones habituales de APK en este equipo (solo lectura, sin copiar)
function findFixture() {
  const candidates = [
    process.env.APKSTART_TEST_APK,
    path.join(__dirname, 'fixtures', 'sample.apk'),
  ];
  try {
    const dl = path.join(process.env.USERPROFILE || '', 'Documents');
    for (const f of fs.readdirSync(dl)) {
      if (/\.apk$/i.test(f)) candidates.push(path.join(dl, f));
    }
  } catch (_) { /* ignore */ }
  return candidates.find((c) => c && fs.existsSync(c));
}

const fixture = findFixture();
if (fixture) {
  console.log(`  (fixture: ${fixture})`);
  test('quickCheck reconoce la cabecera PK', () => {
    assert(quickCheck(fixture) === true);
  });
  const meta = parseApk(fixture);
  test('Se obtienen nombre de paquete / versión / Activity de inicio', () => {
    assert(/^[\w.]+$/.test(meta.package), `nombre de paquete anómalo: ${meta.package}`);
    assert(meta.versionName, 'falta versionName');
    assert(meta.launchActivity && /\./.test(meta.launchActivity),
      `Activity de inicio anómala: ${meta.launchActivity}`);
  });
  test('Se obtiene un icono utilizable', () => {
    assert(meta.iconPng && meta.iconPng.length > 100, 'el icono está vacío o es demasiado pequeño');
    assert(meta.label, 'el nombre de la aplicación está vacío');
    console.log(`    ↳ ${meta.label} (${meta.package}) v${meta.versionName}`);
  });
  test('El nodo raíz de AXML es manifest', () => {
    const zip = new ZipArchive(fs.readFileSync(fixture));
    const root = parseAxml(zip.read('AndroidManifest.xml'));
    assert(root.name === 'manifest');
  });
  test('resources.arsc se puede analizar', () => {
    const zip = new ZipArchive(fs.readFileSync(fixture));
    if (zip.has('resources.arsc')) {
      const res = new ResTable(zip.read('resources.arsc'));
      assert(res.packages.length > 0, 'debería haber al menos un package');
    }
  });
} else {
  console.log('  (omitido: no se encontró un fixture de APK; se puede definir APKSTART_TEST_APK)');
}

// El constructor del APK sintético está en test/lib/make-apk.js: cuando falta el fixture real también se puede cubrir la pila de análisis,
// y run-tests / auto-test comparten la misma copia (para evitar escribir en dos sitios el ensamblado de bytes).
const { buildApkBytes } = require('./lib/make-apk');

console.log('\n[APK sintético: cadena completa axml + apk]');
{
  const { attrValue, ANDROID_NS } = require('../src/core/axml');
  test('Semántica del espacio de nombres de attrValue: pasar null = sin limitar, por defecto solo reconoce android', () => {
    const node = {
      attrs: [
        { ns: '', name: 'package', typed: 'com.a.b' },
        { ns: ANDROID_NS, name: 'label', typed: 'Prueba ñ' },
      ],
    };
    // Los atributos sin espacio de nombres (como package) deben pasar null para obtenerse; es la premisa clave de parseApk
    assert(attrValue(node, 'package', null) === 'com.a.b', 'package necesita ns=null');
    assert(attrValue(node, 'package') === null, 'por defecto solo se reconoce el espacio de nombres android');
    assert(attrValue(node, 'label') === 'Prueba ñ', 'el atributo android usa el espacio de nombres por defecto');
    assert(attrValue(node, 'label', null) === 'Prueba ñ', 'con ns=null también debería encontrar el atributo android');
  });
}
{
  const tmp = path.join(os.tmpdir(), `apkstart-synth-${Date.now()}.apk`);
  fs.writeFileSync(tmp, buildApkBytes());
  try {
    const meta = parseApk(tmp);
    test('Nombre del paquete: el package del manifest es un atributo sin espacio de nombres', () => {
      assert(meta.package === 'com.example.test', `en realidad ${meta.package}`);
    });
    test('Nombre de la aplicación / versión / SDK', () => {
      assert(meta.label === 'TestApp', `label=${meta.label}`);
      assert(meta.versionName === '1.2.3', `versionName=${meta.versionName}`);
      assert(meta.versionCode === 7, `versionCode=${meta.versionCode}`);
      assert(meta.minSdk === 21 && meta.targetSdk === 34, `sdk=${meta.minSdk}/${meta.targetSdk}`);
    });
    test('La Activity de inicio se obtiene del intent-filter', () => {
      assert(meta.launchActivity === 'com.example.test.Main', `activity=${meta.launchActivity}`);
    });
    test('Directorio ABI y recursos del icono', () => {
      assert(JSON.stringify(meta.abis) === '["arm64-v8a"]', JSON.stringify(meta.abis));
      assert(meta.iconFile === 'res/mipmap-hdpi/ic_launcher.png', `icon=${meta.iconFile}`);
      assert(meta.iconPng && meta.iconPng[0] === 0x89 && meta.iconPng[1] === 0x50, 'el icono debería ser PNG');
      assert(meta.sizeBytes === fs.statSync(tmp).size, 'el tamaño del archivo debería rellenarse de nuevo');
    });
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch (_) { /* ignore */ }
  }
}

console.log(`\nResultado: ${passed} superadas, ${failed} fallidas\n`);
process.exit(failed ? 1 : 0);
