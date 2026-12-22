# Post-quantum version: stage 1 plan (draft)

**Status:** plan of 22 December 2026, branch `wip/pq-stage1`. Nothing here is deployed, reviewed or audited.
Stage 0 results and the choice of Plonky3: [`pq-design.md`](pq-design.md).

Decisions this plan builds on (22 December 2026):

1. V8 and V8.1 stay on the test chain; no mainnet on Groth16 over BN254.
2. The next generation uses hash-based proofs (Plonky3, KoalaBear, Poseidon2, hiding FRI, Keccak-256 trees) with no Groth16 wrapper. The external audit is for that generation.
3. Data: the test chain moves to AnyTrust (a server step, after ETHChiangmai, not part of this stage). For a mainnet, withdrawals are aggregated in the relayer, with a single withdrawal as the fallback that always works.

## 1. What stage 1 delivers

| # | Deliverable | Done when |
|---|---|---|
| 1 | Three statements with the V8.1 rules: withdrawal, disclosure, receipt (disclose-link) | constraint tests, forgery tests and binding tests pass for each, as in stage 0 |
| 2 | Encodings the contracts will share: `ctx`, `extDataHash`, commitment, auditor nonce as field elements | Rust functions and test vectors that the stage 2 contracts must reproduce |
| 3 | Prover in Rust, built for the browser (WebAssembly), with a witness-in, proof-out API | a Node test proves and verifies all three statements from JS; sizes and times measured |
| 4 | Our own verifier, `no_std`, written for these three statements only, under the Stylus size limit | accepts every honest proof that Plonky3's verifier accepts and refuses every tampered one (differential tests); wasm size and gas on a local Nitro chain measured |
| 5 | Aggregation design: several withdrawals in one proof in the relayer, single withdrawal as fallback | design section below written out; feasibility measured; prototype if time allows |

Out of stage 1: contracts (pool, Poseidon2 tree, verifier registry), SDK, demo, relayer integration (stages 2 and 3), and anything on the test chain or its server.

## 2. Statements

All three use the same hash as stage 0: `H(tag, a, b) = trunc9(P(a || b || tag || 0^5) + x)`, Poseidon2 of width 24 over KoalaBear, 9 elements per digest (about 279 bits).

| Tag | Value | Use |
|---|---|---|
| `NK` | 1 | `nk = H(NK, spendKey, viewKey)` |
| `NULL` | 2 | `nullifier = H(NULL, nk, ctx)` |
| `COMMIT` | 3 | `commitment = H(COMMIT, spendKey, viewKey)` |
| `NODE` | 4 | tree node `H(NODE, left, right)` |
| `DISC` | 5 | `disclosureTag = H(DISC, viewKey, auditorNonce)` |

| Statement | V8.1 counterpart | Public values | Permutations |
|---|---|---|---|
| Withdrawal | `withdraw_v7` | `root, nullifier, ctx, extDataHash` (36) | NK, NULL, COMMIT, 20 × NODE = 23 |
| Disclosure | `disclose_v2` | `commitment, disclosureTag, auditorNonce` (27) | COMMIT, DISC = 2 |
| Receipt | `disclose_link_v2` | `commitment, nullifier, ctx, auditorNonce, disclosureTag` (45) | NK, NULL, COMMIT, DISC = 4 |

Design choice: **one AIR with three programs.** All three statements use the same 128-row, 76-column trace and the same constraint code. They differ only in public (periodic, not committed) selector columns and in which public values a link reads. One verifier then serves all three, which halves what an auditor reads. 128 rows also for the two small statements: the hiding commitment needs enough rows to mask the opened values (stage 0, §4), and a smaller trace would save almost nothing in size.

Each statement has its own transcript label (`latheon.pq.v1.withdraw`, `.disclose`, `.receipt`), so a proof of one can never be read as another.

## 3. Encodings shared with the contracts

