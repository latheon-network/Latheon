'use strict';
// The sender: puts a buyer's payment on chain, so the buyer needs no coins and no wallet address. It accepts only a call
// to pay() of our router, simulates it first, and cannot change the shop, the price or the change (they are in the proofs).
const { Wallet, JsonRpcProvider, Contract, getAddress } = require('ethers');
const { PAY_ABI, abiOf, orderRefOf } = require('./order');

const MAX_BYTES = 24000, MAX_GAS = 2_000_000_000n;   // most of the gas on this chain is the charge for parent-chain data
const plain = (e) => { const m = String((e && (e.reason || e.shortMessage || e.message)) || e); return m.slice(0, 160); };

function makeSender({ rpcUrl, privateKey, payRouter, payRouterV2, chainId }) {
  const provider = new JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true });
  const wallet = new Wallet(privateKey, provider), v1 = new Contract(getAddress(payRouter), PAY_ABI, wallet), v2 = payRouterV2 ? new Contract(getAddress(payRouterV2), abiOf(2), wallet) : null;
  let queue = Promise.resolve();
  async function handle(body) {
    const data = body && body.data;
    if (typeof data !== 'string' || !/^0x[0-9a-fA-F]+$/.test(data) || data.length > 2 * MAX_BYTES) return [400, { error: 'Bad request' }];
    const router = v2 && data.startsWith(v2.interface.getFunction('pay').selector) ? v2 : v1;
    let args; try { args = router.interface.decodeFunctionData('pay', data); } catch { return [400, { error: 'Not a payment' }]; }
    // Encode again from the decoded values, so nothing extra is carried along.
    const clean = router.interface.encodeFunctionData('pay', args), tx = { to: router.target, data: clean };
    let gas; try { gas = await provider.estimateGas({ ...tx, from: wallet.address }); } catch (e) { return [422, { error: plain(e) }]; }
    if (gas > MAX_GAS) return [422, { error: 'This payment needs too much gas' }];
    const send = queue.then(() => wallet.sendTransaction({ ...tx, gasLimit: gas + gas / 5n }));
    queue = send.catch(() => {});
    try { const r = await send; return [200, { txHash: r.hash, orderRef: orderRefOf(args[1]) }]; } catch (e) { return [502, { error: plain(e) }]; }
  }
  const status = async () => [200, { ok: true, sender: wallet.address, balance: (await provider.getBalance(wallet.address)).toString(), payRouter: (v2 || v1).target }];
  return { handle, status, address: wallet.address };
}
module.exports = { makeSender };
