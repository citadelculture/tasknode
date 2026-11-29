// Triggers a real Dual-4xB200 DeepInfer governance run directly when goodalexander
// tags @governance in Hive Chat — zero extra toolbars or confirmation forms required.

import { randomUUID } from "node:crypto";
import { canonicalJson } from "../shared/canonical-json.js";
import { DEEPINFER_GOVERNANCE_PROFILE } from "../shared/governance-entry001.js";
import { HIVE_GROUP_ID } from "../shared/hive-group.js";
import { postGovernanceMessageToHiveChat } from "./hive-governance-chat-post.js";
import {
  collectGovernanceProtocolSnapshot,
  createGovernanceIpfsPinner,
  isGovernanceIpfsConfigured,
} from "./hive-governance-runtime.js";
import {
  generateHostToken,
  isVastGovernanceConfigured,
  publicGovernanceRun,
  quoteDualB200Pair,
  sha256Hex,
} from "./hive-governance-vast.js";
import {
  LIVE_RUN_STATES,
  queueGovernanceTurn,
} from "./hive-governance-turns.js";
import {
  reconcileGovernanceVastRun,
  stashLaunchHostTokens,
} from "./hive-governance-vast-worker.js";
import { hiveGovernanceFounderAccess } from "./hive-operator-access.js";
import { getDefaultGovernanceRunsStore } from "./repositories/hive-governance-runs.js";
import { listHiveGroupMessages } from "./repositories/hive-group.js";

const STOP_COMMANDS = new Set([
  "stop",
  "shutdown",
  "shut down",
  "stop gpus",
  "stop the gpus",
  "stop servers",
  "stop the servers",
]);

