// Operator CLI. Input is the signed public history manifest, one event per line.
import { createInterface } from "node:readline";
import { verifyEvent } from "nostr-tools/pure";
import { checkHiveRelay } from "../server/hive-group-relay.js";
import { hiveRelayLists } from "../server/hive-relay-config.js";
import { closePool, query } from "../server/db/pool.js";
import { RelaySession } from "./hive-relay-session.mjs";

async function main() {
  const [mode, ...targets] = process.argv.slice(2);
  if (mode === "health") {
    const { read, publish } = hiveRelayLists();
    const results = await Promise.all([...new Set(targets.length ? targets : [...read, ...publish])].map(url => checkHiveRelay(url)));
    console.log(JSON.stringify(results));
    return results.every(result => result.ok);
  }
  if (!["verify", "copy"].includes(mode) || targets.length !== 1 || process.stdin.isTTY) throw new Error("expected verify|copy url < manifest");
  const [url] = targets, session = new RelaySession(url);
  let checked = 0, copied = 0, failed = 0;
  async function processBatch(batch) {
    const found = await session.contains(batch);
    const missing = batch.filter(event => !found.has(event.id));
    if (mode === "copy" && missing.length) {
      for (const event of missing) await session.publish(event);
      for (const id of await session.contains(missing)) { found.add(id); copied++; }
    }
    for (const event of batch) {
      if (!found.has(event.id)) { failed++; console.error(JSON.stringify({ id: event.id, error: "missing" })); }
    }
    // Record only exact kind-1 read-backs. A newer replaceable profile can satisfy a drill.
    if (process.env.HIVE_RECORD_VERIFIED === "true") {
      const ids = batch.filter(event => event.kind === 1 && found.has(event.id)).map(event => event.id);
      await query(`INSERT INTO hive_relay_publish_results(event_id, relay_url, last_result, accepted_at)
        SELECT id,$2,'accepted',now() FROM unnest($1::text[]) id
        ON CONFLICT (event_id,relay_url) DO UPDATE SET accepted_at=COALESCE(hive_relay_publish_results.accepted_at,now()),
        last_result='accepted',last_attempt_at=now()`, [ids, url]);
    }
    checked += batch.length;
  }
  try {
    let batch = [];
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      const event = JSON.parse(line);
      if (![0, 1].includes(event?.kind) || !verifyEvent(event)) throw new Error("invalid_signed_history");
      batch.push(event);
      if (batch.length === 64) { await processBatch(batch); batch = []; }
    }
    if (batch.length) await processBatch(batch);
    console.log(JSON.stringify({ checked, copied, failed }));
    return checked > 0 && failed === 0;
  } finally { session.close(); await closePool(); }
}

try { if (!await main()) process.exitCode = 1; }
catch (error) {
  console.error(["invalid_signed_history", "timeout", "unavailable", "closed", "rejected", "rate_limited"].includes(error.message) ? error.message : "relay_operation_failed");
  process.exitCode = 1;
}
