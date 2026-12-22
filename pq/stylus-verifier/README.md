# Stage 1: `pq/verifier` as a Stylus program (measurement only)

**Not for use.** Not reviewed, not audited, not connected to any pool. A raw Stylus program (no SDK) around
[`../verifier`](../verifier), so that size and gas can be measured with the chain's default limits.

Since stage 2 the program has a Solidity ABI: `verifyProof(uint8 statement, uint32[] publicValues, bytes proof)
returns (bool)` (statement 1 withdrawal, 2 disclosure, 3 receipt). Malformed arguments give false; any other
function, or a call with value, reverts. This is the verifier the registry of [`../pool`](../pool) names.
Keccak-256 runs as the chain's `native_keccak256`. (Stage 1 measured it with a raw format, statement | n |
values | proof; `tools/measure.py` still reads files in that format and ABI-encodes them.)

```sh
RUSTFLAGS="-C target-cpu=mvp -C link-arg=--compress-relocations" cargo build --release --target wasm32-unknown-unknown
node tools/wasm-info.mjs target/wasm32-unknown-unknown/release/latheon_pq_stylus_verifier.wasm program.wasm.br

# Local Nitro dev chain, default limits (nothing raised)
docker run -d --name nitro-dev --network host mirror.gcr.io/offchainlabs/nitro-node:v3.13.0-b72783f \
  --dev --http.addr 0.0.0.0 --http.port 8547 --http.api=net,web3,eth,debug,arb --http.vhosts='*'
python3 -I tools/chain.py deploy program.wasm.br        # needs only eth-hash
(cd ../latheon-pq && cargo run --release --bin calldata -- /tmp/calldata 3)
python3 -I tools/measure.py ADDRESS /tmp/calldata/*.bin
```

Results of 22 December 2026 (`results/gas-2026-12-22.jsonl`, nitro-node v3.13.0, dev chain):

| | Value |
|---|---|
| Program, wasm | 39,730 bytes (limit 128 KB) |
| Program, brotli | 15,317 bytes (one 24 KB fragment, no ArbOS upgrade or raised limit) |
| Activation | 5.0 M gas |
| Calldata per proof | 57-60 KB |
| L2 gas per verification | 2.02-2.06 M, of which calldata 0.92-0.95 M and execution 1.08-1.09 M |
| Stage 0, Plonky3's own verifier (patched) | 4.66 M L2 gas, 239 KB program, limits raised |
