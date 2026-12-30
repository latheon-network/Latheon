// Browser end-to-end test for the demo on a network whose gas coin is the pooled token (the native-coin pools
// LatheonShieldedPoolV5Native and LatheonDistributionPoolNative). A local chain with the native pools and router, next to
// an ordinary ERC-20 network, a mock wallet that does not know the native network yet, and real Groth16 proofs.
// Needs the same setup as router-e2e.js (see README.md).
//   DEMO=/path/to/demo node native-e2e.js          (V5 native pools and router)
//   V6=1 DEMO=/path/to/demo node native-e2e.js     (the same run on V6: 20-level trees, withdraw_v4, relayer and fee in the proof)
//   V7=1 DEMO=/path/to/demo node native-e2e.js     (V7: withdraw_v5, the pathIndices fix; same interface as V6)
//   V8=1 DEMO=/path/to/demo node native-e2e.js     (V8: withdraw_v6, tagged hashes, extDataHash; V7 pools next to it for
//                                                   "Move to V8", disclose_v2 and receipts; needs test/native-v8 installed)
//   V8=1 V81=1 DEMO=/path/to/demo node native-e2e.js   (the same run on V8.1: withdraw_v7, disclose_link_v2)
const GEN = process.env.V8 === '1' ? 'v8' : process.env.V7 === '1' ? 'v7' : process.env.V6 === '1' ? 'v6' : 'v5';
const V6 = GEN !== 'v5';   // relayer and fee in the proof (V6, V7 and V8); V7 only fixes the circuit
const V8 = GEN === 'v8';
const V81 = V8 && process.env.V81 === '1';   // the V8 run with the V8.1 pools, verifiers and circuits
const AMOUNTS = V81 ? [10000, 5000, 1000, 500, 100, 50, 10, 5, 1] : [100, 50, 10, 1];   // V8.1 has nine pools behind the router for any number of them
const LINK_KIND = V81 ? 'disclose_link_v2' : 'disclose_link';
const V7 = GEN === 'v7' || V8;   // in the V8 run the V7 pools are deployed too (the generation users move from)
const fs = require('fs'), path = require('path');
const { cspFor } = require('../../tools/make-headers.js');   // pages are served with the CSP of site/_headers
const NM = path.resolve(__dirname, '..', 'distribution', 'node_modules');
const req = (m) => require(path.join(NM, m));
const solc = req('solc'), ganache = req('ganache'), { ethers } = req('ethers');
let chromium; try { ({ chromium } = require('playwright')); } catch (e) { ({ chromium } = require(process.env.PLAYWRIGHT_PATH || '/usr/lib/node_modules/playwright')); }
const REPO = path.resolve(__dirname, '..', '..');
if (!process.env.DEMO) { console.log('Set DEMO to the folder that holds index.html'); process.exit(2); }
const DEMO = process.env.DEMO;
const SHOTS = process.env.SHOTS || path.join(require('os').tmpdir(), 'latheon-demo-shots'); fs.mkdirSync(SHOTS, { recursive: true });
const rd = (p) => fs.readFileSync(p, 'utf8');
const say = (...a) => console.log(...a);
const sources = {
  'contracts/V5.sol': { content: rd(REPO + '/contracts/LatheonShieldedPoolV5.sol') },
  'contracts/V5N.sol': { content: rd(REPO + '/contracts/LatheonShieldedPoolV5Native.sol') },
  'contracts/Dist.sol': { content: rd(REPO + '/contracts/LatheonDistributionPool.sol') },
  'contracts/DistN.sol': { content: rd(REPO + '/contracts/LatheonDistributionPoolNative.sol') },
  'contracts/PoseidonT3.sol': { content: rd(REPO + '/contracts/PoseidonT3.sol') },
  'contracts/Token.sol': { content: rd(REPO + '/contracts/LatheonToken.sol') },
  'contracts/VerifierV5.sol': { content: rd(REPO + '/contracts/WithdrawVerifierV3.sol') },
  'contracts/V6N.sol': { content: rd(REPO + '/contracts/LatheonShieldedPoolV6Native.sol') },
  'contracts/Dist6N.sol': { content: rd(REPO + '/contracts/LatheonDistributionPoolV6Native.sol') },
  'contracts/VerifierV4.sol': { content: rd(REPO + '/contracts/WithdrawVerifierV4.sol') },
  'contracts/V7N.sol': { content: rd(REPO + '/contracts/LatheonShieldedPoolV7Native.sol') },
  'contracts/Dist7N.sol': { content: rd(REPO + '/contracts/LatheonDistributionPoolV7Native.sol') },
  'contracts/VerifierV5c.sol': { content: rd(REPO + '/contracts/WithdrawVerifierV5.sol') },
};
const imp = (p) => { const f = path.join(NM, p); return fs.existsSync(f) ? { contents: rd(f) } : { error: 'nf ' + p }; };
say('Compiling…');
const out = JSON.parse(solc.compile(JSON.stringify({ language: 'Solidity', sources, settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.bytecode.linkReferences'] } } } }), { import: imp }));
if ((out.errors || []).some((e) => e.severity === 'error')) { say(out.errors.filter((e) => e.severity === 'error').map((e) => e.formattedMessage).join('\n')); process.exit(1); }
const K = (f, n) => out.contracts['contracts/' + f][n];
// V8 contracts pin solc 0.8.39 (taken from test/native-v8, which installs it)
let out8 = null;
if (V8) {
  const solc8 = require(path.join(REPO, 'test', 'native-v8', 'node_modules', 'solc'));
  const s8 = {}; for (const f of ['ILatheonV8.sol', 'PoseidonT3.sol', 'LatheonShieldedPoolV8Native.sol', 'LatheonDistributionPoolV8Native.sol', 'WithdrawVerifierV6.sol', 'DiscloseVerifierV2.sol', 'DiscloseLinkVerifier.sol', 'LatheonShieldedPoolV81Native.sol', 'WithdrawVerifierV7.sol', 'DiscloseLinkVerifierV2.sol', 'LatheonDistributionPoolV81Native.sol']) s8[f] = { content: rd(REPO + '/contracts/' + f) };
  out8 = JSON.parse(solc8.compile(JSON.stringify({ language: 'Solidity', sources: s8, settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.bytecode.linkReferences'] } } } })));
  if ((out8.errors || []).some((e) => e.severity === 'error')) { say(out8.errors.filter((e) => e.severity === 'error').map((e) => e.formattedMessage).join('\n')); process.exit(1); }
}
const K8 = (f, n) => out8.contracts[f][n];
const C = {
  Pool5: K('V5.sol', 'LatheonShieldedPoolV5'), Pool5N: K('V5N.sol', 'LatheonShieldedPoolV5Native'),
  Dist: K('Dist.sol', 'LatheonDistributionPool'), DistN: K('DistN.sol', 'LatheonDistributionPoolNative'),
  Poseidon: K('PoseidonT3.sol', 'PoseidonT3'), Token: K('Token.sol', 'LatheonToken'), Ver5: K('VerifierV5.sol', 'Groth16Verifier'),
  Pool6N: K('V6N.sol', 'LatheonShieldedPoolV6Native'), Dist6N: K('Dist6N.sol', 'LatheonDistributionPoolV6Native'), Ver4: K('VerifierV4.sol', 'WithdrawVerifierV4'),
  Pool7N: K('V7N.sol', 'LatheonShieldedPoolV7Native'), Dist7N: K('Dist7N.sol', 'LatheonDistributionPoolV7Native'), Ver5c: K('VerifierV5c.sol', 'WithdrawVerifierV5'),
};
if (V8) Object.assign(C, { Pool8N: V81 ? K8('LatheonShieldedPoolV81Native.sol', 'LatheonShieldedPoolV81Native') : K8('LatheonShieldedPoolV8Native.sol', 'LatheonShieldedPoolV8Native'), Dist8N: V81 ? K8('LatheonDistributionPoolV81Native.sol', 'LatheonDistributionPoolV81Native') : K8('LatheonDistributionPoolV8Native.sol', 'LatheonDistributionPoolV8Native'),
  Ver6: V81 ? K8('WithdrawVerifierV7.sol', 'WithdrawVerifierV7') : K8('WithdrawVerifierV6.sol', 'WithdrawVerifierV6'), Disc2: K8('DiscloseVerifierV2.sol', 'DiscloseVerifierV2'), Link: V81 ? K8('DiscloseLinkVerifierV2.sol', 'DiscloseLinkVerifierV2') : K8('DiscloseLinkVerifier.sol', 'DiscloseLinkVerifier'), Poseidon8: K8('PoseidonT3.sol', 'PoseidonT3') });
// The V8.1 run also has the closed V8 generation next to it: change of old QR payments can be there (tests G1-G6).
if (V81) Object.assign(C, { OldPool: K8('LatheonShieldedPoolV8Native.sol', 'LatheonShieldedPoolV8Native'), OldDist: K8('LatheonDistributionPoolV8Native.sol', 'LatheonDistributionPoolV8Native'), OldVer: K8('WithdrawVerifierV6.sol', 'WithdrawVerifierV6'), OldLink: K8('DiscloseLinkVerifier.sol', 'DiscloseLinkVerifier') });
const linked = (c, libs) => { let code = c.evm.bytecode.object; const refs = c.evm.bytecode.linkReferences; for (const f in refs) for (const l in refs[f]) for (const { start, length } of refs[f][l]) code = code.slice(0, start * 2) + libs[l].slice(2).toLowerCase() + code.slice(start * 2 + length * 2); return code; };
// The native network uses the Latheon test chain's real chainId; the wallet does not know it until the demo adds it.
const CHAINS = { 'ethereum-sepolia': { id: 11155111, hex: '0xaa36a7' }, 'latheon-testnet': { id: 60531373273, hex: '0xe17f374d9' } };
const E18 = 10n ** 18n;
const ERC20 = ['function balanceOf(address) view returns (uint256)'];
const FAUCET_PAGE = 'https://explorer.testnet.latheon.test/faucet';
const RELAY = 'https://relay.test/relay/api';
const PROOF_T = 'tuple(uint256[2] pA, uint256[2][2] pB, uint256[2] pC)';
const RELAY_POOL = V8 ? [`function withdraw(${PROOF_T} proof, uint256 root, uint256 nullifierHash, tuple(address recipient, address relayer, uint256 fee, bytes32 paymentRef, uint256 destChainId) ext)`] : V6 ? ['function withdraw(uint256[2] _pA, uint256[2][2] _pB, uint256[2] _pC, uint256 root, uint256 nullifierHash, address recipient, address relayer, uint256 fee)']
  : ['function withdraw(uint256[2] _pA, uint256[2][2] _pB, uint256[2] _pC, uint256 root, uint256 nullifierHash, address recipient)'];
const RELAY_ROUTER = V8 ? [`function withdrawMany(tuple(uint256 pool, ${PROOF_T} proof, uint256 root, uint256 nullifierHash, uint256 fee, bytes32 paymentRef)[] items, address recipient, address relayer) returns (uint256 paid)`] : V6 ? ['function withdrawMany((uint256 pool, uint256[2] pA, uint256[2][2] pB, uint256[2] pC, uint256 root, uint256 nullifierHash, uint256 fee)[] items, address recipient, address relayer)']
  : ['function withdrawMany((uint256 pool, uint256[2] pA, uint256[2][2] pB, uint256[2] pC, uint256 root, uint256 nullifierHash)[] items, address recipient)'];

(async () => {
  const results = []; const rec = (n, ok, note) => { results.push([n, ok]); say((ok ? 'PASS ' : 'FAIL ') + n + (note ? '   [' + note + ']' : '')); };
  let browser, page; const consoleMsgs = [], pageErrors = [];
  try {
    const providers = {}, eth = {}, dep = {};
    for (const [k, c] of Object.entries(CHAINS)) {
      providers[k] = ganache.provider({ logging: { quiet: true }, chain: { chainId: c.id, networkId: c.id, hardfork: 'shanghai' }, wallet: { deterministic: true, defaultBalance: 100000 }, miner: { blockGasLimit: 60000000 } });
      eth[k] = new ethers.BrowserProvider(providers[k]);
    }
    const accounts = await providers['ethereum-sepolia'].request({ method: 'eth_accounts', params: [] });
    // fresh recipients with no coin at all (the demo pays them out of the pool)
    const fresh = (i) => ethers.getAddress(ethers.dataSlice(ethers.keccak256(ethers.toUtf8Bytes('native-e2e-recipient-' + i)), 12));
    for (const k of Object.keys(CHAINS)) {
      const s = await eth[k].getSigner(0), me = await s.getAddress();
      const d = async (c, args = [], libs = {}) => { const f = new ethers.ContractFactory(c.abi, '0x' + linked(c, libs), s); const x = await f.deploy(...args); const rc = await x.deploymentTransaction().wait(); return { c: x, addr: await x.getAddress(), block: rc.blockNumber }; };
      const lib = await d(C.Poseidon), libs = { PoseidonT3: lib.addr };
      const ver5 = await d(k === 'latheon-testnet' && V7 ? C.Ver5c : k === 'latheon-testnet' && V6 ? C.Ver4 : C.Ver5);
      const pools = {}, ps = [];
      if (k === 'latheon-testnet' && V8) {
        // V8 (the default) and V7 (to move from), each with its own verifier; ids: LTH-<n> for V8, LTH-<n>:v7 for V7
        const lib8 = await d(C.Poseidon8), libs8 = { PoseidonT3: lib8.addr };
        const ver6 = await d(C.Ver6), disc2 = await d(C.Disc2), link = await d(C.Link);
        const ps7 = [], pools7 = {};
        for (const a of AMOUNTS) { const p = await d(C.Pool8N, [ver6.addr, BigInt(a) * E18, ethers.ZeroAddress], libs8); pools['LTH-' + a] = p; ps.push(p.addr); }
        for (const a of [100, 50, 10, 1]) { const p = await d(C.Pool7N, [ver5.addr, BigInt(a) * E18], libs); pools7['LTH-' + a] = p; ps7.push(p.addr); }
        dep[k] = { ver5, ver6, disc2, link, pools, pools7, router: await d(C.Dist8N, [ps]), router7: await d(C.Dist7N, [ps7]) };
        if (V81) {
          const o = dep[k].old = { ver: await d(C.OldVer), link: await d(C.OldLink), pools: {} }, psO = [];
          for (const a of [100, 50, 10, 1]) { const p = await d(C.OldPool, [o.ver.addr, BigInt(a) * E18, ethers.ZeroAddress], libs8); o.pools['LTH-' + a] = p; psO.push(p.addr); }
          o.router = await d(C.OldDist, [psO]);
        }
      } else if (k === 'latheon-testnet') {
        for (const a of [100, 50, 10, 1]) { const p = await d(V7 ? C.Pool7N : V6 ? C.Pool6N : C.Pool5N, [ver5.addr, BigInt(a) * E18], libs); pools['LTH-' + a] = p; ps.push(p.addr); }
        dep[k] = { ver5, pools, router: await d(V7 ? C.Dist7N : V6 ? C.Dist6N : C.DistN, [ps]) };
      } else {
        const lth = await d(C.Token, [me]);
        for (const a of [100, 50, 10, 1]) { const p = await d(C.Pool5, [lth.addr, ver5.addr, BigInt(a) * E18], libs); pools['LTH-' + a] = p; ps.push(p.addr); }
        dep[k] = { ver5, pools, lth, router: await d(C.Dist, [lth.addr, ps]) };
      }
      say('  ' + k + ': 4 pools and a router deployed');
    }
    const net = (k, extra) => Object.assign({ name: k === 'latheon-testnet' ? 'Latheon Testnet' : 'Ethereum Sepolia', chainId: CHAINS[k].id, chainIdHex: CHAINS[k].hex,
      rpcUrl: 'https://rpc.' + k + '.test', explorerUrl: 'https://explorer.' + k + '.test', v5Verifier: dep[k].ver5.addr, discloseVerifier: dep[k].ver5.addr }, k === 'latheon-testnet' && V8 ?
      { v7Verifier: dep[k].ver5.addr, v8Verifier: dep[k].ver6.addr, v8DiscloseVerifier: dep[k].disc2.addr, v8DiscloseLinkVerifier: dep[k].link.addr, ...(V81 ? { v81Verifier: dep[k].ver6.addr, v81DiscloseLinkVerifier: dep[k].link.addr, v8Verifier: dep[k].old.ver.addr, v8DiscloseLinkVerifier: dep[k].old.link.addr } : {}) } : k === 'latheon-testnet' && V7 ? { v7Verifier: dep[k].ver5.addr } : k === 'latheon-testnet' && V6 ? { v6Verifier: dep[k].ver5.addr } : {}, extra);
    const cfg = {
      schema: 1, generated: 'test',
      networks: {
        'ethereum-sepolia': net('ethereum-sepolia', { tokens: { LTH: { address: dep['ethereum-sepolia'].lth.addr, decimals: 18 } } }),
        'latheon-testnet': net('latheon-testnet', {
          nativeCurrency: { name: 'LTH (test)', symbol: 'LTH', decimals: 18 }, relayer: RELAY,
          tokens: { LTH: { address: ethers.ZeroAddress, decimals: 18, native: true, faucetPage: FAUCET_PAGE } },
        }),
      },
      pools: [], routers: [],
    };
    for (const k of Object.keys(CHAINS)) {
      for (const a of (k === 'latheon-testnet' ? AMOUNTS : [100, 50, 10, 1])) { const p = dep[k].pools['LTH-' + a]; cfg.pools.push({ id: k + ':LTH-' + a, network: k, version: k === 'latheon-testnet' ? (V81 ? 'v8.1-native' : V8 ? 'v8-native' : V7 ? 'v7-native' : V6 ? 'v6-native' : 'v5-native') : 'v5', token: 'LTH', amount: a, address: p.addr, deployBlock: p.block }); }
      cfg.routers.push({ id: k + ':LTH', network: k, token: 'LTH', native: k === 'latheon-testnet' || undefined, version: k === 'latheon-testnet' ? (V81 ? 'v8.1' : V8 ? 'v8' : V7 ? 'v7' : V6 ? 'v6' : undefined) : undefined, address: dep[k].router.addr, deployBlock: dep[k].router.block });
      if (k === 'latheon-testnet' && V8) {
        for (const a of [100, 50, 10, 1]) { const p = dep[k].pools7['LTH-' + a]; cfg.pools.push({ id: k + ':LTH-' + a + ':v7', network: k, version: 'v7-native', token: 'LTH', amount: a, address: p.addr, deployBlock: p.block }); }
        cfg.routers.push({ id: k + ':LTH:v7', network: k, token: 'LTH', native: true, version: 'v7', address: dep[k].router7.addr, deployBlock: dep[k].router7.block });
        if (V81) {
          for (const a of [100, 50, 10, 1]) { const p = dep[k].old.pools['LTH-' + a]; cfg.pools.push({ id: k + ':LTH-' + a + ':v8', network: k, version: 'v8-native', token: 'LTH', amount: a, address: p.addr, deployBlock: p.block, supersededBy: 'v8.1' }); }
          cfg.routers.push({ id: k + ':LTH:v8', network: k, token: 'LTH', native: true, version: 'v8', address: dep[k].old.router.addr, deployBlock: dep[k].old.router.block, supersededBy: 'v8.1' });
        }
      }
    }
    const cfgJson = JSON.stringify(cfg);
    // a stand-in for the network's relayer: sends what it is given from its own account (index 3)
    const relayed = [];
    const relaySigner = await eth['latheon-testnet'].getSigner(3), relayAddr = await relaySigner.getAddress();
    // Stale-root drill: when floodNext names a pool, the next relayed withdrawal first gets HIST deposits into that pool
    // (random commitments from account 4), so the pool forgets the root the proof was made against and refuses it with
    // "Unknown root". The demo must make a new proof and succeed on its own.
    const HIST = V8 ? 5 : V6 ? 100 : 30, FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
    let floodNext = null, relayCalls = 0;
    const flooder = await eth['latheon-testnet'].getSigner(4);
    async function flood(poolAddr, amount) {
      const c = new ethers.Contract(poolAddr, ['function deposit(uint256 commitment) payable'], flooder);
      for (let i = 0; i < HIST; i++) await (await c.deposit(BigInt(ethers.hexlify(ethers.randomBytes(32))) % FIELD, { value: amount })).wait();
    }
    // Delayed sending ("delay": {withinSeconds}): the stand-in holds the request until the test calls relayDue().
    const held = new Map(); let heldSeq = 0;
    // the stand-in relays V8 and V7 alike, telling them apart by the request's shape (as the real relayer tells them by address)
    const R7_POOL = ['function withdraw(uint256[2] _pA, uint256[2][2] _pB, uint256[2] _pC, uint256 root, uint256 nullifierHash, address recipient, address relayer, uint256 fee)'];
    const R7_ROUTER = ['function withdrawMany((uint256 pool, uint256[2] pA, uint256[2][2] pB, uint256[2] pC, uint256 root, uint256 nullifierHash, uint256 fee)[] items, address recipient, address relayer)'];
    const heldCall = (b, many) => { const Z = ethers.ZeroAddress;
      if (V8 && many && Array.isArray(b.items) && b.items[0] && b.items[0].length === 6) return [new ethers.Contract(b.router, RELAY_ROUTER, relaySigner), 'withdrawMany', [b.items, b.recipient, b.relayer || Z]];
      if (V8 && !many && b.paymentRef) return [new ethers.Contract(b.pool, RELAY_POOL, relaySigner), 'withdraw', [[b.pA, b.pB, b.pC], b.root, b.nullifierHash, [b.recipient, b.relayer || Z, b.fee || 0, b.paymentRef, b.destChainId]]];
      if (V8) return many ? [new ethers.Contract(b.router, R7_ROUTER, relaySigner), 'withdrawMany', [b.items, b.recipient, b.relayer || Z]] : [new ethers.Contract(b.pool, R7_POOL, relaySigner), 'withdraw', [b.pA, b.pB, b.pC, b.root, b.nullifierHash, b.recipient, b.relayer || Z, b.fee || 0]];
      return many ? [new ethers.Contract(b.router, RELAY_ROUTER, relaySigner), 'withdrawMany', [b.items, b.recipient, ...(V6 ? [b.relayer || Z] : [])]]
      : [new ethers.Contract(b.pool, RELAY_POOL, relaySigner), 'withdraw', [b.pA, b.pB, b.pC, b.root, b.nullifierHash, b.recipient, ...(V6 ? [b.relayer || Z, b.fee || 0] : [])]]; };
    async function relayDue() { for (const x of held.values()) if (x.state === 'waiting') { try { const [c, fn, args] = heldCall(x.body, x.many); const tx = await c[fn](...args); await tx.wait(); relayed.push(tx.hash); x.state = 'sent'; x.tx = tx.hash; } catch (e) { x.state = 'failed'; x.error = String(e.reason || e.shortMessage || e.message).slice(0, 100); } } }
    async function relayRoute(route) {
      const h = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS' };
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: h });
      const url = route.request().url();
      const sm = /\/scheduled\/([0-9a-f]{32})$/.exec(url);
      if (sm) { const x = held.get(sm[1]); if (!x) return route.fulfill({ status: 404, contentType: 'application/json', headers: h, body: JSON.stringify({ error: 'No such delayed withdrawal.' }) });
        if (route.request().method() === 'DELETE' && x.state === 'waiting') x.state = 'cancelled';
        return route.fulfill({ status: 200, contentType: 'application/json', headers: h, body: JSON.stringify(Object.assign({ state: x.state, notAfter: x.notAfter }, x.tx ? { tx: x.tx } : {}, x.error ? { error: x.error } : {})) }); }
      const b = JSON.parse(route.request().postData() || '{}');
      if (b.delay) {
        try { const [c, fn, args] = heldCall(b, url.endsWith('/withdrawMany')); await c[fn].staticCall(...args); }
        catch (e) { return route.fulfill({ status: 400, contentType: 'application/json', headers: h, body: JSON.stringify({ error: 'Refused before sending (the chain would reject it): ' + (e.reason || e.shortMessage || e.message) }) }); }
        const id = (++heldSeq).toString(16).padStart(32, '0'), notAfter = new Date(Date.now() + b.delay.withinSeconds * 1000).toISOString();
        held.set(id, { body: b, many: url.endsWith('/withdrawMany'), state: 'waiting', notAfter, within: b.delay.withinSeconds });
        return route.fulfill({ status: 202, contentType: 'application/json', headers: h, body: JSON.stringify({ scheduled: true, id, notAfter }) });
      }
      relayCalls++;
      if (floodNext) { const f = floodNext; floodNext = null; await flood(f.addr, f.amount); }
      try {
        const [c, fn, args] = heldCall(b, url.endsWith('/withdrawMany'));
        try { await c[fn].staticCall(...args); } catch (e) { throw new Error('Refused before sending (the chain would reject it): ' + (e.reason || e.shortMessage || e.message)); }   // as the real relayer does
        const tx = await c[fn](...args);
        const rc = await tx.wait(); relayed.push(tx.hash);
        return route.fulfill({ status: 200, contentType: 'application/json', headers: h, body: JSON.stringify({ tx: tx.hash, gasUsed: rc.gasUsed.toString() }) });
      } catch (e) { return route.fulfill({ status: 400, contentType: 'application/json', headers: h, body: JSON.stringify({ error: (e.message || e.shortMessage).slice(0, 160) }) }); }
    }

    browser = await chromium.launch();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
    page = await ctx.newPage();
    page.on('console', (m) => consoleMsgs.push(m.type() + ': ' + m.text().slice(0, 300)));
    page.on('pageerror', (e) => pageErrors.push(e.message));
    let current = 'ethereum-sepolia';
    const known = new Set(['ethereum-sepolia']); const added = [];
    await page.exposeFunction('__rpc', async (method, paramsJson) => {
      const params = JSON.parse(paramsJson || '[]');
      try {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return JSON.stringify({ result: [accounts[0]] });
        if (method === 'eth_chainId') return JSON.stringify({ result: CHAINS[current].hex });
        if (method === 'net_version') return JSON.stringify({ result: String(CHAINS[current].id) });
        if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') {
          const k = Object.keys(CHAINS).find((x) => CHAINS[x].hex === String(params[0].chainId).toLowerCase());
          if (method === 'wallet_addEthereumChain') { added.push(params[0]); if (k) known.add(k); }
          if (!k || !known.has(k)) return JSON.stringify({ error: { code: 4902, message: 'Unrecognized chain ID' } });
          current = k; return JSON.stringify({ result: null });
        }
        return JSON.stringify({ result: await providers[current].request({ method, params }) });
      } catch (e) { return JSON.stringify({ error: { code: e.code || -32000, message: e.message || String(e) } }); }
    });
    await page.addInitScript(() => { window.ethereum = { isMetaMask: true, request: async ({ method, params }) => { const r = JSON.parse(await window.__rpc(method, JSON.stringify(params || []))); if (r.error) { const e = new Error(r.error.message); e.code = r.error.code; throw e; } return r.result; }, on() {}, removeListener() {} }; });
    const V3 = REPO + '/circuits/build/withdraw_v3/', V4 = REPO + '/circuits/build/withdraw_v4/', V5c = REPO + '/circuits/build/withdraw_v5/';
    const CB = 'https://cdn.jsdelivr.net/gh/latheon-network/latheon@main/circuits/build/', B = REPO + '/circuits/build/';
    const FILES = {
      ...Object.fromEntries(['withdraw_v7', 'disclose_link_v2'].flatMap((c) => [c + '/' + c + '.wasm', c + '/' + c + '_final.zkey']).map((f) => [CB + f, B + f])),
      [CB + 'withdraw_v6/withdraw_v6.wasm']: B + 'withdraw_v6/withdraw_v6.wasm', [CB + 'withdraw_v6/withdraw_v6_final.zkey']: B + 'withdraw_v6/withdraw_v6_final.zkey',
      [CB + 'disclose_v2/disclose_v2.wasm']: B + 'disclose_v2/disclose_v2.wasm', [CB + 'disclose_v2/disclose_v2_final.zkey']: B + 'disclose_v2/disclose_v2_final.zkey',
      [CB + 'disclose_link/disclose_link.wasm']: B + 'disclose_link/disclose_link.wasm', [CB + 'disclose_link/disclose_link_final.zkey']: B + 'disclose_link/disclose_link_final.zkey',
      [CB + 'disclose/disclose.wasm']: B + 'disclose/disclose.wasm', [CB + 'disclose/disclose_final.zkey']: B + 'disclose/disclose_final.zkey',
      'https://cdn.jsdelivr.net/gh/latheon-network/latheon@main/circuits/build/withdraw_v5/withdraw_v5.wasm': V5c + 'withdraw_v5.wasm',
      'https://cdn.jsdelivr.net/gh/latheon-network/latheon@main/circuits/build/withdraw_v5/withdraw_v5_final.zkey': V5c + 'withdraw_v5_final.zkey',
      'https://cdn.jsdelivr.net/gh/latheon-network/latheon@main/circuits/build/withdraw_v4/withdraw_v4.wasm': V4 + 'withdraw_v4.wasm',
      'https://cdn.jsdelivr.net/gh/latheon-network/latheon@main/circuits/build/withdraw_v4/withdraw_v4_final.zkey': V4 + 'withdraw_v4_final.zkey',
      'https://cdn.jsdelivr.net/gh/latheon-network/latheon@main/circuits/build/withdraw_v3/withdraw_v3.wasm': V3 + 'withdraw_v3.wasm',
      'https://cdn.jsdelivr.net/gh/latheon-network/latheon@main/circuits/build/withdraw_v3/withdraw_v3_final.zkey': V3 + 'withdraw_v3_final.zkey',
    };
    const BUNDLES = { 'https://esm.run/ethers': 'ethers', 'https://esm.run/poseidon-lite': 'poseidon', 'https://esm.run/snarkjs': 'snarkjs' };
    const cors = { 'access-control-allow-origin': '*' };
    const routeAll = async (route) => {
      const url = route.request().url();
      if (url.split('?')[0] === 'https://latheon.test/demo/') { const html = rd(DEMO + '/index.html'); return route.fulfill({ status: 200, contentType: 'text/html', headers: { 'content-security-policy': cspFor(html, cfg) }, body: html }); }
      if (url.startsWith('https://latheon.test/demo/vendor/')) return route.fulfill({ status: 200, contentType: 'application/javascript', body: rd(DEMO + '/vendor/' + url.split('/').pop()) });
      if (url === 'https://latheon.test/demo/deployments.json') return route.fulfill({ status: 200, contentType: 'application/json', body: cfgJson });
      if (BUNDLES[url]) return route.fulfill({ status: 200, contentType: 'application/javascript', headers: cors, body: rd(__dirname + '/bundles/' + BUNDLES[url] + '.mjs') });
      const fk = url.replace(/latheon@[0-9a-f]{40}\//, 'latheon@main/');   // the demo pins circuits to a commit
      if (FILES[fk]) return route.fulfill({ status: 200, contentType: 'application/octet-stream', headers: cors, body: fs.readFileSync(FILES[fk]) });
      if (url.startsWith(RELAY + '/')) return relayRoute(route);
      const rk = Object.entries(cfg.networks).find(([, n]) => url.startsWith(n.rpcUrl));
      if (rk) {
        const h = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' };
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: h });
        const body = JSON.parse(route.request().postData() || '{}');
        const one = async (q) => { try { return { jsonrpc: '2.0', id: q.id, result: await providers[rk[0]].request({ method: q.method, params: q.params }) }; } catch (e) { return { jsonrpc: '2.0', id: q.id, error: { code: e.code || -32000, message: e.message } }; } };
        const outp = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
        return route.fulfill({ status: 200, contentType: 'application/json', headers: h, body: JSON.stringify(outp) });
      }
      return route.abort();
    };
    await page.route('**/*', routeAll);

    const N = 'latheon-testnet';
    const waitText = (sel, re, ms = 240000) => page.waitForFunction(([s, r]) => new RegExp(r).test((document.querySelector(s) || {}).textContent || ''), [sel, re.source], { timeout: ms });
    const coin = (who) => eth[N].getBalance(who);
    const poolCoin = (a) => eth[N].getBalance(dep[N].pools['LTH-' + a].addr);
    const pickNT = async (n, tok) => { await page.click('#tab-deposit'); await page.click('#depMode-fixed'); await page.selectOption('#netSelect', n); await page.selectOption('#tokSelect', tok); await page.waitForTimeout(500); };
    const stepTexts = (id) => page.$$eval('#' + id + ' li span:first-child', (els) => els.map((e) => e.textContent.trim()));

    await page.goto('https://latheon.test/demo/?fixed=1');
    await waitText('#poolInfo', /contract 0x/, 60000);
    const nets = await page.$$eval('#netSelect option', (o) => o.map((x) => x.value).join());
    rec('N0. Both networks listed; native pools (v5-native) are accepted as V5 pools', nets === 'ethereum-sepolia,latheon-testnet' && !pageErrors.length, nets);
    await page.click('#connectBtn'); await waitText('#walletStatus', /Connected to/, 60000);
    rec('N1. ERC-20 network: gas-coin row shown as "ETH balance (gas)"', await page.isVisible('#gasRow') && /ETH balance \(gas\)/.test(await page.textContent('#gasLabelOut')), await page.textContent('#gasLabelOut'));

    await pickNT(N, 'LTH'); await page.selectOption('#poolSelect', N + ':LTH-10'); await page.waitForTimeout(500);
    const fnote = (await page.textContent('#externalFaucetNote')).replace(/\s+/g, ' ').trim();
    rec('N2. Native network: faucet note points to the faucet page', /faucet page/.test(fnote) && (await page.getAttribute('#externalFaucetLink', 'href')) === FAUCET_PAGE, fnote.slice(0, 80));

    // ---- fixed pool: deposit 10 LTH with msg.value, no approve; the wallet first has to add the network
    const before = await coin(accounts[0]);
    await page.click('#depositBtn');
    await page.waitForFunction(() => { const e = document.getElementById('noteText'); return e && e.textContent.trim(); }, null, { timeout: 240000 });
    const note = (await page.textContent('#noteText')).trim();
    const add = added.find((p) => p.chainId === CHAINS[N].hex);
    rec('N3. The wallet was asked to add the network with LTH as its own coin', !!add && add.nativeCurrency && add.nativeCurrency.symbol === 'LTH' && add.rpcUrls[0] === cfg.networks[N].rpcUrl, add ? JSON.stringify(add.nativeCurrency) : 'not added');
    const steps = await stepTexts('depSteps');
    rec('N4. Deposit steps say "Check the pool" and "No approval needed"', steps[0] === 'Check the pool' && /No approval needed/.test(steps[1]), steps.join(' | '));
    const after = await coin(accounts[0]);
    rec('N5. Deposit 10 LTH: the pool holds 10 LTH, the wallet paid 10 LTH plus gas, note names the native pool',
      (await poolCoin(10)) === 10n * E18 && before - after > 10n * E18 && before - after < 10n * E18 + E18 / 10n && note.startsWith('latheon-v5:' + CHAINS[N].id + ':' + dep[N].pools['LTH-10'].addr + ':'), ethers.formatEther(before - after) + ' LTH spent');
    rec('N6. The token row shows the wallet\'s LTH; the separate gas row is hidden', !(await page.isVisible('#gasRow')) && /LTH balance/.test(await page.textContent('#tokenLabelOut')) && /LTH$/.test((await page.textContent('#tokenOut')).trim()), (await page.textContent('#tokenOut')).trim());

    const r1 = fresh(1);
    await page.click('#tab-withdraw'); await page.click('#wdMode-one');
    await page.evaluate(() => { document.getElementById('withdrawStatus').textContent = ''; });
    const relayShown = await page.isVisible('#relayRow') && await page.isChecked('#useRelay');
    await page.uncheck('#useRelay');   // this one from the connected wallet; the relayer is tested below
    await page.fill('#noteInput', note); await page.fill('#recipientInput', r1); await page.click('#withdrawBtn');
    await waitText('#withdrawStatus', /Withdrawal successful|Failed/);
    rec('N7. The note withdrawn to an empty address from the wallet (relayer box unticked): it now holds exactly 10 LTH, the pool 0',
      relayShown && (await coin(r1)) === 10n * E18 && (await poolCoin(10)) === 0n && relayed.length === 0, (await page.textContent('#withdrawStatus')).trim().slice(0, 70));
    await page.check('#useRelay');

    // ---- router: any amount in one transaction with msg.value, then withdraw by amount and master key
    await page.click('#tab-deposit');
    if (await page.locator('#noteSavedChk').count()) await page.check('#noteSavedChk');   // the demo waits until the last note is saved
    await page.click('#depMode-any');
    if (await page.locator('#keySavedChk').count()) { const c = page.locator('#keySavedChk'); if (!(await c.isChecked())) await c.check(); }
    await page.fill('#daAmount', '161'); await page.check('input[name="daRound"][value="exact"]'); await page.waitForTimeout(200);
    const prev = (await page.textContent('#daPreview')).trim();
    await page.click('#daDepositBtn');
    await page.waitForFunction(() => { const e = document.getElementById('masterText'); return e && e.textContent.trim(); }, null, { timeout: 240000 });
    const key = (await page.textContent('#masterText')).trim();
    const dsteps = await stepTexts('depAnySteps');
    const pc = [await poolCoin(100), await poolCoin(50), await poolCoin(10), await poolCoin(1)];
    rec('N8. Router deposit of 161: 1×100 + 1×50 + 1×10 + 1×1 in the pools, router holds nothing, no approval step',
      /1×100 \+ 1×50 \+ 1×10 \+ 1×1/.test(prev) && pc.join() === [100n, 50n, 10n, 1n].map((x) => (x * E18).toString()).join() && (await eth[N].getBalance(dep[N].router.addr)) === 0n && /No approval needed/.test(dsteps[1]),
      dsteps[1] + ' / ' + prev.slice(0, 60));
    rec('N9. Master key names the native router on the Latheon chainId', key.startsWith('latheon-master:' + CHAINS[N].id + ':' + dep[N].router.addr + ':'), key.slice(0, 50) + '…');
    const r2 = fresh(2);
    await page.click('#tab-withdraw'); await page.click('#wdMode-any');
    await page.fill('#waKey', key); await page.fill('#waAmount', '161'); await page.fill('#waRecipient', r2);
    await page.click('#waFindBtn'); await page.waitForFunction(() => !document.getElementById('waFindBtn').disabled, null, { timeout: 120000 });
    const userBefore10 = await coin(accounts[0]);
    floodNext = { addr: dep[N].pools['LTH-1'].addr, amount: E18 }; const calls10 = relayCalls;
    await page.click('#waGoBtn'); await waitText('#waStatus', /Withdrawn|Failed/, 1200000);   // includes the stale-root drill (HIST deposits)
    const ws = (await page.textContent('#waStatus')).trim();
    const tx10 = relayed.length ? await eth[N].getTransaction(relayed[relayed.length - 1]) : null;
    rec('N10. Withdraw 161 by amount and key through the relayer: the empty address holds exactly 161 LTH, the transaction comes from the relayer, the user paid nothing',
      /Withdrawn 161 LTH/.test(ws) && (await coin(r2)) === 161n * E18 && tx10 && tx10.from === relayAddr && (await coin(accounts[0])) === userBefore10, ws.slice(0, 70));
    const log10 = await page.textContent('#log');
    if (V8) rec(`N16. V8 keeps every root: ${HIST} deposits landed in the 1 LTH pool between proving and sending, and the first attempt paid`,
      !/no longer knows the root/.test(log10) && relayCalls - calls10 === 1 && (await coin(r2)) === 161n * E18, 'relayer calls ' + (relayCalls - calls10));
    else rec(`N16. Router withdrawal survives a stale root: ${HIST} deposits landed in the 1 LTH pool between proving and sending, the relayer was refused once ("Unknown root"), the demo made new proofs and the second attempt paid`,
      /no longer knows the root/.test(log10) && relayCalls - calls10 === 2 && (await coin(r2)) === 161n * E18, 'relayer calls ' + (relayCalls - calls10));

    // ---- a visitor with NO wallet at all withdraws a note through the relayer
    await page.click('#tab-deposit'); await page.click('#depMode-any');
    if (await page.locator('#keySavedChk').count() && !(await page.isChecked('#keySavedChk'))) await page.check('#keySavedChk');   // the demo waits until the master key is saved
    await page.click('#depMode-fixed');
    if (await page.locator('#noteSavedChk').count() && !(await page.isChecked('#noteSavedChk'))) await page.check('#noteSavedChk');
    await page.selectOption('#poolSelect', N + ':LTH-1'); await page.waitForTimeout(400);
    const oldNote = (await page.textContent('#noteText')).trim();
    await page.click('#depositBtn');
    await page.waitForFunction((o) => { const e = document.getElementById('noteText'); return e && e.textContent.trim() && e.textContent.trim() !== o; }, oldNote, { timeout: 240000 });
    const note2 = (await page.textContent('#noteText')).trim();
    const page2 = await ctx.newPage(); const errs2 = []; page2.on('pageerror', (e) => errs2.push(e.message));
    await page2.route('**/*', routeAll);   // same files and endpoints, and no wallet injected at all
    await page2.goto('https://latheon.test/demo/?fixed=1'); await page2.waitForFunction(() => /contract 0x/.test(document.getElementById('poolInfo').textContent), null, { timeout: 60000 });
    await page2.click('#tab-withdraw'); await page2.click('#wdMode-one');
    const r3 = fresh(3);
    await page2.fill('#noteInput', note2); await page2.fill('#recipientInput', r3);
    const enabledNoWallet = !(await page2.isDisabled('#withdrawBtn'));
    floodNext = { addr: dep[N].pools['LTH-1'].addr, amount: E18 }; const calls15 = relayCalls;
    await page2.click('#withdrawBtn'); await page2.waitForFunction(() => /Withdrawal successful|Failed/.test(document.getElementById('withdrawStatus').textContent), null, { timeout: 1200000 });
    const st2 = (await page2.textContent('#withdrawStatus')).trim(); const steps2 = await page2.$$eval('#wdSteps li span:first-child', (e) => e.map((x) => x.textContent.trim()));
    rec('N15. Without any wallet: the withdraw button works, the step says "Send through the relayer", the empty address gets exactly 1 LTH',
      enabledNoWallet && /Withdrawal successful/.test(st2) && steps2[5] === 'Send through the relayer' && (await coin(r3)) === 1n * E18 && !errs2.length, st2.slice(0, 60) + (errs2.length ? ' | ' + errs2[0] : ''));
    const log15 = await page2.textContent('#log');
    if (V8) rec(`N17. V8, one note: ${HIST} deposits in the pool between proving and sending, paid on the first attempt`,
      !/no longer knows the root/.test(log15) && relayCalls - calls15 === 1 && (await coin(r3)) === 1n * E18, 'relayer calls ' + (relayCalls - calls15));
    else rec(`N17. One-note withdrawal survives a stale root: ${HIST} deposits in the pool between proving and sending, refused once, new proof, paid on the second attempt`,
      /no longer knows the root/.test(log15) && relayCalls - calls15 === 2 && (await coin(r3)) === 1n * E18, 'relayer calls ' + (relayCalls - calls15));
    await page2.close();

    // ---- payouts to a list of recipients (Payouts tab): plan, router deposits, payout file, pay through the relayer, repeat
    if (V6) {
      const p1 = fresh(11), p2 = fresh(12), p3 = fresh(13);
      await pickNT(N, 'LTH');
      await page.click('#tab-payout');
      const warnP = (await page.textContent('#poWarnings')).trim();
      await page.fill('#poInput', p1 + ', 111\n' + p2 + '; 61\n' + p3 + ' 234');
      await page.click('#poPlanBtn'); await page.waitForTimeout(300);
      const planP = (await page.textContent('#poPlanBox')).replace(/\s+/g, ' ').trim();
      rec('P1. Payout plan: 3 recipients, 406 LTH, each amount split on its own (234 = 2×100 + 3×10 + 4×1); the warning says amounts are public',
        /3 recipients, 406 LTH in all: 15 notes in \d+ router deposits/.test(planP) && planP.includes('2×100 + 3×10 + 4×1') && /Amounts are public/.test(warnP), planP.slice(0, 90));
      const poolsBefore = await Promise.all([100, 50, 10, 1].map(poolCoin));
      await page.click('#poDepositBtn'); await waitText('#poStatus', /deposits made|failed/, 600000);
      const stP = (await page.textContent('#poStatus')).trim();
      const recP = JSON.parse(await page.evaluate(() => window.__latheonLastPayout) || '{}');
      const poolsAfter = await Promise.all([100, 50, 10, 1].map(poolCoin));
      const added = poolsAfter.reduce((x, b, i) => x + b - poolsBefore[i], 0n);
      rec('P2. Deposits made: the pools hold 406 LTH more, the router nothing; the payout file names the router, one master key per deposit, the three payees',
        /deposits made, 406 LTH/.test(stP) && added === 406n * E18 && (await eth[N].getBalance(dep[N].router.addr)) === 0n && recP.kind === 'latheon-payout' && recP.router === dep[N].router.addr && recP.masterKeys.length === recP.depositTxs.length && recP.masterKeys.length >= 1 && recP.payees.length === 3,
        stP.slice(0, 70) + ' · keys ' + (recP.masterKeys || []).length);
      await page.check('#poRecSaved');
      const relayP = relayed.length, userP = await coin(accounts[0]);
      const relayRowP = await page.isVisible('#poRelayRow') && await page.isChecked('#poUseRelay');
      await page.evaluate(() => { document.getElementById('poPayStatus').textContent = ''; });
      await page.click('#poPayBtn'); await waitText('#poPayStatus', /Done:|stopped/, 1200000);
      const payP = (await page.textContent('#poPayStatus')).trim();
      rec('P3. Pay through the relayer: each recipient holds exactly its amount (111, 61, 234), three relayed transactions, the user paid nothing',
        relayRowP && /3 recipients checked, 3 paid now/.test(payP) && (await coin(p1)) === 111n * E18 && (await coin(p2)) === 61n * E18 && (await coin(p3)) === 234n * E18 && relayed.length === relayP + 3 && (await coin(accounts[0])) === userP,
        payP.slice(0, 50) + ' · row ' + relayRowP + ' · relayed ' + (relayed.length - relayP) + ' · ' + [p1, p2, p3].length);
      await page.evaluate(() => { document.getElementById('poPayStatus').textContent = ''; });
      await page.click('#poPayBtn'); await waitText('#poPayStatus', /Done:|stopped/, 600000);
      const againP = (await page.textContent('#poPayStatus')).trim(), cellsP = await page.$$eval('#poPayTable tbody tr td:nth-child(4)', (e) => e.map((x) => x.textContent.trim()));
      rec('P4. Paying again sends nothing: every recipient "already paid"', /0 paid now/.test(againP) && cellsP.length === 3 && cellsP.every((x) => x === 'already paid') && relayed.length === relayP + 3, cellsP.join(', '));
      await page.fill('#poRecordInput', '{"kind":"latheon-payout","version":1,"chainId":1,"router":"0x0000000000000000000000000000000000000001","masterKeys":["x"],"payees":[{}]}');
      await page.evaluate(() => { document.getElementById('poPayStatus').textContent = ''; });
      await page.click('#poPayBtn'); await waitText('#poPayStatus', /stopped/, 60000);
      rec('P5. A payout file for an unknown router is refused before anything is sent', /stopped/.test(await page.textContent('#poPayStatus')) && relayed.length === relayP + 3, (await page.textContent('#poPayStatus')).trim().slice(0, 80));
      await page.screenshot({ path: SHOTS + '/payout.png', fullPage: true });
    }

    // ---- delayed sending through the relayer: accepted now, sent later; state and cancel by request ID
    if (V6) {
      await pickNT(N, 'LTH');
      const routerDeposit = async (amount) => {
        await page.click('#tab-deposit'); await page.click('#depMode-any');
        if (await page.locator('#keySavedChk').count()) { const c = page.locator('#keySavedChk'); if (!(await c.isChecked())) await c.check(); }
        const before = (await page.textContent('#masterText')).trim();
        await page.fill('#daAmount', String(amount)); await page.check('input[name="daRound"][value="exact"]'); await page.waitForTimeout(200);
        await page.click('#daDepositBtn');
        await page.waitForFunction((b) => { const e = document.getElementById('masterText'); return e && e.textContent.trim() && e.textContent.trim() !== b; }, before, { timeout: 240000 });
        return (await page.textContent('#masterText')).trim();
      };
      const delayedByAmount = async (key, amount, to, window) => {
        await page.click('#tab-withdraw'); await page.click('#wdMode-any');
        await page.fill('#waKey', key); await page.fill('#waAmount', String(amount)); await page.fill('#waRecipient', to);
        await page.click('#waFindBtn'); await page.waitForFunction(() => !document.getElementById('waFindBtn').disabled, null, { timeout: 120000 });
        await page.selectOption('#waRelayDelay', String(window)); await page.waitForTimeout(150);
        const warn = (await page.textContent('#waWarnings')).trim();
        await page.evaluate(() => { document.getElementById('waStatus').textContent = ''; });
        await page.click('#waGoBtn'); await waitText('#waStatus', /Accepted by the relayer|Withdrawn|Failed/, 600000);
        return { status: (await page.textContent('#waStatus')).trim(), warn };
      };
      const dlState = async (btn) => { await page.click('#tab-withdraw'); await page.click('#wdMode-one'); await page.evaluate(() => { document.getElementById('dlStatus').textContent = ''; }); await page.click(btn); await waitText('#dlStatus', /\S/, 30000); return (await page.textContent('#dlStatus')).trim(); };

      const kD = await routerDeposit(61), rD = fresh(21), relayedD = relayed.length;
      const d1 = await delayedByAmount(kD, 61, rD, 3600);
      const idShown = (await page.inputValue('#dlId')).trim(), heldD = [...held.values()].pop();
      rec('L1. Withdraw 61 by amount with "within 1 hour": the relayer accepts it, nothing is sent yet, the status gives the request ID and the warning explains the limits',
        /Accepted by the relayer/.test(d1.status) && d1.status.includes(idShown) && /^[0-9a-f]{32}$/.test(idShown) && heldD && heldD.within === 3600 && relayed.length === relayedD && (await coin(rD)) === 0n && /random moment/.test(d1.warn) && /IP address/.test(d1.warn),
        d1.status.slice(0, 70));
      const w1 = await dlState('#dlCheckBtn');
      await relayDue();
      const w2 = await dlState('#dlCheckBtn');
      rec('L2. "Check state" says waiting, then, once the relayer has sent it, "Sent" with the transaction; the empty address holds exactly 61 LTH',
        /^Waiting/.test(w1) && /^Sent\. Transaction: 0x[0-9a-f]{64}/.test(w2) && (await coin(rD)) === 61n * E18, w1.slice(0, 30) + ' → ' + w2.slice(0, 40));
      const kC = await routerDeposit(11), rC = fresh(22);
      const d2 = await delayedByAmount(kC, 11, rC, 21600);
      const c1 = await dlState('#dlCancelBtn'); await relayDue();
      rec('L3. "Cancel it" cancels a waiting request: nothing is ever sent and the address stays empty', /Accepted by the relayer/.test(d2.status) && /^Cancelled/.test(c1) && (await coin(rC)) === 0n && relayed.length === relayedD + 1, c1.slice(0, 50));
      await page.fill('#dlId', 'nonsense'); const bad = await dlState('#dlCheckBtn');
      rec('L4. A malformed request ID is refused in the page, without a request', /32 characters/.test(bad), bad.slice(0, 50));
      await page.screenshot({ path: SHOTS + '/delayed.png', fullPage: true });
      await page.click('#wdMode-any'); await page.selectOption('#waRelayDelay', '0');   // back to "now" for the steps below
    }

    // ---- V8 run only: disclosures (disclose_v2, receipts with disclose_link, a report) and moving V7 notes to V8
    if (V8) {
      // tick every "I saved it" box, also those in panels not on screen (the demo holds deposits until the last one is saved)
      const saveAll = () => page.evaluate(() => { for (const id of ['noteSavedChk', 'keySavedChk', 'mvAnySavedChk', 'mvOneSavedChk', 'poRecSaved']) { const c = document.getElementById(id); if (c && !c.checked) { c.checked = true; c.dispatchEvent(new Event('change')); } } });
      await saveAll();
      // the auditor issues a code on this page
      await page.click('#tab-auditor'); await page.click('#genNonceBtn');
      const code = (await page.textContent('#nonceOut')).trim();
      const disclose = async (noteText, link) => {
        await page.click('#tab-disclose'); await page.fill('#discloseNoteInput', noteText); await page.fill('#auditorNonceInput', code);
        if (link) await page.check('#dsLink'); else await page.uncheck('#dsLink');
        await page.evaluate(() => { document.getElementById('discloseStatus').textContent = ''; });
        await page.click('#discloseBtn'); await waitText('#discloseStatus', /verified|Failed|not/, 240000);
        return { status: (await page.textContent('#discloseStatus')).trim(), block: (await page.locator('#discloseBlock').count()) ? await page.inputValue('#discloseBlock') : '' };
      };
      const audit = async (text) => {
        await page.click('#tab-auditor'); await page.fill('#auditBlockInput', text);
        await page.evaluate(() => { document.getElementById('auditStatus').textContent = ''; });
        await page.click('#auditVerifyBtn'); await waitText('#auditStatus', /\S/, 240000);
        return { status: (await page.textContent('#auditStatus')).trim(), details: (await page.textContent('#auditResult')).replace(/\s+/g, ' ') };
      };
      const d1 = await disclose(note, true), b1 = JSON.parse(d1.block || '{}');
      const a1 = await audit(d1.block);
      rec('D1. V8 receipt (disclose_link) for the note withdrawn in N7: the block names its circuit and the link verifier; the auditor sees "withdrawn" with the recipient',
        /verified/.test(d1.status) && b1.circuit === LINK_KIND && b1.verifierAddress === dep[N].link.addr && b1.pubSignals.length === 5 && /^Verified: .*receipt/.test(a1.status) && /Receipt: this note is withdrawn/.test(a1.details) && a1.details.includes(r1),
        a1.status.slice(0, 60) + ' | ' + a1.details.slice(0, 80));
      const d2 = await disclose(note2, false), b2 = JSON.parse(d2.block || '{}');
      const a2 = await audit(d2.block);
      rec('D2. V8 disclosure without a receipt (disclose_v2): verified with the V8 disclose verifier, and the auditor gets no withdrawal details',
        b2.circuit === 'disclose_v2' && b2.verifierAddress === dep[N].disc2.addr && b2.pubSignals.length === 3 && /^Verified: the sender controls this specific deposit\. You did not/.test(a2.status) && !/Receipt/.test(a2.details), a2.status.slice(0, 60));
      const forged = Object.assign({}, b2); delete forged.circuit;
      const a3 = await audit(JSON.stringify(forged));
      rec('D3. The same V8 proof presented as a V7 disclosure (no circuit field) is not verified', /^Not verified/.test(a3.status), a3.status.slice(0, 50));
      // a report with receipts for the V8 master key withdrawn in N10 and the note of N15
      await page.click('#tab-disclose'); await page.click('#rpKind-mixed'); await page.fill('#reportInput', key + ' # payroll\n' + note2); await page.fill('#reportNonceInput', code);
      await page.check('#reportLink'); if (await page.isChecked('#reportKeys')) await page.uncheck('#reportKeys');
      await page.click('#reportBtn'); await waitText('#reportStatus', /Report ready|Failed/, 600000);
      const rep = JSON.parse(await page.evaluate(() => window.__latheonLastReport) || '{}');
      const a4 = await audit(JSON.stringify(rep));
      const csv = (await page.evaluate(() => window.__latheonLastCsv)) || '', lines = csv.trim().split('\n').slice(1);
      rec('D4. Report with receipts: version 2, 5 V8 notes with disclose_link proofs and no keys; the auditor sees every note withdrawn, the payroll ones to the N10 recipient',
        rep.version === 2 && rep.items.length === 5 && rep.items.every((x) => x.circuit === LINK_KIND && !x.keys) && /Every note in the report is valid/.test(a4.status) && lines.length === 5 && lines.every((l) => /,true,/.test(l)) && lines.filter((l) => l.includes(r2)).length === 4,
        a4.status.slice(0, 60) + ' · rows ' + lines.length);
      await page.evaluate(() => { const c = document.getElementById('reportLink'); c.checked = false; c.dispatchEvent(new Event('change')); });

      // ---- Move to V8: a V7 master key (made through the V7 router) and a single V7 note
      const v8sum = async () => (await Promise.all([100, 50, 10, 1].map(poolCoin))).reduce((x, y) => x + y, 0n);
      const v7sum = async () => (await Promise.all([100, 50, 10, 1].map((a) => eth[N].getBalance(dep[N].pools7['LTH-' + a].addr)))).reduce((x, y) => x + y, 0n);
      await pickNT(N, 'LTH'); await page.selectOption('#poolSelect', N + ':LTH-10:v7'); await page.waitForTimeout(300);
      const banner = (await page.textContent('#legacyBanner')).trim();
      await page.click('#depMode-any'); await saveAll();
      await page.fill('#daAmount', '61'); await page.check('input[name="daRound"][value="exact"]'); await page.waitForTimeout(200);
      const oldKey = (await page.locator('#masterText').count()) ? (await page.textContent('#masterText')).trim() : '';
      await page.click('#daDepositBtn');
      await page.waitForFunction((o) => { const e = document.getElementById('masterText'); return e && e.textContent.trim() && e.textContent.trim() !== o; }, oldKey, { timeout: 240000 });
      const key7 = (await page.textContent('#masterText')).trim(); await saveAll();
      rec('M1. Choosing a V7 pool says V8 is current; "any amount" then uses the V7 router: the key names it', /V8\.1 is the current generation/.test(banner) && key7.startsWith('latheon-master:' + CHAINS[N].id + ':' + dep[N].router7.addr + ':') && (await v7sum()) === 61n * E18, key7.slice(0, 40) + ' · ' + banner.slice(0, 40));
      const v8Before = await v8sum(), walletBefore = await coin(accounts[0]), relayM = relayed.length;
      await page.click('#tab-withdraw'); await page.click('#wdMode-any');
      await page.fill('#waKey', key7); await page.fill('#waAmount', '61'); await page.fill('#waRecipient', fresh(31));
      await page.click('#waFindBtn'); await page.waitForFunction(() => !document.getElementById('waFindBtn').disabled, null, { timeout: 120000 });
      const offered = await page.isVisible('#mvAny');
      await page.click('#mvAnyBtn'); await waitText('#mvAnyStatus', /Moved|Nothing was moved|withdrawn to your wallet/, 1200000);
      const mvs = (await page.textContent('#mvAnyStatus')).trim(), key8 = (await page.locator('#mvAnyKeyText').count()) ? (await page.textContent('#mvAnyKeyText')).trim() : '';
      const spentGas = walletBefore - (await coin(accounts[0]));
      rec('M2. "Move to V8" for the V7 key: offered after "Find my notes"; the notes are withdrawn to the wallet through the relayer and 61 LTH deposited into V8 under a new key that names the V8 router; the wallet paid only gas',
        offered && /^Moved 61 LTH to V8/.test(mvs) && key8.startsWith('latheon-master:' + CHAINS[N].id + ':' + dep[N].router.addr + ':') && (await v7sum()) === 0n && (await v8sum()) - v8Before === 61n * E18 && relayed.length > relayM && spentGas > 0n && spentGas < E18 / 10n,
        mvs.slice(0, 60) + ' · gas ' + ethers.formatEther(spentGas));
      await saveAll();
      await page.fill('#waKey', key8); await page.fill('#waAmount', ''); await page.click('#waFindBtn'); await page.waitForFunction(() => !document.getElementById('waFindBtn').disabled, null, { timeout: 120000 });
      const plan8 = (await page.textContent('#waPlan')).replace(/\s+/g, ' ');
      rec('M3. The new key finds its 61 LTH in the V8 pools, and no move is offered for V8 notes', /61 LTH/.test(plan8) && !(await page.isVisible('#mvAny')), plan8.slice(0, 70));
      // C-1 (review 25.11.2026): someone deposits a copy of the 50-LTH note's commitment into the 1-LTH pool. The copy is a
      // gift the key can spend; it must not hide the 50-LTH note (before the fix the scan kept only the last pool's hit).
      const p50 = new ethers.Contract(dep[N].pools['LTH-50'].addr, ['event Deposit(uint256 indexed commitment, uint32 leafIndex, uint256 timestamp)', 'function deposit(uint256) payable'], eth[N]);
      const evs = await p50.queryFilter(p50.filters.Deposit(), 0, 'latest'), c50 = evs[evs.length - 1].args.commitment;
      await (await new ethers.Contract(dep[N].pools['LTH-1'].addr, ['function deposit(uint256) payable'], flooder).deposit(c50, { value: E18 })).wait();
      await new Promise((r) => setTimeout(r, 1000));   // the page's provider reuses the last block number for 250 ms; a scan right after M3 would stop one block early
      await page.click('#waFindBtn'); await page.waitForFunction(() => !document.getElementById('waFindBtn').disabled, null, { timeout: 120000 });
      const plan8c = (await page.textContent('#waPlan')).replace(/\s+/g, ' ');
      rec('C-1. A copy of the 50-LTH commitment deposited by someone else into the 1-LTH pool: the key now shows 62 LTH (the original 50 is not hidden)', /62 LTH/.test(plan8c), plan8c.slice(0, 70));
      // ---- G: the page as visitors see it (no ?fixed=1), without a wallet: one field for every key, the change of QR payments included.
      // The change notes are made with Pay's own code (pay/src/wallet.js), so both sides must agree on the formula.
      const { changeMaster, revenueMaster } = require(REPO + '/pay/src/wallet.js'), { deriveNotes, generateNote } = require(REPO + '/sdk/src/notes');
      const master8 = BigInt(key8.split(':')[3]), DEP = ['function deposit(uint256) payable'];
      const putChange = async (pools, k, amounts) => { const notes = deriveNotes(changeMaster(master8, k), CHAINS[N].id, amounts.length, 'v8');
        for (let i = 0; i < amounts.length; i++) await (await new ethers.Contract(pools['LTH-' + amounts[i]].addr, DEP, flooder).deposit(notes[i].commitment, { value: BigInt(amounts[i]) * E18 })).wait(); };
      await putChange(dep[N].pools, 0, [10, 1]);
      await putChange(dep[N].pools, 2, [1]);                      // number 1 is missing here: the search goes on after a gap
      if (V81) await putChange(dep[N].old.pools, 1, [100, 10]);   // a payment made with V8 notes left its change in V8
      const page3 = await ctx.newPage(); const errs3 = []; page3.on('pageerror', (e) => errs3.push(e.message));
      await page3.route('**/*', routeAll);
      await page3.goto('https://latheon.test/demo/'); await page3.waitForFunction(() => document.querySelectorAll('#poolSelect option').length > 0, null, { timeout: 60000 });
      await page3.selectOption('#netSelect', N); await page3.waitForTimeout(300);   // the live site has this network only
      await page3.click('#tab-withdraw');
      const vis = async (ids) => (await Promise.all(ids.map((i) => page3.isVisible('#' + i)))).join();
      rec('G1. Withdraw shows one way: key, amount, recipient; no mode switch, no pool list, no one-note field, no pool banner; the relayer choice and the delayed-withdrawal box are there from the start',
        (await vis(['waKey', 'waAmount', 'waRecipient', 'waRelayRow', 'dlId'])) === 'true,true,true,true,true' && (await vis(['wdModes', 'poolRow', 'noteInput', 'withdrawBtn', 'legacyBanner'])) === 'false,false,false,false,false');
      const find3 = async (amount, to) => { await page3.fill('#waKey', key8); await page3.fill('#waAmount', amount ? String(amount) : ''); if (to) await page3.fill('#waRecipient', to);
        await page3.click('#waFindBtn'); await page3.waitForFunction(() => !document.getElementById('waFindBtn').disabled, null, { timeout: 120000 }); return (await page3.textContent('#waPlan')).replace(/\s+/g, ' '); };
      const go3 = async () => { await page3.evaluate(() => { document.getElementById('waStatus').textContent = ''; }); await page3.click('#waGoBtn'); await page3.waitForFunction(() => /Withdrawn|Failed/.test(document.getElementById('waStatus').textContent), null, { timeout: 1200000 }); return (await page3.textContent('#waStatus')).trim(); };
      const g2 = await find3();
      await page3.setViewportSize({ width: 1000, height: 1100 }); await page3.screenshot({ path: SHOTS + '/visitor-change.png' });
      rec('G2. The deposit key alone finds the change of QR payments: 62 LTH of its own + 12 LTH of change' + (V81 ? ', and says that 110 LTH more is in the V8 pools' : ''),
        /worth 74 LTH/.test(g2) && /change from QR payments: 12 LTH/.test(g2) && (V81 ? /Another 110 LTH of this key is in the V8 pools/.test(g2) : !/Another/.test(g2)), g2.slice(0, 200));
      const rG = fresh(41); await find3(74, rG); const g3 = await go3();
      rec('G3. Withdraw 74 through the relayer, without a wallet: own notes and change are paid together', /Withdrawn 74 LTH/.test(g3) && (await coin(rG)) === 74n * E18, g3.slice(0, 80));
      if (V81) {
        const rO = fresh(42), g4p = await find3(110, rO), g4 = await go3();
        rec('G4. 110 LTH, which only the V8 pools can pay: the page takes the V8 router by itself', /worth 110 LTH/.test(g4p) && /Withdrawn 110 LTH/.test(g4) && (await coin(rO)) === 110n * E18, g4.slice(0, 80));
      }
      const poolG = cfg.pools.find((p) => p.address === dep[N].pools['LTH-10'].addr), nG = generateNote({ chainId: CHAINS[N].id, address: poolG.address, version: 'v8', nullifierV81: V81 });
      await (await new ethers.Contract(poolG.address, DEP, flooder).deposit(nG.commitment, { value: 10n * E18 })).wait();
      const rN = fresh(43); await page3.fill('#waRecipient', rN); await page3.fill('#waKey', nG.note);
      const g5v = await vis(['noteInput', 'withdrawBtn', 'waKey']), carried = (await page3.inputValue('#recipientInput')) === rN;
      await page3.click('#withdrawBtn'); await page3.waitForFunction(() => /Withdrawal successful|Failed/.test(document.getElementById('withdrawStatus').textContent), null, { timeout: 600000 });
      rec('G5. A single note pasted into the same field opens its own form with the recipient kept, and is withdrawn whole: 10 LTH', g5v === 'true,true,false' && carried && (await coin(rN)) === 10n * E18, (await page3.textContent('#withdrawStatus')).trim().slice(0, 60));
      await page3.fill('#noteInput', key8);
      rec('G6. A master key pasted there goes back to the key field; no JavaScript errors', (await vis(['waKey', 'noteInput'])) === 'true,false' && (await page3.inputValue('#waKey')) === key8 && !errs3.length, errs3[0] || '');
      // the key of a shop's closing (pay/src/closing.js): it has no notes of its own, only those of the orders; number 40 arrived first
      const dayM = BigInt(ethers.hexlify(ethers.randomBytes(31))), rS = fresh(44);
      for (const [k, amounts] of [[40, [10, 1]], [0, [1]]]) { const notes = deriveNotes(revenueMaster(dayM, k), CHAINS[N].id, amounts.length, 'v8');
        for (let i = 0; i < amounts.length; i++) await (await new ethers.Contract(dep[N].pools['LTH-' + amounts[i]].addr, DEP, flooder).deposit(notes[i].commitment, { value: BigInt(amounts[i]) * E18 })).wait(); }
      await new Promise((r) => setTimeout(r, 1000)); await page3.fill('#waKey', key8.split(':').slice(0, 3).join(':') + ':' + dayM); await page3.fill('#waAmount', '12'); await page3.fill('#waRecipient', rS); await page3.click('#waFindBtn');
      await page3.waitForFunction(() => !document.getElementById('waFindBtn').disabled, null, { timeout: 120000 }); const g7p = (await page3.textContent('#waPlan')).replace(/\s+/g, ' '), g7 = await go3();
      rec('G7. The key of a shop\'s closed day finds the revenue of its orders, 12 LTH, and withdraws it', /worth 12 LTH/.test(g7p) && /revenue of a shop: 12 LTH/.test(g7p) && (await coin(rS)) === 12n * E18, g7p.slice(0, 120) + ' ' + g7.slice(0, 40));
      await page3.screenshot({ path: SHOTS + '/visitor-withdraw.png', fullPage: true });
      await page3.close();
      // a single V7 note
      await pickNT(N, 'LTH'); await page.click('#depMode-fixed'); await page.selectOption('#poolSelect', N + ':LTH-1:v7'); await page.waitForTimeout(300);
      const oldN = (await page.locator('#noteText').count()) ? (await page.textContent('#noteText')).trim() : '';
      await page.click('#depositBtn');
      await page.waitForFunction((o) => { const e = document.getElementById('noteText'); return e && e.textContent.trim() && e.textContent.trim() !== o; }, oldN, { timeout: 240000 });
      const note7 = (await page.textContent('#noteText')).trim(); await saveAll();
      const v8b = await v8sum();
      await page.click('#tab-withdraw'); await page.click('#wdMode-one'); await page.fill('#noteInput', note7);
      await page.click('#checkNoteBtn'); await waitText('#withdrawStatus', /Note OK|Failed/, 120000);
      const offered1 = await page.isVisible('#mvOne');
      await page.click('#mvOneBtn'); await waitText('#mvOneStatus', /Moved|Nothing was moved|withdrawn to your wallet/, 600000);
      const mv1 = (await page.textContent('#mvOneStatus')).trim();
      rec('M4. "Move to V8" for one V7 note: offered after "Check note only"; 1 LTH leaves the V7 pool and arrives in V8 under a new master key',
        offered1 && /^Moved 1 LTH to V8/.test(mv1) && (await v7sum()) === 0n && (await v8sum()) - v8b === E18 && /^latheon-master:/.test((await page.textContent('#mvOneKeyText')).trim()), mv1.slice(0, 60));
      await saveAll();
      await page.screenshot({ path: SHOTS + '/v8-move.png', fullPage: true });
    }

    // ---- back to the ERC-20 network: approval step and gas row are back
    await pickNT('ethereum-sepolia', 'LTH');
    rec('N11. Back on the ERC-20 network the gas row is shown again', await page.isVisible('#gasRow'), '');
    await page.selectOption('#langSelect', 'ru'); await pickNT(N, 'LTH'); await page.waitForTimeout(300);
    const ru = (await page.textContent('#externalFaucetNote')).replace(/\s+/g, ' ').trim();
    rec('N12. Russian text for the faucet page note, no raw keys', /страница фаусета/.test(ru) && !/faucet\.|\{token\}/.test(ru), ru.slice(0, 80));
    await page.screenshot({ path: SHOTS + '/native-ru.png', fullPage: true });
    await page.selectOption('#langSelect', 'en');
    const raw = await page.evaluate(() => [...document.querySelectorAll('[data-i18n]')].filter((e) => e.getAttribute('data-i18n') === e.textContent.trim()).map((e) => e.getAttribute('data-i18n')));
    rec('N13. Every data-i18n element has a translation (no raw keys)', raw.length === 0, raw.join(','));
    rec('N14. No JavaScript errors in the whole run', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '));
  } catch (e) {
    say('TEST ERROR:', e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n') : e);
    try { say('--- console tail ---'); consoleMsgs.slice(-12).forEach((m) => say('  ' + m)); say('--- pageErrors: ' + pageErrors.join(' | ')); if (page) { say('--- log tail: ' + (await page.textContent('#log')).slice(-800)); await page.screenshot({ path: SHOTS + '/native-fail.png' }); } } catch (e2) {}
    rec('Test aborted', false, String(e && e.message).slice(0, 150));
  } finally {
    say('\nSUMMARY: ' + results.filter((r) => r[1]).length + '/' + results.length + ' passed' + (results.every((r) => r[1]) ? ' - ALL OK' : ' - FAILURES'));
    say('E2E_DONE');
    if (browser) await browser.close();
    process.exit(0);
  }
})();
