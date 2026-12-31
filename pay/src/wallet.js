'use strict';
// The buyer's side: find private notes, choose them for a price, make the change notes and the proofs.
const { Contract, Interface, Wallet, keccak256, AbiCoder, toBeHex } = require('ethers');
const { planDeposit } = require('../../sdk/src/router');
const { deriveNotes, deriveNoteKeys, parseMasterKey, isNote, isMasterKey, encodeNote, decodeNote, MASTER_SCAN_LIMIT } = require('../../sdk/src/notes');
const { waitForBlock, buildTreeLevels, getMerklePath } = require('../../sdk/src/merkleTree');
const { buildWithdrawInput, checkWithdrawBinding } = require('../../sdk/src/prove');
const { computeZeroCascade, contextOf, commitmentFor, nullifierFor, FIELD } = Object.assign({ FIELD: require('../../sdk/src/constants').FIELD_SIZE }, require('../../sdk/src/poseidon'));
const { POOL_ABI } = require('../../sdk/src/constants');
const { PAY_ABI, abiOf, orderRefOf, instructionsHash } = require('./order');

const abi = AbiCoder.defaultAbiCoder(), LTH = 10n ** 18n;
const MAX_IN = 16, CHANGE_GAP = 20, REVENUE_GAP = 60, MAX_PART = 32;   // deposits of a closing arrive in random order, so its gap is larger
const payInterface = new Interface(PAY_ABI);

/** Master key number k for change, made from the wallet's own key, so the original key alone recovers all change. */
const changeMaster = (master, k) => BigInt(keccak256(abi.encode(['string', 'uint256', 'uint256'], ['latheon.pay.change', master, k]))) % FIELD;

/** The key of order number k in a shop's closing (closing.js): the closing's master key alone finds the revenue of all its orders. */
const revenueMaster = (master, k) => BigInt(keccak256(abi.encode(['string', 'uint256', 'uint256'], ['latheon.pay.revenue', master, k]))) % FIELD;

/** The one-time key of one payment (V2): made from the master key and the order, so it is new for every order, links nothing,
 *  and the master key alone can make it again. */
const payerKeyFor = (master, orderRef) => keccak256(abi.encode(['string', 'uint256', 'bytes32'], ['latheon.pay.payer', master, orderRef]));

