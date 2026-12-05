// The manifest must come from database.sh drain on the fenced owned volume.
// An author may have left since the gateway accepted their signed room post.
import { createInterface } from "node:readline";
import { verifyEvent } from "nostr-tools/pure";
import { closePool, query } from "../server/db/pool.js";
import { listHiveGroupChannels, hiveGroupMembers, recordHiveGroupEvent } from "../server/repositories/hive-group.js";

try {
  const [source] = process.argv.slice(2);
  const rooms = await listHiveGroupChannels({ includeArchived: true });
  if (!rooms.length || !rooms.every(room => room.relays.includes(source))) throw new Error("owned_read_route_required");
  const roots = new Map(rooms.map(room => [room.root_event.id, room]));
  const members = new Map((await hiveGroupMembers()).map(member => [member.pubkey, member]));
  let checked = 0, messages = 0;
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const event = JSON.parse(line);
    if (!verifyEvent(event)) throw new Error("invalid_drain_signature");
    checked++;
    if (event.kind === 0 && rooms.some(room => room.bot_pubkey === event.pubkey)) continue;
    if (roots.has(event.id)) continue;
    const root = event.tags.find(tag => tag[0] === "e" && tag[3] === "root")?.[1];
    const channel = roots.get(root);
    if (!channel) throw new Error("unknown_drain_root");
    // Pre-migration expiring posts are already in Postgres. A new one fails validation.
    if (event.tags.some(tag => tag[0] === "expiration")) {
      if ((await query("SELECT 1 FROM hive_group_messages WHERE id=$1 AND delivery_state='delivered'", [event.id])).rowCount) continue;
    }
    const member = members.get(event.pubkey) || { pubkey: event.pubkey, handle: event.pubkey.slice(0, 8) };
    await recordHiveGroupEvent({ event, channel, member, relay: source, actor: member.bot ? "board" : "member" });
    messages++;
  }
  if (!checked) throw new Error("empty_drain");
  console.log(JSON.stringify({ checked, messages }));
} finally { await closePool(); }
