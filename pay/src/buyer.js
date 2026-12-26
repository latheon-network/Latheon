'use strict';
const { Contract } = require('ethers');
const snarkjs = require('snarkjs');
const { parseMasterKey, isMasterKey, isNote, decodeNote } = require('../../sdk/src/notes');
const { CIRCUITS } = require('../../sdk/src/constants');
const { proveBuyer, codeFrom } = require('./proof'), { canScan, camera, stopCamera, startProof, drawList } = require('./prove-ui');
const O = require('./order'), W = require('./wallet'), { $, show, short, store, setup } = require('./page');

let env, order = null, state = null, scanning = null, artifacts = null, linkFiles = null, busy = false, code = null;
const keys = () => store.get('keys', []);
const SIZES = [100, 50, 10, 1];

const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
async function file(name, sha) {
  const r = await fetch('circuits/' + name); if (!r.ok) throw new Error('Could not load ' + name);
  const b = await r.arrayBuffer(); if (hex(await crypto.subtle.digest('SHA-256', b)) !== sha) throw new Error(name + ' is damaged'); return new Uint8Array(b);
}
const loadArtifacts = () => (artifacts = artifacts || Promise.all([file('withdraw_v6.wasm', CIRCUITS.withdraw_v6.wasmSha256), file('withdraw_v6_final.zkey', CIRCUITS.withdraw_v6.zkeySha256)]).then(([wasm, zkey]) => ({ wasm, zkey })).catch((e) => { artifacts = null; throw e; }));
const loadLink = () => (linkFiles = linkFiles || Promise.all([file('disclose_link.wasm', CIRCUITS.disclose_link.wasmSha256), file('disclose_link_final.zkey', CIRCUITS.disclose_link.zkeySha256)]).then(([wasm, zkey]) => ({ wasm, zkey })).catch((e) => { linkFiles = null; throw e; }));
const scan = (minBlock) => (scanning = W.scan(env.provider, env.router, keys(), { minBlock }).then((s) => { state = s; return s; }));

