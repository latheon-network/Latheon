// The demo with the real deployments.json and no network: which generation is the default, which ones are open for
// deposits in the interface, and what the page says about V8 (superseded by V8.1, still open on chain for QR payments).
// No chain and no proofs; the RPC endpoints are cut off. Needs the bundles (build-bundles.sh) and Playwright.
//   node registry-e2e.js
const fs = require('fs'), path = require('path'), R = path.resolve(__dirname, '..', '..');
let chromium; try { ({ chromium } = require('playwright')); } catch (e) { ({ chromium } = require(process.env.PLAYWRIGHT_PATH || '/usr/lib/node_modules/playwright')); }
const DEMO = process.env.DEMO || R + '/demo';
const cfg = JSON.parse(fs.readFileSync(DEMO + '/deployments.json', 'utf8'));
const BUNDLES = { 'https://esm.run/ethers': 'ethers', 'https://esm.run/poseidon-lite': 'poseidon', 'https://esm.run/snarkjs': 'snarkjs' };
(async () => {
  let n = 0, bad = 0; const rec = (name, ok, note) => { n++; if (!ok) bad++; console.log((ok ? 'PASS ' : 'FAIL ') + name + (note ? '   [' + note + ']' : '')); };
  const browser = await chromium.launch(), page = await browser.newPage({ viewport: { width: 1280, height: 1100 } });
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.split('?')[0] === 'https://latheon.test/demo/') return route.fulfill({ status: 200, contentType: 'text/html', body: fs.readFileSync(DEMO + '/index.html', 'utf8') });
    if (u === 'https://latheon.test/demo/deployments.json') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cfg) });
    if (u.startsWith('https://latheon.test/demo/vendor/')) return route.fulfill({ status: 200, contentType: 'application/javascript', body: fs.readFileSync(DEMO + '/vendor/' + u.split('/').pop(), 'utf8') });
    if (BUNDLES[u]) return route.fulfill({ status: 200, contentType: 'application/javascript', headers: { 'access-control-allow-origin': '*' }, body: fs.readFileSync(__dirname + '/bundles/' + BUNDLES[u] + '.mjs', 'utf8') });
    return route.abort();
  });
  // the page as visitors see it: one way to deposit, any amount, one master key
  await page.goto('https://latheon.test/demo/');
  await page.waitForFunction(() => document.querySelectorAll('#poolSelect option').length > 0, null, { timeout: 60000 });
  rec('the deposit tab offers only "any amount": no mode switch, no pool list, no one-note button', (await page.isVisible('#daAmount')) && !(await page.isVisible('#depModes')) && !(await page.isVisible('#poolRow')) && !(await page.isVisible('#depositBtn')));
  const r81 = cfg.routers.find((r) => r.version === 'v8.1'), routerText = () => page.textContent('#daRouter');
  rec('deposits go to the V8.1 router', (await routerText()).includes(r81.address.slice(0, 6)), await routerText());
  await page.click('#tab-withdraw');
  rec('the withdraw tab has one field for every key: no mode switch, no pool list, no one-note form', (await page.isVisible('#waKey')) && !(await page.isVisible('#wdModes')) && !(await page.isVisible('#poolRow')) && !(await page.isVisible('#noteInput')) && !(await page.isVisible('#legacyBanner')));
  const oldPool = cfg.pools.find((p) => p.version === 'v8-native' && p.amount === 10), oldNote = 'latheon-v5:' + cfg.networks[oldPool.network].chainId + ':' + oldPool.address + ':1:2';
  await page.fill('#waKey', oldNote);
  rec('a single note of a closed pool opens its own form with that pool chosen', (await page.isVisible('#noteInput')) && (await page.inputValue('#noteInput')) === oldNote && (await page.inputValue('#poolSelect')) === oldPool.id);
  const onWithdraw = await page.isVisible('#legacyBanner'); await page.click('#tab-deposit'); await page.fill('#daAmount', '1');
  rec('a closed pool chosen for a withdrawal does not close the deposit tab', onWithdraw && !(await page.isVisible('#legacyBanner')) && (await routerText()).includes(r81.address.slice(0, 6)) && /1/.test(await page.textContent('#daPreview')) && !/closed/i.test(await page.textContent('#daHint')));
  await page.goto('https://latheon.test/demo/?fixed=1');
  await page.waitForFunction(() => document.querySelectorAll('#poolSelect option').length > 0, null, { timeout: 60000 });
  const opts = await page.$$eval('#poolSelect option', (o) => o.map((x) => ({ id: x.value, label: x.textContent, sel: x.selected })));
  const cur = opts.find((o) => o.sel);
  rec('a V8.1 pool is selected by default', !!cur && /^V8\.1 · /.test(cur.label), cur && cur.label);
  rec('the nine V8.1 pools come first, then V8, marked closed', opts.slice(0, 9).every((o) => /^V8\.1 · /.test(o.label)) && opts.slice(9, 13).every((o) => /^V8 \(closed\) · /.test(o.label)), opts.slice(0, 13).map((o) => o.label).join(' | '));
  const banner = () => page.$eval('#legacyBanner', (e) => (e.style.display === 'none' ? '' : e.textContent));
  rec('no closed-pool banner on a V8.1 pool', (await banner()) === '');
  const v8 = cfg.pools.find((p) => p.version === 'v8-native' && p.amount === 10);
  for (const [lang, re] of [['en', /V8 pool is closed for new deposits.*V8\.1.*Latheon Pay/], ['ru', /пул V8 закрыт для новых депозитов.*V8\.1.*Latheon Pay/], ['zh', /V8 资金池.*V8\.1.*Latheon Pay/]]) {
    await page.evaluate((l) => { try { localStorage.setItem('latheon-lang', l); } catch (e) { /* private mode */ } }, lang);
    await page.reload(); await page.waitForFunction(() => document.querySelectorAll('#poolSelect option').length > 0, null, { timeout: 60000 });
    await page.evaluate((id) => { const s = document.getElementById('poolSelect'); s.value = id; s.dispatchEvent(new Event('change', { bubbles: true })); }, v8.id);
    const b = await banner(), hint = await page.textContent('#depositHint');
    rec(`${lang}: a V8 pool is closed for deposits in the interface, with its own explanation (not the pre-V7 one)`, re.test(b) && /V8\.1/.test(hint) && (await page.isDisabled('#depositBtn')), b.slice(0, 90));
  }
  rec('no JavaScript errors', errors.length === 0, errors.slice(0, 2).join(' | '));
  await browser.close();
  console.log(`\n${n - bad}/${n} checks passed`); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
