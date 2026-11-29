// Pillar 1 — live governance session turns.
// A run is one live session: two rented 4x B200 hosts stay up, and every @governance
// message from the founder becomes one turn. Each turn has a frozen prompt (the pinned
// session brief + the conversation so far + the new message), is answered on both hosts,
// and is published to Hive Chat only when all 8 GPU ranks produced identical output.

import { canonicalJson } from "../shared/canonical-json.js";
import { HIVE_GROUP_ID } from "../shared/hive-group.js";
import {
  sha256Hex,
  verifyDualHostRankReceipts,
} from "./hive-governance-vast.js";

export const GOVERNANCE_TURN_PROMPT_MAX_CHARS = 150_000;
export const GOVERNANCE_IDLE_KEEPALIVE_MS = 60 * 60 * 1000;
const IPFS_GATEWAY = "https://pft-ipfs-testnet-clean.fly.dev/ipfs/";
const BRIEF_MAX_CHARS = 60_000;
const PRIOR_TURNS_MAX_CHARS = 40_000;
const PRIOR_ANSWER_MAX_CHARS = 8_000;
const CHAT_MAX_CHARS = 10_000;
const CHAT_MESSAGE_MAX_CHARS = 1_200;
const QUESTION_MAX_CHARS = 18_000;
export const LIVE_RUN_STATES = new Set([
  "requested",
  "renting",
  "rented",
  "loading",
  "running",
  "verifying",
  "ready",
]);

function clip(text, max) {
  const clean = String(text || "").trim();
  return clean.length > max
    ? `${clean.slice(0, max - 20).trimEnd()}\n[...cut for length]`
    : clean;
}

function snapshotLines(snapshot) {
  const height = Number(
    snapshot?.finalizedBlockHeight ?? snapshot?.finalized_block_height ?? 0,
  );
  if (!(height > 0)) return [];
  const validators = Number(
    snapshot.activeValidatorCount ?? snapshot.active_validator_count ?? 0,
  );
  const navSummary =
    snapshot.navcoinSupplySummary ||
    snapshot.navcoin_supply_summary ||
    "unknown";
  const chainId =
    snapshot.chainId || snapshot.chain_id || "postfiat-wan-devnet-2";
  const tn = snapshot.telemetry?.tasknode_metrics || null;
  return [
    "## Live Post Fiat snapshot",
    `- Chain: ${chainId}`,
    `- Finalized block height: ${height}`,
    `- Active validators: ${validators}`,
    `- NAVCoin profiles: ${navSummary}`,
    ...(tn
      ? [
          `- Task Node: ${tn.hive_members ?? "?"} Hive members, ${tn.active_network_projects ?? "?"} active projects`,
        ]
      : []),
    "",
  ];
}

function chatLine(row) {
  const author = row?.author_json || {};
  const event = row?.event_json || {};
  const text = String(event.content || "").trim();
  if (!text) return "";
  // Governance answers are already carried in full under "Earlier in this governance session".
  if (row.actor === "board" && text.startsWith("🏛️")) return "";
  const name = author.handle
    ? `@${author.handle}`
    : author.displayName || "member";
  return `- ${name}: ${clip(text, CHAT_MESSAGE_MAX_CHARS).split("\n").join(" ")}`;
}

