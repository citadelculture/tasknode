# Tasks

Tasks are account- and wallet-linked work objects. Current production records
offchain task events and projections in Postgres. Historical signed PFTL
pointers and encrypted IPFS payloads retain a cache/replay path. The Tasks UI
reads `task_projections`; an economic reward requires its actual publication
and settlement evidence. A `postgres:` or `offchain:` reference is not a signed
PFTL transaction. Reviewed September 5, 2026.

This page and `Architecture -> Task Async Engine` are the current product
contract for the app-backed task lifecycle. Historical signed-publishing details below describe the compatibility path,
not a requirement that every current task action writes a PFTL pointer.

## What The User Sees

The Tasks surface is reached from the left navigation. It shows a compact task queue with four tabs:

| Tab | Meaning | Cap |
| --- | --- | --- |
| Outstanding | Proposed, accepted, or initially submitted tasks that still require user action. | No cap. Active work must not disappear. |
| Verification | Tasks with a verification request or verification response waiting for authority review. | No cap. Active work must not disappear. |
| Refused | Rejected, refused, expired, or cancelled tasks. | UI may paginate later; chat context currently caps refused history at 10. |
| Rewarded | Tasks that reached a terminal reward outcome. | UI may paginate later; chat context currently caps rewarded history at 12. |

The top summary shows outstanding count, PFT in flight, synced task-record count, and — when present — processing and needs-attention request counts. Deadlines render as calendar dates, such as `May 20`, while real event and review timestamps render with time and timezone. This prevents date-only deadlines from showing as misleading `12:00 AM` event times.

`GET /api/tasks` also returns task sync integrity from the cache layer. The healthy sync statuses are `ready`, `empty`, `indexing_lag`, and `reducer_attention`. `indexing_lag` means the cache has a newer task pointer than the projected row has consumed. `reducer_attention` means failed reducer work exists for one or more visible tasks. Degraded reads use `database_error` (the projection cache could not be read at all) or `integrity_unavailable` (rows are visible but the integrity check could not finish); both are covered by the backoff policy below. The UI should treat all of these as indexing/read states, not as final lifecycle states.

Network-pushed work appears in the same task queue, not in a separate lifecycle. Visible task labels are intentionally limited to `Personal`, `Network`, or `Alpha`; implementation categories such as engineering are not shown as task types. Project/routing metadata stays in the backing payload and forensics, while the list and detail page focus on the normal task lifecycle: accept or refuse, submit, verify, reward, and audit.

Task detail keeps the current requirement visible as the user moves through the lifecycle. After an accept action reaches the accepted state, Overview shows an accepted confirmation and a Submit shortcut instead of leaving the user to infer that the accept worked. The Submit tab shows a three-step Evidence, Review, Submit progress strip. Preparing a file or screenshot can show a local read/processing message, but that preparation does not complete the Submit step; the progress strip reaches the final complete state only after the evidence submission is durably accepted.

`Request task` is not the Network Task entry point. `Request task` creates a user-requested personal task proposal. Network Tasks are routed by the production Kimi K3 manager through authorized board commands when a project needs work and a candidate is eligible. The obsolete GLM selector and legacy automatic Fly manager have been removed.

Browser requests, retry and dismissal share the server's strict request-body contract, including account and attempt guards. An offer is published only after its task and submission instructions pass structural validation and a separate readiness review. The review must assess every step individually; metadata labels and placeholders do not count as contributor actions. Missing, duplicate, or rejected step assessments fail validation and enter the existing retry flow. Cached unpublished drafts require approval for the current review version, prompt, and exact candidate; already-published offers retain their identity.

The reliability change makes the eligibility panel use the same candidate and
account-capacity rules as task creation: linked delivery wallet, verified badge,
and available configured capacity. Wallet indexing and the Network Diagnostic
Report enrich routing context; they appear as informational progress and cannot
be presented as reasons to block an otherwise eligible account. Capacity counts
all active reservations and tasks, even when the displayed blocker list is paged.
These changes are implemented locally and await the next deployment; see the
[implementation ledger](../../plans/tasknode-reliability-implementation-2026-09-05.md).

Eligible means Kimi may route suitable work. Selection, durable allocation,
generation and visible task projection remain separate stages. Personal tasks
can inform routing without becoming Network Task capacity blockers.

Task Node automatically queues a missing Network Diagnostic Report for signed-in accounts with an active linked PFT wallet. The memory worker sweeps those accounts, and eligibility reads also self-heal a missing report server-side. Rewarded task history can trigger a refresh when routing context changes, and the Memory refresh control still forces an explicit rebuild. The user does not need to open Memory or click refresh for the report to be generated, and there is no flow for requesting the report from Hive, Board Manager, or an operator.

## Network Task Eligibility Panel

The Tasks page renders a compact `Network Task Eligibility` panel above the task queue so a contributor can answer "why am I or am I not getting Network Tasks?" without asking Hive Chat. The panel is `src/features/tasks/NetworkTaskEligibilityPanel.jsx`; its display logic is the pure module `src/features/tasks/network-task-eligibility-state.js`.

The panel reads `tasks.networkTasks`, the `getNetworkTaskEligibility` payload that `server/repositories/tasks.js::listTaskState` already attaches to `GET /api/tasks` and the app-state task refresh. It adds no endpoint, no extra polling, and no client-side observability writes; capacity-check events stay owned by the existing server-side eligibility path.

When the status is `at_capacity`, the blocker list shows the active Network Task title, task id, lifecycle state, reward offer, accept-by window or work deadline, and account/wallet scope when the projection has those fields. A proposed task should therefore read as work waiting for the contributor to accept or refuse, not as an opaque capacity outage.

The header always shows the routing wallet prefix being evaluated and the overall status in the production plain language. Server statuses map to plain labels as follows:

| Server status | Plain label |
| --- | --- |
| `available_for_routing` | Eligible |
| `at_capacity` | Capacity blocked |
| `badge_required` | Badge needed |
| `profile_required`, `profile_pending`, `profile_failed` | Report queueing, processing, or retrying |
| `wallet_sync_pending` | Wallet sync in progress |
| `setup_required` | Wallet link needed |
| `sign_in_required` | Sign in required |
| `unavailable` or unrecognized | Eligibility unavailable |

`validation task needed` and `operator hold` are reserved production-scope labels with no server status yet, so the panel must not synthesize them. `no suitable task right now` is the explanation attached to the Eligible state: an eligible contributor still waits for Hive Board Manager to route work when an active project needs it.

The expanded body shows the gate checklist in routing order with pass/fail marks, the server `detail` copy per gate, and the server `action` copy for the first failing gate as the explicit next step. The wallet-indexing and routing-profile rows show informational progress; neither becomes the first failing gate. Task Node queues the report automatically. Capacity blockers render with the task title (task ID fallback), lifecycle state, blocker kind (allocation, generation job, or proposed task), and the owning wallet prefix or `account-wide` when the blocker has no candidate wallet yet, so multi-wallet contributors can tell wallet-bound blockers from account-scoped ones.

The panel is expanded by default whenever the user is not eligible and the verdict is readable; it collapses to a one-line status when eligible, while loading and `unavailable` states also start collapsed. The user can toggle it either way. If eligibility data is missing or the server reports `unavailable` (signed out before load, database error), the panel says so plainly instead of guessing a checklist.

