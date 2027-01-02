'use strict';
// The V9 pages as they are published: build.js, then addresses.json with the addresses from sdk/deployments.json (networks.latheon-testnet.v9) and the headers
// for Netlify. Static files only, no functions. Usage: PAY_MODULES=... PQ_WASM=... node site.js   ->  pq/pay/public, ready to upload. --with-v8 puts the version before into v8/
// PQ_WASM: the prover that is on the server too (testnet/v9/vendor/latheon_pq.wasm of l2-eval-ci), so that everybody proves with the same file.
const fs = require('fs'), path = require('path'), { build } = require('./build.js'), net = require('../../sdk/deployments.json').networks['latheon-testnet'], v9 = net.v9, origin = (u) => new URL(u).origin;
const CSP = `default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' data: blob: ${[...new Set([net.rpcUrl, v9.relayer].map(origin))].join(' ')}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
/** The version before, whole, in v8/: the same files with a line on top, and without the test wallets, which the new version gives out. */
function before(out) {
  const PAY = path.resolve(__dirname, '..', '..', 'pay'); require('child_process').execFileSync(process.execPath, ['build.js'], { cwd: PAY, stdio: 'inherit' }); const to = path.join(out, 'v8'); fs.cpSync(path.join(PAY, 'public'), to, { recursive: true });
  for (const f of ['index.html', 'shop.html', 'check.html']) { const p = path.join(to, f), h = fs.readFileSync(p, 'utf8'), n = h.replace('<main>', `<main><p class="small gold"><span>This is the previous version. Money and orders stay here until you move them.</span> <a href="../${f === 'index.html' ? '' : f}">Open the new version</a></p>`).replace(/<div class="card"><p><b>First time here\?<\/b>/, '<div class="card" hidden><p><b>First time here?</b>'); if (n === h) throw new Error(f + ' has changed'); fs.writeFileSync(p, n); }
}
/** `old`: with the version before in v8/, for latheon-pay.netlify.app, where people have its keys. */
async function site({ old = false } = {}) {
  const { out, wasmSha256 } = await build(), cfg = { rpcUrl: net.rpcUrl, relayer: v9.relayer, guest: v9.relayer + '/guest', contract: v9.payRouter, router: v9.router, mover: v9.mover, pools: v9.pools.map((p) => p.address), fromBlock: v9.deployBlock, explorer: net.explorerUrl, wasmSha256, ...(old ? { before: 'v8/' } : {}) }; if (old) before(out);
  fs.writeFileSync(path.join(out, 'addresses.json'), JSON.stringify(cfg, null, 1) + '\n');
  fs.writeFileSync(path.join(out, 'netlify.toml'), '# These files are ready: nothing to build. Without this, and with a file called config.json, Netlify takes the site for a Hugo project.\n[build]\n  publish = "."\n');
  fs.writeFileSync(path.join(out, '_headers'), `/*\n  X-Content-Type-Options: nosniff\n  X-Frame-Options: DENY\n  Referrer-Policy: no-referrer\n  Permissions-Policy: camera=(self)\n  Content-Security-Policy: ${CSP}\n/circuits/*\n  Cache-Control: public, max-age=604800\n/v8/circuits/*\n  Cache-Control: public, max-age=604800\n/addresses.json\n  Cache-Control: no-store\n`);
  return { out, cfg, CSP };
}
module.exports = { site };
if (require.main === module) site({ old: process.argv.includes('--with-v8') }).then((r) => console.log('The site is in ' + r.out + ', prover ' + r.cfg.wasmSha256.slice(0, 12))).catch((e) => { console.error(e); process.exit(1); });