function isWordChar(ch) {
  return (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "_";
}

export function containsGovernanceMention(content = "") {
  const lower = String(content || "").toLowerCase();
  const needle = "@governance";
  let idx = lower.indexOf(needle);
  while (idx !== -1) {
    const beforeOk = idx === 0 || !isWordChar(lower[idx - 1]);
    const afterIdx = idx + needle.length;
    const afterOk = afterIdx >= lower.length || !isWordChar(lower[afterIdx]);
    if (beforeOk && afterOk) return true;
    idx = lower.indexOf(needle, afterIdx);
  }
  return false;
}

function stripGovernanceMention(content = "") {
  const raw = String(content || "");
  const lower = raw.toLowerCase();
  const needle = "@governance";
  let out = "";
  let cursor = 0;
  let idx = lower.indexOf(needle, cursor);
  while (idx !== -1) {
    const beforeOk = idx === 0 || !isWordChar(lower[idx - 1]);
    const afterIdx = idx + needle.length;
    const afterOk = afterIdx >= lower.length || !isWordChar(lower[afterIdx]);
    if (beforeOk && afterOk) {
      out += raw.slice(cursor, idx);
      let skip = afterIdx;
      while (skip < raw.length && ":, \t-".includes(raw[skip])) skip += 1;
      cursor = skip;
    } else {
      out += raw.slice(cursor, afterIdx);
      cursor = afterIdx;
    }
    idx = lower.indexOf(needle, cursor);
  }
  out += raw.slice(cursor);
  return out.trim();
}

function deriveMentionTitle(questionText = "") {
  const firstLine = String(questionText || "")
    .split("\n")
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find(Boolean);
  if (!firstLine) return "Hive Governance Question";
  return firstLine.length > 90 ? `${firstLine.slice(0, 87)}…` : firstLine;
}

export function buildGovernanceQuestionPrompt({ title, questionText, snapshot }) {
  const lines = [];
  if (title) lines.push(`# ${title}`, "");
  lines.push(String(questionText || "").trim());
  if (snapshot && Number(snapshot.finalizedBlockHeight ?? snapshot.finalized_block_height ?? 0) > 0) {
    const height = Number(snapshot.finalizedBlockHeight ?? snapshot.finalized_block_height ?? 0);
    const validators = Number(snapshot.activeValidatorCount ?? snapshot.active_validator_count ?? 0);
    const navSummary = snapshot.navcoinSupplySummary || snapshot.navcoin_supply_summary || "—";
    const chainId = snapshot.chainId || snapshot.chain_id || "postfiat-wan-devnet-2";
    const tn = snapshot.telemetry?.tasknode_metrics || null;
    lines.push(
      "",
      "## Frozen Live Post Fiat Protocol Snapshot",
      `- Chain: ${chainId}`,
      `- Finalized block height: ${height}`,
      `- Active validators: ${validators}`,
      `- NAVCoin profiles: ${navSummary}`,
      ...(tn ? [`- Task Node: ${tn.hive_members ?? "—"} Hive members, ${tn.active_network_projects ?? "—"} active projects`] : [])
    );
  }
  return lines.join("\n").slice(0, 19_500);
}

export async function maybeStartGovernanceRunFromHiveMention({
  session,
  channelId = HIVE_GROUP_ID,
  eventId = "",
  content = "",
  runsStore = null,
  checkFounderAccess = hiveGovernanceFounderAccess,
  collectSnapshot = null,
  pinJson = null,
  postToHiveChat = null,
  fetchImpl = fetch,
  triggerReconcile = null,
  listMessages = listHiveGroupMessages,
  env = process.env,
} = {}) {
  if (!containsGovernanceMention(content)) return { triggered: false, reason: "no_mention" };
  const access = await checkFounderAccess(session, { env }).catch(() => ({ ok: false }));
  if (!access?.ok) return { triggered: false, reason: "not_founder" };
  if (env.TASKNODE_HIVE_GOVERNANCE_MUTATIONS_ENABLED !== "true") {
    return { triggered: false, reason: "mutations_disabled" };
  }

  const chatPost = postToHiveChat || postGovernanceMessageToHiveChat;
  const targetChannelId = String(channelId || HIVE_GROUP_ID).trim() || HIVE_GROUP_ID;
  const replyToEventId = String(eventId || "").trim().slice(0, 128);
  const questionText = stripGovernanceMention(content).slice(0, 18_000);
  if (!questionText) return { triggered: false, reason: "empty_question" };

  const store = runsStore || getDefaultGovernanceRunsStore();
  if (!isVastGovernanceConfigured(env)) {
    await chatPost({
      channelId: targetChannelId,
      replyTo: replyToEventId,
      content: "🏛️ @governance cannot start a GPU run right now: VAST_API_KEY is not configured on the server.",
      env,
    }).catch(() => null);
    return { triggered: false, reason: "vast_unconfigured" };
  }

  const pinner =
    pinJson ||
    (isGovernanceIpfsConfigured(env)
      ? createGovernanceIpfsPinner({ env, fetchImpl })
      : null);
  const reconcile =
    triggerReconcile ||
    ((run, opts) => {
      void reconcileGovernanceVastRun(run, {
        store,
        env,
        fetchImpl,
        ...opts,
      }).catch((err) => {
        console.warn("governance_vast_bg_reconcile_failed", {
          runId: run?.run_id,
          error: err?.message,
        });
      });
    });
  const say = (text) =>
    chatPost({
      channelId: targetChannelId,
      replyTo: replyToEventId,
      content: `🏛️ @governance\n\n${text}`,
      env,
    }).catch(() => null);

  const activeRuns = await store.listRunsNeedingReconciliation();
  const existingActive = activeRuns.find((r) => r.state !== "released");
  const wantsStop = STOP_COMMANDS.has(
    questionText.toLowerCase().split(".").join("").trim(),
  );

  if (wantsStop) {
    if (!existingActive) {
      await say("No GPU servers are running.");
      return { triggered: false, reason: "nothing_to_stop" };
    }
    const result = await store.requestStopRun(existingActive.run_id, {
      reason: "founder_chat_stop",
      actor: "goodalexander",
    });
    if (result?.run) reconcile(result.run, {});
    await say(
      "Shutting down the GPU servers now. I will confirm here when billing has stopped.",
    );
    return {
      triggered: true,
      stopped: true,
      run: publicGovernanceRun(result?.run || existingActive),
    };
  }

  if (existingActive) {
    const live =
      LIVE_RUN_STATES.has(existingActive.state) &&
      !existingActive.stop_requested_at;
    if (!live) {
      await say(
        "The GPU servers are shutting down. Send your message again in a minute to start a new session.",
      );
      return {
        triggered: false,
        reason: "active_run_stopping",
        activeRunId: existingActive.run_id,
      };
    }
    // The servers are already rented: this message becomes the next turn of the live session.
    const snapshot = await (
      collectSnapshot || (() => collectGovernanceProtocolSnapshot({ env }))
    )().catch(() => ({}));
    const queued = await queueGovernanceTurn({
      store,
      run: existingActive,
      eventId: replyToEventId,
      questionText,
      snapshot,
      pinner,
      listMessages,
      channelId: targetChannelId,
    });
    if (
      queued.created &&
      existingActive.state !== "ready" &&
      existingActive.state !== "running"
    ) {
      await say(
        "Got it. The GPU servers are still starting up. I will answer here as soon as they are ready.",
      );
    }
    return {
      triggered: true,
      created: false,
      queued: queued.created,
      turn_id: queued.turn?.turn_id,
      run: publicGovernanceRun(existingActive),
    };
  }

  const spendCeilingUsd = DEEPINFER_GOVERNANCE_PROFILE.default_spend_ceiling_usd;
  const rolling30d = await store.getRolling30DayReservedUsd();
  if (rolling30d + spendCeilingUsd > DEEPINFER_GOVERNANCE_PROFILE.rolling_30d_cap_usd) {
    await chatPost({
      channelId: targetChannelId,
      replyTo: replyToEventId,
      content: `🏛️ @governance cannot start GPU run: rolling 30-day cap ($${DEEPINFER_GOVERNANCE_PROFILE.rolling_30d_cap_usd}) would be exceeded (used: $${rolling30d.toFixed(2)}).`,
      env,
    }).catch(() => null);
    return { triggered: false, reason: "budget_exceeded" };
  }

  let quote;
  try {
    quote = await quoteDualB200Pair({
      env,
      fetchImpl,
      spendCeilingUsd,
      maxHostDphUsd: DEEPINFER_GOVERNANCE_PROFILE.max_host_dph_usd,
    });
  } catch (err) {
    await chatPost({
      channelId: targetChannelId,
      replyTo: replyToEventId,
      content: `🏛️ @governance could not acquire a 2× 4× B200 Vast quote: ${err?.message || "Vast error"}`,
      env,
    }).catch(() => null);
    return { triggered: false, reason: "quote_failed", error: err?.message };
  }

  const title = deriveMentionTitle(questionText);
  const snapshotCollector =
    collectSnapshot || (() => collectGovernanceProtocolSnapshot({ env }));
  const snapshot = await snapshotCollector().catch(() => ({}));
  const questionPrompt = buildGovernanceQuestionPrompt({ title, questionText, snapshot });
  const prevHead = await store.getLatestVerifiedHead();
  const runId = `govrun-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${randomUUID().slice(0, 8)}`;
  const idempotencyKey = replyToEventId ? `nostr-${replyToEventId}` : `mention-${runId}`;
  const packet = {
    schema: "postfiat.governance-run-packet.v1",
    run_id: runId,
    title,
    question_text: questionText,
    question_prompt: questionPrompt,
    profile: DEEPINFER_GOVERNANCE_PROFILE,
    prev_entry_sha256: prevHead,
    reply_to_event_id: replyToEventId,
    snapshot,
    frozen_at_utc: new Date().toISOString(),
  };
  const packetSha256 = sha256Hex(canonicalJson(packet));

  let packetCid = "";
  let snapshotCid = "";
  if (pinner) {
    const pinnedPacket = await pinner(packet, { name: `${runId}-packet.json` }).catch(() => null);
    packetCid = pinnedPacket?.cid || "";
    if (snapshot && Object.keys(snapshot).length > 0) {
      const pinnedSnap = await pinner(snapshot, { name: `${runId}-snapshot.json` }).catch(() => null);
      snapshotCid = pinnedSnap?.cid || "";
    }
  }

  const primaryToken = generateHostToken();
  const replayToken = generateHostToken();
  const combinedHourlyUsd = Number(quote.combined_hourly_usd || 0);
  const leaseHours = Math.min(
    DEEPINFER_GOVERNANCE_PROFILE.max_lease_hours,
    Math.max(0.5, (spendCeilingUsd - 10) / Math.max(1, combinedHourlyUsd))
  );
  const deadlineIso = new Date(Date.now() + leaseHours * 3_600_000).toISOString();

  const hostsInit = {
    primary: {
      label: `postfiat-gov-${runId}-primary`,
      offer_id: Number(quote.hosts.primary.offer_id),
      machine_id: Number(quote.hosts.primary.machine_id),
      gpu_name: quote.hosts.primary.gpu_name || "B200",
      num_gpus: Number(quote.hosts.primary.num_gpus || 4),
      effective_dph_usd: Number(quote.hosts.primary.effective_dph_usd || 0),
      stage: "requested",
      leased: false,
      active: false,
      released: false,
      ranks_received: 0,
    },
    replay: {
      label: `postfiat-gov-${runId}-replay`,
      offer_id: Number(quote.hosts.replay.offer_id),
      machine_id: Number(quote.hosts.replay.machine_id),
      gpu_name: quote.hosts.replay.gpu_name || "B200",
      num_gpus: Number(quote.hosts.replay.num_gpus || 4),
      effective_dph_usd: Number(quote.hosts.replay.effective_dph_usd || 0),
      stage: "requested",
      leased: false,
      active: false,
      released: false,
      ranks_received: 0,
    },
  };

  const { created, run } = await store.createOrGetRun(
    {
      run_id: runId,
      session_id: null,
      channel_id: targetChannelId,
      operator_account_id: session.accountId,
      idempotency_key: idempotencyKey,
      title,
      question_text: questionText,
      state: "requested",
      outcome: "pending",
      model_id: DEEPINFER_GOVERNANCE_PROFILE.model_id,
      model_revision: DEEPINFER_GOVERNANCE_PROFILE.model_revision,
      prebuilt_id: DEEPINFER_GOVERNANCE_PROFILE.prebuilt_id,
      prebuilt_revision: DEEPINFER_GOVERNANCE_PROFILE.prebuilt_revision,
      image_digest: DEEPINFER_GOVERNANCE_PROFILE.image_digest,
      native_profile_sha256: DEEPINFER_GOVERNANCE_PROFILE.native_profile_sha256,
      packet_json: packet,
      packet_sha256: packetSha256,
      packet_cid: packetCid,
      snapshot_json: snapshot,
      snapshot_cid: snapshotCid,
      quote_json: quote,
      quoted_hourly_usd: combinedHourlyUsd,
      spend_ceiling_usd: spendCeilingUsd,
      quote_expires_at: quote.quote_expires_at_utc,
      deadline_at: deadlineIso,
      hosts_json: hostsInit,
      host_tokens_sha256: {
        primary: sha256Hex(primaryToken),
        replay: sha256Hex(replayToken),
      },
      prev_entry_sha256: prevHead,
      public_reason: "Requested · acquiring 2 independent 4x B200 Vast hosts",
    },
    {
      state: "requested",
      summary: `Requested via @governance in Hive Chat ($${combinedHourlyUsd.toFixed(2)}/hr, $${spendCeilingUsd} cap, machines ${hostsInit.primary.machine_id} & ${hostsInit.replay.machine_id})`,
      payload: {
        combined_hourly_usd: combinedHourlyUsd,
        spend_ceiling_usd: spendCeilingUsd,
        packet_sha256: packetSha256,
        reply_to_event_id: replyToEventId,
      },
    }
  );

  if (created) {
    const launchTokens = { primary: primaryToken, replay: replayToken };
    stashLaunchHostTokens(run.run_id, launchTokens);
    await queueGovernanceTurn({
      store,
      run,
      eventId: replyToEventId,
      questionText,
      snapshot,
      pinner,
      listMessages,
      channelId: targetChannelId,
    });
    reconcile(run, { launchTokens });
    await say(
      [
        "Starting two GPU servers. This takes about 15 minutes, once.",
        `After that they stay up and answer each follow-up here. They cost $${combinedHourlyUsd.toFixed(2)} an hour.`,
        'They shut down when you send "@governance stop", or after an hour with no question.',
      ].join("\n"),
    );
  }
  return { triggered: true, created, run: publicGovernanceRun(run) };
}
