# NAVCoins (Gallery, Market & Cash In)

## Where this lives in the app

These are tabs of the unlocked [L1 wallet](l1-wallet-and-fastpay.md).
The coin and historical snapshot profiles also support direct links.

| Entry | Route or destination | React surface |
| --- | --- | --- |
| Wallet → NAVCoins | `#wallet` in L1 mode or `#l1-wallet` → Gallery | `gallery/index.jsx` |
| Holdings or gallery → profile | `#l1-wallet/navcoins/<slug>`, optionally `/snapshots/<epoch>` | `profile/index.jsx` |
| Wallet → Market / Cash in | Same wallet, local tab state | `Market` / `Redeem` in `L1WalletView.jsx` |
| Ethereum evidence | [Etherscan](https://etherscan.io/) block, token, address or transaction and `https://app.uniswap.org/explore/pools/ethereum/<pool_id>` | Coin profile |

[HYBRID · Task Node v2 · `582d97cd`](../../superstructure/navcoin-markets/component.toml)

## What users can do

Choose a coin such as **B24** or **BMNRC**, inspect the reserve proof and
historical NAV, then check which actions the current route supports. Market
offers primary subscriptions or order book trading when available. Cash in
quotes eligible tracked units at NAV. View-only cards explain blocked actions.

For 6-decimal subscription and cash-in amounts the wallet uses integer atoms.
Recheck the latest proof and capability before signing. A change in the
finalized epoch can invalidate a quote even while the gallery is visible.

## How it fits together (data layer, APIs & dependencies)

### What the gallery discovers

`server/l1/navcoin-routes.js` serves `/api/l1/navcoin/registry` and
`/api/l1/navcoin/config`. The profile reader in `server/l1/navcoin-profile.js`
supplies detail beneath `/api/l1/navcoin/profiles/`.

`server/l1/navcoin-metadata.json` names B24, BMNRC and A666 and marks B23
retired. These entries are discovery candidates.
`server/l1/navcoin-registry.js` intersects them with active profiles from
chain status.

Discovery calls `asset_info`, `nav_reserve_proof_status` and
`navcoin_bridge_routes`. It checks asset IDs and requires one unambiguous
route for primary operations. `navcoin_bridge_supply_status` must agree on
route, native asset and settlement family.

The registry checks six-decimal quote assets against source custody and reads
`book_offers` in both directions. It filters expired or closed offers for
depth selection. A market can have open orders even when creation is blocked.

There is no Task Node SQL price table in this flow. The process can reuse a
registry result while refreshing it. The cache uses eight seconds for
freshness and two minutes for usability. Signing requires new reads.

The reader compares starting and ending block tip hashes and refuses a mixed
snapshot. A configured relay can serve its own registry before the per-method
fallback. Registry and config require a session and GET. A config lookup
selects by asset ID.

### Two different freshness rules

`src/features/wallet/l1/gallery/model.js` computes block age from submission
height. With known limits it uses the smaller positive snapshot-age and
epoch-gap bound. Age strictly above that limit is stale. Incomplete
observations can produce unknown freshness.

`src/features/wallet/l1/primary/model.js` applies stricter transaction checks.
The latest finalized epoch and packet hash must match pricing. The policy must
have started and remain valid beyond current height plus three blocks.

Primary operations reject age greater than or equal to `max_nav_age_blocks`.
They also require live value, an unpaused route, a sound supply invariant and
an enabled quote source. Displaying a packet cannot waive these checks.

### Pricing and execution

Compute gross atoms by rounding quantity atoms times NAV per unit divided by
1,000,000 upward. Creation rounds up again after multiplying gross by the
issue multiplier divided by 10,000. The multiplier must lie between 10,000 and
10,500 basis points.

Cash-in rounds the holder amount down using the redeem multiplier, between
9,500 and 10,000 basis points. Check available principal, order limits,
receiving line and both the tracked and actual balance. Truncated holdings
cannot establish eligibility.

A book purchase does not add tracked subscription inventory. Sell those units
to another buyer. `src/features/wallet/l1/market/pricing.js` uses integer
atoms for the ticket. `src/features/wallet/l1/market/transaction.js` handles
market execution.

### Relay boundary

`ops/navcoin-relay.Caddyfile` forwards to loopback and caps request size.
`ops/navcoin-relay.service` runs `server/l1/relay.js`. The relay checks
service authorization, limits read methods and verifies the WebSocket origin.
User signing stays in the wallet.

## v2 Quantum-Resistant Chain Status & Known Gaps

HYBRID on `postfiat-testnet-1`. Local metadata and the relay complement direct
chain reads. The gallery does not attest a current NAV, a fill, reserve
solvency or Ethereum liquidity.

A reviewer can distinguish an expired policy from an empty book by comparing
the finalized packet and route epochs before inspecting open offers. The tests
use supplied states and signing fixtures.

## Migrations & Verification tests

### Migrations

The wallet reads the chain registry and reserve packets directly. This flow has no Task Node SQL migration.

### Verification tests

- [`src/features/wallet/l1/market/config.test.mjs`](../../src/features/wallet/l1/market/config.test.mjs)
- [`src/features/wallet/l1/market/model.test.mjs`](../../src/features/wallet/l1/market/model.test.mjs)
- [`src/features/wallet/l1/primary/model.test.mjs`](../../src/features/wallet/l1/primary/model.test.mjs)
- [`src/features/wallet/l1/primary/signing.test.mjs`](../../src/features/wallet/l1/primary/signing.test.mjs)
- [`server/l1/profile/profile.test.mjs`](../../server/l1/profile/profile.test.mjs)
