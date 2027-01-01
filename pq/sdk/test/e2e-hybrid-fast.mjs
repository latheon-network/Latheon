// Path C of the hybrid pool (pq/pool/src/hybrid_fast.rs, docs/pq-fast-path-spec.md) on a LOCAL Nitro dev chain
// (nitro-node v3.13.0 --dev), with REAL proofs of both kinds wherever a proof is checked: V8 classic parts (sdk/:
// withdraw_v7 with the V8.1 nullifier Poseidon(TAG_NULL, spendKey, viewKey, ctx), committed development keys,
// WithdrawVerifierV7) and pq/sdk post-quantum parts (stage 2 verifier).
// The pool hashes its classic tree with a deployed contracts/PoseidonT3.sol (slot 10) and has the fast-path
// windows in slots 96-97 (W = D = 18 hours); the bonds C = 1 coin, B = 2 coins, M = 0.8 coin are in the hybrid
// registry (slots 36-38, changed through its timelock); denomination 1 coin.
//
// Runs: relayer registration, stake and fund; claimBatch of 1, 8 and 32 claims, fronted and not; a pending note
// refused on path A; both kinds of challenge (1: invalid proof, bond C; 2: missing proof, bond M), each on an honest
// claim that is defended (kind 2 raises the relayer's public count, the fifth word of relayer(i)) and on a false
// claim that expires (the watcher gets B plus its bond); kind 2 refused on a pool whose registry has M = 0;
// finalization after the window; a claim in mode PQ (challenged, defended with the STARK proof alone, finalized);
// bonds changed through the registry's timelock while disputes run (they settle with the bonds they were paid with,
// a new batch locks the new B) and a change that breaks M <= C < B refused at execution; finalize(b, claims, mask)
// in parts (a batch with one dispute: the other claims right after the window, the disputed one later); a
// recipient contract and a challenger contract that refuse their coin (the amount is owed, `collect` pays it once
// they accept); the worst case of 32 recipients that burn the whole payout gas and refuse.
// Records L2 gas and calldata of each step, and deposit gas into empty pools and pools holding notes.
//
// Local measurement only: nothing here touches the test chain, its server or a live contract.
//
// Time: with WARP=1 the script sets the machine's clock forward (`date -s`, needs root), mines one block and sets
// it back; a Nitro --dev sequencer never stamps a block earlier than the last one. Throw-away machine only.
//
//   (cd pq/pool && tools/build.sh)
//   (cd pq/latheon-pq && RUSTFLAGS="-C target-feature=+simd128" cargo build --release --lib --target wasm32-unknown-unknown)
//   (cd test/native-v8 && npm ci)        # ethers, snarkjs, poseidon-lite, solc 0.8.39 for the classic part
//   NODE_PATH=test/native-v8/node_modules WARP=1 node pq/sdk/test/e2e-hybrid-fast.mjs [results.jsonl]
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import * as pq from '../src/index.js';

const require = createRequire(import.meta.url);
const { ethers } = require('ethers');
const solc = require('solc');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
const v8 = require(path.join(ROOT, 'sdk', 'src', 'poseidon.js'));
const v8tree = require(path.join(ROOT, 'sdk', 'src', 'merkleTree.js'));
const v8prove = require(path.join(ROOT, 'sdk', 'src', 'prove.js'));

if (process.env.WARP !== '1') throw new Error('This run needs WARP=1 (the 18-hour windows and the 7-day timelock).');
const RPC = process.env.RPC || 'http://127.0.0.1:8547';
const DEV_KEY = '0xb6b15c8cb491557369f3c7d2c287b053eb229daa9c22138887752191c9520659'; // the --dev chain's public key
const OUT = process.argv[2];
const BUILD = path.join(ROOT, 'pq', 'pool', 'build');
const COIN = 10n ** 18n;
const DENOM = COIN;
const W = 18 * 3600, DWIN = 18 * 3600, C = COIN, B = 2n * COIN, M = (8n * COIN) / 10n;
const KIND = { INVALID: 1, MISSING: 2 };
const WEEK = 7 * 24 * 3600;
const MODE = { BOTH: 1, PQ: 2, CLASSIC: 3 };
const ZERO = ethers.ZeroAddress;
const ARBWASM = '0x0000000000000000000000000000000000000071';
const TX_GAS_LIMIT = 32_000_000n;

const rpc = pq.httpProvider(RPC);
const provider = new ethers.JsonRpcProvider(RPC, undefined, { staticNetwork: true, batchMaxCount: 1 });
const dev = new ethers.Wallet(DEV_KEY, provider);
const relayerW = ethers.Wallet.createRandom().connect(provider);
const watcherW = ethers.Wallet.createRandom().connect(provider);
const ME = dev.address;
const CHAIN = BigInt(await rpc.request({ method: 'eth_chainId', params: [] }));
const prover = await pq.loadProver(readFileSync(path.join(ROOT, 'pq', 'latheon-pq', 'target', 'wasm32-unknown-unknown', 'release', 'latheon_pq.wasm')));
const circuit = await v8prove.loadCircuit('withdraw_v7');
const abi = ethers.AbiCoder.defaultAbiCoder();
const sel = (s) => ethers.id(s).slice(0, 10);
const word = (x) => abi.encode(['uint256'], [x]).slice(2);
const enc = (types, vals) => abi.encode(types, vals).slice(2);
const rows = [];
let failed = 0;

function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
  rows.push({ check: name, ok: !!ok, ...(detail && !ok ? { detail } : {}) });
  if (!ok) failed++;
}

async function send(signer, to, data, value = 0n, step, extra = {}) {
  const q = { from: signer.address, data, value: ethers.toQuantity(value) };
  if (to) q.to = to;
  const est = BigInt(await rpc.request({ method: 'eth_estimateGas', params: [q] }));
  const nonce = Number(await rpc.request({ method: 'eth_getTransactionCount', params: [signer.address, 'pending'] }));
  const tx = await signer.sendTransaction({ to: to ?? undefined, data, value, gasLimit: (est * 13n) / 10n, nonce });
  const r = await pq.waitForReceipt(rpc, tx.hash);
  const used = BigInt(r.gasUsed), l1 = BigInt(r.gasUsedForL1 ?? 0);
  const row = { step, gasUsed: Number(used), gasUsedForL1: Number(l1), l2: Number(used - l1), calldataBytes: (data.length - 2) / 2, status: r.status, ...extra };
  if (step) {
    rows.push(row);
    console.log(JSON.stringify(row));
  }
  if (r.status !== '0x1') throw new Error(`${step ?? 'tx'} failed: ${tx.hash}`);
  return { r, row, cost: used * BigInt(r.effectiveGasPrice) };
}
const call = (to, data, from = ME) => rpc.request({ method: 'eth_call', params: [{ from, to, data }, 'latest'] });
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
const digestBytes = (d) => ethers.concat(d.map((x) => ethers.toBeHex(x, 4)));

