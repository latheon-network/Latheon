#!/bin/sh
# Build a Stylus contract crate and post-process the wasm for Nitro:
# lower bulk-memory ops (Stylus rejects the DataCount section), optimise for size, strip.
set -e
crate="$1"; out="$2"
cd "$crate"
cargo build --release --target wasm32-unknown-unknown -q
W=$(ls target/wasm32-unknown-unknown/release/*.wasm | head -1)
F="--enable-sign-ext --enable-mutable-globals --enable-nontrapping-float-to-int --enable-multivalue"
wasm-opt $F --enable-bulk-memory --enable-reference-types --llvm-memory-copy-fill-lowering -Oz --strip-debug --strip-producers "$W" -o "$out.tmp"
wasm-opt $F -Oz "$out.tmp" -o "$out"
rm -f "$out.tmp"
python3 -c "import brotli,sys; d=open('$out','rb').read(); print('$out', 'wasm', len(d), 'brotli', len(brotli.compress(d, quality=11, lgwin=22)))"
