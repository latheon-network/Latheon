// The payment relayer (pq/relayer/pay.mjs) on a LOCAL Nitro dev chain (nitro-node v3.13.0 --dev): shop, buyer and
// relayer talk over HTTP, with real contracts and REAL proofs of both kinds in every payment.
//
//   1. the shop leaves a signed order, the buyer loads it by its hash, proves, pays; how long each step takes;
//   2. the same order from another wallet, and a payment with a damaged proof: refused, nothing sent;
//   3. a refund from the notes the shop received;
//   4. 40 outputs: the relayer needs two transactions;
//   5. a watcher challenges a payment: after a restart the relayer defends it from its store; a third party finds the
//      proofs at the relayer's URL; after the window the relayer takes its money back.
// Local measurement only: nothing here touches the test chain, its server or a live contract.
//
// Time: with WARP=1 the script sets the machine's clock forward (`date -s`, needs root), mines one block and sets it
// back. Throw-away machine only. Build steps: see e2e-hybrid-pay.mjs.
//
//   NODE_PATH=test/native-v8/node_modules WARP=1 node pq/sdk/test/e2e-pay-relayer.mjs [results.jsonl]
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import * as pq from '../src/index.js';
import { createPayRelayer, fileStore, handler } from '../../relayer/pay.mjs';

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
const W = 18 * 3600, DWIN = 18 * 3600, C = COIN, B = 2n * COIN, M = (8n * COIN) / 10n;
const WEEK = 7 * 24 * 3600;
const { fast, pay } = pq;
const { KIND, MODE } = fast;
const ARBWASM = '0x0000000000000000000000000000000000000071';
const TX_GAS_LIMIT = 32_000_000n;

const rpc = pq.httpProvider(RPC);
const provider = new ethers.JsonRpcProvider(RPC, undefined, { staticNetwork: true, batchMaxCount: 1 });
const dev = new ethers.Wallet(DEV_KEY, provider);
const relayerW = ethers.Wallet.createRandom().connect(provider);
const intruder = ethers.Wallet.createRandom().connect(provider);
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
const pqVerifier = await deployStylus('verifier', {}, 'post-quantum verifier');
const { r: g16r } = await send(dev, null, compile('WithdrawVerifierV7.sol', 'WithdrawVerifierV7'), 0n, 'deploy WithdrawVerifierV7');
const { r: hr } = await send(dev, null, compile('PoseidonT3.sol', 'PoseidonT3'), 0n, 'deploy PoseidonT3');
const registry = await deployStylus('hybrid-registry', { 0: BigInt(pqVerifier), 1: BigInt(g16r.contractAddress), 2: MODE.BOTH, 3: BigInt(ME), 4: WEEK, 36: C, 37: B, 38: M }, 'hybrid registry');
const SIZES = [100n, 50n, 10n, 1n];
const cZeros = v8.computeZeroCascade(20);
const pools = [];
for (const size of SIZES) {
  const address = await deployStylus('hybrid', { 0: size * COIN, 1: BigInt(registry), 2: BigInt(ME), 3: CHAIN, 10: BigInt(hr.contractAddress), 96: W, 97: DWIN }, `hybrid pool ${size}`);
  const p = { address, size, cLeaves: [], tree: new pq.Tree(prover), batches: 0 };
  p.cCtx = uintAt(await call(address, sel('classicCtx()')));
  p.pCtx = digestAt(await call(address, sel('ctx()')));
  pools.push(p);
}
const PAY = await deployStylus('hybrid-pay', { 0: SIZES.length, ...Object.fromEntries(pools.map((p, i) => [i + 1, BigInt(p.address)])) }, 'payment contract');
for (const p of pools) p.fast = await fast.FastPool.connect({ rpc, prover, address: p.address });
check('payment contract: four pools', uintAt(await call(PAY, sel('poolCount()'))) === 4n && uintAt(await call(PAY, sel('pools(uint256)') + word(3))) === BigInt(pools[3].address));

