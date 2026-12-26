'use strict';
const { Wallet, Contract, keccak256, AbiCoder, hexlify, randomBytes } = require('ethers');
const O = require('./order'), { $, show, short, store, setup } = require('./page');
const { say, t, initLanguage, locale } = require('./i18n');
const { proveShop, salesOf, codeFrom } = require('./proof'), { drawQr, startProof, drawList } = require('./prove-ui');

let env, order = null, timer = 0, started = 0, code = null;
const seed = () => { let s = store.get('shop-seed'); if (!s) { s = hexlify(randomBytes(32)); if (!store.set('shop-seed', s)) throw new Error('This browser does not allow the page to keep the shop key'); } return s; };
const keyOf = (n) => keccak256(AbiCoder.defaultAbiCoder().encode(['string', 'bytes32', 'uint256'], ['latheon.pay.shop', seed(), n]));   // a new receiving address for every order

function create() {
  say($('err'), '');
  try {
    const n = store.get('shop-count', 0); order = O.newOrder(new Wallet(keyOf(n)).address, $('price').value.trim()); store.set('shop-count', n + 1); order.n = n;
  } catch (e) { say($('err'), e.message); return; }
  const link = new URL('./', location.href).href.replace(/#.*$/, '') + O.orderToHash(order);
  drawQr($('qr'), link);
  $('w-amount').textContent = O.priceOf(order); $('w-order').textContent = short(O.orderRefOf(order)); $('w-link').href = link;
  say($('w-note'), ''); started = Date.now(); show('waiting'); clearTimeout(timer); poll(order);
}
async function poll(o) {
  if (order !== o) return;
  try {
    const c = new Contract(env.payRouter, O.PAY_ABI, env.provider), ref = O.orderRefOf(o);
    if (await c.paidOrders(ref)) {
      if (order !== o) return;
      $('p-amount').textContent = O.priceOf(o); $('p-order').textContent = short(ref); $('p-time').textContent = new Date().toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      $('p-address').textContent = short(o.merchant); $('p-address').href = env.explorer + '/address/' + o.merchant; $('p-tx').hidden = true; show('paid');
      const logs = await c.queryFilter(c.filters.Paid(ref), env.cfg.payRouterBlock || 0).catch(() => []);
      if (logs.length) { $('p-tx').hidden = false; $('p-tx').href = env.explorer + '/tx/' + logs[0].transactionHash; }
      return;
    }
    const got = await env.provider.getBalance(o.merchant);   // someone may send coins to the address directly: that does not pay the order
    say($('w-note'), got > 0n ? 'Coins arrived at this address, but the order is not paid. Ask the customer to scan the QR code.' : '');
  } catch { say($('w-note'), 'No connection to the network. Trying again…'); }
  if (order === o) timer = setTimeout(() => poll(o), Date.now() - started < 600000 ? 1000 : 5000);
}
// ---- paid orders of this shop, read from the chain, and proving one of them
async function sales() {
  order = null; clearTimeout(timer); drawList($('l-items'), [], 'Reading the chain…'); $('l-hint').hidden = !code; show('sales');
  try {
    const n = store.get('shop-count', 0), addresses = Array.from({ length: n }, (_, i) => new Wallet(keyOf(i)).address);
    const list = await salesOf({ provider: env.provider, payRouter: env.payRouter, fromBlock: env.cfg.payRouterBlock, addresses });
    drawList($('l-items'), list.map((x) => ({ title: x.price + ' LTH', detail: ['Order {0}', short(x.orderRef)], href: env.explorer + '/tx/' + x.tx,
      onProve: () => { startProof({ what: ['The shop received {0} LTH, order {1}', x.price, short(x.orderRef)], knownCode: code, back: sales, make: (c) => proveShop({ privateKey: keyOf(x.n), orderRef: x.orderRef, code: c, router: env.router, payRouter: env.payRouter }) }); code = null; } })), 'No paid orders yet.');
  } catch (e) { drawList($('l-items'), [], 'Could not read the network: {0}', e.shortMessage || e.message); }
}
initLanguage();
setup().then((e) => {
  env = e; seed();
  $('create').onclick = create; $('price').onkeydown = (ev) => { if (ev.key === 'Enter') create(); };
  const again = () => { order = null; clearTimeout(timer); $('price').value = ''; show('new'); $('price').focus(); };
  $('cancel').onclick = again; $('next').onclick = again; $('l-back').onclick = again; $('sales-btn').onclick = sales;
  $('backup').onclick = () => { const n = store.get('shop-count', 0); $('keys').hidden = false; $('keys').value = n ? Array.from({ length: n }, (_, i) => new Wallet(keyOf(i)).address + '  ' + keyOf(i)).join('\n') : t('No orders yet'); };
  const route = () => { const c = codeFrom(location.hash); if (c) { code = c; history.replaceState(null, '', location.pathname); sales(); return true; } return false; };
  window.addEventListener('hashchange', route); if (!route()) show('new');
}).catch((e) => { say($('fatal'), e.message); show('error'); });
