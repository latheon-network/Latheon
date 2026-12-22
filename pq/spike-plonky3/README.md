# Stage 0: a post-quantum withdrawal on Plonky3 (measurement only)

**Not for use.** Not reviewed, not audited, not connected to any contract, parameters not final. Results and open points: [`docs/pq-design.md`](../../docs/pq-design.md).

The circuit (`src/air.rs`) follows the V8.1 withdrawal: membership in a 20-level tree, a nullifier that depends on `spendKey`, `viewKey` and `ctx`, and `extDataHash` bound to the proof. Proofs are hiding (zero-knowledge) FRI STARKs over KoalaBear with Keccak-256 trees. No elliptic curve, no trusted setup.

```
cargo test                  # 9 tests: constraints, forgeries, binding of public values
cargo run --release         # the table in docs/pq-design.md
```

WebAssembly, in Node (needs the `wasm32-unknown-unknown` target):

```
RUSTFLAGS="-C target-feature=+simd128" cargo build --release --lib --target wasm32-unknown-unknown
node wasm/measure.mjs target/wasm32-unknown-unknown/release/latheon_pq_spike.wasm
```

Plonky3 is pinned to commit `0d803737b681774186cd283b1fd2d8e493655c82`. `sample_witness` uses fixed seeds so that runs can be repeated; real keys and proof seeds must come from the operating system's random generator.
