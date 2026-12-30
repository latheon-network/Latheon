'use strict';
// The sender: puts a buyer's payment on chain, so the buyer needs no coins and no wallet address. It accepts only a call
// to pay() of one of our payment contracts, simulates it first, and cannot change the shop, the price or the change (they are in the proofs).
const { Wallet, JsonRpcProvider, Contract, getAddress } = require('ethers');
const { abiOf, orderRefOf } = require('./order');

const MAX_BYTES = 24000, MAX_GAS = 2_000_000_000n;   // most of the gas on this chain is the charge for parent-chain data
const plain = (e) => { const m = String((e && (e.reason || e.shortMessage || e.message)) || e); return m.slice(0, 160); };

/** payRouters: [{ address, v }], oldest first (order.js routersOf). */
function makeSender({ rpcUrl, privateKey, payRouters, chainId }) {
  const provider = new JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true });
  const wallet = new Wallet(privateKey, provider), list = payRouters.map((r) => ({ v: r.v, c: new Contract(getAddress(r.address), abiOf(r.v), wallet) }));
  let queue = Promise.resolve();
  async function handle(body) {
    const data = body && body.data;
    if (typeof data !== 'string' || !/^0x[0-9a-fA-F]+$/.test(data) || data.length > 2 * MAX_BYTES) return [400, { error: 'Bad request' }];
    // `to` names the contract. A page from before V3 sends none: then it is the oldest contract with this form of pay().
    const to = body.to === undefined ? null : String(body.to).toLowerCase(), hit = list.find((x) => data.startsWith(x.c.interface.getFunction('pay').selector) && (to === null || x.c.target.toLowerCase() === to));
    if (!hit) return [400, { error: 'Not a payment' }]; const router = hit.c;
    let args; try { args = router.interface.decodeFunctionData('pay', data); } catch { return [400, { error: 'Not a payment' }]; }
    // Each contract takes one payment per order, but there are several: an order paid through any of them is paid.
    try { if ((await Promise.all(list.map((x) => x.c.paidOrders(orderRefOf(args[1]))))).some(Boolean)) return [422, { error: 'This order is already paid.' }]; } catch (e) { return [502, { error: plain(e) }]; }
    // Encode again from the decoded values, so nothing extra is carried along.
    const clean = router.interface.encodeFunctionData('pay', args), tx = { to: router.target, data: clean };
    let gas; try { gas = await provider.estimateGas({ ...tx, from: wallet.address }); } catch (e) { return [422, { error: plain(e) }]; }
    if (gas > MAX_GAS) return [422, { error: 'This payment needs too much gas' }];
    const send = queue.then(() => wallet.sendTransaction({ ...tx, gasLimit: gas + gas / 5n }));
    queue = send.catch(() => {});
    try { const r = await send; return [200, { txHash: r.hash, orderRef: orderRefOf(args[1]) }]; } catch (e) { return [502, { error: plain(e) }]; }
  }
  const status = async () => [200, { ok: true, sender: wallet.address, balance: (await provider.getBalance(wallet.address)).toString(), payRouter: list.at(-1).c.target }];
  return { handle, status, address: wallet.address };
}
module.exports = { makeSender };
