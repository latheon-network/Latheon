// V9 stage 1 end to end on a LOCAL Nitro dev chain (nitro-node v3.13.0 --dev): the hybrid pool and its registry
// (pq/pool/src/hybrid.rs, hybrid_registry.rs) with REAL proofs of both kinds. The classic part of every note is a
// V8 note (sdk/: withdraw_v6, committed development keys, WithdrawVerifierV6), the post-quantum part a pq/sdk note
// (Plonky3, statement 1, the stage 2 Stylus verifier). Checks roots, ctx and extDataHash against both SDKs, the
// refusals of mode BOTH, the mode changes through the registry's timelock (PQ, CLASSIC, back to BOTH), the
// guardian's deposit pause, and records gas (total and execution) per step.
//
// Local measurement only: nothing here touches the test chain, its server or a live contract.
//
// The timelock is 7 days and a registry refuses a shorter one, so the mode changes need the chain's clock to move.
// A Nitro --dev sequencer stamps blocks with the machine's clock (never going back), so with WARP=1 this script
// sets the machine's clock forward (`date -s`, needs root), mines one block, and sets it back at once. Only for a
// throw-away machine or container: it changes the system clock for a moment. Without WARP=1 the mode changes are
// skipped and reported as not run.
//
//   (cd pq/pool && tools/build.sh)
//   (cd pq/latheon-pq && RUSTFLAGS="-C target-feature=+simd128" cargo build --release --lib --target wasm32-unknown-unknown)
//   (cd test/native-v8 && npm ci)        # ethers, snarkjs, poseidon-lite, solc 0.8.39 for the classic part
//   docker run -d --name nitro-dev --network host mirror.gcr.io/offchainlabs/nitro-node:v3.13.0-b72783f \
//     --dev --http.addr 0.0.0.0 --http.port 8547 --http.api=net,web3,eth,debug,arb --http.vhosts='*'
//   NODE_PATH=test/native-v8/node_modules WARP=1 node pq/sdk/test/e2e-hybrid.mjs [results.jsonl]
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import * as pq from '../src/index.js';

const require = createRequire(import.meta.url);
const { ethers } = require('ethers');
const solc = require('solc');
const snarkjs = require('snarkjs');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
const v8 = require(path.join(ROOT, 'sdk', 'src', 'poseidon.js'));
const v8tree = require(path.join(ROOT, 'sdk', 'src', 'merkleTree.js'));
const v8prove = require(path.join(ROOT, 'sdk', 'src', 'prove.js'));

const RPC = process.env.RPC || 'http://127.0.0.1:8547';
const DEV_KEY = '0xb6b15c8cb491557369f3c7d2c287b053eb229daa9c22138887752191c9520659'; // the --dev chain's public key
const OUT = process.argv[2];
const BUILD = path.join(ROOT, 'pq', 'pool', 'build');
const DENOM = 10n ** 16n;
const WEEK = 7 * 24 * 3600;
const MODE = { BOTH: 1, PQ: 2, CLASSIC: 3 };
const KIND_MODE = 3;
const ZERO = ethers.ZeroAddress;
const ARBWASM = '0x0000000000000000000000000000000000000071';
const TX_GAS_LIMIT = 32_000_000n; // Arbitrum's limit on a transaction's execution gas

const rpc = pq.httpProvider(RPC);
const provider = new ethers.JsonRpcProvider(RPC, undefined, { staticNetwork: true, batchMaxCount: 1 });
const wallet = new ethers.Wallet(DEV_KEY, provider);
const ME = wallet.address;
const CHAIN = BigInt(await rpc.request({ method: 'eth_chainId', params: [] }));
const prover = await pq.loadProver(readFileSync(path.join(ROOT, 'pq', 'latheon-pq', 'target', 'wasm32-unknown-unknown', 'release', 'latheon_pq.wasm')));
const circuit = await v8prove.loadCircuit('withdraw_v6'); // checks the committed files' SHA-256
const abi = ethers.AbiCoder.defaultAbiCoder();
const sel = (s) => ethers.id(s).slice(0, 10);
const word = (x) => abi.encode(['uint256'], [x]).slice(2);
const rows = [];
let failed = 0;

function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
  rows.push({ check: name, ok: !!ok, ...(detail && !ok ? { detail } : {}) });
  if (!ok) failed++;
}

// ---------------------------------------------------------------- chain helpers

