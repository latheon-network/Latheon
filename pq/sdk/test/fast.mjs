// Path C off chain (src/fast.js) without a chain: the claim encoding and ext against a vector the Rust pool made
// and read itself (pq/pool/tests/vectors/fast-claim.json), the calldata layout, proof files, mirrors, and the
// watcher's decisions against a stand-in RPC whose verifiers say yes or no.
// Usage: node pq/sdk/test/fast.mjs [path/to/latheon_pq.wasm]
import { readFileSync } from 'node:fs';
import * as sdk from '../src/index.js';
import { bytes, concat, hex, readUint, wordAddress, wordUint } from '../src/abi.js';

const { fast } = sdk;
const here = (p) => new URL(p, import.meta.url);
const wasmPath = process.argv[2] ?? here('../../latheon-pq/target/wasm32-unknown-unknown/release/latheon_pq.wasm');
const prover = await sdk.loadProver(readFileSync(wasmPath));
let passed = 0;
function check(name, ok, detail = '') {
  if (!ok) {
    console.log(`FAIL ${name} ${detail}`);
    process.exitCode = 1;
  } else passed++;
}
const throws = (f) => { try { f(); return false; } catch { return true; } };

// ---- the claim, against the pool's own reading
const v = JSON.parse(readFileSync(here('../../pool/tests/vectors/fast-claim.json')));
const claim = fast.encodeClaim(prover, {
  pqNullifier: v.pqNullifier, classicNullifier: BigInt(v.classicNullifier), index: v.index, recipient: v.recipient,
  feeUnits: v.feeUnits, relayerIndex: v.relayerIndex, reference: v.reference,
});
check('claim bytes equal the pool test\'s claim', hex(claim) === v.claim, hex(claim));
const d = fast.decodeClaim(claim);
check('decodeClaim reads back every field', d.index === v.index && d.recipient === v.recipient && d.feeUnits === v.feeUnits && d.relayerIndex === v.relayerIndex && d.reference === v.reference);
const ext = fast.claimExt(claim, { relayer: v.relayer, denomination: BigInt(v.denomination), chainId: BigInt(v.chainId) });
check('ext keccak equals the pool\'s claimExtDataHash', hex(fast.extKeccak(prover, ext)) === v.extKeccak);
check('classic extDataHash (mod p) equals the pool\'s', fast.classicExtDataHash(prover, ext) === BigInt(v.classicExtDataHash));
check('fee in wei is denomination x millionths', ext.fee === (BigInt(v.denomination) * 2500n) / 1000000n);
const pqOnly = fast.encodeClaim(prover, { pqNullifier: v.pqNullifier, classicNullifier: null, index: 1, recipient: v.recipient, relayerIndex: 1 });
check('mode PQ: the classic key is zero', pqOnly.slice(16, 32).every((x) => x === 0) && pqOnly.slice(0, 16).some((x) => x));
check('a fee above 1,000,000 millionths is refused', throws(() => fast.encodeClaim(prover, { pqNullifier: v.pqNullifier, classicNullifier: 1n, index: 0, recipient: v.recipient, feeUnits: 1000001, relayerIndex: 1 })));
check('a zero recipient is refused', throws(() => fast.encodeClaim(prover, { pqNullifier: v.pqNullifier, classicNullifier: 1n, index: 0, recipient: '0x' + '00'.repeat(20), relayerIndex: 1 })));
check('splitClaims refuses a partial claim', throws(() => fast.splitClaims(hex(claim.slice(0, 77)))));

// ---- calldata, decoded back
const claims = hex(concat(claim, pqOnly));
const ch = bytes(fast.calldata.challenge(prover, 5, claims, 1, fast.KIND.MISSING));
check('challenge: selector, batch, offset 0x80, claim, kind, then the claims', hex(ch.slice(0, 4)) === hex(prover.keccak(new TextEncoder().encode('challenge(uint256,bytes,uint256,uint8)')).slice(0, 4))
  && readUint(ch.slice(4), 0) === 5n && readUint(ch.slice(4), 1) === 0x80n && readUint(ch.slice(4), 2) === 1n && readUint(ch.slice(4), 3) === 2n
  && readUint(ch.slice(4), 4) === 156n && hex(ch.slice(4 + 160, 4 + 160 + 156)) === claims && (ch.length - 4) % 32 === 0);
