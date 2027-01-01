// The payment relayer (pay.mjs) against a stand-in chain: a small model of the pools and the payment contract that
// answers the calls the relayer makes. The proofs are placeholders here and the verifiers say what the test wants; real
// proofs and contracts: pq/sdk/test/e2e-pay-relayer.mjs on a local Nitro chain.
// Usage: node pq/relayer/pay-test.mjs [path/to/latheon_pq.wasm]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import * as sdk from '../sdk/src/index.js';
import { bytes, concat, hex, readAddress, readUint, wordAddress, wordUint } from '../sdk/src/abi.js';
import { createPayRelayer, fileStore, handler } from './pay.mjs';
const { fast, pay } = sdk, prover = await sdk.loadProver(readFileSync(process.argv[2] ?? new URL('../latheon-pq/target/wasm32-unknown-unknown/release/latheon_pq.wasm', import.meta.url)));
let passed = 0, failed = 0; const check = (n, ok, x = '') => { if (ok) passed++; else { failed++; console.log('FAIL ' + n + ' ' + x); } };
const S = (s) => hex(prover.keccak(new TextEncoder().encode(s)).slice(0, 4)), T = (s) => hex(prover.keccak(new TextEncoder().encode(s)));
const PAY = '0x' + 'aa'.repeat(20), REG = '0x' + '22'.repeat(20), PQV = '0x' + '33'.repeat(20), CV = '0x' + '44'.repeat(20), ME = '0x' + '77'.repeat(20), CHAIN = 412346n, COIN = 10n ** 18n, DEN = [100n, 50n, 10n, 1n].map((x) => x * COIN), POOLS = DEN.map((_, i) => '0x' + (0x10 + i).toString(16).repeat(20));
const D9 = [1, 2, 3, 4, 5, 6, 7, 8, 9], W = 64800, err = (m) => { const t = new TextEncoder().encode(m), e = new Error('execution reverted: ' + m); e.data = hex(concat(bytes('0x08c379a0'), wordUint(32), wordUint(t.length), t, new Uint8Array((32 - t.length % 32) % 32))); return e; };

