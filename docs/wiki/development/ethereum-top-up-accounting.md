# Ethereum billing top-up accounting

The start/verification and sync entrypoints in `server/ethereum-deposits.js`
share a per-account lock before reading the active deposit account. A sync
re-reads the account after taking that lock, so overlapping observations of
100 and 150 USDC produce credits of 100 and 50, not 100 and 150.

With PostgreSQL enabled, `withEthereumDepositLock` uses the allocator's existing
`ethereum-deposit:<accountId>` advisory transaction lock. Nested repository
reads, ledger inserts, and watermark updates use the same transaction through
`transactionCommand`. A failed SQL statement rolls the transaction back. The
lock is released on commit or rollback and coordinates separate connections
and processes using this path. It holds a database connection during bounded
RPC/price lookups; a contending operation can fail at the configured database
timeout and should retry normally. No schema migration is required.

The JSON runtime adapter serializes operations in one process only. It is not a
multi-process or crash-atomic replacement for PostgreSQL. The database tests
use strict PostgreSQL mode; degraded `TASKNODE_POSTGRES_STRICT=false` fallback
is not covered by the transaction guarantee. Direct operator writes outside
these entrypoints must coordinate separately.

An assigned address whose observed balance exceeds its credited watermark
stays active after a transient credit failure. A later sync can retry the
deposit. Newly allocated prefunded addresses, and historical baseline-only
balances with no deposit credit, still retire. Spending an already-recorded
credit does not retire its deposit address. Invalid stored watermark values
cannot establish that retirement is safe.

ETH, USDC, and USDT advance their credited watermark only when the positive
delta produces a credit entry, including a verified idempotent replay. A null
entry or failed write leaves the delta retryable. Initial pre-assignment
balance protection remains separate from crediting.

Run `npm run ethereum-topup-integrity-test` for runtime regressions with mocked
RPC/price responses and staged credit errors. The database suite also registers
`scripts/ethereum-topup-postgres.test.mjs`, which uses a disposable `_test`
database, real failed-insert triggers, overlapping observations, and a separate
connection to verify advisory-lock visibility and rollback. Never run these
fixtures against production. Neither suite signs or transfers funds.

Issue #509 and its original reproductions were reported by llmontgo. This
change supplies the implementation and independent regression tests.