function push(v) {
  let h = BigInt(v).toString(16);
  if (h.length % 2) h = '0' + h;
  return (0x5f + h.length / 2).toString(16) + h;
}
async function deployStylus(name, slots, label) {
  const code = 'eff00000' + readFileSync(path.join(BUILD, name + '.wasm.br')).toString('hex');
  const n = code.length / 2;
  const pre = Object.entries(slots).map(([k, v]) => push(v) + push(k) + '55').join('');
  const off = pre.length / 2 + 14;
  const tail = '62' + n.toString(16).padStart(6, '0') + '80' + '61' + off.toString(16).padStart(4, '0') + '6000' + '39' + '6000' + 'f3';
  const { r } = await send(dev, null, '0x' + pre + tail + code, 0n, `deploy ${label}`, { codeBytes: n });
  const addr = ethers.getAddress(r.contractAddress);
  try {
    await send(dev, ARBWASM, sel('activateProgram(address)') + word(addr), 10n ** 18n, `activate ${label}`);
  } catch (e) {
    if (!String(e.message).includes('ProgramUpToDate')) throw e;
    rows.push({ step: `activate ${label}`, note: 'code already activated on this chain: no gas' });
  }
  return addr;
}
async function advance(seconds) {
  const target = (await chainTime()) + seconds + 5;
  const wall0 = Date.now() / 1000, t0 = performance.now();
  execFileSync('date', ['-s', '@' + target], { stdio: 'ignore' });
  try {
    await send(dev, ME, '0x', 1n);
  } finally {
    execFileSync('date', ['-s', '@' + Math.round(wall0 + (performance.now() - t0) / 1000)], { stdio: 'ignore' });
  }
  return chainTime();
}
function compile(file, name) {
  const out = JSON.parse(solc.compile(JSON.stringify({
    language: 'Solidity',
    sources: { [file]: { content: readFileSync(path.join(ROOT, 'contracts', file), 'utf8') } },
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', outputSelection: { '*': { '*': ['evm.bytecode.object'] } } },
  })));
  if ((out.errors || []).some((e) => e.severity === 'error')) throw new Error(`${file} does not compile`);
  return '0x' + out.contracts[file][name].evm.bytecode.object;
}

// ---------------------------------------------------------------- deploy

console.log(`Local Nitro dev chain ${RPC}, chain id ${CHAIN}, deployer ${ME}`);
const pqVerifier = await deployStylus('verifier', {}, 'post-quantum verifier (stage 2)');
const { r: g16r } = await send(dev, null, compile('WithdrawVerifierV7.sol', 'WithdrawVerifierV7'), 0n, 'deploy WithdrawVerifierV7 (V8.1)');
const classicVerifier = ethers.getAddress(g16r.contractAddress);
const { r: hr } = await send(dev, null, compile('PoseidonT3.sol', 'PoseidonT3'), 0n, 'deploy PoseidonT3');
const hasher = ethers.getAddress(hr.contractAddress);
const registrySlots = { 0: BigInt(pqVerifier), 1: BigInt(classicVerifier), 2: MODE.BOTH, 3: BigInt(ME), 4: WEEK };
const registry = await deployStylus('hybrid-registry', { ...registrySlots, 36: C, 37: B, 38: M }, 'hybrid registry (C, B, M)');
const registryNoM = await deployStylus('hybrid-registry', { ...registrySlots, 36: C, 37: B }, 'hybrid registry R2 (M = 0)');
const baseSlots = { 0: DENOM, 1: BigInt(registry), 2: BigInt(ME), 3: CHAIN, 10: BigInt(hasher) };
const fastSlots = { ...baseSlots, 96: W, 97: DWIN };
const fastSlotsNoM = { ...fastSlots, 1: BigInt(registryNoM) };
const cZeros = v8.computeZeroCascade(20);

async function newPool(label, slots) {
  const address = await deployStylus('hybrid', slots, label);
  const p = { label, address, cLeaves: [], pqTree: new pq.Tree(prover), notes: [] };
  p.cCtx = uintAt(await call(address, sel('classicCtx()')));
  p.pCtx = digestAt(await call(address, sel('ctx()')));
  return p;
}
const F = await newPool('hybrid pool F (fast path on)', fastSlots);
const E1 = await newPool('hybrid pool E1 (fast path on, registry R2 with M = 0)', fastSlotsNoM);
const E2 = await newPool('hybrid pool E2 (fast path off)', baseSlots);
console.log({ pqVerifier, classicVerifier, hasher, registry, pool: F.address });

const fp = await call(F.address, sel('fastPathParams()'));
check('fastPathParams() = (W 64,800 s, D 64,800 s, C 1 coin, B 2 coins, M 0.8 coin)', (fp.length - 2) / 64 === 5 &&
  uintAt(fp, 0) === BigInt(W) && uintAt(fp, 1) === BigInt(DWIN) && uintAt(fp, 2) === C && uintAt(fp, 3) === B && uintAt(fp, 4) === M);
const bondsOf = async (reg) => { const r = await call(reg, sel('bonds()')); return { C: uintAt(r, 0), B: uintAt(r, 1), M: uintAt(r, 2) }; };
check('registry bonds() = (C 1, B 2, M 0.8); R2 bonds() = (1, 2, 0)', await (async () => { const x = await bondsOf(registry), y = await bondsOf(registryNoM);
  return x.C === C && x.B === B && x.M === M && y.C === C && y.B === B && y.M === 0n; })());
check('pool E1 on registry R2: fastPathParams() fifth word M = 0', uintAt(await call(E1.address, sel('fastPathParams()')), 4) === 0n);
check('pool F: classicHasher() names the deployed PoseidonT3', uintAt(await call(F.address, sel('classicHasher()'))) === BigInt(hasher));
await refused('a pool without slots 96-97 refuses a relayer ("Fast path off")', E2.address, sel('registerRelayer(string)') + enc(['string'], ['x']), 'Fast path off');

// ---------------------------------------------------------------- deposits

function newNote() {
  const sk = v8.randomFieldElement(), vk = v8.randomFieldElement();
  const p = { spend: pq.randomDigest(), view: pq.randomDigest() };
  return { classic: { sk, vk, commitment: v8.computeCommitmentV8(sk, vk) }, pq: { ...p, commitment: pq.commitmentOf(prover, p) } };
}
const classicRootOf = (p) => v8tree.buildTreeLevels(p.cLeaves, cZeros)[20][0] ?? cZeros[20];
const depositData = (n) => sel('deposit(uint256,uint32[9])') + word(n.classic.commitment) + n.pq.commitment.map(word).join('');
const depositGas = { empty: [], withNotes: [] };
const rootsHashOf = (cRoot, pRoot) => ethers.keccak256(ethers.concat([ethers.toBeHex(cRoot, 32), digestBytes(pRoot)]));

async function deposit(p, label) {
  const n = newNote();
  const empty = p.notes.length === 0;
  const { row } = await send(dev, p.address, depositData(n), DENOM, `deposit ${p.label} ${label}`, { leafIndex: p.notes.length, poolWasEmpty: empty });
  depositGas[empty ? 'empty' : 'withNotes'].push(row.l2);
  n.index = p.notes.length;
  p.notes.push(n);
  p.cLeaves.push(n.classic.commitment);
  p.pqTree.insert(n.pq.commitment);
  const cr = uintAt(await call(p.address, sel('classicRoot()')));
  const pr = digestAt(await call(p.address, sel('currentRoot()')));
  const rh = await call(p.address, sel('rootsHash(uint256)') + word(n.index));
  check(`after deposit ${p.label} ${label}: roots equal both SDK trees, rootsHash(${n.index}) = keccak(classicRoot || root)`,
    cr === classicRootOf(p) && same(pr, p.pqTree.root()) && rh === rootsHashOf(cr, pr));
  return n;
}
await deposit(F, '0');
await deposit(E1, '0');
await deposit(E2, '0');
const N = 122; // 2 notes more for the bond change, 4 for finalize in parts, 32 for the worst case
for (let i = 1; i < N; i++) await deposit(F, String(i));
const LAST = N - 1; // every claim names the roots after the last deposit

// ---------------------------------------------------------------- notes, claims, proofs

