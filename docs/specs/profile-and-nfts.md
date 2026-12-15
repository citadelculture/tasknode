# Profile, Daily Airdrop & Portrait NFTs

## Where this lives in the app

Open your profile from the sidebar in L1 mode or from the signed-in footer.

| Entry | Route or destination | React surface |
| --- | --- | --- |
| Sidebar → Profile or Profile menu → Profile / header | `#profile` | `ProfileView.jsx` and `ProfileIdentityPanels.jsx` |
| Footer → account switcher | Changes the active account | `ProfileAccountSwitcher.jsx` |
| Directory → member | `#profile?account=<id>` | `MemberProfileView` and `PublicProfileView` |
| Profile Portraits → migrate | In Profile, L1 result at `https://postfiat.org/explorer/#/nft/<id>` | `ProfileStudioPanels.jsx` and `NftMigrationDialog.jsx` |

[HYBRID · Task Node v2 · `582d97cd`](../../superstructure/profile-and-nfts/component.toml)

## What users can do

Switch between Your profile and Public view, manage visibility, choose a
handle, connect identities and inspect network badges. Use the [account
switcher](accounts-and-auth.md) to change whose private data is loaded.

**Daily Airdrop** shows the latest assessment alongside a 30-day alignment
score. Review the selected period’s task rewards and airdrops via
`/api/profile/reward-history?range=…` and follow available transaction links.
A score, a submitted issuance and a settled payment are different observations.

Generate **Profile Portraits (NFTs)**, select a displayed image, request a mint
and inspect holdings on both chains. Eligible ZOZ holders can start the
burn-and-migrate flow. The burn is irreversible.

## How it fits together (data layer, APIs & dependencies)

### Public profile

`server/profile-routes.js` handles `/api/profile/public`,
`/api/profile/visibility` and `/api/profile/handle`. Migration 021 stores
`profile_public_snapshots`. A generated snapshot can lag an edit while the
worker refreshes it.

`server/recommended-connections-worker.js` supplies suggestions using the
records introduced in 053. A recommendation does not establish a Team
relationship.

### Daily Airdrop

`/api/profile/daily-airdrop` exposes scoring state.
`server/repositories/alignment-score.js` averages `retention_value_score` over
eligible, completed production runs excluding fixtures. Its default window is
30 days. No observations yield a null score. Payout amount is a separate
quantity. Distinguish a scored run from `profile_daily_airdrop_issuances`.

`server/profile-daily-airdrop-issuance.js` integrates
`server/l1/fastpay-daily-airdrop.js`. Honor held run IDs and reconcile unknown
attempts before retrying. A failed first receipt pin has its own recovery
queue.

Daily Airdrop can select FastPay for an L1 account or in L1-only mode. That
choice still needs a working driver. A previously created task
keeps its original settlement lane.

### Portrait generation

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
legacy data. Preserve chain and token identifiers. The studio links a legacy
burn to the transaction explorer and a new mint to the L1 NFT explorer.

`src/features/profile/profile-nft-images.js` tries supplied images, Task Node
image and thumbnail routes and configured gateway URLs. Its public IPFS
fallbacks append `/ipfs/<cid>` to `https://w3s.link`, `https://nftstorage.link`,
`https://gateway.pinata.cloud`, `https://dweb.link` and `https://ipfs.io`.
Image availability alone does not identify a token owner.

### ZOZ migration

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

## Migrations & Verification tests

### Migrations

- [`server/db/migrations/018_profile_nfts.sql`](../../server/db/migrations/018_profile_nfts.sql)
- [`server/db/migrations/019_profile_daily_airdrop.sql`](../../server/db/migrations/019_profile_daily_airdrop.sql)
- [`server/db/migrations/020_profile_daily_airdrop_issuance.sql`](../../server/db/migrations/020_profile_daily_airdrop_issuance.sql)
- [`server/db/migrations/021_profile_public_snapshots.sql`](../../server/db/migrations/021_profile_public_snapshots.sql)
- [`server/db/migrations/053_recommended_connections.sql`](../../server/db/migrations/053_recommended_connections.sql)
- [`server/db/migrations/095_profile_nft_daily_awards.sql`](../../server/db/migrations/095_profile_nft_daily_awards.sql)
- [`server/db/migrations/106_profile_nft_render_jobs.sql`](../../server/db/migrations/106_profile_nft_render_jobs.sql)
- [`server/db/migrations/176_profile_nft_migrations.sql`](../../server/db/migrations/176_profile_nft_migrations.sql)
- [`server/db/migrations/177_profile_nft_face_preferences.sql`](../../server/db/migrations/177_profile_nft_face_preferences.sql)
- [`server/db/migrations/178_profile_nft_generation_limits.sql`](../../server/db/migrations/178_profile_nft_generation_limits.sql)

### Verification tests

- [`scripts/profile-nft-flow-smoke.mjs`](../../scripts/profile-nft-flow-smoke.mjs)
- [`server/profile-nft-migrate.test.mjs`](../../server/profile-nft-migrate.test.mjs)
- [`server/l1/nft-migration-option-d.test.mjs`](../../server/l1/nft-migration-option-d.test.mjs)
- [`server/l1/wave-c-zoz-nft-migration.test.mjs`](../../server/l1/wave-c-zoz-nft-migration.test.mjs)
- [`scripts/airdrop-payment-guard.test.mjs`](../../scripts/airdrop-payment-guard.test.mjs)
- [`scripts/profile-daily-airdrop-worker-smoke.mjs`](../../scripts/profile-daily-airdrop-worker-smoke.mjs)
- [`scripts/profile-daily-airdrop-issuance-smoke.mjs`](../../scripts/profile-daily-airdrop-issuance-smoke.mjs)
