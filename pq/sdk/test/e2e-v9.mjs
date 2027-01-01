// V9 as a whole on a LOCAL Nitro dev chain (nitro-node v3.13.0 --dev): the deposit router, the wallet, shop, relayer, receipts, refunds, joining
// and the sales report, with real contracts and real proofs, and the gas of every transaction.
//
//   1. the router over nine pools: gas of the first deposits, of 49,999 in 24 notes, and that 24 notes into nine empty pools do not fit;
//   2. a deposit of 161 and three payments with receipts, the last one of several notes; a refund; joining small notes;
//   3. the report, checked as an accountant would; one payment proven to one checker; restoring from the key alone;
//   4. after 18 hours the relayer takes its money back.
// Local measurement only: nothing here touches the test chain, its server or a live contract.
//
// The --dev chain funds one account with about 1,000 coins, so part 1 uses pools of a millionth of a coin per unit and the wallet pools of
// 100, 50, 10, 5 and 1 coins. Time: with WARP=1 the script sets the machine's clock forward (`date -s`, needs root) for one block. Throw-away
// machine only.
//
//   NODE_PATH=test/native-v8/node_modules WARP=1 node pq/sdk/test/e2e-v9.mjs [results.jsonl]
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import path from 'node:path';
import os from 'node:os';
import * as pq from '../src/index.js';
import { createHost } from '../src/host.js';
import { HybridPools, HybridWallet, PayRelayer, checkProof, memoryStore, newKey, readPaper } from '../src/wallet.js';
import { checkReport } from '../src/report.js';
import { createPayRelayer, fileStore, handler } from '../../relayer/pay.mjs';
const require = createRequire(import.meta.url), { ethers } = require('ethers'), solc = require('solc'), ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..'), proving = require(path.join(ROOT, 'sdk', 'src', 'prove.js'));
if (process.env.WARP !== '1') throw new Error('This run needs WARP=1 (the 18-hour windows).');
const OUT = process.argv[2], rpc = pq.httpProvider(process.env.RPC || 'http://127.0.0.1:8547'), BUILD = path.join(ROOT, 'pq', 'pool', 'build'), COIN = 10n ** 18n, UNIT = 10n ** 12n, W = 18 * 3600, LIMIT = 32_000_000;
const prover = await pq.loadProver(readFileSync(path.join(ROOT, 'pq', 'latheon-pq', 'target', 'wasm32-unknown-unknown', 'release', 'latheon_pq.wasm'))), keccak = prover.keccak.bind(prover), dev = pq.devKeySigner('0xb6b15c8cb491557369f3c7d2c287b053eb229daa9c22138887752191c9520659', rpc, keccak), CHAIN = BigInt(await rpc.request({ method: 'eth_chainId', params: [] }));
const rows = []; let failed = 0; const put = (r) => { rows.push(r); console.log(JSON.stringify(r)); }, check = (name, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail !== '' ? '  ' + detail : ''}`); rows.push({ check: name, ok: !!ok, ...(detail !== '' ? { detail: String(detail) } : {}) }); if (!ok) failed++; };
const why = async (p) => { try { await p; return 'accepted'; } catch (e) { return e.reason ?? e.message; } }, abi = ethers.AbiCoder.defaultAbiCoder(), sel = (s) => ethers.id(s).slice(0, 10), call = (s, types = [], vals = []) => sel(s) + abi.encode(types, vals).slice(2);
const gasOf = async (hash, step, extra = {}) => { const r = await pq.waitForReceipt(rpc, hash), t = await rpc.request({ method: 'eth_getTransactionByHash', params: [hash] }), used = Number(r.gasUsed), l1 = Number(r.gasUsedForL1 ?? 0); if (step) put({ step, gasUsed: used, gasUsedForL1: l1, l2: used - l1, calldataBytes: (t.input.length - 2) / 2, status: r.status, ...extra }); return { ...r, l2: used - l1 }; };
const send = async (signer, tx, step, extra) => { const r = await gasOf(await signer.sendTransaction(tx), step, extra); if (r.status !== '0x1') throw new Error((step ?? 'transaction') + ' failed'); return r; };

// ---------------------------------------------------------------- contracts
function push(v) { let h = BigInt(v).toString(16); if (h.length % 2) h = '0' + h; return (0x5f + h.length / 2).toString(16) + h; }
async function stylus(name, slots, label) {
  const code = 'eff00000' + readFileSync(path.join(BUILD, name + '.wasm.br')).toString('hex'), n = code.length / 2, pre = Object.entries(slots).map(([k, v]) => push(v) + push(k) + '55').join(''), off = pre.length / 2 + 14;
  const r = await send(dev, { data: '0x' + pre + '62' + n.toString(16).padStart(6, '0') + '80' + '61' + off.toString(16).padStart(4, '0') + '6000396000f3' + code }, 'deploy ' + label, { codeBytes: n });
  try { await send(dev, { to: '0x' + '71'.padStart(40, '0'), data: call('activateProgram(address)', ['address'], [r.contractAddress]), value: COIN }); } catch (e) { if (!/ProgramUpToDate|0xcc944bf2/.test(e.message + (e.data ?? ''))) throw e; } return r.contractAddress.toLowerCase();
}
async function solidity(file, name) {
  const out = JSON.parse(solc.compile(JSON.stringify({ language: 'Solidity', sources: { [file]: { content: readFileSync(path.join(ROOT, 'contracts', file), 'utf8') } }, settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', outputSelection: { '*': { '*': ['evm.bytecode.object'] } } } }))); if ((out.errors || []).some((e) => e.severity === 'error')) throw new Error(file + ' does not compile');
  return (await send(dev, { data: '0x' + out.contracts[file][name].evm.bytecode.object })).contractAddress;
}
const me = BigInt(dev.address), verifier = await stylus('verifier', {}, 'post-quantum verifier'), groth = await solidity('WithdrawVerifierV7.sol', 'WithdrawVerifierV7'), poseidon = await solidity('PoseidonT3.sol', 'PoseidonT3');
const registry = await stylus('hybrid-registry', { 0: BigInt(verifier), 1: BigInt(groth), 2: pq.fast.MODE.BOTH, 3: me, 4: 7 * 24 * 3600, 36: COIN, 37: 2n * COIN, 38: (8n * COIN) / 10n }, 'hybrid registry');
const poolOf = (size, label) => stylus('hybrid', { 0: size, 1: BigInt(registry), 2: me, 3: CHAIN, 10: BigInt(poseidon), 96: W, 97: W }, label), over = (pools) => ({ 0: pools.length, ...Object.fromEntries(pools.map((p, i) => [i + 1, BigInt(p)])) });

// ---------------------------------------------------------------- 1. the router over nine pools
console.log('\n1. the deposit router over nine pools');
{
  const NINE = [10000n, 5000n, 1000n, 500n, 100n, 50n, 10n, 5n, 1n], pools = []; for (const d of NINE) pools.push(await poolOf(d * UNIT, 'pool of ' + d)); const router = await stylus('hybrid-router', over(pools), 'deposit router');
  const deposit = (amount) => { const n = pq.pay.split(amount, NINE).length, classic = Array.from({ length: n }, () => BigInt(ethers.hexlify(ethers.randomBytes(31))) + 1n), q = Array.from({ length: n }, () => pq.randomDigest()), value = BigInt(amount) * UNIT; return { n, tx: { to: router, value, data: call('deposit(uint256,uint256[],uint32[9][])', ['uint256', 'uint256[]', 'uint32[9][]'], [value, classic, q]) } }; };
  const gas = async (tx) => { try { return Number(await rpc.request({ method: 'eth_estimateGas', params: [{ from: dev.address, to: tx.to, data: tx.data, value: ethers.toQuantity(tx.value) }] })); } catch (e) { return e.reason ?? e.message; } };
  put({ probe: '49,999 (24 notes) into nine empty pools, estimate', answer: await gas(deposit(49999).tx) });
  let d = deposit(16666); let r = await send(dev, d.tx, 'first deposit: 16,666, one note into each of the nine empty pools', { notes: d.n }); check('one note into each of nine empty pools fits', d.n === 9 && r.l2 < LIMIT, r.l2);
  d = deposit(49999); r = await send(dev, d.tx, 'deposit of 49,999, 24 notes, all pools hold notes', { notes: d.n }); check('49,999 in 24 notes fits', d.n === 24 && r.l2 < LIMIT, r.l2);
  d = deposit(1); await send(dev, d.tx, 'deposit of 1, one note', { notes: 1 }); d = deposit(787); await send(dev, d.tx, 'deposit of 787, ten notes', { notes: d.n }); check('more than 24 notes are refused', /Too many notes/.test(String(await gas(deposit(59999).tx))));
}

// ---------------------------------------------------------------- 2. wallet and shop
console.log('\n2. wallet, shop, relayer');
const SIZES = [100, 50, 10, 5, 1], pools = []; for (const s of SIZES) pools.push(await poolOf(BigInt(s) * COIN, 'wallet pool of ' + s)); const contract = await stylus('hybrid-pay', over(pools), 'payment contract'), router = await stylus('hybrid-router', over(pools), 'deposit router of the wallet');
const relayerS = pq.devKeySigner(ethers.hexlify(ethers.randomBytes(32)), rpc, keccak), FUND = [200n, 100n, 60n, 30n, 30n]; await send(dev, { to: relayerS.address, value: 545n * COIN });
for (const [i, p] of pools.entries()) { await send(relayerS, { to: p, data: call('registerRelayer(string)', ['string'], ['https://relayer.local/']) }); await send(relayerS, { to: p, data: call('stake()'), value: (i < 3 ? 12n : 40n) * COIN }); await send(relayerS, { to: p, data: call('fund()'), value: FUND[i] * COIN }); await send(relayerS, { to: p, data: call('setOperator(address,bool)', ['address', 'bool'], [contract, true]) }); }
const dir = mkdtempSync(path.join(os.tmpdir(), 'v9-')), makeRelayer = () => createPayRelayer({ rpc, prover, contract, pools, signer: relayerS, store: fileStore(dir), log: (m) => console.log('  relayer: ' + m) }); let relayer = await makeRelayer();
const server = createServer((q, a) => handler(relayer)(q, a)); await new Promise((ok) => server.listen(0, '127.0.0.1', ok)); const url = 'http://127.0.0.1:' + server.address().port;
const host = createHost({ circuit: await proving.loadCircuit('withdraw_v7'), ethers }), connect = () => HybridPools.connect({ rpc, prover, host, contract, addresses: pools, router }), wallet = async (key = newKey()) => new HybridWallet({ pools: await connect(), relayer: new PayRelayer(url), key, store: memoryStore() });
const buyer = await wallet(), shop = await wallet(), vault = async () => (await relayer.status()).pools.map((p) => BigInt(p.vault) / COIN);
await send(dev, await buyer.depositTx(161), 'the buyer deposits 161 (100 + 50 + 10 + 1)'); await buyer.scan(); check('the wallet finds 161 in four notes', buyer.state.balance === 161 && buyer.state.unspent.length === 4);
async function pay(price, items, step) {
  const o = await shop.newOrder(price, { shop: 'Café', items }), t0 = performance.now(), order = await buyer.loadOrder({ code: o.code, price }); await buyer.scan(); const p = await buyer.prepare({ outputs: order.outputs, price }), proofMs = Math.round(performance.now() - t0), t1 = performance.now(); p.order = o.hash; const r = await buyer.send(p), ms = Math.round(performance.now() - t1); buyer.keepReceipt(order);
  await gasOf(r.txHash, step, { price, notesIn: p.spent.length, outputs: p.outputs.length, proofMs, ms }); check(`${price} paid, the shop sees it`, r.state === 'paid' && await shop.isPaid(o)); return { o, r };
}
const one = await pay(37, [['Coffee', 2, 10], ['Cake', 1, 17]], 'pay 37 from one note of 50'), two = await pay(100, [['Grinder', 1, 100]], 'pay 100 exactly, no change'); const many = await pay(23, [], 'pay 23 from several notes');
check('the same order from another wallet is refused', /already paid/.test(await why((async () => { const w = await wallet(); await send(dev, await w.depositTx(50)); await w.scan(); await w.pay({ code: one.o.code, price: 37 }); })())));
{ await shop.scan(); const q = await shop.readRefund(await buyer.askRefund(one.r.reference, 17)), t = performance.now(), r = await shop.refund(q, one.o); await gasOf(r.txHash, 'refund of 17', { ms: Math.round(performance.now() - t) }); await buyer.scan(); check('17 came back, private', buyer.state.balance === 161 - 160 + 17, buyer.state.balance); }
{ await shop.scan(); const before = shop.state.unspent.length, t = performance.now(), rounds = []; for (let n; (n = await shop.join());) rounds.push(n); put({ step: 'the shop joins its notes', notesBefore: before, notesAfter: shop.state.unspent.length, payments: rounds, ms: Math.round(performance.now() - t) }); check('the shop has 143 in the fewest notes', shop.state.balance === 143 && shop.state.unspent.length === pq.pay.split(143, SIZES).length, shop.state.unspent.length); }

// ---------------------------------------------------------------- 3. report, proof, restoring
console.log('\n3. the report, one proof, the key alone');
{ const t = performance.now(), made = await shop.closeDay({ name: 'Café', taxRate: '20' }), acc = await connect(), bad = await checkReport(acc, made.signed); check('the accountant finds no problems in the report', !bad.length, JSON.stringify(bad)); check('revenue 160, returned 17', made.report.totals.revenue === 160 && made.report.totals.refunded === 17); put({ step: 'report made and checked', ms: Math.round(performance.now() - t), bytes: made.signed.report.length });
  const x = await checkProof(acc, await readPaper(prover, buyer.relayer, await buyer.provePaid(one.r.reference, 'code')), 'code'); check('"I paid", with the receipt', x.price === 37 && x.receipt.items.length === 2 && x.txHash === one.r.txHash); }
for (const [name, w] of [['buyer', buyer], ['shop', shop]]) { const r = await wallet(w.key); await r.scan(); check(`the ${name}'s key alone finds the same money`, r.state.balance === w.state.balance, r.state.balance); }

// ---------------------------------------------------------------- 4. after the window
console.log('\n4. settlement');
{ const before = await vault(), target = Number((await rpc.request({ method: 'eth_getBlockByNumber', params: ['latest', false] })).timestamp) + W + 65, wall = Date.now() / 1000, t0 = performance.now(); execFileSync('date', ['-s', '@' + target], { stdio: 'ignore' }); try { await send(dev, { to: dev.address, value: 1n }); } finally { execFileSync('date', ['-s', '@' + Math.round(wall + (performance.now() - t0) / 1000)], { stdio: 'ignore' }); }
  relayer = await makeRelayer(); const done = await relayer.tick(), after = await vault(); check('the relayer has its money back', done.length > 0 && done.every((x) => x === 'finalize') && after.join() === FUND.join(), JSON.stringify({ before: before.map(String), after: after.map(String), sent: done.length })); await buyer.scan(); check('the balances stay', buyer.state.balance === 18, buyer.state.balance); }
if (OUT) writeFileSync(OUT, rows.map((r) => JSON.stringify(r)).join('\n') + '\n'); console.log(`${rows.filter((r) => 'check' in r).length - failed} checks passed, ${failed} failed`); server.close(); process.exit(failed ? 1 : 0);
