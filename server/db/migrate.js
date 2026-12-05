import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { databaseEnabled, getPool, query, transaction } from "./pool.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.join(__dirname, "migrations");
const migrationsTable = "tasknode_schema_migrations";

export async function discoverMigrationNames() {
  const names = (await readdir(migrationsDir))
    .filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name))
    .sort((left, right) => left.localeCompare(right));
  const prefixes = names.map((name) => name.slice(0, 3));
  if (new Set(prefixes).size !== prefixes.length) throw new Error("duplicate_database_migration_prefix");
  return names;
}

let migrated = false;

// Each step commits independently and must be safe to repeat after interruption.
async function applyOnlineMigration(name, sql) {
  const client = await getPool().connect();
  const disconnected = () => {}; // The in-flight query reports connection loss.
  client.on("error", disconnected);
  try {
    const run = (text, values) => client.query({ text, values, query_timeout: 610000 });
    await run("SET statement_timeout = '10min'");
    await run("SET lock_timeout = '2s'");
    // A blocking SELECT would hold a snapshot that the concurrent index builder
    // may have to wait for. Keep waiting sessions idle between attempts.
    const deadline = Date.now() + 600000;
    while (!(await run("SELECT pg_try_advisory_lock(hashtext($1)) AS acquired", [`tasknode:migration:${name}`])).rows[0].acquired) {
      if (Date.now() >= deadline) throw new Error("online_migration_busy");
      await delay(250);
    }
    const current = await run(`SELECT 1 FROM ${migrationsTable} WHERE name = $1`, [name]);
    if (current.rowCount) return false;
    for (const step of sql.split(/^-- migrate:next$/m)) await run(step);
    await run(`INSERT INTO ${migrationsTable} (name) VALUES ($1)`, [name]);
    return true;
  } finally {
    client.off("error", disconnected);
    // Close this dedicated session, releasing its lock and session settings even on failure.
    client.release(true);
  }
}

export async function migrateDatabase({ force = false } = {}) {
  if (!databaseEnabled()) {
    return { ok: true, skipped: true, reason: "database_not_configured" };
  }
  if (migrated && !force) {
    return { ok: true, skipped: true, reason: "already_migrated" };
  }

  await query(`
    CREATE TABLE IF NOT EXISTS ${migrationsTable} (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  const applied = await query(`SELECT name FROM ${migrationsTable}`);
  const appliedNames = new Set(applied.rows.map((row) => row.name));
  const appliedNow = [];

  for (const name of await discoverMigrationNames()) {
    if (appliedNames.has(name)) continue;
    const sql = await readFile(path.join(migrationsDir, name), "utf8");
    const appliedByThisProcess = sql.startsWith("-- migrate:autocommit\n")
      ? await applyOnlineMigration(name, sql)
      : await transaction(async (client) => {
        // Every Fly process starts from the same image and may reach migration
        // startup concurrently. Serialize each migration and re-check its marker
        // inside the lock so workers never execute the same DDL/data repair in
        // parallel with the web process.
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`tasknode:migration:${name}`]);
        const current = await client.query(`SELECT 1 FROM ${migrationsTable} WHERE name = $1`, [name]);
        if (current.rowCount > 0) return false;
        await client.query(sql);
        await client.query(`INSERT INTO ${migrationsTable} (name) VALUES ($1)`, [name]);
        return true;
      });
    appliedNames.add(name);
    if (appliedByThisProcess) appliedNow.push(name);
  }

  migrated = true;
  return { ok: true, applied: appliedNow };
}

// Production runs migrations once per deploy through Fly's release_command
// (TASKNODE_MIGRATIONS=release); processes then only verify the schema, so a
// failing migration aborts the deploy instead of crash-looping live machines.
export async function prepareDatabase({ env = process.env } = {}) {
  if (env.TASKNODE_MIGRATIONS !== "release" || !databaseEnabled()) return migrateDatabase();
  const applied = new Set((await query(`SELECT name FROM ${migrationsTable}`)).rows.map((row) => row.name));
  const pending = (await discoverMigrationNames()).filter((name) => !applied.has(name));
  if (pending.length > 0) throw new Error(`database_schema_behind:${pending.join(",")}`);
  return { ok: true, verified: true };
}

// Waits for Postgres and the schema with capped backoff instead of exiting, so
// a database outage degrades service rather than crash-looping every process.
export async function waitForDatabase({ afterReady = async () => {}, logger = console, maxDelayMs = 30_000 } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = await prepareDatabase();
      await afterReady();
      return result;
    } catch (error) {
      const retryInMs = Math.min(maxDelayMs, 1000 * 2 ** attempt);
      logger.warn?.("database_not_ready", { error: error?.message || String(error), retryInMs });
      await new Promise((resolve) => setTimeout(resolve, retryInMs));
    }
  }
}
