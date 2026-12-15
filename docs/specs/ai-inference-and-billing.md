# AI Gateway, Credits & Billing

## Where this lives in the app

The sidebar balance pill shows chat credit in both modes. Legacy also shows
PFT and vault status. The account network determines what clicking opens.

| Entry | Route or destination | React surface |
| --- | --- | --- |
| L1 balance pill or Settings → Billing | Billing modal, deep link `#settings/billing` | `SidebarBalance` and `src/features/billing/BillingSettings.jsx` |
| Legacy balance pill | `#wallet` or unlock dialog | `PrimaryWalletView` |
| Chat → model picker | `#chat` | `ChatSurface` and `ModelOption` |
| Billing → top up | [MetaMask](https://metamask.io/download/) and `https://etherscan.io/tx/<hash>` | `ethereum-top-up-modal.jsx` |

[LIVE · Task Node v2 · `582d97cd`](../../superstructure/ai-inference-and-billing/component.toml)

## What users can do

Inspect available USD credit, review ledger entries and start or synchronize
an Ethereum top-up. Validator credit rows link to `#settings/validator`.
A member can have enough PFT to send a payment while lacking inference credit.

Thinking and Instant use DeepSeek V4.1 Flash with different reasoning settings.
The at-cost inventory in `server/chat-api-models.js` lists GPT-6 Astra,
GPT-6.3 Astra, Kimi K3.1 Pro, Claude Opus 5.5 and Gemini 4 Hydrogen.
Check availability, the estimate and the final provider charge separately.

## How it fits together (data layer, APIs & dependencies)

### Model selection

`server/chat-api-models.js` describes exact model choices, gateway identifiers
and rate estimates. `server/chat-mode-runtime.js` resolves a mode and checks
execution status. The browser can query `/api/chat/modes` and
`/api/chat/estimate`.

Use the model inventory for names and pricing. Input, cached input, cache
write and output can have different rates. Some models have a long-context
tier. An estimate cannot substitute for returned provider usage.

`server/inference-policy.js` resolves providers and models.
`server/inference-provider-config.js` supplies configuration. Migration 132
updates Vercel defaults. Fly can override individual worker models
independently.

`server/inference.js` routes selected-model calls only to Vercel AI Gateway.
Other eligible requests can use Ambient backup when
`INFERENCE_AMBIENT_BACKUP_ENABLED` is explicitly true. The checked-in Fly
environment does not request this backup.

### Execution and failure

`server/inference-protocol.js` normalizes requests before dispatch.
`server/inference-transport.js` implements ordinary responses, streaming and
deadlines. A stream that never starts can retry once on the same provider
after a first-byte timeout.

Once output has reached the consumer, replaying the entire request risks
duplicate text. Keep the attempt history, final provider and completion usage
together. A client disconnect cannot establish that no provider work occurred.

`server/product-chat-contracts.js` compares available credit to the estimate
for billable work. Insufficient credit can return HTTP 402 before sending the
model request. Context rewrite and Stress Zero also implement their own
funding checks.

An upstream 402 can instead mean insufficient gateway funds, credits or quota.
`server/inference-credits.js` groups model credentials and checks readiness.
The task generation gate can defer queued work during a funding outage.

A member topping up a usage balance cannot repair an exhausted service
credential. Diagnose which check returned the refusal before retrying a paid
operation.

For a concrete example, `server/context-rewrite-actions.js` can refuse a
rewrite with 402 while `server/inference-transport.js` can classify an
upstream quota response as 402. The first concerns a member budget and the
second concerns the provider.

### Ledger and display

Migration 001 distinguishes `chat_model_runs`, `billing_accounts` and
`billing_ledger_entries`. Migration 107 adds cache accounting. Migration 109
adds `provider_cost_usd` to runs and ledger entries.

`server/repositories/chat-billing.js` records billing activity.
`server/repositories/chat-billing-read.js` derives available credit from
credit less spend with a zero floor. Compare run, charge source and unique
reference when resolving a duplicate report.

`src/features/billing/BillingSettings.jsx` presents the account view.
`/api/usage`, `/api/usage/actions` and `/api/usage/ledger` expose different
detail. The [bridge component](solana-and-evm-bridges.md) owns the Ethereum deposit verifier.

`server/model-pricing-status.js` supplies pricing and cache efficiency
diagnostics. A catalog rate is an estimate. At-cost selections use provider
cost when available. Stress Zero explicitly exempts its default modes.

### Embeddings

`server/embedding-provider.js` resolves the Jobs retrieval provider and model,
batches requests and returns vectors. Match the stored model and dimensions
before querying the corpus. Embedding retrieval does not produce a chat
response.

## v2 Quantum-Resistant Chain Status & Known Gaps

LIVE describes the configured AI service. Account credits are denominated in
USD in this application. They are distinct from coins or FastPay balances on
`postfiat-testnet-1`.

Actual gateway availability, credential quotas and returned model prices vary
at runtime. These checks do not attest a current external balance or a
specific production invoice.

## Migrations & Verification tests

### Migrations

- [`server/db/migrations/001_chat_billing.sql`](../../server/db/migrations/001_chat_billing.sql)
- [`server/db/migrations/107_chat_prompt_cache_accounting.sql`](../../server/db/migrations/107_chat_prompt_cache_accounting.sql)
- [`server/db/migrations/109_chat_provider_cost_accounting.sql`](../../server/db/migrations/109_chat_provider_cost_accounting.sql)
- [`server/db/migrations/132_vercel_inference_defaults.sql`](../../server/db/migrations/132_vercel_inference_defaults.sql)

### Verification tests

- [`scripts/chat-api-models-smoke.mjs`](../../scripts/chat-api-models-smoke.mjs)
- [`scripts/chat-billing-postgres-smoke.mjs`](../../scripts/chat-billing-postgres-smoke.mjs)
- [`scripts/chat-cache-accounting-smoke.mjs`](../../scripts/chat-cache-accounting-smoke.mjs)
- [`scripts/gateway-credit-readiness-smoke.mjs`](../../scripts/gateway-credit-readiness-smoke.mjs)
- [`scripts/inference-feature-smoke.mjs`](../../scripts/inference-feature-smoke.mjs)
