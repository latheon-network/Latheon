# Stage 2: the post-quantum pool and the verifier registry

**Not for use.** Not reviewed, not audited, not deployed, not for real funds. Measured on a local Nitro dev
chain only; nothing here touches the test chain or its server.

Two raw Stylus programs (no SDK), with the logic behind a `Host` trait so the same code runs in native tests:

| Program | File | What it does |
|---|---|---|
| Pool | [`src/pool.rs`](src/pool.rs) | Native-coin pool with the V8.1 rules: fixed denomination, Poseidon2-24 tree of depth 20, a commitment the pool already holds is refused, every root ever seen stays valid, ctx fixed at deployment, extDataHash computed from the call, nullifier recorded before any transfer, payouts with limited gas and no return data, deposit pause and payout-gas raise by the guardian (never a withdrawal pause). New: re-entry refused. |
| Registry | [`src/registry.rs`](src/registry.rs) | Names the verifier every pool asks on each withdrawal. The admin (meant to be a multisig) proposes a new verifier; it takes effect only after a delay of 7 to 14 days (a registry deployed with another delay can never change), and anyone can execute it within 14 days after that. The admin can cancel. No pause, no "no verifier", admin and delay never change. |
| Verifier | [`../stylus-verifier`](../stylus-verifier) | Stage 1's verifier, now with the ABI `verifyProof(uint8,uint32[],bytes) returns (bool)`. |

Parameters (denomination, registry, guardian, chain id; verifier, admin, delay) are written into storage by
the deployment transaction's own init code ([`tools/chain.py`](tools/chain.py), `deploy_stylus_with_storage`),
so nobody can set them first, and no function writes them again. A pool deployed without them refuses every
call. One activation serves every pool of the same code (Stylus activates by code hash).

ABI (Solidity types; digests are `uint32[9]`, every value below p):

```
deposit(uint32[9] commitment) payable
withdraw(uint32[9] root, uint32[9] nullifier, (address recipient, address relayer, uint256 fee, bytes32 paymentRef, uint256 destChainId) ext, bytes proof)
currentRoot() isKnownRoot(uint32[9]) isSpent(uint32[9]) commitmentInPool(uint32[9]) nextIndex() ctx() extDataHash(ext)
denomination() registry() guardian() deployChainId() token() depositsPaused() payoutGas()
setDepositsPaused(bool) raisePayoutGas(uint256)                       guardian only
event Deposit(uint32[9] commitment, uint32 leafIndex, uint256 timestamp)
event Withdrawal(address indexed to, uint32[9] nullifier, address indexed relayer, uint256 fee, bytes32 paymentRef, uint256 timestamp)

verifier() admin() delay() pendingVerifier() proposeVerifier(address) executeVerifier() cancelVerifier()
```

## Build and test

```sh
cargo test --release                       # native: hash and encodings against pq/latheon-pq, selectors, pool and registry with real proofs
tools/build.sh                             # pool, registry and verifier wasm + brotli into build/
cargo build --release --example prover     # notes and withdrawal calldata for the local run

docker run -d --name nitro-dev --network host mirror.gcr.io/offchainlabs/nitro-node:v3.13.0-b72783f \
  --dev --http.addr 0.0.0.0 --http.port 8547 --http.api=net,web3,eth,debug,arb --http.vhosts='*'
python3 -I tools/e2e.py results/e2e-2026-12-22.jsonl   # pure Python, nothing to install
```

`tools/build.sh` links with `--compress-relocations`: Rust's prebuilt `core` uses reference types, and
without it the linker pads `call_indirect`'s table index to five bytes, which Stylus refuses ("zero byte
expected"). The programs also avoid every panic that formats a value, so no formatting code is linked.

## Results of 22 December 2026 (local Nitro dev chain, `results/e2e-2026-12-22.jsonl`)

L2 gas = `gasUsed - gasUsedForL1`; it includes the calldata charge (about 16 gas a byte). The dev chain's L1
price is not the test chain's, so only the L2 column carries over.

| | Value |
|---|---|
| Programs | pool 25,294 bytes wasm / 10,744 brotli; registry 11,790 / 4,749; verifier 37,282 / 15,213 (all one fragment, default limits) |
| Activation (once per code) | pool 4.75 M, registry 4.38 M, verifier 5.02 M gas |
| Deposit | 1.24 M L2 gas for the first (new storage slots), 0.49 M after |
| Withdrawal | 2.19-2.27 M L2 gas, of which about 0.95 M calldata (59-62 KB); the verifier alone takes 2.04-2.07 M of it |
| Pause, propose, cancel | 0.05-0.11 M L2 gas |
| Withdrawal, L1 part on the dev chain | about 474-495 M gas: data still dominates (AnyTrust on the test chain, aggregation for a mainnet) |

Checked on chain: the pool's root equals the wallet's; duplicate commitment, wrong amount and a limb not below
p are refused; a proof is refused with another recipient, a changed byte, in another pool, and a second time;
a relayer fee and an old root work; the guardian's pause stops deposits and not withdrawals; only the admin
can propose, and not execute before the delay; a disclosure proof checks through the verifier with `eth_call`.
Native tests add: re-entry refused, a refusing recipient reverts the whole withdrawal, every refusal before
the proof, non-canonical calldata, the registry's delay bounds, expiry and cancel, and what a changed verifier
means (a verifier that accepts everything pays a bogus withdrawal once the delay is over).

## Open

- No outside review of any of this, the verifier included.
- The registry's admin is the trust point: after the delay a new verifier can pay anything. On a mainnet it
  must be a multisig whose signers are known, and the delay is what lets users leave first.
- Deposits pay for 20 Poseidon2-24 hashes in WebAssembly; a cached frontier (fewer storage writes) is not tried.
- A batch interface (`withdrawMany` with the skip rule) waits for aggregation (`docs/pq-aggregation.md`).
- SDK, relayer and demo integration are stage 3.
