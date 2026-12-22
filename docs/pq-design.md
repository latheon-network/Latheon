# Post-quantum withdrawal: stage 0 results (draft)

**Status:** measurement on a branch, 22 December 2026. Nothing here is deployed, reviewed or audited, and no proving system is final. Code: [`pq/spike-plonky3`](../pq/spike-plonky3).

## 1. Why

On 6 December 2026 the Ethereum Foundation said that BN254 should be treated as insecure, against classical attackers too ([post](https://blog.ethereum.org/2026/12/06/bn254-security-warning)). It gave no estimate and published no attack. Every Latheon pool verifies Groth16 proofs over BN254. If the curve breaks, a forged proof can take a pool's funds; past withdrawals are not revealed by it (`THREAT-MODEL.md` §9.1).

Decisions of 22 December 2026:

1. No mainnet on Groth16 over BN254.
2. V8 and V8.1 stay on the test chain, where the coins have no value.
3. The next generation uses hash-based proofs (STARK) with no Groth16 wrapper. The external audit is for that generation.
4. On a mainnet the verifier is replaceable through a multisig with a 7 to 14 day timelock, and withdrawals are never paused.

## 2. What was built

A withdrawal circuit with the V8.1 rules on Plonky3 (commit `0d80373`):

| Part | Choice |
|---|---|
| Field | KoalaBear (31 bits), challenges in its degree-5 extension |
| Hash in the circuit | Poseidon2, width 24, `trunc(P(x) + x)`, a tag in every input |
| Hash size | 9 field elements, about 279 bits, so about 139 bits against collisions |
| Trace | 128 rows, 76 columns, 23 permutations of 5 rows each |
| Proof | FRI with Plonky3's hiding commitment scheme, salted Keccak-256 trees |
| Public values | root, nullifier, `ctx`, `extDataHash` |

Difference from V8.1: `Poseidon(TAG_NULL, spendKey, viewKey, ctx)` became `H(NULL, H(NK, spendKey, viewKey), ctx)`, because the four inputs do not fit one permutation.

Tests (9, all passing): the hash equals Plonky3's Poseidon2; honest withdrawals verify; a change to any of the 36 public values is refused; a change to any used trace cell breaks a constraint; a path selector that is not a bit is refused (the V3-V6 flaw); the nullifier depends on both keys and `ctx`. These tests do not replace a review.

## 3. Measurements

One machine: 2 vCPU, Intel Xeon 2.10 GHz, one thread. Median of 5 runs natively and 7 in WebAssembly (Node 22, SIMD on). Grinding 16 / 10 / 10 bits (queries / batching / each fold). "Proven bits" come from Plonky3's own calculator, not from an outside review.

| Blowup | Queries | Proven bits | Proof, bytes | Prove, native | Prove, wasm | Verify, wasm |
|---|---|---|---|---|---|---|
| 16 | 43 | 101 | 93,329 | 35 ms | 84 ms | 19 ms |
| 64 | 29 | 102 | 75,017 | 88 ms | 189 ms | 23 ms |
| 128 | 25 | 103 | 69,017 | 143 ms | 361 ms | 23 ms |
| **256** | **22** | **103** | **65,477** | **310 ms** | **594 ms** | **21 ms** |
| 256 | 27 | 121 | 77,137 | 252 ms | not measured | not measured |

Proof size varies by a few hundred bytes from run to run. Proving time varies because grinding is a random search. Sizes use a plain serialization that was not optimized.

## 4. What this means

- **Proving time is not the problem.** For comparison, `withdraw_v6` takes 1.18 s on a 2-vCPU cloud machine (`STATUS.md` §4). The machines may differ, and phones were not measured.
- **Size is the problem.** 65 KB against 256 bytes for Groth16 is about 256 times more. On the test chain more than 90% of the gas charged is for publishing data to the parent chain, so this decides the cost of a withdrawal.
- **One proof fits one transaction, two do not.** The Nitro sequencer accepts at most 95,000 bytes per transaction by default. `withdrawMany` with several proofs needs aggregation or another design.
- **The trace must be large enough to hide the witness.** Plonky3 allows at most 54 queries for 128 rows; more would open more values than the masks cover. A smaller trace would save nothing.
- **Verifier size is tight for Stylus.** The whole Rust verifier compiled to wasm is 263,633 bytes, 93,563 after brotli. This is a generic build, not a Stylus contract. The planned limit is 96 KB and needs a recent ArbOS.

## 5. Not measured or not decided

- Gas of verification in Stylus, and the full cost of a withdrawal on a local Nitro chain.
- ArbOS version of the test chain.
- Stwo. It works over Mersenne31, and no hiding mode was found in its code (commit `d5a6afa`). Without one a proof may reveal something about the note, so it can only serve as a speed comparison.
- Aggregation of withdrawals (it moves trust or work to the relayer), and Rollup or AnyTrust for data.
- A browser and phones. Node uses the same engine as Chrome, but it is not a browser test.
- Disclosure and receipt circuits, contracts, SDK.
- For a reviewer: the hash construction, the Poseidon2 parameters, the zero-knowledge argument with these settings, and whether 100 proven bits are enough. The 128-bit goal is not reached in the measurements above.

If the full cost proves too high, the fallback is Groth16 over BLS12-381, which is not post-quantum.
