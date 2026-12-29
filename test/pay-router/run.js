'use strict';
/*
 * Tests for contracts/LatheonPayRouter.sol: private payment of an exact price with change, with REAL withdraw_v6 proofs
 * (committed development keys) on a local EVM (ganache). Written at ETHChiangmai, 26 December 2026.
 *
 *   cd test/native-v8 && npm ci && cd ../pay-router && npm test          (V1, V2 and V3; node run.js v2 or v3 for one)
 *
 * V3 runs on nine V8.1 pools (10000 to 1) behind LatheonDistributionPoolV81Native, with withdraw_v7 proofs, and also
 * checks that router itself.
 *
 * Internal tests, not an audit. Exit code 0 means every check passed.
 */
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { createRequire } = require('module');
const ROOT = path.resolve(__dirname, '..', '..');
const req = createRequire(path.join(ROOT, 'test', 'native-v8', 'run.js'));
const solc = req('solc'), ganache = req('ganache'), snarkjs = req('snarkjs');
const { ethers } = req('ethers');
const { poseidon2, poseidon3, poseidon4 } = req('poseidon-lite');
const { canonicalSplit } = require('../../sdk/distribution.js');

const P = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const E18 = 10n ** 18n, LEVELS = 20, Z = ethers.ZeroAddress;
const V3 = process.argv[2] === 'v3', V2 = V3 || process.argv[2] === 'v2', NAME = V3 ? 'LatheonPayRouterV3' : V2 ? 'LatheonPayRouterV2' : 'LatheonPayRouter';   // V2 adds the one-time payer key
const D = (V3 ? [10000n, 5000n, 1000n, 500n, 100n, 50n, 10n, 5n, 1n] : [100n, 50n, 10n, 1n]).map((x) => x * E18), at = (lth) => D.indexOf(BigInt(lth) * E18);
const POOL = V3 ? 'LatheonShieldedPoolV81Native' : 'LatheonShieldedPoolV8Native', DIST = V3 ? 'LatheonDistributionPoolV81Native' : 'LatheonDistributionPoolV8Native', VER = V3 ? 'WithdrawVerifierV7' : 'WithdrawVerifierV6', CIRC = V3 ? 'withdraw_v7' : 'withdraw_v6';
const abi = ethers.AbiCoder.defaultAbiCoder();
const rnd = () => BigInt('0x' + crypto.randomBytes(31).toString('hex'));
const salt = () => ethers.hexlify(crypto.randomBytes(32));
const newAddr = () => ethers.Wallet.createRandom().address;
const tag = (s) => BigInt(ethers.keccak256(ethers.toUtf8Bytes(s))) % P;
const T_COMMIT = tag('latheon.v8.commit'), T_NULL = tag('latheon.v8.null');
const BUILD = path.join(ROOT, 'circuits', 'build', CIRC, CIRC);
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
    sources: { 'contracts/ILatheonV8.sol': src('ILatheonV8.sol'), 'contracts/Pool.sol': src(POOL + '.sol'), 'contracts/Dist.sol': src(DIST + '.sol'),
      'contracts/PoseidonT3.sol': src('PoseidonT3.sol'), 'contracts/Ver.sol': src(VER + '.sol'), 'contracts/Pay.sol': src(NAME + '.sol'), 'contracts/Doubles.sol': { content: DOUBLES } },
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.bytecode.linkReferences'] } } },
  })));
  const errors = (out.errors || []).filter((e) => e.severity === 'error');
  if (errors.length) { errors.forEach((e) => console.log(e.formattedMessage)); throw new Error('compilation failed'); }
  const warn = (out.errors || []).filter((e) => (V3 ? /contracts\/(Pay|Dist)\.sol/ : /contracts\/Pay\.sol/).test(e.formattedMessage));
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
  const ver = await deploy(K('Ver.sol', VER));
  const pools = []; for (const d of D) pools.push(await deploy(K('Pool.sol', POOL), [ver.target, d, Z], { PoseidonT3 }));
  const dist = await deploy(K('Dist.sol', DIST), [pools.map((p) => p.target)]);
  const pay = await deploy(K('Pay.sol', NAME), [dist.target]);
  rec('constructor: the router reads the pools of the distribution router', (await Promise.all(D.map((d, i) => i).map((i) => pay.pools(i)))).every((a, i) => a === pools[i].target), '');

  // ---- notes and proofs
  const zeros = [0n]; for (let i = 0; i < LEVELS; i++) zeros.push(poseidon2([zeros[i], zeros[i]]));
  const leaves = D.map(() => []);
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
    const ctx = await pool.ctx(), nullifierHash = V3 ? poseidon4([T_NULL, n.sk, n.vk, ctx]) : poseidon3([T_NULL, n.sk, ctx]);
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
  try { await pools[at(100)].connect(stranger).withdraw.staticCall(it.proof, it.root, it.nullifierHash, [pay.target, Z, 0n, p1.ref, chainId], GAS); } catch (e) { msg = e.message; }
  let direct = false; try { direct = (await (await pools[at(100)].connect(stranger).withdraw(it.proof, it.root, it.nullifierHash, [pay.target, Z, 0n, p1.ref, chainId], GAS)).wait()).status === 0; } catch { direct = true; }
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
  const tens = p1.change.filter((n) => n.pool === at(10)), ones = p1.change.filter((n) => n.pool === at(1));
  const p2 = await build([tens[0], ones[0], ones[1]], 12); const rc2 = await send(p2.args());
  rec('the change notes can be spent: 12 paid exactly with 10+1+1, no change', p2.commitments.length === 0 && (await bal(p2.order.merchant)) === 12n * E18 && paidEvent(rc2).args.change === 0n, 'gas ' + rc2.gasUsed);

  // ---- other amounts
  const p3 = await build([m100], 1); const rc3 = await send(p3.args());
  rec('price 1 from a 100 note: ' + (V3 ? 10 : 14) + ' change notes (99)', p3.commitments.length === (V3 ? 10 : 14) && (await bal(p3.order.merchant)) === E18, 'gas ' + rc3.gasUsed);
  const f110 = await fund(110); const p4 = await build(f110, 101); const rc4 = await send(p4.args());
  rec('two notes (100+10), price 101: change 9', (await bal(p4.order.merchant)) === 101n * E18 && p4.commitments.length === (V3 ? 5 : 9), 'gas ' + rc4.gasUsed);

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

  if (V3) {
    // ---- big notes
    const [big] = await fund(10000); const p7 = await build([big], 1); const rc7 = await send(p7.args());
    rec('price 1 from a 10,000 note: the change 9,999 is 20 notes, the most any payment from one note needs', p7.commitments.length === 20 && p7.change.every((n) => leaves[n.pool].includes(n.commitment)) && (await bal(p7.order.merchant)) === E18, 'gas ' + rc7.gasUsed);
    let worst = 0; for (let a = 1; a < 10000; a++) worst = Math.max(worst, Number(canonicalSplit(BigInt(a) * E18, D).total));
    rec('no amount below 10,000 needs more than 20 notes', worst === 20, String(worst));

    // ---- the router with a list of pools
    rec('router: poolCount() is 9; every pool and denomination in order; one more index reverts', (await dist.poolCount()) === 9n && (await Promise.all(D.map(async (d, i) => (await dist.pools(i)) === pools[i].target && (await dist.denominations(i)) === d))).every(Boolean) && await dist.pools(9).then(() => false, () => true), '');
    let same = true; for (const a of [1n, 5n, 999n, 9999n, 10000n, 16661n, 31234n, ...Array.from({ length: 30 }, () => rnd() % 40000n + 1n)]) { const [c, t] = await dist.split(a * E18), m = canonicalSplit(a * E18, D); same = same && t === m.total && c.length === 9 && c.every((x, i) => x === m.counts[i]); }
    rec('router: split() equals sdk/distribution.js', same, '');
    const no = async (f, text) => { try { await f(); return false; } catch (e) { const m = [e.reason, e.shortMessage, e.message, e.info && JSON.stringify(e.info), e.error && e.error.message].join('|'); if (!m.includes(text)) console.log('  got: ' + m.slice(0, 400)); return m.includes(text); } };
    const A9 = pools.map((p) => p.target), mk = (list) => () => deploy(K('Dist.sol', DIST), [list]);
    rec('router constructor: no pools, 17 pools, a zero address, a wrong order and a repeated pool are refused', (await no(mk([]), 'Bad number of pools')) && (await no(mk(Array(17).fill(A9[0])), 'Bad number of pools')) && (await no(mk([Z]), 'Zero pool')) && (await no(mk([A9[8], A9[7]]), 'descending')) && (await no(mk([A9[0], A9[0]]), 'descending')), '');
    const p300 = await deploy(K('Pool.sol', POOL), [ver.target, 300n * E18, Z], { PoseidonT3 });
    rec('router constructor: a denomination that does not divide the one before is refused', await no(mk([A9[3], p300.target]), 'divide each other'), '');
    const cs = (n) => Array.from({ length: n }, () => rnd());
    rec('router deposit: more than 32 notes, a wrong number of commitments, a repeated commitment and a wrong value are refused', (await no(() => dist.deposit.staticCall(330000n * E18, cs(33), { value: 330000n * E18, ...GAS }), 'Too many notes'))
      && (await no(() => dist.deposit.staticCall(6n * E18, cs(1), { value: 6n * E18 }), 'Wrong number')) && (await no(() => dist.deposit.staticCall(2n * E18, [5n, 5n], { value: 2n * E18 }), 'Duplicate')) && (await no(() => dist.deposit.staticCall(6n * E18, cs(2), { value: E18 }), 'must equal')), '');
    const all = await fund(16666); rec('router: 16,666 is one note in each of the nine pools', all.length === 9 && all.every((n, i) => n.pool === i), '');
    const rcpt = newAddr(), refs = all.map(() => salt()), items = [];
    for (let i = 0; i < all.length; i++) { const x = await prove(all[i], rcpt, refs[i]); items.push([x.pool, x.proof, x.root, x.nullifierHash, 0n, refs[i]]); }
    await (await pools[8].withdraw(items[8][1], items[8][2], items[8][3], [rcpt, Z, 0n, refs[8], chainId], GAS)).wait();
    const badPool = items.map((x) => x.slice()); badPool[0][0] = 9; rec('router withdrawMany: an unknown pool index is refused', await no(() => dist.withdrawMany.staticCall(badPool, rcpt, Z, GAS), 'Unknown pool'), '');
    const wm = await (await dist.connect(sender).withdrawMany(items, rcpt, Z, GAS)).wait(), evs = wm.logs.filter((l) => l.address === dist.target).map((l) => dist.interface.parseLog(l));
    rec('router withdrawMany over all nine pools: the note already withdrawn is skipped, the other eight are paid', (await bal(rcpt)) === 16666n * E18 && evs.some((e) => e.name === 'NoteSkipped' && e.args.pool === 8n) && evs.some((e) => e.name === 'WithdrawnMany' && e.args.paid === 8n && e.args.skipped === 1n) && (await bal(dist.target)) === 0n, 'gas ' + wm.gasUsed);
  }

  const bad = results.filter((x) => !x).length;
  console.log('\n' + (results.length - bad) + ' of ' + results.length + ' checks passed');
  process.exit(bad ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
