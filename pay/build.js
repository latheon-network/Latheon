'use strict';
// Builds public/ : the two pages, their scripts, config.json and the circuit files (from circuits/build of this repository).
const fs = require('fs'), path = require('path'), esbuild = require('esbuild');
const ROOT = path.resolve(__dirname, '..'), OUT = path.join(__dirname, 'public');
const c = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')), d = JSON.parse(fs.readFileSync(path.join(ROOT, 'sdk', 'deployments.json'), 'utf8'));
fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(path.join(OUT, 'circuits'), { recursive: true });
const net = d.networks[c.networkId], mine = (l) => l.filter((x) => x.network === c.networkId && /^v8(-native)?$/.test(x.version));
fs.writeFileSync(path.join(OUT, 'config.json'), JSON.stringify({ ...c, deployments: { networks: { [c.networkId]: net }, pools: mine(d.pools), routers: mine(d.routers) } }));
for (const f of ['index.html', 'shop.html', 'style.css']) fs.copyFileSync(path.join(__dirname, 'src', f), path.join(OUT, f));
for (const f of ['withdraw_v6.wasm', 'withdraw_v6_final.zkey']) fs.copyFileSync(path.join(ROOT, 'circuits', 'build', 'withdraw_v6', f), path.join(OUT, 'circuits', f));
// The SDK's prove.js can also read files in Node; in the browser those parts are never called.
const empty = { name: 'empty', setup(b) { b.onResolve({ filter: /^(fs|path|crypto|os|readline)$/ }, (a) => ({ path: a.path, namespace: 'empty' })); b.onLoad({ filter: /.*/, namespace: 'empty' }, () => ({ contents: 'module.exports = { resolve: () => "" , join: () => "" };' })); } };
esbuild.build({ entryPoints: ['src/buyer.js', 'src/shop.js'].map((f) => path.join(__dirname, f)), bundle: true, minify: true, format: 'iife', platform: 'browser', target: 'es2020', outdir: OUT, nodePaths: [path.join(__dirname, 'node_modules')], plugins: [empty], define: { 'process.browser': 'true', 'process.env.NODE_ENV': '"production"', global: 'globalThis', __dirname: '""' }, legalComments: 'eof', logLevel: 'warning' })
  .then(() => console.log('Built pay/public. Payment contract: ' + (c.payRouter || 'NOT SET in config.json'))).catch(() => process.exit(1));