const keyPq = (n) => ethers.dataSlice(ethers.keccak256(digestBytes(pq.nullifierOf(prover, n.pq, F.pCtx))), 0, 16);
const keyClassic = (n) => ethers.dataSlice(ethers.keccak256(ethers.toBeHex(v8.computeNullifierHashV81(n.classic.sk, n.classic.vk, F.cCtx), 32)), 0, 16);
const ZERO16 = '0x' + '00'.repeat(16);
let RELAYER_INDEX = 0;
const feeOf = (units) => (DENOM * BigInt(units)) / 1_000_000n;

/** One 78-byte claim (spec §2) and the ext its proofs are made for. */
function claimFor(n, { mode = MODE.BOTH, feeUnits = 0, recipient = randomAddress(), keys, index = LAST, relayer = RELAYER_INDEX } = {}) {
  const ref = ethers.hexlify(ethers.randomBytes(16));
  const pk = keys?.pq ?? (mode === MODE.CLASSIC ? ZERO16 : keyPq(n));
  const ck = keys?.classic ?? (mode === MODE.PQ ? ZERO16 : keyClassic(n));
  const bytes = ethers.concat([pk, ck, ethers.toBeHex(index, 4), recipient, ethers.toBeHex(feeUnits, 4), ethers.toBeHex(relayer, 2), ref]);
  const ext = { recipient, relayer: relayerW.address, fee: feeOf(feeUnits), paymentRef: ethers.concat([ref, ZERO16]), destChainId: CHAIN };
  return { note: n, bytes, ext, recipient, feeUnits };
}

async function classicProof(n, ext) {
  const levels = v8tree.buildTreeLevels(F.cLeaves, cZeros);
  const mp = v8tree.getMerklePath(levels, n.index, cZeros);
  const input = v8prove.buildWithdrawInputV8({ spendKey: n.classic.sk, viewKey: n.classic.vk, pathElements: mp.pathElements, pathIndices: mp.pathIndices,
    root: mp.root, ctx: F.cCtx, nullifierV81: true, recipient: ext.recipient, relayer: ext.relayer, fee: ext.fee, paymentRef: ext.paymentRef, destChainId: ext.destChainId });
  const r = await v8prove.proveWithdraw(input, circuit);
  const pub = r.pubSignals.map(BigInt);
  return { root: pub[0], nullifier: pub[1], words: [...r.pA, ...r.pB[0], ...r.pB[1], ...r.pC].map(BigInt) };
}
function pqProof(n, ext) {
  const ext9 = pq.extDataHashOf(prover, ext);
  const r = prover.prove(pq.STATEMENT.WITHDRAW, [...n.pq.spend, ...n.pq.view, ...F.pqTree.path(n.index).flat(), n.index, ...F.pCtx, ...ext9]);
  const [root, nul] = r.public;
  return { root, nullifier: nul, proof: r.proof };
}
const ZERO_DIGEST = Array(pq.D).fill(0);
function withdrawData(c, p, ext) {
  return sel('withdraw(uint256,uint256,uint32[9],uint32[9],(address,address,uint256,bytes32,uint256),uint256[8],bytes)') + enc(
    ['uint256', 'uint256', 'uint32[9]', 'uint32[9]', 'tuple(address,address,uint256,bytes32,uint256)', 'uint256[8]', 'bytes'],
    [c ? c.root : 0n, c ? c.nullifier : 0n, p ? p.root : ZERO_DIGEST, p ? p.nullifier : ZERO_DIGEST,
      [ext.recipient, ext.relayer, ext.fee, ext.paymentRef, ext.destChainId], c ? c.words : Array(8).fill(0n), p ? p.proof : '0x']);
}

const concatClaims = (cs) => ethers.concat(cs.map((c) => c.bytes));
const claimBatchData = (cs, fronted) => sel('claimBatch(bytes,bool)') + enc(['bytes', 'bool'], [concatClaims(cs), fronted]);
const challengeData = (b, cs, k, kind) => sel('challenge(uint256,bytes,uint256,uint8)') + enc(['uint256', 'bytes', 'uint256', 'uint8'], [b, concatClaims(cs), k, kind]);
const cur = { C, B, M }; // the registry's bonds as this run sets them
const bondOf = (kind) => (kind === KIND.MISSING ? cur.M : cur.C);
const claimState = async (b, k, pool = F.address) => {
  const r = await call(pool, sel('claimState(uint256,uint256)') + word(b) + word(k));
  return { who: uintAt(r, 0), time: uintAt(r, 1), state: Number(uintAt(r, 2)), kind: Number(uintAt(r, 3)), words: (r.length - 2) / 64 };
};
const challengeGas = [];
const expireGas = [];
async function challenge(x, k, kind, step) {
  const { r, row, cost } = await send(watcherW, F.address, challengeData(x.b, x.cs, k, kind), bondOf(kind), step, { kind, batchClaims: x.cs.length });
  challengeGas.push({ step, kind, batchClaims: x.cs.length, l2: row.l2, calldataBytes: row.calldataBytes });
  const topic = ethers.id('Challenged(uint256,uint256,address,uint8)');
  const log = r.logs.find((l) => l.topics[0] === topic);
  check(`${step}: event Challenged(b, watcher) with data (k ${k}, kind ${kind})`, !!log && BigInt(log.topics[1]) === BigInt(x.b) &&
    BigInt(log.topics[2]) === BigInt(watcherW.address) && uintAt(log.data, 0) === BigInt(k) && uintAt(log.data, 1) === BigInt(kind));
  const st = await claimState(x.b, k);
  check(`${step}: claimState = (watcher, time, CHALLENGED, kind ${kind}), four words`, st.words === 4 && st.who === BigInt(watcherW.address) && st.state === 1 && st.kind === kind);
  return cost;
}
const expireData = (b, cs, k) => sel('expire(uint256,bytes,uint256)') + enc(['uint256', 'bytes', 'uint256'], [b, concatClaims(cs), k]);
const ALL = 0xffffffffn;
const finalizeData = (b, cs, mask = ALL) => sel('finalize(uint256,bytes,uint256)') + enc(['uint256', 'bytes', 'uint256'], [b, concatClaims(cs), mask]);
const collectData = (who) => sel('collect(address)') + enc(['address'], [who]);
const owedOf = async (who) => uintAt(await call(F.address, sel('owed(address)') + enc(['address'], [who])));
async function defendData(b, cs, k, mode = MODE.BOTH, ext) {
  const c = cs[k], e = ext ?? c.ext;
  const cp = await classicProof(c.note, e);
  const pp = pqProof(c.note, e);
  const cRoot = uintAt(await call(F.address, sel('classicRoot()')));
  return sel('defend(uint256,uint256,uint256,uint256,uint32[9],uint32[9],uint256[8],bytes,bytes)') + enc(
    ['uint256', 'uint256', 'uint256', 'uint256', 'uint32[9]', 'uint32[9]', 'uint256[8]', 'bytes', 'bytes'],
    [b, k, mode === MODE.PQ ? cRoot : cp.root, mode === MODE.PQ ? 0n : cp.nullifier, pp.root, pp.nullifier,
      mode === MODE.PQ ? Array(8).fill(0n) : cp.words, concatClaims(cs), mode === MODE.CLASSIC ? '0x' : pp.proof]);
}
const relayerView = async () => {
  const r = await call(F.address, sel('relayer(uint256)') + word(RELAYER_INDEX));
  return { address: uintAt(r, 0), stake: uintAt(r, 1), locked: uintAt(r, 2), vault: uintAt(r, 3), missing: uintAt(r, 4), words: (r.length - 2) / 64 };
};
const batchView = async (b) => {
  const r = await call(F.address, sel('batch(uint256)') + word(b));
  return { mode: Number(uintAt(r, 3)), fronted: uintAt(r, 4) === 1n, count: Number(uintAt(r, 5)), open: Number(uintAt(r, 6)), done: uintAt(r, 7) === 1n, settled: Number(uintAt(r, 8)) };
};

