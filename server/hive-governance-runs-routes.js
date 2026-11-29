// Pillar 1 — HTTP Routes for Dual-Host 4x B200 DeepInfer Vast Governance Runs

import {
  hostTurnList,
  publishVerifiedGovernanceTurn,
  queueGovernanceTurn,
  recordGovernanceTurnReceipts,
} from "./hive-governance-turns.js";
import { randomUUID } from "node:crypto";
import { canonicalJson } from "../shared/canonical-json.js";
import { DEEPINFER_GOVERNANCE_PROFILE, GOVERNANCE_ENTRY_001 } from "../shared/governance-entry001.js";
import { HIVE_GROUP_ID } from "../shared/hive-group.js";
import { hiveGovernanceFounderAccess } from "./hive-operator-access.js";
import { formatVerifiedGovernanceChatPost, postGovernanceMessageToHiveChat } from "./hive-governance-chat-post.js";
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
  verifyDualHostRankReceipts,
  verifyHostToken,
} from "./hive-governance-vast.js";
import { reconcileGovernanceVastRun, stashLaunchHostTokens } from "./hive-governance-vast-worker.js";
import { getDefaultGovernanceRunsStore } from "./repositories/hive-governance-runs.js";
import { listHiveGroupMessages } from "./repositories/hive-group.js";

function runsPathParts(pathname = "") {
  const prefix = "/api/hive/governance/runs";
  if (pathname === prefix || pathname === `${prefix}/`) return { runId: "", action: "" };
  if (!pathname.startsWith(`${prefix}/`)) return null;
  const rest = pathname.slice(prefix.length + 1).replace(/\/+$/, "");
  if (rest === "quote") return { runId: "", action: "quote" };
  const [runId = "", action = ""] = rest.split("/");
  return { runId: decodeURIComponent(runId), action: decodeURIComponent(action) };
}

function bearerTokenFromReq(req) {
  const header = String(req?.headers?.authorization || req?.headers?.Authorization || "").trim();
  if (!header.toLowerCase().startsWith("bearer ")) return "";
  return header.slice(7).trim();
}

function resolveAuthenticatedHostRole(run, req, explicitRole = "") {
  const token = bearerTokenFromReq(req);
  if (!token || !run?.host_tokens_sha256) return "";
  const roles = explicitRole ? [explicitRole] : ["primary", "replay"];
  for (const role of roles) {
    if (verifyHostToken(token, run.host_tokens_sha256?.[role])) return role;
  }
  return "";
}

