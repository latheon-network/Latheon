# Payments V3 on hybrid notes: design draft for V9 step 4

Status: approved by Vladimir on 30 December 2026 (§11). The contract, the pool's operator right and the encodings in the
SDK are written, tested natively and run on a local Nitro chain with real proofs (§12). Not deployed, not reviewed. It replaces §3.6 of [`pq-release-design.md`](pq-release-design.md) where the two differ.

## 1. What today's payments taught us

| Seen on the test chain, December 2026 | Rule for V3 |
|---|---|
| One order was paid twice, through two payment contracts that do not know each other | An order can be paid once, whatever contract is used |
| The shop is paid at a visible one-time address; the money becomes private only when the day is closed, over hours | The shop receives private notes in the payment itself |
| Refunds came later, through a second one-time address | A refund is the same operation in the other direction |
| "Paid" 0.9 s after the button, because the proof is made while the buyer reads the price | Proofs do not depend on anything known only at the last moment |
| Price and change are written in the event | The contract does not need to know the price |

## 2. The idea

**Notes in, notes out.** A payment spends the buyer's notes and creates new notes of the same total. Some of the
new notes belong to the shop, the rest is the buyer's change. The contract checks that the total is equal and that
the outputs are exactly those the buyer's proofs are bound to. It is not told which outputs are the shop's.

**The order is a list of commitments.** The shop makes the notes for the price itself (greedy split over the
pools) and keeps their keys. The order body is `{price, shop outputs, order key, chain, time}`, signed by the
shop. The QR code carries only a link, the price and the 32-byte hash of the body, less than today.
The body lies at the relayer (and at a mirror), found by its hash; the buyer's wallet loads it, checks the hash,
the signature and that the outputs add up to the price.

**Paid once, by the pools themselves.** A hybrid pool refuses a commitment it already holds, in either part. The
shop's outputs are fixed in the order, so a second payment of the same order reverts, in this contract or in any
later one. The contract also remembers the hash of every output it has handled, so the rule holds for outputs that
are still waiting (§5). One gap stays: if a second payment goes through *another* contract and leaves the shop's
outputs for later there, that contract cannot know; the relayer, which sees all outputs, must refuse it.

## 3. One payment, step by step

1. Shop page: price → outputs, order body, signature; body to the relayer; QR code.
2. Buyer's wallet: loads the body; chooses notes; makes change outputs; puts all outputs in random order.
   `outputsHash = keccak256(list of (pool, classic commitment, pq commitment))`,
   `paymentRef = first 16 bytes of keccak256(tag, chain, payment contract, outputsHash, payer key hash)`.
3. It makes both proofs for every note in parallel, for recipient = payment contract, this `paymentRef`, the
   relayer and fee 0. All of this is known before the button.
4. Button: notes, proofs and outputs go to the relayer.
5. Relayer: verifies every proof itself, publishes them (path C), and sends one transaction to the payment
   contract:
   - `claimBatch(fronted)` in every pool used: the pools pay the notes' value to the contract from the relayer's
     vault;
   - the contract checks every claim (recipient is itself, the reference is the one computed from the outputs,
     fee 0) and that value in = value out;
   - it deposits every output directly into its pool.
6. The shop page sees its commitments in the pools' events: paid. This needs no contract view and no address.

If one step fails, the whole transaction reverts and nobody has paid.

## 4. What has to be built

| Part | Work |
|---|---|
| Pool | `setOperator(contract, bool)`: a registered relayer lets the payment contract call `claimBatch` in its name. Today the caller must be the relayer itself. The pool is 23,385 of 24,576 bytes compressed, so this may need ArbOS 61, or space saved elsewhere |
| Payment contract | Checks and calls of §3; only a relayer that named it as operator can use it, with that relayer's vault. Holds no money between transactions, except §5 |
| Order body and signatures | Order key and payer key: pairs of a hash-based and an ECDSA key, both checked (§13) |
| Relayer | Order mailbox by hash, verification of proofs, publication (the open rest of step 3), sending |
| Wallet and shop pages | Step 5; not changed in this step |

**Test plan.** Native tests of every refusal; then a local Nitro chain with real proofs: payment with 1, 4 and
16 notes, the same order twice at the same moment, a false claim that is challenged after the shop was paid, a
refund, modes BOTH, PQ and CLASSIC. Gas from these runs only.

## 5. Too many notes for one transaction

Measured on local Nitro: 27 hybrid deposits fit one transaction, the router's limit is 24. With today's nine
sizes a price up to 9,999 takes at most 20 notes and its change up to 20 more, so price and change do not
always fit together.

