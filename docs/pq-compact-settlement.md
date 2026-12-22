# Compact settlement of post-quantum withdrawals: 64-byte claims, instant payout, cheaper disputes (design draft)

**Status:** design of 22 December 2026, branch `wip/pq-settlement`. Nothing is built. It extends
[`pq-optimistic-withdrawals.md`](pq-optimistic-withdrawals.md) (claim, challenge, defend) and answers the
conclusion of [`pq-aggregation.md`](pq-aggregation.md) (an aggregate does not fit a transaction). Figures marked
"measured" come from the files named next to them; the rest are estimates. Not reviewed externally.

## 1. Where the price comes from

| | Data per withdrawal | L2 execution | Source |
|---|---|---|---|
| Post-quantum withdrawal, proof on chain | 57-60 KB | 2.02-2.06 M gas | measured, `pq/stylus-verifier/results/gas-2026-12-22.jsonl` |
| V8 withdrawal today (Groth16, BN254) | about 0.6 KB (ABI arithmetic) | 306,417 gas | measured, `docs/testnet.md` |

On the local Nitro chain the data part of one post-quantum verification is about 479 M gas against 2.06 M of L2
gas. On a rollup the data decides the price, and aggregation does not bring it under one transaction with the
recursion library as it is.

## 2. Three observations the design rests on

1. **A proof is a witness, not state.** The chain must keep the nullifier set and the payouts forever, but a
   proof only until nobody can dispute the withdrawal any more. So it does not have to be published on the
   parent chain in the normal case (this is the claim-and-challenge idea, already written down).
2. **Whoever has checked a proof can carry the waiting.** A proof checks off chain in about 25 ms. A party that
   has checked it knows the claim will survive any challenge and can pay the user at once.
3. **Fewer queries suffice when the challenger draws them.** With Fiat-Shamir the prover can retry for free, so
   a non-interactive proof needs about 100 bits. In a dispute the defender first fixes its commitments, then the
   challenger picks the queries. The defender gets one try per bond, so per-attempt soundness of about 40 bits
   is enough. Measured with Plonky3's calculator and no grinding (`pq/spike-plonky3/results/queries-2026-12-22.md`,
   blowup 256): every query adds about 2.7 KB and about 4 proven bits on top of a fixed part of about 6.3 KB.

## 3. The system

```
wallet ─π (off chain)─▶ relayer = liquidity provider (LP)
                          1. verifies π (25 ms)
                          2. claimBatch([64-byte claims], fronted) ─▶ pool: nullifier keys pending,
                             recipients paid at once from the LP's front vault, no proof on chain
                          3. keeps π, mirrors it
watchers: fetch π by nullifier key, verify, challenge if missing or invalid
window W: unchallenged ─▶ finalize: nullifiers spent, vault refilled to the LP
challenged ─▶ defence (a) full proof by anyone holding π, or (b) interactive opening by the user's wallet
```

### 3.1 Compact claim, 64 bytes

| Field | Bytes | Why it is enough |
|---|---|---|
| Nullifier key: first 128 bits of `keccak256(nullifier)` | 16 | The full 9-element nullifier appears only in a dispute, where the pool checks it against the key. To block someone's note, an attacker would need a valid note of its own whose key equals the victim's: a 2^128 search (2^64 with Grover). |
| Root index in the pool's root history | 1 | The pool keeps 100 roots. |
| Recipient | 20 | |
| Fee, fixed-point units of the pool's denomination | 4 | |
| Relayer, index in a relayer registry | 2 | |
| Payment reference | 16 | Random, always present (as in V8), so payments and withdrawals look alike; 128 bits make collisions negligible. |
| Destination chain | 0 | Implied by the pool; a cross-chain pool is a different pool. |
| `H(π)` | 0 | Not needed: watchers ask the relayer for π by nullifier key, and the defence is about public values, not one proof. |
| Transaction overhead, batch of 32 claims | about 4 | One signature and envelope per batch. |

The pool rebuilds `extDataHash` from the compact fields, so the new generation's encoding (`pq-stage1-plan.md`
§3) must define the fee and reference in these widths. Per claim the pool stores one pending nullifier key; a
batch stores one record hash.

### 3.2 Instant payout from a front vault

An LP keeps liquidity in a vault inside the pool. In `claimBatch` with `fronted = true`, the pool pays each
recipient and relayer fee from the vault in the same transaction. Finalization refills the vault from the pool.

- **The user waits seconds, not W.** W now only decides how much capital the LP needs: the withdrawal volume
  of one window.
- **The LP takes no risk it cannot check.** It loses only if it fronted a proof it did not verify, or if it
  fails to defend a valid claim that it holds π for.
- **Same privacy as today.** The payout comes out of the pool contract in a relayer's transaction. The LP sees
  what a relayer sees today, the IP address included (`THREAT-MODEL.md` §8.6).
- **No LP? The user can still withdraw.** A claim without fronting pays at finalization, and the single
  withdrawal with the proof on chain still pays at once.

### 3.3 Disputes

- **(a) Full proof** (unchanged from `pq-optimistic-withdrawals.md`): anyone holding π posts it, 57-60 KB and
  about 2.06 M L2 gas (measured). Because π never goes on chain in the normal case, its security level no
  longer competes with price: 121 proven bits cost 77 KB (measured, `pq-design.md` §3), still under the
  95,000-byte limit, and are paid only in a dispute.
