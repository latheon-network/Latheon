// The wallet of V9 (docs/pq-release-design.md, step 5): one secret key for hybrid notes, the pools read from their
// events, and payments V3 through a relayer. The buyer's page, the shop's page and the demo use this one file.
//
//   HybridPools    the pools of one payment contract: deposits, what is spent or claimed, trees for the proofs;
//   HybridWallet   finds the notes of one key; pays orders, makes orders, refunds, joins small notes.
//
// A note paid through the fast path is only *claimed* for the 18 hours of the challenge window, and the pool's isSpent says
// no until then. So the wallet reads the claims themselves; asking the pool alone would show money that is gone.
//
// Not reviewed, not audited, local dev chain only.
import { bytes, concat, encodeDigest, hex, readDigest, readUint, revertReason, wordAddress, wordUint } from './abi.js';
import { commitmentOf, noteFromMaster, nullifierOf } from './index.js';
import * as fast from './fast.js';
import * as P from './pay.js';
import * as onetime from './onetime.js';
import { planJoins } from './join.js';
import { DEPTH, STATEMENT, TAG } from './wasm.js';

const te = new TextEncoder(), COIN = 10n ** 18n;
const need = (ok, what) => { if (!ok) throw new Error(what); };
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const big = (b) => b.reduce((x, y) => (x << 8n) | BigInt(y), 0n);
const tag32 = (s) => { const b = new Uint8Array(32); b.set(te.encode(s)); return b; };

// ---------------------------------------------------------------- the key

/**
 * A wallet or a shop has one secret key: 32 random bytes. Everything comes from it, so one saved line restores all money:
 *   lane  = keccak(tag, chain, key, kind, k)      one operation: kind 1 the wallet's own notes, kind 2 an order of the shop
 *   note j of a lane: the classic half as V8 makes it from keccak("latheon.v9.classic", lane) mod p, the post-quantum half as
 *   index.js makes it from limbs(keccak("latheon.v9.pq", lane)). The halves share no secret a proof could show.
 * The lane also gives the one-time pair that signs the order or, for a payment, proves who paid.
 * Text: lkey1-<chain>-<64 hex digits>-<8 check digits>.
 */
export const LANE = { WALLET: 1, ORDER: 2 };
const checkOf = (prover, body) => hex(prover.keccak(te.encode(body)).slice(0, 4)).slice(2);
export const newKey = () => crypto.getRandomValues(new Uint8Array(32));
export function keyToString(prover, chainId, key) { const b = `lkey1-${BigInt(chainId)}-${hex(bytes(key)).slice(2)}`; return `${b}-${checkOf(prover, b)}`; }
export function keyFromString(prover, text) {
  const m = /^(lkey1-(\d{1,20})-([0-9a-f]{64}))-([0-9a-f]{8})$/.exec(String(text).trim()); need(m, 'not a Latheon key');
  need(checkOf(prover, m[1]) === m[4], 'the key has a typing error'); return { chainId: BigInt(m[2]), key: bytes('0x' + m[3]) };
}
const laneSecret = (prover, chainId, key, kind, k) => prover.keccak(concat(tag32('latheon.v9.lane'), wordUint(chainId), key, wordUint(kind), wordUint(k)));
/** The notes and the signing pair of one lane. note(j): { sk, vk, pq: { spend, view }, classic, pqCommitment }. */
export function laneOf(prover, host, chainId, key, kind, k) {
  const secret = laneSecret(prover, chainId, key, kind, k), sub = (s) => concat(tag32(s), secret);
  const classicMaster = big(prover.keccak(sub('latheon.v9.classic'))) % fast.P_BN254, mk = { chainId, master: prover.keccakLimbs(sub('latheon.v9.pq')) }, made = [];
  let signer;
  return {
    kind, k,
    note(j) {
      return (made[j] ??= (() => {
        const c = host.noteKeys(classicMaster, chainId, j), q = noteFromMaster(prover, mk, '0x' + '00'.repeat(20), j);
        return { kind, k, j, sk: c.spendKey, vk: c.viewKey, pq: { spend: q.spend, view: q.view }, classic: host.commitment(c.spendKey, c.viewKey), pqCommitment: commitmentOf(prover, q) };
      })());
    },
    /** Slow (16 signatures are prepared), so only when something is signed. */
    pair: () => (signer ??= onetime.oneTimeKey(prover, prover.keccak(sub('latheon.v9.sign')), host.ecdsa(prover.keccak(sub('latheon.v9.ecdsa'))))),
  };
}

