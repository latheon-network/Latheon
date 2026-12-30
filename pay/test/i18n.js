'use strict';
// Every text a page can show has a Russian, a Chinese and a Vietnamese translation, with the same {0} places. node test/i18n.js
const fs = require('fs'), path = require('path'), Module = require('module'), S = path.join(__dirname, '..', 'src'), read = (f) => fs.readFileSync(path.join(S, f), 'utf8');
const src = read('i18n.js'), D = eval('(' + src.slice(src.indexOf('const D = ') + 10, src.indexOf('\nconst LANGS')).replace(/;\s*$/, '') + ')');
const need = new Map(), add = (s, f) => { s = s.trim(); if (/[A-Za-z]{2}/.test(s)) need.set(s, f); };
for (const f of ['index.html', 'shop.html', 'check.html']) { const h = read(f).replace(/<head>[\s\S]*?<\/head>|<div class="langs"[\s\S]*?<\/div>|<svg[\s\S]*?<\/svg>|<script[\s\S]*?<\/script>/g, (x) => (x.startsWith('<div') ? '<i aria-label="Language"></i>' : '')); for (const m of h.matchAll(/>([^<>]+)</g)) add(m[1], f); for (const m of h.matchAll(/(?:aria-label|placeholder)="([^"]+)"/g)) add(m[1], f); }
for (const f of ['buyer.js', 'shop.js', 'check.js', 'prove-ui.js', 'page.js', 'wallet.js', 'order.js', 'proof.js', 'closing.js', 'send.js', 'refund.js']) { const j = read(f).replace(/\$\{MAX_PRICE\}/g, '100000'); for (const m of j.matchAll(/(?:say\([^\n;]*?|Error\(|onError\(|drawList\([^\n]*?|\? |: |\|\| |\[|t\()(['`])([A-Z{][^'`\n]*? [^'`\n]*|[A-Z][a-z]+…?)\1/g)) add(m[2], f); }
const skip = /^(LTH|latheon-master:…|Latheon|SHA-256|Latheon Pay:.*|Enter|This page|Paid|Withdrawal)$/; let bad = 0;
for (const [s, f] of need) if (!D[s] && !skip.test(s) && !/^\{0\}$/.test(s)) { bad++; console.log('MISSING', f, JSON.stringify(s)); }
for (const [k, v] of Object.entries(D)) { const p = (x) => (x.match(/\{\d\}/g) || []).sort().join(); if (v.length !== 3 || v.some((x) => !x || p(x) !== p(k))) { bad++; console.log('BAD', k); } if (!need.has(k)) console.log('unused?', k); }
console.log(`${Object.keys(D).length} texts, ${need.size} found on the pages, ${bad} problems`); process.exit(bad ? 1 : 0);
