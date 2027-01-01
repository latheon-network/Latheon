# Stage 3: the post-quantum SDK

**Not for use.** Not reviewed, not audited, not deployed, not for real funds. Run on a local Nitro dev chain
only; nothing here touches the test chain, its server, the V8 SDK in `sdk/` or the site.

An ES module with no dependencies, for the browser and Node 22. Everything it hashes or proves goes through
the stage 1 module built for WebAssembly (`pq/latheon-pq`, new exports in `src/wasm.rs`), so the browser
computes exactly what the circuits and the pool compute.

| File | What it does |
|---|---|
| [`src/index.js`](src/index.js) | Notes, the pool's Poseidon2 tree, deposits, withdrawals, the relayer client, disclosures and receipts |
| [`src/wasm.js`](src/wasm.js) | Loads the prover module: Poseidon2 `H(tag, a, b)`, keccak, `limbs(keccak(...))`, proofs in the on-chain LPQ1 format |
| [`src/abi.js`](src/abi.js) | The pool's fixed ABI, by hand |
| [`src/signer.js`](src/signer.js) | `walletSigner(window.ethereum)` for browsers; `devKeySigner` for local dev chains and tests only |

```js
import * as sdk from './src/index.js';
const prover = await sdk.loadProver(new URL('latheon_pq.wasm', location.href));
const rpc = sdk.httpProvider('http://127.0.0.1:8547');
const pool = await sdk.PqPool.connect({ rpc, prover, address, deployBlock }); // checks the pool's ctx
const note = pool.newNote();                     // two random digests from crypto.getRandomValues
const text = sdk.noteToString(prover, note);     // lpq1-<chain>-<pool>-<keys>-<checksum>; save it first
await pool.deposit(note, await sdk.walletSigner(window.ethereum));

const relayer = new sdk.RelayerClient('http://127.0.0.1:8611');
const info = await relayer.info();
const w = await pool.proveWithdrawal(note, { recipient, relayer: info.address, fee: info.pools[0].minFee });
await relayer.withdraw(w);                       // or pool.withdraw(w, signer)

// Master key: one saved line for all notes on this chain (lpqm1-<chain>-<master>-<checksum>)
const mk = sdk.newMasterKey(pool.chainId);
const saved = sdk.masterKeyToString(prover, mk);  // save it first: it spends every note it finds
const { notes, nextIndex } = await sdk.findNotes(prover, sdk.masterKeyFromString(prover, saved), [pool]);
await pool.deposit(sdk.noteFromMaster(prover, mk, pool.address, nextIndex), signer);

const d = pool.proveDisclosure(note, auditorCode); // or proveReceipt: deposit and withdrawal are one note
await pool.checkDisclosure(d, { expectedNonce: auditorCode }); // what the auditor runs: eth_call, no gas
```

What it checks before a proof is made or a transaction sent:

- `connect`: the pool's `deployChainId()` is the RPC's chain, and the pool's `ctx()` equals the ctx the SDK
  computes for (chain, address), so every proof made here is bound to that pool.
- `sync`: the tree rebuilt from `Deposit` events up to one block has the pool's `nextIndex()` and
  `currentRoot()` at that block. A missing, extra or reordered event fails here. A refused log range is split.
- `deposit`: the commitment is not already in the pool, and deposits are not paused.
- `proveWithdrawal`: the note is not spent, it is in the tree, the fee is at most the denomination and has a
  relayer, the destination is this chain; the proof's public values equal what the SDK expects.
- `withdraw`: an `eth_call` first, so a withdrawal the pool would refuse costs no gas.
- Notes carry a 4-byte checksum against typing errors (not a signature). The prover's buffer is wiped after
  each proof.

## Path C off chain: claims, proof files, watcher (`src/fast.js`, `sdk.fast`)

For the hybrid pool's fast path (`docs/pq-fast-path-spec.md`):

- `encodeClaim`, `decodeClaim`, `splitClaims`, `pqKey`, `classicKey`, `claimExt`: the 78-byte claim and the ext its
  proofs must be made for, checked against a claim the Rust pool built and read itself
  (`pq/pool/tests/vectors/fast-claim.json`);
- `proofEntry`, `proofFile`, `parseProofFile`: what `defend` needs for one claim, and the file a relayer publishes per
  batch (`latheon-fast-proofs/1`); `publishEntry` and `fetchEntry` talk to mirrors (`POST {base}/claims`,
  `GET {base}/claims/{claimId}.json`, `claimId` = keccak256 of the claim), so a wallet can publish its own proof
  next to the relayer's;
- `FastPool`: reads the pool's state, `checkEntry` checks an entry exactly as `defend` would (roots by deposit
  index, keys, then `eth_call` on the registry's verifiers), and `plan` proposes what to send for a batch:
  challenge (kind 1 for a proof that fails, kind 2 when no proof was found after a grace period), defend, expire,
  finalize, with the calldata and the bond. It never sends anything itself;
