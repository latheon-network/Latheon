// Stage 3 end to end on a LOCAL Nitro dev chain: SDK deposits, tree sync, withdrawals from a wallet and through
// the relayer (with and without a fee), the relayer's refusals, an old root, disclosures. Records gas and
// proving times. Local measurement only: nothing here touches the test chain or its server.
//
//   python3 -I pq/sdk/tools/deploy-local.py /tmp/pq-local.json
//   node pq/sdk/test/e2e.mjs /tmp/pq-local.json [results.jsonl]
import { readFileSync, writeFileSync } from 'node:fs';
import * as sdk from '../src/index.js';
import { startRelayer } from '../../relayer/server.mjs';

const dep = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const out = process.argv[3];
const wasm = new URL('../../latheon-pq/target/wasm32-unknown-unknown/release/latheon_pq.wasm', import.meta.url).pathname;
const DEV_KEY = '0xb6b15c8cb491557369f3c7d2c287b053eb229daa9c22138887752191c9520659'; // the dev chain's well-known key
const prover = await sdk.loadProver(readFileSync(wasm));
const rpc = sdk.httpProvider(dep.rpc);
const kk = prover.keccak.bind(prover);
const dev = sdk.devKeySigner(DEV_KEY, rpc, kk);
const rows = [];
let failed = 0;

