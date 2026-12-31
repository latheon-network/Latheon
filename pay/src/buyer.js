'use strict';
const { Contract, Wallet } = require('ethers');
const snarkjs = require('snarkjs');
const { parseMasterKey, formatMasterKey, isMasterKey, isNote, decodeNote } = require('../../sdk/src/notes');
const { randomFieldElement } = require('../../sdk/src/poseidon'), { newShopOrder } = require('./till');
const { CIRCUITS } = require('../../sdk/src/constants');
const { file, loadArtifacts, sendPayment, minedReceipt } = require('./send'), R = require('./refund'), C = require('./closing');
const { proveBuyer, provePayer, codeFrom } = require('./proof'), { canScan, camera, stopCamera, startProof, drawList, drawQr, page } = require('./prove-ui');
const { say, initLanguage } = require('./i18n');
const O = require('./order'), W = require('./wallet'), { $, show, short, store, setup } = require('./page');

let env, order = null, state = null, scanning = null, linkFiles = null, busy = false, code = null;
const keys = () => store.get('keys', []), guestKeys = () => store.get('guest-keys', []);
/** Notes by size, largest first: [[100, 2], [10, 1]]. */
const bySize = (notes) => { const m = new Map(); for (const n of notes) m.set(n.pool.amount, (m.get(n.pool.amount) || 0) + 1); return [...m].sort((a, b) => b[0] - a[0]); };

const loadLink = () => (linkFiles = linkFiles || Promise.all([file('disclose_link.wasm', CIRCUITS.disclose_link.wasmSha256), file('disclose_link_final.zkey', CIRCUITS.disclose_link.zkeySha256)]).then(([wasm, zkey]) => ({ wasm, zkey })).catch((e) => { linkFiles = null; throw e; }));
const scan = (minBlock) => (scanning = W.scanAll(env.provider, env.sets, keys(), { minBlock, cache: store }).then((s) => { state = s; return s; }));