// The --dev chain funds one account with about 1,000 coins, so the relayer gets what this run fronts and locks, not
// more: fronts of 0 / 200 / 60 / 10 coins in pools 100 / 50 / 10 / 1 (with a margin) and at most 10 pending claims a
// pool (B = 2 each).
const FUND = [110n, 210n, 110n, 15n];
for (const [w, amount] of [[relayerW, 600n], [watcherW, 5n], [intruder, 2n]]) await send(dev, w.address, '0x', amount * COIN);
for (const [i, p] of pools.entries()) {
  await send(relayerW, p.address, sel('registerRelayer(string)') + enc(['string'], ['https://relayer.local/']));
  await send(relayerW, p.address, sel('stake()'), 25n * COIN);
  await send(relayerW, p.address, sel('fund()'), FUND[i] * COIN);
}

// ---------------------------------------------------------------- notes, outputs, proofs

const digest32 = (d) => d.flatMap((x) => word(x)).join('');
function newNote(pool) {
  const sk = v8.randomFieldElement(), vk = v8.randomFieldElement(), k = { spend: pq.randomDigest(), view: pq.randomDigest() };
  const n = { pool, sk, vk, classic: v8.computeCommitmentV8(sk, vk), pq: { ...k, commitment: pq.commitmentOf(prover, k) } };
  n.out = pay.encodeOutput({ pool, classic: n.classic, pq: n.pq.commitment });
  return n;
}
const notesFor = (amount) => pay.split(amount, SIZES).map(newNote);
/** Rebuilds the pools' trees from their Deposit events and checks them against the chain. */
const known = new Map();
async function sync() {
  const topic = ethers.id('Deposit(uint256,uint32[9],uint32,uint256)');
  for (const p of pools) {
    const logs = await rpc.request({ method: 'eth_getLogs', params: [{ address: p.address, fromBlock: '0x0', toBlock: 'latest', topics: [topic] }] });
    for (const l of logs.slice(p.cLeaves.length)) {
      const n = known.get(String(uintAt(l.data)));
      if (n) n.index = p.cLeaves.length;
      p.cLeaves.push(uintAt(l.data)); p.tree.insert(digestAt(l.data, 1));
    }
    const c = v8tree.buildTreeLevels(p.cLeaves, cZeros)[20][0] ?? cZeros[20];
    if (c !== uintAt(await call(p.address, sel('classicRoot()'))) || !same(p.tree.root(), digestAt(await call(p.address, sel('currentRoot()'))))) throw new Error('trees differ from the chain');
  }
}
const remember = (ns) => { for (const n of ns) known.set(String(n.classic), n); return ns; };
async function coin(pool) {
  const [n] = remember([newNote(pool)]);
  await send(dev, pools[pool].address, sel('deposit(uint256,uint32[9])') + word(n.classic) + digest32(n.pq.commitment), SIZES[pool] * COIN);
  return n;
}
const PAYER = () => ethers.hexlify(ethers.randomBytes(32));
/** What a buyer's wallet makes: all outputs in random order and, with `proofs`, the proof entry of every note. */
async function preparePayment(ins, outs, { proofs = false } = {}) {
  const outputs = pay.shuffle(outs.map((n) => n.out)), payerKey = PAYER();
  const reference = pay.paymentReference(prover, { chainId: CHAIN, contract: PAY, outputsHash: pay.outputsHash(prover, outputs), payerKey });
  const claims = [], entries = [];
  for (const n of ins.slice().sort((a, b) => a.pool - b.pool)) {
    const p = pools[n.pool], pqNullifier = pq.nullifierOf(prover, n.pq, p.pCtx), classicNullifier = v8.computeNullifierHashV81(n.sk, n.vk, p.cCtx);
    const claim = fast.encodeClaim(prover, { pqNullifier, classicNullifier, index: p.cLeaves.length - 1, recipient: PAY, relayerIndex: 1, reference: ethers.hexlify(reference) });
    claims.push({ pool: n.pool, claim });
    if (!proofs) continue;
    const ext = fast.claimExt(claim, { relayer: relayerW.address, denomination: p.size * COIN, chainId: CHAIN });
    const mp = v8tree.getMerklePath(v8tree.buildTreeLevels(p.cLeaves, cZeros), n.index, cZeros);
    const g = await v8prove.proveWithdraw(v8prove.buildWithdrawInputV8({ spendKey: n.sk, viewKey: n.vk, pathElements: mp.pathElements, pathIndices: mp.pathIndices, root: mp.root, ctx: p.cCtx, nullifierV81: true, ...ext }), circuit);
    const s = prover.prove(pq.STATEMENT.WITHDRAW, [...n.pq.spend, ...n.pq.view, ...p.tree.path(n.index).flat(), n.index, ...p.pCtx, ...pq.extDataHashOf(prover, ext)]);
    entries.push(fast.proofEntry({ claim, classicRoot: BigInt(g.pubSignals[0]), classicNullifier: BigInt(g.pubSignals[1]), root: s.public[0], nullifier: s.public[1],
      classicProof: '0x' + [...g.pA, ...g.pB[0], ...g.pB[1], ...g.pC].map((x) => word(BigInt(x))).join(''), proof: s.proof }));
  }
  return { claims, entries, outputs, payerKey };
}
const data = (x, now) => pay.payCalldata(prover, { ...x, now });
const outputState = async (o) => Number(uintAt(await call(PAY, sel('outputState(bytes32)') + ethers.keccak256(o).slice(2))));
const vaultOf = async (i) => uintAt(await call(pools[i].address, sel('relayer(uint256)') + word(1)), 3);
const inPool = async (n) => uintAt(await call(pools[n.pool].address, sel('classicCommitmentInPool(uint256)') + word(n.classic))) === 1n;

