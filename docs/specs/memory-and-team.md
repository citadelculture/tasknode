# Memory, Team & Help

## Where this lives in the app

These are three independent destinations under More. Memory and Team use
the signed-in account. Help is public.

| Entry | Route | React surface |
| --- | --- | --- |
| More → Memory | `#memory` | `src/features/memory/MemoryView.jsx` |
| More → Team with `collaboration.teamEnabled` | `#team` | `src/features/team/TeamView.jsx` |
| More → Help or Profile menu → Help | `#help`, `#help/<slug>` or old `#docs/<slug>` | `src/features/docs/DocsView.jsx` |

[LIVE · Task Node v2 · `582d97cd`](../../superstructure/memory-and-team/component.toml)

## What users can do

**Memory** lets members search the Memory and Deep Memory tabs, expand or
delete entries and refresh the Network Diagnostic Report. Recent Memory
shows turn summaries. Turn Memory and Deep Memory workers build account
history. The Jobs pgvector corpus supplies separate reference material for Chat.

**Team** offers wallet-authorized invitations and directional, read-only
task-history grants. A grant from Alice to Bob lets Bob view Alice’s permitted
history. It grants no wallet, Context, Docs, Memory or Messages access.
Reverse access requires its own grant. Revoke each direction independently.

**Help** opens [System Status](deployment-and-status.md) by default and
lets visitors search and browse the public Wiki. The Help loader follows
`docs/public-help-manifest.json`. UUID links still open [Docs](documents-and-prompts.md).

## How it fits together (data layer, APIs & dependencies)

### Turn Memory, Deep Memory and retrieval

`server/chat-memory-worker.js` summarizes turns and consolidates longer-lived
memory. Migrations 004 and 005 distinguish `chat_memory_jobs`,
`chat_memory_entries` and `chat_deep_memory_jobs`. Inspect the account view at
`/api/memory`.

Migration 108 adds `task_reward_memory_jobs`. A rewarded task can contribute
memory after payment. Deleting a memory does not reverse the task reward. A
routing profile at `/api/memory/network-task-profile` serves a separate
allocation decision.

`server/jobs-corpus.js` uses `jobs_corpus_sources` and `jobs_corpus_chunks`.
Migration 014 defines 1,536-dimensional pgvector embeddings. Model and
dimension belong to chunk identity. Fly selects the gateway embedding
provider.

`src/features/memory/MemoryView.jsx` is registered by
`src/extensions/builtins.jsx`. When diagnosing a stale reply, compare the
current draft, memory entries and any cached briefing before attributing the
answer to corpus search.

### Team permissions

`/api/team/invites` starts an invitation.
`server/repositories/collaboration.js` checks `task_history_grants` for the
ordered pair of subject and viewer. A viewer can read the subject's permitted
history. Reverse access needs another grant.

The revoke action under `/api/team/grants/` invalidates that direction.
Neither participant receives edit rights, wallet control, message keys or
general Context access. Team context reports have separate preferences and
jobs in migration 130.

`TeamView.jsx` resolves the recipient, signs the requested directions and
loads `/api/team` and `/api/team/context`. Migration 110 separates grants
from document records. `server/team-context-worker.js` handles reports.

### Public Help

`DocsView.jsx` uses `docs-content.js` to load allowlisted Markdown on demand.
`scripts/public-help-boundary.mjs` checks that public content against the
manifest. The full architecture catalog includes internal pages outside Help.
The status page reads `/api/system/status` separately from Markdown.

## v2 Quantum-Resistant Chain Status & Known Gaps

LIVE describes application services. Memory remains account data, the Jobs
corpus requires matching embeddings and Team uses wallet-authorized grants.
A history grant neither re-encrypts records for L1 nor transfers signing
authority. An L1 account link alone does not demonstrate that the browser
can satisfy every collaboration proof. A stale worker or missing vector
index can leave retrieval incomplete even when Help loads successfully.

## Migrations & Verification tests

### Migrations

- [`server/db/migrations/004_chat_memory.sql`](../../server/db/migrations/004_chat_memory.sql)
- [`server/db/migrations/005_deep_chat_memory.sql`](../../server/db/migrations/005_deep_chat_memory.sql)
- [`server/db/migrations/013_deep_memory_snapshots.sql`](../../server/db/migrations/013_deep_memory_snapshots.sql)
- [`server/db/migrations/014_jobs_corpus_pgvector.sql`](../../server/db/migrations/014_jobs_corpus_pgvector.sql)
- [`server/db/migrations/108_rewarded_task_memory.sql`](../../server/db/migrations/108_rewarded_task_memory.sql)
- [`server/db/migrations/110_docs_team_collaboration.sql`](../../server/db/migrations/110_docs_team_collaboration.sql)
- [`server/db/migrations/130_team_context_reports.sql`](../../server/db/migrations/130_team_context_reports.sql)

### Verification tests

- [`scripts/team-context-smoke.mjs`](../../scripts/team-context-smoke.mjs)
- [`scripts/chat-memory-postgres-smoke.mjs`](../../scripts/chat-memory-postgres-smoke.mjs)
- [`scripts/rewarded-task-memory-smoke.mjs`](../../scripts/rewarded-task-memory-smoke.mjs)
- [`scripts/public-help-boundary.mjs`](../../scripts/public-help-boundary.mjs)
- [`scripts/jobs-corpus-pgvector-smoke.mjs`](../../scripts/jobs-corpus-pgvector-smoke.mjs)
- [`scripts/team-context-state-smoke.mjs`](../../scripts/team-context-state-smoke.mjs)