// ---------------------------------------------------------------- the pools

/** All levels of a tree of depth 20 at once: about one hash a leaf, where inserting one by one takes twenty. */
function levelsOf(leaves, hash, zeros) {
  const levels = [leaves];
  for (let l = 0; l < DEPTH; l++) { const a = levels[l], up = []; for (let i = 0; i < a.length; i += 2) up.push(hash(a[i], a[i + 1] ?? zeros[l])); levels.push(up); }
  return { root: levels[DEPTH][0] ?? zeros[DEPTH], path: (i) => Array.from({ length: DEPTH }, (_, l) => levels[l][(i >> l) ^ 1] ?? zeros[l]) };
}

export class HybridPools {
  /** `contract`: the payment contract. `addresses`: its pools in its order; they are compared with the contract. `router`: the deposit router over the same pools. */
  static async connect({ rpc, prover, host, contract, addresses, router = null, fromBlock = 0 }) {
    const c = Object.assign(new HybridPools(), { rpc, prover, host, contract: contract.toLowerCase(), next: fromBlock });
    c.chainId = BigInt(await rpc.request({ method: 'eth_chainId', params: [] }));
    need(Number(readUint(await c.view(c.contract, 'poolCount()'), 0)) === addresses.length, 'the payment contract has another number of pools');
    c.list = await Promise.all(addresses.map(async (a, i) => {
      need(readUint(await c.view(c.contract, 'pools(uint256)', wordUint(i)), 0) === BigInt(a), `pool ${i} is not the payment contract's`);
      const address = a.toLowerCase(), [d, ctx, cctx] = await Promise.all([c.view(address, 'denomination()'), c.view(address, 'ctx()'), c.view(address, 'classicCtx()')]), denomination = readUint(d, 0);
      need(denomination > 0n && denomination % COIN === 0n, 'a pool\'s note is not a whole number of coins');
      return { i, address, denomination, coins: Number(denomination / COIN), ctx: readDigest(ctx, 0), classicCtx: readUint(cctx, 0), deposits: [], spent: new Set(), batches: new Map(), trees: null };
    }));
    need(c.list.every((p, i) => !i || (c.list[i - 1].coins > p.coins && c.list[i - 1].coins % p.coins === 0)), 'the pools are not in order of size');
    if (router) { c.router = router.toLowerCase(); need(Number(readUint(await c.view(c.router, 'poolCount()'), 0)) === addresses.length && (await Promise.all(c.list.map((p) => c.view(c.router, 'pools(uint256)', wordUint(p.i))))).every((x, i) => readUint(x, 0) === BigInt(addresses[i])), 'the router has other pools'); }
    c.coins = c.list.map((p) => p.coins);
    c.topics = Object.fromEntries(['Deposit(uint256,uint32[9],uint32,uint256)', 'Withdrawal(address,uint256,uint32[9],address,uint256,bytes32,uint8,uint256)', 'ClaimBatch(uint256,uint256,bool,bytes)', 'Expired(uint256,uint256)'].map((s) => [hex(prover.keccak(te.encode(s))), s.split('(')[0]]));
    return c;
  }
  view(to, signature, ...args) { return this.viewAt('latest', to, signature, ...args); }
  async viewAt(block, to, signature, ...args) { return bytes(await this.rpc.request({ method: 'eth_call', params: [{ to, data: hex(concat(this.prover.keccak(te.encode(signature)).slice(0, 4), ...args)) }, block] })); }
  async logs(from, to) {
    try { return await this.rpc.request({ method: 'eth_getLogs', params: [{ address: this.list.map((p) => p.address), topics: [Object.keys(this.topics)], fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16) }] }); }
    catch (e) { if (to - from < 1000) throw e; const mid = Math.floor((from + to) / 2); return [...await this.logs(from, mid), ...await this.logs(mid + 1, to)]; }   // an endpoint that refuses a wide range
  }
  /** Reads what is new. The pools say how many deposits they hold, so a list with a missing one or in another order is refused. */
  sync({ minBlock = 0 } = {}) { return (this.syncing ??= this.read(minBlock).finally(() => { this.syncing = null; })); }
  async read(minBlock) {
    let head; for (let i = 0; ; i++) { head = Number(await this.rpc.request({ method: 'eth_blockNumber', params: [] })); if (head >= minBlock) break; need(i < 60, 'the network did not answer in time'); await new Promise((ok) => setTimeout(ok, 500)); }
    if (head < this.next) return;
    const at = new Map(this.list.map((p) => [p.address, p])), logs = await this.logs(this.next, head), counts = await Promise.all(this.list.map((p) => this.viewAt('0x' + head.toString(16), p.address, 'nextIndex()'))), fresh = new Map(this.list.map((p) => [p.address, []]));
    for (const l of logs) {
      const p = at.get(l.address.toLowerCase()), d = bytes(l.data), topic = this.topics[l.topics[0]];
      if (topic === 'Deposit') fresh.get(p.address).push({ index: Number(readUint(d, 10)), classic: readUint(d, 0), pq: readDigest(d, 1), block: Number(l.blockNumber) });
      else if (topic === 'Withdrawal') { p.spent.add('c' + hex(fast.classicKey(this.prover, readUint(d, 0)))); p.spent.add('q' + hex(fast.pqKey(this.prover, readDigest(d, 1)))); }
      else if (topic === 'ClaimBatch') { const list = fast.splitClaims(hex(d.slice(96, 96 + Number(readUint(d, 2))))).map((c) => fast.decodeClaim(c)); p.batches.set(Number(BigInt(l.topics[1])), list); for (const c of list) { p.spent.add('c' + hex(c.classicKey)); p.spent.add('q' + hex(c.pqKey)); } }
      else { const c = p.batches.get(Number(BigInt(l.topics[1])))?.[Number(readUint(d, 0))]; if (c) { p.spent.delete('c' + hex(c.classicKey)); p.spent.delete('q' + hex(c.pqKey)); } }   // a claim nobody defended: the note is free again
    }
    for (const p of this.list) { const all = [...p.deposits, ...fresh.get(p.address).sort((a, b) => a.index - b.index)]; need(all.length === Number(readUint(counts[p.i], 0)) && all.every((x, i) => x.index === i), 'The list of deposits is incomplete. Please try again.'); if (all.length !== p.deposits.length) { p.deposits = all; p.trees = null; } }
    this.next = head + 1;
  }
  /** Both trees of a pool, checked against the roots the pool itself keeps for that number of deposits. */
  async trees(p) {
    if (p.trees) return p.trees;
    const { prover, host } = this; this.zeros ??= Array.from({ length: DEPTH }).reduce((z) => [...z, prover.hash(TAG.NODE, z.at(-1), z.at(-1))], [Array(9).fill(0)]);
    const classic = levelsOf(p.deposits.map((d) => d.classic), host.hash2, host.zeros), pq = levelsOf(p.deposits.map((d) => d.pq), (a, b) => prover.hash(TAG.NODE, a, b), this.zeros), last = p.deposits.length - 1;
    const roots = concat(wordUint(classic.root), ...pq.root.map((x) => wordUint(x).slice(28)));
    need(hex(await this.view(p.address, 'rootsHash(uint256)', wordUint(last))) === hex(prover.keccak(roots)), 'The list of deposits does not match the pool. Please try again.');
    return (p.trees = { classic, pq, last });
  }
  isSpent(p, note) {
    const c = hex(fast.classicKey(this.prover, this.host.nullifier(note.sk, note.vk, p.classicCtx))), q = hex(fast.pqKey(this.prover, nullifierOf(this.prover, note.pq, p.ctx)));
    return p.spent.has('c' + c) || p.spent.has('q' + q);
  }
  async outputState(out) { return Number(readUint(await this.view(this.contract, 'outputState(bytes32)', this.prover.keccak(out)), 0)); }
  /** True when every output is a deposit of its pool. One question while nothing has come. */
  async allIn(outputs) { const is = async (o) => { const x = P.decodeOutput(o); return readUint(await this.view(this.list[x.pool].address, 'commitmentInPool(uint32[9])', encodeDigest(x.pq)), 0) === 1n; }; return (await is(outputs[0])) && (await Promise.all(outputs.slice(1).map(is))).every(Boolean); }
}

