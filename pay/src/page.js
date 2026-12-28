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
  if (!cfg.payRouter) throw new Error('The payment contract is not set yet (config.json).');
  const router = routerById(loadDeployments(cfg.deployments), cfg.routerId);
  const provider = new JsonRpcProvider(router.net.rpcUrl, router.net.chainId, { staticNetwork: true, batchMaxCount: 10, pollingInterval: 500 });
  const payRouters = routersOf(cfg), current = payRouters[payRouters.length - 1];
  return { cfg, router, payRouters, payRouter: current.address, v: current.v, provider, explorer: router.net.explorerUrl };
}
module.exports = { $, show, short, store, setup };
