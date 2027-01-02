'use strict';
const { $, show, store, setup, save, orderFrom, codeFrom } = require('./page'), before = require('./before'); require('./texts');
const { receiptCard, receiptHtml } = require('./paper'), money = require('./money');
const { say, initLanguage } = require('../../../pay/src/i18n'), { canScan, camera, stopCamera, drawQr, startProof } = require('../../../pay/src/prove-ui');
const TRY_PRICE = 5, MANY = 16;
let env, w = null, qr = null, job = null, busy = false, asking = null, code = null;
const why = (e) => e.reason || e.message, counts = (notes) => { const m = new Map(); for (const n of notes) m.set(n.coins, (m.get(n.coins) || 0) + 1); return [...m].sort((a, b) => b[0] - a[0]).map(([v, n]) => (n > 1 ? `${n} × ${v}` : v)); };

const offerOld = () => document.querySelectorAll('.before').forEach((e) => { e.hidden = !env.cfg.before || !before.keys(store).length; });
function home() { stopCamera(); offerOld(); qr = null; job = null; asking = null; history.replaceState(null, '', location.pathname); if (!w) return show('setup'); show('wallet'); refresh(); }
async function refresh() {
  $('b-try').hidden = !store.get('test'); $('b-total').textContent = w.state ? w.state.balance : '…'; say($('b-note'), 'Looking for your money…');
  try {
    const s = await w.scan(); $('b-total').textContent = s.balance; say($('b-note'), ''); say($('b-notes'), counts(s.unspent).map((x) => String(x).includes('×') ? x : '1 × ' + x).join(' · ') || 'No notes');
    $('b-join').hidden = s.unspent.length <= MANY || !env.planJoins(s.unspent, env.pools.coins, { maxPayments: 1 }).length;
  } catch (e) { say($('b-note'), 'Could not read the network: {0}', why(e)); }
}
// ---- a test wallet. The server made its key and knows it, so all the money goes to a key of this browser at once: a payment to oneself.
async function takeGuest() {
  const b = $('g-take'); b.disabled = true; say($('key-err'), ''); say($('g-state'), 'Getting your test wallet…');
  try {
    let text = store.get('guest');   // one that was taken but not moved yet
    if (!text) { const r = await fetch(env.cfg.guest, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(20000) }).catch(() => null), j = r && await r.json().catch(() => null); if (!j || !j.key) throw new Error((j && j.error) || 'The server did not answer'); text = j.key; store.set('guest', text); }
    const own = env.open('wallet') || env.create('wallet'), g = env.wallet(env.W.keyFromString(env.pools.prover, text).key, 'guest'); say($('g-state'), 'Moving the money to your own key…'); await g.scan();
    if (g.state.balance) { const lane = await own.take(env.W.LANE.WALLET), notes = own.notesFor(lane, g.state.balance); await g.send(await g.prepare({ outputs: notes.map((n) => own.out(n.pool, n)), price: g.state.balance })); }
    store.set('guest', null); store.set('test', true); w = own; if (qr) openOrder(); else home();
  } catch (e) { say($('key-err'), why(e)); } finally { b.disabled = false; say($('g-state'), ''); }
}
function openKey(text) {
  say($('key-err'), '');
  try { w = env.create('wallet', text); } catch (e) { return say($('key-err'), /not a Latheon key/.test(e.message) ? 'This is not a Latheon key. It starts with lkey1-' : /typing error/.test(e.message) ? 'The key has a typing error.' : e.message); }
  $('key').value = ''; if (qr) openOrder(); else home();
}
async function tryPayment() {
  $('g-pay').disabled = true;
  try { const shop = env.open('shop') || env.create('shop'); const o = await shop.newOrder(TRY_PRICE, { shop: 'Test shop', items: [['Coffee', 1, 3], ['Cookie', 2, 1]] }); qr = { code: o.code, price: o.price }; openOrder(); } catch (e) { say($('b-note'), why(e)); } finally { $('g-pay').disabled = false; }
}
// ---- an order. It is checked and proven while the customer reads the price; pressing Pay only sends it.
async function openOrder() {
  if (!w) return show('setup'); const q = qr; busy = false; job = null;
  $('o-amount').textContent = q.price; say($('o-msg'), 'Checking the order…'); $('o-msg').className = 'soft'; $('pay').disabled = true; $('o-plan').hidden = true; $('o-goods').hidden = true; show('order');
  try {
    const [order, s] = await Promise.all([w.load(q), w.scan()]); if (qr !== q) return;
    drawGoods(order);
    if ((await Promise.all(order.orders.map((o) => env.pools.allIn(o.outputs)))).some(Boolean)) { say($('o-msg'), 'This order is already paid.'); $('o-msg').className = 'gold'; return; }
    const pick = env.W.chooseNotes(s.unspent, q.price, env.pools.coins);
    if (!pick) { const many = s.balance >= q.price; $('n-why').hidden = !many; if (many) say($('n-why'), 'This payment needs more than 16 notes. Join small notes first.'); $('n-price').textContent = q.price + ' LTH'; $('n-have').textContent = s.balance + ' LTH'; return show('low'); }
    $('o-notes').textContent = counts(pick.notes).join(' + ') + ' LTH'; $('o-change').textContent = pick.change + ' LTH'; $('o-plan').hidden = false; say($('o-msg'), ''); $('pay').disabled = false; prepare(q, order, pick.notes);
  } catch (e) { if (qr !== q) return; say($('o-msg'), why(e)); $('o-msg').className = 'red'; }
}
/** What is paid, shop by shop. */
function drawGoods(order) {
  const box = $('o-goods'); box.textContent = ''; if (order.market) { const p = document.createElement('p'); p.className = 'soft'; say(p, 'Marketplace: {0}', order.market); box.append(p); }
  for (const o of order.orders) if (o.receipt) { const c = document.createElement('div'); c.className = 'card'; receiptCard(c, { receipt: o.receipt, price: o.price, short: true }); box.append(c); } box.hidden = !box.children.length;
}
function prepare(q, order, notes) {
  const t0 = performance.now(), j = { q, order, notes, done: 0, step: null };
  j.made = w.prepare({ outputs: order.outputs, price: q.price, notes, onProof: (i) => { j.done = i; if (j.step) j.step(); } }).then((p) => { p.orders = order.orders; j.ms = performance.now() - t0; return p; }); j.made.catch(() => {}); return (job = j);
}
async function pay() {
  if (busy || !job) return; busy = true; let j = job; const t0 = performance.now(), early = j.ms !== undefined; say($('g-title'), 'Making the proof'); $('g-bar').removeAttribute('value'); show('paying'); let sending = false;
  try {
    const step = () => { $('g-bar').max = j.notes.length + 1; if (j.done) $('g-bar').value = j.done; }; j.step = step; step();
    const p = await j.made; say($('g-title'), 'Paying the shop'); $('g-bar').max = 1; $('g-bar').value = 1; sending = true; const r = await w.send(p), sec = (ms) => (ms / 1000).toFixed(1);
    if (r.state !== 'paid') throw Object.assign(new Error('The relayer did not answer'), { sent: true });
    $('d-receipt').onclick = () => (j.order.orders.length > 1 ? payments() : receipt(r.reference, j.order.orders[0].hash, home)); say($('d-receipt'), j.order.orders.length > 1 ? 'Show the receipts' : 'Show the receipt');
    $('d-amount').textContent = j.q.price; $('d-change').textContent = p.change + ' LTH'; say($('d-time'), early ? '{0} s (proof made before: {1} s)' : '{0} s (proof {1} s)', sec(performance.now() - t0), sec(j.ms));
    $('d-tx').hidden = !r.txHash || !env.explorer; if (r.txHash) $('d-tx').href = env.explorer + '/tx/' + r.txHash; history.replaceState(null, '', location.pathname); show('done');
  } catch (e) {
    say($('f-text'), sending && e.sent ? 'The payment was sent, but there is no answer yet. Do not pay again: look at the shop screen first.' : 'Nothing was paid. Your money is still private and yours.'); say($('f-why'), why(e)); show('failed');
  } finally { busy = false; }
}
function scanOrder() { show('scan'); say($('s-err'), ''); camera($('video'), (t) => { if (before.leave(env.cfg.before, t)) return true; const q = orderFrom(t); if (!q) { say($('s-err'), 'This is not a Latheon order.'); return false; } qr = q; openOrder(); return true; }, (m) => say($('s-err'), m)); }
async function join() {
  $('join').disabled = true;
  try { const tell = () => say($('b-note'), 'Joining… {0} notes left', w.state.unspent.length); tell(); while (await w.join({ onPayment: () => { $('b-total').textContent = w.state.balance; tell(); } })); await refresh(); } catch (e) { say($('b-note'), why(e)); } finally { $('join').disabled = false; }
}
// ---- payments of this browser, and asking for money back
function payments() {
  const box = $('r-items'), list = Object.entries(w.store.get('payments', {})).filter(([, x]) => x.orders).sort((a, b) => b[1].time - a[1].time); box.textContent = '';
  if (!list.length) { const p = document.createElement('p'); p.className = 'soft'; say(p, 'No payments in this browser yet.'); box.append(p); }
  for (const [ref, x] of list) {
    const c = document.createElement('div'), row = document.createElement('p'), a = document.createElement('b'), d = document.createElement('span'); c.className = 'card'; row.className = 'row'; d.className = 'soft small'; a.textContent = x.price + ' LTH'; say(d, '{0}', new Date(x.time * 1000)); row.append(a, d); c.append(row);
    for (const o of x.orders) { const rc = (w.store.get('receipts', {})[o.hash] || {}).receipt, g = document.createElement('p'), b = document.createElement('button'); g.className = 'small soft'; g.textContent = [rc && rc.shop, rc && rc.items.map((i) => i[0]).join(', ')].filter(Boolean).join(': ') + (x.orders.length > 1 ? ` · ${o.price} LTH` : ''); b.className = 'second'; say(b, code ? 'Prove this payment' : 'Show the receipt'); b.onclick = () => (code ? prove(ref, x, o.hash) : receipt(ref, o.hash, payments)); c.append(...(g.textContent ? [g] : []), b); }
    box.append(c);
  }
  $('r-hint').hidden = !code; show('receipt-list');
}
function receipt(ref, hash, back) {
  const x = w.store.get('payments', {})[ref], o = x.orders.find((y) => y.hash === hash), rc = w.store.get('receipts', {})[hash], data = { receipt: rc && rc.receipt, price: o.price, time: rc ? rc.time : x.time, hash, txHash: x.txHash };
  receiptCard($('t-paper'), data); $('t-save').onclick = () => save(`latheon-receipt-${hash.slice(2, 10)}.html`, receiptHtml({ ...data, signed: rc && rc.signed }), 'text/html;charset=utf-8'); $('t-prove').onclick = () => prove(ref, x, hash, () => receipt(ref, hash, back)); $('t-back-money').onclick = () => ask(ref, x, o); $('t-back').onclick = back; show('receipt');
}
function prove(ref, x, hash, back = payments) { const o = x.orders.find((y) => y.hash === hash); startProof({ what: ['You paid {0} LTH, {1}', o.price, new Date(x.time * 1000)], knownCode: code, back: () => { code = null; back(); }, make: (c) => w.provePaid(ref, c, hash) }); }
function ask(ref, x, o) {
  asking = null; say($('a-what'), 'You paid {0} LTH, {1}', o.price, new Date(x.time * 1000)); $('a-amount').value = o.price; say($('a-err'), ''); $('a-form').hidden = false; $('a-out').hidden = true; $('a-qr').hidden = false; show('ask');
  $('a-make').onclick = async () => {
    const amount = Number($('a-amount').value.trim()); if (!Number.isInteger(amount) || amount < 1 || amount > o.price) return say($('a-err'), 'Enter a whole number from 1 to {0}', o.price); $('a-make').disabled = true; say($('a-err'), '');
    try {
      const code = await w.askRefund(ref, amount, o.hash), link = new URL('shop.html', location.href.replace(/[?#].*$/, '')).href + '#refund=' + code, back = (await w.readRefund(code)).order; drawQr($('a-qr'), link, 'L'); $('a-form').hidden = true; $('a-out').hidden = false; say($('a-state'), 'Waiting for the shop…');
      say($('a-copy'), 'Copy the link'); $('a-copy').onclick = () => navigator.clipboard.writeText(link).then(() => say($('a-copy'), 'Copied'), () => say($('a-copy'), 'Could not copy')); watch((asking = { order: back }));
    } catch (e) { say($('a-err'), why(e)); } finally { $('a-make').disabled = false; }
  };
}
async function watch(a) {
  while (asking === a && $('ask').classList.contains('on')) { if (await env.pools.allIn(JSON.parse(a.order.order).outputs.map(env.bytes)).catch(() => false)) { await w.scan().catch(() => {}); if (asking !== a) return; say($('a-state'), 'The money is back in your wallet, private.'); $('a-qr').hidden = true; $('a-copy').hidden = true; asking = null; return; } await new Promise((r) => setTimeout(r, 1000)); }
}
function route() { const c = codeFrom(location.hash); if (c && w) { code = c; history.replaceState(null, '', location.pathname); return payments(); } const q = orderFrom(location.href); if (q) { qr = q; openOrder(); } else home(); }
initLanguage();
setup().then((e) => {
  env = e; w = env.open('wallet'); if (store.get('guest')) w = null;
  $('g-take').onclick = takeGuest; $('save').onclick = () => openKey($('key').value.trim() || 'x'); $('empty').onclick = () => openKey(); $('scan-btn').hidden = !canScan(); $('scan-btn').onclick = scanOrder; $('s-back').onclick = home; $('refresh').onclick = refresh; $('receipts').onclick = payments; $('a-back').onclick = () => { asking = null; $('a-copy').hidden = false; payments(); };
  $('pay').onclick = pay; $('g-pay').onclick = tryPayment; $('join').onclick = join; $('retry').onclick = () => (qr ? openOrder() : home()); document.querySelectorAll('.home').forEach((b) => { b.onclick = () => { code = null; home(); }; });
  const { moveAll } = money.init({ env, wallet: () => w, why });
  document.querySelectorAll('.before-go').forEach((b) => { b.onclick = async () => { const fresh = !w; if (!(await moveAll(() => (w ??= env.open('wallet') || env.create('wallet'))))) return; if (!before.keys(store).length) document.querySelectorAll('.before-go').forEach((x) => { x.hidden = true; }); if (fresh && w) { show('wallet'); } await refresh(); if (!w) offerOld(); }; });
  $('my-key').onclick = () => { $('m-key').value = w.text; say($('m-copy'), 'Copy the key'); show('mykey'); }; $('m-copy').onclick = () => navigator.clipboard.writeText(w.text).then(() => say($('m-copy'), 'Copied'), () => say($('m-copy'), 'Could not copy')); $('m-file').onclick = () => save('latheon-wallet-key.txt', w.text + '\n');
  window.addEventListener('hashchange', route); route();
}).catch((e) => { say($('fatal'), e.message); show('error'); });
