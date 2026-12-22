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
- **Verifier size is tight for Stylus.** The whole Rust verifier compiled to wasm is 263,633 bytes, 93,563 after brotli. This is a generic build, not a Stylus contract. The planned limit is 96 KB and needs a recent ArbOS. As a Stylus contract it is 239,276 bytes, over the 128 KB limit for uncompressed wasm (§6).

## 5. Not measured or not decided

- The full cost of a withdrawal on the test chain itself (gas of verification on a local Nitro chain is in §6).
- ArbOS version of the test chain.
- Stwo with the full withdrawal. §6 has a comparison of the hashing load only; Stwo 2.3.0 on crates.io has no hiding mode either.
- Aggregation of withdrawals (it moves trust or work to the relayer), and Rollup or AnyTrust for data.
- A browser and phones. Node uses the same engine as Chrome, but it is not a browser test.
- Disclosure and receipt circuits, contracts, SDK.
- For a reviewer: the hash construction, the Poseidon2 parameters, the zero-knowledge argument with these settings, and whether 100 proven bits are enough. The 128-bit goal is not reached in the measurements above.

If the full cost proves too high, the fallback is Groth16 over BLS12-381, which is not post-quantum.

## 6. Gas of verification on Stylus, and Stwo (second probe, 22 December 2026)

Code: [`pq/stylus-gas-and-stwo/`](../pq/stylus-gas-and-stwo). Measured on a local Arbitrum Nitro dev chain (`nitro-node v3.13.0`), gas from transaction receipts, L2 part = `gasUsed - gasUsedForL1`. The L2 part includes the calldata charge (about 16 gas a byte, about 1 M at these sizes). Each verifier is the library verifier wrapped in a Stylus contract, not a verifier written for this statement.

| Verifier | Proof | Calldata | L2 gas |
|---|---|---|---|
| `pq/spike-plonky3`, default parameters (blowup 256, 22 queries, 103 proven bits) | 65,733 B | 67,076 B | **4,662,691** |
| the same, Plonky3 unpatched | 65,733 B | 67,076 B | 28,819,194 |
| `pq/stylus-gas-and-stwo/p3probe` (wider trace, degree-4 extension, 61 proven bits), blowup 32, 17 queries | 57,360 B | 58,532 B | 2,637,220 |
| Stwo 2.3.0, hashing load only, not zero-knowledge, blowup 32, 16 queries | 53,999 B | 54,116 B | 3,088,695 |
| V8 today, Groth16 on BN254 (`docs/testnet.md`) | 256 B | about 0.5 KB | 306,417 execution |

What this adds to §4:

- **Verification costs about 15 times today's execution, and one patch is needed.** Unpatched, Plonky3's verifier re-derives the constraint degree by evaluating the whole AIR symbolically on every call: 84-91% of the work, 28.8 M gas here. The patch (`pq/stylus-gas-and-stwo/vendor/*.patch`, feature `trusted-degree-hint`) takes the degree from the build instead and is checked off chain against the symbolic result. A verifier written for this statement could also use Stylus's native Keccak instead of hashing in wasm.
- **The library verifiers do not fit Stylus.** As contracts they are 239 KB (`pq/spike-plonky3`), 194 KB (`p3probe`) and 153 KB (Stwo) of wasm against the 128 KB limit; to measure, the limit was raised on the dev chain with `ArbOwner.setWasmMaxSize`. This dev chain also refuses multi-fragment contracts ("must not begin with 0xef"), so code over 24 KB compressed needs a newer ArbOS or a raised code size. A verifier written for this one statement is needed anyway, and it is the part an auditor reads.
- **The 95,000-byte transaction limit cannot be raised much.** The dev node refuses a sequencer limit above about 100,000 bytes because of the sequencer inbox's own maximum. Proofs have to stay under about 93 KB, or be aggregated.
- **Stylus rejects WebAssembly with bulk-memory instructions** (DataCount section), which current Rust emits; builds must lower them (`pq/stylus-gas-and-stwo/tools/build-stylus.sh`).
- **Stwo is not a better choice here.** On the hashing load alone its proofs are the same size (54-110 KB), it proves faster (0.03 s in wasm before grinding), and it verifies at 3.1-4.5 M gas with Blake2s. It has no hiding mode, and with Stwo 2.3.0 only degree-2 constraints went through its prover in this probe. Recommendation: stay with Plonky3.
- **Data dominates the price.** A withdrawal today is 62,151,976 gas in total, of which 306,417 is execution; the rest is data for the parent chain. 65 KB instead of about 0.5 KB makes that part about 130 times larger, so aggregation or AnyTrust (B5) has to be decided before the contracts.

## 7. Stage 1 results (22 December 2026)

Plan: [`pq-stage1-plan.md`](pq-stage1-plan.md). Code: [`pq/latheon-pq`](../pq/latheon-pq), [`pq/verifier`](../pq/verifier), [`pq/stylus-verifier`](../pq/stylus-verifier). Same machine as §3.

