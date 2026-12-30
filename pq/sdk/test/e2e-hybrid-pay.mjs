// Payments V3 (pq/pool/src/hybrid_pay.rs, docs/pq-payments-v3-design.md) on a LOCAL Nitro dev chain (nitro-node
// v3.13.0 --dev), with REAL proofs of both kinds (V8.1 withdraw_v7 and pq/sdk) wherever a proof is checked.
//
// Four hybrid pools (100, 50, 10, 1 coins), the payment contract, a relayer that made it its operator. Runs:
//   1. an order of 37 paid from one note of 50: the shop's notes and the change in one transaction; the buyer's proofs
//      are checked as a relayer does (FastPool.checkEntry) before anything is sent;
//   2. the same order paid by another wallet: refused, also when both transactions are sent at the same moment;
//   3. a refund: the shop pays the buyer's outputs from the notes it received in 1;
//   4. 16 notes in; how many outputs fit one transaction (eth_estimateGas, then sent); the rest through `complete`;
//   5. a payment challenged and defended with the buyer's proofs; a false one expired: the outputs stay, the relayer
//      pays; the vault back after finalization;
//   6. the gas the payment contract needs to receive a pool's coin, against the pools' payout gas of 100,000.
// Local measurement only: nothing here touches the test chain, its server or a live contract.
//
// Time: with WARP=1 the script sets the machine's clock forward (`date -s`, needs root), mines one block and sets it
// back, as e2e-hybrid-fast.mjs does. Throw-away machine only.
//
//   (cd pq/pool && tools/build.sh)
//   (cd pq/latheon-pq && RUSTFLAGS="-C target-feature=+simd128" cargo build --release --lib --target wasm32-unknown-unknown)
//   (cd test/native-v8 && npm ci)
//   NODE_PATH=test/native-v8/node_modules WARP=1 node pq/sdk/test/e2e-hybrid-pay.mjs [results.jsonl]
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
// more: fronts of 200 / 150 / 100 / 9 coins in pools 100 / 50 / 10 / 1 (with a margin) and at most 10 pending claims a
// pool (B = 2 each).
const FUND = [210n, 160n, 110n, 15n];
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
async function sendPay(x, step, now) {
  const r = await send(relayerW, PAY, data(x, now), 0n, step, { notesIn: x.claims.length, outputs: x.outputs.length, now: now ?? x.outputs.length });
  for (const i of new Set(x.claims.map((c) => c.pool))) pools[i].batches++;
  return r;
}
const outputState = async (o) => Number(uintAt(await call(PAY, sel('outputState(bytes32)') + ethers.keccak256(o).slice(2))));
const vaultOf = async (i) => uintAt(await call(pools[i].address, sel('relayer(uint256)') + word(1)), 3);
const inPool = async (n) => uintAt(await call(pools[n.pool].address, sel('classicCommitmentInPool(uint256)') + word(n.classic))) === 1n;

// ---------------------------------------------------------------- 1. a payment

console.log('\n1. payment');
const a = await coin(1), b = await coin(1);
await sync();
const shop = remember(notesFor(37));
const text = pay.encodeOrder({ chainId: CHAIN, contract: PAY, price: 37, time: 1, outputs: shop.map((n) => n.out), key: PAYER() });
const order = pay.readOrder(prover, text, { hash: pay.orderHash(prover, text), price: 37, chainId: CHAIN, contract: PAY, denominations: SIZES });
check('the order is read back and adds up to 37', order.outputs.length === shop.length);
const change = remember(notesFor(13));
const x1 = await preparePayment([a], [...shop, ...change], { proofs: true });
check('the relayer checks the buyer\'s proofs before sending', (await pools[1].fast.checkEntry(x1.claims[0].claim, x1.entries[0], MODE.BOTH)).ok);
await refused('without the operator\'s right', PAY, data(x1), 'Not a registered relayer', { from: relayerW.address });
for (const p of pools) await send(relayerW, p.address, sel('setOperator(address,bool)') + enc(['address', 'bool'], [PAY, true]), 0n, 'setOperator');
await refused('another sender', PAY, data(x1), 'Not this relayer', { from: intruder.address });
await refused('an output changed on the way', PAY, data({ ...x1, outputs: [newNote(3).out, ...x1.outputs.slice(1)] }), 'Claim is for another payment', { from: relayerW.address });
const v0 = await vaultOf(1);
await sendPay(x1, 'pay 37 of 50: 1 note in, 14 out');
check('every output is in its pool, the contract keeps nothing', (await Promise.all([...shop, ...change].map(inPool))).every(Boolean) && (await balance(PAY)) === 0n);
check('the relayer fronted 50', v0 - (await vaultOf(1)) === 50n * COIN);

// ---------------------------------------------------------------- 2. the same order twice