Regression coverage lives in `scripts/network-task-eligibility-panel-smoke.mjs`: every server status maps to the right plain label, blocker scope labels derive wallet prefix vs `account-wide` correctly, the first failing gate carries the server action copy, and loading/unavailable states stay honest.

## List And Detail State Consistency

The task list, tab counts, and task detail page must agree because they read the same projected lifecycle. If the detail page says a task is rewarded, the list must not keep showing that task under Verification.

`src/features/tasks/task-visible-state.js` is the single frontend reconciliation contract for task visibility. It owns task buckets, tab counts, PFT in flight, selected-task lookup, row-level sync labels, receipt pruning, global sync-notice eligibility, and the polling policy consumed by `TasksView`. `TaskDetailModal.jsx` must use the same visible-state helpers when a stale detail response arrives after a signed lifecycle action.

Refresh failures must be treated as state-boundary bugs, not one-off task records. A task can be visibly stale while the database projection, chain cache, or reducer is still catching up. The Tasks page must keep refreshing when either the lifecycle itself is active or the sync metadata says the projection is behind cached pointers.

The repair belongs in the shared lifecycle and sync contract, not a hard-coded task patch. `shared/task-lifecycle.js` defines canonical lifecycle meaning, `server/repositories/tasks.js` returns the canonical projection and detail read models from `task_projections` and `task_events`, and `src/features/tasks/task-visible-state.js` decides what the browser may temporarily show while projection catches up. `GET /api/tasks` uses the lifecycle contract when returning sync metadata, and the Tasks page uses the reconciled output to keep polling until the projection catches up or reaches a terminal state such as `rewarded`, `refused`, or `cancelled`.

After a successful signed task action, the browser records a short-lived task action receipt in `src/features/tasks/task-action-receipts.js`. That file only creates, stores, loads, and expires receipts. It must not own lifecycle reconciliation. The receipt includes the account, wallet, task ID, expected next state, transaction hash, and timestamp. The list, tab counts, URL-selected task, and detail modal all read the same receipt-aware task state from `task-visible-state.js`. If `GET /api/tasks` or `GET /api/tasks/detail` still returns the older projected status, the receipt keeps the visible card and the open detail modal at the signed state and marks the row as `syncing`. While a pending action receipt is visibly overlaying a task, it forces task polling with projection refresh so terminal states such as `rewarded` replace `Awaiting review` without a hard browser refresh. Observed-state receipts (canonical detail already seen elsewhere) keep the overlay but do not force fast polling. The detail modal must not repaint an accepted task as proposed just because a stale detail fetch returned before projection catch-up finished. Once the projection reaches that state, advances beyond it, reaches a terminal state, or the receipt expires, the receipt is removed.

Ordinary one-task indexing lag is a row-level syncing state, not a product-wide warning. The large sync notice is reserved for reducer failures or broader indexing lag across several task rows.

In plain English:

1. A task card can sit in Verification while the system is waiting for evidence or review.
2. While it is in that review loop, the list keeps checking the projection cache.
3. If the cache has a newer task pointer than the projected row, the list keeps checking even if the visible task is still Proposed.
4. Terminal states stop active refresh because no later lifecycle event is expected for the normal task loop.
5. A signed submit, accept, refuse, or cancel result cannot be overwritten by a stale list response while the projection catches up.

Regression coverage lives in `scripts/task-lifecycle-smoke.mjs`, `scripts/task-action-receipts-smoke.mjs`, `scripts/task-detail-optimistic-state-smoke.mjs`, `scripts/task-visible-state-smoke.mjs`, and `scripts/task-workflow-visibility-smoke.mjs`. These checks assert that worker-facing review-loop states stay on the fast forced-refresh tier while `verification_requested` (which waits on the user) stays on the slow 10s tier, projection lag keeps a proposed task polling, terminal `rewarded` tasks do not keep the page polling forever, stale projections cannot overwrite a signed task action, list/detail overlays follow the same lifecycle progress rules, accepted tasks keep a clear submit shortcut, file preparation cannot masquerade as submitted evidence, hard refresh and no-hard-refresh states match, and ordinary one-task lag does not trigger the global sync banner.

## Task State Convergence

When the task list and task detail disagree, first identify which state boundary is stale. Do not repair the literal task row until the boundary is known.

The canonical active read model is `task_projections`. `server/repositories/tasks.js::listTaskState` reads it for `GET /api/tasks`; `server/repositories/tasks.js::getTaskDetail` reads it for `GET /api/tasks/detail`; `server/task-routes.js` can force targeted projection work when either endpoint is called with `refreshProjection=1`. Pre-cutover PFTasks rows are a separate wallet-owned, read-only archive in `legacy_pftasks_tasks`. They can render terminal historical cards and details, but never enter active projections, routing, rewards, polling pressure, or capacity. If `task_projections.status` is already terminal, such as `rewarded`, but an open browser tab still renders `Awaiting review`, the reducer is not the immediate failure. The browser is holding stale app state.

The browser convergence path is:

1. `src/main.jsx::TasksView` calls `reconcileTaskVisibleState` before rendering counts, tabs, task rows, request strips, and sync notices.
2. `src/features/tasks/task-visible-state.js::reconcileTaskVisibleState` merges server task buckets with any local task-action receipts, computes active request state, and returns the polling policy.
3. `src/features/tasks/task-visible-state.js::needsLegacyTaskRefresh` keeps worker-facing review-loop states (`submitted`, `verification_response_submitted`, `reward_decided`) refreshable until the projection moves on.
4. `src/features/tasks/task-refresh-policy.js::taskRefreshPolicy` decides whether the Tasks surface should keep polling and whether the poll should force projection refresh.
5. `src/main.jsx::TasksView.refreshCanonicalTaskState` calls `refreshAppState({ taskProjectionRefresh: true })` through the `onRequestSettled` prop.
6. `src/main.jsx::TasksView` also refreshes canonical task state when the Tasks tab regains browser focus or returns from hidden to visible.
7. `src/main.jsx::closeTaskDetail` forces a canonical task refresh when the user closes a task detail view and returns to the list.

The detail convergence path is:

1. `src/features/tasks/TaskDetailModal.jsx::commitTaskDetailResult` receives `GET /api/tasks/detail` responses.
2. `src/features/tasks/task-action-receipts.js::taskActionReceiptFromObservedTask` turns an observed canonical detail status into a receipt-like visible-state update.
3. `src/features/tasks/task-visible-state.js::overlayTaskDetailWithVisibleState` prevents a stale detail response from moving the modal backward while the projection catches up.
4. `src/features/tasks/task-visible-state.js::mergeTaskStateWithActionReceipts` applies the same progress rules to the list, so a detail observation such as `rewarded` can advance the visible row instead of leaving the row in `Verification`.

Use this diagnostic order for stale task reports:

1. Query `task_projections` for the task ID. If the status is already the expected terminal state, inspect browser refresh/convergence code first.
2. Open task Forensics and check `forensics.integrity.projectionBehindCachedPointer`. If true, the cache has a newer pointer than the projection consumed.
3. Check `pftl_cache_reducer_events` for pending, processing, or failed reducer work for that task ID.
4. If reducer work is failed or missing, use `npm run task-replay-repair -- --task-id=<task_id> --apply`.
5. If reducer state is clean but the browser list is stale, verify the Tasks page can refetch app state through `GET /api/tasks?refreshProjection=1`, focus/visibility refresh, modal-close refresh, and receipt pruning.

