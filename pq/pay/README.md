# Latheon Pay for the hybrid pools (V9 step 5)

**Local test chain only.** Not deployed, not reviewed, not audited, not for real funds. Today's pages in `pay/` are not changed; their style,
languages and camera are used as they are.

- **Wallet** (`index.html`): a test wallet, or one key (`lkey1-...`); pay by QR code, payments, ask for money back, join small notes.
  The server knows the key of a test wallet, so its money moves to a key made in the browser at once.
- **Shop** (`shop.html`): one key for the whole shop, saved before the first sale; the price, the QR code, orders, refunds. The shop receives
  private notes in the payment itself, so there is nothing to collect at the end of a day.
- A QR code carries a 32-byte secret and the price. The signed order lies at the relayer, encrypted with that secret: the
  relayer sees neither the price nor which notes are the shop's. It still sees the sizes of all notes of a payment and the IP addresses.
- The order is checked and both proofs of every note are made while the buyer reads the price. The STARK is made in a worker.

```
PAY_MODULES=../../pay/node_modules node build.js
PAY_MODULES=... PLAYWRIGHT_PATH=... node test/pages.mjs      # both pages in a browser with real proofs, 22 checks; SHOTS=dir keeps pictures
PAY_MODULES=... SERVE=1 PORT=8099 node test/pages.mjs        # leaves the pages running on this computer, to try by hand
node test/texts.js                                           # every text in Russian, Chinese and Vietnamese
```
The contracts come from `pq/pool/build` (`tools/build.sh`), the prover from `pq/latheon-pq`.

**Not done yet:** the sales report and closing the day, proving one payment to an accountant and the page that checks it, the demo, proofs of several
notes in parallel, a run on Nitro and on phones.
