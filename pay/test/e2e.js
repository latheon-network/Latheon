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
const O = require('../src/order'), W = require('../src/wallet'), { makeSender } = require('../src/sender');
const B = path.join(ROOT, 'circuits', 'build', 'withdraw_v6', 'withdraw_v6');
const artifacts = { wasm: new Uint8Array(fs.readFileSync(B + '.wasm')), zkey: new Uint8Array(fs.readFileSync(B + '_final.zkey')) };
let bad = 0, all = 0; const rec = (n, ok, x) => { all++; if (!ok) bad++; console.log((ok ? 'PASS ' : 'FAIL ') + n + (x ? '   [' + x + ']' : '')); };

(async () => {
  const c = await startChain(8546), { provider, router, payRouter } = c;
  const key = (await depositAny(c.signer, router, parseEther('100'))).masterKey, key2 = (await depositAny(c.signer, router, parseEther('99'))).masterKey;
  const sw = Wallet.createRandom(); await (await c.signer.sendTransaction({ to: sw.address, value: parseEther('10') })).wait();
  const sender = makeSender({ rpcUrl: c.rpcUrl, privateKey: sw.privateKey, payRouter, chainId: router.net.chainId });
  const balance = (a) => provider.getBalance(a);
  const payOnce = async (keys, price, o = {}) => {
    const order = O.orderFromLink('https://x/' + O.orderToHash(O.newOrder(Wallet.createRandom().address, price))), state = await W.scan(provider, router, keys);
    const p = await W.buildPayment({ provider, router, payRouter, order, state, key: keys[0], changeIndex: state.nextChange[keys[0]], snarkjs, artifacts });
    if (o.edit) p.data = o.edit(p.data);
    const [code, res] = await sender.handle({ data: p.data }); if (code === 200) await provider.waitForTransaction(res.txHash);
    return { order, p, code, res, state, paid: await c.pay.paidOrders(O.orderRefOf(order)), got: await balance(order.merchant) };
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
  let msg = ''; try { await payOnce([key], 10); } catch (e) { msg = e.message; } rec('too little money: refused on the phone', msg.includes('Not enough'), msg);
  const bads = ['#m=0x12&p=5&s=0x00', O.orderToHash(a.order).replace('p=76', 'p=0'), O.orderToHash(a.order).replace('p=76', 'p=7.5'), O.orderToHash(a.order).slice(0, -2)];
  rec('broken QR links are refused', bads.every((l) => { try { O.orderFromLink(l); return false; } catch { return true; } }) && O.orderFromLink('https://x/') === null);
  // a single note of a fixed pool next to a master key
  const single = generateNote(router.pools[0]); await (await new Contract(router.pools[0].address, ['function deposit(uint256) payable'], c.signer).deposit(single.commitment, { value: parseEther('100') })).wait();
  s = await W.scan(provider, router, [single.note, key]); rec('a single 100 note is found next to a master key', s.balance === 109 && s.nextChange[key] === 2, String(s.balance));
  const order = O.newOrder(Wallet.createRandom().address, 60), p = await W.buildPayment({ provider, router, payRouter, order, state: s, key, changeIndex: 2, snarkjs, artifacts }), [cd, rs] = await sender.handle({ data: p.data }); if (cd === 200) await provider.waitForTransaction(rs.txHash);
  s = await W.scan(provider, router, [single.note, key]); rec('paying 60 with it: the change 40 is under the master key', (await balance(order.merchant)) === parseEther('60') && s.balance === 49 && (await W.scan(provider, router, [key])).balance === 49, rs.error);
  console.log(`\n${all - bad} of ${all} checks passed`); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
