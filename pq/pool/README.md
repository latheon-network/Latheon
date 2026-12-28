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

## V9 stage 1: the hybrid pool and its registry (`src/hybrid.rs`, `src/hybrid_registry.rs`)

Design: `docs/pq-release-design.md` (PR #15). Separate programs; the stage-2 pool and registry above are unchanged
(same wasm, byte for byte).

- Every note has a classic part (a BN254 Poseidon commitment, V8.1's circuit `withdraw_v6`) and a post-quantum
  part (a Poseidon2 digest, statement 1). A deposit puts both in two trees at the same index; each part has its
  own root history, nullifier set and commitment set.
- The registry holds the post-quantum verifier, the Groth16 verifier and a mode: BOTH (both proofs), PQ or
  CLASSIC (one proof; the other part's fields must be zero). Each of the three is changed by propose, a
  timelock of 7 to 14 days, execute within 14 days; the admin can cancel. No pause and no "no proof" mode.
  Switching the mode is the way back if one proof system fails.
- Both proofs are bound to one call: the same keccak of `ext` gives the classic `extDataHash` (mod p, as V8.1)
  and the post-quantum one (limbs). The classic ctx is V8.1's (`latheon.v8.ctx`), the post-quantum one stage 2's.
- `src/bn254.rs`: the BN254 field and circomlib Poseidon (t = 3) in Rust; `tools/classic-constants.mjs` writes
  its constants and `tests/vectors/classic.json` from `poseidon-lite`, the hash the V8.1 SDK uses.

Native tests (`cargo test --release --test hybrid`, 18, plus `--test classic`, 4) use real STARK proofs and a
stand-in Groth16 verifier that accepts only proofs made for the exact four public signals it is given, so the
order and binding of the classic signals are checked, but not the circuit itself. They cover: both trees and
their roots against an off-chain rebuild; repeated or out-of-range parts refused; each proof refused alone (other
recipient, unknown root, missing part); a failed payout reverting both nullifiers; the counting argument with a
verifier that says yes to everything on either side (one deposit, one payout); modes PQ and CLASSIC and the
return to BOTH; a refusing classic verifier left behind through the mode; the registry's rules; classic ctx and
`extDataHash` against values computed with eth-abi (`tests/vectors/classic-encodings.json`).

Sizes (`tools/build.sh`, 28 Dec 2026): hybrid pool 41,789 bytes wasm, 20,943 brotli; hybrid registry 13,216 and
5,185. Not yet run on a Nitro chain, gas not measured. Not reviewed, not audited, not for real funds.

### Results of 28 December 2026 (local Nitro dev chain, `results/e2e-hybrid-2026-12-28.jsonl`)

Script: [`../sdk/test/e2e-hybrid.mjs`](../sdk/test/e2e-hybrid.mjs). Local nitro-node v3.13.0-b72783f `--dev` only; nothing
touched the test chain, its server or a live contract. Real proofs of both kinds: the classic part of every note
from the V8 SDK (`sdk/`, `withdraw_v6` with the committed development keys, `WithdrawVerifierV6`), the
post-quantum part from `pq/sdk` (statement 1, the stage 2 Stylus verifier). The timelock was passed by moving the
machine's clock forward for one block (`WARP=1`, explained in the script); the registry kept its 7-day delay.

Build and native tests (same day): hybrid pool 41,909 bytes wasm / 20,980 brotli, hybrid registry 13,320 / 5,212
(rustc 1.100.1; a few dozen bytes more than the sizes above); `cargo test --release` 40 tests, all passed.

L2 gas = `gasUsed - gasUsedForL1` (execution, including the calldata charge); the dev chain's L1 price is not the
test chain's, so only the L2 column carries over. Three withdrawals per mode:

| Step | L2 gas | Total gas (dev chain) | Calldata |
|---|---|---|---|
| Deposit (both parts) | 4.60 M first, 3.48-3.50 M after | 6.0-7.2 M | 324 bytes |
| Withdrawal, mode BOTH | 2,479,705 / 2,493,138 / 2,518,574 | 478.6-488.8 M | 59,908-60,676 bytes |
| Withdrawal, mode PQ | 2,234,369 / 2,237,126 / 2,245,602 | 473.1-478.5 M | 59,652-60,292 bytes |
| Withdrawal, mode CLASSIC | 404,207 / 404,219 / 404,269 | 5.49-5.53 M | 1,124 bytes |
| Propose / execute a mode | 103,678 / 58,200 | 1.56 M / 1.25 M | |
| Pause / resume deposits | 94,877 / 72,965 | | |
| Activation (once per code) | pool 3.88 M, registry 3.20 M (total 5.13 M, 4.46 M) | | |

Every withdrawal stays far below the 32 M limit on a transaction's execution gas (highest 2,518,574). The
deposit's 3.5 M is mostly the classic tree: 20 circomlib Poseidon hashes computed in Rust (`src/bn254.rs`); the
stage 2 pool's deposit is 0.49 M. Proving on this machine (Node, one thread): Groth16 553-823 ms, STARK 561-679 ms.

Checked on chain (74 checks, all passed):
- after each of 11 deposits, `classicRoot()` equals the V8 SDK's tree (empty leaf 0, circomlib Poseidon) and
  `currentRoot()` the `pq/sdk` tree; the empty pool's roots too;
- `classicCtx()` and `classicExtDataHash(ext)` equal the V8 SDK's `poolContext` and `computeExtDataHash` (the V8.1
  formulas), `ctx()` and `extDataHash(ext)` equal `pq/sdk`; the Groth16 public signals are
  `[classicRoot, nullifierHash, classicCtx, classicExtDataHash(ext)]`;
- pB: `WithdrawVerifierV6` and the pool accept snarkjs's `exportSolidityCallData` order (the pool passes the eight
  words through unchanged) and refuse the raw `pi_b` order ("Invalid classic proof");
- mode BOTH: honest withdrawal pays; the same call again is refused "Note already spent (classic part)"; a Groth16
  proof for another recipient "Invalid classic proof"; a STARK proof for another recipient "Invalid proof"; a
  missing classic part "Unknown classic root"; a 10 % relayer fee pays recipient and relayer exactly;
- duplicate classic or post-quantum commitment and a wrong amount are refused;
- the guardian's pause refuses deposits and not withdrawals; only the guardian pauses;
- modes: each change is refused before the timelock and the pool keeps its mode meanwhile; mode PQ refuses a
  classic part and pays without one (the classic nullifiers stay unspent); mode CLASSIC refuses a post-quantum part
  and pays without one; back in BOTH, a note withdrawn in mode PQ ("Note already spent") and one withdrawn in mode
  CLASSIC ("Note already spent (classic part)") are not paid again; a registry with a 1-day delay refuses every
  proposal ("Delay out of bounds").

Found, not fixed: **a note withdrawn in mode PQ is paid a second time in mode CLASSIC.** Its classic nullifier was
never recorded, so after the switch PQ → CLASSIC its classic part alone withdraws again (note 3: second payout of
the denomination, 404,257 L2 gas). With 11 deposits and 11 payouts the pool was then empty, and the last honest note
was refused "Native transfer failed". The return to BOTH does not catch it, because in BOTH both nullifiers are
checked and a note spent twice has both. The opposite order (CLASSIC, then PQ) was not run; by the same code it
should behave the same way. The native tests check the return to BOTH, not a switch between the two single modes.
