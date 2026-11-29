import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  ExternalLink,
  FileUp,
  Landmark,
  Lock,
  MessageSquare,
  Play,
  RefreshCw,
  Server,
  ShieldCheck,
  Square,
} from "lucide-react";
import { requestJson } from "../../api";
import { DEEPINFER_GOVERNANCE_PROFILE, GOVERNANCE_ENTRY_001 } from "../../../shared/governance-entry001.js";
import "./hive-governance.css";

const IPFS_GATEWAY = "https://pft-ipfs-testnet-clean.fly.dev/ipfs/";
const MAX_QUESTION_CHARS = 18_000;
const ACTIVE_RUN_STATES = new Set(["requested", "renting", "rented", "loading", "running", "verifying", "stopping", "releasing"]);

const postJson = (path, body = {}) =>
  requestJson(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });

function formatDateTime(iso) {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toLocaleString() : iso;
}

function formatNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num.toLocaleString() : "—";
}

function formatUsd(value) {
  const num = Number(value);
  return Number.isFinite(num) ? `$${num.toFixed(2)}` : "—";
}

function shortenHex(value, head = 12, tail = 6) {
  const str = String(value || "").trim();
  if (!str) return "—";
  if (str.length <= head + tail + 3) return str;
  return `${str.slice(0, head)}…${str.slice(-tail)}`;
}

function formatSourceClass(raw) {
  const value = String(raw || "").trim();
  if (!value) return "—";
  const parts = value.split(":");
  if (parts[0] === "vault_bridge" && parts.length >= 4) {
    const kind = parts[1].replaceAll("_", " ");
    const addr = parts[3] ? shortenHex(parts[3], 8, 4) : "";
    return addr ? `${kind} (${addr})` : kind;
  }
  if (value.length > 42) return `${value.slice(0, 38)}…`;
  return value.replaceAll("_", " ");
}

function stateBadgeClass(state, outcome) {
  if (outcome === "verified" && state === "released") return "hgov-state-live";
  if (state === "verified" || state === "running" || state === "rented") return "hgov-state-live";
  if (state === "parity_failed" || state === "failed" || outcome === "parity_failed" || outcome === "failed") {
    return "hgov-state-danger";
  }
  if (["requested", "renting", "loading", "verifying", "stopping", "releasing"].includes(state)) {
    return "hgov-state-closing";
  }
  return "hgov-state-anchored";
}

function stateHeadline(run) {
  if (!run) return "No GPU run in progress";
  const rented = Number(run.hosts_rented || 0);
  const active = Number(run.hosts_active || 0);
  if (run.state === "requested") return "Requested · awaiting Vast acquisition";
  if (run.state === "renting") return `Renting · ${rented} of 2 hosts acquired`;
  if (run.state === "rented") return "Rented · 2 of 2 hosts (8× B200)";
  if (run.state === "loading") return "Loading · DeepInfer & DeepSeek-V4.1-Flash-1017";
  if (run.state === "running") return "Running · 8 batch-invariant B200 GPU ranks";
  if (run.state === "verifying") return "Verifying · cross-host 8-rank byte parity";
  if (run.state === "stopping") return "Stopping · fencing work & requesting teardown";
  if (run.state === "releasing") return `Releasing · ${active || rented} host(s) remaining`;
  if (run.state === "released") {
    if (run.outcome === "verified") return "Released · Verified 8/8 byte-identical";
    if (run.outcome === "parity_failed") return "Released · Parity mismatch (blocked)";
    if (run.outcome === "cancelled") return "Released · Cancelled";
    if (run.outcome === "failed") return "Released · Failed";
    return "Released · 0 Vast hosts active";
  }
  return run.state;
}