The common failure pattern is: detail or forensics shows a reward event, `task_projections.status='rewarded'`, but the list still shows `Awaiting review` until a hard refresh. That is a browser state convergence bug. The list must refresh canonical projections when the user returns to the Tasks surface, and it must not rely on a full page reload to replace stale review-loop rows with terminal rows.

The `Request task` button opens a modal for a work description. The browser
calls `POST /api/tasks/request` for configuration and follows the deployment's
intake path. Current offchain mode records a durable request directly. The
signed compatibility path builds/encrypts/pins the bundle and submits a user
wallet pointer. Rich bundle preparation can include saved Context, memories,
recent chats and queue history; the Corbanu terminal fast path uses a separate
minimal bundle with those sections empty.

After successful intake, `task_requests` holds the durable receipt. The Tasks
page shows active generation and unresolved failures in its request strip.
Failures remain visible until retried or explicitly dismissed. **Dismiss** closes
only that failed request, retains its history and cannot cancel a generated task
or an active worker. Owner and attempt checks protect stale clicks. Failed
requests do not count as processing or force continuous refresh. Operator-only
failed Network Task preparation rows remain hidden audit records. Once a task is
generated, its projected card becomes the interaction surface. The `published`
receipt status also covers direct offchain intake and does not prove a signed
pointer exists. Request pages put unresolved items first; latest-request handoff
and sync timestamps use actual timestamps rather than the first displayed row.

A cached hydration failure does not trigger a sync warning when the same account,
wallet, task, transaction hash and CID already exist in both the task event store
and the current nonempty projection, or when that projection points to a later
recorded event in the same account/wallet/task history. A failed old offer fetch
must not keep warning after the task has progressed to reward. Unmatched failures still warn; the original
failed rows remain in the audit history.

A signed request is not the same thing as a proposed task card. Durable task cards appear after `server/task-generation-worker.js` claims the `task_requests` row, decrypts the request bundle, calls the task-generation prompt/model, emits an encrypted `pf.task.offer.v1` pointer from the authority wallet, syncs PFTL, and the reducer projects the offer into `task_projections`.

The Tasks page must not stop refreshing at the exact moment a request receipt
leaves the active strip. That is the handoff where the generated offer may have
been published but the visible `task_projections` row may still be catching up.
After a task request is recorded, or after active request count drops from
nonzero to zero, the browser keeps a bounded settle window: it refreshes app
state every `2.5s` for up to `90s` with task projection replay enabled. Opening
the Tasks route also performs a projection refresh. If a new outstanding task
appears during the settle window, the UI returns to the `Outstanding` tab. This
prevents the empty task-list state where a card exists or is about to exist, but
the user must reload the whole page to see it.

`GET /api/app-state` also returns server-authored request handoff metadata in
`tasks.sync.handoff`. The browser uses that metadata to distinguish
`generated_visible`, `generated_projection_pending`, active processing, and
failed attention states instead of inferring the handoff only from a local
active-request count. `generated_projection_pending` is an active sync state
even when the request receipt is no longer shown; it keeps forced projection
refresh enabled until the generated task card is present in `task_projections`.
Task app-state application is monotonic: an older task
snapshot, lower projection count, or lower request handoff rank cannot overwrite
a newer task snapshot in an open tab even if app-state refresh responses return
out of order during PFTL/RPC recovery.

Forced projection refresh from `/api/app-state?taskProjectionRefresh=1`,
`/api/tasks?refreshProjection=1`, and task detail refresh is best-effort and
coalesced per account/wallet. These routes must not block the app shell while
PFTL sync, reducer replay, or the Postgres pool is under pressure. If the task
projection cache cannot be read, the Tasks response returns
`sync.status='database_error'` with `requiresRefresh=true` instead of an HTTP
500. Open browser tabs keep the last known task snapshot when a temporary
database-error response would otherwise replace it with a lower projection
count.

The same rule applies after task evidence is submitted. The detail modal calls
`GET /api/tasks/detail?refreshProjection=1` while polling for the signed
evidence transaction and the next review state. The Tasks list also forces
projection refresh while states genuinely awaiting the review worker —
`submitted`, `verification_response_submitted`, or `reward_decided` — are
active. A user should not need to reload the browser to see a verification
request appear after the review worker publishes it. `verification_requested`
is different: the next event is the user's own verification response, so it
sits on the slow tier; cross-device changes are covered by the route-open and
focus/visibility refreshes.

The list refresh policy tiers are:

| State / condition | Poll cadence | Forced projection refresh |
| --- | --- | --- |
| Pending optimistic action receipt (signed action not yet projected) | 2.5s | Yes |
| `submitted`, `verification_response_submitted`, `reward_decided` (awaiting worker) | 2.5s | Yes |
| Processing task requests (signing/queued/generating/recently published) | 2.5s | Yes |
| Request handoff (`generated_projection_pending`) or post-request settle window | 2.5s | Yes |
| Projection indexing lag / pending reducer work | 2.5s | Yes |
| `accepted`, `verification_requested` (awaiting the user) | 10s (server `nextPollMs`) | No |
| Failed task request (attention state, <24h) | No refresh pressure; strip stays visible | No |
| `database_error` / `integrity_unavailable` | Backoff: 5s, then 10s, then 30s cap; reset on success | No |
| Terminal states (`rewarded`, `refused`, `rejected`, `expired`, `cancelled`) | None | No |

The browser only clamps polling down to the 2.5s tier while an optimistic
action receipt is actually pending; otherwise it respects the server
`nextPollMs` (floor 1s, ceiling 30s), so the server's slow tier stays
reachable. On `database_error` or `integrity_unavailable`, the client keeps
polling app state with exponential backoff but never sets
`taskProjectionRefresh=1`: a forced sync/reduce write pass against a failing
database is the wrong remediation. The backoff counter lives in
`src/main.jsx::TasksView`; the policy math stays pure in
`src/features/tasks/task-refresh-policy.js::taskReadFailureBackoffMs`.

Submission, lifecycle, and review-worker publication routes also trigger a
best-effort targeted projection refresh. After the signed transaction returns a
hash, the route syncs the relevant wallets and asks the reducer to claim pending
work for that exact `task_id` and transaction hash before falling back to normal
batch reduction. This reduces avoidable queue delay, but the browser receipt
remains the user-visible source of continuity while IPFS, wallet history, or
reducer replay catches up.

Task lifecycle actions must also preserve the current in-app route while the
browser signs, submits, and refreshes task state. If an action briefly falls
back to an auth path or strips a hash-only Task Node route such as
`/#tasks/<task_id>`, the client restores the captured route after the action
settles. Explicit navigation to a different Task Node view during the pending
action is left alone. Regression coverage lives in
`scripts/task-action-route-smoke.mjs`.

On Fly, task generation and review both depend on the `worker` process group.
Deploys must use `npm run fly:deploy`, which runs `npm run fly:background-guard`
after the image rollout. If request receipts remain queued, offers do not
appear, or submitted tasks do not advance to `Verification requested`, verify
the active Fly `worker` is `started` before treating task data as corrupt.

