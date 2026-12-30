'use strict';
// An order: who is paid, how much, and a random salt. The QR code is a link to the buyer page with the order after '#',
// so the order is not sent to the web server.
const { AbiCoder, keccak256, getAddress, isAddress, parseEther, formatEther, hexlify, randomBytes, ZeroAddress } = require('ethers');
const abi = AbiCoder.defaultAbiCoder();

const PAY_ABI = [
  'function pay((uint256 pool, (uint256[2] pA, uint256[2][2] pB, uint256[2] pC) proof, uint256 root, uint256 nullifierHash)[] notes, (address merchant, uint256 price, bytes32 salt) order, uint256 total, uint256[] changeCommitments)',
  'function paidOrders(bytes32) view returns (bool)',
  'function distribution() view returns (address)',
  'function pools(uint256) view returns (address)',
  'event Paid(bytes32 indexed orderRef, address indexed merchant, uint256 price, uint256 change)',
];
// V2 has one more field: the buyer's one-time payer key (see payerKeyFor in wallet.js).
const PAY_ABI_V2 = PAY_ABI.map((x) => x.replace('uint256[] changeCommitments)', 'uint256[] changeCommitments, address payerKey)').replace('uint256 change)', 'uint256 change, address payerKey)'));
const abiOf = (v) => (v === 2 ? PAY_ABI_V2 : PAY_ABI);
/** The payment contracts named in config.json, oldest first. v is the shape of its pay() and Paid: V3 has the shape of V2.
 *  The first two work over the V8 pools (routerIdV8), V3 over the V8.1 pools (routerId). */
const routersOf = (cfg) => [
  { address: cfg.payRouter, block: cfg.payRouterBlock || 0, v: 1, routerId: cfg.routerIdV8 },
  { address: cfg.payRouterV2, block: cfg.payRouterV2Block || 0, v: 2, routerId: cfg.routerIdV8 },
  { address: cfg.payRouterV3, block: cfg.payRouterV3Block || 0, v: 2, routerId: cfg.routerId },
].filter((r) => r.address);
const MAX_PRICE = 100000;   // our own limit, not the contract's: any price up to it takes at most 16 of the largest notes and fits one deposit at closing

function newOrder(merchant, priceLth) {
  const p = Number(priceLth);
  if (!Number.isInteger(p) || p < 1 || p > MAX_PRICE) throw new Error(`The price must be a whole number from 1 to ${MAX_PRICE}`);
  return { merchant: getAddress(merchant), price: parseEther(String(p)), salt: hexlify(randomBytes(32)) };
}
const orderRefOf = (o) => keccak256(abi.encode(['address', 'uint256', 'bytes32'], [o.merchant, o.price, o.salt]));
const instructionsHash = (o, total, commitments, payerKey) => keccak256(abi.encode(['bytes32', 'uint256', 'uint256[]', ...(payerKey ? ['address'] : [])], [orderRefOf(o), total, commitments, ...(payerKey ? [payerKey] : [])]));
const priceOf = (o) => Number(formatEther(o.price));

function orderToHash(o) { return `#m=${o.merchant}&p=${priceOf(o)}&s=${o.salt}`; }
/** Reads an order from a link or its '#...' part; null when there is none. Throws when it is malformed. */
function orderFromLink(text) {
  const i = String(text).indexOf('#'); if (i < 0) return null;
  const q = new URLSearchParams(String(text).slice(i + 1)); if (!q.has('m')) return null;
  const m = q.get('m'), p = q.get('p'), s = q.get('s');
  if (!isAddress(m) || getAddress(m) === ZeroAddress) throw new Error('This QR code has a wrong shop address');
  if (!/^[1-9][0-9]{0,5}$/.test(p || '') || Number(p) > MAX_PRICE) throw new Error('This QR code has a wrong price');
  if (!/^0x[0-9a-fA-F]{64}$/.test(s || '')) throw new Error('This QR code has a wrong order number');
  return { merchant: getAddress(m), price: parseEther(p), salt: s.toLowerCase() };
}
module.exports = { PAY_ABI, PAY_ABI_V2, abiOf, routersOf, MAX_PRICE, newOrder, orderRefOf, instructionsHash, priceOf, orderToHash, orderFromLink };
