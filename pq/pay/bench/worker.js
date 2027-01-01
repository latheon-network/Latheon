// One worker proves a whole note: the classic proof on this one thread, the STARK, or both.
import { loadProver, STATEMENT } from '../../sdk/src/wasm.js';
import { groth16 } from 'snarkjs';
let prover, c;
onmessage = async (e) => {
  const m = e.data; if (m.wasm) { prover = loadProver(m.wasm); c = m.circuit; postMessage('ready'); return; }
  try {
    const p = await prover, r = { stark: 0, classic: 0 }; let t = performance.now();
    if (m.words) { p.prove(STATEMENT.WITHDRAW, m.words); r.stark = performance.now() - t; t = performance.now(); }
    if (m.input) { const x = await groth16.fullProve(m.input, c.wasm, c.zkey, undefined, undefined, { singleThread: true }); r.classic = performance.now() - t; r.ok = !!x.proof; }
    postMessage([m.id, r]);
  } catch (x) { postMessage([m.id, null, x.message]); }
};
