# Stage 1: the post-quantum Latheon statements on Plonky3

**Not for use.** Not reviewed, not audited, not connected to any contract. Plan: [`docs/pq-stage1-plan.md`](../../docs/pq-stage1-plan.md); results: [`docs/pq-design.md`](../../docs/pq-design.md) §7.

One AIR (`src/air.rs`) carries three statements with the V8.1 rules: withdrawal (`withdraw_v7`), disclosure
(`disclose_v2`) and receipt (`disclose_link_v2`). `src/encode.rs` turns the contract-side Keccak values
(`ctx`, `extDataHash`) into field elements; `src/codec.rs` writes the compact LPQ1 proof that `pq/verifier`
reads; `src/inner.rs` is the recursion-friendly configuration for aggregation (`docs/pq-aggregation.md`).

```
cargo test --release                       # statements, encodings, vectors, generated verifier constants
cargo run --release --bin bench            # sizes and times, both configurations
cargo run --release --bin calldata -- DIR  # calldata for pq/stylus-verifier
python3 tools/encodings.py > vectors/encodings.json   # independent reference (eth-abi, eth-hash)
RUSTFLAGS="-C target-feature=+simd128" cargo build --release --lib --target wasm32-unknown-unknown
node wasm/prove.mjs target/wasm32-unknown-unknown/release/latheon_pq.wasm
```

Since stage 3 the wasm build also exports `prove_lpq1` (the on-chain format), `hash_digests`, `keccak` and
`keccak_limbs`, which `pq/sdk` uses. `src/keys.rs` (27 December 2026) derives the notes of a master key with
`TAG_KEY` = 6, wallet side only: no statement, circuit or contract uses it, and `hash_digests` accepts it only
so that the SDK can derive keys. Vectors: `vectors/master.json`; the inputs also in `vectors/encodings.json`
(`noteKeyInput`, from eth-abi).

Plonky3 is pinned to `0d80373`. `sample` uses fixed seeds; real keys and proof seeds come from the operating
system's generator (`crypto.getRandomValues` in the browser).
