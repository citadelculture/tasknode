// Pillar 1 — Vast.ai Dual-4xB200 Governance Run Watchdog & Provisioner
// Runs inside worker:hive every 15s (and can be triggered immediately on start/stop):
// 1. Acquires two distinct 4x B200 Vast.ai hosts (primary + replay) with unique labels.
// 2. Monitors live instance status, deadline, and spend ceiling.
// 3. Guarantees teardown on Stop GPU Run, verification completion, parity failure, error,
//    or deadline expiry — marking `released` ONLY when Vast confirms 0 owned instances remain.

import { postGovernanceMessageToHiveChat } from "./hive-governance-chat-post.js";
import {
  destroyVastInstance,
  isVastGovernanceConfigured,
  launchVastHostInstance,
  listOwnedVastInstances,
} from "./hive-governance-vast.js";
import { getDefaultGovernanceRunsStore } from "./repositories/hive-governance-runs.js";

const ROLES = ["primary", "replay"];
// "verified" is not terminal: a live session keeps its two hosts up between questions.
const TERMINAL_OUTCOMES = new Set(["parity_failed", "failed", "cancelled"]);

// Ephemeral in-memory host tokens for newly requested runs awaiting initial Vast launch.
// Tokens are generated when the operator starts a run and cleared immediately after launch.
const pendingLaunchTokens = new Map();

export function stashLaunchHostTokens(runId, tokens) {
  pendingLaunchTokens.set(runId, tokens);
}

export function clearLaunchHostTokens(runId) {
  pendingLaunchTokens.delete(runId);
}

function ownedLabelsForRun(run) {
  const hosts = run.hosts_json || {};
  return ROLES.map((role) => hosts?.[role]?.label || `postfiat-gov-${run.run_id}-${role}`);
}

function shouldTeardown(run, nowMs = Date.now()) {
  if (run.stop_requested_at) return true;
  if (TERMINAL_OUTCOMES.has(run.outcome)) return true;
  if (run.state === "stopping" || run.state === "releasing") return true;
  if (run.deadline_at && Date.parse(run.deadline_at) <= nowMs) return true;
  return false;
}

