# Tasks & Rewards

## Where this lives in the app

The sidebar **Tasks** badge counts outstanding items from app state.

| Entry | Route | React surface |
| --- | --- | --- |
| Sidebar → Tasks | `#tasks` | `TasksView.jsx` and `TaskRequestQueue.jsx` |
| Open a task | `#tasks/<id>` or `#tasks?taskId=<id>` | `TaskDetailModal.jsx` |
| Chat → + → Request a task | `#chat` | `ChatSurface.jsx` |
| Task evidence and receipts | Supplied GitHub links and the selected network’s transaction explorer | `TaskDetailPanels` and `TaskForensicsPanel` |

[HYBRID · Task Node v2 · `582d97cd`](../../superstructure/tasks-and-rewards/component.toml)

## What users can do

Request personal work from the current conversation, Context and memory, or
receive a network assignment. Follow pending generation and retry eligible
requests in `TaskRequestQueue`. Open a task to accept or refuse it, submit
evidence, answer review questions and inspect the reward record.

| Work state | Legacy tab | Post Fiat L1 tab |
| --- | --- | --- |
| Outstanding | Outstanding | Open |
| In Review | Verification | In review |
| Refused, rejected, expired or cancelled | Refused | Refused |
| Paid work | Rewarded | Rewarded |

`task-visible-state.js` supplies the base labels. `TasksView.jsx` relabels the
first two in L1 mode. `server/app-state.js` selects the linked L1 address or
Legacy wallet for task reads. `App.jsx` reconciles action receipts against
the account and that address. [Daily Airdrop](profile-and-nfts.md) has its own issuance history.

## How it fits together (data layer, APIs & dependencies)

### From intent to review

`server/task-routes.js` handles `/api/tasks/request`, `/api/tasks/requests`,
`/api/tasks/detail`, `/api/tasks/action` and `/api/tasks/submission`. Intent
assessment at `/api/tasks/request-intent` precedes a request. It does not
allocate payment.

`server/task-request.js` builds request inputs.
`server/task-request-bundle-security.js` guards bundle access. Treat a
supplied CID as a reference that still needs an account check. Migration 012
persists `task_requests`.

`server/network-task-generation-worker.js` processes network work. Migration
039 connects `network_task_allocations` to `network_task_generation_jobs`.
Badge requirements in 072, verifier jobs in 073 and capacity limits in 104
constrain eligibility.

`server/task-generation-worker.js` prepares offers. Acceptance, evidence
submission, verification requests and replies advance the lifecycle defined in
`shared/task-lifecycle.js`. Migration 006 separates `task_events` from
`task_projections`.

`server/task-review-worker.js` drives review. `server/task-review-evidence.js`
supplies evidence handling. Migration 051 records `task_review_publications`
so concurrent attempts can coordinate. Review approval alone does not settle a
reward.

Migration 071 records `sybil_review_runs` and `sybil_review_flags`. A detector
flag is a review lead. Value accountability and blacklist reinstatement use
separate case state in migrations 148 and 164.

`src/features/tasks/TaskRequestQueue.jsx` displays requests and retry state.
`src/features/tasks/TaskDetailModal.jsx` fetches the task detail. The browser
delegates actions and evidence to `src/features/tasks/task-actions.js` and
`src/features/tasks/task-submission-actions.js`. Inspect the latest projection
before retrying a stalled submission.

### PQ publication and reward routing

`server/l1/task-lifecycle-pq.js` resolves the wallet for a new operation. It
verifies uploaded envelopes or seals authority payloads with X-Wing,
XChaCha20-Poly1305 and ML-DSA-87. A `pf.ptr` v5 memo identifies the
`pf.msg.v1` content.

Despite its name, `sealAndAnchorTaskPayloadPq` constructs the memo and returns
pin information. Production refuses a missing pin configuration or a CID
mismatch. Inspect the caller for a submitted transaction and verify its
receipt separately.

`server/l1/fastpay-reward-lane.js` selects settlement from persisted subject
wallet, chain, network or protocol evidence and prior payment guards. Changing
the current account switch must never reroute an existing task to another
chain.

`server/l1/fastpay-payout-postgres.js` leases owned objects and persists the
signed order before broadcast. Migration 169 separates
`l1_fastpay_payout_objects`, `l1_fastpay_payouts` and `l1_fastpay_pin_outbox`.

`server/l1/fastpay-payout.js` can reconcile the same FastPay v3 order hash after a
lost reply. A bare confirmation flag is insufficient. Require the verified
certificate. Consensus fallback needs explicit enablement and evidence that
the lock cannot still pay.

## v2 Quantum-Resistant Chain Status & Known Gaps

HYBRID on `postfiat-testnet-1`. Fly enables offchain task lifecycle, disables
dual writes and disables the task pointer reducer. Legacy PFTL history remains
relevant. An offchain event is no evidence of a v5 anchor.

`TASKNODE_FASTPAY_PAYOUTS_ENABLED` overrides the L1-only default. Fly enabling
L1 alone establishes neither funded objects nor an active payout signer. The
cited tests cover failure recovery without certifying live transfers.

## Migrations & Verification tests

### Migrations

- [`server/db/migrations/006_task_projections.sql`](../../server/db/migrations/006_task_projections.sql)
- [`server/db/migrations/012_task_requests.sql`](../../server/db/migrations/012_task_requests.sql)
- [`server/db/migrations/039_network_task_allocations.sql`](../../server/db/migrations/039_network_task_allocations.sql)
- [`server/db/migrations/051_task_review_publication_locks.sql`](../../server/db/migrations/051_task_review_publication_locks.sql)
- [`server/db/migrations/071_sybil_review_flags.sql`](../../server/db/migrations/071_sybil_review_flags.sql)
- [`server/db/migrations/072_network_badges_identity_approvals.sql`](../../server/db/migrations/072_network_badges_identity_approvals.sql)
- [`server/db/migrations/169_fastpay_payouts.sql`](../../server/db/migrations/169_fastpay_payouts.sql)

### Verification tests

- [`scripts/offchain-task-event-integrity.test.mjs`](../../scripts/offchain-task-event-integrity.test.mjs)
- [`server/l1/wave-c-task-lifecycle-and-gate.test.mjs`](../../server/l1/wave-c-task-lifecycle-and-gate.test.mjs)
- [`server/l1/fastpay-payout.test.mjs`](../../server/l1/fastpay-payout.test.mjs)
- [`server/l1/fastpay-wave-a-hardening.test.mjs`](../../server/l1/fastpay-wave-a-hardening.test.mjs)
- [`scripts/network-badge-verifier-jobs-smoke.mjs`](../../scripts/network-badge-verifier-jobs-smoke.mjs)
- [`server/l1/fastpay-payout-postgres.test.mjs`](../../server/l1/fastpay-payout-postgres.test.mjs)
- [`server/task-review-fastpay-option-d.test.mjs`](../../server/task-review-fastpay-option-d.test.mjs)
- [`scripts/task-review-idempotency-smoke.mjs`](../../scripts/task-review-idempotency-smoke.mjs)
- [`scripts/sybil-review-detector-smoke.mjs`](../../scripts/sybil-review-detector-smoke.mjs)
