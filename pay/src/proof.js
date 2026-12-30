'use strict';
/*
 * Proving one payment to one checker (an accountant, an auditor), from either side:
 *   buyer: a zero-knowledge proof (circuit disclose_link) for every note spent in the payment: "I hold the keys of the
 *          notes that paid this". The checker learns which deposits these notes were, not the keys and nothing else.
 *          Payments through the V2 contract have a one-time payer key instead: the proof is one signature of it, short
 *          enough for any QR code, and the checker does not learn which deposits paid.
 *   shop:  a signature with the key of this order's own receiving address: "I received this". Other orders have other
 *          addresses, so nothing links them.
 * Both carry the checker's one-time code, so a proof is of no use to anyone else later. The checker reads the payment
 * itself (price, shop, time) from the chain, never from the proof.
 */
const { Contract, Interface, Wallet, verifyMessage, getBytes, hexlify, randomBytes, concat, toBeHex, dataLength, dataSlice, encodeBase64, decodeBase64, formatEther } = require('ethers');
const { buildDiscloseLinkInput } = require('../../sdk/src/prove');
const { decodeNote } = require('../../sdk/src/notes');
const { contextOf } = require('../../sdk/src/poseidon');
const { abiOf } = require('./order');

const payOf = { 1: new Interface(abiOf(1)), 2: new Interface(abiOf(2)) }, pool = new Interface(['event Withdrawal(address indexed to, uint256 nullifierHash, address indexed relayer, uint256 fee, bytes32 paymentRef, uint256 timestamp)']);
const LINK_ABI = ['function verifyProof(uint256[2] pA, uint256[2][2] pB, uint256[2] pC, uint256[5] pub) view returns (bool)'];
const ITEM = 1 + 32 * 11, b64 = (h) => encodeBase64(h).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (t) => hexlify(decodeBase64(t.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((t.length + 3) % 4)));