function world() {
  const c = { time: 1_800_000_000, block: 10, out: new Map(), inPool: new Set(), spent: new Set(), batches: POOLS.map(() => []), logs: [], sent: [], receipts: new Map(), vault: POOLS.map((_, i) => 100n * DEN[i]), pqOk: true, classicOk: true, down: false, loseAnswer: 0, failComplete: 0, slow: 0 };
  const arg = (d, i) => { const at = Number(readUint(d, i)), n = Number(readUint(d.slice(at), 0)); return d.slice(at + 32, at + 32 + n); }, chunks = (b, n) => Array.from({ length: b.length / n }, (_, i) => b.slice(i * n, i * n + n));
  const put = (o) => { const x = pay.decodeOutput(o), a = `${x.pool}:c${x.classic}`, b = `${x.pool}:q${x.pq.join()}`; if (c.inPool.has(a) || c.inPool.has(b)) throw err('Classic commitment already in this pool'); return [a, b]; };
  function doPay(d, commit) {
    const claims = chunks(arg(d, 0), 79), now = chunks(arg(d, 1), 69), later = chunks(arg(d, 2), 33), list = [...now.map((o) => concat(o.slice(0, 1), prover.keccak(o))), ...later];
    for (const l of list) if (c.out.get(hex(l.slice(1)))) throw err('Output already used');
    const need = POOLS.map(() => 0n); for (const x of claims) { if (c.spent.has(hex(x.slice(0, 33)))) throw err('Classic key not free'); need[x[0]] += DEN[x[0]]; }
    if (need.some((n, i) => n > c.vault[i])) throw err('Not enough in the vault');
    const puts = now.flatMap(put); if (!commit) return;
    list.forEach((l, i) => c.out.set(hex(l.slice(1)), i < now.length ? 1 : 2)); puts.forEach((k) => c.inPool.add(k)); need.forEach((n, i) => { c.vault[i] -= n; });
    for (const i of new Set(claims.map((x) => x[0]))) { const cs = concat(...claims.filter((x) => x[0] === i).map((x) => { c.spent.add(hex(x.slice(0, 33))); return x.slice(1); })), pad = new Uint8Array((32 - cs.length % 32) % 32); c.batches[i].push({ time: c.time, open: 0, done: false, settled: 0, n: cs.length / 78, state: {} }); c.logs.push({ address: POOLS[i], block: c.block, topics: [T('ClaimBatch(uint256,uint256,bool,bytes)'), hex(wordUint(c.batches[i].length)), hex(wordUint(1))], data: hex(concat(wordUint(1), wordUint(64), wordUint(cs.length), cs, pad)) }); }
  }
  function run(to, data, commit) {
    const s = data.slice(0, 10), d = bytes(data).slice(4), i = POOLS.indexOf(to);
    if (to === PQV) return wordUint(c.pqOk ? 1 : 0); if (to === CV) return wordUint(c.classicOk ? 1 : 0); if (to === REG) return concat(wordAddress(PQV), wordAddress(CV), wordUint(1));
    if (to === PAY) switch (s) {
      case S('poolCount()'): return wordUint(4); case S('pools(uint256)'): return wordAddress(POOLS[Number(readUint(d, 0))]); case S('outputState(bytes32)'): return wordUint(c.out.get(hex(d)) ?? 0);
      case S('pay(bytes,bytes,bytes,bytes32)'): doPay(d, commit); return new Uint8Array();
      case S('complete(bytes)'): { if (commit && c.failComplete > 0) { c.failComplete--; throw new Error('connection reset'); } const os = chunks(arg(d, 0), 69); if (os.some((o) => c.out.get(hex(prover.keccak(o))) !== 2)) throw err('Not a waiting output'); const ks = os.flatMap(put); if (commit) { os.forEach((o) => c.out.set(hex(prover.keccak(o)), 1)); ks.forEach((k) => c.inPool.add(k)); } return new Uint8Array(); }
    }
    const b = () => c.batches[i][Number(readUint(d, 0)) - 1];
    switch (s) {
      case S('denomination()'): return wordUint(DEN[i]); case S('registry()'): return wordAddress(REG); case S('fastPathParams()'): return concat(...[W, W, 1, 2, 1].map((x) => wordUint(x)));
      case S('ctx()'): return concat(...D9.map((x) => wordUint(x))); case S('classicCtx()'): return wordUint(9); case S('relayerIndex(address)'): return wordUint(readAddress(d, 0) === ME ? 1 : 0); case S('isOperator(uint256,address)'): return wordUint(c.noOperator ? 0 : 1);
      case S('relayer(uint256)'): return concat(wordAddress(ME), wordUint(50), wordUint(0), wordUint(c.vault[i]), wordUint(0)); case S('rootsHash(uint256)'): return prover.keccak(concat(wordUint(11), bytes('0x' + D9.map((x) => x.toString(16).padStart(8, '0')).join(''))));
      case S('classicCommitmentInPool(uint256)'): return wordUint(c.inPool.has(`${i}:c${readUint(d, 0)}`) ? 1 : 0); case S('commitmentInPool(uint32[9])'): return wordUint(c.inPool.has(`${i}:q${D9.map((_, k) => readUint(d, k)).join()}`) ? 1 : 0);
      case S('batch(uint256)'): { const x = b(); return concat(new Uint8Array(32), ...[1, x.time, 1, 1, x.n, x.open, x.done ? 1 : 0, x.settled].map((v) => wordUint(v))); }
      case S('claimState(uint256,uint256)'): { const x = b().state[Number(readUint(d, 1))] ?? { time: 0, state: 0 }; return concat(wordAddress(ME), wordUint(x.time), wordUint(x.state), wordUint(2)); }
      case S('defend(uint256,uint256,uint256,uint256,uint32[9],uint32[9],uint256[8],bytes,bytes)'): if (commit) { b().state[Number(readUint(d, 1))].state = 2; b().open--; } return new Uint8Array();
      case S('finalize(uint256,bytes,uint256)'): if (commit) { b().done = true; b().settled = 2 ** b().n - 1; c.vault[i] += DEN[i] * BigInt(b().n); } return new Uint8Array();
    }
    throw new Error('no answer for ' + s);
  }
  c.rpc = { request: async ({ method, params }) => {
    if (c.down) throw new Error('fetch failed'); const p = params?.[0];
    switch (method) {
      case 'eth_chainId': return '0x' + CHAIN.toString(16); case 'eth_blockNumber': return '0x' + c.block.toString(16); case 'eth_getBlockByNumber': return { timestamp: '0x' + c.time.toString(16) };
      case 'eth_call': return hex(run(p.to, p.data, false)); case 'eth_estimateGas': run(p.to, p.data, false); return '0x10000';
      case 'eth_getTransactionReceipt': return c.receipts.get(p) ?? null;
      case 'eth_getLogs': return c.logs.filter((l) => l.address === p.address && l.block >= Number(p.fromBlock) && l.block <= Number(p.toBlock) && l.topics[0] === p.topics[0]).map((l) => ({ ...l, blockNumber: '0x' + l.block.toString(16), transactionHash: '0x' }));
    } throw new Error(method);
  } };
  c.signer = { address: ME, sendTransaction: async ({ to, data }) => {
    if (c.slow) await new Promise((r) => setTimeout(r, c.slow)); c.block++; const h = hex(wordUint(c.sent.length + 1)); c.sent.push({ to, s: data.slice(0, 10) });
    let status = '0x1'; try { run(to, data, true); } catch (e) { if (!e.data) throw e; status = '0x0'; } c.receipts.set(h, { status, blockNumber: '0x' + c.block.toString(16) }); if (c.loseAnswer > 0) { c.loseAnswer--; throw new Error('socket hang up'); } return h;
  } };
  return c;
}
let n = 1n; const output = (pool) => { n++; return pay.encodeOutput({ pool, classic: n * 7n + 1n, pq: [Number(n), ...D9.slice(1)] }); };
/** A payment as a wallet sends it. ins: pool indexes; outs: encoded outputs. */
function payment(ins, outs, payerKey = hex(wordUint(++n))) {
  const reference = hex(pay.paymentReference(prover, { chainId: CHAIN, contract: PAY, outputsHash: pay.outputsHash(prover, outs), payerKey })), claims = [], entries = [];
  for (const pool of ins) { n++; const nul = [Number(n), ...D9.slice(1)], cn = n * 3n, claim = fast.encodeClaim(prover, { pqNullifier: nul, classicNullifier: cn, index: 5, recipient: PAY, relayerIndex: 1, reference }); claims.push({ pool, claim: hex(claim) }); entries.push(fast.proofEntry({ claim, classicRoot: 11n, classicNullifier: cn, root: D9, nullifier: nul, classicProof: hex(new Uint8Array(256)), proof: '0x01' })); }
  return { claims, entries, outputs: outs.map(hex), payerKey };
}
const dir = mkdtempSync(path.join(os.tmpdir(), 'pay-')), start = (c, o = {}) => createPayRelayer({ rpc: c.rpc, prover, contract: PAY, pools: POOLS, signer: c.signer, store: fileStore(o.dir ?? mkdtempSync(path.join(dir, 's-'))), clock: () => c.time * 1000, pollMs: 2, receiptMs: 50, ...o });
const why = async (p) => { try { await p; return 'accepted'; } catch (e) { return `${e.status ?? 'error'} ${e.message}`; } };
const of37 = () => [2, 2, 2, 3, 3, 3, 3, 3, 3, 3].map(output), of13 = () => [2, 3, 3, 3].map(output);