// ---------------------------------------------------------------- the relayer

for (const p of pools) await send(relayerW, p.address, sel('setOperator(address,bool)') + enc(['address', 'bool'], [PAY, true]));
const dir = mkdtempSync(path.join(os.tmpdir(), 'latheon-pay-'));
const startRelayer = () => createPayRelayer({ rpc, prover, contract: PAY, pools: pools.map((p) => p.address), signer: pq.devKeySigner(relayerW.privateKey, rpc, prover.keccak.bind(prover)), store: fileStore(dir), log: (m) => console.log('  relayer: ' + m) });
let relayer = await startRelayer();
const server = createServer((q, a) => handler(relayer)(q, a));
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const URL0 = `http://127.0.0.1:${server.address().port}`;
const post = async (u, b) => { const r = await fetch(URL0 + u, { method: 'POST', body: JSON.stringify(b) }); return { status: r.status, ...(await r.json()) }; };
// Read through the plain RPC: ethers' provider answers the same request from a cache for 250 ms, so a payment faster
// than that read as 0 transactions.
const nonceOf = async () => Number(await rpc.request({ method: 'eth_getTransactionCount', params: [relayerW.address, 'latest'] }));
const recover = (digest, sig) => ethers.recoverAddress(digest, ethers.hexlify(sig)).toLowerCase();
const pair = () => { const k = new ethers.SigningKey(ethers.randomBytes(32)); return pq.onetime.oneTimeKey(prover, ethers.randomBytes(32), { address: ethers.computeAddress(k.publicKey).toLowerCase(), sign: async (d) => k.sign(d).serialized }); };
/** The shop's page: notes for the price, a signed order at the relayer. Returns what the QR code carries. */
async function makeOrder(price) {
  const notes = remember(notesFor(price)), k = pair();
  const text = pay.encodeOrder({ chainId: CHAIN, contract: PAY, price, time: Math.floor(Date.now() / 1000), outputs: notes.map((n) => n.out), key: k.key });
  const r = await post('/orders', await pay.signOrder(text, k));
  if (r.status !== 200) throw new Error(r.error);
  return { notes, qr: { hash: r.hash, price } };
}
/** The buyer's wallet: loads the order, checks it, proves. */
async function buy(qr, ins) {
  const signed = await (await fetch(`${URL0}/orders/${qr.hash}`)).json();
  const o = pay.readSignedOrder(prover, signed, { ...qr, chainId: CHAIN, contract: PAY, denominations: SIZES, recover });
  const spent = ins.reduce((s, n) => s + SIZES[n.pool], 0n), change = spent > BigInt(qr.price) ? remember(notesFor(spent - BigInt(qr.price))) : [];
  const t = performance.now(), x = await preparePayment(ins, [...o.outputs.map((out) => ({ out })), ...change], { proofs: true });
  return { change, ms: Math.round(performance.now() - t), body: { claims: x.claims.map((c) => ({ pool: c.pool, claim: ethers.hexlify(c.claim) })), entries: x.entries, outputs: x.outputs.map((v) => ethers.hexlify(v)), payerKey: x.payerKey } };
}
async function timedPay(body, step, extra = {}) {
  const n = await nonceOf(), t = performance.now(), r = await post('/pay', body), ms = Math.round(performance.now() - t);
  const row = { step, status: r.status, state: r.state, ms, transactions: (await nonceOf()) - n, bodyBytes: JSON.stringify(body).length, ...extra, ...(r.error ? { error: r.error } : {}) };
  rows.push(row); console.log(JSON.stringify(row));
  return { ...r, sent: row.transactions };
}

