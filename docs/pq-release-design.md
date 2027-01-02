# Next generation: everything post-quantum, with a way back (design draft)

**Status:** design of 28 December 2026, branch `wip/pq-release-design`. Nothing here is built, deployed, reviewed
or audited. Figures marked "measured" come from the files named next to them; the rest are estimates. Working
name of the generation: **V9**.

## 1. Decisions (28 December 2026)

1. Everything moves at once: pools, the deposit router, QR payments, proofs for accountants (payer and shop),
   SDK, wallet, demo, payment pages, relayer.
2. **Hybrid proofs.** Every withdrawal carries a Groth16 proof (BN254, the V8.1 circuit) *and* a STARK proof
   (Plonky3, `pq/`), each spending a nullifier in its own set. A mode per pool, changed only through a timelock,
   can drop either one. This is the way back to the old proof.
3. **Path A is the base:** proofs verified on chain, the chain stays a rollup. A payment with several notes goes
   through an escrow, one note per transaction.
4. **Path C is the fast path** for withdrawals and payments: compact 64-byte claims with a front vault
   ([`pq-compact-settlement.md`](pq-compact-settlement.md)). Disputes are settled through path A's verifiers.
5. No AnyTrust.
6. Test chain: force-inclusion delay 12 hours instead of 96; liquidity for the front vault from our relayer at
   first; interactive defence later.
7. ArbOS 61 (Stylus contracts up to 96 KB compressed) in the same release.

## 2. Why hybrid, and what it does not cover

A deposit adds both parts of a note at once. A withdrawal in mode BOTH needs a valid unspent part in each tree.
Whoever forges one part still needs a genuine unspent other part, which only their own deposits give them, so
they cannot take out more than they put in. Theft needs both systems broken.

| Event | Funds |
|---|---|
| BN254 broken (classical attack or quantum computer) | Safe in mode BOTH or PQ |
| Bug in our STARK circuit or verifier | Safe in mode BOTH or CLASSIC |
| Both broken | At risk |

Not covered: a bug in the pool contract itself (audit), a quantum attacker (only the STARK part protects; target
at least 120 proven bits for a mainnet, 121 bits measured at 77 KB, `pq-design.md` §3), governance (the
multisig can weaken the mode; the timelock lets everyone leave first). If one verifier starts refusing honest
proofs, withdrawals in mode BOTH stop until a mode change takes effect: funds are safe, but they wait.

## 3. Parts

### 3.1 Notes and keys

- One note has a classic part and a post-quantum part:
  - classic: `spendKey`, `viewKey` in the BN254 field, commitment as in V8.1;
  - post-quantum: two Poseidon2 digests, as in `pq/`.
- One master key, 32 random bytes, gives both parts of note `i`:
  - the classic part with V8's method;
  - the post-quantum part with `pq/latheon-pq/src/keys.rs`.
  - Each is seeded by `keccak256(domain || seed)` with its own domain.
- A master key is never derived from a wallet signature (`THREAT-MODEL.md` §9.1).
- The two parts are not linked inside any proof. A depositor who puts in parts that do not match can only lose
  their own deposit (§2).

### 3.2 Pool (Stylus)

- Two trees of depth 20:
  - Poseidon over BN254, the circomlib constants of `PoseidonT3.sol`; inserting is to be measured, calling
    the Solidity library or computing in Rust;
  - Poseidon2, as in `pq/pool`.
- Two nullifier sets. 100 kept roots per tree.
- `deposit(classicCommitment, pqCommitment)` puts both parts at the same leaf index.
- `withdraw` takes the classic proof, the PQ proof, both roots, both nullifiers and one `ExtData`.
  - The pool computes both bindings (the V8.1 `extDataHash` in the BN254 field and the PQ limbs) from the same
    `ExtData`, so both proofs name the same recipient, relayer, fee, payment reference and chain.
  - Which proofs are required depends on the pool's mode: BOTH, PQ, CLASSIC.
- Kept from V8.1:
  - `ctx` fixed at construction;
  - payout with bounded gas;
  - the guardian can pause deposits only;
  - withdrawals are never paused.
- Size: one hybrid withdrawal is the PQ proof (57-60 KB, measured) plus about 0.5 KB. It fits one transaction
  of 95,000 bytes.

### 3.3 Registry and modes

- The registry holds the verifiers and each pool's mode.
- Every change is scheduled through a timelock:
  - test chain: the current guardian, 24 hours;
  - mainnet: a multisig with signers on separate devices and with separate people, 7 to 14 days.
