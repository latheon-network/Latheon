'use strict';
// Review of 20 December 2026, finding 1: the V8 nullifier Poseidon(TAG_NULL, spendKey, ctx) does not depend on viewKey.
// Checks the current circuits (withdraw_v6, disclose_link) show the problem, and the V8.1 drafts (withdraw_v7,
// disclose_link_v2, nullifier Poseidon(TAG_NULL, spendKey, viewKey, ctx)) close it. THROWAWAY keys from
// circuits/ptau/pot14_final.ptau, deleted at the end. Internal tests, not an audit.
//
//   cd test/circuits-v8 && npm install && CIRCOM=/path/to/circom-2.2.3 node review-2026-12-20.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const snarkjs = require('snarkjs');
const { poseidon2, poseidon3, poseidon4 } = require('poseidon-lite');
const { keccak256, toUtf8Bytes, AbiCoder, getAddress, randomBytes, hexlify } = require('ethers');

const ROOT = path.resolve(__dirname, '..', '..');
const P = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const LEVELS = 20;
const PTAU = path.join(ROOT, 'circuits', 'ptau', 'pot14_final.ptau');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'latheon-review-1220-'));
let failures = 0, passes = 0;
const check = (name, ok, detail) => { if (ok) { passes++; console.log('  ok   ' + name); } else { failures++; console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); } };
async function quiet(fn) { const e = console.error, l = console.log; console.error = () => {}; console.log = () => {}; try { return await fn(); } finally { console.error = e; console.log = l; } }

const tagOf = (s) => BigInt(keccak256(toUtf8Bytes(s))) % P;
const TAG = { COMMIT: tagOf('latheon.v8.commit'), NULL: tagOf('latheon.v8.null'), DISC: tagOf('latheon.v8.disc') };
const commitmentOf = (s, v) => poseidon3([TAG.COMMIT, s, v]);
const nullV8 = (s, ctx) => poseidon3([TAG.NULL, s, ctx]);
const nullV81 = (s, v, ctx) => poseidon4([TAG.NULL, s, v, ctx]);
const discTagOf = (v, nonce) => poseidon3([TAG.DISC, v, nonce]);
const abi = AbiCoder.defaultAbiCoder();
const ctxOf = (chainId, pool) => BigInt(keccak256(abi.encode(['string', 'uint256', 'address'], ['latheon.v8.ctx', chainId, pool]))) % P;
const extOf = (e) => BigInt(keccak256(abi.encode(['address', 'address', 'uint256', 'bytes32', 'uint256'], [e.recipient, e.relayer, e.fee, e.reference, e.destChainId]))) % P;
const rnd = () => BigInt(hexlify(randomBytes(32))) % P;

const Z = (() => { const z = [0n]; for (let i = 0; i < LEVELS; i++) z.push(poseidon2([z[i], z[i]])); return z; })();
function treeWith(leaves) {
  let layer = new Map(leaves.map((l, i) => [i, l])); const layers = [layer];
  for (let lv = 0; lv < LEVELS; lv++) {
    const next = new Map();
    for (const idx of layer.keys()) { const p = idx >> 1; if (next.has(p)) continue; next.set(p, poseidon2([layer.has(2 * p) ? layer.get(2 * p) : Z[lv], layer.has(2 * p + 1) ? layer.get(2 * p + 1) : Z[lv]])); }
    layers.push(next); layer = next;
  }
  const pathOf = (index) => { const pe = [], pi = []; let idx = index; for (let lv = 0; lv < LEVELS; lv++) { pe.push(layers[lv].has(idx ^ 1) ? layers[lv].get(idx ^ 1) : Z[lv]); pi.push(BigInt(idx & 1)); idx >>= 1; } return { pathElements: pe, pathIndices: pi }; };
  return { root: layer.get(0), pathOf };
}

function build(file) {
  const lib = path.join(OUT, 'lib'); fs.mkdirSync(lib, { recursive: true });
  if (!fs.existsSync(path.join(lib, 'circomlib'))) fs.symlinkSync(path.join(__dirname, 'node_modules', 'circomlib', 'circuits'), path.join(lib, 'circomlib'));
  const out = execFileSync(process.env.CIRCOM, [path.join(ROOT, 'circuits', file + '.circom'), '--r1cs', '--wasm', '-l', lib, '-l', path.join(ROOT, 'circuits'), '-o', OUT], { encoding: 'utf8' });
  const n = (re) => Number((out.match(re) || [])[1]);
  return { name: file, r1cs: path.join(OUT, file + '.r1cs'), wasm: path.join(OUT, file + '_js', file + '.wasm'), nonLinear: n(/non-linear constraints: (\d+)/), linear: n(/^linear constraints: (\d+)/m), nPublic: n(/public inputs: (\d+)/) };
}
async function keys(c) { c.zkey = path.join(OUT, c.name + '.zkey'); await quiet(() => snarkjs.zKey.newZKey(c.r1cs, PTAU, c.zkey)); c.vkey = await snarkjs.zKey.exportVerificationKey(c.zkey); return c; }
const prove = (c, input) => quiet(() => snarkjs.groth16.fullProve(input, c.wasm, c.zkey));
const verify = (c, pub, proof) => quiet(() => snarkjs.groth16.verify(c.vkey, pub.map(String), proof));
async function witnessFails(c, input) { try { await quiet(() => snarkjs.wtns.calculate(input, c.wasm, { type: 'mem' })); return false; } catch (e) { return true; } }
const S = (o) => JSON.parse(JSON.stringify(o, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));

