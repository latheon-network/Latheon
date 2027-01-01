// V9 as the test chain would have it, on the stand-in chain (stylus-chain.mjs): registry, nine hybrid pools, the deposit router, the payment
// contract and a running relayer with stake and vault. Used by the wallet's test and by the pages' tests.
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import * as sdk from '../src/index.js';
import { createHost } from '../src/host.js';
import { createPayRelayer, fileStore, handler } from '../../relayer/pay.mjs';
import { DEV_KEY, StylusChain } from './stylus-chain.mjs';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..'), require = createRequire(path.join(ROOT, 'test', 'native-v8', 'x.js'));
const { ethers } = require('ethers'), proving = require(path.join(ROOT, 'sdk', 'src', 'prove.js'));
export const SIZES = [10000n, 5000n, 1000n, 500n, 100n, 50n, 10n, 5n, 1n], COIN = 10n ** 18n, WINDOW = 18 * 3600;
export const WASM = path.join(ROOT, 'pq', 'latheon-pq', 'target', 'wasm32-unknown-unknown', 'release', 'latheon_pq.wasm');

/** `vault`: how many notes of each size the relayer can front. */
export async function startV9({ sizes = SIZES, vault = 30n, relayerOptions = {}, log = () => {} } = {}) {
  const circuit = await proving.loadCircuit('withdraw_v7'), chain = await StylusChain.create({ vkey: await proving.verificationKeyOf(circuit) }), prover = await sdk.loadProver(readFileSync(WASM));
  const at = (n) => '0x' + (0x9000 + n).toString(16).padStart(40, '0'), dev = sdk.devKeySigner(DEV_KEY, chain, prover.keccak.bind(prover)), me = BigInt(dev.address);
  const verifier = chain.deploy(at(1), 'verifier'), groth = chain.deploy(at(2), chain.groth16()), poseidon = chain.deploy(at(3), chain.poseidon());
  const registry = chain.deploy(at(4), 'hybrid-registry', { 0: BigInt(verifier), 1: BigInt(groth), 2: sdk.fast.MODE.BOTH, 3: me, 4: 7 * 24 * 3600, 36: COIN, 37: 2n * COIN, 38: (8n * COIN) / 10n });
  const pools = sizes.map((d, i) => chain.deploy(at(16 + i), 'hybrid', { 0: d * COIN, 1: BigInt(registry), 2: me, 3: chain.chainId, 10: BigInt(poseidon), 96: WINDOW, 97: WINDOW }));
  const contract = chain.deploy(at(5), 'hybrid-pay', { 0: pools.length, ...Object.fromEntries(pools.map((p, i) => [i + 1, BigInt(p)])) });
  const router = chain.deploy(at(6), 'hybrid-router', { 0: pools.length, ...Object.fromEntries(pools.map((p, i) => [i + 1, BigInt(p)])) });
  const send = async (signer, tx) => { const r = await chain.request({ method: 'eth_getTransactionReceipt', params: [await signer.sendTransaction(tx)] }); if (r.status !== '0x1') throw new Error('a transaction of the setup failed'); return r; };
  const relayerKey = ethers.hexlify(ethers.randomBytes(32)), relayerSigner = sdk.devKeySigner(relayerKey, chain, prover.keccak.bind(prover)), call = (s, ...a) => new ethers.Interface(['function ' + s]).encodeFunctionData(s.split('(')[0], a);
  chain.balances.set(relayerSigner.address, 10_000_000n * COIN);
  for (const [i, p] of pools.entries()) {
    await send(relayerSigner, { to: p, data: call('registerRelayer(string)', 'https://relayer.local/') });
    await send(relayerSigner, { to: p, data: call('stake()'), value: 2000n * COIN }); await send(relayerSigner, { to: p, data: call('fund()'), value: vault * sizes[i] * COIN }); await send(relayerSigner, { to: p, data: call('setOperator(address,bool)', contract, true) });
  }
  let env; const dir = mkdtempSync(path.join(os.tmpdir(), 'v9-relayer-')), makeRelayer = () => createPayRelayer({ rpc: chain, prover, contract, pools, signer: relayerSigner, store: fileStore(dir), pollMs: 5, log, mover: env?.mover ?? null, ...relayerOptions });
  env = { chain, prover, host: createHost({ circuit, ethers }), contract, router, pools, sizes, dev, send, relayer: await makeRelayer(), ethers };
  const server = createServer((q, a) => handler(env.relayer, { log: (m) => console.log('relayer', m) })(q, a)); await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  return Object.assign(env, { url: `http://127.0.0.1:${server.address().port}`, restart: async () => { env.relayer = await makeRelayer(); }, close: () => server.close() });
}
