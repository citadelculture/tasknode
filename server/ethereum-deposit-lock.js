import { databaseEnabled, transactionCommand } from "./db/pool.js";

const runtimeLocks = new Map();

// Start/retirement and sync must share the lock, before reading the account.
// PostgreSQL uses the allocator's existing lock key and one transaction for
// nested repository reads, billing credits and watermark writes. Runtime mode
// only serializes this process; its JSON store is not a multi-process database.
export async function withEthereumDepositLock(accountId, work) {
  const normalized = String(accountId || "").trim().slice(0, 160);
  if (!normalized) return work(normalized);
  if (databaseEnabled()) {
    return transactionCommand(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`ethereum-deposit:${normalized}`]);
      return work(normalized);
    });
  }

  const previous = runtimeLocks.get(normalized) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  runtimeLocks.set(normalized, current);
  await previous;
  try {
    return await work(normalized);
  } finally {
    release();
    if (runtimeLocks.get(normalized) === current) runtimeLocks.delete(normalized);
  }
}