- `calldata`: `claimBatch`, `challenge`, `defend`, `expire`, `finalize` (with a mask of claims), `collect`.

Since 29 December 2026 `finalize` settles claims one by one and `plan` proposes it for the undisputed claims while
others are still disputed (run of 29 December below; the run of 28 December is from before that change).

`test/fast.mjs` (34 checks) uses a stand-in RPC. `test/e2e-fast-watcher.mjs` runs wallet, relayer and watcher end to
end on a local Nitro dev chain.

### Results of 29 December 2026 (local Nitro dev chain, `../pool/results/e2e-fast-watcher-2026-12-29.jsonl`)

The same run with `finalize(b, claims, mask)`: claim 2's kind-2 challenge comes 10 minutes after the others, so its
defence window is still open when the challenge window ends. 41 checks, all passed. What `plan` proposed, each
time the expected actions, and what happened when the watcher sent them:

| When | `plan` proposed |
|---|---|
| right after the claim | challenge kind 1 for claim 1 (corrupted STARK proof) |
| after a third party challenged claim 3 | defend claim 3 (passed, defender got C) |
| after the 10-minute grace period | challenge kind 2 for claim 2 (no entry) |
| after the window | expire claim 1 (watcher got B + C) and finalize mask 0b1001: claims 0 and 3 paid at once while claim 2 is still disputed |
| after the wallet published claim 2's entry | defend claim 2 (passed, defender got M, relayer's count 0 → 1) |
| after that defence | finalize mask 0b0100: claim 2 paid, batch done, nothing locked |
| at every other step | nothing |

L2 gas: `claimBatch` of 4 469,670; `challenge` 178,354 (both kinds); `defend` mode BOTH 2,442,298 / 2,473,513; `expire`
129,943; `finalize` mask 0b1001 205,679 and mask 0b0100 165,504 (452 bytes each).

### Results of 28 December 2026 (local Nitro dev chain, `../pool/results/e2e-fast-watcher-2026-12-28.jsonl`)

Local nitro-node v3.13.0-b72783f `--dev` only; nothing touched the test chain, its server or a live contract. One
hybrid pool with PoseidonT3 (slot 10), `W = D = 64,800` s (slots 96-97), bonds in the registry (`C = 1` coin,
`B = 2` coins, `M = 0.8` coin), classic verifier `WithdrawVerifierV7` (V8.1, `withdraw_v7`, development keys); six
deposits. The wallet built both proofs for each claim's ext, the claim with `encodeClaim` and the entry with
`proofEntry`; the relayer sent `calldata.claimBatch` (4 claims, not fronted) and published entries to a mirror (a
local HTTP server, `publishEntry`); the watcher found entries with `fetchEntry`, asked `FastPool.plan` at each step
and sent exactly what it proposed. 40 checks, all passed.

| When | `plan` proposed (expected the same) |
|---|---|
| right after the claim | challenge kind 1 for claim 1 (entry with a corrupted STARK proof, reason "invalid proof", bond C) |
| after that challenge | nothing |
| after a third party challenged the honest claim 3 | defend claim 3; the defence passed and paid the defender C |
| after the 10-minute grace period | challenge kind 2 for claim 2 (no entry, bond M) |
| after that challenge | nothing |
| after the wallet published claim 2's entry | defend claim 2; the defence passed, paid M, the relayer's count went from 0 to 1 |
| before the window ends | nothing (nothing at any point for the honest claim 0) |
| after 18 hours | expire claim 1; the watcher received B + C, the relayer lost B of stake |
| after the expiry | finalize; claims 0, 2 and 3 paid `denomination - fee`, claim 1 nothing; nothing locked |
| after finalization | nothing |

`finalize` is per batch, so the honest claim 0 was paid once the batch's last dispute (the expiry of claim 1)
closed. L2 gas (`gasUsed - gasUsedForL1`) of what was sent:

| Step | L2 gas | Calldata |
|---|---|---|
| `claimBatch`, 4 claims, not fronted | 469,285 | 420 bytes |
| `challenge` kind 1 / kind 2 (4-claim batch) | 177,957 / 177,957 | 484 bytes |
| `defend`, mode BOTH (V8.1 Groth16 and STARK), claim 3 / claim 2 | 2,448,710 / 2,452,750 | 61,220 / 60,196 bytes |
| `expire` | 129,545 | 452 bytes |
| `finalize`, 4 claims (one expired) | 265,506 | 420 bytes |
| `registerRelayer` / `stake` | 145,869 / 102,492 | 100 / 4 bytes |
| Deposit into the empty pool / next five | 2,408,065 / 1,296,174-1,304,924 | 324 bytes |

