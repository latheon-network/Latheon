'use strict';
// Compiles contracts/LatheonPayRouterV2.sol (same settings as the tests) into test/pay-router/LatheonPayRouterV2.json for deploy.html.
const fs = require('fs'), path = require('path'), { createRequire } = require('module');
const ROOT = path.resolve(__dirname, '..', '..');
const solc = createRequire(path.join(ROOT, 'test', 'native-v8', 'run.js'))('solc');
const src = (f) => ({ content: fs.readFileSync(path.join(ROOT, 'contracts', f), 'utf8').replace(/\r\n/g, '\n') });
const out = JSON.parse(solc.compile(JSON.stringify({ language: 'Solidity', sources: { 'contracts/ILatheonV8.sol': src('ILatheonV8.sol'), 'contracts/LatheonPayRouterV2.sol': src('LatheonPayRouterV2.sol') },
  settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } } })));
const errors = (out.errors || []).filter((e) => e.severity === 'error'); if (errors.length) { console.error(errors.map((e) => e.formattedMessage).join('\n')); process.exit(1); }
const c = out.contracts['contracts/LatheonPayRouterV2.sol'].LatheonPayRouterV2;
fs.writeFileSync(path.join(__dirname, 'LatheonPayRouterV2.json'), JSON.stringify({ contract: 'LatheonPayRouterV2', compiler: solc.version(), optimizer: 200, evmVersion: 'paris', abi: c.abi, bytecode: '0x' + c.evm.bytecode.object }, null, 1) + '\n');
console.log('Wrote LatheonPayRouterV2.json,', c.evm.bytecode.object.length / 2, 'bytes of bytecode');
