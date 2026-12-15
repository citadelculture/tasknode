# Leaderboard & Directory

## Where this lives in the app

Two navigation paths open the same operator ranking. The public blacklist has
its own route.

| Entry | Route | React surface |
| --- | --- | --- |
| L1 sidebar → Leaderboard or Profile menu → Directory | `#directory` | `src/features/directory/DirectoryView.jsx` |
| Discoverable member | `#profile?account=<id>` | [MemberProfileView](profile-and-nfts.md) |
| Link validator | `#settings/validator` | `ValidatorSettings.jsx` |
| Profile menu → Blacklist | `#blacklist` | `BlacklistView.jsx` and authorized `ReinstatementOverrides.jsx` |
| Signed-in account with an active restriction | Shell card on the current view | `src/features/tasks/ReinstatementCard.jsx` |

[HYBRID · Task Node v2 · `582d97cd`](../../superstructure/leaderboard-and-directory/component.toml)

## What users can do

Find a public operator by handle or display name, filter to accounts with
validator bindings, refresh results and sort by a metric. Sorting by another
column preserves the composite rank. Only rows with discoverable profiles
open a member page. The default formula is

**Score = 3 × network tasks + personal tasks + PFT earned / 25,000 + alignment.**

Alignment averages scored days over a default 30-day window. Missing alignment
displays as a dash and contributes zero. Weights are configurable on the server.
The UI displays the default formula. Rewarded work and current wallet balance
measure different things.

Blacklist shows the handle, reason, flagged task count, flagged PFT and
date. Ordinary network assignments and rewards pause. After 24 hours a
member can work on an unpaid reinstatement task and submit evidence through
the account card. Authorized operators can request an override with a reason,
approve it or withdraw their approval.

## How it fits together (data layer, APIs & dependencies)

### Ranking data

`server/directory-routes.js` serves `/api/directory/leaderboard` and
`/api/directory/rewarded-tasks`. The corresponding repositories read ranked
activity and rewarded work. Neither response is a live wallet balance.

`server/repositories/directory-leaderboard.js` groups rewarded task projections
by account. `canonicalRewardedTaskProjectionSql` excludes fixtures and requires
a positive reward, events, a transaction hash and a CID. The query joins
alignment and the latest available profile information. The public ranking
can outlive a profile edit while its cached document refreshes.

### Reinstatement

`src/features/directory/BlacklistView.jsx` reads `/api/directory/blacklist`.
Operator actions use `/api/operator/blacklist` through
`server/reinstatement-routes.js`. The member follows a case at
`/api/me/reinstatement`. Viewing the list grants no override authority.

`server/reinstatement.js` handles case progression. Migration 164 records
reinstatement state. The task review and accountability paths enforce the
pause. A public reason code alone cannot confirm restoration.

## v2 Quantum-Resistant Chain Status & Known Gaps

HYBRID describes the underlying task and profile evidence. Chain scoping at
`582d97cd` is effectively **all** qualifying rows. `DirectoryView.jsx` gets
`isL1` for layout and formatting but fetches `/api/directory/leaderboard`
without a chain parameter. The handler passes the viewer account and the
ranking SQL groups by account without a chain predicate. There is no
`l1` / `legacy` / `all` selector or separate chain ranking in this path.
Use the original task and receipt for chain-specific attribution.

## Migrations & Verification tests

### Migrations

- [`server/db/migrations/006_task_projections.sql`](../../server/db/migrations/006_task_projections.sql)
- [`server/db/migrations/019_profile_daily_airdrop.sql`](../../server/db/migrations/019_profile_daily_airdrop.sql)
- [`server/db/migrations/021_profile_public_snapshots.sql`](../../server/db/migrations/021_profile_public_snapshots.sql)
- [`server/db/migrations/053_recommended_connections.sql`](../../server/db/migrations/053_recommended_connections.sql)
- [`server/db/migrations/164_blacklist_reinstatement.sql`](../../server/db/migrations/164_blacklist_reinstatement.sql)

### Verification tests

- [`scripts/directory-leaderboard-smoke.mjs`](../../scripts/directory-leaderboard-smoke.mjs)
- [`scripts/directory-rewarded-tasks-smoke.mjs`](../../scripts/directory-rewarded-tasks-smoke.mjs)
- [`scripts/reinstatement-smoke.mjs`](../../scripts/reinstatement-smoke.mjs)