Nothing found that does not match the specification or `src/fast.js`.

## The V9 wallet (`src/wallet.js`, step 5, 1 January 2027)

One file for the buyer's page, the shop's page and the demo.

- **One key** (`lkey1-<chain>-<64 hex>-<check>`) restores all money. Every operation has a lane of its own (kind, number): kind 1
  the wallet's notes, kind 2 the orders of a shop. A lane gives both halves of its notes and the one-time pair that signs an
  order or proves who paid. A lane's number is written down before it is used.
- **`HybridPools`** reads all pools with one log request and checks the numbers of the deposits, and before a proof the roots, against
  the pool. A note paid on the fast path counts as spent from its *claim*: the pool's `isSpent` and `isClassicSpent` say no until the
  challenge window ends, 18 hours later. A claim that expired frees the note again. A note whose two halves do not belong
  together is not counted as money.
- **`HybridWallet`**: `scan`, `newOrder`, `isPaid`, `pay` (or `prepare` while the buyer reads the price, then `send`), `askRefund`, `checkRefund`,
  `refund`, `join`, `depositTx`. When the relayer's answer is lost, the chain is asked.
- Orders and refund requests are *papers*: encrypted with AES-256 under a secret that only the QR code carries, and left at the relayer under a
  number made from it (`POST /papers`, `GET /papers/<id>`). The relayer cannot read or change them.
- An order can carry a receipt (`{ shop, number, items }`, at most 50 items; they must add up to the price). `provePaid`, `proveReceived` and `checkProof` prove
  one payment to one checker. `closeDay` and [`src/report.js`](src/report.js) make and check the sales report.
- **A till that cannot spend** (`makeBook`, `Till`, `addSales`): orders in a shop's name on somebody else's device, a cashier's or a marketplace's, without
  a key that spends. `leaveBasket` and `load` pay the orders of up to 20 shops in one payment of at most 64 notes, change included.
- **Out** (`withdraw`): claims to an ordinary address, sent by the relayer and paid from its vault, one transaction for every size of note. `withdrawTx` is the way without
  any relayer: one note, both proofs in one transaction that the owner's own wallet sends.
- **In from today's pools** (`moveIn`, [`src/move.js`](src/move.js), [`src/old.js`](src/old.js), `contracts/LatheonMoveV9.sol`): up to 16 notes of V8 or V8.1 become new notes in one
  transaction. Every proof names the contract as recipient and, as payment reference, the total and both halves of all new notes, so whoever sends it can change nothing.
