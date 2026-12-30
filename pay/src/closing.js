'use strict';
/*
 * Closing the shop's day. Every order was paid to its own one-time address. At closing each address deposits its own money
 * into the V8.1 pools, all under one new master key, and the relayer sends these deposits at random moments (by default over
 * eight hours), so that no common address and no common moment ties the orders together. The page signs everything at once;
 * the relayer adds gas money and cannot change an amount or a note. Who sees the link: the relayer (it gets the orders
 * together) and the reader of the report.
 *
 * Everything is derived from the shop's seed (key of day z, notes of order k), so an interrupted closing can be sent again:
 * an address can make its first transaction only once, so nothing is deposited twice.
 */
const { Wallet, Interface, keccak256, toUtf8Bytes, AbiCoder, parseEther, formatEther, verifyMessage, randomBytes } = require('ethers');
const { planDeposit } = require('../../sdk/src/router');
const { deriveNotes, formatMasterKey } = require('../../sdk/src/notes');
const { FIELD_SIZE } = require('../../sdk/src/constants');
const { revenueMaster } = require('./wallet'), { salesOf } = require('./proof'), { readRequest, signerOf } = require('./refund'), { TEMPLATES } = require('./report-templates');

const abi = AbiCoder.defaultAbiCoder(), LTH = 10n ** 18n, BATCH = 20, FORMAT = 'latheon-z-report';
const router = new Interface(['function deposit(uint256 amount, uint256[] commitments) payable']);
/** The master key of closing number z. */
const dayMaster = (seed, z) => BigInt(keccak256(abi.encode(['string', 'bytes32', 'uint256'], ['latheon.pay.shop-day', seed, z]))) % FIELD_SIZE;
/** Signs the shop's reports. It holds no money. */
const reportKey = (seed) => new Wallet(keccak256(abi.encode(['string', 'bytes32'], ['latheon.pay.shop-report', seed])));
function shuffle(list) { const a = list.slice(); for (let i = a.length - 1; i > 0; i--) { const r = randomBytes(4), j = ((r[0] << 24 | r[1] << 16 | r[2] << 8 | r[3]) >>> 0) % (i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }

/** What the next closing covers. closings: the closings so far. count: orders created. Returns { payments, unpaid, revenue }. */
async function openDay({ provider, payRouters, addresses, closings }) {
  const reported = new Set(closings.flatMap((c) => c.paid)), from = closings.length ? closings.at(-1).to : 0;
  const all = (await salesOf({ provider, payRouters, addresses })).reverse(), payments = all.filter((x) => !reported.has(x.orderRef)), paid = new Set(all.map((x) => x.n));
  const blocks = new Map(); await Promise.all([...new Set(payments.map((x) => x.block))].map(async (b) => blocks.set(b, (await provider.getBlock(b)).timestamp)));
  for (const x of payments) { x.time = blocks.get(x.block); x.late = x.n < from; }
  const unpaid = []; for (let n = from; n < addresses.length; n++) if (!paid.has(n)) unpaid.push(n);
  return { from, to: addresses.length, payments, unpaid, revenue: payments.reduce((s, x) => s + x.price, 0) };
}

/** Signs the deposit of every order whose money is still at its address. items: [{ n, amount, k? }]. Money moved by hand is left out (moved). */
async function signDeposits({ provider, router: r, keyOf, master, items, partOf = revenueMaster, firstK = 0 }) {
  const state = await Promise.all(items.map(async (x) => { const a = new Wallet(keyOf(x.n)).address; const [nonce, bal] = await Promise.all([provider.getTransactionCount(a), provider.getBalance(a)]); return { ...x, address: a, ok: nonce === 0 && bal >= BigInt(x.amount) * LTH }; }));
  let next = Math.max(firstK - 1, ...state.map((x) => (x.k === undefined ? -1 : x.k))) + 1; const go = shuffle(state.filter((x) => x.ok)), fee = await provider.getFeeData(), price = fee.gasPrice || fee.maxFeePerGas;
  for (const x of go) if (x.k === undefined) x.k = next++;
  const deposits = await Promise.all(go.map(async (x) => {
    const value = BigInt(x.amount) * LTH, plan = planDeposit(r, value), notes = deriveNotes(partOf(master, x.k), r.net.chainId, plan.total, r.version);
    const data = router.encodeFunctionData('deposit', [value, notes.map((n) => n.commitment)]), gas = await provider.estimateGas({ from: x.address, to: r.address, value, data });
    // Room for a dearer night: twice the gas and twice the price. What is not used stays at the order's address.
    const raw = await new Wallet(keyOf(x.n)).signTransaction({ type: 2, chainId: r.net.chainId, nonce: 0, to: r.address, value, data, gasLimit: gas * 2n, maxFeePerGas: price * 2n, maxPriorityFeePerGas: 0n });
    return { n: x.n, k: x.k, amount: x.amount, tx: keccak256(raw), raw };
  }));
  return { deposits, moved: state.filter((x) => !x.ok).map((x) => x.n) };
}
/** Hands signed deposits to the relayer. Returns { sent: Set of n, notAfter, error }: an order that was not accepted can be sent again later. */
async function handOver({ relayer, deposits, withinSeconds, post = fetch }) {
  const sent = new Set(); let notAfter = 0, error = null;
  for (let i = 0; i < deposits.length; i += BATCH) {
    const part = deposits.slice(i, i + BATCH);
    try {
      const res = await post(relayer + '/shopDeposits', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txs: part.map((x) => x.raw), withinSeconds }) }), j = await res.json().catch(() => ({}));
      if (!res.ok) { error = j.error || 'The server did not answer'; continue; }
      notAfter = Math.max(notAfter, Date.parse(j.notAfter)); j.results.forEach((x, m) => { if (x.tx) sent.add(part[m].n); else error = x.error; });
    } catch { error = 'The server did not answer'; }
  }
  return { sent, notAfter, error };
}
/** Which deposits are in the pools: [{ n, k, amount, tx, state: 'done' | 'waiting' | 'failed' }]. */
const depositStates = (provider, deposits) => Promise.all(deposits.map(async (x) => { const r = await provider.getTransactionReceipt(x.tx); return { ...x, state: r ? (r.status === 1 ? 'done' : 'failed') : 'waiting' }; }));