async function send(to, data, value = 0n, step, extra = {}) {
  const q = { from: ME, data, value: ethers.toQuantity(value) };
  if (to) q.to = to;
  const est = BigInt(await rpc.request({ method: 'eth_estimateGas', params: [q] }));
  const nonce = Number(await rpc.request({ method: 'eth_getTransactionCount', params: [ME, 'pending'] }));
  const tx = await wallet.sendTransaction({ to: to ?? undefined, data, value, gasLimit: (est * 13n) / 10n, nonce });
  const r = await pq.waitForReceipt(rpc, tx.hash);
  const used = BigInt(r.gasUsed), l1 = BigInt(r.gasUsedForL1 ?? 0);
  const row = { step, gasUsed: Number(used), gasUsedForL1: Number(l1), l2: Number(used - l1), status: r.status, ...extra };
  if (step) {
    rows.push(row);
    console.log(JSON.stringify(row));
  }
  if (r.status !== '0x1') throw new Error(`${step ?? 'tx'} failed: ${tx.hash}`);
  return { r, row };
}

async function call(to, data, from = ME) {
  return rpc.request({ method: 'eth_call', params: [{ from, to, data }, 'latest'] });
}

/** eth_call that must revert with `reason` in its message. */
async function refused(name, to, data, reason, { value = 0n, from = ME } = {}) {
  try {
    await rpc.request({ method: 'eth_call', params: [{ from, to, data, value: ethers.toQuantity(value) }, 'latest'] });
    check(name, false, 'accepted');
  } catch (e) {
    const why = e.reason ?? e.message;
    check(name, why.includes(reason), why);
  }
}

const uintAt = (hex, i = 0) => BigInt('0x' + hex.slice(2 + 64 * i, 66 + 64 * i));
const digestAt = (hex, i = 0) => Array.from({ length: pq.D }, (_, k) => Number(uintAt(hex, i + k)));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const balance = async (a) => BigInt(await rpc.request({ method: 'eth_getBalance', params: [a, 'latest'] }));
const randomAddress = () => ethers.Wallet.createRandom().address;
const chainTime = async () => Number((await provider.send('eth_getBlockByNumber', ['latest', false])).timestamp);

function push(v) {
  let h = BigInt(v).toString(16);
  if (h.length % 2) h = '0' + h;
  if (h === '00' || h === '') h = '00';
  return (0x5f + h.length / 2).toString(16) + h;
}

/** A Stylus deployment whose init code first writes `slots` into storage (as pq/pool/tools/chain.py). */
async function deployStylus(name, slots, label) {
  const br = readFileSync(path.join(BUILD, name + '.wasm.br'));
  const code = 'eff00000' + br.toString('hex');
  const n = code.length / 2;
  const pre = Object.entries(slots).map(([k, v]) => push(v) + push(k) + '55').join('');
  const off = pre.length / 2 + 14;
  const tail = '62' + n.toString(16).padStart(6, '0') + '80' + '61' + off.toString(16).padStart(4, '0') + '6000' + '39' + '6000' + 'f3';
  const { r } = await send(null, '0x' + pre + tail + code, 0n, `deploy ${label}`, { codeBytes: n });
  const addr = ethers.getAddress(r.contractAddress);
  try {
    await send(ARBWASM, sel('activateProgram(address)') + word(addr), 10n ** 18n, `activate ${label}`);
  } catch (e) {
    if (!String(e.message).includes('ProgramUpToDate')) throw e;
    rows.push({ step: `activate ${label}`, note: 'code already activated on this chain (an earlier run): no gas' });
  }
  return addr;
}

/**
 * Moves the chain's clock forward by `seconds` (WARP=1 only): sets the machine's clock, mines one block, and sets
 * the clock back. The sequencer never stamps a block earlier than the last one, so later blocks keep the new time.
 */
async function advance(seconds) {
  const target = (await chainTime()) + seconds + 5;
  const wall0 = Date.now() / 1000, t0 = performance.now();
  execFileSync('date', ['-s', '@' + target], { stdio: 'ignore' });
  try {
    await send(ME, '0x', 1n);
  } finally {
    execFileSync('date', ['-s', '@' + Math.round(wall0 + (performance.now() - t0) / 1000)], { stdio: 'ignore' });
  }
  return chainTime();
}

