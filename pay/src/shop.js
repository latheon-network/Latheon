'use strict';
const { Wallet, Contract, keccak256, AbiCoder, hexlify, randomBytes } = require('ethers');
const qrcode = require('qrcode-generator');
const O = require('./order'), { $, show, short, store, setup } = require('./page');

let env, order = null, timer = 0, started = 0;
const seed = () => { let s = store.get('shop-seed'); if (!s) { s = hexlify(randomBytes(32)); if (!store.set('shop-seed', s)) throw new Error('This browser does not allow the page to keep the shop key'); } return s; };
const keyOf = (n) => keccak256(AbiCoder.defaultAbiCoder().encode(['string', 'bytes32', 'uint256'], ['latheon.pay.shop', seed(), n]));   // a new receiving address for every order

function create() {
  $('err').textContent = '';
  try {
    const n = store.get('shop-count', 0); order = O.newOrder(new Wallet(keyOf(n)).address, $('price').value.trim()); store.set('shop-count', n + 1); order.n = n;
  } catch (e) { $('err').textContent = e.message; return; }
  const link = new URL('./', location.href).href.replace(/#.*$/, '') + O.orderToHash(order);
  const q = qrcode(0, 'M'); q.addData(link); q.make();
  $('qr').innerHTML = q.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
  $('w-amount').textContent = O.priceOf(order); $('w-order').textContent = short(O.orderRefOf(order)); $('w-link').href = link;
  $('w-note').textContent = ''; started = Date.now(); show('waiting'); clearTimeout(timer); poll(order);
}
async function poll(o) {
  if (order !== o) return;
  try {
    const c = new Contract(env.payRouter, O.PAY_ABI, env.provider), ref = O.orderRefOf(o);
    if (await c.paidOrders(ref)) {
      if (order !== o) return;
      $('p-amount').textContent = O.priceOf(o); $('p-order').textContent = short(ref); $('p-time').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      $('p-address').textContent = short(o.merchant); $('p-address').href = env.explorer + '/address/' + o.merchant; $('p-tx').hidden = true; show('paid');
      const logs = await c.queryFilter(c.filters.Paid(ref), env.cfg.payRouterBlock || 0).catch(() => []);
      if (logs.length) { $('p-tx').hidden = false; $('p-tx').href = env.explorer + '/tx/' + logs[0].transactionHash; }
      return;
    }
    const got = await env.provider.getBalance(o.merchant);   // someone may send coins to the address directly: that does not pay the order
    $('w-note').textContent = got > 0n ? 'Coins arrived at this address, but the order is not paid. Ask the customer to scan the QR code.' : '';
  } catch { $('w-note').textContent = 'No connection to the network. Trying again…'; }
  if (order === o) timer = setTimeout(() => poll(o), Date.now() - started < 600000 ? 1000 : 5000);
}
setup().then((e) => {
  env = e; seed();
  $('create').onclick = create; $('price').onkeydown = (ev) => { if (ev.key === 'Enter') create(); };
  const again = () => { order = null; clearTimeout(timer); $('price').value = ''; show('new'); $('price').focus(); };
  $('cancel').onclick = again; $('next').onclick = again;
  $('backup').onclick = () => { const n = store.get('shop-count', 0); $('keys').hidden = false; $('keys').value = n ? Array.from({ length: n }, (_, i) => new Wallet(keyOf(i)).address + '  ' + keyOf(i)).join('\n') : 'No orders yet'; };
  show('new');
}).catch((e) => { $('fatal').textContent = e.message; show('error'); });
