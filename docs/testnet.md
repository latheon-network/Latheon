# Latheon test chain

Latheon's own test chain: an Arbitrum Orbit chain that settles to Arbitrum Sepolia, with **test LTH as its gas coin**. The pools and the distribution router run on it in their native-coin form: you deposit LTH itself, with no approval step, and a withdrawal to an empty address leaves that address with LTH it can pay gas with.

**Current generation: V8.1** (circuits `withdraw_v7`, `disclose_v2`, `disclose_link_v2`): nine pools of 10000 / 5000 / 1000 / 500 / 100 / 50 / 10 / 5 / 1 LTH and a router, deployed 29 December 2026. Their addresses are in the [V8.1 table](#current-contracts-v81) below and, machine-readable, in [`sdk/deployments.json`](../sdk/deployments.json) (entries with version `v8.1-native` / `v8.1`). **Deposit into V8.1.**

**V8 is superseded** (`"supersededBy": "v8.1"`): the demo no longer deposits into it, its notes can be withdrawn, or spent in Latheon Pay, which uses the V8.1 pools for everything new.

**V7 is closed for deposits** in our interface since 25 November 2026 (`"frozen": true`). It is not forgeable (it has the circuit fix of 27 October); V7 notes can be withdrawn, or moved to V8.1 with the demo's "Move to V8.1".

**The older V5 and V6 sets on this chain are deprecated and forgeable.** Every circuit before V7 let a crafted proof withdraw without a deposit (STATUS §7, THREAT-MODEL §8.0). Our demo no longer deposits into them, but their contracts have no pause and still accept deposits from any other client, so a deposit made there can be taken by anyone. They stay listed only so notes already in them can be withdrawn; `deployments.json` marks them `"frozen": true, "forgeable": true`. If you hold such a note, withdraw it; never make a new deposit there.

**Testnet only. No audit. Test LTH has no value.** Read [Limits](#limits) before relying on anything here.

## Connect

| | |
|---|---|
| Network name | Latheon Testnet |
| Chain ID | 60531373273 (`0xe17f374d9`) |
| RPC | https://rpc.testnet.latheon.xyz |
| Currency | LTH (test), 18 decimals |
| Block explorer | https://explorer.testnet.latheon.xyz |
| Faucet | https://explorer.testnet.latheon.xyz/faucet |
| Demo | https://latheon.xyz/demo (network "Latheon Testnet", listed first; the V8.1 pools are the default, V8 is shown as closed and V5/V6/V7 as frozen) |
| Bridge | https://latheon.xyz/bridge (test LTH between Arbitrum Sepolia and this chain) |
| Settles to | Arbitrum Sepolia (421614), Rollup mode |

The demo adds the network to your wallet when you connect. To add it by hand, use the values above. The chain is also listed in the public chain registry `ethereum-lists/chains` as `eip155-60531373273` (merged 21 November 2026), which chainid.network and chainlist.org read, and in Blockscout's Chainscout list of explorers (`blockscout/chainscout` PR #334, merged 30 November 2026). Contract source verification also works through [Sourcify](https://sourcify.dev) (chain supported since December 2026; `sourcifyeth/sourcify-chains` PR #206). A small `Storage` test contract at `0x50e8fC316991d642aB3Fe82F36183f7b10b686Ee` exists only for Sourcify's automated chain tests; it is not part of Latheon.

**Getting test LTH:** the faucet gives 300 LTH per address once a day (up to three claims a day from one IP address, since mobile carriers put many people behind one address; at most 300,000 LTH a day in total; not to an address that already holds 300 LTH or more). Raised from 100 LTH and 50,000 a day on 14 November 2026, for the testnet quests; claims per IP raised from one to three on 15 November 2026 (`latheon-network/l2-eval-ci` commit `96daebb`). That covers many deposits and withdrawals: on this chain a transaction costs a small fraction of one LTH.

## Try it

1. Open the faucet, paste your address, receive 300 LTH.
2. Open the demo, pick **Latheon Testnet**, connect your wallet.
3. Deposit any whole amount through the V8.1 router; save the master key (one key for the whole deposit, also for a single note). The demo offers deposits only into V8.1; the V8 entries marked "closed" and the V5/V6/V7 entries marked "frozen" are there for withdrawals of old notes.
4. Withdraw to a fresh, empty address, through the relayer (the default; no wallet needed). It receives the LTH and can use it for gas right away.
5. Optional: create a disclosure proof for an auditor and check it in the auditor tab. For a V8 or V8.1 note you can also make a receipt, which shows the auditor that note's withdrawal too.

## Bridge

The page https://latheon.xyz/bridge moves test LTH between Arbitrum Sepolia, where it is the ERC-20 token below, and this chain, where it is the gas coin. It calls the chain's own bridge contracts from your wallet; no server of ours is involved.

- **Deposit** (Arbitrum Sepolia → this chain): `approve` for exactly the amount, then `depositERC20` on the inbox. The LTH arrives at the same address here once the chain has read that Arbitrum Sepolia block; when we moved 50,000,000 LTH this way it took a few minutes, and the 10 and 100 LTH deposits made through the page on 24 October arrived in under a minute. Use an ordinary wallet: a smart-contract wallet's deposit is credited to an aliased address.
- **Withdrawal** (this chain → Arbitrum Sepolia): `ArbSys.withdrawEth` here, then, once the validator's assertion that includes it is confirmed on Arbitrum Sepolia (about two hours at today's low traffic, see *How it is run*), `Outbox.executeTransaction` there releases the token. The page lists your withdrawals, shows when one can be claimed and sends the claim; a withdrawal can also be found by its transaction hash. Both steps need gas: LTH here, a little ETH on Arbitrum Sepolia for the claim.
- **Bridging is public.** It links your Arbitrum Sepolia address to the same address here. Privacy comes from the pools (deposit, then withdraw to a new address), not from the bridge; private funding of the chain is an open question (`docs/bridge-privacy-design.md`).

Machine-readable: the `bridge` entry of this network in [`sdk/deployments.json`](../sdk/deployments.json).

### Arbitrum's own bridge (bridge.arbitrum.io)

The chain also works with the official bridge at https://bridge.arbitrum.io, added by each user in its settings; it is not in the bridge's public list (request: OffchainLabs/arbitrum-portal#637, open, no answer yet).

1. Open bridge.arbitrum.io, connect a wallet, open Settings, turn on testnet mode.
2. Paste the contents of [`docs/latheon-arbitrum-bridge.json`](latheon-arbitrum-bridge.json) (also at https://latheon.xyz/developers/latheon-arbitrum-bridge.json) into "Add Custom Arbitrum Chain" and press Add Chain. It is stored only in your browser.
3. Bridge LTH as with our page. The token bridge (ERC-20 gateways and routers on both sides) is in that file; WETH and its gateway are zero addresses because the chain's gas coin is LTH, not ETH.

Confirmed on 14 November 2026: a deposit of 1 LTH from Arbitrum Sepolia (`0xa9ced062d3078e81e6080d7535262c25975fb76dfa08c22b2dc8737310aeb05c`, `createRetryableTicket` on the inbox) arrived here within seconds (`0x3a3f3cc2201cca188ab97c0922b809f34bf9d16c3765e3ca231219579d50d36e`, block 27268); a withdrawal of 1 LTH (`0xbfad263af676944bb2d5bd4e46a0cbb5585b9265d0ca8f10a979486c5bc01c32`, block 27267) was claimed on Arbitrum Sepolia (`0xf964f260fa78cfb13108e74177578771d53e108ecd55f621eb113690326b804c`, `Outbox.executeTransaction`). The same limits apply as for our page: about two hours before a withdrawal can be claimed, and bridging is public.

## Testnet quests

https://explorer.testnet.latheon.xyz/quests checks steps for quest platforms (Zealy, Galxe): LTH received from the faucet, a deposit into a current (V8 or V7) pool or router (task `deposit`) or into V8 or V8.1 only (task `deposit-v8`, since 27 November 2026; V8.1 from the service version of 29 December 2026), and a disclosure report (tasks `report` and `report-v8`; receipts are not accepted, since they would show the withdrawal) for one deposit, made for a one-time code tied to the participant's address and for a deposit sent from that address. Withdrawals are never checked: that would require linking a deposit wallet to a withdrawal address. The service reads only public data (explorer API, RPC); it keeps the addresses with an accepted report and the time. Code: `testnet/quests` in `latheon-network/l2-eval-ci`.

## Contracts

Machine-readable, and the source of truth for addresses: [`sdk/deployments.json`](../sdk/deployments.json) (the same file as `demo/deployments.json`). If this page and that file ever differ, the file is right.

### V9, post-quantum hybrid (since 2 January 2027, no public page yet)

**Testnet only, not reviewed, not audited, development keys.** Every withdrawal needs a Groth16 and a STARK proof. Commit `0213587`, blocks 28051-28071. Relayer: `https://explorer.testnet.latheon.xyz/relay9/api` (`/status`).

| Contract | Address |
|---|---|
| Pools 50000, 10000, 5000, 1000, 500 | `0x2ac17900AF3E1D3c2a5AeB4920d65D05E54Bd618`, `0x9b85e64C9f42D0A43C20782b0CEB6ACF9A25154A`, `0xA1B9bd9caC1794DB7B09146E7C6a946bdeAfF4e7`, `0x37F8Af7b04D954E4B294f0f2ceB9f937F357dCe5`, `0x827eE574Dc3a06DE315C45024962A70B827f6a2b` |
| Pools 100, 50, 10, 5, 1 | `0x906B8c17d45Afd1E7bFE75A2a79D04DbbD883Bb3`, `0x31f88A2C86eE345E6a8da3E9a55c1e78547996aE`, `0xb1d24b101C15bAe5abc1e361957bb9C8C7A8B128`, `0x5B4545C73a70f8310c3c6d5a0ea48e23aCc175E9`, `0xc15C352796b3A3345cfe5646FeB31f0a6a0c097f` |
| Deposit router | `0x70A14482a26bd82f331E011F7A231d9fa6AbE214` |
| Payments V3 | `0xf7DA2BEb3d1E30C205B68d5Bc3F73879Cd72f129` |
| Mover of V8 and V8.1 notes | `0xCa270485915755519B9e651868b363CF8169F375` |
| Registry, STARK verifier | `0x963EDFA28Fa06653Af87e76Fcd79a756CAe74846`, `0x0BcFe0d5CB9d3cE55B9D70929f4E537e11E54FF6` |

The classic verifier and the guardian are those of V8.1. Payments and withdrawals through the relayer are paid at once from its vault; anybody can challenge them for 18 hours.

### Current contracts (V8.1)

**Deposit here.** Deployed 29 December 2026: the pools of 100, 50, 10 and 1 LTH and the verifiers in blocks 27578–27583 from Latheon commit `38cc8df`; the pools of 10000, 5000, 1000, 500 and 5 LTH, the router over all nine and the pay router in blocks 27593–27599 from `38999bb`; solc 0.8.39, optimizer 200 runs, EVM version paris. The V8 pool with two changes: a second deposit of the same commitment is refused, and the nullifier also contains the `viewKey` (circuit `withdraw_v7`; receipts `disclose_link_v2`). Commitments, tags, trees and public inputs are as in V8. Development keys: [`dev-ceremony-v81.md`](dev-ceremony-v81.md). Transactions: `deployTx` in [`sdk/deployments.json`](../sdk/deployments.json).

| Contract | Address |
|---|---|
| Pool 10000 LTH (`LatheonShieldedPoolV81Native`) | `0xe2b5aaaaaE19e1130598350D652a88261e8dDBDe` |
| Pool 5000 LTH | `0xD1Aef62631441eD2962e90C5373b392C3Dc073D9` |
| Pool 1000 LTH | `0x20D6ee7FaFD7FE553B6A2B285DEA0B0229AEBBC6` |
| Pool 500 LTH | `0x229e53AaE14CA0027e1CE88362069BD5B9e55E75` |
| Pool 100 LTH | `0x4E9Fe3BF8675af6Afed72a0F30815741BC47fC69` |
| Pool 50 LTH | `0x2b666DD1643dA62Feed0f635119F71A90686d54D` |
| Pool 10 LTH | `0x9C9A59330Bb35Af1581f8069f259fa38C9F7E706` |
| Pool 5 LTH | `0x903A6a3b11f5A6C6fBa35c04691Eb330A5fF6aFA` |
| Pool 1 LTH | `0xae9Fcbd4Bf236648CA9CdC2a035b2D75B362b7c9` |
| Router (`LatheonDistributionPoolV81Native`, any number of pools) | `0xAB09D265f8d5D46dC9f11Ffe65678eC24261E2b3` |
| Pay router for QR payments (`LatheonPayRouterV3`) | `0x9968364f15CbA73976AaB85c7169d698D3551e0C` |
| Withdrawal verifier (`withdraw_v7`) | `0xAaE2C4734AE248Ef9d0b2E33Ae73cE235BeC3Bb5` |
| Receipt verifier (`disclose_link_v2`) | `0x3576680B674D337694e7AbCC7690c73010B56bA6` |

The disclosure verifier (`disclose_v2`), the guardian and PoseidonT3 are the V8 ones (next table). The pools hold 999 LTH left by the deploy-day smoke test (a 23-note router deposit). A first router over four of these pools (`0xcB44A83A9AD6dE27af7936A4fEbBEDb25c58db02`, block 27584) was replaced the same day and never listed; its address equals that of the bridge's LTH token on Arbitrum Sepolia (same deployer and nonce on two chains), but they are different contracts.

**Privacy of the large pools:** a pool hides a note only among the other deposits in the same pool. A payment from a pool that holds one deposit points to that deposit, and the change of a payment goes back into the pools in the same transaction, visibly. The faucet gives 100 LTH at a time, so the pools from 500 LTH up are almost empty.

### Superseded: V8 (withdrawals)

**Not for new deposits; use V8.1.** Deployed 24 November 2026 (blocks 27300–27308) from Latheon commit `c8c35ff`, solc 0.8.39, optimizer 200 runs, EVM version paris. Circuits `withdraw_v6` (domain-tagged Poseidon; nullifier bound to this chain and pool; recipient, relayer, fee, payment reference and destination chain bound through one hash; the V7 per-level bit check kept), `disclose_v2` and `disclose_link` (a receipt). Development keys: [`dev-ceremony-v8.md`](dev-ceremony-v8.md). Every root stays known for the pool's life. Deployment details (guardian, build, transactions): [`sdk/deployments-v8.json`](../sdk/deployments-v8.json).

| Contract | Address |
|---|---|
| Pool 100 LTH (`LatheonShieldedPoolV8Native`) | `0x4E1D43E3eDA3c86926e2c1FCE7a4a0a2062F0947` |
| Pool 50 LTH | `0x23eb645317752150b69E2Ad248e4f79A383FDC1f` |
| Pool 10 LTH | `0xC8841c395ECFa12EF22507d81Dc5E50dd5de4eD3` |
| Pool 1 LTH | `0xC6923cA39b69155e5261DE6EA9a7ddF7f1Ab4e6d` |
| Router (`LatheonDistributionPoolV8Native`) | `0xBF4eD99D217e3F38522ddb19C6a1692a8EA71C01` |
| Withdrawal verifier (`withdraw_v6`) | `0xa31fc230f5017663C5A86B4D637f9247A3313A93` |
| Disclosure verifier (`disclose_v2`) | `0xc111fF19d94490957638d677bC69F02DbA9683C6` |
| Receipt verifier (`disclose_link`) | `0xD56e01bB35bDCeFD7A8BE65158b2fEd500aab805` |
| Guardian (OpenZeppelin `TimelockController`, 24-hour delay, one development key; can pause deposits, never withdrawals) | `0x1719434AE21D573e650D36B6eb81609867235fD7` |

The PoseidonT3 library (`0x8caC8633D6399cDe24d58e1c42cfc55ab00830CF`) is shared with the older sets. The V8 pools hold 999 LTH left by the deploy-day smoke test (a 23-note router deposit).

### Closed for deposits: V7 (withdrawal of existing notes only)

**Do not deposit here; use V8.1.** Not forgeable. Deployed 27 October 2026 from Latheon commit `129a4c0`; the current generation from 27 October to 24 November 2026, closed for deposits in our interface since 25 November. Circuit `withdraw_v5`: like `withdraw_v4` (20-level trees, the recipient, the relayer and the relayer's fee bound into the proof), plus the Merkle path selector constrained to a bit, which closes the flaw of every earlier circuit (a non-binary path let anyone withdraw without a deposit; see STATUS §7 and THREAT-MODEL §8.0). The note format is unchanged. A pool holds up to 1,048,576 deposits and keeps its last 100 roots.

| Contract | Address |
|---|---|
| Pool 100 LTH (`LatheonShieldedPoolV7Native`) | `0x53a11072B55761Bc5e17C5B4c150a0443A7dA6ae` |
| Pool 50 LTH | `0x5A3DA32BCc848a81A3a379620120ae06DfA7C657` |
| Pool 10 LTH | `0xAe33ac9C4D5Ff55D571a0a2Ae4E6e96Db006A429` |
| Pool 1 LTH | `0x358A6567F8Fd54D1d70482616dd24d0FeDD2678A` |
| Router (`LatheonDistributionPoolV7Native`) | `0x1D1189D5399B24BB40858AEACDb649977b596Cf2` |
| Withdrawal verifier (`withdraw_v5`) | `0xD63EFf571f9c89C31E8cAe966f3f2cEd105d6b51` |

The disclosure verifier (`0xB86360CBDE78664bb1674c367391E9d79c37F294`) and the PoseidonT3 library (`0x8caC8633D6399cDe24d58e1c42cfc55ab00830CF`) are shared with the older sets. The V7 pools hold 999 LTH from a gas measurement made with unspendable commitments (23 deposits that are not real notes).

### Deprecated: V6 and V5 sets (withdrawal of existing notes only)

> **Do not deposit into these contracts.** They are built on circuits with the pre-V7 flaw, so a deposit in them can be withdrawn by anyone with a forged proof. The demo no longer offers deposits into them, but the contracts themselves have no pause and accept deposits from any other client or script. `deployments.json` marks every one of them `"frozen": true` (pools also `"forgeable": true`). They stay deployed and listed only so notes already deposited there can be withdrawn (in the demo, from a wallet; the relayer relays V7 only since 30 October 2026).

**V6 set** (deployed 26 October 2026 from Latheon commit `5db02c6`; superseded by V7 on 27 October). 20-level trees (1,048,576 deposits per pool, last 100 roots kept); circuit `withdraw_v4`, which binds the recipient, the relayer and the relayer's fee into the proof but has the pre-V7 flaw. The V6 pools hold 999 LTH from a gas measurement made with commitments that have no known secret (23 deposits that are not real notes; like everything in these pools, they are exposed to the pre-V7 flaw).

| Contract | Address |
|---|---|
| Pool 100 LTH (`LatheonShieldedPoolV6Native`) | `0xB4035F257793bB7323f9373Af41e5298b04A80dF` |
| Pool 50 LTH | `0xd3915aE31f08549cC957EF6bD9ea9104F24aD60C` |
| Pool 10 LTH | `0x002B880740926A37da5b6f56faDbFD79400c759d` |
| Pool 1 LTH | `0x3c1E793714E0af7d9BC30508fEeD3E062Ea5b260` |
| Router (`LatheonDistributionPoolV6Native`) | `0x93963CF193DD6a961eFEA8311b0834EE31518150` |
| Withdrawal verifier (`withdraw_v4`) | `0x49694EF1977b4A201b378740557f2aa41BDC3857` |

**V5 set** (the chain's first set, in use from the chain's opening on 20 October 2026; built from Latheon commit `180b4b8`, solc 0.8.37, optimizer 200 runs, EVM version paris). 8-level trees (256 deposits per pool, last 30 roots kept); circuit `withdraw_v3` (recipient bound, no relayer fee), with the pre-V7 flaw. The disclosure verifier and the PoseidonT3 library deployed with it are still used by V6 and V7.

| Contract | Address |
|---|---|
| Pool 100 LTH (`LatheonShieldedPoolV5Native`) | `0xf10AF1771450c528fee0c5435D3E4f4214073aFe` |
| Pool 50 LTH | `0x4D9b9624418e2E91a38122D53e2A12eE028194b3` |
| Pool 10 LTH | `0xc27DfC8A1CfD74D0D5645198Fb0d8B6b50292618` |
| Pool 1 LTH | `0xD01D19B9D296299619f681b842b3b61C79736F3a` |
| Router (`LatheonDistributionPoolNative`) | `0x0C3475657D4Bd198efe068dDB064725B6514FB04` |
| Withdrawal verifier (`withdraw_v3`) | `0x67451b65BD9F0d1486A736927f8ef29d6BE72062` |
| Disclosure verifier | `0xB86360CBDE78664bb1674c367391E9d79c37F294` |
| PoseidonT3 library | `0x8caC8633D6399cDe24d58e1c42cfc55ab00830CF` |

Chain contracts on Arbitrum Sepolia: rollup `0xdDcA9a000d2DE69D6C11050B9e8fe90B5e02Bd89`, inbox `0x3F306353543EB48F419C8F8a19BfAd9fcB86aB17`, bridge `0x4D1FdE71BAd635148727694FEa04f24CAf881990`, outbox `0x61615B1b8493df67846C6BF17ab2EC4Fcb1775f7`, sequencer inbox `0x3b7f5F7fF9b38DFb848d9a4724dD45da7647Bea2`, test LTH token `0xcB44A83A9AD6dE27af7936A4fEbBEDb25c58db02`.

## Measured gas

Measured on this chain with real proofs (V5 on 20 October 2026, V6 on 26 October, V7 on 27 October, V8 on 24 and 26 November, V8.1 on 29 December). "Total" includes the charge for publishing the transaction's data to Arbitrum Sepolia, which is most of it; "execution" is the EVM work alone.

| Operation | Execution | Total |
|---|---|---|
| V5 router deposit, 11 LTH as 2 notes | 815,774 | 10,121,111 |
| V5 `withdrawMany`, 2 notes to an empty address | 554,474 | 30,273,597 |
| V6 router deposit, 11 LTH as 2 notes (26 October) | 1,749,602 | 12,538,839 |
| V6 `withdrawMany`, 2 notes with a relayer fee in the proofs | 625,860 | 37,174,867 |
| V6 router deposit, 999 LTH as 23 notes | 16,229,508 | 52,218,520 |
| V7 router deposit, 11 LTH as 2 notes (27 October) | 1,749,602 | 12,219,550 |
| V7 `withdrawMany`, 2 notes with a relayer fee in the proofs | 625,896 | 35,912,159 |
| V7 router deposit, 999 LTH as 23 notes | 16,229,568 | 51,153,549 |
| V7 router deposit from the demo, 111 LTH as 3 notes | — | 15,045,664 |
| V7 `withdrawMany` of 3 notes through the relayer (demo) | — | 48,694,924 |
| V8 router deposit, 3 notes (24 November, smoke test) | 2,436,681 | 35,462,004 |
| V8 one-note withdrawal (smoke test) | 306,417 | 62,151,976 |
| V8 `withdrawMany` paying 2 notes and skipping 1 (smoke test) | 630,865 | 140,834,646 |
| V8 router deposit, 23 notes (smoke test) | 16,251,744 | 115,122,589 |
| V8.1 router deposit, 3 notes (29 December, smoke test) | 2,503,884 | 52,886,595 |
| V8.1 one-note withdrawal (smoke test) | 306,090 | 94,656,323 |
| V8.1 `withdrawMany` paying 2 notes and skipping 1 (smoke test) | 630,151 | 214,678,442 |
| V8.1 router deposit, 23 notes (smoke test) | 16,766,967 | 167,602,166 |
| V8.1 nine-pool router: deposit of 2 notes, 6 LTH (29 December, second smoke test) | 1,778,366 | 46,560,085 |
| V8.1 nine-pool router: deposit of 9 notes, 16,666 LTH | 7,806,401 | 87,641,396 |
| V8.1 nine-pool router: `withdrawMany` of 9 notes | 2,382,331 | 543,005,775 |
| QR payment through `LatheonPayRouterV3`: one note in, 3 change notes | 2,631,491 | 123,387,713 |
| V8 router deposit through the SDK, 12 LTH as 3 notes (26 November) | — | 35,778,331 |
| V8 `withdrawMany` of 2 notes through the relayer (SDK, 26 November) | — | 104,799,039 |

At the chain's minimum price of 0.1 gwei these cost about 0.001 to 0.005 LTH. A V6 or V7 deposit costs about twice the execution gas of V5 per note because its tree is 20 levels deep instead of 8. The V5 and V6 rows are kept as a record; those pools are deprecated. Fees are set by the chain's own minimum price; data cost on the parent chain is paid by the chain in ETH whatever that price is.

## How it is run

- One rented server runs the node (Arbitrum Nitro), the explorer (Blockscout), the faucet and an HTTPS proxy. Setup, scripts and the CI rehearsals: [latheon-network/l2-eval-ci](https://github.com/latheon-network/l2-eval-ci), folder `testnet/`.
- Since 1 January 2027 the chain runs ArbOS 61 (from block 28036; before that ArbOS 51) on Nitro v3.13.0, and a transaction sent through the inbox on Arbitrum Sepolia can be forced in without the sequencer after 12 hours instead of 96 (not tested).
- The node is the only sequencer and the only validator. Its assertions on Arbitrum Sepolia are confirmed after the challenge period (30 minutes), so a withdrawal from the chain to Arbitrum Sepolia becomes executable after three waits in a row: the batch poster posts the batch that contains it (at low traffic it waits up to about an hour to fill a batch), the validator posts an assertion covering that batch (it checks every 15 minutes), and the assertion is confirmed after the challenge period. Measured on 24 October 2026: a withdrawal sent at 13:33 UTC was in a batch at 14:20, in an assertion at 14:43, confirmable at about 15:29, and claimed at 15:38, about two hours in total.
- Public RPC and explorer API are rate-limited per IP (RPC 25 requests a second and 600 a minute; explorer API 40 a second); above that the answer is HTTP 429 with Retry-After. The node's debug methods are not exposed.
- The endpoints are checked from outside every 15 minutes.
- **Withdrawal relayer:** `https://explorer.testnet.latheon.xyz/relay/api` (`GET /status`, `POST /withdraw`, `POST /withdrawMany`; `GET` and `DELETE /scheduled/ID` for delayed requests). Since 11 November 2026 a request may carry `"delay": {"withinSeconds": N}` (60 seconds to 24 hours): the relayer checks it at once and sends the transaction at a random moment in that window; it still sees when the request arrived and from which IP address, and a held V7 proof is valid only for the next 99 deposits into its pool (a V8 pool keeps every root, so a held V8 proof does not go stale). It sends withdrawals from its own address and pays the gas, so a fresh address can receive without holding anything and no wallet is needed to withdraw. Since 30 October 2026 it accepts only the V7 pools and the V7 router, and since 24 November 2026 also the V8 pools and router (V8 requests carry a payment reference; a contract as recipient only for V8) (a withdrawal from a V5 or V6 pool is refused with the reason; those notes can still be withdrawn from any wallet, which then pays the gas in public); the proof may name a relayer and a fee, and this relayer accepts only no fee or a fee paid to itself; it only sends withdrawals, never deposits. It simulates every request first and refuses what the chain would reject without spending gas, allows 30 relayed withdrawals per IP per hour and 5,000 a day in total (raised from 10 and 500 on 26 October 2026), and charges no fee. It cannot redirect a withdrawal: the proof is bound to the recipient. If it refuses or is down, the same proof can be sent from any wallet.

## Limits

- **Trust:** one sequencer and one validator, both run by us; nobody else can challenge the chain's assertions yet. The chain owner, the rollup owner (upgrades) and the owner of the test LTH token are one development key today. A multisig with a timelock is planned before any production chain (see `ROADMAP.md`).
- **Privacy:** the pools on this chain are new, so the anonymity set is tiny. Your deposit address is public; privacy here means a withdrawal cannot be linked to its deposit, and only once enough other deposits exist. By default the demo sends withdrawals through the chain's relayer (below), so your wallet does not appear in them; if you untick it, the wallet you connect sends and pays for the withdrawal in public, so use a different wallet than the one you deposited from (the demo warns about this). The relayer, like any server you talk to, sees the recipient and your IP address.
- **Capacity:** a V7 pool (like a V6 pool) takes 1,048,576 deposits and keeps its last 100 roots; a deprecated V5 pool takes at most 256 and keeps 30. A proof names one root: if that many deposits land in the pool between making the proof and sending it, the pool refuses it ("Unknown root") and nothing is spent; the demo then makes a new proof on its own. The router takes at most 32 notes per deposit and 16 per `withdrawMany`.
- **Availability:** a single server; it can be down or reset. Test LTH and test notes may be lost if the chain has to be recreated.
- **Older pools are forgeable:** the V5 and V6 pools on this chain (and every pool before V7 on other networks) carry the circuit flaw described above; their contracts still accept deposits. Deposit only into V7.
- **No audit, development keys:** the circuits use keys from a single-party setup (V8.1: `docs/dev-ceremony-v81.md`; V8: `docs/dev-ceremony-v8.md`; V7: `docs/dev-ceremony-v5.md`; earlier: `docs/dev-ceremony-v4.md`, `docs/dev-ceremony-v3.md`); see `THREAT-MODEL.md` for what is and is not protected. Neither V8 nor V7 has had an independent review (an internal review of V8 on 25 November 2026 is not one).

## Report a problem

Open an issue on GitHub or write to hello@latheon.xyz. Security issues: see `SECURITY.md`.
