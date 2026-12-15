# Research, Finance Hub & Campaigns

[LIVE · Task Node v2 · `a1c87617`](../../superstructure/research-and-campaigns/component.toml)

Research combines long-running analysis, financial publications and validator
access. A campaign records participation alongside this work. Each system has
its own permissions and completion state.

## Research from Chat

`src/features/chat/deep-research-client.js` calls `/api/deep-research/jobs`.
`server/deep-research-routes.js` manages the account request. The client polls
while the provider works. Migration 131 stores `deep_research_jobs`.

`server/corbanu-deep-research.js` handles the external research integration.
Record local and remote job identities separately when investigating an
interrupted response. A browser navigation need not imply a provider
cancellation.

`/api/decisions/jobs` is a different workflow. `server/decision-routes.js`
uses `server/corbanu-decisions.js` to start and fetch a decision. Migrations
141, 142 and 147 capture the job, context snapshot and decision mode.

The completion path can record a premium charge keyed by the local decision
ID. A successful start cannot establish the finished report or charge. The
card in `src/features/chat/DecisionArtifactCard.jsx` presents the resulting
artifact.

## Finance Hub and the index viewer

`src/features/research/FinanceHubView.jsx` embeds the research viewer. The
shell mirrors frame navigation into the address bar and sends outside
navigation back to the frame. `src/features/research/finance-hub-route.js`
translates hashes.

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

## Validator research

`server/validator-research-routes.js` handles `/api/validators/challenge`,
`/api/validators/bind` and `/api/research/keys`. Migration 152 defines
bindings, challenges, reward grants, research API keys and
`research_gateway_jobs`.

The separate connect flow ends at `/api/validators/connect/complete`. Check
binding evidence before interpreting an access row. The worker in
`server/validator-research-worker.js` operates independently of Chat polling.

`server/l1-uptime-feed.js` verifies the pinned observer keyset and
reconstructs rows from signed claims. It requires two of three ML-DSA-65
observers. This signature scheme differs from the wallet's ML-DSA-87 everyday
key.

The feed uses a 30-day horizon, at least 25 observed days and a 9,500 basis
point threshold. A stale or indeterminate feed cannot justify new credit.
Migrations 171 and 172 separate access from persisted feed state.

## Campaign Tracker

`server/campaign-tracker-routes.js` serves
`/api/terminal/tasknode/campaign-tracker`. Enrollment, grants and recorded
activity belong to migration 140. `server/repositories/campaign-tracker.js`
also tracks tombstones and audit events. Participation alone does not imply an
award.

## v2 Quantum-Resistant Chain Status & Known Gaps

LIVE covers the application surfaces. Fly declares a validator research worker
but explicitly sets `TASKNODE_L1_UPTIME_REWARDS_ENABLED` to false. A verified
`postfiat-testnet-1` observation is insufficient to claim a payout.

Corbanu job execution and Finance Hub publishing depend on external services.
The tests below cover local boundaries and fixtures. No fresh publication,
live feed quorum or per-validator award is asserted.

## Migration references

- [`server/db/migrations/131_deep_research_jobs.sql`](../../server/db/migrations/131_deep_research_jobs.sql)
- [`server/db/migrations/140_campaign_tracker.sql`](../../server/db/migrations/140_campaign_tracker.sql)
- [`server/db/migrations/141_decision_jobs.sql`](../../server/db/migrations/141_decision_jobs.sql)
- [`server/db/migrations/149_index_viewer.sql`](../../server/db/migrations/149_index_viewer.sql)
- [`server/db/migrations/152_validator_research.sql`](../../server/db/migrations/152_validator_research.sql)
- [`server/db/migrations/159_validator_bundle_files.sql`](../../server/db/migrations/159_validator_bundle_files.sql)
- [`server/db/migrations/171_l1_validator_access.sql`](../../server/db/migrations/171_l1_validator_access.sql)
- [`server/db/migrations/172_l1_uptime_feed_state.sql`](../../server/db/migrations/172_l1_uptime_feed_state.sql)

## Verification

- [`scripts/deep-research-boundary-smoke.mjs`](../../scripts/deep-research-boundary-smoke.mjs)
- [`scripts/decisions-repository-smoke.mjs`](../../scripts/decisions-repository-smoke.mjs)
- [`scripts/validator-research-smoke.mjs`](../../scripts/validator-research-smoke.mjs)
- [`scripts/l1-uptime-feed.test.mjs`](../../scripts/l1-uptime-feed.test.mjs)
- [`scripts/l1-uptime-rewards.test.mjs`](../../scripts/l1-uptime-rewards.test.mjs)
- [`scripts/l1-validator-access.test.mjs`](../../scripts/l1-validator-access.test.mjs)
- [`scripts/validator-encrypted-bundle.test.mjs`](../../scripts/validator-encrypted-bundle.test.mjs)
- [`scripts/campaign-tracker-contract-smoke.mjs`](../../scripts/campaign-tracker-contract-smoke.mjs)
