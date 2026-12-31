# Latheon Pay (ETHChiangmai, 26-27 December 2026)

Private QR payment on Latheon's V8.1 pools (nine sizes, 10000 to 1 LTH). Money left in the V8 pools can still be spent: it is used first, and one payment uses one generation of pools. Testnet only: LTH has no value, the keys are development keys, nothing here is audited.

- **Shop** (`shop.html`): enter a price, show a QR code. Every order has its own receiving address.
- **Buyer** (`index.html`): scan the code, see the fixed price, pay from private notes. The phone makes the zero-knowledge proofs.
- **Check** (`check.html`): an accountant shows a one-time code; the buyer (zero-knowledge proof, `disclose_link`) or the shop (signature of the order's own address) proves that one payment. The price, shop and time are read from the chain.
- **Contract** (`../contracts/LatheonPayRouter.sol`): pays the shop exactly the price and returns the change as new private notes, in one transaction.
- **Sender** (`src/sender.js`, a Netlify function, built from `src/function.mjs`): puts the payment on chain, so the buyer needs no coins and no visible address. It cannot change the shop, the price or the change.

**Change:** it stays under the master key whose notes pay (the one that pays the most, if several do), so that key alone finds it, here and in the demo. Until 30 December 2026 it went to the first key of the wallet. With several keys the wallet lists how much each one holds.

**Closing the shop's day** (`src/closing.js`, button "Collect the revenue"): every paid order deposits its own money into the V8.1 pools from its own address, all under one new master key. The page signs all deposits at once; the relayer (`l2-eval-ci`, `POST /relay/api/shopDeposits`) sends each at its own random moment (8 hours by default) and adds the gas money, so whole prices reach the pools and the phone can be switched off. The relayer cannot change a deposit. The key of the day works in the demo and in the wallet.

**Sales report** (Z report): all orders in number order, unpaid ones too, revenue, tax inside the price, what went to the pools, the fingerprint of the report before, the shop's signature. It has no key in it. `check.html` checks report files against the chain and one after another. Countries are entries in `src/report-templates.js`; today there is one, a test. **It is not a fiscal document.**

What closing does not hide: the relayer sees the orders of one shop together and the shop's IP address. An observer sees each order's address deposit the same amount it was paid; if one shop is the only one closing that night, its orders are easy to group. The report itself links them, so it is for the accountant, not for publishing.

**One-time payer key (V2, `contracts/LatheonPayRouterV2.sol`, deployed on the test chain on 27 December 2026: `0x463285e70B7d42Fda58c890ce3D724e90353E057`, block 27566, 362,883,264 gas, tx `0xb11ff9b32a6a924e3bf22fdab3716fc5e879a44a683a86be54f85416cc363ea0`):** the wallet makes a new key for each payment from the master key and the order, and its address is bound into every proof. "I paid this" is then one signature: 131 characters for any number of notes, so it always fits one QR code, and the checker does not learn which deposits paid. It is used when `payRouterV2` and `payRouterV2Block` are set in `config.json`; payments made through the first contract keep their longer proof.

**V8.1 (V3, `contracts/LatheonPayRouterV3.sol`, deployed on the test chain on 29 December 2026: `0x9968364f15CbA73976AaB85c7169d698D3551e0C`, block 27599, 372,549,817 gas, tx `0xb768799afb21819a6df444732609dd84b1b82c3212c7ec55ed32f2dbc424b1f9`):** the same contract over the V8.1 router, for any number of pools. Its `pay()` has the same form as V2, so the wallet tells the sender which contract it means.

What stays visible: the price, the time, the size of the notes used and the change; the sender sees the buyer's IP address. The buyer's keys are kept in the browser.

```
cd test/native-v8 && npm ci && cd ../../pay && npm ci
node ../test/pay-router/run.js                 # contract V1, 29 checks (v2: 31, v3: 41)
NODE_PATH=node_modules node test/e2e.js        # whole payment, 37 checks (PowerShell: $env:NODE_PATH="node_modules")
RELAYER_JS=/path/to/l2-eval-ci/testnet/relayer/relayer.js NODE_PATH=node_modules node test/closing.js   # closing a day and paying through the relayer, 27 checks; 36 with PLAYWRIGHT_PATH
RELAYER_JS=... PLAYWRIGHT_PATH=... NODE_PATH=node_modules node test/refund.js   # refunds in a browser, 17 checks
RELAYER_JS=... PLAYWRIGHT_PATH=... NODE_PATH=node_modules node test/guest.js    # test wallets: making them, giving them out, a visitor's first payment, 18 checks
node test/i18n.js                              # every text is in English, Russian and Chinese
npm run build                                  # makes public/ and netlify/functions/
```

**Refunds** (`src/refund.js`). In "Payments" the buyer asks for a refund of all or part of one payment. The wallet makes a new one-time address and signs the request with the payer key of that payment, so the shop knows that the money goes back to the one who paid. The shop scans the code and decides. It pays that address like any order, from its own private money, and the buyer's wallet puts the coins back into the pools through the relayer. No new contract: a request is an order, so it is paid at most once, and the page refuses requests that add up to more than the price. If the day is still open, the money of that one order is put into the pools first, under the key of the open day. The sales report lists the refunds with the signed requests, and the check page compares them with the chain.

What everyone can see of a refund: a payment of that amount to a new address, and that address depositing it. The chain does not say that it is a refund. On an open day the order's own deposit comes seconds before it, so the two can be guessed to belong together. Payments through the first contract (V1, 27 December) have no payer key and cannot be returned this way. The shop's limit is kept by its page, not by a contract.

**Test wallet** (`src/buyer.js`, relayer `POST /relay/api/guest`). "Get a test wallet" gives a first-time visitor the key of one private note of 1000 LTH that was made beforehand, so no faucet, demo or browser wallet is needed. "Make a test payment" then pays 5 LTH to the shop of the same browser, where the visitor can see the sale, return the money or close the day. The server made the key and knows it: whoever runs the server can see when that note is spent and could spend it. The page therefore makes a key of its own in the browser, and the change of the first payment goes under it. Limits: 3 test wallets per address and day, 200 a day in all.

**Speed.** The proof is made while the buyer looks at the price, so "Pay" only sends it. The relayer next to the chain (`POST /relay/api/pay`) sends the payment and answers when it is in a block; the site's own sender is the spare way. The page reads all pools with one request for events and one for the counters, keeps what it read (`localStorage`) and later asks only for new blocks; the pools' own counters are checked every time, and a list that misses a deposit is refused. A shop can ask for 1 to 100,000 LTH: that is this page's own limit, the contract has none.

The sender needs `SENDER_KEY`, a throwaway testnet key with a little LTH, in the site's environment variables.
