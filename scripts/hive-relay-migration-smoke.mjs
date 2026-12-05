// Use a dedicated, empty, disposable PG16 database. This drill intentionally reverses its schema.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { migrateDatabase } from "../server/db/migrate.js";
import { getPool, closePool, query, transaction } from "../server/db/pool.js";

const db = new URL(process.env.DATABASE_URL);
assert.equal(db.pathname, "/tasknode_hive_migration_fixture");
assert.equal(db.hostname, "127.0.0.1");
const first = "179_hive_writer_policy.sql", online = "180_hive_outbox_index.sql";
const table = "tasknode_schema_migrations";
const reverse = () => execFileSync("psql", [db.href, "-Xq", "-f", "ops/hive-relay/reverse-schema.sql"], { stdio: "pipe" });
try {
  assert.equal((await query("SELECT to_regclass('hive_group_messages') AS rel")).rows[0].rel, null);
  await migrateDatabase();
  await query("INSERT INTO hive_group_channels(id,root_event,metadata_event,bot_pubkey,relays) VALUES('room','{}','{}','board','[]')");
  await query(`INSERT INTO hive_group_messages(id,channel_id,author_pubkey,event_json,delivery_state)
    SELECT state,'room','fixture',jsonb_build_object('id',state),state FROM unnest(ARRAY['failed','delivered','pending']) state`);
  await query("INSERT INTO hive_relay_publish_results(event_id,relay_url,last_result,attempts) VALUES('pending','fixture','timeout',9)");
  await transaction(async writer => {
    await writer.query("SELECT id FROM hive_group_messages WHERE id='failed' FOR UPDATE");
    assert.throws(reverse, /could not obtain lock on relation "hive_group_messages"/);
  });
  assert.equal((await query("SELECT to_regnamespace('hive_relay_rollback') AS archive")).rows[0].archive, null);
  reverse();
  assert.equal((await query("SELECT event_json->>'id' AS id FROM hive_relay_rollback.failed_messages")).rows[0].id, "failed");
  assert.equal((await query("SELECT attempts FROM hive_relay_rollback.hive_relay_publish_results")).rows[0].attempts, "9");
  assert.equal((await query("SELECT count(*)::int n FROM hive_group_messages")).rows[0].n, 2);
  await assert.rejects(query("UPDATE hive_group_messages SET delivery_state='failed'"), {code:"23514"});

  const holder = await getPool().connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT * FROM hive_group_messages");
    const started = performance.now();
    await assert.rejects(migrateDatabase({force:true}), {code:"55P03"});
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 500, `migration 179 must fail in <500 ms with a held read (took ${elapsed.toFixed(1)} ms)`);
    assert.equal((await query("SELECT to_regclass('hive_relay_approvals') AS rel")).rows[0].rel, null);
    await holder.query("ROLLBACK");

    await transaction(async client => {
      await client.query(await readFile("server/db/migrations/" + first, "utf8"));
      await client.query(`INSERT INTO ${table}(name) VALUES($1)`, [first]);
    });
    assert.equal((await query("SELECT convalidated FROM pg_constraint WHERE conrelid='hive_group_messages'::regclass AND conname='hive_group_messages_delivery_state_check'")).rows[0].convalidated, false);

    await holder.query("BEGIN");
    await holder.query("LOCK TABLE hive_group_messages IN ROW EXCLUSIVE MODE");
    const interrupted = assert.rejects(migrateDatabase({force:true}), {code:"55P03"});
    let building = false;
    for (let i = 0; i < 100 && !building; i++) {
      building = (await query("SELECT FROM pg_stat_progress_create_index WHERE relid='hive_group_messages'::regclass")).rowCount > 0;
      if (!building) await delay(10);
    }
    assert.ok(building, "concurrent index is waiting on an older writer");
    await query("UPDATE hive_group_messages SET actor='member' WHERE id='pending'");
    await interrupted;
    assert.equal((await query("SELECT indisvalid FROM pg_index WHERE indexrelid='hive_group_messages_fair_outbox'::regclass")).rows[0].indisvalid, false);
  } finally { await holder.query("ROLLBACK"); holder.release(); }
  const results = await Promise.all([migrateDatabase({force:true}), migrateDatabase({force:true})]);
  assert.deepEqual(results.flatMap(result => result.applied), [online]);
  assert.equal((await query("SELECT indisvalid FROM pg_index WHERE indexrelid='hive_group_messages_fair_outbox'::regclass")).rows[0].indisvalid, true);
  assert.equal((await query("SELECT count(*)::int n FROM hive_group_messages WHERE permanent_rejections=0 AND id=delivery_state")).rows[0].n, 2);
  console.log("Populated reversal, NOWAIT, interrupted concurrent index with live DML, retry and concurrent migration runners passed.");
} finally { await closePool(); }
