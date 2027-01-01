'use strict';
// A marketplace: goods of many shops in one basket, one payment, and every shop has its money at once. This page holds a till of each shop
// (pq/sdk/src/wallet.js, Till): it can make and sign orders, but has no key that spends. A real marketplace would run the same tills on its server.
const { $, show, store, setup, part, basketLink, linkCode } = require('./page'); require('./texts');
const { say, t, initLanguage } = require('../../../pay/src/i18n'), { drawQr } = require('../../../pay/src/prove-ui'), { rows } = require('./paper');
let env, tills = [], cart = new Map(), current = null, timer = 0; const why = (e) => e.reason || e.message, lth = (n) => n + ' LTH', settings = () => store.get('market', {});
const el = (tag, cls, text) => { const x = document.createElement(tag); if (cls) x.className = cls; if (text !== undefined) x.textContent = text; return x; }, said = (tag, cls, ...text) => { const x = el(tag, cls); say(x, ...text); return x; };
const openTills = () => { tills = store.get('market-shops', []).map(({ id, book }) => Object.assign(new env.W.Till({ prover: env.pools.prover, host: env.pools.host, relayer: env.relayer, book, coins: env.pools.coins, store: part('till-' + id) }), { id })); };
const priceOf = (till, name) => till.book.goods.find((g) => g[0] === name)[1], lines = () => [...cart].map(([key, n]) => { const [id, name] = JSON.parse(key), till = tills.find((x) => x.id === id); return { key, till, name, n, sum: n * priceOf(till, name) }; }), total = () => lines().reduce((s, l) => s + l.sum, 0);

