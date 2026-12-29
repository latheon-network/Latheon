'use strict';
/*
 * The whole payment without a browser: deposit, shop order, buyer wallet, proofs, sender, "Paid", change found again.
 *   (cd ../test/native-v8 && npm ci) && npm ci && NODE_PATH=node_modules node test/e2e.js
 * Internal test, not an audit.
 */
const fs = require('fs'), path = require('path'), snarkjs = require('snarkjs');
const { Wallet, Contract, parseEther } = require('ethers');
const { startChain, ROOT } = require('./chain');
const { depositAny, findNotes } = require('../../sdk/src/router');
const { formatMasterKey, parseMasterKey, generateNote } = require('../../sdk/src/notes');
const O = require('../src/order'), W = require('../src/wallet'), { makeSender } = require('../src/sender'), R = require('../src/proof');
const B = path.join(ROOT, 'circuits', 'build', 'withdraw_v6', 'withdraw_v6');
const artifacts = { wasm: new Uint8Array(fs.readFileSync(B + '.wasm')), zkey: new Uint8Array(fs.readFileSync(B + '_final.zkey')) };
let bad = 0, all = 0; const rec = (n, ok, x) => { all++; if (!ok) bad++; console.log((ok ? 'PASS ' : 'FAIL ') + n + (x ? '   [' + x + ']' : '')); };