- `src/host.js` brings the classic half from `sdk/` unchanged (V8.1's hashes and `withdraw_v7`) and ECDSA from ethers.

`test/stylus-chain.mjs` is a small chain in one Node process that runs the **real Stylus programs** of `pq/pool/build` and answers the two
Solidity contracts with poseidon-lite and snarkjs. Other Solidity contracts run in a JavaScript EVM on the same state (`test/evm.mjs`, `npm ci` in `test/evm`) and can call the
programs; `test/old-local.mjs` deploys today's thirteen V8 and V8.1 pools there. It counts no gas and has no limits, so it does not replace Nitro; it finds
mistakes in seconds. `e2e-pay-relayer.mjs` passes its 16 checks on it as on Nitro. `test/v9-local.mjs` puts a registry,
nine pools, the payment contract and a relayer on it, and `test/wallet.mjs` runs the wallet there with real proofs: 68 checks, all passed
on 1 January 2027: payment, one payment per order, restoring from the key alone, refund, joining, a lost answer, an empty vault, a node
that hides a deposit, a note with a foreign half, settlement after the window. Not run on Nitro yet.

`test/move.mjs`: 33 checks of moving and withdrawing with real proofs of three circuits, among them: new notes of somebody else, only some of the notes, a note twice, a new
note that somebody deposited first, a payment's proofs sent as a withdrawal, a lost answer, 24 notes in two moves. `test/e2e-move.mjs` is the same for Nitro, with gas. All 9 checks passed on 1 January 2027 on a local Nitro
chain at ArbOS 61 (`../pool/results/e2e-move-arbos61-2027-01-01.jsonl`, l2-eval-ci run 53094990485). L2 gas: 16 notes into 16, the most in one move, 22.1 M; nine into nine empty pools 24.1 M; one
1.97 M; four of V8 5.62 M. A withdrawal of one note through the relayer 0.36 M, without any relayer 2.49 M. Note: the `--dev` chain of nitro-node starts at ArbOS 59, so
the earlier measurements here were made there, not at ArbOS 51.

All notes of a payment are proven side by side; the pages use up to four STARK workers. `pq/pay/bench` builds one page that measures it on a phone.

`test/e2e-v9.mjs` is the run of all this on a local Nitro chain: gas of the router over nine pools, payments with receipts, a refund, joining, the
report, settlement. All 17 checks passed on Nitro on 1 January 2027
(`../pool/results/e2e-v9-2027-01-01.jsonl`). L2 gas: one note into each of nine empty pools 22.1 M; 49,999 in 24 notes into pools that hold notes 26.9 M; one
note 1.86 M; 787 in ten notes 12.2 M; 24 notes into nine empty pools do not fit, so every pool gets a note before the router is opened. Payments: 37 from
a note of 50 (10 new notes) 12.7 M, 100 exactly 1.83 M, 23 from five notes 6.85 M, a refund of 17 13.0 M.

Phone, Samsung (Android, 10 cores, in the Claude app), 1 January 2027, both proofs of every note: one note 0.92 s, two 1.62 s, four 3.09 s with power saving on;
0.99, 2.61 and 5.48 s in a second run with it off (the phone may have been warm). Snarkjs on all cores beside the STARK workers, as the pages do it, beat one
worker a note in every case.

**Open:** two open pages with one key do not know of each other's payments in progress; the
relayer refuses the second one.

## Tests

```sh
RUSTFLAGS="-C target-feature=+simd128" cargo build --release --lib --target wasm32-unknown-unknown  # in pq/latheon-pq
node test/unit.mjs                                   # no chain: 84 checks
(cd ../pool && tools/build.sh)                       # the stage 2 programs
docker run -d --name nitro-dev --network host mirror.gcr.io/offchainlabs/nitro-node:v3.13.0-b72783f \
  --dev --http.addr 0.0.0.0 --http.port 8547 --http.api=net,web3,eth,debug,arb --http.vhosts='*' --http.corsdomain='*'
python3 -I tools/deploy-local.py /tmp/pq-local.json  # verifier, registry, two pools
node test/e2e.mjs /tmp/pq-local.json results/e2e-2026-12-22.jsonl   # 29 checks on 22 December; 6 master-key checks added 27 December, not yet run on a chain
```

`test/unit.mjs` checks ctx and extDataHash against the stage 1 vectors (made with eth-abi), commitment,
nullifier and root against the statement vectors, the empty tree against the pool's `ZEROS`, every selector
against the pool's constants, a real withdrawal proof's public values, notes and their checksum, and the dev
signer's address. Master keys: the derivation inputs against eth-abi (`vectors/encodings.json`), the keys and
commitments against the Rust vectors (`vectors/master.json`), the text form and its checksum, and
`findNotes` against two stand-in pools (notes in both, a spent one, the gap rule, another master key, another
chain).

`test/e2e.mjs` on the local chain: three deposits (leaf indices, tree and root against the pool), a
withdrawal from a wallet, one through the relayer with no fee (sent from the relayer's address, recipient
paid in full), one in the second pool with a fee bound into the proof (recipient gets denomination minus fee,
the relayer exactly the fee minus its gas), a proof against an older root after two more deposits, and the
refusals: the same note twice, a proof naming another relayer, a changed recipient, a changed proof byte, an
unknown pool, a disclosure proof sent as a withdrawal, a fee below the relayer's minimum. Disclosures and
receipts checked through the registry's verifier with `eth_call`, including another auditor's code and a
changed tag (refused), and a receipt that shows whether the note was withdrawn.

## Results of 22 December 2026 (local Nitro dev chain, `results/e2e-2026-12-22.jsonl`)

| | Value |
|---|---|
| Withdrawal proof in wasm, Node 22, one thread on a 4-vCPU cloud machine | 0.73-0.87 s, 57-60 KB |
| Disclosure proof, same | about 0.77 s |
| Deposit through the SDK | 1.24 M L2 gas the first time, 0.49 M after (as stage 2) |
| Withdrawal from a wallet / through the relayer | 2.23 M / 2.23-2.24 M L2 gas (relayer with fee: 2.24 M) |
| Prover module | 939 KB wasm (not stripped or optimised) |

## Open

- Not run in a real browser or on a phone yet: this environment has no browser. The demo's own script was
  run in Node with a stand-in for the page (`pq/demo/test/page-smoke.mjs`).
- Master keys (27 December 2026): tested without a chain only; the end-to-end steps in `test/e2e.mjs` still
  have to be run on a local Nitro chain. `findNotes` stops after `MASTER_GAP` (20) indices in a row with no
  deposit, so a wallet should take the next index from `findNotes` and not skip ahead. The demo does not use
  master keys yet. A master key on the page is as sensitive as all its notes together.
- `devKeySigner` is plain BigInt secp256k1 for local chains; a relayer on a real network needs a proper signer.
- Proving runs on the page's main thread (about a second); a Web Worker would keep the page responsive.
- The tree is rebuilt from all events on each sync; fine for a test, slow for a large pool.
- Nothing published to npm.
