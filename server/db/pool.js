import pg from "pg";
import { AsyncLocalStorage } from "node:async_hooks";
import { transientDatabaseError } from "./transient-errors.js";

const commandTransaction = new AsyncLocalStorage();

// A command receipt and all nested domain writes share one commit. The active
// flag prevents deferred jobs from retaining a released transaction connection.
export function transactionCommand(work, { statementTimeoutMs: requestedTimeout } = {}) {
  const commandTimeout = requestedTimeout === undefined ? statementTimeoutMs : Math.min(15_000, Math.max(500, Number(requestedTimeout) || statementTimeoutMs));
  const outer = commandTransaction.getStore();
  const afterCommit = [];
  return transaction(async (client) => {
    await client.query("SELECT set_config('statement_timeout', $1, true)", [String(commandTimeout)]);
    // pg starts query_timeout when a query is submitted, including time spent
    // waiting behind other reads on this one transaction connection. Serialize
    // at the promise boundary so each statement gets its own execution budget.
    const execute = client.query.bind(client);
    let pending = Promise.resolve();
    const scopedClient = Object.create(client);
    scopedClient.query = (...args) => {
      const config = typeof args[0] === "string" ? { text: args[0] } : { ...args[0] };
      config.query_timeout = commandTimeout;
      const result = pending.then(() => execute(config, ...args.slice(1)));
      pending = result.catch(() => {});
      return result;
    };
    const scope = { client: scopedClient, active: true, afterCommit };
    try {
      return await commandTransaction.run(scope, () => work(scopedClient));
    } finally {
      scope.active = false;
      // Drain already-issued reads before the outer commit/rollback can release
      // this connection. Detached later work must use a fresh pool connection.
      await pending;
    }
  }).then(result => {
    if (outer?.active) outer.afterCommit.push(...afterCommit);
    else for (const notify of afterCommit) notify();
    return result;
  });
}

// Repository writes may share a command transaction. Publish revocation only
// once a fresh connection can see it, before returning to the caller.
export function afterCommandCommit(notify) {
  const scope = commandTransaction.getStore();
  if (scope?.active) scope.afterCommit.push(notify);
  else notify();
}

const { Pool } = pg;

const statementTimeoutMs = Math.max(500, Number(process.env.DATABASE_STATEMENT_TIMEOUT_MS || 5000));
const connectionTimeoutMs = Math.max(500, Number(process.env.DATABASE_CONNECTION_TIMEOUT_MS || 5000));

function processRole(env = process.env) {
  return String(env.TASKNODE_PROCESS_ROLE || env.FLY_PROCESS_GROUP || "all").trim().toLowerCase() || "all";
}

function defaultPoolMaxForRole(role = processRole()) {
  // 10 starved the request path on 2026-10-22: app-state fires ~15 queries per
  // request across its sections, and with millisecond queries the pool still
  // queued 25 callers, turning a 600ms response into 78s. Workers keep their
  // small pools; this is per role, which an app-wide DATABASE_POOL_MAX is not.
  if (["web", "app", "api"].includes(role)) return 30;
  if (role === "board-manager") return 3;
  if (role === "worker:taskgen" || role === "worker:context-rewrite") return 4;
  if (role === "worker:pftl") return 4;
  if (role === "worker:task-review" || role === "worker:hive") return 3;
  if (role === "worker:memory-profile") return 3;
  if (role === "worker:airdrop") return 2;
  return 6;
}

const poolRole = processRole();
const configuredPoolMax = process.env.DATABASE_POOL_MAX;
const maxConnections = Math.min(
  Math.max(Number(configuredPoolMax || defaultPoolMaxForRole(poolRole)), 1),
  30
);

let pool = null;
let lastError = "";

export function databaseUrl() {
  return String(process.env.DATABASE_URL || "").trim();
}

export function databaseEnabled() {
  if (process.env.TASKNODE_POSTGRES_DISABLED === "true") return false;
  if (process.env.TASKNODE_DATABASE_DISABLED === "true") return false;
  if (!databaseUrl()) return false;
  return (
    process.env.TASKNODE_DATABASE_ENABLED === "true" ||
    process.env.TASKNODE_POSTGRES_ENABLED === "true"
  );
}

export function databaseStatus() {
  return {
    configured: Boolean(databaseUrl()),
    enabled: databaseEnabled(),
    durable: databaseEnabled(),
    role: poolRole,
    poolMax: maxConnections,
    poolMaxSource: configuredPoolMax ? "DATABASE_POOL_MAX" : "role_default",
    lastError,
  };
}

export function getPool() {
  if (!databaseEnabled()) return null;
  if (!pool) {
    pool = new Pool({
      connectionString: databaseUrl(),
      max: maxConnections,
      connectionTimeoutMillis: connectionTimeoutMs,
      idleTimeoutMillis: Math.max(1000, Number(process.env.DATABASE_IDLE_TIMEOUT_MS || 30000)),
      query_timeout: statementTimeoutMs,
      application_name: `${process.env.TASKNODE_APP_NAME || "tasknodeofficial"}:${poolRole}`,
    });
    pool.on("error", (error) => {
      lastError = error?.message || "database_pool_error";
    });
  }
  return pool;
}

export function poolMetrics() {
  return {
    configured: Boolean(databaseUrl()),
    enabled: databaseEnabled(),
    role: poolRole,
    max: maxConnections,
    maxSource: configuredPoolMax ? "DATABASE_POOL_MAX" : "role_default",
    total: pool?.totalCount || 0,
    idle: pool?.idleCount || 0,
    waiting: pool?.waitingCount || 0,
    lastError,
  };
}

export async function query(text, params = []) {
  const scope = commandTransaction.getStore();
  if (scope?.active) return scope.client.query(text, params);
  const db = getPool();
  if (!db) {
    const error = new Error("database_not_configured");
    error.code = "TASKNODE_DATABASE_NOT_CONFIGURED";
    throw error;
  }

  try {
    return await db.query(text, params);
  } catch (error) {
    lastError = error?.message || "database_query_failed";
    throw error;
  }
}

export async function transaction(work) {
  const scope = commandTransaction.getStore();
  if (scope?.active) return work(scope.client);
  const db = getPool();
  if (!db) {
    const error = new Error("database_not_configured");
    error.code = "TASKNODE_DATABASE_NOT_CONFIGURED";
    throw error;
  }

  const client = await db.connect();
  // pg-pool only listens for errors on idle clients. Without this, a connection
  // lost mid-transaction (restart, failover) is an uncaught exception.
  let connectionError;
  const onConnectionError = (error) => {
    connectionError = error;
    lastError = error?.message || "database_connection_lost";
  };
  client.on("error", onConnectionError);
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('statement_timeout', $1, true)", [String(statementTimeoutMs)]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // A driver timeout does not cancel the server statement. Never hand this
    // connection to another request after an uncertain transaction outcome.
    if (transientDatabaseError(error)) connectionError ||= error;
    try {
      await client.query("ROLLBACK");
    } catch {
      // Preserve the original transaction failure.
    }
    lastError = error?.message || "database_transaction_failed";
    throw error;
  } finally {
    client.off("error", onConnectionError);
    client.release(connectionError);
  }
}

export function isUniqueViolation(error) {
  return error?.code === "23505";
}

export async function closePool() {
  if (!pool) return;
  const active = pool;
  pool = null;
  await active.end();
}
