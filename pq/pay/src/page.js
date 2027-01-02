'use strict';
// Shared by the V9 pages: the chain, the relayer, the wallets of this browser. pay/src/i18n.js and prove-ui.js use this file in place
// of their own page.js (see build.js), so the languages and the camera are the same as in today's pages.
const before = require('./before'), { ethers } = require('./ethers'), { CIRCUITS } = require('../../../sdk/src/constants');
const $ = (id) => document.getElementById(id);
const show = (id) => { document.querySelectorAll('main > section').forEach((s) => s.classList.toggle('on', s.id === id)); window.scrollTo(0, 0); };
const short = (a) => a.slice(0, 6) + '…' + a.slice(-4), P = 'latheon-pay9:';
const store = { get(k, d) { try { const v = localStorage.getItem(P + k); return v ? JSON.parse(v) : d; } catch { return d; } }, set(k, v) { try { localStorage.setItem(P + k, JSON.stringify(v)); return true; } catch { return false; } } };
/** The same store under a prefix: the buyer and the shop of one browser keep their numbers apart. */
const part = (name) => ({ get: (k, d) => store.get(name + ':' + k, d), set: (k, v) => store.set(name + ':' + k, v) });
const bad = () => new Error('A file of this page did not load. Refresh the page.');
async function file(name, sha) {
  const r = await fetch(name).catch(() => null); if (!r || !r.ok) throw bad(); const b = new Uint8Array(await r.arrayBuffer());
  if (sha && ethers.sha256(b).slice(2) !== sha) throw bad(); return b;
}
/** The STARKs are made in workers: the page stays alive, and the notes of a payment are proven side by side. */
function starkPool(wasm, size = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1))) { const all = Array.from({ length: size }, () => ({ run: null, busy: 0 })); return async (words) => { const w = all.reduce((a, b) => (b.busy < a.busy ? b : a)); w.run = w.run || starkWorker(wasm); w.busy++; try { return await w.run(words); } finally { w.busy--; } }; }
function starkWorker(wasm) {
  const w = new Worker('stark.js'), waiting = new Map(); let n = 0;
  w.onmessage = (e) => { const [id, r, err] = e.data, p = waiting.get(id); waiting.delete(id); if (err) p[1](new Error(err)); else p[0](r); };
  w.onerror = () => { for (const p of waiting.values()) p[1](bad()); waiting.clear(); };
  w.postMessage({ wasm }); return (words) => new Promise((ok, no) => { waiting.set(++n, [ok, no]); w.postMessage({ id: n, words }); });
}
async function setup() {
  const cfg = await (await fetch('addresses.json', { cache: 'no-store' })).json(); if (before.leave(cfg.before)) await new Promise(() => {}); window.addEventListener('hashchange', () => before.leave(cfg.before));
  const sdk = await import('../../sdk/src/index.js'), W = await import('../../sdk/src/wallet.js'), { createHost } = await import('../../sdk/src/host.js'), report = await import('../../sdk/src/report.js');
  const wasm = await file('latheon_pq.wasm', cfg.wasmSha256), prover = await sdk.loadProver(wasm);
  const circuitOf = (n) => Promise.all([file(`circuits/${n}.wasm`, CIRCUITS[n].wasmSha256), file(`circuits/${n}_final.zkey`, CIRCUITS[n].zkeySha256)]).then(([w, zkey]) => ({ name: n, wasm: w, zkey })), circuit = () => circuitOf('withdraw_v7');
  const rpc = sdk.httpProvider(cfg.rpcUrl), pools = await W.HybridPools.connect({ rpc, prover, host: createHost({ circuit, ethers }), contract: cfg.contract, addresses: cfg.pools, router: cfg.router, fromBlock: cfg.fromBlock }), relayer = new W.PayRelayer(cfg.relayer), stark = starkPool(wasm);
  const wallet = (key, name) => { const w = new W.HybridWallet({ pools, relayer, key, store: part(name) }); w.provePq = async (words) => { const r = await stark(words); return { ...r, public: r.public.map((x) => Array.from(x)) }; }; return w; };
  /** The buyer's or the shop's wallet of this browser; null when there is no key yet. */
  const open = (name) => { const t = store.get(name + '-key'); if (!t) return null; const k = W.keyFromString(prover, t); if (k.chainId !== pools.chainId) throw new Error('This key belongs to another network'); return wallet(k.key, name); };
  const create = (name, text) => { const t = text || W.keyToString(prover, pools.chainId, W.newKey()), k = W.keyFromString(prover, t); if (k.chainId !== pools.chainId) throw new Error('This key belongs to another network'); if (!store.set(name + '-key', t)) throw new Error('This browser does not allow the page to keep the key.'); return open(name); };
  return { rpc, prover, circuitOf, cfg, W, report, bytes: sdk.bytes, pools, relayer, wallet, open, create, explorer: cfg.explorer, planJoins: sdk.planJoins, split: sdk.pay.split };
}
const save = (name, text, type = 'text/plain') => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); };
/** Links: #o=<code>.<price> an order, #refund=<code> a request for money back. */
const orderLink = (o) => new URL('./', location.href).href.replace(/#.*$/, '') + `#o=${o.code}.${o.price}`;
const basketLink = (code, price) => new URL('./', location.href).href.replace(/#.*$/, '') + `#m=${code}.${price}`;
const orderFrom = (text) => { const m = /#([om])=([\w-]{43})\.(\d{1,7})$/.exec(String(text).trim()); return m ? { code: m[2], price: Number(m[3]), ...(m[1] === 'm' ? { many: true } : {}) } : null; };
/** #shop=<code>: a book for a marketplace; #sales=<code>: the sales it made, for the shop. */
const linkCode = (kind, text) => { const m = new RegExp(`(?:#${kind}=|^)([\\w-]{43})$`).exec(String(text).trim()); return m ? m[1] : null; };
const refundFrom = (text) => { const m = /(?:#refund=|^)([\w-]{43})$/.exec(String(text).trim()); return m ? m[1] : null; };
/** Larger things than localStorage should hold: the sales reports. */
const files = { db: () => new Promise((ok, no) => { const q = indexedDB.open(P + 'files', 1); q.onupgradeneeded = () => q.result.createObjectStore('f'); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); }), async do(mode, f) { const db = await this.db(); try { return await new Promise((ok, no) => { const q = f(db.transaction('f', mode).objectStore('f')); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); }); } finally { db.close(); } }, put(k, v) { return this.do('readwrite', (s) => s.put(v, k)); }, get(k) { return this.do('readonly', (s) => s.get(k)); } };
/** The code of a person who checks: #code=<22 characters>. */
const newCode = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const codeFrom = (text) => { const m = /(?:#code=|^)([\w-]{22})$/.exec(String(text).trim()); return m ? m[1] : null; };
const proofFrom = (text) => { const m = /(?:#proof=|^)([\w-]{43})$/.exec(String(text).trim()); return m ? m[1] : null; };
module.exports = { basketLink, linkCode, part, starkPool, files, newCode, codeFrom, proofFrom, $, show, short, store, setup, save, orderLink, orderFrom, refundFrom };
