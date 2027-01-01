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
| Two kinds of challenge (open) | Two kinds: invalid proof (bond `C`) and missing proof (bond `M`, the cost of posting a defence); a public count per relayer | Decision of 28 December 2026, see §8 |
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
  caller's; a recipient with code only with `fronted` (since 1 January 2027: a contract knows what it is paid for only
  in the call that pays it, and a relayer could otherwise strand a payment's note, `pq-payments-v3-design.md` §15);
- locks `n × B` of stake; with `fronted`, takes `n × denomination − fees` from the vault and pays every
  recipient `denomination − fee` in this call (limited gas, as path A);
- marks the keys pending in batch `b`; stores the batch record: hash of `claims`, relayer, time, mode,
  `fronted`, count, open challenges;
- event `ClaimBatch(b, relayer, fronted, claims)`.

**`challenge(b, claims, k, kind)`**, by anyone, before `time + W`, with exactly the bond of its kind: `C` for
kind 1 (the challenger has the proof and it does not verify), `M` for kind 2 (the challenger found no proof).
Claim `k` must be valid in the record and not challenged before. Records challenger, time and kind; open
challenges + 1. A kind whose bond is 0 is off.

**`defend(b, k, classicRoot, classicNullifier, root, nullifier, classicProof, claims, proof)`**, by anyone,
before `challenge time + D`: both roots match the hash at the claim's index (whatever the mode); the nullifiers'
keys match the claim's keys; the proofs needed by the **batch's** mode verify, for the `ext` of §2, with the
registry's current verifiers and the same public signals as path A. The batch's mode is enough: the registry
never moves from one single mode to the other (§3.3 of the release design), so the current mode is the batch's
or BOTH, and both still trust the batch's parts. Then the challenge's bond (`C` or `M`) goes to the caller;
for kind 2 the relayer's public count of missing proofs goes up by one; open challenges − 1.

**`expire(b, claims, k)`**, by anyone, after `challenge time + D` without a defence: claim `k` is cancelled; its
keys go back to free; the relayer's `B` for it goes to the challenger with its own bond returned; open
challenges − 1.
A fronted payout already made stays paid: the relayer has lost that amount (§3.5.3 there).

**`finalize(b, claims, mask)`**, by anyone, after `time + W`: settles the claims chosen by `mask` (bit `k` is claim
`k`) that have no open challenge and are not settled yet; the others are passed over, and a call that settles
nothing is refused. For each: keys spent and its `B` unlocked; with `fronted`, the vault gets `denomination`;
without, the recipient gets `denomination − fee` and the relayer `fee` now. A claim is settled once (finalized or
cancelled) and the batch is done when all its claims are; `batch(b)` ends with the settled mask. So a dispute delays
only its own claim, and a batch whose payouts need much gas can be finalized in parts.

**Refused payouts.** In `finalize` and `expire` a receiver that refuses its coin (a contract that reverts or needs
more than the payout gas) does not revert the call: the amount is recorded as owed to that address (`owed(address)`,
event `PayoutOwed`), and `collect(address)`, by anyone, pays it to that address later. Without this rule one such
recipient, or a challenger contract, froze the whole batch for good: its notes stayed pending and could not leave by
path A either (found by reading the code on 29 December 2026; never deployed outside local chains). `claimBatch`,
`defend` and path A still revert, since there a refusal stops only the caller's own transaction.

Path A (`withdraw`) is unchanged apart from §3.

## 7. Parameters

`W` and `D` are written by the pool's deployment transaction (slots 96-97) and never change: shortening them
would weaken safety directly. With W = 0 the fast path is off. Counters: relayers slot 100, batches slot 101.

The bonds `C`, `B` and `M` live in the hybrid registry (slots 36-38, kinds 4-6) and change only through its
timelock of 7-14 days, like the modes (decision of 28 December 2026), so they can follow the parent chain's data
price. After every change `M <= C < B` must hold. A batch keeps the `B` it locked and a challenge the bond it was
paid with, so a change never touches claims already running. The risk is the admin's: a large `C` would make
watching expensive, which is why the change is public for at least 7 days before it applies.

| Parameter | Test chain | Why |
|---|---|---|
| `W` (challenge window) | 18 hours (agreed 28 December 2026) | longer than the 12-hour force-inclusion delay decided the same day; the test chain's delay was lowered from 96 to 12 hours on 1 January 2027, as it had to be before a pool with W = 18 hours is deployed |
| `D` (defence window) | 18 hours (agreed the same day) | same bound: a defence must not be censorable |
| `M` (bond, missing proof) | 0.8 LTH | about the cost of posting a defence on the test chain: 2.45 M L2 gas in mode BOTH (measured on local Nitro, PR #24) plus about 60 KB of proof data; the data charge is estimated from the V8 withdrawal on the test chain (62.15 M gas in total for 306 k of execution, about 0.006 LTH), so about 0.6-0.8 LTH; to be checked against a defence on the test chain |
| `C` (bond, invalid proof) | 1 LTH | at least `M`: an honest relayer is paid for posting, and a false accusation costs a little more |
| `B` (stake per pending claim) | 2 LTH | more than `C` plus the cost of a challenge and an expiry (0.11-0.13 M L2 gas each, measured, plus the batch's claims as data, up to 32 × 78 bytes), so that catching a false claim pays |

Measured on local Nitro (PR #24, 28 December 2026), L2 gas: `claimBatch` of 32, 52.7 k a claim unfronted and
89.6 k fronted, 81 bytes of calldata a claim; `finalize` of 32, 1.73 M unfronted and 0.54 M fronted; `challenge`
and `expire` 0.11-0.13 M; `defend` 2.45 M in mode BOTH and 2.20 M in mode PQ; the roots by index add 28 k to a
deposit.

## 8. Open, and not in this step

- Missing proofs (`pq-compact-settlement.md` §3.5.4), decided 28 December 2026 to try: two kinds of challenge,
  the wallet publishing its own proof to independent mirrors (off the chain, in the SDK), and a public count per
  relayer of missing-proof challenges that were then defended. Withholding earns the relayer nothing; an honest
  relayer is paid its posting; a watcher who challenges over a proof it could have fetched pays the posting. If
  griefing watchers turns out to pay, the fallback is to split the posting cost between relayer and watcher. This is the part an outside reviewer must look at first.
- `M` follows the parent chain's data price, which moves; a fixed `M` can drift from the real posting cost.
- Publication of proofs (SDK part written 29 December 2026, `pq/sdk/src/fast.js`): an entry per claim holds what
  `defend` needs (both roots, both nullifiers, both proofs); a relayer publishes one file per batch
  (`latheon-fast-proofs/1`) at the URL it registered, and the wallet may publish its own entry to mirrors
  (`POST {base}/claims`, `GET {base}/claims/{keccak256(claim)}.json`). A watcher checks each claim exactly as
  `defend` would, with `eth_call` on the registry's verifiers, and challenges with kind 1 when an entry fails and
  kind 2 when none is found after a grace period (default 10 minutes). Still to do: the relayer and a mirror on
  our server, and running the watcher there.
- Interactive defence (b): later.
- Gas and data per claim and per finalization: to be measured on local Nitro (estimate 60-100 k L2 gas per
  claim, about 78 bytes of data).
- Payments V3 build on this (step 4).
