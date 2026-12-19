# Chat (Personalities, Modes & Tools)

## Where this lives in the app

Chat is the default workspace. `#chat` resolves here, and `writeViewLocation` in
`src/app/app-shell-shared.jsx` clears the hash on return to Chat.

| Entry in `src/app/App.jsx` | Destination | React surface |
| --- | --- | --- |
| Sidebar → New chat or mobile new-chat button | Fresh thread at `#chat` | `ChatSurface.jsx` |
| Sidebar → Search chats | Modal over the current view | `ChatSearchModal.jsx` |
| Recents → personal conversation | Resume at `#chat` | `ChatSurface`, `ChatMessages` |
| Recents → Hive chat with unread count | `#hive-chat` | [HiveGroupChat](hive-and-governance.md) |
| Sidebar → More → Context Refine or Context Rewrite | Signed-in composer at `#chat` | `ChatSurface` |

[LIVE · Task Node v2 · `582d97cd`](../../superstructure/assistant-chat/component.toml)

## What users can do

Search account history, reopen a thread and rename or delete a personal chat
from Recents. Hive rows go to the public group. In a thread, edit a message
or use Share → Copy transcript to copy the visible messages.

Signed-out Chat uses Help mode. A new signed-in chat offers starter prompts
about building Context, requesting a first task, earning PFT and getting
started. Selecting a prompt fills the composer for review.

The model picker offers **Thinking** and **Instant** (DeepSeek V4.1 Flash with
reasoning on or off) plus available at-cost models such as **GPT-6.3 Astra**.
[Billing](ai-inference-and-billing.md) owns prices and credit checks. The model
and the conversation instructions are different choices.

### + → Personality

`shared/chat-personas.js` defines five entries in `CHAT_PERSONAS`.

| Personality | ID | Purpose |
| --- | --- | --- |
| ODV | `odv` | Futuristic AI personality. |
| Trading Coach | `trading-coach` | Advance trading goals. |
| Jobs | `jobs` | Default for tech and product development. Uses [Jobs pgvector retrieval](memory-and-team.md). |
| Kravis | `kravis` | Downside-first private equity discipline. |
| BasedGPT | `basedgpt` | Blunt counsel about what you need to hear. |

### + → More

`CHAT_MODALITIES` supplies eight ways to frame the next conversation.

| Modality | ID | What it does |
| --- | --- | --- |
| Brainstorm | `brainstorming` | Generate and pressure-test possibilities. |
| Motivation | `motivation` | Turn friction into a next move. |
| Five Mirrors | `five-mirrors` | Examine a situation from five perspectives. |
| I Ching | `i-ching` | Set up a profile in `IChingSetupDialog.jsx` and ask a question for a fresh hexagram. |
| ODV | `odv-lindy` | Apply long-horizon alignment and strategic judgment. |
| Sprint Planner | `sprint-planner` | Turn context into a focused sprint. |
| Validator | `validator` | Work through validator setup and operation. |
| Post Fiat Q&A | `post-fiat-qa` | Ask about Post Fiat concepts. |

**Stress Zero** opens a guided practice inside Chat. Set an intention and
name one thing you are grateful for, or go directly to a quick check-in.
Enter a negative thought, rate the pain it causes now and choose how much
pain feels appropriate. Both questions use a 1–10 scale. Explain in your
own words why the chosen level fits this thought, then select Talk it through.
This reason stays with the thought in History. The Instant guide uses the reason, both ratings,
the higher-order intention, gratitude, optional saved focus and the current
session to suggest a positive intention behind the pain, identify supported
distortions and explain how the thought affects the goal. It opens the
discussion with a reframe and a question. Expand the explanation to see the
positive intention and possible thinking patterns. Reply directly, correct its
interpretation and rate the thought again. The follow-up allows zero pain. Repeat, move
on or finish, even when the rating stays high.
During discussion, move the Pain now slider and send it alone or alongside
a reply. The Still button explicitly confirms an unchanged score. The coach
compares the latest two ratings, adapts after stalls or increases, and offers
to wrap up when the user reaches their goal. Text alone never records a score.
Review saves the displayed rating and leaves the conversation.

