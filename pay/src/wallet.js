'use strict';
// The buyer's side: find private notes, choose them for a price, make the change notes and the proofs.
const { Contract, Interface, Wallet, keccak256, AbiCoder, toBeHex } = require('ethers');
const { findNotes, planDeposit } = require('../../sdk/src/router');
const { deriveNotes, parseMasterKey, formatMasterKey, isNote, isMasterKey, decodeNote } = require('../../sdk/src/notes');
const { fetchDeposits, fetchSpent, buildTreeLevels, getMerklePath } = require('../../sdk/src/merkleTree');
const { buildWithdrawInput, checkWithdrawBinding } = require('../../sdk/src/prove');
const { computeZeroCascade, contextOf, commitmentFor, nullifierFor, FIELD } = Object.assign({ FIELD: require('../../sdk/src/constants').FIELD_SIZE }, require('../../sdk/src/poseidon'));
const { POOL_ABI } = require('../../sdk/src/constants');
const { PAY_ABI, abiOf, orderRefOf, instructionsHash } = require('./order');

const abi = AbiCoder.defaultAbiCoder(), LTH = 10n ** 18n;
const MAX_IN = 16, CHANGE_GAP = 20, REVENUE_GAP = 60;   // deposits of a closing arrive in random order, so its gap is larger
const payInterface = new Interface(PAY_ABI);

/** Master key number k for change, made from the wallet's own key, so the original key alone recovers all change. */
const changeMaster = (master, k) => BigInt(keccak256(abi.encode(['string', 'uint256', 'uint256'], ['latheon.pay.change', master, k]))) % FIELD;

/** The key of order number k in a shop's closing (closing.js): the closing's master key alone finds the revenue of all its orders. */
const revenueMaster = (master, k) => BigInt(keccak256(abi.encode(['string', 'uint256', 'uint256'], ['latheon.pay.revenue', master, k]))) % FIELD;

/** The one-time key of one payment (V2): made from the master key and the order, so it is new for every order, links nothing,
 *  and the master key alone can make it again. */
const payerKeyFor = (master, orderRef) => keccak256(abi.encode(['string', 'uint256', 'bytes32'], ['latheon.pay.payer', master, orderRef]));

/** The pools' deposits and withdrawals. */
async function readPools(provider, router, opts = {}) {
  const so = opts.minBlock ? { minBlock: opts.minBlock } : {};
  // Deposits last: a change note must not be missing while its payment is already counted as spent.
  const spent = await Promise.all(router.pools.map((p) => fetchSpent(provider, p, so)));
  const deposits = await Promise.all(router.pools.map((p) => fetchDeposits(provider, p, so)));
  return { deposits, spent };
}
/** All notes of the wallet's keys in one generation of pools, with their change. keys: texts of master keys and of single notes. */
async function scan(provider, router, keys, opts = {}) {
  const { deposits, spent } = opts.read || await readPools(provider, router, opts);
  // Change numbers are counted over all generations (known), so that one number is never used twice.
  const known = opts.known || knownIn([{ deposits }]);
  const notes = [], nextChange = {}, seen = new Set();
  const add = async (text, key) => {
    const r = await findNotes(provider, router, text, { deposits, spent, anyRouter: true });
    for (const n of r.notes) { const id = n.poolIndex + ':' + n.nullifierHash; if (!seen.has(id)) { seen.add(id); notes.push({ ...n, key }); } }
  };
  for (const text of keys) {
    if (isNote(text)) {   // one note of a fixed pool; it has no change of its own (change goes to the first master key)
      const d = decodeNote(text), pi = router.pools.findIndex((p) => p.address === d.address);
      if (d.chainId !== router.net.chainId || pi < 0) continue;   // a note of the other generation
      const pool = router.pools[pi], commitment = commitmentFor(router.version, d.spendKey, d.viewKey), hit = deposits[pi].find((x) => x.commitment === commitment); if (!hit) continue;
      const nullifierHash = nullifierFor(pool, d.spendKey, d.viewKey), id = pi + ':' + nullifierHash; if (seen.has(id)) continue; seen.add(id);
      notes.push({ poolIndex: pi, pool, leafIndex: hit.leafIndex, spendKey: d.spendKey, viewKey: d.viewKey, commitment, nullifierHash, note: text, key: null, spent: spent[pi].has(nullifierHash) }); continue;
    }
    const mk = parseMasterKey(text); if (mk.chainId !== router.net.chainId) throw new Error('This key belongs to another network');
    await add(text, text);
    let last = -1;
    for (let k = 0; k <= last + CHANGE_GAP; k++) {
      const m = changeMaster(mk.master, k);
      if (!known.has(deriveNotes(m, mk.chainId, 1, router.version)[0].commitment)) continue;
      last = k; await add(formatMasterKey(mk.chainId, router.address, m), text);
    }
    nextChange[text] = last + 1;
    for (let k = 0, end = REVENUE_GAP; k < end; k++) {
      const m = revenueMaster(mk.master, k);
      if (known.has(deriveNotes(m, mk.chainId, 1, router.version)[0].commitment)) { end = k + 1 + REVENUE_GAP; await add(formatMasterKey(mk.chainId, router.address, m), text); }
    }
  }
  const unspent = notes.filter((n) => !n.spent);
  return { notes, unspent, deposits, nextChange, balance: unspent.reduce((s, n) => s + n.pool.amount, 0) };
}