// ---------------------------------------------------------------- choosing notes

/**
 * The fewest notes that reach `price`; among those the smallest sum, so the change is small. `sizes`: coins per pool,
 * descending. Null when there is too little, or when it takes more than `max` notes: then joining helps (`join`).
 */
export function chooseNotes(unspent, price, sizes, max = 16) {
  const by = sizes.map((_, i) => unspent.filter((n) => n.pool === i)); let count = 0, sum = 0;
  by.forEach((l, i) => l.forEach(() => { if (sum < price) { sum += sizes[i]; count++; } }));
  if (sum < price || count > max) return null;
  const reach = sizes.map((_, i) => { const r = [0]; for (let x = i; x < sizes.length; x++) for (let c = 0; c < by[x].length && r.length <= count; c++) r.push(r.at(-1) + sizes[x]); return r; });
  let best = null;
  const go = (i, left, total, c) => {
    if (best && (best.sum === price || total >= best.sum)) return;
    if (!left) { if (total >= price) best = { c: c.slice(), sum: total }; return; }
    if (i === sizes.length || reach[i].length <= left || total + reach[i][left] < price) return;
    for (let k = Math.min(left, by[i].length); k >= 0; k--) { c[i] = k; go(i + 1, left - k, total + k * sizes[i], c); } c[i] = 0;
  };
  go(0, count, 0, sizes.map(() => 0));
  return { notes: best.c.flatMap((k, i) => by[i].slice(0, k)), sum: best.sum, change: best.sum - price };
}