The account's Memory → Stress Zero tab and the session History view share
`/api/stress-zero/sessions`. Each saved step updates a versioned record.
History shows dated drafts, completed sessions and the rolling seven-day
count. A completed session counts once regardless of its number of thoughts.
The journal stores the analysis and discussion separately for each thought.
The app saves the user’s entry before inference. An interrupted exchange can
be resumed without duplicating a turn. Open full chat returns to the native
composer. Sending a message there during discussion includes the analysis,
recent corrections and ratings under the usual Chat billing and memory rules.
Deleting a log leaves separate chat messages and their summaries intact.
Existing chat conversations stay available without fabricated finish dates.

Migration 185 adds `stress_zero_sessions`. Roll back the application first
and keep the table for a forward fix. To retire the table, back it up with
restricted access and verify a restore before removal. Account deletion
cascades to sessions. Database-free development uses process memory only.

### Six composer actions under +

1. **Upload photos & files** accepts images, PDF, Word (DOC/DOCX), text, Markdown, CSV and JSON. The shared policy limits attachments to four files of up to 4 MiB each.
2. **Context Refine** proposes edits to the [Context Doc](context-doc.md) for review.
3. **Context Rewrite** runs multiple model calls and web research to prepare replacement Markdown.
4. **Decisions** offers Budget and Premium tiers. The job frames five options, researches them, collects votes and revises a structured report in `DecisionArtifactCard.jsx` with packet and PDF downloads.
5. **Deep Research** runs privately through Corbanu or at provider cost. In the latter case the composer asks for a maximum USD budget ($0.01–$5) and flags the $0.50 available-credit minimum.
6. **Request a task** combines current chat, Context, memory and supplied details for the [task queue](tasks-and-rewards.md).

Decisions and Deep Research each have an availability flag. Both keep their
jobs in Chat. [Finance Hub](finance-hub-and-research.md) opens published models.

## How it fits together (data layer, APIs & dependencies)

### From the composer to a saved reply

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

### Finding and resuming a conversation

`/api/chat/conversations` lists threads. `/api/chat/history` loads a
conversation under the session account. After a broken stream, check that
history before sending the same request again.

`src/features/chat/ChatSearchModal.jsx` queries `/api/chat/search`. The server
requires login, trims the query and returns an empty result below two
characters. It passes the account to `searchChatConversations`.

This search covers prior conversations. Jobs corpus retrieval, memory
summaries and the chain activity list have separate readers. A missing hit
cannot establish that a task or transaction never existed.

### Specialized conversations

`server/chat-persona-prompts.js` loads Motivation from
`prompts/chat_modules/motivation.md`. It changes the instruction for the
reply. No motivation-specific task is created by selecting the module.

I Ching requires a profile. `server/i-ching-routes.js` handles
`/api/i-ching/profile` and migration 111 supplies `i_ching_profiles`. The
router can raise `i_ching_profile_required` before requesting a reading.
`server/i-ching-cast.js` holds the casting logic.

### Stress Zero and payment

The optional focus dialog reads and updates
`/api/stress-zero/profile`. Migration 184 keys `stress_zero_profiles` by
account and `account_context_briefings` by account and purpose. The digest
records its source hash and time.

The inline guide submits thought and talk requests to `/api/stress-zero/guide`.
Both accept an optional focus. Thought returns structured analysis with the
known distortion labels. Talk uses prior turns for that thought and explicit
ratings. The legacy intention, gratitude and closing actions require a saved
belief. The separate memory briefing API is `/api/stress-zero/briefing`.

`server/stress-zero-routes.js` treats Instant and Thinking as free here. It
refuses Help and unavailable selections. For an at-cost model it checks credit
before calling, returns 402 on shortfall and keys the charge by response ID.
Its concurrent-call guard is local to the server process.

### Research from Chat