console.log('\n1. order and payment');
const a = await coin(1), b = await coin(1);
await sync();
const first = await makeOrder(37), p1 = await buy(first.qr, [a]);
const r1 = await timedPay(p1.body, 'pay 37 of 50 through the relayer', { proofMs: p1.ms });
check('paid in one transaction', r1.status === 200 && r1.state === 'paid' && r1.sent === 1);
check('the shop sees all its notes, the buyer its change', (await Promise.all([...first.notes, ...p1.change].map(inPool))).every(Boolean));

console.log('\n2. refusals');
const pAgain = await buy(first.qr, [b]);
const again = await timedPay(pAgain.body, 'the same order from another wallet', { proofMs: pAgain.ms });
check('refused, nothing sent', again.status === 422 && /already paid/.test(again.error) && again.sent === 0);
await sync();
const second = await makeOrder(50), good = await buy(second.qr, [b]);
for (const [name, change] of [['STARK', (e) => { const v = ethers.getBytes(e.proof); v[v.length - 100] ^= 1; e.proof = ethers.hexlify(v); }], ['classic', (e) => { const v = ethers.getBytes(e.classicProof); v[31] ^= 1; e.classicProof = ethers.hexlify(v); }]]) {
  const body = structuredClone(good.body); change(body.entries[0]);
  const r = await timedPay(body, `a damaged ${name} proof`);
  check(`a damaged ${name} proof is refused, nothing sent`, r.status === 422 && /not valid/.test(r.error) && r.sent === 0, r.error);
}
check('the undamaged one is paid', (await timedPay(good.body, 'pay 50 of 50, no change', { proofMs: good.ms })).state === 'paid');

console.log('\n3. refund');
await sync();
const refund = await makeOrder(20), p3 = await buy(refund.qr, first.notes.filter((n) => n.pool === 2).slice(0, 2));
check('20 come back from the shop\'s notes', (await timedPay(p3.body, 'refund 20, 2 notes in', { proofMs: p3.ms })).state === 'paid' && (await Promise.all(refund.notes.map(inPool))).every(Boolean));

console.log('\n4. two transactions');
const big = await coin(1), pile = []; await sync();
{
  pile.push(...remember([newNote(2), ...Array.from({ length: 40 }, () => newNote(3))]));
  const t = performance.now(), x = await preparePayment([big], pile, { proofs: true }), proofMs = Math.round(performance.now() - t);
  const r = await timedPay({ claims: x.claims.map((c) => ({ pool: c.pool, claim: ethers.hexlify(c.claim) })), entries: x.entries, outputs: x.outputs.map((v) => ethers.hexlify(v)), payerKey: x.payerKey }, 'pay 50 into 41 outputs', { proofMs });
  check('41 outputs in two transactions, the contract keeps nothing', r.state === 'paid' && r.sent === 2 && (await balance(PAY)) === 0n);
}