function newIdempotencyKey() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `gov-${crypto.randomUUID()}`;
  }
  return `gov-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function CidLink({ cid }) {
  if (!cid) return <span className="hgov-muted">Not pinned</span>;
  if (cid.startsWith("bafklocal")) {
    return (
      <code className="hgov-code" title={cid}>
        {shortenHex(cid, 16, 6)}
      </code>
    );
  }
  return (
    <a className="hgov-link" href={`${IPFS_GATEWAY}${encodeURIComponent(cid)}`} target="_blank" rel="noreferrer" title={cid}>
      <code className="hgov-code">{shortenHex(cid, 16, 6)}</code>
      <ExternalLink size={12} aria-hidden="true" />
    </a>
  );
}

function BriefDocument({ text }) {
  const blocks = useMemo(() => {
    const rawLines = String(text || "").split("\n");
    const out = [];
    let currentList = null;

    const flushList = () => {
      if (currentList && currentList.length) {
        out.push({ type: "list", items: currentList });
      }
      currentList = null;
    };

    for (const rawLine of rawLines) {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        flushList();
        continue;
      }
      if (trimmed.startsWith("## ") || trimmed.startsWith("# ")) {
        flushList();
        const headingText = trimmed.startsWith("## ") ? trimmed.slice(3).trim() : trimmed.slice(2).trim();
        out.push({ type: "heading", text: headingText });
      } else if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
        if (!currentList) currentList = [];
        currentList.push(trimmed.slice(2).trim());
      } else {
        flushList();
        out.push({ type: "paragraph", text: trimmed });
      }
    }
    flushList();
    return out;
  }, [text]);

  if (!blocks.length) {
    return <p className="hgov-muted">No text recorded.</p>;
  }

  return (
    <div className="hgov-brief-doc">
      {blocks.map((block, index) => {
        if (block.type === "heading") return <h4 key={index}>{block.text}</h4>;
        if (block.type === "list") {
          return (
            <ul key={index}>
              {block.items.map((item, itemIdx) => (
                <li key={itemIdx}>{item}</li>
              ))}
            </ul>
          );
        }
        return <p key={index}>{block.text}</p>;
      })}
    </div>
  );
}

function TelemetryPanel({ snapshot }) {
  if (!snapshot) return null;
  const telemetry = snapshot.telemetry || null;
  const navProfiles = Array.isArray(telemetry?.nav_profiles) ? telemetry.nav_profiles : [];
  const activeNavCount = navProfiles.filter((item) => item && item.halted !== true).length;
  const storage = telemetry?.storage || null;
  const tn = telemetry?.tasknode_metrics || null;
  const blockHeight = snapshot.finalized_block_height ?? snapshot.finalizedBlockHeight ?? 0;
  const blockHash = snapshot.finalized_block_hash || snapshot.finalizedBlockHash || "";
  const validators = snapshot.active_validator_count ?? snapshot.activeValidatorCount ?? 0;
  const chainId = snapshot.chain_id || snapshot.chainId || "—";
  const hasTechDetails = Boolean(blockHash || telemetry?.state_root || telemetry?.build_git_revision || storage || navProfiles.length);

  return (
    <div className="hgov-telemetry">
      <div className="hgov-kpi-grid">
        <div className="hgov-kpi">
          <span className="hgov-kpi-label">Ledger Height</span>
          <strong className="hgov-kpi-value">{formatNumber(blockHeight)}</strong>
          <span className="hgov-kpi-sub">{chainId}</span>
        </div>
        <div className="hgov-kpi">
          <span className="hgov-kpi-label">Validators</span>
          <strong className="hgov-kpi-value">{formatNumber(validators)}</strong>
          <span className="hgov-kpi-sub">active on network</span>
        </div>
        <div className="hgov-kpi">
          <span className="hgov-kpi-label">NAVCoins</span>
          <strong className="hgov-kpi-value">
            {navProfiles.length > 0 ? `${activeNavCount} active` : snapshot.navcoin_supply_summary || snapshot.navcoinSupplySummary || "—"}
          </strong>
          <span className="hgov-kpi-sub">{navProfiles.length > 0 ? `of ${navProfiles.length} registered` : "on-chain profiles"}</span>
        </div>
        {tn && Number.isFinite(tn.hive_members) && (
          <div className="hgov-kpi">
            <span className="hgov-kpi-label">Hive Members</span>
            <strong className="hgov-kpi-value">{formatNumber(tn.hive_members)}</strong>
            <span className="hgov-kpi-sub">verified handles</span>
          </div>
        )}
        {tn && Number.isFinite(tn.active_network_projects) && (
          <div className="hgov-kpi">
            <span className="hgov-kpi-label">Active Projects</span>
            <strong className="hgov-kpi-value">{formatNumber(tn.active_network_projects)}</strong>
            <span className="hgov-kpi-sub">Task Node</span>
          </div>
        )}
      </div>

      {hasTechDetails && (
        <details className="hgov-details">
          <summary>
            Chain Proof &amp; On-Chain NAVCoin Profiles
            {navProfiles.length > 0 ? ` (${navProfiles.length})` : ""}
          </summary>
          <div className="hgov-tech-grid">
            {blockHash && (
              <div className="hgov-tech-item">
                <span>Block Tip Hash</span>
                <code className="hgov-code" title={blockHash}>{shortenHex(blockHash, 14, 8)}</code>
              </div>
            )}
            {telemetry?.state_root && (
              <div className="hgov-tech-item">
                <span>State Root</span>
                <code className="hgov-code" title={telemetry.state_root}>{shortenHex(telemetry.state_root, 14, 8)}</code>
              </div>
            )}
            {telemetry?.build_git_revision && (
              <div className="hgov-tech-item">
                <span>Node Build</span>
                <div>
                  <code className="hgov-code">{telemetry.build_git_revision}</code>{" "}
                  <span className="hgov-muted">({telemetry.deployment_manifest_verified ? "manifest verified" : "unverified"})</span>
                </div>
              </div>
            )}
            {storage && (
              <div className="hgov-tech-item">
                <span>State Storage</span>
                <div>
                  <code className="hgov-code">{storage.backend || "redb"}</code>{" "}
                  <span className="hgov-muted">
                    · {formatNumber(storage.ordered_batch_count)} batches · {formatNumber(storage.full_history_scans)} full scans
                  </span>
                </div>
              </div>
            )}
          </div>
          {navProfiles.length > 0 && (
            <div className="hgov-table-wrap">
              <table className="hgov-table">
                <thead>
                  <tr>
                    <th>Asset ID</th>
                    <th>Reserve Source</th>
                    <th>Verifier</th>
                    <th>Epoch</th>
                    <th>NAV / Unit</th>
                    <th>State</th>
                  </tr>
                </thead>
                <tbody>
                  {navProfiles.map((prof) => (
                    <tr key={prof.asset_id}>
                      <td><code className="hgov-code" title={prof.asset_id}>{shortenHex(prof.asset_id, 10, 4)}</code></td>
                      <td className="hgov-cell-source" title={prof.source_class || ""}>{formatSourceClass(prof.source_class)}</td>
                      <td><code className="hgov-code">{prof.verifier_kind || "—"}</code></td>
                      <td>{formatNumber(prof.finalized_epoch)}</td>
                      <td><code className="hgov-code">{formatNumber(prof.nav_per_unit)}</code></td>
                      <td>
                        <span className={`hgov-badge ${prof.halted ? "hgov-state-closing" : "hgov-state-live"}`}>
                          {prof.halted ? "halted" : "active"}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </details>
      )}
    </div>
  );
}

function Entry001Card({ entry }) {
  const e = entry || GOVERNANCE_ENTRY_001;
  return (
    <div className="hgov-card">
      <div className="hgov-card-head">
        <div>
          <div className="hgov-list-top" style={{ justifyContent: "flex-start" }}>
            <span className="hgov-badge hgov-state-live">Verified Historical Baseline</span>
            <span className="hgov-muted">{formatDateTime(e.date_utc)}</span>
          </div>
          <h2>{e.title}</h2>
          <p className="hgov-card-sub">
            Operator <code className="hgov-code">{e.operator}</code> · Model <code className="hgov-code">{e.model_id}</code> ·{" "}
            {e.exchanges} exchanges · {e.chained_runs} chained runs · {e.rank_receipts} rank receipts across {e.hosts_used} hosts ({e.gpus_used}× B200)
          </p>
        </div>
      </div>

      <div className="hgov-provenance">
        <span>Model Rev: <code className="hgov-code" title={e.model_revision}>{shortenHex(e.model_revision, 12, 4)}</code></span>
        <span>Head SHA-256: <code className="hgov-code" title={e.head_entry_sha256}>{shortenHex(e.head_entry_sha256, 12, 4)}</code></span>
        <span>Archive ZIP SHA-256: <code className="hgov-code" title={e.archive_zip_sha256}>{shortenHex(e.archive_zip_sha256, 12, 4)}</code></span>
        <span>Prior Head: <code className="hgov-code" title={e.prior_head_sha256}>{shortenHex(e.prior_head_sha256, 12, 4)}</code></span>
      </div>

      <section className="hgov-section">
        <h3>Five Recorded Actions &amp; Nov 18 Evidence Review</h3>
        <div className="hgov-decisions">
          {(e.actions || []).map((act) => (
            <div key={act.id} className="hgov-decision-card">
              <div className="hgov-list-top">
                <strong>{act.title}</strong>
                <span className={`hgov-badge ${act.verdict === "partial" ? "hgov-state-closing" : "hgov-state-anchored"}`}>
                  {act.verdict}
                </span>
              </div>
              <p>{act.finding}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="hgov-section">
        <h3>Run 18 Byte-Parity Qualification Reference</h3>
        <div className="hgov-tech-grid">
          <div className="hgov-tech-item">
            <span>Prompt SHA-256</span>
            <code className="hgov-code" title={e.run_18_reference?.prompt_sha256}>{shortenHex(e.run_18_reference?.prompt_sha256, 14, 8)}</code>
          </div>
          <div className="hgov-tech-item">
            <span>Output Token Digest</span>
            <code className="hgov-code" title={e.run_18_reference?.output_token_digest}>{shortenHex(e.run_18_reference?.output_token_digest, 14, 8)}</code>
          </div>
          <div className="hgov-tech-item">
            <span>Raw Output SHA-256</span>
            <code className="hgov-code" title={e.run_18_reference?.raw_output_sha256}>{shortenHex(e.run_18_reference?.raw_output_sha256, 14, 8)}</code>
          </div>
          <div className="hgov-tech-item">
            <span>Decode Settings</span>
            <span>{formatNumber(e.run_18_reference?.output_tokens)} tokens · seed 438916795 · temp 0.00001</span>
          </div>
        </div>
      </section>
    </div>
  );
}

export function HiveGovernanceView({ accountId, navigateToView, onLoginRequired }) {
  const [runs, setRuns] = useState([]);
  const [selectedId, setSelectedId] = useState("entry-001");
  const [detail, setDetail] = useState(null);
  const [entry001, setEntry001] = useState(GOVERNANCE_ENTRY_001);
  const [profile, setProfile] = useState(DEEPINFER_GOVERNANCE_PROFILE);
  const [meta, setMeta] = useState({
    canManage: false,
    mutationsEnabled: false,
    vastConfigured: false,
    ipfsConfigured: false,
    rolling30DayReservedUsd: 0,
    rolling30DayCapUsd: DEEPINFER_GOVERNANCE_PROFILE.rolling_30d_cap_usd,
  });
  const [liveSnapshot, setLiveSnapshot] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [showComposer, setShowComposer] = useState(false);

  // Blank composer — NEVER auto-filled with hardcoded text.
  const [title, setTitle] = useState("");
  const [questionText, setQuestionText] = useState("");
  const [spendCeilingUsd, setSpendCeilingUsd] = useState(DEEPINFER_GOVERNANCE_PROFILE.default_spend_ceiling_usd);
  const [quote, setQuote] = useState(null);
  const [idempotencyKey, setIdempotencyKey] = useState(() => newIdempotencyKey());
  const fileInputRef = useRef(null);

  const loadRuns = useCallback(async ({ withSnapshot = false, silent = false } = {}) => {
    if (!silent) setLoading(true);
    try {
      const suffix = withSnapshot ? "?snapshot=preview" : "";
      const res = await requestJson(`/api/hive/governance/runs${suffix}`, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok || !res.body?.ok) throw new Error(res.body?.message || "Could not load governance runs.");
      const list = res.body.runs || [];
      setRuns(list);
      if (res.body.entry001) setEntry001(res.body.entry001);
      if (res.body.profile) setProfile(res.body.profile);
      setMeta({
        canManage: Boolean(res.body.canManage),
        mutationsEnabled: Boolean(res.body.mutationsEnabled),
        vastConfigured: Boolean(res.body.vastConfigured),
        ipfsConfigured: Boolean(res.body.ipfsConfigured),
        rolling30DayReservedUsd: Number(res.body.rolling30DayReservedUsd || 0),
        rolling30DayCapUsd: Number(res.body.rolling30DayCapUsd || DEEPINFER_GOVERNANCE_PROFILE.rolling_30d_cap_usd),
      });
      if (res.body.liveSnapshot) setLiveSnapshot(res.body.liveSnapshot);
      setSelectedId((prev) => {
        if (prev && (prev === "entry-001" || list.some((r) => r.run_id === prev))) return prev;
        return list[0]?.run_id || "entry-001";
      });
    } catch (err) {
      if (!silent) setError(err.message);
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  const loadRunDetail = useCallback(async (runId) => {
    if (!runId || runId === "entry-001") {
      setDetail(null);
      return;
    }
    try {
      const res = await requestJson(`/api/hive/governance/runs/${encodeURIComponent(runId)}`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok || !res.body?.ok) throw new Error(res.body?.message || "Could not load run details.");
      setDetail({ run: res.body.run, events: res.body.events || [] });
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    void loadRuns({ withSnapshot: true });
  }, [loadRuns, accountId]);

  useEffect(() => {
    void loadRunDetail(selectedId);
  }, [selectedId, loadRunDetail]);

  const activeRun = useMemo(() => runs.find((r) => ACTIVE_RUN_STATES.has(r.state)) || null, [runs]);

  // Auto-poll every 15 seconds while any Vast GPU run is active or releasing.
  useEffect(() => {
    if (!activeRun) return undefined;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void loadRuns({ silent: true });
      if (selectedId && selectedId !== "entry-001") {
        void loadRunDetail(selectedId);
      }
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [activeRun, selectedId, loadRuns, loadRunDetail]);

  const handleFileUpload = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      if (!title.trim()) {
        setTitle(file.name.replace(/\.(md|txt)$/i, ""));
      }
      setQuestionText(content.slice(0, MAX_QUESTION_CHARS));
      setQuote(null);
      setIdempotencyKey(newIdempotencyKey());
      setNotice(`Loaded ${file.name} (${content.length.toLocaleString()} chars). Review and get a live Vast quote when ready.`);
      setError("");
    } catch {
      setError("Could not read selected file.");
    } finally {
      event.target.value = "";
    }
  };

  const handleQuote = async () => {
    setBusy("quote");
    setError("");
    setNotice("");
    try {
      const res = await postJson("/api/hive/governance/runs/quote", {
        spendCeilingUsd: Number(spendCeilingUsd) || DEEPINFER_GOVERNANCE_PROFILE.default_spend_ceiling_usd,
      });
      if (!res.ok || !res.body?.ok) throw new Error(res.body?.message || res.body?.error || "Could not fetch live Vast quote.");
      setQuote(res.body.quote);
      setIdempotencyKey(newIdempotencyKey());
      setNotice(
        `Live Vast quote fetched: $${Number(res.body.quote.combined_hourly_usd).toFixed(2)}/hr for 2 distinct 4× B200 hosts. No funds spent until you click Start GPU Run.`
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const handleStartGpuRun = async (event) => {
    event.preventDefault();
    if (!quote) {
      setError("Fetch a live Vast.ai 2×4×B200 quote first so you can review exact pricing and caps.");
      return;
    }
    setBusy("start");
    setError("");
    setNotice("");
    try {
      const res = await postJson("/api/hive/governance/runs", {
        title: title.trim(),
        questionText: questionText.trim(),
        idempotencyKey,
        spendCeilingUsd: Number(spendCeilingUsd) || DEEPINFER_GOVERNANCE_PROFILE.default_spend_ceiling_usd,
        quote,
        ...(liveSnapshot?.live ? { snapshotInput: liveSnapshot } : {}),
      });
      if (!res.ok || !res.body?.ok) throw new Error(res.body?.message || res.body?.error || "Could not start Vast GPU run.");
      const created = res.body.run;
      setShowComposer(false);
      setQuote(null);
      setTitle("");
      setQuestionText("");
      setIdempotencyKey(newIdempotencyKey());
      setNotice(`Started dual-4×B200 DeepInfer run ${created.run_id}. Watch live acquisition below or click Stop GPU Run at any time.`);
      await loadRuns({ silent: true });
      if (created?.run_id) {
        setSelectedId(created.run_id);
        await loadRunDetail(created.run_id);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const handleStopGpuRun = async (runId) => {
    if (!runId) return;
    setBusy(`stop:${runId}`);
    setError("");
    setNotice("");
    try {
      const res = await postJson(`/api/hive/governance/runs/${encodeURIComponent(runId)}/stop`, {
        reason: "operator_stop",
      });
      if (!res.ok || !res.body?.ok) throw new Error(res.body?.message || res.body?.error || "Could not stop GPU run.");
      setNotice(`Stop requested for ${runId}. Teardown will continue until Vast confirms 0 owned instances remain.`);
      await loadRuns({ silent: true });
      if (selectedId === runId) await loadRunDetail(runId);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const handleReverifyRun = async (runId) => {
    if (!runId) return;
    setBusy(`reverify:${runId}`);
    setError("");
    setNotice("");
    try {
      const res = await postJson(`/api/hive/governance/runs/${encodeURIComponent(runId)}/reverify`, {
        postToChat: true,
      });
      if (!res.ok || !res.body?.ok) throw new Error(res.body?.message || res.body?.error || "Could not re-verify run.");
      setNotice(`Verified 8/8 byte-identical for ${runId} ($0 GPU spend), pinned IPFS bundle, and posted to Hive Chat.`);
      await loadRuns({ silent: true });
      if (selectedId === runId) await loadRunDetail(runId);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const downloadBundle = async (runId) => {
    if (!runId || runId === "entry-001") return;
    setBusy("bundle");
    try {
      const res = await requestJson(`/api/hive/governance/runs/${encodeURIComponent(runId)}?format=bundle`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok || !res.body?.ok) throw new Error("Could not export verification bundle.");
      const blob = new Blob([JSON.stringify(res.body.bundle, null, 2)], { type: "application/json" });
      const href = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = href;
      link.download = `${runId}-deepinfer-bundle.json`;
      link.click();
      URL.revokeObjectURL(href);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const selectedRun = detail?.run || null;
  const selectedEvents = detail?.events || [];

  return (
    <div className="route-scroll hgov-route">
      <div className="hgov-shell">
        <header className="hgov-header">
          <div className="hgov-title-block">
            <div className="hgov-kicker">
              <Landmark size={13} aria-hidden="true" />
              <span>Reproducible Governance · DeepInfer 2× 4× B200</span>
            </div>
            <h1>Hive Governance</h1>
            <p>
              Byte-identical governance decisions executed on two independent 4× NVIDIA B200 Vast.ai hosts running pinned{" "}
              <code className="hgov-code">{profile.model_id}</code> with <code className="hgov-code">DEEPINFER_BATCH_INVARIANT=1</code>{" "}
              and 8 per-GPU rank receipts.
            </p>
          </div>
          <div className="hgov-header-actions">
            <button
              className="hgov-btn"
              onClick={() => void loadRuns({ withSnapshot: true })}
              disabled={loading}
              type="button"
            >
              <RefreshCw size={14} aria-hidden="true" className={loading ? "hgov-spin" : undefined} />
              Refresh
            </button>
            <button className="hgov-btn" onClick={() => navigateToView?.("hive-chat")} type="button">
              <MessageSquare size={14} aria-hidden="true" /> Hive Chat
            </button>
            {meta.canManage && (
              <button
                className="hgov-btn hgov-btn-primary"
                onClick={() => setShowComposer((v) => !v)}
                type="button"
              >
                <Play size={14} aria-hidden="true" />
                {showComposer ? "Hide Ask Governance" : "Ask Governance (Vast 2×4×B200)"}
              </button>
            )}
            {!accountId && (
              <button className="hgov-btn hgov-btn-primary" onClick={onLoginRequired} type="button">
                Sign in
              </button>
            )}
          </div>
        </header>

        {/* Always-visible Governance Run Status Bar */}
        <section className={`hgov-status-bar ${activeRun ? "is-active" : "is-idle"}`}>
          <div className="hgov-status-main">
            <div className="hgov-list-top" style={{ justifyContent: "flex-start", marginBottom: 4 }}>
              <span className={`hgov-badge ${activeRun ? stateBadgeClass(activeRun.state, activeRun.outcome) : "hgov-state-anchored"}`}>
                {activeRun ? activeRun.state : "Idle"}
              </span>
              <strong>{activeRun ? stateHeadline(activeRun) : "No Vast GPU run currently in progress"}</strong>
            </div>
            <p className="hgov-card-sub">
              {activeRun ? (
                <>
                  Run <code className="hgov-code">{activeRun.run_id}</code> · {activeRun.hosts_rented}/2 hosts rented ·{" "}
                  {formatUsd(activeRun.quoted_hourly_usd)}/hr quoted · Cap {formatUsd(activeRun.spend_ceiling_usd)} ·{" "}
                  Deadline {formatDateTime(activeRun.deadline_at)}
                </>
              ) : (
                <>
                  0 Vast GPU hosts active · {runs.length} recorded run{runs.length === 1 ? "" : "s"} + Entry 001 baseline ·
                  30-day compute budget: {formatUsd(meta.rolling30DayReservedUsd)} / {formatUsd(meta.rolling30DayCapUsd)}
                </>
              )}
            </p>
          </div>
          {activeRun && (
            <div className="hgov-inline-actions">
              <button className="hgov-btn" onClick={() => setSelectedId(activeRun.run_id)} type="button">
                Inspect Run
              </button>
              {meta.canManage && (
                <button
                  className="hgov-btn hgov-btn-danger"
                  disabled={activeRun.state === "releasing" || busy === `stop:${activeRun.run_id}`}
                  onClick={() => void handleStopGpuRun(activeRun.run_id)}
                  type="button"
                >
                  <Square size={14} aria-hidden="true" />
                  {activeRun.state === "releasing" || activeRun.state === "stopping" ? "Releasing Hosts…" : "Stop GPU Run"}
                </button>
              )}
            </div>
          )}
        </section>

        {error && (
          <div className="hgov-banner hgov-banner-error" role="alert">
            {error}
          </div>
        )}
        {notice && (
          <div className="hgov-banner hgov-banner-ok" role="status">
            {notice}
          </div>
        )}

        {/* Operator Composer: Blank by default, explicit 2-step Quote -> Start GPU Run */}
        {meta.canManage && showComposer && (
          <section className="hgov-card">
            <div className="hgov-card-head">
              <div>
                <h2>Ask Governance · Dual 4× B200 DeepInfer Run</h2>
                <p className="hgov-card-sub">
                  Nothing is pre-filled or spent until you fetch a live Vast quote and explicitly click <strong>Start GPU Run</strong>.
                </p>
              </div>
              <div className="hgov-inline-actions">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".md,.txt,text/markdown,text/plain"
                  style={{ display: "none" }}
                  onChange={(e) => void handleFileUpload(e)}
                />
                <button className="hgov-btn" onClick={() => fileInputRef.current?.click()} type="button">
                  <FileUp size={14} aria-hidden="true" /> Import .md / .txt
                </button>
              </div>
            </div>

            {!meta.vastConfigured && (
              <p className="hgov-warn">
                <Lock size={14} aria-hidden="true" /> Server env <code className="hgov-code">VAST_API_KEY</code> is not configured yet; live Vast quoting and GPU rental are unavailable.
              </p>
            )}
            {!meta.mutationsEnabled && (
              <p className="hgov-warn">
                <Lock size={14} aria-hidden="true" /> Governance mutations are disabled on this server.
              </p>
            )}

            <div className="hgov-mandate-box">
              <Cpu size={16} aria-hidden="true" />
              <div>
                <strong>Pinned Reproducible Profile:</strong>{" "}
                <code className="hgov-code">{profile.model_id}</code> @{" "}
                <code className="hgov-code">{shortenHex(profile.model_revision, 12, 4)}</code> on{" "}
                <code className="hgov-code">{profile.prebuilt_id}</code> ({profile.hosts_required} distinct physical Vast hosts ×{" "}
                {profile.gpus_per_host} B200 GPUs = {profile.total_ranks} ranks, <code className="hgov-code">seed={profile.seed}</code>).
                The answer is published <strong>only</strong> if all 8 GPU ranks across both machines return byte-identical tokens and raw output bytes.
              </div>
            </div>

            <form className="hgov-form" onSubmit={handleStartGpuRun}>
              <div className="hgov-grid-2">
                <label>
                  <span>Decision / Session Title</span>
                  <input
                    value={title}
                    onChange={(e) => {
                      setTitle(e.target.value);
                      setIdempotencyKey(newIdempotencyKey());
                    }}
                    required
                    maxLength={240}
                    placeholder="e.g., Post Fiat Q4 Protocol Priorities & Migration Sequencing"
                  />
                </label>
                <label>
                  <span>Spend Ceiling (USD · max ${profile.max_spend_ceiling_usd}, uncapped forbidden)</span>
                  <input
                    type="number"
                    min={25}
                    max={profile.max_spend_ceiling_usd}
                    step={5}
                    value={spendCeilingUsd}
                    onChange={(e) => {
                      setSpendCeilingUsd(e.target.value);
                      setQuote(null);
                    }}
                  />
                </label>
              </div>

              <label>
                <div className="hgov-label-row">
                  <span>Factual Evidence &amp; Governance Question</span>
                  <span className="hgov-field-hint">
                    {formatNumber(questionText.length)} / {formatNumber(MAX_QUESTION_CHARS)} chars · live Post Fiat L1 snapshot attached automatically
                  </span>
                </div>
                <textarea
                  rows={14}
                  value={questionText}
                  onChange={(e) => {
                    setQuestionText(e.target.value);
                    setIdempotencyKey(newIdempotencyKey());
                  }}
                  maxLength={MAX_QUESTION_CHARS}
                  required
                  placeholder="Paste or import your dated status update, evidence facts, and governance question here…"
                />
              </label>

              {quote && (
                <div className="hgov-quote-box">
                  <div className="hgov-card-head" style={{ marginBottom: 10 }}>
                    <div>
                      <h3 style={{ margin: 0 }}>Live Vast.ai 2× 4× B200 Quote</h3>
                      <p className="hgov-card-sub">
                        Expires {formatDateTime(quote.quote_expires_at_utc)} · Vast balance: <strong>{formatUsd(quote.available_credit_usd)}</strong>
                      </p>
                    </div>
                    <span className="hgov-badge hgov-state-live">{formatUsd(quote.combined_hourly_usd)}/hr pair</span>
                  </div>

                  {quote.credit_warning && (
                    <p className="hgov-warn">
                      <AlertTriangle size={14} aria-hidden="true" /> {quote.credit_warning}
                    </p>
                  )}

                  <div className="hgov-grid-2">
                    {["primary", "replay"].map((role) => {
                      const h = quote.hosts?.[role];
                      return (
                        <div key={role} className="hgov-kpi">
                          <span className="hgov-kpi-label">{role} host · 4× {h?.gpu_name || "B200"}</span>
                          <strong className="hgov-kpi-value">{formatUsd(h?.effective_dph_usd)}/hr</strong>
                          <span className="hgov-kpi-sub">
                            Machine #{h?.machine_id} · {h?.cpu_ram_gb} GB RAM · CUDA {h?.cuda_max_good} · {formatNumber(h?.inet_down_mbps)} Mbps
                          </span>
                        </div>
                      );
                    })}
                  </div>

                  <div className="hgov-provenance" style={{ marginTop: 10, marginBottom: 0 }}>
                    <span>Est. 40-min run: <strong>{formatUsd(quote.estimated_40m_usd)}</strong></span>
                    <span>Spend cap: <strong>{formatUsd(quote.spend_ceiling_usd)}</strong></span>
                    <span>Max lease: <strong>{quote.lease_hours}h</strong></span>
                    <span>Idempotency key: <code className="hgov-code">{shortenHex(idempotencyKey, 12, 4)}</code></span>
                  </div>
                </div>
              )}

              <div className="hgov-form-footer">
                <button
                  className="hgov-btn"
                  disabled={busy === "quote" || !meta.vastConfigured}
                  onClick={() => void handleQuote()}
                  type="button"
                >
                  <Server size={14} aria-hidden="true" />
                  {busy === "quote" ? "Querying Vast.ai…" : quote ? "Refresh Live Vast Quote" : "1. Get Live Vast 2×4×B200 Quote (Free)"}
                </button>
                <button
                  className="hgov-btn hgov-btn-primary"
                  disabled={!quote || busy === "start" || !meta.vastConfigured || !meta.mutationsEnabled}
                  type="submit"
                >
                  <ShieldCheck size={15} aria-hidden="true" />
                  {busy === "start" ? "Starting Dual-4×B200 Run…" : "2. Start Dual-4×B200 GPU Run"}
                </button>
              </div>
            </form>
          </section>
        )}

        {liveSnapshot && (
          <section className="hgov-card">
            <div className="hgov-card-head">
              <div>
                <h2>Live Protocol Snapshot</h2>
                <p className="hgov-card-sub">Single-block telemetry pinned into every governance run packet.</p>
              </div>
              <span className="hgov-badge hgov-state-live">Live Chain State</span>
            </div>
            <TelemetryPanel snapshot={liveSnapshot} />
          </section>
        )}

        <div className="hgov-layout">
          <aside className="hgov-sidebar">
            <h2>Verified Governance Archive ({runs.length + 1})</h2>
            <div className="hgov-list">
              {runs.map((item) => (
                <button
                  key={item.run_id}
                  className={`hgov-list-item ${item.run_id === selectedId ? "is-selected" : ""}`}
                  onClick={() => setSelectedId(item.run_id)}
                  type="button"
                >
                  <div className="hgov-list-top">
                    <strong>{shortenHex(item.run_id, 14, 4)}</strong>
                    <span className={`hgov-badge ${stateBadgeClass(item.state, item.outcome)}`}>
                      {item.outcome === "verified" ? "verified" : item.state}
                    </span>
                  </div>
                  <div className="hgov-list-title">{item.title}</div>
                  <small>
                    {formatDateTime(item.created_at)} · {formatUsd(item.quoted_hourly_usd)}/hr
                  </small>
                </button>
              ))}

              <button
                className={`hgov-list-item ${selectedId === "entry-001" ? "is-selected" : ""}`}
                onClick={() => setSelectedId("entry-001")}
                type="button"
              >
                <div className="hgov-list-top">
                  <strong>Entry 001</strong>
                  <span className="hgov-badge hgov-state-live">verified</span>
                </div>
                <div className="hgov-list-title">Network priorities, decided by replayable judgment</div>
                <small>Nov 9, 2026 · 88 rank receipts · 2× 4× B200</small>
              </button>
            </div>
          </aside>

          <main className="hgov-detail">
            {selectedId === "entry-001" || !selectedRun ? (
              <Entry001Card entry={entry001} />
            ) : (
              <div className="hgov-card">
                <div className="hgov-card-head">
                  <div>
                    <div className="hgov-list-top" style={{ justifyContent: "flex-start" }}>
                      <span className={`hgov-badge ${stateBadgeClass(selectedRun.state, selectedRun.outcome)}`}>
                        {selectedRun.outcome === "verified" && selectedRun.state === "released" ? "verified · released" : selectedRun.state}
                      </span>
                      <span className="hgov-muted">{formatDateTime(selectedRun.created_at)}</span>
                    </div>
                    <h2>{selectedRun.title}</h2>
                    <p className="hgov-card-sub">
                      Run <code className="hgov-code">{selectedRun.run_id}</code> · <code className="hgov-code">{selectedRun.model_id}</code> @{" "}
                      <code className="hgov-code">{shortenHex(selectedRun.model_revision, 10, 4)}</code>
                    </p>
                  </div>
                  <div className="hgov-inline-actions">
                    {meta.canManage && ACTIVE_RUN_STATES.has(selectedRun.state) && (
                      <button
                        className="hgov-btn hgov-btn-danger"
                        disabled={selectedRun.state === "releasing" || busy === `stop:${selectedRun.run_id}`}
                        onClick={() => void handleStopGpuRun(selectedRun.run_id)}
                        type="button"
                      >
                        <Square size={14} aria-hidden="true" />
                        {selectedRun.state === "releasing" ? "Releasing…" : "Stop GPU Run"}
                      </button>
                    )}
                    {meta.canManage &&
                      selectedRun.outcome === "parity_failed" &&
                      Number(selectedRun.hosts?.primary?.ranks_received || 0) +
                        Number(selectedRun.hosts?.replay?.ranks_received || 0) ===
                        8 && (
                        <button
                          className="hgov-btn hgov-btn-primary"
                          disabled={busy === `reverify:${selectedRun.run_id}`}
                          onClick={() => void handleReverifyRun(selectedRun.run_id)}
                          type="button"
                        >
                          <ShieldCheck size={14} aria-hidden="true" />
                          {busy === `reverify:${selectedRun.run_id}` ? "Verifying…" : "Re-verify 8/8 & Post to Hive Chat"}
                        </button>
                      )}
                    <button
                      className="hgov-btn"
                      onClick={() => void downloadBundle(selectedRun.run_id)}
                      disabled={busy === "bundle"}
                      type="button"
                    >
                      <Download size={14} aria-hidden="true" /> Download Bundle
                    </button>
                  </div>
                </div>

                {selectedRun.public_reason && (
                  <p className="hgov-muted" style={{ marginTop: 0 }}>{selectedRun.public_reason}</p>
                )}

                {/* Dual-host status cards */}
                <div className="hgov-grid-2" style={{ marginBottom: 14 }}>
                  {["primary", "replay"].map((role) => {
                    const h = selectedRun.hosts?.[role] || {};
                    return (
                      <div key={role} className="hgov-kpi">
                        <span className="hgov-kpi-label">{role} host · 4× {h.gpu_name || "B200"}</span>
                        <strong className="hgov-kpi-value">{h.stage || "pending"}</strong>
                        <span className="hgov-kpi-sub">
                          Machine #{h.machine_id || "—"} · {h.ranks_received || 0}/4 rank receipts ·{" "}
                          {h.released ? "released" : h.active ? "active on Vast" : h.leased ? "leased" : "not leased"}
                        </span>
                      </div>
                    );
                  })}
                </div>

                {/* Live Rental Timeline */}
                <section className="hgov-section">
                  <h3>Live Rental &amp; Verification Timeline</h3>
                  {selectedEvents.length === 0 ? (
                    <p className="hgov-muted">No events recorded yet.</p>
                  ) : (
                    <ol className="hgov-timeline">
                      {selectedEvents.map((ev) => (
                        <li key={ev.seq} className="hgov-timeline-item">
                          <span className="hgov-timeline-seq">#{ev.seq}</span>
                          <div className="hgov-timeline-body">
                            <div>
                              <span className={`hgov-badge ${stateBadgeClass(ev.state, "")}`} style={{ marginRight: 8 }}>
                                {ev.state}
                              </span>
                              <strong>{ev.summary}</strong>
                            </div>
                            <small className="hgov-muted">{formatDateTime(ev.created_at)}</small>
                          </div>
                        </li>
                      ))}
                    </ol>
                  )}
                </section>

                {/* Verified Answer */}
                {selectedRun.outcome === "verified" && selectedRun.answer_text && (
                  <section className="hgov-section">
                    <div className="hgov-card-head">
                      <h3>Verified Governance Answer</h3>
                      <span className="hgov-badge hgov-state-live">
                        <CheckCircle2 size={12} aria-hidden="true" /> 8/8 GPU Ranks Byte-Identical
                      </span>
                    </div>
                    <BriefDocument text={selectedRun.answer_text} />
                  </section>
                )}

                {/* Cryptographic Parity & IPFS Provenance */}
                <section className="hgov-section">
                  <h3>8-Rank Cryptographic Receipts &amp; IPFS Artifacts</h3>
                  <div className="hgov-cid-grid">
                    <div className="hgov-cid-item">
                      <span>Frozen Packet IPFS</span>
                      <CidLink cid={selectedRun.packet_cid} />
                    </div>
                    <div className="hgov-cid-item">
                      <span>Snapshot IPFS</span>
                      <CidLink cid={selectedRun.snapshot_cid} />
                    </div>
                    <div className="hgov-cid-item">
                      <span>Verified Bundle IPFS</span>
                      <CidLink cid={selectedRun.bundle_cid} />
                    </div>
                    <div className="hgov-cid-item">
                      <span>Entry Chain Head</span>
                      <code className="hgov-code" title={selectedRun.entry_sha256 || ""}>
                        {shortenHex(selectedRun.entry_sha256, 12, 6)}
                      </code>
                    </div>
                  </div>
                  {selectedRun.verification?.rank_output_token_hashes && (
                    <div className="hgov-table-wrap">
                      <table className="hgov-table">
                        <thead>
                          <tr>
                            <th>Host Rank</th>
                            <th>Output Token IDs SHA-256</th>
                          </tr>
                        </thead>
                        <tbody>
                          {Object.entries(selectedRun.verification.rank_output_token_hashes).map(([key, hash]) => (
                            <tr key={key}>
                              <td><strong>{key}</strong></td>
                              <td><code className="hgov-code" title={hash}>{hash}</code></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>

                {/* Frozen Question & Evidence */}
                <section className="hgov-section">
                  <h3>Frozen Operator Question &amp; Evidence</h3>
                  <BriefDocument text={selectedRun.question_text} />
                </section>
              </div>
            )}
          </main>
        </div>
      </div>
    </div>
  );
}