const knownIn = (reads) => new Set(reads.flatMap((r) => r.deposits.flatMap((l) => l.map((d) => d.commitment))));
/** The wallet over several generations of pools. sets: [{ router, payRouter, v }], the current one first. */
async function scanAll(provider, sets, keys, opts = {}) {
  const reads = await Promise.all(sets.map((s) => readPools(provider, s.router, opts))), known = knownIn(reads);
  const states = []; for (let i = 0; i < sets.length; i++) states.push(await scan(provider, sets[i].router, keys, { read: reads[i], known }));
  return { sets, states, unspent: states.flatMap((s) => s.unspent), nextChange: states[0].nextChange, balance: states.reduce((s, x) => s + x.balance, 0), most: Math.max(...states.map((s) => s.balance)) };
}
/** The wallet's key that keeps the change: the one whose notes pay the most of it, so that the key of a deposit always finds
 *  what is left of it. Single notes have no change of their own: then it is the first master key. */
function keyForChange(notes, keys) {
  const paid = new Map(); for (const n of notes) if (n.key) paid.set(n.key, (paid.get(n.key) || 0) + n.pool.amount);
  return [...paid].sort((a, b) => b[1] - a[1]).map((x) => x[0])[0] || keys.find(isMasterKey);
}
/** Unspent money by key, in the wallet's order: [[key, amount], ...]; single notes together under null. */
function byKey(unspent, keys) {
  const m = new Map(keys.filter(isMasterKey).map((k) => [k, 0])); for (const n of unspent) m.set(n.key, (m.get(n.key) || 0) + n.pool.amount);
  return [...m];
}
/** Which generation pays: the oldest one that can, so old money is used up first. Null when none can alone. */
function choosePayment(all, price) {
  for (let i = all.sets.length - 1; i >= 0; i--) { const pick = chooseNotes(all.states[i].unspent, price); if (pick) return { ...all.sets[i], state: all.states[i], pick }; }
  return null;
}

