# Stage 3: the relayer for the post-quantum pools

**Not for use.** Not reviewed, not audited, run on a local Nitro dev chain only. The test chain's relayer
(in `latheon-network/l2-eval-ci`) is not touched.

[`server.mjs`](server.mjs) sends a user's proven withdrawal from its own address and pays the gas, so the user
needs no coin and their wallet does not appear in the withdrawal. Node 22, `node:http`, no dependencies; it
uses `pq/sdk` for every encoding.

```sh
RELAYER_KEY=0x... node relayer/server.mjs CONFIG.json
# CONFIG: { "rpc": "http://127.0.0.1:8547", "port": 8611, "wasm": "latheon-pq/target/.../latheon_pq.wasm",
#           "pools": [{ "address": "0x...", "minFee": "0", "deployBlock": 0 }], "perIpPerDay": 50 }
```

| Endpoint | |
|---|---|
| `GET /info` | chain, the relayer's address, its pools with denomination and minimum fee |
| `POST /withdraw` | `{ pool, root, nullifier, ext: { recipient, relayer, fee, paymentRef, destChainId }, proof }`; answers `{ hash, status, gasUsed }` once the transaction is mined |

What it cannot do: change the recipient, the fee, the payment reference or the destination. They are in
`extDataHash`, which the proof binds; a changed field makes the pool refuse the proof (tested).

What it refuses before spending gas: an unknown pool; a proof that does not name this relayer; a fee below its
minimum or above the denomination; another destination chain; anything but an LPQ1 withdrawal proof; a body
over 200 KB; a withdrawal already being sent; anything the pool would refuse (an `eth_call` first, and again
just before sending). It sends one transaction at a time, so nonces never clash.

What it sees: the recipient, the fee, the time and the client's IP address, as the V8 relayer does. It logs
none of the IP or recipient: only time, pool, transaction and status. The daily limit per IP keeps a salted
hash in memory. Behind a reverse proxy, the limit sees the proxy's address.

Open: the key is a raw key in the environment, signed by the SDK's local-only `devKeySigner`; a real
deployment needs a proper signer and key storage. One withdrawal at a time is slow (as `ROADMAP.md` notes for
V8). No batch, which waits for aggregation (`docs/pq-aggregation.md`).
