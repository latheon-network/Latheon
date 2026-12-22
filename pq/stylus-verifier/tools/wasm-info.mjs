// Size of a Stylus program: raw, brotli (as Nitro stores it), sections, imports, and whether it uses
// bulk-memory (Stylus refuses a DataCount section). Usage: node tools/wasm-info.mjs program.wasm [out.br]
import { readFileSync, writeFileSync } from 'node:fs';
import { brotliCompressSync, constants } from 'node:zlib';
const w = readFileSync(process.argv[2]);
const br = brotliCompressSync(w, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 22 } });
if (process.argv[3]) writeFileSync(process.argv[3], br);
const mod = await WebAssembly.compile(w);
let at = 8, sections = [];
const leb = () => { let r = 0, s = 0, b; do { b = w[at++]; r |= (b & 0x7f) << s; s += 7; } while (b & 0x80); return r; };
while (at < w.length) { const id = w[at++]; const n = leb(); sections.push([id, n]); at += n; }
console.log(JSON.stringify({
  wasm: w.length, brotli: br.length,
  dataCount: sections.some(([id]) => id === 12),
  sections: sections.map(([id, n]) => `${id}:${n}`).join(' '),
  imports: WebAssembly.Module.imports(mod).map(i => `${i.module}.${i.name}`),
  exports: WebAssembly.Module.exports(mod).map(e => e.name),
}));
