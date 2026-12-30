'use strict';
// Shared by the buyer page and the shop page (refunds): the circuit files, and sending a payment.
const { CIRCUITS } = require('../../sdk/src/constants'), { orderRefOf } = require('./order');
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
async function file(name, sha) {
  const r = await fetch('circuits/' + name); if (!r.ok) throw new Error('A file of this page did not load. Refresh the page.');
  const b = await r.arrayBuffer(); if (hex(await crypto.subtle.digest('SHA-256', b)) !== sha) throw new Error('A file of this page did not load. Refresh the page.'); return new Uint8Array(b);
}
const artifacts = {}, loadArtifacts = (name) => (artifacts[name] = artifacts[name] || Promise.all([file(name + '.wasm', CIRCUITS[name].wasmSha256), file(name + '_final.zkey', CIRCUITS[name].zkeySha256)]).then(([wasm, zkey]) => ({ wasm, zkey })).catch((e) => { delete artifacts[name]; throw e; }));
/** The relayer next to the chain sends the payment and answers when it is in a block; the site's own sender is the spare way.
 *  Trying both is safe: the contract takes one payment per order, and both senders refuse an order paid through another contract. */
async function sendPayment(env, body, o) {
  const post = async (url, ms) => { const stop = new AbortController(), timer = setTimeout(() => stop.abort(), ms); try { const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: stop.signal }); return { status: r.status, j: await r.json().catch(() => ({})) }; } finally { clearTimeout(timer); } };
  const relayer = env.router.net.relayer, a = relayer ? await post(relayer + '/pay', 20000).catch(() => null) : null;
  if (a && a.j.txHash) return a.j; if (a && (a.status === 422 || a.status === 409)) throw new Error(a.j.error);
  const b = await post('api/pay', 60000).catch(() => null); if (b && b.j.txHash) return b.j;
  // An answer can be lost after the payment went through: the chain knows.
  const now = await env.provider.getBlockNumber(), [seen] = await env.provider.getLogs({ address: body.to, topics: [null, orderRefOf(o)], fromBlock: Math.max(0, now - 1000), toBlock: now }).catch(() => []);
  if (seen) return { txHash: seen.transactionHash, block: seen.blockNumber }; throw new Error((b && b.j.error) || 'The sender did not answer');
}
// Blocks appear on this chain only with a transaction, so waiting for "the next block" can miss ours: ask for the receipt itself.
async function minedReceipt(provider, hash) {
  for (const end = Date.now() + 60000; ;) { const rc = await provider.getTransactionReceipt(hash).catch(() => null); if (rc) return rc; if (Date.now() > end) throw new Error('The network did not answer in time'); await new Promise((r) => setTimeout(r, 400)); }
}
module.exports = { file, loadArtifacts, sendPayment, minedReceipt };
