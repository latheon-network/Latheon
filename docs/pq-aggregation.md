# Post-quantum version: aggregating withdrawals in the relayer (design draft)

**Status:** design of 22 December 2026, stage 1, branch `wip/pq-stage1`. Nothing here is built beyond the
measurements in §4 and §5. Decided 22 December 2026: the test chain moves to AnyTrust (a server step after
ETHChiangmai); for a mainnet, withdrawals are aggregated in the relayer, with a single withdrawal as the
fallback that always works.

## 1. The problem

A post-quantum withdrawal proof is 58-60 KB in the compact LPQ1 format (`pq/verifier`), against 256 bytes for
Groth16. On a rollup the data published to the parent chain decides the price (on the local Nitro chain the
L1 part of one verification is about 479 M gas against 2.06 M for L2, `pq/stylus-verifier/results/`). The
sequencer also takes at most about 95,000 bytes per transaction, so one transaction carries one proof.

## 2. Proposal: recursion in two layers

```
wallet A ──inner proof A (Poseidon2 trees, hiding)──┐
wallet B ──inner proof B──────────────────────────┤  relayer: outer proof "A..N verify,     pool: one outer proof,
   ...                                              ├─ with these public values" (Keccak ─→   N payouts, each extData
wallet N ──inner proof N──────────────────────────┘  trees, no hiding needed)                  recomputed from the call
```

- **Inner proof.** The wallet proves the same withdrawal statement as today (`pq/latheon-pq`, one AIR), with a
  recursion-friendly configuration: Poseidon2 Merkle trees and a Poseidon2 transcript instead of Keccak
  (`pq/latheon-pq/src/inner.rs`). It is still zero-knowledge; the relayer learns only the public values
  (root, nullifier, ctx, extDataHash), which the relayer learns today too.
- **Outer proof.** The relayer proves "these N inner proofs verify with these public values". It needs no
  hiding: its witness is the inner proofs, which reveal nothing beyond their public values. The last layer
  uses Keccak trees, so `pq/verifier` (or its successor) checks it on chain.
- **Pool.** One call carries the outer proof, the N public value sets and the N extData records. The pool checks
  for each withdrawal that the root is known, that `ctx` is its own, that `extDataHash` equals the hash of the
  extData in the call, and pays every note whose nullifier is unused. A nullifier already spent (for example
  through the fallback) is skipped, as `withdrawMany` does today; a nullifier twice in one batch is paid once.

## 3. What the relayer can and cannot do

- It cannot change a recipient, relayer fee, payment reference or destination chain: they are inside each inner
  proof's public values, and the pool recomputes `extDataHash` from the call.
- It cannot withdraw a note it was not given: it has no keys, and an outer proof only states that inner proofs
  verify.
- It can delay or drop a withdrawal. **Fallback that always works:** the wallet makes the Keccak-configuration
  proof and withdraws directly, or through any other relayer, as a single withdrawal (about 2.05 M L2 gas plus
  its data). Nothing in the pool depends on the aggregating relayer.
- It sees when a proof arrives and from which IP address, as today (`THREAT-MODEL.md` §8.6); delayed sending
  (`docs/v8-design.md` §8) still applies.

## 4. Measured so far (22 December 2026, 2 vCPU, one thread)

Inner proof of a withdrawal, Poseidon2 configuration, native:

| Blowup | Queries | Proven bits | Proof, bytes | Prove | Verify |
|---|---|---|---|---|---|
| 16 | 43 | 101 | 93,105 | 0.32 s | 28 ms |
| 64 | 29 | 102 | 74,185 | 0.67 s | 23 ms |
| 256 | 22 | 103 | 65,349 | 2.5 s | 28 ms |

The inner proof never goes on chain, so its size matters only for the upload to the relayer; blowup 16
proves fastest. With Keccak trees the same statement proves in about 0.4 s natively at blowup 256, so the
Poseidon2 Merkle hashing is what costs time at large blowups.

Data per withdrawal, estimated before any outer proof exists (outer proof assumed 60-100 KB; public values 144
bytes and extData about 160 bytes per withdrawal):

| Withdrawals per batch | Data per withdrawal |
|---|---|
| 1 (fallback) | about 60 KB |
| 16 | about 4-7 KB |
| 64 | about 1.2-1.9 KB |