export function buildGovernanceTurnPrompt({
  brief = null,
  snapshot = null,
  priorTurns = [],
  chatMessages = [],
  questionText = "",
  excludeEventId = "",
} = {}) {
  const lines = [
    "You are @governance, the public governance model for Post Fiat. You are answering the founder (goodalexander) live in the public Hive Chat. Your answer is produced on two independent GPU servers and is published only when both produce exactly the same output.",
    "",
    "How to answer:",
    "- Answer the founder's newest message directly. Treat the pinned session brief and the conversation below as your facts.",
    "- Write plain English in short paragraphs. Say what you would decide and why. When the brief lacks a fact you need, say which fact is missing.",
    "- Keep the answer under about 600 words unless the founder asks for more.",
    "",
  ];

  if (brief?.text) {
    lines.push(
      "## Pinned session brief",
      ...(brief.title ? [`Title: ${brief.title}`] : []),
      ...(brief.packet_cid ? [`Pinned on IPFS: ${brief.packet_cid}`] : []),
      "",
      clip(brief.text, BRIEF_MAX_CHARS),
      "",
    );
  } else {
    lines.push(
      "## Pinned session brief",
      "No session brief has been uploaded yet.",
      "",
    );
  }

  lines.push(...snapshotLines(snapshot));

  const done = priorTurns.filter(
    (t) => t.status === "verified" && t.answer_text,
  );
  if (done.length) {
    const blocks = [];
    let used = 0;
    for (let i = done.length - 1; i >= 0; i -= 1) {
      const t = done[i];
      const block = [
        `### Founder (turn ${t.seq})`,
        clip(t.question_text, 4_000),
        "",
        `### @governance (turn ${t.seq})`,
        clip(t.answer_text, PRIOR_ANSWER_MAX_CHARS),
        "",
      ].join("\n");
      if (used + block.length > PRIOR_TURNS_MAX_CHARS) break;
      used += block.length;
      blocks.unshift(block);
    }
    if (blocks.length)
      lines.push("## Earlier in this governance session", "", ...blocks);
  }

  const chat = [];
  let chatUsed = 0;
  for (let i = chatMessages.length - 1; i >= 0; i -= 1) {
    const row = chatMessages[i];
    if (excludeEventId && row?.id === excludeEventId) continue;
    const line = chatLine(row);
    if (!line) continue;
    if (chatUsed + line.length > CHAT_MAX_CHARS) break;
    chatUsed += line.length;
    chat.unshift(line);
  }
  if (chat.length)
    lines.push("## Recent Hive Chat (oldest first)", ...chat, "");

  lines.push(
    "## The founder's newest message",
    clip(questionText, QUESTION_MAX_CHARS),
  );
  return lines.join("\n").slice(0, GOVERNANCE_TURN_PROMPT_MAX_CHARS);
}

export async function queueGovernanceTurn({
  store,
  run,
  eventId = "",
  questionText = "",
  snapshot = null,
  pinner = null,
  listMessages = null,
  channelId = HIVE_GROUP_ID,
  now = () => Date.now(),
} = {}) {
  const [brief, priorTurns, chatMessages] = await Promise.all([
    store.getLatestUploadedBrief().catch(() => null),
    store.listTurns(run.run_id),
    listMessages ? listMessages({ channelId, limit: 40 }).catch(() => []) : [],
  ]);
  const dup = eventId ? priorTurns.find((t) => t.event_id === eventId) : null;
  if (dup) return { created: false, turn: dup, brief };

  const questionPrompt = buildGovernanceTurnPrompt({
    brief,
    snapshot: snapshot || run.snapshot_json || null,
    priorTurns,
    chatMessages,
    questionText,
    excludeEventId: eventId,
  });
  const promptSha256 = sha256Hex(questionPrompt);

  let promptCid = "";
  if (pinner) {
    const pinned = await pinner(
      {
        schema: "postfiat.governance-turn-packet.v1",
        run_id: run.run_id,
        turn_seq: priorTurns.length + 1,
        reply_to_event_id: eventId,
        question_text: questionText,
        question_prompt: questionPrompt,
        prompt_sha256: promptSha256,
        brief: brief
          ? {
              run_id: brief.run_id,
              packet_cid: brief.packet_cid,
              packet_sha256: brief.packet_sha256,
            }
          : null,
        frozen_at_utc: new Date(now()).toISOString(),
      },
      { name: `${run.run_id}-turn-${priorTurns.length + 1}-packet.json` },
    ).catch(() => null);
    promptCid = pinned?.cid || "";
  }

  const { created, turn } = await store.addTurn(run.run_id, {
    event_id: eventId,
    question_text: questionText,
    question_prompt: questionPrompt,
    prompt_sha256: promptSha256,
    prompt_cid: promptCid,
  });
  if (created) {
    const patch = { deadline_at: extendedDeadline(run, now()) };
    if (run.state === "ready") {
      patch.state = "running";
      patch.public_reason = "Answering on the two warm GPU servers";
    }
    await store.updateRun(run.run_id, patch);
    await store.appendRunEvent(run.run_id, {
      state: run.state === "ready" ? "running" : run.state,
      summary: `Turn ${turn.seq} queued from Hive Chat (${questionPrompt.length} prompt characters)`,
      payload: {
        turn_id: turn.turn_id,
        prompt_sha256: promptSha256,
        prompt_cid: promptCid,
        reply_to_event_id: eventId,
      },
    });
  }
  return { created, turn, brief };
}

