import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FileUp,
  Landmark,
  RefreshCw,
  Server,
  ShieldCheck,
  Square,
  X,
} from "lucide-react";
import { requestJson } from "../../api";
import { DEEPINFER_GOVERNANCE_PROFILE } from "../../../shared/governance-entry001.js";
import { HIVE_GROUP_ID } from "../../../shared/hive-group.js";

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
const MAX_QUESTION_CHARS = 18_000;

const postJson = (path, body = {}) =>
  requestJson(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });

function formatUsd(value) {
  const num = Number(value);
  return Number.isFinite(num) ? `$${num.toFixed(2)}` : "—";
}

function newIdempotencyKey() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `gov-${crypto.randomUUID()}`;
  }
  return `gov-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function deriveTitle(text) {
  const firstLine = String(text || "")
    .split("\n")
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find(Boolean);
  if (!firstLine) return "Hive Governance Decision";
  return firstLine.length > 90 ? `${firstLine.slice(0, 87)}…` : firstLine;
}

function activeHeadline(run) {
  if (!run) return "";
  const rented = Number(run.hosts_rented || 0);
  const active = Number(run.hosts_active || 0);
  if (run.state === "requested") return "Requested · acquiring 2× 4× B200 Vast hosts";
  if (run.state === "renting") return `Renting · ${rented}/2 hosts acquired`;
  if (run.state === "rented") return "Rented · 2/2 hosts (8× B200)";
  if (run.state === "loading") return "Loading · DeepInfer & DeepSeek-V4.1-Flash-1017 (~12 min)";
  if (run.state === "running") return "Running · 8 batch-invariant B200 GPU ranks";
  if (run.state === "verifying") return "Verifying · 8-rank cross-host byte parity";
  if (run.state === "stopping") return "Stopping · fencing work & requesting teardown";
  if (run.state === "releasing") return `Releasing · ${active || rented} host(s) remaining`;
  return run.state;
}

export function HiveGovernanceChatBar({
  accountId,
  activeChannelId = HIVE_GROUP_ID,
  drawerOpen = false,
  trigger = null,
  onCloseDrawer,
  onCanManageChange,
  onNavigateGovernance,
  onChatUpdated,
}) {
  const [runs, setRuns] = useState([]);
  const [meta, setMeta] = useState({
    canManage: false,
    mutationsEnabled: false,
    vastConfigured: false,
    rolling30DayReservedUsd: 0,
    rolling30DayCapUsd: DEEPINFER_GOVERNANCE_PROFILE.rolling_30d_cap_usd,
  });
  const [title, setTitle] = useState("");
  const [questionText, setQuestionText] = useState("");
  const [replyToEventId, setReplyToEventId] = useState("");
  const [spendCeilingUsd, setSpendCeilingUsd] = useState(DEEPINFER_GOVERNANCE_PROFILE.default_spend_ceiling_usd);
  const [quote, setQuote] = useState(null);
  const [idempotencyKey, setIdempotencyKey] = useState(() => newIdempotencyKey());
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const fileInputRef = useRef(null);
  const lastTriggerSeq = useRef(0);

  const loadRuns = useCallback(async () => {
    try {
      const res = await requestJson("/api/hive/governance/runs", { signal: AbortSignal.timeout(15_000) });
      if (!res.ok || !res.body?.ok) return;
      const list = res.body.runs || [];
      setRuns(list);
      const nextCanManage = Boolean(res.body.canManage);
      setMeta({
        canManage: nextCanManage,
        mutationsEnabled: Boolean(res.body.mutationsEnabled),
        vastConfigured: Boolean(res.body.vastConfigured),
        rolling30DayReservedUsd: Number(res.body.rolling30DayReservedUsd || 0),
        rolling30DayCapUsd: Number(res.body.rolling30DayCapUsd || DEEPINFER_GOVERNANCE_PROFILE.rolling_30d_cap_usd),
      });
      onCanManageChange?.(nextCanManage);
    } catch {
      /* Keep Hive Chat usable if governance status temporarily fails. */
    }
  }, [onCanManageChange]);

  useEffect(() => {
    void loadRuns();
  }, [loadRuns, accountId]);

  const activeRun = useMemo(() => runs.find((r) => ACTIVE_RUN_STATES.has(r.state)) || null, [runs]);
  const reverifiableRun = useMemo(
    () =>
      runs.find(
        (r) =>
          r.outcome === "parity_failed" &&
          Number(r.hosts?.primary?.ranks_received || 0) + Number(r.hosts?.replay?.ranks_received || 0) === 8
      ) || null,
    [runs]
  );

  // Poll every 15s only while a Vast GPU run is actively running or releasing.
  useEffect(() => {
    if (!activeRun) return undefined;
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadRuns();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [activeRun, loadRuns]);

  const fetchQuote = useCallback(async (ceiling) => {
    setBusy("quote");
    setError("");
    try {
      const res = await postJson("/api/hive/governance/runs/quote", {
        spendCeilingUsd: Number(ceiling) || DEEPINFER_GOVERNANCE_PROFILE.default_spend_ceiling_usd,
      });
      if (!res.ok || !res.body?.ok) {
        throw new Error(res.body?.message || res.body?.error || "Could not fetch live Vast 2×4×B200 quote.");
      }
      setQuote(res.body.quote);
      setIdempotencyKey(newIdempotencyKey());
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }, []);

  // When @governance mention triggers the inline bar, pre-fill and auto-fetch the free Vast quote.
  useEffect(() => {
    if (!trigger || !trigger.seq || trigger.seq === lastTriggerSeq.current) return;
    lastTriggerSeq.current = trigger.seq;
    const promptText = String(trigger.prompt || "").trim().slice(0, MAX_QUESTION_CHARS);
    setQuestionText(promptText);
    setTitle(deriveTitle(promptText));
    setReplyToEventId(String(trigger.replyToEventId || ""));
    setQuote(null);
    setError("");
    setNotice("");
    setIdempotencyKey(newIdempotencyKey());
    if (trigger.autoQuote && meta.canManage && meta.vastConfigured) {
      void fetchQuote(spendCeilingUsd);
    }
  }, [trigger, meta.canManage, meta.vastConfigured, fetchQuote, spendCeilingUsd]);

  const handleFileUpload = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      if (!title.trim()) setTitle(file.name.replace(/\.(md|txt)$/i, ""));
      setQuestionText(content.slice(0, MAX_QUESTION_CHARS));
      setIdempotencyKey(newIdempotencyKey());
      setNotice(`Loaded ${file.name} (${content.length.toLocaleString()} chars).`);
      setError("");
    } catch {
      setError("Could not read selected file.");
    } finally {
      event.target.value = "";
    }
  };

  const handleStartRun = async (event) => {
    event.preventDefault();
    if (!quote) {
      setError("Fetch a live Vast.ai 2×4×B200 quote first to confirm pricing and cap.");
      return;
    }
    setBusy("start");
    setError("");
    setNotice("");
    try {
      const res = await postJson("/api/hive/governance/runs", {
        title: (title.trim() || deriveTitle(questionText)).slice(0, 240),
        questionText: questionText.trim(),
        idempotencyKey,
        spendCeilingUsd: Number(spendCeilingUsd) || DEEPINFER_GOVERNANCE_PROFILE.default_spend_ceiling_usd,
        channelId: activeChannelId || HIVE_GROUP_ID,
        ...(replyToEventId ? { replyToEventId } : {}),
        quote,
      });
      if (!res.ok || !res.body?.ok) {
        throw new Error(res.body?.message || res.body?.error || "Could not start Vast GPU run.");
      }
      setQuote(null);
      setTitle("");
      setQuestionText("");
      setReplyToEventId("");
      setIdempotencyKey(newIdempotencyKey());
      onCloseDrawer?.();
      setNotice(`Started ${res.body.run.run_id}. Live updates and the verified 8/8 answer will post directly in Hive Chat.`);
      await loadRuns();
      onChatUpdated?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const handleStopRun = async (runId) => {
    if (!runId) return;
    setBusy(`stop:${runId}`);
    setError("");
    try {
      const res = await postJson(`/api/hive/governance/runs/${encodeURIComponent(runId)}/stop`, {
        reason: "operator_stop",
      });
      if (!res.ok || !res.body?.ok) {
        throw new Error(res.body?.message || res.body?.error || "Could not stop GPU run.");
      }
      setNotice(`Stop requested for ${runId}. Releasing hosts until Vast confirms 0 instances remain.`);
      await loadRuns();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const handleReverify = async (runId) => {
    if (!runId) return;
    setBusy(`reverify:${runId}`);
    setError("");
    setNotice("");
    try {
      const res = await postJson(`/api/hive/governance/runs/${encodeURIComponent(runId)}/reverify`, {
        channelId: activeChannelId || HIVE_GROUP_ID,
        postToChat: true,
      });
      if (!res.ok || !res.body?.ok) {
        throw new Error(res.body?.message || res.body?.error || "Could not re-verify run.");
      }
      setNotice(`Verified 8/8 byte-identical for ${runId} ($0 GPU spend) and posted directly to Hive Chat.`);
      await loadRuns();
      onChatUpdated?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const showDrawer = meta.canManage && drawerOpen;
  if (!activeRun && !showDrawer && !(meta.canManage && reverifiableRun) && !notice && !error) {
    return null;
  }

  return (
    <div className="hgc-gov-wrap" aria-label="Hive Governance live controls">
      {activeRun && (
        <div className="hgc-gov-bar is-active">
          <div className="hgc-gov-bar-main">
            <span className="hgc-gov-pill">{activeRun.state}</span>
            <strong>{activeHeadline(activeRun)}</strong>
            <span className="hgc-gov-meta">
              {activeRun.run_id} · {activeRun.hosts_rented}/2 hosts · {formatUsd(activeRun.quoted_hourly_usd)}/hr · Cap{" "}
              {formatUsd(activeRun.spend_ceiling_usd)}
            </span>
          </div>
          <div className="hgc-gov-actions">
            <button className="hgc-button" onClick={() => onNavigateGovernance?.()} type="button">
              <Landmark size={13} /> Receipts
            </button>
            {meta.canManage && (
              <button
                className="hgc-button hgc-gov-danger"
                disabled={activeRun.state === "releasing" || busy === `stop:${activeRun.run_id}`}
                onClick={() => void handleStopRun(activeRun.run_id)}
                type="button"
              >
                <Square size={13} />
                {activeRun.state === "releasing" || activeRun.state === "stopping" ? "Releasing…" : "Stop GPU Run"}
              </button>
            )}
          </div>
        </div>
      )}

      {meta.canManage && reverifiableRun && !activeRun && (
        <div className="hgc-gov-bar is-reverify">
          <div className="hgc-gov-bar-main">
            <CheckCircle2 size={15} />
            <strong>8/8 B200 rank receipts stored for {reverifiableRun.run_id}</strong>
            <span className="hgc-gov-meta">
              Ready to re-verify ($0 GPU spend), pin to IPFS, and publish directly into Hive Chat.
            </span>
          </div>
          <div className="hgc-gov-actions">
            <button
              className="hgc-button hgc-primary"
              disabled={busy === `reverify:${reverifiableRun.run_id}`}
              onClick={() => void handleReverify(reverifiableRun.run_id)}
              type="button"
            >
              <ShieldCheck size={14} />
              {busy === `reverify:${reverifiableRun.run_id}` ? "Verifying & Posting…" : "Re-verify 8/8 & Post to Chat"}
            </button>
          </div>
        </div>
      )}

      {notice && (
        <div className="hgc-gov-notice" role="status">
          <span>{notice}</span>
          <button aria-label="Dismiss notice" onClick={() => setNotice("")} type="button">
            <X size={13} />
          </button>
        </div>
      )}
      {error && (
        <div className="hgc-gov-error" role="alert">
          <span>{error}</span>
          <button aria-label="Dismiss error" onClick={() => setError("")} type="button">
            <X size={13} />
          </button>
        </div>
      )}

      {showDrawer && (
        <form className="hgc-gov-drawer" onSubmit={handleStartRun}>
          <div className="hgc-gov-drawer-head">
            <div>
              <strong>@governance · Dual 4× B200 DeepInfer Run in Hive Chat</strong>
              <p>
                Posts status and verified 8/8 byte-identical answer right into this Hive Chat thread. Zero funds spent until you click{" "}
                <strong>Start GPU Run</strong>.
              </p>
            </div>
            <div className="hgc-gov-actions">
              <input
                ref={fileInputRef}
                type="file"
                accept=".md,.txt,text/markdown,text/plain"
                style={{ display: "none" }}
                onChange={(e) => void handleFileUpload(e)}
              />
              <button className="hgc-button" onClick={() => fileInputRef.current?.click()} type="button">
                <FileUp size={13} /> Import .md/.txt
              </button>
              <button aria-label="Close governance panel" className="hgc-button" onClick={() => onCloseDrawer?.()} type="button">
                <X size={14} />
              </button>
            </div>
          </div>

          <div className="hgc-gov-grid">
            <label>
              <span>Topic / Session Title</span>
              <input
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  setIdempotencyKey(newIdempotencyKey());
                }}
                required
                maxLength={240}
                placeholder="e.g., Week of Nov 30 Governance Priorities"
              />
            </label>
            <label>
              <span>Spend Cap (USD · max ${DEEPINFER_GOVERNANCE_PROFILE.max_spend_ceiling_usd})</span>
              <input
                type="number"
                min={25}
                max={DEEPINFER_GOVERNANCE_PROFILE.max_spend_ceiling_usd}
                step={5}
                value={spendCeilingUsd}
                onChange={(e) => {
                  setSpendCeilingUsd(e.target.value);
                  setQuote(null);
                }}
              />
            </label>
          </div>

          <label className="hgc-gov-field">
            <span>
              Question &amp; Factual Packet ({questionText.length.toLocaleString()} / {MAX_QUESTION_CHARS.toLocaleString()} chars · live L1 snapshot attached automatically)
            </span>
            <textarea
              rows={5}
              value={questionText}
              onChange={(e) => {
                setQuestionText(e.target.value);
                setIdempotencyKey(newIdempotencyKey());
              }}
              maxLength={MAX_QUESTION_CHARS}
              required
              placeholder="Ask @governance your question or import a full .md brief…"
            />
          </label>

          {quote && (
            <div className="hgc-gov-quote">
              <div className="hgc-gov-quote-top">
                <strong>
                  Live Vast 2× 4× B200 Quote: {formatUsd(quote.combined_hourly_usd)}/hr pair
                </strong>
                <span>
                  Machines #{quote.hosts?.primary?.machine_id} &amp; #{quote.hosts?.replay?.machine_id} · Est. 40m{" "}
                  {formatUsd(quote.estimated_40m_usd)} · Vast balance {formatUsd(quote.available_credit_usd)}
                </span>
              </div>
              {quote.credit_warning && (
                <div className="hgc-gov-warn">
                  <AlertTriangle size={13} /> {quote.credit_warning}
                </div>
              )}
            </div>
          )}

          <div className="hgc-gov-drawer-foot">
            <button
              className="hgc-button"
              disabled={busy === "quote" || !meta.vastConfigured}
              onClick={() => void fetchQuote(spendCeilingUsd)}
              type="button"
            >
              {busy === "quote" ? <RefreshCw size={13} className="hgc-spin" /> : <Server size={13} />}
              {busy === "quote" ? "Quoting Vast…" : quote ? "Refresh Live Quote" : "1. Get Live Vast Quote (Free)"}
            </button>
            <button
              className="hgc-button hgc-primary"
              disabled={!quote || busy === "start" || !meta.vastConfigured || !meta.mutationsEnabled}
              type="submit"
            >
              <ShieldCheck size={14} />
              {busy === "start" ? "Starting Dual-4×B200 Run…" : "2. Start Dual-4×B200 GPU Run"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
