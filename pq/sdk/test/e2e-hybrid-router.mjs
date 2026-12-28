// V9 step 2 on a LOCAL Nitro dev chain (nitro-node v3.13.0 --dev): the hybrid deposit router
// (pq/pool/src/hybrid_router.rs) over four hybrid pools of 100, 50, 10 and 1 units. Deposits of 355 (9 notes),
// 161 (4 notes) and the largest the router allows (32 notes of 100 = 3,200), each with both parts of every note
// (V8 SDK classic commitment, pq/sdk post-quantum commitment). Records each deposit's gas (total and L2) and, if
// 32 notes do not fit one transaction, finds the largest number of notes that does. After each deposit, every
// pool's two roots are checked against both SDKs' trees. No proofs are needed for deposits.
//
// One unit is 0.01 of the dev chain's coin (the dev account holds 1,000 coins); gas does not depend on the unit.
// Local measurement only: nothing here touches the test chain, its server or a live contract.
//
//   (cd pq/pool && tools/build.sh)
//   (cd pq/latheon-pq && RUSTFLAGS="-C target-feature=+simd128" cargo build --release --lib --target wasm32-unknown-unknown)
//   (cd test/native-v8 && npm ci)        # ethers, poseidon-lite, solc 0.8.39 for the classic part
//   NODE_PATH=test/native-v8/node_modules node pq/sdk/test/e2e-hybrid-router.mjs [results.jsonl]
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as pq from '../src/index.js';

const require = createRequire(import.meta.url);
const { ethers } = require('ethers');
const solc = require('solc');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
const v8 = require(path.join(ROOT, 'sdk', 'src', 'poseidon.js'));
const v8tree = require(path.join(ROOT, 'sdk', 'src', 'merkleTree.js'));

const RPC = process.env.RPC || 'http://127.0.0.1:8547';
const DEV_KEY = '0xb6b15c8cb491557369f3c7d2c287b053eb229daa9c22138887752191c9520659'; // the --dev chain's public key
const OUT = process.argv[2];
const BUILD = path.join(ROOT, 'pq', 'pool', 'build');
const UNIT = 10n ** 16n;
const DENOMS = [100n, 50n, 10n, 1n];
const WEEK = 7 * 24 * 3600;
const ARBWASM = '0x0000000000000000000000000000000000000071';
const TX_GAS_LIMIT = 32_000_000n; // Arbitrum's limit on a transaction's execution gas

const rpc = pq.httpProvider(RPC);
const provider = new ethers.JsonRpcProvider(RPC, undefined, { staticNetwork: true, batchMaxCount: 1 });
const wallet = new ethers.Wallet(DEV_KEY, provider);
const ME = wallet.address;
const CHAIN = BigInt(await rpc.request({ method: 'eth_chainId', params: [] }));
const prover = await pq.loadProver(readFileSync(path.join(ROOT, 'pq', 'latheon-pq', 'target', 'wasm32-unknown-unknown', 'release', 'latheon_pq.wasm')));
const abi = ethers.AbiCoder.defaultAbiCoder();
const sel = (s) => ethers.id(s).slice(0, 10);
const word = (x) => abi.encode(['uint256'], [x]).slice(2);
const uintAt = (hex, i = 0) => BigInt('0x' + hex.slice(2 + 64 * i, 66 + 64 * i));
const digestAt = (hex) => Array.from({ length: pq.D }, (_, k) => Number(uintAt(hex, k)));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const rows = [];
let failed = 0;

function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
  rows.push({ check: name, ok: !!ok, ...(detail && !ok ? { detail } : {}) });
  if (!ok) failed++;
}
const call = (to, data) => rpc.request({ method: 'eth_call', params: [{ from: ME, to, data }, 'latest'] });
const balance = async (a) => BigInt(await rpc.request({ method: 'eth_getBalance', params: [a, 'latest'] }));

