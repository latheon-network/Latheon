// Path C end to end on a LOCAL Nitro dev chain (nitro-node v3.13.0 --dev): wallet, relayer and watcher, all through
// pq/sdk's `fast` module (src/fast.js). The wallet builds both proofs (V8.1 classic part: withdraw_v7, committed
// development keys, WithdrawVerifierV7; post-quantum part: pq/sdk, stage 2 verifier), the claim with
// `fast.encodeClaim` and the entry with `fast.proofEntry`; the relayer sends `fast.calldata.claimBatch` and
// publishes entries to a mirror (a local HTTP server, `fast.publishEntry`); a watcher asks `FastPool.plan` what to
// do for the batch, finding entries with `fast.fetchEntry`, and sends exactly what it proposes.
//
// One batch of four claims:
//   k = 0  honest, entry published: plan proposes nothing until the window ends, then finalize;
//   k = 1  honest note, entry published with a corrupted STARK proof: challenge of kind 1, then expire;
//   k = 2  honest note, no entry: nothing during the grace period, then challenge of kind 2; after the window, once
//          the wallet publishes its entry, defend (the relayer's public count goes up by one), then finalize on its own;
//   k = 3  honest, entry published, challenged by a third party: defend.
// finalize(b, claims, mask) settles claims 0 and 3 right after the window, while claim 2 is still disputed.
// Checks each plan against the expected actions, sends them, and records L2 gas.
//
// Local measurement only: nothing here touches the test chain, its server or a live contract.
// Time: with WARP=1 the script sets the machine's clock forward (`date -s`, needs root), mines one block and sets
// it back; a Nitro --dev sequencer never stamps a block earlier than the last one. Throw-away machine only.
//
//   (cd pq/pool && tools/build.sh)
//   (cd pq/latheon-pq && RUSTFLAGS="-C target-feature=+simd128" cargo build --release --lib --target wasm32-unknown-unknown)
//   (cd test/native-v8 && npm ci)        # ethers, snarkjs, poseidon-lite, solc 0.8.39 for the classic part
//   NODE_PATH=test/native-v8/node_modules WARP=1 node pq/sdk/test/e2e-fast-watcher.mjs [results.jsonl]
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import * as pq from '../src/index.js';
import { createServer } from 'node:http';

const require = createRequire(import.meta.url);
const { ethers } = require('ethers');
const solc = require('solc');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
const v8 = require(path.join(ROOT, 'sdk', 'src', 'poseidon.js'));
const v8tree = require(path.join(ROOT, 'sdk', 'src', 'merkleTree.js'));
const v8prove = require(path.join(ROOT, 'sdk', 'src', 'prove.js'));

if (process.env.WARP !== '1') throw new Error('This run needs WARP=1 (the 18-hour windows).');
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
const griefW = ethers.Wallet.createRandom().connect(provider); // a third party who challenges an honest claim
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


const { fast } = pq;
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------- deploy

console.log(`Local Nitro dev chain ${RPC}, chain id ${CHAIN}, deployer ${ME}`);
const pqVerifier = await deployStylus('verifier', {}, 'post-quantum verifier (stage 2)');
const { r: g16r } = await send(dev, null, compile('WithdrawVerifierV7.sol', 'WithdrawVerifierV7'), 0n, 'deploy WithdrawVerifierV7 (V8.1)');
const classicVerifier = ethers.getAddress(g16r.contractAddress);
const { r: hr } = await send(dev, null, compile('PoseidonT3.sol', 'PoseidonT3'), 0n, 'deploy PoseidonT3');
const hasher = ethers.getAddress(hr.contractAddress);
const registry = await deployStylus('hybrid-registry', { 0: BigInt(pqVerifier), 1: BigInt(classicVerifier), 2: MODE.BOTH, 3: BigInt(ME), 4: WEEK, 36: C, 37: B, 38: M }, 'hybrid registry (C, B, M)');
const poolAddr = await deployStylus('hybrid', { 0: DENOM, 1: BigInt(registry), 2: BigInt(ME), 3: CHAIN, 10: BigInt(hasher), 96: W, 97: DWIN }, 'hybrid pool (fast path on)');
const cZeros = v8.computeZeroCascade(20);
const P = { address: poolAddr, cLeaves: [], pqTree: new pq.Tree(prover), notes: [] };
P.cCtx = uintAt(await call(poolAddr, sel('classicCtx()')));
P.pCtx = digestAt(await call(poolAddr, sel('ctx()')));
console.log({ pqVerifier, classicVerifier, hasher, registry, pool: poolAddr });

