'use strict';
// The wallet page: money in from an ordinary wallet, out to an ordinary address, and in from the pools before V9.
const { $, show, store } = require('./page'), before = require('./before'), { say } = require('../../../pay/src/i18n');
const hexOf = (n) => '0x' + BigInt(n).toString(16), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** One thing at a time: while one of these runs, its button waits and a second press does nothing. */
function task(button, state, err, why, f) { let on = false; return async () => { if (on) return; on = true; $(button).disabled = true; say($(err), ''); say($(state), ''); try { await f(); } catch (e) { say($(state), ''); const [k, ...a] = e.say || [why(e)]; say($(err), k, ...a); } finally { on = false; $(button).disabled = false; } }; }
const tell = (...say) => Object.assign(new Error(say[0]), { say }), whole = (text) => (/^[1-9]\d{0,5}$/.test(text.trim()) ? Number(text.trim()) : 0);

function init({ env, wallet, why }) {
  const { cfg, pools } = env, link = (id, hash) => { $(id).hidden = !hash || !env.explorer; if (hash) $(id).href = env.explorer + '/tx/' + hash; }, open = (id, ids) => { ids.forEach((x) => say($(x), '')); show(id); };
  // ---- in, from a browser wallet
  const plan = () => { const n = whole($('i-amount').value); let parts = null; try { parts = n ? env.split(n, pools.coins) : null; } catch { /* no such amount */ } if (parts && parts.length <= 24) say($('i-plan'), 'Private notes: {0}', parts.length); else say($('i-plan'), n ? 'This amount needs more than 24 notes. Deposit it in parts.' : ''); };
  async function rightNetwork(eth) {
    const id = hexOf(pools.chainId), on = async () => BigInt(await eth.request({ method: 'eth_chainId' })) === pools.chainId; if (await on()) return;
    try { await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: id }] }); }
    catch (e) { if (e.code !== 4902 && e.data?.originalError?.code !== 4902) throw e; await eth.request({ method: 'wallet_addEthereumChain', params: [{ chainId: id, chainName: cfg.chainName || 'Latheon Testnet', rpcUrls: [cfg.walletRpcUrl || cfg.rpcUrl], nativeCurrency: { name: 'LTH (test)', symbol: 'LTH', decimals: 18 }, ...(env.explorer ? { blockExplorerUrls: [env.explorer] } : {}) }] }); }
    if (!(await on())) throw tell('Your wallet is on another network.');
  }
  async function deposit() {
    const w = wallet(), n = whole($('i-amount').value), eth = window.ethereum; link('i-tx', null); if (!n) throw tell('Enter a whole number.');
    if (!eth) throw tell('There is no browser wallet here. On a phone, open this page inside the MetaMask app.');
    let tx; try {
      say($('i-state'), 'Confirm in your wallet…'); const [from] = await eth.request({ method: 'eth_requestAccounts' }); await rightNetwork(eth); const has = BigInt(await env.rpc.request({ method: 'eth_getBalance', params: [from, 'latest'] })); if (has <= BigInt(n) * 10n ** 18n) throw tell('This address has {0} LTH. It needs the amount and a little for the fee.', String(has / 10n ** 18n));
      await w.scan(); tx = await w.depositTx(n); const hash = await eth.request({ method: 'eth_sendTransaction', params: [{ from, to: tx.to, data: tx.data, value: hexOf(tx.value) }] });
      say($('i-state'), 'Waiting for the network…'); link('i-tx', hash); let r = null; for (let i = 0; i < 120 && !r; i++) { r = await env.rpc.request({ method: 'eth_getTransactionReceipt', params: [hash] }).catch(() => null); if (!r) await sleep(500); }
      if (!r) throw tell('No answer from the network yet. Look again in a minute.'); if (r.status !== '0x1') throw tell('The network refused the deposit. Your LTH stays at your address.');
      await w.scan({ minBlock: Number(r.blockNumber) }); say($('i-state'), 'Done: {0} LTH are private now.', n); $('i-amount').value = ''; plan();
    } catch (e) { if (e.code === 4001 || e.cause?.code === 4001) { if (tx) w.giveBack(env.W.LANE.WALLET, tx.lane); throw tell('You refused in your wallet. Nothing was sent.'); } throw e; }
  }
  // ---- out
  async function withdraw() {
    const w = wallet(), n = whole($('u-amount').value); link('u-tx', null); if (!n) throw tell('Enter a whole number.'); let made = 0;
    try {
      const r = await w.withdraw(n, $('u-to').value, { onStep: (s) => { made = 0; say($('u-state'), { change: 'Making change first…', proof: 'Making the proof', send: 'Sending…' }[s]); }, onProof: (i, all) => { made = i; say($('u-state'), 'Proofs: {0} of {1}', made, all); } });
      say($('u-state'), 'Done: {0} LTH arrived at the address.', n); link('u-tx', r.sent.at(-1).txHash); $('u-amount').value = '';
    } catch (e) { const left = (e.sent || []).reduce((s, x) => s + x.coins, 0); if (left) throw tell('{0} of {1} LTH arrived, then it stopped: {2}', left, n, why(e)); throw e; }
  }
  // ---- in, from the pools before
  let old = null, found = null; const forget = () => { found = null; $('y-found').hidden = true; $('y-go').hidden = true; $('y-look').hidden = false; };
  const connect = () => (old ??= (async () => {
    if (!cfg.mover) throw tell('Moving is not open yet.'); const [{ OldNotes }, { oldSdk }, { ethers }, { loadDeployments }] = [await import('../../sdk/src/move.js'), await import('../../sdk/src/old.js'), require('ethers'), require('../../../sdk/src/deployments')];
    const reg = loadDeployments(cfg.old || undefined), routers = reg.routers.filter((r) => r.version === 'v8' && BigInt(r.net.chainId) === pools.chainId), provider = new ethers.JsonRpcProvider(cfg.rpcUrl, undefined, { staticNetwork: true });
    return OldNotes.connect({ rpc: env.rpc, prover: env.prover, old: oldSdk({ provider, circuit: env.circuitOf }), routers, mover: cfg.mover });
  })().catch((e) => { old = null; throw e; }));
  async function look() {
    forget(); link('y-tx', null); const text = $('y-key').value.trim(); if (!text) throw tell('Paste the old key.'); if (/^lkey1-/.test(text)) throw tell('This key is of the new version. Open it on the first page.');
    say($('y-state'), 'Looking for your money…'); const o = await connect(), f = await o.find(text); say($('y-state'), '');
    if (!f.unspent.length) throw f.other ? tell('This key has {0} LTH in pools that cannot be moved here. Withdraw them in the old demo.', f.other) : tell(f.spent ? 'All the money of this key is already spent or moved.' : 'This key has no money in the version before.');
    found = f.unspent; say($('y-sum'), '{0} LTH, notes: {1}', f.balance, f.unspent.length); $('y-other').hidden = !f.other; if (f.other) say($('y-other'), 'This key has {0} LTH in pools that cannot be moved here. Withdraw them in the old demo.', f.other); $('y-found').hidden = false; $('y-go').hidden = false; $('y-look').hidden = true;
  }
  async function move() {
    const o = await connect(), notes = found; let done = 0; say($('y-state'), 'Making the proof');
    try { const r = await wallet().moveIn(o, notes, { onProof: (i, n) => say($('y-state'), 'Proofs: {0} of {1}', i, n), onMoved: (x) => { done = x; } }); forget(); $('y-key').value = ''; say($('y-state'), 'Done: {0} LTH are in this wallet, private. The old key is empty.', r.moved); link('y-tx', r.txHashes.at(-1)); }
    catch (e) { forget(); if (done) throw tell('{0} LTH moved, then it stopped: {1}', done, why(e)); throw e; }
  }
  /** Everything of the old version's keys in this browser, one key after another. */
  let moving = false;
  async function moveAll(own) {
    if (moving) return; moving = true; const all = (c, ...x) => document.querySelectorAll('.before-' + c).forEach((e) => say(e, ...x)), go = (off) => document.querySelectorAll('.before-go').forEach((e) => { e.disabled = off; }); go(true); all('err', ''); let sum = 0, other = 0;
    try {
      all('state', 'Looking for your money…'); const o = await connect();
      for (const k of before.keys(store)) {
        const f = await o.find(k); if (f.unspent.length) { const had = sum; await own().moveIn(o, f.unspent, { onProof: (i, n) => all('state', 'Proofs: {0} of {1}', i, n), onMoved: (x) => { sum = had + x; } }); sum = had + f.balance; }
        other += f.other; if (!f.other) before.done(store, k);
      }
      all('state', sum ? 'Done: {0} LTH are in this wallet, private. The old key is empty.' : 'The old keys have no money left.', sum); if (other) all('err', 'This key has {0} LTH in pools that cannot be moved here. Withdraw them in the old demo.', other); return true;
    } catch (e) { all('state', ''); const [k, ...a] = e.say || [why(e)]; if (sum) all('err', '{0} LTH moved, then it stopped: {1}', sum, why(e)); else all('err', k, ...a); return sum > 0; } finally { moving = false; go(false); }
  }
  $('add-btn').onclick = () => { link('i-tx', null); plan(); open('add', ['i-state', 'i-err']); }; $('out-btn').onclick = () => { link('u-tx', null); open('out', ['u-state', 'u-err']); }; $('old-btn').onclick = () => { forget(); link('y-tx', null); open('old', ['y-state', 'y-err']); };
  $('i-amount').oninput = plan; $('y-key').oninput = () => { if (found) forget(); }; $('i-go').onclick = task('i-go', 'i-state', 'i-err', why, deposit); $('u-go').onclick = task('u-go', 'u-state', 'u-err', why, withdraw); $('y-look').onclick = task('y-look', 'y-state', 'y-err', why, look); $('y-go').onclick = task('y-go', 'y-state', 'y-err', why, move);
  return { moveAll };
}
module.exports = { init };
