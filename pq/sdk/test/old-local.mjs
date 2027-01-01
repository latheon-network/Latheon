// Today's V8 and V8.1 pools with their routers, compiled from contracts/ and deployed on the stand-in chain next to V9 (v9-local.mjs), and
// contracts/LatheonMoveV9.sol over all thirteen pools. Needs `npm ci` in pq/sdk/test/evm. Used by move.mjs and by the pages' tests.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ethers } from './ethers.mjs';
import { oldSdk } from '../src/old.js';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..'), tools = createRequire(path.join(ROOT, 'test', 'native-v8', 'x.js')), require = createRequire(import.meta.url);
const solc = tools('solc'), { loadDeployments, routerById } = require('../../../sdk/src/deployments.js'), { loadCircuit } = require('../../../sdk/src/prove.js'), routerSdk = require('../../../sdk/src/router.js');

export function compile(names) {
  const input = { language: 'Solidity', sources: Object.fromEntries(['ILatheonV8', ...names].map((n) => [`${n}.sol`, { content: readFileSync(path.join(ROOT, 'contracts', n + '.sol'), 'utf8') }])), settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.bytecode.linkReferences'] } } } };
  const out = JSON.parse(solc.compile(JSON.stringify(input))), errors = (out.errors ?? []).filter((e) => e.severity === 'error'); if (errors.length) throw new Error(errors[0].formattedMessage);
  return { warnings: (out.errors ?? []).map((e) => e.formattedMessage), of: (n) => { const c = out.contracts[n + '.sol'][n]; return { abi: c.abi, code: c.evm.bytecode.object, links: c.evm.bytecode.linkReferences }; } };
}
export const OLD = ['PoseidonT3', 'WithdrawVerifierV6', 'WithdrawVerifierV7', 'LatheonShieldedPoolV8Native', 'LatheonShieldedPoolV81Native', 'LatheonDistributionPoolV8Native', 'LatheonDistributionPoolV81Native', 'LatheonMoveV9'];

/** `decimals`: 12 makes a note of 10,000 cost a hundredth of a coin, for a dev chain with little money. `signer`: an ethers signer with coins. `router`: V9's deposit router, or null for today's contracts alone. Returns the old world as a page or a wallet sees it. */
export async function startOld({ signer, chainId, router, decimals = 18, log = () => {} }) {
  const c = compile(OLD), at = {};
  const deploy = async (name, args = []) => { const x = c.of(name); let code = x.code; for (const f of Object.values(x.links)) for (const [lib, places] of Object.entries(f)) for (const { start, length } of places) code = code.slice(0, start * 2) + at[lib].slice(2).toLowerCase() + code.slice((start + length) * 2); const d = await new ethers.ContractFactory(x.abi, '0x' + code, signer).deploy(...args); await d.waitForDeployment(); log(name); return d; };
  for (const n of OLD.slice(0, 3)) at[n] = await (await deploy(n)).getAddress();
  const cfg = JSON.parse(readFileSync(path.join(ROOT, 'sdk', 'deployments.json'), 'utf8')), net = cfg.networks['latheon-testnet']; net.chainId = Number(chainId); net.tokens.LTH.decimals = decimals; net.v8Verifier = at.WithdrawVerifierV6; net.v81Verifier = at.WithdrawVerifierV7;
  cfg.pools = cfg.pools.filter((p) => p.network === 'latheon-testnet' && /^v8(\.1)?-native$/.test(p.version)).sort((a, b) => b.amount - a.amount); cfg.routers = cfg.routers.filter((r) => /:v8(\.1)?$/.test(r.id)); const all = [];
  for (const [v, pool, dist, ver] of [['v8.1', 'LatheonShieldedPoolV81Native', 'LatheonDistributionPoolV81Native', 'WithdrawVerifierV7'], ['v8', 'LatheonShieldedPoolV8Native', 'LatheonDistributionPoolV8Native', 'WithdrawVerifierV6']]) {
    const list = cfg.pools.filter((p) => p.version === v + '-native'); for (const p of list) { p.address = await (await deploy(pool, [at[ver], BigInt(p.amount) * 10n ** BigInt(decimals), ethers.ZeroAddress])).getAddress(); p.deployBlock = 0; all.push(p.address); }
    const r = cfg.routers.find((x) => x.version === v); r.address = await (await deploy(dist, [list.map((p) => p.address)])).getAddress(); r.deployBlock = 0;
  }
  const mover = router ? await deploy('LatheonMoveV9', [router, all]) : null, reg = loadDeployments(cfg), v81 = routerById(reg, 'latheon-testnet:LTH:v8.1'), v8 = routerById(reg, 'latheon-testnet:LTH:v8');
  return { cfg, mover, pools: all, routers: [v81, v8], v81, v8, warnings: c.warnings, compiled: c, deploy, sdk: (provider) => oldSdk({ provider, circuit: loadCircuit }), deposit: (r, coins, o) => routerSdk.depositAny(signer, r, BigInt(coins) * 10n ** BigInt(decimals), o) };
}
