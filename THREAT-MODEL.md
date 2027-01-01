# Latheon Privacy & Threat Model

## 1. Purpose

This document describes the privacy goals, mechanics, assumptions, and limitations of the current Latheon shielded-pool prototype — what it protects, what remains publicly observable, and which assumptions are required for the privacy guarantee to hold. It intentionally treats privacy as a verifiable technical property, not a marketing claim.

## 2. How the shielded pool works today (🟢 LIVE)

1. **Deposit** — a user locks a fixed amount into the pool (current pool sizes: 10000 / 5000 / 1000 / 500 / 100 / 50 / 10 / 5 / 1 LTH; more sizes mean fewer notes per amount but fewer deposits in each pool to hide among). Fixed denominations exist specifically so that no deposit reveals more than any other by its size. The deposit's commitment is inserted into an **on-chain** incremental Merkle tree in the same transaction, using an on-chain Poseidon hash implementation — no operator or off-chain step is involved.
2. **Prove** — off-chain, the depositor (or anyone they've shared the secret with) generates a zero-knowledge proof (Groth16) asserting "I know a secret corresponding to a deposit in this pool" without stating which deposit.
3. **Verify** — the on-chain `Groth16Verifier` checks the proof against the pool contract's own known-root history. It never receives or sees the underlying secret.
4. **Withdraw** — on a valid proof, funds release to the address the proof was made for. In V5 and later pools (V6, V7, V8 and V8.1, the current generation on the Latheon test chain) the recipient is bound into the proof (a public input up to V7; in V8 through one hash with the relayer, fee, payment reference and destination chain); in the older V3/V4 pools it is not (see §8.1). That address does not need to be, and typically is not, the original depositor's address.
5. **Selective disclosure** — in V4 and later pools (V5, V6, V7) the depositor holds two keys, `spendKey` and `viewKey` (`docs/selective-disclosure-design.md`). They can prove to ONE chosen auditor, with a proof bound to that auditor's one-time nonce, that they control a specific deposit, without giving the auditor any ability to spend it. The auditor learns **which deposit** it is (its commitment is public on-chain anyway), but not the keys, not the depositor's other deposits, and not where the funds went when withdrawn. This is not "invisible to the auditor": it hides keys and history, not the deposit being discussed. Prototype status, no independent review yet. On the older V3 pool disclosure is still manual: sharing the `secret`, which also hands over spending power.

## 3. What is protected

The proof system is designed to prevent an observer from linking a specific withdrawal to the specific deposit that funded it, within the anonymity set of deposits in the pool at that time.

## 4. What is NOT protected (public information)

Depending on deployment and usage, an observer of the public chain can see:

- That a deposit transaction occurred, its block, and its timestamp.
- That a withdrawal transaction occurred, its block, timestamp, and recipient address.
- Gas usage and other standard transaction metadata.
- The size of the current anonymity set (how many unspent deposits exist) — the Merkle tree and its history are public by nature, even though individual leaf-to-withdrawal links are not.
- Pool capacity: V6, V7, V8 and V8.1 pools (depth 20) accept 1,048,576 deposits each; the older V5 pools (depth 8) accept at most 256, after which a deposit reverts with "Tree is full".

- To an auditor who receives a V8 or V8.1 receipt (`disclose_link`, `disclose_link_v2`; demo and SDK since 24 November 2026): the disclosed note's nullifier, so that auditor can see whether the note is withdrawn and, once it is, its withdrawal (recipient, relayer, fee, transaction), including a withdrawal made after the receipt. A plain disclosure (`disclose`, `disclose_v2`) does not reveal this. Like every disclosure, a receipt only verifies with the code of the auditor it was made for, but the nullifier it contains is a fact the auditor keeps and can pass on.

**Privacy of the deposit↔withdrawal link should not be read as full network-level anonymity.** An observer with enough resources correlating transaction timing across a small anonymity set could still form probabilistic guesses. This is a known, disclosed limitation, not a defect being hidden.

## 5. Threat model

We assume an observer capable of:

- Reading all public blockchain state and history.
- Monitoring contract events and mempool activity in real time.
- Correlating timing, gas price, and address reuse across transactions.

We do **not** currently assume protection against:

- Network-level deanonymization (e.g., IP-address correlation of who broadcast a transaction).
- An attacker who compromises the depositor's own device/secret storage.

## 6. Assumptions the current guarantee relies on

- Correct implementation of the Groth16 circuit (`circuits/withdraw_v7.circom`, `disclose_v2.circom` and `disclose_link_v2.circom` for the current V8.1 pools; `withdraw_v6` and `disclose_link` for the V8 pools; `withdraw_v5` for the V7 pools, closed for deposits; `withdraw_v3`/`withdraw_v4` for the frozen V5/V6 pools, which carry the flaw in §8.0) and its trusted setup (development keys from a single operator today, see `docs/dev-ceremony-v8.md` and `docs/dev-ceremony-v5.md`).
- Correct implementation of the on-chain verifier and the on-chain Merkle tree / Poseidon hashing.
- The depositor keeps their secret confidential until they choose to disclose it.
- A sufficiently large and active anonymity set — privacy is weaker in a pool with very few deposits.

## 7. Resolved: on-chain Merkle bookkeeping

**Previous limitation (now closed):** earlier prototype versions relied on an off-chain-maintained Merkle root, published manually by the pool operator. This has been replaced — `LatheonShieldedPoolV3` maintains the tree entirely on-chain, updating it automatically with every deposit using the same Poseidon hash the zero-knowledge circuit relies on. No owner or operator action is required anywhere in the deposit → withdraw flow. See `STATUS.md` for the current deployed contract.

## 8. Remaining limitations

- Selective disclosure (V4 and later, including V7) reveals to the chosen auditor which deposit is being disclosed; see §2.5. The disclosure circuit and contracts are a prototype with no independent review. On V3 pools disclosure remains manual.
- No independent cryptographic review or formal security audit has been performed yet.
- Anonymity set size is currently very small: the pools hold mostly test deposits.
- The Merkle tree capacity is 256 deposits per V5 pool and 1,048,576 per V6/V7 pool (see §4). A V5 pool keeps 30 roots and a V6 or V7 pool 100: a proof made against an older root is refused and has to be made again. The demo does that on its own (a new scan and a new proof, up to three attempts); the note is never spent by a refused proof.

### 8.0 Critical (every pool before V7): the Merkle path selector was not constrained to a bit. Fixed in V7.

In `MerkleTreeChecker` (shared by `withdraw.circom`, `withdraw_v2`, `withdraw_v3`, `withdraw_v4`), each `pathIndices[i]` was fed straight into circomlib's `MultiMux1` as the selector. `MultiMux1` computes `out = (c1 - c0) * s + c0` and does **not** force `s ∈ {0,1}`, and nothing else constrained it (the `s * (1 - s) === 0` check the original Tornado Cash `DualMux` carried was lost in the move to `MultiMux1`).

- **Consequence:** with a non-binary selector the prover can drive a mux output to any field element and satisfy `root === levelHashes[levels]` for a commitment that was never deposited. A pool's current root is `Poseidon(filledSubtrees[L-1], zeros[L-1])`, both public getters, so its two children are readable and a path can be interpolated to them. The result is **withdrawal without a deposit** — the pool can be drained one denomination at a time.
- **Reproduced** with a transaction-level proof of concept on a local EVM (an attacker with zero deposits emptied a pool).
- **Scope:** every pool generation — V5 (`withdraw_v3`) on Ethereum Sepolia, Arbitrum Sepolia, Robinhood Chain Testnet and the Latheon test chain; V6 (`withdraw_v4`) on the Latheon test chain; the deprecated V3/V4 pools.
- **Funds affected so far:** no real funds; all pools are testnet-only.
- **The freeze is in our interface only.** The pre-V7 pool contracts have no pause: they still accept deposits from any other client and remain forgeable. `deployments.json` marks them `frozen` and `forgeable`; anyone integrating must not deposit into them.
- **Fix:** V7 (`circuits/withdraw_v5.circom`, `LatheonShieldedPoolV7Native` on `WithdrawVerifierV5`) adds `pathIndices[i] * (1 - pathIndices[i]) === 0` at every level. Nothing else changes; notes keep their format. After the fix the forgery can no longer be proven (witness generation fails) and an honest withdrawal still verifies (`test/native-v7`). Each pool's verifier is immutable, so V7 ships as fresh pools that supersede V5 and V6; the older pools must be treated as forgeable until retired.
- Details: `docs/dev-ceremony-v5.md`. Found 27 October 2026 by an internal review.

### 8.1 Known issue (V3 / V4 pools): the withdrawal recipient is not bound to the proof. Fixed in V5.

In `LatheonShieldedPoolV3` and `V4`, the `recipient` passed to `withdraw()` is not part of the zero-knowledge statement; the circuit's public inputs are only `(root, nullifierHash)`. A valid proof is therefore valid for any recipient. An observer who sees a pending withdrawal before it is included can resubmit the same proof with their own address and a higher fee and receive the funds; the original withdrawal then fails because the note is already spent.

- **Reproduced** against the V4 contract in a local EVM test.
- **Exposure:** realistic where the mempool is public (Ethereum). On Arbitrum-stack chains we believe there is no public mempool, but the sequencer sees pending transactions and we do not rely on that.
- **Funds affected so far:** none; all V3/V4 pools are testnet-only.
- **Fix:** V5 (`circuits/withdraw_v3.circom`, `LatheonShieldedPoolV5.sol`) binds the recipient into the proof as a public input, derived by the contract from the address actually being paid. The replay is rejected in local tests. V5 pools use a new (development) trusted-setup key pair and were deployed as fresh contracts on all three external testnets (`docs/deployments-v5.md`); those pools are deprecated since 27 October 2026 because of §8.0, and the recipient binding is carried into V6 and V7.
- Details: `docs/withdraw-recipient-binding.md`. Setup caveats: `docs/dev-ceremony-v3.md`.

### 8.2 Open: bridge privacy (L1 to L2)

An L2 faces a leak that the cryptography does not cover: funding an L2 wallet through a standard bridge from an L1 address that is linkable to an identity links that identity to the later shielded deposit. The Latheon test chain's bridge page (`docs/testnet.md`) is such a standard bridge: it links the Arbitrum Sepolia address to the same address on the chain. This is unsolved; the intended direction (funds originating on the chain, a one-way bridge pool later) is recorded in `ROADMAP.md`, and the options and trade-offs are in `docs/bridge-privacy-design.md`.

### 8.3 Distribution router and master key (V5, V6 and V7 routers; testnets, not independently reviewed)

The router (`LatheonDistributionPool`) places ordinary notes in the fixed pools of its generation (today the V8.1 router on the Latheon test chain, nine pools) and can pay several of them out in one transaction. What this does and does not protect:

- **Linkage by design.** All notes of one `withdrawMany` go to one recipient in one transaction, so an observer can see that they belong together. The anonymity of each note inside its pool is unchanged, but the group is visible. For unlinked payouts, withdraw notes separately to different addresses (the demo has a "show separate notes" mode).
- **Amount pattern.** Depositing a round amount in one transaction places a recognisable set of notes. Rounding down to a step and withdrawing in different shapes lowers this; the numbers in `docs/distribution-pool-architecture.md` come from a toy model and are not guarantees.
- **Master key.** One key derives every note of a deposit (indexes 0 to 63). Whoever holds it can withdraw all unspent notes of that deposit, and it cannot be recovered if lost. It is generated in the browser and must be stored by the user.
- **Gas payer.** The wallet that sends a withdrawal pays gas in public; using the depositor's wallet links the two.
- **Trust.** The router holds no funds between calls and has no owner, fee or upgrade path, but it is new code with no independent review. A bug in it would not break the pools (it only calls their public functions), but could lose or strand a user's funds in transit.

### 8.4 The Latheon test chain: operator trust (testnet)

On the Latheon test chain (`docs/testnet.md`) the pools work as everywhere else, but the chain itself is run by us alone: one sequencer orders transactions and could delay or refuse them; one validator, also ours, asserts the chain's state on Arbitrum Sepolia and nobody else can challenge it yet (the rollup's validator whitelist is on, read from the contract on 11 November 2026), so withdrawals from the chain to Arbitrum Sepolia rely on it; a transaction sent through the chain's inbox on Arbitrum Sepolia is picked up while the sequencer reads the parent chain (one withdrawal done this way on 12 November 2026), and can be forced in without the sequencer only after 12 hours (96 until 1 January 2027), which is not tested (`docs/withdraw-without-our-interface.md`); the chain owner, the rollup's upgrade rights and the test LTH token are controlled by one development key. The sequencer also sees transactions before they are ordered (as on virtually every rollup today). The shorter delay has a price: if our server posts no batches for more than 12 hours, messages in them can fall out of the allowed time window, and the last blocks of the chain can change. None of this lets anyone spend a note without its `spendKey` or link a withdrawal to its deposit through the proof, but it does mean availability and the chain's rules depend on us. The pools there are new, so the anonymity set is tiny. Withdrawals can go through the chain's relayer (`docs/testnet.md`), so the user's wallet does not appear in them; the relayer, also run by us, sees the recipient and the client's IP address, can refuse or delay a request (the same proof can then be sent from any wallet; see `docs/withdraw-without-our-interface.md`), and cannot change the recipient, which the proof binds. It does not check addresses against any list: it refuses requests only for technical reasons (invalid proof, unknown pool, limits), and any change to this policy will be published before it takes effect. Without the relayer, the wallet that sends a withdrawal pays its gas in public. The staged plan for control of a production chain (multisig with a timelock, then a security council, then holder votes) is in `ROADMAP.md`.

