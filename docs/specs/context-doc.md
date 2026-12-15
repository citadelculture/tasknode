# Context Doc

## Where this lives in the app

Context is the editable working document for the signed-in account.

| Entry | Route | React surface |
| --- | --- | --- |
| Sidebar → Context | `#context` | `src/features/context/ContextView.jsx` |
| Chat → + or sidebar → More → Context Refine / Context Rewrite | `#chat` | `ChatSurface.jsx` and `ChatMessages.jsx` |
| Linked L1 banner → Port history | Modal on the current view | `HistoryPortModal.jsx` |

[HYBRID · Task Node v2 · `582d97cd`](../../superstructure/context-doc/component.toml)

## What users can do

Edit and save a durable draft, inspect revision history, restore available
content or publish a snapshot. The browser checks the linked wallet and vault
before publishing. [Memory](memory-and-team.md) supplies separate inputs to Chat.

**Context Refine** lets the member apply or reject individual proposals and
save reviewed changes. **Context Rewrite** researches the web, drafts and
polishes a complete alternative. Its result card offers Copy Markdown and
Download .md. To adopt the text, review it against the current draft and save
it in Context. Job completion does not overwrite the account document.

[History Port](chain-replay-and-indexers.md) seals a legacy inventory including
Context and tasks into an archive. Publishing the current document uses a
separate pointer and confirmation.

## How it fits together (data layer, APIs & dependencies)

### Drafts, proposals and rewrite jobs

`src/features/context/ContextView.jsx` reads `/api/context`.
`server/repositories/context.js` manages `context_documents` and
`context_revisions`. Migrations 016 and 017 change how non-current drafts are
retained. Do not promise an archive of every keystroke.

Refine stores pending suggestions in `context_edit_proposals`. The member can
revise a suggestion or POST to `/api/context/edit/proposals/<id>/apply` or
`/api/context/edit/proposals/<id>/reject`. `server/context-edit-actions.js`
dispatches the action under the session account.

On Apply, `server/context-edit-proposals.js` checks the base revision and
body hash. A mismatch returns 409 and requires a fresh proposal. On success
`server/context-edit-chat.js` saves the patched document with proposal and
conversation provenance and marks the proposal applied. Reject leaves the
document unchanged. `/api/context/edit/save` is a separate save route.

`server/context-rewrite-actions.js` accepts jobs and exposes their progress,
artifacts and cancellation. Full rewrite uses `/api/context/rewrite/jobs`.
`server/context-rewrite-worker.js` processes the job. Migration 078 separates
search results, scoring runs and artifacts from `context_rewrite_jobs`.
Migration 081 records `context_rewrite_provider_calls` for recovery.

A completed provider call alone cannot establish that the member adopted the
rewrite. Compare the result with the current revision before treating it as
the input to later work.

### Revision history and restore

`/api/context/history` exposes historical material.
`server/context-history.js` and `server/context-history-rpc.js` work with
legacy pointer history. The content path starts at
`/api/context/history/ipfs/`. Resolving an old CID and choosing to save the
recovered text are distinct steps.

### Publishing a sealed copy

`server/context-publish.js` handles POST `/api/context/manifest/ink`.
Preparation in the PQ branch checks a signed upload against the linked
address, everyday public key and chain. It returns a CID and anchor
instructions.

`server/l1/context-pq.js` uses `pf.context.v1`, X-Wing recipient wrapping,
XChaCha20-Poly1305 and an ML-DSA-87 envelope. The reader checks the content
key commitment. Large inputs use manifest chunks and raw CIDv1 blocks.

Submission requires an L1 hash. `server/l1/tx-indexer.js` checks accepted
chain evidence against the expected account and CID. Only then can the server
project the v5 Context pointer. A pin alone cannot satisfy this check.

## v2 Quantum-Resistant Chain Status & Known Gaps

HYBRID on `postfiat-testnet-1`. The PQ publisher and tamper tests exist. The
checked-in browser helper `src/features/context/context-publish.js` still
sends a legacy signed transaction blob. Do not infer full UI migration from
server support.

The account draft and model inputs remain visible to Task Node. Sealing
protects the published copy for its recipients. Restore also depends on
retained blocks and access to the corresponding keys.

## Migrations & Verification tests

### Migrations

- [`server/db/migrations/003_context_cache.sql`](../../server/db/migrations/003_context_cache.sql)
- [`server/db/migrations/011_context_history_projection_source.sql`](../../server/db/migrations/011_context_history_projection_source.sql)
- [`server/db/migrations/015_context_edit_proposals.sql`](../../server/db/migrations/015_context_edit_proposals.sql)
- [`server/db/migrations/016_context_current_draft_only.sql`](../../server/db/migrations/016_context_current_draft_only.sql)
- [`server/db/migrations/017_context_prune_non_current_drafts.sql`](../../server/db/migrations/017_context_prune_non_current_drafts.sql)
- [`server/db/migrations/078_context_rewrite_jobs.sql`](../../server/db/migrations/078_context_rewrite_jobs.sql)
- [`server/db/migrations/081_context_rewrite_reliability.sql`](../../server/db/migrations/081_context_rewrite_reliability.sql)
- [`server/db/migrations/183_account_history_port_checkpoints.sql`](../../server/db/migrations/183_account_history_port_checkpoints.sql)

### Verification tests

- [`server/l1/context-pq.test.mjs`](../../server/l1/context-pq.test.mjs)
- [`server/l1/wave-b-context-gov-security.test.mjs`](../../server/l1/wave-b-context-gov-security.test.mjs)
- [`scripts/context-edit-smoke.mjs`](../../scripts/context-edit-smoke.mjs)
- [`scripts/context-history-rpc-smoke.mjs`](../../scripts/context-history-rpc-smoke.mjs)
- [`scripts/context-rewrite-sample-smoke.mjs`](../../scripts/context-rewrite-sample-smoke.mjs)