The first transaction makes all claims and as many outputs as fit. The value of the rest stays in the contract,
and **anyone** can finish it with `complete(outputs)`; it can go nowhere else. Until then only the hash of each
waiting output is public. If the commitments were, someone could put one of them into the pool first, together with
a second part of their own: the pool would then refuse the real output for good. That costs the attacker as much
as the victim loses, but it must not be possible. The relayer sends it at once. The shop counts an order as paid only when all its outputs are in.
Measured on local Nitro: 30 outputs fit the 32 M limit of one
transaction (31.33 M), 31 do not. The sender should stay at 24, since the first note of an empty pool costs more.

## 6. Refund

A refund is a payment whose order comes from the buyer: the wallet makes the outputs, signs the request with the
payer key of the original payment, and the shop pays it from its notes. Nobody's address appears, and nothing on
chain says that it is a refund. The limit (never more than was paid) is kept by the shop's page and shown in the
report with the signed request. A limit in the contract would have to link the refund to the sale in public.

## 7. Closing the day

The money is already private, so closing moves nothing and there is no window of hours. It only makes the sales
report. Per order it holds the body with its signature and the transaction. The accountant's page checks that the
listed commitments are in the listed pools and add up to the price. A commitment gives no power to spend and does
not show when the note is spent.

"I paid": the body, the transaction and a signature with the payer key for the checker's code.

Built on 1 January 2027 (`pq/sdk/src/report.js`, `pq/pay`): the body can carry a receipt with the goods, signed with it; the report holds every
order with its receipt, and refunds with the payer's signed request.

## 8. Who sees what

| | Today (V2, V3 contracts) | This design |
|---|---|---|
| Everyone | price, change, the shop's one-time address, sizes of notes in | sizes and number of notes in and out, time |
| Relayer | the payment, the buyer's IP address; at closing the shop's orders together | the same, and the price; the shop's orders if they come from one IP address |
| Shop | that it was paid, which transaction, so also the notes' sizes | the same |

Honest limits:
- The price can often be guessed: from few outputs only a few splits are possible, and an exact payment without
  change shows the price as the sum. The contract does not publish it, which is not the same as hiding it.
- The notes of one payment are created together. When the shop later spends several of them at once, they can be
  connected by time and amount, as with any pool this small.
- The relayer learns the most. Tor or a VPN hides the IP address; several relayers would split the knowledge.

## 9. When the fast path is not available

The fast path needs the relayer's vault to hold the whole value for the challenge window (18 hours), plus 2 LTH
of stake per note. A day with 22,612 LTH of sales needs at least that much in the vault, and more because change
is fronted too, spread over the right pools.

Without it, path A: one transaction of about 60 KB per note into an escrow that releases to the same outputs, or
back to the buyer's return outputs after a deadline. Estimated cost 0.6-0.8 LTH per note on the test chain.

Proposal: build the fast path first and refuse a payment the vault cannot cover, before anything is sent. The
escrow follows as a second part of this step. Until then a buyer always has the ordinary withdrawal.

## 10. Attacks to test

| Attack | Answer |
|---|---|
| Relayer changes an output | `paymentRef` in every proof no longer fits; the contract refuses, and a claim made elsewhere loses the challenge |
| Relayer claims a note and pays nobody | Only possible with a claim outside the payment contract; its proof does not exist, so it can be challenged, as in path C |
| Buyer sends false proofs | The relayer checks first; if it does not, it loses its own money, the shop keeps the notes |
| Someone deposits one of the shop's commitments first, to block an order | They must have seen the order and they give the shop that money; the shop makes a new order |
| Second payment of one order | The pool refuses the duplicate commitment |
| Relayer gives a wrong order body | Hash in the QR code |
| Shop gives a body that does not add up | The wallet adds it up before proving |
| Quantum computer forges ECDSA | Winternitz signature is checked too; the notes need the STARK in mode BOTH or PQ |

## 11. Decisions (30 December 2026: yes to all three)

1. **Price not published by the contract** (§2). Proposed: yes.
2. **Order of building** (§9): fast path first, escrow after it. Proposed: yes.
3. **Refund limit** kept by the shop's page and the report, not by the contract (§6). Proposed: yes.

Estimate for this step: 2-3 weeks as before, of which the escrow is the last part.

## 12. Built so far

- `pq/pool/src/hybrid_fast.rs`: `setOperator(address,bool)`, `isOperator(uint256,address)`. The hybrid pool is now
  23,730 bytes compressed, still under ArbOS 51's 24,576.
