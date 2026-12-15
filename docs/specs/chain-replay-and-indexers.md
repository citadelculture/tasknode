# Chain Gateway, History Port & Replay

[HYBRID · Task Node v2 · `a1c87617`](../../superstructure/chain-replay-and-indexers/component.toml)

A wallet needs a current chain connection and a readable past. The gateway
handles live requests. Indexers project accepted transactions. History Port
records a sealed checkpoint of older content while legacy cache workers
continue to collect evidence.

## Gateway and relay

`server/l1/release-config.js` controls L1 availability and relay settings.
`server/l1/gateway.js` intercepts the L1 namespace and handles WebSocket
upgrades at `/api/l1/rpc`. A disabled gateway returns 404 for its HTTP
namespace.

Profile handling precedes the general session check. The PQ proxy can accept a
terminal bearer session. Browser writes require the appropriate origin. Do not
treat a public profile response as proof that a wallet session exists.

`server/l1/relay.js` restricts upstream operations. `server/l1/read-rpc.js`
supports server reads. `server/l1/wire-codec.js` handles the wire
representation. Keep service authorization outside returned payloads and never
forward private wallet material.

GET `/api/l1/history` can use `server/l1/history.js` to recover activity from
blocks and archives when the ordinary index fails. Recovery is read-only. It
does not rewrite an underlying node receipt.

## Pointer projection

`server/l1/tx-indexer.js` consumes pages of `account_tx`, decodes `pf.ptr` v5
and supports v4 reads. It classifies task, Context and document references. A
memo can be parseable even if the transaction failed.

`verifyL1PointerTxOnChain` checks transaction evidence. Match accepted results
to the expected chain, account and content reference. Ignore rejected results.
The exported in-memory store can exercise cursor replay without proving a
durable production index exists.

## History Port

`src/app/HistoryPortModal.jsx` uses account routes for
`/api/account/history-port/status`, `/api/account/history-port/run` and
`/api/account/history-port/confirm-anchor`. Each checkpoint belongs to a
specific account.

`server/l1/history-port-collector.js` collects source records.
`server/l1/history-port-archive.js` builds the signed archive using X-Wing and
XChaCha20-Poly1305. The manifest path supports multiple raw blocks. A single
v5 pointer commits to the root.

Migration 183 stores `account_history_port_checkpoints`. Pending, pinned,
anchored, unpinned and failed states distinguish progress.
`server/l1/history-port-store.js` retains manifest and legacy references and
protects completed checkpoints from regression.

`server/l1/history-port.js` requires verified chain anchoring, available
archive data and reference checks before legacy unpinning. If another account
still needs a block, preserve it. An unpin cannot prove global erasure.

The safety tests cover client-declared document CIDs, an unavailable
replacement chunk and a key rotation. Confirmation is separate from optional
cleanup. A missing reference check must preserve the old copy.

## PFTL cache

`server/pftl-cache-watcher.js` follows WSS. `server/pftl-cache-sync.js`
coordinates hot and archive reads with `server/pftl-transactions.js`.
Migration 007 stores transactions, wallet joins and pointer memos. Migration
008 adds watcher state and reducer events.

`server/pftl-cache-reducer.js` builds projections. Migration 009 adds
deduplication and 023 records pointer observations. Inspect
`/api/pftl/cache/health` separately from `/api/pftl/cache/account-tx`. A
connected watcher can coexist with a reducer backlog.

## v2 Quantum-Resistant Chain Status & Known Gaps

HYBRID on `postfiat-testnet-1`. Fly enables the PFTL cache workers but
disables raw transaction pruning and the task pointer reducer. Legacy PFTasks
history in 127 is migration material.

`server/l1/legacy-write-gate.js` returns 410 for guarded writes under
`TASKNODE_LEGACY_PFTL_WRITES_DISABLED` or `TASKNODE_L1_ONLY`. Archive reads
remain available by design. No historical account is claimed to have completed
the port.

## Migration references

- [`server/db/migrations/007_pftl_transaction_cache.sql`](../../server/db/migrations/007_pftl_transaction_cache.sql)
- [`server/db/migrations/008_pftl_cache_watcher.sql`](../../server/db/migrations/008_pftl_cache_watcher.sql)
- [`server/db/migrations/009_pftl_cache_reducer_dedupe_key.sql`](../../server/db/migrations/009_pftl_cache_reducer_dedupe_key.sql)
- [`server/db/migrations/010_pftl_cache_operations.sql`](../../server/db/migrations/010_pftl_cache_operations.sql)
- [`server/db/migrations/023_pftl_pointer_observations.sql`](../../server/db/migrations/023_pftl_pointer_observations.sql)
- [`server/db/migrations/127_legacy_pftasks_history.sql`](../../server/db/migrations/127_legacy_pftasks_history.sql)
- [`server/db/migrations/183_account_history_port_checkpoints.sql`](../../server/db/migrations/183_account_history_port_checkpoints.sql)

## Verification

- [`server/l1/tx-indexer.test.mjs`](../../server/l1/tx-indexer.test.mjs)
- [`server/l1/history-port.test.mjs`](../../server/l1/history-port.test.mjs)
- [`server/l1/history-port-safety.test.mjs`](../../server/l1/history-port-safety.test.mjs)
- [`server/l1/gateway-recovery.test.mjs`](../../server/l1/gateway-recovery.test.mjs)
- [`server/l1/cutover-gate-pr6a.test.mjs`](../../server/l1/cutover-gate-pr6a.test.mjs)
- [`server/l1/wave-b-history-ipfs-security.test.mjs`](../../server/l1/wave-b-history-ipfs-security.test.mjs)
- [`scripts/pftl-cache-watcher-smoke.mjs`](../../scripts/pftl-cache-watcher-smoke.mjs)
- [`scripts/pftl-cache-reducer-replay-smoke.mjs`](../../scripts/pftl-cache-reducer-replay-smoke.mjs)
