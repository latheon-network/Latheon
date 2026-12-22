# Stage 0: gas of verification on Stylus, and Stwo (22 December 2026)

Throwaway measurement code that adds on-chain gas and a Stwo comparison to [`../spike-plonky3`](../spike-plonky3).
Not reviewed, not audited, not for real funds. Nothing here touches V8 / V8.1, `main`, the
test chain or its server. Findings: `docs/pq-design.md` §6.

| Directory | What it is |
|---|---|
| `p3probe/` | Plonky3 0.9.0-rc.2: the full V8.1-shaped withdraw statement (leaf, 20 Merkle levels, nullifier with viewKey and ctx, extDataHash bound), zero-knowledge, 9 tests |
| `stwoprobe/` | Stwo 2.3.0: the same hashing load (22 Poseidon2-shaped permutations) only, not zero-knowledge |
| `stylus-p3b/` | `../spike-plonky3`'s verifier as a Stylus contract (needs the patched Plonky3 below; build with `P3_TRUSTED_MAX_DEGREE=4`) |
| `p3b-dump/` | writes one `../spike-plonky3` proof and its public values; `--bin degree` prints the AIR's symbolic degree (4) |
| `stylus-p3/`, `stylus-stwo/` | the other two verifiers as Stylus contracts |
| `vendor/p3-uni-stark/` | Plonky3 0.9.0-rc.2 uni-stark with one patch (`p3-uni-stark.verifier.patch`): feature `trusted-degree-hint` skips the symbolic AIR analysis in the verifier |
| `vendor/plonky3-0d80373-trusted-degree-hint.patch` | the same patch for Plonky3 `0d80373` (the revision `../spike-plonky3` pins); apply it to a checkout at `vendor/plonky3-0d80373` |
| `tools/` | WASI runner for Node, Stylus build script, local-chain deploy and gas scripts |
| `results/` | raw measurements (JSON lines) |

## Reproduce

Needs Rust stable 1.97 and nightly (Stwo's prover), targets `wasm32-wasip1` and
`wasm32-unknown-unknown`, Node 22, Binaryen `wasm-opt` 131, Docker, Python 3 with `web3` and `brotli`.

```sh
# Plonky3: tests, native bench, WASM bench (Node's V8, single thread)
cd p3probe && cargo test --release && cargo run --release --bin bench
cargo build --release --target wasm32-wasip1 --bin bench
node ../tools/run-wasi.mjs target/wasm32-wasip1/release/bench.wasm .

# Stwo (nightly via rust-toolchain.toml)
cd ../stwoprobe && cargo test --release && cargo run --release --bin bench
RUSTFLAGS="-C target-feature=+simd128" cargo build --release --target wasm32-wasip1 --bin bench

# Local Nitro dev chain (ArbOS as shipped in nitro-node v3.13.0)
docker run -d --name nitro-dev -p 8547:8547 offchainlabs/nitro-node:v3.13.0-b72783f \
  --dev --init.dev-max-code-size=262144 --http.addr 0.0.0.0 --http.api=net,web3,eth,debug --http.vhosts='*'
# Put the public Nitro dev-mode key in /tmp/devkey (it is the chain owner on --dev chains).
python3 tools/chain.py maxsize 524288          # both verifiers exceed the 128 KB wasm limit, see pq-design.md
tools/build-stylus.sh stylus-p3 /tmp/p3v.wasm
python3 -c "import sys; sys.path.insert(0,'tools'); from chain import *; print(deploy_stylus('/tmp/p3v.wasm'))"
python3 tools/measure.py plonky3 <address> p3probe b4-q21,b4-q21-a3,b5-q17-a3 3,4,5   # proof files from the bench
```