// ---------------------------------------------------------------- papers: what the shop and the buyer leave for each other

// Orders and refund requests are too long for a QR code, so they lie at the relayer, encrypted. The QR code carries the 32-byte
// secret; the number under which the paper lies and the AES-256 key are made from it. So the relayer can neither read a paper nor
// change it, and sees no price. Every secret is used for one paper only, so a fixed nonce is safe.
const b64 = (b) => btoa(Array.from(b, (x) => String.fromCharCode(x)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const un64 = (s) => { need(/^[\w-]*$/.test(s), 'not base64'); return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)); };
const paperOf = async (prover, secret) => { const k = (s) => prover.keccak(concat(tag32(s), secret)); return { id: hex(k('latheon.paper.id')), key: await crypto.subtle.importKey('raw', k('latheon.paper.key'), 'AES-GCM', false, ['encrypt', 'decrypt']) }; };
const NONCE = { name: 'AES-GCM', iv: new Uint8Array(12) };
export async function leavePaper(prover, relayer, value) {
  const secret = crypto.getRandomValues(new Uint8Array(32)), p = await paperOf(prover, secret); await relayer.put(p.id, b64(new Uint8Array(await crypto.subtle.encrypt(NONCE, p.key, te.encode(JSON.stringify(value)))))); return b64(secret);
}
export async function readPaper(prover, relayer, code) {
  const secret = un64(code); need(secret.length === 32, 'This code is damaged'); const p = await paperOf(prover, secret), data = un64(await relayer.get(p.id));
  try { return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt(NONCE, p.key, data))); } catch { throw new Error('This code is damaged'); }
}

// ---------------------------------------------------------------- the wallet

/** The relayer of payments V3 over HTTP (pq/relayer/pay.mjs). */
export class PayRelayer {
  constructor(url, { fetch: f = (...a) => globalThis.fetch(...a), timeoutMs = 60000 } = {}) { Object.assign(this, { url: url.replace(/\/$/, ''), fetch: f, timeoutMs }); }
  async ask(path, body) {
    let r, j; try { r = await this.fetch(this.url + path, { ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(this.timeoutMs) }); j = await r.json(); }
    catch { const e = new Error('The relayer did not answer'); e.noAnswer = true; throw e; }
    if (!r.ok) { const e = new Error(j.error ?? 'The relayer refused'); e.status = r.status; throw e; } return j;
  }
  status() { return this.ask('/status'); }
  async get(id) { return (await this.ask('/papers/' + id)).data; }
  put(id, data) { return this.ask('/papers', { id, data }); }
  pay(body) { return this.ask('/pay', body); }
}

