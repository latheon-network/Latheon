'use strict';
/*
 * Tests for contracts/LatheonPayRouter.sol: private payment of an exact price with change, with REAL withdraw_v6 proofs
 * (committed development keys) on a local EVM (ganache). Written at ETHChiangmai, 26 December 2026.
 *
 *   cd test/native-v8 && npm ci && cd ../pay-router && npm test          (V1 and V2; node run.js v2 for V2 only)
 *
 * Internal tests, not an audit. Exit code 0 means every check passed.
 */
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { createRequire } = require('module');
const ROOT = path.resolve(__dirname, '..', '..');
const req = createRequire(path.join(ROOT, 'test', 'native-v8', 'run.js'));
const solc = req('solc'), ganache = req('ganache'), snarkjs = req('snarkjs');
const { ethers } = req('ethers');
const { poseidon2, poseidon3 } = req('poseidon-lite');
const { canonicalSplit } = require('../../sdk/distribution.js');

const P = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const E18 = 10n ** 18n, D = [100n, 50n, 10n, 1n].map((x) => x * E18), LEVELS = 20, Z = ethers.ZeroAddress;
const V2 = process.argv[2] === 'v2', NAME = V2 ? 'LatheonPayRouterV2' : 'LatheonPayRouter';   // V2 adds the one-time payer key
const abi = ethers.AbiCoder.defaultAbiCoder();
const rnd = () => BigInt('0x' + crypto.randomBytes(31).toString('hex'));
const salt = () => ethers.hexlify(crypto.randomBytes(32));
const newAddr = () => ethers.Wallet.createRandom().address;
const tag = (s) => BigInt(ethers.keccak256(ethers.toUtf8Bytes(s))) % P;
const T_COMMIT = tag('latheon.v8.commit'), T_NULL = tag('latheon.v8.null');
const BUILD = path.join(ROOT, 'circuits', 'build', 'withdraw_v6', 'withdraw_v6');
const src = (f) => ({ content: fs.readFileSync(path.join(ROOT, 'contracts', f), 'utf8') });

