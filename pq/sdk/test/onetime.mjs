// The key pairs of orders and payers (src/onetime.js), without a chain. ECDSA comes from ethers here, as in a wallet.
// Usage: NODE_PATH=test/native-v8/node_modules node pq/sdk/test/onetime.mjs [path/to/latheon_pq.wasm]
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as sdk from '../src/index.js';
import { bytes, hex } from '../src/abi.js';
const { ethers } = createRequire(import.meta.url)('ethers');
const { onetime, pay } = sdk, prover = await sdk.loadProver(readFileSync(process.argv[2] ?? new URL('../../latheon-pq/target/wasm32-unknown-unknown/release/latheon_pq.wasm', import.meta.url)));
let passed = 0, failed = 0;
const check = (name, ok) => { if (ok) passed++; else { failed++; console.log('FAIL ' + name); } };
const pair = (sk) => { const w = new ethers.SigningKey(sk); return { address: ethers.computeAddress(w.publicKey).toLowerCase(), sign: async (d) => w.sign(d).serialized }; };
const recover = (d, s) => ethers.recoverAddress(hex(d), hex(s)).toLowerCase();
const A = '0x' + '11'.repeat(32), B = '0x' + '22'.repeat(32), C = '0x' + '33'.repeat(32);

let t = performance.now(); const k = onetime.oneTimeKey(prover, A, pair(B)); const make = performance.now() - t;
const text = 'I made this payment';
t = performance.now(); const sig = await k.sign(text, 0); const sign = performance.now() - t;
const ok = (o = {}) => onetime.verify(prover, { key: k.key, root: k.root, text, signature: sig, recover, ...o });
t = performance.now(); check('a signature is accepted', ok()); const ver = performance.now() - t;
check('size as documented', sig.length === onetime.SIG_BYTES && sig.length === 2370);
check('the same secrets give the same key', hex(onetime.oneTimeKey(prover, A, pair(B)).key) === hex(k.key));
check('all 16 leaves sign, a 17th is refused', (await Promise.all(Array.from({ length: 16 }, async (_, i) => ok({ text: 'm' + i, signature: await k.sign('m' + i, i) })))).every(Boolean) && await k.sign('x', 16).then(() => false, () => true));
check('another text is refused', !ok({ text: text + '.' }));
const other = onetime.oneTimeKey(prover, C, pair(C));
check('another key is refused', !ok({ key: other.key }) && !ok({ key: other.key, root: other.root }) && !ok({ root: other.root }));
let slipped = 0; for (let i = 0; i < sig.length; i++) { const s = sig.slice(); s[i] ^= 1; if (ok({ signature: s })) slipped++; }
check('any changed byte is refused', slipped === 0);
check('wrong lengths are refused', !ok({ signature: sig.slice(1) }) && !ok({ signature: '0x' }) && !ok({ root: '0x00' }));
// One kind broken, the other holds.
const forgedEcdsa = async (tx) => { const s = (await k.sign(text, 0)).slice(), d = onetime.oneTimeKey(prover, C, pair(B)); s.set((await d.sign(tx, 0)).slice(-65), s.length - 65); return s; };
check('ECDSA key known, hash part copied from another text: refused', !ok({ text: 'give me the money', signature: await forgedEcdsa('give me the money') }));
const noEcdsa = onetime.oneTimeKey(prover, A, pair(C)), mix = (await k.sign('give me the money', 1)).slice(); mix.set((await noEcdsa.sign('give me the money', 1)).slice(-65), mix.length - 65);
check('hash secret known, ECDSA by another key: refused', !ok({ text: 'give me the money', signature: mix }));
// The checksum: a chain can be moved up by anyone, never all of them.
{ const s = sig.slice(), step = 33; s.set(prover.keccak(new Uint8Array([2, 0, 0, 5, ...s.slice(1, 33), ...s.slice(step, step + 32)])), step); check('a chain moved up by hand is refused', !ok({ signature: s })); }

// Orders, proofs, refunds.
const v = JSON.parse(readFileSync(new URL('../../pool/tests/vectors/pay.json', import.meta.url))), outputs = v.now.map((x) => bytes(x));
const order = pay.encodeOrder({ chainId: v.chainId, contract: v.contract, price: 37, time: 1, outputs, key: k.key }), signed = await pay.signOrder(order, k);
const q = { hash: pay.orderHash(prover, order), price: 37, chainId: v.chainId, contract: v.contract, denominations: [100n, 50n, 10n, 1n], recover };
check('a signed order is read back', pay.readSignedOrder(prover, signed, q).key === hex(k.key));
const refuses = (s) => { try { pay.readSignedOrder(prover, s, q); return false; } catch (e) { return /did not sign/.test(e.message); } };
check('an order signed by someone else is refused', refuses(await pay.signOrder(order, other)));
check('an order with a signature of another order is refused', refuses({ ...signed, signature: hex(await k.sign('another', 1)) }));
const p = { chainId: v.chainId, contract: v.contract, reference: v.reference };
const texts = [pay.payerText({ ...p, code: 'abc' }), pay.payerText({ ...p, code: 'abd' }), pay.refundText({ ...p, amount: 5, orderHash: q.hash }), pay.refundText({ ...p, amount: 6, orderHash: q.hash })];
check('a proof for one checker or amount is none for another', new Set(texts).size === 4 && !ok({ text: texts[1], signature: await k.sign(texts[0], 2) }));
console.log(`${passed} passed, ${failed} failed; key ${make.toFixed(0)} ms, sign ${sign.toFixed(0)} ms, verify ${ver.toFixed(0)} ms`); process.exit(failed ? 1 : 0);
