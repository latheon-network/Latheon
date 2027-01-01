// V9 deposit router (pq/pool/src/hybrid_router.rs) on a LOCAL Nitro dev chain (nitro-node v3.13.0 --dev) over
// four hybrid pools of 100, 50, 10 and 1 units, the classic tree hashed by a deployed contracts/PoseidonT3.sol
// (pool slot 10). Every note carries both parts (V8 SDK classic commitment, pq/sdk post-quantum commitment);
// deposits need no proofs. After each deposit, every pool's two roots are checked against both SDKs' trees.
//
// Measures, with each deposit's gas (total and L2):
//   - set 1, four empty pools: the largest number of notes that fits the 32 M execution limit when the deposit
//     touches all four pools, each still empty (the worst case: every pool's first deposit writes new storage);
//     then, the pools now holding notes, the same search again;
//   - set 2, four empty pools: 355 (9 notes), 161 (4 notes) and 3,200 (32 notes, the largest the router allows);
//   - set 3, four empty pools: 3,200 alone, so all 32 notes go into the empty 100-unit pool.
// A deposit that eth_estimateGas refuses is sent anyway with a 100 M gas limit, so the chain's own answer and the
// gas it used are measured (a pool call that runs out of gas reverts the router without a reason).
//
// One unit is 0.01 of the dev chain's coin (the dev account holds 1,000 coins); gas does not depend on the unit.
// Local measurement only: nothing here touches the test chain, its server or a live contract.
//
//   (cd pq/pool && tools/build.sh)
//   (cd pq/latheon-pq && RUSTFLAGS="-C target-feature=+simd128" cargo build --release --lib --target wasm32-unknown-unknown)
//   (cd test/native-v8 && npm ci)        # ethers, poseidon-lite, solc 0.8.39 for the classic part
//   NODE_PATH=test/native-v8/node_modules node pq/sdk/test/e2e-hybrid-router.mjs [results.jsonl]
//
// Kept as the record of that run: it is for the router of 28 December 2026 with four fixed pools. Since 1 January 2027 the router
// takes 1 to 32 pools (slot 0 their number, `split` answers a list).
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
const MAX_NOTES = 32;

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
const { r: g16r } = await send(null, compile('WithdrawVerifierV6.sol', 'WithdrawVerifierV6'), 0n, 'deploy WithdrawVerifierV6');
const classicVerifier = ethers.getAddress(g16r.contractAddress);
const { r: hr } = await send(null, compile('PoseidonT3.sol', 'PoseidonT3'), 0n, 'deploy PoseidonT3 (classic hasher)');
const hasher = ethers.getAddress(hr.contractAddress);
const registry = await deployStylus('hybrid-registry', { 0: BigInt(pqVerifier), 1: BigInt(classicVerifier), 2: 1, 3: BigInt(ME), 4: WEEK }, 'hybrid registry');
const cZeros = v8.computeZeroCascade(20);

/** Four empty hybrid pools of 100, 50, 10 and 1 units and a router over them, with off-chain trees. */
async function newSet(label) {
  const pools = [];
  for (const d of DENOMS) pools.push(await deployStylus('hybrid', { 0: d * UNIT, 1: BigInt(registry), 2: BigInt(ME), 3: CHAIN, 10: BigInt(hasher) }, `${label} pool ${d}`));
  const router = await deployStylus('hybrid-router', { 0: BigInt(pools[0]), 1: BigInt(pools[1]), 2: BigInt(pools[2]), 3: BigInt(pools[3]) }, `${label} router`);
  let ok = true;
  for (let i = 0; i < 4; i++) {
    ok &&= uintAt(await call(router, sel('pools(uint256)') + word(i))) === BigInt(pools[i]) && uintAt(await call(router, sel('denominations(uint256)') + word(i))) === DENOMS[i] * UNIT &&
      uintAt(await call(pools[i], sel('classicHasher()'))) === BigInt(hasher);
  }
  check(`${label}: router reports its four pools and 100/50/10/1 units; every pool names the deployed PoseidonT3`, ok);
  return { label, pools, router, trees: pools.map(() => ({ classic: [], pq: new pq.Tree(prover) })) };
}

