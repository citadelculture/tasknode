import { query, databaseEnabled } from "./db/pool.js";
import { inferenceConfigured } from "./inference.js";
import { DETERMINISTIC_BOARD_IDS } from "./board-config.js";
import { createHiveGroupEvent, hiveMentions, HIVE_CHANNEL_KINDS } from "../shared/hive-group.js";
import { ensureHiveGroupChannel, listHiveGroupChannels, hiveBotPrivateKey, hiveGroupMembers, recordHiveGroupEvent, markHiveGroupDelivered,
  claimHiveGroupBot, finishHiveGroupBot, listHiveGroupMessages, listHiveGroupEscalations } from "./repositories/hive-group.js";
import { publishHiveEvent, fetchHiveRelayEvents } from "./hive-group-relay.js";
import { decideHiveGroupParticipation, composeHiveGroupReply } from "./hive-group-provider.js";

import { hiveRelayLists, ownedWriteTransport, repairsOwnedPrimary, requiresHiveApproval } from "./hive-relay-config.js";

let timer;
let running = false;
let botRunning = null;

function publishWithoutReceipts(event, relays, readRelays) {
  return publishHiveEvent(event, relays, { readRelays });
}

async function publishAndRecord(event, relays, readRelays = relays) {
  return publishHiveEvent(event, relays, {
    readRelays,
    onResult: (url, status) => query(
      `INSERT INTO hive_relay_publish_results(event_id, relay_url, last_result, accepted_at, permanent_rejections)
       VALUES ($1, $2, $3, CASE WHEN $3 = 'accepted' THEN now() END, CASE WHEN $3 = 'rejected' THEN 1 ELSE 0 END)
       ON CONFLICT (event_id, relay_url) DO UPDATE SET
         attempts = hive_relay_publish_results.attempts + 1,
         permanent_rejections = CASE WHEN EXCLUDED.last_result='rejected' THEN hive_relay_publish_results.permanent_rejections+1 ELSE 0 END,
         last_attempt_at = now(), last_result = EXCLUDED.last_result,
         accepted_at = COALESCE(hive_relay_publish_results.accepted_at, EXCLUDED.accepted_at)`,
      [event.id, url, status]
    ),
  });
}

export async function deliverHiveGroupMessage(row, channel, { publish, env = process.env } = {}) {
  const targets = channel.publishRelays ?? channel.relays;
  const owned = requiresHiveApproval(targets, env);
  publish ??= owned ? publishAndRecord : publishWithoutReceipts;
  try {
    const relay = await publish(row.event_json, targets, channel.relays);
    return await markHiveGroupDelivered(row.id, relay);
  } catch (error) {
    const permanent = owned && error.permanent === true;
    // A new database approval can precede the next five-minute gateway refresh.
    // Six attempts span at least 15+30+60+120+240 seconds on an owned route.
    const result = await query(`UPDATE hive_group_messages SET publish_attempts=publish_attempts+1,
      permanent_rejections=CASE WHEN $2 THEN permanent_rejections+1 ELSE 0 END,
      delivery_state=CASE WHEN $2 AND permanent_rejections+1 >= 6 THEN 'failed' ELSE 'pending' END,
      next_publish_at=now()+interval '15 seconds' * CASE WHEN $3 THEN (2 ^ least(publish_attempts,8)) ELSE 1 END
      WHERE id=$1 AND delivery_state='pending' AND publish_attempts=$4 RETURNING *`,
    [row.id, permanent, owned, row.publish_attempts]);
    return result.rows[0] || (await query("SELECT * FROM hive_group_messages WHERE id=$1", [row.id])).rows[0] || row;
  }
}