// ---------------------------------------------------------------- relayer

console.log('\nrelayer');
await send(dev, relayerW.address, '0x', 260n * COIN);
await send(dev, watcherW.address, '0x', 20n * COIN);
await send(relayerW, F.address, sel('registerRelayer(string)') + enc(['string'], ['https://relayer.local/batches']), 0n, 'registerRelayer');
RELAYER_INDEX = Number(uintAt(await call(F.address, sel('relayerIndex(address)') + enc(['address'], [relayerW.address]))));
check('registerRelayer: index 1, relayerIndex(address) = 1', RELAYER_INDEX === 1);
await refused('registerRelayer a second time', F.address, sel('registerRelayer(string)') + enc(['string'], ['again']), 'Already registered', { from: relayerW.address });
await send(relayerW, F.address, sel('stake()'), 170n * COIN, 'stake (170 coins)');
await send(relayerW, F.address, sel('fund()'), 60n * COIN, 'fund (60 coins)');
let rv = await relayerView();
check('relayer(1) = (relayer address, stake 170, locked 0, vault 60, missing 0), five words', rv.words === 5 &&
  rv.address === BigInt(relayerW.address) && rv.stake === 170n * COIN && rv.locked === 0n && rv.vault === 60n * COIN && rv.missing === 0n);
await refused('a non-relayer cannot claim', F.address, claimBatchData([claimFor(F.notes[0])], false), 'Not a registered relayer', { from: watcherW.address });

// ---------------------------------------------------------------- claims

console.log('\nclaims');
const notes = F.notes.slice(0, N - 1); // the last note stays for a path A withdrawal
let next = 0;
const take = (k) => notes.slice(next, (next += k));
let batchId = 0;
const claimGas = [];
const batches = {};
check('claimExtDataHash(claim) = keccak256 of the ext the proofs use',
  (await call(F.address, sel('claimExtDataHash(bytes)') + enc(['bytes'], [claimFor(notes[0]).bytes]))) !== '0x' &&
  await (async () => { const c = claimFor(notes[0], { feeUnits: 5000 }); return (await call(F.address, sel('claimExtDataHash(bytes)') + enc(['bytes'], [c.bytes]))) ===
    ethers.keccak256('0x' + enc(['address', 'address', 'uint256', 'bytes32', 'uint256'], [c.ext.recipient, c.ext.relayer, c.ext.fee, c.ext.paymentRef, c.ext.destChainId])); })());

async function claimBatch(name, ns, fronted) {
  const cs = ns.map((n, i) => claimFor(n, { feeUnits: i % 2 ? 5000 : 0 }));
  const before = await Promise.all(cs.map((c) => balance(c.recipient)));
  const vault0 = (await relayerView()).vault;
  const { row } = await send(relayerW, F.address, claimBatchData(cs, fronted), 0n, `claimBatch ${name}`, { claims: cs.length, fronted });
  const b = ++batchId;
  claimGas.push({ name, claims: cs.length, fronted, l2: row.l2, calldataBytes: row.calldataBytes, l2PerClaim: Math.round(row.l2 / cs.length), calldataPerClaim: Math.round(row.calldataBytes / cs.length) });
  const bv = await batchView(b);
  check(`claimBatch ${name}: batch(${b}) has ${cs.length} claims, fronted ${fronted}, mode ${bv.mode}`, bv.count === cs.length && bv.fronted === fronted && !bv.done);
  check(`claimBatch ${name}: execution gas below 32M`, BigInt(row.l2) < TX_GAS_LIMIT, String(row.l2));
  const after = await Promise.all(cs.map((c) => balance(c.recipient)));
  const front = cs.reduce((s, c) => s + DENOM - feeOf(c.feeUnits), 0n);
  if (fronted) {
    check(`claimBatch ${name}: every recipient paid denomination - fee at once; vault down by ${ethers.formatEther(front)}`,
      cs.every((c, i) => after[i] - before[i] === DENOM - feeOf(c.feeUnits)) && (await relayerView()).vault === vault0 - front);
  } else {
    check(`claimBatch ${name}: nobody paid yet`, cs.every((c, i) => after[i] === before[i]));
  }
  batches[name] = { b, cs, fronted };
  return batches[name];
}

const bf1 = await claimBatch('1 fronted', take(1), true);
const bf8 = await claimBatch('8 fronted', take(8), true);
const bf32 = await claimBatch('32 fronted', take(32), true);
const bn1 = await claimBatch('1 not fronted', take(1), false);
const bn8 = await claimBatch('8 not fronted', take(8), false);
const bn32 = await claimBatch('32 not fronted', take(32), false);
rv = await relayerView();
check('relayer: 82 pending claims lock 164 coins of stake', rv.locked === 164n * COIN);
await refused('unstake more than the free stake', F.address, sel('unstake(uint256)') + word(7n * COIN), 'More than is free', { from: relayerW.address });
await refused('claiming a note already pending (classic key)', F.address, claimBatchData([claimFor(bn1.cs[0].note)], false), 'Classic key not free', { from: relayerW.address });

// Path A refuses a note that waits in a claim.
{
  const c = bn8.cs[2], ext = { ...c.ext, recipient: randomAddress(), relayer: ZERO, fee: 0n };
  await refused('path A: a note pending in a claim is refused', F.address, withdrawData(await classicProof(c.note, ext), pqProof(c.note, ext), ext), 'Note pending in a fast-path claim');
}

// Two false claims in one batch: keys of no note.
const falseKeys = () => ({ pq: ethers.hexlify(ethers.randomBytes(16)), classic: ethers.hexlify(ethers.randomBytes(16)) });
const falseClaims = [claimFor(null, { keys: falseKeys() }), claimFor(null, { keys: falseKeys() })];
const { row: falseRow } = await send(relayerW, F.address, claimBatchData(falseClaims, false), 0n, 'claimBatch 2 false claims (keys of no note)', { claims: 2, fronted: false });
const bFalse = { b: ++batchId, cs: falseClaims };
check('relayer: 84 pending claims lock 168 coins of stake', (await relayerView()).locked === 168n * COIN);

// ---------------------------------------------------------------- disputes