(async () => {
  const c = await startChain(8546), { provider, router, router81, payRouter } = c;
  const routers = O.routersOf({ payRouter, payRouterV2: c.payRouterV2, payRouterV3: c.payRouterV3, routerId: 'latheon-testnet:LTH:v8.1', routerIdV8: 'latheon-testnet:LTH:v8' }).map((x) => ({ ...x, router: x.routerId.endsWith('v8.1') ? router81 : router }));
  const key = (await depositAny(c.signer, router, parseEther('100'))).masterKey, key2 = (await depositAny(c.signer, router, parseEther('99'))).masterKey;
  const sw = Wallet.createRandom(); await (await c.signer.sendTransaction({ to: sw.address, value: parseEther('10') })).wait();
  const sender = makeSender({ rpcUrl: c.rpcUrl, privateKey: sw.privateKey, payRouters: routers, chainId: router.net.chainId });
  const balance = (a) => provider.getBalance(a);
  const payOnce = async (keys, price, o = {}) => {
    const shop = Wallet.createRandom(), order = O.orderFromLink('https://x/' + O.orderToHash(O.newOrder(shop.address, price))), state = await W.scan(provider, router, keys);
    const p = await W.buildPayment({ provider, router, payRouter, order, state, key: keys[0], changeIndex: state.nextChange[keys[0]], snarkjs, artifacts });
    if (o.edit) p.data = o.edit(p.data);
    const [code, res] = await sender.handle({ data: p.data }); if (code === 200) await provider.waitForTransaction(res.txHash);
    return { order, shopKey: shop.privateKey, p, code, res, state, paid: await c.pay.paidOrders(O.orderRefOf(order)), got: await balance(order.merchant) };
  };
  let s = await W.scan(provider, router, [key, key2]);
  rec('wallet: two keys (100 and 99) show 199', s.balance === 199 && s.unspent.length === 15, s.balance + ', ' + s.unspent.length + ' notes');
  const c76 = W.chooseNotes(s.unspent, 76), c60 = W.chooseNotes(s.unspent, 60), c199 = W.chooseNotes(s.unspent, 199), c12 = W.chooseNotes(s.unspent, 12);
  rec('note choice: 76 -> one 100 (change 24); 60 -> one 100; 12 -> one 50; 199 -> all 15; 200 -> refused', c76.notes.length === 1 && c76.change === 24 && c60.notes.length === 1 && c12.sum === 50 && c199.sum === 199 && W.chooseNotes(s.unspent, 200) === null);

  const a = await payOnce([key], 76);
  rec('payment 76 from a 100 note through the sender: the order is paid, the shop has 76', a.code === 200 && a.paid && a.got === parseEther('76'), a.res.error || 'gas ' + (await provider.getTransactionReceipt(a.res.txHash)).gasUsed);
  s = await W.scan(provider, router, [key]);
  rec('the change is found again from the original key alone: 24 in 6 notes', s.balance === 24 && s.unspent.length === 6 && s.nextChange[key] === 1);
  const ck = formatMasterKey(router.net.chainId, router.address, W.changeMaster(parseMasterKey(key).master, 0));
  rec('the change key is an ordinary master key (the demo can withdraw it)', (await findNotes(provider, router, ck)).unspent.length === 6);
  const b = await payOnce([key], 15);
  rec('second payment from the change: 15 with 10+10, change 5', b.paid && b.got === parseEther('15') && b.p.sum === 20 && b.p.change === 5, 'notes ' + b.p.used.length);
  s = await W.scan(provider, router, [key]); rec('change of the change is found: 9 left', s.balance === 9 && s.nextChange[key] === 2);
  const again = await sender.handle({ data: a.p.data }); rec('the sender refuses a payment that was already made', again[0] === 422, again[1].error);
  const junk = await sender.handle({ data: '0x1234' }), none = await sender.handle({}); rec('the sender refuses anything that is not pay()', junk[0] === 400 && none[0] === 400);
  const before = await balance(sw.address), low = await payOnce([key2], 5, { edit: (d) => { const f = W.payInterface.decodeFunctionData('pay', d); return W.payInterface.encodeFunctionData('pay', [f[0], [f[1][0], parseEther('4'), f[1][2]], f[2], f[3]]); } });
  rec('a changed price is refused before anything is sent (no gas spent)', low.code === 422 && !low.paid && low.got === 0n && before === await balance(sw.address), low.res.error);
  // ---- proving one payment to a checker, from both sides
  const L = path.join(ROOT, 'circuits', 'build', 'disclose_link', 'disclose_link'), link = { wasm: new Uint8Array(fs.readFileSync(L + '.wasm')), zkey: new Uint8Array(fs.readFileSync(L + '_final.zkey')) };
  const code = R.newCode(), other = R.newCode(), chk = (text, cd = code) => R.check({ text, code: cd, provider, payRouters: routers }).then((x) => x, (e) => ({ err: e.message }));
  const rcpt = (x) => ({ tx: x.res.txHash, notes: x.p.used.map((n) => n.note) }), pb = await R.proveBuyer({ receipt: rcpt(b), code, router, snarkjs, artifacts: link }), okB = await chk(pb);
  rec('buyer proof of a payment with two notes is accepted; price, shop and change come from the chain', okB.side === 'buyer' && okB.payment.price === 15 && okB.payment.change === 5 && okB.payment.shop === b.order.merchant && okB.notes.length === 2, okB.err || pb.length + ' characters');
  const wrongTx = await R.proveBuyer({ receipt: { tx: a.res.txHash, notes: rcpt(b).notes }, code, router, snarkjs, artifacts: link }), half = await R.proveBuyer({ receipt: { tx: b.res.txHash, notes: rcpt(b).notes.slice(0, 1) }, code, router, snarkjs, artifacts: link });
  const e1 = await chk(pb, other), e2 = await chk(wrongTx), e3 = await chk(half), e4 = await chk(pb.slice(0, 300) + (pb[300] === 'A' ? 'B' : 'A') + pb.slice(301));
  rec('buyer proof is refused for another code, another payment, only some of the notes, or when changed', e1.err && e2.err && e3.err && e4.err, [e1, e2, e3].map((e) => e.err).join(' | '));
  const ps = await R.proveShop({ privateKey: a.shopKey, orderRef: O.orderRefOf(a.order), code, router, payRouter }), okS = await chk(ps);
  rec('shop proof of a received payment is accepted', okS.side === 'shop' && okS.payment.price === 76 && okS.payment.tx === a.res.txHash, okS.err || ps.length + ' characters');
  const f1 = await chk(ps, other), f2 = await chk(await R.proveShop({ privateKey: b.shopKey, orderRef: O.orderRefOf(a.order), code, router, payRouter })), f3 = await chk(await R.proveShop({ privateKey: a.shopKey, orderRef: '0x' + '11'.repeat(32), code, router, payRouter }));
  rec('shop proof is refused for another code, another shop or an order that is not paid', f1.err && f2.err && f3.err, [f1, f2, f3].map((e) => e.err).join(' | '));
  rec('a proof carries no key', !rcpt(b).notes.some((t) => t.split(':').slice(3).some((k) => Buffer.from(pb.slice(1), 'base64url').toString('hex').includes(BigInt(k).toString(16)))));
  const sales = await R.salesOf({ provider, payRouters: routers, addresses: [b.order.merchant, a.order.merchant] }); rec('the shop finds its paid orders on the chain', sales.length === 2 && sales[1].price === 76 && sales[1].n === 1);
  rec('codes and proofs are read from links', R.codeFrom('https://x/check.html#code=' + code) === code && R.codeFrom(code) === code && R.codeFrom('hello') === null && R.proofFrom('https://x/check.html#proof=' + pb) === pb);

  // ---- V2: the one-time payer key. The proof is one signature, whatever the number of notes.
  const keyM = (await depositAny(c.signer, router, parseEther('99'))).masterKey, at2 = { address: c.payRouterV2, v: 2 };
  const pay2 = async (price, shop = Wallet.createRandom()) => {
    const order = O.newOrder(shop.address, price), state = await W.scan(provider, router, [keyM]);
    const p = await W.buildPayment({ provider, router, payRouter: at2.address, v: 2, order, state, key: keyM, changeIndex: state.nextChange[keyM], snarkjs, artifacts });
    const [st, res] = await sender.handle({ data: p.data }); if (st === 200) await provider.waitForTransaction(res.txHash);
    return { order, shop, p, st, res, ref: O.orderRefOf(order), got: await balance(order.merchant) };
  };
  const m1 = await pay2(95), m2 = await pay2(1), secret = (x) => W.payerKeyFor(parseMasterKey(keyM).master, x.ref);
  rec('V2: 95 paid with many notes through the sender', m1.st === 200 && m1.got === parseEther('95') && m1.p.used.length > 3 && await c.pay2.paidOrders(m1.ref), m1.res.error || m1.p.used.length + ' notes');
  const pp = await R.provePayer({ privateKey: secret(m1), orderRef: m1.ref, code, router, payRouter: at2.address }), okP = await chk(pp);
  rec('V2: the payer proof is accepted and has a fixed short length (fits one QR code)', okP.side === 'payer' && okP.payment.price === 95 && okP.payment.tx === m1.res.txHash && !okP.notes && pp.length < 140, okP.err || pp.length + ' characters');
  const mk = (o) => R.provePayer({ privateKey: secret(m1), orderRef: m1.ref, code, router, payRouter: at2.address, ...o });
  const g = [await chk(pp, other), await chk(await mk({ privateKey: secret(m2) })), await chk(await mk({ orderRef: m2.ref })), await chk(await mk({ privateKey: m1.shop.privateKey })), await chk(await mk({ payRouter })), await chk('S' + pp.slice(1)), await chk(await mk({ orderRef: O.orderRefOf(a.order) }))];
  rec('V2: refused for another code, key, payment, contract, by the shop, as a shop proof, and for a V1 payment', g.every((x) => x.err), [...new Set(g.map((x) => x.err))].join(' | '));
  rec('V2: every payment has a new payer key; the master key alone makes it again', m1.p.payerKey !== m2.p.payerKey && new Wallet(secret(m1)).address === m1.p.payerKey);
  const ps2 = await chk(await R.proveShop({ privateKey: m1.shop.privateKey, orderRef: m1.ref, code, router, payRouter: at2.address })), sales2 = await R.salesOf({ provider, payRouters: routers, addresses: [a.order.merchant, m1.order.merchant] });
  rec('V2: the shop proof works too; the shop finds payments of both contracts', ps2.side === 'shop' && sales2.length === 2 && sales2[0].payRouter === at2.address && sales2[1].payRouter === payRouter, ps2.err);
  const oldWay = await chk(await R.proveBuyer({ receipt: { tx: m2.res.txHash, notes: m2.p.used.map((n) => n.note) }, code, router, snarkjs, artifacts: link })); rec('V2: the long proof with the notes still works as before', oldWay.side === 'buyer', oldWay.err);

  let msg = ''; try { await payOnce([key], 10); } catch (e) { msg = e.message; } rec('too little money: refused on the phone', msg.includes('Not enough'), msg);
  const bads = ['#m=0x12&p=5&s=0x00', O.orderToHash(a.order).replace('p=76', 'p=0'), O.orderToHash(a.order).replace('p=76', 'p=7.5'), O.orderToHash(a.order).slice(0, -2)];
  rec('broken QR links are refused', bads.every((l) => { try { O.orderFromLink(l); return false; } catch { return true; } }) && O.orderFromLink('https://x/') === null);
  // a single note of a fixed pool next to a master key
  const single = generateNote(router.pools[0]); await (await new Contract(router.pools[0].address, ['function deposit(uint256) payable'], c.signer).deposit(single.commitment, { value: parseEther('100') })).wait();
  s = await W.scan(provider, router, [single.note, key]); rec('a single 100 note is found next to a master key', s.balance === 109 && s.nextChange[key] === 2, String(s.balance));
  const order = O.newOrder(Wallet.createRandom().address, 60), p = await W.buildPayment({ provider, router, payRouter, order, state: s, key, changeIndex: 2, snarkjs, artifacts }), [cd, rs] = await sender.handle({ data: p.data }); if (cd === 200) await provider.waitForTransaction(rs.txHash);
  s = await W.scan(provider, router, [single.note, key]); rec('paying 60 with it: the change 40 is under the master key', (await balance(order.merchant)) === parseEther('60') && s.balance === 49 && (await W.scan(provider, router, [key])).balance === 49, rs.error);

  // ---- V3: the nine V8.1 pools, next to a wallet that still has V8 money
  const B7 = path.join(ROOT, 'circuits', 'build', 'withdraw_v7', 'withdraw_v7'), art7 = { wasm: new Uint8Array(fs.readFileSync(B7 + '.wasm')), zkey: new Uint8Array(fs.readFileSync(B7 + '_final.zkey')) }, artOf = { withdraw_v6: artifacts, withdraw_v7: art7 };
  const sets = [routers[2], routers[1]].map((x) => ({ router: x.router, payRouter: x.address, v: x.v })), scanAll = (keys) => W.scanAll(provider, sets, keys);
  const payAll = async (keys, price) => {
    const st = await scanAll(keys), order = O.newOrder(Wallet.createRandom().address, price), plan = W.choosePayment(st, price); if (!plan) return { plan, st };
    const p = await W.buildPayment({ provider, ...plan, order, key: keys[0], changeIndex: st.nextChange[keys[0]], snarkjs, artifacts: artOf[plan.router.circuit] });
    const [code2, res] = await sender.handle({ to: plan.payRouter, data: p.data }); if (code2 === 200) await provider.waitForTransaction(res.txHash);
    return { plan, p, order, res, code2, ref: O.orderRefOf(order), got: await balance(order.merchant), index: st.nextChange[keys[0]] };
  };
  const one = (await depositAny(c.signer, router81, parseEther('1'))).masterKey, big = (await depositAny(c.signer, router81, parseEther('10000'))).masterKey;
  let q = await scanAll([one]); rec('V8.1: a deposit of 1 LTH gives a master key and the wallet shows 1', q.balance === 1 && one.startsWith('latheon-master:'));
  const v1 = await payAll([big], 1); q = await scanAll([big]);
  rec('V8.1: price 1 from a 10,000 note through the sender: the shop has 1, the change 9,999 is found in 20 notes', v1.code2 === 200 && v1.got === parseEther('1') && v1.plan.payRouter === c.payRouterV3 && await c.pay3.paidOrders(v1.ref) && q.balance === 9999 && q.unspent.length === 20, v1.res.error || v1.p.data.length / 2 + ' bytes');
  const v2 = await payAll([big], 787); q = await scanAll([big]);
  rec('V8.1: a second payment (787) from the change', v2.got === parseEther('787') && q.balance === 9999 - 787 && q.nextChange[big] === 2, v2.p.used.map((n) => n.pool.amount).join('+') + ', change ' + v2.p.change);
  const sigP = (x, o = {}) => R.provePayer({ privateKey: W.payerKeyFor(parseMasterKey(big).master, x.ref), orderRef: x.ref, code, router: router81, payRouter: c.payRouterV3, ...o });
  const okV3 = await chk(await sigP(v2)), badV3 = await chk(await sigP(v2, { payRouter: c.payRouterV2 }));
  rec('V8.1: the payer proof works; a proof naming another contract is refused', okV3.side === 'payer' && okV3.payment.price === 787 && !!badV3.err, okV3.err || badV3.err);
  const L2 = path.join(ROOT, 'circuits', 'build', 'disclose_link_v2', 'disclose_link_v2'), long = await chk(await R.proveBuyer({ receipt: { tx: v2.res.txHash, notes: v2.p.used.map((n) => n.note) }, code, router: router81, snarkjs, artifacts: { wasm: new Uint8Array(fs.readFileSync(L2 + '.wasm')), zkey: new Uint8Array(fs.readFileSync(L2 + '_final.zkey')) } }));
  rec('V8.1: the long proof with the notes works too (disclose_link_v2)', long.side === 'buyer' && long.notes.length === v2.p.used.length, long.err);
  // one key with money in both generations: the V8 money goes first, then the V8.1 money; change numbers never repeat
  const both = (await depositAny(c.signer, router, parseEther('50'))).masterKey; await depositAny(c.signer, router81, parseEther('100'), { master: parseMasterKey(both).master, allowDuplicate: true });
  q = await scanAll([both]); const none150 = W.choosePayment(q, 150), w1 = await payAll([both], 30), w2 = await payAll([both], 30), q2 = await scanAll([both]);
  rec('one key in both generations: 150 in all, but 150 cannot be one payment', q.balance === 150 && none150 === null && q.most === 100);
  rec('… 30 is paid from the V8 money first, the next 30 from V8.1; 90 is left', w1.got === parseEther('30') && w1.plan.payRouter === c.payRouterV2 && w2.got === parseEther('30') && w2.plan.payRouter === c.payRouterV3 && q2.balance === 90, w1.res.error || w2.res.error);
  rec('… and the two payments used different change numbers', w1.index === 0 && w2.index === 1 && !w1.p.commitments.some((x) => w2.p.commitments.includes(x)), w1.index + ', ' + w2.index);
  const wrong = await sender.handle({ to: c.payRouterV2, data: v2.p.data }), alien = await sender.handle({ to: Wallet.createRandom().address, data: v2.p.data }); rec('the sender refuses a contract that is not ours, and a V8.1 payment sent to the V8 contract', wrong[0] === 422 && alien[0] === 400, wrong[1].error + ' | ' + alien[1].error);
  // choosing notes: compared with trying every combination
  const mkN = (a) => a.map((x) => ({ pool: { amount: x } })), brute = (a, pr) => { let b = null; for (let m = 1; m < 1 << a.length; m++) { let t = 0, k = 0; for (let i = 0; i < a.length; i++) if (m >> i & 1) { t += a[i]; k++; } if (t >= pr && (!b || k < b.k || (k === b.k && t < b.t))) b = { k, t }; } return b; };
  let same = true; for (let i = 0; i < 400; i++) { const a = Array.from({ length: 1 + Math.floor(Math.random() * 10) }, () => [10000, 5000, 1000, 500, 100, 50, 10, 5, 1][Math.floor(Math.random() * 9)]), pr = 1 + Math.floor(Math.random() * a.reduce((x, y) => x + y, 0) * 1.1), x = W.chooseNotes(mkN(a), pr), y = brute(a, pr); same = same && (x ? y && x.notes.length === y.k && x.sum === y.t : !y); }
  const t0 = Date.now(); for (let i = 0; i < 50; i++) W.chooseNotes(mkN([10000, 5000, 1000, 500, 100, 50, 10, 5, 1].flatMap((x) => Array(16).fill(x))), 73219); rec('note choice equals trying every combination (400 random wallets), and is fast for a full wallet', same, (Date.now() - t0) / 50 + ' ms');
  console.log(`\n${all - bad} of ${all} checks passed`); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
