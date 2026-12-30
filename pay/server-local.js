'use strict';
// Serves pay/public and the sender on this computer: SENDER_KEY=0x... node server-local.js  (http://127.0.0.1:8090)
const http = require('http'), fs = require('fs'), path = require('path');
const { makeSender } = require('./src/sender'), { routersOf } = require('./src/order');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm' };
/** Response headers of netlify.toml, so the local pages run under the same Content-Security-Policy. */
const HEADERS = Object.fromEntries([...fs.readFileSync(path.join(__dirname, 'netlify.toml'), 'utf8').split('/circuits/')[0].matchAll(/^\s+([A-Z][\w-]+) = "(.*)"$/gm)].map((m) => [m[1], m[2]]));
function serve({ port, sender, config, extraConnect }) {
  const headers = { ...HEADERS }; if (extraConnect) headers['Content-Security-Policy'] = headers['Content-Security-Policy'].replace("connect-src 'self'", "connect-src 'self' " + extraConnect);
  const PUB = path.join(__dirname, 'public');
  return new Promise((done) => { const s = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x'), json = ([c, b]) => { res.writeHead(c, { ...headers, 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    if (url.pathname === '/api/pay') {
      if (req.method === 'GET') return json(await sender.status().catch(() => [500, { error: 'No network' }]));
      let t = ''; req.on('data', (d) => { if (t.length < 1e5) t += d; }); req.on('end', async () => { let b = null; try { b = JSON.parse(t); } catch {} json(await sender.handle(b)); }); return;
    }
    if (url.pathname === '/config.json' && config) return json([200, config]);
    const f = path.normalize(path.join(PUB, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)));
    if (!f.startsWith(PUB + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { ...headers, 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(res);
  }).listen(port, '127.0.0.1', () => done(s)); });
}
module.exports = { serve };
if (require.main === module) {
  const c = require('./config.json'), net = require('../sdk/deployments.json').networks[c.networkId];
  if (!process.env.SENDER_KEY) { console.error('Set SENDER_KEY (a throwaway testnet key)'); process.exit(1); }
  const sender = makeSender({ rpcUrl: net.rpcUrl, chainId: net.chainId, payRouters: routersOf(c), privateKey: process.env.SENDER_KEY });
  serve({ port: 8090, sender }).then(() => console.log('Buyer: http://127.0.0.1:8090/   Shop: http://127.0.0.1:8090/shop.html   Sender: ' + sender.address));
}
