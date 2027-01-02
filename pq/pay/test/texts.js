'use strict';
// Every text of the V9 pages has a Russian, a Chinese and a Vietnamese translation. Usage: PAY_MODULES=... node pq/pay/test/texts.js
const fs = require('fs'), path = require('path'), read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
globalThis.localStorage = { getItem: () => null, setItem() {} }; const table = (f) => { const s = fs.readFileSync(f, 'utf8'), a = s.indexOf('{\n', s.search(/const D = |Object\.assign\(D/)); return eval('(' + s.slice(a, s.indexOf('\n}', a) + 2) + ')'); };
const mine = table(path.join(__dirname, '..', 'src', 'texts.js')), D = { ...table(path.join(__dirname, '..', '..', '..', 'pay', 'src', 'i18n.js')), ...mine }, need = new Map(), add = (s, f) => { s = s.trim(); if (/[A-Za-z]{2}/.test(s)) need.set(s, f); };
for (const f of ['index.html', 'shop.html', 'check.html', 'market.html']) { const h = read('src/' + f).replace(/<head>[\s\S]*?<\/head>|<div class="langs"[\s\S]*?<\/div>|<svg[\s\S]*?<\/svg>|<script[\s\S]*?<\/script>/g, ''); for (const m of h.matchAll(/>([^<>]+)</g)) add(m[1], f); for (const m of h.matchAll(/(?:aria-label|placeholder)="([^"]+)"/g)) add(m[1], f); }
for (const f of ['buyer.js', 'shop.js', 'page.js', 'check.js', 'paper.js', 'market.js', 'money.js', 'before.js']) for (const m of read('src/' + f).replace(/\$\{MAX_PRICE\}/g, '100000').matchAll(/(?:say\([^\n;]*?|tell\(|Error\(|\? |: |\|\| )(['`])([A-Z{][^'`\n]*? [^'`\n]*)\1/g)) add(m[2], f);
// what the SDK can say to a person
for (const m of ['wallet.js', 'report.js', 'old.js', 'move.js'].map((f) => fs.readFileSync(path.join(__dirname, '..', '..', 'sdk', 'src', f), 'utf8')).join('\n').matchAll(/(?:Error\(|, |\? |: |\[)'([A-Z][^'\n]* [^'\n]*)'[\]),]/g)) add(m[1], 'wallet.js');
const skip = /^(LTH|LTH \(test\)|Latheon Testnet|latheon-master:…|Latheon|lkey1-…|This wallet was opened without a deposit router|The prover returned something else than asked|At most 16 notes in one move)$/; let bad = 0;
for (const [s, f] of need) if (!D[s] && !skip.test(s) && !/^\{0\}$/.test(s)) { bad++; console.log('MISSING', f, JSON.stringify(s)); }
for (const [k, v] of Object.entries(mine)) { const p = (x) => (x.match(/\{\d\}/g) || []).sort().join(); if (v.length !== 3 || v.some((x) => !x || p(x) !== p(k))) { bad++; console.log('BAD', k); } }
console.log(`${need.size} texts on the pages, ${Object.keys(mine).length} of their own, ${bad} problems`); process.exit(bad ? 1 : 0);
