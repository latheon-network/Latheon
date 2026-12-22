# Post-quantum version: stage 0 code

Measurement code for choosing the proof stack, 22 December 2026. Not reviewed, not audited, not
for real funds. Results and the recommendation: [`docs/pq-design.md`](../docs/pq-design.md).

| Folder | What it is |
|---|---|
| [`spike-plonky3/`](spike-plonky3) | The withdrawal circuit with the V8.1 rules on Plonky3: 103 proven bits, 65 KB proofs, proving time native and in WebAssembly (§2-§4 of the design document). This is the design to carry into stage 1. |
| [`latheon-pq/`](latheon-pq) | Stage 1: withdrawal, disclosure and receipt with the V8.1 rules in one AIR; encodings and test vectors for the contracts; WebAssembly API; the recursion-friendly configuration for aggregation. |
| [`verifier/`](verifier) | Stage 1: our own verifier, `no_std`, no Plonky3 code, tested against Plonky3's verifier. |
| [`stylus-verifier/`](stylus-verifier) | Stage 1: that verifier as a raw Stylus program; size and gas on a local Nitro chain. Since stage 2 it has a Solidity ABI. |
| [`pool/`](pool) | Stage 2: the pool (V8.1 rules, Poseidon2 tree) and the timelocked verifier registry as raw Stylus programs; native tests with real proofs and a run on a local Nitro chain. |
| [`sdk/`](sdk) | Stage 3: the SDK (no dependencies, browser and Node): notes, the pool's tree from its events, deposits, withdrawals proven in WebAssembly, the relayer client, disclosures and receipts. |
| [`relayer/`](relayer) | Stage 3: a relayer for the post-quantum pools: sends proven withdrawals from its own address; the recipient and fee are bound into the proof. |
| [`demo/`](demo) | Stage 3: a local page over the SDK (deposit, withdrawal through the relayer or a wallet, disclosure); local dev chain only. |
| [`stylus-gas-and-stwo/`](stylus-gas-and-stwo) | Gas of verification: `spike-plonky3`'s verifier and two comparison probes (a wider Plonky3 trace, Stwo) as Stylus contracts on a local Nitro chain (§6). |

The two folders answer different questions: the first measures the proof, the second measures
what it costs to check it on chain and whether Stwo would do better.
