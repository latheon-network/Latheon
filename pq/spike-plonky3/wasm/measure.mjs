// Proving and verifying time of the wasm build in Node (V8, one thread). Usage: node wasm/measure.mjs MODULE.wasm
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
const bytes = readFileSync(process.argv[2]);
const { instance } = await WebAssembly.instantiate(bytes, {});
const x = instance.exports;
const mem = () => new Uint8Array(x.memory.buffer);
const median = (a) => a.sort((p, q) => p - q)[a.length >> 1];
console.log(`module ${bytes.length} bytes`);
for (const [logBlowup, queries] of [[4, 43], [6, 29], [7, 25], [8, 22]]) {
  const tp = [], tv = []; let len;
  for (let note = 0; note < 7; note++) {
    const at = x.buffer();
    mem().set(webcrypto.getRandomValues(new Uint8Array(32)), at);
    let t = performance.now();
    len = x.prove_note(note, logBlowup, queries);
    tp.push(performance.now() - t);
    const proof = mem().slice(at, at + len);
    const pub = new Uint32Array(36).map((_, i) => x.public_value(note, i));
    mem().set(new Uint8Array(pub.buffer), at);
    mem().set(proof, at + 144);
    t = performance.now();
    if (x.verify_proof(len, logBlowup, queries) !== 1) throw new Error('honest proof refused');
    tv.push(performance.now() - t);
    mem()[at] ^= 1; // another root
    if (x.verify_proof(len, logBlowup, queries) !== 0) throw new Error('wrong root accepted');
  }
  console.log(`blowup ${1 << logBlowup}, ${queries} queries: proof ${len} bytes, prove ${median(tp).toFixed(0)} ms, verify ${median(tv).toFixed(0)} ms`);
}