// ---- orders
let c = world(), r = await start(c); const key = { root: '0x' + '01'.repeat(32), signature: '0x' + '02'.repeat(sdk.onetime.SIG_BYTES) }, shop = of37(), text = pay.encodeOrder({ chainId: CHAIN, contract: PAY, price: 37, time: 1, outputs: shop, key: '0x' + '05'.repeat(32) });
const { hash } = r.putOrder({ order: text, ...key }); check('an order is kept and found by its hash', r.getOrder(hash).order === text && hash === hex(pay.orderHash(prover, text)));
const orderWhy = (x) => { try { r.putOrder(x); return ''; } catch (e) { return e.message; } };
check('orders refused: unsigned, wrong sum, another contract, junk', /not signed/.test(orderWhy({ order: text })) && /add up/.test(orderWhy({ ...key, order: pay.encodeOrder({ chainId: CHAIN, contract: PAY, price: 38, time: 1, outputs: shop, key: key.root }) })) && /another chain/.test(orderWhy({ ...key, order: text.replace(PAY, POOLS[0]) })) && orderWhy({ ...key, order: '{' }) !== '' && orderWhy(null) !== '');
c.time += 86401; await r.tick(); check('an order is gone after a day', /404/.test(await why((async () => r.getOrder(hash))())));