### 8.5 Robustness limits of the V7 pools and router (internal review, 27 October 2026)

None of these lets anyone take funds; they are recorded so users and integrators know them, and so the next contract version (and an L2) can close them.

- **One note can cancel a batch.** Anyone who sees a pending `withdrawMany` can resubmit one of its notes on its own. The payout still goes to the same recipient (it is bound to the proof), but the whole batch then reverts with "Note already spent" and has to be sent again without that note. Nothing is lost.
- **Root history can be pushed out.** A pool keeps its last 100 roots. Someone who makes 100 deposits into one pool between a user's proof and its submission makes that proof stale ("Unknown root"); the attacker can withdraw their own deposits again and pays only gas. The demo and the load test make a new proof automatically (up to three attempts).
- **Commitments are not range-checked.** `deposit()` accepts a commitment of 0 or one at or above the field size; such a deposit can never be withdrawn and only harms the depositor (and `c` and `c + p` pass the router's duplicate check). The next contract version should require `0 < commitment < p`.
- **One spendKey, one nullifier.** Two notes made with the same `spendKey` (or the same commitment deposited twice) share one nullifier: only one of them can ever be withdrawn. The demo and the SDK make a fresh `spendKey` for every note; this only bites a client that reuses keys.
- **Payout with full gas.** The pool pays the recipient with a plain call that forwards all gas, so a contract recipient can make a withdrawal expensive. Our relayer therefore only pays to addresses without code; a future version should pay with limited gas and without copying return data.

### 8.6 What the RPC endpoint and the relayer see (metadata)

The proof hides the link between a deposit and a withdrawal on chain. It does not hide what a user's software asks the network. Every read and every transaction goes to an RPC endpoint (on the Latheon test chain: ours), and a relayed withdrawal goes to the relayer (also ours). Both see the caller's IP address and the request.

**Fixed in the repository on 11 November 2026 (SDK and demo; found in an internal review, not reported from outside).** Before a withdrawal, and when listing the notes of a master key, the demo and the SDK asked the pool `nullifierHashes(x)` for each note. The endpoint could therefore learn the nullifier hash of a note before it was withdrawn, tie it to an IP address, recognise the later withdrawal by the same value, and see which notes of one master key belong together even when they were later withdrawn to different addresses. Now "spent or not" is decided locally from a scan of all the pool's `Withdrawal` events, which names no note (`fetchSpent` in the SDK, checked against the pool's balance; `spentLookup` in the demo). A test counts such reads during the SDK's whole end-to-end run and requires zero.

