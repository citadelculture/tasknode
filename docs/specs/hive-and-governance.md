# Hive Chat, Boards & Governance

[LIVE · Task Node v2 · `a1c87617`](../../superstructure/hive-and-governance/component.toml)

Hive joins a discussion to project work. Board Manager uses project evidence
to allocate tasks. Governance can also compare outputs from two machines. A
chat event, a board decision and a verified replay each have separate records.

## Group delivery

`server/hive-group-routes.js` serves `/api/hive/group/messages`,
`/api/hive/group/channels` and `/api/hive/group/read`. Migration 139 creates
`hive_group_channels`, `hive_group_messages`, reads and bot runs. Migration
168 adds per-channel reads.

`server/hive-relay-config.js` separates read relays from publish targets.
`server/hive-group-relay.js` queries kind 1 events by root tag. These are
shared Nostr discussions. They lack the private inbox's gift wrapping.

Publication opens separate exchanges with deadlines. An acknowledgement from a
mirror alone cannot establish delivery to the read set. Check
`hive_relay_publish_results` and the writer policy in migration 179 when a
message appears missing.

`src/features/hive/HiveGroupChat.jsx` reads the group. Posting at
`/api/hive/group/messages` requires a signed-in member with an activated
messaging identity. Reading a channel and publishing to it have different
requirements.

## Project and report state

`/api/hive/projects` exposes project state. Migration 029 defines
`network_projects`, contributor rows, task references and activity. The Hive
view can lag the task service while an allocation is being recovered.

`server/repositories/board-manager.js` works with leases, runs and action
results from 033. Scheduled work uses `board_manager_jobs` from 042. Migration
099 adds decision and budget records. Inspect `/api/hive/bm-feed` for
transcript activity.

`server/hive-secretary-worker.js` processes Hive Context into secretary
reports. `server/hive-board-secretary-worker.js` handles board memos.
Migration 043 retains `board_manager_secretary_packets` as input to later
decisions.

`server/hive-reports-worker.js` produces reports exposed at
`/api/hive/reports`. A chat digest is insufficient to prove the underlying
report exists. Check `hive_reports` and its verification rows. Reruns have a
distinct operator path.

`src/features/hive/HiveBrainView.jsx` reads the Board Manager feed. The
separate `/api/hive/brain` routes expose run and harvest views under
`server/hive-brain-routes.js`. `src/features/hive/HiveGovernanceView.jsx`
manages governance runs.

## Governance and replay

`/api/hive/governance/sessions` manages session records. Migration 168
separates deliverables and anchors. `server/hive-governance-runtime.js`
collects protocol state, pins material and verifies anchor evidence against L1
transaction reports.

`server/hive-governance-runs-routes.js` exposes
`/api/hive/governance/runs/quote` and the runs collection. Stop and reverify
are run-specific actions. The mention trigger in
`server/hive-governance-mention-trigger.js` restricts automatic launches to
the founder.

The Vast quote selects distinct four-B200 hosts for primary and replay.
Compare all eight rank receipts and token outputs. Recording a run in
`hive_governance_runs` does not imply parity. Migration 174 separates turns
from run events.

`server/hive-governance-vast-worker.js` reconciles run resources. Cancellation
and provider teardown are separate observations. When checking cost exposure,
reconcile the recorded hosts against the provider before declaring the run
closed.

## v2 Quantum-Resistant Chain Status & Known Gaps

LIVE describes Hive in the app. Fly enables group chat and declares a Hive
worker. Relay delivery remains Nostr. A governance anchor on
`postfiat-testnet-1` requires its own accepted chain evidence.

Vast credentials, host supply, a spending cap and runtime initialization
govern paid replay. The test suite uses controlled hosts and receipts. No
rental, successful replay or release of resources is attested here.

## Migration references

- [`server/db/migrations/029_hive_network_projects.sql`](../../server/db/migrations/029_hive_network_projects.sql)
- [`server/db/migrations/033_board_manager_v0.sql`](../../server/db/migrations/033_board_manager_v0.sql)
- [`server/db/migrations/043_board_manager_secretary_packets.sql`](../../server/db/migrations/043_board_manager_secretary_packets.sql)
- [`server/db/migrations/079_hive_reports.sql`](../../server/db/migrations/079_hive_reports.sql)
- [`server/db/migrations/139_hive_group_chat.sql`](../../server/db/migrations/139_hive_group_chat.sql)
- [`server/db/migrations/168_hive_governance_sessions.sql`](../../server/db/migrations/168_hive_governance_sessions.sql)
- [`server/db/migrations/173_hive_governance_vast_runs.sql`](../../server/db/migrations/173_hive_governance_vast_runs.sql)
- [`server/db/migrations/174_hive_governance_run_turns.sql`](../../server/db/migrations/174_hive_governance_run_turns.sql)
- [`server/db/migrations/179_hive_writer_policy.sql`](../../server/db/migrations/179_hive_writer_policy.sql)

## Verification

- [`scripts/hive-governance.test.mjs`](../../scripts/hive-governance.test.mjs)
- [`scripts/hive-governance-vast.test.mjs`](../../scripts/hive-governance-vast.test.mjs)
- [`scripts/hive-relay-boundaries.test.mjs`](../../scripts/hive-relay-boundaries.test.mjs)
- [`scripts/hive-board-secretary-smoke.mjs`](../../scripts/hive-board-secretary-smoke.mjs)
- [`scripts/hive-reports-smoke.mjs`](../../scripts/hive-reports-smoke.mjs)
- [`scripts/board-manager-secretary-packet-smoke.mjs`](../../scripts/board-manager-secretary-packet-smoke.mjs)
- [`server/l1/wave-b-context-gov-security.test.mjs`](../../server/l1/wave-b-context-gov-security.test.mjs)