## Task Generation Contract

Generated offers must match the browser UX. The task-generation prompts in
`prompts/task_engine/taskgen_personal_v1.md` and
`prompts/task_engine/taskgen_network_v1.md`, plus worker validation in
`server/task-generation-worker.js`, enforce this contract:

Personal, Network, and Alpha task generation all use the shared `strict_json`
capability, currently `deepseek/deepseek-v4.1-flash-1017`. The same resolved model is written into
the replay identity and provider metadata so cached generations cannot be
labeled as a model different from the outbound request.

| Contract | Current behavior |
| --- | --- |
| Evidence surfaces | Text, URL, screenshot/image, uploaded file or document, public commit link when explicitly appropriate, or mixed evidence made from those surfaces. |
| Unsupported evidence | Video, screen recording, audio, live calls, calendar invites, or any other proof type the app cannot submit must not be requested. Before/after proof should use screenshots plus text, code excerpt, URL, or file evidence. |
| Step count | New generated tasks must contain 2 to 5 concrete steps. One-step and zero-step generated tasks fail worker validation. |
| Public repository proof | `github_commit` should be used only when the user explicitly provides or requests a public commit or repository evidence path. Private/local work should use screenshot, text, file, or mixed evidence. |
| Task card wording | Generated prose never blocks task creation. The model is prompted for a concrete title, steps, artifact, and evidence, while the worker validates only the mechanical output needed to publish the task. |
| URL evidence safety | The review worker may extract public URL evidence, but it does not fetch unsupported schemes, credentialed URLs, localhost, private IP ranges, metadata IPs, or DNS names that resolve to private addresses. Up to five redirects are followed, with URL and DNS safety checks repeated for each target. |
| Context document input | `server/task-request.js` converts the saved rich-text Context document into readable text and includes up to 60,000 compacted characters in `context.primary_context_doc.summary`. The request bundle keeps digest, revision, and word count provenance, but does not include UI budget percentages or clipping telemetry. |
| Canonical source | Current generated offers are offchain `pf.task.offer.v1` events written transactionally with `task_projections`. Historical signed tasks retain their PFTL/IPFS record and reducer path. |

Taskgen retries are replay-guarded. `server/task-generation-worker.js` builds a replay key from the request bundle CID/digest, source payload digest, taskgen input digest, prompt digest, model, task class, and reward/deadline policy versions. Once a request produces normalized taskgen output, `taskgen_replay_cache` stores that output and task id before the worker publishes the offer. A retry with the same replay key reuses the stored output instead of calling the model again; a retry after a recorded offer reuses the stored offer CID/tx hash instead of publishing another live `pf.task.offer.v1`. A changed source packet, prompt/model, request bundle, or policy version intentionally gets a different replay key.

Gateway task generation has a 240-second per-provider-attempt deadline by default;
Vercel and Ambient attempts can each consume that allowance without an outer
caller deadline. Provider
timeouts, rate limits, HTTP 5xx responses, and recognized transport failures are
requeued durably with bounded exponential backoff until the configured worker
attempt limit is reached. Malformed provider JSON and missing required protocol
fields remain terminal immediately; generated wording and routing metadata do
not block task creation. The retry timestamp lives on
the request row, so a worker restart or machine replacement cannot discard the
delay or the remaining attempt count.

Network Tasks and Alpha Tasks use the separate network taskgen prompt. Kimi K3 selects the board and eligible contributor through `bm task create`, which queues the shared network generation path. The worker prepares the encrypted request bundle and `server/task-generation-worker.js` generates the title, steps, submission requirement, and verification policy. DeepSeek V4.1 Flash remains the downstream task generator.

The network prompt treats generated tasks as coordination units for contributors
who may not know each other. A compliant Network Task should advance Post Fiat,
Task Node, the shared data lake, or collective capital formation while producing
a scoped artifact with reviewable, sybil-resistant proof. The assignment should
translate project or Task Manager shorthand into plain-English work on a named
surface, document, data state, code path, or artifact.

The packet path is Task Manager selection -> Board Manager-compatible
`payload.network_task` ->
`network_task_allocations` / `network_task_generation_jobs` ->
encrypted `pf.task.request_bundle.v1` with a `pf.hive.network_task_request.v1`
block -> `pf.taskgen.input.v1` -> offchain `pf.task.offer.v1` and task projection. That path keeps
Network Tasks in the normal task lifecycle while preserving the project routing,
candidate fit, reward band, and source payload digest for audit.

After generation, task status comes from the validated lifecycle's events and
`task_projections`, including current offchain writes and historical reducer
replay. Hive/project rows mirror that status; they do not replace task-state
authority. Board agents can still make permitted review/management commands.

When a project-linked Network Task reaches `rewarded`, `syncNetworkTaskProjection` schedules a Board Manager follow-up job for two minutes after the reward event. That job is only a Hive board inspection trigger. It is idempotent by task and last reward transaction, and the worker skips it if any Board Manager run has already completed after the reward timestamp. This retained follow-up row does not prove a retired automatic Board Manager process will consume it; inspect the active routing/agent owner.

After durable intake, the service requests an immediate in-process generation
tick; the periodic `worker-taskgen` loop is the backstop. Current timer helpers
check enable flags rather than process roles, so generation can also execute
in a caller process. Clients refresh the receipt until the persisted offer is
visible through `task_projections`; there is no offer-pointer indexing wait in
the current direct-write generator.

Clicking a task opens a task detail popout with three tabs:

| Detail tab | Purpose |
| --- | --- |
| Overview | Human-readable task contract, current status, reward outcome, and stop action when the task is not terminal. |
| Submit | One signed evidence path containing up to two evidence artifacts. The browser encrypts the evidence locally, pins it to IPFS, and signs a PFTL `TASK_SUBMISSION` pointer from the linked wallet. |
| Forensics | Chain audit view: pointer transactions, CIDs, decrypted payload fields, raw payload, and replay integrity. |

On desktop the task detail covers the Tasks workspace as a smooth in-place pane, not as a separate app screen. The left app shell remains visible so the user keeps their place in the Task Node, and the close pill returns to the task queue. On narrow mobile screens the same detail surface expands to the full viewport because there is not enough horizontal room for a pane.

The detail pane must render immediately from the visible `task_projections` row that backed the clicked task card or URL-selected task. `GET /api/tasks/detail` enriches that seeded view with actions, forensics, wallet roles, submissions, and reward outcome data in the background; it must not block the user behind `Loading task detail` when a visible task projection is already available.

## Copy Task Flow

Task list rows do not expose copy controls. Clicking a row opens the task detail card, where the user can inspect the task before exporting it.

The task detail header contains a subtle `Copy task brief` action next to the task ID. That action copies a plain-text task brief designed to be pasted into Codex or another external worker. The copied payload includes:

- title;
- task ID and request ID when available;
- kind, status, reward, and deadline;
- objective / description;
- numbered steps;
- verification requirements;
- current verification request when the task is in a follow-up verification loop;
- requested output guidance for the external worker.

