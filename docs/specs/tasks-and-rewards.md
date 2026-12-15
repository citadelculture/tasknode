# Tasks, Verification & Rewards

[HYBRID · Task Node v2 · `a1c87617`](../../superstructure/tasks-and-rewards/component.toml)

Personal requests start with a member. Network work starts with an allocation.
Both need a recoverable record of what was requested, which evidence was
reviewed and whether a payment actually settled.

## From intent to review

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

`src/features/tasks/TaskRequestQueue.jsx` starts requests.
`src/features/tasks/TaskDetailModal.jsx` fetches the task detail. The browser
delegates actions and evidence to `src/features/tasks/task-actions.js` and
`src/features/tasks/task-submission-actions.js`. Inspect the latest projection
before retrying a stalled submission.

## PQ publication and reward routing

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

`server/l1/fastpay-payout.js` can reconcile the same v3 order hash after a
lost reply. A bare confirmation flag is insufficient. Require the verified
certificate. Consensus fallback needs explicit enablement and evidence that
the lock cannot still pay.

## Daily Airdrop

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
choice still needs a working driver. In contrast, a previously created task
keeps its original settlement lane.

## v2 Quantum-Resistant Chain Status & Known Gaps

HYBRID on `postfiat-testnet-1`. Fly enables offchain task lifecycle, disables
dual writes and disables the task pointer reducer. Legacy PFTL history remains
relevant. An offchain event is no evidence of a v5 anchor.

`TASKNODE_FASTPAY_PAYOUTS_ENABLED` overrides the L1-only default. Fly enabling
L1 alone establishes neither funded objects nor an active payout signer. The
cited tests cover failure recovery without certifying live transfers.

## Migration references

- [`server/db/migrations/006_task_projections.sql`](../../server/db/migrations/006_task_projections.sql)
- [`server/db/migrations/012_task_requests.sql`](../../server/db/migrations/012_task_requests.sql)
- [`server/db/migrations/020_profile_daily_airdrop_issuance.sql`](../../server/db/migrations/020_profile_daily_airdrop_issuance.sql)
- [`server/db/migrations/039_network_task_allocations.sql`](../../server/db/migrations/039_network_task_allocations.sql)
- [`server/db/migrations/051_task_review_publication_locks.sql`](../../server/db/migrations/051_task_review_publication_locks.sql)
- [`server/db/migrations/071_sybil_review_flags.sql`](../../server/db/migrations/071_sybil_review_flags.sql)
- [`server/db/migrations/072_network_badges_identity_approvals.sql`](../../server/db/migrations/072_network_badges_identity_approvals.sql)
- [`server/db/migrations/169_fastpay_payouts.sql`](../../server/db/migrations/169_fastpay_payouts.sql)

## Verification

- [`scripts/offchain-task-event-integrity.test.mjs`](../../scripts/offchain-task-event-integrity.test.mjs)
- [`server/l1/wave-c-task-lifecycle-and-gate.test.mjs`](../../server/l1/wave-c-task-lifecycle-and-gate.test.mjs)
- [`server/l1/fastpay-payout.test.mjs`](../../server/l1/fastpay-payout.test.mjs)
- [`server/l1/fastpay-wave-a-hardening.test.mjs`](../../server/l1/fastpay-wave-a-hardening.test.mjs)
- [`scripts/network-badge-verifier-jobs-smoke.mjs`](../../scripts/network-badge-verifier-jobs-smoke.mjs)
- [`scripts/reinstatement-smoke.mjs`](../../scripts/reinstatement-smoke.mjs)
- [`server/l1/fastpay-payout-postgres.test.mjs`](../../server/l1/fastpay-payout-postgres.test.mjs)
- [`server/task-review-fastpay-option-d.test.mjs`](../../server/task-review-fastpay-option-d.test.mjs)
- [`scripts/task-review-idempotency-smoke.mjs`](../../scripts/task-review-idempotency-smoke.mjs)
- [`scripts/sybil-review-detector-smoke.mjs`](../../scripts/sybil-review-detector-smoke.mjs)
- [`scripts/airdrop-payment-guard.test.mjs`](../../scripts/airdrop-payment-guard.test.mjs)