- `pq/pool/src/hybrid_pay.rs`: the payment contract, 8,176 bytes compressed: `pay`, `complete`, `reference`,
  `outputState`. Up to 32 notes in and 64 out; how many outputs go in at once is the caller's choice.
- `pq/sdk/src/pay.js`: orders, outputs, reference, calldata, checked against a payment the contract accepted.
- Tests: 8 new native ones (order paid once, also through a second contract; every refusal leaves nothing behind;
  completion by anyone; a payment challenged and defended with the buyer's real STARK proof; a false one paid by the
  relayer).
- `pq/sdk/src/onetime.js`: the signatures of §13, for orders, proofs of payment and refund requests.
- `pq/sdk/test/e2e-hybrid-pay.mjs`: run on a local Nitro chain with real proofs, all 21 checks passed; gas in
  `pq/pool/README.md`. About 1.1 M L2 gas per output and 1.8 M for the smallest payment.

- `pq/relayer/pay.mjs` (31 December 2026): the relayer's side: order mailbox, full check before sending, proofs kept and published,
  second transactions, defence, settlement. 40 checks against a stand-in chain; its first Nitro run
  (`pq/sdk/test/e2e-pay-relayer.mjs`) found a wrong unit in the note sizes; the corrected code passed all 13 checks there.

Not built: running it on our server, an independent mirror for the proofs, the escrow (§15, postponed), and the wallet's button for
joining notes (§14: the plan is in the SDK).

## 13. Signatures of the shop and the payer

An earlier draft said "one-time Winternitz key". That was wrong for the payer: the same key signs a proof for the
accountant, perhaps for a second checker, and a refund request, and a Winternitz key that signs twice can be forged.
So the key is a small tree of 16 Winternitz keys (Keccak-256, w = 16) under one root, plus an ECDSA key. The
32-byte hash of both is the order's key or the payment's `payerKey`. A signature is valid only if both parts are.

- Size: 2,370 bytes and the 32-byte root. That does not fit a QR code at a till, so signed orders, proofs and refund requests lie in the
  relayer's mailbox, and the QR code carries their hash.
- The number of the next unused leaf is kept in the wallet and written down before the signature leaves it. If the
  counter is lost and a leaf is used twice, that key falls back to ECDSA alone. The money never depends on these keys.
- The construction is our own composition of known parts and needs an outside review; SLH-DSA (stateless, about 8 KB)
  is the standard alternative.

## 14. Joining small notes

A shop collects many small notes in a day, and the relayer takes at most 16 notes in one payment, so a large payment or
refund could need more notes than fit. The cure is a payment to oneself: small notes in, a few large ones out. The
contract and the relayer need no change.

`planJoins` in `pq/sdk/src/join.js` decides which notes go together. Each payment takes up to 16 notes that
make exactly one or several larger notes; a round's payments share no note, and a next round can use the new ones. When a
round is empty, the money is in the fewest notes possible. In its test, 50 sales of 1 to 300 coins gave 316 notes, and 2
rounds with 23 payments left 8. The proofs take most of the time: about 1.2 s a note on the machine of the
Nitro run, so such a day is several minutes of work, best done when the shop is closed.

What it shows: a payment with many notes in and one or two out is probably a joining, and its notes belong to one
owner. Which deposits they were stays hidden. Joining only when it is needed, and not right after the sales, tells the
least.

Tested without a chain (`pq/sdk/test/join.mjs`, 9 checks) and with the relayer on the stand-in chain, and run on a local Nitro chain with
real proofs on 1 January 2027 (section 5 of `pq/sdk/test/e2e-pay-relayer.mjs`, all 16 checks of the script passed): 14 notes
became one of 50 in one transaction, 16.0 s of proofs, 0.4 s at the relayer, 3.34 M L2 gas; the new note was spent at once
(`pq/pool/results/e2e-pay-relayer-join-2027-01-01.jsonl`).

## 15. The escrow (path A): design draft, 1 January 2027, postponed, nothing built

**Decision of 1 January 2027: a separate function, later.** For an ordinary payment the escrow is no better than the fast path: it is slower,
dearer and needs one transaction a note. It only replaces a vault that is too small. Until it exists, the
relayer refuses a payment its vault cannot cover before anything is sent, and the buyer keeps the notes. The questions
on deadline, gas and wallet texts at the end are decided when it is built.

**When.** The fast path cannot be used: the vault does not cover the payment, the stake is used up, or the fast path is off. Each note
then goes through the ordinary withdrawal with its proofs on chain (about 60 KB), one note per transaction. A payment of
several notes is no longer one transaction, so the money waits in the payment contract until all notes are in.

