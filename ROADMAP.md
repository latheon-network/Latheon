# Latheon Roadmap

> Working prototype → Public testnet → Developer network → Independent review and public ceremony → Audited mainnet candidate

This roadmap uses the same NOW / NEXT / THEN / VISION framing as the project's investor and grant briefing, so both documents tell one consistent story.

---

## NOW — Working prototype, fully on-chain privacy (🟢 status: live)

- **Latheon test chain** (Arbitrum Orbit on Arbitrum Sepolia, test LTH as gas) with public RPC, explorer, faucet, relayer and bridge page. The current pools are **V8.1** (since 29 December 2026: circuits `withdraw_v7`, `disclose_v2`, `disclose_link_v2`). nine pools from 10000 to 1 LTH behind one router. **V8** (since 24 November 2026: `withdraw_v6`, `disclose_v2`, `disclose_link`) stays for withdrawals; V7 closed for deposits since 25 November. Before them, **V7** (circuit `withdraw_v5`, 20-level trees, relayer fee bound into the proof), live since 27 October 2026 and confirmed with real proofs; V7 fixes a flaw present in every earlier circuit (withdrawal without a deposit, found in an internal review). The older V5 and V6 pools on the chain are frozen for deposits and kept for withdrawals. See [`docs/testnet.md`](./docs/testnet.md).
- **Latheon Pay** (since 27 December 2026): private payment of an exact price by QR code, with change returned as new private notes, on the V8.1 pools, with V8 money still accepted (`pay/`, `STATUS.md` §2c).
- Contracts, circuit, and tooling published as open source.

**History — the first track on Ethereum Sepolia and the external testnets (superseded by V7, kept for the record):**

- LTH token deployed on Ethereum Sepolia.
- Shielded pool deployed, using fixed-denomination deposits.
- **On-chain Merkle commitment tree** — deposits update the tree automatically, in the same transaction, using an on-chain Poseidon hash. No operator or off-chain step involved. *(This item has moved here from NEXT — it is now complete.)*
- Groth16 verifier deployed, checking proofs against the pool's own on-chain root history.
- A complete shielded withdrawal — deposit, on-chain tree update, off-chain proof, on-chain verification, withdrawal to an unlinked address — demonstrated end-to-end on Sepolia.
- **V5 pools** (recipient-bound proofs, pool size as a constructor parameter) deployed on Ethereum Sepolia, Arbitrum Sepolia and Robinhood Chain testnets, with integration tests using real proofs in `test/v5-integration`. See `docs/deployments-v5.md`. **Deprecated on 27 October 2026:** like every pool before V7 they carry the circuit flaw described in `STATUS.md` §7, so deposits into them are frozen in our interface and they are kept only for withdrawals of existing notes. The project focuses on the Latheon test chain; V7 is not planned on these three networks.

Details and exact contract addresses: [`STATUS.md`](./STATUS.md).

---

## NEXT — Public developer testnet (target: 0–3 months)

**Protocol**
- [x] ~~Expanded contract test coverage, invariant and fuzz testing~~ — done. For V8: `test/circuits-v8` and `test/native-v8` (in CI since 26 November 2026). For V7: `test/native-v7` (contracts and real `withdraw_v5` proofs, including the rejected forgery), `test/zk-review` (143 checks), `test/fuzz-v7` (property tests), the demo's browser tests and the relayer's tests in `l2-eval-ci`; earlier generations keep their own suites. Current counts: `STATUS.md` §2c and §4.
- [ ] Independent review pass on the zero-knowledge circuit. External, funding/partner-dependent.

