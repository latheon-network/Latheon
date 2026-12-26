'use strict';
const { newCode, codeFrom, proofFrom, check } = require('./proof');
const { $, show, short, store, setup } = require('./page'), { canScan, camera, stopCamera, drawQr, page } = require('./prove-ui');
let env;
const code = () => { let c = store.get('check-code'); if (!c) { c = newCode(); store.set('check-code', c); } return c; };
function home() { stopCamera(); history.replaceState(null, '', location.pathname); const link = page('check.html') + '#code=' + code(); drawQr($('c-qr'), link); $('c-code').textContent = code(); $('c-camera').hidden = true; $('c-scan').hidden = !canScan(); $('c-err').textContent = ''; $('c-text').value = ''; show('ask'); }
async function run(text) {
  const p = proofFrom(text); if (!p) { $('c-err').textContent = 'This is not a proof of a payment.'; return; }
  stopCamera(); $('r-title').textContent = 'Checking…'; $('r-ok').hidden = true; $('r-card').hidden = true; $('r-text').textContent = ''; $('r-text').className = 'soft'; show('result');
  try {
    const { side, payment: x, notes } = await check({ text: p, code: store.get('check-code'), provider: env.provider, router: env.router, payRouter: env.payRouter, fromBlock: env.cfg.payRouterBlock });
    $('r-title').textContent = 'Proved'; $('r-ok').hidden = false; $('r-card').hidden = false;
    $('r-text').textContent = side === 'shop' ? 'The person who gave you this proof received this payment.' : 'The person who gave you this proof made this payment.';
    $('r-price').textContent = x.price + ' LTH'; $('r-time').textContent = new Date(x.time * 1000).toLocaleString(); $('r-shop').textContent = short(x.shop); $('r-shop').href = env.explorer + '/address/' + x.shop; $('r-order').textContent = short(x.orderRef); $('r-tx').href = env.explorer + '/tx/' + x.tx;
    $('r-notes-row').hidden = side === 'shop'; if (notes) $('r-notes').textContent = notes.map((n) => n.amount).join(' + ') + ' LTH, change ' + x.change + ' LTH';
    $('r-limit').textContent = side === 'shop' ? 'You see this order only. Other orders of the shop are not shown.' : 'You also learn which deposits paid it. You cannot spend, and you do not get the keys or other payments.';
  } catch (e) { $('r-title').textContent = 'Not proved'; $('r-text').className = 'red'; $('r-text').textContent = e.shortMessage || e.message; }
}
function route() {
  const h = location.hash; if (proofFrom(h)) return run(h); const c = codeFrom(h);
  if (c && c !== store.get('check-code')) { $('w-buyer').href = './#code=' + c; $('w-shop').href = 'shop.html#code=' + c; return show('who'); } home();
}
setup().then((e) => {
  env = e; $('c-check').onclick = () => run($('c-text').value); $('c-new').onclick = () => { store.set('check-code', newCode()); home(); }; $('r-back').onclick = home;
  $('c-scan').onclick = () => { $('c-camera').hidden = false; $('c-scan').hidden = true; camera($('c-camera'), (t) => { if (!proofFrom(t)) { $('c-err').textContent = 'This is not a proof of a payment.'; return false; } run(t); return true; }, (m) => { $('c-err').textContent = m; $('c-camera').hidden = true; }); $('c-camera').scrollIntoView({ block: 'center' }); };
  window.addEventListener('hashchange', route); route();
}).catch((e) => { $('fatal').textContent = e.message; show('error'); });
