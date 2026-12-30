'use strict';
const { Wallet, Contract, keccak256, AbiCoder, hexlify, randomBytes } = require('ethers');
const O = require('./order'), { $, show, short, store, setup } = require('./page');
const { say, t, initLanguage, locale, language } = require('./i18n');
const { proveShop, salesOf, codeFrom } = require('./proof'), { drawQr, startProof, drawList } = require('./prove-ui');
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
    const n = store.get('shop-count', 0), d = await C.openDay({ provider: env.provider, payRouters: env.payRouters, addresses: Array.from({ length: n }, (_, i) => addressOf(i)), closings: closings() });
    day = d; $('d-paid').textContent = d.payments.length; $('d-unpaid').textContent = d.unpaid.length; $('d-sum').textContent = lth(d.revenue); $('d-card').hidden = false; $('d-go').disabled = !d.payments.length;
    say($('d-note'), d.payments.length ? '' : 'No paid orders since the last closing.');
  } catch (e) { say($('d-note'), ''); say($('d-err'), 'Could not read the network: {0}', e.shortMessage || e.message); }
}
async function prepare() {
  const s = store.get('shop-settings', {}), rate = Number(s.taxRate || 0); if (!(rate >= 0 && rate < 100)) return say($('d-err'), 'The tax rate must be a number from 0 to 99');
  $('d-go').disabled = true; say($('d-err'), ''); say($('d-go'), 'Signing…');
  try {
    const z = closings().length + 1, sums = new Map(); for (const x of day.payments) sums.set(x.n, (sums.get(x.n) || 0) + x.price);
    const { deposits, moved } = await C.signDeposits({ provider: env.provider, router: env.router, keyOf, master: C.dayMaster(seed(), z), items: [...sums].map(([n, amount]) => ({ n, amount })) });
    ready = { z, day, deposits, moved, settings: s, within: Number($('d-spread').value) };
    if (!deposits.length) return await send();   // everything was moved by hand: only the report is left
    $('k-sum').textContent = lth(deposits.reduce((a, x) => a + x.amount, 0)); $('k-key').value = C.dayKey(seed(), z, env.router); $('k-saved').checked = false; $('k-send').disabled = true; say($('k-err'), ''); say($('k-copy'), 'Copy the key'); show('daykey');
  } catch (e) { say($('d-err'), e.shortMessage || e.message); } finally { $('d-go').disabled = !day.payments.length; say($('d-go'), 'Close the day'); }
}
async function send() {
  const r = ready; if (!r) return; ready = null; $('k-send').disabled = true;
  if (closings().length + 1 !== r.z) { say($('k-err'), 'This day is already closed in another window.'); return; }
  const list = store.get('shop-reports', []), orders = store.get('shop-orders', {}), pick = (i) => Object.fromEntries(Object.entries(orders).map(([n, v]) => [n, v[i]]));
  const report = await C.makeReport({ seed: seed(), z: r.z, day: r.day, deposits: r.deposits, moved: r.moved, settings: { template: 'test', ...r.settings }, asked: pick(0), created: pick(1), addresses: Array.from({ length: r.day.to }, (_, i) => addressOf(i)), net: env.router.net, previous: list.length ? list.at(-1).hash : null, withinSeconds: r.within });
  // Written down before anything is sent: after a break the same signed deposits are sent again, never new ones.
  const c = { number: r.z, time: Date.parse(report.closed), to: r.day.to, paid: r.day.payments.map((x) => x.orderRef), within: r.within, notAfter: 0, deposits: r.deposits };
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
  say($('z-title'), 'Sales report {0}', z); say($('z-err'), error || ''); say($('z-text'), 'Reading the chain…'); $('z-sum').textContent = lth(report.totals.revenue); $('z-paid').textContent = report.totals.paidOrders; $('z-done').textContent = '…'; $('z-keytext').hidden = true; $('z-again').hidden = true; show('report');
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
  $('close-btn').onclick = openClosing; $('d-back').onclick = again; $('d-go').onclick = prepare; $('k-back').onclick = openClosing; $('z-back').onclick = openClosing; $('k-saved').onchange = () => { $('k-send').disabled = !$('k-saved').checked; }; $('k-send').onclick = () => send().catch((e) => say($('k-err'), e.shortMessage || e.message));
  $('k-copy').onclick = () => navigator.clipboard.writeText($('k-key').value).then(() => say($('k-copy'), 'Copied'), () => say($('k-copy'), 'Could not copy')); $('k-file').onclick = () => save('latheon-master-key-shop-' + ready.z + '.txt', $('k-key').value + '\n', 'text/plain;charset=utf-8');
  $('backup').onclick = () => { const n = store.get('shop-count', 0); $('keys').hidden = false; $('keys').value = n ? Array.from({ length: n }, (_, i) => new Wallet(keyOf(i)).address + '  ' + keyOf(i)).join('\n') : t('No orders yet'); };
  const route = () => { const c = codeFrom(location.hash); if (c) { code = c; history.replaceState(null, '', location.pathname); sales(); return true; } return false; };
  window.addEventListener('hashchange', route); if (!route()) show('new');
}).catch((e) => { say($('fatal'), e.message); show('error'); });