const entry = fast.proofEntry({ claim, classicRoot: 11n, classicNullifier: 12345n, root: [1, 2, 3, 4, 5, 6, 7, 8, 9], nullifier: v.pqNullifier, classicProof: hex(new Uint8Array(256).fill(7)), proof: '0x0102030405' });
const de = bytes(fast.calldata.defend(prover, 5, 0, claims, entry));
const body = de.slice(4);
const off1 = Number(readUint(body, 30)), off2 = Number(readUint(body, 31));
check('defend: offsets of claims and proof are canonical', off1 === 1024 && off2 === 1024 + 32 + 160 && Number(readUint(body.slice(off1), 0)) === 156 && Number(readUint(body.slice(off2), 0)) === 5 && body.length === off2 + 64);
check('defend: roots, nullifiers and the classic proof in place', readUint(body, 2) === 11n && readUint(body, 3) === 12345n && readUint(body, 4) === 1n && readUint(body, 13) === 1n && body[22 * 32] === 7);

// ---- proof files and mirrors
const file = fast.proofFile({ chainId: 412346n, pool: '0x' + 'AB'.repeat(20), batch: 3, entries: [entry] });
check('a proof file parses back', fast.parseProofFile(JSON.stringify(file)).entries[0].claim === entry.claim);
check('another format is refused', throws(() => fast.parseProofFile('{"format":"x","entries":[]}')));
const store = new Map();
const mirror = async (url, opts = {}) => {
  if (opts.method === 'POST') { const e = JSON.parse(opts.body); store.set(fast.claimId(prover, e.claim), e); return { ok: true }; }
  const id = url.split('/claims/')[1].replace('.json', '');
  return store.has(id) ? { ok: true, json: async () => store.get(id) } : { ok: false };
};
const down = async () => { throw new Error('unreachable'); };
check('publishEntry reaches the mirror that answers', (await fast.publishEntry(['https://m1'], entry, { fetch: mirror })).length === 1);
check('fetchEntry finds it, skipping a mirror that is down', (await fast.fetchEntry(prover, ['https://down', 'https://m1'], claim, { fetch: (u, o) => (u.includes('down') ? down() : mirror(u, o)) }))?.claim === entry.claim);
check('fetchEntry ignores an entry for another claim', (await fast.fetchEntry(prover, ['https://bad'], claim, { fetch: async () => ({ ok: true, json: async () => ({ ...entry, claim: hex(pqOnly) }) }) })) === null);

