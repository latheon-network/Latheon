// V8.1 nullifier in the SDK (review of 20 December 2026, finding 1): Poseidon(TAG_NULL, spendKey, viewKey, ctx),
// circuits withdraw_v7 and disclose_link_v2 with the development keys in circuits/build. No chain. The V8.1 pools and
// router are the ones deployed on the test chain on 29 December 2026, read from deployments.json.
//   node test/v81.js
const path = require('path');
const { poseidon3, poseidon4 } = require('poseidon-lite');
const sdk = require('../src/index');

let n = 0, fails = 0;
const ok = (name, cond, note) => { n++; if (!cond) fails++; console.log((cond ? 'PASS ' : 'FAIL ') + name + (note ? '   [' + note + ']' : '')); };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re ? re.test(e.message) : true; } };
const vkey = (c) => path.resolve(__dirname, '..', '..', 'circuits', 'build', c, 'verification_key.json');

(async () => {
  const cfg = JSON.parse(JSON.stringify(require('../deployments.json')));
  const reg = sdk.loadDeployments(cfg);
  const p81 = sdk.poolById(reg, 'latheon-testnet:LTH-10:v8.1'), p8 = sdk.poolById(reg, 'latheon-testnet:LTH-10:v8');
  const r81 = sdk.routerById(reg, 'latheon-testnet:LTH:v8.1'), r8 = sdk.routerById(reg, 'latheon-testnet:LTH:v8');

  ok('registry: a V8.1 pool is generation v8.1, version v8, nullifierV81, circuit withdraw_v7, its own verifiers', p81 && p81.version === 'v8' && p81.generation === 'v8.1' && p81.nullifierV81 === true && p81.circuit === 'withdraw_v7' && p81.discloseLinkCircuit === 'disclose_link_v2' && p81.verifierAddr === cfg.networks['latheon-testnet'].v81Verifier && p81.discloseLinkVerifierAddr === cfg.networks['latheon-testnet'].v81DiscloseLinkVerifier);
  ok('registry: the V8 pool is unchanged (withdraw_v6, no nullifierV81)', p8.generation === 'v8' && !p8.nullifierV81 && p8.circuit === 'withdraw_v6' && p8.discloseLinkCircuit === 'disclose_link');
  ok('registry: the V8 and the V8.1 router each get their own pools (nine and four), largest first', r81 && r8 && r81.pools.map((p) => p.amount).join() === '10000,5000,1000,500,100,50,10,5,1' && r8.pools.length === 4 && r81.pools.every((p) => p.generation === 'v8.1') && r8.pools.every((p) => p.generation === 'v8') && r81.circuit === 'withdraw_v7' && r81.nullifierV81);
  ok('V8.1 router: split() returns a list; 16,666 LTH is planned as one note of each pool, 9,999 as 20 notes', /uint256\[\] counts/.test(sdk.ROUTER_ABI['v8.1'].join()) && sdk.planDeposit(r81, 16666n * 10n ** 18n).total === 9n && sdk.planDeposit(r81, 9999n * 10n ** 18n).total === 20n);
  ok('routerFor(pool) keeps the generations apart: a V8 pool gets the V8 router, a V8.1 pool the V8.1 router', sdk.routerFor(reg, p8) === r8 && sdk.routerFor(reg, p81) === r81);
  ok('V8.1 is the default for deposits; V8 is superseded but still accepts them (QR payments)', sdk.listRouters(reg, { depositable: true })[0] === r81 && p8.supersededBy === 'v8.1' && !p8.frozen && !r8.frozen);
  ok('registry: V8.1 is listed first (newest generation)', reg.routers[0].id === r81.id && reg.pools[0].generation === 'v8.1');

  const TAGN = sdk.TAG_V8.NULL, sk = 111n, vkA = 222n, vkB = 333n, ctx = sdk.contextOf(p81);
  ok('nullifierFor(V8.1 pool) = Poseidon(TAG_NULL, spendKey, viewKey, ctx)', sdk.nullifierFor(p81, sk, vkA) === poseidon4([TAGN, sk, vkA, ctx]));
  ok('nullifierFor(V8 pool) is unchanged: Poseidon(TAG_NULL, spendKey, ctx)', sdk.nullifierFor(p8, sk, vkA) === poseidon3([TAGN, sk, sdk.contextOf(p8)]));
  ok('nullifierFor(V8.1 pool) without viewKey throws', throws(() => sdk.nullifierFor(p81, sk), /viewKey/));
  ok('V8.1: one spendKey with two viewKeys gives two nullifiers (V8: one)', sdk.nullifierFor(p81, sk, vkA) !== sdk.nullifierFor(p81, sk, vkB) && sdk.nullifierFor(p8, sk, vkA) === sdk.nullifierFor(p8, sk, vkB));
  const g = sdk.generateNote(p81);
  ok('generateNote(V8.1 pool): V8 commitment, V8.1 nullifier', g.commitment === sdk.computeCommitmentV8(g.spendKey, g.viewKey) && g.nullifierHash === sdk.nullifierFor(p81, g.spendKey, g.viewKey));
  ok('isSpent(V8.1 pool, spendKey alone) is refused', await sdk.isSpent(null, p81, 5n).then(() => false, (e) => /V8.1/.test(e.message)));

  // real proofs with the development keys
  const c7 = await sdk.loadCircuit(p81.circuit), c6 = await sdk.loadCircuit('withdraw_v6');
  ok('loadCircuit("withdraw_v7") finds the development keys and their SHA-256 matches the pinned one', c7.name === 'withdraw_v7');
  ok('withdraw_v7 and disclose_link_v2 download from the commit that published them', sdk.CIRCUITS.withdraw_v7.unpublished === false && sdk.CIRCUITS.withdraw_v7.wasmUrl.includes('@e39e659b9d78cb4deeb34ed090190bddb1c658e4/circuits/build/withdraw_v7/') && sdk.CIRCUITS.disclose_link_v2.unpublished === false && sdk.CIRCUITS.disclose_link_v2.zkeyUrl.includes('@e39e659b9d78cb4deeb34ed090190bddb1c658e4/'));
  const mine = sdk.generateNote(p81), notes = [sdk.generateNote(p81), mine, sdk.generateNote(p81)];
  const m = sdk.merkleProofFromDeposits(notes.map((x, i) => ({ commitment: x.commitment, leafIndex: i })), 1, 'v8');
  const recipient = '0x' + '42'.repeat(20);
  const in7 = sdk.buildWithdrawInput({ version: 'v8', nullifierV81: true, spendKey: mine.spendKey, viewKey: mine.viewKey, pathElements: m.pathElements, pathIndices: m.pathIndices, root: m.root, ctx, recipient, destChainId: p81.net.chainId });
  const pr = await sdk.proveWithdraw(in7, c7);
  ok('withdraw_v7 proof: [root, nullifierHash (V8.1), ctx, extDataHash]; verifies', BigInt(pr.pubSignals[1]) === mine.nullifierHash && BigInt(pr.pubSignals[2]) === ctx && (await sdk.verifyProofLocally(vkey('withdraw_v7'), pr)));
  ok('a V8.1 input is refused with withdraw_v6', await sdk.proveWithdraw(in7, c6).then(() => false, (e) => /does not fit/.test(e.message)));
  ok('a V8 nullifier is refused for a V8.1 input', throws(() => sdk.buildWithdrawInput({ version: 'v8', nullifierV81: true, spendKey: mine.spendKey, viewKey: mine.viewKey, pathElements: m.pathElements, pathIndices: m.pathIndices, root: m.root, ctx, recipient, destChainId: p81.net.chainId, nullifierHash: poseidon3([TAGN, mine.spendKey, ctx]) }), /does not match/));
  const cl2 = await sdk.loadCircuit(p81.discloseLinkCircuit);
  const pl = await sdk.proveDiscloseLink(sdk.buildDiscloseLinkInput({ spendKey: mine.spendKey, viewKey: mine.viewKey, ctx, auditorNonce: 9n, nullifierV81: true }), cl2);
  ok('disclose_link_v2 proof: its nullifier equals the withdrawal proof\'s; verifies', BigInt(pl.pubSignals[1]) === BigInt(pr.pubSignals[1]) && (await sdk.verifyProofLocally(vkey('disclose_link_v2'), pl)));

  console.log(`\n${fails ? fails + ' OF ' + n + ' CHECKS FAILED' : 'ALL ' + n + ' CHECKS PASSED'}`);
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
