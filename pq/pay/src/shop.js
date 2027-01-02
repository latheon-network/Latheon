'use strict';
const { $, show, short, store, setup, save, orderLink, refundFrom, files, codeFrom, linkCode } = require('./page'), before = require('./before'); require('./texts');
const { receiptCard, receiptHtml, reportHtml, reportCsv, rows } = require('./paper'), { TEMPLATES } = require('../../../pay/src/report-templates');
const { say, t, initLanguage, locale } = require('../../../pay/src/i18n'), { canScan, camera, stopCamera, drawQr, startProof } = require('../../../pay/src/prove-ui');
const MAX_PRICE = 100000, MANY = 16;
let env, w, order = null, timer = 0, started = 0, refunding = null, cart = new Map(), code = null;
const why = (e) => e.reason || e.message, lth = (n) => n + ' LTH', orders = () => Object.values(w.store.get('orders', {})).sort((a, b) => b.k - a.k), returned = (o) => Object.values(w.store.get('refunds', {})).filter((x) => x.order === o.hash).reduce((s, x) => s + x.amount, 0);

function home() { stopCamera(); order = null; refunding = null; clearTimeout(timer); $('price').value = ''; say($('err'), ''); if (!store.get('shop-saved')) return showKey(); cart = new Map(); drawGoods(); document.querySelector('.before').hidden = !env.cfg.before || !before.hasShop(); show('new'); balance(); }
function showKey() { $('k-key').value = w.text; $('k-saved').checked = false; $('k-done').disabled = true; say($('k-copy'), 'Copy the key'); show('first'); }
async function balance() { try { const s = await w.scan(); $('n-sum').textContent = lth(s.balance); say($('n-note'), ''); $('join').hidden = s.unspent.length <= MANY || !env.planJoins(s.unspent, env.pools.coins, { maxPayments: 1 }).length; } catch (e) { say($('n-note'), 'Could not read the network: {0}', why(e)); } }
async function create() {
  const items = [...cart].map(([name, n]) => [name, n, goods().find((g) => g[0] === name)[1]]), price = items.length ? total() : Number($('price').value.trim()); say($('err'), ''); if (!Number.isInteger(price) || price < 1 || price > MAX_PRICE) return say($('err'), `The price must be a whole number from 1 to ${MAX_PRICE}`);
  $('create').disabled = true;
  try { order = await w.newOrder(price, { shop: settings().name || '', items }); const link = orderLink(order); drawQr($('qr'), link); $('w-amount').textContent = price; $('w-order').textContent = short(order.hash); $('w-link').href = link; say($('w-note'), ''); started = Date.now(); show('waiting'); clearTimeout(timer); poll(order); }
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
// ---- goods and the basket
const goods = () => store.get('goods', []), settings = () => store.get('shop-settings', {}), total = () => [...cart].reduce((s, [name, n]) => s + n * goods().find((g) => g[0] === name)[1], 0);
const el = (tag, cls, text) => { const x = document.createElement(tag); if (cls) x.className = cls; if (text !== undefined) x.textContent = text; return x; };
function drawGoods() {
  const box = $('g-list'), c = $('g-cart'); box.textContent = ''; c.textContent = ''; const set = (name, n) => { if (n > 0) cart.set(name, Math.min(n, 9999)); else cart.delete(name); drawGoods(); };
  for (const [name, price] of goods()) { const b = el('button', cart.has(name) ? 'in' : ''); b.append(el('span', '', name), el('b', '', lth(price))); b.onclick = () => set(name, (cart.get(name) || 0) + 1); box.append(b); }
  for (const [name, n] of cart) { const l = el('div', 'line'), less = el('button', 'second', '−'), more = el('button', 'second', '+'); less.setAttribute('aria-label', t('One less')); more.setAttribute('aria-label', t('One more')); less.onclick = () => set(name, n - 1); more.onclick = () => set(name, n + 1); l.append(el('span', '', name), less, el('span', 'n', n), more, el('span', 'sum', lth(n * goods().find((g) => g[0] === name)[1]))); c.append(l); }
  const any = cart.size > 0; c.hidden = !any; $('price').hidden = any; $('price-label').hidden = any; say($('price-label'), goods().length ? 'Or enter a price without goods' : 'Price in LTH'); if (any) { const s = el('p', 'total'), a = el('span'); say(a, 'Total'); s.append(a, el('span', '', lth(total()))); c.append(s); }
}
function editGoods() {
  const box = $('e-list'); box.textContent = ''; say($('e-err'), '');
  for (const [name, price] of goods()) { const l = el('div', 'line card'), b = el('button', 'second', '×'); l.style.flexDirection = 'row'; b.setAttribute('aria-label', t('Remove')); b.onclick = () => { store.set('goods', goods().filter((g) => g[0] !== name)); editGoods(); }; l.append(el('span', '', name), el('span', 'sum', lth(price)), b); box.append(l); }
  show('goods');
}
function addGoods() {
  const name = $('e-name').value.trim(), price = Number($('e-price').value.trim()); if (!name) return say($('e-err'), 'Enter a name'); if (!Number.isInteger(price) || price < 1 || price > MAX_PRICE) return say($('e-err'), `The price must be a whole number from 1 to ${MAX_PRICE}`);
  if (goods().some((g) => g[0] === name)) return say($('e-err'), 'These goods are in the list already'); if (goods().length >= 200) return say($('e-err'), 'The list is full'); store.set('goods', [...goods(), [name, price]]); $('e-name').value = ''; $('e-price').value = ''; editGoods(); $('e-name').focus();
}
// ---- one order, and proving it
function receipt(o) {
  receiptCard($('t-paper'), { receipt: o.receipt, price: o.price, time: o.time, hash: o.hash, txHash: null }); $('t-state').className = 'small center ' + (o.paid ? 'teal' : 'soft'); const back = returned(o); if (back) say($('t-state'), 'Returned: {0} LTH', back); else say($('t-state'), o.paid ? 'Paid' : 'Not paid yet');
  $('t-prove').hidden = !o.paid; $('t-prove').onclick = () => prove(o, () => receipt(o)); $('t-save').onclick = () => save(`latheon-receipt-${o.hash.slice(2, 10)}.html`, receiptHtml({ receipt: o.receipt, price: o.price, time: o.time, hash: o.hash }), 'text/html;charset=utf-8'); $('t-back').onclick = sales; show('receipt');
}
function prove(o, back = sales) { startProof({ what: ['The shop received {0} LTH, order {1}', o.price, short(o.hash)], knownCode: code, back: () => { code = null; back(); }, make: (c) => w.proveReceived(o, c) }); }
// ---- a marketplace: it gets a book of orders it can make in our name, never a key that spends
const pageLink = (name, hash) => new URL(name, location.href.replace(/[?#].*$/, '')).href + hash;
function openMarket(text) { order = null; clearTimeout(timer); say($('m-err'), ''); say($('m-state'), ''); $('m-out').hidden = true; $('m-list').value = ''; show('market'); if (text) takeSales(text); }
async function makeBook() {
  say($('m-err'), ''); if (!goods().length) return say($('m-err'), 'Add your goods first'); if (!settings().name) return say($('m-err'), 'Enter the name of the shop first: Close the day, Details for the report'); $('m-make').disabled = true;
  try { const code = await env.W.leaveLong(env.pools.prover, env.relayer, await w.makeBook(30, { shop: settings().name, goods: goods() })), link = pageLink('market.html', '#shop=' + code); drawQr($('m-qr'), link); $('m-out').hidden = false; say($('m-copy'), 'Copy the link'); $('m-copy').onclick = () => navigator.clipboard.writeText(link).then(() => say($('m-copy'), 'Copied'), () => say($('m-copy'), 'Could not copy')); }
  catch (e) { say($('m-err'), why(e)); } finally { $('m-make').disabled = false; }
}
async function takeSales(text) {
  const code = linkCode('sales', text); say($('m-err'), ''); say($('m-state'), ''); if (!code) return say($('m-err'), 'This is not a list of sales');
  try { const n = w.addSales(await env.W.readLong(env.pools.prover, env.relayer, code)); say($('m-state'), 'New sales in your list: {0}', n); } catch (e) { say($('m-err'), why(e)); }
}
// ---- closing the day: the report. No money moves.
function openDay() {
  order = null; clearTimeout(timer); say($('d-err'), ''); say($('d-note'), ''); const s = settings(), tpl = TEMPLATES[s.template] || TEMPLATES.test, box = $('d-fields'); box.textContent = '';
  for (const [id, label] of [...tpl.fields, ['taxRate', 'Tax rate, %']]) { const l = el('label'), a = el('span'), i = el('input'); say(a, label); i.value = s[id] || ''; i.id = 'f-' + id; i.maxLength = id === 'taxRate' ? 5 : 60; i.autocomplete = 'off'; i.oninput = () => store.set('shop-settings', { ...settings(), [id]: i.value.trim() }); l.append(a, i); box.append(l); }
  const past = w.store.get('reports', []).slice().reverse(), list = $('d-past'); $('d-past-title').hidden = !past.length; list.textContent = ''; for (const r of past) { const b = el('button', 'second'); say(b, 'Report {0}, {1}', r.number, new Date(r.closed * 1000)); b.onclick = () => showReport(r.number); list.append(b); } show('day');
}
async function closeDay() {
  $('d-go').disabled = true; say($('d-err'), ''); say($('d-note'), 'Reading the chain…');
  try { const made = await w.closeDay(settings()); await files.put('report-' + made.record.number, made.signed).catch(() => {}); last = made; showReport(made.record.number); } catch (e) { say($('d-err'), why(e)); } finally { $('d-go').disabled = false; say($('d-note'), ''); }
}
let last = null;
async function showReport(n) {
  const signed = last && last.record.number === n ? last.signed : await files.get('report-' + n).catch(() => null); if (!signed) return say($('d-err'), 'This browser no longer has the report. Use the file you downloaded.');
  const r = env.report.readReport(env.pools.prover, signed), T = r.totals; say($('z-title'), 'Sales report {0}', n); rows($('z-card'), [['Revenue', lth(T.revenue)], ...(T.refunds ? [['Returned to customers', lth(T.refunded)], ['Revenue after refunds', lth(T.net)]] : []), ...(T.taxRate ? [['Tax included', lth(T.tax)]] : []), ['Paid orders', T.paidOrders], ['Orders not paid', T.unpaidOrders], ...(T.reserved ? [['Orders kept for a marketplace', T.reserved]] : [])]);
  $('z-goods').hidden = !r.goods.length; rows($('z-goods'), r.goods.slice(0, 30).map(([name, n2, sum]) => [name ? name + ' × ' + n2 : ['Without a list of goods'], lth(sum)])); const file = 'latheon-sales-report-' + n; $('z-html').onclick = () => save(file + '.html', reportHtml(r, signed), 'text/html;charset=utf-8'); $('z-csv').onclick = () => save(file + '.csv', reportCsv(r), 'text/csv;charset=utf-8'); show('report');
}
async function sales() {
  const box = $('l-items'); box.textContent = ''; const list = orders(); $('l-hint').hidden = !code; show('sales'); if (!list.length) { const p = document.createElement('p'); p.className = 'soft'; say(p, 'No orders yet'); box.append(p); }
  for (const o of list.slice(0, 100)) {
    const c = document.createElement('div'), row = document.createElement('p'), a = document.createElement('b'), d = document.createElement('span'), s = document.createElement('p'); c.className = 'card'; row.className = 'row'; d.className = 'soft small'; s.className = 'small'; a.textContent = lth(o.price); say(d, '{0}', new Date(o.time * 1000)); row.append(a, d); const g = el('p', 'small soft', o.receipt && o.receipt.items.length ? o.receipt.items.map((i) => (i[1] > 1 ? `${i[0]} × ${i[1]}` : i[0])).join(', ') : ''), b = el('button', 'second'); say(b, code ? 'Prove this payment' : 'Show the receipt'); b.onclick = () => (code ? prove(o) : receipt(w.store.get('orders', {})[o.k])); b.hidden = !!code && !o.paid; c.append(row, ...(g.textContent ? [g] : []), s, b); box.append(c);
    const tell = (paid) => { s.className = 'small ' + (paid ? 'teal' : 'soft'); const back = returned(o); if (back) say(s, 'Returned: {0} LTH', back); else say(s, paid ? 'Paid' : 'Not paid yet'); };
    tell(o.paid); if (!o.paid) w.isPaid(o).then((p) => { if (p) { markPaid(o); tell(true); b.hidden = false; } }).catch(() => {});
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
    if (await env.pools.allIn(JSON.parse(q.order.order).outputs.map(env.bytes))) throw new Error('This refund is already paid.'); await w.checkRefund(q, o); refunding = { q, o };
    $('q-order').textContent = short(o.hash); $('q-price').textContent = lth(o.price); $('q-before').textContent = lth(returned(o)); $('q-amount').textContent = lth(q.amount); $('q-in').hidden = true; $('q-card').hidden = false; $('q-go').hidden = false; $('q-go').disabled = false; say($('q-state'), '');
  } catch (e) { say($('q-state'), ''); say($('q-err'), why(e)); }
  return true;
}
async function payRefund() {
  const { q, o } = refunding; $('q-go').disabled = true; $('q-back').disabled = true; say($('q-err'), ''); say($('q-state'), 'Making the proof');
  try { await w.refund(q, o); say($('q-state'), 'Returned: {0} LTH. The money is private in the customer’s wallet at once.', q.amount); $('q-go').hidden = true; refunding = null; } catch (e) { say($('q-state'), ''); say($('q-err'), why(e)); $('q-go').disabled = false; } finally { $('q-back').disabled = false; }
}
function route() { if (/^#sales=/.test(location.hash)) { const x = location.hash; history.replaceState(null, '', location.pathname); return openMarket(x); } const c = codeFrom(location.hash); if (c) { code = c; history.replaceState(null, '', location.pathname); return sales(); } if (/^#refund=/.test(location.hash)) { const x = location.hash; history.replaceState(null, '', location.pathname); openRefund(); readRefund(x); } else home(); }
initLanguage();
setup().then((e) => {
  env = e; w = env.open('shop') || env.create('shop');
  $('create').onclick = create; $('price').onkeydown = (ev) => { if (ev.key === 'Enter') create(); }; for (const id of ['cancel', 'next', 'l-back']) $(id).onclick = () => { code = null; home(); }; $('sales-btn').onclick = sales; $('refund-btn').onclick = openRefund; $('q-back').onclick = home; $('q-go').onclick = payRefund; $('q-read').onclick = () => readRefund($('q-code').value); $('join').onclick = join;
  $('goods-btn').onclick = editGoods; $('e-add').onclick = addGoods; $('e-price').onkeydown = (ev) => { if (ev.key === 'Enter') addGoods(); }; $('e-back').onclick = home; $('day-btn').onclick = openDay; $('market-btn').onclick = () => openMarket(); $('m-make').onclick = makeBook; $('m-take').onclick = () => takeSales($('m-list').value); $('m-back').onclick = home; $('d-back').onclick = home; $('d-go').onclick = closeDay; $('z-back').onclick = openDay;
  $('q-scan').onclick = () => { $('q-camera').hidden = false; $('q-scan').hidden = true; camera($('q-camera'), (t) => { if (before.leave(env.cfg.before, t)) return true; if (!refundFrom(t)) { say($('q-err'), 'This is not a refund code.'); return false; } readRefund(t); return true; }, (m) => { say($('q-err'), m); $('q-camera').hidden = true; }); };
  $('key-btn').onclick = showKey; $('k-saved').onchange = () => { $('k-done').disabled = !$('k-saved').checked; }; $('k-done').onclick = () => { store.set('shop-saved', true); home(); }; $('k-copy').onclick = () => navigator.clipboard.writeText(w.text).then(() => say($('k-copy'), 'Copied'), () => say($('k-copy'), 'Could not copy')); $('k-file').onclick = () => save('latheon-shop-key.txt', w.text + '\n');
  window.addEventListener('hashchange', route); route();
}).catch((e) => { say($('fatal'), e.message); show('error'); });