// ---- the watcher against a stand-in RPC
const POOL = '0x' + '11'.repeat(20), REG = '0x' + '22'.repeat(20), PQV = '0x' + '33'.repeat(20), CV = '0x' + '44'.repeat(20);
const S = (s) => hex(prover.keccak(new TextEncoder().encode(s)).slice(0, 4));
const W = 18 * 3600;
function chain({ pqOk = true, classicOk = true, rootsOk = true, batchTime = 1000, state = {}, open = 0, done = false, settled = 0 }) {
  const rootsHash = rootsOk ? hex(prover.keccak(concat(wordUint(11n), new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((x) => [0, 0, 0, x]))))) : hex(new Uint8Array(32));
  const answers = {
    [S('denomination()')]: () => wordUint(BigInt(v.denomination)),
    [S('registry()')]: () => wordAddress(REG),
    [S('fastPathParams()')]: () => concat(wordUint(W), wordUint(W), wordUint(10n), wordUint(20n), wordUint(8n)),
    [S('ctx()')]: () => concat(...Array(9).fill(0).map(() => wordUint(3))),
    [S('classicCtx()')]: () => wordUint(99n),
    [S('verifiers()')]: () => concat(wordAddress(PQV), wordAddress(CV), wordUint(1)),
    [S('relayer(uint256)')]: () => concat(wordAddress(v.relayer), wordUint(0), wordUint(0), wordUint(0), wordUint(0)),
    [S('rootsHash(uint256)')]: () => bytes(rootsHash),
    [S('batch(uint256)')]: () => concat(new Uint8Array(32), wordUint(1), wordUint(batchTime), wordUint(1), wordUint(0), wordUint(2), wordUint(open), wordUint(done ? 1 : 0), wordUint(settled)),
    [S('claimState(uint256,uint256)')]: (data) => { const k = Number(readUint(bytes(data).slice(4), 1)); const s = state[k] || { state: 0, time: 0 }; return concat(wordAddress('0x' + '55'.repeat(20)), wordUint(s.time), wordUint(s.state), wordUint(1)); },
  };
  return {
    request: async ({ method, params }) => {
      if (method === 'eth_chainId') return '0x' + BigInt(v.chainId).toString(16);
      if (method !== 'eth_call') throw new Error(method);
      const { to, data } = params[0];
      if (to === PQV) return hex(wordUint(pqOk ? 1 : 0));
      if (to === CV) return hex(wordUint(classicOk ? 1 : 0));
      const f = answers[data.slice(0, 10)];
      if (!f) throw new Error('no answer for ' + data.slice(0, 10));
      return hex(f(data));
    },
  };
}
const ev = { batch: 4, claims: hex(concat(claim, claim.slice())) };
const good = fast.proofEntry({ claim, classicRoot: 11n, classicNullifier: 12345n, root: [1, 2, 3, 4, 5, 6, 7, 8, 9], nullifier: v.pqNullifier, classicProof: hex(new Uint8Array(256)), proof: '0x01' });
const plan = async (opts, find, now) => (await fast.FastPool.connect({ rpc: chain(opts), prover, address: POOL })).plan(ev, { findEntry: find, now });
const p0 = await fast.FastPool.connect({ rpc: chain({}), prover, address: POOL });
check('checkEntry: a matching entry with both verifiers saying yes is valid', (await p0.checkEntry(claim, good, fast.MODE.BOTH)).ok);
check('checkEntry: wrong roots', (await (await fast.FastPool.connect({ rpc: chain({ rootsOk: false }), prover, address: POOL })).checkEntry(claim, good, 1)).reason === 'roots do not match the deposit');
check('checkEntry: the classic verifier says no', (await (await fast.FastPool.connect({ rpc: chain({ classicOk: false }), prover, address: POOL })).checkEntry(claim, good, 1)).reason === 'invalid classic proof');
check('checkEntry: in mode PQ the classic verifier is not asked', (await (await fast.FastPool.connect({ rpc: chain({ classicOk: false }), prover, address: POOL })).checkEntry(claim, good, fast.MODE.PQ)).ok);
check('checkEntry: another nullifier', (await p0.checkEntry(claim, { ...good, classicNullifier: '7' }, 1)).reason === 'classic nullifier does not match the claim');
const t0 = 1000;
let a = await plan({}, async () => good, t0 + 60);
check('plan: valid claims in the window: nothing to do', a.length === 0, JSON.stringify(a));
a = await plan({ pqOk: false }, async () => good, t0 + 60);
check('plan: a failing proof: challenge kind 1 with bond C, for both claims', a.length === 2 && a.every((x) => x.action === 'challenge' && x.kind === 1 && x.value === 10n && x.reason === 'invalid proof'));
a = await plan({}, async () => null, t0 + 60);
check('plan: no entry yet, within the grace: wait', a.length === 0);
a = await plan({}, async () => null, t0 + 700);
check('plan: no entry after the grace: challenge kind 2 with bond M', a.length === 2 && a.every((x) => x.kind === 2 && x.value === 8n));
a = await plan({ state: { 0: { state: 1, time: t0 + 100 } }, open: 1 }, async () => good, t0 + 200);
check('plan: a challenged claim with a valid entry: defend it', a.length === 1 && a[0].action === 'defend' && a[0].k === 0);
a = await plan({ state: { 1: { state: 1, time: t0 + 100 } }, open: 1 }, async () => null, t0 + 100 + W);
check('plan: a challenge whose defence window is over: expire it, and finalize the other claim', a.length === 2 && a[0].action === 'expire' && a[0].k === 1 && a[1].action === 'finalize' && a[1].mask === 1);
a = await plan({ state: { 1: { state: 1, time: t0 + W - 10 } }, open: 1 }, async () => null, t0 + W);
check('plan: window over with a dispute still running: finalize only the undisputed claim', a.length === 1 && a[0].action === 'finalize' && a[0].mask === 1);
a = await plan({ state: { 1: { state: 1, time: t0 + W - 10 } }, open: 1, settled: 1 }, async () => null, t0 + W);
check('plan: … and once it is settled, nothing more until the dispute ends', a.length === 0);
a = await plan({ state: { 1: { state: 2, time: t0 + W } }, settled: 1 }, async () => good, t0 + W + 5);
check('plan: a defended claim: finalize it alone', a.length === 1 && a[0].mask === 2);
const fi = bytes(fast.calldata.finalize(prover, 5, claims, 0xffffffff)).slice(4);
check('finalize: batch, offset 0x60, mask, then the claims', readUint(fi, 0) === 5n && readUint(fi, 1) === 0x60n && readUint(fi, 2) === 0xffffffffn && readUint(fi, 3) === 156n);
a = await plan({}, async () => good, t0 + W);
check('plan: window over, nothing open: finalize', a.length === 1 && a[0].action === 'finalize' && a[0].mask === 3);
a = await plan({ done: true }, async () => good, t0 + W);
check('plan: a finalized batch: nothing', a.length === 0);

console.log(process.exitCode ? 'SOME CHECKS FAILED' : `ALL ${passed} CHECKS PASSED`);
