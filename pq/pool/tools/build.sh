#!/bin/sh
# Builds the three Stylus programs of stage 2 into pq/pool/build/: pool, registry, verifier (wasm and brotli).
# No bulk-memory ops (target-cpu=mvp), as stage 1.
set -e
cd "$(dirname "$0")/.."
mkdir -p build
# --compress-relocations: core is prebuilt with reference-types, and wasm-ld otherwise pads call_indirect's table
# index to five bytes, which Stylus's validator refuses ("zero byte expected").
export RUSTFLAGS="-C target-cpu=mvp -C link-arg=--compress-relocations"
for p in pool registry; do
  cargo build --quiet --release --target wasm32-unknown-unknown --features "$p" --lib
  cp target/wasm32-unknown-unknown/release/latheon_pq_pool.wasm "build/$p.wasm"
done
(cd ../stylus-verifier && cargo build --quiet --release --target wasm32-unknown-unknown)
cp ../stylus-verifier/target/wasm32-unknown-unknown/release/latheon_pq_stylus_verifier.wasm build/verifier.wasm
for p in pool registry verifier; do
  printf '%s ' "$p"; node ../stylus-verifier/tools/wasm-info.mjs "build/$p.wasm" "build/$p.wasm.br"
done
