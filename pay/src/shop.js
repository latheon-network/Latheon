'use strict';
const { Wallet, Contract, keccak256, AbiCoder, hexlify, randomBytes } = require('ethers');
const O = require('./order'), { $, show, short, store, setup } = require('./page');
const { say, t, initLanguage, locale, language } = require('./i18n');
const { proveShop, salesOf, codeFrom } = require('./proof'), { drawQr, startProof, drawList, canScan, camera, stopCamera } = require('./prove-ui');
const snarkjs = require('snarkjs'), W = require('./wallet'), R = require('./refund'), { loadArtifacts, sendPayment, minedReceipt } = require('./send');
const C = require('./closing'), { TEMPLATES } = require('./report-templates');

let env, order = null, timer = 0, started = 0, code = null;
const seed = () => { let s = store.get('shop-seed'); if (!s) { s = hexlify(randomBytes(32)); if (!store.set('shop-seed', s)) throw new Error('This browser does not allow the page to keep the shop key'); } return s; };
const keyOf = (n) => keccak256(AbiCoder.defaultAbiCoder().encode(['string', 'bytes32', 'uint256'], ['latheon.pay.shop', seed(), n]));   // a new receiving address for every order

function create() {
  say($('err'), '');
  try {
    const n = store.get('shop-count', 0); order = O.newOrder(new Wallet(keyOf(n)).address, $('price').value.trim()); store.set('shop-count', n + 1); order.n = n;
    store.set('shop-orders', { ...store.get('shop-orders', {}), [n]: [O.priceOf(order), Date.now()] });   // for the sales report
  } catch (e) { say($('err'), e.message); return; }
  const link = new URL('./', location.href).href.replace(/#.*$/, '') + O.orderToHash(order);
  drawQr($('qr'), link);
  $('w-amount').textContent = O.priceOf(order); $('w-order').textContent = short(O.orderRefOf(order)); $('w-link').href = link;
  say($('w-note'), ''); started = Date.now(); show('waiting'); clearTimeout(timer); poll(order);
}
async function poll(o) {
  if (order !== o) return;
  try {
    // the customer's wallet chooses the payment contract by where its money is, so all of them are asked
    const ref = O.orderRefOf(o), all = env.payRouters.map((r) => ({ c: new Contract(r.address, O.abiOf(r.v), env.provider), block: r.block }));
    const [paid, got] = await Promise.all([Promise.all(all.map((x) => x.c.paidOrders(ref))), env.provider.getBalance(o.merchant)]), by = all[paid.indexOf(true)];   // one request
    if (by) {
      if (order !== o) return;
      $('p-amount').textContent = O.priceOf(o); $('p-order').textContent = short(ref); $('p-time').textContent = new Date().toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      $('p-address').textContent = short(o.merchant); $('p-address').href = env.explorer + '/address/' + o.merchant; $('p-tx').hidden = true; show('paid');
      const logs = await by.c.queryFilter(by.c.filters.Paid(ref), by.block).catch(() => []);
      if (logs.length) { $('p-tx').hidden = false; $('p-tx').href = env.explorer + '/tx/' + logs[0].transactionHash; }
      return;
    }
    // someone may send coins to the address directly: that does not pay the order
    say($('w-note'), got > 0n ? 'Coins arrived at this address, but the order is not paid. Ask the customer to scan the QR code.' : '');
  } catch { say($('w-note'), 'No connection to the network. Trying again…'); }
  if (order === o) timer = setTimeout(() => poll(o), Date.now() - started < 600000 ? 400 : 5000);
}
// ---- paid orders of this shop, read from the chain, and proving one of them
async function sales() {
  order = null; clearTimeout(timer); drawList($('l-items'), [], 'Reading the chain…'); $('l-hint').hidden = !code; show('sales');
  try {
    const n = store.get('shop-count', 0), addresses = Array.from({ length: n }, (_, i) => new Wallet(keyOf(i)).address);
    const list = await salesOf({ provider: env.provider, payRouters: env.payRouters, addresses });
    drawList($('l-items'), list.map((x) => ({ title: x.price + ' LTH', detail: ['Order {0}', short(x.orderRef)], href: env.explorer + '/tx/' + x.tx,
      onProve: () => { startProof({ what: ['The shop received {0} LTH, order {1}', x.price, short(x.orderRef)], knownCode: code, back: sales, make: (c) => proveShop({ privateKey: keyOf(x.n), orderRef: x.orderRef, code: c, router: env.router, payRouter: x.payRouter }) }); code = null; } })), 'No paid orders yet.');
  } catch (e) { drawList($('l-items'), [], 'Could not read the network: {0}', e.shortMessage || e.message); }
}
// ---- a refund (refund.js): paid from the shop's own private money to the address that the one who paid asked for
const shopRefunds = () => store.get('shop-refunds', []), saveRefund = (r) => store.set('shop-refunds', [...shopRefunds().filter((x) => x.refundRef !== r.refundRef), r]);
const early = () => store.get('shop-early', []), saveEarly = (d) => store.set('shop-early', [...early().filter((x) => x.n !== d.n), d]);
// The notes of the shop are looked for apart from those of the buyer page of this browser; the list of deposits is the same for both.
const cache = { get: (k) => store.get(k === 'pools' ? k : 'shop-' + k), set: (k, v) => store.set(k === 'pools' ? k : 'shop-' + k, v) };
let refunding = null;
/** Refunds that were sent and whose answer was lost: the chain knows. One that never arrived is forgotten after ten minutes. */
async function settleRefunds() {
  for (const r of shopRefunds().filter((x) => !x.tx)) {
    const hit = (await salesOf({ provider: env.provider, payRouters: env.payRouters, addresses: [r.address] })).find((x) => x.orderRef === r.refundRef);
    if (hit) saveRefund({ ...r, tx: hit.tx, refundContract: hit.payRouter, time: (await env.provider.getBlock(hit.block)).timestamp * 1000 }); else if (Date.now() - r.time > 600000) store.set('shop-refunds', shopRefunds().filter((x) => x.refundRef !== r.refundRef));
  }
}
function openRefund() { order = null; clearTimeout(timer); refunding = null; $('q-code').value = ''; say($('q-err'), ''); say($('q-state'), ''); $('q-in').hidden = false; $('q-card').hidden = true; $('q-go').hidden = true; $('q-camera').hidden = true; $('q-scan').hidden = !canScan(); show('refund'); }
async function readRefund(text) {
  const q = R.readRequest(text); say($('q-err'), ''); if (!q) { say($('q-err'), 'This is not a refund code.'); return false; }
  stopCamera(); $('q-camera').hidden = true; say($('q-state'), 'Reading the chain…');
  try {
    await settleRefunds();
    const n = store.get('shop-count', 0), sales = await salesOf({ provider: env.provider, payRouters: env.payRouters, addresses: Array.from({ length: n }, (_, i) => addressOf(i)) });
    if (shopRefunds().some((x) => x.refundRef === q.refundRef && x.tx)) throw new Error('This refund is already paid.');
    const { sale, before } = R.checkRequest({ chainId: env.router.net.chainId, request: q, sales, refunds: shopRefunds() });
    refunding = { q, sale, sales }; $('q-order').textContent = sale.n + 1; $('q-price').textContent = lth(sale.price); $('q-before').textContent = lth(before); $('q-amount').textContent = lth(q.amount);
    $('q-in').hidden = true; $('q-card').hidden = false; $('q-go').hidden = false; $('q-go').disabled = false; say($('q-state'), ''); loadArtifacts(env.router.circuit).catch(() => {});
  } catch (e) { say($('q-state'), ''); say($('q-err'), e.shortMessage || e.message); }
  return true;
}
/** Until the day is closed the money of an order is still at its address. To return it, this one order is put into the pools now,
 *  under the key of the day that is open: the closing later takes it into account. */
async function collectNow(n, sales) {
  let d = early().find((x) => x.n === n);
  if (!d) {
    if (closings().some((c) => c.deposits.some((x) => x.n === n))) return 0;
    const z = closings().length + 1, { deposits } = await C.signDeposits({ provider: env.provider, router: env.router, keyOf, master: C.dayMaster(seed(), z), items: [{ n, amount: sales.filter((x) => x.n === n).reduce((s, x) => s + x.price, 0) }], firstK: early().filter((x) => x.z === z).length });
    if (!deposits.length) return 0; d = { ...deposits[0], z }; if (!saveEarly(d)) throw new Error('This browser does not allow the page to keep the report.');
  }
  if (d.raw) {
    if (!(await env.provider.getTransactionReceipt(d.tx))) { const { sent, error } = await C.handOver({ relayer: env.router.net.relayer, deposits: [d], withinSeconds: 0 }); if (!sent.size) throw new Error(error || 'The server did not answer'); }
    const rc = await minedReceipt(env.provider, d.tx); if (rc.status !== 1) throw new Error('The network refused the payment'); const { raw, ...rest } = d; saveEarly({ ...rest, sent: true }); return rc.blockNumber;
  }
  return 0;
}
async function payRefund() {
  const { q, sale, sales } = refunding; $('q-go').disabled = true; $('q-back').disabled = true; say($('q-err'), '');
  try {
    say($('q-state'), 'Preparing the money…'); const minBlock = await collectNow(sale.n, sales), set = [env.sets[0]], top = closings().length + 1; let st, plan = null, keys = [];
    // The newest day keys first: that is where the money of a recent sale is.
    for (let z = top; z >= 1 && !plan; z -= 5) { for (let i = z; i > z - 5 && i >= 1; i--) keys.push(C.dayKey(seed(), i, env.router)); st = await W.scanAll(env.provider, set, keys, { minBlock, cache }); plan = W.choosePayment(st, q.amount); }
    if (!plan) throw new Error('There is not enough private money of this shop yet. The money of a closed day can still be on its way to the pools.');
    say($('q-state'), 'Making the proof'); const key = W.keyForChange(plan.pick.notes, keys), reserved = store.get('shop-change', {}), index = Math.max(st.nextChange[key] || 0, reserved[key] || 0);
    const p = await W.buildPayment({ provider: env.provider, router: plan.router, payRouter: plan.payRouter, v: plan.v, order: q.order, state: plan.state, key, changeIndex: index, snarkjs, artifacts: await loadArtifacts(plan.router.circuit) });
    if (p.change) store.set('shop-change', { ...reserved, [key]: index + 1 });
    // Asked again just before sending: another window may have returned money for this order meanwhile.
    R.checkRequest({ chainId: env.router.net.chainId, request: q, sales, refunds: shopRefunds() });
    const rec = { n: sale.n, payRouter: q.payRouter, orderRef: q.orderRef, amount: q.amount, address: q.address, refundRef: q.refundRef, code: q.code, z: top - keys.indexOf(key), time: Date.now(), tx: null };
    if (!saveRefund(rec)) throw new Error('This browser does not allow the page to keep the report.');
    say($('q-state'), 'Sending…'); const r = await sendPayment(env, { to: plan.payRouter, data: p.data }, q.order), rc = await minedReceipt(env.provider, r.txHash); if (rc.status !== 1) throw new Error('The network refused the payment');
    saveRefund({ ...rec, tx: r.txHash, refundContract: plan.payRouter, time: (await env.provider.getBlock(rc.blockNumber)).timestamp * 1000 });
    say($('q-state'), 'Returned: {0} LTH. The customer’s wallet makes the money private again.', q.amount); $('q-go').hidden = true; refunding = null;
  } catch (e) { say($('q-state'), ''); say($('q-err'), e.shortMessage || e.message); $('q-go').disabled = false; } finally { $('q-back').disabled = false; }
}
/** Refunds that no report has yet. */
const newRefunds = () => { const told = new Set(closings().flatMap((c) => c.refunds || [])); return shopRefunds().filter((x) => x.tx && !told.has(x.refundRef)); };
// ---- closing the day: the revenue goes to the pools, the report to the accountant (closing.js)
const closings = () => store.get('shop-closings', []), LAST = 3600e3;   // the relayer tries for an hour past the promised time
const addressOf = (n) => new Wallet(keyOf(n)).address, lth = (n) => n + ' LTH';
let day = null, ready = null;
function save(name, text, type) { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); }
function settingsForm() {
  const s = { template: 'test', ...store.get('shop-settings', {}) }, tpl = TEMPLATES[s.template] || TEMPLATES.test, box = $('d-fields'); box.textContent = '';
  const field = (id, label, value, attrs = {}) => { const l = document.createElement('label'), a = document.createElement('span'), i = document.createElement('input'); say(a, label); Object.assign(i, { id: 'f-' + id, value, autocomplete: 'off', maxLength: 120, ...attrs }); i.oninput = () => store.set('shop-settings', { ...store.get('shop-settings', {}), [id]: i.value.trim().replace(',', '.') === '' ? '' : id === 'taxRate' ? i.value.trim().replace(',', '.') : i.value.trim() }); l.append(a, i); box.append(l); };
  for (const [id, label] of tpl.fields) field(id, label, s[id] || ''); field('taxRate', 'Tax rate, %', s.taxRate || '', { inputMode: 'decimal', maxLength: 5 });
  const list = Object.entries(TEMPLATES); if (list.length > 1) { const x = document.createElement('select'); for (const [id, v] of list) { const o = document.createElement('option'); o.value = id; o.textContent = t(v.name); o.selected = id === s.template; x.append(o); } x.onchange = () => { store.set('shop-settings', { ...store.get('shop-settings', {}), template: x.value }); settingsForm(); }; box.prepend(x); }
}
async function openClosing() {
  order = null; clearTimeout(timer); day = null; ready = null; $('d-go').disabled = true; $('d-card').hidden = true; say($('d-err'), ''); say($('d-note'), 'Reading the chain…'); settingsForm();
  const past = closings().slice().reverse(); $('d-past-title').hidden = !past.length; $('d-past').textContent = '';
  for (const c of past) { const b = document.createElement('button'); b.className = 'second'; say(b, 'Report {0}, {1}', c.number, new Date(c.time)); b.onclick = () => showReport(c.number); $('d-past').append(b); }
  show('day');
  try {
    await settleRefunds();
    const n = store.get('shop-count', 0), d = await C.openDay({ provider: env.provider, payRouters: env.payRouters, addresses: Array.from({ length: n }, (_, i) => addressOf(i)), closings: closings() });
    day = d; $('d-paid').textContent = d.payments.length; $('d-unpaid').textContent = d.unpaid.length; $('d-sum').textContent = lth(d.revenue); const back = newRefunds().reduce((s, x) => s + x.amount, 0), any = d.payments.length || back; $('d-back-row').hidden = !back; $('d-refunds').textContent = lth(back); $('d-card').hidden = false; $('d-go').disabled = !any;
    say($('d-note'), any ? '' : 'No paid orders since the last closing.');
  } catch (e) { say($('d-note'), ''); say($('d-err'), 'Could not read the network: {0}', e.shortMessage || e.message); }
}
async function prepare() {
  const s = store.get('shop-settings', {}), rate = Number(s.taxRate || 0); if (!(rate >= 0 && rate < 100)) return say($('d-err'), 'The tax rate must be a number from 0 to 99');
  $('d-go').disabled = true; say($('d-err'), ''); say($('d-go'), 'Signing…');
  try {
    const z = closings().length + 1, done = early().filter((x) => x.z === z), back = newRefunds(), sums = new Map(); for (const x of day.payments) sums.set(x.n, (sums.get(x.n) || 0) + x.price);
    const made = await C.signDeposits({ provider: env.provider, router: env.router, keyOf, master: C.dayMaster(seed(), z), items: [...sums].filter(([n]) => !done.some((x) => x.n === n)).map(([n, amount]) => ({ n, amount })), firstK: done.length }), deposits = [...done, ...made.deposits], moved = made.moved;
    ready = { z, day, deposits, moved, back, early: done.length, settings: s, within: Number($('d-spread').value) };
    if (!deposits.length) return await send();   // everything was moved by hand: only the report is left
    $('k-sum').textContent = lth(deposits.reduce((a, x) => a + x.amount, 0) - shopRefunds().filter((x) => x.z === z).reduce((a, x) => a + x.amount, 0)); $('k-key').value = C.dayKey(seed(), z, env.router); $('k-saved').checked = false; $('k-send').disabled = true; say($('k-err'), ''); say($('k-copy'), 'Copy the key'); show('daykey');
  } catch (e) { say($('d-err'), e.shortMessage || e.message); } finally { $('d-go').disabled = !day.payments.length && !newRefunds().length; say($('d-go'), 'Close the day'); }
}
async function send() {
  const r = ready; if (!r) return; ready = null; $('k-send').disabled = true;
  if (closings().length + 1 !== r.z || early().filter((x) => x.z === r.z).length !== r.early) { say($('k-err'), 'This day is already closed in another window.'); return; }
  const list = store.get('shop-reports', []), orders = store.get('shop-orders', {}), pick = (i) => Object.fromEntries(Object.entries(orders).map(([n, v]) => [n, v[i]]));
  const report = await C.makeReport({ seed: seed(), z: r.z, day: r.day, deposits: r.deposits, moved: r.moved, settings: { template: 'test', ...r.settings }, asked: pick(0), created: pick(1), addresses: Array.from({ length: r.day.to }, (_, i) => addressOf(i)), net: env.router.net, previous: list.length ? list.at(-1).hash : null, withinSeconds: r.within, refunds: r.back });
  // Written down before anything is sent: after a break the same signed deposits are sent again, never new ones.
  const c = { number: r.z, time: Date.parse(report.closed), to: r.day.to, paid: r.day.payments.map((x) => x.orderRef), refunds: r.back.map((x) => x.refundRef), within: r.within, notAfter: 0, deposits: r.deposits };
  if (!store.set('shop-reports', [...list, report]) || !store.set('shop-closings', [...closings(), c])) { store.set('shop-reports', list); ready = r; $('k-send').disabled = false; say($('k-err'), 'This browser does not allow the page to keep the report.'); return; }
  await handOver(r.z);
}
async function handOver(z) {
  const c = closings()[z - 1], left = c.deposits.filter((x) => x.raw && !x.sent); show('report'); say($('z-title'), 'Sales report {0}', z); say($('z-text'), 'Sending…'); say($('z-err'), ''); $('z-again').hidden = true;
  if (left.length) {
    const { sent, notAfter, error } = await C.handOver({ relayer: env.router.net.relayer, deposits: left, withinSeconds: c.within });
    const all = closings(); all[z - 1].deposits.forEach((x) => { if (sent.has(x.n)) x.sent = true; }); all[z - 1].notAfter = Math.max(all[z - 1].notAfter, notAfter); store.set('shop-closings', all);
    await showReport(z, error);
  } else await showReport(z);
}
async function showReport(z, error) {
  const report = store.get('shop-reports', [])[z - 1], c = closings()[z - 1]; if (!report || !c) return;
  say($('z-title'), 'Sales report {0}', z); say($('z-err'), error || ''); say($('z-text'), 'Reading the chain…'); $('z-sum').textContent = lth(report.totals.revenue); $('z-back-row').hidden = !report.totals.refunds; $('z-refunds').textContent = lth(report.totals.refunded || 0); $('z-paid').textContent = report.totals.paidOrders; $('z-done').textContent = '…'; $('z-keytext').hidden = true; $('z-again').hidden = true; show('report');
  const when = (d) => d.toLocaleString(locale()), file = 'latheon-sales-report-' + z;
  $('z-html').onclick = () => save(file + '.html', C.reportHtml(report, { tr: t, when, explorer: env.explorer, lang: language() }), 'text/html;charset=utf-8'); $('z-csv').onclick = () => save(file + '.csv', C.reportCsv(report), 'text/csv;charset=utf-8');
  $('z-key').hidden = !c.deposits.length; $('z-key').onclick = () => { $('z-keytext').hidden = false; $('z-keytext').value = C.dayKey(seed(), z, env.router); }; $('z-again').onclick = () => handOver(z);
  try {
    const st = await C.depositStates(env.provider, c.deposits), done = st.filter((x) => x.state === 'done'), late = c.notAfter && Date.now() > c.notAfter + LAST;
    const all = closings(); all[z - 1].deposits.forEach((x, i) => { if (st[i].state === 'done') { delete x.raw; x.sent = true; } else if (late) x.sent = false; }); store.set('shop-closings', all);
    const waiting = all[z - 1].deposits.filter((x, i) => st[i].state !== 'done'), unsent = waiting.filter((x) => !x.sent);
    $('z-done').textContent = lth(done.reduce((a, x) => a + x.amount, 0)) + ' / ' + lth(report.totals.deposited); $('z-again').hidden = !unsent.length;
    if (unsent.length) say($('z-text'), 'Some money is still at the order addresses. Send again: nothing is sent twice.');
    else if (waiting.length) say($('z-text'), 'The money goes to the pools by {0}. You can close this page.', new Date(c.notAfter));
    else say($('z-text'), report.totals.notDeposited ? 'Everything that was at the order addresses is in the pools.' : 'All the money is in the pools.');
  } catch (e) { say($('z-text'), ''); say($('z-err'), 'Could not read the network: {0}', e.shortMessage || e.message); }
}
initLanguage();
setup().then((e) => {
  env = e; seed();
  $('create').onclick = create; $('price').onkeydown = (ev) => { if (ev.key === 'Enter') create(); };
  const again = () => { order = null; clearTimeout(timer); $('price').value = ''; show('new'); $('price').focus(); };
  $('cancel').onclick = again; $('next').onclick = again; $('l-back').onclick = again; $('sales-btn').onclick = sales;
  $('refund-btn').onclick = openRefund; $('q-back').onclick = () => { stopCamera(); again(); }; $('q-go').onclick = payRefund; $('q-read').onclick = () => readRefund($('q-code').value); $('q-scan').onclick = () => { $('q-camera').hidden = false; $('q-scan').hidden = true; camera($('q-camera'), (x) => { if (!R.readRequest(x)) { say($('q-err'), 'This is not a refund code.'); return false; } readRefund(x); return true; }, (m) => { say($('q-err'), m); $('q-camera').hidden = true; }); };
  $('close-btn').onclick = openClosing; $('d-back').onclick = again; $('d-go').onclick = prepare; $('k-back').onclick = openClosing; $('z-back').onclick = openClosing; $('k-saved').onchange = () => { $('k-send').disabled = !$('k-saved').checked; }; $('k-send').onclick = () => send().catch((e) => say($('k-err'), e.shortMessage || e.message));
  $('k-copy').onclick = () => navigator.clipboard.writeText($('k-key').value).then(() => say($('k-copy'), 'Copied'), () => say($('k-copy'), 'Could not copy')); $('k-file').onclick = () => save('latheon-master-key-shop-' + ready.z + '.txt', $('k-key').value + '\n', 'text/plain;charset=utf-8');
  $('backup').onclick = () => { const n = store.get('shop-count', 0); $('keys').hidden = false; $('keys').value = n ? Array.from({ length: n }, (_, i) => new Wallet(keyOf(i)).address + '  ' + keyOf(i)).join('\n') : t('No orders yet'); };
  const route = () => { const c = codeFrom(location.hash); if (c) { code = c; history.replaceState(null, '', location.pathname); sales(); return true; } if (/^#refund=/.test(location.hash)) { const x = location.hash; history.replaceState(null, '', location.pathname); openRefund(); readRefund(x); return true; } return false; };
  window.addEventListener('hashchange', route); if (!route()) show('new');
}).catch((e) => { say($('fatal'), e.message); show('error'); });