The visible task ID remains separately copyable as an explicit ID-level affordance, but it is not the main handoff path. The formatting is produced by `src/features/tasks/task-copy-format.js`, with regression coverage in `scripts/task-copy-payload-smoke.mjs` across accepted, rewarded, and verification-requested task examples.

## Current Task Detail Behavior

The detail header always shows:

- task title;
- full task ID;
- status;
- deadline label and value. Proposed tasks without a work deadline show the
  server-owned `Accept by` window. Accepted tasks do not keep showing that
  accept-by timestamp as a work deadline; if no `deadline_at` exists, they show
  `No deadline`;
- displayed reward;
- indexed event count.

The Overview tab renders the task description, steps, verification requirement, and any reward outcome. Current reward reviews close with one `pf.reward.v1` event. If the payload has `reward_pft: 0`, the page shows `No PFT paid` and explains that the one-drop transaction is only the encrypted outcome carrier, not an economic reward. The detailed reason and feedback are not hard-coded. They are read from the reward payload:

- `score.decision`;
- `score.reward_pft`;
- `score.completion`;
- `score.evidence_quality`;
- `score.reason`;
- `score.user_feedback`.

Task steps come from the decrypted `pf.task.offer.v1` payload. The reducer preserves those steps in `task_projections.metadata_json.generatedTask.steps`; the UI must not invent a one-step list from the submission requirement when real generated steps exist.

## Refuse And Cancel

Users must be able to stop a task even after it has entered the verification loop. The UI action depends on the current task state:

| State | UX action | PFTL transition |
| --- | --- | --- |
| Proposed | Refuse task | `refused` |
| Accepted, submitted, verification requested, awaiting review | Cancel task | `cancelled` |
| Reward pending (`reward_decided`) | No stop action | The authority reward outcome is already in flight. |
| Refused, rejected, cancelled, expired, rewarded | No stop action | Terminal state. |

The stop action is shown directly on Overview. Proposed tasks expose Accept
and Refuse; accepted/review-loop work exposes permitted cancellation. The
server action model supplies the allowed transition. Current offchain mode
writes a validated event/projection. On the signed compatibility path, the
browser unlocks its vault, encrypts `pf.task.update.v1` and signs a `TASK_UPDATE`
pointer. Local wallet signing is not a requirement of the terminal offchain API.

The seed never leaves the browser. On the signed compatibility path the server receives:

- encrypted IPFS payload;
- prepared transaction request;
- signed transaction blob;
- task ID and action metadata.

After submission, the server does a best-effort wallet sync and reducer pass so the task projection updates from the chain cache. The UI should still treat PFTL confirmation and reducer projection as asynchronous.

## Evidence And Review

The Submit tab has one primary button when the current task state accepts evidence: `Submit evidence`. If the task is already `Submitted`, `Awaiting review`, `Rewarded`, or otherwise closed to evidence, the Submit tab shows a read-only state card instead of the evidence form. This prevents the user from seeing an old task prompt while the authority is reviewing an indexed submission.

A user can include one or two artifacts in the same signed packet, which covers common verification asks such as text plus screenshot or code plus terminal output. The second artifact is opt-in through `Add second evidence`; clicking it immediately adds a second draft without requiring Evidence 1 to be filled first. Mixed evidence tasks start with one text draft, and the second draft defaults to screenshot so the user can intentionally build a text-plus-screenshot packet. New tasks and new submission phases start with one empty artifact so stale draft fields do not carry from initial submission into verification response.

Screenshot and file uploads use a Task Node styled picker, not the native browser `Choose File` control. The browser route is:

1. For screenshot evidence, the browser reads the selected image and calls `POST /api/tasks/submission` with `phase: process_evidence`.
2. The server uses `prompts/task_engine/evidence_screenshot_read_v1.md` with the shared `verification_vision` capability, currently Kimi K2.7 Code, to extract visible proof text. The raw screenshot bytes are not placed in the final PFTL evidence payload.
3. `POST /api/tasks/submission` configures the task, confirms the current state accepts evidence, and returns the Task Node encryption pubkey.
4. The browser builds `pf.task.submission.v1` for initial evidence or `pf.task.verification_response.v1` for verification evidence. The payload includes `evidence_items` with a maximum of two compact artifacts. If two artifacts are present, the top-level `artifact_type` is `mixed`; each item keeps its own type, value, file metadata, SHA-256, extracted text or screenshot description, and processing metadata. It does not embed raw base64 media.
5. The browser encrypts the compact payload to the user key and Task Node key.
6. `POST /api/tasks/submission` pins the encrypted payload and prepares a PFTL pointer transaction.
7. The unlocked wallet signs locally.
8. The server submits the signed transaction and returns the tx hash as soon as PFTL accepts it.
9. Wallet sync and reducer projection are scheduled asynchronously. The UI should show the publish result immediately, then refresh task state as indexing catches up.

The task detail modal keeps its own local detail state while it is open. It seeds that state from the visible task-list projection, then replaces or enriches it with `GET /api/tasks/detail` when the richer response arrives. After a successful evidence transaction, the modal updates optimistically to `Submitted` or `Awaiting review` and polls task detail for the submitted transaction hash so the user is not left looking at the old prompt while indexing catches up.

The Tasks page refresh policy is driven by the shared lifecycle contract in `shared/task-lifecycle.js` and the server metadata returned by `GET /api/tasks`. Initial submissions can be advanced by the review worker into `Verification requested`; verification responses can be advanced into `Rewarded` after the authority scores the evidence and publishes the terminal `pf.reward.v1` outcome. The list and tab counts should therefore follow the projection cache without a manual browser reload.

The review worker is a production dependency, not an optional enhancement. On
Fly it runs in the `worker-task-review` process group; a passing public `/health` check does
not prove this loop is alive. `npm run fly:worker-guard` is the operator check
for stuck review-loop states.

Task product flags such as personal/network/alpha task enablement and daily reward cap are read from `server/task-product-config.js`, not embedded in the empty task state.

Accepted tasks accept initial evidence. Verification-requested tasks accept verification evidence. Proposed tasks must be accepted or refused before evidence can be submitted.

Terminal evidence submissions and verification responses accept full reports up to 120,000 characters in `summary`, matching the existing text-evidence storage limit. The complete JSON request must fit within 1 MiB, including evidence items and UTF-8 encoding. Reports above these limits are rejected before submission; callers should retain the original report rather than silently truncate it. The former 24,000-character summary cap no longer applies to the terminal evidence route. The full report is retained as the primary text artifact even when the terminal also extracts citation URLs; those links must not replace the report body.

The IPFS payload limit is intentionally small enough to catch bad evidence architecture. Large binary evidence should be processed or referenced, not embedded directly in encrypted JSON. Screenshot submissions therefore carry a human-readable vision description plus file digest metadata; the digest proves which local file was processed, while the description gives the verifier useful content.

`server/task-review-worker.js` handles the authority side of the loop:

- submitted tasks are scored for a follow-up verification request using `prompts/task_engine/verification_request_v1.md`; multi-artifact submissions are expanded into separate processed evidence entries before the prompt call;
- the worker publishes a `pf.task.update.v1` pointer with `transition: verification_requested`;
- verification responses are scored using `prompts/task_engine/reward_scoring_v1.md`;
- the worker publishes exactly one terminal `pf.reward.v1`;
- if the model returns a positive or partial reward, the `pf.reward.v1` transaction amount is the economic PFT payout;
- if the model returns zero, the `pf.reward.v1` transaction amount is one drop and the payload records `reward_pft: "0.00"` and `economic_reward_pft: "0.00"`.

