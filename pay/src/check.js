'use strict';
const { newCode, codeFrom, proofFrom, check } = require('./proof');
const { $, show, short, store, setup } = require('./page'), { canScan, camera, stopCamera, drawQr, page } = require('./prove-ui');
const { say, initLanguage } = require('./i18n'), C = require('./closing');
let env;
const code = () => { let c = store.get('check-code'); if (!c) { c = newCode(); store.set('check-code', c); } return c; };
function home() { stopCamera(); history.replaceState(null, '', location.pathname); const link = page('check.html') + '#code=' + code(); drawQr($('c-qr'), link); $('c-code').textContent = code(); $('c-camera').hidden = true; $('c-scan').hidden = !canScan(); say($('c-err'), ''); $('c-text').value = ''; show('ask'); }
async function run(text) {
  const p = proofFrom(text); if (!p) { say($('c-err'), 'This is not a proof of a payment.'); return; }
  stopCamera(); say($('r-title'), 'Checking…'); $('r-ok').hidden = true; $('r-card').hidden = true; say($('r-text'), ''); $('r-text').className = 'soft'; show('result');
  try {
    const { side, payment: x, notes } = await check({ text: p, code: store.get('check-code'), provider: env.provider, payRouters: env.payRouters });
    say($('r-title'), 'Proved'); $('r-ok').hidden = false; $('r-card').hidden = false;
    say($('r-text'), side === 'shop' ? 'The person who gave you this proof received this payment.' : 'The person who gave you this proof made this payment.');
    $('r-price').textContent = x.price + ' LTH'; say($('r-time'), '{0}', new Date(x.time * 1000)); $('r-shop').textContent = short(x.shop); $('r-shop').href = env.explorer + '/address/' + x.shop; $('r-order').textContent = short(x.orderRef); $('r-tx').href = env.explorer + '/tx/' + x.tx;
    $('r-notes-row').hidden = side !== 'buyer'; if (notes) say($('r-notes'), '{0} LTH, change {1} LTH', notes.map((n) => n.amount).join(' + '), x.change);
    say($('r-limit'), side === 'shop' ? 'You see this order only. Other orders of the shop are not shown.' : side === 'payer' ? 'You see this payment only. You cannot spend, and you do not learn which deposits paid it.' : 'You also learn which deposits paid it. You cannot spend, and you do not get the keys or other payments.');
  } catch (e) { say($('r-title'), 'Not proved'); $('r-text').className = 'red'; say($('r-text'), e.shortMessage || e.message); }
}
// ---- closing reports of a shop: each one against the chain, and all of them as a chain of reports
async function checkFiles(files) {
  const box = $('c-reports'); box.textContent = ''; const reports = [], line = (cls, ...args) => { const p = document.createElement('p'); p.className = cls; say(p, ...args); box.append(p); return p; };
  for (const f of files) {
    const r = C.reportFrom(await f.text()); if (!r) { line('red', '{0}: this is not a closing report', f.name); continue; }
    const p = line('soft', 'Checking…'); let bad; try { bad = await C.checkReport(r, { provider: env.provider, payRouters: env.payRouters }); } catch (e) { p.className = 'red'; say(p, 'Could not read the network: {0}', e.shortMessage || e.message); continue; }
    reports.push(r); if (!bad.length) { p.className = 'teal'; say(p, 'Report {0}: everything matches the network. Paid orders: {1}, revenue: {2} LTH', r.number, r.totals.paidOrders, r.totals.revenue); } else { p.className = 'red'; say(p, 'Report {0} has problems:', r.number); for (const b of bad) line('red small', ...b); }
  }
  if (reports.length > 1) { const bad = C.checkChain(reports); if (!bad.length) line('teal', 'The reports follow one another, none is missing between them.'); else for (const b of bad) line('red', ...b); }
}
function route() {
  const h = location.hash; if (proofFrom(h)) return run(h); const c = codeFrom(h);
  if (c && c !== store.get('check-code')) { $('w-buyer').href = './#code=' + c; $('w-shop').href = 'shop.html#code=' + c; return show('who'); } home();
}
initLanguage();
setup().then((e) => {
  env = e; $('c-check').onclick = () => run($('c-text').value); $('c-new').onclick = () => { store.set('check-code', newCode()); home(); }; $('r-back').onclick = home; $('c-files').onchange = () => checkFiles([...$('c-files').files]);
  $('c-scan').onclick = () => { $('c-camera').hidden = false; $('c-scan').hidden = true; camera($('c-camera'), (t) => { if (!proofFrom(t)) { say($('c-err'), 'This is not a proof of a payment.'); return false; } run(t); return true; }, (m) => { say($('c-err'), m); $('c-camera').hidden = true; }); $('c-camera').scrollIntoView({ block: 'center' }); };
  window.addEventListener('hashchange', route); route();
}).catch((e) => { say($('fatal'), e.message); show('error'); });