const GAP = { [LANE.WALLET]: 50, [LANE.ORDER]: 300 };   // lanes in a row without a deposit: failed payments, orders nobody paid

export class HybridWallet {
  /** `store`: { get(name, default), set(name, value) }, kept by the browser; `set` must have written when it returns. */
  constructor({ pools, relayer, key, store = memoryStore(), clock = () => Math.floor(Date.now() / 1000) }) {
    Object.assign(this, { pools, relayer, key: bytes(key), store, clock, lanes: new Map(), prover: pools.prover, host: pools.host });
  }
  get text() { return keyToString(this.prover, this.pools.chainId, this.key); }
  lane(kind, k) { const id = kind + ':' + k; if (!this.lanes.has(id)) this.lanes.set(id, laneOf(this.prover, this.host, this.pools.chainId, this.key, kind, k)); return this.lanes.get(id); }
  /** The next unused lane, written down before it is used: a number must never serve twice. */
  async take(kind) {
    const name = 'next-' + kind; let k = this.store.get(name, null);
    if (k === null) k = (await this.scan()).next[kind];   // a key restored in a new browser
    k = Math.max(k, this.state?.next[kind] ?? 0); this.store.set(name, k + 1); need(this.store.get(name, 0) === k + 1, 'This browser does not allow the page to keep its data'); return this.lane(kind, k);
  }
  out(pool, note) { return P.encodeOutput({ pool, classic: note.classic, pq: note.pqCommitment }); }
  /** New notes worth `coins`, in one lane: [{ ...note, pool }]. */
  notesFor(lane, coins) { return P.split(coins, this.pools.coins).map((pool, j) => ({ ...lane.note(j), pool })); }

  /** All notes of the key: { notes, unspent, balance, next }. A note whose halves do not belong together is left out and counted in `damaged`. */
  async scan(o) {
    await this.pools.sync(o); const at = new Map(), notes = [], next = {}; let damaged = 0;
    for (const p of this.pools.list) for (const d of p.deposits) { const l = at.get(d.classic); if (l) l.push([p, d]); else at.set(d.classic, [[p, d]]); }
    for (const kind of Object.values(LANE)) {
      let last = -1;
      for (let k = 0; k <= last + GAP[kind]; k++) for (let j = 0; j < P.MAX_OUTPUTS; j++) {
        const n = this.lane(kind, k).note(j), found = at.get(n.classic); if (!found) break; last = k;
        for (const [p, d] of found) if (same(d.pq, n.pqCommitment)) notes.push({ ...n, pool: p.i, coins: p.coins, index: d.index, spent: this.pools.isSpent(p, n) }); else damaged++;
      }
      next[kind] = last + 1;
    }
    const unspent = notes.filter((n) => !n.spent);
    return (this.state = { notes, unspent, balance: unspent.reduce((s, n) => s + n.coins, 0), next, damaged });
  }

  // -------- paying