// ---------------------------------------------------------------- deposits

function newNote() {
  const sk = v8.randomFieldElement(), vk = v8.randomFieldElement();
  const p = { spend: pq.randomDigest(), view: pq.randomDigest() };
  return { classic: { sk, vk, commitment: v8.computeCommitmentV8(sk, vk) }, pq: { ...p, commitment: pq.commitmentOf(prover, p) } };
}
const depositGas = [];
const N = 6;
for (let i = 0; i < N; i++) {
  const n = newNote();
  const { row } = await send(dev, poolAddr, sel('deposit(uint256,uint32[9])') + word(n.classic.commitment) + n.pq.commitment.map(word).join(''), DENOM, `deposit ${i}`, { leafIndex: i });
  depositGas.push(row.l2);
  n.index = i;
  P.notes.push(n);
  P.cLeaves.push(n.classic.commitment);
  P.pqTree.insert(n.pq.commitment);
}
const LAST = N - 1;
check(`${N} deposits: pool roots equal both SDK trees`,
  uintAt(await call(poolAddr, sel('classicRoot()'))) === (v8tree.buildTreeLevels(P.cLeaves, cZeros)[20][0]) && same(digestAt(await call(poolAddr, sel('currentRoot()'))), P.pqTree.root()));

// ---------------------------------------------------------------- relayer

console.log('\nrelayer');
await send(dev, relayerW.address, '0x', 20n * COIN);
await send(dev, watcherW.address, '0x', 10n * COIN);
await send(dev, griefW.address, '0x', 5n * COIN);
await send(relayerW, poolAddr, sel('registerRelayer(string)') + enc(['string'], ['http://127.0.0.1/mirror']), 0n, 'registerRelayer');
await send(relayerW, poolAddr, sel('stake()'), 10n * COIN, 'stake (10 coins)');
const RELAYER_INDEX = Number(uintAt(await call(poolAddr, sel('relayerIndex(address)') + enc(['address'], [relayerW.address]))));
check('relayer registered with index 1', RELAYER_INDEX === 1);
const relayerView = async () => {
  const r = await call(poolAddr, sel('relayer(uint256)') + word(RELAYER_INDEX));
  return { stake: uintAt(r, 1), locked: uintAt(r, 2), vault: uintAt(r, 3), missing: uintAt(r, 4) };
};

// ---------------------------------------------------------------- a mirror (local HTTP, POST /claims, GET /claims/{id}.json)

const mirrorStore = new Map();
const server = createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/claims') {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      try {
        const e = JSON.parse(body);
        mirrorStore.set(fast.claimId(prover, e.claim), e);
        res.writeHead(200).end('{}');
      } catch {
        res.writeHead(400).end();
      }
    });
    return;
  }
  const m = req.method === 'GET' && /^\/claims\/(0x[0-9a-f]{64})\.json$/.exec(req.url);
  if (m && mirrorStore.has(m[1])) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(mirrorStore.get(m[1])));
  res.writeHead(404).end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const MIRROR = `http://127.0.0.1:${server.address().port}`;

// ---------------------------------------------------------------- wallet: proofs, claims, entries