async function send(to, data, value = 0n, step, extra = {}, gasLimit) {
  const q = { from: ME, data, value: ethers.toQuantity(value) };
  if (to) q.to = to;
  const g = gasLimit ?? (BigInt(await rpc.request({ method: 'eth_estimateGas', params: [q] })) * 13n) / 10n;
  const nonce = Number(await rpc.request({ method: 'eth_getTransactionCount', params: [ME, 'pending'] }));
  const tx = await wallet.sendTransaction({ to: to ?? undefined, data, value, gasLimit: g, nonce });
  const r = await pq.waitForReceipt(rpc, tx.hash);
  const used = BigInt(r.gasUsed), l1 = BigInt(r.gasUsedForL1 ?? 0);
  const row = { step, gasUsed: Number(used), gasUsedForL1: Number(l1), l2: Number(used - l1), gasLimit: Number(g), status: r.status, ...extra };
  if (step) {
    rows.push(row);
    console.log(JSON.stringify(row));
  }
  return { r, row };
}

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
  const { r } = await send(null, '0x' + pre + tail + code, 0n, `deploy ${label}`, { codeBytes: n });
  if (r.status !== '0x1') throw new Error(`deploy ${label} failed`);
  const addr = ethers.getAddress(r.contractAddress);
  try {
    await send(ARBWASM, sel('activateProgram(address)') + word(addr), 10n ** 18n, `activate ${label}`);
  } catch (e) {
    if (!String(e.message).includes('ProgramUpToDate')) throw e;
    rows.push({ step: `activate ${label}`, note: 'code already activated on this chain: no gas' });
  }
  return addr;
}

// ---------------------------------------------------------------- deploy

console.log(`Local Nitro dev chain ${RPC}, chain id ${CHAIN}, deployer ${ME}`);
const pqVerifier = await deployStylus('verifier', {}, 'post-quantum verifier (stage 2)');
const out = JSON.parse(solc.compile(JSON.stringify({
  language: 'Solidity',
  sources: { 'WithdrawVerifierV6.sol': { content: readFileSync(path.join(ROOT, 'contracts', 'WithdrawVerifierV6.sol'), 'utf8') } },
  settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', outputSelection: { '*': { '*': ['evm.bytecode.object'] } } },
})));
const { r: g16r } = await send(null, '0x' + out.contracts['WithdrawVerifierV6.sol'].WithdrawVerifierV6.evm.bytecode.object, 0n, 'deploy WithdrawVerifierV6');
const classicVerifier = ethers.getAddress(g16r.contractAddress);
const registry = await deployStylus('hybrid-registry', { 0: BigInt(pqVerifier), 1: BigInt(classicVerifier), 2: 1, 3: BigInt(ME), 4: WEEK }, 'hybrid registry');
const pools = [];
for (const d of DENOMS) pools.push(await deployStylus('hybrid', { 0: d * UNIT, 1: BigInt(registry), 2: BigInt(ME), 3: CHAIN }, `hybrid pool ${d}`));
const router = await deployStylus('hybrid-router', { 0: BigInt(pools[0]), 1: BigInt(pools[1]), 2: BigInt(pools[2]), 3: BigInt(pools[3]) }, 'hybrid router');
console.log({ registry, pools, router });

for (let i = 0; i < 4; i++) {
  check(`router: pools(${i}) and denominations(${i}) = ${DENOMS[i]} units`,
    uintAt(await call(router, sel('pools(uint256)') + word(i))) === BigInt(pools[i]) && uintAt(await call(router, sel('denominations(uint256)') + word(i))) === DENOMS[i] * UNIT);
}

// ---------------------------------------------------------------- deposits

const cZeros = v8.computeZeroCascade(20);
const trees = pools.map(() => ({ classic: [], pq: new pq.Tree(prover) }));
const split = async (units) => {
  const r = await call(router, sel('split(uint256)') + word(units * UNIT));
  return { counts: [0, 1, 2, 3].map((i) => Number(uintAt(r, i))), total: Number(uintAt(r, 4)) };
};
function notesFor(counts) {
  const notes = [];
  counts.forEach((c, pool) => {
    for (let k = 0; k < c; k++) {
      const p = { spend: pq.randomDigest(), view: pq.randomDigest() };
      notes.push({ pool, classic: v8.computeCommitmentV8(v8.randomFieldElement(), v8.randomFieldElement()), pq: pq.commitmentOf(prover, p) });
    }
  });
  return notes;
}
const depositData = (units, notes) => sel('deposit(uint256,uint256[],uint32[9][])') +
  abi.encode(['uint256', 'uint256[]', 'uint32[9][]'], [units * UNIT, notes.map((n) => n.classic), notes.map((n) => n.pq)]).slice(2);

async function estimate(units, notes) {
  try {
    return { gas: BigInt(await rpc.request({ method: 'eth_estimateGas', params: [{ from: ME, to: router, data: depositData(units, notes), value: ethers.toQuantity(units * UNIT) }] })) };
  } catch (e) {
    return { error: e.reason ?? e.message };
  }
}