- **Three statements, one AIR.** Withdrawal, disclosure and receipt with the V8.1 rules (`withdraw_v7`, `disclose_v2`, `disclose_link_v2`) share one 128-row, 76-column trace; each statement is a program of public selector columns. Tests: constraints, every public value bound, every used cell constrained, the path-bit flaw refused, statements never cross. Encodings of `ctx` and `extDataHash` (nine limbs of a Keccak value, no reduction) match an independent eth-abi computation (`pq/latheon-pq/vectors/`).
- **Our own verifier.** `pq/verifier` is `no_std` and has no Plonky3 code; transcript seeds and Poseidon2 constants are generated from Plonky3 by a test. It accepts every honest proof and refuses every single-bit change of a whole withdrawal proof, every changed public value, proofs of one statement offered as another, and proofs of false statements (as Plonky3's verifier does). Native: 1.2 ms per proof against 22-28 ms for Plonky3's verifier.
- **Compact proof format (LPQ1):** 57-60 KB against 65 KB with bincode.

| Measured | Value |
|---|---|
| Stylus program | 39,730 bytes wasm, 15,317 bytes brotli: one fragment, default limits, no ArbOS upgrade |
| Gas per verification, local Nitro chain | 2.02-2.06 M L2 gas, of which 0.92-0.95 M calldata and 1.08-1.09 M execution (stage 0: 4.66 M, limits raised) |
| Prove, native | 0.36-0.51 s |
| Prove, wasm in Node | about 1.0-1.1 s |
| L1 part on the dev chain | about 479 M gas for a withdrawal: data still dominates, so AnyTrust (test chain) and aggregation (mainnet, [`pq-aggregation.md`](pq-aggregation.md)) stay necessary |

Not done in stage 1 yet: the aggregation prototype (design and first measurements in `pq-aggregation.md`), a browser and phone measurement, and a review of the verifier by anyone but its author.

## 8. Stage 2 results (22 December 2026)

Code: [`pq/pool`](../pq/pool) (pool and verifier registry as raw Stylus programs), [`pq/stylus-verifier`](../pq/stylus-verifier) (now with the ABI `verifyProof(uint8,uint32[],bytes)`). Details and the full table: [`pq/pool/README.md`](../pq/pool/README.md).

- **Pool:** V8.1's rules on a Poseidon2-24 tree (depth 20, digests `uint32[9]`), withdrawals checked by the verifier the registry names (statement 1); re-entry is refused. Parameters are written by the deployment transaction's init code; no constructor, no setter.
- **Registry:** the decision of 22 December 2026 as code. A new verifier takes effect only 7 to 14 days after the admin (a multisig on a mainnet) proposes it, anyone can then execute it, the admin can cancel; there is no pause and no way to set no verifier.
- **Tests:** native, with real proofs: hash, `ctx`, `extDataHash` and selectors against `pq/latheon-pq` and keccak256; 13 pool and registry tests. On a local Nitro chain (`pq/pool/tools/e2e.py`, all checks pass): deposits, withdrawals with and without a relayer fee, an old root, the refusals, the guardian, the registry's timelock, a disclosure checked through the verifier.

| Measured on a local Nitro dev chain | Value |
|---|---|
| Programs (wasm / brotli) | pool 25,294 / 10,744 bytes; registry 11,790 / 4,749; verifier 37,282 / 15,213; default limits |
| Deposit | 1.24 M L2 gas the first time, 0.49 M after |
| Withdrawal | 2.19-2.27 M L2 gas (about 0.95 M of it calldata); the verifier alone 2.04-2.07 M |
| L1 part of a withdrawal on the dev chain | about 474-495 M gas: data still dominates |

Not done in stage 2: an outside review; deployment anywhere but a local dev chain; SDK, relayer and demo (stage 3); a batch interface, which waits for aggregation.

## 9. Stage 3 results (22 December 2026)

Code: [`pq/sdk`](../pq/sdk), [`pq/relayer`](../pq/relayer), [`pq/demo`](../pq/demo); new WebAssembly exports in
`pq/latheon-pq/src/wasm.rs` (proofs in the on-chain LPQ1 format, the Poseidon2 hash, keccak). Run on a local
Nitro dev chain only; the test chain, its relayer, the V8 SDK, the site and the hackathon's QR demo are not
touched.

- **SDK:** an ES module with no dependencies for the browser and Node 22. It checks the pool's ctx on connect,
  rebuilds the tree from `Deposit` events and checks it against the pool's count and root before proving,
  refuses spent notes and duplicate deposits, and simulates every withdrawal before sending it.
- **Relayer:** sends withdrawals that name it in the proof, with a minimum fee per pool; simulates before
  sending; one transaction at a time; logs no IP address or recipient.
- **Demo:** deposit, withdrawal through the relayer or a wallet, note check, disclosure and receipt checked as
  an auditor.
- **Tests:** 52 SDK checks without a chain (against the stage 1 vectors and the pool's constants); 29 checks end
  to end on the local chain with the relayer, including its refusals and a proof against an older root; the
  demo's own script run in Node with a stand-in page (deposit, both ways of withdrawing, disclosure).

| Measured on a local Nitro dev chain | Value |
|---|---|
| Withdrawal proof in wasm, Node 22, one thread, 4-vCPU cloud machine | 0.73-0.87 s, 57-60 KB |
| Withdrawal through the SDK, from a wallet or the relayer | 2.23-2.24 M L2 gas, as stage 2 |
| Deposit through the SDK | 1.24 M L2 gas the first time, 0.49 M after |

Not done in stage 3: a run in a real browser or on a phone (no browser in the build environment); master keys
and a note scan as in V8; a production signer and key storage for the relayer; proving in a Web Worker; an
outside review; deployment anywhere but a local dev chain.
