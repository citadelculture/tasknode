# Account Context & Memory

[HYBRID · Task Node v2 · `a1c87617`](../../superstructure/context-and-memory/component.toml)

Context is the working document a member edits. Memory compresses earlier
interactions. A third input, the Jobs corpus, supplies shared reference
material. Chat and task generation can use them without publishing a document.

## Drafts, proposals and rewrite jobs

`src/features/context/ContextView.jsx` reads `/api/context`.
`server/repositories/context.js` manages `context_documents` and
`context_revisions`. Migrations 016 and 017 change how non-current drafts are
retained. Do not promise an archive of every keystroke.

Brainstorming can explore changes in conversation. Refine works on the
document. `server/context-edit-proposals.js` and `context_edit_proposals` keep
suggestions separate from the text a member saves at `/api/context/edit/save`.

Full rewrite uses `/api/context/rewrite/jobs`.
`server/context-rewrite-worker.js` processes the job. Migration 078 separates
search results, scoring runs and artifacts from `context_rewrite_jobs`.
Migration 081 records `context_rewrite_provider_calls` for recovery.

A completed provider call alone cannot establish that the member adopted the
rewrite. Compare the result with the current revision before treating it as
the input to later work.

## Restore and retrieval

`/api/context/history` exposes historical material.
`server/context-history.js` and `server/context-history-rpc.js` work with
legacy pointer history. The content path starts at
`/api/context/history/ipfs/`. Resolving an old CID and choosing to save the
recovered text are distinct steps.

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

## Publishing a sealed copy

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

## Migration references

- [`server/db/migrations/003_context_cache.sql`](../../server/db/migrations/003_context_cache.sql)
- [`server/db/migrations/004_chat_memory.sql`](../../server/db/migrations/004_chat_memory.sql)
- [`server/db/migrations/005_deep_chat_memory.sql`](../../server/db/migrations/005_deep_chat_memory.sql)
- [`server/db/migrations/014_jobs_corpus_pgvector.sql`](../../server/db/migrations/014_jobs_corpus_pgvector.sql)
- [`server/db/migrations/015_context_edit_proposals.sql`](../../server/db/migrations/015_context_edit_proposals.sql)
- [`server/db/migrations/078_context_rewrite_jobs.sql`](../../server/db/migrations/078_context_rewrite_jobs.sql)
- [`server/db/migrations/081_context_rewrite_reliability.sql`](../../server/db/migrations/081_context_rewrite_reliability.sql)
- [`server/db/migrations/108_rewarded_task_memory.sql`](../../server/db/migrations/108_rewarded_task_memory.sql)

## Verification

- [`server/l1/context-pq.test.mjs`](../../server/l1/context-pq.test.mjs)
- [`server/l1/wave-b-context-gov-security.test.mjs`](../../server/l1/wave-b-context-gov-security.test.mjs)
- [`scripts/context-edit-smoke.mjs`](../../scripts/context-edit-smoke.mjs)
- [`scripts/context-history-rpc-smoke.mjs`](../../scripts/context-history-rpc-smoke.mjs)
- [`scripts/chat-memory-postgres-smoke.mjs`](../../scripts/chat-memory-postgres-smoke.mjs)
- [`scripts/rewarded-task-memory-smoke.mjs`](../../scripts/rewarded-task-memory-smoke.mjs)