console.log('\nwallet');
const feeOf = (units) => (DENOM * BigInt(units)) / 1_000_000n;
const classicRoot = uintAt(await call(poolAddr, sel('classicRoot()')));
async function walletClaim(n, feeUnits) {
  const recipient = ethers.Wallet.createRandom().address;
  const pqNullifier = pq.nullifierOf(prover, n.pq, P.pCtx);
  const classicNullifier = v8.computeNullifierHashV81(n.classic.sk, n.classic.vk, P.cCtx);
  const claim = fast.encodeClaim(prover, { pqNullifier, classicNullifier, index: LAST, recipient, feeUnits, relayerIndex: RELAYER_INDEX, reference: ethers.hexlify(ethers.randomBytes(16)) });
  const ext = fast.claimExt(claim, { relayer: relayerW.address.toLowerCase(), denomination: DENOM, chainId: CHAIN });
  // classic proof (withdraw_v7) for this ext
  const levels = v8tree.buildTreeLevels(P.cLeaves, cZeros);
  const mp = v8tree.getMerklePath(levels, n.index, cZeros);
  const input = v8prove.buildWithdrawInputV8({ spendKey: n.classic.sk, viewKey: n.classic.vk, pathElements: mp.pathElements, pathIndices: mp.pathIndices,
    root: mp.root, ctx: P.cCtx, nullifierV81: true, recipient: ext.recipient, relayer: ext.relayer, fee: ext.fee, paymentRef: ext.paymentRef, destChainId: ext.destChainId });
  const cp = await v8prove.proveWithdraw(input, circuit);
  const cpub = cp.pubSignals.map(BigInt);
  const words = [...cp.pA, ...cp.pB[0], ...cp.pB[1], ...cp.pC].map(BigInt);
  // post-quantum proof for the same ext
  const ext9 = pq.extDataHashOf(prover, ext);
  const pr = prover.prove(pq.STATEMENT.WITHDRAW, [...n.pq.spend, ...n.pq.view, ...P.pqTree.path(n.index).flat(), n.index, ...P.pCtx, ...ext9]);
  check(`wallet: classic proof's nullifier and root match the claim (note ${n.index})`, cpub[1] === classicNullifier && cpub[0] === classicRoot);
  check(`wallet: post-quantum proof's nullifier matches the claim (note ${n.index})`, sameJson(pr.public[1].map(Number), pqNullifier.map(Number)));
  const entry = fast.proofEntry({ claim, classicRoot: cpub[0], classicNullifier: cpub[1], root: pr.public[0], nullifier: pr.public[1],
    classicProof: ethers.concat(words.map((w) => ethers.toBeHex(w, 32))), proof: pr.proof });
  return { claim, entry, recipient, feeUnits };
}
const A = await walletClaim(P.notes[0], 0);
const Bc = await walletClaim(P.notes[1], 2500);
const Cm = await walletClaim(P.notes[2], 5000);
const Dg = await walletClaim(P.notes[3], 0);
// the entry for claim 1 carries a corrupted STARK proof (one byte flipped in the middle)
{
  const p = ethers.getBytes(Bc.entry.proof);
  p[p.length >> 1] ^= 0x01;
  Bc.badEntry = { ...Bc.entry, proof: ethers.hexlify(p) };
}
const cs = [A, Bc, Cm, Dg];
const claims = ethers.concat(cs.map((x) => x.claim));
check('claim bytes: four 78-byte claims; claimExtDataHash on chain equals fast.extKeccak for each',
  ethers.getBytes(claims).length === 4 * 78 && await (async () => {
    for (const x of cs) {
      const onChain = await call(poolAddr, sel('claimExtDataHash(bytes)') + enc(['bytes'], [x.claim]));
      const ext = fast.claimExt(x.claim, { relayer: relayerW.address.toLowerCase(), denomination: DENOM, chainId: CHAIN });
      if (onChain !== ethers.hexlify(fast.extKeccak(prover, ext))) return false;
    }
    return true;
  })());

// ---------------------------------------------------------------- relayer: claimBatch and its entries

console.log('\nclaimBatch');
const cbData = fast.calldata.claimBatch(prover, claims, false);
const { row: cbRow } = await send(relayerW, poolAddr, cbData, 0n, 'claimBatch 4 claims, not fronted (fast.calldata.claimBatch)', { claims: 4 });
check('relayer: 4 pending claims lock 4 x B (8 coins)', (await relayerView()).locked === 4n * B);
const published = [];
for (const e of [A.entry, Bc.badEntry, Dg.entry]) published.push((await fast.publishEntry([MIRROR], e)).length === 1);
check('relayer published 3 entries to the mirror (claim 1 with the corrupted proof; none for claim 2)', published.every(Boolean) && mirrorStore.size === 3);

// ---------------------------------------------------------------- watcher

