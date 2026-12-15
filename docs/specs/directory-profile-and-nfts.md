# Directory, Profiles, Team & Portrait NFTs

[HYBRID · Task Node v2 · `a1c87617`](../../superstructure/directory-profile-and-nfts/component.toml)

The Directory helps members find each other. Profiles combine public
snapshots, work history and portraits. Team adds a specific read permission.
An NFT can change chains without granting any access to the owner's account.

## Public identity and access

`server/directory-routes.js` serves `/api/directory/leaderboard` and
`/api/directory/rewarded-tasks`. The corresponding repositories read ranked
activity and rewarded work. Neither response is a live wallet balance.

`server/profile-routes.js` handles `/api/profile/public`,
`/api/profile/visibility` and `/api/profile/handle`. Migration 021 stores
`profile_public_snapshots`. A generated snapshot can lag an edit while the
worker refreshes it.

`server/recommended-connections-worker.js` supplies suggestions using the
records introduced in 053. A recommendation does not establish a Team
relationship.

`/api/team/invites` starts an invitation.
`server/repositories/collaboration.js` checks `task_history_grants` for the
ordered pair of subject and viewer. A viewer can read the subject's permitted
history. Reverse access needs another grant.

The revoke action under `/api/team/grants/` invalidates that direction.
Neither participant receives edit rights, wallet control, message keys or
general Context access. Team context reports have separate preferences and
jobs in migration 130.

`src/features/directory/BlacklistView.jsx` reads `/api/directory/blacklist`.
Operator actions use `/api/operator/blacklist` through
`server/reinstatement-routes.js`. The member follows a case at
`/api/me/reinstatement`. Viewing the list grants no override authority.

## Portrait generation

`/api/profile/nft/generate` requests artwork.
`server/profile-nft-daily-worker.js` handles scheduled awards. Migration 095
records `profile_nft_daily_awards`. Migration 106 adds
`profile_nft_render_jobs` for the renderer.

`server/profile-nft-render-worker.js` performs the image work. Face
preferences and manual generation usage are tracked in 177 and 178.
Distinguish a rendered image, a selected portrait and a confirmed mint.

`/api/profile/nfts` lists inventory. `/api/profile/nft/select` and
`/api/profile/nft/mint` represent distinct actions.
`server/l1/dual-chain-nfts.js` paginates L1 holdings and combines them with
legacy data. Preserve chain and token identifiers.

## ZOZ migration

`/api/profile/nft/migrate` reaches `server/profile-nft-migrate.js`. Migration
176 persists `profile_nft_migrations`, including burn hash and ledger index.
The relay in `server/l1/nft-migration-relay.js` needs a verifiable destination
and authority.

`server/l1/nft-burn-migrator.js` checks the frozen inventory and cutoff, signs
and pins the claim before an irreversible burn, then verifies the old owner's
NFTokenBurn against history. A missing reply calls for reconciliation.

`src/features/profile/NftMigrationDialog.jsx` presents the member flow.
`server/l1/nft-migration-transports.js` connects old-chain verification to L1
settlement. The relay needs `NFT_MIGRATION_ENABLED` and its issuer, ledger and
pinning configuration.

The batch ledger retains used serials. Before minting, inspect existing L1
state. The official policy allows transfer, disables issuer burn and charges
zero transfer fee. Check final owner, issuer and metadata hash before marking
delivery complete.

`server/l1/nft-carryover.js` separately validates signed owner maps and builds
carryover manifests. A placeholder mapping is planning input. It cannot serve
as a verified ownership claim.

## v2 Quantum-Resistant Chain Status & Known Gaps

HYBRID on `postfiat-testnet-1`. Both legacy XRPL-style inventory and Option D
verification exist. An ML-DSA-87 challenge, a pinned claim and a burn each
prove different steps.

Migration depends on the relay, old-chain history and an authorized L1 issuer.
The fixtures do not establish that any particular ZOZ serial has completed
migration or that the entire collection has moved.

## Migration references

- [`server/db/migrations/018_profile_nfts.sql`](../../server/db/migrations/018_profile_nfts.sql)
- [`server/db/migrations/021_profile_public_snapshots.sql`](../../server/db/migrations/021_profile_public_snapshots.sql)
- [`server/db/migrations/095_profile_nft_daily_awards.sql`](../../server/db/migrations/095_profile_nft_daily_awards.sql)
- [`server/db/migrations/106_profile_nft_render_jobs.sql`](../../server/db/migrations/106_profile_nft_render_jobs.sql)
- [`server/db/migrations/110_docs_team_collaboration.sql`](../../server/db/migrations/110_docs_team_collaboration.sql)
- [`server/db/migrations/130_team_context_reports.sql`](../../server/db/migrations/130_team_context_reports.sql)
- [`server/db/migrations/176_profile_nft_migrations.sql`](../../server/db/migrations/176_profile_nft_migrations.sql)

## Verification

- [`scripts/directory-leaderboard-smoke.mjs`](../../scripts/directory-leaderboard-smoke.mjs)
- [`scripts/directory-rewarded-tasks-smoke.mjs`](../../scripts/directory-rewarded-tasks-smoke.mjs)
- [`scripts/team-context-smoke.mjs`](../../scripts/team-context-smoke.mjs)
- [`scripts/profile-nft-flow-smoke.mjs`](../../scripts/profile-nft-flow-smoke.mjs)
- [`server/profile-nft-migrate.test.mjs`](../../server/profile-nft-migrate.test.mjs)
- [`server/l1/nft-migration-option-d.test.mjs`](../../server/l1/nft-migration-option-d.test.mjs)
- [`server/l1/wave-c-zoz-nft-migration.test.mjs`](../../server/l1/wave-c-zoz-nft-migration.test.mjs)
