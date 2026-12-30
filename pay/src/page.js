'use strict';
const { JsonRpcProvider } = require('ethers');
const { loadDeployments, routerById } = require('../../sdk/src/deployments');
const { routersOf } = require('./order');
const $ = (id) => document.getElementById(id);
const show = (id) => { document.querySelectorAll('main > section').forEach((s) => s.classList.toggle('on', s.id === id)); window.scrollTo(0, 0); };
const short = (a) => a.slice(0, 6) + '…' + a.slice(-4);
const store = { get(k, d) { try { const v = localStorage.getItem('latheon-pay:' + k); return v ? JSON.parse(v) : d; } catch { return d; } }, set(k, v) { try { localStorage.setItem('latheon-pay:' + k, JSON.stringify(v)); return true; } catch { return false; } } };
async function setup() {
  const cfg = await (await fetch('config.json', { cache: 'no-store' })).json();
  if (!cfg.payRouterV3) throw new Error('The payment contract is not set yet (config.json).');
  const reg = loadDeployments(cfg.deployments), router = routerById(reg, cfg.routerId);
  const provider = new JsonRpcProvider(router.net.rpcUrl, router.net.chainId, { staticNetwork: true, batchMaxCount: 60, pollingInterval: 500 });
  const payRouters = routersOf(cfg).map((r) => ({ ...r, router: routerById(reg, r.routerId) }));
  // Where money can be: the V8.1 pools (new deposits) and the V8 pools (deposited before 30 December 2026). A payment uses one of them.
  const sets = [payRouters.at(-1), payRouters.filter((r) => r.routerId === cfg.routerIdV8).at(-1)].map((r) => ({ router: r.router, payRouter: r.address, v: r.v }));
  return { cfg, router, payRouters, sets, provider, explorer: router.net.explorerUrl };
}
module.exports = { $, show, short, store, setup };
