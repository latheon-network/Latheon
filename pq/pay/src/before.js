'use strict';
// The version before (pay/, V8.1) lives on beside this one in the folder addresses.json names (`before`, v8/), at the same address, so it still finds its
// keys and orders in this browser. This file notices them: the wallet offers to move the money here, the shop shows the way to its old orders, and old
// links and QR codes open the page that understands them. Nothing of the old version's memory is changed.
const old = (k, d) => { try { const v = localStorage.getItem('latheon-pay:' + k); return v ? JSON.parse(v) : d; } catch { return d; } };
/** Is this the '#...' of an old order, test key, checker's code, refund or proof? None of them looks like one of ours. */
const isOld = (text) => /#(?:m=0x[0-9a-f]{40}&|key=|code=[0-9a-f]{32}$|refund=[\w-]{188}$|proof=[BSP][\w-]{100,}$)/i.test(String(text));
const pageOf = (path) => (/(shop|check)(?:\.html)?$/.exec(path) ? RegExp.$1 + '.html' : '');
/** Sends the browser to the old page when the link is an old one. True: this page has nothing more to do. */
function leave(before, text = location.href) { if (!before || !isOld(text)) return false; const u = new URL(text, location.href); location.assign(new URL(before + pageOf(u.pathname) + u.hash, new URL('./', location.href))); return true; }
/** Old keys of this browser that were not emptied here yet. */
const keys = (store) => { const l = old('keys', []), done = store.get('before-done', []); return Array.isArray(l) ? l.filter((k) => typeof k === 'string' && !done.includes(k)) : []; };
const done = (store, key) => store.set('before-done', [...new Set([...store.get('before-done', []), key])]);
const hasShop = () => old('shop-count', 0) > 0;
module.exports = { isOld, leave, keys, done, hasShop };