// ---- reading the chain. All pools are read together: one request for the events of every pool, one batch for the counters.
// What was read is kept in the browser (cache), so the next visit asks only for newer blocks. Nothing here names a note.
const poolEvents = new Interface(POOL_ABI.v8), topicOf = (name) => poolEvents.getEvent(name).topicHash;
async function logsOf(provider, address, from, to) {
  const get = async (a, b) => { try { return await provider.getLogs({ address, fromBlock: a, toBlock: b, topics: [[topicOf('Deposit'), topicOf('Withdrawal')]] }); } catch (e) { if (b - a < 1000) throw e; const m = Math.floor((a + b) / 2); return [...await get(a, m), ...await get(m + 1, b)]; } };
  return from <= to ? get(from, to) : [];
}
/** The deposits and spent marks of the pools of all routers: [{ deposits, spent }], one per router. opts: { minBlock, cache }. */
async function readRouters(provider, routers, opts = {}) {
  const pools = [...new Map(routers.flatMap((r) => r.pools).map((p) => [p.address, p])).values()], old = (opts.cache && opts.cache.get('pools')) || {};
  let to = await provider.getBlockNumber(); if (opts.minBlock && to < opts.minBlock) to = await waitForBlock(provider, opts.minBlock, to);
  const read = async (use) => {
    const kept = use ? old : {}, from = Math.min(...pools.map((p) => (kept[p.address] ? kept[p.address].to + 1 : Number(p.startBlock || 0)))), at = { blockTag: to };
    const [logs, counts, balances] = await Promise.all([logsOf(provider, pools.map((p) => p.address), from, to), Promise.all(pools.map((p) => new Contract(p.address, POOL_ABI.v8, provider).nextIndex(at))), Promise.all(pools.map((p) => provider.getBalance(p.address, to)))]);
    const data = new Map(pools.map((p) => [p.address.toLowerCase(), { d: kept[p.address] ? kept[p.address].d.slice() : [], s: new Set(kept[p.address] ? kept[p.address].s : []) }]));
    for (const l of logs) { const x = data.get(l.address.toLowerCase()), e = poolEvents.parseLog(l); if (e.name === 'Deposit') x.d[Number(e.args.leafIndex)] = e.args.commitment.toString(36); else x.s.add(e.args.nullifierHash.toString(36)); }
    // The pools themselves say how many deposits they hold and how many are still inside: a list that misses any is refused.
    const whole = pools.every((p, i) => { const x = data.get(p.address.toLowerCase()), n = Number(counts[i]), inside = balances[i] / BigInt(p.denomination); return x.d.length === n && !x.d.includes(undefined) && BigInt(x.s.size) >= counts[i] - inside; });
    return whole ? data : null;
  };
  const usable = pools.some((p) => old[p.address]) && pools.every((p) => !old[p.address] || old[p.address].to <= to);
  const data = (usable && await read(true)) || await read(false); if (!data) throw new Error('The list of deposits is incomplete. Please try again.');
  const big = (x) => { let n = 0n; for (let i = 0; i < x.length; i += 10) { const part = x.slice(i, i + 10); n = n * 36n ** BigInt(part.length) + BigInt(parseInt(part, 36)); } return n; };
  if (opts.cache) opts.cache.set('pools', Object.fromEntries(pools.map((p) => { const x = data.get(p.address.toLowerCase()); return [p.address, { to, d: x.d, s: [...x.s] }]; })));
  const of = new Map(pools.map((p) => { const x = data.get(p.address.toLowerCase()); return [p.address, { deposits: x.d.map((c, leafIndex) => ({ commitment: big(c), leafIndex })), spent: new Set([...x.s].map(big)) }]; }));
  return routers.map((r) => ({ deposits: r.pools.map((p) => of.get(p.address).deposits), spent: r.pools.map((p) => of.get(p.address).spent) }));
}
/** Commitments of a master key's notes and the spent marks of found notes. Hashing them is slow on a phone, so they are kept with the keys. */
function hashBook(cache) {
  const kept = (cache && cache.get('hashes')) || { c: {}, n: {} }, book = { c: {}, n: {} }; let fresh = false;
  const make = (box, id, fn) => { let v = kept[box][id]; if (v === undefined) { v = fn().toString(36); fresh = true; } book[box][id] = v; return v; };
  return {
    commitment: (master, chainId, i) => make('c', keccak256(abi.encode(['uint256', 'uint256', 'uint256'], [master, chainId, i])).slice(2, 26), () => deriveNotes1(master, chainId, i).commitment),
    nullifier: (pool, commitment, keys) => make('n', pool.address.slice(2, 14) + commitment.slice(0, 20), () => { const k = keys(); return nullifierFor(pool, k.spendKey, k.viewKey); }),
    save: () => { if (cache && (fresh || Object.keys(kept.c).length !== Object.keys(book.c).length)) cache.set('hashes', book); },
  };
}
const deriveNotes1 = (master, chainId, i) => { const k = deriveNoteKeys(master, chainId, i); return { ...k, commitment: commitmentFor('v8', k.spendKey, k.viewKey) }; };

/** The wallet over several generations of pools: all notes of its keys, with their change and revenue. keys: texts of master keys
 *  and of single notes. sets: [{ router, payRouter, v }], the current one first. opts: { minBlock, cache }. */
