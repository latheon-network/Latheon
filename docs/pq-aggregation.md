# Post-quantum version: aggregating withdrawals in the relayer (design draft)

**Status:** design of 22 December 2026, stage 1, branch `wip/pq-stage1`. Nothing here is built beyond the
measurements in §4. Decided 22 December 2026: the test chain moves to AnyTrust (a server step after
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
fixed recursive verifier from Plonky3's STARK primitives. Per its documentation (read 22 December 2026): it
supports KoalaBear with the degree-5 extension, Poseidon2 for the transcript and Merkle trees, hiding
configurations, and 2-to-1 aggregation applied as a binary tree; it is "under active development, unaudited
and as such not ready for production use". Not checked yet: which Plonky3 revision it needs (ours is `0d80373`),
whether it verifies our AIR (periodic columns, 76 columns, degree 4), and its prove time for N = 4, 16, 64.

## 6. Next steps

1. Check Plonky3-recursion against our revision and AIR; if the revisions differ, move `pq/latheon-pq` and
   `pq/verifier` to the revision it needs and rerun every test.
2. Prototype: aggregate 2, then 4 and 16 inner withdrawal proofs; measure outer proof size, relayer prove time
   and memory.
3. Final layer with Keccak trees and an outer statement our verifier can check; gas on the local chain.
4. Pool interface for a batch (stage 2), with the skip rule above and the fallback single withdrawal.

Alternatives kept open: AnyTrust also for a mainnet (trust in the data committee instead of aggregation); a
batch built by the relayer from the users' witnesses in one plain proof (refused: the relayer would learn the
keys).