// ---- papers
{ const id = '0x' + 'ab'.repeat(32), data = 'A_-9'.repeat(20); r.putPaper({ id, data }); r.putPaper({ id, data }); const w = (f) => { try { f(); return ''; } catch (e) { return e.status + ' ' + e.message; } };
  check('a paper is kept under its number, once', r.getPaper(id).data === data && /409/.test(w(() => r.putPaper({ id, data: data + 'x' })))); check('papers refused: junk, too long, unknown number', /400/.test(w(() => r.putPaper({ id, data: '<b>' }))) && /400/.test(w(() => r.putPaper({ id, data: 'a'.repeat(30001) }))) && /400/.test(w(() => r.putPaper(null))) && /404/.test(w(() => r.getPaper('0x' + 'cd'.repeat(32)))) && /404/.test(w(() => r.getPaper('../x'))));
  c.time += 86401; await r.tick(); check('a paper is gone after a day', /404/.test(w(() => r.getPaper(id)))); }

// ---- a payment
let x = payment([1], [...shop, ...of13()]), a = await r.pay(x); check('37 of 50 is paid in one transaction', a.state === 'paid' && c.sent.length === 1 && c.vault[1] === 4950n * COIN, JSON.stringify(a));
check('its proofs are published', r.entry(fast.claimId(prover, bytes(x.claims[0].claim))).proof === '0x01');
check('the same order from another wallet: refused before sending', /422 This order is already paid/.test(await why(r.pay(payment([1], [...shop, ...of13()])))) && c.sent.length === 1);
{ const o = of37(), [p, q] = [payment([1], [...o, ...of13()]), payment([1], [...o, ...of13()])]; c.slow = 20; const s = (await Promise.all([why(r.pay(p)), why(r.pay(q))])).sort(); c.slow = 0; check('two wallets at the same moment: one pays', s[0].startsWith('409') && s[1] === 'accepted' && c.sent.length === 2, s.join('|')); }
{ const p = payment([1], [output(1)]), [i, j] = await Promise.all([r.pay(p), r.pay(p)]); check('the same request twice is one payment', i.txHash === j.txHash && c.sent.length === 3); }

{ const s = c.sent.length, [j] = sdk.planJoins([...Array(47).fill(3), 2, 2, 2, 2].map((pool) => ({ pool })), [100, 50, 10, 1]), q = await r.pay(payment(j.notes.map((n) => n.pool), j.outputs.map(output))); check('14 small notes are joined into one of 50 in one transaction', q.state === 'paid' && j.notes.length === 14 && j.outputs.join() === '1' && c.sent.length === s + 1); }

// ---- more outputs than fit: the order's outputs that wait are refused a second time as well
c = world(); r = await start(c); const many = Array.from({ length: 50 }, () => output(3)); a = await r.pay(payment([1], many));
check('50 outputs: 24 now, then 24 and 2', a.state === 'paid' && c.sent.length === 3 && c.inPool.size === 100);
c = world(); let d = mkdtempSync(path.join(dir, 'j-')); r = await start(c, { dir: d }); c.failComplete = 1; a = await r.pay(payment([1], many.map(() => output(3)))); check('the second transaction fails: the answer says so', a.state === 'finishing' && c.inPool.size === 48);
r = await start(c, { dir: d }); check('after a restart tick finishes it', (await r.tick()).join() === 'completed' && c.inPool.size === 100 && (await r.status()).toFinish === 0);
{ const hidden = of37(); c.out.set(hex(prover.keccak(hidden[9])), 2); check('an output that waits in the contract counts as used', /already paid/.test(await why(r.pay(payment([1], [...of13(), ...hidden]))))); }