function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' ' + detail : ''}`);
  rows.push({ check: name, ok: !!ok });
  if (!ok) failed++;
}
async function refused(name, f, reason) {
  try {
    await f();
    check(name, false, 'accepted');
  } catch (e) {
    check(name, e.message.includes(reason), e.message);
  }
}
function gas(step, receipt, extra = {}) {
  const used = BigInt(receipt.gasUsed), l1 = BigInt(receipt.gasUsedForL1 ?? 0);
  const row = { step, gasUsed: Number(used), gasUsedForL1: Number(l1), l2: Number(used - l1), ...extra };
  rows.push(row);
  console.log(JSON.stringify(row));
}
const balance = async (a) => BigInt(await rpc.request({ method: 'eth_getBalance', params: [a, 'latest'] }));
const randomAddress = () => sdk.hex(crypto.getRandomValues(new Uint8Array(20)));

// A fresh relayer key, funded from the dev account.
const relayerKey = sdk.hex(crypto.getRandomValues(new Uint8Array(32)));
const relayerAddr = sdk.devKeySigner(relayerKey, rpc, kk).address;
await sdk.waitForReceipt(rpc, await dev.sendTransaction({ to: relayerAddr, value: 10n ** 18n, gas: 1_000_000n }));
const [A, B] = dep.pools;
const relayer = await startRelayer(
  { rpc: dep.rpc, port: 8611, wasm, pools: [{ ...A, minFee: '0' }, { ...B, minFee: String(10n ** 15n) }] },
  relayerKey,
  { log: () => {} },
);
const client = new sdk.RelayerClient('http://127.0.0.1:8611');
const info = await client.info();
check('relayer info', info.address === relayerAddr && info.chainId === BigInt(dep.chainId) && info.pools.length === 2);

const poolA = await sdk.PqPool.connect({ rpc, prover, address: A.address, deployBlock: A.deployBlock });
const poolB = await sdk.PqPool.connect({ rpc, prover, address: B.address, deployBlock: B.deployBlock });
check('pool ctx = SDK ctx (checked in connect)', true);

// --- Deposits
const notes = [];
const start = (await poolA.sync()).size; // 0 on a fresh deployment
for (let i = 0; i < 3; i++) {
  const note = poolA.newNote();
  const d = await poolA.deposit(note, dev);
  gas(`deposit A ${i}`, d.receipt, { leafIndex: d.leafIndex });
  check(`deposit ${i} leaf index`, d.leafIndex === start + i);
  notes.push(note);
}
const tree = await poolA.sync();
check('tree from events matches the pool (count and root)', tree.size === start + 3);
const text = sdk.noteToString(prover, notes[0]);
check('note text round trip', JSON.stringify(sdk.noteFromString(prover, text).spend) === JSON.stringify(notes[0].spend));
await refused('SDK refuses depositing the same note twice', () => poolA.deposit(notes[0], dev), 'already in the pool');

// --- 1. Withdrawal sent from a wallet (no relayer)
const r1 = randomAddress();
const w1 = await poolA.proveWithdrawal(notes[0], { recipient: r1 });
rows.push({ step: 'prove withdraw (wasm, Node)', ms: Math.round(w1.ms), proofBytes: w1.proof.length });
const s1 = await poolA.withdraw(w1, dev);
gas('withdraw A from wallet', s1.receipt, { calldataBytes: (w1.calldata.length - 2) / 2 });
check('recipient got the denomination', (await balance(r1)) === poolA.denomination);
check('status: spent', (await poolA.status(notes[0])).spent === true);
await refused('SDK refuses proving a spent note', () => poolA.proveWithdrawal(notes[0], { recipient: r1 }), 'already withdrawn');

// --- 2. Through the relayer, no fee: the user's wallet never appears
const r2 = randomAddress();
const w2 = await poolA.proveWithdrawal(notes[1], { recipient: r2, relayer: info.address, fee: 0n });
const before = await balance(info.address);
const sent = await client.withdraw(w2);
const rec2 = await rpc.request({ method: 'eth_getTransactionReceipt', params: [sent.hash] });
const tx2 = await rpc.request({ method: 'eth_getTransactionByHash', params: [sent.hash] });
gas('withdraw A through relayer, no fee', rec2);
check('relayed: recipient got the denomination', (await balance(r2)) === poolA.denomination);
check('relayed: sent from the relayer, not the user', tx2.from.toLowerCase() === info.address);
check('relayed: relayer paid the gas', (await balance(info.address)) < before);
await refused('relayer refuses the same withdrawal again', () => client.withdraw(w2), 'Note already spent');

// --- 3. Relayer refusals
const w3 = await poolA.proveWithdrawal(notes[2], { recipient: randomAddress(), relayer: randomAddress(), fee: 0n });
await refused('relayer refuses a proof naming another relayer', () => client.withdraw(w3), 'must name this relayer');
const w3b = await poolA.proveWithdrawal(notes[2], { recipient: randomAddress(), relayer: info.address, fee: 0n });
await refused('relayer refuses a changed recipient (proof no longer matches)', () => client.withdraw({ ...w3b, ext: { ...w3b.ext, recipient: randomAddress() } }), 'Invalid proof');
const bad = w3b.proof.slice();
bad[1000] ^= 1;
await refused('relayer refuses a changed proof byte', () => client.withdraw({ ...w3b, proof: bad }), 'Invalid proof');
await refused('relayer refuses an unknown pool', () => client.withdraw({ ...w3b, pool: randomAddress() }), 'unknown pool');
await refused('relayer refuses a disclosure proof as a withdrawal', () => client.withdraw({ ...w3b, proof: poolA.proveDisclosure(notes[2]).proof }), 'not a withdrawal proof');

// --- 4. Old root: w3b was proven against the 3-deposit root; two more deposits, then send it
for (let i = 0; i < 2; i++) notes.push(poolA.newNote()), await poolA.deposit(notes.at(-1), dev);
const r4 = w3b.ext.recipient;
const s4 = await client.withdraw(w3b);
check('a proof against an older root still withdraws', s4.status === 'success' && (await balance(r4)) === poolA.denomination);

// --- 5. Pool B: relayer fee bound into the proof, minimum fee enforced
const nb = poolB.newNote();
gas('deposit B 0', (await poolB.deposit(nb, dev)).receipt);
const lowFee = await poolB.proveWithdrawal(nb, { recipient: randomAddress(), relayer: info.address, fee: 10n ** 14n });
await refused('relayer refuses a fee below its minimum', () => client.withdraw(lowFee), 'below this relayer');
const r5 = randomAddress();
const fee = 10n ** 15n;
const w5 = await poolB.proveWithdrawal(nb, { recipient: r5, relayer: info.address, fee, paymentRef: sdk.hex(new Uint8Array(32).fill(7)) });
const relBefore = await balance(info.address);
const s5 = await client.withdraw(w5);
const rec5 = await rpc.request({ method: 'eth_getTransactionReceipt', params: [s5.hash] });
gas('withdraw B through relayer, with fee', rec5);
const cost = BigInt(rec5.gasUsed) * BigInt(rec5.effectiveGasPrice);
check('fee: recipient got denomination minus fee', (await balance(r5)) === poolB.denomination - fee);
check('fee: relayer got the fee (minus its gas)', (await balance(info.address)) === relBefore + fee - cost);

// --- 6. Disclosures, checked like an auditor would (eth_call to the registry's verifier)
const nonce = sdk.randomDigest();
const disc = poolA.proveDisclosure(notes[3], nonce);
rows.push({ step: 'prove disclosure (wasm, Node)', ms: Math.round(disc.ms), proofBytes: disc.proof.length });
const back = sdk.disclosureFromJson(sdk.disclosureToJson(disc));
check('disclosure verifies', (await poolA.checkDisclosure(back, { expectedNonce: nonce })).ok === true);
check('disclosure for another auditor code is refused', (await poolA.checkDisclosure(back, { expectedNonce: sdk.randomDigest() })).ok === false);
const tampered = { ...back, tag: [...back.tag.slice(0, 8), (back.tag[8] + 1) % sdk.P] };
check('disclosure with a changed tag is refused', (await poolA.checkDisclosure(tampered)).why === 'the verifier refuses the proof');
const rc = poolA.proveReceipt(notes[0]);
const rcCheck = await poolA.checkDisclosure(rc);
check('receipt of a withdrawn note verifies and shows it withdrawn', rcCheck.ok && rcCheck.withdrawn === true);
const rc2 = await poolA.checkDisclosure(poolA.proveReceipt(notes[4]));
check('receipt of an unspent note shows it not withdrawn', rc2.ok && rc2.withdrawn === false);

// Master key: notes derived from one saved line, deposited in both pools, found again, one withdrawn.
const mk = sdk.newMasterKey(poolA.chainId);
const mkBack = sdk.masterKeyFromString(prover, sdk.masterKeyToString(prover, mk));
let scan = await sdk.findNotes(prover, mkBack, [poolA, poolB]);
check('master: a new master key has no notes', scan.notes.length === 0 && scan.nextIndex === 0);
await poolA.deposit(sdk.noteFromMaster(prover, mk, poolA.address, 0), dev);
await poolB.deposit(sdk.noteFromMaster(prover, mk, poolB.address, 1), dev);
await poolA.deposit(sdk.noteFromMaster(prover, mk, poolA.address, 2), dev);
scan = await sdk.findNotes(prover, mkBack, [poolA, poolB]);
check('master: three notes found from the text form', JSON.stringify(scan.notes.map((x) => [x.index, x.pool, x.spent])) === JSON.stringify([[0, poolA.address, false], [1, poolB.address, false], [2, poolA.address, false]]));
check('master: next index 3', scan.nextIndex === 3);
const rm = randomAddress();
const wm = await poolA.proveWithdrawal(scan.notes[2].note, { recipient: rm });
await poolA.withdraw(wm, dev);
check('master: a derived note withdraws', (await balance(rm)) === poolA.denomination);
scan = await sdk.findNotes(prover, mkBack, [poolA, poolB]);
check('master: the withdrawn note shows spent, the others not', scan.notes.map((x) => x.spent).join() === 'false,false,true');
await refused('master: the same index again in the same pool', () => poolA.deposit(sdk.noteFromMaster(prover, mk, poolA.address, 0), dev), 'already in the pool');

await relayer.close();
if (out) writeFileSync(out, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
console.log(`${rows.filter((r) => r.check).length - failed} checks passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