async function deposit(label, units, expectNotes) {
  const s = await split(units);
  check(`split(${units}) = ${s.counts.join(' + ')} notes (${s.total})`, expectNotes === undefined || s.total === expectNotes);
  const notes = notesFor(s.counts);
  const est = await estimate(units, notes);
  // When eth_estimateGas refuses, the deposit is sent anyway with a 100M gas limit, so the chain's own answer and
  // the gas it used are measured (a pool call that runs out of gas reverts the router without a reason).
  const extra = { units: Number(units), notes: notes.length, calldataBytes: (depositData(units, notes).length - 2) / 2 };
  if (est.error) extra.estimateRefused = est.error;
  const before = await Promise.all(pools.map(balance));
  const { r, row } = await send(router, depositData(units, notes), units * UNIT, `deposit ${label}`, extra, est.error ? 100_000_000n : undefined);
  if (r.status !== '0x1') {
    const after = await Promise.all(pools.map(balance));
    check(`deposit ${label}: refused by the chain, nothing deposited`, after.every((b, i) => b === before[i]), `L2 ${row.l2}`);
    return { ok: false, row };
  }
  for (const n of notes) {
    trees[n.pool].classic.push(n.classic);
    trees[n.pool].pq.insert(n.pq);
  }
  const after = await Promise.all(pools.map(balance));
  check(`deposit ${label}: each pool received its notes' value, the router keeps nothing`,
    s.counts.every((c, i) => after[i] - before[i] === BigInt(c) * DENOMS[i] * UNIT) && (await balance(router)) === 0n);
  let roots = true;
  for (let i = 0; i < 4; i++) {
    const cr = uintAt(await call(pools[i], sel('classicRoot()')));
    const pr = digestAt(await call(pools[i], sel('currentRoot()')));
    const want = v8tree.buildTreeLevels(trees[i].classic, cZeros)[20][0] ?? cZeros[20];
    roots &&= cr === want && same(pr, trees[i].pq.root()) && uintAt(await call(pools[i], sel('nextIndex()'))) === BigInt(trees[i].classic.length);
  }
  check(`deposit ${label}: every pool's classic and post-quantum roots equal the SDK trees`, roots);
  check(`deposit ${label}: L2 gas below 32M`, BigInt(row.l2) < TX_GAS_LIMIT, String(row.l2));
  return { ok: true, row };
}

await deposit('355 (9 notes)', 355n, 9);
await deposit('161 (4 notes)', 161n, 4);

// The largest deposit the router allows: 32 notes, all of the largest denomination.
const r33 = await split(3300n);
check('split(3,300) is 33 notes: over the router\'s limit of 32', r33.total === 33);
const big = await deposit('3,200 (32 notes of 100, the largest allowed)', 3200n, 32);
let largest = big.ok ? { notes: 32, row: big.row } : null;
if (!big.ok) {
  // Largest number of notes of 100 that fits one transaction: binary search with eth_estimateGas, then sent.
  let lo = 1, hi = 31, best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const e = await estimate(BigInt(mid) * 100n, notesFor([mid, 0, 0, 0])); // eth_estimateGas only: nothing is sent
    rows.push({ probe: `estimate ${mid} notes of 100`, gas: e.gas ? Number(e.gas) : undefined, refused: e.error });
    if (e.gas) (best = mid), (lo = mid + 1);
    else hi = mid - 1;
  }
  const fit = await deposit(`${best * 100} (${best} notes of 100, the most that fits)`, BigInt(best) * 100n, best);
  const over = await deposit(`${(best + 1) * 100} (${best + 1} notes of 100, one more)`, BigInt(best + 1) * 100n, best + 1);
  check(`${best} notes of 100 deposit in one transaction, ${best + 1} do not`, fit.ok && !over.ok);
  largest = { notes: best, row: fit.row };
}

// 355 again, now that every pool already holds notes (no first-deposit storage in any pool).
await deposit('355 again (9 notes, every pool already holds notes)', 355n, 9);

rows.push({ summary: true, chainId: String(CHAIN), router, pools, unitWei: String(UNIT), largestNotesInOneTx: largest?.notes, largestL2: largest?.row?.l2 });
if (OUT) writeFileSync(OUT, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
console.log(`${rows.filter((r) => 'check' in r).length - failed} checks passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
