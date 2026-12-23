# Stage 3: the post-quantum demo

**Not for use.** A local page over `pq/sdk` for a local Nitro dev chain. Not on the site, not on the test
chain; the hackathon's QR demo stays on V8.

`index.html` and `app.js`: connect a wallet (or, on the dev chain only, a dev key), create a note and save it
before depositing, withdraw through the relayer or from the wallet with a proof made in the browser, check a
note, make a disclosure or a receipt for an auditor's code and check it as the auditor.

```sh
pq/demo/serve-local.sh          # deploys fresh contracts, starts a relayer, serves http://127.0.0.1:8080/demo/
node pq/demo/test/page-smoke.mjs /tmp/pq-local.json   # the page's own script in Node, stand-in DOM
```

`serve-local.sh` needs the dev chain, the stage 2 programs and the wasm prover (see `pq/sdk/README.md`).

`test/page-smoke.mjs` runs `app.js` unchanged with a minimal stand-in for the page and clicks through:
dev key, note shown before the deposit and the deposit button off until "I saved the note", deposit,
withdrawal through the relayer and from the wallet (recipient paid), note shown as withdrawn, a receipt made
and checked as auditor, another auditor's code refused, a damaged note refused. It does not check layout or a
real browser: this environment has none. Proving in a real browser and on a phone is still to be measured.
