'use strict';
const { Contract, Wallet } = require('ethers');
const snarkjs = require('snarkjs');
const { parseMasterKey, isMasterKey, isNote, decodeNote } = require('../../sdk/src/notes');
const { CIRCUITS } = require('../../sdk/src/constants');
const { proveBuyer, provePayer, codeFrom } = require('./proof'), { canScan, camera, stopCamera, startProof, drawList, drawQr, page } = require('./prove-ui');
const { say, initLanguage } = require('./i18n');
const O = require('./order'), W = require('./wallet'), { $, show, short, store, setup } = require('./page');

let env, order = null, state = null, scanning = null, artifacts = {}, linkFiles = null, busy = false, code = null;
const keys = () => store.get('keys', []);
/** Notes by size, largest first: [[100, 2], [10, 1]]. */
const bySize = (notes) => { const m = new Map(); for (const n of notes) m.set(n.pool.amount, (m.get(n.pool.amount) || 0) + 1); return [...m].sort((a, b) => b[0] - a[0]); };

const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
async function file(name, sha) {
  const r = await fetch('circuits/' + name); if (!r.ok) throw new Error('A file of this page did not load. Refresh the page.');
  const b = await r.arrayBuffer(); if (hex(await crypto.subtle.digest('SHA-256', b)) !== sha) throw new Error('A file of this page did not load. Refresh the page.'); return new Uint8Array(b);
}
const loadArtifacts = (name) => (artifacts[name] = artifacts[name] || Promise.all([file(name + '.wasm', CIRCUITS[name].wasmSha256), file(name + '_final.zkey', CIRCUITS[name].zkeySha256)]).then(([wasm, zkey]) => ({ wasm, zkey })).catch((e) => { delete artifacts[name]; throw e; }));
const loadLink = () => (linkFiles = linkFiles || Promise.all([file('disclose_link.wasm', CIRCUITS.disclose_link.wasmSha256), file('disclose_link_final.zkey', CIRCUITS.disclose_link.zkeySha256)]).then(([wasm, zkey]) => ({ wasm, zkey })).catch((e) => { linkFiles = null; throw e; }));
const scan = (minBlock) => (scanning = W.scanAll(env.provider, env.sets, keys(), { minBlock }).then((s) => { state = s; return s; }));