export async function runHiveGroupBotOnce({ channel, members, env = process.env, deps = {} }) {
  const claim = await claimHiveGroupBot({ intervalSeconds: Number(env.TASKNODE_HIVE_GROUP_BOT_INTERVAL_SECONDS || 60) });
  if (!claim) return { processed: false };
  try {
    // Process bounded batches in delivery order, including late outbox retries.
    const next = await query("SELECT sequence FROM hive_group_messages WHERE channel_id=$1 AND actor='member' AND delivery_state='delivered' AND sequence>$2 ORDER BY sequence LIMIT 40", [channel.id,claim.bot_cursor]);
    const through = Number(next.rows.at(-1)?.sequence || claim.bot_cursor);
    const [rows, boards, escalations] = await Promise.all([
      listHiveGroupMessages({ through, limit: 60 }),
      query("SELECT id,title,summary,status FROM network_projects WHERE id=ANY($1::text[]) AND status NOT IN ('archived','completed','cancelled','rejected')", [DETERMINISTIC_BOARD_IDS]),
      listHiveGroupEscalations(DETERMINISTIC_BOARD_IDS),
    ]);
    const context = { visibility: "public", room: { name:"Hive chat", bot_handle:"hive-board", root_event_id:channel.root_event.id,
      identity:"Existing public Task Node Messages Nostr identity and NIP-05 handle; profile pictures come from public profiles.",
      sending:"Sign in, activate Messages, then unlock the linked wallet to sign public kind-1 thread messages. Reading does not require wallet unlock.",
      privacy:"Hive is public on Nostr. Direct Messages use a separate encrypted NIP-17 inbox. Private chat, task evidence and memory are not included here.",
      board_handoff:"A durable escalation enters the existing Kimi K3 terminal board manager inbox. Only the board manager's normal scoped commands can change tasks or rewards.",
    }, boards: boards.rows,
      pending_escalations: escalations.map(item => ({ id:item.id,board_id:item.board_id,source_event_id:item.source_event_id,summary:item.summary })),
      messages: rows.map(row => ({ id:row.id,actor:row.actor,handle:members.find(member=>member.pubkey===row.author_pubkey)?.handle || row.author_json.handle,
        content:row.event_json.content.slice(0,4000),new:Number(row.sequence)>Number(claim.bot_cursor),created_at:row.event_json.created_at })),
    };
    const classified = await (deps.decide || decideHiveGroupParticipation)({ context,env });
    const decision = classified.decision;
    const sourceMsg = decision?.source_event_id ? context.messages.find((item) => item.id === decision.source_event_id) : null;
    const sourceText = String(sourceMsg?.content || "").toLowerCase();
    if (!sourceText.includes("@hive-board") || sourceText.includes("@governance")) {
      // The board bot speaks only when a member tags @hive-board. It never joins a
      // conversation on its own, and it never answers an @governance prompt.
      decision.respond = false;
      decision.escalate = false;
    }
    let event = null, replyModel = "";
    const member = members.find(member => member.pubkey === channel.bot_pubkey);
    if (decision.respond) {
      const response = await (deps.reply || composeHiveGroupReply)({ context,decision,env });
      replyModel = response.model;
      event = createHiveGroupEvent({ privateKey:hiveBotPrivateKey(env),rootId:channel.root_event.id,relay:channel.relays[0],content:response.text,
        replyTo:decision.source_event_id,mentions:hiveMentions(response.text,members).map(mention=>mention.member.pubkey),signingContext:{ source:"server_bot",userInitiated:false } });
    }
    const result = await finishHiveGroupBot({ claim,through,decision,decisionModel:classified.model,replyModel,event,member });
    return { processed:true,...result };
  } catch (error) {
    await query("UPDATE hive_group_channels SET bot_claim='',bot_lease_until=NULL WHERE id=$1 AND bot_claim=$2", [claim.id,claim.bot_claim]);
    throw error;
  }
}

export function relaySyncSinceForChannel(channel, latestDeliveredUnixSec = 0) {
  const rootCreated = Number(channel?.root_event?.created_at || 0);
  if (channel?.channel_kind === HIVE_CHANNEL_KINDS.GOVERNANCE) {
    // Pillar 1: widen governance session relay sync back to session-open time so brief outages never drop messages.
    const openedSec = channel.opened_at ? Math.floor(Date.parse(channel.opened_at) / 1000) : rootCreated;
    return Math.max(0, Math.min(rootCreated || openedSec, openedSec || rootCreated));
  }
  return Math.max(rootCreated, Number(latestDeliveredUnixSec || 0) - 600);
}

