# AI Chat, Stress Zero, Search, Motivation & I Ching

[LIVE · Task Node v2 · `a1c87617`](../../superstructure/assistant-chat/component.toml)

Chat keeps a continuing conversation for the selected account. Stress Zero
adds a guided exercise with a saved belief. Both use the model inventory, but
their rules for charging a turn differ.

## From the composer to a saved reply

`src/features/chat/ChatSurface.jsx` manages the active thread. The browser can
read available choices at `/api/chat/modes` and request a cost estimate at
`/api/chat/estimate`. Neither operation sends a new chat turn.

`server/index.js` dispatches `/api/chat/send` and `/api/chat/stream`. The
latter lets the browser display an answer in progress. A connection heartbeat
says nothing about whether an assistant message was saved.

`server/chat-router.js` assembles the request. Account Context, prior memory
and task activity contribute different inputs. A provider receives the
selected material in readable form. Wallet encryption does not protect this
exchange.

Migration 001 separates `chat_conversations`, `chat_messages` and
`chat_model_runs`. A model run accounts for inference. Count visible turns
from messages. Migration 002 adds `chat_attachments`. The shared upload rules
live in `shared/chat-attachment-policy.js`.

`server/product-chat-contracts.js` runs preflight before a billable turn. It
can reject an unaffordable estimate before the provider sees a prompt. An
ordinary rewrite works on supplied text. Full Context Rewrite uses a separate
job and result.

## Finding and resuming a conversation

`/api/chat/conversations` lists threads. `/api/chat/history` loads a
conversation under the session account. After a broken stream, check that
history before sending the same request again.

`src/features/chat/ChatSearchModal.jsx` queries `/api/chat/search`. The server
requires login, trims the query and returns an empty result below two
characters. It passes the account to `searchChatConversations`.

This search covers prior conversations. Jobs corpus retrieval, memory
summaries and the chain activity list have separate readers. A missing hit
cannot establish that a task or transaction never existed.

## Specialized conversations

`server/chat-persona-prompts.js` loads Motivation from
`prompts/chat_modules/motivation.md`. It changes the instruction for the
reply. No motivation-specific task is created by selecting the module.

I Ching requires a profile. `server/i-ching-routes.js` handles
`/api/i-ching/profile` and migration 111 supplies `i_ching_profiles`. The
router can raise `i_ching_profile_required` before requesting a reading.
`server/i-ching-cast.js` holds the casting logic.

## Stress Zero and payment

`src/features/stress-zero/StressZeroSurface.jsx` reads and updates
`/api/stress-zero/profile`. Migration 184 keys `stress_zero_profiles` by
account and `account_context_briefings` by account and purpose. The digest
records its source hash and time.

`/api/stress-zero/briefing` supplies context. At `/api/stress-zero/guide`, the
handler requires a saved belief and a supported step. Talk uses prior turns.
Thought requests structured output and filters distortions to the known list.

`server/stress-zero-routes.js` treats Instant and Thinking as free here. It
refuses Help and unavailable selections. For an at-cost model it checks credit
before calling, returns 402 on shortfall and keys the charge by response ID.
Its concurrent-call guard is local to the server process.

## v2 Quantum-Resistant Chain Status & Known Gaps

LIVE describes the account application at this revision. A member can chat
without signing on `postfiat-testnet-1`. A stored answer proves neither L1
publication nor provider availability across machines.

The Stress Zero tests inject credit and model responses. For a billing dispute
compare the selected mode, run usage and ledger entry for the same account. A
test fixture cannot establish a production charge.

## Migration references

- [`server/db/migrations/001_chat_billing.sql`](../../server/db/migrations/001_chat_billing.sql)
- [`server/db/migrations/002_chat_attachments.sql`](../../server/db/migrations/002_chat_attachments.sql)
- [`server/db/migrations/111_i_ching_profiles.sql`](../../server/db/migrations/111_i_ching_profiles.sql)
- [`server/db/migrations/184_stress_zero_and_context_briefings.sql`](../../server/db/migrations/184_stress_zero_and_context_briefings.sql)

## Verification

- [`server/stress-zero.test.mjs`](../../server/stress-zero.test.mjs)
- [`scripts/chat-search-smoke.mjs`](../../scripts/chat-search-smoke.mjs)
- [`scripts/chat-stream-reliability-smoke.mjs`](../../scripts/chat-stream-reliability-smoke.mjs)
- [`scripts/i-ching-profile-smoke.mjs`](../../scripts/i-ching-profile-smoke.mjs)
- [`scripts/chat-attachment-smoke.mjs`](../../scripts/chat-attachment-smoke.mjs)
