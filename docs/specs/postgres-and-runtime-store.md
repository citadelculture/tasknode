# PostgreSQL, Runtime Store & IPFS

## Where this lives in the app

This is shared storage behind the app. There is no database sidebar item or
direct browser connection to PostgreSQL.

| User-visible entry | Route | React consumer |
| --- | --- | --- |
| Settings → Data controls | `#settings/data` | `DataSettings.jsx` |
| Chat, Context or Docs | `#chat`, `#context`, `#docs` | `ChatSurface`, `ContextView` and `DocsLibraryView` |
| Help → System Status | `#help/system-status-home` | `SystemStatusPage` in `DocsView.jsx` |

[LIVE · Task Node v2 · `582d97cd`](../../superstructure/postgres-and-runtime-store/component.toml)

## What users can do

Members can reopen saved records, restore available Context revisions and
request data management actions. Operators can check database state, worker
observations and replication separately. To investigate a missing document,
distinguish its metadata, encrypted body, access grant and remote editor state.
A row in the library cannot recover missing PFDocs content.

PostgreSQL stores account records, events and durable jobs. The web process
also maintains `/data/runtime-store.json` for compatibility. IPFS retrieves
pinned bytes by CID. Those copies have different recovery and retention rules.

## How it fits together (data layer, APIs & dependencies)

### Database and schema

`server/db/pool.js` exposes queries and transactions. The repositories under
`server/repositories` translate feature operations into database changes. Keep
an event and its necessary bookkeeping within the transaction that owns the
write.

`server/db/migrate.js` discovers numbered SQL files and records application in
`tasknode_schema_migrations`. Compare the recorded names against the files.
The sequence has gaps, so the highest number alone cannot establish readiness.

`server/db/pool.js` also underpins the account repositories used by background
jobs. A local test that substitutes an in-memory adapter does not exercise
cross-process locks or transaction isolation.

The ordinary migration path uses transactions. Online SQL marked
`-- migrate:autocommit` runs in separate steps split at `-- migrate:next`. Inspect
partially completed steps before retrying an interrupted online migration.

Fly runs `scripts/migrate-db.mjs` at release. With `TASKNODE_MIGRATIONS` set
to release, subsequent process startup checks for pending files. An older
schema can prevent a worker from reaching its queue.

### Which copy is authoritative

`server/repositories/runtime-authority.js` checks for PostgreSQL adapters for
sessions, accounts, challenges, wallet links, deposits and terminal sessions.
It also groups the legacy import functions. Migration 116 creates
`runtime_state_migrations`.

For example, check `app_accounts`, `auth_sessions` and `auth_challenges` when
diagnosing a login. An older account snapshot in a compatibility file cannot
overrule the database-backed identity for a public process.

`server/runtime-store.js` exposes state operations.
`server/runtime-store-state.js` writes a temporary snapshot, syncs and renames
it. It can quarantine unreadable state. This local replacement does not
replicate the snapshot across web machines.

Fly configures `/data/runtime-store.json` on the app volume and sets the
durability flag. The development default under `/tmp` is ephemeral. Worker
roles have no such volume in this manifest.

### Pinning and replication

`server/context-ipfs.js` supplies the pinning interface. The caller chooses
whether a payload is public or encrypted. A CID provides content identity. It
does not keep a plaintext upload private.

`server/context-ipfs-raw.js` builds a raw CIDv1 with a SHA-256 multihash and
caps each block at 1,048,576 bytes. It checks retrieved bytes against the
expected CID. A different byte encoding can change the identifier.

Migration 054 keys `ipfs_replication_jobs` uniquely by CID, payload class,
source and source reference. `server/repositories/ipfs-replication-jobs.js`
tracks attempts. `server/ipfs-replication-worker.js` can pin and check a clean
gateway.

Check initial pin, queued replication and verified retrieval separately. A
successful request at a warm gateway says little about an independent replica.
A valid encrypted block still needs the right decryption key.

### Retention

`server/data-retention.js` runs from the memory-profile group. It prunes in
bounded batches per table. Defaults include 30 days for deleted chats and
transient jobs and 90 days for observability. Financial records have a
separate, longer schedule.

## v2 Quantum-Resistant Chain Status & Known Gaps

LIVE describes the configured data services for Task Node.
`postfiat-testnet-1` stores references to some payloads. Most operational
rows, private drafts and worker claims stay offchain.

`/api/readiness` and `/api/system/status` expose different signals. Neither
proves a backup can be restored or every external pin is reachable. No
database migration or retention job ran for this catalog.

## Migrations & Verification tests

### Migrations

- [`server/db/migrations/054_ipfs_replication_jobs.sql`](../../server/db/migrations/054_ipfs_replication_jobs.sql)
- [`server/db/migrations/113_auth_sessions.sql`](../../server/db/migrations/113_auth_sessions.sql)
- [`server/db/migrations/114_auth_challenges.sql`](../../server/db/migrations/114_auth_challenges.sql)
- [`server/db/migrations/116_runtime_state_migrations.sql`](../../server/db/migrations/116_runtime_state_migrations.sql)
- [`server/db/migrations/119_app_accounts.sql`](../../server/db/migrations/119_app_accounts.sql)

### Verification tests

- [`scripts/runtime-store-smoke.mjs`](../../scripts/runtime-store-smoke.mjs)
- [`scripts/data-retention-smoke.mjs`](../../scripts/data-retention-smoke.mjs)
- [`scripts/db-connection-loss-smoke.mjs`](../../scripts/db-connection-loss-smoke.mjs)
- [`server/context-ipfs-raw.test.mjs`](../../server/context-ipfs-raw.test.mjs)
- [`scripts/ipfs-replication-postgres-smoke.mjs`](../../scripts/ipfs-replication-postgres-smoke.mjs)
- [`scripts/ipfs-replication-smoke.mjs`](../../scripts/ipfs-replication-smoke.mjs)
