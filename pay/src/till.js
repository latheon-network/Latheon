'use strict';
// The shop of this browser: its secret seed, a new address for every order, and the list of orders. Used by the shop page and by
// the test payment on the buyer page, so that a visitor finds the sale of a test payment on the shop page.
const { Wallet, keccak256, AbiCoder, hexlify, randomBytes } = require('ethers');
const O = require('./order'), { store } = require('./page');
const seed = () => { let s = store.get('shop-seed'); if (!s) { s = hexlify(randomBytes(32)); if (!store.set('shop-seed', s)) throw new Error('This browser does not allow the page to keep the shop key'); } return s; };
const keyOf = (n) => keccak256(AbiCoder.defaultAbiCoder().encode(['string', 'bytes32', 'uint256'], ['latheon.pay.shop', seed(), n]));   // a new receiving address for every order
function newShopOrder(price) {
  const n = store.get('shop-count', 0), order = O.newOrder(new Wallet(keyOf(n)).address, price); store.set('shop-count', n + 1); order.n = n;
  store.set('shop-orders', { ...store.get('shop-orders', {}), [n]: [O.priceOf(order), Date.now()] });   // for the sales report
  return order;
}
module.exports = { seed, keyOf, newShopOrder };
