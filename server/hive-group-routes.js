import { query } from "./db/pool.js";
import { requiresHiveApproval } from "./hive-relay-config.js";
import { getNostrMessagingBootstrap } from "./repositories/nostr-messages.js";
import {
  getHiveGroupChannel,
  listHiveGroupChannels,
  hiveGroupMembers,
  listHiveGroupMessages,
  publicHiveGroupChannel,
  publicHiveGroupMessage,
  recordHiveGroupEvent,
  hiveGroupUnread,
  markHiveGroupRead,
} from "./repositories/hive-group.js";
import { HIVE_GROUP_ID, normalizeHiveChannelId, validateHiveGroupEvent } from "../shared/hive-group.js";
import { deliverHiveGroupMessage } from "./hive-group-worker.js";
import { containsGovernanceMention, maybeStartGovernanceRunFromHiveMention } from "./hive-governance-mention-trigger.js";

export async function handleHiveGroupRoute({ req, res, url, session, json, readJson }) {
  if (!url.pathname.startsWith("/api/hive/group")) return false;
  try {
    const accountId = session?.accountId || "";
    if (url.pathname === "/api/hive/group/channels" && req.method === "GET") {
      const includeArchived = url.searchParams.get("includeArchived") === "true";
      const channels = await listHiveGroupChannels({ includeArchived });
      json(res, 200, { ok: true, channels: channels.map(publicHiveGroupChannel) });
      return true;
    }

    const requestedChannelId = normalizeHiveChannelId(url.searchParams.get("channelId") || HIVE_GROUP_ID);
    const channel = await getHiveGroupChannel(requestedChannelId);
    if (url.pathname === "/api/hive/group/status" && req.method === "GET") {
      const [messaging, unreadCount] = await Promise.all([
        accountId ? getNostrMessagingBootstrap({ accountId }) : null,
        hiveGroupUnread(accountId, requestedChannelId),
      ]);
      json(res, 200, { ok: true, channelId: requestedChannelId, ready: Boolean(channel?.published_at && channel.relays.length && channel.publishRelays.length), messaging, unreadCount });
      return true;
    }
    if (url.pathname === "/api/hive/group" && req.method === "GET") {
      const [members, rows, messaging, unreadCount] = await Promise.all([
        hiveGroupMembers(),
        listHiveGroupMessages({ channelId: requestedChannelId, accountId }),
        accountId ? getNostrMessagingBootstrap({ accountId }) : null,
        hiveGroupUnread(accountId, requestedChannelId),
      ]);
      json(res, 200, {
        ok: true,
        channel: publicHiveGroupChannel(channel),
        members,
        messages: rows.map((row) => publicHiveGroupMessage(row, members)),
        messaging,
        unreadCount,
      });
      return true;
    }
    if (!accountId) {
      json(res, 401, { ok: false, error: "hive_group_login_required", message: "Sign in to join Hive." });
      return true;
    }
    if (url.pathname === "/api/hive/group/read" && req.method === "POST") {
      const payload = await readJson(req, 4096);
      const readChannelId = normalizeHiveChannelId(payload.channelId || requestedChannelId);
      await markHiveGroupRead(accountId, payload.sequence, readChannelId);
      json(res, 200, { ok: true });
      return true;
    }
    if (url.pathname !== "/api/hive/group/messages" || req.method !== "POST") {
      json(res, 405, { ok: false, error: "method_not_allowed" });
      return true;
    }
    const payload = await readJson(req, 64 * 1024);
    const targetChannelId = normalizeHiveChannelId(payload.channelId || requestedChannelId);
    const targetChannel = targetChannelId === requestedChannelId ? channel : await getHiveGroupChannel(targetChannelId);
    if (!targetChannel?.published_at || !targetChannel.relays.length || !targetChannel.publishRelays.length) {
      json(res, 503, { ok: false, error: "hive_group_starting", message: "Hive chat is connecting. Please try again shortly." });
      return true;
    }
    if (targetChannel.channel_kind === "governance" && targetChannel.status !== "active") {
      json(res, 409, { ok: false, error: "governance_channel_not_live", message: "This governance session room is not currently live." });
      return true;
    }
    const members = await hiveGroupMembers();
    const member = members.find((entry) => entry.accountId === accountId && !entry.bot);
    if (!member) {
      json(res, 409, { ok: false, error: "hive_group_messages_setup_required", message: "Activate your messaging identity in Messages to join Hive." });
      return true;
    }
    const needsApproval = requiresHiveApproval(targetChannel.publishRelays);
    const eligible = await query(`SELECT 1 FROM hive_relay_writers WHERE account_id=$1 AND pubkey=$2 AND ($3=false OR vetted)`,
      [accountId, member.pubkey, needsApproval]);
    if (!eligible.rowCount) {
      json(res, 403, { ok:false, error:"hive_writer_ineligible", message:needsApproval
        ? "Contact Hive support from your account with your handle and public Nostr key to check writer approval."
        : "This signing identity is ineligible. Check your linked wallet or contact Hive support." });
      return true;
    }
    validateHiveGroupEvent(payload.event, { rootId: targetChannel.root_event.id, authorPubkey: member.pubkey });
    const stored = await recordHiveGroupEvent({ event: payload.event, channel: targetChannel, member, reserveForDelivery: true });
    const row = stored.deliveryReserved ? await deliverHiveGroupMessage(stored, targetChannel) : stored;
    if (row.delivery_state === "failed") {
      json(res, 409, {ok:false, error:"hive_delivery_failed", message:"Delivery stopped. Contact the Hive operator about this post."});
      return true;
    }
    json(res, row.delivery_state === "delivered" ? 200 : 202, { ok: true, message: publicHiveGroupMessage(row, members) });
    if (containsGovernanceMention(payload.event?.content)) {
      void maybeStartGovernanceRunFromHiveMention({
        session,
        channelId: targetChannelId,
        eventId: row.id,
        content: payload.event.content,
      }).catch((err) => {
        console.warn("governance_mention_trigger_failed", { eventId: row.id, error: err?.message });
      });
    }
  } catch (error) {
    json(res, Number(error.status) || 500, {
      ok: false,
      error: error.status ? error.message : "hive_group_unavailable",
      message: error.status ? "The signed message could not be accepted. Your draft is still available." : "Hive chat is temporarily unavailable. Please try again.",
    });
  }
  return true;
}
