// The V9 wallet (src/wallet.js) end to end: shop, buyer and relayer with the real contract programs and real proofs of both kinds,
// on the stand-in chain (no gas, see stylus-chain.mjs). Needs pq/pool/build (tools/build.sh) and the prover's wasm.
// Usage: node pq/sdk/test/wallet.mjs
import * as sdk from '../src/index.js';
import { HybridPools, HybridWallet, PayRelayer, chooseNotes, keyFromString, keyToString, memoryStore, newKey } from '../src/wallet.js';
import { bytes, hex } from '../src/abi.js';
import { SIZES, WINDOW, startV9 } from './v9-local.mjs';
let passed = 0, failed = 0; const check = (n, ok, x = '') => { if (ok) passed++; else failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${n}${x !== '' ? '   [' + x + ']' : ''}`); };
const why = async (p) => { try { await p; return 'accepted'; } catch (e) { return e.message; } };
const v = await startV9(), { chain, prover, host } = v, sizes = SIZES.map(Number);
const connect = () => HybridPools.connect({ rpc: chain, prover, host, contract: v.contract, addresses: v.pools, router: v.router });
const wallet = async (key = newKey(), store = memoryStore(), url = v.url) => new HybridWallet({ pools: await connect(), relayer: new PayRelayer(url, { timeoutMs: 20000 }), key, store });
const deposit = async (w, size) => v.send(v.dev, await w.depositTx(size));
const inPools = (w) => [w.state.balance, w.state.unspent.length].join('/');

// ---- the key
const buyer = await wallet(), shop = await wallet();
{ const t = buyer.text, k = keyFromString(prover, t); check('the key as text and back', hex(k.key) === hex(buyer.key) && k.chainId === chain.chainId, t.replace(/[0-9a-f]{56}-/, '…-'));
  check('a typing error in the key is found', /typing error/.test(await why((async () => keyFromString(prover, t.replace(/([0-9a-f])(-[0-9a-f]{8})$/, (_, a, b) => (a === '0' ? '1' : '0') + b)))())) && /not a Latheon key/.test(await why((async () => keyFromString(prover, 'x'))())));
  const a = buyer.lane(1, 0), all = [...Array(3)].flatMap((_, j) => [a.note(j), buyer.lane(1, 1).note(j), buyer.lane(2, 0).note(j)]); check('every note of every lane is different in both halves', new Set(all.map((n) => n.classic)).size === 9 && new Set(all.map((n) => n.pqCommitment.join())).size === 9); }

// ---- choosing
{ const mk = (l) => l.flatMap(([s, n]) => Array.from({ length: n }, () => ({ pool: sizes.indexOf(s), coins: s }))), c = (l, p, m) => { const r = chooseNotes(mk(l), p, sizes, m); return r && r.notes.map((n) => n.coins).join('+') + '-' + r.change; };
  check('choosing: fewest notes, then least change', c([[100, 1], [50, 2], [10, 3]], 60) === '100-40' && c([[50, 2], [10, 3]], 60) === '50+10-0' && c([[5, 2]], 11) === null && c([[1, 40]], 20) === null && c([[10000, 1], [50, 1]], 37) === '50-13'); }

// ---- any amount in one deposit
{ const w = await wallet(); await deposit(w, 49999); await w.scan(); check('49,999 go in with one transaction, as 24 notes in nine pools', inPools(w) === '49999/24' && (await wallet(w.key).then(async (r) => (await r.scan()).balance)) === 49999, inPools(w)); check('refused before a number is used: more than 24 notes', /in parts/.test(await why(w.depositTx(59999))) && w.store.get('next-1') === 1); }

// ---- an order, a payment
await deposit(buyer, 1000); await deposit(buyer, 50); await buyer.scan(); check('two deposits are found', inPools(buyer) === '1050/2', inPools(buyer));
let t = performance.now(); const order = await shop.newOrder(787), qr = { code: order.code, price: 787 }; check('an order of 787', !(await shop.isPaid(order)), `${Math.round(performance.now() - t)} ms`);
check('refused: another price than in the QR code', /price/.test(await why(buyer.loadOrder({ ...qr, price: 786 }))));
{ const real = buyer.relayer.get, seen = await buyer.relayer.ask('/papers/' + (await (async () => { let id; buyer.relayer.get = (x) => { id = x; return real.call(buyer.relayer, x); }; await buyer.loadOrder(qr); return id; })())); check('the relayer holds the order, but cannot read it', !/787|latheon|0x/.test(atob(seen.data.replace(/-/g, '+').replace(/_/g, '/'))), seen.data.length + ' characters');
  buyer.relayer.get = async (x) => { const d = await real.call(buyer.relayer, x); return d.slice(0, 50) + (d[50] === 'A' ? 'B' : 'A') + d.slice(51); }; check('… nor change it', /damaged/.test(await why(buyer.loadOrder(qr)))); buyer.relayer.get = real; }
t = performance.now(); const paid = await buyer.pay(qr); check('the buyer pays it', paid.state === 'paid' && await shop.isPaid(order), `${Math.round(performance.now() - t)} ms`);
await shop.scan(); check('the shop has 787, the buyer 263', inPools(shop).startsWith('787/') && buyer.state.balance === 263, `${inPools(shop)} ${inPools(buyer)}`);
{ const second = await wallet(); await deposit(second, 1000); await second.scan(); check('paid once: the same order from another wallet is refused, its money stays', /already paid/.test(await why(second.pay(qr))) && (await second.scan()).balance === 1000); }
{ const spent = buyer.state.notes.find((n) => n.coins === 1000), p = buyer.pools.list[2], asked = await buyer.pools.view(p.address, 'isClassicSpent(uint256)', bytes('0x' + host.nullifier(spent.sk, spent.vk, p.classicCtx).toString(16).padStart(64, '0')));
  check('a claimed note is spent for the wallet, although the pool does not say so yet', spent.spent && asked.every((b) => b === 0)); }

// ---- the key alone restores everything
for (const [name, w] of [['buyer', buyer], ['shop', shop]]) { const r = await wallet(w.key); await r.scan(); check(`a new browser with the ${name}'s key finds the same money`, inPools(r) === inPools(w) && JSON.stringify(r.state.next) === JSON.stringify(w.state.next), inPools(r)); }
{ const r = await wallet(buyer.key); const l = await r.take(1); check('… and does not use an old number again', l.k === buyer.state.next[1], l.k); }

// ---- money a shop received can be spent, by it alone
const other = await wallet(), o2 = await other.newOrder(100); await shop.pay({ code: o2.code, price: 100 }); await other.scan(); check('the shop pays another shop from its sales', other.state.balance === 100 && shop.state.balance === 687);

// ---- refund
const req = await shop.readRefund(await buyer.askRefund(paid.reference, 87));
check('refused: a request changed on the way', /not signed/.test(await why(shop.checkRefund({ ...req, amount: 88 }, order)))); check('refused: for an order of another payment', /another payment/.test(await why(other.checkRefund(req, { ...o2 }))) );
check('the shop checks the request', (await shop.checkRefund(req, order)).left === 700); await shop.refund(req, order); await buyer.scan();
check('87 come back, private at once', buyer.state.balance === 350 && shop.state.balance === 600, `${inPools(buyer)} ${inPools(shop)}`);
check('refused: the same request again', /already paid/.test(await why(shop.refund(req, order)))); check('refused: more than the price in all', /At most 700/.test(await why(shop.checkRefund({ ...req, amount: 701 }, order))));
check('a refused refund is not counted', (await shop.checkRefund(await shop.readRefund(await buyer.askRefund(paid.reference, 700)), order)).left === 0);

// ---- many small notes
const small = await wallet(); for (let i = 0; i < 20; i++) await deposit(small, 1); await small.scan(); check('20 notes of 1: 18 is too much for one payment', /Join small notes/.test(await why(small.prepare({ outputs: [], price: 18 }))));
t = performance.now(); const made = await small.join(); check('joining', made === 2 && inPools(small) === '20/3', `${made} payments, ${Math.round(performance.now() - t)} ms, ${inPools(small)}`); while (await small.join()); check('… until nothing is left to join', inPools(small) === '20/2', inPools(small));
const o3 = await other.newOrder(18); await small.pay({ code: o3.code, price: 18 }); check('… and 18 can be paid', await other.isPaid(o3) && small.state.balance === 2);

// ---- trouble on the way
{ const o = await other.newOrder(3), w = await wallet(buyer.key, buyer.store); let lost = 0; w.relayer.fetch = async (u, q) => { const r = await fetch(u, q); if (u.endsWith('/pay') && !lost++) throw new Error('connection lost'); return r; };
  const r = await w.pay({ code: o.code, price: 3 }); check('the relayer\'s answer is lost: the chain says it is paid', r.state === 'paid' && await other.isPaid(o)); }
{ const o = await other.newOrder(4), w = await wallet(buyer.key, buyer.store, 'http://127.0.0.1:9'); await w.scan(); check('no relayer: nothing is sent, the money stays', /did not answer/.test(await why(w.pay({ code: o.code, price: 4 }))) && !(await other.isPaid(o))); }
{ const poor = await wallet(); check('too little money', /Not enough/.test(await why(poor.prepare({ outputs: [], price: 1 })))); const rich = await wallet(), ten = await other.newOrder(1); await deposit(rich, 1); await rich.scan(); const real = rich.relayer.status.bind(rich.relayer); rich.relayer.status = async () => { const s = await real(); s.pools.forEach((p) => { p.vault = '0'; }); return s; }; check('an empty vault: refused before any proof', /too little money for this payment right now/.test(await why(rich.pay({ code: ten.code, price: 1 })))); }
{ const w = await wallet(buyer.key), real = chain.request.bind(chain); w.pools.rpc = { request: async (q) => { const r = await real(q); return q.method === 'eth_getLogs' ? r.filter((_, i) => i !== 3) : r; } }; check('a node that hides a deposit is found out', /incomplete|does not match/.test(await why(w.scan().then(() => w.prepare({ outputs: [], price: 1 }))))); }
{ // somebody puts the classic half of a note into a pool with a second half of their own
  const w = await wallet(), l = await w.take(1), n = l.note(0), tx = await w.noteTx(8), evil = tx.data.slice(0, 10) + n.classic.toString(16).padStart(64, '0') + tx.data.slice(74); await v.send(v.dev, { ...tx, data: evil }); await w.scan(); check('a note with a foreign half is not counted as money', w.state.balance === 0 && w.state.damaged === 1); }

// ---- after the window
chain.advance(WINDOW + 60); await v.send(v.dev, { to: v.dev.address, value: 1n }); await v.restart(); const done = await v.relayer.tick(); check('the relayer gets its money back', done.length > 5 && done.every((x) => x === 'finalize'), done.length);
await buyer.scan(); await shop.scan(); check('the balances stay as they were', buyer.state.balance === 347 && shop.state.balance === 600, `${inPools(buyer)} ${inPools(shop)}`);
console.log(`${passed} passed, ${failed} failed`); v.close(); process.exit(failed ? 1 : 0);