const pool = await fast.FastPool.connect({ rpc, prover, address: poolAddr });
check('FastPool.connect: denomination, registry, W and D read from the pool', pool.denomination === DENOM && pool.registry === registry.toLowerCase() && pool.window === W && pool.defenceWindow === DWIN);
const events = await pool.batches(0);
check('FastPool.batches: one ClaimBatch event with the four claims', events.length === 1 && events[0].batch === 1 && events[0].claims === ethers.hexlify(claims).toLowerCase());
const ev = events[0];
const findEntry = (c) => fast.fetchEntry(prover, [MIRROR], c);
const gas = [];
const summary = (acts) => acts.map((a) => ({ action: a.action, ...(a.k !== undefined ? { k: a.k } : {}), ...(a.kind ? { kind: a.kind } : {}), ...(a.mask !== undefined ? { mask: a.mask } : {}) }));
async function plan(label, expected) {
  const now = await chainTime();
  const acts = await pool.plan(ev, { findEntry, now });
  check(`plan ${label}: ${JSON.stringify(expected)}`, sameJson(summary(acts), expected), JSON.stringify(summary(acts)));
  return acts;
}
async function sendAction(signer, a, step) {
  const { row, cost } = await send(signer, poolAddr, a.data, a.value ?? 0n, step, { action: a.action, k: a.k, kind: a.kind, mask: a.mask });
  gas.push({ step, action: a.action, k: a.k, kind: a.kind, mask: a.mask, l2: row.l2, calldataBytes: row.calldataBytes });
  return cost;
}
const claimState = (k) => pool.claimState(1, k);

console.log('\nwatcher');
let acts = await plan('right after the claim', [{ action: 'challenge', k: 1, kind: 1 }]);
check('plan: the kind-1 challenge carries the bond C and the reason', acts[0].value === C && acts[0].reason === 'invalid proof', `${acts[0].value} ${acts[0].reason}`);
let wb = await balance(watcherW.address);
let cost = await sendAction(watcherW, acts[0], 'challenge kind 1, claim 1 (corrupted proof), as planned');
check('challenge kind 1: watcher paid C; claim 1 CHALLENGED, kind 1', (await balance(watcherW.address)) === wb - cost - C && await (async () => { const s = await claimState(1); return s.state === 1 && s.kind === 1; })());
const wbStart = wb;
let watcherCosts = cost;

await plan('after the kind-1 challenge, within the grace period', []);

// a third party challenges the honest claim 3
const griefData = fast.calldata.challenge(prover, 1, claims, 3, fast.KIND.INVALID);
await send(griefW, poolAddr, griefData, C, 'challenge kind 1, claim 3 (honest), by a third party', { k: 3, kind: 1 });
acts = await plan('after the third party\'s challenge', [{ action: 'defend', k: 3 }]);
let db = await balance(ME);
cost = await sendAction(dev, acts[0], 'defend claim 3, as planned (V8.1 Groth16 and STARK)');
check('defend claim 3: passes on chain, the defender received C, claim DEFENDED', (await balance(ME)) === db - cost + C && (await claimState(3)).state === 2);
check('defend claim 3 (kind 1): the missing-proof count stays 0', (await relayerView()).missing === 0n);

await advance(600);
acts = await plan('after the 10-minute grace period', [{ action: 'challenge', k: 2, kind: 2 }]);
check('plan: the kind-2 challenge carries the bond M', acts[0].value === M);
wb = await balance(watcherW.address);
cost = await sendAction(watcherW, acts[0], 'challenge kind 2, claim 2 (no entry), as planned');
watcherCosts += cost;
check('challenge kind 2: watcher paid M; claim 2 CHALLENGED, kind 2', (await balance(watcherW.address)) === wb - cost - M && (await claimState(2)).kind === 2);
await plan('after the kind-2 challenge, entry still missing', []);

console.log('\nafter 18 hours');
await advance(W - 600);
// Claim 2's challenge came 10 minutes after the others, so its defence window is still open.
acts = await plan('after the window: expire claim 1 and finalize claims 0 and 3 without waiting for claim 2',
  [{ action: 'expire', k: 1 }, { action: 'finalize', mask: 0b1001 }]);