(async () => {
  if (!process.env.CIRCOM || !fs.existsSync(process.env.CIRCOM)) { console.error('Set CIRCOM to the circom 2.2.3 binary.'); process.exit(2); }
  console.log('[build] withdraw_v6, disclose_link (current) and withdraw_v7, disclose_link_v2 (V8.1 drafts), throwaway keys');
  const W6 = await keys(build('withdraw_v6')), L1 = await keys(build('disclose_link'));
  const W7 = await keys(build('withdraw_v7')), L2 = await keys(build('disclose_link_v2'));
  for (const c of [W6, W7, L1, L2]) console.log(`  ${c.name}: ${c.nonLinear + c.linear} constraints, ${c.nPublic} public inputs`);
  check('withdraw_v7 keeps the 4 public inputs of withdraw_v6 (the V8.1 pool contract needs no change)', W7.nPublic === 4 && W7.vkey.nPublic === 4);
  check('disclose_link_v2 keeps the 5 public inputs of disclose_link', L2.nPublic === 5 && L2.vkey.nPublic === 5);
  check('withdraw_v7 fits the 2^14 ptau', W7.nonLinear + W7.linear < 16384);

  const chainId = 60531373273n, pool = getAddress('0x' + '33'.repeat(20)), ctx = ctxOf(chainId, pool);
  // two notes with one spendKey and two viewKeys, both deposited in one pool
  const sk = rnd(), vkA = rnd(), vkB = rnd();
  const cA = commitmentOf(sk, vkA), cB = commitmentOf(sk, vkB);
  const leaves = [rnd(), cA, rnd(), cB]; const t = treeWith(leaves);
  const ext = { recipient: getAddress('0x' + '44'.repeat(20)), relayer: getAddress('0x' + '00'.repeat(20)), fee: 0n, reference: hexlify(randomBytes(32)), destChainId: chainId };
  const wIn = (vk, idx, nh) => S({ root: t.root, nullifierHash: nh, ctx, extDataHash: extOf(ext), spendKey: sk, viewKey: vk, ...t.pathOf(idx) });

  console.log('\n[current] withdraw_v6 and disclose_link');
  const a6 = await prove(W6, wIn(vkA, 1, nullV8(sk, ctx))), b6 = await prove(W6, wIn(vkB, 3, nullV8(sk, ctx)));
  check('withdraw_v6: two different commitments with one spendKey give the SAME nullifier (finding 1)', cA !== cB && a6.publicSignals[1] === b6.publicSignals[1]);
  const nonce = rnd();
  const lIn = (c, nh, vk, circuitCtx) => S({ commitment: c, nullifierHash: nh, ctx: circuitCtx, auditorNonce: nonce, disclosureTag: discTagOf(vk, nonce), spendKey: sk, viewKey: vk });
  const forged = await prove(L1, lIn(cB, nullV8(sk, ctx), vkB, ctx));
  check('disclose_link: a valid proof links deposit B to the nullifier that note A used (a receipt for the wrong deposit)', await verify(L1, forged.publicSignals, forged.proof) && forged.publicSignals[1] === a6.publicSignals[1].toString());

  console.log('\n[V8.1 draft] withdraw_v7 and disclose_link_v2, nullifier Poseidon(TAG_NULL, spendKey, viewKey, ctx)');
  const a7 = await prove(W7, wIn(vkA, 1, nullV81(sk, vkA, ctx))), b7 = await prove(W7, wIn(vkB, 3, nullV81(sk, vkB, ctx)));
  check('withdraw_v7: an honest proof verifies and its nullifier equals the reference formula', await verify(W7, a7.publicSignals, a7.proof) && BigInt(a7.publicSignals[1]) === nullV81(sk, vkA, ctx));
  check('withdraw_v7: the two notes with one spendKey now have different nullifiers, and both can be withdrawn', await verify(W7, b7.publicSignals, b7.proof) && a7.publicSignals[1] !== b7.publicSignals[1]);
  check('withdraw_v7: the V8 nullifier (without viewKey) is refused', await witnessFails(W7, wIn(vkA, 1, nullV8(sk, ctx))));
  check('withdraw_v7: note A\'s nullifier with note B\'s path and viewKey is refused', await witnessFails(W7, wIn(vkB, 3, nullV81(sk, vkA, ctx))));
  check('withdraw_v7: another pool gives another nullifier (ctx still in it)', nullV81(sk, vkA, ctxOf(chainId, getAddress('0x' + '55'.repeat(20)))) !== nullV81(sk, vkA, ctx));
  check('disclose_link_v2: deposit B can no longer be linked to note A\'s nullifier', await witnessFails(L2, lIn(cB, nullV81(sk, vkA, ctx), vkB, ctx)));
  const ok2 = await prove(L2, lIn(cB, nullV81(sk, vkB, ctx), vkB, ctx));
  check('disclose_link_v2: the honest link of deposit B to its own nullifier verifies', await verify(L2, ok2.publicSignals, ok2.proof) && BigInt(ok2.publicSignals[1]) === BigInt(b7.publicSignals[1]));
  const bad = ok2.publicSignals.slice(); bad[1] = a7.publicSignals[1];
  check('disclose_link_v2: the same proof with note A\'s nullifier put in is rejected', !(await verify(L2, bad, ok2.proof)));

  fs.rmSync(OUT, { recursive: true, force: true });
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); try { fs.rmSync(OUT, { recursive: true, force: true }); } catch (_) {} process.exit(1); });