// ---------------------------------------------------------------- notes and trees (both SDKs)

const cZeros = v8.computeZeroCascade(20);
const cLeaves = [];
const pqTree = new pq.Tree(prover);
const notes = [];

function newNote() {
  const sk = v8.randomFieldElement(), vk = v8.randomFieldElement();
  const p = { spend: pq.randomDigest(), view: pq.randomDigest() };
  return { classic: { sk, vk, commitment: v8.computeCommitmentV8(sk, vk) }, pq: { ...p, commitment: pq.commitmentOf(prover, p) } };
}
const classicRootOf = () => v8tree.buildTreeLevels(cLeaves, cZeros)[20][0] ?? cZeros[20];

// ---------------------------------------------------------------- deploy

console.log(`Local Nitro dev chain ${RPC}, chain id ${CHAIN}, deployer ${ME}`);
const pqVerifier = await deployStylus('verifier', {}, 'post-quantum verifier (stage 2)');
const out = JSON.parse(solc.compile(JSON.stringify({
  language: 'Solidity',
  sources: { 'WithdrawVerifierV6.sol': { content: readFileSync(path.join(ROOT, 'contracts', 'WithdrawVerifierV6.sol'), 'utf8') } },
  settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } },
})));
if ((out.errors || []).some((e) => e.severity === 'error')) throw new Error('WithdrawVerifierV6 does not compile');
const g16 = out.contracts['WithdrawVerifierV6.sol'].WithdrawVerifierV6;
const { r: g16r } = await send(null, '0x' + g16.evm.bytecode.object, 0n, 'deploy WithdrawVerifierV6 (Groth16, development keys)');
const classicVerifier = ethers.getAddress(g16r.contractAddress);
const registry = await deployStylus('hybrid-registry', { 0: BigInt(pqVerifier), 1: BigInt(classicVerifier), 2: MODE.BOTH, 3: BigInt(ME), 4: WEEK }, 'hybrid registry');
const pool = await deployStylus('hybrid', { 0: DENOM, 1: BigInt(registry), 2: BigInt(ME), 3: CHAIN }, 'hybrid pool');
console.log({ pqVerifier, classicVerifier, registry, pool });

const v = await call(registry, sel('verifiers()'));
check('registry: verifiers() = (PQ verifier, Groth16 verifier, mode BOTH)', uintAt(v, 0) === BigInt(pqVerifier) && uintAt(v, 1) === BigInt(classicVerifier) && uintAt(v, 2) === 1n);
check('registry: delay() = 604800', uintAt(await call(registry, sel('delay()'))) === BigInt(WEEK));
check('pool: denomination, registry, guardian, deployChainId',
  uintAt(await call(pool, sel('denomination()'))) === DENOM && uintAt(await call(pool, sel('registry()'))) === BigInt(registry) &&
  uintAt(await call(pool, sel('guardian()'))) === BigInt(ME) && uintAt(await call(pool, sel('deployChainId()'))) === CHAIN);
check('pool: mode() = BOTH', uintAt(await call(pool, sel('mode()'))) === 1n);

// ---------------------------------------------------------------- ctx and extDataHash

const cCtx = uintAt(await call(pool, sel('classicCtx()')));
check('classicCtx() = keccak256(abi.encode("latheon.v8.ctx", chainId, pool)) mod p (V8 SDK poolContext)', cCtx === v8.poolContext(CHAIN, pool), String(cCtx));
const pCtx = digestAt(await call(pool, sel('ctx()')));
check('ctx() = pq/sdk ctxOf (latheon.pq.ctx)', same(pCtx, pq.ctxOf(prover, CHAIN, pool)));
for (const [i, ext] of [
  { recipient: randomAddress(), relayer: ZERO, fee: 0n, paymentRef: ethers.ZeroHash, destChainId: CHAIN },
  { recipient: randomAddress(), relayer: randomAddress(), fee: DENOM / 10n, paymentRef: ethers.hexlify(ethers.randomBytes(32)), destChainId: CHAIN },
].entries()) {
  const enc = abi.encode(['address', 'address', 'uint256', 'bytes32', 'uint256'], [ext.recipient, ext.relayer, ext.fee, ext.paymentRef, ext.destChainId]).slice(2);
  const c = uintAt(await call(pool, sel('classicExtDataHash((address,address,uint256,bytes32,uint256))') + enc));
  check(`classicExtDataHash(ext ${i}) = V8 SDK computeExtDataHash (keccak mod p)`, c === v8.computeExtDataHash(ext));
  const p = digestAt(await call(pool, sel('extDataHash((address,address,uint256,bytes32,uint256))') + enc));
  check(`extDataHash(ext ${i}) = pq/sdk extDataHashOf (limbs)`, same(p, pq.extDataHashOf(prover, ext)));
}