const split = async (set, units) => {
  const r = await call(set.router, sel('split(uint256)') + word(units * UNIT));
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

async function estimate(set, units, notes) {
  try {
    return { gas: BigInt(await rpc.request({ method: 'eth_estimateGas', params: [{ from: ME, to: set.router, data: depositData(units, notes), value: ethers.toQuantity(units * UNIT) }] })) };
  } catch (e) {
    return { error: e.reason ?? e.message };
  }
}

async function deposit(set, label, units, expectNotes) {
  const s = await split(set, units);
  check(`${set.label}: split(${units}) = ${s.counts.join(' + ')} notes (${s.total})`, expectNotes === undefined || s.total === expectNotes);
  const notes = notesFor(s.counts);
  const est = await estimate(set, units, notes);
  const emptyPools = (await Promise.all(set.pools.map(async (p, i) => s.counts[i] > 0 && uintAt(await call(p, sel('nextIndex()'))) === 0n))).filter(Boolean).length;
  const extra = { set: set.label, units: Number(units), notes: notes.length, split: s.counts.join('+'), emptyPoolsTouched: emptyPools, calldataBytes: (depositData(units, notes).length - 2) / 2 };
  if (est.error) extra.estimateRefused = est.error;
  const before = await Promise.all(set.pools.map(balance));
  const { r, row } = await send(set.router, depositData(units, notes), units * UNIT, `deposit ${label}`, extra, est.error ? 100_000_000n : undefined);
  if (r.status !== '0x1') {
    const after = await Promise.all(set.pools.map(balance));
    check(`deposit ${label}: refused by the chain, nothing deposited`, after.every((b, i) => b === before[i]), `L2 ${row.l2}`);
    return { ok: false, row };
  }
  for (const n of notes) {
    set.trees[n.pool].classic.push(n.classic);
    set.trees[n.pool].pq.insert(n.pq);
  }
  const after = await Promise.all(set.pools.map(balance));
  check(`deposit ${label}: each pool received its notes' value, the router keeps nothing`,
    s.counts.every((c, i) => after[i] - before[i] === BigInt(c) * DENOMS[i] * UNIT) && (await balance(set.router)) === 0n);
  let roots = true;
  for (let i = 0; i < 4; i++) {
    const cr = uintAt(await call(set.pools[i], sel('classicRoot()')));
    const pr = digestAt(await call(set.pools[i], sel('currentRoot()')));
    const want = v8tree.buildTreeLevels(set.trees[i].classic, cZeros)[20][0] ?? cZeros[20];
    roots &&= cr === want && same(pr, set.trees[i].pq.root()) && uintAt(await call(set.pools[i], sel('nextIndex()'))) === BigInt(set.trees[i].classic.length);
  }
  check(`deposit ${label}: every pool's classicRoot() equals the V8 SDK tree and currentRoot() the pq/sdk tree`, roots);
  check(`deposit ${label}: L2 gas below 32M`, BigInt(row.l2) < TX_GAS_LIMIT, String(row.l2));
  return { ok: true, row };
}

/** n notes touching all four pools: (n-3) x 100 + 50 + 10 + 1 units. */
const allFour = (n) => BigInt(n - 3) * 100n + 61n;

/** The largest n (4..32) whose all-four-pools deposit eth_estimateGas accepts; then n+1 and n are sent. */
async function largest(set, label) {
  let lo = 4, hi = MAX_NOTES, best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = await split(set, allFour(mid));
    const e = await estimate(set, allFour(mid), notesFor(s.counts)); // eth_estimateGas only: nothing is sent
    rows.push({ probe: `${set.label} ${label}: estimate ${mid} notes (${s.counts.join('+')})`, gas: e.gas ? Number(e.gas) : undefined, refused: e.error });
    if (e.gas) (best = mid), (lo = mid + 1);
    else hi = mid - 1;
  }
  if (best === MAX_NOTES) {
    const fit = await deposit(set, `${set.label} ${label}: ${allFour(best)} (${best} notes, the router's maximum)`, allFour(best), best);
    return { notes: best, fit };
  }
  const over = await deposit(set, `${set.label} ${label}: ${allFour(best + 1)} (${best + 1} notes, one more)`, allFour(best + 1), best + 1);
  const fit = await deposit(set, `${set.label} ${label}: ${allFour(best)} (${best} notes, the most that fits)`, allFour(best), best);
  check(`${set.label} ${label}: ${best} notes in all four pools fit one transaction, ${best + 1} do not`, fit.ok && !over.ok);
  return { notes: best, fit, over };
}

// ---------------------------------------------------------------- set 1: limits

const s1 = await newSet('set 1');
const emptyLimit = await largest(s1, 'all four pools empty');
const fullLimit = await largest(s1, 'all four pools holding notes');

// ---------------------------------------------------------------- set 2: the three amounts

const s2 = await newSet('set 2');
const r33 = await split(s2, 3300n);
check('split(3,300) is 33 notes: over the router\'s limit of 32', r33.total === 33);
const d355 = await deposit(s2, 'set 2: 355 (9 notes, three of its pools empty)', 355n, 9);
const d161 = await deposit(s2, 'set 2: 161 (4 notes)', 161n, 4);
const d3200 = await deposit(s2, 'set 2: 3,200 (32 notes of 100, the largest the router allows)', 3200n, 32);

// ---------------------------------------------------------------- set 3: 3,200 into an empty 100-unit pool

const s3 = await newSet('set 3');
const d3200e = await deposit(s3, 'set 3: 3,200 (32 notes of 100, the 100-unit pool empty)', 3200n, 32);

rows.push({
  summary: true, chainId: String(CHAIN), hasher, unitWei: String(UNIT),
  largestNotesAllFourPoolsEmpty: emptyLimit.notes, l2AtThatSize: emptyLimit.fit.row.l2,
  largestNotesPoolsHoldingNotes: fullLimit.notes, l2AtThatSizeWithNotes: fullLimit.fit.row.l2,
  d355: { ok: d355.ok, l2: d355.row.l2 }, d161: { ok: d161.ok, l2: d161.row.l2 }, d3200: { ok: d3200.ok, l2: d3200.row.l2 }, d3200EmptyPool: { ok: d3200e.ok, l2: d3200e.row.l2 },
});
console.log(JSON.stringify(rows.at(-1)));
if (OUT) writeFileSync(OUT, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
console.log(`${rows.filter((r) => 'check' in r).length - failed} checks passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
