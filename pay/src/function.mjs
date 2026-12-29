// The sender as a Netlify function: POST /api/pay sends a payment, GET /api/pay shows the sender's address and balance.
// SENDER_KEY is a throwaway testnet key set in the site's environment variables; it is never in the repository.
import senderModule from './sender.js';
import orderModule from './order.js';
import config_ from '../config.json' with { type: 'json' };
import deployments from '../../sdk/deployments.json' with { type: 'json' };
let sender;
export default async (req) => {
  const json = ([status, body]) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  try {
    if (!process.env.SENDER_KEY) return json([503, { error: 'The sender has no key (SENDER_KEY)' }]);
    const net = deployments.networks[config_.networkId];
    sender = sender || senderModule.makeSender({ rpcUrl: net.rpcUrl, chainId: net.chainId, payRouters: orderModule.routersOf(config_), privateKey: process.env.SENDER_KEY });
    if (req.method === 'GET') return json(await sender.status());
    if (req.method !== 'POST') return json([405, { error: 'Use POST' }]);
    return json(await sender.handle(await req.json().catch(() => null)));
  } catch { return json([500, { error: 'The sender failed' }]); }
};
export const config = { path: '/api/pay' };
