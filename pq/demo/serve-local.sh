#!/bin/sh
# Serves the post-quantum demo against a LOCAL Nitro dev chain, with a local relayer.
#   1. docker run ... nitro-node --dev ... --http.corsdomain='*'   (see pq/pool/README.md)
#   2. (cd pq/pool && tools/build.sh); build pq/latheon-pq for wasm (pq/latheon-pq/README.md)
#   3. pq/demo/serve-local.sh   then open http://127.0.0.1:8080/demo/
# Deploys fresh contracts each time. Nothing here touches the test chain or its server.
set -e
cd "$(dirname "$0")/.."
WASM=latheon-pq/target/wasm32-unknown-unknown/release/latheon_pq.wasm
cp "$WASM" demo/latheon_pq.wasm
RELAYER_KEY=$(node -e "console.log('0x'+require('crypto').randomBytes(32).toString('hex'))")
export RELAYER_KEY
RELAYER_ADDR=$(node --input-type=module -e "
import * as sdk from './sdk/src/index.js'; import {readFileSync} from 'node:fs';
const p = await sdk.loadProver(readFileSync('$WASM'));
console.log(sdk.devKeySigner(process.env.RELAYER_KEY, null, p.keccak.bind(p)).address)")
python3 -I sdk/tools/deploy-local.py /tmp/pq-demo-deployments.json "$RELAYER_ADDR" > /dev/null
node --input-type=module -e "
import {readFileSync, writeFileSync} from 'node:fs';
const d = JSON.parse(readFileSync('/tmp/pq-demo-deployments.json'));
writeFileSync('demo/config.json', JSON.stringify({ rpc: d.rpc, relayer: 'http://127.0.0.1:8611', wasm: './latheon_pq.wasm', pools: d.pools }, null, 2));
writeFileSync('/tmp/pq-demo-relayer.json', JSON.stringify({ rpc: d.rpc, port: 8611, wasm: '$WASM', pools: d.pools.map((p) => ({ ...p, minFee: '0' })) }));"
node relayer/server.mjs /tmp/pq-demo-relayer.json &
RELAYER_PID=$!
trap 'kill $RELAYER_PID' EXIT INT TERM
echo "demo: http://127.0.0.1:8080/demo/  (dev chain key for the page: see pq/pool/tools/chain.py, DEV_KEY)"
python3 -m http.server 8080 --bind 127.0.0.1
