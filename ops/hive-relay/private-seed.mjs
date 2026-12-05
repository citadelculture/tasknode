// Run through the operator SSH session inside the Machine. The upstream binds loopback.
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { verifyEvent } from "nostr-tools/pure";
import { RelaySession } from "../../scripts/hive-relay-session.mjs";
const session = new RelaySession("ws://127.0.0.1:8081");
let count = 0;
async function seed(batch) {
  const present = await session.contains(batch);
  for (const event of batch) if (!present.has(event.id)) await session.publish(event);
}
try {
  let batch = [];
  for await (const line of createInterface({ input: createReadStream("/data/backup/seed.jsonl"), crlfDelay: Infinity })) {
    const event = JSON.parse(line);
    if (![0, 1].includes(event.kind) || !verifyEvent(event)) throw new Error("invalid_signed_history");
    batch.push(event);
    if (batch.length === 64) { await seed(batch); batch = []; }
    count++;
  }
  if (batch.length) await seed(batch);
  if (!count) throw new Error("empty_history");
  console.log(JSON.stringify({ checked: count }));
} finally { session.close(); }
