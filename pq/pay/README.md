# Latheon Pay for the hybrid pools (V9 step 5)

**Test network only.** Not reviewed, not audited, not for real funds. The contracts and the relayer run on the test chain since 2 January 2027; the pages are ready to upload and not published
yet. Today's pages in `pay/` are not changed; their style, languages and camera are used as they are.

- **Wallet** (`index.html`): a test wallet, or one key (`lkey1-...`); pay by QR code, payments, ask for money back, join small notes.
  The server knows the key of a test wallet, so its money moves to a key made in the browser at once.
- **Deposit, withdraw, move old money** (on the wallet page; this is the demo of V9). A deposit from MetaMask or another browser wallet, 24 notes at most. A withdrawal
  to an ordinary address that needs no coins: the relayer sends it and pays at once; change is made first when the notes do not fit. Money of a V8 or V8.1
  key, or one such note, moves here in transactions of up to 16 notes and never touches an address of the owner. Older keys (V7 and before) stay with the old demo.
- **Shop** (`shop.html`): one key for the whole shop, saved before the first sale; the price, the QR code, orders, refunds. The shop receives
  private notes in the payment itself, so there is nothing to collect at the end of a day.
- **Goods, basket, receipt.** The shop keeps a list of goods in its browser, fills a basket and shows one QR code for the total. The goods are
  part of the order the shop signs, so the buyer sees them before paying and holds a signed receipt afterwards, on the screen and as a file.
- **Closing the day** moves no money. It makes the sales report: every order since the last one with its receipt, goods sold, refunds, tax
  inside the price; as a page and as a table with a line for each item. Order numbers follow one another, a report names the fingerprint of
  the one before, and each report is signed.
- **Check** (`check.html`): an accountant checks reports against the chain without any access to the shop, and one payment proven by the
  buyer or the shop with a code made for this person only; the receipt comes with it.
- **Marketplace** (`market.html`): goods of several shops in one basket, one QR code, one payment. Every shop has its money at once and signs its
  own receipt; refunds and proofs are per shop. A shop gives the marketplace a *book* (a link that works for a day): its goods and 30 future orders with
  commitments that only receive and the secrets that sign those orders. The marketplace cannot spend and does not see other sales. The shop takes
  the list of sales back for its receipts and report; orders still in a book are named in the report.
  What a dishonest marketplace could do: put its own notes into an order instead of the shop's. The buyer cannot see that at once; the shop misses a sale, and the
  buyer's order, signed with the shop's pair, proves it. A commission for the marketplace is not built. This page keeps the tills in the browser; a real one would run them
  on its server.
- What only the browser keeps: the list of goods, receipts, orders' goods and reports. The key alone brings back the money, not the receipts.
- A QR code carries a 32-byte secret and the price. The signed order lies at the relayer, encrypted with that secret: the
  relayer sees neither the price nor which notes are the shop's. It still sees the sizes of all notes of a payment and the IP addresses.
- The order is checked and both proofs of every note are made while the buyer reads the price. The STARK is made in a worker.

```
PAY_MODULES=../../pay/node_modules node build.js
PAY_MODULES=... PQ_WASM=... node site.js                     # the same with the test chain's addresses and the headers: public/ is what is uploaded to Netlify
PAY_MODULES=... PQ_WASM=... node site.js --with-v8           # for latheon-pay.netlify.app: the pages of V8.1 (pay/) too, in v8/
PAY_MODULES=... PQ_WASM=... PLAYWRIGHT_PATH=... node test/live.mjs   # opens it against the live chain, takes a test wallet, pays (workflow "V9 pages, live check")
PAY_MODULES=... PLAYWRIGHT_PATH=... node test/pages.mjs      # all pages in a browser with real proofs, 50 checks (also needs `npm ci` in pq/sdk/test/evm); SHOTS=dir keeps pictures
PAY_MODULES=... SERVE=1 PORT=8099 node test/pages.mjs        # leaves the pages running on this computer, to try by hand
node test/texts.js                                           # every text in Russian, Chinese and Vietnamese
```
The contracts come from `pq/pool/build` (`tools/build.sh`), the prover from `pq/latheon-pq`.

**Not done yet:** a commission for a marketplace, a withdrawal without the relayer on the page (the wallet has `withdrawTx`), a run of these pages on phones.

**The previous version beside it** (`src/before.js`). Keys and orders of the V8.1 pages live in the browser's storage of latheon-pay.netlify.app, so those pages stay at the same address, in `v8/`. The V9 wallet notices old keys in the browser and moves their money with one press; old links and QR codes open the page that understands them; a shop with old orders sees the way to them. Nothing of the old storage is changed. In `v8/` payments go through the relayer only: the spare sender (a Netlify function with `SENDER_KEY`) is not part of this site.