// The head lane services new misses every tick. The independent cursor walks
// bounded pages even when every event in the first page is permanently refused.
const repairCursor = new Map();
const pageSize = 32;
export async function publishBatch(items, send, concurrency = 4) {
  for (let i = 0; i < items.length; i += concurrency) {
    await Promise.all(items.slice(i, i + concurrency).map(send));
  }
}

async function repairPrimaryCopies(channel, publish, profile) {
  const primary = channel.publishRelays[0];
  const before = repairCursor.get(channel.id) || null;
  const page = async cursor => (await query(
    `WITH candidates AS MATERIALIZED (
       SELECT id, sequence FROM hive_group_messages
       WHERE channel_id=$1 AND sequence IS NOT NULL AND sequence < COALESCE($3::bigint,9223372036854775807)
       ORDER BY sequence DESC LIMIT $4
     )
     SELECT c.sequence, CASE WHEN r.accepted_at IS NULL AND
       NOT COALESCE(r.permanent_rejections>=3,false) AND
       (r.last_attempt_at IS NULL OR r.last_attempt_at < now() - interval '5 minutes')
       THEN m.event_json END AS event
     FROM candidates c JOIN hive_group_messages m ON m.id=c.id
     LEFT JOIN hive_relay_publish_results r ON r.event_id=c.id AND r.relay_url=$2
     ORDER BY c.sequence DESC`, [channel.id, primary, cursor, pageSize])).rows;
  const head = await page(null);
  const archive = before ? await page(before) : head;
  const due = rows => rows.filter(row => row.event).slice(0, 3).map(row => row.event);
  const events = new Map([...due(head), ...due(archive)].map(event => [event.id, event]));
  // Resume after the last item actually selected; accepted/cooled rows can be skipped.
  const selected = due(archive).at(-1);
  const end = selected ? archive.find(row => row.event?.id === selected.id) : archive.at(-1);
  repairCursor.set(channel.id, end && (selected || archive.length === pageSize) ? end.sequence : null);
  const structural = [channel.root_event, profile].filter(Boolean);
  const recent = await query(`SELECT event_id FROM hive_relay_publish_results
    WHERE relay_url=$1 AND event_id=ANY($2::text[]) AND
    (accepted_at IS NOT NULL OR last_attempt_at >= now() - interval '5 minutes')`,
  [primary, structural.map(event => event.id)]);
  for (const event of structural) {
    if (!recent.rows.some(row => row.event_id === event.id)) events.set(event.id, event);
  }
  await publishBatch([...events.values()], async event => {
    try { await publish(event, [primary]); }
    catch { /* The recorded outcome determines when this event can be repaired. */ }
  });
}

async function syncSingleHiveChannel({ channel, members, publish, fetchEvents, repairPrimary, profile, env, owned }) {
  if (!channel.published_at) {
    try {
      const targets = channel.publishRelays ?? channel.relays;
      await publish(channel.root_event, targets, channel.relays);
      await publish(profile || channel.metadata_event, targets, channel.relays);
      await query("UPDATE hive_group_channels SET published_at=now() WHERE id=$1", [channel.id]);
    } catch {
      // Keep the root queued. A single room must not suspend every other room's retries.
    }
  }
  const order = owned ? "publish_attempts, next_publish_at, id" : "created_at, id";
  const pending = await query(`SELECT * FROM hive_group_messages WHERE channel_id=$1 AND delivery_state='pending' AND next_publish_at<=now() ORDER BY ${order} LIMIT 20`, [channel.id]);
  await publishBatch(pending.rows, async row => {
    if (!members.some(m => m.pubkey === row.author_pubkey && (m.bot ? m.pubkey === channel.bot_pubkey : m.accountId === row.account_id))) {
      await query("UPDATE hive_group_messages SET delivery_state='failed' WHERE id=$1 AND delivery_state='pending'", [row.id]);
      return;
    }
    await deliverHiveGroupMessage(row, channel, { publish, env });
  }, owned ? 4 : 20);
  if (repairPrimary) await repairPrimaryCopies(channel, publish, profile);
  if (channel.status === "closed") return 0;
  const recent = Number((await query("SELECT COALESCE(max((event_json->>'created_at')::bigint),0) AS latest FROM hive_group_messages WHERE channel_id=$1 AND delivery_state='delivered'", [channel.id])).rows[0].latest);
  const since = relaySyncSinceForChannel(channel, recent);
  const received = await fetchEvents({ rootId: channel.root_event.id, relays: channel.relays, since });
  for (const { event, relay } of received) {
    const member = members.find(entry => entry.pubkey === event?.pubkey);
    if (!member) continue;
    try {
      const targets = channel.publishRelays ?? channel.relays;
      const needsCopy = !targets.includes(relay) || targets.some(url => !channel.relays.includes(url));
      const row = await recordHiveGroupEvent({ event, channel, member, relay: needsCopy ? "" : relay, actor: member.bot ? "board" : "member" });
      if (needsCopy && row.delivery_state === "pending" && new Date(row.next_publish_at) <= new Date()) {
        await deliverHiveGroupMessage(row, channel, { publish, env });
      }
    }
    catch (error) { if (!error.status) throw error; }
  }
  return received.length;
}