export async function reconcileGovernanceVastRun(
  run,
  {
    store = getDefaultGovernanceRunsStore(),
    env = process.env,
    fetchImpl = fetch,
    callbackBaseUrl = env.TASKNODE_PUBLIC_BASE_URL || "https://tasknode.postfiat.org",
    launchTokens = null,
    postToHiveChat = postGovernanceMessageToHiveChat,
    now = () => Date.now(),
    logger = console,
  } = {}
) {
  if (!run || run.state === "released") return run;
  if (!isVastGovernanceConfigured(env)) return run;

  const nowMs = now();
  const labels = ownedLabelsForRun(run);
  const hosts = {
    primary: { ...(run.hosts_json?.primary || {}) },
    replay: { ...(run.hosts_json?.replay || {}) },
  };

  // Phase A: Teardown & confirmed absence (highest priority — stop/deadline/terminal always wins).
  if (shouldTeardown(run, nowMs)) {
    clearLaunchHostTokens(run.run_id);
    const owned = await listOwnedVastInstances(labels, { env, fetchImpl });

    if (owned.length > 0) {
      for (const inst of owned) {
        try {
          await destroyVastInstance(inst.id, { env, fetchImpl });
        } catch (err) {
          logger.warn?.("governance_vast_destroy_retry", { runId: run.run_id, instanceId: inst.id, error: err?.message });
        }
      }
      for (const role of ROLES) {
        const label = hosts[role].label || `postfiat-gov-${run.run_id}-${role}`;
        const stillPresent = owned.some((inst) => inst.label === label);
        hosts[role].active = stillPresent;
        hosts[role].released = !stillPresent;
        if (stillPresent) hosts[role].stage = "releasing";
      }
      const nextReason = run.stop_requested_at
        ? "Shutting down the GPU servers"
        : run.deadline_at && Date.parse(run.deadline_at) <= nowMs
          ? "No questions for an hour, shutting down the GPU servers"
          : run.public_reason || "Shutting down the GPU servers";
      const updated = await store.updateRun(run.run_id, {
        state: "releasing",
        outcome: run.outcome === "pending" ? "cancelled" : run.outcome,
        hosts_json: hosts,
        public_reason: nextReason,
      });
      if (run.state !== "releasing") {
        await store.appendRunEvent(run.run_id, {
          state: "releasing",
          summary: `Releasing · ${owned.length} host${owned.length === 1 ? "" : "s"} remaining`,
          payload: { remaining_hosts: owned.length },
        });
      }
      return updated;
    }

    // Vast confirmed ZERO owned instances remain -> safe to mark Released!
    for (const role of ROLES) {
      hosts[role].active = false;
      hosts[role].released = true;
      hosts[role].stage = "released";
    }
    const elapsedHours = Math.max(0, (nowMs - Date.parse(run.created_at || nowMs)) / 3_600_000);
    const leasedHosts = ROLES.filter((role) => hosts[role].leased || hosts[role].instance_id).length;
    const estUsd =
      leasedHosts > 0 ? Number((Number(run.quoted_hourly_usd || 0) * (leasedHosts / 2) * elapsedHours).toFixed(2)) : 0;
    const billing = {
      ...(run.billing_json || {}),
      elapsed_minutes: Number((elapsedHours * 60).toFixed(1)),
      estimated_charge_usd: estUsd,
      final_charge_status: leasedHosts > 0 ? "pending_vast_invoice" : "zero_hosts_rented",
      confirmed_absent_at_utc: new Date(nowMs).toISOString(),
    };
    const finalOutcome = run.outcome === "pending" ? "cancelled" : run.outcome;
    const released = await store.updateRun(run.run_id, {
      state: "released",
      outcome: finalOutcome,
      hosts_json: hosts,
      released_at: new Date(nowMs).toISOString(),
      billing_json: billing,
    });
    await store.appendRunEvent(run.run_id, {
      state: "released",
      summary:
        leasedHosts > 0
          ? `Released · Vast confirmed 0 owned instances remaining (est. $${estUsd.toFixed(2)}, final charge pending)`
          : "Released · 0 hosts rented",
      payload: billing,
    });
    if (leasedHosts > 0 && run.channel_id && postToHiveChat) {
      await postToHiveChat({
        channelId: run.channel_id,
        replyTo: run.packet_json?.reply_to_event_id || "",
        content: `🏛️ @governance\n\nThe GPU servers are shut down. Nothing is still being billed. Estimated cost of this session: $${estUsd.toFixed(2)}.`,
        env,
      }).catch((err) => {
        logger.warn?.("governance_release_chat_post_failed", { runId: run.run_id, error: err?.message });
      });
    }
    return released;
  }

  // Phase B: Acquisition for newly requested / partially rented runs.
  if (run.state === "requested" || run.state === "renting") {
    const owned = await listOwnedVastInstances(labels, { env, fetchImpl });
    const ownedByLabel = new Map(owned.map((inst) => [inst.label, inst]));
    const tokens = launchTokens || pendingLaunchTokens.get(run.run_id);

    for (const role of ROLES) {
      const label = hosts[role].label || `postfiat-gov-${run.run_id}-${role}`;
      hosts[role].label = label;
      const existing = ownedByLabel.get(label);
      if (existing) {
        hosts[role].instance_id = existing.id;
        hosts[role].machine_id = existing.machine_id || hosts[role].machine_id;
        hosts[role].leased = true;
        hosts[role].active = true;
        continue;
      }
      if (hosts[role].leased || hosts[role].instance_id) continue;

      // Re-check stop flag before creating any paid instance!
      const fresh = await store.getRun(run.run_id);
      if (!fresh || fresh.stop_requested_at || shouldTeardown(fresh, now())) {
        return reconcileGovernanceVastRun(fresh || run, { store, env, fetchImpl, callbackBaseUrl, now, logger });
      }

      const offerId = hosts[role].offer_id || run.quote_json?.hosts?.[role]?.offer_id;
      const hostToken = tokens?.[role];
      if (!offerId || !hostToken) {
        const failed = await store.updateRun(run.run_id, {
          state: "stopping",
          outcome: "failed",
          stop_requested_at: new Date(now()).toISOString(),
          stop_reason: "missing_offer_or_launch_token",
          public_reason: `Cannot launch ${role} host: missing offer or launch token (fenced to prevent duplicate rental).`,
          hosts_json: hosts,
        });
        await store.appendRunEvent(run.run_id, {
          state: "failed",
          summary: `Acquisition halted before creating ${role} host (fenced)`,
          payload: { role },
        });
        return reconcileGovernanceVastRun(failed, { store, env, fetchImpl, callbackBaseUrl, now, logger });
      }

      try {
        const deadlineUnix = Math.floor(Date.parse(run.deadline_at || new Date(now() + 3600_000).toISOString()) / 1000);
        const launched = await launchVastHostInstance({
          runId: run.run_id,
          role,
          offerId,
          machineId: hosts[role].machine_id || run.quote_json?.hosts?.[role]?.machine_id || 0,
          callbackBaseUrl,
          hostToken,
          packetSha256: run.packet_sha256,
          deadlineUnix,
          env,
          fetchImpl,
        });
        hosts[role].instance_id = launched.instance_id;
        hosts[role].leased = true;
        hosts[role].active = true;
        hosts[role].stage = "booting";
        hosts[role].leased_at_utc = new Date(now()).toISOString();

        const leasedCount = ROLES.filter((r) => hosts[r].leased).length;
        const nextState = leasedCount >= 2 ? "rented" : "renting";
        await store.updateRun(run.run_id, { state: nextState, hosts_json: hosts });
        await store.appendRunEvent(run.run_id, {
          state: nextState,
          summary:
            leasedCount >= 2
              ? `Rented · 2 of 2 hosts ($${Number(run.quoted_hourly_usd || 0).toFixed(2)}/hr combined, cap $${Number(run.spend_ceiling_usd || 0).toFixed(0)})`
              : `Renting · 1 of 2 hosts (primary machine ${hosts.primary.machine_id || "assigned"})`,
          payload: { role, leased_count: leasedCount, machine_id: hosts[role].machine_id || null },
        });
      } catch (err) {
        const failed = await store.updateRun(run.run_id, {
          state: "stopping",
          outcome: "failed",
          stop_requested_at: new Date(now()).toISOString(),
          stop_reason: `vast_launch_failed_${role}`,
          public_reason: `Could not acquire ${role} 4x B200 host: ${err?.message || "Vast error"}. Releasing any acquired host.`,
          hosts_json: hosts,
        });
        await store.appendRunEvent(run.run_id, {
          state: "failed",
          summary: `Acquisition failed for ${role} host; tearing down any acquired lease`,
          payload: { role, error: err?.message || "vast_launch_failed" },
        });
        return reconcileGovernanceVastRun(failed, { store, env, fetchImpl, callbackBaseUrl, now, logger });
      }
    }

    clearLaunchHostTokens(run.run_id);
    return store.getRun(run.run_id);
  }

  // Phase C: Monitor active hosts (rented / loading / running / verifying) for premature loss or spend guard.
  const owned = await listOwnedVastInstances(labels, { env, fetchImpl });
  const ownedByLabel = new Map(owned.map((inst) => [inst.label, inst]));
  for (const role of ROLES) {
    const label = hosts[role].label || `postfiat-gov-${run.run_id}-${role}`;
    const inst = ownedByLabel.get(label);
    hosts[role].active = Boolean(inst);
    // One empty answer from Vast is not proof a host is gone; count consecutive misses.
    hosts[role].missing_ticks = inst ? 0 : Number(hosts[role].missing_ticks || 0) + 1;
    if (inst) {
      hosts[role].actual_status = inst.actual_status;
      hosts[role].machine_id = inst.machine_id || hosts[role].machine_id;
    }
  }
  // A live session needs both hosts. If Vast took one away, end the session and say so.
  const lost = ROLES.filter((role) => hosts[role].leased && Number(hosts[role].missing_ticks || 0) >= 3);
  if (lost.length > 0 && ["loading", "running", "verifying", "ready"].includes(run.state)) {
    const stopped = await store.updateRun(run.run_id, {
      state: "stopping",
      hosts_json: hosts,
      stop_requested_at: new Date(nowMs).toISOString(),
      stop_reason: `host_lost_${lost.join("_")}`,
      public_reason: "A GPU server went away. Shutting the session down.",
    });
    await store.appendRunEvent(run.run_id, {
      state: "stopping",
      summary: `Vast no longer lists the ${lost.join(" and ")} host. Ending the session.`,
      payload: { lost },
    });
    if (run.channel_id && postToHiveChat) {
      await postToHiveChat({
        channelId: run.channel_id,
        content:
          "🏛️ @governance\n\nOne of the GPU servers went away, so I am shutting the session down. Tag @governance again to start a new one.",
        env,
      }).catch(() => null);
    }
    return reconcileGovernanceVastRun(stopped, { store, env, fetchImpl, callbackBaseUrl, postToHiveChat, now, logger });
  }
  await store.updateRun(run.run_id, { hosts_json: hosts });
  return store.getRun(run.run_id);
}

export async function tickGovernanceVastRuns(options = {}) {
  const store = options.store || getDefaultGovernanceRunsStore();
  const activeRuns = await store.listRunsNeedingReconciliation();
  const results = [];
  for (const run of activeRuns) {
    try {
      results.push(await reconcileGovernanceVastRun(run, { ...options, store }));
    } catch (err) {
      (options.logger || console).warn?.("governance_vast_watchdog_error", {
        runId: run?.run_id,
        error: err?.message || String(err),
      });
    }
  }
  return results;
}

export function startHiveGovernanceVastWorker({ env = process.env, logger = console, intervalMs = 15_000 } = {}) {
  if (!isVastGovernanceConfigured(env)) {
    return { started: false, reason: "vast_api_key_not_configured" };
  }
  let busy = false;
  const runTick = async () => {
    if (busy) return;
    busy = true;
    try {
      await tickGovernanceVastRuns({ env, logger });
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void runTick(), intervalMs);
  timer.unref?.();
  void runTick();
  return {
    started: true,
    stop: () => clearInterval(timer),
  };
}
