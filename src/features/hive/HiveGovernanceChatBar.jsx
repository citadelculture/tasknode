import { useCallback, useEffect, useMemo, useState } from "react";
import { Landmark, Square } from "lucide-react";
import { requestJson } from "../../api";

const ACTIVE_RUN_STATES = new Set([
  "requested",
  "renting",
  "rented",
  "loading",
  "running",
  "verifying",
  "ready",
  "stopping",
  "releasing",
]);

function formatUsd(value) {
  const num = Number(value);
  return Number.isFinite(num) ? `$${num.toFixed(2)}` : "—";
}

function activeHeadline(run) {
  if (!run) return "";
  const rate = `${formatUsd(run.quoted_hourly_usd)} an hour`;
  if (run.state === "requested" || run.state === "renting")
    return "Renting two GPU servers…";
  if (run.state === "rented" || run.state === "loading")
    return "Starting the two GPU servers. This takes about 15 minutes, once.";
  if (run.state === "ready")
    return `The GPU servers are up and waiting (${rate}). Tag @governance to ask the next question.`;
  if (run.state === "running" || run.state === "verifying") return "Working on your question on both servers…";
  if (run.state === "stopping" || run.state === "releasing")
    return "Shutting down the GPU servers…";
  return "";
}

function stateLabel(run) {
  if (run.state === "ready") return "live";
  if (run.state === "running" || run.state === "verifying") return "answering";
  if (run.state === "stopping" || run.state === "releasing")
    return "shutting down";
  return "starting";
}

export function HiveGovernanceChatBar({ accountId, refreshSignal = 0, onNavigateGovernance }) {
  const [runs, setRuns] = useState([]);
  const [canManage, setCanManage] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");

  const loadRuns = useCallback(async () => {
    try {
      const res = await requestJson("/api/hive/governance/runs", { signal: AbortSignal.timeout(15_000) });
      if (!res.ok || !res.body?.ok) return;
      setRuns(res.body.runs || []);
      setCanManage(Boolean(res.body.canManage));
    } catch {
      /* Keep Hive Chat usable if governance status temporarily fails. */
    }
  }, []);

  useEffect(() => {
    void loadRuns();
  }, [loadRuns, accountId]);

  // After founder sends an @governance message, check shortly for the newly created active run.
  useEffect(() => {
    if (!refreshSignal) return undefined;
    const t1 = window.setTimeout(() => void loadRuns(), 2000);
    const t2 = window.setTimeout(() => void loadRuns(), 6000);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [refreshSignal, loadRuns]);

  const activeRun = useMemo(() => runs.find((r) => ACTIVE_RUN_STATES.has(r.state)) || null, [runs]);

  useEffect(() => {
    if (!activeRun) return undefined;
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadRuns();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [activeRun, loadRuns]);

  const handleStopRun = async (runId) => {
    if (!runId || stopping) return;
    setStopping(true);
    setError("");
    try {
      const res = await requestJson(`/api/hive/governance/runs/${encodeURIComponent(runId)}/stop`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "operator_stop" }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok || !res.body?.ok) {
        throw new Error(res.body?.message || res.body?.error || "Could not stop GPU run.");
      }
      await loadRuns();
    } catch (err) {
      setError(err.message);
    } finally {
      setStopping(false);
    }
  };

  if (!activeRun) return null;

  return (
    <article className="hgc-message hgc-bot-message hgc-gov-live-msg" aria-live="polite">
      <span className="hgc-gov-avatar" aria-hidden="true">
        <Landmark size={18} />
      </span>
      <div className="hgc-message-main">
        <div className="hgc-message-meta">
          <strong>@governance</strong>
          <span className="hgc-bot-label">{stateLabel(activeRun)}</span>
          <span className="hgc-gov-inline-meta">
            {formatUsd(activeRun.quoted_hourly_usd)} an hour while the servers
            are up
          </span>
        </div>
        <p className="hgc-message-text">{activeHeadline(activeRun)}</p>
        {error && <p className="hgc-error" role="alert">{error}</p>}
        <div className="hgc-gov-inline-actions">
          <button
            className="hgc-button"
            onClick={() => onNavigateGovernance?.()}
            type="button"
          >
            Proof
          </button>
          {canManage && (
            <button
              className="hgc-button hgc-gov-danger"
              disabled={activeRun.state === "releasing" || stopping}
              onClick={() => void handleStopRun(activeRun.run_id)}
              type="button"
            >
              <Square size={12} />
              {activeRun.state === "releasing" || activeRun.state === "stopping"
                ? "Shutting down…"
                : "Stop the servers"}
            </button>
          )}
        </div>
      </div>
    </article>
  );
}
