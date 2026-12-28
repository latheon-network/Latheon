# Path C for hybrid notes: specification of claims, front vault, disputes and finalization (draft)

Status: specification for V9 step 3 (`pq-release-design.md` §5), written 28 December 2026 with the code in
`pq/pool/src/hybrid_fast.rs`.
Mechanism and reasoning: [`pq-compact-settlement.md`](pq-compact-settlement.md). This file fixes what that
design left open for **hybrid** notes (two parts, two nullifiers, modes), and the exact storage and calls.
Nothing here is deployed, measured, reviewed or audited.

## 1. What changes against `pq-compact-settlement.md`

| There | Here | Why |
|---|---|---|
| One post-quantum nullifier key per claim | Two keys, one per part; the part the mode drops is zero | Hybrid notes (§3.2 of the release design) |
| 1-byte index into a 100-root history | 4-byte deposit index; the pool keeps a hash of both roots for every index | The hybrid pool keeps every root forever, and a defence 18 hours later must find the claimed root |
| Relayer registry, not specified | Relayers register in the pool themselves, with a stake; no admin | Permissionless from the start; at first only our relayer will register |
| Two kinds of challenge (open) | One kind for now; the challenge bond goes to the defender | The open problem of §3.5.4 stays open; see §8 |
| Interactive defence (b) | Not in this step | Decision of 28 December 2026 |

## 2. Claim: 78 bytes

| Offset | Bytes | Field |
|---|---|---|
| 0 | 16 | Post-quantum nullifier key: first 16 bytes of `keccak256(nine big-endian u32)`; zero in mode CLASSIC |
| 16 | 16 | Classic nullifier key: first 16 bytes of `keccak256(uint256 nullifierHash)`; zero in mode PQ |
| 32 | 4 | Deposit index whose roots the proofs use (big-endian) |
| 36 | 20 | Recipient |
| 56 | 4 | Fee in millionths of the denomination (at most 1,000,000) |
| 60 | 2 | Relayer index in this pool |
| 62 | 16 | Payment reference |

The proofs are made for the `ext` the pool rebuilds from these fields:
`(recipient, relayer address, denomination × fee / 1,000,000, paymentRef = the 16 bytes followed by 16 zero
bytes, this chain)`. The wallet must use exactly this fee in wei and this reference, so that the same proofs also
work on path A, and the SDK refuses a fee that is not a whole number of millionths.

## 3. One set of nullifier keys for both paths

From this step the hybrid pool records spent notes by their 16-byte keys, for path A as well:

- key slot = `keccak256(tag || key)`, tag 7 post-quantum, tag 8 classic;
- value 0: free; value `b` (1 ≤ b < 2^64 − 1): pending in batch `b`; value `2^64 − 1`: spent.

Path A refuses a key that is pending or spent and marks its keys spent. `claimBatch` refuses a key that is not
free. So a note is paid at most once across both paths. The views `isSpent` and `isClassicSpent` keep their
signatures and read the key set. Moving from full nullifiers to keys is safe for the reason given in
`pq-compact-settlement.md` §3.1: a collision needs a 2^128 search.

## 4. Roots by deposit index

Every deposit stores `keccak256(classicRoot || postQuantumRoot as 36 bytes)` under `keccak256(9 || index)`, for
the roots after that deposit. One more new storage slot per deposit (estimate about 25-30 k L2 gas; to be
measured). A defence gives both roots and the pool checks them against the hash at the claimed index.

## 5. Relayers, stake and vault

Per relayer and per pool:

| Item | Meaning |
|---|---|
| index | 1, 2, ... in order of `registerRelayer(string url)`; the url is where it publishes each batch's proofs (event only) |
| stake | coin that backs its claims: each pending claim locks `B` |
| vault | front liquidity: each fronted claim spends `denomination − fee` at once and gets `denomination` back at finalization |

`stake()` and `fund()` add coin; `unstake(amount)` and `unfund(amount)` take back what is not locked. A relayer
can have at most `stake / B` claims pending: that is the cap on pending value.

## 6. Calls

**`claimBatch(bytes claims, bool fronted)`**, by a registered relayer, 1 to 32 claims:
- each claim: keys free and different from the batch's other keys; the keys the current mode needs are
  non-zero and the others zero; deposit index below `nextIndex`; fee at most 1,000,000; relayer index is the
  caller's;
- locks `n × B` of stake; with `fronted`, takes `n × denomination − fees` from the vault and pays every
  recipient `denomination − fee` in this call (limited gas, as path A);
- marks the keys pending in batch `b`; stores the batch record: hash of `claims`, relayer, time, mode,
  `fronted`, count, open challenges;
- event `ClaimBatch(b, relayer, fronted, claims)`.

**`challenge(b, claims, k)`**, by anyone, with exactly `C` attached, before `time + W`: claim `k` must be valid
in the record and not challenged before. Records challenger and time; open challenges + 1.

**`defend(b, k, classicRoot, classicNullifier, root, nullifier, classicProof, claims, proof)`**, by anyone,
before `challenge time + D`: both roots match the hash at the claim's index (whatever the mode); the nullifiers'
keys match the claim's keys; the proofs needed by the **batch's** mode verify, for the `ext` of §2, with the
registry's current verifiers and the same public signals as path A. The batch's mode is enough: the registry
never moves from one single mode to the other (§3.3 of the release design), so the current mode is the batch's
or BOTH, and both still trust the batch's parts. Then `C` goes to the caller; open challenges − 1.

**`expire(b, claims, k)`**, by anyone, after `challenge time + D` without a defence: claim `k` is cancelled; its
keys go back to free; the relayer's `B` for it goes to the challenger with `C` returned; open challenges − 1.
A fronted payout already made stays paid: the relayer has lost that amount (§3.5.3 there).

**`finalize(b, claims)`**, by anyone, after `time + W` with no open challenge: for every claim not cancelled,
keys spent; with `fronted`, the vault gets `denomination` per claim; without, the recipient gets `denomination −
fee` and the relayer `fee` now. Unlocks the remaining stake. A batch is finalized once.

Path A (`withdraw`) is unchanged apart from §3.

## 7. Parameters

Written by the deployment transaction in slots 96-99 (W, D, C, B), never changed (a new pool for new values);
with W = 0 the fast path is off. Counters: relayers slot 100, batches slot 101.

| Parameter | Test chain proposal | Reason |
|---|---|---|
| `W` (challenge window) | 18 hours | longer than the 12-hour force-inclusion delay decided on 28 December |
| `D` (defence window) | 18 hours | same bound: a defence must not be censorable |
| `C` (challenge bond) | 1 LTH | about the cost of a defence on the test chain (estimate: 2.5 M L2 gas and 60 KB of proof data; to be measured) |
| `B` (stake per pending claim) | 2 LTH | at least `C` plus the cost of a challenge, so that a watcher is paid for catching a false claim |

## 8. Open, and not in this step

- Who pays for a challenge over a **missing** proof (`pq-compact-settlement.md` §3.5.4). With one kind of
  challenge and `C` to the defender, a relayer that withholds proofs earns `C` from watchers. Acceptable while
  our relayer is the only one; to be settled before other relayers or real value.
- Watcher and the relayer's publication of proofs: next part of step 3 (SDK and server).
- Interactive defence (b): later.
- Gas and data per claim and per finalization: to be measured on local Nitro (estimate 60-100 k L2 gas per
  claim, about 78 bytes of data).
- Payments V3 build on this (step 4).
