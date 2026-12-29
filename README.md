# Latheon

[![CI](https://github.com/latheon-network/Latheon/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/latheon-network/Latheon/actions/workflows/ci.yml)

> **Private by default. Verifiable on demand.**

Latheon is an early-stage, open-source project developing privacy-preserving blockchain infrastructure using zero-knowledge proofs and selective disclosure. Today it is a set of shielded pools on Ethereum-compatible testnets; the long-term goal is an Ethereum L2 with privacy by default. The framework is Arbitrum Orbit, and the first step is running: the Latheon test chain, with test LTH as its gas coin (see [`docs/testnet.md`](./docs/testnet.md) and [`ROADMAP.md`](./ROADMAP.md)). A production chain is not running and has no date.

**Status: experimental public prototype, testnet only** (the Latheon test chain; the earlier deployments on Ethereum Sepolia, Arbitrum Sepolia and Robinhood Chain Testnet are deprecated since 27 October 2026 and frozen in our interface). The Merkle commitment tree is fully on-chain, so no trusted operator is involved in the deposit-to-withdrawal flow. There is no formal audit yet, and the trusted-setup keys are development keys. See [`STATUS.md`](./STATUS.md) for exactly what is implemented versus planned.

Follow the work: X [@Latheon_xyz](https://x.com/Latheon_xyz) · Telegram [t.me/Latheon](https://t.me/Latheon) · site [latheon.xyz](https://latheon.xyz).

---

## Try it

**Latheon test chain:** RPC `https://rpc.testnet.latheon.xyz`, chain ID 60531373273, explorer and faucet at <https://explorer.testnet.latheon.xyz>. On it you deposit LTH itself, with no approval step, and a withdrawal to an empty address leaves it with LTH for gas. Details and limits: [`docs/testnet.md`](./docs/testnet.md).

**Live demo: <https://latheon.xyz/demo>**. Pick a network and a token, claim test tokens, then either use one fixed pool, or deposit **any amount** through the router (one master key for all notes) and withdraw by **amount and master key**. You can also withdraw to another address and generate a disclosure proof for an auditor. Test tokens only, no real value. A browser wallet such as MetaMask is needed for deposits; a withdrawal through the chain's relayer needs none.

## Current generation: V8.1 (on the Latheon test chain, since 29 December 2026)

- **Pools:** four fixed-size pools of 100 / 50 / 10 / 1 test LTH on the Latheon test chain, paid in the chain's own coin, plus a router. Circuits `withdraw_v7` (withdrawal), `disclose_v2` (disclosure) and `disclose_link_v2` (a withdrawal receipt). Addresses: [`docs/testnet.md`](./docs/testnet.md); machine-readable: [`sdk/deployments.json`](./sdk/deployments.json). Development keys from a single-party setup, no outside review.
- **What V8.1 changed over V8:** a pool refuses a second deposit of the same commitment (in V8 the second one could never be withdrawn), and the nullifier depends on both keys of a note, so two notes that share a `spendKey` no longer block or reveal each other. The V8 pools and router stay in use for QR payments (Latheon Pay) and for withdrawals; our demo no longer deposits into them. Setup: [`docs/dev-ceremony-v81.md`](./docs/dev-ceremony-v81.md).
- **What V8 changed:** domain-tagged Poseidon hashes; the nullifier is bound to this chain and this pool, so a proof for one pool or chain is refused by every other; recipient, relayer, fee, a payment reference and the destination chain are bound into the proof; every Merkle root stays known for the pool's life; a guardian (a 24-hour timelock with one development key, not a multisig) can pause deposits, never withdrawals. Design: [`docs/v8-design.md`](./docs/v8-design.md).
- **V7 is closed for deposits** in our interface since 25 November 2026 (`"frozen": true` in `deployments.json`). It is not forgeable: it already has the fix below. V7 notes can be withdrawn, or moved to V8.1 with the demo's "Move to V8.1".
- **Fixed in V7: withdrawal without a deposit.** In every earlier circuit one value in the Merkle path was not limited to 0 or 1, so a crafted proof could withdraw from a pool without any deposit. Found in an internal review, reproduced locally with test tokens, fixed in `withdraw_v5`. All older pools (V3–V6, and the V5 pools on Ethereum Sepolia, Arbitrum Sepolia and Robinhood Chain Testnet, now deprecated) are kept only for withdrawals. Our demo no longer deposits into them; the contracts themselves have no pause, still accept deposits and stay forgeable, so nobody should deposit into them (they are marked `frozen` and `forgeable` in `deployments.json`). See `STATUS.md` §7 and [`docs/dev-ceremony-v5.md`](./docs/dev-ceremony-v5.md).
- **Recipient-bound proofs:** a withdrawal proof is valid only for the address it was made for, and the relayer and its fee are bound into the proof too. The earlier V3/V4 pools lacked recipient binding, so a pending withdrawal could be redirected; this was found internally, reproduced and fixed; see [`docs/withdraw-recipient-binding.md`](./docs/withdraw-recipient-binding.md).
- **Capacity:** each pool's Merkle tree has depth 20, so a pool holds up to 1,048,576 deposits. A V8 or V8.1 pool keeps every root for its whole life (V7 kept its last 100).
- **Any amount, via a router:** the distribution router (`contracts/LatheonDistributionPoolV8Native.sol` on the test chain, V7 before it; the original `LatheonDistributionPool.sol` served the external testnets) is a stateless contract (no owner, no fee) that splits an amount into notes of 100 / 50 / 10 / 1 and deposits them into the four pools in one transaction; `withdrawMany` pays several notes to one address in one transaction (up to 16; a V8 deposit makes up to 32 notes). The current router is the V8.1 one on the Latheon test chain (the V8 router contract over the V8.1 pools; the V8 router serves QR payments, the V7 router is closed for deposits); the routers on the three external testnets are deprecated with their pools. Not independently reviewed. Several notes withdrawn to one address in one transaction are visibly linked to each other. Details: [`docs/distribution-pool-architecture.md`](./docs/distribution-pool-architecture.md), [`docs/distribution-pool-deployments.md`](./docs/distribution-pool-deployments.md).
- **Selective disclosure:** a depositor can prove to one chosen auditor that they control a specific deposit, without giving that auditor any ability to spend it. The auditor learns which deposit it is (its commitment is public on-chain anyway), but not your keys, your other deposits, or where the funds went. Design: [`docs/selective-disclosure-design.md`](./docs/selective-disclosure-design.md).
- **A report for an accountant or auditor:** many notes in one file bound to the auditor's one-time code; for notes already withdrawn the user may add their keys, and the auditor then sees where they went. Only the user can make it. The file format and its checking steps are specified in [`docs/disclosure-report-format.md`](./docs/disclosure-report-format.md); `node tools/verify-report.js` checks a file without a browser.
- **What the network sees (`THREAT-MODEL.md` §8.6):** the demo and the SDK decide whether a note is spent from all withdrawals of a pool and never ask the RPC endpoint about one note (since 11 November 2026). A relayed withdrawal can be sent at a random moment within a window of up to 24 hours, which weakens matching by time; the relayer itself still sees when the request arrived and from which IP address.
- **Without our interface:** a valid proof can be sent from any wallet, and a withdrawal sent through the chain's inbox on Arbitrum Sepolia, not through our RPC or relayer, was executed on 12 November 2026. Forcing a transaction in with the sequencer stopped takes 96 hours and is not tested, and leaving the chain depends on our validator: [`docs/withdraw-without-our-interface.md`](./docs/withdraw-without-our-interface.md).

## Deposit only into V8.1; never into pre-V7 pools

For anyone integrating with Latheon or calling the contracts directly: **the V8.1 pools and the V8.1 router on the Latheon test chain are current.** The V8 pools are sound but superseded: use them only for Latheon Pay, and never deposit the same note into one twice. The V7 pools and router are closed for deposits in our interface since 25 November 2026 (marked `"frozen": true`, not forgeable); deposit into V8.1 instead. Every older pool (V3, V4, V5, V6, on every network, including all pools on Ethereum Sepolia, Arbitrum Sepolia and Robinhood Chain Testnet) uses a circuit with a known flaw: a forged proof can withdraw from it without a deposit (`THREAT-MODEL.md` §8.0). The freeze is in our interface only; **the contracts have no pause, still accept deposits, and anything deposited there can be emptied by such a proof.**

- Read the flags in [`sdk/deployments.json`](./sdk/deployments.json) (same file as `demo/deployments.json`): pre-V7 pools carry `"frozen": true, "forgeable": true`, pre-V7 routers `"frozen": true`. Never deposit into a flagged entry; such entries are listed only so notes already in them can be withdrawn.
- The V3 pool on Ethereum Sepolia (`0x9d047AdA4e33D28fBd86220f3F899A7Df7e3360C`, table below) is pre-V7 too; it was the default pool of the SDK's `deposit()` before 0.2.0, which no longer handles V3 at all (see [`sdk/README.md`](./sdk/README.md)).
- `node tools/check-deployments.js` checks the flags and the documents (no network needed).

## How a pool works

1. **Deposit** a fixed amount (the pool's size). Every deposit in a pool has the same size, and its commitment is inserted into the pool's **on-chain** Merkle tree in the same transaction.
2. **Withdraw** by presenting a zero-knowledge proof (Groth16, generated in your browser) that you know the secret behind a deposit in the pool, **without revealing which one**, and bound to the recipient address you choose. The contract verifies the proof on-chain against its own root history.
3. **Disclose (optional)** one deposit to one auditor with a separate proof bound to the auditor's one-time nonce.

Full mechanics and limits: [`THREAT-MODEL.md`](./THREAT-MODEL.md).

## Earlier production track: V3 (Ethereum Sepolia)

| Contract | Address | Etherscan |
|---|---|---|
| **LatheonToken (LTH)** | `0x53F7f947D150D41FecAC4e3FBE04cdD1bf19F67D` | [View](https://sepolia.etherscan.io/address/0x53F7f947D150D41FecAC4e3FBE04cdD1bf19F67D) |
| **LatheonShieldedPoolV3 (zk-SNARK, on-chain Merkle tree)** | `0x9d047AdA4e33D28fBd86220f3F899A7Df7e3360C` | [View](https://sepolia.etherscan.io/address/0x9d047AdA4e33D28fBd86220f3F899A7Df7e3360C) |
| **Groth16Verifier** | `0x5E4D51352153513A9085e4e65B8541f393E4D470` | [View](https://sepolia.etherscan.io/address/0x5E4D51352153513A9085e4e65B8541f393E4D470) |
| **PoseidonT3 (hashing library)** | `0x33bA81C2f2ef705910Ee7022d8e2481eD83aDD1B` | [View](https://sepolia.etherscan.io/address/0x33bA81C2f2ef705910Ee7022d8e2481eD83aDD1B) |

> V3 and V4 pools are deprecated: they lack the recipient binding described above. They remain deployed for history.

## Repository structure

```
contracts/   Solidity contracts: token, faucet, pools (V3–V8.1; V8.1 is current, V8 serves QR payments), distribution routers, verifiers, Poseidon hashing
circuits/    circom circuits (withdraw v1/v2/v3/v4/v5, disclose), compiled proving artifacts in build/, the phase-1 ptau file in ptau/
sdk/         JavaScript SDK for the V7 pools and router (notes, master keys, 20-level paths, withdraw_v5 proofs, withdraw / withdrawMany, relayer with delayed sending, payouts to a list, the disclosure report file; V6 / V5 withdrawals only), pool and router registry (deployments.json), distribution helpers (distribution.js), reference app for the frozen V5 pools (demo-app-v5.html, withdrawals only)
demo/        the live demo (latheon.xyz/demo): index.html and deployments.json
site/        source of the landing page (latheon.xyz)
test/        Remix unit tests (V3/V4), Node tests with real proofs (v5-integration, distribution, native, native-v6,
             native-v7, fuzz-v7, zk-review, regression-v7), browser end-to-end tests for the demo and the bridge page (demo-e2e),
             test vectors of the disclosure report file (vectors)
tools/       zk-toolkit.html (browser trusted setup and proving), privacy-simulation (design model), check-deployments.js and check-versions.js (offline consistency checks),
             registry-fill.js (deployment transactions read from the chain), make-headers.js (the site's CSP hashes), verify-report.js (checks a disclosure report file),
             withdraw-via-parent.js and force-inclusion-params.js (a withdrawal through the parent chain's inbox; the chain's force-inclusion settings)
docs/        technical documentation, see docs/README.md
```

## Documentation

- [Current Status](./STATUS.md): what is live versus planned, labeled honestly
- [Documentation index](./docs/README.md)
- [Architecture](./docs/architecture.md)
- [Privacy & Threat Model](./THREAT-MODEL.md)
- [Roadmap](./ROADMAP.md)
- [Contributing](./CONTRIBUTING.md)
- [Security Policy](./SECURITY.md)

## Verify it yourself

- CI: `.github/workflows/ci.yml` runs the V7 and V8 checks of this list on a clean Ubuntu machine on every push to `main`, on pull requests and weekly (fuzz-v7 with a new seed): registry and version checks, the SDK tests, `test/native-v7`, `test/fuzz-v7` on anvil 1.7.1, and `test/zk-review` with `test/regression-v7` on circom 2.2.3 built from the pinned commit of iden3/circom; since 26 November 2026 also the V8 generation (`test/circuits-v8`, `test/native-v8` with throwaway and with the committed development keys; the SDK job includes `sdk/test/e2e-v8.js`; first run with V8: run #32, commit f5c366d, all seven jobs passed, 29 min 26 s). First run, 9 November 2026, commit df0a04e: all five jobs passed, 29 min 11 s in total. Not in CI: the browser tests in `test/demo-e2e` (except `rpc-robust.js`), the older generations (V5), and two review checks that need the `l2-eval-ci` repository (they are skipped). CI is not an audit and adds no new tests.
- `cd test/v5-integration && npm install && npm test`: 19 checks with real proofs on a local EVM (about a minute). It includes a reproduction of the V3/V4 flaw and a demonstration that V5 rejects it.
- `cd test/distribution && npm install && npm test`: the router with real proofs on a local EVM (48 checks, a few minutes); `node wallet.js` checks the wallet-side helpers (25 checks).
- `cd test/native && npm install && npm test`: the native-coin variant of the V5 pool and the router (no ERC-20: the pools take and pay the chain's gas coin), with real proofs on a local EVM (57 checks, a few minutes). This variant was the Latheon test chain's first pool set (20 October 2026), now frozen and superseded by V7 and then V8; `test/native-v8` below covers the current one (`test/native-v7` the V7 one).
- `cd sdk && npm ci && npm run test:report`: the disclosure report file: building it, checking it without a network, tampered and malformed files, and two test vectors, one made by the SDK and one made by the demo (17 checks on 12 November 2026). `node tools/verify-report.js test/vectors/disclosure-report/valid-v1.json --code 424242` checks a vector from the command line.
- `node tools/force-inclusion-params.js`: reads from Arbitrum Sepolia how long a transaction must wait before it can be forced in without the sequencer, and whether the inbox and the validator set are open (read-only).
- `node test/demo-e2e/rpc-robust.js`: the demo's log scanning against fake endpoints modelled on real ones (whole range in one request, range caps, rate limits, pruned nodes, an endpoint that is down), and that the reference app carries the same code (13 checks, no network, no packages).
- `node test/demo-e2e/landing-e2e.js`: the website's live deposit counters (9 checks, Playwright).
- `test/demo-e2e`: browser tests of the demo on local chains (reference scripts; see its README).
- `cd test/native-v7 && npm install && npm test`: the V7 pools and router with real `withdraw_v5` proofs, including a check that the pre-V7 forgery can no longer be proven (71 checks in the internal review of 1–2 November 2026).
- `DEMO=demo node test/demo-e2e/disclosure-e2e.js`: the disclosure report for an accountant or auditor in a real browser (one V7 chain, the real disclosure verifier): building it, the auditor's check, tampering, repeated notes, network errors, CSV, labels.
- `cd test/zk-review && npm install && npm test`: the internal review of the circuits (not an audit): forgery reproduced on every pre-V7 circuit, `withdraw_v5` negative and positive cases, artifact consistency; a few steps need a circom 2.2.3 binary (`CIRCOM=…`).
- `cd test/zk-review && npm install && cd ../regression-v7 && npm test`: regression tests for `withdraw_v5` and the V7 contracts with real proofs: the Merkle selector bit constraint s·(1−s)=0 on every level, recipient/relayer/fee binding, nullifier replay, `withdrawMany` with 2, 16 and 17 notes (92 checks).
- `cd test/fuzz-v7 && npm install && npm test`: random sequences of deposits and withdrawals against the V7 contracts with invariants; run it on anvil (ganache can drop a mined block under this load and report a false failure). Anvil without the Foundry installer: `npm install @foundry-rs/anvil` and pass `ANVIL=node_modules/@foundry-rs/anvil-linux-amd64/bin/anvil` (or the darwin/win32 package).
- Remix unit tests for V3/V4 are in `test/` (open them in Remix; no local setup).
- `tools/zk-toolkit.html` (serve it over `http://`, not `file://`) runs trusted setup and proof generation in the browser. Circuit sources are in `circuits/` and can be tried at [zkrepl.dev](https://zkrepl.dev).
- V3 contracts and the four distribution routers are verified on Sourcify; check the explorer for the status of each V5 contract.

## Contributing

Latheon is open source and welcomes contributors; see [`CONTRIBUTING.md`](./CONTRIBUTING.md) for where help is most useful right now (independent circuit review is the current top priority).

## License

MIT, see [LICENSE](./LICENSE)
