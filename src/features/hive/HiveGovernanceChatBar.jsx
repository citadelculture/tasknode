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
  "stopping",
  "releasing",
]);

function formatUsd(value) {
  const num = Number(value);
  return Number.isFinite(num) ? `$${num.toFixed(2)}` : "—";
}

function activeHeadline(run) {
  if (!run) return "";
  const rented = Number(run.hosts_rented || 0);
  const active = Number(run.hosts_active || 0);
  if (run.state === "requested") return "Acquiring 2 independent 4× B200 Vast hosts…";
  if (run.state === "renting") return `Renting ${rented} of 2 hosts…`;
  if (run.state === "rented") return "2 of 2 hosts rented (8× B200) — booting…";
  if (run.state === "loading") return "Loading DeepInfer & DeepSeek-V4.1-Flash-1017 (~12 min)…";
  if (run.state === "running") return "Running 8 batch-invariant B200 GPU ranks…";
  if (run.state === "verifying") return "Verifying 8-rank cross-host byte parity…";
  if (run.state === "stopping") return "Stopping run & fencing work…";
  if (run.state === "releasing") return `Releasing ${active || rented} host(s)…`;
  return run.state;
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
          <span className="hgc-bot-label">{activeRun.state}</span>
          <span className="hgc-gov-inline-meta">
            {activeRun.hosts_rented}/2 hosts · {formatUsd(activeRun.quoted_hourly_usd)}/hr · Cap {formatUsd(activeRun.spend_ceiling_usd)}
          </span>
        </div>
        <p className="hgc-message-text">{activeHeadline(activeRun)}</p>
        {error && <p className="hgc-error" role="alert">{error}</p>}
        <div className="hgc-gov-inline-actions">
          <button className="hgc-button" onClick={() => onNavigateGovernance?.()} type="button">
            Receipts
          </button>
          {canManage && (
            <button
              className="hgc-button hgc-gov-danger"
              disabled={activeRun.state === "releasing" || stopping}
              onClick={() => void handleStopRun(activeRun.run_id)}
              type="button"
            >
              <Square size={12} />
              {activeRun.state === "releasing" || activeRun.state === "stopping" ? "Releasing…" : "Stop GPU Run"}
            </button>
          )}
        </div>
      </div>
    </article>
  );
}