function home() { busy = false; order = null; history.replaceState(null, '', location.pathname); if (!keys().length) return show('setup'); show('wallet'); refresh(); }
async function refresh(minBlock) {
  $('b-total').textContent = state ? state.balance : '…'; say($('b-note'), 'Looking for your money…');
  try {
    const s = await scan(minBlock); $('b-total').textContent = s.balance; say($('b-note'), '');
    say($('b-notes'), bySize(s.unspent).map(([v, n]) => `${n} × ${v}`).join(' · ') || 'No notes');
    // With several keys: how much each one holds, so that the owner knows which key to use in the demo.
    const list = W.byKey(s.unspent, keys()), box = $('b-keys'); box.hidden = list.length < 2; box.replaceChildren(...(list.length < 2 ? [] : list.map(([k, sum]) => { const p = document.createElement('p'); if (k) say(p, 'Key …{0}: {1} LTH', k.slice(-4), sum); else say(p, 'Single notes: {0} LTH', sum); return p; })));
  } catch (e) { say($('b-note'), 'Could not read the network: {0}', e.shortMessage || e.message); }
}
// ---- a wallet for a guest: a QR code that carries one key with test coins. It is made and read in the browser; the part after '#' is not sent to the server.
const okKey = (k) => { try { return isMasterKey(k) && parseMasterKey(k).chainId === env.router.net.chainId; } catch { return false; } };
const keyFrom = (text) => { const m = /#key=([^&\s]+)$/.exec(text); return m ? decodeURIComponent(m[1]) : null; };
function giftQr() {
  const k = $('t-key').value.trim(); say($('t-err'), ''); $('t-out').hidden = true;
  if (!okKey(k)) return say($('t-err'), 'Paste one master key. It starts with latheon-master:');
  if (keys().includes(k)) return say($('t-err'), 'This key is in your own wallet. Use a separate key with a small amount.');
  drawQr($('t-qr'), page('index.html').replace(/index\.html$/, '') + '#key=' + k); $('t-out').hidden = false; $('t-key').value = '';
}
function openGift(k) {
  $('u-open').onclick = () => { if (!store.set('keys', [...new Set([...keys(), k])])) return say($('u-err'), 'This browser does not allow the page to keep the key.'); state = null; home(); };
  say($('u-err'), ''); show('gift');
}
function save() {
  const list = $('key').value.split(/\s+/).filter(Boolean); say($('key-err'), '');
  const known = (k) => (isMasterKey(k) ? parseMasterKey(k).chainId === env.router.net.chainId : isNote(k) && env.sets.some((x) => x.router.pools.some((p) => p.address === decodeNote(k).address)));
  if (!list.length || !list.every(known)) { say($('key-err'), 'This is not a key of the current pools. A master key starts with latheon-master: and a note with latheon-v5:'); return; }
  if (![...keys(), ...list].some(isMasterKey)) { say($('key-err'), 'Add a master key too (latheon-master:…). Your change is kept under it.'); return; }
  if (!store.set('keys', [...new Set([...keys(), ...list])])) { say($('key-err'), 'This browser does not allow the page to keep the key.'); return; }
  $('key').value = ''; state = null; if (order) openOrder(); else home();
}
async function openOrder() {
  if (!keys().length) return show('setup');
  busy = false; $('o-amount').textContent = O.priceOf(order); $('o-shop').textContent = short(order.merchant); say($('o-msg'), 'Checking…'); $('o-msg').className = 'soft'; $('pay').disabled = true; $('o-plan').hidden = true; show('order');
  const o = order; loadArtifacts(env.router.circuit).catch(() => {});
  try {
    const [paid, s] = await Promise.all([Promise.all(env.payRouters.map((r) => new Contract(r.address, O.abiOf(r.v), env.provider).paidOrders(O.orderRefOf(o)))).then((l) => l.some(Boolean)), scan()]); if (order !== o) return;
    if (paid) { say($('o-msg'), 'This order is already paid.'); $('o-msg').className = 'gold'; return; }
    const plan = W.choosePayment(s, O.priceOf(o)), pick = plan && plan.pick;
    if (!pick) { const split = s.balance >= O.priceOf(o); $('n-split').hidden = !split; if (split) say($('n-split'), 'Your money is in several places: old and new pools, or many small notes. One payment can use at most 16 notes of one kind of pool.'); $('n-price').textContent = O.priceOf(o) + ' LTH'; $('n-have').textContent = s.balance + ' LTH'; return show('low'); }
    $('o-notes').textContent = bySize(pick.notes).map(([v, n]) => (n > 1 ? n + ' × ' + v : v)).join(' + ') + ' LTH';
    $('o-change').textContent = pick.change + ' LTH'; $('o-plan').hidden = false; say($('o-msg'), ''); $('pay').disabled = false;
  } catch (e) { say($('o-msg'), 'Could not read the network: {0}', e.shortMessage || e.message); $('o-msg').className = 'red'; }
}
async function pay() {
  if (busy) return; busy = true; const o = order, t0 = performance.now(); let sent = null;
  say($('g-title'), 'Making the proof'); $('g-bar').removeAttribute('value'); show('paying');
  try {
    const reserved = store.get('change', {}), plan = W.choosePayment(state, O.priceOf(o)); if (!plan) throw new Error('Not enough private money for this price');
    const key = W.keyForChange(plan.pick.notes, keys());
    const art = await loadArtifacts(plan.router.circuit);
    const make = async () => {
      const index = Math.max(state.nextChange[key], reserved[key] || 0);   // never use the same change notes for two payments
      const p = await W.buildPayment({ provider: env.provider, router: plan.router, payRouter: plan.payRouter, v: plan.v, order: o, state: plan.state, key, changeIndex: index, snarkjs, artifacts: art, onProof: (i, n) => { $('g-bar').max = n + 1; $('g-bar').value = i; } });
      if (p.change) { reserved[key] = index + 1; store.set('change', reserved); } return p;
    };
    const p = await make(), t1 = performance.now();
    say($('g-title'), 'Paying the shop');
    const r = await fetch('api/pay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: plan.payRouter, data: p.data }) }), j = await r.json().catch(() => ({}));
    if (!r.ok || !j.txHash) throw new Error(j.error || 'The sender did not answer');
    sent = j.txHash;
    const rc = await env.provider.waitForTransaction(sent, 1, 60000); if (!rc || rc.status !== 1) throw new Error('The network refused the payment');
    const t2 = performance.now();
    $('d-amount').textContent = O.priceOf(o); $('d-change').textContent = p.change + ' LTH'; $('d-shop').textContent = short(o.merchant); $('d-tx').href = env.explorer + '/tx/' + sent;
    say($('d-time'), '{0} s (proof {1} s)', ((t2 - t0) / 1000).toFixed(1), ((t1 - t0) / 1000).toFixed(1)); show('done');
    store.set('receipts', [{ time: Date.now(), price: O.priceOf(o), shop: o.merchant, tx: sent, orderRef: O.orderRefOf(o), payRouter: plan.payRouter, payerKey: p.payerKey, notes: p.used.map((n) => n.note) }, ...store.get('receipts', [])].slice(0, 50));
    history.replaceState(null, '', location.pathname); state = null; scan(rc.blockNumber).catch(() => {});
  } catch (e) {
    say($('f-text'), sent ? 'The payment was sent, but there is no answer yet. Do not pay again: look at the shop screen first.' : 'Nothing was paid. Your money is still private and yours.');
    say($('f-why'), e.shortMessage || e.message); $('f-tx').hidden = !sent; if (sent) $('f-tx').href = env.explorer + '/tx/' + sent; show('failed');
  } finally { busy = false; }
}
function scanOrder() {
  show('scan'); say($('s-err'), '');
  camera($('video'), (t) => { try { const o = O.orderFromLink(t); if (o) { order = o; openOrder(); return true; } say($('s-err'), 'This is not a Latheon order.'); } catch (e) { say($('s-err'), e.message); } return false; }, (m) => { say($('s-err'), m); });
}
// ---- payments of this browser, and proving one of them
const payerOf = (x) => { const k = keys().filter(isMasterKey).map((m) => W.payerKeyFor(parseMasterKey(m).master, x.orderRef)).find((s) => new Wallet(s).address === x.payerKey); if (!k) throw new Error('The key that made this payment is not in this wallet'); return k; };
function payments() {
  drawList($('r-items'), store.get('receipts', []).map((x) => ({ title: x.price + ' LTH', detail: ['{0}', new Date(x.time)], href: env.explorer + '/tx/' + x.tx,
    onProve: () => { if (!x.payerKey) loadLink().catch(() => {}); startProof({ what: ['You paid {0} LTH, {1}', x.price, new Date(x.time)], knownCode: code, back: payments, make: async (c, onProof) => x.payerKey ? provePayer({ privateKey: payerOf(x), orderRef: x.orderRef, code: c, router: env.router, payRouter: x.payRouter }) : proveBuyer({ receipt: x, code: c, router: env.payRouters[0].router, snarkjs, artifacts: await loadLink(), onProof: (i, n) => onProof(i - 1, n) }) }); code = null; } })), 'No payments in this browser yet.');
  $('r-hint').hidden = !code; show('receipt-list');
}
function route() { if (busy) return; stopCamera(); const c = codeFrom(location.hash); if (c) { code = c; history.replaceState(null, '', location.pathname); return payments(); } const k = keyFrom(location.hash); if (k) { history.replaceState(null, '', location.pathname); if (okKey(k)) return openGift(k); say($('fatal'), 'This QR code has a wrong key'); return show('error'); } try { order = O.orderFromLink(location.hash); } catch (e) { say($('fatal'), e.message); return show('error'); } if (order) openOrder(); else home(); }

initLanguage();
setup().then((e) => {
  env = e; $('save').onclick = save; $('guest').onclick = () => { $('t-key').value = ''; say($('t-err'), ''); $('t-out').hidden = true; show('give'); }; $('t-make').onclick = giftQr; $('pay').onclick = pay; $('scan-btn').hidden = !canScan(); $('scan-btn').onclick = scanOrder; $('s-back').onclick = () => { stopCamera(); home(); };
  document.querySelectorAll('.home').forEach((b) => { b.onclick = home; }); $('retry').onclick = () => (order ? openOrder() : home()); $('add').onclick = () => show('setup'); $('refresh').onclick = () => refresh();
  $('receipts').onclick = payments;
  window.addEventListener('hashchange', route); route();
}).catch((e) => { say($('fatal'), e.message); show('error'); });
