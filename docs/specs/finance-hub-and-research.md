# Finance Hub & Validator Research

## Where this lives in the app

Finance Hub hosts a separate validator publication inside Task Node.

| Entry | Route or destination | React surface |
| --- | --- | --- |
| Sidebar → Finance Hub (bound validators) | `#finance-hub` or `#finance-hub/<model>/<tab>` | `src/features/research/FinanceHubView.jsx` |
| Profile menu → Finance Hub | Hub if bound, otherwise Validator settings | `App.jsx` |
| Locked link, validator menu row or header avatar | `#settings/validator` | `ValidatorSettings.jsx` |
| Embedded research viewer | `/api/research/bundles/ga-models/index.html` | Same-origin iframe |

[LIVE · Task Node v2 · `582d97cd`](../../superstructure/finance-hub-and-research/component.toml)

## What users can do

Browse company models, earnings and the validator brief, then share a link
to a model tab. A locked deep link offers **Connect a validator**. The helper
`hasFinanceHubAccess` checks for nonempty validator bindings. `App.jsx` uses
an equivalent signed-in check before showing the sidebar entry. The server
checks access again when serving research.

The index viewer has a separate unlock flow. Campaign Tracker is available
through the Terminal API. Neither adds a sidebar item. **Decisions** and
**Deep Research** belong to [Chat](assistant-chat.md) (`assistant-chat`).

## How it fits together (data layer, APIs & dependencies)

### Finance Hub and the index viewer

`src/features/research/FinanceHubView.jsx` embeds the research viewer. The
shell mirrors frame navigation into the address bar and sends outside
navigation back to the frame. `src/features/research/finance-hub-route.js`
translates `#finance-hub/<model>/<tab>` to `#m=<model>&tab=<tab>`, defaulting
to `summary`. The viewer home uses `#home`.

The initial URL carries `embed=1` and the resolved theme. Bidirectional
`postMessage` synchronization accepts reports only from the iframe window
and matching origin. The viewer reports its route and theme. The parent uses
`replaceState` for the hash and sends navigation or theme corrections back
without reloading the bundle. The frame owns its browser history entries.

`server/index-viewer-routes.js` exposes `/api/index-viewer/catalog`, an
index-specific unlock and `/api/index-viewer/exchange`. Migration 149
separates indices, codes and tokens. A catalog listing alone does not grant
access to the underlying data.

Migration 153 adds `index_viewer_bundles`. Migration 159 splits out
`index_viewer_bundle_files`. `server/validator-bundle-files.js` handles file
access. An encrypted bundle still requires a valid grant and a readable
publication.

The frame entry point in `src/features/research/finance-hub-route.js` is
`/api/research/bundles/ga-models/index.html`. Check that route and the
requested file independently. A successful shell response can still leave the
frame without a dataset.

### Validator research

`server/validator-research-routes.js` handles `/api/validators/challenge`,
`/api/validators/bind` and `/api/research/keys`. Migration 152 defines
bindings, challenges, reward grants, research API keys and
`research_gateway_jobs`.

The separate connect flow ends at `/api/validators/connect/complete`. Check
binding evidence before interpreting an access row. Settings → API keys
(`#settings/api-keys`) opens `ResearchKeySettings.jsx` for creation and
revocation. The worker in `server/validator-research-worker.js` reconciles
configured research jobs via the [shared research gateway](assistant-chat.md),
refreshes validator access every five minutes and checks the separate
monthly reward switch. It runs independently of Chat polling.

`server/l1-uptime-feed.js` verifies the pinned observer keyset and
reconstructs rows from signed claims. It requires two of three ML-DSA-65
observers. This signature scheme differs from the wallet's ML-DSA-87 everyday
key.

The feed uses a 30-day horizon, at least 25 observed days and a 9,500 basis
point threshold. A stale or indeterminate feed cannot justify new credit.
Migrations 171 and 172 separate access from persisted feed state.

### Campaign Tracker

`server/campaign-tracker-routes.js` serves
`/api/terminal/tasknode/campaign-tracker`. Enrollment, grants and recorded
activity belong to migration 140. `server/repositories/campaign-tracker.js`
also tracks tombstones and audit events. Participation alone does not imply an
award.

## v2 Quantum-Resistant Chain Status & Known Gaps

LIVE covers the application surfaces. Fly declares a validator research worker
but explicitly sets `TASKNODE_L1_UPTIME_REWARDS_ENABLED` to false. A verified
`postfiat-testnet-1` observation is insufficient to claim a payout.

Finance Hub publishing and validator observations depend on external services.
The tests below cover local boundaries and fixtures. No fresh publication,
live feed quorum or per-validator award is asserted.

## Migrations & Verification tests

### Migrations

- [`server/db/migrations/140_campaign_tracker.sql`](../../server/db/migrations/140_campaign_tracker.sql)
- [`server/db/migrations/149_index_viewer.sql`](../../server/db/migrations/149_index_viewer.sql)
- [`server/db/migrations/152_validator_research.sql`](../../server/db/migrations/152_validator_research.sql)
- [`server/db/migrations/153_validator_bundles.sql`](../../server/db/migrations/153_validator_bundles.sql)
- [`server/db/migrations/156_l1_validator_bindings.sql`](../../server/db/migrations/156_l1_validator_bindings.sql)
- [`server/db/migrations/157_l1_validator_reward_grants.sql`](../../server/db/migrations/157_l1_validator_reward_grants.sql)
- [`server/db/migrations/159_validator_bundle_files.sql`](../../server/db/migrations/159_validator_bundle_files.sql)
- [`server/db/migrations/171_l1_validator_access.sql`](../../server/db/migrations/171_l1_validator_access.sql)
- [`server/db/migrations/172_l1_uptime_feed_state.sql`](../../server/db/migrations/172_l1_uptime_feed_state.sql)

### Verification tests

- [`scripts/validator-research-smoke.mjs`](../../scripts/validator-research-smoke.mjs)
- [`scripts/l1-uptime-feed.test.mjs`](../../scripts/l1-uptime-feed.test.mjs)
- [`scripts/l1-uptime-rewards.test.mjs`](../../scripts/l1-uptime-rewards.test.mjs)
- [`scripts/l1-validator-access.test.mjs`](../../scripts/l1-validator-access.test.mjs)
- [`scripts/validator-encrypted-bundle.test.mjs`](../../scripts/validator-encrypted-bundle.test.mjs)
- [`scripts/campaign-tracker-contract-smoke.mjs`](../../scripts/campaign-tracker-contract-smoke.mjs)
- [`scripts/finance-hub-route-smoke.mjs`](../../scripts/finance-hub-route-smoke.mjs)
- [`scripts/index-viewer-smoke.mjs`](../../scripts/index-viewer-smoke.mjs)
