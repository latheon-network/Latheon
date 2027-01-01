// The worker that makes the STARK proofs. Nothing but the prover's module and the witness of one note comes in here.
import { loadProver, STATEMENT } from '../../sdk/src/wasm.js';
let prover;
onmessage = async (e) => {
  if (e.data.wasm) { prover = loadProver(e.data.wasm); return; }
  try { const r = (await prover).prove(STATEMENT.WITHDRAW, e.data.words); postMessage([e.data.id, r]); } catch (x) { postMessage([e.data.id, null, x.message]); }
};