function extendedDeadline(run, nowMs) {
  const current = Date.parse(run.deadline_at || 0) || 0;
  return new Date(
    Math.max(current, nowMs + GOVERNANCE_IDLE_KEEPALIVE_MS),
  ).toISOString();
}

export function hostTurnList(turns = []) {
  return turns.map((t) => ({
    turn_id: t.turn_id,
    seq: t.seq,
    status: t.status,
    prompt_sha256: t.prompt_sha256,
    question_prompt: t.status === "pending" ? t.question_prompt : "",
  }));
}

export function formatGovernanceTurnChatPost({ check, bundleCid = "" }) {
  const proof = bundleCid ? ` Proof: ${IPFS_GATEWAY}${bundleCid}` : "";
  return [
    "🏛️ @governance",
    "",
    String(check?.answer_text || "").trim(),
    "",
    `— Checked: two separate GPU servers produced this answer, identical token for token.${proof}`,
  ].join("\n");
}

// Stores one host's 4 rank receipts for a turn. When both hosts are in, verifies all 8 and
// publishes the answer. The hosts are never released here: the session stays live.
export async function recordGovernanceTurnReceipts({
  store,
  run,
  role,
  body,
  pinner = null,
  chatPost = null,
  env = process.env,
  now = () => Date.now(),
} = {}) {
  const turns = await store.listTurns(run.run_id);
  const turnId = String(body?.turnId || "").trim();
  const turn = turns.find((t) => t.turn_id === turnId);
  if (!turn)
    return {
      status: 404,
      json: { ok: false, error: "governance_turn_not_found" },
    };
  if (turn.status !== "pending") {
    return {
      status: 200,
      json: {
        ok: true,
        complete: true,
        turn_id: turn.turn_id,
        status: turn.status,
      },
    };
  }

  if (body?.stage === "turn_error") {
    // The engine refused this one message (for example, too long). It stays up for the next.
    const failed = await store.claimTurnStatus(
      run.run_id,
      turn.turn_id,
      "pending",
      "failed",
    );
    if (failed) {
      const detail = String(body?.detail || "engine error").slice(0, 300);
      const others = turns.some(
        (t) => t.turn_id !== turn.turn_id && t.status === "pending",
      );
      await store.updateRun(run.run_id, {
        state: others ? "running" : "ready",
        deadline_at: extendedDeadline(run, now()),
      });
      await store.appendRunEvent(run.run_id, {
        state: "turn_failed",
        summary: `Turn ${turn.seq} could not be answered (${detail}). Hosts stay up.`,
        payload: { turn_id: turn.turn_id, role, detail },
      });
      if (chatPost) {
        await chatPost({
          channelId: run.channel_id || HIVE_GROUP_ID,
          replyTo: turn.event_id || "",
          content: `🏛️ @governance\n\nI could not answer that message (${detail}). The servers are still up. Try again.`,
          env,
        }).catch(() => null);
      }
    }
    return {
      status: 200,
      json: {
        ok: true,
        complete: true,
        turn_id: turn.turn_id,
        status: "failed",
      },
    };
  }

  const incoming = {};
  const provided =
    body?.receipts && typeof body.receipts === "object" ? body.receipts : {};
  for (let rank = 0; rank < 4; rank += 1) {
    const rec = provided[`rank${rank}`];
    if (rec && typeof rec === "object") incoming[`${role}-rank${rank}`] = rec;
  }
  const merged = await store.mergeTurnReceipts(
    run.run_id,
    turn.turn_id,
    incoming,
  );
  const receipts = merged?.receipts_json || {};

  const hosts = {
    primary: { ...(run.hosts_json?.primary || {}) },
    replay: { ...(run.hosts_json?.replay || {}) },
  };
  hosts[role].ranks_received = Object.keys(incoming).length;
  hosts[role].stage = "ready";
  hosts[role].last_seen_utc = new Date(now()).toISOString();
  if (body?.host?.machine_id)
    hosts[role].machine_id = Number(body.host.machine_id);
  if (Array.isArray(body?.host?.gpu_uuids))
    hosts[role].gpu_uuids = body.host.gpu_uuids;

  const check = verifyDualHostRankReceipts(receipts, {
    expectedModelRevision: run.model_revision,
    expectedNativeProfileSha256: "",
  });
  if (!check.complete) {
    await store.updateRun(run.run_id, { hosts_json: hosts });
    return {
      status: 200,
      json: {
        ok: true,
        complete: false,
        turn_id: turn.turn_id,
        present_count: check.present_count,
      },
    };
  }

  // Only one of the two near-simultaneous host uploads may finish the turn.
  const claimed = await store.claimTurnStatus(
    run.run_id,
    turn.turn_id,
    "pending",
    "verifying",
  );
  if (!claimed)
    return {
      status: 200,
      json: {
        ok: true,
        complete: true,
        turn_id: turn.turn_id,
        status: "verifying",
      },
    };

  const wrongPrompt = Object.values(receipts).some(
    (rec) => rec?.question !== turn.question_prompt,
  );
  const verified = check.verified && !wrongPrompt;
  const stillQueued = turns.some(
    (t) => t.turn_id !== turn.turn_id && t.status === "pending",
  );
  const sessionPatch = {
    hosts_json: hosts,
    state: stillQueued ? "running" : "ready",
    deadline_at: extendedDeadline(run, now()),
  };
  const channelId = run.channel_id || HIVE_GROUP_ID;

  if (!verified) {
    const reason = wrongPrompt ? "prompt_mismatch" : check.reason;
    await store.updateTurn(run.run_id, turn.turn_id, {
      status: "parity_failed",
      verification_json: { ...check, reason },
    });
    await store.updateRun(run.run_id, {
      ...sessionPatch,
      public_reason:
        "The two GPU servers disagreed on the last answer, so it was not published. Servers are still up.",
    });
    await store.appendRunEvent(run.run_id, {
      state: "parity_failed",
      summary: `Turn ${turn.seq}: the two hosts did not match (${reason}). Answer blocked. Hosts stay up.`,
      payload: { turn_id: turn.turn_id, reason },
    });
    if (chatPost) {
      await chatPost({
        channelId,
        replyTo: turn.event_id || "",
        content:
          "🏛️ @governance\n\nThe two GPU servers did not produce the same answer, so nothing was published. The servers are still up. Ask again.",
        env,
      }).catch(() => null);
    }
    return {
      status: 200,
      json: {
        ok: true,
        complete: true,
        verified: false,
        turn_id: turn.turn_id,
        reason,
      },
    };
  }

  const prevEntry = await store.getLatestVerifiedHead();
  const entryBody = {
    schema: "postfiat.governance-question-log.v1",
    run_id: run.run_id,
    turn_id: turn.turn_id,
    model: run.model_id,
    model_revision: run.model_revision,
    packet_sha256: run.packet_sha256,
    prompt_sha256: turn.prompt_sha256,
    rendered_prompt_sha256: check.rendered_prompt_sha256,
    output_token_ids_sha256: check.output_token_ids_sha256,
    raw_output_sha256: check.raw_output_sha256,
    reasoning_sha256: check.reasoning_sha256,
    answer: check.answer_text,
    distinct_machine_ids: check.distinct_machine_ids,
    distinct_gpu_count: check.distinct_gpu_count,
    rank_output_token_hashes: check.rank_output_token_hashes,
    prev_entry_sha256: prevEntry,
  };
  const entrySha256 = sha256Hex(canonicalJson(entryBody));

  let bundleCid = "";
  if (pinner) {
    const pinned = await pinner(
      {
        schema: "postfiat.governance-verified-bundle.v1",
        entry: { ...entryBody, entry_sha256: entrySha256 },
        turn: {
          turn_id: turn.turn_id,
          seq: turn.seq,
          question_text: turn.question_text,
          question_prompt: turn.question_prompt,
          prompt_cid: turn.prompt_cid,
        },
        receipts,
      },
      { name: `${turn.turn_id}-verified-bundle.json` },
    ).catch((err) => {
      console.warn("governance_turn_bundle_pin_failed", {
        turnId: turn.turn_id,
        error: err?.message,
      });
      return null;
    });
    bundleCid = pinned?.cid || "";
  }

  await store.updateTurn(run.run_id, turn.turn_id, {
    status: "verified",
    verification_json: check,
    answer_text: check.answer_text,
    prev_entry_sha256: prevEntry,
    entry_sha256: entrySha256,
    bundle_cid: bundleCid,
  });
  await store.updateRun(run.run_id, {
    ...sessionPatch,
    outcome: "verified",
    receipts_json: receipts,
    verification_json: check,
    answer_text: check.answer_text,
    reasoning_sha256: check.reasoning_sha256,
    raw_output_sha256: check.raw_output_sha256,
    output_token_ids_sha256: check.output_token_ids_sha256,
    rendered_prompt_sha256: check.rendered_prompt_sha256,
    bundle_cid: bundleCid,
    entry_sha256: entrySha256,
    public_reason: stillQueued
      ? "Answering the next question"
      : "Servers are up and ready for the next question",
  });
  await store.appendRunEvent(run.run_id, {
    state: "verified",
    summary: `Turn ${turn.seq} verified · 8/8 ranks identical across machines ${check.distinct_machine_ids.join(" & ")} (${check.output_tokens} output tokens). Hosts stay up.`,
    payload: {
      turn_id: turn.turn_id,
      entry_sha256: entrySha256,
      bundle_cid: bundleCid,
      output_token_ids_sha256: check.output_token_ids_sha256,
    },
  });
  await publishVerifiedGovernanceTurn({
    store,
    run,
    turn: { ...turn, answer_text: check.answer_text, bundle_cid: bundleCid },
    chatPost,
    env,
  });
  return {
    status: 200,
    json: {
      ok: true,
      complete: true,
      verified: true,
      turn_id: turn.turn_id,
      entry_sha256: entrySha256,
      bundle_cid: bundleCid,
    },
  };
}

// Posts a verified turn's answer to Hive Chat once, and records that it was posted.
export async function publishVerifiedGovernanceTurn({ store, run, turn, chatPost = null, env = process.env } = {}) {
  if (!chatPost || turn.posted_at || !turn.answer_text) return false;
  const result = await chatPost({
    channelId: run.channel_id || HIVE_GROUP_ID,
    replyTo: turn.event_id || "",
    content: formatGovernanceTurnChatPost({ check: { answer_text: turn.answer_text }, bundleCid: turn.bundle_cid || "" }),
    env,
  }).catch((err) => {
    console.warn("governance_turn_chat_post_failed", { turnId: turn.turn_id, error: err?.message });
    return null;
  });
  if (!result || result.posted === false) return false;
  await store.updateTurn(run.run_id, turn.turn_id, { posted_at: new Date().toISOString() });
  return true;
}
