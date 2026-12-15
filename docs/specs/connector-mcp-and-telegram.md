# Terminal API, CLI, MCP & Telegram

[LIVE · Task Node v2 · `a1c87617`](../../superstructure/connector-mcp-and-telegram/component.toml)

Terminal clients and hosted MCP tools work on a selected Task Node account. A
separate local MCP handles encrypted prompts. Telegram provides a chat entry
point for a linked identity. Each client has a different authorization
boundary.

## Terminal login and device records

`server/tasknode-terminal-routes.js` handles
`/api/auth/terminal/start/github`, `/api/auth/terminal/complete`,
`/api/auth/terminal/session` and `/api/auth/terminal/revoke`. Browser approval
selects the account. A pending request cannot perform task actions.

Migration 118 introduces `terminal_auth_requests` and `terminal_sessions`.
Migration 124 allows a null fixed expiration and 129 restores unrevoked
sessions. Migration 151 adds device labels, use times and idle expiry.

`server/repositories/terminal-auth.js` controls lookups. A null fixed expiry
alone does not establish permanent access. Check revocation and idle state.
`agent_rate_limit_buckets` in 070 tracks request budgets separately from
session validity.

## API and remote MCP

The Terminal root is `/api/terminal/tasknode`. Read status before acting. The
tasks collection and per-task detail identify work. Requests ask for
generation. Action and evidence calls advance a particular task.

`server/tasknode-terminal-evidence.js` handles evidence input. Successful
upload is distinct from review acceptance. Chat, Context, Team context and
rewards have their own resources under the same account boundary.

`server/tasknode-mcp.js` exposes streamable HTTP at `/mcp`. It defines tools,
checks arguments and dispatches to Terminal handlers. A tool result can carry
an API error even if the JSON-RPC exchange succeeded.

`/api/terminal/tasknode/network-mode` supports GET and PUT.
`server/l1/terminal-l1-parity.js` selects the active wallet, guards writes and
maps missing capabilities to browser handoffs. A bearer token does not give a
client the browser's signing key.

`server/l1/terminal-balance.js` serves `/api/terminal/tasknode/balance`. It
can combine consensus PFT and FastPay objects and supports a legacy balance
path. Check the resolved mode and linked account before comparing a displayed
total.

## Installed clients

The package at this commit is `packages/tasknode-cli`. Its executable
`packages/tasknode-cli/bin/tasknode.mjs` configures clients and can start the
local prompts MCP. The package declares Node 22 or newer.

`packages/tasknode-cli/lib/prompt-mcp.mjs` and
`packages/tasknode-cli/lib/prompt-device.mjs` use device authorization.
`packages/tasknode-cli/lib/prompt-crypto.mjs` encrypts JSON with AES-256-GCM
and a fresh IV. Keep decrypted history on the local side.

`reference_clients/python/tasknode_pftl/agent_client.py` and the Python replay
examples document independent client behavior. Legacy pointer fixtures
establish compatibility with their inputs. They cannot certify Option D
signing.

## Telegram

`server/telegram-bot.js` receives `/api/integrations/telegram/webhook`. It
checks the configured secret, filters duplicate update IDs and handles private
conversations for linked users. Migration 047 stores `telegram_bot_events`.

`/api/integrations/telegram/status` reports configuration. A ready response
alone cannot establish webhook registration or delivery. A duplicate update
should not trigger a new paid turn.

## v2 Quantum-Resistant Chain Status & Known Gaps

LIVE covers account tools and linked messaging. The parity tests exercise
`postfiat-testnet-1` selection and L1-aware responses. Individual actions can
still require browser approval, a wallet link or a legacy capability.

Neither an installed CLI nor an MCP tool listing proves a live session. Verify
action state using the account's task, receipt or message history before
treating a transport reply as completion.

## Migration references

- [`server/db/migrations/047_telegram_bot_events.sql`](../../server/db/migrations/047_telegram_bot_events.sql)
- [`server/db/migrations/070_agent_rate_limit_buckets.sql`](../../server/db/migrations/070_agent_rate_limit_buckets.sql)
- [`server/db/migrations/118_terminal_auth.sql`](../../server/db/migrations/118_terminal_auth.sql)
- [`server/db/migrations/124_terminal_sessions_persistent_until_revoked.sql`](../../server/db/migrations/124_terminal_sessions_persistent_until_revoked.sql)
- [`server/db/migrations/151_agent_device_sessions.sql`](../../server/db/migrations/151_agent_device_sessions.sql)

## Verification

- [`scripts/tasknode-cli-smoke.mjs`](../../scripts/tasknode-cli-smoke.mjs)
- [`scripts/tasknode-mcp-smoke.mjs`](../../scripts/tasknode-mcp-smoke.mjs)
- [`scripts/terminal-auth-repository-smoke.mjs`](../../scripts/terminal-auth-repository-smoke.mjs)
- [`server/l1/cli-mcp-l1-parity.test.mjs`](../../server/l1/cli-mcp-l1-parity.test.mjs)
- [`scripts/telegram-bot-webhook-smoke.mjs`](../../scripts/telegram-bot-webhook-smoke.mjs)
- [`reference_clients/python/tests/test_agent_client.py`](../../reference_clients/python/tests/test_agent_client.py)