- A 256-bit Keccak value becomes 9 field elements: eight 30-bit limbs and one 16-bit limb, least significant first. Every limb is below p, so the map is injective and needs no reduction (V8's open question 4, "keccak output above p", goes away).
- `ctx = enc(keccak256(abi.encode("latheon.pq.ctx", chainId, pool)))`, computed once in the pool's constructor, as in V8.1.
- `extDataHash = enc(keccak256(abi.encode(recipient, relayer, fee, paymentRef, destChainId)))`, computed by the pool from the call, as in V8.1.
- `auditorNonce`: 9 random elements, each below p, chosen by the auditor.
- On chain a digest is 9 `uint32` values; a deposit must refuse any limb ≥ p (the V8 "0 < c < p" rule).

Test vectors for all of these go to `pq/latheon-pq/vectors/`.

## 4. Prover and browser

- Crate `pq/latheon-pq`: hash, encodings, AIR, witness to trace, prove, Plonky3 verify (reference), compact proof encoding.
- WebAssembly API: `prove(statement, witness bytes, seed) -> proof`, `verify(statement, public bytes, proof) -> bool`. The seed for the masks comes from the browser's `crypto.getRandomValues`, never from a fixed value.
- Measured as in stage 0: proof size, prove time native and in wasm (Node), and, if a browser is available, Chrome.

## 5. Our own verifier

Why: Plonky3's generic verifier is 239 KB as a Stylus contract (limit 128 KB uncompressed, 24 KB compressed per fragment on today's ArbOS), and it re-derives the AIR symbolically on every call (stage 0, §6).

- Crate `pq/verifier`, `no_std` + `alloc`, no Plonky3 dependency. It implements exactly one configuration: KoalaBear, degree-5 extension, hiding FRI with Keccak-256 Merkle trees salted with 5 elements, the transcript of `SerializingChallenger32<HashChallenger<Keccak256>>`, and the three programs of §2 with hand-written constraint evaluation.
- Keccak behind a trait: Stylus's native `keccak256` host call in the contract, a plain implementation elsewhere.
- Proof bytes: a compact fixed layout instead of bincode, produced by `pq/latheon-pq`.
- Correctness: differential tests against Plonky3's verifier on honest proofs, on every single-byte change of a proof, and on every changed public value.
- Targets: under 24 KB compressed (one fragment, no ArbOS upgrade needed) and under 4 M gas per verification on a local Nitro chain.

## 6. Aggregation in the relayer (design, prototype if time allows)

The problem: a proof is about 65 KB, the sequencer takes at most 95,000 bytes per transaction, and on a rollup the data dominates the price.

Proposal: **recursion in two layers.**

- A wallet that withdraws through the aggregating relayer proves the same withdrawal statement with a recursion-friendly configuration (Poseidon2 Merkle trees and transcript instead of Keccak). That proof is still zero-knowledge; the relayer learns only the public values, which it learns today too.
- The relayer proves "these N inner proofs verify, with these public values" in one outer proof, with Keccak trees for the chain. The outer proof needs no hiding: its witness is the inner proofs, which reveal nothing beyond their public values.
- The pool checks one outer proof and pays N withdrawals, recomputing each `extDataHash` from the call as today. The relayer cannot change a recipient, fee or reference: they are inside the inner public values.
- What the relayer can do: delay or drop a withdrawal. Fallback that always works: the wallet makes the Keccak-configuration proof and withdraws directly (or through any other relayer), with no aggregation. A nullifier already spent by the fallback is skipped in the batch, as `withdrawMany` does today.
- What has to be measured before building it: size and prove time of the inner Poseidon2-configuration proof in the browser; whether a usable recursion stack exists for Plonky3 at our revision; outer proof size and relayer prove time for N = 4, 16, 64.

Alternatives kept open: AnyTrust also for a mainnet (trust in the data committee); a batch of N withdrawals in one plain proof built by the relayer from the users' witnesses (refused: the relayer would learn the keys).

## 7. Order of work

1. Plan (this document).
2. One AIR with three programs; tests for each statement; encodings and test vectors.
3. Compact proof format; wasm API and Node test; measurements.
4. Own verifier; differential tests; Stylus contract; size and gas on a local Nitro chain.
5. Aggregation: feasibility of recursion, inner-proof measurements, then design written out or prototype.
6. Results into `pq-design.md`; PR from `wip/pq-stage1` after Vladimir's go-ahead.

Estimate: 3 to 4 weeks, as in the stage plan; the verifier is the largest part.
