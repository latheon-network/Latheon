'use strict';
const { $, show, short, store, setup, save, orderLink, refundFrom } = require('./page'); require('./texts');
const { say, initLanguage, locale } = require('../../../pay/src/i18n'), { canScan, camera, stopCamera, drawQr } = require('../../../pay/src/prove-ui');
const MAX_PRICE = 100000, MANY = 16;
let env, w, order = null, timer = 0, started = 0, refunding = null;
const why = (e) => e.reason || e.message, lth = (n) => n + ' LTH', orders = () => Object.values(w.store.get('orders', {})).sort((a, b) => b.k - a.k), returned = (o) => Object.values(w.store.get('refunds', {})).filter((x) => x.order === o.hash).reduce((s, x) => s + x.amount, 0);

function home() { stopCamera(); order = null; refunding = null; clearTimeout(timer); $('price').value = ''; say($('err'), ''); if (!store.get('shop-saved')) return showKey(); show('new'); $('price').focus(); balance(); }
function showKey() { $('k-key').value = w.text; $('k-saved').checked = false; $('k-done').disabled = true; say($('k-copy'), 'Copy the key'); show('first'); }
async function balance() { try { const s = await w.scan(); $('n-sum').textContent = lth(s.balance); say($('n-note'), ''); $('join').hidden = s.unspent.length <= MANY || !env.planJoins(s.unspent, env.pools.coins, { maxPayments: 1 }).length; } catch (e) { say($('n-note'), 'Could not read the network: {0}', why(e)); } }
async function create() {
  const price = Number($('price').value.trim()); say($('err'), ''); if (!Number.isInteger(price) || price < 1 || price > MAX_PRICE) return say($('err'), `The price must be a whole number from 1 to ${MAX_PRICE}`);
  $('create').disabled = true;
  try { order = await w.newOrder(price); const link = orderLink(order); drawQr($('qr'), link); $('w-amount').textContent = price; $('w-order').textContent = short(order.hash); $('w-link').href = link; say($('w-note'), ''); started = Date.now(); show('waiting'); clearTimeout(timer); poll(order); }
  catch (e) { say($('err'), why(e)); } finally { $('create').disabled = false; }
}
async function poll(o) {
  if (order !== o) return;
  try {
    if (await w.isPaid(o)) { if (order !== o) return; markPaid(o); $('p-amount').textContent = o.price; $('p-order').textContent = short(o.hash); $('p-time').textContent = new Date().toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' }); show('paid'); return; }
    say($('w-note'), '');
  } catch { say($('w-note'), 'No connection to the network. Trying again…'); }
  if (order === o) timer = setTimeout(() => poll(o), Date.now() - started < 600000 ? 400 : 5000);
}
const markPaid = (o) => { const all = w.store.get('orders', {}); if (all[o.k] && !all[o.k].paid) { all[o.k].paid = Math.floor(Date.now() / 1000); w.store.set('orders', all); } };
async function sales() {
  const box = $('l-items'); box.textContent = ''; const list = orders(); show('sales'); if (!list.length) { const p = document.createElement('p'); p.className = 'soft'; say(p, 'No orders yet'); box.append(p); }
  for (const o of list.slice(0, 100)) {
    const c = document.createElement('div'), row = document.createElement('p'), a = document.createElement('b'), d = document.createElement('span'), s = document.createElement('p'); c.className = 'card'; row.className = 'row'; d.className = 'soft small'; s.className = 'small'; a.textContent = lth(o.price); say(d, '{0}', new Date(o.time * 1000)); row.append(a, d); c.append(row, s); box.append(c);
    const tell = (paid) => { s.className = 'small ' + (paid ? 'teal' : 'soft'); const back = returned(o); if (back) say(s, 'Returned: {0} LTH', back); else say(s, paid ? 'Paid' : 'Not paid yet'); };
    tell(o.paid); if (!o.paid) w.isPaid(o).then((p) => { if (p) { markPaid(o); tell(true); } }).catch(() => {});
  }
}
async function join() {
  $('join').disabled = true; try { const tell = () => say($('n-note'), 'Joining… {0} notes left', w.state.unspent.length); tell(); while (await w.join({ onPayment: tell })); await balance(); } catch (e) { say($('n-note'), why(e)); } finally { $('join').disabled = false; }
}
// ---- money back, from the shop's own private money
function openRefund() { order = null; clearTimeout(timer); refunding = null; $('q-code').value = ''; say($('q-err'), ''); say($('q-state'), ''); $('q-in').hidden = false; $('q-card').hidden = true; $('q-go').hidden = true; $('q-camera').hidden = true; $('q-scan').hidden = !canScan(); show('refund'); }
async function readRefund(text) {
  const code = refundFrom(text); say($('q-err'), ''); if (!code) { say($('q-err'), 'This is not a refund code.'); return false; } stopCamera(); $('q-camera').hidden = true; say($('q-state'), 'Reading the chain…');
  try {
    const q = await w.readRefund(code); let o = null; if (!q || !q.order) throw new Error('This is not a refund code.');
    for (const x of orders()) { const p = x.price >= q.amount && await w.paymentOf(x); if (p && p.reference === q.reference) { o = x; break; } } if (!o) throw new Error('This request is not for a payment to this shop.');
    if (await w.isPaid({ signed: q.order })) throw new Error('This refund is already paid.'); await w.checkRefund(q, o); refunding = { q, o };
    $('q-order').textContent = short(o.hash); $('q-price').textContent = lth(o.price); $('q-before').textContent = lth(returned(o)); $('q-amount').textContent = lth(q.amount); $('q-in').hidden = true; $('q-card').hidden = false; $('q-go').hidden = false; $('q-go').disabled = false; say($('q-state'), '');
  } catch (e) { say($('q-state'), ''); say($('q-err'), why(e)); }
  return true;
}
async function payRefund() {
  const { q, o } = refunding; $('q-go').disabled = true; $('q-back').disabled = true; say($('q-err'), ''); say($('q-state'), 'Making the proof');
  try { await w.refund(q, o); say($('q-state'), 'Returned: {0} LTH. The money is private in the customer’s wallet at once.', q.amount); $('q-go').hidden = true; refunding = null; } catch (e) { say($('q-state'), ''); say($('q-err'), why(e)); $('q-go').disabled = false; } finally { $('q-back').disabled = false; }
}
function route() { if (/^#refund=/.test(location.hash)) { const x = location.hash; history.replaceState(null, '', location.pathname); openRefund(); readRefund(x); } else home(); }
initLanguage();
setup().then((e) => {
  env = e; w = env.open('shop') || env.create('shop');
  $('create').onclick = create; $('price').onkeydown = (ev) => { if (ev.key === 'Enter') create(); }; for (const id of ['cancel', 'next', 'l-back']) $(id).onclick = home; $('sales-btn').onclick = sales; $('refund-btn').onclick = openRefund; $('q-back').onclick = home; $('q-go').onclick = payRefund; $('q-read').onclick = () => readRefund($('q-code').value); $('join').onclick = join;
  $('q-scan').onclick = () => { $('q-camera').hidden = false; $('q-scan').hidden = true; camera($('q-camera'), (t) => { if (!refundFrom(t)) { say($('q-err'), 'This is not a refund code.'); return false; } readRefund(t); return true; }, (m) => { say($('q-err'), m); $('q-camera').hidden = true; }); };
  $('key-btn').onclick = showKey; $('k-saved').onchange = () => { $('k-done').disabled = !$('k-saved').checked; }; $('k-done').onclick = () => { store.set('shop-saved', true); home(); }; $('k-copy').onclick = () => navigator.clipboard.writeText(w.text).then(() => say($('k-copy'), 'Copied'), () => say($('k-copy'), 'Could not copy')); $('k-file').onclick = () => save('latheon-shop-key.txt', w.text + '\n');
  window.addEventListener('hashchange', route); route();
}).catch((e) => { say($('fatal'), e.message); show('error'); });