function home() { busy = false; order = null; history.replaceState(null, '', location.pathname); if (!keys().length) return show('setup'); show('wallet'); refresh().then(() => collectAll(true)); }
// ---- a test wallet: one private note made beforehand by the server, so a visitor can pay at once, without the faucet and the demo.
// The server made its key and knows it. So the wallet makes a key of its own too, and the change of a payment goes under that one.
const TRY_PRICE = 5;
async function takeGuest() {
  const b = $('g-take'); b.disabled = true; say($('key-err'), ''); say($('g-state'), 'Getting your test wallet…');
  try {
    const own = formatMasterKey(env.router.net.chainId, env.router.address, randomFieldElement()), before = keys();
    if (!before.some((k) => isMasterKey(k) && !guestKeys().includes(k)) && !store.set('keys', [...before, own])) throw new Error('This browser does not allow the page to keep the key.');
    const r = await fetch(env.router.net.relayer + '/guest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(20000) }).catch(() => null), j = r && await r.json().catch(() => null);
    if (!j || !okKey(j.key || '')) { store.set('keys', before); throw new Error((j && j.error) || 'The server did not answer'); }
    store.set('guest-keys', [...guestKeys(), j.key]); store.set('keys', [...new Set([...keys(), j.key])]); state = null; if (order) openOrder(); else home();
  } catch (e) { say($('key-err'), e.message); } finally { b.disabled = false; say($('g-state'), ''); }
}
/** A payment without a second device: the order comes from the shop of this same browser. */
function tryPayment() { try { order = newShopOrder(TRY_PRICE); openOrder(); } catch (e) { say($('b-note'), e.message); } }
async function refresh(minBlock) {
  $('b-try').hidden = !guestKeys().length; $('copy-keys').hidden = !guestKeys().length; $('b-total').textContent = state ? state.balance : '…'; say($('b-note'), 'Looking for your money…');
  try {
    const s = await scan(minBlock); $('b-total').textContent = s.balance; say($('b-note'), '');
    say($('b-notes'), bySize(s.unspent).map(([v, n]) => `${n} × ${v}`).join(' · ') || 'No notes');
    // With several keys: how much each one holds, so that the owner knows which key to use in the demo.
    const list = W.byKey(s.unspent, keys()).filter((x) => x[1] || !guestKeys().length), box = $('b-keys'); box.hidden = list.length < 2; box.replaceChildren(...(list.length < 2 ? [] : list.map(([k, sum]) => { const p = document.createElement('p'); if (k) say(p, 'Key …{0}: {1} LTH', k.slice(-4), sum); else say(p, 'Single notes: {0} LTH', sum); return p; })));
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
    $('o-change').textContent = pick.change + ' LTH'; $('o-plan').hidden = false; say($('o-msg'), ''); $('pay').disabled = false; prepare(o);
  } catch (e) { say($('o-msg'), 'Could not read the network: {0}', e.shortMessage || e.message); $('o-msg').className = 'red'; }
}
// The proof is made while the customer looks at the price, so pressing Pay only sends it. Nothing leaves the phone before that.
let ready = null;
function prepare(o) {
  const reserved = store.get('change', {}), plan = W.choosePayment(state, O.priceOf(o)); if (!plan) throw new Error('Not enough private money for this price');
  const key = W.keyForChange(plan.pick.notes, keys(), guestKeys()), index = Math.max(state.nextChange[key], reserved[key] || 0), t0 = performance.now(), job = { o, plan, key, index, done: 0, n: plan.pick.notes.length, onStep: null };
  job.made = loadArtifacts(plan.router.circuit).then((art) => W.buildPayment({ provider: env.provider, router: plan.router, payRouter: plan.payRouter, v: plan.v, order: o, state: plan.state, key, changeIndex: index, snarkjs, artifacts: art, onProof: (i) => { job.done = i; if (job.onStep) job.onStep(); } })).then((p) => { job.ms = performance.now() - t0; return p; });
  job.made.catch(() => {}); ready = job; return job;
}
async function pay() {
  if (busy) return; busy = true; const o = order, t0 = performance.now(); let sent = null;
  say($('g-title'), 'Making the proof'); $('g-bar').removeAttribute('value'); show('paying');
  try {
    let job = ready && ready.o === o ? ready : prepare(o); ready = null;
    const step = () => { $('g-bar').max = job.n + 1; if (job.done) $('g-bar').value = job.done; };
    const early = job.ms !== undefined; job.onStep = step; step();
    let p; try { p = await job.made; } catch (e) { await scan(); job = prepare(o); ready = null; job.onStep = step; p = await job.made; }   // e.g. many deposits arrived meanwhile: read again, once
    if (p.change) store.set('change', { ...store.get('change', {}), [job.key]: job.index + 1 });   // never use the same change notes for two payments
    const plan = job.plan; say($('g-title'), 'Paying the shop'); $('g-bar').max = 1; $('g-bar').value = 1;
    const r = await sendPayment(env, { to: plan.payRouter, data: p.data }, o); sent = r.txHash;
    let block = r.block; if (!block) { const rc = await minedReceipt(env.provider, sent); if (rc.status !== 1) throw new Error('The network refused the payment'); block = rc.blockNumber; }
    const t2 = performance.now(), sec = (ms) => (ms / 1000).toFixed(1);
    $('d-amount').textContent = O.priceOf(o); $('d-change').textContent = p.change + ' LTH'; $('d-shop').textContent = short(o.merchant); $('d-tx').href = env.explorer + '/tx/' + sent;
    say($('d-time'), early ? '{0} s (proof made before: {1} s)' : '{0} s (proof {1} s)', sec(t2 - t0), sec(job.ms)); show('done');
    store.set('receipts', [{ time: Date.now(), price: O.priceOf(o), shop: o.merchant, tx: sent, orderRef: O.orderRefOf(o), payRouter: plan.payRouter, payerKey: p.payerKey, notes: p.used.map((n) => n.note) }, ...store.get('receipts', [])].slice(0, 50));
    history.replaceState(null, '', location.pathname); state = null; scan(block).catch(() => {});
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
  drawList($('r-items'), store.get('receipts', []).map((x) => ({ title: x.price + ' LTH', detail: ['{0}', new Date(x.time)], href: env.explorer + '/tx/' + x.tx, more: x.payerKey && !code ? ['Ask for a refund', () => ask(x)] : null,
    onProve: () => { if (!x.payerKey) loadLink().catch(() => {}); startProof({ what: ['You paid {0} LTH, {1}', x.price, new Date(x.time)], knownCode: code, back: payments, make: async (c, onProof) => x.payerKey ? provePayer({ privateKey: payerOf(x), orderRef: x.orderRef, code: c, router: env.router, payRouter: x.payRouter }) : proveBuyer({ receipt: x, code: c, router: env.payRouters[0].router, snarkjs, artifacts: await loadLink(), onProof: (i, n) => onProof(i - 1, n) }) }); code = null; } })), 'No payments in this browser yet.');
  $('r-hint').hidden = !code; show('receipt-list');
}
// ---- a refund: the request for the shop, and the returned coins back into the pools
let asking = null;
const refunds = () => store.get('refunds', []), saveRefund = (r) => store.set('refunds', [r, ...refunds().filter((x) => x.refundRef !== r.refundRef)].slice(0, 50));
const keyOfPayment = (x) => { const k = keys().filter(isMasterKey).find((m) => new Wallet(W.payerKeyFor(parseMasterKey(m).master, x.orderRef)).address === x.payerKey); if (!k) throw new Error('The key that made this payment is not in this wallet'); return k; };
const paidAt = async (ref) => (await Promise.all(env.payRouters.map((r) => new Contract(r.address, O.abiOf(r.v), env.provider).paidOrders(ref)))).some(Boolean);
function ask(x) {
  asking = null; say($('a-what'), 'You paid {0} LTH, {1}', x.price, new Date(x.time)); $('a-amount').value = x.price; say($('a-err'), ''); $('a-form').hidden = false; $('a-out').hidden = true; $('a-qr').hidden = false; show('ask');
  $('a-make').onclick = async () => {
    const amount = Number($('a-amount').value.trim()); if (!Number.isInteger(amount) || amount < 1 || amount > x.price) return say($('a-err'), 'Enter a whole number from 1 to {0}', x.price);
    $('a-make').disabled = true;
    try {
      const key = keyOfPayment(x), master = parseMasterKey(key).master, mine = refunds().filter((r) => r.orderRef === x.orderRef && r.payRouter === x.payRouter);
      let r = mine.find((y) => y.amount === amount && !y.done);   // the same request again shows the same code
      if (!r) {
        const i = Math.max(-1, ...mine.map((y) => y.i)) + 1, address = new Wallet(R.refundKey(master, x, i)).address, text = await R.makeRequest({ chainId: env.router.net.chainId, payRouter: x.payRouter, orderRef: x.orderRef, amount, address, payerKey: W.payerKeyFor(master, x.orderRef) });
        r = { payRouter: x.payRouter, orderRef: x.orderRef, payerKey: x.payerKey, i, amount, text, refundRef: R.readRequest(text).refundRef, time: Date.now() };
        if (!saveRefund(r)) throw new Error('This browser does not allow the page to keep the key.');
      }
      const link = page('shop.html') + '#refund=' + r.text; drawQr($('a-qr'), link, 'L'); $('a-form').hidden = true; $('a-out').hidden = false; say($('a-state'), 'Waiting for the shop…');
      say($('a-copy'), 'Copy the link'); $('a-copy').onclick = () => navigator.clipboard.writeText(link).then(() => say($('a-copy'), 'Copied'), () => say($('a-copy'), 'Could not copy'));
      asking = r.refundRef; watch(r.refundRef);
    } catch (e) { say($('a-err'), e.shortMessage || e.message); } finally { $('a-make').disabled = false; }
  };
}
async function watch(ref) {
  while (asking === ref && $('ask').classList.contains('on')) {
    try { if (await paidAt(ref)) { say($('a-state'), 'The shop returned the money. Making it private again…'); await collect(ref); say($('a-state'), 'Done. The money is in your wallet, private again.'); $('a-qr').hidden = true; asking = null; scan().catch(() => {}); return; } }
    catch (e) { say($('a-state'), 'The money came back, but is not private yet: {0} Open the wallet again later.', e.shortMessage || e.message); asking = null; return; }
    await new Promise((r) => setTimeout(r, 1500));
  }
}
/** Puts the coins of one refund into the pools, under the key that made the payment. Safe to repeat: an address deposits once. */
const collecting = new Map();
const collect = (ref) => { if (!collecting.has(ref)) collecting.set(ref, collectOne(ref).finally(() => collecting.delete(ref))); return collecting.get(ref); };
async function collectOne(ref) {
  const r = refunds().find((x) => x.refundRef === ref); if (!r || r.done) return;
  const key = keyOfPayment(r), master = parseMasterKey(key).master;
  if (r.k === undefined) { const s = await scan(), reserved = store.get('change', {}); r.k = Math.max(s.nextChange[key] || 0, reserved[key] || 0); store.set('change', { ...reserved, [key]: r.k + 1 }); saveRefund(r); }
  const { deposits } = await C.signDeposits({ provider: env.provider, router: env.router, keyOf: () => R.refundKey(master, r, r.i), master, partOf: W.changeMaster, items: [{ n: 0, amount: r.amount, k: r.k }] });
  let hash = r.tx;
  if (deposits.length) { const { sent, error } = await C.handOver({ relayer: env.router.net.relayer, deposits, withinSeconds: 0 }); if (!sent.size) throw new Error(error || 'The server did not answer'); hash = r.tx = deposits[0].tx; saveRefund(r); }
  if (hash) { const rc = await minedReceipt(env.provider, hash); if (rc.status !== 1) throw new Error('The network refused the payment'); await scan(rc.blockNumber); }
  r.done = true; saveRefund(r);
}
/** Refunds that arrived while the page was closed. */
async function collectAll(redraw) {
  let some = false; for (const r of refunds().filter((x) => !x.done)) try { if (await paidAt(r.refundRef)) { say($('b-note'), 'A shop returned {0} LTH. Making it private again…', r.amount); await collect(r.refundRef); some = true; } } catch (e) { say($('b-note'), 'The money came back, but is not private yet: {0} Open the wallet again later.', e.shortMessage || e.message); return; }
  if (some && redraw && $('wallet').classList.contains('on')) refresh();
}
function route() { if (busy) return; stopCamera(); const c = codeFrom(location.hash); if (c) { code = c; history.replaceState(null, '', location.pathname); return payments(); } const k = keyFrom(location.hash); if (k) { history.replaceState(null, '', location.pathname); if (okKey(k)) return openGift(k); say($('fatal'), 'This QR code has a wrong key'); return show('error'); } try { order = O.orderFromLink(location.hash); } catch (e) { say($('fatal'), e.message); return show('error'); } if (order) openOrder(); else home(); }

initLanguage();
setup().then((e) => {
  env = e; $('save').onclick = save; $('guest').onclick = () => { $('t-key').value = ''; say($('t-err'), ''); $('t-out').hidden = true; show('give'); }; $('t-make').onclick = giftQr; $('pay').onclick = pay; $('scan-btn').hidden = !canScan(); $('scan-btn').onclick = scanOrder; $('s-back').onclick = () => { stopCamera(); home(); };
  document.querySelectorAll('.home').forEach((b) => { b.onclick = home; }); $('retry').onclick = () => (order ? openOrder() : home()); $('add').onclick = () => show('setup'); $('refresh').onclick = () => refresh();
  $('g-take').onclick = takeGuest; $('g-pay').onclick = tryPayment; $('copy-keys').onclick = () => navigator.clipboard.writeText(keys().join('\n')).then(() => say($('copy-keys'), 'Copied'), () => say($('copy-keys'), 'Could not copy')); $('receipts').onclick = payments; $('a-back').onclick = () => { asking = null; payments(); };
  window.addEventListener('hashchange', route); route();
}).catch((e) => { say($('fatal'), e.message); show('error'); });
