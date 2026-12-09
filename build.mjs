// Сборка одностраничника: src/app.html + vendor/* -> index.html (всё в одном файле).
// Библиотеки вшиваются в HTML, поэтому страница работает офлайн, прямо из file://.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const VENDOR = path.join(ROOT, 'vendor');
const SRC = path.join(ROOT, 'src', 'app.html');
const OUT = path.join(ROOT, 'index.html');

const VUE_VERSION = '3.5.13';
const SQLJS_VERSION = '1.10.3';

const LIBS = [
  { file: 'vue.global.prod.js', url: `https://cdn.jsdelivr.net/npm/vue@${VUE_VERSION}/dist/vue.global.prod.js` },
  { file: 'sql-wasm.js', url: `https://cdn.jsdelivr.net/npm/sql.js@${SQLJS_VERSION}/dist/sql-wasm.js` },
  { file: 'sql-wasm.wasm', url: `https://cdn.jsdelivr.net/npm/sql.js@${SQLJS_VERSION}/dist/sql-wasm.wasm` }
];

async function ensureLib(lib) {
  const dest = path.join(VENDOR, lib.file);
  if (existsSync(dest)) return dest;

  await mkdir(VENDOR, { recursive: true });
  console.log(`downloading ${lib.file} ...`);
  const res = await fetch(lib.url);
  if (!res.ok) throw new Error(`failed to download ${lib.file}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await writeFile(dest, buf);
  return dest;
}

// Внутри <script> последовательность "</script" закрыла бы тег раньше времени.
// Экранируем её как "<\/script": в строках и регулярках это то же самое значение.
function inlineScript(code) {
  return code.replace(/<\/script/gi, '<\\/script');
}

const paths = {};
for (const lib of LIBS) paths[lib.file] = await ensureLib(lib);

const [vueCode, sqljsCode, wasmBytes] = await Promise.all([
  readFile(paths['vue.global.prod.js'], 'utf8'),
  readFile(paths['sql-wasm.js'], 'utf8'),
  readFile(paths['sql-wasm.wasm'])
]);

const template = await readFile(SRC, 'utf8');

for (const token of ['/*__VUE_JS__*/', '/*__SQLJS_JS__*/', '__WASM_B64__']) {
  if (!template.includes(token)) throw new Error(`placeholder ${token} missing in src/app.html`);
}

const wasmB64 = wasmBytes.toString('base64');

const html = template
  .replace('/*__VUE_JS__*/', () => inlineScript(vueCode))
  .replace('/*__SQLJS_JS__*/', () => inlineScript(sqljsCode))
  .replace('__WASM_B64__', () => wasmB64);

await writeFile(OUT, html, 'utf8');

const kb = (n) => `${(n / 1024).toFixed(1)} KiB`;
console.log(`index.html: ${kb(Buffer.byteLength(html))} (vue ${kb(vueCode.length)}, sql.js ${kb(sqljsCode.length)}, wasm ${kb(wasmBytes.length)})`);
