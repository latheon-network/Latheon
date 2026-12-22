# Post-quantum version: stage 0 code

Measurement code for choosing the proof stack, 22 December 2026. Not reviewed, not audited, not
for real funds. Results and the recommendation: [`docs/pq-design.md`](../docs/pq-design.md).

| Folder | What it is |
|---|---|
| [`spike-plonky3/`](spike-plonky3) | The withdrawal circuit with the V8.1 rules on Plonky3: 103 proven bits, 65 KB proofs, proving time native and in WebAssembly (§2-§4 of the design document). This is the design to carry into stage 1. |
| [`stylus-gas-and-stwo/`](stylus-gas-and-stwo) | Gas of verification: `spike-plonky3`'s verifier and two comparison probes (a wider Plonky3 trace, Stwo) as Stylus contracts on a local Nitro chain (§6). |

The two folders answer different questions: the first measures the proof, the second measures
what it costs to check it on chain and whether Stwo would do better.
