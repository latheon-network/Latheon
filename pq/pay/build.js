'use strict';
// Builds public/ of the V9 pages. Needs pay/node_modules (esbuild, snarkjs, ethers, qrcode-generator, jsqr), the prover's wasm and circuits/build.
// Today's pages in pay/ are not touched; their languages, camera and style are used as they are. config.json is written by whoever serves it.
const fs = require('fs'), path = require('path'), crypto = require('crypto'), ROOT = path.resolve(__dirname, '..', '..'), PAY = path.join(ROOT, 'pay'), OUT = path.join(__dirname, 'public');
const modules = [process.env.PAY_MODULES || path.join(PAY, 'node_modules')], esbuild = require(path.join(modules[0], 'esbuild')), src = (f) => path.join(__dirname, 'src', f);
const empty = { name: 'empty', setup(b) { b.onResolve({ filter: /^(fs|path|crypto|os|readline)$/ }, (a) => ({ path: a.path, namespace: 'empty' })); b.onLoad({ filter: /.*/, namespace: 'empty' }, () => ({ contents: 'module.exports = { resolve: () => "" , join: () => "" };' })); } };
// The old camera and language files ask for ./page and ./proof: they get the V9 page and nothing of the old proofs.
const ours = { name: 'ours', setup(b) { b.onResolve({ filter: /^\.\/(page|proof)$/ }, (a) => (a.importer.startsWith(path.join(PAY, 'src')) ? (a.path === './page' ? { path: src('page.js') } : { path: 'proof', namespace: 'none' }) : undefined)); b.onLoad({ filter: /.*/, namespace: 'none' }, () => ({ contents: 'module.exports = { codeFrom: () => null };' })); } };
async function build() {
  fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(path.join(OUT, 'circuits'), { recursive: true });
  for (const f of ['index.html', 'shop.html']) fs.copyFileSync(src(f), path.join(OUT, f)); fs.copyFileSync(path.join(PAY, 'src', 'style.css'), path.join(OUT, 'style.css'));
  for (const f of ['withdraw_v7.wasm', 'withdraw_v7_final.zkey']) fs.copyFileSync(path.join(ROOT, 'circuits', 'build', 'withdraw_v7', f), path.join(OUT, 'circuits', f));
  const wasm = fs.readFileSync(process.env.PQ_WASM || path.join(ROOT, 'pq', 'latheon-pq', 'target', 'wasm32-unknown-unknown', 'release', 'latheon_pq.wasm')); fs.writeFileSync(path.join(OUT, 'latheon_pq.wasm'), wasm);
  await esbuild.build({ entryPoints: ['buyer.js', 'shop.js', 'stark.js'].map(src), bundle: true, minify: true, format: 'iife', platform: 'browser', target: 'es2022', outdir: OUT, nodePaths: modules, plugins: [ours, empty], define: { 'process.browser': 'true', 'process.env.NODE_ENV': '"production"', global: 'globalThis', __dirname: '""' }, legalComments: 'eof', logLevel: 'warning' });
  return { wasmSha256: crypto.createHash('sha256').update(wasm).digest('hex'), out: OUT };
}
module.exports = { build };
if (require.main === module) build().then((r) => console.log('Built pq/pay/public, prover ' + r.wasmSha256.slice(0, 12))).catch((e) => { console.error(e); process.exit(1); });