async function scanAll(provider, sets, keys, opts = {}) {
  const reads = opts.reads || await readRouters(provider, sets.map((s) => s.router), opts), book = hashBook(opts.cache), at = new Map();
  // Every pool that holds a commitment counts (a copy in another pool is a gift); within one pool only the first deposit does.
  reads.forEach((r, si) => r.deposits.forEach((list, pi) => { for (const d of list) { const id = d.commitment.toString(36), l = at.get(id); if (!l) at.set(id, [{ si, pi, leafIndex: d.leafIndex }]); else if (!l.some((x) => x.si === si && x.pi === pi)) l.push({ si, pi, leafIndex: d.leafIndex }); } }));
  const found = sets.map(() => []), seen = new Set(), nextChange = {}, spentIn = reads.map((r) => r.spent.map((s) => new Set([...s].map((x) => x.toString(36)))));
  const take = (c, key, getKeys) => {
    let made = null; const k = () => (made = made || getKeys());
    for (const { si, pi, leafIndex } of at.get(c) || []) {
      const pool = sets[si].router.pools[pi], id = si + ':' + pi + ':' + c; if (seen.has(id)) continue; seen.add(id); const nf = book.nullifier(pool, c, k);
      found[si].push({ poolIndex: pi, pool, leafIndex, key, spent: spentIn[si][pi].has(nf), get spendKey() { return k().spendKey; }, get viewKey() { return k().viewKey; }, get commitment() { return k().commitment; }, get nullifierHash() { return nullifierFor(pool, k().spendKey, k().viewKey); }, get note() { return encodeNote(pool, k().spendKey, k().viewKey); } });
    }
    return at.has(c);
  };
  for (const text of keys) {
    if (isNote(text)) {   // one note of a fixed pool; it has no change of its own (change goes to the first master key)
      const d = decodeNote(text); let c = null;
      sets.forEach(({ router }, si) => { const pi = router.pools.findIndex((p) => p.address === d.address); if (d.chainId !== router.net.chainId || pi < 0) return;
        const commitment = commitmentFor('v8', d.spendKey, d.viewKey); c = commitment.toString(36); const hit = (at.get(c) || []).filter((x) => x.si === si && x.pi === pi); if (!hit.length) return;
        const all = at.get(c); at.set(c, hit); take(c, null, () => ({ spendKey: d.spendKey, viewKey: d.viewKey, commitment })); at.set(c, all); });
      continue;
    }
    const mk = parseMasterKey(text); if (mk.chainId !== sets[0].router.net.chainId) throw new Error('This key belongs to another network');
    const one = (master, i) => take(book.commitment(master, mk.chainId, i), text, () => deriveNotes1(master, mk.chainId, i));
    for (let i = 0; i < MASTER_SCAN_LIMIT; i++) one(mk.master, i);
    // The notes of one change or one order are numbered without gaps; the changes and orders themselves can have gaps.
    const parts = (makeMaster, gap) => { let last = -1; for (let k = 0; k <= last + gap; k++) { const m = makeMaster(mk.master, k); if (!one(m, 0)) continue; last = k; for (let i = 1; i < MAX_PART && one(m, i); i++); } return last + 1; };
    nextChange[text] = parts(changeMaster, CHANGE_GAP);   // counted over all generations, so that one number is never used twice
    parts(revenueMaster, REVENUE_GAP);
  }
  book.save();
  const sum = (l) => l.reduce((s, n) => s + n.pool.amount, 0), states = found.map((notes, i) => { const unspent = notes.filter((n) => !n.spent); return { notes, unspent, deposits: reads[i].deposits, nextChange, balance: sum(unspent) }; });
  return { sets, states, unspent: states.flatMap((x) => x.unspent), nextChange, balance: states.reduce((x, y) => x + y.balance, 0), most: Math.max(...states.map((x) => x.balance)) };
}
/** The notes of the wallet's keys in one generation of pools. */
const scan = async (provider, router, keys, opts = {}) => (await scanAll(provider, [{ router }], keys, opts)).states[0];
/** The wallet's key that keeps the change: the one whose notes pay the most of it, so that the key of a deposit always finds
 *  what is left of it. Single notes have no change of their own: then it is the first master key. guest: keys that the server gave
 *  to this wallet and therefore knows; the change of their money goes under a key of the owner. */
function keyForChange(notes, keys, guest = []) {
  const paid = new Map(); for (const n of notes) if (n.key) paid.set(n.key, (paid.get(n.key) || 0) + n.pool.amount);
  const own = keys.find((k) => isMasterKey(k) && !guest.includes(k)), best = [...paid].sort((a, b) => b[1] - a[1]).map((x) => x[0])[0];
  return best && !(own && guest.includes(best)) ? best : own || best || keys.find(isMasterKey);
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
  const paymentRef = instructionsHash(order, total, commitments, payerKey), trees = (state.trees = state.trees || {}), items = [];
  for (const pi of new Set(pick.notes.map((n) => n.poolIndex))) if (!trees[pi]) trees[pi] = buildTreeLevels(state.deposits[pi].map((d) => d.commitment), zeros);
  const known = await Promise.all([...new Map(pick.notes.map((n) => [n.poolIndex, n.pool]))].map(([pi, pool]) => new Contract(pool.address, POOL_ABI.v8, provider).isKnownRoot(trees[pi].at(-1)[0])));
  if (!known.every(Boolean)) throw new Error('The list of deposits is out of date. Please try again.');
  for (const n of pick.notes) {
    const pi = n.poolIndex;
    const { pathElements, pathIndices, root } = getMerklePath(trees[pi], n.leafIndex, zeros);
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