- Events are watched and announced.
- The registry cannot touch funds, nullifiers or trees.
- Mode BOTH at launch.
- One way only between the single modes. A withdrawal in mode PQ spends only the post-quantum nullifier, in mode
  CLASSIC only the classic one, and nothing on chain links the two parts of a note. So once a registry has been
  in mode PQ it never enters mode CLASSIC, and the other way round; mode BOTH stays allowed from either. Found
  by the local Nitro run of 28 December 2026: without this rule a note withdrawn in mode PQ was paid again in
  mode CLASSIC.

### 3.4 Deposit router

- An amount becomes notes of 100, 50, 10 and 1, with both parts each, in one transaction.
- The amount must equal the sum of the notes exactly, and the router keeps no balance.
- Same rules and tests as the V8 router. A deposit carries no proof, so its size is small.

### 3.5 Withdrawals

**Path A.**
- One note per transaction, from a wallet or through the relayer, as today.
- `withdrawMany` with several hybrid notes does not fit one transaction and is dropped.

**Path C.**
- The relayer verifies both proofs off chain.
- `claimBatch` publishes 64-byte claims and, with `fronted`, pays at once from the front vault.
- Watchers fetch the proofs by nullifier key.
- A dispute is answered with both proofs, verified like path A.
- After the window, finalization refills the vault.
- Details and the attack table: `pq-compact-settlement.md`.

### 3.6 Payments by QR, V3

A newer draft for this step, not yet approved: [`pq-payments-v3-design.md`](pq-payments-v3-design.md)
(30 December 2026).

V2's rules stay:
- exact price, so the buyer can pay neither more nor less;
- change paid as new notes;
- the payment reference binds every proof to shop, price, order, change and the one-time payer key.

**Fast (path C).**
- One transaction.
- The relayer fronts the price to the shop and deposits the change, from the vault.
- The buyer's notes become claims.

**Fallback (path A).**
- Every note goes in its own transaction into the order's escrow, bound to the order.
- The last transaction pays the shop and deposits the change.
- If the order is not complete by a deadline, the escrow goes back to the buyer as new notes, to commitments
  fixed in the order.
- The buyer still taps once, because the sending function sends the transactions.

**Proofs for the accountant.**
- "I paid": one-time payer key, a Winternitz one-time signature on Keccak *and* an ECDSA signature. Both are
  checked, so the proof stands if either scheme stands.
- "I received": the shop's key for this order, the same pair.
- A hash-based one-time signature fits because these keys are used once by design.

### 3.7 Disclosure and receipts

- Both parts, as two proofs: V8.1 `disclose_link` and the PQ receipt statement.
- The auditor's check follows the pool's mode.

### 3.8 Watcher

So that at least one honest watcher is always there:

1. our validator's server runs one;
2. every front-vault provider checks what it fronts, since its own money is at stake;
3. a standalone watcher in the SDK for anyone, open source;
4. a successful challenge is paid from the cheater's bond, so outsiders have a reason to watch;
5. the window is longer than the force-inclusion delay, so the sequencer cannot keep a challenge out.

### 3.9 Chain

- **Node and ArbOS.** Nitro at least 3.11.3, then ArbOS 51 → 61. An ArbOS upgrade cannot be undone. Before the
  test chain, a local chain is upgraded the same way, and everything that runs today is tested on it:
  - V8 pools, router and relayer;
  - QR payments V1 and V2;
  - bridge and faucet.

  Part 1 (local chain) passed on 1 January 2027: `rehearsal/arbos61` in l2-eval-ci. It showed that V9 must be deployed after the upgrade: Stylus programs
  activated at ArbOS 51 stop answering until they are activated again.
  Part 2 (a throw-away chain on Arbitrum Sepolia, with validator, batches and a withdrawal to the parent chain) passed the same day. The test chain itself was upgraded the same evening: ArbOS 61 since block 28036. V9 was rehearsed (`rehearsal/v9` in l2-eval-ci) and installed on 2 January 2027, with a tenth pool of 50,000 LTH.
- **Force-inclusion delay.** 12 hours: `SequencerInbox` `maxTimeVariation`, an owner transaction on Arbitrum
  Sepolia. Done on 1 January 2027.

### 3.10 Moving from V8

- V8 and V8.1 pools stay open for withdrawals; their deposits close when V9 opens (as V7 on 25 November).
- The wallet moves notes in one transaction (`contracts/LatheonMoveV9.sol`, 1 January 2027): up to 16 notes of V8 or V8.1 in, new notes out, both halves of them bound into the old
  proofs. The coins never reach an address of the owner. The sizes of the notes on both sides are visible. Older notes (V7 and before) are withdrawn in the old demo.