export async function runHiveGroupWorkerOnce({ env = process.env, deps = {}, waitForBot = true } = {}) {
  const channel = await ensureHiveGroupChannel(env);
  const fetchEvents = deps.fetchEvents || fetchHiveRelayEvents;
  const members = await hiveGroupMembers();
  const writers = (await query("SELECT account_id, pubkey, vetted FROM hive_relay_writers")).rows;
  const eligible = new Map(writers.map(writer => [writer.pubkey, writer]));
  const rooms = await listHiveGroupChannels({ includeArchived: true, env });
  const profiles = new Map();
  for (const room of rooms) {
    if (!room.published_at && room.status !== "active") continue;
    const current = profiles.get(room.bot_pubkey), candidate = room.metadata_event;
    if (!current || candidate.created_at > current.created_at ||
        (candidate.created_at === current.created_at && candidate.id < current.id)) profiles.set(room.bot_pubkey, candidate);
  }
  let imported = 0;
  for (const room of rooms) {
    const repairPrimary = repairsOwnedPrimary(room.publishRelays, env);
    const vettedOnly = requiresHiveApproval(room.publishRelays, env);
    const roomMembers = members.filter(m => {
      const writer = eligible.get(m.pubkey);
      return m.bot || (writer?.account_id === m.accountId && (!vettedOnly || writer.vetted));
    });
    if (!room.relays.length || !room.publishRelays.length) continue;
    if (room.status !== "active" && !(repairPrimary && room.status === "closed" &&
        Date.parse(room.closed_at || room.created_at) >= Date.now() - 7 * 86400000)) continue;
    imported += await syncSingleHiveChannel({ channel: room, members:roomMembers, publish: deps.publish || (vettedOnly ? publishAndRecord : publishWithoutReceipts), fetchEvents, repairPrimary, env,
      owned: vettedOnly, profile: vettedOnly ? profiles.get(room.bot_pubkey) : room.metadata_event });
  }
  let bot = { processed: false };
  if (channel.relays.length && channel.publishRelays.length && (inferenceConfigured(env) || deps.decide)) {
    if (waitForBot) bot = await runHiveGroupBotOnce({ channel, members, env, deps });
    else if (!botRunning) {
      botRunning = runHiveGroupBotOnce({ channel, members, env, deps })
        .catch(() => console.error("hive_group_bot_failed", { code: "participation_failed" }))
        .finally(() => { botRunning = null; });
    }
  }
  return { ok: true, imported, bot };
}

export function startHiveGroupWorker() {
  hiveRelayLists();
  ownedWriteTransport();
  if (timer || !databaseEnabled() || process.env.TASKNODE_HIVE_GROUP_ENABLED !== "true" || !process.env.TASKNODE_HIVE_NOSTR_SECRET_KEY) return { skipped:true };
  const tick = async () => {
    if (running) return;
    running = true;
    try { await runHiveGroupWorkerOnce({waitForBot:false}); }
    catch (error) { console.error("hive_group_worker_failed", {code:error.status || "worker_error"}); }
    finally { running = false; }
  };
  timer = setInterval(tick,5000); timer.unref?.(); void tick();
  return { started:true,intervalMs:5000 };
}