Worker publication is guarded by `task_review_publications`, keyed by
`(task_id, worker_name)`. Once the worker has a transaction hash or CID for the
verification request or reward outcome, the publication row is
the idempotency record even if the projection has not caught up yet. A stale
processing lease can be retried, but a recorded publication cannot be reclaimed
for a second authority review or reward outcome. This prevents duplicate
verification requests and duplicate reward outcomes during cache or reducer lag.

The reward publication path records whether PFTL submission actually began.
Failures before submission enter durable `retry_wait` with exponential backoff;
failures after submission begins remain `submit_unknown` until chain/cache
reconciliation proves the outcome. A transient websocket connection failure is
therefore retryable and cannot permanently strand an `Awaiting review` task.

Provider failures and Board Manager decision waits also defer the review claim
instead of rewriting the task projection on every five-second worker tick.
System Status measures review age from the task's canonical lifecycle event,
not the projection's mutable `updated_at`, and exposes whether the queue is
waiting for an agent-authored verification or reward decision. A review item
that has waited more than 15 minutes is critical even when the worker process
is alive and retrying. Stale publication reservations and uncertain reward
submissions remain visible as separate counts until they are reconciled.

This lock only protects workers that share the same database. Default local
Docker therefore runs the API as web-only and does not publish task-review
events to the live Fly task universe. Local end-to-end reward tests use
`npm run docker:reward-test`, which generates local-only authority and reward
seeds in `.env.local-rewards` and starts an isolated `reward-test-worker`.

The browser path has now exercised zero, partial, and positive reward outcomes. The task projection treats each as terminal `rewarded`; the reward panel explains whether the `pf.reward.v1` event paid an economic amount or used a one-drop zero-reward carrier.

## Forensics

Forensics is the audit page for a task ID. It is intended to answer "what happened, where is the evidence, and what was actually indexed?"

Each row represents an indexed PFTL pointer event. The important proof anchors are:

- CID;
- transaction hash;
- ledger index;
- memo index;
- event digest;
- pointer kind;
- schema.

When the Task Node service key can decrypt the IPFS payload, the app expands the row with readable fields. For example:

- `pf.task.offer.v1`: proposed task content, request refs, reward offer, submission requirement.
- `pf.task.update.v1`: lifecycle transition such as accepted, refused, cancelled, or verification requested.
- `pf.task.submission.v1`: initial evidence packet, evidence refs, processed artifacts.
- `pf.task.verification_response.v1`: user's response to the verification request.
- `pf.reward.v1`: terminal reward outcome with scorer decision, reason, task history, and economic reward amount.

The raw payload is kept collapsible below the readable fields so operators can audit exact schemas without losing the user-facing explanation.

The detail response includes `forensics.integrity`, which compares the projected task row to the chain-cache inputs:

| Field | Meaning |
| --- | --- |
| `expectedEventCount` | Event count stored on the projection. |
| `pointerEventCount` | Legacy pointer event rows available for the task detail. |
| `reducerEventCount` | Normalized task event rows available for the detail page. |
| `pendingReducerCount`, `processingReducerCount`, `failedReducerCount` | Reducer work still pending, active, or failed for this task. |
| `latestCachedPointer` | Newest cached pointer observation for the task ID across the account's active wallets. |
| `projectionBehindCachedPointer` | True when the cache has a newer tx/CID than `task_projections.last_event_*`. |
| `projectionLastEvent` | Last tx/CID/status/event count currently stored on the projection. |

If `projectionBehindCachedPointer` is true, the task may be waiting on reducer indexing. The correct repair path is `npm run task-replay-repair -- --task-id=<task_id> --apply`, not manual SQL against `task_projections`.

## State Machine

```mermaid
stateDiagram-v2
  [*] --> Proposed
  Proposed --> Accepted: user accepts
  Proposed --> Refused: user refuses
  Accepted --> Submitted: initial evidence
  Submitted --> VerificationRequested: authority asks follow-up
  VerificationRequested --> AwaitingReview: user submits verification evidence
  AwaitingReview --> Rewarded: reward outcome indexed
  Accepted --> Cancelled: user cancels
  Submitted --> Cancelled: user cancels
  VerificationRequested --> Cancelled: user cancels
  AwaitingReview --> Cancelled: user cancels
  Refused --> [*]
  Cancelled --> [*]
  Rewarded --> [*]
```

`Rewarded` does not necessarily mean a positive PFT payment. It means the task reached a terminal reward outcome. A rewarded task can correctly show `0 PFT` when the authority review rejects the evidence or assigns no reward.

## Data Flow

```mermaid
sequenceDiagram
  participant PFTL as PFTL Wallet History
  participant IPFS as Encrypted IPFS Payloads
  participant Cache as PFTL Transaction Cache
  participant Reducer as Task Reducer
  participant PG as Postgres Projection
  participant UI as Tasks UX

  PFTL->>Cache: account_tx / websocket pointer transactions
  Cache->>Reducer: reducer event for task pointer
  Reducer->>IPFS: fetch and decrypt CID payload
  Reducer->>PG: upsert task_events and task_projections
  UI->>PG: GET /api/tasks
  UI->>PG: GET /api/tasks/detail?taskId=...
```

The app should never invent a task card. Durable task cards come from `task_projections`, which is rebuildable from cached PFTL pointer rows plus IPFS payloads.

## API And Code References

| Surface | Code |
| --- | --- |
| Task list and detail modal | `src/main.jsx`, `src/features/tasks/TaskDetailModal.jsx` |
| Browser task visibility reconciliation | `src/features/tasks/task-visible-state.js` |
| Browser task action receipts | `src/features/tasks/task-action-receipts.js` |
| Browser task action signing | `src/features/tasks/task-actions.js` |
| Browser task request signing | `src/features/tasks/task-request-actions.js` |
| Browser task evidence signing | `src/features/tasks/task-submission-actions.js` |
| Task detail modal, wallet unlock overlay, and evidence drafts | `src/features/tasks/TaskDetailModal.jsx` |
| Screenshot evidence extraction | `server/task-evidence-processing.js`, `prompts/task_engine/evidence_screenshot_read_v1.md` |
| Evidence item summaries | `server/task-evidence-summary.js` |
| Active task request strip | `src/features/tasks/TaskRequestQueue.jsx` |
| Task read routes | `server/task-routes.js` |
| Task action route | `server/task-actions.js` |
| Task submission route | `server/task-submission.js` |
| Task request route | `server/task-request.js` |
| Task request repository | `server/repositories/task-requests.js` |
| Network Task allocation repository | `server/repositories/network-tasks.js` |
| Network Task generation worker | `server/network-task-generation-worker.js` |
| Task product configuration | `server/task-product-config.js` |
| Task offer worker | `server/task-generation-worker.js` |
| Task review and reward worker | `server/task-review-worker.js` |
| Task projection repository | `server/repositories/tasks.js` |
| Stop-action policy | `server/task-lifecycle-policy.js` |
| Reward outcome derivation | `server/task-reward-outcome.js` |
| Forensics event meanings | `server/task-event-meaning.js` |
| Encrypted payload hydration | `server/task-payloads.js` |
| PFTL pointer construction | `server/pftl-pointer.js` |
| PFTL submit helper | `server/pftl-submit.js` |
| Cache reducer | `server/pftl-cache-reducer.js` |
| Chat task context | `server/chat-task-context.js` |
| Shared task lifecycle contract | `shared/task-lifecycle.js` |
| Shared task time formatting | `shared/task-time-format.js` |
| Python reference lifecycle | `reference_clients/python/tasknode_pftl/` |