// ---------------------------------------------------------------- deposits

check('empty pool: classicRoot() = zeros[20] of the V8 SDK', uintAt(await call(pool, sel('classicRoot()'))) === cZeros[20]);
check('empty pool: currentRoot() = empty pq/sdk tree', same(digestAt(await call(pool, sel('currentRoot()'))), pqTree.root()));

const depositData = (n) => sel('deposit(uint256,uint32[9])') + word(n.classic.commitment) + n.pq.commitment.map(word).join('');
async function deposit(label) {
  const n = newNote();
  const { r } = await send(pool, depositData(n), DENOM, `deposit ${label}`, { leafIndex: notes.length });
  n.index = notes.length;
  notes.push(n);
  cLeaves.push(n.classic.commitment);
  pqTree.insert(n.pq.commitment);
  const cr = uintAt(await call(pool, sel('classicRoot()')));
  const pr = digestAt(await call(pool, sel('currentRoot()')));
  check(`after deposit ${label}: classicRoot() = V8 SDK tree, currentRoot() = pq/sdk tree`, cr === classicRootOf() && same(pr, pqTree.root()),
    cr === classicRootOf() ? '' : `classic ${cr} vs ${classicRootOf()}`);
  return { n, r };
}
const N0 = 10;
for (let i = 0; i < N0; i++) await deposit(String(i));
check('pool holds 10 deposits', (await balance(pool)) === DENOM * BigInt(N0) && uintAt(await call(pool, sel('nextIndex()'))) === BigInt(N0));
await refused('deposit: classic commitment already in the pool', pool,
  sel('deposit(uint256,uint32[9])') + word(notes[0].classic.commitment) + pq.randomDigest().map(word).join(''), 'Classic commitment already in this pool', { value: DENOM });
await refused('deposit: post-quantum commitment already in the pool', pool,
  sel('deposit(uint256,uint32[9])') + word(v8.randomFieldElement()) + notes[0].pq.commitment.map(word).join(''), 'Commitment already in this pool', { value: DENOM });
await refused('deposit: wrong amount', pool, depositData(newNote()), 'Wrong amount', { value: DENOM - 1n });

// ---------------------------------------------------------------- proofs

const extFor = (recipient, o = {}) => ({ recipient, relayer: ZERO, fee: 0n, paymentRef: ethers.hexlify(ethers.randomBytes(32)), destChainId: CHAIN, ...o });
const timings = { groth16: [], stark: [] };

async function classicProof(n, ext) {
  const levels = v8tree.buildTreeLevels(cLeaves, cZeros);
  const mp = v8tree.getMerklePath(levels, n.index, cZeros);
  const input = v8prove.buildWithdrawInputV8({ spendKey: n.classic.sk, viewKey: n.classic.vk, pathElements: mp.pathElements, pathIndices: mp.pathIndices,
    root: mp.root, ctx: cCtx, recipient: ext.recipient, relayer: ext.relayer, fee: ext.fee, paymentRef: ext.paymentRef, destChainId: ext.destChainId });
  const t = performance.now();
  const r = await v8prove.proveWithdraw(input, circuit); // exportSolidityCallData: pB already in the verifier's order
  timings.groth16.push(Math.round(performance.now() - t));
  const pub = r.pubSignals.map(BigInt);
  return { root: pub[0], nullifier: pub[1], pub, words: [...r.pA, ...r.pB[0], ...r.pB[1], ...r.pC].map(BigInt), raw: r.proof };
}

function pqProof(n, ext) {
  const ext9 = pq.extDataHashOf(prover, ext);
  const words = [...n.pq.spend, ...n.pq.view, ...pqTree.path(n.index).flat(), n.index, ...pCtx, ...ext9];
  const r = prover.prove(pq.STATEMENT.WITHDRAW, words);
  timings.stark.push(Math.round(r.ms));
  const [root, nul, ctx, eh] = r.public;
  if (!same(root, pqTree.root()) || !same(ctx, pCtx) || !same(eh, ext9) || !same(nul, pq.nullifierOf(prover, n.pq, pCtx))) throw new Error('prover public values');
  return { root, nullifier: nul, proof: r.proof };
}

