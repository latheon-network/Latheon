// The published V9 pages against the LIVE test chain and its relayer, in a browser of phone size: the files of site.js under their own headers. Takes one
// test wallet (1000 test LTH), pays 5 in it, withdraws 1. Needs a network that reaches the chain.
//   PAY_MODULES=... PQ_WASM=... PLAYWRIGHT_PATH=... node pq/pay/test/live.mjs     SITE=https://... checks an uploaded site instead
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url), { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright'), SHOTS = process.env.SHOTS; if (SHOTS) mkdirSync(SHOTS, { recursive: true });
let failed = 0; const check = (n, ok, x = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${n}${x !== '' ? '   [' + x + ']' : ''}`); }, types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json' };
let base = process.env.SITE, cfg;
if (!base) {
  const { site } = require('../site.js'), s = await site({ old: true }); const srv = createServer((q, a) => { const u = q.url.split('?')[0], f = path.join(s.out, path.normalize(u.endsWith('/') ? u + 'index.html' : u)); if (!f.startsWith(s.out) || !existsSync(f)) { a.writeHead(404); return a.end(); } a.writeHead(200, { 'content-type': types[path.extname(f)] ?? 'application/octet-stream', 'content-security-policy': s.CSP }); a.end(readFileSync(f)); });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok)); base = `http://127.0.0.1:${srv.address().port}/`; cfg = s.cfg;
} else cfg = await (await fetch(new URL('addresses.json', base))).json();
const status = await (await fetch(cfg.relayer + '/status')).json(); check('the relayer serves these contracts', status.enabled && status.contract === cfg.contract.toLowerCase() && status.mover === cfg.mover.toLowerCase(), JSON.stringify(status.guest ?? 'no test wallets'));
const b = await chromium.launch(), errors = [], open = async (url, c) => { const p = await (c ?? await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: process.env.LOCALE || 'en-US' })).newPage(); p.setDefaultTimeout(90000); p.on('pageerror', (e) => errors.push(e.message)); p.on('requestfailed', (r) => console.log('NOTE request failed: ' + r.method() + ' ' + r.url() + ' ' + r.failure()?.errorText)); p.on('console', (m) => { if (m.type() === 'error') console.log('NOTE console: ' + m.text().slice(0, 300)); }); p.on('response', async (r) => { if (r.status() >= 400) console.log('NOTE ' + r.status() + ' ' + r.url()); else if (/rpc\./.test(r.url())) { const t = await r.text().catch(() => ''); if (/"error"/.test(t)) console.log('NOTE the node says ' + t.slice(0, 300) + ' to ' + String(r.request().postData()).slice(0, 200)); } }); p.on('console', (m) => { if (/Content Security Policy/.test(m.text()) && !/fonts\./.test(m.text())) errors.push(m.text()); }); await p.goto(base + url); return p; };
const shot = async (p, n) => { if (!SHOTS) return; await p.screenshot({ path: path.join(SHOTS, n + '.png') }); if (process.env.SHOW) console.log('SHOT ' + n + ' ' + (await p.screenshot({ type: 'jpeg', quality: 55, scale: 'css' })).toString('base64')); }, on = (p, id) => p.waitForSelector(`#${id}.on`), secs = (t) => ((Date.now() - t) / 1000).toFixed(1) + ' s';
try {
  let t = Date.now(); const buyer = await open(''); await on(buyer, 'setup'); check('the wallet opens', true, secs(t)); await shot(buyer, '1-start');
  const shop = await open('shop.html'); await on(shop, 'first'); await shop.check('#k-saved'); await shop.click('#k-done'); await on(shop, 'new'); await shop.fill('#price', '37'); t = Date.now(); await shop.click('#create'); await on(shop, 'waiting'); check('a shop makes an order', /#o=/.test(await shop.getAttribute('#w-link', 'href')), secs(t)); await shot(shop, '2-shop-qr');
  if (!status.guest?.enabled) console.log('NOTE no test wallets yet: the payment is not checked');
  else {
    t = Date.now(); await buyer.click('#g-take'); await on(buyer, 'wallet'); await buyer.waitForFunction(() => document.getElementById('b-total').textContent === '1000'); check('a test wallet, its money under an own key', true, secs(t)); await shot(buyer, '3-wallet');
    const link = await shop.getAttribute('#w-link', 'href'); await buyer.evaluate((h) => { location.hash = h; }, link.slice(link.indexOf('#'))); await on(buyer, 'order'); await buyer.waitForFunction(() => !document.getElementById('pay').disabled); await shot(buyer, '4-order'); t = Date.now(); await buyer.click('#pay'); await on(buyer, 'done'); check('37 LTH paid', true, `${await buyer.textContent('#d-time')} on the screen, ${secs(t)} seen`); await shot(buyer, '5-paid');
    await shop.waitForFunction(() => !document.getElementById('waiting').classList.contains('on')); check('the shop sees it by itself', true, secs(t)); await shot(shop, '6-shop-paid');
    await buyer.goto(base); await on(buyer, 'wallet'); await buyer.waitForFunction(() => document.getElementById('b-total').textContent === '963'); check('opened again: 963 left', true); await shot(buyer, '7-after');
  }
  if (cfg.before) {   // the version before in the same place: a browser that has its key moves the money with one press
    const g = await fetch(new URL('/relay/api/guest', cfg.relayer), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((x) => x.json()).catch(() => ({})); if (!g.key) console.log('NOTE no test wallet of the version before: moving is not checked. ' + (g.error ?? ''));
    else {
      const c = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 }); await c.addInitScript((k) => { localStorage['latheon-pay:keys'] = JSON.stringify([k]); }, g.key);
      const before = await open(cfg.before, c); await on(before, 'wallet'); await before.waitForFunction(() => document.getElementById('b-total').textContent === '1000'); check('the version before opens in its folder, with its money', true); await shot(before, '8-before');
      const p = await open('', c); await on(p, 'setup'); await shot(p, '9-offer'); const t = Date.now(); await p.click('#setup .before-go'); await on(p, 'wallet'); await p.waitForFunction(() => document.getElementById('b-total').textContent === '1000'); check('1000 LTH of the version before moved into the new wallet', true, secs(t)); await shot(p, '10-moved');
      const q = await open(cfg.before, c); await on(q, 'wallet'); await q.waitForFunction(() => document.getElementById('b-total').textContent === '0'); check('the old wallet is empty', true);
    }
  }
} catch (e) { check('no step hangs', false, e.message.split('\n')[0]); for (const c of b.contexts()) for (const [i, p] of c.pages().entries()) { await shot(p, 'failed-' + i); console.log(await p.evaluate(() => [...document.querySelectorAll('section.on')].map((s) => 'NOTE on the screen: ' + s.innerText.replace(/\s+/g, ' ').slice(0, 400)).join('\n')).catch(() => '')); } }
check('no errors and nothing blocked in the pages', !errors.length, errors.slice(0, 3).join(' | ')); await b.close(); process.exit(failed ? 1 : 0);