## 5. The recursion stack

Plonky3's own recursion project, [Plonky3-recursion](https://plonky3.github.io/Plonky3-recursion/), builds a
fixed recursive verifier from Plonky3's STARK primitives. Per its documentation (read 22 December 2026) it
is "under active development, unaudited and as such not ready for production use". Checked in its code
(commit `3a69ba6`, 17 October 2026):

- It depends on Plonky3 `0.9.0-rc.2` from crates.io; our pin `0d80373` is a later `main` (26 October 2026).
- It takes uni-STARK proofs of an arbitrary AIR, periodic columns included, and aggregates N proofs into one
  as a tree.
- Its built-in hiding (zero-knowledge) suites for KoalaBear use the degree-4 extension only (about 124-bit
  challenges); ours use degree 5, because degree 4 does not reach a proven 100 bits (stage 0, `pq/spike-plonky3/src/lib.rs`).
  The degree-5 KoalaBear suites are non-hiding.
- Every suite uses Poseidon2 (or Poseidon1) for Merkle trees and the transcript; none uses Keccak.

Its aggregation example, run on the same 2-vCPU machine with KoalaBear, degree-5 extension, Poseidon2, FRI,
on its own placeholder leaves (not our withdrawal):

| Leaves | Levels | Blowup | Outer proof | Relayer prove time |
|---|---|---|---|---|
| 2 | 1 | 8 (default) | 266 KB | 7.0 s |
| 4 | 2 | 8 | 213 KB | 6.4 + 6.8 + 22.0 s |
| 2 | 1 | 64 | 127 KB | 64 s |
| 4 | 2 | 64 | 133 KB | 62 + 58 + 86 s |

What this means:

- **The outer proof does not fit a transaction.** Every run is above the sequencer's 95,000 bytes, and another
  layer of recursion does not shrink it: at blowup 64 one layer gives 127 KB and two layers 133 KB. The size
  comes from the recursion circuit itself (several tables, among them a 165-column Poseidon2 table), not from
  the number of withdrawals. With this library as it is, an aggregate would have to be sent in parts over
  several transactions, which the pool would have to store, or the chain's limit raised, which the sequencer
  inbox does not allow much (`pq-design.md` §6).
- **The chain would verify Poseidon2 trees, not Keccak.** Our Stylus verifier hashes with the chain's native
  Keccak; a verifier for these proofs would hash Poseidon2 in WebAssembly, or the library needs a final layer
  with Keccak trees, which it does not have. Measured on the local chain (`pq/stylus-verifier`, feature
  `probe-poseidon2`, `results/poseidon2-probe-2026-12-22.jsonl`): one Poseidon2-16 compression costs about
  4,900 L2 gas in WebAssembly, a plain implementation tested against Plonky3. A proof shaped like ours needs a
  few thousand hashes, so an estimated 10-30 M L2 gas for the outer verification (not measured). On a rollup
  that is still small next to the data it saves (§1), so this is not the blocker; the transaction size is.
- **The inner proof would be degree 4 or the library extended.** Either the wallet proves with the degree-4
  hiding suite (fewer proven bits, to be computed) or a degree-5 hiding suite is added to an unaudited library.

## 6. Next steps

1. Done: one Poseidon2 compression costs about 4,900 L2 gas in Stylus (§5).
2. Done for the library as it is: a second layer does not bring the proof under 95,000 bytes (§5). Open: a
   final layer written for a smaller circuit, or an aggregate sent in parts.
3. Our withdrawal AIR on Plonky3 `0.9.0-rc.2` with the degree-4 hiding suite; its proven bits; then 2, 4 and
   16 real withdrawals aggregated.
4. Pool interface for a batch (stage 2), with the skip rule above and the fallback single withdrawal.

Conclusion of 22 December 2026: with Plonky3-recursion as it is, an aggregate of withdrawals does not fit one
transaction, so for now single withdrawals on AnyTrust are the working path, also as the base case for a
mainnet. Aggregation stays a design until a final layer under 95,000 bytes exists.

Alternatives kept open: AnyTrust also for a mainnet (trust in the data committee instead of aggregation); a
batch built by the relayer from the users' witnesses in one plain proof (refused: the relayer would learn the
keys).
