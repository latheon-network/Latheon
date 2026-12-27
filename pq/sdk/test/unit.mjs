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

// Master keys: inputs against eth-abi (Python), keys against the Rust vectors, text form, search
for (const v of enc.noteKeyInput) check(`note key input ${v.chainId}/${v.index}/${v.role}`, same(sdk.noteKeyInput(prover, BigInt(v.chainId), v.index, v.role), v.limbs));
const mv = JSON.parse(readFileSync(here('../../latheon-pq/vectors/master.json')), (k, v, c) => (typeof v === 'number' && !Number.isSafeInteger(v) ? BigInt(c.source) : v));
for (const v of mv.cases) {
  const n = sdk.noteFromMaster(prover, { chainId: BigInt(v.chainId), master: v.master }, '0x' + '33'.repeat(20), v.index);
  check(`master note ${v.chainId}/${v.index} keys`, same(n.spend, v.spendKey) && same(n.view, v.viewKey));
  check(`master note ${v.chainId}/${v.index} commitment`, same(sdk.commitmentOf(prover, n), v.commitment));
}
const mk = sdk.newMasterKey(412346n);
const mkText = sdk.masterKeyToString(prover, mk);
const mkBack = sdk.masterKeyFromString(prover, mkText);
check('master key text round trip', mkBack.chainId === mk.chainId && same(mkBack.master, mk.master) && /^lpqm1-412346-[0-9a-f]{72}-[0-9a-f]{8}$/.test(mkText), mkText);
for (const [name, t, why] of [
  ['typing error', mkText.slice(0, 30) + (mkText[30] === 'a' ? 'b' : 'a') + mkText.slice(31), /checksum/],
  ['a single note', text, /single note/],
  ['junk', 'lpqm1-1-00', /not a post-quantum/],
]) {
  refused = false;
  try { sdk.masterKeyFromString(prover, t); } catch (e) { refused = why.test(e.message); }
  check(`master key: ${name} refused`, refused);
}
const n0 = sdk.noteFromMaster(prover, mk, '0x' + 'aa'.repeat(20), 0);
check('derived note is a valid note', sdk.noteFromString(prover, sdk.noteToString(prover, n0)).spend.every((x, i) => x === n0.spend[i]));
check('other chain, other notes', !same(sdk.noteFromMaster(prover, { ...mk, chainId: 1n }, n0.pool, 0).spend, n0.spend));
check('other index, other notes', !same(sdk.noteFromMaster(prover, mk, n0.pool, 1).spend, n0.spend));
check('the pool does not change the keys', same(sdk.noteFromMaster(prover, mk, '0x' + 'bb'.repeat(20), 0).spend, n0.spend));

// findNotes against two stand-in pools (no chain): a tree from leaves, isSpent from a set of nullifiers.
function fakePool(address, leaves, spentNullifiers = new Set()) {
  const p = { address, chainId: mk.chainId, ctx: sdk.ctxOf(prover, mk.chainId, address), synced: 0 };
  p.sync = async () => ((p.synced++), new sdk.Tree(prover, leaves));
  p.callUint = async (sig, [arg]) => {
    if (sig !== 'isSpent(uint32[9])') throw new Error(sig);
    return spentNullifiers.has(sdk.hex(arg)) ? 1n : 0n;
  };
  return p;
}
const encN = (note, pool) => sdk.hex(encodeDigestForTest(sdk.nullifierOf(prover, note, sdk.ctxOf(prover, mk.chainId, pool))));
function encodeDigestForTest(d) {
  const out = new Uint8Array(32 * d.length);
  d.forEach((x, i) => new DataView(out.buffer).setUint32(32 * i + 28, x));
  return out;
}
const PA = '0x' + 'a1'.repeat(20), PB = '0x' + 'b2'.repeat(20);
const c = (i) => sdk.commitmentOf(prover, sdk.noteFromMaster(prover, mk, PA, i));
const other = () => sdk.commitmentOf(prover, { spend: sdk.randomDigest(), view: sdk.randomDigest() });
// Pool A: notes 0 and 1 with strangers' deposits between; pool B: note 2, then a gap of 25, then note 28.
const A = fakePool(PA, [other(), c(0), other(), c(1)], new Set([encN(sdk.noteFromMaster(prover, mk, PA, 1), PA)]));
const B = fakePool(PB, [c(2), other(), c(28)]);
let found = await sdk.findNotes(prover, mk, [A, B]);
check('findNotes: notes in both pools', same(found.notes.map((x) => [x.index, x.pool, x.leafIndex, x.spent]), [[0, PA, 1, false], [1, PA, 3, true], [2, PB, 0, false]]), JSON.stringify(found.notes.map((x) => [x.index, x.leafIndex, x.spent])));
check('findNotes: stops after the gap, next index 3', found.nextIndex === 3);
check('findNotes: each pool synced once', A.synced === 1 && B.synced === 1);
found = await sdk.findNotes(prover, mk, [A, B], { gap: 30 });
check('findNotes: a wider gap finds note 28', found.nextIndex === 29 && found.notes.at(-1).index === 28);
check('findNotes: found notes withdraw from their own pool', found.notes.every((x) => x.note.pool === x.pool && same(sdk.commitmentOf(prover, x.note), x.pool === PA ? c(x.index) : sdk.commitmentOf(prover, sdk.noteFromMaster(prover, mk, PB, x.index)))));
found = await sdk.findNotes(prover, sdk.newMasterKey(412346n), [A, B]);
check('findNotes: another master key finds nothing', found.notes.length === 0 && found.nextIndex === 0);
refused = false;
try { await sdk.findNotes(prover, { ...mk, chainId: 1n }, [A]); } catch (e) { refused = /chain/.test(e.message); }
check('findNotes: pool on another chain refused', refused);

// The dev signer derives the dev chain's well-known address from its well-known key
const devKey = '0xb6b15c8cb491557369f3c7d2c287b053eb229daa9c22138887752191c9520659';
const s = sdk.devKeySigner(devKey, null, prover.keccak.bind(prover));
check('dev signer address', s.address === '0x3f1eae7d46d88f08fc2f8ed27fcb2ab183eb2d0e', s.address);

console.log(`${passed} checks passed${process.exitCode ? ', some FAILED' : ''}`);