Endpoints:

| Endpoint | Purpose |
| --- | --- |
| `GET /api/tasks` | Returns the current task projection buckets for the linked wallet. |
| `GET /api/tasks/requests` | Returns durable request rows for the linked account and wallet; the frontend only renders active in-flight rows. |
| `GET /api/tasks/detail?taskId=...` | Returns task detail, actions, reward outcome, submission summaries, wallets, and forensics. |
| `POST /api/tasks/action` | Configures, prepares, or submits signed lifecycle updates such as refuse/cancel. |
| `POST /api/tasks/submission` | Configures, prepares, or submits signed initial evidence and verification evidence. |
| `POST /api/tasks/request` | Configures, pins, prepares, or submits a signed on-chain task request. |
| `POST /api/tasks/request-intent` | Records the hidden app-side task request cache entry after chain submit, and records chat-sourced request mode turns. |

`submission.summaries` lists replay-indexed submissions and, since #347, each recorded direct-write initial submission and verification response. A direct-write summary records the event id, CID, tx reference, timestamp, and evidence item count and types, never the evidence body. Summaries also appear on public Hive views, so only an explicit `public_summary`/`evidence_summary` (or `response_summary` for a verification response) in the event payload is copied as text. A replayed event that inserts no new row adds no summary.

`verificationRequestStatus` is set while a task is `submitted` and `null` otherwise. Both evidence gates are closed in that state, and the verification request comes from the background review worker, which retries failures indefinitely. So the task reports the worker's progress from `metadata_json.workers.verification_request`: `phase` (`queued`, `processing`, `retrying`, `awaiting_agent`, `published`), `failureCount`, `retryAfter`, `submittedAt`, a user-facing `message`, and `lastErrorCode`. `lastErrorCode` is a snake_case worker code such as `task_authority_seed_missing`; any other error text is reported as `verification_request_failed` so provider details stay server-side. `stalled` is true after three consecutive worker failures, or once the submission is older than `TASKNODE_VERIFICATION_REQUEST_STALL_SECONDS` (default 3600, bounded 300 to 604800) without a published request. The Submit tab then shows "Verification request delayed" and tells the user not to resubmit or cancel. Operators see the same backlog in System Status under task review.

## Task Detail UX

The detail modal is state-specific.

When a task is proposed or accepted, the overview shows the original task offer: description, steps, evidence requirement, and any Hive routing context. This helps the user decide what work is being requested.

When a task enters `verification_requested`, the detail view uses the compact verification layout from the verification design mock. The overview shows a short `Original task` summary so the user knows what work the verification belongs to, but the full offer, steps, and Hive routing context stay behind a `Show` toggle. The active `Verification requested` ask appears directly below that summary, followed by a `Respond in Submit` action and a visible lifecycle-provided cancel control. The cancel control stays secondary in styling so it does not compete with the current verification requirement.

The Submit tab repeats the current verification request in a collapsible block, then focuses on the user's response. It starts with one evidence item. A second item appears only when the user clicks `Add second evidence`; mixed evidence requirements do not auto-open a second blank card.

## Timestamp Rules

Task date/time rendering uses `shared/task-time-format.js`.

| Field kind | Rendering rule | Example |
| --- | --- | --- |
| Accept-by window | Proposed tasks show `Accept by` from `accept_by`; it is not a work deadline. | `Accept by Jun 5, 9:14 PM UTC` |
| Work deadline | Use `deadline_at` when present. Accepted tasks with no `deadline_at` show `No deadline`. | `Jun 6` or `No deadline` |
| Calendar deadline | If the ISO value is midnight UTC, show date only. | `2026-05-20T00:00:00.000Z` -> `May 20` |
| Real event timestamp | Show date, time, and timezone. | `2026-05-19T17:48:00.000Z` -> `May 19, 5:48 PM UTC` |
| Relative list freshness | Use the projection `updated_at` or `last_event_at` display. | `2h ago`, `just now` |

This distinction matters because task deadlines are often date-only commitments,
accept-by windows are task-offer decisions, and PFTL events are exact
transaction history.

## Database Tables

Tasks currently rely on the PFTL cache and projection tables:

| Table | Role |
| --- | --- |
| `task_requests` | Durable request receipt and task-generation worker claim table. Proposed/completed receipts are not shown as primary task UX. |
| `network_task_allocations` | Project-linked allocation/routing mirror for system-pushed Network Tasks and Alpha Tasks before/after a concrete task offer exists. After task publication, it follows projection state for load/cadence reads and does not override task state. |
| `network_task_generation_jobs` | Durable worker job that converts a Board Manager allocation into a normal encrypted task request bundle. |
| `network_project_task_refs` | Project/Hive display mirror for tasks. Its `state` is reconciled from `task_projections.status` once a concrete task exists, and Hive derives project task rows, routing feed, allotted operators, and routed PFT from it when explicit rollup tables are empty. |
| `pftl_transactions` | Raw wallet transaction mirror. |
| `pftl_wallet_transactions` | Wallet-scoped transaction feed used by Wallet and cache consumers. |
| `pftl_pointer_memos` | Decoded pointer memos with kind, CID, task ID, context ID, and memo index. |
| `pftl_pointer_observations` | Wallet/account observation bridge used to replay one task across user, authority, and allocation wallets without pretending a pointer memo has a single wallet owner. |
| `pftl_cache_reducer_events` | Idempotent queue that tells reducers which pointer rows need projection work. |
| `pftl_task_pointer_events` | Task pointer events grouped by task ID, wallet, CID, tx hash, ledger, and schema. |
| `task_events` | Normalized task lifecycle events for replay and forensics. |
| `task_projections` | Current task read model used by the Tasks page and chat task context. |
| `pftl_task_sync_runs` | Replay/import diagnostics. |

The database is allowed to make task reads fast. It is not allowed to become the canonical task source.

Task projection replay is account scoped. A single lifecycle can include the user wallet, task authority wallet, and allocation wallet, so the reducer rebuilds a task from cached pointers with the same task ID across the active wallets registered to the account. Blank historical task IDs are not treated as candidates for a known task; only the concrete task ID and the seed CID are replay inputs.

Task projection reducer events are only queued for task-style pointers that carry a task ID. Task request pointers and historical task-looking pointers without a task ID are not projected as task lifecycle rows. This prevents blank historical wallet pointers from creating failed or ambiguous task state.

## Chat Context

Chat receives task context through `server/chat-task-context.js`. The context is read-only and grouped as:

- Outstanding;
- Pending Verification;
- Refused;
- Rewarded.

Outstanding and pending verification tasks are uncapped in chat context. Refused history is capped at 10 and rewarded history is capped at 12. Chat can reason about task state, but it cannot claim a task changed unless a real task action or chain event occurred.