const newCode = () => hexlify(randomBytes(16)).slice(2);
/** The checker's code from a link, a QR code or typed text; null when there is none. */
function codeFrom(text) { const m = /(?:^|[#&]code=)([0-9a-f]{32})$/i.exec(String(text).trim()); return m ? m[1].toLowerCase() : null; }
function proofFrom(text) { const m = /(?:^|[#&]proof=)([BSP][A-Za-z0-9_-]{100,})$/.exec(String(text).trim()); return m ? m[1] : null; }

const shopText = ({ chainId, payRouter, orderRef, code }) => `Latheon Pay: I received the payment of this order.\nOrder: ${orderRef}\nPayment contract: ${payRouter}\nChain: ${chainId}\nCode of the person who checks: ${code}`;
const payerText = ({ chainId, payRouter, orderRef, code }) => `Latheon Pay: I made this payment.\nOrder: ${orderRef}\nPayment contract: ${payRouter}\nChain: ${chainId}\nCode of the person who checks: ${code}`;
/** Buyer's proof of a V2 payment: a signature of its one-time payer key. */
async function provePayer({ privateKey, orderRef, code, router, payRouter }) {
  return 'P' + b64(concat([orderRef, await new Wallet(privateKey).signMessage(payerText({ chainId: router.net.chainId, payRouter, orderRef, code }))]));
}
async function proveShop({ privateKey, orderRef, code, router, payRouter }) {
  const sig = await new Wallet(privateKey).signMessage(shopText({ chainId: router.net.chainId, payRouter, orderRef, code }));
  return 'S' + b64(concat([orderRef, sig]));
}
/** receipt: { tx, notes: [note texts] } as the wallet keeps it. */
async function proveBuyer({ receipt, code, router, snarkjs, artifacts, onProof }) {
  const parts = [receipt.tx];
  for (const text of receipt.notes) {
    const n = decodeNote(text), pi = router.pools.findIndex((p) => p.address === n.address); if (pi < 0) throw new Error('Unknown pool');
    const input = buildDiscloseLinkInput({ spendKey: n.spendKey, viewKey: n.viewKey, ctx: contextOf(router.pools[pi]), auditorNonce: BigInt('0x' + code), nullifierV81: router.nullifierV81 });
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, artifacts.wasm, artifacts.zkey);
    const [a, b, c, s] = JSON.parse('[' + (await snarkjs.groth16.exportSolidityCallData(proof, publicSignals)) + ']');
    parts.push(toBeHex(pi, 1), ...[s[0], s[1], s[4], ...a, ...b[0], ...b[1], ...c].map((x) => toBeHex(BigInt(x), 32)));
    if (onProof) onProof(parts.length, receipt.notes.length);
  }
  return 'B' + b64(concat(parts));
}

const parse = (iface, name, l) => { try { const e = iface.parseLog(l); return e && e.name === name ? e : null; } catch { return null; } };
async function paymentIn(provider, payRouters, receipt) {
  const paid = payRouters.flatMap((r) => receipt.logs.filter((l) => l.address === r.address).map((l) => parse(payOf[r.v], 'Paid', l))).filter(Boolean);
  if (receipt.status !== 1 || paid.length !== 1) throw new Error('This transaction is not one Latheon payment');
  const block = await provider.getBlock(receipt.blockNumber), e = paid[0].args;
  return { orderRef: e.orderRef, shop: e.merchant, price: Number(formatEther(e.price)), change: Number(formatEther(e.change)), payerKey: paid[0].fragment.inputs.length > 4 ? e.payerKey : null, by: payRouters.find((r) => receipt.logs.some((l) => l.address === r.address)), tx: receipt.hash, time: Number(block.timestamp) };
}
/** Checks a proof made for `code`. Returns { side, payment, notes } or throws with the reason. */
/** payRouters: [{ address, block, v, router }], router = the pools that contract works over. */
async function check({ text, code, provider, payRouters }) {
  const chainId = payRouters[0].router.net.chainId;
  if (!code) throw new Error('There is no code yet. Show your code first, then ask for a new proof.');
  const kind = text[0]; let data; try { data = unb64(text.slice(1)); } catch { throw new Error('This proof is damaged'); }
  if (kind === 'S' || kind === 'P') {
    if (dataLength(data) !== 97) throw new Error('This proof is damaged');
    const orderRef = dataSlice(data, 0, 32); let logs = [], at = null;
    for (const r of payRouters) if (!logs.length && (kind === 'S' || r.v === 2)) { const c = new Contract(r.address, abiOf(r.v), provider); logs = await c.queryFilter(c.filters.Paid(orderRef), r.block || 0); at = r; }
    if (!logs.length) throw new Error('This order is not paid');
    const payment = await paymentIn(provider, [at], await provider.getTransactionReceipt(logs[0].transactionHash));
    const said = (kind === 'S' ? shopText : payerText)({ chainId, payRouter: at.address, orderRef, code });
    let who = null; try { who = verifyMessage(said, dataSlice(data, 32)); } catch { /* not a signature */ }
    if (payment.orderRef !== orderRef || !who || who !== (kind === 'S' ? payment.shop : payment.payerKey)) throw new Error(kind === 'S' ? 'This proof was not made for your code, or not by the shop that was paid' : 'This proof was not made for your code, or not by the person who paid');
    return { side: kind === 'S' ? 'shop' : 'payer', payment };
  }
  const len = dataLength(data) - 32; if (kind !== 'B' || len < ITEM || len % ITEM || len / ITEM > 16) throw new Error('This proof is damaged');
  const receipt = await provider.getTransactionReceipt(dataSlice(data, 0, 32)); if (!receipt) throw new Error('This transaction does not exist');
  const payment = await paymentIn(provider, payRouters, receipt), { router } = payment.by, nonce = BigInt('0x' + code), notes = [];
  // Every note spent in this transaction must be proved, each one once.
  const spent = new Map(); for (const l of receipt.logs) { const pi = router.pools.findIndex((p) => p.address === l.address), e = pi >= 0 && parse(pool, 'Withdrawal', l); if (e) { if (!payRouters.some((r) => r.address === e.args.to)) throw new Error('This transaction is not one Latheon payment'); spent.set(pi + ':' + e.args.nullifierHash, router.pools[pi].amount); } }
  const verifier = new Contract(router.pools[0].discloseLinkVerifierAddr, LINK_ABI, provider);
  for (let o = 32; o < 32 + len; o += ITEM) {
    const pi = Number(dataSlice(data, o, o + 1)), w = Array.from({ length: 11 }, (_, i) => BigInt(dataSlice(data, o + 1 + 32 * i, o + 33 + 32 * i)));
    const id = pi + ':' + w[1]; if (!spent.has(id)) throw new Error('A note in this proof did not pay this order');
    const ok = await verifier.verifyProof([w[3], w[4]], [[w[5], w[6]], [w[7], w[8]]], [w[9], w[10]], [w[0], w[1], contextOf(router.pools[pi]), nonce, w[2]]).catch(() => false);
    if (!ok) throw new Error('This proof was not made for your code, or not by the person who paid');
    notes.push({ amount: spent.get(id), commitment: w[0] }); spent.delete(id);
  }
  if (spent.size) throw new Error('This proof does not cover the whole payment');
  return { side: 'buyer', payment, notes };
}
/** All payments to these shop addresses. The whole list is read and searched here, so the network does not learn which addresses belong together. */
async function salesOf({ provider, payRouters, addresses }) {
  const logs = (await Promise.all(payRouters.map(async (r) => { const c = new Contract(r.address, abiOf(r.v), provider); return c.queryFilter(c.filters.Paid(), r.block || 0); }))).flat().sort((a, b) => a.blockNumber - b.blockNumber);
  return logs.map((l) => ({ payRouter: l.address, n: addresses ? addresses.indexOf(l.args.merchant) : 0, orderRef: l.args.orderRef, shop: l.args.merchant, price: Number(formatEther(l.args.price)), payerKey: l.args.payerKey || null, tx: l.transactionHash, block: l.blockNumber })).filter((x) => x.n >= 0).reverse();
}
module.exports = { newCode, codeFrom, proofFrom, proveShop, proveBuyer, provePayer, check, salesOf };
