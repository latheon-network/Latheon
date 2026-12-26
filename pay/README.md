# Latheon Pay (ETHChiangmai, 26-27 December 2026)

Private QR payment on Latheon's V8 pools. Testnet only: LTH has no value, the keys are development keys, nothing here is audited.

- **Shop** (`shop.html`): enter a price, show a QR code. Every order has its own receiving address.
- **Buyer** (`index.html`): scan the code, see the fixed price, pay from private notes. The phone makes the zero-knowledge proofs.
- **Check** (`check.html`): an accountant shows a one-time code; the buyer (zero-knowledge proof, `disclose_link`) or the shop (signature of the order's own address) proves that one payment. The price, shop and time are read from the chain.
- **Contract** (`../contracts/LatheonPayRouter.sol`): pays the shop exactly the price and returns the change as new private notes, in one transaction.
- **Sender** (`src/sender.js`, a Netlify function, built from `src/function.mjs`): puts the payment on chain, so the buyer needs no coins and no visible address. It cannot change the shop, the price or the change.

What stays visible: the price, the time, the size of the notes used and the change; the sender sees the buyer's IP address. The buyer's keys are kept in the browser.

```
cd test/native-v8 && npm ci && cd ../../pay && npm ci
node ../test/pay-router/run.js                 # contract, 29 checks
NODE_PATH=node_modules node test/e2e.js        # whole payment, 21 checks (PowerShell: $env:NODE_PATH="node_modules")
node test/i18n.js                              # every text is in English, Russian and Chinese
npm run build                                  # makes public/ and netlify/functions/
```

The sender needs `SENDER_KEY`, a throwaway testnet key with a little LTH, in the site's environment variables.
