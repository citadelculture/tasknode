# Fly Deployment & System Status

## Where this lives in the app

System Status is the default Help page. The app does not register a standalone
`/status` page or `#status` view at this revision.

| Entry | Route or destination | Renderer |
| --- | --- | --- |
| More → Help or Profile → Help → System Status | `#help` or `#help/system-status-home` | `SystemStatusPage` in `src/features/docs/DocsView.jsx` |
| Dashboard refresh | `/api/system/status` | `server/system-status.js` |
| Web and startup checks | `/health`, `/api/health` and `/api/readiness` | Server JSON |
| Fly public origin | [Task Node](https://tasknode.postfiat.org/#help/system-status-home) | Configured app shell |

[LIVE · Task Node v2 · `582d97cd`](../../superstructure/deployment-and-status/component.toml)

## What users can do

Refresh System Status, inspect timestamps, database state, individual worker
observations and links to relevant Help pages. Operators can compare these
with the build ID, startup readiness and process logs. A successful web
probe alone cannot establish that an asynchronous job finished.

Fly separates the web process from nine worker groups. CI checks source and
catalog consistency. A runtime observation must identify the deployed build.

## How it fits together (data layer, APIs & dependencies)

### Build and release

`Dockerfile` uses a pinned Node Alpine base, installs dependencies, builds the
app and calls `scripts/build-runtime-tree.mjs`. Web and worker trees have
different entry points and production dependencies. A combined image is also
defined.

`fly.toml` names tasknodeofficial-dev in iad. The release command runs
`scripts/migrate-db.mjs` before replacement processes use the schema. A failed
migration blocks that release. The manifest alone does not identify the
deployed commit.

The app group runs `server/index.js` with the web role. Fly sends HTTPS
traffic to internal port 8080 and probes `/health`. The minimum running
setting is two. Only the app group mounts the data volume at `/data`.

The process commands remove portrait art credentials from web, migration and
unrelated worker environments. The renderer is the designated image-generation
process. Keep service secrets out of dashboard output.

### Worker assignment

`server/worker-entry.js` rejects roles that would start HTTP or omit
background work. It installs shutdown handling, waits for the database, starts
its group and checks liveness. `server/background-workers.js` defines nine
split groups.

The pftl group starts IPFS replication and cache watcher, sync, archive,
reducer and retention work. Taskgen handles personal and network generation.
Task-review handles review and reinstatement. Context-rewrite processes
document jobs.

Hive starts group chat, secretaries, reports, Vast governance and Board
Manager narration. Memory-profile handles retention, memory, Team context,
public snapshots and recommended connections.

Airdrop starts daily scoring and profile NFT awards. The nft-renderer and
validator-research groups run separately. Starting a group can still leave an
individual feature disabled by configuration.

`server/process-hardening.js` provides shutdown hooks. Fly sets a 45-second
kill timeout. A process exit cannot establish that every external call
completed. Recover from durable claims and receipts on restart.

### Health, readiness and observability

`/health` and `/api/health` return service information including uptime, build
ID and database state. They can return 200 with the database waiting. Check
the body before relying on a web probe.

`/api/readiness` exposes the readiness result. Startup waits for schema
verification and legacy authority migration. Migration 116 records runtime
state migrations. Realtime listener startup has its own failure log.

`server/system-status.js` serves `/api/system/status`. It caches snapshots and
combines pricing, PFTL, task worker and auxiliary observations. Failed
subsidiary reads can produce unknown status. Inspect timestamps and queue age
separately.

`/api/user-observability/event` feeds user observations. Migration 055 creates
`user_observability_events`. Migration 112 defines `api_rate_limit_buckets`.
Neither table is a settlement ledger.

The browser loads status through `src/features/docs/DocsView.jsx`.
`server/system-status-pftl.js` and `server/system-status-task-workers.js`
report different pipelines. Compare their last useful work with the expected
cadence before diagnosing an idle queue.

### CI and SuperStructure ownership

The component-manifests job in `.github/workflows/ci.yml` checks out full
history and runs both Python suites and `scripts/check-superstructure`. The
ownership module enumerates the Git index. Stage files before checking local
additions.

CI leaves strict assurance gating off. Invalid manifests, missing paths and
ownership errors still fail. An empty audit marker records no review. A green
structural check cannot stand in for an independent assessment.

## v2 Quantum-Resistant Chain Status & Known Gaps

LIVE reflects the configured Fly topology and L1 integration. Fly enables
`postfiat-testnet-1` support and retains PFTL workers. It explicitly disables
L1 uptime rewards. External relay and prover readiness require independent
observations.

No deployment or production machine inventory was performed here. Compare
actual release identity, worker heartbeats and end-to-end route results before
declaring an operational rollout complete.

## Migrations & Verification tests

### Migrations

- [`server/db/migrations/055_user_observability_events.sql`](../../server/db/migrations/055_user_observability_events.sql)
- [`server/db/migrations/112_api_rate_limit_buckets.sql`](../../server/db/migrations/112_api_rate_limit_buckets.sql)
- [`server/db/migrations/116_runtime_state_migrations.sql`](../../server/db/migrations/116_runtime_state_migrations.sql)

### Verification tests

- [`scripts/runtime-role-boundary-smoke.mjs`](../../scripts/runtime-role-boundary-smoke.mjs)
- [`scripts/system-status-smoke.mjs`](../../scripts/system-status-smoke.mjs)
- [`scripts/user-observability-smoke.mjs`](../../scripts/user-observability-smoke.mjs)
- [`scripts/test-check-superstructure.py`](../../scripts/test-check-superstructure.py)
- [`scripts/test-component-ownership.py`](../../scripts/test-component-ownership.py)
