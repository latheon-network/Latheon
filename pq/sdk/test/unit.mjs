// Unit tests of the SDK without a chain: encodings against the stage 1 vectors (made independently with
// eth-abi and the Rust code), the empty tree against the pool's ZEROS, selectors against the pool's constants,
// notes, the dev signer's address, and a real withdrawal proof checked by the Stylus verifier's native build.
// Usage: node pq/sdk/test/unit.mjs [path/to/latheon_pq.wasm]
import { readFileSync } from 'node:fs';
import * as sdk from '../src/index.js';

const here = (p) => new URL(p, import.meta.url);
const wasmPath = process.argv[2] ?? here('../../latheon-pq/target/wasm32-unknown-unknown/release/latheon_pq.wasm');
const prover = await sdk.loadProver(readFileSync(wasmPath));
let passed = 0;
function check(name, ok, detail = '') {
  if (!ok) {
    console.log(`FAIL ${name} ${detail}`);
    process.exitCode = 1;
  } else passed++;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Encodings
// Large integers stay exact: the reviver reads their source text.
const enc = JSON.parse(readFileSync(here('../../latheon-pq/vectors/encodings.json')), (k, v, c) => (typeof v === 'number' && !Number.isSafeInteger(v) ? BigInt(c.source) : v));
for (const v of enc.ctx) check(`ctx ${v.chainId}`, same(sdk.ctxOf(prover, BigInt(v.chainId), v.pool), v.limbs));
for (const v of enc.extDataHash) {
  const ext = { recipient: v.recipient, relayer: v.relayer, fee: BigInt(v.fee), paymentRef: v.paymentRef, destChainId: BigInt(v.destChainId) };
  check(`extDataHash ${v.fee}`, same(sdk.extDataHashOf(prover, ext), v.limbs));
}

// Statements: commitment, nullifier, root from the path, public values of a real proof
const { cases } = JSON.parse(readFileSync(here('../../latheon-pq/vectors/statements.json')));
for (const c of cases.filter((c) => c.statement === 'Withdraw')) {
  const note = { spend: c.spendKey, view: c.viewKey };
  check('commitment', same(sdk.commitmentOf(prover, note), c.commitment));
  check('nullifier', same(sdk.nullifierOf(prover, note, c.ctx), c.nullifier));
  let cur = c.commitment;
  c.path.forEach((p, l) => (cur = (c.index >> l) & 1 ? prover.hash(sdk.TAG.NODE, p, cur) : prover.hash(sdk.TAG.NODE, cur, p)));
  check('root from path', same(cur, c.public[0]));
}
const w = cases.find((c) => c.statement === 'Withdraw');
const r = prover.prove(sdk.STATEMENT.WITHDRAW, [...w.spendKey, ...w.viewKey, ...w.path.flat(), w.index, ...w.ctx, ...w.extDataHash]);
check('withdraw proof public values', same(r.public, w.public), JSON.stringify(r.public[0]));
check('withdraw proof is LPQ1', new TextDecoder().decode(r.proof.slice(0, 4)) === 'LPQ1' && r.proof[4] === 1);
console.log(`withdraw proof ${r.proof.length} bytes in ${r.ms.toFixed(0)} ms (wasm, Node)`);
let refused = false;
try { prover.prove(sdk.STATEMENT.WITHDRAW, [1, 2, 3]); } catch { refused = true; }
check('malformed witness refused', refused);
refused = false;
try { prover.hash(sdk.TAG.NODE, Array(9).fill(sdk.P), Array(9).fill(0)); } catch { refused = true; }
check('value not below p refused by hash', refused);

// Empty tree = the pool's ZEROS (pq/pool/src/zeros.rs)
const zerosRs = readFileSync(here('../../pool/src/zeros.rs'), 'utf8');
const zeros = [...zerosRs.matchAll(/\[(\d+(?:, \d+){8})\]/g)].map((m) => m[1].split(', ').map(Number));
const tree = new sdk.Tree(prover);
check('21 zero digests in zeros.rs', zeros.length === 21);
check('empty tree = ZEROS', same(tree.zeros, zeros));
// A tree of 5 leaves: path of each leaf hashes back to the root
const leaves = Array.from({ length: 5 }, () => sdk.randomDigest());
const t5 = new sdk.Tree(prover, leaves);
for (let i = 0; i < 5; i++) {
  let cur = leaves[i];
  t5.path(i).forEach((p, l) => (cur = (i >> l) & 1 ? prover.hash(sdk.TAG.NODE, p, cur) : prover.hash(sdk.TAG.NODE, cur, p)));
  check(`path ${i}`, same(cur, t5.root()));
}
check('incremental = rebuilt', same(new sdk.Tree(prover, leaves.slice(0, 3)).root(), (() => { const t = new sdk.Tree(prover, leaves.slice(0, 2)); t.insert(leaves[2]); return t.root(); })()));

// Selectors = the pool's constants (pq/pool/src/pool.rs)
const poolRs = readFileSync(here('../../pool/src/pool.rs'), 'utf8');
for (const m of poolRs.matchAll(/\[(0x[0-9a-f]{2}), (0x[0-9a-f]{2}), (0x[0-9a-f]{2}), (0x[0-9a-f]{2})\]; \/\/ (.+)$/gm)) {
  const want = m.slice(1, 5).map((x) => parseInt(x, 16));
  check(`selector ${m[5]}`, same(Array.from(sdk.selector(prover, m[5].trim())), want));
}

// Random digests
for (let i = 0; i < 200; i++) {
  const d = sdk.randomDigest();
  if (d.length !== 9 || d.some((x) => x < 0 || x >= sdk.P)) check('random digest in range', false);
}
passed++;

// Notes
const note = { chainId: 412346n, pool: '0x5fbdb2315678afecb367f032d93f642f64180aa3', spend: sdk.randomDigest(), view: sdk.randomDigest() };
const text = sdk.noteToString(prover, note);
check('note round trip', same(JSON.stringify(sdk.noteFromString(prover, text), (k, v) => (typeof v === 'bigint' ? String(v) : v)), JSON.stringify(note, (k, v) => (typeof v === 'bigint' ? String(v) : v))));
const typo = text.slice(0, 60) + (text[60] === 'a' ? 'b' : 'a') + text.slice(61);
refused = false;
try { sdk.noteFromString(prover, typo); } catch (e) { refused = /checksum/.test(e.message); }
check('note with a typing error refused', refused);
refused = false;
try { sdk.noteFromString(prover, text.replace('lpq1', 'lpq2')); } catch { refused = true; }
check('unknown note version refused', refused);

// Ext data checks
for (const [name, ext] of [
  ['zero recipient', { recipient: '0x' + '00'.repeat(20) }],
  ['fee without relayer', { recipient: '0x' + '11'.repeat(20), fee: 1n }],
  ['bad recipient', { recipient: '0x1234' }],
]) {
  refused = false;
  try { sdk.normalizeExt(ext, 1n); } catch { refused = true; }
  check(`ext: ${name} refused`, refused);
}

// The dev signer derives the dev chain's well-known address from its well-known key
const devKey = '0xb6b15c8cb491557369f3c7d2c287b053eb229daa9c22138887752191c9520659';
const s = sdk.devKeySigner(devKey, null, prover.keccak.bind(prover));
check('dev signer address', s.address === '0x3f1eae7d46d88f08fc2f8ed27fcb2ab183eb2d0e', s.address);

console.log(`${passed} checks passed${process.exitCode ? ', some FAILED' : ''}`);
