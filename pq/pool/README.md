# Stage 2: the post-quantum pool and the verifier registry

**Not for use.** Not reviewed, not audited, not deployed, not for real funds. Measured on a local Nitro dev
chain only; nothing here touches the test chain or its server.

Two raw Stylus programs (no SDK), with the logic behind a `Host` trait so the same code runs in native tests:

| Program | File | What it does |
|---|---|---|
| Pool | [`src/pool.rs`](src/pool.rs) | Native-coin pool with the V8.1 rules: fixed denomination, Poseidon2-24 tree of depth 20, a commitment the pool already holds is refused, every root ever seen stays valid, ctx fixed at deployment, extDataHash computed from the call, nullifier recorded before any transfer, payouts with limited gas and no return data, deposit pause and payout-gas raise by the guardian (never a withdrawal pause). New: re-entry refused. |
| Registry | [`src/registry.rs`](src/registry.rs) | Names the verifier every pool asks on each withdrawal. The admin (meant to be a multisig) proposes a new verifier; it takes effect only after a delay of 7 to 14 days (a registry deployed with another delay can never change), and anyone can execute it within 14 days after that. The admin can cancel. No pause, no "no verifier", admin and delay never change. |
| Verifier | [`../stylus-verifier`](../stylus-verifier) | Stage 1's verifier, now with the ABI `verifyProof(uint8,uint32[],bytes) returns (bool)`. |

Parameters (denomination, registry, guardian, chain id; verifier, admin, delay) are written into storage by
the deployment transaction's own init code ([`tools/chain.py`](tools/chain.py), `deploy_stylus_with_storage`),
so nobody can set them first, and no function writes them again. A pool deployed without them refuses every
call. One activation serves every pool of the same code (Stylus activates by code hash).

ABI (Solidity types; digests are `uint32[9]`, every value below p):

```
deposit(uint32[9] commitment) payable
withdraw(uint32[9] root, uint32[9] nullifier, (address recipient, address relayer, uint256 fee, bytes32 paymentRef, uint256 destChainId) ext, bytes proof)
currentRoot() isKnownRoot(uint32[9]) isSpent(uint32[9]) commitmentInPool(uint32[9]) nextIndex() ctx() extDataHash(ext)
denomination() registry() guardian() deployChainId() token() depositsPaused() payoutGas()
setDepositsPaused(bool) raisePayoutGas(uint256)                       guardian only
event Deposit(uint32[9] commitment, uint32 leafIndex, uint256 timestamp)
event Withdrawal(address indexed to, uint32[9] nullifier, address indexed relayer, uint256 fee, bytes32 paymentRef, uint256 timestamp)

verifier() admin() delay() pendingVerifier() proposeVerifier(address) executeVerifier() cancelVerifier()
```

## Build and test

```sh
cargo test --release                       # native: hash and encodings against pq/latheon-pq, selectors, pool and registry with real proofs
tools/build.sh                             # pool, registry and verifier wasm + brotli into build/
cargo build --release --example prover     # notes and withdrawal calldata for the local run

docker run -d --name nitro-dev --network host mirror.gcr.io/offchainlabs/nitro-node:v3.13.0-b72783f \
  --dev --http.addr 0.0.0.0 --http.port 8547 --http.api=net,web3,eth,debug,arb --http.vhosts='*'
python3 -I tools/e2e.py results/e2e-2026-12-22.jsonl   # pure Python, nothing to install
```

`tools/build.sh` links with `--compress-relocations`: Rust's prebuilt `core` uses reference types, and
without it the linker pads `call_indirect`'s table index to five bytes, which Stylus refuses ("zero byte
expected"). The programs also avoid every panic that formats a value, so no formatting code is linked.

## Results of 22 December 2026 (local Nitro dev chain, `results/e2e-2026-12-22.jsonl`)

L2 gas = `gasUsed - gasUsedForL1`; it includes the calldata charge (about 16 gas a byte). The dev chain's L1
price is not the test chain's, so only the L2 column carries over.

| | Value |
|---|---|
| Programs | pool 25,294 bytes wasm / 10,744 brotli; registry 11,790 / 4,749; verifier 37,282 / 15,213 (all one fragment, default limits) |
| Activation (once per code) | pool 4.75 M, registry 4.38 M, verifier 5.02 M gas |
| Deposit | 1.24 M L2 gas for the first (new storage slots), 0.49 M after |
| Withdrawal | 2.19-2.27 M L2 gas, of which about 0.95 M calldata (59-62 KB); the verifier alone takes 2.04-2.07 M of it |
| Pause, propose, cancel | 0.05-0.11 M L2 gas |
| Withdrawal, L1 part on the dev chain | about 474-495 M gas: data still dominates (AnyTrust on the test chain, aggregation for a mainnet) |

