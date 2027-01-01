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

## Payments V3 (`pay.mjs`)

The relayer's side of [`docs/pq-payments-v3-design.md`](../../docs/pq-payments-v3-design.md), as a module: a mailbox for signed
orders, `pay` (checks everything, keeps the proofs, fronts the money), published proofs, and `tick`, which finishes
payments, defends challenged claims and takes the money back after the window. **`tick` must run every few minutes:** a
challenge nobody answers within the defence window (18 hours) costs the stake. It does not watch other relayers.

`withdraw` takes claims on notes of one pool to ordinary addresses, checks both proofs of each, keeps them, and pays from the vault. `move` sends a move of V8 and V8.1 notes
(`contracts/LatheonMoveV9.sol`, option `mover`); it risks only gas. Both share the limits of `pay` and are checked by `pq/sdk/test/move.mjs`.

HTTP (`handler`): `POST /withdraw`, `POST /move`, `POST /orders`, `GET /orders/{hash}`, `POST /pay`, `GET /claims/{id}.json`, `GET /status`.

- `node pq/relayer/pay-test.mjs`: 40 checks against a stand-in chain (refusals, two wallets at once, a lost answer, a
  failed second transaction, restart, defence, settlement, HTTP).
- `pq/sdk/test/e2e-pay-relayer.mjs`: shop, buyer and relayer over HTTP on local Nitro with real proofs. The first
  run found that the relayer read the pools' note sizes in the smallest unit and refused every order (the stand-in chain
  gave whole coins; it now answers as real pools do). Run of the corrected code: all 13 checks passed, and all 16 on 1 January 2027 with the joining of small notes added; 37 paid from a note
  of 50 in 0.5 s after sending, 41 new notes in two transactions in 1.1 s, refusals in 12-33 ms with nothing sent
  (`pq/pool/results/e2e-pay-relayer-2026-12-31.jsonl`; the `-relayer-patched` file is the first, diagnostic run).

Not reviewed, not audited, not deployed, not for real funds.