// ---- the report
/** The same text for the same content, whatever the order of the fields. */
const canonical = (v) => (Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']' : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}' : JSON.stringify(v));
const hashOf = (report) => { const { hash, signature, ...body } = report; return keccak256(toUtf8Bytes(canonical(body))); };
// This text is part of every signature: it stays as it is, or older reports would no longer pass the check.
const signedText = (hash) => 'Latheon Pay closing report\n' + hash;
const taxOf = (revenue, rate, digits) => Number((revenue * rate / (100 + rate)).toFixed(digits));

/** The report of closing z. It has no key in it. settings: { template, taxRate, name, taxId, ... }; created: { n: time in ms }, asked: { n: price }. */
async function makeReport({ seed, z, day, deposits, moved, settings, created = {}, asked = {}, addresses, net, previous, now = Date.now(), withinSeconds, refunds = [] }) {
  const tpl = TEMPLATES[settings.template] || TEMPLATES.test, rate = Number(settings.taxRate) || 0, by = new Map(deposits.map((x) => [x.n, x])), used = new Set();
  const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
  const orders = [
    ...day.payments.map((x) => { const d = !used.has(x.n) && by.get(x.n); used.add(x.n); return { number: x.n + 1, status: 'paid', late: x.late, price: x.price, created: iso(created[x.n]), paid: iso(x.time * 1000), address: x.shop, orderRef: x.orderRef, contract: x.payRouter, tx: x.tx, deposit: d ? d.tx : null }; }),
    ...day.unpaid.map((n) => ({ number: n + 1, status: 'unpaid', late: false, price: asked[n] || null, created: iso(created[n]), paid: null, address: addresses[n], orderRef: null, contract: null, tx: null, deposit: null })),
  ].sort((a, b) => a.number - b.number);
  // Refunds belong to the day they were made, whatever the day of the sale. The request is signed by the one who paid.
  const back = refunds.map((x) => ({ number: x.n + 1, orderRef: x.orderRef, contract: x.payRouter, amount: x.amount, time: iso(x.time), address: x.address, refundRef: x.refundRef, refundContract: x.refundContract, tx: x.tx, request: x.code })), refunded = back.reduce((s, x) => s + x.amount, 0);
  const deposited = deposits.reduce((s, x) => s + x.amount, 0), key = reportKey(seed);
  const report = { format: FORMAT, version: 1, template: tpl === TEMPLATES.test ? 'test' : settings.template, number: z, closed: iso(now), currency: 'LTH', network: { name: net.name, chainId: net.chainId },
    shop: Object.fromEntries(tpl.fields.map(([id]) => [id, String(settings[id] || '')])), firstOrder: day.from + 1, lastOrder: day.to, orders, ...(back.length ? { refunds: back } : {}),
    totals: { paidOrders: day.payments.length, unpaidOrders: day.unpaid.length, revenue: day.revenue, ...(back.length ? { refunds: back.length, refunded, net: day.revenue - refunded } : {}), taxRate: rate, tax: taxOf(day.revenue - refunded, rate, tpl.taxDigits), deposits: deposits.length, deposited, notDeposited: day.revenue - deposited },
    depositsWithinSeconds: withinSeconds, previous: previous || null, signer: key.address };
  report.hash = hashOf(report); report.signature = await key.signMessage(signedText(report.hash)); return report;
}
/** Checks a report by itself and against the chain. Returns a list of problems, empty when all is well. */
async function checkReport(report, { provider, payRouters }) {
  const bad = []; if (!report || report.format !== FORMAT || report.version !== 1 || !Array.isArray(report.orders)) return [['This is not a sales report']];
  if (hashOf(report) !== report.hash) bad.push(['The report was changed after it was made']);
  let who = null; try { who = verifyMessage(signedText(report.hash), report.signature); } catch { /* not a signature */ } if (who !== report.signer) bad.push(['The signature of the report is wrong']);
  const paid = report.orders.filter((x) => x.status === 'paid'), t = report.totals, sum = paid.reduce((s, x) => s + x.price, 0);
  if (sum !== t.revenue || paid.length !== t.paidOrders || report.orders.length - paid.length !== t.unpaidOrders || t.deposited + t.notDeposited !== t.revenue) bad.push(['The totals do not add up']);
  const back = report.refunds || [], refunded = back.reduce((s, x) => s + x.amount, 0); if (back.length ? t.refunded !== refunded || t.net !== t.revenue - refunded || t.refunds !== back.length : t.refunded || t.net !== undefined) bad.push(['The totals do not add up']);
  if (new Set(back.map((x) => x.refundRef)).size !== back.length) bad.push(['One payment is listed twice']);
  const have = new Set(report.orders.map((x) => x.number)); for (let n = report.firstOrder; n <= report.lastOrder; n++) if (!have.has(n) ) bad.push(['Order {0} is missing', n]);
  if (new Set(paid.map((x) => x.orderRef)).size !== paid.length) bad.push(['One payment is listed twice']);
  // The whole list of payments is read, so the network does not learn which orders belong together.
  const list = await salesOf({ provider, payRouters, addresses: [...new Set(report.orders.map((x) => x.address))] }), ours = new Map(list.map((x) => [x.orderRef, x]));
  for (const x of paid) { const c = ours.get(x.orderRef); if (!c || c.price !== x.price || c.shop !== x.address || c.tx !== x.tx) bad.push(['Order {0} does not match the network', x.number]); }
  if (back.length) {   // the money really went out, to the address that the one who paid asked for
    const chain = await salesOf({ provider, payRouters, addresses: null }), find = (c, ref) => chain.find((x) => x.payRouter === c && x.orderRef === ref);
    for (const x of back) {
      const q = readRequest(x.request), c = find(x.refundContract, x.refundRef), sale = find(x.contract, x.orderRef);
      if (!q || !c || !sale || q.refundRef !== x.refundRef || q.orderRef !== x.orderRef || q.payRouter !== x.contract || q.amount !== x.amount || q.address !== x.address || c.shop !== x.address || c.price !== x.amount || c.tx !== x.tx || !sale.payerKey || signerOf(report.network.chainId, q) !== sale.payerKey) bad.push(['The refund for order {0} does not match the network', x.number]);
    }
  }
  const end = Date.parse(report.closed) / 1000, listed = new Set(paid.map((x) => x.orderRef)), missing = [];
  for (const c of list) if (!listed.has(c.orderRef)) { const at = (await provider.getBlock(c.block)).timestamp; if (at <= end) missing.push(c); }
  const unpaid = new Set(report.orders.filter((x) => x.status === 'unpaid').map((x) => x.address)); for (const c of missing) if (unpaid.has(c.shop)) bad.push(['Order {0} was paid, but the report says it was not', report.orders.find((x) => x.address === c.shop).number]);
  return bad;
}
/** Checks that reports follow one another: numbers, order numbers, signer and the hash of the report before. */
function checkChain(reports) {
  const bad = [], l = reports.slice().sort((a, b) => a.number - b.number);
  if (l.length && l[0].number === 1 && l[0].previous !== null) bad.push(['Report {0} does not follow report {1}', 1, 0]);
  for (let i = 1; i < l.length; i++) if (l[i].number !== l[i - 1].number + 1 || l[i].previous !== l[i - 1].hash || l[i].signer !== l[i - 1].signer || l[i].firstOrder !== l[i - 1].lastOrder + 1) bad.push(['Report {0} does not follow report {1}', l[i].number, l[i - 1].number]);
  return bad;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** The report as one page to read, print or keep. The data for checking is inside it. tr translates, when() formats a time. */
function reportHtml(report, { tr, when, explorer, lang }) {
  const tpl = TEMPLATES[report.template] || TEMPLATES.test, T = report.totals, cur = report.currency, row = (a, b) => `<tr><th>${esc(tr(a))}</th><td>${esc(b)}</td></tr>`, link = (h) => (h ? `<a href="${esc(explorer)}/tx/${esc(h)}">${esc(h.slice(0, 10))}…</a>` : '—');
  const shop = tpl.fields.filter(([id]) => report.shop[id]).map(([id, label]) => row(label, report.shop[id])).join('');
  const orders = report.orders.map((x) => `<tr><td>${x.number}</td><td>${esc(x.paid ? when(new Date(x.paid)) : '—')}</td><td>${esc(tr(x.status === 'paid' ? (x.late ? 'Paid later' : 'Paid') : 'Not paid'))}</td><td class="n">${x.status === 'paid' ? x.price : x.price ? '(' + x.price + ')' : '—'}</td><td>${link(x.tx)}</td><td>${link(x.deposit)}</td></tr>`).join('');
  const back = !report.refunds ? '' : `\n<h2>${esc(tr('Refunds'))}</h2><div class="wrap"><table><thead><tr>${['Order', 'Time', 'Returned', 'Payment'].map((x) => `<th${x === 'Returned' ? ' class="n"' : ''}>${esc(tr(x))}</th>`).join('')}</tr></thead><tbody>${report.refunds.map((x) => `<tr><td>${x.number}</td><td>${esc(when(new Date(x.time)))}</td><td class="n">${x.amount}</td><td>${link(x.tx)}</td></tr>`).join('')}</tbody></table></div>`;
  return `<!doctype html><html lang="${esc(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(tr('Sales report {0}', report.number))}</title><style>body{font:15px/1.45 system-ui,Arial,sans-serif;color:#111;background:#fff;max-width:820px;margin:24px auto;padding:0 16px}h1{font-size:24px;margin:0 0 4px}.note{font-weight:600;border:2px solid #111;padding:8px 12px;margin:14px 0}table{border-collapse:collapse;width:100%;margin:14px 0}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #ccc;vertical-align:top}.k th{font-weight:400;color:#444;width:52%}.k td{font-weight:600}.n{text-align:right}.wrap{overflow-x:auto}small{color:#444;word-break:break-all}@media print{body{margin:0;max-width:none}a{color:#111;text-decoration:none}}</style></head><body>
<h1>${esc(tr('Sales report {0}', report.number))}</h1><p>${esc(when(new Date(report.closed)))}</p><p class="note">${esc(tr(tpl.note))}</p>
<table class="k">${shop}${row('Network', report.network.name)}${row('Orders', report.lastOrder >= report.firstOrder ? report.firstOrder + '–' + report.lastOrder : '—')}${row('Paid orders', T.paidOrders)}${row('Orders not paid', T.unpaidOrders)}</table>
<table class="k">${row('Revenue', T.revenue + ' ' + cur)}${T.refunds ? row('Returned to customers', T.refunded + ' ' + cur) + row('Revenue after refunds', T.net + ' ' + cur) : ''}${T.taxRate ? row(tpl.tax, T.tax + ' ' + cur + ' (' + T.taxRate + '%)') : ''}${row('Goes to the private pools', T.deposited + ' ' + cur)}${row('Left at the order addresses', T.notDeposited + ' ' + cur)}</table>
<div class="wrap"><table><thead><tr>${['Order', 'Time', 'State', 'Price', 'Payment', 'To the pools'].map((x) => `<th${x === 'Price' ? ' class="n"' : ''}>${esc(tr(x))}</th>`).join('')}</tr></thead><tbody>${orders}</tbody></table></div>${back}
<p>${esc(tr('For the accountant, the tax office and auditors. It shows which payments belong to this shop, so do not publish it. It has no keys in it.'))}</p>
<small>${esc(tr('Fingerprint of this report'))}: ${esc(report.hash)}<br>${esc(tr('Fingerprint of the report before'))}: ${esc(report.previous || '—')}</small>
<script type="application/json" id="latheon-z-report">${JSON.stringify(report).replace(/</g, '\\u003c')}</script></body></html>`;
}
/** The data of a report from its file (the page or plain JSON); null when there is none. */
function reportFrom(text) {
  const m = /<script type="application\/json" id="latheon-z-report">([\s\S]*?)<\/script>/.exec(text);
  try { const r = JSON.parse(m ? m[1] : text); return r && r.format === FORMAT ? r : null; } catch { return null; }
}
const csvCell = (v) => { const s = String(v ?? ''); return '"' + (typeof v !== 'number' && /^[=+\-@\t\r]/.test(s) ? "'" + s : s).replace(/"/g, '""') + '"'; };
const reportCsv = (r) => '\ufeff' + [['report', 'order', 'status', 'late', 'price', 'currency', 'created', 'paid', 'address', 'payment_tx', 'deposit_tx'], ...r.orders.map((x) => [r.number, x.number, x.status, x.late, x.price, r.currency, x.created, x.paid, x.address, x.tx, x.deposit]), ...(r.refunds || []).map((x) => [r.number, x.number, 'refund', '', -x.amount, r.currency, '', x.time, x.address, x.tx, ''])].map((l) => l.map(csvCell).join(',')).join('\r\n');
const dayKey = (seed, z, r) => formatMasterKey(r.net.chainId, r.address, dayMaster(seed, z));
module.exports = { dayMaster, dayKey, reportKey, openDay, signDeposits, handOver, depositStates, makeReport, checkReport, checkChain, reportHtml, reportFrom, reportCsv, hashOf };