- **(b) Interactive opening** (new here as far as we found): only the wallet that made the proof can do it,
  because answering arbitrary queries needs the witness and the mask seed.
  1. The wallet posts the first message: the commitments and the values at the out-of-domain point, about
     6.3 KB. The challenges that come before the queries stay Fiat-Shamir: their per-attempt error is about
     2^-140 in the degree-5 extension, so retrying does not help.
  2. The challenger posts q query indices drawn from its own random source.
  3. The wallet opens those q queries within the defence window.

  | q | Proven bits per attempt | Data (measured proof size with q queries) |
  |---|---|---|
  | 8 | 31 | 29 KB |
  | 10 | 39 | 34 KB |
  | 16 | 63 | 50 KB |

  Every step is under the transaction limit. A false claim survives one challenge with probability about
  2^-39 at q = 10, and every failed attempt costs bond B. Several challengers may challenge one claim at
  once, so a challenger working with the cheater cannot use up the dispute. Path (a) stays open for anyone
  holding π, so a user who is offline still has a defence.

### 3.4 The window

W must be longer than the time the sequencer can keep a challenge out: the force-inclusion delay. On the test
chain that is 345,600 seconds, 96 hours (`docs/withdraw-without-our-interface.md`). The rollup owner can shorten
it (`SequencerInbox` `maxTimeVariation`). A proposal for discussion: 12 hours of force-inclusion delay, W = 18
hours, defence window D = 18 hours. With the front vault, users do not see W.

## 4. What it costs (estimate unless marked)

| Route | Data per withdrawal | Relative to a single PQ withdrawal | User waits |
|---|---|---|---|
| Single PQ withdrawal, proof on chain | 57-60 KB (measured) | 1 | seconds |
| Claim as in `pq-optimistic-withdrawals.md`, one per transaction | about 150 bytes + about 110 bytes of envelope | about 1/230 | W |
| **Compact claim, batches of 32, fronted** | **about 64 bytes** | **about 1/900** | **seconds** |
| V8 withdrawal today (Groth16) | about 0.6 KB | about 1/100 | seconds |

So a post-quantum withdrawal can carry about one ninth of the data of today's V8 withdrawal, while the chain
stays a rollup: the parent chain keeps the data, and no data committee is needed. Estimated L2 execution of
claim plus finalization: 60-100 k gas (one pending key written, one record per batch, one payout), less than
V8's 306,417. To be measured.

## 5. Security and attacks

| Attack | Effect | Measure |
|---|---|---|
| Invalid claim, nobody challenges within W | The pool pays out a false withdrawal | One honest watcher is enough. Our validator runs one; a public watcher ships in the SDK; every LP checks the claims it fronts. |
| Sequencer censors challenges | Same | W is longer than the force-inclusion delay (§3.4). |
| Many invalid claims at once | Watchers need bond C for each | Bond B per claim at least C; a cap on pending value per pool. |
| Challenging honest claims | Defenders pay for a defence | C at least the cost of a defence and paid to the defender; path (b) costs about half of (a). |
| Blocking a victim's nullifier key | The note cannot be withdrawn | Needs a valid note with the same 128-bit key: 2^128 work (§3.1). |
| LP fronts an invalid claim | The LP loses its own money | Its own check failed; the pool's funds are not touched. |
| Relayer drops π | A valid claim is challenged | The wallet keeps π and can defend through (a) or (b). |

**Trust compared with today.** Withdrawal validity moves from "checked on chain at once" to "one honest watcher
within W". That is the same kind of assumption the chain itself already rests on: one honest validator. The
single withdrawal with the proof on chain stays for anyone who does not want it.

## 6. Prior art and what is new

Known and used here: optimistic verification of proofs (the "optimistic pool" for Ethereum, ethresear.ch, June
2023; naysayer proofs, Seres, Glaeser, Bonneau, FC 2024; rewardable naysayer proofs, FC 2025), liquidity
providers fronting delayed settlement (fast bridges), and force-inclusion bounds on challenge windows (optimistic
rollups).

What we did not find described elsewhere, in two searches on 22 December 2026 (so a claim to check, not a fact):

- applying all of it to a post-quantum privacy pool, so that the user is paid at once and the parent chain
  receives about 64 bytes per withdrawal;
- interactive opening as a cheaper dispute for a hash-based proof, with challenger-drawn queries in place of
  Fiat-Shamir grinding resistance.

## 7. Decisions needed

1. Base path for the new generation: compact claims with a front vault on a rollup, instead of the move to
   AnyTrust decided earlier on 22 December 2026 (`pq-aggregation.md`).
2. The test chain's force-inclusion delay: keep 96 hours (W of about 4.5 days, invisible to fronted users but
   costly in LP capital) or shorten it (§3.4).
3. Who provides liquidity at first: our relayer; capital equal to one window of withdrawal volume.
4. Whether to build defence (b) now or later. (a) alone is safe; (b) halves the cost of a dispute.

## 8. Next steps

1. Prototype the pool on the local Nitro chain: `claimBatch` (fronted and not), `challenge`, `defend` with the
   full proof through `pq/stylus-verifier`, `finalize`, `withdraw` for the single path. Tests for every row of §5.
   Measure data and L2 gas per claim and per finalization.
2. Watcher: fetch π by nullifier key, verify with `pq/verifier`, challenge.
3. Defence (b): split the prover into "first message" and "open these queries", then a verifier for the
   interactive form, with differential tests against the non-interactive verifier.
4. External review of the mechanism and of the per-attempt soundness argument before any value.