console.log('\ndisputes');
for (const kind of [0, 3]) {
  await refused(`challenge of unknown kind ${kind}`, F.address, challengeData(bn8.b, bn8.cs, 3, kind), 'Unknown kind of challenge', { value: C, from: watcherW.address });
}
await refused('challenge kind 1 with bond C - 1 wei', F.address, challengeData(bn8.b, bn8.cs, 3, KIND.INVALID), 'Wrong challenge bond', { value: C - 1n, from: watcherW.address });
await refused('challenge kind 1 with bond M', F.address, challengeData(bn8.b, bn8.cs, 3, KIND.INVALID), 'Wrong challenge bond', { value: M, from: watcherW.address });
await refused('challenge kind 2 with bond C', F.address, challengeData(bn8.b, bn8.cs, 4, KIND.MISSING), 'Wrong challenge bond', { value: C, from: watcherW.address });
const wb0 = await balance(watcherW.address);
const chCost1 = await challenge(bn8, 3, KIND.INVALID, 'challenge kind 1 honest claim (8 not fronted, claim 3)');
const chCost2 = await challenge(bn8, 4, KIND.MISSING, 'challenge kind 2 honest claim (8 not fronted, claim 4)');
await refused('the same claim challenged again with the other kind', F.address, challengeData(bn8.b, bn8.cs, 3, KIND.MISSING), 'Claim already challenged', { value: M, from: watcherW.address });
check('batch of 8: two open challenges', (await batchView(bn8.b)).open === 2);
await refused('finalize before the window', F.address, finalizeData(bn1.b, bn1.cs), 'Challenge window not over');
{
  const wrong = { ...bn8.cs[3].ext, recipient: randomAddress() };
  await refused('defend with proofs for another recipient', F.address, await defendData(bn8.b, bn8.cs, 3, MODE.BOTH, wrong), 'Invalid classic proof');
}
let devB0 = await balance(ME);
const { cost: defCost1 } = await send(dev, F.address, await defendData(bn8.b, bn8.cs, 3), 0n, 'defend kind 1 honest claim (real Groth16 and STARK proofs)');
check('defend kind 1: the defender received the bond C (1 coin)', (await balance(ME)) === devB0 - defCost1 + C);
let st = await claimState(bn8.b, 3);
check('defend kind 1: claimState DEFENDED, kind 1 kept', st.state === 2 && st.kind === KIND.INVALID);
check('defend kind 1: relayer(1) fifth word, the missing-proof count, stays 0', (await relayerView()).missing === 0n);
devB0 = await balance(ME);
const { cost: defCost2 } = await send(dev, F.address, await defendData(bn8.b, bn8.cs, 4), 0n, 'defend kind 2 honest claim (real Groth16 and STARK proofs)');
check('defend kind 2: the defender received the bond M (0.8 coin)', (await balance(ME)) === devB0 - defCost2 + M);
st = await claimState(bn8.b, 4);
check('defend kind 2: claimState DEFENDED, kind 2 kept', st.state === 2 && st.kind === KIND.MISSING);
check('defend kind 2: relayer(1) fifth word, the missing-proof count, went from 0 to 1', (await relayerView()).missing === 1n);
check('batch of 8: no open challenge left', (await batchView(bn8.b)).open === 0);

const chCost3 = await challenge(bFalse, 0, KIND.INVALID, 'challenge kind 1 false claim (batch of 2, claim 0)');
const chCost4 = await challenge(bFalse, 1, KIND.MISSING, 'challenge kind 2 false claim (batch of 2, claim 1)');
await refused('defend a false claim with another note\'s proofs', F.address,
  await defendData(bFalse.b, [{ ...bn32.cs[0], bytes: falseClaims[0].bytes }, falseClaims[1]], 0), 'nullifier does not match the claim');
await refused('expire before the defence window (kind 2)', F.address, expireData(bFalse.b, bFalse.cs, 1), 'Defence window not over');

// A pool whose registry has M = 0 has kind 2 off.
await send(relayerW, E1.address, sel('registerRelayer(string)') + enc(['string'], ['https://relayer.local/e1']), 0n, 'registerRelayer on E1');
await send(relayerW, E1.address, sel('stake()'), B, 'stake on E1 (2 coins)');
const e1Claim = claimFor(null, { keys: falseKeys(), index: 0, relayer: 1 });
await send(relayerW, E1.address, claimBatchData([e1Claim], false), 0n, 'claimBatch 1 on E1', { claims: 1, fronted: false });
await refused('pool on a registry with M = 0: challenge kind 2 refused', E1.address, challengeData(1, [e1Claim], 0, KIND.MISSING), 'Challenge kind off', { value: 0n, from: watcherW.address });
try {
  await rpc.request({ method: 'eth_call', params: [{ from: watcherW.address, to: E1.address, data: challengeData(1, [e1Claim], 0, KIND.INVALID), value: ethers.toQuantity(C) }, 'latest'] });
  check('pool on a registry with M = 0: challenge kind 1 with bond C still accepted (eth_call)', true);
} catch (e) {
  check('pool on a registry with M = 0: challenge kind 1 with bond C still accepted (eth_call)', false, e.reason ?? e.message);
}

// ---------------------------------------------------------------- after the window

console.log('\nafter 18 hours');
await advance(W);
await refused('finalize a batch whose only claims are disputed ("Nothing to finalize")', F.address, finalizeData(bFalse.b, bFalse.cs), 'Nothing to finalize');
for (const [k, kind] of [[0, KIND.INVALID], [1, KIND.MISSING]]) {
  const wbBefore = await balance(watcherW.address);
  const stakeBefore = (await relayerView()).stake;
  const { row } = await send(dev, F.address, expireData(bFalse.b, bFalse.cs, k), 0n, `expire kind ${kind} false claim (batch of 2, claim ${k})`, { kind, batchClaims: 2 });
  expireGas.push({ kind, batchClaims: 2, l2: row.l2, calldataBytes: row.calldataBytes });
  check(`expire kind ${kind}: the challenger received B + ${kind === KIND.MISSING ? 'M (2.8 coins)' : 'C (3 coins)'}`, (await balance(watcherW.address)) === wbBefore + B + bondOf(kind));
  check(`expire kind ${kind}: the relayer lost B of stake`, (await relayerView()).stake === stakeBefore - B);
  st = await claimState(bFalse.b, k);
  check(`expire kind ${kind}: claimState CANCELLED, kind ${kind} kept`, st.state === 3 && st.kind === kind);
}
check('expiry does not touch the missing-proof count (still 1)', (await relayerView()).missing === 1n);
check('watcher overall: lost C and M on the honest claims, gained 2B on the false ones (gas aside)',
  (await balance(watcherW.address)) === wb0 - chCost1 - chCost2 - chCost3 - chCost4 - C - M - C - M + (B + C) + (B + M));
check('a batch whose claims all expired is done: batch(b) settled mask 0b11', await (async () => { const v = await batchView(bFalse.b); return v.done && v.settled === 3; })());
await refused('finalize of that batch is refused', F.address, finalizeData(bFalse.b, bFalse.cs), 'Batch already finalized');

const relayerB0 = await balance(relayerW.address);
const finGas = [];
let fees = 0n;
for (const x of [bf1, bf8, bf32, bn1, bn8, bn32]) {
  const name = Object.keys(batches).find((k) => batches[k] === x);
  const before = await Promise.all(x.cs.map((c) => balance(c.recipient)));
  const vault0 = (await relayerView()).vault;
  const { row } = await send(dev, F.address, finalizeData(x.b, x.cs), 0n, `finalize ${name}`, { claims: x.cs.length, fronted: x.fronted });
  finGas.push({ name, claims: x.cs.length, fronted: x.fronted, l2: row.l2, calldataBytes: row.calldataBytes });
  check(`finalize ${name}: execution gas below 32M`, BigInt(row.l2) < TX_GAS_LIMIT, String(row.l2));
  check(`finalize ${name}: batch done, settled mask has all ${x.cs.length} bits`, await (async () => { const v = await batchView(x.b); return v.done && v.settled === Number((1n << BigInt(x.cs.length)) - 1n); })());
  const after = await Promise.all(x.cs.map((c) => balance(c.recipient)));
  if (x.fronted) check(`finalize ${name}: vault up by one denomination per claim`, (await relayerView()).vault === vault0 + DENOM * BigInt(x.cs.length));
  else {
    check(`finalize ${name}: every recipient paid denomination - fee now`, x.cs.every((c, i) => after[i] - before[i] === DENOM - feeOf(c.feeUnits)));
    fees += x.cs.reduce((s, c) => s + feeOf(c.feeUnits), 0n);
  }
  const spent = await Promise.all(x.cs.map(async (c) =>
    uintAt(await call(F.address, sel('isSpent(uint32[9])') + pq.nullifierOf(prover, c.note.pq, F.pCtx).map(word).join(''))) === 1n &&
    uintAt(await call(F.address, sel('isClassicSpent(uint256)') + word(v8.computeNullifierHashV81(c.note.classic.sk, c.note.classic.vk, F.cCtx)))) === 1n));
  check(`finalize ${name}: isSpent and isClassicSpent true for every note (keys match the SDK nullifiers)`, spent.every(Boolean));
}
check('finalize: the relayer received the fees of the batches it did not front', (await balance(relayerW.address)) === relayerB0 + fees);
rv = await relayerView();
check('relayer after finalization: nothing locked; stake 166 (two expiries); missing-proof count 1; vault back to 60 + fees kept on fronted claims',
  rv.locked === 0n && rv.stake === 166n * COIN && rv.missing === 1n && rv.vault === 60n * COIN + [bf1, bf8, bf32].flatMap((x) => x.cs).reduce((s, c) => s + feeOf(c.feeUnits), 0n));
