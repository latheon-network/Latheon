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
- Both proofs are bound to one call: the same keccak of `ext` gives the classic `extDataHash` (mod p, as V8.1)
  and the post-quantum one (limbs). The classic ctx is V8.1's (`latheon.v8.ctx`), the post-quantum one stage 2's.
- `src/bn254.rs`: the BN254 field and circomlib Poseidon (t = 3) in Rust; `tools/classic-constants.mjs` writes
  its constants and `tests/vectors/classic.json` from `poseidon-lite`, the hash the V8.1 SDK uses.

Native tests (`cargo test --release --test hybrid`, 18, plus `--test classic`, 4) use real STARK proofs and a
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
one transaction, with the V8 router's rules: the canonical greedy split (`split(uint256)`), at most 32 notes,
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

Size: 20,221 bytes wasm, 8,006 brotli. Gas not measured. Open: a hybrid deposit does about twice the stage-2
deposit's work (two trees), so 32 notes in one transaction may not fit the chain's per-transaction gas limit;
the limit of 32 is to be set from measured gas on a Nitro chain.

### Router results of 28 December 2026 (local Nitro dev chain, `results/e2e-hybrid-router-2026-12-28.jsonl`)

Script: [`../sdk/test/e2e-hybrid-router.mjs`](../sdk/test/e2e-hybrid-router.mjs). Local nitro-node v3.13.0-b72783f
`--dev` only. The router over four hybrid pools of 100, 50, 10 and 1 units (one unit = 0.01 of the dev coin; gas
does not depend on it), one hybrid registry. Notes carry both parts (V8 SDK classic commitment, `pq/sdk`
post-quantum commitment); deposits need no proofs. Build from this branch: router 20,404 bytes wasm / 8,104
brotli (rustc 1.100.1); `cargo test --release` 47 tests, all passed.

L2 gas = `gasUsed - gasUsedForL1`. The chain caps a transaction's execution at 32 M. A pool call that runs out of
gas makes the router revert with no reason, so `eth_estimateGas` only says "execution reverted"; those deposits were
then sent with a 100 M gas limit to measure the chain's answer. In run order, on a fresh chain:

| Deposit | Notes (100+50+10+1) | L2 gas | Total gas (dev chain) | Result |
|---|---|---|---|---|
| 355, pools empty | 3+1+0+5 = 9 | 31,969,952 | 40,097,952 | refused: out of gas at the limit, nothing deposited |
| 161 | 1+1+1+1 = 4 | 18,622,347 | 23,654,347 | deposited |
| 3,200 (largest the router allows) | 32+0+0+0 = 32 | 31,959,638 | 55,183,638 | refused: out of gas at the limit, nothing deposited |
| 900 | 9+0+0+0 = 9 | 29,178,063 | 37,202,063 | deposited (the most that fits) |
| 1,000 | 10+0+0+0 = 10 | 31,958,416 | 40,652,683 | refused: out of gas at the limit, nothing deposited |
| 355 again, every pool already holding notes | 3+1+0+5 = 9 | 29,793,344 | 37,619,846 | deposited |

- Largest number of notes in one transaction: **9** (found with `eth_estimateGas` from 1 to 31: 8 and 9 fit,
  10, 12 and 16 do not; then 9 sent and 10 sent and refused). Measured with the 100-unit pool already holding one
  note.
- The same 355 (9 notes) did not fit while three of its pools were empty and fitted once they held notes: a pool's
  first deposit writes new storage (stage 1 run: 4.60 M L2 gas against 3.48-3.50 M after), and that difference
  pushed it over 32 M.
- After each deposit that went through, every pool received exactly its notes' value, the router's balance was
  zero, and every pool's classic and post-quantum roots and `nextIndex()` equalled the SDK trees (24 checks, all
  passed). `split(3,300)` is 33 notes, over the router's limit.

Found, not fixed: **the router's limit of 32 notes is far above what fits one transaction.** 32 notes need more
than 32 M L2 gas, as do 10 notes of 100, and 9 notes can fail when some of their pools are still empty. The limit,
and with it the largest deposit (now 3,200 units), is to be set from these numbers; a limit that always fits would
also have to cover first deposits into empty pools, which was not measured separately.
