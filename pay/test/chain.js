'use strict';
// A local chain with the V8 pools, the V8 router and both payment contracts (development keys), for the tests.
const fs = require('fs'), path = require('path'), { createRequire } = require('module');
const ROOT = path.resolve(__dirname, '..', '..');
const old = createRequire(path.join(ROOT, 'test', 'native-v8', 'run.js'));
const solc = old('solc'), ganache = old('ganache');
const { JsonRpcProvider, ContractFactory, ZeroAddress, Contract } = require('ethers');
const { loadDeployments, routerById } = require('../../sdk/src/deployments');
const src = (f) => ({ content: fs.readFileSync(path.join(ROOT, 'contracts', f), 'utf8') });

async function startChain(port) {
  const out = JSON.parse(solc.compile(JSON.stringify({ language: 'Solidity', sources: { 'contracts/ILatheonV8.sol': src('ILatheonV8.sol'), 'contracts/Pool.sol': src('LatheonShieldedPoolV8Native.sol'), 'contracts/Dist.sol': src('LatheonDistributionPoolV8Native.sol'), 'contracts/PoseidonT3.sol': src('PoseidonT3.sol'), 'contracts/Ver.sol': src('WithdrawVerifierV6.sol'), 'contracts/Pay.sol': src('LatheonPayRouter.sol'), 'contracts/Pay2.sol': src('LatheonPayRouterV2.sol'), 'contracts/Link.sol': src('DiscloseLinkVerifier.sol') },
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.bytecode.linkReferences'] } } } })));
  const server = ganache.server({ logging: { quiet: true }, chain: { hardfork: 'shanghai', chainId: 60531373273 }, wallet: { deterministic: true, totalAccounts: 4, defaultBalance: 1000000 }, miner: { blockGasLimit: 60000000, defaultTransactionGasLimit: 30000000 } });
  await server.listen(port);
  const rpcUrl = 'http://127.0.0.1:' + port, provider = new JsonRpcProvider(rpcUrl), signer = await provider.getSigner(0);
  const deploy = async (f, n, args = [], libs = {}) => {
    const c = out.contracts['contracts/' + f][n]; let code = c.evm.bytecode.object; const refs = c.evm.bytecode.linkReferences;
    for (const x in refs) for (const l in refs[x]) for (const { start, length } of refs[x][l]) code = code.slice(0, start * 2) + libs[l].slice(2).toLowerCase() + code.slice((start + length) * 2);
    const x = await new ContractFactory(c.abi, '0x' + code, signer).deploy(...args); await x.waitForDeployment(); return x;
  };
  const PoseidonT3 = (await deploy('PoseidonT3.sol', 'PoseidonT3')).target, ver = await deploy('Ver.sol', 'WithdrawVerifierV6');
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'sdk', 'deployments.json'), 'utf8')), pools = [];
  for (const n of [100, 50, 10, 1]) { const p = await deploy('Pool.sol', 'LatheonShieldedPoolV8Native', [ver.target, BigInt(n) * 10n ** 18n, ZeroAddress], { PoseidonT3 }); pools.push(p.target); const e = cfg.pools.find((x) => x.id === `latheon-testnet:LTH-${n}:v8`); e.address = p.target; e.deployBlock = 0; }
  const dist = await deploy('Dist.sol', 'LatheonDistributionPoolV8Native', [pools]);
  cfg.routers.find((r) => r.id === 'latheon-testnet:LTH:v8').address = dist.target; cfg.networks['latheon-testnet'].rpcUrl = rpcUrl; cfg.networks['latheon-testnet'].v8DiscloseLinkVerifier = (await deploy('Link.sol', 'DiscloseLinkVerifier')).target;
  const pay = await deploy('Pay.sol', 'LatheonPayRouter', [dist.target]);
  const pay2 = await deploy('Pay2.sol', 'LatheonPayRouterV2', [dist.target]);
  return { payRouterV2: pay2.target, pay2, server, rpcUrl, provider, signer, cfg, router: routerById(loadDeployments(cfg), 'latheon-testnet:LTH:v8'), payRouter: pay.target, pay };
}
module.exports = { startChain, ROOT };