const DOUBLES = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;
contract RefusingShop { receive() external payable { revert("no"); } }
// Tries to pay again while it is being paid, and remembers whether the router's lock stopped it. Kept small: a shop gets 100,000 gas.
contract ReenteringShop {
    address router; bool public tried; bool public blocked; bytes data;
    function arm(address r, bytes calldata d) external { router = r; data = d; }
    receive() external payable {
        (bool ok, bytes memory err) = router.call{gas: 40000}(data);
        tried = true; blocked = !ok && keccak256(err) == keccak256(abi.encodeWithSignature("Error(string)", "Reentrant call"));
    }
}
`;

async function main() {
  const results = [];
  const rec = (name, ok, note) => { results.push(!!ok); console.log((ok ? 'PASS ' : 'FAIL ') + name + (note ? '   [' + note + ']' : '')); };
  const out = JSON.parse(solc.compile(JSON.stringify({
    language: 'Solidity',
    sources: { 'contracts/ILatheonV8.sol': src('ILatheonV8.sol'), 'contracts/Pool.sol': src('LatheonShieldedPoolV8Native.sol'), 'contracts/Dist.sol': src('LatheonDistributionPoolV8Native.sol'),
      'contracts/PoseidonT3.sol': src('PoseidonT3.sol'), 'contracts/Ver.sol': src('WithdrawVerifierV6.sol'), 'contracts/Pay.sol': src(NAME + '.sol'), 'contracts/Doubles.sol': { content: DOUBLES } },
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.bytecode.linkReferences'] } } },
  })));
  const errors = (out.errors || []).filter((e) => e.severity === 'error');
  if (errors.length) { errors.forEach((e) => console.log(e.formattedMessage)); throw new Error('compilation failed'); }
  const warn = (out.errors || []).filter((e) => /contracts\/Pay\.sol/.test(e.formattedMessage));
  rec(NAME + ' compiles with solc 0.8.39 and no warnings', warn.length === 0, warn.map((w) => w.message).join('; '));
  const K = (f, n) => out.contracts['contracts/' + f][n];

  const gp = ganache.provider({ logging: { quiet: true }, chain: { hardfork: 'shanghai', chainId: 60531373273 }, wallet: { deterministic: true, totalAccounts: 4, defaultBalance: 1_000_000 }, miner: { blockGasLimit: 32000000 } });
  const provider = new ethers.BrowserProvider(gp);
  const [deployer, sender, stranger] = await Promise.all([0, 1, 2].map((i) => provider.getSigner(i)));
  const chainId = (await provider.getNetwork()).chainId;
  const bal = (a) => provider.getBalance(a);
  const deploy = async (c, args = [], libs = {}) => {
    let code = c.evm.bytecode.object; const refs = c.evm.bytecode.linkReferences;
    for (const f in refs) for (const l in refs[f]) for (const { start, length } of refs[f][l]) code = code.slice(0, start * 2) + libs[l].slice(2).toLowerCase() + code.slice((start + length) * 2);
    const x = await new ethers.ContractFactory(c.abi, '0x' + code, deployer).deploy(...args); await x.waitForDeployment(); return x;
  };
  const PoseidonT3 = (await deploy(K('PoseidonT3.sol', 'PoseidonT3'))).target;
  const ver = await deploy(K('Ver.sol', 'WithdrawVerifierV6'));
  const pools = []; for (const d of D) pools.push(await deploy(K('Pool.sol', 'LatheonShieldedPoolV8Native'), [ver.target, d, Z], { PoseidonT3 }));
  const dist = await deploy(K('Dist.sol', 'LatheonDistributionPoolV8Native'), [pools.map((p) => p.target)]);
  const pay = await deploy(K('Pay.sol', NAME), [dist.target]);
  rec('constructor: the router reads the four pools of the V8 distribution router', (await Promise.all([0, 1, 2, 3].map((i) => pay.pools(i)))).every((a, i) => a === pools[i].target), '');

  // ---- notes and proofs
  const zeros = [0n]; for (let i = 0; i < LEVELS; i++) zeros.push(poseidon2([zeros[i], zeros[i]]));
  const leaves = [[], [], [], []];
  const record = (rc) => { for (const lg of rc.logs) { const i = pools.findIndex((p) => p.target === lg.address); if (i < 0) continue; const ev = pools[i].interface.parseLog(lg); if (ev && ev.name === 'Deposit') leaves[i][Number(ev.args.leafIndex)] = ev.args.commitment; } return rc; };
  const note = (pool) => { const sk = rnd(), vk = rnd(); return { pool, sk, vk, commitment: poseidon3([T_COMMIT, sk, vk]) }; };
  const fund = async (lth) => { // deposit an amount as notes, like the demo
    const { counts } = canonicalSplit(BigInt(lth) * E18, D), ns = []; counts.forEach((c, i) => { for (let k = 0n; k < c; k++) ns.push(note(i)); });
    record(await (await dist.deposit(BigInt(lth) * E18, ns.map((n) => n.commitment), { value: BigInt(lth) * E18, gasLimit: 30_000_000 })).wait()); return ns;
  };
  const changeNotes = (lth) => { if (!lth) return []; const { counts } = canonicalSplit(BigInt(lth) * E18, D), ns = []; counts.forEach((c, i) => { for (let k = 0n; k < c; k++) ns.push(note(i)); }); return ns; };
  async function prove(n, recipient, ref) {
    const pool = pools[n.pool], L = leaves[n.pool], leaf = L.indexOf(n.commitment); if (leaf < 0) throw new Error('note not in pool');
    let cur = L.slice(), k = leaf; const el = [], idx = [];
    for (let l = 0; l < LEVELS; l++) { el.push(String(cur[k ^ 1] ?? zeros[l])); idx.push(k & 1); const up = []; for (let j = 0; j < Math.max(1, Math.ceil(cur.length / 2)); j++) up.push(poseidon2([cur[2 * j] ?? zeros[l], cur[2 * j + 1] ?? zeros[l]])); cur = up; k >>= 1; }
    const ctx = await pool.ctx(), nullifierHash = poseidon3([T_NULL, n.sk, ctx]);
    const extDataHash = BigInt(ethers.keccak256(abi.encode(['address', 'address', 'uint256', 'bytes32', 'uint256'], [recipient, Z, 0n, ref, chainId]))) % P;
    const { proof, publicSignals } = await snarkjs.groth16.fullProve({ root: String(cur[0]), nullifierHash: String(nullifierHash), ctx: String(ctx), extDataHash: String(extDataHash), spendKey: String(n.sk), viewKey: String(n.vk), pathElements: el, pathIndices: idx }, BUILD + '.wasm', BUILD + '_final.zkey');
    const [a, b, c] = JSON.parse('[' + (await snarkjs.groth16.exportSolidityCallData(proof, publicSignals)) + ']');
    return { pool: n.pool, proof: [a, b, c], root: cur[0], nullifierHash };
  }
  // The buyer's side of a payment: a call to pay() for `price` with `notes`.
  async function build(notes, priceLth, o = {}) {
    const order = { merchant: o.merchant || newAddr(), price: BigInt(priceLth) * E18, salt: o.salt || salt() };
    const total = o.total ?? notes.reduce((s, n) => s + D[n.pool], 0n);
    const change = o.change || changeNotes(Number((total - order.price) / E18));
    const commitments = change.map((n) => n.commitment);
    const orderRef = ethers.keccak256(abi.encode(['address', 'uint256', 'bytes32'], [order.merchant, order.price, order.salt]));
    const payer = V2 ? (o.payer || newAddr()) : null, more = V2 ? [payer] : [];
    const ref = ethers.keccak256(abi.encode(['bytes32', 'uint256', 'uint256[]', ...(V2 ? ['address'] : [])], [orderRef, total, commitments, ...more]));
    const items = []; for (const n of notes) items.push(await prove(n, pay.target, ref));
    return { items, order, total, commitments, change, orderRef, ref, payer, more, args: () => [items.map((i) => [i.pool, i.proof, i.root, i.nullifierHash]), [order.merchant, order.price, order.salt], total, commitments, ...more] };
  }
  const GAS = { gasLimit: 30_000_000 };
  const send = async (args) => record(await (await pay.connect(sender).pay(...args, GAS)).wait());
  const refused = async (args, text) => {
    let msg = ''; try { await pay.connect(sender).pay.staticCall(...args, GAS); } catch (e) { msg = [e.reason, e.shortMessage, e.message].join(' | '); }
    let real = false; try { const rc = await (await pay.connect(sender).pay(...args, GAS)).wait(); real = rc.status === 0; } catch { real = true; }
    return { ok: real && msg.includes(text), note: msg.slice(0, 60) };
  };
  const spent = async (it) => pools[it.pool].nullifierHashes(it.nullifierHash);
  const paidEvent = (rc) => rc.logs.map((l) => { try { return l.address === pay.target ? pay.interface.parseLog(l) : null; } catch { return null; } }).find((e) => e && e.name === 'Paid');

  // ---- the main case: a 100 note, price 76, change 24
  const [n100] = await fund(100);
  const p1 = await build([n100], 76);
  rec('orderRefOf() and instructionsHash() equal the reference formulas', (await pay.orderRefOf(p1.args()[1])) === p1.orderRef && (await pay.instructionsHash(p1.args()[1], p1.total, p1.commitments, ...p1.more)) === p1.ref, '');

  // tampering, before the honest payment
  const A = p1.args(), alt = (i, v) => A.map((x, j) => (j === i ? v : x)), ord = A[1];
  let r = await refused(alt(1, [newAddr(), ord[1], ord[2]]), 'Invalid proof'); rec('another shop is refused', r.ok, r.note);
  r = await refused(alt(1, [ord[0], 75n * E18, ord[2]]), 'Invalid proof'); rec('a lower price is refused', r.ok, r.note);
  r = await refused(alt(1, [ord[0], 77n * E18, ord[2]]), 'Invalid proof'); rec('a higher price is refused', r.ok, r.note);
  r = await refused(alt(1, [ord[0], ord[1], salt()]), 'Invalid proof'); rec('another order is refused', r.ok, r.note);
  r = await refused(alt(3, changeNotes(24).map((n) => n.commitment)), 'Invalid proof'); rec('somebody else\'s change notes are refused', r.ok, r.note);
  r = await refused(alt(2, 76n * E18), 'Invalid proof'); rec('another total is refused', r.ok, r.note);
  if (V2) {
    r = await refused(alt(4, newAddr()), 'Invalid proof'); rec('V2: another payer key is refused, so the sender cannot take over the proof of payment', r.ok, r.note);
    r = await refused(alt(4, Z), 'No payer key'); rec('V2: a payment without a payer key is refused', r.ok, r.note);
  }
  const it = p1.items[0]; let msg = '';
  try { await pools[0].connect(stranger).withdraw.staticCall(it.proof, it.root, it.nullifierHash, [pay.target, Z, 0n, p1.ref, chainId], GAS); } catch (e) { msg = e.message; }
  let direct = false; try { direct = (await (await pools[0].connect(stranger).withdraw(it.proof, it.root, it.nullifierHash, [pay.target, Z, 0n, p1.ref, chainId], GAS)).wait()).status === 0; } catch { direct = true; }
  rec('front-running with a direct pool.withdraw to the router fails and the note stays unspent', direct && msg.includes('Native transfer failed') && !(await spent(it)), msg.slice(0, 50));

  const rc1 = await send(p1.args()), ev = paidEvent(rc1);
  rec('note 100, price 76: the shop gets exactly 76', (await bal(p1.order.merchant)) === 76n * E18, 'gas ' + rc1.gasUsed);
  rec('the change 24 is in the pools as 2x10 + 4x1; the router holds nothing', p1.commitments.length === 6 && p1.change.every((n) => leaves[n.pool].includes(n.commitment)) && (await bal(pay.target)) === 0n, '');
  rec('event Paid carries the order, shop, price and change', ev && ev.args.orderRef === p1.orderRef && ev.args.merchant === p1.order.merchant && ev.args.price === 76n * E18 && ev.args.change === 24n * E18 && (!V2 || ev.args.payerKey === p1.payer), '');
  rec('no address of the buyer in the logs: only pools, routers and the shop', !JSON.stringify(rc1.logs.map((l) => [l.address, l.topics, l.data])).toLowerCase().includes((await deployer.getAddress()).slice(2).toLowerCase()), '');
  r = await refused(p1.args(), 'Order already paid'); rec('the same payment twice is refused', r.ok, r.note);
  const [m100] = await fund(100); const again = await build([m100], 76, { merchant: p1.order.merchant, salt: p1.order.salt });
  r = await refused(again.args(), 'Order already paid'); rec('an order that is already paid cannot be paid with another note, which stays unspent', r.ok && !(await spent(again.items[0])), r.note);

  // ---- the change is real money: pay with it, exactly
  const tens = p1.change.filter((n) => n.pool === 2), ones = p1.change.filter((n) => n.pool === 3);
  const p2 = await build([tens[0], ones[0], ones[1]], 12); const rc2 = await send(p2.args());
  rec('the change notes can be spent: 12 paid exactly with 10+1+1, no change', p2.commitments.length === 0 && (await bal(p2.order.merchant)) === 12n * E18 && paidEvent(rc2).args.change === 0n, 'gas ' + rc2.gasUsed);

  // ---- other amounts
  const p3 = await build([m100], 1); const rc3 = await send(p3.args());
  rec('price 1 from a 100 note: 14 change notes (99)', p3.commitments.length === 14 && (await bal(p3.order.merchant)) === E18, 'gas ' + rc3.gasUsed);
  const f110 = await fund(110); const p4 = await build(f110, 101); const rc4 = await send(p4.args());
  rec('two notes (100+10), price 101: change 9', (await bal(p4.order.merchant)) === 101n * E18 && p4.commitments.length === 9, 'gas ' + rc4.gasUsed);

  // ---- underpayment and partial sending
  const [f50] = await fund(50); const low = await build([f50], 76, { change: [] });
  r = await refused(low.args(), 'Notes are below the price'); rec('notes below the price are refused and stay unspent', r.ok && !(await spent(low.items[0])), r.note);
  const lie = await build([f50], 76, { total: 100n * E18 });
  r = await refused(lie.args(), 'Notes do not match the total'); rec('a false total is refused', r.ok && !(await spent(lie.items[0])), r.note);
  const f60 = [...(await fund(100)), ...(await fund(10))]; const part = await build(f60, 76); const pa = part.args();
  r = await refused([[pa[0][0]], ...pa.slice(1)], 'Notes do not match the total'); rec('sending only some of the buyer\'s notes is refused', r.ok && !(await spent(part.items[0])), r.note);
  const wrong = await build([f60[0]], 76, { change: changeNotes(23) });
  r = await refused(wrong.args(), 'Wrong number of commitments'); rec('a wrong number of change notes is refused', r.ok && !(await spent(wrong.items[0])), r.note);
  const frac = await build([f60[0]], 76, { change: [] }); frac.order.price += 1n; // 76.000...1 LTH
  r = await refused(frac.args(), 'Invalid proof'); rec('a price changed by 1 wei is refused', r.ok, r.note);
  r = await refused([[], ...pa.slice(1)], 'Bad number of notes'); rec('no notes: refused', r.ok, r.note);
  const zero = await build([f60[0]], 76, { merchant: Z }); r = await refused(zero.args(), 'Bad merchant'); rec('zero shop address: refused', r.ok, r.note);

  // ---- hostile shops
  const refusing = await deploy(K('Doubles.sol', 'RefusingShop')); const p5 = await build([f60[0]], 76, { merchant: refusing.target });
  r = await refused(p5.args(), 'Shop payment failed'); rec('a shop that refuses the coin: everything reverts, the note stays unspent', r.ok && !(await spent(p5.items[0])), r.note);
  const re = await deploy(K('Doubles.sol', 'ReenteringShop')); const p6 = await build([f60[0]], 76, { merchant: re.target });
  await (await re.arm(pay.target, pay.interface.encodeFunctionData('pay', [[], [newAddr(), E18, salt()], E18, [], ...(V2 ? [newAddr()] : [])]))).wait(); await send(p6.args());
  rec('a shop that calls pay() again while being paid is stopped and is paid once', (await re.tried()) && (await re.blocked()) && (await bal(re.target)) === 76n * E18, '');
  let plain = false; try { plain = (await (await stranger.sendTransaction({ to: pay.target, value: E18, gasLimit: 100000 })).wait()).status === 0; } catch { plain = true; }
  rec('a plain transfer to the router is refused; it holds nothing at the end', plain && (await bal(pay.target)) === 0n, '');

  const bad = results.filter((x) => !x).length;
  console.log('\n' + (results.length - bad) + ' of ' + results.length + ' checks passed');
  process.exit(bad ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