**Three rules.**
1. All notes in before the deadline: `release` puts the payment's outputs into the pools. Nothing else can be done with the money.
2. Deadline passed without a release: every note that came in goes back as a new note of the same size, to
   an output the buyer's wallet fixed beforehand. Never both: before the deadline only a release is possible, after it only a return.
3. Anyone can send each of these calls. The relayer does it, and if it disappears, another one or the buyer can.

**In the same contract as the fast payment.** The set of used outputs is then shared, so an order paid on one path cannot be
released on the other. The contract has room (8 KB of 24).

**The same proofs for both paths.** `pay` takes `payerKey` as 32 bytes it does not look into. The wallet
passes `keccak256(payer key hash, returnsHash, deadline)` there. The reference, and so the proofs, then fit the fast path and the
escrow alike, and a payment the vault cannot cover continues on the escrow without new proofs or a second tap. `returnsHash` is the
hash of the list of (pool, hash of the return output), one entry per note.

**Calls.**

| Call | What it does |
|---|---|
| `put(terms, returns, i, proofs)` | Withdraws one note into slot `i`. The contract builds the withdrawal itself: recipient is itself, fee 0, the reference computed from the terms. Refused: slot filled, another pool than slot `i`'s, deadline passed |
| `release(terms, returns, outputs, later)` | Before the deadline, when every slot is filled and value in = value out. Outputs as in `pay`, the rest through `complete` |
| `giveBack(terms, returns, outputs)` | After the deadline without a release: the return outputs of filled slots go into their pools, each once; may be done in parts |
| `escrow(id)` | Filled slots, returned slots, released or not |

`terms` = outputsHash, returnsHash, deadline, payer key hash. One storage word per payment: 32 bits for filled slots, 32 for returned
ones, one for released. It lies under the full 32-byte hash of the terms. The 16-byte reference in the proofs must not be
the key: two sets of terms with the same 16 bytes take about 2^64 tries to find, and with them someone could fill
slots of 1 and release outputs of 10,000.

**Who sees what.** As in a fast payment, plus: the transactions of one payment can be connected, the deadline is public, and so is a
return. Return outputs are shown only when they are used; until then only their hashes are.

**Cost.** Measured on local Nitro: 2.5 M L2 gas a note for the withdrawal, about 1.1 M per output. The proof data is extra;
estimated 0.6-0.8 LTH a note on the test chain, so 10-13 LTH for 16 notes. To be measured.

**Attacks to test.**

| Attack | Answer |
|---|---|
| The relayer puts some notes in and stops | Return after the deadline, by anyone who has the return outputs |
| The same order is paid by somebody else meanwhile | `release` is refused, the notes go back after the deadline |
| A stranger fills a slot with their own note | They give that money away; the buyer's note stays unspent |
| Proofs sent to the pool directly, past the contract | The contract takes coin only while it is running, so the pool refuses |
| Release and return of one payment | One is possible only before the deadline, the other only after it |
| The clock of the chain is moved by the sequencer | The choice between release and return can change, the money cannot go elsewhere |

**Found while reading the code for this draft, and fixed the same day: a relayer could strand a buyer's note on the fast path.** A claim
says nothing about whether it is fronted. A hostile relayer that had the buyer's proofs could call the pool directly with an
unfronted claim, past the payment contract. After the window the pool paid the contract, which refuses coin outside a
payment; the amount was recorded as owed to the contract and nobody could ever collect it. The relayer gained nothing, the
buyer lost the note and the shop was not paid. A native test showed the loss (50 coins) before the change. Nothing of this was
deployed. The pool now refuses a claim for a contract that is not fronted ("A contract must be paid at once"); a direct fronted
claim fails because the contract refuses the coin, so only the way through `pay` is left. Run on local Nitro the same day, all checks passed. The pool is 23,724 bytes
compressed. An ordinary account with delegated code (EIP-7702) counts as a contract here and must be fronted too.

**Questions for when it is built.**
1. Deadline: proposed 1 hour from the payment. Shorter returns the money sooner, but a chain or relayer that stops for a
   while then breaks payments.
2. Who pays the gas: proposed the relayer on the test chain, at most 4 notes a payment on this path and a daily limit. A fee
   from the buyer comes with the production design.
3. Automatic or with a question: proposed that the wallet says "this payment takes longer" and goes on by itself, because the shop
   is waiting. The shop page shows "paid" only after the release.