- Payments V2 keep working until V3 is live, then the pages switch.

## 4. The way back, summed up

| What fails | What we do | What users notice |
|---|---|---|
| STARK verifier or circuit | Mode CLASSIC after the timelock | Withdrawals wait for the timelock; funds safe in mode BOTH |
| Groth16 / BN254 | Mode PQ after the timelock | Same |
| Path C (watcher, vault, claim logic) | Stop fronting; path A for everything | Slower and dearer, nothing lost |
| V9 as a whole before launch | Do not open deposits; V8 keeps running | Nothing |
| ArbOS 61 | Cannot be undone, hence the full rehearsal on a local chain | Nothing if the rehearsal passes |

The way back between the two proof systems works once and in one direction: after mode PQ the pool can return
to BOTH but never use CLASSIC alone, and after CLASSIC never PQ alone (§3.3).

## 5. Order of work (estimates, one person with AI assistants)

| # | Work | Estimate | Depends on |
|---|---|---|---|
| 0 | STARK timing on phones (28 December: 0.40-5.91 s a note; 4 notes at once 0.78 s on the S25 FE, 4.61 s on the Infinix) | done | — |
| 1 | Hybrid pool and registry with modes (Stylus), BN254 tree, tests | 2-3 weeks | — |
| 2 | Deposit router | 1 week | 1 |
| 3 | Path C: claims, front vault, disputes through path A, finalization; watcher | 3-4 weeks | 1 |
| 4 | Payments V3: escrow (path A), fast path (C), one-time signatures | 2-3 weeks | 1, 3 |
| 5 | SDK, wallet, demo, payment pages, relayer | 3 weeks | 1-4 |
| 6 | Local rehearsal: ArbOS 51 → 61 with everything that runs today, then the whole V9 | 1 week | 1-5 |
| 7 | Test chain: Nitro, ArbOS 61, 12-hour delay, deployment, move from V8 | days | 6 |
| 8 | Internal review, property tests, freeze for the external audit | 2 weeks | 7 |

About 14-19 weeks in sequence; with steps 2, 3 and 4 partly in parallel, the test chain could get V9 in about
three months. That moves code for the audit from April to around May 2027. Estimates, to be refined after
steps 0 and 1.

## 6. Open points

- Phones. STARK withdrawal proof, one note at a time, measured on 28 December 2026 with the phone benchmark page
  (wasm SIMD on all; median of 5): Samsung (Android, 10 cores, in the Claude app) 0.77 s; iPhone 15 (Safari)
  0.81 s; Redmi 15C (8 cores) 2.89 s; Infinix (8 cores, 4 GB) 3.55 s. Proofs 57-60 KB. With Groth16 (about
  1 s on the Galaxy S25 FE, about 3 s on the Infinix, 6 December), a 4-note payment proved one note after
  another takes about 7 s on the Samsung and about 26 s on the Infinix: too slow at a till on budget phones.
  Proving the notes at once, one Web Worker each (page version 3), measured: Samsung S25 FE 4 notes in 0.78 s
  (one note 0.77 s), and with power saving off 0.70 s (one note 0.47 s): power saving costs about 40%; Infinix 4.61 s (one note 3.52 s; one after another about 14 s); laptop (12 cores) 0.95 s.
  So the wallet proves the notes of a payment in parallel. With Groth16 also in parallel, a 4-note hybrid
  payment on the Infinix is estimated at about 8-10 s of proving instead of about 26 s; to be measured once
  the hybrid prover exists. Redmi 10C (4 GB): one note 2.80 s, 4 at once 2.91 s. OnePlus 8T (Chrome 144): one note 5.91 s, 4 at once
  6.71 s, slower than its chip suggests (power saving or heat not ruled out). Redmi 15C not yet measured in parallel.
  iPhone 15 (Safari, power saving off): one note 0.40 s, 4 at once 0.78 s; so the earlier 0.81 s was most
  likely with power saving on, which on iPhone costs about half. iPhone 11 (Safari, iOS 18.6): one note 0.71 s,
  4 at once 2.40 s; parallel proving gains little on this phone, so the wallet must show progress per note.
- Cost of a hybrid withdrawal on path A on the test chain itself (estimate: about 100 times V8's data, so about
  0.6-0.8 LTH at 0.1 gwei); to be measured on the local chain with the test chain's pricing.
- BN254 tree in Stylus: call `PoseidonT3.sol` or port it; measure both.
- Winternitz parameters and size of the payer and shop proofs in a QR code.
- External review of the hybrid argument (§2) and of path C before any value.