await refused('finalize the same batch again', F.address, finalizeData(bf1.b, bf1.cs), 'Batch already finalized');
{
  const c = bn1.cs[0], ext = { ...c.ext, recipient: randomAddress(), relayer: ZERO, fee: 0n };
  await refused('path A: a note paid by the fast path is refused', F.address, withdrawData(await classicProof(c.note, ext), pqProof(c.note, ext), ext), 'Note already spent (classic part)');
}
{
  const n = F.notes[N - 1], ext = { recipient: randomAddress(), relayer: ZERO, fee: 0n, paymentRef: ethers.hexlify(ethers.randomBytes(32)), destChainId: CHAIN };
  const data = withdrawData(await classicProof(n, ext), pqProof(n, ext), ext);
  await send(dev, F.address, data, 0n, 'path A withdrawal, mode BOTH (keys of this step)');
  check('path A: recipient paid one denomination', (await balance(ext.recipient)) === DENOM);
}

// ---------------------------------------------------------------- mode PQ

console.log('\nmode PQ');
await send(dev, registry, sel('propose(uint8,uint256)') + word(3) + word(MODE.PQ), 0n, 'propose mode PQ');
await advance(WEEK);
await send(dev, registry, sel('execute(uint8)') + word(3), 0n, 'execute mode PQ');
check('pool reports mode PQ', uintAt(await call(F.address, sel('mode()'))) === BigInt(MODE.PQ));
const pqNote = notes[next];
await refused('mode PQ: a claim with a classic key', F.address, claimBatchData([claimFor(pqNote)], false), 'Classic key does not fit the mode', { from: relayerW.address });
const pqClaim = claimFor(pqNote, { mode: MODE.PQ, feeUnits: 5000 });
const { row: pqRow } = await send(relayerW, F.address, claimBatchData([pqClaim], false), 0n, 'claimBatch 1 not fronted, mode PQ', { claims: 1, fronted: false });
const bPq = { b: ++batchId, cs: [pqClaim] };
check('mode PQ batch records mode 2', (await batchView(bPq.b)).mode === MODE.PQ);
await challenge(bPq, 0, KIND.INVALID, 'challenge kind 1 claim in mode PQ (batch of 1)');
await send(dev, F.address, await defendData(bPq.b, bPq.cs, 0, MODE.PQ), 0n, 'defend claim in mode PQ (STARK proof only)');
await advance(W);
const rcp = await balance(pqClaim.recipient);
await send(dev, F.address, finalizeData(bPq.b, bPq.cs), 0n, 'finalize 1 not fronted, mode PQ');
check('mode PQ: recipient paid denomination - fee', (await balance(pqClaim.recipient)) - rcp === DENOM - feeOf(5000));
check('mode PQ: post-quantum nullifier spent, classic one not',
  uintAt(await call(F.address, sel('isSpent(uint32[9])') + pq.nullifierOf(prover, pqNote.pq, F.pCtx).map(word).join(''))) === 1n &&
  uintAt(await call(F.address, sel('isClassicSpent(uint256)') + word(v8.computeNullifierHashV81(pqNote.classic.sk, pqNote.classic.vk, F.cCtx)))) === 0n);

// ---------------------------------------------------------------- bonds changed through the registry's timelock

console.log('\nbond change');
const proposeData = (kind, v) => sel('propose(uint8,uint256)') + word(kind) + word(v);
const executeData = (kind) => sel('execute(uint8)') + word(kind);
const BOND_KIND = { C: 4, B: 5, M: 6 };
await refused('propose bond C = 0', registry, proposeData(BOND_KIND.C, 0n), 'Bond out of range');
await refused('propose bond B = 2^128', registry, proposeData(BOND_KIND.B, 1n << 128n), 'Bond out of range');
const NEW = { C: (12n * COIN) / 10n, B: 3n * COIN, M: (15n * COIN) / 10n };
await send(dev, registry, proposeData(BOND_KIND.C, NEW.C), 0n, 'propose bond C = 1.2 coins');
await send(dev, registry, proposeData(BOND_KIND.B, NEW.B), 0n, 'propose bond B = 3 coins');
await send(dev, registry, proposeData(BOND_KIND.M, NEW.M), 0n, 'propose bond M = 1.5 coins (would break M <= C)');
await refused('execute bond C before the timelock', registry, executeData(BOND_KIND.C), 'Timelock not over');
await advance(WEEK - 3600);
// A batch and two challenges an hour before the change applies.
const oldHonest = claimFor(notes[83], { mode: MODE.PQ });
const oldFalse = claimFor(null, { mode: MODE.PQ, keys: { pq: ethers.hexlify(ethers.randomBytes(16)), classic: ZERO16 } });
const lockedA = (await relayerView()).locked;
await send(relayerW, F.address, claimBatchData([oldHonest, oldFalse], false), 0n, 'claimBatch 2 not fronted, mode PQ, before the bond change (1 honest, 1 false)', { claims: 2, fronted: false });
const bOld = { b: ++batchId, cs: [oldHonest, oldFalse] };
check('batch before the change locks the old B for each claim (2 x 2 coins)', (await relayerView()).locked === lockedA + 2n * B);
await challenge(bOld, 0, KIND.INVALID, 'challenge kind 1 honest claim before the bond change (old C, batch of 2)');
await challenge(bOld, 1, KIND.INVALID, 'challenge kind 1 false claim before the bond change (old C, batch of 2)');
await advance(3600);
await send(dev, registry, executeData(BOND_KIND.C), 0n, 'execute bond C = 1.2 coins');
await send(dev, registry, executeData(BOND_KIND.B), 0n, 'execute bond B = 3 coins');
await refused('execute bond M = 1.5 coins (M > C)', registry, executeData(BOND_KIND.M), 'Bonds must keep M <= C < B');
cur.C = NEW.C; cur.B = NEW.B;
{
  const x = await bondsOf(registry), fp2 = await call(F.address, sel('fastPathParams()'));
  check('after the change: bonds() = (1.2, 3, 0.8); pool F fastPathParams() reads the same bonds',
    x.C === NEW.C && x.B === NEW.B && x.M === M && uintAt(fp2, 2) === NEW.C && uintAt(fp2, 3) === NEW.B && uintAt(fp2, 4) === M);
}
// A batch after the change.
const newHonest = claimFor(notes[84], { mode: MODE.PQ, feeUnits: 5000 });
const lockedB = (await relayerView()).locked;
await send(relayerW, F.address, claimBatchData([newHonest], false), 0n, 'claimBatch 1 not fronted, mode PQ, after the bond change', { claims: 1, fronted: false });
const bNew = { b: ++batchId, cs: [newHonest] };
check('batch after the change locks the new B (3 coins)', (await relayerView()).locked === lockedB + NEW.B);
await refused('challenge after the change with the old C', F.address, challengeData(bNew.b, bNew.cs, 0, KIND.INVALID), 'Wrong challenge bond', { value: C, from: watcherW.address });
devB0 = await balance(ME);
const { cost: defCost3 } = await send(dev, F.address, await defendData(bOld.b, bOld.cs, 0, MODE.PQ), 0n, 'defend claim challenged before the bond change (mode PQ)');
check('defend after the change: the defender received the old C (1 coin, not 1.2)', (await balance(ME)) === devB0 - defCost3 + C);
await advance(DWIN);
{
  const wbBefore = await balance(watcherW.address);
  const stakeBefore = (await relayerView()).stake;
  await send(dev, F.address, expireData(bOld.b, bOld.cs, 1), 0n, 'expire claim challenged before the bond change');
  check('expire after the change: the watcher received old B + old C (3 coins, not 4.2)', (await balance(watcherW.address)) === wbBefore + B + C);
  check('expire after the change: the relayer lost the old B (2 coins) of stake', (await relayerView()).stake === stakeBefore - B);
}
await send(dev, F.address, finalizeData(bOld.b, bOld.cs), 0n, 'finalize batch from before the bond change');
check('finalize of the old batch frees its old B: only the new batch\'s 3 coins stay locked', (await relayerView()).locked === NEW.B);
{
  const r0 = await balance(newHonest.recipient);
  await send(dev, F.address, finalizeData(bNew.b, bNew.cs), 0n, 'finalize batch from after the bond change');
  check('finalize of the new batch: recipient paid denomination - fee; nothing locked', (await balance(newHonest.recipient)) - r0 === DENOM - feeOf(5000) && (await relayerView()).locked === 0n);
}
check('relayer at the end: stake 164 coins (three expiries of 2 coins), missing-proof count 1',
  await (async () => { const v = await relayerView(); return v.stake === 164n * COIN && v.missing === 1n; })());