`src/features/chat/deep-research-client.js` calls `/api/deep-research/jobs`.
`server/deep-research-routes.js` manages the account request. The client polls
while the provider works. Migration 131 stores `deep_research_jobs`.

`server/corbanu-deep-research.js` handles the external research integration.
Record local and remote job identities separately when investigating an
interrupted response. A browser navigation need not imply a provider
cancellation.

`/api/decisions/jobs` is a different workflow. `server/decision-routes.js`
uses `server/corbanu-decisions.js` to start and fetch a decision. Migrations
141, 142 and 147 capture the job, context snapshot and decision mode.

The completion path can record a premium charge keyed by the local decision
ID. A successful start cannot establish the finished report or charge. The
card in `src/features/chat/DecisionArtifactCard.jsx` presents the resulting
artifact.

`server/decision-context.js` captures the decision input. The clients in
`src/features/chat/` resume through `use-decision-polling.js` and
`use-deep-research-polling.js`. `server/corbanu-x-callback.js` handles
the X integration callback for Corbanu indices. Provider dispatch and cost recording span `server/research-gateway.js`,
`server/research-provider.js` and `server/research-billing.js`. The validator
worker consumes shared research infrastructure through a separate access path.

## v2 Quantum-Resistant Chain Status & Known Gaps

LIVE describes the account application at this revision. A member can chat
without signing on `postfiat-testnet-1`. A stored answer proves neither L1
publication nor provider availability across machines.

The Stress Zero tests inject credit and model responses. For a billing dispute
compare the selected mode, run usage and ledger entry for the same account. A
test fixture cannot establish a production charge.

## Migrations & Verification tests

### Migrations

- [`server/db/migrations/001_chat_billing.sql`](../../server/db/migrations/001_chat_billing.sql)
- [`server/db/migrations/002_chat_attachments.sql`](../../server/db/migrations/002_chat_attachments.sql)
- [`server/db/migrations/111_i_ching_profiles.sql`](../../server/db/migrations/111_i_ching_profiles.sql)
- [`server/db/migrations/131_deep_research_jobs.sql`](../../server/db/migrations/131_deep_research_jobs.sql)
- [`server/db/migrations/141_decision_jobs.sql`](../../server/db/migrations/141_decision_jobs.sql)
- [`server/db/migrations/142_decision_context_snapshot.sql`](../../server/db/migrations/142_decision_context_snapshot.sql)
- [`server/db/migrations/147_decision_mode.sql`](../../server/db/migrations/147_decision_mode.sql)
- [`server/db/migrations/184_stress_zero_and_context_briefings.sql`](../../server/db/migrations/184_stress_zero_and_context_briefings.sql)

### Verification tests

- [`server/stress-zero.test.mjs`](../../server/stress-zero.test.mjs)
- [`scripts/chat-search-smoke.mjs`](../../scripts/chat-search-smoke.mjs)
- [`scripts/chat-stream-reliability-smoke.mjs`](../../scripts/chat-stream-reliability-smoke.mjs)
- [`scripts/i-ching-profile-smoke.mjs`](../../scripts/i-ching-profile-smoke.mjs)
- [`scripts/chat-attachment-smoke.mjs`](../../scripts/chat-attachment-smoke.mjs)
- [`scripts/deep-research-boundary-smoke.mjs`](../../scripts/deep-research-boundary-smoke.mjs)
- [`scripts/decisions-repository-smoke.mjs`](../../scripts/decisions-repository-smoke.mjs)
- [`scripts/chat-modality-model-selection-smoke.mjs`](../../scripts/chat-modality-model-selection-smoke.mjs)
- [`scripts/chat-persona-routing-smoke.mjs`](../../scripts/chat-persona-routing-smoke.mjs)
- [`scripts/deep-research-chat-smoke.mjs`](../../scripts/deep-research-chat-smoke.mjs)
- [`scripts/decisions-boundary-smoke.mjs`](../../scripts/decisions-boundary-smoke.mjs)
- [`scripts/corbanu-x-callback-smoke.mjs`](../../scripts/corbanu-x-callback-smoke.mjs)
