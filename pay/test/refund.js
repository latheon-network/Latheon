'use strict';
/*
 * A refund in a real browser on a local chain, with the real relayer (l2-eval-ci): the buyer asks, the shop returns the money
 * before and after closing the day, the buyer's wallet makes it private again, and the sales report tells the accountant.
 *   npm run build && RELAYER_JS=/path/to/relayer.js NODE_PATH=node_modules PLAYWRIGHT_PATH=/path/to/playwright node test/refund.js
 */
const ethers = require('ethers'), { Wallet, parseEther } = ethers, http = require('http'), os = require('os');
const { startChain, QuickGas } = require('./chain'), { serve } = require('../server-local'), { makeSender } = require('../src/sender'), { routersOf } = require('../src/order');
const { depositAny } = require('../../sdk/src/router'), C = require('../src/closing'), R = require('../src/refund'), W = require('../src/wallet'), { salesOf } = require('../src/proof');
const { createRelayer } = require(require('path').resolve(process.env.RELAYER_JS)), { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
let bad = 0, all = 0; const rec = (n, ok, x) => { all++; if (!ok) bad++; console.log((ok ? 'PASS ' : 'FAIL ') + n + (x ? '   [' + x + ']' : '')); };
(async () => {
  const c = await startChain(8571), { provider } = c, base = require('../public/config.json'), mine = (l) => l.filter((x) => x.network === 'latheon-testnet' && /^v8(\.1)?(-native)?$/.test(x.version));
  const net = { ...c.cfg.networks['latheon-testnet'], relayer: 'http://127.0.0.1:8572/relay/api' }, config = { ...base, payRouter: c.payRouter, payRouterV2: c.payRouterV2, payRouterV3: c.payRouterV3, payRouterBlock: 0, payRouterV2Block: 0, payRouterV3Block: 0, deployments: { networks: { 'latheon-testnet': net }, pools: mine(c.cfg.pools), routers: mine(c.cfg.routers) } };
  const fund = async (lth) => { const w = Wallet.createRandom(); await (await c.signer.sendTransaction({ to: w.address, value: parseEther(String(lth)) })).wait(); return w; }, rw = (await fund(30)).connect(new QuickGas(c.rpcUrl)), sw = await fund(10), payRouters = routersOf(config);
  let saved = []; const relayer = createRelayer({ ethers, wallet: rw, pools: [], routers: [], v8Pools: c.router81.pools.map((p) => p.address), v8Routers: [c.router81.address], shopRouters: [c.router81.address], payRouters: payRouters.map((x) => x.address), store: { load: () => saved, save: (l) => { saved = l; } }, shopMaxTopUp: parseEther('0.5'), rpcTimeoutMs: 60000 });
  setInterval(() => relayer.runDue().catch(() => {}), 1000);
  http.createServer((q, a) => { const h = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'content-type': 'application/json' }; if (q.method === 'OPTIONS') { a.writeHead(204, h); return a.end(); } let t = ''; q.on('data', (d) => { t += d; }); q.on('end', async () => { const x = await relayer.handle(q.method, q.url, JSON.parse(t || '{}'), '7.7.7.7'); a.writeHead(x.status, h); a.end(JSON.stringify(x.body)); }); }).listen(8572);
  await serve({ port: 8573, sender: makeSender({ rpcUrl: c.rpcUrl, privateKey: sw.privateKey, payRouters, chainId: net.chainId }), config, extraConnect: c.rpcUrl + ' http://127.0.0.1:8572' });
  const key = (await depositAny(c.signer, c.router81, parseEther('500'))).masterKey, b = await chromium.launch(), errors = [], SH = process.env.SHOTS || os.tmpdir(), T = { timeout: 90000 };
  const open = async (path) => { const p = await (await b.newContext({ viewport: { width: 390, height: 844 } })).newPage(); p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (/Content Security Policy/.test(m.text()) && !/fonts\./.test(m.text())) errors.push(m.text()); }); await p.goto('http://127.0.0.1:8573/' + path); return p; };
  const buyer = await open(''), shop = await open('shop.html'), total = (v) => buyer.waitForFunction((x) => document.getElementById('b-total').textContent === x && !document.getElementById('b-note').textContent, String(v), T).then(() => true, () => false);
  await buyer.fill('#key', key); await buyer.click('#save'); await total(500);
  await shop.fill('#price', '120'); await shop.click('#create'); await shop.waitForSelector('#waiting.on'); const link = await shop.getAttribute('#w-link', 'href');
  await buyer.evaluate((h) => { location.hash = h; }, link.slice(link.indexOf('#'))); await buyer.waitForFunction(() => !document.getElementById('pay').disabled && document.querySelector('#order.on'), null, T); await buyer.click('#pay'); await buyer.waitForSelector('#done.on', T); await shop.waitForSelector('#paid.on', T); await shop.click('#next'); await buyer.click('#done .home');
  /** The buyer asks for `amount`; returns the link in the QR code. */
  const askFor = async (amount) => { await buyer.click('#receipts'); await buyer.click('#r-items button:nth-of-type(2)'); await buyer.fill('#a-amount', String(amount)); await buyer.click('#a-make'); await buyer.waitForSelector('#a-out:not([hidden])', T); return buyer.evaluate(() => { const l = JSON.parse(localStorage.getItem('latheon-pay:refunds'))[0]; return 'http://127.0.0.1:8573/shop.html#refund=' + l.text; }); };
  const read = async (l) => { await shop.click('#refund-btn'); await shop.fill('#q-code', l); await shop.click('#q-read'); await shop.waitForFunction(() => document.getElementById('q-err').textContent || !document.getElementById('q-go').hidden, null, T); return shop.textContent('#q-err'); };
  const giveBack = async () => { await shop.click('#q-go'); await shop.waitForFunction(() => document.getElementById('q-err').textContent || /Returned/.test(document.getElementById('q-state').textContent), null, T); return (await shop.textContent('#q-err')) || (await shop.textContent('#q-state')); };

  const l50 = await askFor(50); await buyer.screenshot({ path: SH + '/refund-ask.png', fullPage: true });
  let e = await read(l50); await shop.screenshot({ path: SH + '/refund-shop.png', fullPage: true });
  rec('the shop reads the request: order 1, paid 120, to return 50', !e && (await shop.textContent('#q-order')) === '1' && (await shop.textContent('#q-price')) === '120 LTH' && (await shop.textContent('#q-amount')) === '50 LTH', e);
  let s = await giveBack(); rec('before the day is closed: the shop returns 50 LTH', /Returned: 50/.test(s), s); await shop.click('#q-back');
  await buyer.waitForFunction(() => /^Done/.test(document.getElementById('a-state').textContent), null, T).catch(() => {}); s = await buyer.textContent('#a-state'); rec('the buyer sees it, and the money is private again', /^Done/.test(s), s);
  await buyer.click('#a-back'); await buyer.click('#receipt-list .home'); rec('the wallet has 380 + 50', await total(430), await buyer.textContent('#b-total'));
  e = await read(l50); rec('the same code again: already paid', /already paid/.test(e), e); await shop.click('#q-back');
  const l100 = await askFor(100); e = await read(l100); rec('100 more would be over the price of 120: refused', /more than what is left/.test(e), e); await shop.click('#q-back'); await buyer.click('#a-back'); await buyer.click('#receipt-list .home');
  const q = R.readRequest(l50), other = R.readRequest(await R.makeRequest({ chainId: net.chainId, payRouter: q.payRouter, orderRef: q.orderRef, amount: 10, address: Wallet.createRandom().address, payerKey: Wallet.createRandom().privateKey })); e = await read(other.code); rec('a request signed by someone else: refused', /not signed/.test(e), e); await shop.click('#q-back');
  const other2 = await open('shop.html'); await other2.click('#refund-btn'); await other2.fill('#q-code', l100); await other2.click('#q-read'); await other2.waitForFunction(() => document.getElementById('q-err').textContent, null, T); rec('another shop: not its payment', /not made to this shop/.test(await other2.textContent('#q-err')));

  const close = async () => { await shop.click('#close-btn'); await shop.waitForFunction(() => !document.getElementById('d-go').disabled, null, T); await shop.selectOption('#d-spread', '0'); const back = await shop.textContent('#d-refunds'); await shop.click('#d-go'); await shop.waitForSelector('#daykey.on, #report.on', T); let k = null; if (await shop.isVisible('#daykey')) { k = [await shop.inputValue('#k-key'), await shop.textContent('#k-sum')]; await shop.check('#k-saved'); await shop.click('#k-send'); } await shop.waitForSelector('#report.on', T); await shop.waitForFunction(() => /in the pools\./.test(document.getElementById('z-text').textContent), null, T); await shop.click('#z-back'); await shop.click('#d-back'); return { back, k }; };
  const bal = async (k) => (await W.scan(provider, c.router81, [k])).balance, reports = () => shop.evaluate(() => JSON.parse(localStorage.getItem('latheon-pay:shop-reports'))), check = (r) => C.checkReport(r, { provider, payRouters });
  const one = await close(); let r = await reports(); rec('closing: revenue 120, returned 50, left 70; the key of the day opens 70', one.back === '50 LTH' && r[0].totals.revenue === 120 && r[0].totals.net === 70 && r[0].totals.deposited === 120 && one.k[1] === '70 LTH' && (await bal(one.k[0])) === 70, JSON.stringify(r[0].totals));
  let p = await check(r[0]); rec('the accountant checks the report with the refund: no problems', p.length === 0, JSON.stringify(p));
  const forged = JSON.parse(JSON.stringify(r[0])); forged.refunds[0].request = other.code; forged.hash = C.hashOf(forged); p = await check(forged); rec('a refund the payer never asked for is found', p.some((x) => /refund for order/.test(x[0])));
  const html = C.reportHtml(r[0], { tr: (x, ...a) => x.replace(/\{(\d)\}/g, (m, i) => a[i]), when: (d) => d.toISOString(), explorer: 'http://x', lang: 'en' }); rec('the page and the table show the refund', /<h2>Refunds<\/h2>/.test(html) && /Revenue after refunds<\/th><td>70 LTH/.test(html) && /"refund","","-50"/.test(C.reportCsv(r[0])));

  const l70 = await askFor(70); await buyer.click('#a-back'); await buyer.goto('about:blank');   // the buyer closes the page
  e = await read(l70); s = e || await giveBack(); rec('after closing: the last 70 come from the money of the closed day', /Returned: 70/.test(s), s); await shop.click('#q-back');
  await buyer.goto('http://127.0.0.1:8573/'); rec('the buyer opens the wallet later: 500 again', await total(500), await buyer.textContent('#b-total')); rec('the key of the day is empty', (await bal(one.k[0])) === 0);
  await close(); r = await reports(); p = [...await check(r[1]), ...C.checkChain(r)]; rec('a day with only a refund: report 2 says −70 and follows report 1', r[1].totals.revenue === 0 && r[1].totals.net === -70 && p.length === 0, JSON.stringify(p));
  rec('no script errors and no blocked resources', errors.length === 0, errors.slice(0, 2).join(' | '));
  await b.close(); console.log(`\n${all - bad} of ${all} checks passed`); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