function home() { clearTimeout(timer); current = null; cart = new Map(); openTills(); if (!tills.length) return shops(); show('store'); draw(); }
function draw() {
  $('s-name').textContent = settings().name || t('Marketplace'); const box = $('s-goods'), c = $('s-cart'); box.textContent = ''; c.textContent = ''; say($('s-err'), ''); const set = (key, n) => { if (n > 0) cart.set(key, Math.min(n, 999)); else cart.delete(key); draw(); };
  for (const till of tills) { const g = el('div', 'goods'); box.append(el('h2', '', till.book.shop), g); for (const [name, price] of till.book.goods) { const key = JSON.stringify([till.id, name]), b = el('button', cart.has(key) ? 'in' : ''); b.disabled = !till.left; b.append(el('span', '', name), el('b', '', lth(price))); b.onclick = () => set(key, (cart.get(key) || 0) + 1); g.append(b); } if (!till.left) box.append(said('p', 'small gold', 'This shop has no orders left here. It has to send a new link.')); }
  for (const l of lines()) { const d = el('div', 'line'), less = el('button', 'second', '−'), more = el('button', 'second', '+'), name = el('span', '', l.name); name.append(el('small', 'soft', ' · ' + l.till.book.shop)); less.setAttribute('aria-label', t('One less')); more.setAttribute('aria-label', t('One more')); less.onclick = () => set(l.key, l.n - 1); more.onclick = () => set(l.key, l.n + 1); d.append(name, less, el('span', 'n', l.n), more, el('span', 'sum', lth(l.sum))); c.append(d); }
  c.hidden = $('s-buy').hidden = !cart.size; if (cart.size) { const s = el('p', 'total'); s.append(said('span', '', 'Total'), el('span', '', lth(total()))); c.append(s); }
}
// ---- one order for each shop, one QR code for the customer
async function buy() {
  $('s-buy').disabled = true; say($('s-err'), '');
  try {
    const all = lines(), made = []; for (const till of tills) { const mine = all.filter((l) => l.till === till); if (mine.length) made.push({ till, order: await till.newOrder(mine.reduce((s, l) => s + l.sum, 0), { items: mine.map((l) => [l.name, l.n, priceOf(till, l.name)]) }) }); }
    const sum = total(), link = basketLink(await env.W.leaveBasket(env.pools.prover, env.relayer, { market: settings().name || '', orders: made.map((x) => x.order) }), sum); current = made; drawQr($('qr'), link); $('w-amount').textContent = sum; $('w-link').href = link; say($('w-note'), ''); show('waiting'); poll(made, sum);
  } catch (e) { say($('s-err'), why(e)); } finally { $('s-buy').disabled = false; }
}
async function poll(made, sum) {
  if (current !== made) return;
  try { if ((await Promise.all(made.map((x) => env.pools.allIn(x.till.outputs(x.order))))).every(Boolean)) { if (current !== made) return; for (const x of made) mark(x.till, x.order.k); $('p-amount').textContent = sum; rows($('p-shops'), made.map((x) => [x.till.book.shop, lth(x.order.price)])); return show('paid'); } say($('w-note'), ''); }
  catch { say($('w-note'), 'No connection to the network. Trying again…'); }
  if (current === made) timer = setTimeout(() => poll(made, sum), 500);
}
const mark = (till, k) => till.store.set('orders', till.orders.map((o) => (o.k === k ? { ...o, paid: true } : o)));
// ---- the shops
function shops() {
  clearTimeout(timer); current = null; $('h-name').value = settings().name || ''; say($('h-err'), ''); $('h-link').value = ''; const box = $('h-list'); box.textContent = '';
  for (const till of tills) { const c = el('div', 'card'), b = el('button', 'second'), x = el('button', 'second'), sold = till.orders.filter((o) => o.paid); rows(c, [[till.book.shop, lth(sold.reduce((s, o) => s + o.price, 0))], ['Sales', sold.length], ['Orders left', till.left]]); say(b, 'List of sales for the shop'); b.disabled = !sold.length; b.onclick = () => sales(till); say(x, 'Remove'); x.onclick = () => { store.set('market-shops', store.get('market-shops', []).filter((y) => y.id !== till.id)); openTills(); shops(); }; c.append(b, x); box.append(c); }
  show('shops');
}
async function add(text) {
  const code = linkCode('shop', text); say($('h-err'), ''); if (!code) return say($('h-err'), 'This is not the link of a shop'); $('h-add').disabled = true;
  try {
    const book = await env.W.readLong(env.pools.prover, env.relayer, code), list = store.get('market-shops', []), id = code.slice(0, 12), ok = book && book.format === env.W.BOOK_FORMAT && typeof book.shop === 'string' && Array.isArray(book.goods) && book.goods.every((g) => typeof g[0] === 'string' && Number.isInteger(g[1]) && g[1] > 0);
    if (!ok) throw new Error('This is not the link of a shop'); if (book.chainId !== String(env.pools.chainId) || book.contract !== env.pools.contract) throw new Error('This key belongs to another network'); if (!list.some((x) => x.id === id) && !store.set('market-shops', [...list, { id, book }])) throw new Error('This browser does not allow the page to keep its data'); openTills(); shops();
  } catch (e) { say($('h-err'), why(e)); } finally { $('h-add').disabled = false; }
}
async function sales(till) {
  try { const code = await env.W.leaveLong(env.pools.prover, env.relayer, till.orders.filter((o) => o.paid).map(({ k, price, time, receipt, hash }) => ({ k, price, time, receipt, hash }))), link = new URL('shop.html', location.href.replace(/[?#].*$/, '')).href + '#sales=' + code; say($('l-title'), 'Sales for {0}', till.book.shop); drawQr($('l-qr'), link); say($('l-copy'), 'Copy the link'); $('l-copy').onclick = () => navigator.clipboard.writeText(link).then(() => say($('l-copy'), 'Copied'), () => say($('l-copy'), 'Could not copy')); show('list'); } catch (e) { say($('h-err'), why(e)); }
}
function route() { if (/^#shop=/.test(location.hash)) { const x = location.hash; history.replaceState(null, '', location.pathname); openTills(); shops(); add(x); } else home(); }
initLanguage();
setup().then((e) => {
  env = e; $('s-buy').onclick = buy; $('s-shops').onclick = shops; $('cancel').onclick = home; $('next').onclick = home; $('h-add').onclick = () => add($('h-link').value); $('h-back').onclick = home; $('l-back').onclick = shops; $('h-name').oninput = () => store.set('market', { ...settings(), name: $('h-name').value.trim() }); window.addEventListener('hashchange', route); route();
}).catch((e) => { say($('fatal'), e.message); show('error'); });