const ZERO_DIGEST = Array(pq.D).fill(0);
function withdrawData(c, p, ext) {
  const args = abi.encode(
    ['uint256', 'uint256', 'uint32[9]', 'uint32[9]', 'tuple(address,address,uint256,bytes32,uint256)', 'uint256[8]', 'bytes'],
    [c ? c.root : 0n, c ? c.nullifier : 0n, p ? p.root : ZERO_DIGEST, p ? p.nullifier : ZERO_DIGEST,
      [ext.recipient, ext.relayer, ext.fee, ext.paymentRef, ext.destChainId], c ? c.words : Array(8).fill(0n), p ? p.proof : '0x'],
  );
  return sel('withdraw(uint256,uint256,uint32[9],uint32[9],(address,address,uint256,bytes32,uint256),uint256[8],bytes)') + args.slice(2);
}

async function withdraw(label, mode, data, ext) {
  const before = [await balance(ext.recipient), ext.relayer === ZERO ? 0n : await balance(ext.relayer)];
  const { row } = await send(pool, data, 0n, `withdraw ${label}`, { mode, calldataBytes: (data.length - 2) / 2 });
  const ok = (await balance(ext.recipient)) - before[0] === DENOM - ext.fee && (ext.relayer === ZERO || (await balance(ext.relayer)) - before[1] === ext.fee);
  check(`withdraw ${label}: recipient got denomination - fee${ext.fee ? ', relayer got the fee' : ''}`, ok);
  check(`withdraw ${label}: execution gas below 32M`, BigInt(row.l2) < TX_GAS_LIMIT, String(row.l2));
  return row;
}

// pB order: the verifier takes snarkjs's exportSolidityCallData order; the raw pi_b order is refused.
{
  const n = notes[9], ext = extFor(randomAddress());
  const c = await classicProof(n, ext);
  check('Groth16 public signals = [classicRoot(), nullifierHash, classicCtx(), classicExtDataHash(ext)]',
    c.pub[0] === uintAt(await call(pool, sel('classicRoot()'))) && c.pub[1] === v8.computeNullifierHashV8(n.classic.sk, cCtx) && c.pub[2] === cCtx && c.pub[3] === v8.computeExtDataHash(ext));
  const vsel = sel('verifyProof(uint256[2],uint256[2][2],uint256[2],uint256[4])');
  const vcall = (w) => vsel + [...w, ...c.pub].map(word).join('');
  check('WithdrawVerifierV6 accepts the exportSolidityCallData order of pB', uintAt(await call(classicVerifier, vcall(c.words))) === 1n);
  const pi = c.raw;
  const rawOrder = [pi.pi_a[0], pi.pi_a[1], pi.pi_b[0][0], pi.pi_b[0][1], pi.pi_b[1][0], pi.pi_b[1][1], pi.pi_c[0], pi.pi_c[1]].map(BigInt);
  check('WithdrawVerifierV6 refuses pB in snarkjs\'s raw order (coordinates not swapped)', uintAt(await call(classicVerifier, vcall(rawOrder))) === 0n);
  const p = pqProof(n, ext);
  await refused('pool refuses pB in raw order ("Invalid classic proof")', pool, withdrawData({ ...c, words: rawOrder }, p, ext), 'Invalid classic proof');
  check('a correct BOTH withdrawal of the same note passes eth_call', (await call(pool, withdrawData(c, p, ext))) === '0x');
}

// ---------------------------------------------------------------- mode BOTH

