'use strict';
/*
 * A refund. The buyer's wallet makes a new one-time address for it and signs a request with the payer key of the payment, so
 * the shop knows that it returns the money to the one who paid. The shop pays that address like any order, from its own
 * private money, and the buyer's wallet puts the coins back into the pools through the relayer. No new contract is needed.
 * One request is one order, so the contract pays it at most once. Requests for one payment never add up to more than its price.
 *
 * Seen by everyone: a payment of that amount to a new address, and the address depositing it. The chain does not say that it
 * is a refund, nor of which order. The shop knows both, and its report tells the accountant.
 */
const { Wallet, AbiCoder, keccak256, concat, getAddress, getBytes, toBeHex, dataSlice, dataLength, verifyMessage, parseEther, encodeBase64, decodeBase64 } = require('ethers');
const { orderRefOf, MAX_PRICE } = require('./order'), abi = AbiCoder.defaultAbiCoder();

/** The key of the one-time address of request number i for one payment. */
const refundKey = (master, x, i) => keccak256(abi.encode(['string', 'uint256', 'address', 'bytes32', 'uint256'], ['latheon.pay.refund', master, x.payRouter, x.orderRef, i]));
// This text is part of every signature: it stays as it is, or requests in older reports would no longer pass the check.
const requestText = (chainId, r) => `Latheon Pay refund request\nchain: ${chainId}\ncontract: ${r.payRouter}\npayment: ${r.orderRef}\nreturn: ${r.amount} LTH\nto: ${r.address}`;
const url = (h) => encodeBase64(h).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''), unurl = (s) => decodeBase64(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4));

/** payerKey: the private payer key of the payment. Returns the request as a short text for a QR code. */
async function makeRequest({ chainId, payRouter, orderRef, amount, address, payerKey }) {
  const r = { payRouter: getAddress(payRouter), orderRef, amount, address: getAddress(address) };
  return url(concat([r.payRouter, orderRef, r.address, toBeHex(amount, 4), await new Wallet(payerKey).signMessage(requestText(chainId, r))]));
}
/** Reads a request from a link or its text; null when it is not one. */
function readRequest(text) {
  const m = /(?:^|#refund=)([A-Za-z0-9_-]{188})$/.exec(String(text).trim()); if (!m) return null;
  let h; try { h = unurl(m[1]); } catch { return null; } if (dataLength(h) !== 141) return null;
  const amount = Number(dataSlice(h, 72, 76)); if (amount < 1 || amount > MAX_PRICE) return null;
  const r = { code: m[1], payRouter: getAddress(dataSlice(h, 0, 20)), orderRef: dataSlice(h, 20, 52), address: getAddress(dataSlice(h, 52, 72)), amount, signature: dataSlice(h, 76) };
  r.order = { merchant: r.address, price: parseEther(String(amount)), salt: keccak256(r.signature) }; r.refundRef = orderRefOf(r.order); return r;
}
/** Who signed the request: the payer key's address, or null. */
const signerOf = (chainId, r) => { try { return verifyMessage(requestText(chainId, r), r.signature); } catch { return null; } };
/** Checks a request against the shop's paid orders (salesOf) and the refunds made before. Returns { sale, before } or throws. */
function checkRequest({ chainId, request, sales, refunds }) {
  const sale = sales.find((x) => x.orderRef === request.orderRef && x.payRouter === request.payRouter); if (!sale) throw new Error('This payment was not made to this shop.');
  if (!sale.payerKey || signerOf(chainId, request) !== sale.payerKey) throw new Error('This request was not signed by the one who paid.');
  const same = refunds.filter((x) => x.orderRef === request.orderRef && x.payRouter === request.payRouter && x.refundRef !== request.refundRef), before = same.reduce((s, x) => s + x.amount, 0);
  if (before + request.amount > sale.price) throw new Error('This is more than what is left of this payment.');
  return { sale, before };
}
module.exports = { refundKey, makeRequest, readRequest, signerOf, checkRequest };
