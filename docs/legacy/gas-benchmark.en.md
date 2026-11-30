> **Update 2026-10-05: read this first.** The figures below were measured on V3/V4 pools. V5 has been measured on-chain once per network, on the first withdrawal from a fresh pool: Ethereum Sepolia 419,919 gas, Arbitrum Sepolia 276,769, Robinhood Chain 297,197 (LTH) and 306,346 (USDG). On a local EVM V5 costs about 277,000 gas (V4: about 270,000 on repeat withdrawals), so the contract itself did not get more expensive. Yet live Ethereum Sepolia reads about 417,000 to 420,000 for V4 and V5 alike, well above the 268,494 recorded below, and we do not know why. Until a controlled re-measurement (two consecutive withdrawals per network), do not treat the L1-versus-L2 comparison below as a current claim.

> **Update 2026-11-02.** The V3/V4 and V5 figures in this file are historical: every pool before V7 is deprecated since 27 October 2026 (`THREAT-MODEL.md` §8.0), and the external testnets are no longer developed. Current gas readings (V8 and V7 on the Latheon test chain, execution and total with the parent-chain data charge) are in `docs/testnet.md`, "Measured gas"; the 268,494-gas withdrawal below is a V3/V4 reading on Ethereum Sepolia and not a figure for the current pools. Proof-generation time below was measured on `withdraw_v2`; for the current circuit, `withdraw_v5`, the only recorded figure is about 0.6 s per proof in Node on the test server (`docs/loadtest-2026-10-31-throughput.md`); a browser measurement on a named device is still open (`ROADMAP.md`).

> **Update 2026-10-10.** Ethereum Sepolia activated the Glamsterdam upgrade on 6 October 2026. Its EIP-8037 prices new state (deployed code, new accounts, new storage slots) at 1,530 gas per byte, several times the earlier cost, so Ethereum Sepolia readings taken after that date are not comparable with older ones, with mainnet or with L2 testnets. This explains the 10.39M-gas router deployment (`docs/distribution-pool-deployments.md`). It does not explain the V5 withdrawal reading above, which was taken before the upgrade.

# Latheon — Gas & Cost Benchmark

Compiled from real, already-confirmed transactions on Sepolia — not estimates or simulations. Every number can be independently verified against the actual transaction hash in the project's deployment history.

## Deployment (one-time cost)

| Contract | Gas | Notes |
|---|---|---|
| PoseidonT3 (hashing library) | 5,240,848 | The most expensive deploy — a large library of hashing constants |
| LatheonShieldedPoolV3 | 1,832,746 | |
| LatheonShieldedPoolV4 | 1,832,722 | Nearly identical to V3 — confirms the on-chain logic itself didn't change |
| Groth16Verifier (withdrawal) | ~394,000–654,000 | Varies with the specific circuit's complexity |
| LatheonFaucet | 654,691 | |

## User operations (what actually gets paid, per action)

| Operation | Gas | Source |
|---|---|---|
| **Approve** (LatheonToken) | 46,963–52,179 | Minor variance from cold/warm storage slots |
| **Deposit** (V3, on-chain Merkle tree) | 348,486 | Confirmed real transaction |
| **Withdraw** (V3) | 268,494 | Confirmed real transaction |
| **Withdraw** (V4, spend/view key split) | 268,494 | **Identical to V3** — splitting the secret into spendKey/viewKey adds zero extra cost at withdrawal; the entire difference lives in the circuit, not the contract |
| **Faucet claim** | 63,961 | Confirmed real transaction |

## The headline finding worth using in docs/pitch materials

**Structured selective disclosure (V4) does not cost the user anything extra at withdrawal** — 268,494 gas for both V3 and V4. Stronger privacy came at zero price increase for the end user.

## In dollar terms (approximate, using the actual gas price from these transactions, ~2.6 Gwei)

At the gas price seen in our own transactions (~2.64 Gwei) and an approximate ETH price:
- Withdraw (268,494 gas × 2.64 Gwei) ≈ 0.000709 ETH per transaction

**Important caveat:** this reflects Sepolia's gas price at the time these transactions were made. Ethereum mainnet gas prices can be substantially higher during periods of network congestion — this figure should not be used as a mainnet cost projection without recalculating against mainnet's actual gas price at deployment time.

---

## Proof generation time (off-chain, measured — not a gap anymore)

Measured directly, using the timing instrumentation added to `tools/zk-toolkit.html` (`performance.now()` around `snarkjs.groth16.prove()`), on the `withdraw_v2.circom` circuit (2,689 non-linear constraints, 18 private inputs — the more complex of our two withdrawal circuits, and the more representative one for real-world use):

**Proof generation: 0.44 seconds.**

This ran using a previously saved `.zkey` (no fresh trusted setup needed — see the "save your .zkey" tip in `DEPLOYMENT-CHECKLIST.en.md`), in-browser, on ordinary consumer hardware — not a specialized proving server. Combined with the on-chain costs above, the full user-facing wait between "click withdraw" and "proof ready to submit" is well under a second, before the wallet confirmation step.