// ---------------------------------------------------------------- finalize in parts, refused payouts, collect

console.log('\nfinalize in parts and refused payouts');
const helperSrc = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
/// Refuses every coin until its owner accepts.
contract Refuser {
    address immutable owner = msg.sender;
    bool public accepting;
    function setAccepting(bool a) external { require(msg.sender == owner); accepting = a; }
    receive() external payable { require(accepting, "refused"); }
}
/// A watcher that is a contract: forwards a call with value and refuses coins until its owner accepts.
contract WatcherContract {
    address immutable owner = msg.sender;
    bool public accepting;
    function setAccepting(bool a) external { require(msg.sender == owner); accepting = a; }
    function act(address to, bytes calldata data) external payable {
        require(msg.sender == owner);
        (bool ok, bytes memory r) = to.call{value: msg.value}(data);
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
    }
    receive() external payable { require(accepting, "refused"); }
}
/// Burns all the gas it is given, then fails.
contract Burner {
    receive() external payable { while (true) {} }
}`;
const helperOut = JSON.parse(solc.compile(JSON.stringify({
  language: 'Solidity', sources: { 'Helpers.sol': { content: helperSrc } },
  settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', outputSelection: { '*': { '*': ['evm.bytecode.object', 'abi'] } } },
})));
if ((helperOut.errors || []).some((e) => e.severity === 'error')) throw new Error('helper contracts do not compile');
const helper = (name) => ({ code: '0x' + helperOut.contracts['Helpers.sol'][name].evm.bytecode.object, iface: new ethers.Interface(helperOut.contracts['Helpers.sol'][name].abi) });
async function deployHelper(name, label) {
  const h = helper(name);
  const { r } = await send(dev, null, h.code, 0n, label);
  return { address: ethers.getAddress(r.contractAddress), iface: h.iface };
}
const watcherC = await deployHelper('WatcherContract', 'deploy watcher contract that refuses coins');
const owedTopic = ethers.id('PayoutOwed(address,uint256)');
const owedLogs = (r) => r.logs.filter((l) => l.topics[0] === owedTopic).map((l) => ({ who: ethers.getAddress('0x' + l.topics[1].slice(26)), amount: uintAt(l.data, 0) }));
const collectGas = [];

// A claim for a contract must be fronted, so the contracts below get their code only after the claim, at the addresses they
// will have.
const devNonce = async () => Number(await rpc.request({ method: 'eth_getTransactionCount', params: [dev.address, 'latest'] }));
const nextHelpers = async (n) => { const from = await devNonce(); return Array.from({ length: n }, (_, i) => ethers.getCreateAddress({ from: dev.address, nonce: from + i })); };
const [refuserAt] = await nextHelpers(1);

// Batch P (mode PQ, not fronted): claim 1 pays a contract that refuses; claim 2 is disputed late in the window.
const pClaims = [
  claimFor(notes[85], { mode: MODE.PQ }),
  claimFor(notes[86], { mode: MODE.PQ, feeUnits: 5000, recipient: refuserAt }),
  claimFor(notes[87], { mode: MODE.PQ }),
  claimFor(notes[88], { mode: MODE.PQ, feeUnits: 5000 }),
];
await send(relayerW, F.address, claimBatchData(pClaims, false), 0n, 'claimBatch 4 not fronted, mode PQ (finalize in parts)', { claims: 4, fronted: false });
const bP = { b: ++batchId, cs: pClaims };
const refuser = await deployHelper('Refuser', 'deploy recipient contract that refuses coins');
if (refuser.address !== refuserAt) throw new Error('the recipient contract is at another address');
await refused('a contract as recipient, not fronted', F.address, claimBatchData([claimFor(notes[87], { mode: MODE.PQ, recipient: watcherC.address })], false), 'A contract must be paid at once', { from: relayerW.address });
// Batch Q: one false claim, challenged by the watcher contract.
const qClaim = claimFor(null, { mode: MODE.PQ, keys: { pq: ethers.hexlify(ethers.randomBytes(16)), classic: ZERO16 } });
await send(relayerW, F.address, claimBatchData([qClaim], false), 0n, 'claimBatch 1 false claim, mode PQ (challenged by a contract)', { claims: 1, fronted: false });
const bQ = { b: ++batchId, cs: [qClaim] };
{
  const { row } = await send(dev, watcherC.address, watcherC.iface.encodeFunctionData('act', [F.address, challengeData(bQ.b, bQ.cs, 0, KIND.INVALID)]), cur.C,
    'challenge kind 1 by the watcher contract (false claim)', { kind: 1, batchClaims: 1 });
  challengeGas.push({ step: 'challenge kind 1 by the watcher contract', kind: 1, batchClaims: 1, l2: row.l2, calldataBytes: row.calldataBytes });
  const st = await claimState(bQ.b, 0);
  check('challenge through the watcher contract: the contract is the recorded challenger', st.who === BigInt(watcherC.address) && st.state === 1);
}
await advance(W - 3600);
await challenge(bP, 2, KIND.MISSING, 'challenge kind 2, claim 2 of batch P, an hour before the window ends');
await advance(3600);
await refused('finalize with a mask of only the disputed claim', F.address, finalizeData(bP.b, bP.cs, 1n << 2n), 'Nothing to finalize');
{
  const before = await Promise.all(pClaims.map((c) => balance(c.recipient)));
  const rb = await balance(relayerW.address);
  const { r, row } = await send(dev, F.address, finalizeData(bP.b, bP.cs), 0n, 'finalize batch P, all bits: 3 claims settle, the disputed one waits', { claims: 4, settled: 3 });
  finGas.push({ name: 'batch P: 4 claims, 3 settled (one refused payout), one disputed', claims: 4, fronted: false, l2: row.l2, calldataBytes: row.calldataBytes });
  const after = await Promise.all(pClaims.map((c) => balance(c.recipient)));
  check('finalize in parts: claims 0 and 3 paid denomination - fee right after the window', after[0] - before[0] === DENOM && after[3] - before[3] === DENOM - feeOf(5000));
  check('finalize in parts: the disputed claim 2 is not paid and its note not spent',
    after[2] === before[2] && uintAt(await call(F.address, sel('isSpent(uint32[9])') + pq.nullifierOf(prover, notes[87].pq, F.pCtx).map(word).join(''))) === 0n);
  check('finalize in parts: batch(P) settled mask 0b1011, not done', await (async () => { const v = await batchView(bP.b); return v.settled === 0b1011 && !v.done && v.open === 1; })());
  check('refused payout: the contract got nothing; owed(contract) = denomination - fee; event PayoutOwed',
    after[1] === 0n && (await owedOf(refuser.address)) === DENOM - feeOf(5000) && same(owedLogs(r).map((x) => [x.who, String(x.amount)]), [[refuser.address, String(DENOM - feeOf(5000))]]));
  check('refused payout: the relayer still received both fees (claims 1 and 3)', (await balance(relayerW.address)) - rb === 2n * feeOf(5000));
  check('refused payout: claim 1 is settled and its note spent', uintAt(await call(F.address, sel('isSpent(uint32[9])') + pq.nullifierOf(prover, notes[86].pq, F.pCtx).map(word).join(''))) === 1n);
}
await refused('finalize claims already settled ("Nothing to finalize")', F.address, finalizeData(bP.b, bP.cs, 0b1011n), 'Nothing to finalize');
await refused('collect while the contract still refuses', F.address, collectData(refuser.address), 'Native transfer failed');
await refused('collect for an address owed nothing', F.address, collectData(randomAddress()), 'Nothing owed');
// The watcher contract's claim expires: its B + C is owed.
{
  const stake0 = (await relayerView()).stake;
  const { r, row } = await send(dev, F.address, expireData(bQ.b, bQ.cs, 0), 0n, 'expire, challenger is a contract that refuses', { kind: 1, batchClaims: 1 });
  expireGas.push({ kind: 1, batchClaims: 1, challenger: 'contract that refuses', l2: row.l2, calldataBytes: row.calldataBytes });
  check('expire with a refusing challenger: the call goes through; owed(watcher contract) = B + C (3 + 1.2 coins); event PayoutOwed',
    (await owedOf(watcherC.address)) === cur.B + cur.C && (await balance(watcherC.address)) === 0n && owedLogs(r).length === 1);
  check('expire with a refusing challenger: the relayer lost B; batch Q done', (await relayerView()).stake === stake0 - cur.B && (await batchView(bQ.b)).done);
}
// The disputed claim is defended, then finalized on its own.
await send(dev, F.address, await defendData(bP.b, bP.cs, 2, MODE.PQ), 0n, 'defend claim 2 of batch P (STARK only)');
{
  const r0 = await balance(pClaims[2].recipient);
  const { row } = await send(dev, F.address, finalizeData(bP.b, bP.cs, 1n << 2n), 0n, 'finalize batch P, mask of claim 2 only', { claims: 4, settled: 1 });
  finGas.push({ name: 'batch P: the disputed claim, later, mask 0b0100', claims: 4, fronted: false, l2: row.l2, calldataBytes: row.calldataBytes });
  check('finalize later: the defended claim 2 paid; batch P done, settled 0b1111', (await balance(pClaims[2].recipient)) - r0 === DENOM && await (async () => { const v = await batchView(bP.b); return v.done && v.settled === 15; })());
}
await refused('finalize batch P again', F.address, finalizeData(bP.b, bP.cs), 'Batch already finalized');
// The contracts accept; collect pays them.
await send(dev, refuser.address, refuser.iface.encodeFunctionData('setAccepting', [true]), 0n, 'recipient contract accepts coins');
await send(dev, watcherC.address, watcherC.iface.encodeFunctionData('setAccepting', [true]), 0n, 'watcher contract accepts coins');
for (const [label, who, amount] of [['recipient contract', refuser.address, DENOM - feeOf(5000)], ['watcher contract', watcherC.address, cur.B + cur.C]]) {
  const { row } = await send(watcherW, F.address, collectData(who), 0n, `collect for the ${label}, sent by a third party`);
  collectGas.push({ who: label, l2: row.l2, calldataBytes: row.calldataBytes });
  check(`collect for the ${label}: it received what was owed (${ethers.formatEther(amount)} coins); owed now 0`, (await balance(who)) === amount && (await owedOf(who)) === 0n);
  await refused(`collect for the ${label} again`, F.address, collectData(who), 'Nothing owed');
}

// Worst case: 32 recipients that burn all the payout gas and refuse.
console.log('\nworst case');
const burners = await nextHelpers(32);
const wClaims = burners.map((addr, i) => claimFor(notes[89 + i], { mode: MODE.PQ, recipient: addr }));
await send(relayerW, F.address, claimBatchData(wClaims, false), 0n, 'claimBatch 32 not fronted, mode PQ, recipients burn gas', { claims: 32, fronted: false });
const bW = { b: ++batchId, cs: wClaims };
for (const [i, at] of burners.entries()) if ((await deployHelper('Burner', `deploy burner ${i}`)).address !== at) throw new Error('a burner is at another address');
await advance(W);
{
  const { r, row } = await send(dev, F.address, finalizeData(bW.b, bW.cs), 0n, 'finalize 32 claims, every recipient burns the payout gas and refuses', { claims: 32, fronted: false });
  finGas.push({ name: '32 not fronted, every recipient burns the payout gas and refuses', claims: 32, fronted: false, l2: row.l2, calldataBytes: row.calldataBytes });
  check('worst case: finalize of 32 goes through below 32M gas', BigInt(row.l2) < TX_GAS_LIMIT, String(row.l2));
  const owed = await Promise.all(burners.map(owedOf));
  check('worst case: 32 PayoutOwed events; owed(burner) = one denomination each; batch done',
    owedLogs(r).length === 32 && owed.every((x) => x === DENOM) && (await batchView(bW.b)).done);
}
check('relayer at the very end: nothing locked', (await relayerView()).locked === 0n);

// ---------------------------------------------------------------- summary

const stat = (xs) => ({ n: xs.length, min: Math.min(...xs), max: Math.max(...xs) });
const summary = {
  summary: true, chainId: String(CHAIN), pool: F.address, registry, hasher,
  deposit: { emptyPool: stat(depositGas.empty), poolWithNotes: stat(depositGas.withNotes), firstThreeWithNotes: depositGas.withNotes.slice(0, 3) },
  claimBatch: claimGas, falseClaimBatch: { l2: falseRow.l2, calldataBytes: falseRow.calldataBytes }, pqClaimBatch: { l2: pqRow.l2, calldataBytes: pqRow.calldataBytes },
  finalize: finGas, challenge: challengeGas, expire: expireGas, collect: collectGas,
  defend: rows.filter((r) => typeof r.step === 'string' && r.step.startsWith('defend ')).map((r) => ({ step: r.step, l2: r.l2, calldataBytes: r.calldataBytes })),
};
rows.push(summary);
console.log(JSON.stringify(summary));
if (OUT) writeFileSync(OUT, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
console.log(`${rows.filter((r) => 'check' in r).length - failed} checks passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