wb = await balance(watcherW.address);
const stake0 = (await relayerView()).stake;
await sendAction(dev, acts[0], 'expire claim 1, as planned');
check('expire claim 1: the watcher received B + C (3 coins), the relayer lost B of stake', (await balance(watcherW.address)) === wb + B + C && (await relayerView()).stake === stake0 - B);
let before = await Promise.all(cs.map((x) => balance(x.recipient)));
await sendAction(dev, acts[1], 'finalize claims 0 and 3 (mask 0b1001), as planned');
let after = await Promise.all(cs.map((x) => balance(x.recipient)));
check('finalize in parts: claims 0 and 3 paid denomination - fee; claims 1 and 2 nothing',
  [0, 3].every((i) => after[i] - before[i] === DENOM - feeOf(cs[i].feeUnits)) && after[1] === before[1] && after[2] === before[2]);
check('finalize in parts: batch settled mask 0b1011 (claim 1 by the expiry), not done, claim 2 still disputed',
  await (async () => { const v = await pool.batch(1); return v.settled === 0b1011 && !v.done && v.open === 1; })());
await plan('after that, claim 2\'s entry still missing', []);

// the wallet publishes its own entry for claim 2
check('wallet published its entry for claim 2 to the mirror', (await fast.publishEntry([MIRROR], Cm.entry)).length === 1);
acts = await plan('after the wallet published claim 2\'s entry', [{ action: 'defend', k: 2 }]);
db = await balance(ME);
cost = await sendAction(dev, acts[0], 'defend claim 2, as planned (V8.1 Groth16 and STARK)');
check('defend claim 2: passes on chain, the defender received M, claim DEFENDED', (await balance(ME)) === db - cost + M && (await claimState(2)).state === 2);
check('defend claim 2 (kind 2): the missing-proof count went from 0 to 1', (await relayerView()).missing === 1n);
acts = await plan('after the defence of claim 2', [{ action: 'finalize', mask: 0b0100 }]);
before = await Promise.all(cs.map((x) => balance(x.recipient)));
const rb = await balance(relayerW.address);
await sendAction(dev, acts[0], 'finalize claim 2 (mask 0b0100), as planned');
after = await Promise.all(cs.map((x) => balance(x.recipient)));
check('finalize later: claim 2 paid denomination - fee; the relayer received its fee', after[2] - before[2] === DENOM - feeOf(5000) && (await balance(relayerW.address)) - rb === feeOf(5000));
check('batch done, settled 0b1111; nothing locked; stake 8 coins (10 less one B)', await (async () => {
  const v = await pool.batch(1), r = await relayerView();
  return v.done && v.settled === 15 && r.locked === 0n && r.stake === 8n * COIN;
})());
check('watcher overall: paid C and M, got back B + C; the defended M went to the defender (gas aside)',
  (await balance(watcherW.address)) === wbStart - watcherCosts - C - M + B + C);
await plan('after finalization', []);
// the expired claim's note is free again: its keys can be claimed anew
check('claim 1\'s keys are free again after the expiry: isSpent and isClassicSpent false',
  uintAt(await call(poolAddr, sel('isSpent(uint32[9])') + pq.nullifierOf(prover, P.notes[1].pq, P.pCtx).map(word).join(''))) === 0n &&
  uintAt(await call(poolAddr, sel('isClassicSpent(uint256)') + word(v8.computeNullifierHashV81(P.notes[1].classic.sk, P.notes[1].classic.vk, P.cCtx)))) === 0n);
server.close();

// ---------------------------------------------------------------- summary

const out = {
  summary: true, chainId: String(CHAIN), pool: poolAddr, registry, hasher,
  deposit: { first: depositGas[0], next: { min: Math.min(...depositGas.slice(1)), max: Math.max(...depositGas.slice(1)) } },
  claimBatch: { claims: 4, l2: cbRow.l2, calldataBytes: cbRow.calldataBytes }, watcherActions: gas,
};
rows.push(out);
console.log(JSON.stringify(out));
if (OUT) writeFileSync(OUT, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
console.log(`${rows.filter((r) => 'check' in r).length - failed} checks passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
