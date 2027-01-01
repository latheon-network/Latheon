'use strict';
// The accountant's page: one payment, proven by the buyer or the shop for this person only, and the sales reports of a shop.
const { $, show, store, setup, newCode, codeFrom, proofFrom } = require('./page'); require('./texts');
const { say, initLanguage } = require('../../../pay/src/i18n'), { canScan, camera, stopCamera, drawQr, page } = require('../../../pay/src/prove-ui'), { receiptCard, dataFrom } = require('./paper');
let env; const why = (e) => e.reason || e.message, code = () => { let c = store.get('check-code'); if (!c) { c = newCode(); store.set('check-code', c); } return c; };
function home() { stopCamera(); history.replaceState(null, '', location.pathname); drawQr($('c-qr'), page('check.html') + '#code=' + code()); $('c-code').textContent = code(); $('c-camera').hidden = true; $('c-scan').hidden = !canScan(); say($('c-err'), ''); $('c-text').value = ''; show('ask'); }
async function run(text) {
  const p = proofFrom(text); if (!p) return say($('c-err'), 'This is not a proof of a payment.');
  stopCamera(); say($('r-title'), 'Checking…'); $('r-ok').hidden = true; $('r-paper').hidden = true; say($('r-text'), ''); say($('r-limit'), ''); $('r-text').className = 'soft'; show('result');
  try {
    const x = await env.W.checkProof(env.pools, await env.W.readPaper(env.pools.prover, env.relayer, p), code()), shop = x.side === 'shop'; say($('r-title'), 'Proved'); $('r-ok').hidden = false; $('r-paper').hidden = false; receiptCard($('r-paper'), x);
    say($('r-text'), shop ? 'The person who gave you this proof received this payment.' : 'The person who gave you this proof made this payment.'); say($('r-limit'), shop ? 'You see this order only. Other orders of the shop are not shown.' : 'You see this payment only. You cannot spend, and you do not learn which deposits paid it.');
  } catch (e) { say($('r-title'), 'Not proved'); $('r-text').className = 'red'; say($('r-text'), why(e)); }
}
async function checkFiles(list) {
  const box = $('c-reports'); box.textContent = ''; const good = [], line = (cls, ...args) => { const p = document.createElement('p'); p.className = cls; say(p, ...args); box.append(p); return p; }, R = env.report;
  for (const f of list) {
    const data = dataFrom(await f.text(), 'latheon-report-3'), r = data && R.readReport(env.pools.prover, data); if (!r) { line('red', '{0}: this is not a sales report', f.name); continue; }
    const p = line('soft', 'Checking…'); let bad; try { bad = await R.checkReport(env.pools, data); } catch (e) { p.className = 'red'; say(p, 'Could not read the network: {0}', why(e)); continue; }
    good.push(r); if (!bad.length) { p.className = 'teal'; say(p, 'Report {0}: everything matches the network. Paid orders: {1}, revenue: {2} LTH', r.number, r.totals.paidOrders, r.totals.revenue); } else { p.className = 'red'; say(p, 'Report {0} has problems:', r.number); for (const b of bad) line('red small', ...b); }
  }
  if (good.length > 1) { const bad = R.checkChain(good); if (!bad.length) line('teal', 'The reports follow one another, none is missing between them.'); else for (const b of bad) line('red', ...b); }
}
function route() { const h = location.hash; if (/^#proof=/.test(h)) return run(h); const c = /^#code=/.test(h) && codeFrom(h); if (c && c !== store.get('check-code')) { $('w-buyer').href = './#code=' + c; $('w-shop').href = 'shop.html#code=' + c; return show('who'); } home(); }
initLanguage();
setup().then((e) => {
  env = e; $('c-check').onclick = () => run($('c-text').value); $('c-new').onclick = () => { store.set('check-code', newCode()); home(); }; $('r-back').onclick = home; $('c-files').onchange = () => checkFiles([...$('c-files').files]);
  $('c-scan').onclick = () => { $('c-camera').hidden = false; $('c-scan').hidden = true; camera($('c-camera'), (x) => { if (!proofFrom(x)) { say($('c-err'), 'This is not a proof of a payment.'); return false; } run(x); return true; }, (m) => { say($('c-err'), m); $('c-camera').hidden = true; }); };
  window.addEventListener('hashchange', route); route();
}).catch((e) => { say($('fatal'), e.message); show('error'); });
