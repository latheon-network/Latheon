// Proves and verifies every case of vectors/statements.json with the wasm build, in Node (V8, one thread).
// Usage: node wasm/prove.mjs target/wasm32-unknown-unknown/release/latheon_pq.wasm [runs]
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
const bytes = readFileSync(process.argv[2]);
const runs = Number(process.argv[3] ?? 5);
const { instance } = await WebAssembly.instantiate(bytes, {});
const x = instance.exports;
const mem = () => new Uint8Array(x.memory.buffer);
const median = (a) => [...a].sort((p, q) => p - q)[a.length >> 1];
const ids = { Withdraw: 1, Disclose: 2, Receipt: 3 };
const { cases } = JSON.parse(readFileSync(new URL('../vectors/statements.json', import.meta.url)));

function words(c) {
  const w = [...c.spendKey, ...c.viewKey];
  if (c.statement === 'Withdraw') w.push(...c.path.flat(), c.index, ...c.ctx, ...c.extDataHash);
  if (c.statement === 'Disclose') w.push(...c.auditorNonce);
  if (c.statement === 'Receipt') w.push(...c.ctx, ...c.auditorNonce);
  return new Uint32Array(w);
}

console.log(`module ${bytes.length} bytes`);
const stats = {};
for (const c of cases) {
  const s = ids[c.statement], w = words(c), pubLen = c.public.flat().length;
  const st = (stats[c.statement] ??= { tp: [], tv: [], size: [] });
  for (let r = 0; r < runs; r++) {
    const at = x.buffer();
    mem().set(webcrypto.getRandomValues(new Uint8Array(32)), at);
    mem().set(new Uint8Array(w.buffer), at + 32);
    let t = performance.now();
    const len = x.prove(s, w.length);
    st.tp.push(performance.now() - t);
    if (!len) throw new Error('prove refused');
    st.size.push(len);
    const pub = new Uint32Array(mem().slice(at, at + 4 * pubLen).buffer);
    if (pub.join() !== c.public.flat().join()) throw new Error(`${c.statement}: public values differ`);
    t = performance.now();
    if (x.verify(s, len) !== 1) throw new Error('honest proof refused');
    st.tv.push(performance.now() - t);
    mem()[at] ^= 1;
    if (x.verify(s, len) !== 0) throw new Error('changed public value accepted');
    mem()[at] ^= 1;
    if (x.verify(s % 3 + 1, len) !== 0) throw new Error('proof accepted as another statement');
  }
}
for (const [name, st] of Object.entries(stats))
  console.log(`${name}: proof ${median(st.size)} bytes (bincode), prove ${median(st.tp).toFixed(0)} ms, verify ${median(st.tv).toFixed(0)} ms, ${st.tp.length} runs`);