console.log('\n5. joining small notes');
await sync();
{
  // What the shop holds now: 47 notes of 1 and 4 of 10. One payment to itself: 10 ones and 4 tens become one 50.
  const mine = [...first.notes.filter((n) => n.pool === 3), ...first.notes.filter((n) => n.pool === 2).slice(2), ...refund.notes, ...pile];
  const [join] = pq.planJoins(mine, SIZES, { maxPayments: 1 }), got = remember(join.outputs.map(newNote));
  check('the plan joins 14 notes into one of 50', mine.length === 51 && join.notes.length === 14 && join.outputs.join() === '1', JSON.stringify([mine.length, join.notes.length, join.outputs]));
  const t = performance.now(), x = await preparePayment(join.notes, got, { proofs: true }), proofMs = Math.round(performance.now() - t);
  const r = await timedPay({ claims: x.claims.map((c) => ({ pool: c.pool, claim: ethers.hexlify(c.claim) })), entries: x.entries, outputs: x.outputs.map((v) => ethers.hexlify(v)), payerKey: x.payerKey }, 'join 14 notes into one of 50', { proofMs });
  if (r.txHash) { const q = await rpc.request({ method: 'eth_getTransactionReceipt', params: [r.txHash] }), g = { step: 'gas of joining 14 notes', gasUsed: Number(q.gasUsed), gasUsedForL1: Number(q.gasUsedForL1 ?? 0) }; rows.push(g); console.log(JSON.stringify(g)); }
  check('joined in one transaction, the note is in its pool, the contract keeps nothing', r.state === 'paid' && r.sent === 1 && (await Promise.all(got.map(inPool))).every(Boolean) && (await balance(PAY)) === 0n, r.error);
  await sync(); const next = await makeOrder(50), spend = await buy(next.qr, got);
  check('the joined note can be spent at once', (await timedPay(spend.body, 'pay 50 with the joined note', { proofMs: spend.ms })).state === 'paid');
}

console.log('\n6. a challenge, a restart, settlement');
const batch = pools[1].fast, evs = await batch.batches(0), ev = evs.at(-1);
await send(watcherW, pools[1].address, fast.calldata.challenge(prover, ev.batch, ev.claims, 0, KIND.MISSING), M, 'challenge (missing proof)');
const found = await fast.fetchEntry(prover, [URL0], ethers.getBytes(ev.claims).slice(0, 78));
check('anyone finds the proofs at the relayer and they are valid', !!found && (await batch.checkEntry(ethers.getBytes(ev.claims).slice(0, 78), found, MODE.BOTH)).ok);
relayer = await startRelayer();
let done = await relayer.tick();
check('after a restart the relayer defends the challenged claim', done.join() === 'defend' && (await batch.claimState(ev.batch, 0)).state === 2, done.join());
const before = await Promise.all(pools.map((_, i) => vaultOf(i)));
await advance(W + 60);
done = await relayer.tick();
const after = await Promise.all(pools.map((_, i) => vaultOf(i)));
check('after the window everything fronted is back in the vaults', done.every((x) => x === 'finalize') && after[1] - before[1] === 200n * COIN && after[2] - before[2] === 60n * COIN && after[3] - before[3] === 10n * COIN, JSON.stringify({ done, diff: after.map((v, i) => String((v - before[i]) / COIN)) }));
check('nothing is left to do, the settled proofs are gone', (await relayer.tick()).length === 0 && (await fast.fetchEntry(prover, [URL0], ethers.getBytes(ev.claims).slice(0, 78))) === null);

if (OUT) writeFileSync(OUT, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
console.log(`${rows.filter((r) => 'check' in r).length - failed} checks passed, ${failed} failed`);
server.close();
process.exit(failed ? 1 : 0);