/** The fewest notes that reach the price; among those, the smallest sum. Null when the wallet has too little. Any set of note sizes. */
function chooseNotes(unspent, price) {
  const sizes = [...new Set(unspent.map((n) => n.pool.amount))].sort((a, b) => b - a), byValue = sizes.map((v) => unspent.filter((n) => n.pool.amount === v));
  // How many notes at least: the largest ones first until the price is reached.
  let need = 0, sum = 0; for (const l of byValue) for (const n of l) if (sum < price) { sum += n.pool.amount; need++; }
  if (sum < price || need > MAX_IN) return null;
  // reach[i][k]: the most that k notes of sizes[i], sizes[i+1], ... can add up to; cuts the search below.
  const reach = sizes.map((_, i) => { const r = [0]; for (let x = i; x < sizes.length; x++) for (let c = 0; c < byValue[x].length && r.length <= need; c++) r.push(r[r.length - 1] + sizes[x]); return r; });
  let best = null;
  const go = (i, left, total, c) => {
    if (best && (best.sum === price || (total >= best.sum && left >= 0))) return;
    if (!left) { if (total >= price) best = { c: c.slice(), sum: total }; return; }
    if (i === sizes.length || reach[i].length <= left || total + reach[i][left] < price) return;
    for (let k = Math.min(left, byValue[i].length); k >= 0; k--) { c[i] = k; go(i + 1, left - k, total + k * sizes[i], c); } c[i] = 0;
  };
  go(0, need, 0, sizes.map(() => 0));
  return { notes: best.c.flatMap((n, x) => byValue[x].slice(0, n)), sum: best.sum, change: best.sum - price };
}

/** Everything pay() needs, with proofs. artifacts: { wasm, zkey } bytes of the router's circuit (router.circuit). */
async function buildPayment({ provider, router, payRouter, v = 1, order, state, key, changeIndex, snarkjs, artifacts, onProof }) {
  const price = Number(order.price / LTH), pick = chooseNotes(state.unspent, price);
  if (!pick) throw new Error('Not enough private money for this price');
  const total = BigInt(pick.sum) * LTH, zeros = computeZeroCascade(router.levels);
  let commitments = [];
  if (pick.change) {
    const master = changeMaster(parseMasterKey(key).master, changeIndex), plan = planDeposit(router, BigInt(pick.change) * LTH);
    commitments = deriveNotes(master, router.net.chainId, plan.total, router.version).map((n) => n.commitment);
  }
  const payerKey = v === 2 ? new Wallet(payerKeyFor(parseMasterKey(key).master, orderRefOf(order))).address : null;
  const paymentRef = instructionsHash(order, total, commitments, payerKey), trees = {}, items = [];
  for (const n of pick.notes) {
    const pi = n.poolIndex;
    if (!trees[pi]) { const leaves = []; for (const d of state.deposits[pi]) leaves[d.leafIndex] = d.commitment; trees[pi] = buildTreeLevels(leaves, zeros); }
    const { pathElements, pathIndices, root } = getMerklePath(trees[pi], n.leafIndex, zeros);
    if (!(await new Contract(n.pool.address, POOL_ABI.v8, provider).isKnownRoot(root))) throw new Error('The list of deposits is out of date. Please try again.');
    const input = buildWithdrawInput({ version: 'v8', nullifierV81: router.nullifierV81, spendKey: n.spendKey, viewKey: n.viewKey, pathElements, pathIndices, root, nullifierHash: n.nullifierHash, recipient: payRouter, ctx: contextOf(n.pool), destChainId: router.net.chainId, paymentRef });
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, artifacts.wasm, artifacts.zkey);
    const [pA, pB, pC, pub] = JSON.parse('[' + (await snarkjs.groth16.exportSolidityCallData(proof, publicSignals)) + ']');
    checkWithdrawBinding(pub, input, router.circuit);
    items.push([pi, [pA, pB, pC], pub[0], pub[1]]);
    if (onProof) onProof(items.length, pick.notes.length);
  }
  const data = new Interface(abiOf(v)).encodeFunctionData('pay', [items, [order.merchant, order.price, order.salt], toBeHex(total), commitments, ...(payerKey ? [payerKey] : [])]);
  return { data, used: pick.notes, sum: pick.sum, change: pick.change, commitments, payerKey };
}
module.exports = { scan, scanAll, keyForChange, byKey, choosePayment, chooseNotes, buildPayment, changeMaster, revenueMaster, payerKeyFor, payInterface };