function home() { busy = false; order = null; history.replaceState(null, '', location.pathname); if (!keys().length) return show('setup'); show('wallet'); refresh(); }
async function refresh(minBlock) {
  $('b-total').textContent = state ? state.balance : '…'; $('b-note').textContent = 'Looking for your money…';
  try {
    const s = await scan(minBlock); $('b-total').textContent = s.balance; $('b-note').textContent = '';
    $('b-notes').textContent = SIZES.map((v) => [v, s.unspent.filter((n) => n.pool.amount === v).length]).filter((x) => x[1]).map(([v, n]) => `${n} × ${v}`).join(' · ') || 'No notes';
  } catch (e) { $('b-note').textContent = 'Could not read the network: ' + (e.shortMessage || e.message); }
}
function save() {
  const list = $('key').value.split(/\s+/).filter(Boolean); $('key-err').textContent = '';
  const known = (k) => (isMasterKey(k) ? parseMasterKey(k).chainId === env.router.net.chainId : isNote(k) && env.router.pools.some((p) => p.address === decodeNote(k).address));
  if (!list.length || !list.every(known)) { $('key-err').textContent = 'This is not a key of the current pools. A master key starts with latheon-master: and a note with latheon-v5:'; return; }
  if (![...keys(), ...list].some(isMasterKey)) { $('key-err').textContent = 'Add a master key too (latheon-master:…). Your change is kept under it.'; return; }
  if (!store.set('keys', [...new Set([...keys(), ...list])])) { $('key-err').textContent = 'This browser does not allow the page to keep the key.'; return; }
  $('key').value = ''; state = null; if (order) openOrder(); else home();
}
async function openOrder() {
  if (!keys().length) return show('setup');
  busy = false; $('o-amount').textContent = O.priceOf(order); $('o-shop').textContent = short(order.merchant); $('o-msg').textContent = 'Checking…'; $('o-msg').className = 'soft'; $('pay').disabled = true; $('o-plan').hidden = true; show('order');
  const o = order; loadArtifacts().catch(() => {});
  try {
    const [paid, s] = await Promise.all([new Contract(env.payRouter, O.PAY_ABI, env.provider).paidOrders(O.orderRefOf(o)), scan()]); if (order !== o) return;
    if (paid) { $('o-msg').textContent = 'This order is already paid.'; $('o-msg').className = 'gold'; return; }
    const pick = W.chooseNotes(s.unspent, O.priceOf(o));
    if (!pick) { $('n-price').textContent = O.priceOf(o) + ' LTH'; $('n-have').textContent = s.balance + ' LTH'; return show('low'); }
    $('o-notes').textContent = SIZES.map((v) => [v, pick.notes.filter((n) => n.pool.amount === v).length]).filter((x) => x[1]).map(([v, n]) => (n > 1 ? n + ' × ' + v : v)).join(' + ') + ' LTH';
    $('o-change').textContent = pick.change + ' LTH'; $('o-plan').hidden = false; $('o-msg').textContent = ''; $('pay').disabled = false;
  } catch (e) { $('o-msg').textContent = 'Could not read the network: ' + (e.shortMessage || e.message); $('o-msg').className = 'red'; }
}
async function pay() {
  if (busy) return; busy = true; const o = order, t0 = performance.now(); let sent = null;
  $('g-title').textContent = 'Making the proof'; $('g-bar').removeAttribute('value'); show('paying');
  try {
    const key = keys().find(isMasterKey), reserved = store.get('change', {}), art = await loadArtifacts();
    const make = async () => {
      const index = Math.max(state.nextChange[key], reserved[key] || 0);   // never use the same change notes for two payments
      const p = await W.buildPayment({ provider: env.provider, router: env.router, payRouter: env.payRouter, order: o, state, key, changeIndex: index, snarkjs, artifacts: art, onProof: (i, n) => { $('g-bar').max = n + 1; $('g-bar').value = i; } });
      if (p.change) { reserved[key] = index + 1; store.set('change', reserved); } return p;
    };
    const p = await make(), t1 = performance.now();
    $('g-title').textContent = 'Paying the shop';
    const r = await fetch('api/pay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: p.data }) }), j = await r.json().catch(() => ({}));
    if (!r.ok || !j.txHash) throw new Error(j.error || 'The sender did not answer');
    sent = j.txHash;
    const rc = await env.provider.waitForTransaction(sent, 1, 60000); if (!rc || rc.status !== 1) throw new Error('The network refused the payment');
    const t2 = performance.now();
    $('d-amount').textContent = O.priceOf(o); $('d-change').textContent = p.change + ' LTH'; $('d-shop').textContent = short(o.merchant); $('d-tx').href = env.explorer + '/tx/' + sent;
    $('d-time').textContent = `${((t2 - t0) / 1000).toFixed(1)} s (proof ${((t1 - t0) / 1000).toFixed(1)} s)`; show('done');
    store.set('receipts', [{ time: Date.now(), price: O.priceOf(o), shop: o.merchant, tx: sent, orderRef: O.orderRefOf(o), notes: p.used.map((n) => n.note) }, ...store.get('receipts', [])].slice(0, 50));
    history.replaceState(null, '', location.pathname); state = null; scan(rc.blockNumber).catch(() => {});
  } catch (e) {
    $('f-text').textContent = sent ? 'The payment was sent, but there is no answer yet. Do not pay again: look at the shop screen first.' : 'Nothing was paid. Your money is still private and yours.';
    $('f-why').textContent = e.shortMessage || e.message; $('f-tx').hidden = !sent; if (sent) $('f-tx').href = env.explorer + '/tx/' + sent; show('failed');
  } finally { busy = false; }
}
function scanOrder() {
  show('scan'); $('s-err').textContent = '';
  camera($('video'), (t) => { try { const o = O.orderFromLink(t); if (o) { order = o; openOrder(); return true; } $('s-err').textContent = 'This is not a Latheon order.'; } catch (e) { $('s-err').textContent = e.message; } return false; }, (m) => { $('s-err').textContent = m; });
}
// ---- payments of this browser, and proving one of them
function payments() {
  drawList($('r-items'), store.get('receipts', []).map((x) => ({ title: x.price + ' LTH', detail: new Date(x.time).toLocaleString(), href: env.explorer + '/tx/' + x.tx,
    onProve: () => { loadLink().catch(() => {}); startProof({ what: `You paid ${x.price} LTH, ${new Date(x.time).toLocaleString()}`, knownCode: code, back: payments, make: async (c, onProof) => proveBuyer({ receipt: x, code: c, router: env.router, snarkjs, artifacts: await loadLink(), onProof: (i, n) => onProof(i - 1, n) }) }); code = null; } })), 'No payments in this browser yet.');
  $('r-hint').hidden = !code; show('receipt-list');
}
function route() { if (busy) return; stopCamera(); const c = codeFrom(location.hash); if (c) { code = c; history.replaceState(null, '', location.pathname); return payments(); } try { order = O.orderFromLink(location.hash); } catch (e) { $('fatal').textContent = e.message; return show('error'); } if (order) openOrder(); else home(); }

setup().then((e) => {
  env = e; $('save').onclick = save; $('pay').onclick = pay; $('scan-btn').hidden = !canScan(); $('scan-btn').onclick = scanOrder; $('s-back').onclick = () => { stopCamera(); home(); };
  document.querySelectorAll('.home').forEach((b) => { b.onclick = home; }); $('retry').onclick = () => (order ? openOrder() : home()); $('add').onclick = () => show('setup'); $('refresh').onclick = () => refresh();
  $('receipts').onclick = payments;
  window.addEventListener('hashchange', route); route();
}).catch((e) => { $('fatal').textContent = e.message; show('error'); });
