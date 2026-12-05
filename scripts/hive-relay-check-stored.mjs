// Input is one JSON row per line from the runbook's read-only SELECT.
import { createInterface } from "node:readline";
import { validateStoredHiveRelays } from "../server/hive-relay-config.js";

let checked = 0, invalid = 0;
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const {id, relays} = JSON.parse(line);
  checked++;
  try { validateStoredHiveRelays(relays, {NODE_ENV:"production"}); }
  catch { invalid++; console.error("invalid_hive_relays", JSON.stringify({channelId:id})); }
}
console.log(JSON.stringify({checked,invalid}));
if (invalid) process.exitCode = 1;