## Current Limits

- Browser task request publishing is live for the Tasks modal and chat request mode.
- Board Manager `initiate_network_task` queueing is implemented. It writes `network_task_allocations` and `network_task_generation_jobs`; fake smoke jobs are marked failed after verification so the live worker does not process test data.
- `worker-taskgen` owns the periodic `server/task-generation-worker.js` loop. It claims durable requests and writes offchain offer events/projections. Intake can also request immediate in-process work; the five-second periodic loop is the backstop.
- Task-generation input projection keeps the user's request intact while bounding context summaries, recent chat, memory, and task-queue history before calling the provider. This prevents large account histories from turning a small task request into a provider-timeout-sized prompt.
- Transient provider and IPFS gateway failures return a request to `queued` with a bounded backoff until the configured generation attempt limit is exhausted. Permanent payload/decryption and validation failures still fail immediately.
- `worker-taskgen` also owns periodic network bundle preparation. A queued allocation/job becomes an encrypted request bundle, then a normal task-generation request. It is not a visible task until the offer and `task_projections` exist.
- If a Network Task allocation produced the wrong work or its generated task request failed before any offer was published, it should close as an operator-only repair record instead of appearing as `Needs attention`. The task-generation worker automatically closes failed Board Manager-generated requests before offer publication. If automatic repair did not run, use `npm run network-task-allocation-repair -- fail --allocation-id <id> --reason "<reason>" --execute` or `npm run network-task-allocation-repair -- fail --request-id <id> --reason "<reason>" --execute`. This closes the allocation/job/intent chain as failed or stale so it stops consuming candidate capacity. Use `npm run board-manager:manual-network-task -- --project-id <id> --account-id <account> --wallet <wallet> --need "<plain-English task need>" --reason "<routing reason>" --execute` only when an operator needs to route a replacement through the Board Manager action hook.
- Browser accept/refuse/cancel task updates are live through `POST /api/tasks/action`.
- Browser evidence and verification-response submission are live through `POST /api/tasks/submission`, including up to two compact artifacts in a lifecycle evidence packet.
- Default local Docker is web/API only for task review publication: `TASKNODE_PROCESS_ROLE=web` and `TASKNODE_TASK_REVIEW_WORKER_ENABLED=false`. It can inspect and reduce task state, but it must not publish verification requests or reward outcomes to the live Fly task universe.
- Local reward issuance tests use `npm run docker:reward-test`. That profile starts `reward-test-worker` with generated local service, authority, and reward seeds from `.env.local-rewards`. It can publish local task-review/reward events against the local Docker database without sharing production signing authority with Fly.
- The task review worker uses `TASKNODE_TASK_WORKER_CLAIM_STALE_SECONDS` with a 900 second deployment value and a 300 second code floor. Review/scoring can include provider calls, IPFS writes, PFTL publishes, and projection refreshes, so a short stale-claim window can reclaim the same task while the first publish is still settling. Claim queries exclude tasks that already have indexed verification-request or reward-outcome events in `task_events`, the `task_review_publications` lock owns each publication lane, and the worker re-checks the task timeline immediately before publishing verification requests or rewards.
- Positive reward, partial reward, and zero-reward browser paths have been exercised against projected tasks.
- Allocation wallet provisioning is still seed-config based. Per-user or per-shard allocation wallet provisioning is not implemented.
- Worker failure state is not yet a full user-facing retry panel. Errors are retained in request rows, projection worker metadata, and logs.
- The UI is cache-backed. If the chain cache is stale, the task detail may lag until wallet sync and reducer processing catch up.

## Verification Checklist

When changing Tasks, verify:

1. `GET /api/tasks` returns the expected bucket for the linked wallet.
2. `GET /api/tasks/detail?taskId=...` includes `actions`, `forensics.timeline`, and any `rewardOutcome`.
3. Non-terminal verification-loop tasks expose `canCancel: true`.
4. Terminal tasks do not expose stop actions.
5. Zero-reward tasks explain the reason from the terminal `pf.reward.v1` payload.
6. Forensics rows show CIDs, transaction hashes, schema, and decrypted payload details when the service key can read them.
7. Chat task context still treats task state as read-only projection data.
8. Task deadlines render without `12:00 AM`, while real event rows still show exact times.
9. A new verification response draft starts with one empty evidence artifact unless the user explicitly clicks `Add second evidence`.
10. Newly generated tasks contain 2 to 5 steps and do not ask for unsupported evidence such as video or screen recording.
11. Existing projected tasks preserve the steps from the chain offer payload rather than falling back to the submission requirement as a fake one-step task.
12. `npm run data-architecture-audit` reports no P0/P1 findings for current task/cache state.
13. If a detail page looks stale, `forensics.integrity.projectionBehindCachedPointer` explains the lag and `task-replay-repair` can rebuild the projection from cache rows.
14. In `verification_requested`, the detail overview uses the compact layout: original task summary collapsed, current verification ask visible, and Submit focused on one response draft.
15. The shared wallet unlock entry point must not lock an already-unlocked vault. Locking is an explicit wallet action; task signing flows should only open or unlock the wallet.
16. Visible task type labels are `Personal`, `Network`, or `Alpha`.
17. URL evidence extraction rejects localhost, private IP ranges, metadata addresses, credentialed URLs, and redirects before the review worker fetches content.


## Recovering a request

If the connection drops while requesting work, reopen **Request task**. Your saved
request text returns, and retry uses the original request. Keep the same text when
recovering an uncertain submission. Separate drafts stay separate, including when
you use more than one tab. Changing accounts shows only that account's draft.

The request queue keeps unfinished work visible. Failed requests offer **Retry**;
older receipts remain available through pagination. A queued receipt confirms the
request was saved. The generated task appears after its worker finishes.


### Generation failure and routing diagnostics

Personal task generation retries provider-output failures up to the configured
attempt limit (three by default). Exhausted requests remain in Needs attention;
retrying uses the original request and grants a fresh bounded automatic retry
budget. Lifetime attempt numbers stay monotonic so an old Retry command cannot
restart a newer failure. Operator request metadata retains the final
attempt number and the typed validation reason, without storing rejected model
content. A successful diagnostic generation alone does not publish a task.

Profile and Network Task routing use the same current badge projection, including
verified provider authorization before a badge row has been materialized. The
routing pool discovers linked-wallet accounts as well as durable badge holders,
then applies that shared eligibility check and the existing capacity rules.

## Campaign Tracker validation

Corbanu Terminal's Campaign Tracker uses `/api/terminal/tasknode/campaign-tracker`. Rejected text fields retain the `tracker_text_invalid` code and return allowlisted `validation.field`, `validation.reason` (`type`, `required`, or `max_bytes`) and `validation.maxBytes`, with correction guidance in `message`. Length limits count UTF-8 bytes, including multibyte characters. Error responses omit submitted values, prompts and credentials.

Missing or blank Corbanu API credentials return `tracker_credential_required` with guidance to link Corbanu API in Providers. Existing entitlement, recording, sharing and write authorization rules remain in effect. This error response does not imply that prior writes or local outbox entries were lost. The original September 10 report did not identify its failing operation; the new errors make subsequent rejections diagnosable without exposing private request bodies.
