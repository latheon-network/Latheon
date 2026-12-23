// The post-quantum demo: a thin page over pq/sdk. Local Nitro dev chain only.
import * as sdk from '../sdk/src/index.js';

const $ = (id) => document.getElementById(id);
const DEV_CHAIN = 412346n; // nitro-node --dev
const state = { signer: null, pools: new Map(), note: null };
const paint = () => new Promise((ok) => requestAnimationFrame(() => setTimeout(ok, 0)));

function log(box, text, cls = '') {
  const line = document.createElement('div');
  line.textContent = text;
  if (cls) line.className = cls;
  $(box).append(line);
  return line;
}
async function guarded(box, button, f) {
  $(box).textContent = '';
  button.disabled = true;
  try {
    await f();
  } catch (e) {
    log(box, e.message, 'bad');
  } finally {
    button.disabled = false;
  }
}
const coin = (wei) => `${Number(wei) / 1e18}`;

const config = await (await fetch('./config.json')).json();
const prover = await sdk.loadProver(new URL(config.wasm ?? './latheon_pq.wasm', location.href));
const rpc = sdk.httpProvider(config.rpc);
const chainId = BigInt(await rpc.request({ method: 'eth_chainId', params: [] }));
for (const p of config.pools) state.pools.set(p.address, await sdk.PqPool.connect({ rpc, prover, address: p.address, deployBlock: p.deployBlock }));
const relayer = config.relayer ? new sdk.RelayerClient(config.relayer) : null;
const relayerInfo = relayer ? await relayer.info().catch(() => null) : null;

$('chainInfo').textContent =
  `Chain ${chainId} at ${config.rpc}. ${state.pools.size} pools. ` +
  (relayerInfo ? `Relayer ${relayerInfo.address}.` : 'No relayer reachable.');
for (const p of state.pools.values()) $('depositPool').append(new Option(`${coin(p.denomination)} coin, ${p.address}`, p.address));
if (chainId === DEV_CHAIN) $('devKeyBox').hidden = false;
if (!relayerInfo) $('wVia').value = 'wallet';

function poolOf(note) {
  const p = state.pools.get(note.pool);
  if (!p || note.chainId !== chainId) throw new Error('this note is for a pool this page does not know');
  return p;
}
function needSigner() {
  if (!state.signer) throw new Error('connect a wallet or use a dev key first (step 1)');
  return state.signer;
}

$('connectWallet').onclick = () =>
  guarded('signerInfo', $('connectWallet'), async () => {
    if (!window.ethereum) throw new Error('no wallet in this browser');
    const walletChain = BigInt(await window.ethereum.request({ method: 'eth_chainId' }));
    if (walletChain !== chainId) throw new Error(`the wallet is on chain ${walletChain}; switch it to ${chainId}`);
    state.signer = await sdk.walletSigner(window.ethereum);
    log('signerInfo', `Wallet ${state.signer.address}`, 'ok');
  });

$('useDevKey').onclick = () =>
  guarded('signerInfo', $('useDevKey'), async () => {
    if (chainId !== DEV_CHAIN) throw new Error('dev keys only on the local dev chain');
    state.signer = sdk.devKeySigner($('devKey').value.trim(), rpc, prover.keccak.bind(prover));
    $('devKey').value = '';
    log('signerInfo', `Dev key ${state.signer.address}`, 'ok');
  });

$('newNote').onclick = () =>
  guarded('depositLog', $('newNote'), async () => {
    const pool = state.pools.get($('depositPool').value);
    state.note = pool.newNote();
    $('noteText').value = sdk.noteToString(prover, state.note);
    $('noteBox').hidden = false;
    $('saved').checked = false;
    $('sendDeposit').disabled = true;
  });
$('saved').onchange = () => ($('sendDeposit').disabled = !$('saved').checked);

$('sendDeposit').onclick = () =>
  guarded('depositLog', $('sendDeposit'), async () => {
    const signer = needSigner();
    const pool = poolOf(state.note);
    log('depositLog', `Depositing ${coin(pool.denomination)} coin…`);
    const d = await pool.deposit(state.note, signer);
    log('depositLog', `Deposited: leaf ${d.leafIndex}, tx ${d.hash}`, 'ok');
    $('wNote').value = $('dNote').value = $('noteText').value;
  });

$('checkNote').onclick = () =>
  guarded('withdrawLog', $('checkNote'), async () => {
    const note = sdk.noteFromString(prover, $('wNote').value);
    const s = await poolOf(note).status(note);
    log('withdrawLog', s.deposited ? `In the pool at leaf ${s.leafIndex}; ${s.spent ? 'already withdrawn' : 'not withdrawn'}.` : 'Not in the pool.', s.deposited && !s.spent ? 'ok' : '');
  });

$('sendWithdraw').onclick = () =>
  guarded('withdrawLog', $('sendWithdraw'), async () => {
    const note = sdk.noteFromString(prover, $('wNote').value);
    const pool = poolOf(note);
    const recipient = $('wRecipient').value.trim();
    const viaRelayer = $('wVia').value === 'relayer';
    let ext = { recipient };
    if (viaRelayer) {
      if (!relayerInfo) throw new Error('no relayer reachable');
      const p = relayerInfo.pools.find((x) => x.address === pool.address);
      if (!p) throw new Error('the relayer does not serve this pool');
      ext = { recipient, relayer: relayerInfo.address, fee: p.minFee };
      log('withdrawLog', `Relayer fee ${coin(p.minFee)} coin, bound into the proof.`);
    } else needSigner();
    log('withdrawLog', 'Reading the pool and proving in this browser…');
    await paint();
    const w = await pool.proveWithdrawal(note, ext);
    log('withdrawLog', `Proof ${w.proof.length} bytes in ${w.ms.toFixed(0)} ms.`);
    const out = viaRelayer ? await relayer.withdraw(w) : await pool.withdraw(w, state.signer);
    log('withdrawLog', `Withdrawn: tx ${out.hash}`, 'ok');
  });

$('newCode').onclick = () => ($('dCode').value = sdk.randomDigest().join(' '));

$('makeDisclosure').onclick = () =>
  guarded('discloseLog', $('makeDisclosure'), async () => {
    const note = sdk.noteFromString(prover, $('dNote').value);
    const pool = poolOf(note);
    const code = $('dCode').value.trim().split(/[\s,]+/).map(Number);
    log('discloseLog', 'Proving in this browser…');
    await paint();
    const d = $('dKind').value === 'receipt' ? pool.proveReceipt(note, code) : pool.proveDisclosure(note, code);
    $('dJson').value = sdk.disclosureToJson(d);
    log('discloseLog', `Disclosure made in ${d.ms.toFixed(0)} ms. It shows the auditor this deposit, not the note.`, 'ok');
  });

$('checkDisclosure').onclick = () =>
  guarded('discloseLog', $('checkDisclosure'), async () => {
    const d = sdk.disclosureFromJson($('dJson').value);
    const pool = state.pools.get(d.pool.toLowerCase());
    if (!pool) throw new Error('disclosure for a pool this page does not know');
    const code = $('dCode').value.trim() ? $('dCode').value.trim().split(/[\s,]+/).map(Number) : undefined;
    const r = await pool.checkDisclosure(d, { expectedNonce: code });
    if (!r.ok) return log('discloseLog', `Refused: ${r.why}.`, 'bad');
    log('discloseLog', `Valid: deposit in pool ${pool.address}` + (r.withdrawn === undefined ? '.' : r.withdrawn ? ', withdrawn.' : ', not withdrawn yet.'), 'ok');
  });

window.__ready = true;
