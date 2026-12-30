'use strict';
/*
 * The pages in a real browser on a local chain, under the site's own Content-Security-Policy: a shop order is paid from a
 * V8.1 note, another one from old V8 money, and the shop page says "Paid" both times.
 *   npm run build && NODE_PATH=node_modules PLAYWRIGHT_PATH=/path/to/playwright node test/browser.js
 */
const { Wallet, parseEther } = require('ethers');
const { startChain, QuickGas } = require('./chain'), { serve } = require('../server-local'), { makeSender } = require('../src/sender'), { routersOf } = require('../src/order');
const { depositAny } = require('../../sdk/src/router');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
let bad = 0, all = 0; const rec = (n, ok, x) => { all++; if (!ok) bad++; console.log((ok ? 'PASS ' : 'FAIL ') + n + (x ? '   [' + x + ']' : '')); };
(async () => {
  const c = await startChain(8547), base = require('../public/config.json');
  const config = { ...base, payRouter: c.payRouter, payRouterV2: c.payRouterV2, payRouterV3: c.payRouterV3, payRouterBlock: 0, payRouterV2Block: 0, payRouterV3Block: 0, deployments: { networks: { 'latheon-testnet': c.cfg.networks['latheon-testnet'] }, pools: c.cfg.pools.filter((p) => p.network === 'latheon-testnet' && /^v8/.test(p.version)), routers: c.cfg.routers.filter((r) => r.network === 'latheon-testnet' && /^v8/.test(r.version)) } };
  const sw = Wallet.createRandom(); await (await c.signer.sendTransaction({ to: sw.address, value: parseEther('10') })).wait();
  // The relayer next to the chain (l2-eval-ci), when its file is given; otherwise an address where nothing answers, so the site's own sender pays.
  config.deployments.networks = { 'latheon-testnet': { ...config.deployments.networks['latheon-testnet'], relayer: 'http://127.0.0.1:8096/relay/api' } }; let relay = null, viaRelayer = 0;
  if (process.env.RELAYER_JS) {
    const ethers = require('ethers'), rw = Wallet.createRandom().connect(new QuickGas(c.rpcUrl)); await (await c.signer.sendTransaction({ to: rw.address, value: parseEther('20') })).wait();
    const r = require(require('path').resolve(process.env.RELAYER_JS)).createRelayer({ ethers, wallet: rw, pools: [], routers: [], payRouters: [c.payRouter, c.payRouterV2, c.payRouterV3] });
    relay = require('http').createServer((q, a) => { const h = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'content-type': 'application/json' }; if (q.method === 'OPTIONS') { a.writeHead(204, h); return a.end(); } let t = ''; q.on('data', (d) => { t += d; }); q.on('end', async () => { const x = await r.handle(q.method, q.url, JSON.parse(t || '{}'), '7.7.7.7'); if (x.body.txHash) viaRelayer++; a.writeHead(x.status, h); a.end(JSON.stringify(x.body)); }); }).listen(8096);
  }
  await serve({ port: 8097, sender: makeSender({ rpcUrl: c.rpcUrl, privateKey: sw.privateKey, payRouters: routersOf(config), chainId: c.router.net.chainId }), config, extraConnect: c.rpcUrl + ' http://127.0.0.1:8096' });
  const key = (await depositAny(c.signer, c.router81, parseEther('500'))).masterKey, old = (await depositAny(c.signer, c.router, parseEther('50'))).masterKey;
  const b = await chromium.launch(), errors = [];
  const open = async (path) => { const p = await (await b.newContext({ viewport: { width: 390, height: 844 } })).newPage(); p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (/Content Security Policy/.test(m.text()) && !/fonts\./.test(m.text())) errors.push(m.text()); }); await p.goto('http://127.0.0.1:8097/' + path); return p; };
  const buyer = await open(''), shop = await open('shop.html');
  const addKey = async (k) => { await buyer.fill('#key', k); await buyer.click('#save'); await buyer.waitForSelector('#wallet.on'); };
  await buyer.waitForSelector('#setup.on'); await addKey(key); await buyer.waitForFunction(() => document.getElementById('b-total').textContent === '500', null, { timeout: 60000 });
  rec('wallet: a V8.1 master key shows 500 LTH as one note', (await buyer.textContent('#b-notes')) === '1 × 500');
  const order = async (price) => {
    if (await shop.isVisible('#next')) await shop.click('#next'); await shop.waitForSelector('#new.on'); await shop.fill('#price', String(price)); await shop.click('#create'); await shop.waitForSelector('#waiting.on');
    const link = await shop.getAttribute('#w-link', 'href'); await buyer.evaluate((h) => { location.hash = h; }, link.slice(link.indexOf('#'))); await buyer.waitForSelector('#order.on, #low.on');
  };
  const pay = async (price) => { await buyer.waitForFunction(() => !document.getElementById('pay').disabled, null, { timeout: 60000 }); const plan = (await buyer.textContent('#o-notes')) + ' / ' + (await buyer.textContent('#o-change')); await buyer.click('#pay'); await buyer.waitForSelector('#done.on, #failed.on', { timeout: 120000 }); await shop.waitForSelector('#paid.on', { timeout: 30000 }).catch(() => {}); return { plan, ok: (await buyer.isVisible('#done')) && (await shop.isVisible('#paid')) && (await shop.textContent('#p-amount')) === String(price), why: await buyer.textContent('#f-why') }; };
  await order(120); let r = await pay(120); rec('120 LTH from the V8.1 note: the buyer sees "Paid" and so does the shop', r.ok && r.plan === '500 LTH / 380 LTH', r.plan + ' ' + r.why);
  await buyer.click('#done .home'); await buyer.waitForSelector('#wallet.on'); await buyer.click('#add'); await addKey(old); await buyer.waitForFunction(() => document.getElementById('b-total').textContent === '430', null, { timeout: 60000 });
  rec('after adding a key with old V8 money the wallet shows 380 + 50', true, await buyer.textContent('#b-notes'));
  const perKey = async () => (await buyer.$$eval('#b-keys p', (l) => l.map((x) => x.textContent))).join(' | ');
  rec('with two keys the wallet says how much each one holds', (await perKey()) === `Key …${key.slice(-4)}: 380 LTH | Key …${old.slice(-4)}: 50 LTH`, await perKey());
  await order(20); r = await pay(20); rec('20 LTH: paid from the old V8 money, the shop page sees that payment too', r.ok && r.plan === '50 LTH / 30 LTH', r.plan + ' ' + r.why);
  await buyer.click('#done .home'); await buyer.waitForFunction(() => document.getElementById('b-total').textContent === '410', null, { timeout: 60000 }); await buyer.waitForTimeout(500);
  rec('the change of that payment stays under the key that paid (the second one), not under the first', (await perKey()) === `Key …${key.slice(-4)}: 380 LTH | Key …${old.slice(-4)}: 30 LTH`, await perKey());
  await order(400); await buyer.waitForSelector('#low.on', { timeout: 60000 });
  rec('400 LTH with 410 in two generations: refused with an explanation', /old and new pools/.test(await buyer.textContent('#n-split')) && (await buyer.isVisible('#n-split')), await buyer.textContent('#n-have'));
  // Prices over 1000, and a proof that is ready before the button is pressed.
  const rich = (await depositAny(c.signer, c.router81, parseEther('30000'))).masterKey; await buyer.click('#low .home'); await buyer.waitForSelector('#wallet.on'); await buyer.click('#add'); await addKey(rich); await buyer.waitForFunction(() => document.getElementById('b-total').textContent === '30410', null, { timeout: 60000 }); await shop.click('#cancel');
  if (relay) { await order(12345); await buyer.waitForFunction(() => !document.getElementById('pay').disabled, null, { timeout: 60000 }); await buyer.waitForTimeout(8000); r = await pay(12345); const t = await buyer.textContent('#d-time'); rec('12345 LTH, sent by the relayer; the proof was ready before "Pay"', r.ok && viaRelayer === 3 && /made before/.test(t), t + ' ' + r.why); relay.closeAllConnections(); relay.close(); await buyer.click('#done .home'); await buyer.waitForSelector('#wallet.on'); }
  await order(2500); r = await pay(2500); rec('2500 LTH with no relayer: the site\'s own sender pays', r.ok, r.plan + ' ' + r.why);
  const cached = await buyer.evaluate(() => Object.keys(localStorage).filter((k) => /pools|hashes/.test(k)).length); await buyer.reload(); await buyer.waitForFunction(() => /^\d+$/.test(document.getElementById('b-total').textContent), null, { timeout: 60000 }); const left = await buyer.textContent('#b-total');
  rec('after a reload the wallet is right, read from what the browser kept plus the new blocks', cached === 2 && left === String(30410 - 2500 - (relay ? 12345 : 0)), left);
  await shop.click('#next'); await shop.click('#sales-btn'); await shop.waitForFunction(() => document.querySelectorAll('#l-items a').length >= 2, null, { timeout: 30000 }); rec('the shop lists both paid orders', /120 LTH/.test(await shop.textContent('#l-items')) && /20 LTH/.test(await shop.textContent('#l-items')));
  rec('no script errors and no blocked resources', errors.length === 0, errors.slice(0, 2).join(' | '));
  await b.close(); console.log(`\n${all - bad} of ${all} checks passed`); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
