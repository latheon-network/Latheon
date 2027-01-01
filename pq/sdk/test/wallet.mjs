// The V9 wallet (src/wallet.js) end to end: shop, buyer and relayer with the real contract programs and real proofs of both kinds,
// on the stand-in chain (no gas, see stylus-chain.mjs). Needs pq/pool/build (tools/build.sh) and the prover's wasm.
// Usage: node pq/sdk/test/wallet.mjs
import * as sdk from '../src/index.js';
import { HybridPools, HybridWallet, PayRelayer, chooseNotes, keyFromString, keyToString, memoryStore, newKey, checkProof, readPaper, Till, leaveBasket, leaveLong, readLong } from '../src/wallet.js';
import { checkChain, checkReport, readReport, receiptIn } from '../src/report.js';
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

// ---- a receipt, proofs of one payment, the sales report
{ const items = [['Coffee', 2, 30], ['Cake "Napoleon" <b>', 1, 45]], cafe = await wallet(), customer = await wallet(), settings = { name: 'Café Latheon', taxId: '7', taxRate: '20' }; await deposit(customer, 1000); await customer.scan();
  check('refused: goods that do not add up, before a number is used', /add up/.test(await why(cafe.newOrder(100, { shop: 'x', items }))) && cafe.store.get('next-2', null) === null);
  const o = await cafe.newOrder(105, { shop: 'Café Latheon', items }), idle = await cafe.newOrder(60), r1 = await customer.pay({ code: o.code, price: 105 }), kept = Object.values(customer.store.get('receipts'))[0];
  check('the buyer has the receipt, signed by the shop', JSON.stringify(kept.receipt) === JSON.stringify({ shop: 'Café Latheon', number: 1, items })); check('the shop keeps little: the order is made again from its key', JSON.stringify(cafe.store.get('orders')).length < 900 && cafe.orderText(o) === kept.signed.order, JSON.stringify(cafe.store.get('orders')).length + ' bytes for two');
  const acc = await connect(), proof = await readPaper(prover, cafe.relayer, await customer.provePaid(r1.reference, 'code-1')), got = await checkProof(acc, proof, 'code-1'); check('"I paid": price, goods and time for one checker', got.side === 'payer' && got.price === 105 && got.receipt.items.length === 2 && got.txHash === r1.txHash);
  check('… of no use to another checker', /another person/.test(await why(checkProof(acc, proof, 'code-2')))); const sp = await readPaper(prover, cafe.relayer, await cafe.proveReceived(o, 'code-3')); check('"I received", from the shop', (await checkProof(acc, sp, 'code-3')).side === 'shop');
  check('refused: a proof for an unpaid order', /not paid/.test(await why((async () => checkProof(acc, await readPaper(prover, cafe.relayer, await cafe.proveReceived(idle, 'c')), 'c'))()))); { const thief = await wallet(); thief.store.set('receipts', customer.store.get('receipts')); thief.store.set('payments', { [r1.reference]: { lane: 0, orders: [{ hash: o.hash, price: 105 }], signed: 0 } }); check('refused: somebody else\'s payment', /somebody else/.test(await why((async () => checkProof(acc, await readPaper(prover, cafe.relayer, await thief.provePaid(r1.reference, 'c')), 'c'))()))); }
  await cafe.refund(await cafe.readRefund(await customer.askRefund(r1.reference, 45)), o); const one = await cafe.closeDay(settings), T = one.report.totals; check('report 1: two orders, one paid, one refund, the goods', T.revenue === 105 && T.refunded === 45 && T.net === 60 && T.tax === 10 && T.unpaidOrders === 1 && one.report.goods[0].join() === 'Coffee,2,60', JSON.stringify(T));
  const v1 = await checkReport(acc, one.signed); check('the accountant checks it against the chain: no problems', !v1.length, JSON.stringify(v1)); check('the buyer\'s receipt stands in it', receiptIn(one.report, kept.signed.order)?.number === 1);
  const big = await wallet(); await deposit(big, 5000); await big.scan(); const o4 = await cafe.newOrder(4999, { shop: 'Café Latheon', items: [['Coffee machine', 1, 4999]] }); await customer.scan(); await customer.pay({ code: idle.code, price: 60 }); await big.pay({ code: o4.code, price: 4999 }); const two = await cafe.closeDay(settings);
  check('report 2: a new order, and the old one paid later', two.report.orders.map((x) => x.number + x.status + x.late).join() === '2paidtrue,3paidfalse' && two.report.totals.revenue === 5059, two.report.orders.map((x) => x.number).join()); check('… follows report 1, and both match the chain', !(await checkReport(acc, two.signed)).length && !checkChain([two, one].map((x) => readReport(prover, x.signed))).length);
  const three = await cafe.closeDay(settings); check('an empty day is a report too', three.report.orders.length === 0 && !(await checkReport(acc, three.signed)).length); check('a missing report is noticed', checkChain([three, one].map((x) => readReport(prover, x.signed))).length === 1);
  const forged = (f) => { const r = JSON.parse(one.signed.report); f(r); return { ...one.signed, report: JSON.stringify(r) }; }, says = async (f) => (await checkReport(acc, forged(f))).map((x) => x[0]).join('|');
  check('a changed report is refused', /signature.*totals/.test(await says((r) => { r.orders[0].price = 5; })) && /is missing/.test(await says((r) => { r.orders.pop(); })) && /was paid, but/.test(await says((r) => { r.orders[0].status = 'unpaid'; })) && /does not match/.test(await says((r) => { r.orders[0].receipt.items[0][0] = 'Tea'; })) && /refund for order/.test(await says((r) => { r.refunds[0].amount = 1; })));
  const lost = await wallet(cafe.key); await lost.scan(); check('the key alone finds the shop\'s money, without the receipts', lost.state.balance === cafe.state.balance && /lost its list/.test(JSON.stringify(await checkReport(acc, (await lost.closeDay(settings)).signed)))); }

