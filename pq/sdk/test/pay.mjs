// Payments V3 off chain (src/pay.js) without a chain: every encoding against a payment the Rust contract accepted
// (pq/pool/tests/vectors/pay.json), and what a wallet must refuse in an order.
// Usage: node pq/sdk/test/pay.mjs [path/to/latheon_pq.wasm]
import { readFileSync } from 'node:fs';
import * as sdk from '../src/index.js';
import { bytes, hex } from '../src/abi.js';
const { pay } = sdk, here = (p) => new URL(p, import.meta.url);
const prover = await sdk.loadProver(readFileSync(process.argv[2] ?? here('../../latheon-pq/target/wasm32-unknown-unknown/release/latheon_pq.wasm')));
let passed = 0, failed = 0;
const check = (name, ok) => { if (ok) passed++; else { failed++; console.log('FAIL ' + name); } };
const why = (f) => { try { f(); return ''; } catch (e) { return e.message; } };

const v = JSON.parse(readFileSync(here('../../pool/tests/vectors/pay.json'))), now = v.now.map((x) => bytes(x)), all = [...now, ...v.later.map((x) => bytes(x))];
check('an output decodes and encodes to the same bytes', all.every((o) => hex(pay.encodeOutput(pay.decodeOutput(o))) === hex(o)));
const h = pay.outputsHash(prover, all), contract = v.contract, chainId = v.chainId;
check('outputs hash', hex(h) === v.outputsHash);
check('payment reference', hex(pay.paymentReference(prover, { chainId, contract, outputsHash: h, payerKey: v.payerKey })) === v.reference);
const claims = [{ pool: v.pool, claim: v.claim }];
check('pay calldata, 10 outputs now and 4 later', pay.payCalldata(prover, { claims, outputs: all, now: 10, payerKey: v.payerKey }) === v.pay);
check('complete calldata', pay.completeCalldata(prover, all.slice(10)) === v.complete);
check('claims out of order are refused', /sorted/.test(why(() => pay.payCalldata(prover, { claims: [claims[0], { ...claims[0], pool: 0 }], outputs: all, payerKey: v.payerKey }))));

const den = [100n, 50n, 10n, 1n];
check('split 787 over nine sizes', pay.split(787, [10000, 5000, 1000, 500, 100, 50, 10, 5, 1]).join() === '3,4,4,5,6,6,6,7,8,8');
check('split refuses zero and a remainder', why(() => pay.split(0, den)) !== '' && why(() => pay.split(5, [10])) !== '');
const text = pay.encodeOrder({ chainId, contract, price: 37, time: 1767100000, outputs: now, key: v.payerKey }), hash = pay.orderHash(prover, text), q = { hash, price: 37, chainId, contract, denominations: den };
check('an order is read back', pay.readOrder(prover, text, q).outputs.length === 10);
const bad = (o) => { const t = pay.encodeOrder({ chainId, contract, price: 37, time: 1, outputs: now, key: v.payerKey, ...o }); return why(() => pay.readOrder(prover, t, { ...q, hash: pay.orderHash(prover, t) })); };
check('refused: another text than the QR code names', /not the order/.test(why(() => pay.readOrder(prover, text.replace('1767100000', '1767100001'), q))));
check('refused: another price', /price/.test(bad({ price: 38 })));
check('refused: notes that do not add up', /add up/.test(bad({ outputs: now.slice(1) })));
check('refused: a note listed twice', /twice/.test(bad({ outputs: [...now.slice(0, 9), now[8]] })));
check('refused: another chain', /another chain/.test(bad({ chainId: 1 })));
check('refused: an unknown pool', /unknown pool/.test(bad({ outputs: [Uint8Array.of(9, ...now[0].slice(1)), ...now.slice(1)] })));
const o = pay.decodeOutput(now[0]);
check('refused: commitments out of range', [{ classic: 0n }, { classic: sdk.fast.P_BN254 }, { pq: Array(9).fill(0) }, { pq: [2130706433, ...o.pq.slice(1)] }].every((x) => /range/.test(why(() => pay.encodeOutput({ ...o, ...x })))));
const s = pay.shuffle(all); check('shuffle keeps every output', s.length === 14 && new Set(s.map(hex)).size === 14 && all.every((x) => s.includes(x)));
console.log(`${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