console.log('\n2. one order, two buyers');
const x2 = await preparePayment([b], [...shop, ...notesFor(13)]);
await refused('the same order from another wallet', PAY, data(x2), 'Output already used', { from: relayerW.address });
await sync();
{
  const o2 = notesFor(37), p1 = await preparePayment([b], [...o2, ...notesFor(13)]), c2 = await coin(1); await sync();
  const p2 = await preparePayment([c2], [...o2, ...notesFor(13)]);
  const nonce = await provider.getTransactionCount(relayerW.address);
  const txs = await Promise.all([p1, p2].map((x, i) => relayerW.sendTransaction({ to: PAY, data: data(x), gasLimit: 31_000_000n, nonce: nonce + i })));
  const rs = await Promise.all(txs.map((t) => pq.waitForReceipt(rpc, t.hash)));
  rs.forEach((r, i) => { const row = { step: `the same order sent together, ${i ? 'second' : 'first'} (1 note in, 14 out)`, gasUsed: Number(BigInt(r.gasUsed)), gasUsedForL1: Number(BigInt(r.gasUsedForL1 ?? 0)), l2: Number(BigInt(r.gasUsed) - BigInt(r.gasUsedForL1 ?? 0)), status: r.status }; rows.push(row); console.log(JSON.stringify(row)); });
  check('sent together: the first goes through, the second reverts', rs.map((r) => r.status).join() === '0x1,0x0');
  pools[1].batches++;
}

// ---------------------------------------------------------------- 3. a refund

console.log('\n3. refund');
await sync();
const tens = shop.filter((n) => n.pool === 2).slice(0, 2);
const back = notesFor(20);
const x3 = await preparePayment(tens, back, { proofs: true });
check('the shop\'s received notes prove', (await Promise.all(x3.claims.map((c, i) => pools[c.pool].fast.checkEntry(c.claim, x3.entries[i], MODE.BOTH)))).every((r) => r.ok));
await sendPay(x3, 'refund 20 from the shop\'s notes: 2 in, 2 out');
check('the buyer\'s outputs are in the pools', (await Promise.all(back.map(inPool))).every(Boolean));

// ---------------------------------------------------------------- 4. many notes, and what fits

console.log('\n4. limits');
const many = [];
for (let i = 0; i < 16; i++) many.push(await coin(i < 8 ? 2 : 3));
await sync();
await sendPay(await preparePayment(many, [newNote(1), ...notesFor(38)]), 'pay with 16 notes');
const big = [await coin(1)];
await sync();
const x4 = await preparePayment(big, Array.from({ length: 50 }, () => newNote(3)));
// The limit of 32M is on execution (L2) gas; eth_estimateGas also counts the parent chain's data charge, which on the
// --dev chain is large, and the node refuses estimates above its cap of 50M in all. So the largest first transaction
// is found by sending: from 40 outputs down, each try with room for the data charge; a try whose execution needs more
// than 32M reverts and changes nothing (the relayer pays only its gas).
const NODE_INTERFACE = '0x00000000000000000000000000000000000000c8';
async function l2Estimate(to, d, from) {
  const r = await rpc.request({ method: 'eth_call', params: [{ from, to: NODE_INTERFACE, data: sel('gasEstimateComponents(address,bool,bytes)') + enc(['address', 'bool', 'bytes'], [to, false, d]) }, 'latest'] });
  return { total: uintAt(r, 0), l1: uintAt(r, 1), l2: uintAt(r, 0) - uintAt(r, 1) };
}
let estimated = 0;
for (let now = 50; now >= 1 && !estimated; now--) {
  try { if ((await l2Estimate(PAY, data(x4, now), relayerW.address)).l2 <= TX_GAS_LIMIT) estimated = now; } catch { /* no estimate */ }
}
rows.push({ step: 'outputs a gas estimate allows, 1 note in, 50 outputs (estimate capped at 50M in all by the node)', now: estimated });
let fit = 0;
const tries = [];
for (let now = 40; now >= 1 && !fit; now--) {
  const d4 = data(x4, now);
  const l1 = (await l2Estimate(PAY, data(x4, 1), relayerW.address)).l1 * BigInt(d4.length) / BigInt(data(x4, 1).length);
  const tx = await relayerW.sendTransaction({ to: PAY, data: d4, gasLimit: TX_GAS_LIMIT + 2n * l1 + 1_000_000n, nonce: Number(await rpc.request({ method: 'eth_getTransactionCount', params: [relayerW.address, 'pending'] })) });
  const rc = await pq.waitForReceipt(rpc, tx.hash);
  const row = { step: `pay, ${now} outputs now and ${50 - now} later`, gasUsed: Number(BigInt(rc.gasUsed)), gasUsedForL1: Number(BigInt(rc.gasUsedForL1 ?? 0)), l2: Number(BigInt(rc.gasUsed) - BigInt(rc.gasUsedForL1 ?? 0)), calldataBytes: (d4.length - 2) / 2, status: rc.status };
  rows.push(row); console.log(JSON.stringify(row));
  tries.push({ now, status: rc.status, l2: row.l2 });
  if (rc.status === '0x1') { fit = now; pools[1].batches++; }
}
check('at least 20 outputs fit one transaction', fit >= 20, String(fit));
check('the largest first transaction goes through below 32M of execution gas, one more output does not',
  tries.at(-1).status === '0x1' && tries.at(-1).l2 <= Number(TX_GAS_LIMIT) && (tries.length < 2 || tries.at(-2).status === '0x0'), JSON.stringify(tries.slice(-2)));