function buildQuestionPrompt({ title, questionText, snapshot }) {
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

export async function handleHiveGovernanceRunsRoute({
  req,
  res,
  url,
  session = null,
  json,
  readJson,
  runsStore = null,
  checkFounderAccess = hiveGovernanceFounderAccess,
  collectSnapshot = null,
  pinJson = null,
  postToHiveChat = null,
  fetchImpl = fetch,
  triggerReconcile = null,
  env = process.env,
}) {
  const parts = runsPathParts(url.pathname);
  if (!parts) return false;

  const store = runsStore || getDefaultGovernanceRunsStore();
  const snapshotCollector = collectSnapshot || (() => collectGovernanceProtocolSnapshot({ env }));
  const pinner = pinJson || (isGovernanceIpfsConfigured(env) ? createGovernanceIpfsPinner({ env, fetchImpl }) : null);
  const chatPost = postToHiveChat || postGovernanceMessageToHiveChat;
  const reconcile =
    triggerReconcile ||
    ((run, opts) => {
      void reconcileGovernanceVastRun(run, { store, env, fetchImpl, ...opts }).catch((err) => {
        console.warn("governance_vast_bg_reconcile_failed", { runId: run?.run_id, error: err?.message });
      });
    });

  try {
    // Public GET list of runs + live Vast/profile config + Entry 001 verified baseline
    if (!parts.runId && !parts.action && req.method === "GET") {
      const [rows, access, rolling30d] = await Promise.all([
        store.listRuns({ limit: 30 }),
        checkFounderAccess(session, { env }).catch(() => ({ ok: false })),
        store.getRolling30DayReservedUsd(),
      ]);
      const payload = {
        ok: true,
        runs: rows.map(publicGovernanceRun),
        entry001: GOVERNANCE_ENTRY_001,
        profile: DEEPINFER_GOVERNANCE_PROFILE,
        canManage: Boolean(access?.ok),
        mutationsEnabled: env.TASKNODE_HIVE_GOVERNANCE_MUTATIONS_ENABLED === "true",
        vastConfigured: isVastGovernanceConfigured(env),
        ipfsConfigured: isGovernanceIpfsConfigured(env),
        rolling30DayReservedUsd: rolling30d,
        rolling30DayCapUsd: DEEPINFER_GOVERNANCE_PROFILE.rolling_30d_cap_usd,
      };
      if (url.searchParams.get("snapshot") === "preview") {
        payload.liveSnapshot = await snapshotCollector();
      }
      json(res, 200, payload);
      return true;
    }

    // Public GET single run + timeline + optional verification bundle download
    if (parts.runId && !parts.action && req.method === "GET") {
      const run = await store.getRun(parts.runId);
      if (!run) {
        json(res, 404, { ok: false, error: "governance_run_not_found" });
        return true;
      }
      const events = await store.listRunEvents(parts.runId);
      if (url.searchParams.get("format") === "bundle") {
        json(res, 200, {
          ok: true,
          bundle: {
            schema: "postfiat.governance-run-bundle.v1",
            run: publicGovernanceRun(run),
            packet: run.packet_json || {},
            receipts: run.receipts_json || {},
            events,
          },
        });
        return true;
      }
      json(res, 200, { ok: true, run: publicGovernanceRun(run), events });
      return true;
    }

    // Host callback: GET frozen packet (authenticated by per-host bearer token)
    if (parts.runId && parts.action === "packet" && req.method === "GET") {
      const run = await store.getRun(parts.runId);
      if (!run) {
        json(res, 404, { ok: false, error: "governance_run_not_found" });
        return true;
      }
      const role = resolveAuthenticatedHostRole(run, req);
      if (!role) {
        json(res, 401, { ok: false, error: "governance_host_token_invalid" });
        return true;
      }
      if (run.stop_requested_at) {
        json(res, 409, { ok: false, error: "governance_run_stopped" });
        return true;
      }
      const turns = await store.listTurns(run.run_id);
      json(res, 200, {
        ok: true,
        run_id: run.run_id,
        role,
        stop: false,
        deadline_unix: Math.floor(
          (Date.parse(run.deadline_at || 0) || 0) / 1000,
        ),
        packet_sha256: run.packet_sha256,
        question_prompt: run.packet_json?.question_prompt || run.question_text,
        turns: hostTurnList(turns),
        model_id: run.model_id,
        model_revision: run.model_revision,
      });
      return true;
    }

    if (req.method !== "POST") {
      json(res, 405, { ok: false, error: "method_not_allowed" });
      return true;
    }

    // Host callback: POST live host progress event (booting/downloading/loading/running/error)
    if (parts.runId && parts.action === "host-event") {
      const run = await store.getRun(parts.runId);
      if (!run) {
        json(res, 404, { ok: false, error: "governance_run_not_found" });
        return true;
      }
      const body = await readJson(req, 64 * 1024);
      const role = resolveAuthenticatedHostRole(run, req, String(body?.role || ""));
      if (!role) {
        json(res, 401, { ok: false, error: "governance_host_token_invalid" });
        return true;
      }
      const stage = String(body?.stage || "loading").slice(0, 40);
      const detail = String(body?.detail || "").slice(0, 400);
      const hosts = {
        primary: { ...(run.hosts_json?.primary || {}) },
        replay: { ...(run.hosts_json?.replay || {}) },
      };
      const stageChanged = hosts[role].stage !== stage;
      hosts[role].stage = stage;
      hosts[role].last_detail = detail;
      hosts[role].last_seen_utc = new Date().toISOString();

      let nextState = run.state;
      let patch = { hosts_json: hosts };
      if (
        !run.stop_requested_at &&
        (run.outcome === "pending" || run.outcome === "verified")
      ) {
        if (stage === "error") {
          nextState = "stopping";
          patch = {
            ...patch,
            state: "stopping",
            outcome: "failed",
            stop_requested_at: new Date().toISOString(),
            stop_reason: `host_${role}_error`,
            public_reason: `Host ${role} reported failure: ${detail || "error"}. Releasing both hosts.`,
          };
        } else if (stage === "ready") {
          // The model is loaded and waiting. The hosts stay up until the founder stops them.
          let turns = await store.listTurns(run.run_id);
          if (turns.length === 0 && run.question_text) {
            // A run rented before turns existed: its original question becomes turn 1.
            await queueGovernanceTurn({
              store,
              run,
              eventId: run.packet_json?.reply_to_event_id || "",
              questionText: run.question_text,
              pinner,
              listMessages: listHiveGroupMessages,
              channelId: run.channel_id || HIVE_GROUP_ID,
            });
            turns = await store.listTurns(run.run_id);
          }
          // An answer that was verified but never reached Hive Chat is posted now.
          for (const t of turns) {
            if (t.status === "verified" && !t.posted_at) {
              await publishVerifiedGovernanceTurn({ store, run, turn: t, chatPost, env });
            }
          }
          // If the run row missed a verified answer, copy the newest one onto it so the
          // public log head moves forward.
          const lastVerified = turns.filter((t) => t.status === "verified" && t.entry_sha256).pop();
          if (lastVerified && run.entry_sha256 !== lastVerified.entry_sha256) {
            patch.outcome = "verified";
            patch.entry_sha256 = lastVerified.entry_sha256;
            patch.answer_text = lastVerified.answer_text || "";
            patch.bundle_cid = lastVerified.bundle_cid || "";
            patch.verification_json = lastVerified.verification_json || {};
          }
          const bothReady =
            hosts.primary.stage === "ready" && hosts.replay.stage === "ready";
          if (
            bothReady &&
            !turns.some((t) => t.status === "pending") &&
            run.state !== "ready"
          ) {
            nextState = "ready";
            patch.state = "ready";
            patch.public_reason =
              "Servers are up and ready for the next question";
          }
        } else if (stage === "running") {
          nextState = "running";
          patch.state = "running";
        } else if (["booting", "downloading", "loading"].includes(stage) && run.state !== "running") {
          nextState = "loading";
          patch.state = "loading";
        }
      }
      const updated = await store.updateRun(run.run_id, patch);
      // A warm host repeats "ready" as a heartbeat; record a timeline entry only on a change.
      if (stageChanged || stage === "error") {
        await store.appendRunEvent(run.run_id, {
          state: nextState,
          summary: `${role} host · ${stage}${detail ? ` — ${detail}` : ""}`,
          payload: { role, stage, detail },
        });
      }
      if (stage === "error") {
        reconcile(updated, {});
      }
      json(res, 200, { ok: true, state: updated.state });
      return true;
    }

    // Host callback: POST 4 GPU rank receipts -> automatic 8-rank byte-identity verification & teardown
    if (parts.runId && parts.action === "receipts") {
      const run = await store.getRun(parts.runId);
      if (!run) {
        json(res, 404, { ok: false, error: "governance_run_not_found" });
        return true;
      }
      const body = await readJson(req, 16 * 1024 * 1024);
      const role = resolveAuthenticatedHostRole(run, req, String(body?.role || ""));
      if (!role) {
        json(res, 401, { ok: false, error: "governance_host_token_invalid" });
        return true;
      }
      if (run.stop_requested_at) {
        json(res, 409, { ok: false, error: "governance_run_stopped" });
        return true;
      }
      if (body?.turnId) {
        const result = await recordGovernanceTurnReceipts({
          store,
          run,
          role,
          body,
          pinner,
          chatPost,
          env,
        });
        json(res, result.status, result.json);
        return true;
      }
      const incoming = body?.receipts && typeof body.receipts === "object" ? body.receipts : {};
      const receipts = { ...(run.receipts_json || {}) };
      let addedCount = 0;
      for (let rank = 0; rank < 4; rank += 1) {
        const rec = incoming[`rank${rank}`];
        if (rec && typeof rec === "object") {
          receipts[`${role}-rank${rank}`] = rec;
          addedCount += 1;
        }
      }
      const hosts = {
        primary: { ...(run.hosts_json?.primary || {}) },
        replay: { ...(run.hosts_json?.replay || {}) },
      };
      hosts[role].ranks_received = addedCount;
      hosts[role].stage = "uploaded_receipts";
      if (body?.host?.machine_id) hosts[role].machine_id = Number(body.host.machine_id);
      if (Array.isArray(body?.host?.gpu_uuids)) hosts[role].gpu_uuids = body.host.gpu_uuids;

      const check = verifyDualHostRankReceipts(receipts, {
        expectedModelRevision: run.model_revision,
        expectedNativeProfileSha256: "",
      });

      if (!check.complete) {
        const updated = await store.updateRun(run.run_id, {
          state: "verifying",
          hosts_json: hosts,
          receipts_json: receipts,
        });
        await store.appendRunEvent(run.run_id, {
          state: "verifying",
          summary: `Received ${addedCount} rank receipts from ${role} host (${check.present_count}/8 total; waiting for peer host)`,
          payload: { role, present_count: check.present_count },
        });
        json(res, 200, { ok: true, complete: false, present_count: check.present_count, state: updated.state });
        return true;
      }

      if (!check.verified) {
        const failed = await store.updateRun(run.run_id, {
          state: "stopping",
          outcome: "parity_failed",
          hosts_json: hosts,
          receipts_json: receipts,
          verification_json: check,
          stop_requested_at: new Date().toISOString(),
          stop_reason: "cross_host_parity_mismatch",
          public_reason: `Parity check failed (${check.reason}). Publication blocked; both outputs preserved and hosts releasing.`,
        });
        await store.appendRunEvent(run.run_id, {
          state: "parity_failed",
          summary: `Parity FAILED (${check.reason}) — answer blocked, releasing both Vast hosts`,
          payload: { reason: check.reason },
        });
        reconcile(failed, {});
        json(res, 200, { ok: true, complete: true, verified: false, reason: check.reason });
        return true;
      }

      // All 8 ranks across 2 distinct physical hosts matched byte-for-byte!
      const entryBody = {
        schema: "postfiat.governance-question-log.v1",
        run_id: run.run_id,
        model: run.model_id,
        model_revision: run.model_revision,
        packet_sha256: run.packet_sha256,
        rendered_prompt_sha256: check.rendered_prompt_sha256,
        output_token_ids_sha256: check.output_token_ids_sha256,
        raw_output_sha256: check.raw_output_sha256,
        reasoning_sha256: check.reasoning_sha256,
        answer: check.answer_text,
        distinct_machine_ids: check.distinct_machine_ids,
        distinct_gpu_count: check.distinct_gpu_count,
        rank_output_token_hashes: check.rank_output_token_hashes,
        prev_entry_sha256: run.prev_entry_sha256,
      };
      const entrySha256 = sha256Hex(canonicalJson(entryBody));

      let bundleCid = "";
      if (pinner) {
        try {
          const pinned = await pinner(
            {
              schema: "postfiat.governance-verified-bundle.v1",
              entry: { ...entryBody, entry_sha256: entrySha256 },
              packet: run.packet_json,
              receipts,
            },
            { name: `${run.run_id}-verified-bundle.json` }
          );
          bundleCid = pinned?.cid || "";
        } catch (err) {
          console.warn("governance_bundle_pin_failed", { runId: run.run_id, error: err?.message });
        }
      }

      const verified = await store.updateRun(run.run_id, {
        state: "stopping",
        outcome: "verified",
        hosts_json: hosts,
        receipts_json: receipts,
        verification_json: check,
        answer_text: check.answer_text,
        reasoning_sha256: check.reasoning_sha256,
        raw_output_sha256: check.raw_output_sha256,
        output_token_ids_sha256: check.output_token_ids_sha256,
        rendered_prompt_sha256: check.rendered_prompt_sha256,
        bundle_cid: bundleCid,
        entry_sha256: entrySha256,
        stop_requested_at: new Date().toISOString(),
        stop_reason: "verified_complete",
        public_reason: "Verified · 8/8 GPU ranks byte-identical across 2 distinct physical 4x B200 hosts",
      });
      await store.appendRunEvent(run.run_id, {
        state: "verified",
        summary: `Verified · 8/8 ranks byte-identical across machines ${check.distinct_machine_ids.join(" & ")} (${check.output_tokens} output tokens). Releasing both hosts.`,
        payload: {
          output_token_ids_sha256: check.output_token_ids_sha256,
          raw_output_sha256: check.raw_output_sha256,
          entry_sha256: entrySha256,
          bundle_cid: bundleCid,
        },
      });
      await chatPost({
        channelId: run.channel_id || HIVE_GROUP_ID,
        replyTo: run.packet_json?.reply_to_event_id || "",
        content: formatVerifiedGovernanceChatPost({ run: verified, check, entrySha256, bundleCid }),
        env,
      }).catch((err) => {
        console.warn("governance_verified_chat_post_failed", { runId: run.run_id, error: err?.message });
      });
      reconcile(verified, {});
      json(res, 200, { ok: true, complete: true, verified: true, entry_sha256: entrySha256, bundle_cid: bundleCid });
      return true;
    }

    // All operator mutations below are strictly founder-only (goodalexander stable account ID).
    const access = await checkFounderAccess(session, { env });
    if (!access.ok) {
      json(res, access.status || 403, { ok: false, error: access.error, message: access.message });
      return true;
    }

    // Operator POST /api/hive/governance/runs/quote (read-only live Vast 2x 4xB200 quote, zero spend)
    if (!parts.runId && parts.action === "quote") {
      const body = await readJson(req, 64 * 1024);
      const quote = await quoteDualB200Pair({
        env,
        fetchImpl,
        spendCeilingUsd: body?.spendCeilingUsd ?? DEEPINFER_GOVERNANCE_PROFILE.default_spend_ceiling_usd,
        maxHostDphUsd: body?.maxHostDphUsd ?? DEEPINFER_GOVERNANCE_PROFILE.max_host_dph_usd,
      });
      const rolling30d = await store.getRolling30DayReservedUsd();
      json(res, 200, {
        ok: true,
        quote,
        rolling30DayReservedUsd: rolling30d,
        rolling30DayCapUsd: DEEPINFER_GOVERNANCE_PROFILE.rolling_30d_cap_usd,
      });
      return true;
    }

    // Operator mutations that spend or control GPUs require mutations flag enabled.
    if (env.TASKNODE_HIVE_GOVERNANCE_MUTATIONS_ENABLED !== "true") {
      json(res, 503, {
        ok: false,
        error: "hive_governance_mutations_not_enabled",
        message: "Governance mutations are disabled on this server.",
      });
      return true;
    }

    // Operator POST /api/hive/governance/runs/:runId/reverify — re-run 8-rank verification on stored receipts ($0 GPU spend) & publish to Hive Chat
    if (parts.runId && parts.action === "reverify") {
      const body = await readJson(req, 32 * 1024);
      const run = await store.getRun(parts.runId);
      if (!run) {
        json(res, 404, { ok: false, error: "governance_run_not_found" });
        return true;
      }
      const receipts = run.receipts_json && typeof run.receipts_json === "object" ? run.receipts_json : {};
      const check = verifyDualHostRankReceipts(receipts, {
        expectedModelRevision: run.model_revision,
        expectedNativeProfileSha256: "",
      });
      if (!check.complete || !check.verified) {
        json(res, 409, {
          ok: false,
          error: "governance_reverify_failed",
          reason: check.reason || `incomplete_receipts:${check.present_count || 0}/8`,
          message: `Stored receipts did not pass 8/8 byte-identity verification (${check.reason || "incomplete"}).`,
        });
        return true;
      }

      const entryBody = {
        schema: "postfiat.governance-question-log.v1",
        run_id: run.run_id,
        model: run.model_id,
        model_revision: run.model_revision,
        packet_sha256: run.packet_sha256,
        rendered_prompt_sha256: check.rendered_prompt_sha256,
        output_token_ids_sha256: check.output_token_ids_sha256,
        raw_output_sha256: check.raw_output_sha256,
        reasoning_sha256: check.reasoning_sha256,
        answer: check.answer_text,
        distinct_machine_ids: check.distinct_machine_ids,
        distinct_gpu_count: check.distinct_gpu_count,
        rank_output_token_hashes: check.rank_output_token_hashes,
        prev_entry_sha256: run.prev_entry_sha256,
      };
      const entrySha256 = sha256Hex(canonicalJson(entryBody));

      let bundleCid = run.bundle_cid || "";
      if (!bundleCid && pinner) {
        try {
          const pinned = await pinner(
            {
              schema: "postfiat.governance-verified-bundle.v1",
              entry: { ...entryBody, entry_sha256: entrySha256 },
              packet: run.packet_json,
              receipts,
            },
            { name: `${run.run_id}-verified-bundle.json` }
          );
          bundleCid = pinned?.cid || "";
        } catch (err) {
          console.warn("governance_reverify_bundle_pin_failed", { runId: run.run_id, error: err?.message });
        }
      }

      const targetChannelId = String(body?.channelId || run.channel_id || HIVE_GROUP_ID).trim() || HIVE_GROUP_ID;
      const verified = await store.updateRun(run.run_id, {
        outcome: "verified",
        channel_id: targetChannelId,
        verification_json: check,
        answer_text: check.answer_text,
        reasoning_sha256: check.reasoning_sha256,
        raw_output_sha256: check.raw_output_sha256,
        output_token_ids_sha256: check.output_token_ids_sha256,
        rendered_prompt_sha256: check.rendered_prompt_sha256,
        bundle_cid: bundleCid,
        entry_sha256: entrySha256,
        public_reason: "Verified · 8/8 GPU ranks byte-identical across 2 distinct physical 4x B200 hosts",
      });
      await store.appendRunEvent(run.run_id, {
        state: "verified",
        summary: `Re-verified stored receipts · 8/8 ranks byte-identical across machines ${check.distinct_machine_ids.join(" & ")} (${check.output_tokens} output tokens)`,
        payload: {
          output_token_ids_sha256: check.output_token_ids_sha256,
          raw_output_sha256: check.raw_output_sha256,
          entry_sha256: entrySha256,
          bundle_cid: bundleCid,
          reverified: true,
        },
      });

      let chatResult = { posted: false, reason: "skipped" };
      if (body?.postToChat !== false) {
        chatResult = await chatPost({
          channelId: targetChannelId,
          replyTo: run.packet_json?.reply_to_event_id || "",
          content: formatVerifiedGovernanceChatPost({ run: verified, check, entrySha256, bundleCid }),
          env,
        }).catch((err) => ({ posted: false, reason: err?.message || "chat_post_failed" }));
      }
      const events = await store.listRunEvents(run.run_id);
      json(res, 200, {
        ok: true,
        verified: true,
        entry_sha256: entrySha256,
        bundle_cid: bundleCid,
        chat: chatResult,
        run: publicGovernanceRun(verified),
        events,
      });
      return true;
    }

    // Operator POST /api/hive/governance/runs/:runId/stop — immediate Stop GPU Run fencing + teardown
    if (parts.runId && parts.action === "stop") {
      const body = await readJson(req, 32 * 1024);
      const result = await store.requestStopRun(parts.runId, {
        reason: String(body?.reason || "operator_stop").slice(0, 120),
        actor: "goodalexander",
      });
      if (!result) {
        json(res, 404, { ok: false, error: "governance_run_not_found" });
        return true;
      }
      reconcile(result.run, {});
      const events = await store.listRunEvents(parts.runId);
      json(res, 200, {
        ok: true,
        alreadyStopped: result.alreadyStopped,
        run: publicGovernanceRun(result.run),
        events,
      });
      return true;
    }

    // Operator POST /api/hive/governance/runs — start paid dual-4xB200 DeepInfer Vast run
    if (!parts.runId && !parts.action) {
      const body = await readJson(req, 512 * 1024);
      const title = String(body?.title || "").trim().slice(0, 240);
      const questionText = String(body?.questionText || "").trim().slice(0, 18_000);
      const idempotencyKey = String(body?.idempotencyKey || "").trim().slice(0, 120);
      const spendCeilingUsd = Number(body?.spendCeilingUsd ?? DEEPINFER_GOVERNANCE_PROFILE.default_spend_ceiling_usd);

      if (!title || !questionText) {
        json(res, 400, { ok: false, error: "governance_question_required", message: "Title and governance question/evidence are required." });
        return true;
      }
      if (!idempotencyKey) {
        json(res, 400, { ok: false, error: "governance_idempotency_key_required", message: "An idempotency key is required to prevent duplicate GPU rentals." });
        return true;
      }
      if (!Number.isFinite(spendCeilingUsd) || spendCeilingUsd <= 20 || spendCeilingUsd > DEEPINFER_GOVERNANCE_PROFILE.max_spend_ceiling_usd) {
        json(res, 400, {
          ok: false,
          error: "governance_spend_ceiling_invalid",
          message: `Spend ceiling must be between $20 and $${DEEPINFER_GOVERNANCE_PROFILE.max_spend_ceiling_usd}. Uncapped runs are forbidden.`,
        });
        return true;
      }

      // Re-check quote freshness and validate distinct physical machines
      const quote = body?.quote;
      if (!quote?.hosts?.primary?.offer_id || !quote?.hosts?.replay?.offer_id) {
        json(res, 400, { ok: false, error: "governance_quote_required", message: "Obtain a fresh live 2x 4xB200 Vast quote before starting a GPU run." });
        return true;
      }
      if (Number(quote.hosts.primary.machine_id) === Number(quote.hosts.replay.machine_id)) {
        json(res, 400, { ok: false, error: "governance_quote_same_machine", message: "Primary and replay hosts must be distinct physical machines." });
        return true;
      }
      if (!quote.quote_expires_at_utc || Date.parse(quote.quote_expires_at_utc) <= Date.now()) {
        json(res, 409, { ok: false, error: "governance_quote_expired", message: "The Vast quote has expired. Refresh the quote to review current pricing before starting." });
        return true;
      }

      const rolling30d = await store.getRolling30DayReservedUsd();
      if (rolling30d + spendCeilingUsd > DEEPINFER_GOVERNANCE_PROFILE.rolling_30d_cap_usd) {
        json(res, 409, {
          ok: false,
          error: "governance_30d_budget_exceeded",
          message: `Rolling 30-day governance compute cap ($${DEEPINFER_GOVERNANCE_PROFILE.rolling_30d_cap_usd}) would be exceeded (used: $${rolling30d.toFixed(2)}).`,
        });
        return true;
      }

      // Freeze live L1 snapshot + canonical question packet
      const snapshot = body?.snapshotInput?.live ? body.snapshotInput : await snapshotCollector().catch(() => ({}));
      const questionPrompt = buildQuestionPrompt({ title, questionText, snapshot });
      const prevHead = await store.getLatestVerifiedHead();
      const runId = `govrun-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${randomUUID().slice(0, 8)}`;
      const replyToEventId = String(body?.replyToEventId || "").trim().slice(0, 128);
      const targetChannelId = String(body?.channelId || HIVE_GROUP_ID).trim() || HIVE_GROUP_ID;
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
        const pinnedPacket = await pinner(packet, { name: `${runId}-packet.json` });
        packetCid = pinnedPacket?.cid || "";
        if (snapshot && Object.keys(snapshot).length > 0) {
          const pinnedSnap = await pinner(snapshot, { name: `${runId}-snapshot.json` });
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
          session_id: body?.sessionId || null,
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
          summary: `Requested · dual 4x B200 DeepInfer run ($${combinedHourlyUsd.toFixed(2)}/hr quoted, $${spendCeilingUsd} cap, machines ${hostsInit.primary.machine_id} & ${hostsInit.replay.machine_id})`,
          payload: {
            combined_hourly_usd: combinedHourlyUsd,
            spend_ceiling_usd: spendCeilingUsd,
            packet_sha256: packetSha256,
            packet_cid: packetCid,
          },
        }
      );

      if (created) {
        const launchTokens = { primary: primaryToken, replay: replayToken };
        stashLaunchHostTokens(run.run_id, launchTokens);
        // The uploaded description is the session brief. The first turn asks for a read of it;
        // the servers then stay up for follow-up questions in Hive Chat.
        await queueGovernanceTurn({
          store,
          run,
          eventId: replyToEventId,
          questionText: "Give your opening read of the session brief.",
          snapshot,
          pinner,
          channelId: targetChannelId,
        });
        reconcile(run, { launchTokens });
        await chatPost({
          channelId: targetChannelId,
          replyTo: replyToEventId,
          content: [
            "🏛️ @governance",
            "",
            `The session brief "${title}" is pinned${packetCid ? ` (IPFS ${packetCid})` : ""}.`,
            "Starting two GPU servers. This takes about 15 minutes, once. I will post my opening read here.",
            `After that they stay up for follow-up questions. They cost $${combinedHourlyUsd.toFixed(2)} an hour.`,
            'They shut down when you send "@governance stop", or after an hour with no question.',
          ].join("\n"),
          env,
        }).catch((err) => {
          console.warn("governance_start_chat_post_failed", { runId: run.run_id, error: err?.message });
        });
      }

      const events = await store.listRunEvents(run.run_id);
      json(res, created ? 201 : 200, {
        ok: true,
        idempotentReplay: !created,
        run: publicGovernanceRun(run),
        events,
      });
      return true;
    }

    json(res, 404, { ok: false, error: "governance_run_action_not_found" });
    return true;
  } catch (error) {
    json(res, Number(error?.status) || 500, {
      ok: false,
      error: error?.code || "governance_runs_error",
      message: error?.message || "Governance Vast run request failed.",
    });
    return true;
  }
}