console.log('\nmode BOTH');
const gasRows = { BOTH: [], PQ: [], CLASSIC: [] };
{
  const ext = extFor(randomAddress());
  const c = await classicProof(notes[0], ext), p = pqProof(notes[0], ext);
  const data = withdrawData(c, p, ext);
  gasRows.BOTH.push(await withdraw('BOTH 1 (no relayer)', 'BOTH', data, ext));
  check('BOTH: both nullifiers spent', uintAt(await call(pool, sel('isClassicSpent(uint256)') + word(c.nullifier))) === 1n &&
    uintAt(await call(pool, sel('isSpent(uint32[9])') + p.nullifier.map(word).join(''))) === 1n);
  await refused('BOTH: the same withdrawal again', pool, data, 'Note already spent (classic part)');
}
{
  // Proofs for another recipient, the call naming the real one.
  const ext = extFor(randomAddress()), other = { ...ext, recipient: randomAddress() };
  await refused('BOTH: Groth16 proof made for another recipient', pool, withdrawData(await classicProof(notes[1], other), pqProof(notes[1], ext), ext), 'Invalid classic proof');
  await refused('BOTH: STARK proof made for another recipient', pool, withdrawData(await classicProof(notes[1], ext), pqProof(notes[1], other), ext), 'Invalid proof');
  await refused('BOTH: classic part missing', pool, withdrawData(null, pqProof(notes[1], ext), ext), 'Unknown classic root');
}
{
  const relayer = randomAddress(), ext = extFor(randomAddress(), { relayer, fee: DENOM / 10n });
  const data = withdrawData(await classicProof(notes[1], ext), pqProof(notes[1], ext), ext);
  gasRows.BOTH.push(await withdraw('BOTH 2 (relayer fee 10%)', 'BOTH', data, ext));
}

// Guardian: pausing deposits does not stop withdrawals.
await send(pool, sel('setDepositsPaused(bool)') + word(1n), 0n, 'pause deposits (guardian)');
await refused('paused: deposit refused', pool, depositData(newNote()), 'Deposits paused', { value: DENOM });
{
  const ext = extFor(randomAddress());
  const data = withdrawData(await classicProof(notes[2], ext), pqProof(notes[2], ext), ext);
  gasRows.BOTH.push(await withdraw('BOTH 3 (deposits paused)', 'BOTH', data, ext));
}
await refused('only the guardian pauses', pool, sel('setDepositsPaused(bool)') + word(0n), 'Not the guardian', { from: '0x000000000000000000000000000000000000dEaD' });
await send(pool, sel('setDepositsPaused(bool)') + word(0n), 0n, 'resume deposits (guardian)');
await deposit('10 (after resume)');

// ---------------------------------------------------------------- mode changes

const WARP = process.env.WARP === '1';
async function changeMode(mode, name) {
  const s = await send(registry, sel('propose(uint8,uint256)') + word(KIND_MODE) + word(mode), 0n, `propose mode ${name}`);
  await refused(`mode ${name}: execute before the timelock`, registry, sel('execute(uint8)') + word(KIND_MODE), 'Timelock not over');
  check(`mode ${name}: the pool keeps its mode while the change waits`, uintAt(await call(pool, sel('mode()'))) !== BigInt(mode));
  const t = await advance(WEEK);
  await send(registry, sel('execute(uint8)') + word(KIND_MODE), 0n, `execute mode ${name}`, { chainTime: t });
  check(`mode ${name}: pool reports it after the timelock`, uintAt(await call(pool, sel('mode()'))) === BigInt(mode));
  return s;
}

// A registry with a shorter delay can never change anything.
{
  const short = await deployStylus('hybrid-registry', { 0: BigInt(pqVerifier), 1: BigInt(classicVerifier), 2: MODE.BOTH, 3: BigInt(ME), 4: 24 * 3600 }, 'registry with a 1-day delay');
  await refused('a registry with a 1-day delay refuses every proposal', short, sel('propose(uint8,uint256)') + word(KIND_MODE) + word(MODE.PQ), 'Delay out of bounds');
}

