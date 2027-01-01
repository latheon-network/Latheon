// Into V9 from today's pools, and out of V9, on a LOCAL Nitro dev chain (nitro-node v3.13.0 --dev): gas of contracts/LatheonMoveV9.sol with
// 1 to 16 notes, then the wallet's moveIn, withdraw and withdrawTx through the relayer. Real contracts, real proofs of three circuits.
// Local measurement only: nothing here touches the test chain, its server or a live contract. No clock changes are needed.
//
//   NODE_PATH=test/native-v8/node_modules node pq/sdk/test/e2e-move.mjs [results.jsonl]
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import os from 'node:os';
import * as pq from '../src/index.js';
import { createHost } from '../src/host.js';
import { OldNotes, moveCalldata } from '../src/move.js';
import { HybridPools, HybridWallet, PayRelayer, memoryStore, newKey } from '../src/wallet.js';
import { createPayRelayer, fileStore, handler } from '../../relayer/pay.mjs';
import { createRequire } from 'node:module';
import { ethers } from './ethers.mjs';
import { startOld } from './old-local.mjs';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..'), proving = createRequire(import.meta.url)(path.join(ROOT, 'sdk', 'src', 'prove.js')), OUT = process.argv[2], RPC = process.env.RPC || 'http://127.0.0.1:8547', KEY = '0xb6b15c8cb491557369f3c7d2c287b053eb229daa9c22138887752191c9520659';
const COIN = 10n ** 18n, UNIT = 10n ** 12n, W = 18 * 3600, LIMIT = 32_000_000, rpc = pq.httpProvider(RPC), prover = await pq.loadProver(readFileSync(path.join(ROOT, 'pq', 'latheon-pq', 'target', 'wasm32-unknown-unknown', 'release', 'latheon_pq.wasm'))), keccak = prover.keccak.bind(prover), dev = pq.devKeySigner(KEY, rpc, keccak), CHAIN = BigInt(await rpc.request({ method: 'eth_chainId', params: [] }));
const provider = new ethers.JsonRpcProvider(RPC, undefined, { cacheTimeout: -1, staticNetwork: true }), signer = new ethers.Wallet(KEY, provider), rows = []; let failed = 0;
const put = (r) => { rows.push(r); console.log(JSON.stringify(r)); }, check = (name, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail !== '' ? '  ' + detail : ''}`); rows.push({ check: name, ok: !!ok, ...(detail !== '' ? { detail: String(detail) } : {}) }); if (!ok) failed++; }, why = async (p) => { try { await p; return 'accepted'; } catch (e) { return e.reason ?? e.message; } };
const sel = (s) => ethers.id(s).slice(0, 10), call = (s, types = [], vals = []) => sel(s) + ethers.AbiCoder.defaultAbiCoder().encode(types, vals).slice(2), balance = async (a) => BigInt(await rpc.request({ method: 'eth_getBalance', params: [a, 'latest'] }));
const gasOf = async (hash, step, extra = {}) => { const r = await pq.waitForReceipt(rpc, hash), t = await rpc.request({ method: 'eth_getTransactionByHash', params: [hash] }), used = Number(r.gasUsed), l1 = Number(r.gasUsedForL1 ?? 0); if (step) put({ step, gasUsed: used, gasUsedForL1: l1, l2: used - l1, calldataBytes: (t.input.length - 2) / 2, status: r.status, ...extra }); return { ...r, l2: used - l1 }; };
const send = async (s, tx, step, extra) => { const r = await gasOf(await s.sendTransaction(tx), step, extra); if (r.status !== '0x1') throw new Error((step ?? 'transaction') + ' failed'); return r; };

// ---------------------------------------------------------------- V9's programs
function push(v) { let h = BigInt(v).toString(16); if (h.length % 2) h = '0' + h; return (0x5f + h.length / 2).toString(16) + h; }
async function stylus(name, slots) {
  const code = 'eff00000' + readFileSync(path.join(ROOT, 'pq', 'pool', 'build', name + '.wasm.br')).toString('hex'), pre = Object.entries(slots).map(([k, v]) => push(v) + push(k) + '55').join(''), off = pre.length / 2 + 14;
  const r = await send(dev, { data: '0x' + pre + '62' + (code.length / 2).toString(16).padStart(6, '0') + '80' + '61' + off.toString(16).padStart(4, '0') + '6000396000f3' + code });
  try { await send(dev, { to: '0x' + '71'.padStart(40, '0'), data: call('activateProgram(address)', ['address'], [r.contractAddress]), value: COIN }); } catch (e) { if (!/ProgramUpToDate|0xcc944bf2/.test(e.message + (e.data ?? ''))) throw e; } return r.contractAddress.toLowerCase();
}
const { compile } = await import('./old-local.mjs'), built = compile(['WithdrawVerifierV7', 'PoseidonT3']), plain = async (n) => (await send(dev, { data: '0x' + built.of(n).code })).contractAddress, over = (l) => ({ 0: l.length, ...Object.fromEntries(l.map((p, i) => [i + 1, BigInt(p)])) });
const me = BigInt(dev.address), verifier = await stylus('verifier', {}), groth = await plain('WithdrawVerifierV7'), poseidon = await plain('PoseidonT3'), registry = await stylus('hybrid-registry', { 0: BigInt(verifier), 1: BigInt(groth), 2: pq.fast.MODE.BOTH, 3: me, 4: 7 * 24 * 3600, 36: COIN, 37: 2n * COIN, 38: (8n * COIN) / 10n });
const poolOf = (size) => stylus('hybrid', { 0: size, 1: BigInt(registry), 2: me, 3: CHAIN, 10: BigInt(poseidon), 96: W, 97: W });

// ---------------------------------------------------------------- 1. gas of a move, nine new pools, a millionth of a coin per unit
console.log('\n1. gas of the contract that moves notes');
{
  const NINE = [10000n, 5000n, 1000n, 500n, 100n, 50n, 10n, 5n, 1n], pools = []; for (const d of NINE) pools.push(await poolOf(d * UNIT)); const router = await stylus('hybrid-router', over(pools)), o = await startOld({ signer, chainId: CHAIN, router, decimals: 12 }), mover = await o.mover.getAddress(), old = await OldNotes.connect({ rpc, prover, old: o.sdk(provider), routers: o.routers, mover });
  const outs = (notes) => pq.pay.split(notes.reduce((s, n) => s + n.pool.amount, 0), NINE).map(() => ({ classic: BigInt(ethers.hexlify(ethers.randomBytes(31))) + 1n, pq: pq.randomDigest() })), move = async (notes, step) => { const out = outs(notes), t = performance.now(), body = await old.prove(notes, out), proofMs = Math.round(performance.now() - t); return send(dev, { to: mover, data: moveCalldata(prover, body) }, step, { notesIn: notes.length, notesOut: out.length, proofMs }); };
  const filler = await o.deposit(o.v81, 16666); let r = await move((await old.find(filler.masterKey)).unspent, 'move 16,666: nine notes into nine empty pools'); check('the first move into empty pools fits', r.l2 < LIMIT, r.l2);
  const big = await o.deposit(o.v81, 49999), all = (await old.find(big.masterKey)).unspent; r = await move(all.slice(0, 16), 'move 16 notes of V8.1 into 16'); check('16 notes, the most in one move, fit', r.l2 < LIMIT, r.l2); await move(all.slice(16, 17), 'move one note of V8.1');
  const small = await o.deposit(o.v8, 1111); await move((await old.find(small.masterKey)).unspent.slice(0, 4), 'move 4 notes of V8'); check('the contract holds nothing', (await balance(mover)) === 0n);
}

// ---------------------------------------------------------------- 2. the wallet and the relayer
console.log('\n2. wallet and relayer');
const SIZES = [100, 50, 10, 5, 1], pools = []; for (const s of SIZES) pools.push(await poolOf(BigInt(s) * COIN)); const contract = await stylus('hybrid-pay', over(pools)), router = await stylus('hybrid-router', over(pools)), o = await startOld({ signer, chainId: CHAIN, router }), mover = (await o.mover.getAddress()).toLowerCase();
const relayerS = pq.devKeySigner(ethers.hexlify(ethers.randomBytes(32)), rpc, keccak), FUND = [100n, 50n, 40n, 20n, 15n]; await send(dev, { to: relayerS.address, value: 400n * COIN });
for (const [i, p] of pools.entries()) { await send(relayerS, { to: p, data: call('registerRelayer(string)', ['string'], ['https://relayer.local/']) }); await send(relayerS, { to: p, data: call('stake()'), value: 30n * COIN }); await send(relayerS, { to: p, data: call('fund()'), value: FUND[i] * COIN }); await send(relayerS, { to: p, data: call('setOperator(address,bool)', ['address', 'bool'], [contract, true]) }); }
const relayer = await createPayRelayer({ rpc, prover, contract, pools, signer: relayerS, mover, store: fileStore(mkdtempSync(path.join(os.tmpdir(), 'v9-'))), log: (m) => console.log('  relayer: ' + m) }), server = createServer((q, a) => handler(relayer, { log: (m) => console.log('  ' + m) })(q, a)); await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const host = createHost({ circuit: await proving.loadCircuit('withdraw_v7'), ethers }), w = new HybridWallet({ pools: await HybridPools.connect({ rpc, prover, host, contract, addresses: pools, router }), relayer: new PayRelayer('http://127.0.0.1:' + server.address().port), key: newKey(), store: memoryStore() }), old = await OldNotes.connect({ rpc, prover, old: o.sdk(provider), routers: o.routers, mover });
const a = await o.deposit(o.v81, 166), b = await o.deposit(o.v8, 61); let t = performance.now(), r = await w.moveIn(old, (await old.find(a.masterKey)).unspent); await gasOf(r.txHashes[0], 'the relayer moves 166 from V8.1', { ms: Math.round(performance.now() - t) }); check('166 moved, the old key is empty', w.state.balance === 166 && (await old.find(a.masterKey)).balance === 0);
r = await w.moveIn(old, (await old.find(b.masterKey)).unspent); await gasOf(r.txHashes[0], 'the relayer moves 61 from V8'); check('61 from V8 too', w.state.balance === 227); { const again = await o.deposit(o.v81, 1), f = (await old.find(again.masterKey)).unspent; await w.moveIn(old, f); check('the same note again is refused', /spent|already/i.test(await why(w.moveIn(old, f))) && (await w.scan()).balance === 228); }
const fresh = () => ethers.Wallet.createRandom().address; { const to = fresh(); t = performance.now(); r = await w.withdraw(100, to); await gasOf(r.sent[0].txHash, 'withdraw 100, one note, paid by the relayer', { ms: Math.round(performance.now() - t) }); check('100 at a new address', (await balance(to)) === 100n * COIN && w.state.balance === 128); }
{ const to = fresh(); t = performance.now(); r = await w.withdraw(37, to); const ms = Math.round(performance.now() - t); for (const x of r.sent) await gasOf(x.txHash, `withdraw 37: ${x.coins} from one pool`, { ms }); check('37 at a new address, with change made first', (await balance(to)) === 37n * COIN && w.state.balance === 91); }
{ const to = fresh(), n = w.state.unspent.at(-1), tx = await w.withdrawTx(n, to); await send(dev, tx, 'withdraw one note without a relayer'); await w.scan(); check('one note without any relayer', (await balance(to)) === BigInt(n.coins) * COIN && w.state.balance === 91 - n.coins); }
if (OUT) writeFileSync(OUT, rows.map((x) => JSON.stringify(x)).join('\n') + '\n'); console.log(`${rows.filter((x) => 'check' in x).length - failed} checks passed, ${failed} failed`); server.close(); process.exit(failed ? 1 : 0);