**Developer experience**
- [x] ~~Public faucet~~ — done, live. On the Latheon test chain the faucet is a web page at the explorer (300 test LTH per address once a day since 14 November 2026, up to three claims a day from one IP address, `docs/testnet.md`); the `LatheonFaucet` contract (500 test LTH per address every 24h) belongs to the deprecated Ethereum Sepolia deployment.
- [x] ~~Block explorer integration~~ — done. The website shows live deposit counts per network, read from the pool contracts (`nextIndex()`); explorer links on the site and in the demo.
- [x] ~~Deployment automation and reproducible build instructions~~ — done. See `DEPLOYMENT-CHECKLIST.en.md`.
- [x] ~~CI for Solidity and Circom~~ — done for the V7 generation: `.github/workflows/ci.yml` (first green run 9 November 2026, 29 min 11 s; circom 2.2.3 built from a pinned commit; actions pinned by SHA). V8 added on 26 November 2026 (`test/circuits-v8`, `test/native-v8` with throwaway and development keys; run #32, all seven jobs passed). Not covered yet: the browser tests in `test/demo-e2e`, the V5 generation, the two review checks that need `l2-eval-ci`.
- [x] ~~Developer documentation and an initial SDK~~ — done for the V3 pool. See `sdk/`, including a wallet-connected reference app tested end-to-end. Its reference app handles only the frozen V5/V4 pools; the SDK itself was updated for V7 (see the SDK item under THEN).

**Open source foundation**
- [x] Contributing guide, security policy, threat model.
- [ ] Good-first-issue backlog (started 12 November 2026: issues #5, proof times on contributors' devices, and #6, the SDK quick start on a clean machine; both updated for V8 on 30 November 2026; no outside contributions yet).

**Target outcome:** an external developer can use the testnet without direct help from the core team. **7 of 9 items above are done. Two remain: the independent circuit review (external, not something we can close ourselves) and the good-first-issue backlog (two issues open, no contributions yet). The SDK item is done for V8 too (0.3.0, run on the test chain on 26 November 2026) and for V7 (run on the test chain on 6 November 2026; payouts to a list of recipients since 7 November).**

---

## THEN — Genesis Cohort growth (paused, not closed)

**This section changed too, following the L1→L2 decision.** The original "Validator testnet" subsection assumed Latheon would need its own validator set — that's no longer the plan. An Ethereum L2 inherits Ethereum's validator security; it doesn't bootstrap its own. That entire subsection is dropped rather than carried forward stale.

**Developer ecosystem**
- [x] ~~SDK release and example integrations~~ — done for V3/V5 on the external testnets, see `STATUS.md` §1 (`sdk/`, `sdk/demo-app-v5.html`, tested end-to-end on Sepolia). Not published to npm. Those pools are now frozen; for V7 it is done too (see the SDK item below), still not on npm.
- [ ] Genesis Cohort onboarding: builders, integration partners. **The program is paused, not closed: no onboarding is happening and the sign-up form is off the website for now.** (The "validator operators" track is on hold pending clarity on what, if anything, node operation means for the chain — see the VISION section.)
- [ ] Target: 5+ external developers shipping something on Latheon.

**Privacy work**
- [x] ~~Design work on a protocol-level selective disclosure mechanism~~ — done and live. The spendKey/viewKey split described in `docs/selective-disclosure-design.md` was first implemented in `LatheonShieldedPoolV4` and is carried unchanged into every later pool, including the V7 pools on the Latheon test chain (V8 keeps the split with domain-tagged hashes, and adds receipts); the disclosure proof is checked on-chain in the demo's auditor tab, and since 1 November 2026 the demo also builds a multi-note disclosure report (`docs/disclosure-v2-design.md`). See `STATUS.md` §2c and §3. Disclosure remains a manual, off-protocol action (sharing the `secret`) only on the deprecated V3 pool.
- [ ] Public multi-party trusted-setup ceremony. **Not needed if the post-quantum generation replaces Groth16 (decision of 22 December 2026, see "Proving system" below); it applies only to the Groth16 fallback.** The circuit must be frozen first; new keys mean new verifiers and pools. Required before any real-value deployment (`docs/dev-ceremony-v5.md`; the current keys are development keys from a single-party setup).
- [x] Distribution router for arbitrary deposit amounts (`deposit` and `withdrawMany`): deployed on four testnet token sets and checked by hand, not reviewed independently (`docs/distribution-pool-architecture.md`, `docs/distribution-pool-deployments.md`).
- [x] Wallet-side note selection and the deposit rounding choice in the demo (exact or rounded down, user's choice; one master key; withdrawal by amount and key). Built and tested on local chains, run live on Ethereum Sepolia. Still open: pool-activity indicators and a planner that proposes several addresses and delays (`docs/distribution-pool-architecture.md`, D2 and D4).
- [x] ~~Update the JavaScript SDK for V8~~ — done in `sdk/` 0.3.0 (24 November 2026; run on the test chain on 26 November with `examples/v8-flow.js`, STATUS §4). For V7, done in 0.2.0: `spendKey` / `viewKey` notes and master keys, pools and routers read from `deployments.json` with `frozen` / `forgeable` refused for deposits, 20-level Merkle paths checked against `nextIndex()`, `withdraw_v5` proof generation (snarkjs, circuit files hash-checked), native-coin deposits through a pool or the router, `withdraw` / `withdrawMany` with recipient, relayer and fee (batches of 16), the relayer, and disclosure proofs; V6 / V5 kept for withdrawals only. Tested with real proofs against the repository's contracts on a local EVM (`sdk/test`). Still open: a live run against the test chain's relayer from the SDK (the tests use a local stand-in), and an npm release.
- [x] ~~Deployment registry with provenance~~ — done for the V7 entries (9 November 2026) and the V8 entries (24 November 2026): `deployTx`, `commit`, `verification` in `deployments.json`, filled by `tools/registry-fill.js`, format checked in CI. The frozen entries have no such fields.
- [x] ~~Reads that name no note, and delayed sending through the relayer~~ — done on 11 November 2026 (`THREAT-MODEL.md` §8.6): the demo and the SDK decide "spent or not" from all withdrawals of a pool; a relayed withdrawal can be sent at a random moment within up to 24 hours. The relayer still sees arrival time and IP address; on V7 a held proof was valid for the next 99 deposits into its pool; a V8 pool keeps every root, so a delayed V8 withdrawal never goes stale (since 24 November 2026).
- [ ] Force inclusion with the sequencer stopped: not tested (it needs more than 12 hours of downtime since 1 January 2027, 96 before, so a separate short-delay chain or a local setup). A withdrawal through the parent chain's inbox with the sequencer running was done on 12 November 2026 (`docs/withdraw-without-our-interface.md`).
- [ ] Private entry from the parent chain, as an experiment on the test chain: a contract on Arbitrum Sepolia takes the deposit and a retryable ticket puts the commitment into a pool on the Latheon chain, so the depositor needs no public address on the Latheon chain. To measure: time, gas, and how retryable tickets behave with the chain's ERC-20 fee token (not tried). The depositor's address on the parent chain stays public; see `docs/bridge-privacy-design.md`. Bridge privacy as a whole stays open.
- [ ] Publish the source code of the V7 contracts on the Latheon explorer (Blockscout shows none for them, measured 9 November 2026), then rerun `node tools/registry-fill.js --write`.
- [ ] Retire the frozen pools (V3–V6 and the three external testnets) from the demo and `deployments.json` once their remaining test notes are withdrawn. What is still inside them can be read with `testnet/legacy-pools-check.sh` in `latheon-network/l2-eval-ci` (read-only). `node tools/check-deployments.js` checks that every pre-V7 entry carries the flags and that no document shows a frozen pool next to a deposit instruction.
- [ ] Pool and router version V8 (live on the test chain since 24 November 2026; also the basis for the L2 contracts; open items at the end of this entry), from the internal review of 27 October 2026 (`THREAT-MODEL.md` §8.5): require `0 < commitment < p` on deposit, pay the recipient with limited gas and without copying return data, and let `withdrawMany` skip a note someone else already withdrew instead of reverting the whole batch. Next circuit version (internal review of 29 October 2026): bind each proof to its chain and pool (a public input such as `H(chainId, pool)` or one folded into the nullifier; today a proof fits any V7 pool that knows the same root, which gives an attacker nothing because the recipient is bound, but matters once there are several chains), and explicit domain tags for Poseidon (commitment, nullifier and tree nodes share one two-input hash today). Design draft for this circuit and contract revision in one step: `docs/v8-design.md` (measured prototypes; decided 8 November 2026: no association set in V8, a payment reference in every withdrawal, a deposit-only pause held by a timelocked multisig on the test chain). Circuits and native-coin contracts written and tested, development keys made and deployed on the test chain on 24 November 2026, smoke test with real proofs passed; the same day the SDK, the relayer, the quests service and the demo (site v47) support V8, checked through the released demo and the relayer (STATUS §2c). On the test chain the guardian is a 24-hour `TimelockController` with one key, not yet a multisig. V7 closed for deposits in our interface on 25 November 2026 (site v48); an internal review of V8 the same day found no critical or high issue and three medium off-chain issues, fixed (STATUS §2c). The SDK's V8 part was run on the test chain on 26 November 2026 (STATUS §4). V8 tests in CI since 26 November 2026. Refusing duplicate commitments (review finding I-2): written as V8.1 on 30 November 2026 (`contracts/LatheonShieldedPoolV81Native.sol`, tested). V8.1 goes into the review scope and is deployed with the reviewed set (decided 30 November 2026; changed on 22 December 2026: planned for the test chain without waiting for an outside review, and the external audit moves to the post-quantum generation). V8.1 was deployed on the test chain on 29 December 2026, with a second fix (the nullifier contains the viewKey, circuits `withdraw_v7` and `disclose_link_v2`); smoke test with real proofs passed (STATUS §4). Still open: an outside reviewer for the open questions (none arranged yet).
- [ ] Fix the comments in the next contract version: the NatSpec and header comments of the V7 contracts still name V6 in places (`node tools/check-versions.js` lists them). The deployed V7 contracts are not edited, because their bytecode was built from commit `129a4c0` and any change to the source changes the metadata hash.
- [ ] Disclosure v2 (design draft: `docs/disclosure-v2-design.md`): the user chooses the scope; batch disclosure of many notes in one bundle that the auditor tab verifies and exports (works with V7, no new circuit; **done: released on the site 1 November 2026, with the optional keys of withdrawn notes; the file format is specified since 12 November 2026 in `docs/disclosure-report-format.md`, with an SDK builder and checker, a command-line checker and test vectors**); a proof that a withdrawal came from a given deposit (`disclose_withdrawal`, with the next circuit revision). Only the user starts a disclosure; there is no regulator key.
- [ ] Demo: send deposits with a gas margin over the estimate; concurrent deposits into one pool can change each other's gas and revert (seen on a local chain, `docs/loadtest-2026-10-31-throughput.md`).
- [ ] Throughput: let the relayer go beyond one withdrawal per block (several keys, or more notes per `withdrawMany`); diagnose the failed deposits at 64 wallets at once and measure the chain with the load coming from a separate machine (`docs/loadtest-2026-10-31-throughput.md`).
- [ ] Re-measure gas on V7 on the Latheon test chain under controlled conditions (two consecutive withdrawals); see the note in `docs/legacy/gas-benchmark.en.md`. The earlier per-network V5 plan is dropped with the external testnets.
- [ ] Proof-generation timing, partly done: `docs/legacy/gas-benchmark.en.md` records 0.44 s in the browser for the `withdraw_v2` circuit (device not recorded). Still missing: the current circuit (`withdraw_v5`) in a browser on a named device, and phones (on the test server, in Node, a `withdraw_v5` proof takes about 0.6 s: `docs/loadtest-2026-10-31-throughput.md`).

---

## Mainnet candidate preparation (target: 9–12 months)

- [ ] Independent security audit, of the post-quantum generation (decided 22 December 2026; V8.1 is not audited separately).
- [ ] Independent cryptographic review.
- [ ] Production hardening, monitoring, incident response.
- [ ] First real pilot integrations with partners.

---

## VISION — Latheon's own chain on Arbitrum Orbit (12–18+ months to a production chain, funding-dependent)

**Decision (October 2026): the framework is Arbitrum Orbit.** Earlier versions of this section described a sovereign Layer 1 (dropped: no precedent for small teams), then a general "Ethereum L2, framework under evaluation". The evaluation was done in practice, not only on paper: the full V5 stack was run on Arbitrum Sepolia, on a local Arbitrum chain with a custom gas token, and on a test chain we created ourselves (below). Arbitrum Orbit was chosen as the path of least resistance for a small team: mature, audited rollup code; a chain can be created and run without special hardware; and a custom gas token is supported. Our own expertise — the privacy circuits and pools — stays the differentiator.

**What exists today (testnet only, no audit):** the Latheon test chain, an Arbitrum Orbit chain settling to Arbitrum Sepolia (Rollup mode), with test LTH as its gas coin, a public RPC, a block explorer, a faucet, and the V8.1 pools and router (since 29 December 2026; V8 since 24 November 2026) built for the chain's native coin (deposits are made with the coin itself, no wrapping, no approval); the V7 pools and router are closed for deposits in our interface since 25 November 2026 and the older V5/V6 pools are frozen for deposits (their notes can still be withdrawn). Withdrawals with real proofs to empty addresses have been confirmed by transactions. It runs on one rented server with a single sequencer and a single validator, both operated by us; nobody else can challenge its assertions yet. Details, addresses and limits: `STATUS.md`.

**Design decisions taken:**
- **Gas token: LTH**, not ETH or a stablecoin.
- **Funds originate on the chain.** LTH and one stablecoin are meant to be available on the chain at launch, so users are not pushed to bridge from a linkable L1 address. A user-facing private bridge is not needed for launch; the first post-launch bridge feature is a one-way "bridge pool" (deposit into a pool on L1, withdraw on the chain with the same withdrawal proof).
- **Gas-free withdrawals (running on the test chain since 21 October 2026).** A relayer run by the chain submits withdrawals, so an empty address can receive funds without first holding gas (proofs are already bound to the recipient, so the relayer cannot redirect them). Since V6 (26 October 2026) the relayer and its fee are bound into the proof as well; V7 keeps this. The chain's relayer charges no fee today.
- **Stealth addresses** (ERC-5564 / ERC-6538 style) are the first privacy feature planned after the testnet.
- **Control of the chain, in stages:** a multisig with a timelock over every upgrade and chain-owner power at launch; then a security council with a majority of outside members; later, ordinary upgrades by LTH holders through a timelock, with the council keeping emergency powers. Today, on the test chain, these powers sit with a single development key — acceptable for a testnet only.
- **Exit to L1:** the standard (slow) Arbitrum withdrawal always remains; a faster exit, served from part of the treasury held on L1 or by an existing fast bridge, is the intended direction, limited by available liquidity.

**Still genuinely open, not yet decided:**
- **Where the production chain settles** (an L3 on Arbitrum One or an L2 on Ethereum), **Rollup vs AnyTrust** data availability, and **self-hosting vs a Rollup-as-a-Service provider**. On the test chain more than 90% of the gas charged is the cost of publishing data to the parent chain, so this choice drives user fees more than anything else.
- **The launch stablecoin:** a regulated, issuer-freezable stablecoin, or one that cannot be frozen (which most likely means one issued on the chain itself, with its own peg and liquidation risks). Measures against freezing depend on this choice.
- **Bridge privacy** in general (see `docs/bridge-privacy-design.md`): the depositor's address is always public; privacy means a withdrawal cannot be linked to its deposit. Until the bridge design above is built, this is an explicit user-facing caveat, not something silently assumed away — see `THREAT-MODEL.md`.
- **Optional compliance tooling** such as association sets (in the style of Privacy Pools): whether it is mandatory or voluntary, and who maintains the lists.
- **Proving system: decided for the next generation, V9.** Decision of 22 December 2026, after the Ethereum Foundation's warning about BN254: no mainnet on Groth16 over BN254; the next generation uses hash-based proofs (STARK) with no Groth16 wrapper; on a mainnet the verifier is replaceable through a multisig with a 7 to 14 day timelock, and withdrawals are never paused. V8 and V8.1 stay on the test chain. Stack: Plonky3 (measurements, `docs/pq-design.md`). Release design of 28 December 2026 (`docs/pq-release-design.md`): V9 is a hybrid, every note proven with Groth16 and with a STARK at first, with a timelocked way back to either alone; withdrawals on chain (path A) plus an optimistic fast path for small claims (path C, `docs/pq-fast-path-spec.md`); payments V3 on top; ArbOS 61 on the test chain. Its contracts and relayer run on the test chain since 2 January 2027 (STATUS.md, section 4); the wallet and shop pages come next, then an independent review, which no part of it has had. Open: who pays for a challenge over a missing proof (decided to try two kinds of challenge and a public count; an outside reviewer must look at it), the relayer's publication of proofs and the watcher.
- **Timing.** No production launch date is set. A production chain comes after independent circuit review, an audit and, only if a Groth16 system is used, a public trusted-setup ceremony. The pools on Ethereum Sepolia, Arbitrum Sepolia and Robinhood Chain Testnet are deprecated (27 October 2026): frozen for deposits in our interface, kept only for withdrawals of existing notes.

Realistic properties, as on virtually every production rollup today: confirmation by the sequencer within a few seconds, finality on the parent chain in minutes to hours, low fees, and a centralized sequencer at launch. Full sequencer decentralization remains an open, industry-wide problem, not something we would solve alone. Native light clients, a permissionless validator set and a dedicated consensus layer are dropped from the earlier plan: the chain inherits the security of the chain it settles to.

This phase is deliberately last. It is the reward for getting NOW/NEXT/THEN right, not a substitute for them.

---

## Funding dependency

Grant or investment funding is expected to accelerate, in order: zero-knowledge circuit review → developer tooling → public testnet infrastructure → external developer onboarding → security audit. See the project's grant materials for a detailed use-of-funds breakdown.
