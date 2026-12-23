// Relayer for the post-quantum pools (stage 3). It sends a user's proven withdrawal from its own address and pays
// the gas, so the user needs no coin and their wallet does not appear. It cannot change the recipient, the
// fee or anything else: they are bound into the proof (extDataHash), and it only relays proofs that name it as
// the relayer. Node 22, no dependencies. Not reviewed, not audited, local dev chain only so far.
//
//   RELAYER_KEY=0x... node pq/relayer/server.mjs CONFIG.json
//
// CONFIG: { "rpc": "...", "port": 8611, "wasm": "path/to/latheon_pq.wasm",
//           "pools": [{ "address": "0x...", "minFee": "0", "deployBlock": 0 }],
//           "perIpPerDay": 50, "maxGas": "1000000000", "cors": "*" }
// The key comes from the environment, never from the config file. The relayer logs no IP address and no
// recipient; it keeps a salted hash of the IP in memory for the daily limit.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import * as sdk from '../sdk/src/index.js';

const MAX_BODY = 200 * 1024;
const MAX_PROOF = 80 * 1024;

export async function startRelayer(config, key, { log = console.log } = {}) {
  const prover = await sdk.loadProver(readFileSync(config.wasm));
  const rpc = sdk.httpProvider(config.rpc);
  const signer = sdk.devKeySigner(key, rpc, prover.keccak.bind(prover));
  const chainId = BigInt(await rpc.request({ method: 'eth_chainId', params: [] }));
  const pools = new Map();
  for (const p of config.pools) {
    const pool = await sdk.PqPool.connect({ rpc, prover, address: p.address, deployBlock: p.deployBlock ?? 0 });
    pools.set(pool.address, { pool, minFee: BigInt(p.minFee ?? 0) });
  }
  const maxGas = BigInt(config.maxGas ?? 1_000_000_000);
  const perIp = config.perIpPerDay ?? 50;
  const salt = randomBytes(16);
  const counts = new Map();
  let day = 0;
  const pending = new Set();
  let queue = Promise.resolve();

  function limited(ip) {
    const today = Math.floor(Date.now() / 86400000);
    if (today !== day) {
      day = today;
      counts.clear();
    }
    const k = createHash('sha256').update(salt).update(String(ip)).digest('hex');
    const n = (counts.get(k) ?? 0) + 1;
    counts.set(k, n);
    return n > perIp;
  }

  function info() {
    return {
      chainId: String(chainId),
      address: signer.address,
      maxProofBytes: MAX_PROOF,
      pools: [...pools.values()].map(({ pool, minFee }) => ({ address: pool.address, denomination: String(pool.denomination), minFee: String(minFee) })),
    };
  }

  /** Checks a request and returns the withdrawal; throws with a reason the client may see. */
  async function check(body) {
    const entry = pools.get(String(body.pool).toLowerCase());
    if (!entry) throw new Error('unknown pool');
    const { pool, minFee } = entry;
    for (const k of ['root', 'nullifier']) {
      const d = body[k];
      if (!Array.isArray(d) || d.length !== 9 || !d.every((x) => Number.isInteger(x) && x >= 0 && x < sdk.P)) throw new Error(`bad ${k}`);
    }
    if (typeof body.proof !== 'string' || body.proof.length > 2 + 2 * MAX_PROOF) throw new Error('bad proof');
    const proof = sdk.bytes(body.proof);
    if (new TextDecoder().decode(proof.slice(0, 4)) !== 'LPQ1' || proof[4] !== sdk.STATEMENT.WITHDRAW) throw new Error('not a withdrawal proof');
    const ext = sdk.normalizeExt(body.ext ?? {}, chainId);
    if (ext.relayer.toLowerCase() !== signer.address) throw new Error(`the proof must name this relayer (${signer.address})`);
    if (ext.fee < minFee) throw new Error(`fee below this relayer's minimum (${minFee})`);
    if (ext.fee > pool.denomination) throw new Error('fee exceeds the denomination');
    if (ext.destChainId !== chainId) throw new Error('wrong destination chain');
    const key = `${pool.address}:${body.nullifier.join(',')}`;
    if (pending.has(key)) throw new Error('this withdrawal is already being sent');
    const w = { pool: pool.address, root: body.root, nullifier: body.nullifier, ext, proof };
    w.calldata = pool.withdrawCalldata(w);
    // Anything the chain would refuse is refused here, without spending gas.
    await pool.simulate(w.calldata, signer.address);
    const gas = BigInt(await rpc.request({ method: 'eth_estimateGas', params: [{ from: signer.address, to: pool.address, data: w.calldata }] }));
    if (gas > maxGas) throw new Error('gas above this relayer\'s limit');
    return { w, key, gas: (gas * 12n) / 10n };
  }

  async function send({ w, key, gas }) {
    pending.add(key);
    try {
      // One transaction at a time: nonces never clash, and a withdrawal whose note was spent meanwhile is
      // caught by a second simulation instead of failing on chain.
      const run = queue.then(async () => {
        await pools.get(w.pool).pool.simulate(w.calldata, signer.address);
        const hash = await signer.sendTransaction({ to: w.pool, data: w.calldata, gas });
        const receipt = await sdk.waitForReceipt(rpc, hash);
        return { hash, status: receipt.status === '0x1' ? 'success' : 'failed', gasUsed: BigInt(receipt.gasUsed).toString() };
      });
      queue = run.catch(() => {});
      return await run;
    } finally {
      pending.delete(key);
    }
  }

  const server = createServer(async (req, res) => {
    const reply = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': config.cors ?? '*', 'access-control-allow-headers': 'content-type' });
      res.end(JSON.stringify(obj));
    };
    try {
      if (req.method === 'OPTIONS') return reply(204, {});
      if (req.method === 'GET' && req.url === '/info') return reply(200, info());
      if (req.method !== 'POST' || req.url !== '/withdraw') return reply(404, { error: 'not found' });
      if (limited(req.socket.remoteAddress)) return reply(429, { error: 'daily limit reached' });
      let size = 0;
      const chunks = [];
      for await (const c of req) {
        size += c.length;
        if (size > MAX_BODY) return reply(413, { error: 'request too large' });
        chunks.push(c);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reply(400, { error: 'bad JSON' }); }
      let job;
      try { job = await check(body); } catch (e) { return reply(400, { error: e.message }); }
      const out = await send(job);
      log(JSON.stringify({ at: new Date().toISOString(), pool: job.w.pool, tx: out.hash, status: out.status }));
      return reply(out.status === 'success' ? 200 : 502, out.status === 'success' ? out : { error: 'transaction failed', ...out });
    } catch (e) {
      log(JSON.stringify({ at: new Date().toISOString(), error: e.message }));
      return reply(500, { error: 'relayer error' });
    }
  });
  await new Promise((ok) => server.listen(config.port ?? 8611, config.host ?? '127.0.0.1', ok));
  return { server, address: signer.address, info, close: () => new Promise((ok) => server.close(ok)) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const key = process.env.RELAYER_KEY;
  if (!key) throw new Error('set RELAYER_KEY');
  const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  const r = await startRelayer(config, key);
  console.log(`relayer ${r.address} on port ${config.port ?? 8611}, pools ${r.info().pools.map((p) => p.address).join(', ')}`);
}