**Still visible to the endpoint or relayer, by design or not yet changed:**
- The withdrawal itself: whoever submits it (the user's wallet through the endpoint, or the relayer) sees the IP address, the recipient and the time. The demo and the SDK also send the finished proof to the endpoint a moment earlier (the verifier check and the gas estimate), including when the transaction then goes through the relayer.
- A disclosure report with keys of withdrawn notes: the demo asks the pool's nullifier flag for those notes as a second confirmation (two signals must agree before keys are put in a file). These nullifiers are already public, but the endpoint sees that one visitor asked about them together. The auditor tab asks the same for the notes whose keys it was given.
- The legacy V4 pool and the reference app for the frozen V5 pools (`sdk/demo-app-v5.html`) still ask about single notes.
- Deposits: the depositor's address is public anyway (§4).

**Delayed sending through the relayer (since 11 November 2026).** A relayed withdrawal can carry a window ("send at a random moment within N", 60 seconds to 24 hours; demo and SDK). The relayer checks the request at once and sends the transaction later, so the moment the user was online and the moment of the withdrawal on chain differ. This weakens matching by time while few people use the pools; it does not remove it. The relayer itself still sees when the request arrived and from which IP address (it writes neither to its log nor to disk; the waiting requests, with proofs and recipients, are kept in one file until sent). The proof cannot be changed by the relayer, only sent late or not at all. A held proof is valid for the next 99 deposits into its pool; after that the request fails and the note has to be withdrawn again.

**What a user can do today:** point the SDK or a local copy of the demo at their own node, and use a VPN or Tor for the connection. Private reads from an untrusted endpoint (private information retrieval) are research elsewhere and are not used here.

**Open directions, not decided or scheduled:** (1) routing the app's RPC traffic through an anonymizing network using the Ethereum Foundation's anon-rpc proposal (a standard way for wallets to plug in Tor or Nym); (2) letting the app work from a local node, so that only submitting a transaction needs an IP-hiding route; (3) reducing what the app reveals in the first place (request patterns, timing). These follow feedback from ETHBEAT's privacy reviewers (December 2026) on the network-observer side of this model.

## 9. Future work

### 9.1 The proof system: BN254 and post-quantum security

**BN254 (classical risk).** On 6 December 2026 the Ethereum Foundation said that BN254 should be treated as insecure, against classical attackers too ([post](https://blog.ethereum.org/2026/12/06/bn254-security-warning)). It published no estimate and no attack, and no practical attack is known to us. Every Latheon pool verifies Groth16 proofs over BN254 with an immutable verifier. Whoever could solve discrete logarithms on the curve could forge a withdrawal proof and take a pool's coins. On the test chain these coins have no value.

**Decision of 22 December 2026:** no mainnet on Groth16 over BN254. The next generation uses hash-based proofs (STARK), with no elliptic curve and no Groth16 wrapper; first measurements are in `docs/pq-design.md`. V8 and V8.1 stay on the test chain as they are.

**Quantum risk.** A sufficiently powerful quantum computer breaks every elliptic-curve proof system, BLS12-381 included. Hash-based proofs do not rely on curves. They rely on hash functions, and Poseidon and Poseidon2 have had less cryptanalysis than SHA-256 or Keccak; that stays an open question for a reviewer.

**Rule for new features.** No key exchange or encryption on elliptic curves alone in the protocol. Where it is needed (stealth addresses, encrypted notes or reports), it is combined with ML-KEM. Master keys stay random and are never derived from a wallet signature.

A distinction worth making, as our own reading and not yet confirmed by an outside reviewer (question 6 in `docs/v8-design.md` §11): both risks above are to soundness (a forged proof could take funds from a pool), not obviously to the privacy of withdrawals already made. Nothing encrypted under an elliptic-curve key is published by the pools: commitments and nullifier hashes are Poseidon hashes of keys derived from a random master key, and a Groth16 proof made with a well-formed proving key reveals nothing about its witness whatever the observer's computing power. Protocols that publish encrypted notes on chain face "collect now, decrypt later"; these pools publish no such ciphertext. This would change if a later version added elliptic-curve key exchange (stealth addresses, encrypted notes), and it does not cover what is public anyway (recipients, amounts, timing) or metadata (§8.6).

One protocol-level path is being watched: EIP-8288 (a draft by Vitalik Buterin and Thomas Coratger, June 2026) would let a transaction declare a proof as a dependency while one recursive STARK per block, built by the mempool and block builders, proves all of them, so heavy (including hash-based, quantum-resistant) proofs would not be verified inside the EVM and no new precompile would be needed. It is a draft, depends on frame transactions (EIP-8141), is not scheduled for any fork, and its STARK proof scheme is not yet defined. It would not apply to today's pools: Groth16 proofs and a Poseidon tree over the BN254 field would need new circuits and new pools. What we take from it now is a design constraint, not a plan: keep proof verification behind a verifier interface, and weigh compatibility with STARK-based proving when the circuit is next revised.

- Independent review of the disclosure design, and a decision on merging the V4/V5 disclosure mechanism into a single production track.
- Larger, more active anonymity sets as usage grows.
- Independent cryptographic review and a formal security audit before any mainnet consideration.
- Investigation of alternative proving systems (PLONK/Halo) — see `STATUS.md` VISION section.

## 10. Reporting a privacy or security concern

See [`SECURITY.md`](./SECURITY.md). Do not disclose potential vulnerabilities in public GitHub issues.