// ---- a marketplace: goods of several shops, one payment, a till that cannot spend
{ const names = ['Beans', 'Cups', 'Books'], shops = await Promise.all(names.map(() => wallet())), customer = await wallet(), tills = []; await deposit(customer, 1000); await customer.scan(); for (const s of shops.slice(0, 1)) await s.newOrder(5);
  for (const [i, s] of shops.entries()) { const code = await leaveLong(prover, s.relayer, await s.makeBook(12, { shop: names[i], goods: [['Thing ' + i, 10 * (i + 1) + 3]] })), book = await readLong(prover, s.relayer, code); tills.push(new Till({ prover, host, relayer: s.relayer, book, coins: sizes, store: memoryStore() })); }
  const secret = JSON.stringify(tills[0].book); check('the book has no key that opens money', tills[0].left === 12 && !secret.includes(shops[0].text) && !shops[0].lanes.get('2:1').note(0).pq.spend.every((x) => secret.includes(String(x))), Math.round(secret.length / 1024) + ' KB for 12 orders');
  const orders = []; for (const [i, t] of tills.entries()) orders.push(await t.newOrder(2 * (10 * (i + 1) + 3), { items: [['Thing ' + i, 2, 10 * (i + 1) + 3]] })); const total = orders.reduce((s, o) => s + o.price, 0), code = await leaveBasket(prover, customer.relayer, { market: 'Bazaar', orders }), m = { code, price: total, many: true };
  check('refused: another total', /price/.test(await why(customer.load({ ...m, price: total - 1 })))); const r = await customer.pay(m); await Promise.all(shops.map((s) => s.scan())); check('one payment, three shops have their money at once', r.state === 'paid' && shops.map((s) => s.state.balance).join() === orders.map((o) => o.price).join() && customer.state.balance === 1000 - total, shops.map((s) => s.state.balance).join(' + '));
  check('the buyer has three receipts, each signed by its shop', customer.store.get('payments')[r.reference].orders.length === 3 && orders.every((o, i) => customer.store.get('receipts')[o.hash].receipt.shop === names[i])); check('paid once, also as a single order', /already paid/.test(await why(customer.pay({ code: orders[1].code, price: orders[1].price }))));
  const acc = await connect(), before = await checkReport(acc, (await (await wallet(shops[1].key, shops[1].store)).closeDay({}).catch(() => null) ?? { signed: {} }).signed); check('a report without the marketplace\'s list says that a receipt is missing', /lost its list/.test(JSON.stringify(before)));
  check('the shop takes the list of sales', shops[0].addSales(tills[0].orders) === 1 && shops[0].addSales(tills[0].orders) === 0); check('refused: a changed sale, or one of another shop', /not made for this shop/.test(await why((async () => shops[0].addSales([{ ...tills[0].orders[0], price: 1 }]))())) && /not made for this shop/.test(await why((async () => shops[2].addSales(tills[0].orders))())));
  const rep = await shops[0].closeDay({ name: 'Beans' }), T = rep.report.totals; check('its report: one sale, one order not paid, eleven still at the marketplace', T.revenue === 26 && T.paidOrders === 1 && T.unpaidOrders === 1 && T.reserved === 11 && !(await checkReport(acc, rep.signed)).length, JSON.stringify(await checkReport(acc, rep.signed)));
  const later = await tills[0].newOrder(13, { items: [['Thing 0', 1, 13]] }); await customer.pay({ code: later.code, price: 13 }); shops[0].addSales(tills[0].orders); const next = await shops[0].closeDay({ name: 'Beans' }); check('a later sale stands in the next report', next.report.orders.map((x) => x.number + x.status).join() === later.k + 1 + 'paid' && !(await checkReport(acc, next.signed)).length);
  await shops[2].addSales(tills[2].orders); const q = await shops[2].readRefund(await customer.askRefund(r.reference, 33, orders[2].hash)); await shops[2].refund(q, shops[2].store.get('orders')[orders[2].k]); await customer.scan(); check('one shop returns its part', customer.state.balance === 1000 - total - 13 + 33 && /at most/i.test(await why(customer.askRefund(r.reference, 67, orders[2].hash)))); check('proof of one of the three', (await checkProof(acc, await readPaper(prover, customer.relayer, await customer.provePaid(r.reference, 'c', orders[1].hash)), 'c')).receipt.shop === 'Cups');
  check('refused: a price with more notes than the book has; an empty book', /more notes/.test(await why(tills[1].newOrder(99999))) && await (async () => { const t = new Till({ ...tills[1], book: { ...tills[1].book, lanes: [] } }); return /no orders left/.test(await why(t.newOrder(1))); })()); }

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