let pqSpent = [];
if (!WARP) {
  console.log('\nWARP is not 1: mode changes not run');
  rows.push({ note: 'mode changes not run (WARP!=1)' });
} else {
  console.log('\nmode PQ');
  await changeMode(MODE.PQ, 'PQ');
  {
    const ext = extFor(randomAddress());
    await refused('PQ: a withdrawal with a classic part', pool, withdrawData(await classicProof(notes[3], ext), pqProof(notes[3], ext), ext), 'Classic part not used in this mode');
  }
  for (const i of [3, 4, 5]) {
    const ext = extFor(randomAddress());
    gasRows.PQ.push(await withdraw(`PQ ${i - 2} (note ${i}, no classic part)`, 'PQ', withdrawData(null, pqProof(notes[i], ext), ext), ext));
    pqSpent.push(i);
  }
  check('PQ: the classic nullifiers of those notes stay unspent',
    (await Promise.all(pqSpent.map(async (i) => uintAt(await call(pool, sel('isClassicSpent(uint256)') + word(v8.computeNullifierHashV8(notes[i].classic.sk, cCtx))))))).every((x) => x === 0n));

  console.log('\nmode CLASSIC');
  await changeMode(MODE.CLASSIC, 'CLASSIC');
  {
    const ext = extFor(randomAddress());
    await refused('CLASSIC: a withdrawal with a post-quantum part', pool, withdrawData(await classicProof(notes[6], ext), pqProof(notes[6], ext), ext), 'Post-quantum part not used in this mode');
  }
  for (const i of [6, 7, 8]) {
    const ext = extFor(randomAddress());
    gasRows.CLASSIC.push(await withdraw(`CLASSIC ${i - 5} (note ${i}, no post-quantum part)`, 'CLASSIC', withdrawData(await classicProof(notes[i], ext), null, ext), ext));
  }
  // A note withdrawn in mode PQ has an unspent classic part. Measured and recorded, not fixed (see the PR).
  {
    const ext = extFor(randomAddress());
    const data = withdrawData(await classicProof(notes[3], ext), null, ext);
    let accepted = false, why = '';
    try {
      await call(pool, data);
      accepted = true;
    } catch (e) {
      why = e.reason ?? e.message;
    }
    const finding = { finding: 'mode CLASSIC after mode PQ: the classic part of note 3, already withdrawn in mode PQ', ethCallAccepted: accepted };
    if (accepted) {
      const { row } = await send(pool, data, 0n, 'withdraw CLASSIC, note 3 a second time (finding)', { mode: 'CLASSIC' });
      finding.paidAgain = (await balance(ext.recipient)) === DENOM;
      finding.gasUsed = row.gasUsed;
    } else finding.reason = why;
    rows.push(finding);
    console.log('FINDING ' + JSON.stringify(finding));
  }

  console.log('\nback to mode BOTH');
  await changeMode(MODE.BOTH, 'BOTH');
  {
    const ext = extFor(randomAddress());
    await refused('BOTH again: a note withdrawn in mode PQ is not paid again', pool, withdrawData(await classicProof(notes[4], ext), pqProof(notes[4], ext), ext), 'Note already spent');
    await refused('BOTH again: a note withdrawn in mode CLASSIC is not paid again', pool, withdrawData(await classicProof(notes[6], ext), pqProof(notes[6], ext), ext), 'Note already spent (classic part)');
  }
  {
    const ext = extFor(randomAddress());
    const row = await withdraw('BOTH 4 (note 9, after the return)', 'BOTH', withdrawData(await classicProof(notes[9], ext), pqProof(notes[9], ext), ext), ext);
    rows.push({ note: 'BOTH 4 is a fourth BOTH withdrawal, kept out of the three per mode', step: row.step });
  }
  // 11 deposits; 10 honest withdrawals plus the second payout above. The last honest note (10) then finds the pool empty.
  {
    const ext = extFor(randomAddress());
    let why = 'accepted';
    try {
      await call(pool, withdrawData(await classicProof(notes[10], ext), pqProof(notes[10], ext), ext));
    } catch (e) {
      why = e.reason ?? e.message;
    }
    const f = { finding: 'after the second payout: honest note 10, never withdrawn, in mode BOTH', poolBalance: String(await balance(pool)), result: why };
    rows.push(f);
    console.log('FINDING ' + JSON.stringify(f));
  }
}

// ---------------------------------------------------------------- summary

const stat = (xs) => (xs.length ? { n: xs.length, min: Math.min(...xs), max: Math.max(...xs) } : null);
const summary = {
  summary: true, chainId: String(CHAIN), pool, registry, pqVerifier, classicVerifier,
  withdraw: Object.fromEntries(Object.entries(gasRows).map(([k, xs]) => [k, { gasUsed: stat(xs.map((x) => x.gasUsed)), l2: stat(xs.map((x) => x.l2)), calldataBytes: stat(xs.map((x) => x.calldataBytes)) }])),
  proveMs: { groth16: stat(timings.groth16), stark: stat(timings.stark) },
  poolBalance: String(await balance(pool)),
};
rows.push(summary);
console.log(JSON.stringify(summary, null, 1));
if (OUT) writeFileSync(OUT, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
console.log(`${rows.filter((r) => 'check' in r).length - failed} checks passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
