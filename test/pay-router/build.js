'use strict';
// Compiles contracts/LatheonPayRouter.sol (same settings as the tests) into test/pay-router/LatheonPayRouter.json for deploy.html.
const fs = require('fs'), path = require('path'), { createRequire } = require('module');
const ROOT = path.resolve(__dirname, '..', '..');
const solc = createRequire(path.join(ROOT, 'test', 'native-v8', 'run.js'))('solc');
const src = (f) => ({ content: fs.readFileSync(path.join(ROOT, 'contracts', f), 'utf8').replace(/\r\n/g, '\n') });
const out = JSON.parse(solc.compile(JSON.stringify({ language: 'Solidity', sources: { 'contracts/ILatheonV8.sol': src('ILatheonV8.sol'), 'contracts/LatheonPayRouter.sol': src('LatheonPayRouter.sol') },
  settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } } })));
const errors = (out.errors || []).filter((e) => e.severity === 'error'); if (errors.length) { console.error(errors.map((e) => e.formattedMessage).join('\n')); process.exit(1); }
const c = out.contracts['contracts/LatheonPayRouter.sol'].LatheonPayRouter;
fs.writeFileSync(path.join(__dirname, 'LatheonPayRouter.json'), JSON.stringify({ contract: 'LatheonPayRouter', compiler: solc.version(), optimizer: 200, evmVersion: 'paris', abi: c.abi, bytecode: '0x' + c.evm.bytecode.object }, null, 1) + '\n');
console.log('Wrote LatheonPayRouter.json,', c.evm.bytecode.object.length / 2, 'bytes of bytecode');