Checked on chain: the pool's root equals the wallet's; duplicate commitment, wrong amount and a limb not below
p are refused; a proof is refused with another recipient, a changed byte, in another pool, and a second time;
a relayer fee and an old root work; the guardian's pause stops deposits and not withdrawals; only the admin
can propose, and not execute before the delay; a disclosure proof checks through the verifier with `eth_call`.
Native tests add: re-entry refused, a refusing recipient reverts the whole withdrawal, every refusal before
the proof, non-canonical calldata, the registry's delay bounds, expiry and cancel, and what a changed verifier
means (a verifier that accepts everything pays a bogus withdrawal once the delay is over).

## Open

- No outside review of any of this, the verifier included.
- The registry's admin is the trust point: after the delay a new verifier can pay anything. On a mainnet it
  must be a multisig whose signers are known, and the delay is what lets users leave first.
- Deposits pay for 20 Poseidon2-24 hashes in WebAssembly; a cached frontier (fewer storage writes) is not tried.
- A batch interface (`withdrawMany` with the skip rule) waits for aggregation (`docs/pq-aggregation.md`).
- SDK, relayer and demo integration are stage 3.

## V9 stage 1: the hybrid pool and its registry (`src/hybrid.rs`, `src/hybrid_registry.rs`)

Design: `docs/pq-release-design.md` (PR #15). Separate programs; the stage-2 pool and registry above are unchanged
(same wasm, byte for byte).

- Every note has a classic part (a BN254 Poseidon commitment, V8.1's circuit `withdraw_v6`) and a post-quantum
  part (a Poseidon2 digest, statement 1). A deposit puts both in two trees at the same index; each part has its
  own root history, nullifier set and commitment set.
- The registry holds the post-quantum verifier, the Groth16 verifier and a mode: BOTH (both proofs), PQ or
  CLASSIC (one proof; the other part's fields must be zero). Each of the three is changed by propose, a
  timelock of 7 to 14 days, execute within 14 days; the admin can cancel. No pause and no "no proof" mode.
  Switching the mode is the way back if one proof system fails.
- One way between the single modes: a withdrawal in mode PQ spends only the post-quantum nullifier, one in mode
  CLASSIC only the classic one, so a note spent in one single mode could be paid in the other. The registry
  remembers the single modes it has been in (`singleModesUsed()`) and refuses to propose or execute the other
  one; BOTH stays allowed. Found by the local Nitro run of 28 December 2026 (PR #18).
- Both proofs are bound to one call: the same keccak of `ext` gives the classic `extDataHash` (mod p, as V8.1)
  and the post-quantum one (limbs). The classic ctx is V8.1's (`latheon.v8.ctx`), the post-quantum one stage 2's.
- The classic tree's hash is a deployed `contracts/PoseidonT3.sol` (slot 10, written by the deployment
  transaction; called with `hash(uint256[2])`). The same hash in Rust compiled to Stylus cost about 3 M L2 gas
  per deposit on the local Nitro run (3.5 M a deposit against 0.49 M for the stage-2 pool), because WebAssembly
  has no 64x64->128 multiply; the V8 pools pay roughly 0.7 M a note for the Solidity hash with storage. A hasher
  that fails or answers something that is not a field element refuses the deposit.
- `src/bn254.rs`: the BN254 field and circomlib Poseidon (t = 3) in Rust, now used by the tests and off chain; `tools/classic-constants.mjs` writes
  its constants and `tests/vectors/classic.json` from `poseidon-lite`, the hash the V8.1 SDK uses.

Native tests (`cargo test --release --test hybrid`, 21, plus `--test classic`, 4) use real STARK proofs and a
stand-in Groth16 verifier that accepts only proofs made for the exact four public signals it is given, so the
order and binding of the classic signals are checked, but not the circuit itself. They cover: both trees and
their roots against an off-chain rebuild; repeated or out-of-range parts refused; each proof refused alone (other
recipient, unknown root, missing part); a failed payout reverting both nullifiers; the counting argument with a
verifier that says yes to everything on either side (one deposit, one payout); modes PQ and CLASSIC and the
return to BOTH; a refusing classic verifier left behind through the mode; the registry's rules; classic ctx and
`extDataHash` against values computed with eth-abi (`tests/vectors/classic-encodings.json`).

Sizes (`tools/build.sh`, 28 Dec 2026): hybrid pool 41,789 bytes wasm, 20,943 brotli; hybrid registry 13,216 and
5,185. Not yet run on a Nitro chain, gas not measured. Not reviewed, not audited, not for real funds.

## V9 step 2: the deposit router (`src/hybrid_router.rs`)

An amount becomes hybrid notes of four hybrid pools (descending denominations, each dividing the one before) in
one transaction, with the V8 router's rules: the canonical greedy split (`split(uint256)`), at most 24 notes,
`amount` equal to msg.value and to the sum of the notes (the router keeps nothing), no commitment twice in one
deposit (per part), and any pool's refusal reverting the whole deposit with the pool's own reason. No
`withdrawMany`: a hybrid withdrawal is one note per transaction (design §3.5). The four pool addresses are
written by the deployment transaction; with no constructor, the router reads the denominations from the pools on
every call and refuses pools out of order. The host gained one call (`call`, with value and revert data); the
stage-2 programs do not use it.

Native tests (7 more in `tests/hybrid.rs`, 25 in all there): selectors; the split (355 = 3×100 + 50 + 5×1);
a 9-note deposit landing in the right pools in order, the router's balance zero; refusals (amount, count, more
than 32 notes by split or by count, exactly 32 allowed, duplicates in either part, non-canonical calldata, a
commitment already in its pool, a paused pool) leaving nothing deposited; pools out of order; a note deposited
through the router withdrawn from its pool.

Since 1 January 2027 the router takes 1 to 32 pools, like the payment contract (slot 0 their number, slots 1.. their addresses,
`poolCount()`; `split` returns a list and the total), because today's pools have nine sizes. Any amount up to 49,999 fits in
its 24 notes. Before it is opened every pool must hold a note: the first deposit of a pool costs about 1.1 M L2 gas more, and 24
notes into nine empty pools would not fit one transaction (estimate about 40 M of 32 M). One more native test, 58 in all; gas over nine
pools is not measured yet.

Size on 28 December 2026: 20,221 bytes wasm, 8,006 brotli. Gas not measured. Open: a hybrid deposit does about twice the stage-2
deposit's work (two trees), so 32 notes in one transaction may not fit the chain's per-transaction gas limit;
the limit of 32 is to be set from measured gas on a Nitro chain.

## Results of 28 December 2026 with the deployed classic hasher (local Nitro dev chain)

Branch `wip/pq-classic-hasher` (PR #21, with #20 and #17). Local nitro-node v3.13.0-b72783f `--dev` only; nothing
touched the test chain, its server or a live contract. Scripts: [`../sdk/test/e2e-hybrid.mjs`](../sdk/test/e2e-hybrid.mjs)
(`results/e2e-hybrid-hasher-2026-12-28.jsonl`, 96 checks) and [`../sdk/test/e2e-hybrid-router.mjs`](../sdk/test/e2e-hybrid-router.mjs)
(`results/e2e-hybrid-router-hasher-2026-12-28.jsonl`, 29 checks); all passed. Real proofs of both kinds: classic
parts from the V8 SDK (`withdraw_v6`, development keys, `WithdrawVerifierV6`), post-quantum parts from `pq/sdk`.
`contracts/PoseidonT3.sol` deployed once and written into slot 10 of every hybrid pool. The timelock (7 days) was
passed by moving the machine's clock forward for one block (`WARP=1`, explained in the script).

Build (rustc 1.100.1): hybrid pool 33,143 bytes wasm / 13,479 brotli, hybrid registry 13,733 / 5,360, router
20,404 / 8,104. `cargo test --release`: 51 tests, all passed.

L2 gas = `gasUsed - gasUsedForL1`; the dev chain's L1 price is not the test chain's, so only L2 carries over.

| Step | L2 gas |
|---|---|
| Deposit into an empty pool (pools A, E1, E2, B) | 2,379,725 / 2,379,725 / 2,379,714 / 2,379,713 |
| Deposit into a pool holding notes (14 deposits) | 1,259,105-1,276,584 |
| Withdrawal, mode BOTH | 2,498,665 / 2,535,605 / 2,471,552 |
| Withdrawal, mode PQ | 2,235,785 / 2,231,511 / 2,235,522 |
| Withdrawal, mode CLASSIC | 401,032 / 401,006 / 401,044 |
| Propose / execute a mode | 106,022 / 60,733-80,733 |

A deposit into a pool holding notes took 3.48-3.50 M L2 gas with the hash in Rust (earlier run, PR #18) and
1.26-1.28 M with the deployed PoseidonT3.

Checked on chain, pool and registry:
- a pool without slot 10 answers "Not initialised"; `classicHasher()` names the deployed PoseidonT3, whose
  `hash([1, 2])` equals the V8 SDK's `hash2(1, 2)`;
- after each of 18 deposits (pool A, the two extra empty pools, pool B), `classicRoot()` equals the V8 SDK tree
  (empty leaf 0, circomlib Poseidon) and `currentRoot()` the `pq/sdk` tree;
- `classicCtx()`, `classicExtDataHash()`, `ctx()`, `extDataHash()` equal both SDKs; Groth16 public signals are
  `[classicRoot, nullifierHash, classicCtx, classicExtDataHash(ext)]`; pB in `exportSolidityCallData` order is
  accepted and the raw `pi_b` order refused;
- mode BOTH: honest withdrawal, replay "Note already spent (classic part)", Groth16 for another recipient "Invalid
  classic proof", STARK for another recipient "Invalid proof", missing classic part "Unknown classic root", 10 %
  relayer fee paid exactly; duplicate commitments and a wrong amount refused; the guardian's pause stops deposits
  and not withdrawals;
- registry A, BOTH → PQ: three withdrawals without a classic part (classic nullifiers stay unspent);
  `singleModesUsed()` = 1; proposing CLASSIC refused "Not after the other single mode" in mode PQ and again after
  the return to BOTH; back in BOTH, a note withdrawn in mode PQ is refused "Note already spent";
- registry B (own pool), BOTH → CLASSIC: three withdrawals without a post-quantum part; `singleModesUsed()` = 2;
  proposing PQ refused "Not after the other single mode" in mode CLASSIC and after the return to BOTH; back in
  BOTH, a note withdrawn in mode CLASSIC is refused "Note already spent (classic part)";
- each pool paid exactly one payout per withdrawn note (pool A 11 deposits, 7 payouts; pool B 5 and 4).

Router over four pools of 100, 50, 10 and 1 units (one unit = 0.01 of the dev coin; gas does not depend on it).
A deposit that `eth_estimateGas` refused was sent with a 100 M gas limit to measure the chain's own answer.

| Deposit | Notes (100+50+10+1) | Empty pools touched | L2 gas | Result |
|---|---|---|---|---|
| 2,561 | 25+1+1+1 = 28 | 4 | 31,974,029 | refused, out of gas at the limit |
| 2,461 | 24+1+1+1 = 27 | 4 | 31,586,183 | deposited: the most when all four pools are empty |
| 2,961 | 29+1+1+1 = 32 | 0 | 31,937,963 | deposited: 32 is the router's own maximum |
| 355 | 3+1+0+5 = 9 | 3 | 13,053,207 | deposited |
| 161 | 1+1+1+1 = 4 | 1 | 6,380,368 | deposited |
| 3,200, after 355 and 161 | 32+0+0+0 = 32 | 0 | 31,018,260 | deposited |
| 3,200, 100-unit pool empty | 32+0+0+0 = 32 | 1 | 31,989,427 | refused, out of gas at the limit |

- Largest number of notes in one transaction: **27** when the deposit reaches all four pools and all four are empty
  (`eth_estimateGas`: 18, 25, 27 accepted; 28, 29 refused; then 28 sent and refused, 27 sent and deposited).
  With the pools holding notes, every count up to the router's 32 fits (18, 25, 29, 31, 32 accepted; 32 sent
  and deposited, 62,037 L2 gas under the limit).
- 3,200 (32 notes) fits when the 100-unit pool already holds notes and does not when it is empty.
- After each deposit that went through: each pool received exactly its notes' value, the router kept nothing, and
  every pool's `classicRoot()` equals the V8 SDK tree and `currentRoot()` the `pq/sdk` tree.

Found, not fixed: the router's limit of 32 notes still does not always fit. 32 notes into an empty 100-unit pool
fail, and with all four pools empty the most is 27; 32 notes into pools that hold notes fit with 0.2 % to spare.

Fixed the same day: the router's limit is now 24 notes (`MAX_NOTES`). With all four pools empty, 27 notes took
31.59 M of the 32 M a transaction may use; 24 leaves about 4 M for later changes to the pool (estimate from the
measured 1.26-1.28 M a note, not measured at 24).

## V9 step 3: path C, the fast path (`src/hybrid_fast.rs`)

Specification: [`docs/pq-fast-path-spec.md`](../../docs/pq-fast-path-spec.md). Part of the hybrid pool, since it
shares the pool's nullifier state:

- 78-byte claims (both nullifier keys, deposit index, recipient, fee in millionths, relayer index, reference);
  `claimBatch` of up to 32, fronted from the relayer's vault (paid at once) or paid at finalization;
- one set of 16-byte nullifier keys for path A and path C: free, pending in a batch, spent; path A refuses a
  pending note;
- every deposit also stores the hash of both roots under its index, for defences;
- relayers register themselves with a stake (`B` per pending claim) and a vault; no admin;
- `challenge` within `W`, of two kinds: invalid proof (bond `C`) or missing proof (bond `M`, about the cost of
  posting a defence; a defended one adds to the relayer's public count, `relayer(i)`); `defend` by anyone with both proofs within `D` (path A's verifiers, the
  batch's mode); `expire` cancels an undefended claim (its keys become free, the relayer's `B` goes to the
  challenger); `finalize(b, claims, mask)` after `W` settles the chosen undisputed claims one by one, so a dispute
  delays only its own claim; in `finalize` and `expire` a payout its receiver refuses is recorded as owed
  (`owed`, `collect`) instead of reverting the batch (29 December 2026; the gas tables below are from before this
  change);
- windows `W` and `D` in slots 96-97 (fixed, `W = 0` turns the fast path off); the bonds `C`, `B` and `M` in the
  hybrid registry (`bonds()`, kinds 4-6, timelocked, `M <= C < B`); each batch and challenge keeps its own bonds.

Native tests (11 more in `tests/hybrid.rs`): fronted and unfronted batches; path A refused while pending and
after finalization; every refusal of `claimBatch` (registration, relayer, length, count, duplicates, deposit,
fee, mode, recipient, stake, vault, a note already spent); a challenged valid claim defended by a third party
with real STARK proofs (wrong recipient, nullifier and roots refused); a false claim cancelled with the stake to
the watcher while the honest notes stay withdrawable; a valid claim left undefended (the front is the relayer's
loss, the pool's deposits stay whole); a claim in mode PQ defended with the STARK proof alone.

Size: hybrid pool 64,027 bytes wasm, 23,385 brotli on 29 December 2026 (ArbOS 51's limit is 24,576, ArbOS 61 allows 96 KB). Gas and data
per claim not measured. Not reviewed, not audited, not for real funds.

### Results of 28 December 2026 (local Nitro dev chain, `results/e2e-hybrid-fast-2026-12-28.jsonl`)

Script: [`../sdk/test/e2e-hybrid-fast.mjs`](../sdk/test/e2e-hybrid-fast.mjs). Local nitro-node v3.13.0-b72783f
`--dev` only; nothing touched the test chain, its server or a live contract. One hybrid pool with PoseidonT3 in
slot 10 and the fast path in slots 96-99: `W = D = 64,800` s (18 hours), `C = 1` coin, `B = 2` coins;
denomination 1 coin. Real proofs wherever a proof is checked: classic parts from the V8 SDK (`withdraw_v6`,
development keys, `WithdrawVerifierV6`), post-quantum parts from `pq/sdk`. Time was moved forward by setting the
machine's clock for one block (`WARP=1`, explained in the script). 156 checks, all passed.

Build from this branch (rustc 1.100.1): hybrid pool 60,528 bytes wasm / 22,237 brotli. `cargo test --release`: 62
tests, all passed.

L2 gas = `gasUsed - gasUsedForL1`; calldata includes the 4-byte selector and ABI words. The dev chain's L1 price is
not the test chain's, so only L2 carries over.

| Step | L2 gas | Calldata |
|---|---|---|
| `claimBatch`, 1 claim, fronted / not | 313,557 / 237,373 | 196 bytes |
| `claimBatch`, 8 claims, fronted / not | 862,619 / 563,497 (107,827 / 70,437 a claim) | 740 bytes (93 a claim) |
| `claimBatch`, 32 claims, fronted / not | 2,866,839 / 1,686,072 (89,589 / 52,690 a claim) | 2,596 bytes (81 a claim) |
| `finalize`, 1 claim, fronted / not | 118,276 / 154,042 | 196 bytes |
| `finalize`, 8 claims, fronted / not | 214,141 / 520,821 | 740 bytes |
| `finalize`, 32 claims, fronted / not | 542,656 / 1,726,054 | 2,596 bytes |
| `challenge` (claim in an 8-claim batch / a 1-claim batch) | 121,930 / 113,680 | 772 / 228 bytes |
| `defend`, mode BOTH (Groth16 and STARK) | 2,450,098 | 61,284 bytes |
| `defend`, mode PQ (STARK only) | 2,203,476 | 59,460 bytes |
| `expire` | 125,607 | 228 bytes |
| `finalize` of a batch whose only claim expired | 104,143 | 196 bytes |
| `registerRelayer` / `stake` / `fund` | 149,913 / 102,160 / 102,164 | 100 / 4 / 4 bytes |
| Path A withdrawal, mode BOTH | 2,500,205 | 60,932 bytes |
| Deposit into an empty pool (3 pools) | 2,407,721-2,407,733 | 324 bytes |
| Deposit into a pool holding notes (83) | 1,260,913-1,304,592 | 324 bytes |

The deposit stores one more slot (the roots hash): the first three deposits into a pool holding notes took
1,304,592 / 1,304,580 / 1,295,854 L2 gas against 1,276,584 / 1,276,584 / 1,267,849 in the run without it
(`results/e2e-hybrid-hasher-2026-12-28.jsonl`), 27,996 to 28,008 more each; the first deposit into an empty pool
2,407,721-2,407,733 against 2,379,713-2,379,725, 28,008 more. `challenge`, `expire` and `finalize` carry the whole batch's claims, so their calldata grows
with the batch (78 bytes a claim).

Checked on chain:
- a pool without slots 96-99 refuses `registerRelayer` ("Fast path off"); `fastPathParams()` returns W, D, C, B;
- after each of 86 deposits, `classicRoot()` equals the V8 SDK tree, `currentRoot()` the `pq/sdk` tree, and
  `rootsHash(i)` equals `keccak256(classicRoot || root)`;
- relayer: registration gives index 1 (a second one is refused), stake and fund show in `relayer(1)`; a
  non-relayer cannot claim; `claimExtDataHash(claim)` equals the keccak of the `ext` the proofs are made for;
- `claimBatch` of 1, 8 and 32 claims: fronted batches pay every recipient `denomination − fee` in the same call
  and take it from the vault; unfronted ones pay nobody yet; 82 pending claims lock 164 coins of stake; unstaking
  more than the free stake and claiming a note already pending are refused;
- path A refuses a note pending in a claim ("Note pending in a fast-path claim") and, after finalization, a note
  the fast path paid ("Note already spent (classic part)"); a free note still withdraws on path A;
- honest claim: a challenge with a wrong bond and a second challenge are refused; finalize before the window is
  refused; a defence with proofs for another recipient is refused ("Invalid classic proof"); the defence by a
  third party with real Groth16 and STARK proofs pays the defender `C`;
- false claim (keys of no note): a defence with another note's proofs is refused ("Classic nullifier does not
  match the claim"); expiry before `D` is refused; after it, finalize of that batch is refused ("Open
  challenges") until `expire` pays the challenger `B + C` and takes `B` from the relayer's stake;
- after 18 hours: `finalize` of each batch; unfronted recipients receive `denomination − fee` and the relayer the
  fees; fronted batches refill the vault by one denomination a claim; `isSpent` and `isClassicSpent` are true for
  every finalized note (the 16-byte keys match the SDKs' nullifiers); nothing stays locked; a second finalize is
  refused;
- mode PQ (after the 7-day timelock): a claim with a classic key is refused; a PQ-only claim, challenged, defended
  with the STARK proof alone, finalized: the recipient is paid, the post-quantum nullifier is spent and the classic
  one is not.

Nothing found that does not match the specification.

### Results of 28 December 2026, two kinds of challenge and bonds in the registry (local Nitro dev chain, `results/e2e-hybrid-fast-kinds-2026-12-28.jsonl`)

The same script, updated for `challenge(uint256,bytes,uint256,uint8)` and for the bonds in the hybrid registry,
on a fresh local nitro-node v3.13.0-b72783f `--dev`; nothing touched the test chain, its server or a live
contract. Pool F has `W = D = 64,800` s in slots 96-97; its registry has `C = 1` coin, `B = 2` coins,
`M = 0.8` coin in slots 36-38; pool E1 uses a second registry with `M = 0`. Classic parts are V8.1: circuit
`withdraw_v7` (nullifier `Poseidon(TAG_NULL, spendKey, viewKey, ctx)`), development keys, `WithdrawVerifierV7`;
post-quantum parts from `pq/sdk`. 86 deposits into F. 206 checks, all passed.

Build from this branch (rustc 1.100.1): hybrid pool 62,216 bytes wasm / 22,743 brotli, hybrid registry 16,045 /
6,144. `cargo test --release`: 65 tests, all passed.

| Step | Kind 1 (invalid proof, bond `C`) | Kind 2 (missing proof, bond `M`) | Calldata |
|---|---|---|---|
| `challenge`, claim in an 8-claim batch (claims 3 and 4) | 182,701 | 182,701 | 804 bytes |
| `challenge`, claim in a 2-claim batch (claims 0 and 1) | 175,543 | 175,555 | 324 bytes |
| `defend`, mode BOTH, the two claims of the 8-claim batch | 2,441,770 | 2,462,386 | 60,900 / 60,772 bytes |
| `expire`, the two claims of the 2-claim batch | 127,131 | 127,143 | 292 bytes |

L2 gas, `gasUsed - gasUsedForL1`. With the bonds in the pool (earlier run of this branch, slots 98, 99 and 102,
V8 verifier) the same challenges took 122,739 / 124,844 and 115,593 / 117,710, the defences 2,456,627 /
2,467,490, the expiries 126,938 / 129,055; `claimBatch` of 32 unfronted 1,686,331 against 1,744,272 now. A
challenge now reads the bonds from the registry and stores the bond it was paid with, a batch stores its `B`.

Other steps of this run:

| Step | L2 gas | Calldata |
|---|---|---|
| `challenge` kind 1 in mode PQ (1-claim batch) | 174,283 | 260 bytes |
| `defend`, mode PQ (STARK only) | 2,228,894 | 60,996 bytes |
| `claimBatch`, 1 claim, fronted / not | 371,727 / 295,543 | 196 bytes |
| `claimBatch`, 8 claims, fronted / not | 920,783 / 621,674 (115,098 / 77,709 a claim) | 740 bytes |
| `claimBatch`, 32 claims, fronted / not | 2,925,023 / 1,744,272 (91,407 / 54,509 a claim) | 2,596 bytes (81 a claim) |
| `finalize`, 1 / 8 / 32 claims, fronted | 116,500 / 212,352 / 540,889 | 196 / 740 / 2,596 bytes |
| `finalize`, 1 / 8 / 32 claims, not fronted | 152,266 / 519,042 / 1,724,299 | 196 / 740 / 2,596 bytes |
| `propose` a bond / `execute` a bond | 104,451 / 63,279-63,280 | 68 / 36 bytes |
| Path A withdrawal, mode BOTH (V8.1) | 2,483,061 | 59,908 bytes |
| Deposit into an empty pool (3 pools) | 2,408,053-2,408,065 | 324 bytes |
| Deposit into a pool holding notes (85) | 1,261,258-1,304,924 | 324 bytes |

Checked on chain, besides everything in the run above:
- `bonds()` of the registry returns (C, B, M); `fastPathParams()` of a pool returns W, D and the registry's bonds;
  on E1 the fifth word is 0; `relayer(1)` returns five words, the fifth (the count of defended missing-proof
  challenges) starts at 0; `claimState` returns four words, the fourth the kind;
- refused: kinds 0 and 3 ("Unknown kind of challenge"); kind 1 with `C - 1` wei or with `M`, kind 2 with `C`
  ("Wrong challenge bond"); a claim already challenged, with the other kind ("Claim already challenged"); on E1,
  kind 2 ("Challenge kind off"), while kind 1 with `C` is accepted there (`eth_call`);
- every challenge emits `Challenged(b, watcher)` with data (k, kind) and records the kind;
- honest claims 3 and 4 of the 8-claim batch, challenged with kinds 1 and 2 and defended by a third party with real
  Groth16 (V8.1) and STARK proofs: the defender receives `C` and `M`; the count stays 0 after the kind-1 defence and
  goes from 0 to 1 after the kind-2 one;
- false claims 0 and 1 of a 2-claim batch, challenged with kinds 1 and 2 and not defended: after `D`, `expire`
  pays the watcher `B + C` (3 coins) and `B + M` (2.8 coins) and takes `B` from the relayer's stake each time; the
  count stays 1;
- bonds changed through the registry's timelock (in mode PQ): proposals of `C = 0` and `B = 2^128` are refused
  ("Bond out of range"); `C = 1.2`, `B = 3` and `M = 1.5` coins are proposed, executing before 7 days is refused
  ("Timelock not over"). One hour before the change applies, a batch of 2 claims locks 2 × 2 coins and both claims
  are challenged with the old `C`. After 7 days `C` and `B` execute; `M = 1.5` does not ("Bonds must keep M <= C <
  B") and `bonds()` reads (1.2, 3, 0.8), as does the pool. Then: a new batch locks the new `B` (3 coins); a
  challenge with the old `C` is refused; the defence of the claim challenged before the change pays the old `C`
  (1 coin); the expiry of the other pays old `B` + old `C` (3 coins) and takes the old `B` from the stake;
  finalizing the old batch frees its old `B`, finalizing the new one frees the new `B`;
- at the end the relayer has nothing locked, stake 164 coins (170 less three `B` of 2), count 1.
Nothing found that does not match the specification.

### Results of 29 December 2026, finalize in parts and refused payouts (local Nitro dev chain, `results/e2e-hybrid-fast-parts-2026-12-29.jsonl`)

`../sdk/test/e2e-hybrid-fast.mjs` updated for `finalize(uint256,bytes,uint256)` and run on a fresh local nitro-node
v3.13.0-b72783f `--dev`; nothing touched the test chain, its server or a live contract. Same pool and registry as
the run above (V8.1 classic part, bonds in the registry), 122 deposits; besides the earlier steps, now in mode PQ
after the bond change (`C = 1.2`, `B = 3` coins): a batch of four with one dispute, a recipient contract and a
challenger contract that refuse their coin until their owner accepts, and 32 recipient contracts that burn all the
gas they are given. 274 checks, all passed.

Build from this branch (rustc 1.100.1): hybrid pool 64,146 bytes wasm / 23,399 brotli. `cargo test --release`: 70
tests, all passed; `test/fast.mjs` 34 checks passed.

| Step | L2 gas | Calldata |
|---|---|---|
| `finalize`, 1 claim, fronted / not | 117,185 / 152,951 | 228 bytes |
| `finalize`, 8 claims, fronted / not | 213,059 / 520,074 | 772 bytes |
| `finalize`, 32 claims, fronted / not | 541,654 / 1,726,299 | 2,628 bytes |
| `finalize`, 32 claims, every recipient burns the payout gas (100,000) and refuses | 4,778,373 | 2,628 bytes |
| `finalize`, batch of 4: 3 settled (one refused payout), the disputed claim passed over | 256,231 | 452 bytes |
| `finalize`, the same batch later, mask of the disputed claim only | 145,797 | 452 bytes |
| `expire`, claim in a 2-claim batch, kind 1 / kind 2 | 127,517 / 127,529 | 292 bytes |
| `expire`, challenger is a contract that refuses (B + C owed) | 152,031 | 228 bytes |
| `collect`, recipient contract / watcher contract | 89,902 / 89,902 | 36 bytes |

L2 gas, `gasUsed - gasUsedForL1`; the `finalize` calldata grew by one word (the mask) against the runs above.

Checked on chain, besides everything in the runs above:
- every `finalize` of the 1-, 8- and 32-claim batches leaves the batch done with all bits set in `batch(b)`'s settled
  mask; a batch whose claims all expired is done without `finalize` (a call is refused, "Batch already
  finalized"); a `finalize` whose mask picks only disputed or settled claims is refused ("Nothing to finalize");
- a batch of four with claim 2 challenged (kind 2) an hour before the window ends: right after the window,
  `finalize` with every bit settles claims 0, 1 and 3 (0 and 3 paid `denomination - fee`, settled mask 0b1011, batch
  not done) and passes over claim 2, whose note stays unspent; claim 2 is defended, then `finalize` with mask
  0b0100 pays it and the batch is done;
- claim 1 of that batch pays a contract that refuses: `finalize` goes through, the contract gets nothing,
  `owed(contract)` is `denomination - fee`, `PayoutOwed` is emitted, the note is spent and the relayer still gets both
  fees; `collect` while it refuses is refused ("Native transfer failed"), `collect` of an address owed nothing is
  refused ("Nothing owed");
- a false claim challenged through a watcher contract (the contract is the recorded challenger): `expire` goes
  through, `owed(contract)` is `B + C` (4.2 coins), the relayer loses `B`, the batch is done;
- after both contracts accept, `collect`, sent by a third party, pays each exactly what it was owed and sets
  `owed` to 0; a second `collect` is refused ("Nothing owed");
- worst case: a batch of 32 whose recipients burn all the payout gas: `finalize` goes through at 4,778,373 L2 gas,
  32 `PayoutOwed` events, `owed` of each recipient one denomination, batch done; nothing stays locked.

Nothing found that does not match the specification.

## V9 step 4: payments (`src/hybrid_pay.rs`)

Design: [`docs/pq-payments-v3-design.md`](../../docs/pq-payments-v3-design.md). A relayer claims the buyer's notes on the
fast path with this contract as the recipient, and the same total becomes new notes in one transaction. The pool gained
`setOperator`, so the contract can claim in the relayer's name; it checks that the relayer itself is calling.
Native tests: `cargo test --release --test hybrid` (57 in all, 9 for payments). Sizes on 1 January 2027: hybrid pool
65,445 bytes wasm, 23,724 brotli (since that day it refuses an unfronted claim for a contract; run on local Nitro the same day, 275, 21 and 16 checks passed; `claimBatch` of 1, 8 and 32 claims takes 372,381 / 921,451 / 2,925,807 L2 gas fronted and 299,517 / 648,814 / 1,850,909 not fronted, where a claim became about 3,300 dearer, probably the new look at the recipient's code); payment contract 20,252 and 8,176. Run on local Nitro:
`../sdk/test/e2e-hybrid-pay.mjs`, results below. Not reviewed, not audited,
not deployed, not for real funds.

### Results of the first run (local Nitro dev chain, `results/e2e-hybrid-pay-2026-12-31.jsonl`)

All checks passed with real proofs of both kinds, no fault in the contract. L2 gas = `gasUsed - gasUsedForL1`; the dev
chain's data price is not the test chain's.

| Payment | L2 gas | Calldata |
|---|---|---|
| 37 of 50: 1 note in, 14 out, two of the pools empty before | 17,464,594 | 1,316 bytes |
| 1 in, 14 out, pools holding notes | 15,231,804 | same shape |
| The same order again at the same moment: reverts | 134,855 | |
| Refund, 2 in, 2 out | 2,915,740 | 548 |
| 16 in, 12 out | 15,128,816 | 2,340 |
| 1 in, 1 out | 1,759,625-1,828,732 | 420 |
| 1 in, 30 out: the most that fits 32 M (31 does not) | 31,329,942 | 3,076 |
| `complete`, 20 outputs | 20,085,107 | 1,476 |
| Challenge / defence with both proofs / expiry | 175,073 / 2,460,880 / 124,149 | 260 / 60,612 / 228 |

The contract uses 30,816 gas to receive a pool's coin; the pools give it 100,000. `eth_estimateGas` counts the data
charge and stopped at 23 outputs on this chain, so a sender must not take its refusal for the limit.
The 30 outputs went into one pool that already held notes; the first note of an empty pool costs about 1.1 M more, so a
sender should put at most 24 in the first transaction.