  /** The order of a QR code: { code, price }, checked: price, sum of the notes, both signatures. */
  async loadOrder({ code, price }) {
    const signed = await readPaper(this.prover, this.relayer, code); need(signed && typeof signed.order === 'string', 'This is not an order'); const hash = hex(P.orderHash(this.prover, signed.order));
    const o = P.readSignedOrder(this.prover, signed, { hash, price, chainId: this.pools.chainId, contract: this.pools.contract, denominations: this.pools.coins, recover: this.host.recover });
    return { ...o, hash, price: Number(price) };
  }
  /**
   * Makes a payment with all its proofs; nothing is sent, so it can be made while the buyer reads the price. `outputs`: what is
   * paid (encoded). `notes`: what pays. The rest becomes change in a new lane of this key.
   */
  async prepare({ outputs, price, notes, onProof }) {
    const st = this.state ?? await this.scan(), picked = notes ?? chooseNotes(st.unspent, price, this.pools.coins)?.notes;
    if (!picked) throw new Error(st.balance < price ? 'Not enough private money for this price' : 'This payment needs more than 16 notes. Join small notes first.');
    const sum = picked.reduce((s, n) => s + n.coins, 0), info = await this.relayer.status(), { chainId, contract, list } = this.pools;
    need(info.contract === contract && info.chainId === String(chainId) && info.pools.length === list.length && info.pools.every((p, i) => p.address === list[i].address), 'The relayer serves another payment contract');
    for (const p of list) { const n = picked.filter((x) => x.pool === p.i).length; need(!n || BigInt(info.pools[p.i].vault) >= BigInt(n) * p.denomination, 'The relayer has too little money for this payment right now'); }
    const lane = await this.take(LANE.WALLET), change = sum > price ? this.notesFor(lane, sum - price) : [], all = P.shuffle([...outputs, ...change.map((n) => this.out(n.pool, n))]); need(all.length <= P.MAX_OUTPUTS, 'too many notes in one payment');
    const payerKey = lane.pair().key, reference = P.paymentReference(this.prover, { chainId, contract, outputsHash: P.outputsHash(this.prover, all), payerKey }), claims = [], entries = [];
    for (const n of picked.slice().sort((a, b) => a.pool - b.pool)) {
      const p = list[n.pool], t = await this.pools.trees(p), pqNullifier = nullifierOf(this.prover, n.pq, p.ctx), classicNullifier = this.host.nullifier(n.sk, n.vk, p.classicCtx);
      const claim = fast.encodeClaim(this.prover, { pqNullifier, classicNullifier, index: t.last, recipient: contract, relayerIndex: info.pools[n.pool].relayerIndex, reference: hex(reference) });
      const ext = fast.claimExt(claim, { relayer: info.address, denomination: p.denomination, chainId });
      const g = await this.host.prove({ sk: n.sk, vk: n.vk, path: t.classic.path(n.index), index: n.index, root: t.classic.root, ctx: p.classicCtx, ext });
      const s = await this.provePq([...n.pq.spend, ...n.pq.view, ...t.pq.path(n.index).flat(), n.index, ...p.ctx, ...this.prover.keccakLimbs(concat(wordAddress(ext.recipient), wordAddress(ext.relayer), wordUint(ext.fee), bytes(ext.paymentRef), wordUint(ext.destChainId)))]);
      need(g.root === t.classic.root && g.nullifier === classicNullifier && same(s.public[0], t.pq.root) && same(s.public[1], pqNullifier), 'The prover returned something else than asked');
      claims.push({ pool: n.pool, claim: hex(claim) }); entries.push(fast.proofEntry({ claim, classicRoot: g.root, classicNullifier, root: s.public[0], nullifier: s.public[1], classicProof: g.proof, proof: s.proof }));
      onProof?.(claims.length, picked.length);
    }
    return { body: { claims, entries, outputs: all.map(hex), payerKey: hex(payerKey) }, reference: hex(reference), lane: lane.k, spent: picked, price, change: sum - price, outputs: all };
  }
  /** One STARK proof. A page may replace it with a worker. */
  provePq(words) { return this.prover.prove(STATEMENT.WITHDRAW, words); }
  /** Sends a prepared payment and waits until all outputs are in their pools. */
  async send(p) {
    let r; try { r = await this.relayer.pay(p.body); } catch (e) { if (!e.noAnswer && e.status < 500) throw e; r = { state: 'unknown', error: e }; }   // an answer can be lost after the money moved: the chain knows
    for (let i = 0; r.state !== 'paid' && !(await this.pools.allIn(p.outputs)); i++) {
      if (i >= (r.error && !r.error.noAnswer ? 4 : 30)) { if (r.state === 'unknown' && !(await this.pools.outputState(p.outputs[0]))) throw r.error; return { ...r, state: 'finishing' }; }
      await new Promise((ok) => setTimeout(ok, 500));
    }
    this.store.set('payments', { ...this.store.get('payments', {}), [p.reference]: { lane: p.lane, price: p.price, change: p.change, time: this.clock(), txHash: r.txHash ?? null, signed: 0, ...(p.order ? { order: p.order } : {}) } });
    await this.scan({ minBlock: r.block ?? 0 }); return { ...r, state: 'paid', reference: p.reference };
  }
  async pay(qr, o = {}) { const order = await this.loadOrder(qr), p = await this.prepare({ outputs: order.outputs, price: order.price, ...o }); p.order = order.hash; return this.send(p); }

