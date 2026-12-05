// Posts signed governance run notices and verified 8/8 DeepInfer answers directly
// into Hive Chat (Nostr kind-1 thread) using the existing Hive group channel pipeline.

import { createHiveGroupEvent, HIVE_GROUP_ID, HIVE_MESSAGE_MAX, normalizeHiveChannelId } from "../shared/hive-group.js";
import { databaseEnabled } from "./db/pool.js";
import { deliverHiveGroupMessage } from "./hive-group-worker.js";
import {
  ensureHiveGroupChannel,
  getHiveGroupChannel,
  hiveBotPrivateKey,
  hiveGroupMembers,
  recordHiveGroupEvent,
} from "./repositories/hive-group.js";

const IPFS_GATEWAY = "https://ipfs-testnet.postfiat.org/ipfs/";
const CHUNK_LIMIT = HIVE_MESSAGE_MAX - 500;

function splitMessageChunks(text, limit = CHUNK_LIMIT) {
  const clean = String(text || "").trim();
  if (!clean) return [];
  if (clean.length <= limit) return [clean];
  const parts = [];
  let rest = clean;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n\n", limit);
    if (cut < Math.floor(limit * 0.5)) cut = rest.lastIndexOf("\n", limit);
    if (cut < Math.floor(limit * 0.5)) cut = limit;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

export async function postGovernanceMessageToHiveChat({
  channelId = HIVE_GROUP_ID,
  content = "",
  replyTo = "",
  env = process.env,
} = {}) {
  if (!databaseEnabled()) return { posted: false, reason: "database_disabled" };
  const targetId = normalizeHiveChannelId(channelId || HIVE_GROUP_ID);
  const channel =
    (await getHiveGroupChannel(targetId, env)) ||
    (targetId === HIVE_GROUP_ID ? await ensureHiveGroupChannel(env) : null);
  if (!channel?.root_event?.id || !channel.relays.length || !channel.publishRelays.length) return { posted: false, reason: "channel_not_ready" };

  let privateKey;
  try {
    privateKey = hiveBotPrivateKey(env);
  } catch {
    return { posted: false, reason: "bot_key_unavailable" };
  }

  const members = await hiveGroupMembers();
  const botMember = members.find((m) => m.pubkey === channel.bot_pubkey) || {
    pubkey: channel.bot_pubkey,
    handle: "hive-board",
    displayName: "Governance · DeepInfer",
    bot: true,
  };

  const chunks = splitMessageChunks(content);
  const postedIds = [];
  let currentReplyTo = String(replyTo || "").trim();

  for (let i = 0; i < chunks.length; i += 1) {
    const prefix = chunks.length > 1 ? `[Part ${i + 1}/${chunks.length}]\n` : "";
    const text = `${prefix}${chunks[i]}`.slice(0, HIVE_MESSAGE_MAX);
    const event = createHiveGroupEvent({
      privateKey,
      rootId: channel.root_event.id,
      relay: channel.relays?.[0] || "",
      content: text,
      replyTo: currentReplyTo,
      mentions: [],
      signingContext: { source: "server_bot", userInitiated: false },
    });
    const stored = await recordHiveGroupEvent({
      event,
      channel,
      member: botMember,
      actor: "board",
      reserveForDelivery: true,
    });
    await deliverHiveGroupMessage(stored, channel, { env }).catch(() => null);
    postedIds.push(event.id);
    currentReplyTo = event.id;
  }

  return { posted: true, channelId: channel.id, eventIds: postedIds };
}

export function formatVerifiedGovernanceChatPost({ run, check, entrySha256 = "", bundleCid = "" }) {
  const machines = Array.isArray(check?.distinct_machine_ids) ? check.distinct_machine_ids.join(" & ") : "2 hosts";
  const header = [
    `🏛️ @governance VERIFIED · ${run.title || run.run_id}`,
    `Model: ${run.model_id} (${String(run.model_revision || "").slice(0, 10)}) · 8/8 GPU ranks byte-identical across 2× 4× B200 (machines #${machines})`,
    `Output tokens: ${check?.output_tokens || "—"} · raw_sha256: ${String(check?.raw_output_sha256 || "").slice(0, 16)}… · token_sha256: ${String(check?.output_token_ids_sha256 || "").slice(0, 16)}…`,
    ...(bundleCid ? [`Evidence bundle (IPFS): ${IPFS_GATEWAY}${bundleCid}`] : []),
    ...(entrySha256 ? [`Chain head: ${entrySha256.slice(0, 16)}… · View full receipts in #hive-governance`] : []),
    "",
    String(check?.answer_text || run.answer_text || "").trim(),
  ].join("\n");
  return header;
}
