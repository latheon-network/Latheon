// Runs the demo page's own script (app.js) in Node against a LOCAL Nitro dev chain, with a minimal stand-in for
// the DOM: clicks its buttons in order and reads what it shows. It checks the page's flow end to end (deposit,
// withdrawal through the relayer and from a wallet, note check, disclosure), not its layout or a real browser.
//   python3 -I pq/sdk/tools/deploy-local.py /tmp/pq-local.json
//   node pq/demo/test/page-smoke.mjs /tmp/pq-local.json
import { readFileSync } from 'node:fs';
import * as sdk from '../../sdk/src/index.js';
import { startRelayer } from '../../relayer/server.mjs';

const dep = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const WASM = new URL('../../latheon-pq/target/wasm32-unknown-unknown/release/latheon_pq.wasm', import.meta.url).pathname;
const DEV_KEY = '0xb6b15c8cb491557369f3c7d2c287b053eb229daa9c22138887752191c9520659'; // dev chain's well-known key
const prover = await sdk.loadProver(readFileSync(WASM));
const rpc = sdk.httpProvider(dep.rpc);
const dev = sdk.devKeySigner(DEV_KEY, rpc, prover.keccak.bind(prover));
const relayerKey = sdk.hex(crypto.getRandomValues(new Uint8Array(32)));
const relayerAddr = sdk.devKeySigner(relayerKey, rpc, prover.keccak.bind(prover)).address;
await sdk.waitForReceipt(rpc, await dev.sendTransaction({ to: relayerAddr, value: 10n ** 18n, gas: 1_000_000n }));
const relayer = await startRelayer({ rpc: dep.rpc, port: 8612, wasm: WASM, pools: dep.pools.map((p) => ({ ...p, minFee: '0' })) }, relayerKey, { log: () => {} });

// --- A minimal DOM
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const els = new Map();
class El {
  constructor(id) { Object.assign(this, { id, value: '', hidden: /hidden/.test(html.match(new RegExp(`id="${id}"[^>]*`))?.[0] ?? ''), disabled: false, checked: false, className: '', children: [], onclick: null, onchange: null }); }
  get textContent() { return [this._text ?? '', ...this.children.map((c) => c.textContent)].join('\n').trim(); }
  set textContent(t) { this._text = t; this.children = []; }
  append(x) { this.children.push(x); if (x instanceof Option) this.value ||= x.value; }
}
class Option { constructor(text, value) { Object.assign(this, { text, value, textContent: text }); } }
for (const m of html.matchAll(/id="([^"]+)"/g)) els.set(m[1], new El(m[1]));
globalThis.document = { getElementById: (id) => els.get(id), createElement: () => new El('') };
globalThis.Option = Option;
globalThis.location = { href: 'http://127.0.0.1:8080/demo/' };
globalThis.requestAnimationFrame = (f) => setTimeout(f, 0);
globalThis.window = globalThis;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u === './config.json') return new Response(JSON.stringify({ rpc: dep.rpc, relayer: 'http://127.0.0.1:8612', pools: dep.pools }));
  if (u.endsWith('/demo/latheon_pq.wasm')) return new Response(readFileSync(WASM));
  return realFetch(url, opts);
};

let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); if (!ok) failed++; };
const $ = (id) => els.get(id);
const click = (id) => $(id).onclick();
const balance = async (a) => BigInt(await rpc.request({ method: 'eth_getBalance', params: [a, 'latest'] }));

await import('../app.js');
check('page loaded', globalThis.__ready === true, $('chainInfo').textContent);
check('dev key box shown on the dev chain', $('devKeyBox').hidden === false);

$('devKey').value = DEV_KEY;
await click('useDevKey');
check('dev key signer', $('signerInfo').textContent.includes(dev.address), $('signerInfo').textContent);
check('dev key field cleared', $('devKey').value === '');

for (const via of ['relayer', 'wallet']) {
  await click('newNote');
  check(`${via}: note shown, deposit disabled until saved`, !$('noteBox').hidden && $('sendDeposit').disabled && $('noteText').value.startsWith('lpq1-'));
  $('saved').checked = true;
  $('saved').onchange();
  await click('sendDeposit');
  check(`${via}: deposit`, /Deposited: leaf \d+/.test($('depositLog').textContent), $('depositLog').textContent);
  const recipient = sdk.hex(crypto.getRandomValues(new Uint8Array(20)));
  $('wRecipient').value = recipient;
  $('wVia').value = via;
  await click('sendWithdraw');
  const t = $('withdrawLog').textContent;
  check(`${via}: withdrawal`, /Withdrawn: tx 0x[0-9a-f]{64}/.test(t), t.replace(/\n/g, ' | '));
  check(`${via}: recipient paid`, (await balance(recipient)) === BigInt(dep.pools[0].denomination));
  const ms = Number(t.match(/in (\d+) ms/)?.[1]);
  console.log(`     proof in ${ms} ms (wasm in Node, page code)`);
  await click('checkNote');
  check(`${via}: note shows withdrawn`, $('withdrawLog').textContent.includes('already withdrawn'));
}

// Disclosure made and checked by the page
$('newCode').onclick();
$('dKind').value = 'receipt';
await click('makeDisclosure');
check('disclosure made', $('dJson').value.startsWith('{'), $('discloseLog').textContent);
await click('checkDisclosure');
check('disclosure checked as auditor', $('discloseLog').textContent.includes('Valid') && $('discloseLog').textContent.includes('withdrawn.'), $('discloseLog').textContent);
$('dCode').value = sdk.randomDigest().join(' ');
await click('checkDisclosure');
check('another auditor code refused', $('discloseLog').textContent.includes('another auditor code'));

// A typing error in the note
$('wNote').value = $('wNote').value.replace(/-([0-9a-f])/, (m, c) => '-' + (c === 'a' ? 'b' : 'a'));
await click('checkNote');
check('note with a typing error refused', /checksum|not a post-quantum/.test($('withdrawLog').textContent), $('withdrawLog').textContent);

await relayer.close();
console.log(failed ? `${failed} FAILED` : 'all page checks passed');
process.exit(failed ? 1 : 0);