  // -------- being paid

  /** A new order, signed and left at the relayer. Returns what the QR code carries and what the shop keeps. */
  async newOrder(price) {
    const lane = await this.take(LANE.ORDER), notes = this.notesFor(lane, price), pair = lane.pair(), time = this.clock();
    const text = P.encodeOrder({ chainId: this.pools.chainId, contract: this.pools.contract, price, time, outputs: notes.map((n) => this.out(n.pool, n)), key: pair.key }), signed = await P.signOrder(text, pair);
    const order = { k: lane.k, hash: hex(P.orderHash(this.prover, text)), code: await leavePaper(this.prover, this.relayer, signed), price, time, signed }; this.store.set('orders', { ...this.store.get('orders', {}), [lane.k]: order }); return order;
  }
  isPaid(order) { return this.pools.allIn(JSON.parse(order.signed.order).outputs.map((x) => bytes(x))); }

  // -------- refunds, joining, deposits

  /** The buyer's request for money back: an order of its own notes, signed, and the request signed by the pair of the payment. Returns the code for the shop. */
  async askRefund(reference, amount) {
    const all = this.store.get('payments', {}), p = all[reference]; need(p, 'This wallet did not make that payment'); need(amount >= 1 && amount <= p.price, 'A refund is at most the price paid'); need(p.signed < onetime.SIGNATURES, 'This payment has no signatures left');
    const lane = await this.take(LANE.WALLET), notes = this.notesFor(lane, amount), own = lane.pair(), { chainId, contract } = this.pools;
    const text = P.encodeOrder({ chainId, contract, price: amount, time: this.clock(), outputs: notes.map((n) => this.out(n.pool, n)), key: own.key }), signed = await P.signOrder(text, own), hash = hex(P.orderHash(this.prover, text));
    this.store.set('payments', { ...all, [reference]: { ...p, signed: p.signed + 1 } });   // the leaf is used up before the signature leaves
    const payer = this.lane(LANE.WALLET, p.lane).pair(), request = P.refundText({ chainId, contract, reference, amount, orderHash: hash });
    return leavePaper(this.prover, this.relayer, { reference, amount, orderHash: hash, payerKey: hex(payer.key), root: hex(payer.root), signature: hex(await payer.sign(request, p.signed)), order: signed });
  }
  readRefund(code) { return readPaper(this.prover, this.relayer, code); }
  /** What the shop checks before it pays: the request is signed by whoever made that payment, and the payment paid `order`. */
  async checkRefund(req, order) {
    const { chainId, contract } = this.pools, back = Object.values(this.store.get('refunds', {})).filter((x) => x.order === order.hash).reduce((s, x) => s + x.amount, 0);
    need(Number.isInteger(req.amount) && req.amount >= 1 && req.amount + back <= order.price, `At most ${order.price - back} can be returned for this order`);
    need(onetime.verify(this.prover, { key: req.payerKey, root: req.root, text: P.refundText({ chainId, contract, reference: req.reference, amount: req.amount, orderHash: req.orderHash }), signature: req.signature, recover: this.host.recover }), 'The request is not signed by the payer');
    const pay = await this.paymentOf(order); need(pay && pay.reference === req.reference && pay.payerKey === req.payerKey, 'This request is for another payment');
    return { amount: req.amount, left: order.price - back - req.amount };
  }
  /** The payment event of the transaction that deposited an order's first note: { reference, payerKey, txHash }, or null. */
  async paymentOf(order) {
    await this.pools.sync(); const x = P.decodeOutput(JSON.parse(order.signed.order).outputs[0]), d = this.pools.list[x.pool].deposits.find((y) => y.classic === x.classic); if (!d) return null;
    const topic = hex(this.prover.keccak(te.encode('Payment(bytes32,bytes32,uint256)'))), at = '0x' + d.block.toString(16), logs = await this.pools.rpc.request({ method: 'eth_getLogs', params: [{ address: this.pools.contract, topics: [topic], fromBlock: at, toBlock: at }] });
    for (const l of logs) {   // several payments can share a block: the right one has this deposit in its transaction
      const r = await this.pools.rpc.request({ method: 'eth_getTransactionReceipt', params: [l.transactionHash] });
      if (r.logs.some((y) => y.address.toLowerCase() === this.pools.list[x.pool].address && this.pools.topics[y.topics[0]] === 'Deposit' && readUint(bytes(y.data), 0) === x.classic)) return { reference: l.topics[1].slice(0, 34), payerKey: l.data.slice(0, 66), txHash: l.transactionHash };
    }
    return null;
  }
  async refund(req, order, o) {
    await this.checkRefund(req, order); const back = P.readSignedOrder(this.prover, req.order, { hash: req.orderHash, price: req.amount, chainId: this.pools.chainId, contract: this.pools.contract, denominations: this.pools.coins, recover: this.host.recover });
    this.store.set('refunds', { ...this.store.get('refunds', {}), [req.orderHash]: { order: order.hash, amount: req.amount, time: this.clock() } });   // counted before it is paid, so that two at once cannot exceed the price
    try { await this.scan(); const r = await this.send(await this.prepare({ outputs: back.outputs, price: req.amount, ...o })); return r; }
    catch (e) { if (!(await this.pools.allIn(back.outputs).catch(() => true))) { const all = this.store.get('refunds', {}); delete all[req.orderHash]; this.store.set('refunds', all); } throw e; }
  }
  /** One round of joining small notes (join.js). Returns how many payments were made; 0 when nothing is left to join. */
  async join({ maxPayments = Infinity, onPayment, onProof } = {}) {
    const { unspent } = await this.scan(), plan = planJoins(unspent, this.pools.coins, { maxPayments }); let done = 0;
    for (const j of plan) {
      const lane = await this.take(LANE.WALLET), price = j.notes.reduce((s, n) => s + n.coins, 0);
      await this.send(await this.prepare({ outputs: j.outputs.map((pool, i) => this.out(pool, lane.note(i))), price, notes: j.notes, onProof })); onPayment?.(++done, plan.length);
    }
    return plan.length;
  }
  /** A deposit of any amount through the router, at most 24 notes: { to, data, value }. The address that sends it is visible. */
  async depositTx(coins) {
    need(this.pools.router, 'This wallet was opened without a deposit router'); const parts = P.split(coins, this.pools.coins); need(parts.length <= 24, 'This amount needs more than 24 notes. Deposit it in parts.');
    const lane = await this.take(LANE.WALLET), ns = parts.map((_, j) => lane.note(j)), n = ns.length, value = BigInt(coins) * COIN;
    const data = concat(this.prover.keccak(te.encode('deposit(uint256,uint256[],uint32[9][])')).slice(0, 4), wordUint(value), wordUint(0x60), wordUint(0x60 + 32 * (1 + n)), wordUint(n), ...ns.map((x) => wordUint(x.classic)), wordUint(n), ...ns.map((x) => encodeDigest(x.pqCommitment)));
    return { to: this.pools.router, value, data: hex(data) };
  }
  /** One note straight into one pool: { to, data, value }. */
  async noteTx(pool) {
    const lane = await this.take(LANE.WALLET), n = lane.note(0), p = this.pools.list[pool];
    return { to: p.address, value: p.denomination, data: hex(concat(this.prover.keccak(te.encode('deposit(uint256,uint32[9])')).slice(0, 4), wordUint(n.classic), encodeDigest(n.pqCommitment))) };
  }
}
export function memoryStore() { const m = new Map(); return { get: (k, d) => (m.has(k) ? structuredClone(m.get(k)) : d), set: (k, v) => { m.set(k, structuredClone(v)); return true; } }; }