// ---- refusals: nothing is sent
c = world(); r = await start(c, { failPerIpHour: 100 }); const good = () => payment([1], [...of37(), ...of13()]), no = async (name, p, re) => check('refused: ' + name, re.test(await why(r.pay(p))), await why(r.pay(p)));
c.pqOk = false; await no('a false STARK proof', good(), /422 A proof is not valid: invalid proof/); c.pqOk = true; c.classicOk = false; await no('a false classic proof', good(), /invalid classic proof/); c.classicOk = true;
{ const p = good(); p.outputs[0] = hex(output(2)); await no('an output changed', p, /another payment/); } { const p = good(); p.payerKey = '0x' + '09'.repeat(32); await no('another payer key', p, /another payment/); }
{ const p = good(); p.entries[0] = payment([1], [output(1)]).entries[0]; await no('proofs of another note', p, /422/); } { const o = output(1); await no('an output twice', payment([0], [o, o]), /listed twice/); }
await no('outputs worth more than the notes', payment([1], [output(0)]), /add up/); await no('unsorted notes', payment([1, 0], [output(0), output(1)]), /sorted/); await no('no notes', { ...good(), claims: [], entries: [] }, /Between 1 and 16/); await no('17 notes', payment(Array(17).fill(3), Array.from({ length: 17 }, () => output(3))), /Between 1 and 16/);
await no('junk', { claims: [{ pool: 1, claim: 'x' }], entries: [{}], outputs: ['0x'], payerKey: '0x' + '00'.repeat(32) }, /Not a payment/); await no('nothing', null, /Not a payment/);
c.vault[1] = 49n * COIN; await no('not enough in the vault', good(), /503 Not enough in the vault/); c.vault[1] = 5000n * COIN; check('nothing was sent for any of them', c.sent.length === 0);
c.down = true; check('the node is down: an error, not a refusal', /^error/.test(await why(r.pay(good())))); c.down = false; check('… and it works again after', (await r.pay(good())).state === 'paid');
r = await start(c, { failPerIpHour: 2 }); c.pqOk = false; await why(r.pay(good(), 'a')); await why(r.pay(good(), 'a')); check('after two refusals an address waits, another does not', /429/.test(await why(r.pay(good(), 'a'))) && /422/.test(await why(r.pay(good(), 'b')))); c.pqOk = true;
r = await start(c, { dailyCap: 1 }); await r.pay(good()); check('daily limit', /429/.test(await why(r.pay(good()))));
c = world(); r = await start(c); c.loseAnswer = 1; a = await r.pay(good()); check('the answer to the transaction is lost: the chain is asked', a.state === 'finishing' && c.sent.length === 1); await r.tick(); check('… and tick closes it', (await r.status()).toFinish === 0);

// ---- disputes and settlement
c = world(); d = mkdtempSync(path.join(dir, 'd-')); r = await start(c, { dir: d }); x = payment([1, 1], [output(0)]); await r.pay(x); check('nothing to do while nobody objects', (await r.tick()).length === 0);
Object.assign(c.batches[1][0], { open: 1, state: { 1: { time: c.time, state: 1 } } }); r = await start(c, { dir: d }); check('a challenged claim is defended, also after a restart', (await r.tick()).join() === 'defend' && c.batches[1][0].open === 0);
const id = fast.claimId(prover, bytes(x.claims[0].claim)); c.time += W + 1; check('after the window the money comes back to the vault', (await r.tick()).join() === 'finalize' && c.vault[1] === 5000n * COIN); check('the proofs of a settled batch are removed', /404/.test(await why((async () => r.entry(id))())) && (await r.tick()).length === 0);
{ const w = world(); w.noOperator = true; check('no start without the operator\'s right', /operator/.test(await why(start(w)))); }

// ---- over HTTP
c = world(); r = await start(c); const srv = createServer(handler(r)); await new Promise((ok) => srv.listen(0, '127.0.0.1', ok)); const base = `http://127.0.0.1:${srv.address().port}`, post = async (u, b) => { const q = await fetch(base + u, { method: 'POST', body: typeof b === 'string' ? b : JSON.stringify(b) }); return [q.status, await q.json()]; }, get = async (u) => { const q = await fetch(base + u); return [q.status, await q.json()]; };
const o37 = pay.encodeOrder({ chainId: CHAIN, contract: PAY, price: 37, time: 2, outputs: shop, key: key.root }), [s1, o1] = await post('/orders', { order: o37, ...key }); x = payment([1], [...shop, ...of13()]);
const got = await get('/orders/' + o1.hash), paid = await post('/pay', x), ent = await get(`/claims/${fast.claimId(prover, bytes(x.claims[0].claim))}.json`);
check('order, payment and proofs over HTTP', s1 === 200 && got[1].order === o37 && paid[1].state === 'paid' && ent[1].claim === x.claims[0].claim, JSON.stringify(paid));
check('the SDK finds the proofs there', (await fast.fetchEntry(prover, [base], bytes(x.claims[0].claim)))?.claim === x.claims[0].claim);
check('HTTP refusals', (await post('/pay', '{'))[0] === 400 && (await post('/pay', x))[0] === 200 && (await post('/orders', 'x'.repeat(30000)))[0] === 413 && (await get('/orders/0x' + '0'.repeat(64)))[0] === 404 && (await get('/claims/../job-1'))[0] === 404 && (await get('/status'))[1].pools.length === 4);
srv.close(); rmSync(dir, { recursive: true }); console.log(`${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