rows.push({ step: 'outputs that fit one transaction, 1 note in, 50 outputs', now: fit, estimateAllows: estimated });
check('the contract holds the value of the outputs still waiting', (await balance(PAY)) === BigInt(50 - fit) * COIN && (await outputState(x4.outputs[49])) === 2);
await refused('complete with a foreign output', PAY, pay.completeCalldata(prover, [newNote(3).out]), 'Not a waiting output');
for (let i = fit; i < 50; i += 20) await send(intruder, PAY, pay.completeCalldata(prover, x4.outputs.slice(i, i + 20)), 0n, 'complete, by a third party', { outputs: Math.min(20, 50 - i) });
check('all outputs in, nothing left in the contract', (await balance(PAY)) === 0n && (await outputState(x4.outputs[49])) === 1);
await refused('complete again', PAY, pay.completeCalldata(prover, x4.outputs.slice(-1)), 'Not a waiting output');

// ---------------------------------------------------------------- 5. disputes

console.log('\n5. disputes');
const d = await coin(0);
await sync();
const dOut = notesFor(100), x5 = await preparePayment([d], dOut, { proofs: true });
check('the proofs check', (await pools[0].fast.checkEntry(x5.claims[0].claim, x5.entries[0], MODE.BOTH)).ok);
await sendPay(x5, 'pay 100, to be challenged');
const good = { b: pools[0].batches, claims: ethers.hexlify(x5.claims[0].claim) };
await send(watcherW, pools[0].address, fast.calldata.challenge(prover, good.b, good.claims, 0, KIND.MISSING), M, 'challenge (missing proof)');
await send(dev, pools[0].address, fast.calldata.defend(prover, good.b, 0, good.claims, x5.entries[0]), 0n, 'defend with the buyer\'s proofs');
const ghost = remember([newNote(0)]), gOut = notesFor(100); // never deposited
const x6 = await preparePayment(ghost, gOut);
await sendPay(x6, 'a false payment');
const bad = { b: pools[0].batches, claims: ethers.hexlify(x6.claims[0].claim) };
await send(watcherW, pools[0].address, fast.calldata.challenge(prover, bad.b, bad.claims, 0, KIND.MISSING), M, 'challenge the false one');
const stake0 = uintAt(await call(pools[0].address, sel('relayer(uint256)') + word(1)), 1);
await advance(W + 60);
await send(watcherW, pools[0].address, fast.calldata.expire(prover, bad.b, bad.claims, 0), 0n, 'expire the false one');
check('the relayer lost its stake for it, the outputs stay', stake0 - uintAt(await call(pools[0].address, sel('relayer(uint256)') + word(1)), 1) === B && (await inPool(gOut[0])));
const v5 = await vaultOf(0);
await send(dev, pools[0].address, fast.calldata.finalize(prover, good.b, good.claims), 0n, 'finalize the defended one');
check('the front of 100 is back in the vault', (await vaultOf(0)) - v5 === 100n * COIN);

// ---------------------------------------------------------------- 6. receiving the pools' coin

// Above, every fronted claim paid the contract with the pools' payout gas (100,000). How near the limit is it?
try {
  const h = (await relayerW.sendTransaction({ to: PAY, data: data(await preparePayment([await coin(3)], [newNote(3)])), gasLimit: TX_GAS_LIMIT })).hash;
  const rc = await pq.waitForReceipt(rpc, h);
  const prow = { step: 'pay 1 of 1: 1 note in, 1 out (traced)', gasUsed: Number(BigInt(rc.gasUsed)), gasUsedForL1: Number(BigInt(rc.gasUsedForL1 ?? 0)), l2: Number(BigInt(rc.gasUsed) - BigInt(rc.gasUsedForL1 ?? 0)), status: rc.status };
  rows.push(prow); console.log(JSON.stringify(prow));
  const t = await provider.send('debug_traceTransaction', [h, { tracer: 'callTracer' }]);
  const all = []; (function walk(c) { all.push(c); (c.calls ?? []).forEach(walk); })(t);
  const got = all.find((c) => c.to?.toLowerCase() === PAY.toLowerCase() && c.from?.toLowerCase() === pools[3].address.toLowerCase());
  rows.push({ step: 'gas used by the contract to receive one payout', gasUsed: Number(got.gasUsed), limit: 100000 }); console.log('receive:', Number(got.gasUsed));
} catch (e) { rows.push({ step: 'gas used by the contract to receive one payout', note: 'no trace: ' + e.message }); }

if (OUT) writeFileSync(OUT, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
console.log(`${rows.filter((r) => 'check' in r).length - failed} checks passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
