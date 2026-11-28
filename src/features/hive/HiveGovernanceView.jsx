import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  Clock,
  Cpu,
  Download,
  ExternalLink,
  FileText,
  Landmark,
  Lock,
  MessageSquare,
  Play,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Square,
} from "lucide-react";
import { requestJson } from "../../api";
import { SESSION_1_EVIDENCE_PACKET } from "../../../shared/governance-session1-brief.js";
import "./hive-governance.css";

const IPFS_GATEWAY = "https://pft-ipfs-testnet-clean.fly.dev/ipfs/";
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

function linesToArray(text) {
  return String(text || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function decisionsToText(decisions = []) {
  return (decisions || [])
    .map((item) => {
      if (typeof item === "string") return item;
      return item.summary ? `${item.title} :: ${item.summary}` : item.title || "";
    })
    .filter(Boolean)
    .join("\n");
}

function textToDecisions(text) {
  return linesToArray(text).map((line, index) => {
    const [title, ...rest] = line.split("::");
    return {
      id: `dec-${index + 1}`,
      title: (title || "").trim(),
      summary: rest.join("::").trim(),
      run_deterministic_ruling: false,
    };
  });
}

function deliverablesToText(items = []) {
  return (items || [])
    .map((item) => (typeof item === "string" ? item : item.title || item.description || ""))
    .filter(Boolean)
    .join("\n");
}

function textToDeliverables(text) {
  return linesToArray(text).map((line, index) => ({
    id: `deliv-${index + 1}`,
    title: line,
    owner: "founder",
  }));
}

function CidLink({ cid }) {
  if (!cid) return <span>—</span>;
  if (cid.startsWith("bafklocal")) return <code className="hgov-code">{cid.slice(0, 22)}…</code>;
  return (
    <a className="hgov-link" href={`${IPFS_GATEWAY}${encodeURIComponent(cid)}`} target="_blank" rel="noreferrer">
      <code className="hgov-code">{cid.slice(0, 22)}…</code>
      <ExternalLink size={12} />
    </a>
  );
}

function TelemetryPanel({ snapshot }) {
  if (!snapshot) return null;
  const telemetry = snapshot.telemetry || null;
  const navProfiles = Array.isArray(telemetry?.nav_profiles) ? telemetry.nav_profiles : [];
  const storage = telemetry?.storage || null;
  const tn = telemetry?.tasknode_metrics || null;
  const blockHeight = snapshot.finalized_block_height ?? snapshot.finalizedBlockHeight ?? 0;
  const blockHash = snapshot.finalized_block_hash || snapshot.finalizedBlockHash || "";
  const validators = snapshot.active_validator_count ?? snapshot.activeValidatorCount ?? 0;
  const chainId = snapshot.chain_id || snapshot.chainId || "—";

  return (
    <div className="hgov-telemetry">
      <div className="hgov-facts">
        <div><Clock size={13} /> Chain: <code>{chainId}</code></div>
        <div>Block Height: <code>{blockHeight}</code></div>
        <div>Validators: <strong>{validators}</strong></div>
        <div>NAVCoin Profiles: <code>{snapshot.navcoin_supply_summary || snapshot.navcoinSupplySummary || "—"}</code></div>
        {blockHash && <div>Tip Hash: <code className="hgov-code">{blockHash.slice(0, 20)}…</code></div>}
        {telemetry?.state_root && <div>State Root: <code className="hgov-code">{telemetry.state_root.slice(0, 20)}…</code></div>}
        {telemetry?.build_git_revision && (
          <div>
            Node Build: <code>{telemetry.build_git_revision}</code>{" "}
            ({telemetry.deployment_manifest_verified ? "manifest verified" : "unverified"})
          </div>
        )}
        {storage && (
          <div>
            Storage: <code>{storage.backend}</code> · batches <code>{storage.ordered_batch_count}</code> · full scans{" "}
            <code>{storage.full_history_scans}</code>
          </div>
        )}
        {tn && (
          <div>
            Task Node: <code>{tn.hive_members ?? "?"}</code> Hive members · <code>{tn.active_network_projects ?? "?"}</code> active projects
          </div>
        )}
      </div>
      {navProfiles.length > 0 && (
        <details className="hgov-details">
          <summary>On-Chain NAVCoin Reserve Profiles ({navProfiles.length})</summary>
          <div className="hgov-table-wrap">
            <table className="hgov-table">
              <thead>
                <tr>
                  <th>Asset ID</th>
                  <th>Source Class</th>
                  <th>Verifier</th>
                  <th>Epoch</th>
                  <th>NAV / Unit</th>
                  <th>State</th>
                </tr>
              </thead>
              <tbody>
                {navProfiles.map((prof) => (
                  <tr key={prof.asset_id}>
                    <td><code className="hgov-code">{prof.asset_id.slice(0, 14)}…</code></td>
                    <td>{prof.source_class || "—"}</td>
                    <td><code>{prof.verifier_kind || "—"}</code></td>
                    <td>{prof.finalized_epoch}</td>
                    <td><code>{prof.nav_per_unit}</code></td>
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
        </details>
      )}
    </div>
  );
}

export function HiveGovernanceView({ accountId, navigateToView, onLoginRequired }) {
  const [sessions, setSessions] = useState([]);
  const [selectedId, setSelectedId] = useState("");
  const [detail, setDetail] = useState(null);
  const [meta, setMeta] = useState({
    canManage: false,
    mutationsEnabled: false,
    ipfsConfigured: false,
    agendaGeneratorConfigured: false,
    carryOver: null,
  });
  const [liveSnapshot, setLiveSnapshot] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [showComposer, setShowComposer] = useState(false);

  // Founder submission state: RAW FACTUAL EVIDENCE ONLY (zero steering questions or pre-baked decisions).
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [founderL1Address, setFounderL1Address] = useState("");
  const [founderNostrPubkey, setFounderNostrPubkey] = useState("");
  const [identityHandle, setIdentityHandle] = useState("");
  const [postingPolicy, setPostingPolicy] = useState("all_members");
  const [facilitatorMode, setFacilitatorMode] = useState("agenda");
  const [durationMinutes, setDurationMinutes] = useState(30);

  // Closing / Minutes / Anchoring state
  const [minutesSummary, setMinutesSummary] = useState("");
  const [minutesDecisionsText, setMinutesDecisionsText] = useState("");
  const [minutesDeliverablesText, setMinutesDeliverablesText] = useState("");
  const [approvalSignature, setApprovalSignature] = useState("");
  const [anchorTxHash, setAnchorTxHash] = useState("");

  const loadList = useCallback(async ({ withSnapshot = false } = {}) => {
    setLoading(true);
    setError("");
    try {
      const suffix = withSnapshot ? "?snapshot=preview" : "";
      const res = await requestJson(`/api/hive/governance/sessions${suffix}`, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok || !res.body?.ok) throw new Error(res.body?.message || "Could not load governance sessions.");
      const list = res.body.sessions || [];
      setSessions(list);
      setMeta({
        canManage: Boolean(res.body.canManage),
        mutationsEnabled: Boolean(res.body.mutationsEnabled),
        ipfsConfigured: Boolean(res.body.ipfsConfigured),
        agendaGeneratorConfigured: Boolean(res.body.agendaGeneratorConfigured),
        carryOver: res.body.carryOver || null,
      });
      if (res.body.liveSnapshot) setLiveSnapshot(res.body.liveSnapshot);
      setSelectedId((prev) => prev || list[0]?.session_id || "");
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadDetail = useCallback(async (sessionId) => {
    if (!sessionId) {
      setDetail(null);
      return;
    }
    try {
      const res = await requestJson(`/api/hive/governance/sessions/${encodeURIComponent(sessionId)}`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok || !res.body?.ok) throw new Error(res.body?.message || "Could not load session details.");
      setDetail({ session: res.body.session, anchors: res.body.anchors || [] });
      const mins = res.body.session?.minutes_json || {};
      setMinutesSummary(mins.summary || res.body.session?.summary || "");
      setMinutesDecisionsText(decisionsToText(mins.decisions || res.body.session?.packet_json?.proposed_decisions || []));
      setMinutesDeliverablesText(deliverablesToText(mins.next_deliverables || []));
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    void loadList({ withSnapshot: true });
  }, [loadList, accountId]);

  useEffect(() => {
    if (selectedId) void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  useEffect(() => {
    if (!accountId) return;
    let active = true;
    void (async () => {
      try {
        const res = await requestJson("/api/hive/group", { signal: AbortSignal.timeout(10_000) });
        const self = (res.body?.members || []).find((m) => m.accountId === accountId && !m.bot);
        if (active && self) {
          setFounderNostrPubkey((prev) => prev || self.pubkey || "");
          setIdentityHandle((prev) => prev || self.nip05 || self.handle || "");
        }
      } catch {
        // Optional convenience prefill.
      }
    })();
    return () => {
      active = false;
    };
  }, [accountId]);

  const activeSession = detail?.session || null;
  const activeAnchors = detail?.anchors || [];
  const packet = activeSession?.packet_json || {};
  const snapshot = activeSession?.snapshot_json || {};
  const minutes = activeSession?.minutes_json || {};
  const provenance = packet.agenda_provenance || null;

  const loadSession1Evidence = () => {
    setTitle(SESSION_1_EVIDENCE_PACKET.title);
    setSummary(SESSION_1_EVIDENCE_PACKET.summary);
    setNotice(
      "Loaded comprehensive Session #1 Factual Evidence Packet (zero trading IP, zero steering questions). Submit to let the system deterministically generate adversarial questions and candidate decisions."
    );
    setError("");
  };

  const refreshLiveSnapshot = async () => {
    setBusy("snapshot");
    setError("");
    try {
      await loadList({ withSnapshot: true });
      setNotice("Pulled fresh live protocol telemetry snapshot.");
    } finally {
      setBusy("");
    }
  };

  const handleSchedule = async (event) => {
    event.preventDefault();
    setBusy("schedule");
    setError("");
    setNotice("");
    try {
      const payload = {
        title: title.trim(),
        summary: summary.trim(),
        founderL1Address: founderL1Address.trim(),
        founderNostrPubkey: founderNostrPubkey.trim().toLowerCase(),
        identityHandle: identityHandle.trim(),
        postingPolicy,
        facilitatorMode,
        durationMinutes: Number(durationMinutes) || 30,
        ...(liveSnapshot?.live ? { snapshotInput: liveSnapshot } : {}),
      };
      const res = await postJson("/api/hive/governance/sessions", payload);
      if (!res.ok || !res.body?.ok) throw new Error(res.body?.message || res.body?.error || "Could not schedule session.");
      const createdId = res.body.session?.session_id;
      setShowComposer(false);
      setNotice(
        `Evidence packet pinned to IPFS (${res.body.session?.packet_cid}) and deterministic agenda generated by the system for ${createdId}.`
      );
      await loadList();
      if (createdId) {
        setSelectedId(createdId);
        await loadDetail(createdId);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const runSessionAction = async (action, body = {}, successMsg = "Updated.") => {
    if (!activeSession) return;
    setBusy(action);
    setError("");
    setNotice("");
    try {
      const res = await postJson(`/api/hive/governance/sessions/${encodeURIComponent(activeSession.session_id)}/${action}`, body);
      if (!res.ok || !res.body?.ok) throw new Error(res.body?.message || res.body?.error || `Action ${action} failed.`);
      setNotice(successMsg);
      await loadList();
      await loadDetail(activeSession.session_id);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const openGovernanceRoom = (channelId) => {
    if (!channelId) return;
    if (typeof window !== "undefined") {
      window.location.hash = `hive-chat?channel=${encodeURIComponent(channelId)}`;
    }
    navigateToView?.("hive-chat");
  };

  const downloadBundle = async () => {
    if (!activeSession) return;
    setBusy("bundle");
    try {
      const res = await requestJson(
        `/api/hive/governance/sessions/${encodeURIComponent(activeSession.session_id)}?format=bundle`,
        { signal: AbortSignal.timeout(15_000) }
      );
      if (!res.ok || !res.body?.ok) throw new Error("Could not export verification bundle.");
      const blob = new Blob([JSON.stringify(res.body.bundle, null, 2)], { type: "application/json" });
      const href = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = href;
      link.download = `${activeSession.session_id}-verification-bundle.json`;
      link.click();
      URL.revokeObjectURL(href);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const liveSessions = useMemo(() => sessions.filter((s) => s.state === "live"), [sessions]);

  return (
    <div className="hgov-page">
      <header className="hgov-header">
        <div className="hgov-title-row">
          <div className="hgov-icon">
            <Landmark size={22} />
          </div>
          <div>
            <h1>Hive Governance</h1>
            <p>Frozen factual evidence packets · system-generated deterministic interrogation · IPFS + Post Fiat Ledger anchors</p>
          </div>
        </div>
        <div className="hgov-header-actions">
          <button className="hgov-btn" onClick={() => void refreshLiveSnapshot()} disabled={loading || busy === "snapshot"} type="button">
            <RefreshCw size={14} /> Refresh Live State
          </button>
          <button className="hgov-btn" onClick={() => navigateToView?.("hive-chat")} type="button">
            <MessageSquare size={14} /> Hive Chat
          </button>
          {meta.canManage && (
            <button
              className="hgov-btn hgov-btn-primary"
              onClick={() => {
                setShowComposer((v) => !v);
                if (!title) loadSession1Evidence();
              }}
              type="button"
            >
              <Sparkles size={14} /> {showComposer ? "Hide Evidence Upload" : "Upload Evidence Packet"}
            </button>
          )}
          {!accountId && (
            <button className="hgov-btn" onClick={onLoginRequired} type="button">
              Sign in
            </button>
          )}
        </div>
      </header>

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

      {liveSnapshot && (
        <section className="hgov-card">
          <div className="hgov-card-head">
            <h2>Live Post Fiat Ledger & Task Node Telemetry</h2>
            <span className="hgov-badge hgov-state-live">Live Chain Snapshot</span>
          </div>
          <TelemetryPanel snapshot={liveSnapshot} />
        </section>
      )}

      {liveSessions.length > 0 && (
        <section className="hgov-live-strip">
          <div>
            <strong>Live governance session in progress:</strong> {liveSessions[0].title}
          </div>
          <button className="hgov-btn hgov-btn-primary" onClick={() => openGovernanceRoom(liveSessions[0].channel_id)} type="button">
            <MessageSquare size={14} /> Join Live Room
          </button>
        </section>
      )}

      {meta.canManage && showComposer && (
        <section className="hgov-card hgov-composer">
          <div className="hgov-card-head">
            <h2>Submit Factual Evidence Packet</h2>
            <div className="hgov-inline-actions">
              <button className="hgov-btn" onClick={loadSession1Evidence} type="button">
                <FileText size={14} /> Load Session #1 Full Evidence Packet
              </button>
              <button className="hgov-btn" onClick={() => void refreshLiveSnapshot()} disabled={busy === "snapshot"} type="button">
                <RefreshCw size={14} /> Refresh Chain Snapshot
              </button>
            </div>
          </div>

          <div className="hgov-mandate-box">
            <Cpu size={16} />
            <div>
              <strong>Anti-Manipulation Mandate Enforced:</strong> The founder supplies <em>factual evidence only</em>. Open
              questions, adversarial probes, candidate decisions, and evidence gaps are generated deterministically by the
              governance evaluator (<code>temperature=0, seed=42</code>) from this frozen evidence packet + live chain state.
              Founder-supplied steering questions or pre-baked decisions are rejected by the server.
            </div>
          </div>

          {!meta.mutationsEnabled && (
            <p className="hgov-warn">
              <Lock size={14} /> Server env <code>TASKNODE_HIVE_GOVERNANCE_MUTATIONS_ENABLED=true</code> is not set yet.
            </p>
          )}
          {!meta.ipfsConfigured && (
            <p className="hgov-warn">
              <Lock size={14} /> Pinata IPFS credentials are not configured on this server; pinning will fail closed until set.
            </p>
          )}

          <form className="hgov-form" onSubmit={handleSchedule}>
            <label>
              Session Title
              <input value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={240} placeholder="Post Fiat Governance Session #1" />
            </label>
            <div className="hgov-grid-3">
              <label>
                Founder L1 Address (`pf...` / `pftl1...`)
                <input value={founderL1Address} onChange={(e) => setFounderL1Address(e.target.value)} required placeholder="pf..." />
              </label>
              <label>
                Founder Nostr Pubkey (64-hex)
                <input value={founderNostrPubkey} onChange={(e) => setFounderNostrPubkey(e.target.value)} required minLength={64} maxLength={64} placeholder="64 lowercase hex chars" />
              </label>
              <label>
                Identity Handle (optional)
                <input value={identityHandle} onChange={(e) => setIdentityHandle(e.target.value)} placeholder="goodalexander@tasknode.postfiat.org" />
              </label>
            </div>
            <div className="hgov-grid-3">
              <label>
                Who Can Post
                <select value={postingPolicy} onChange={(e) => setPostingPolicy(e.target.value)}>
                  <option value="all_members">All Task Node Members</option>
                  <option value="allowlist">Allowlist (e.g. Validators)</option>
                  <option value="founder_only">Founder Only</option>
                </select>
              </label>
              <label>
                AI Facilitator Mode
                <select value={facilitatorMode} onChange={(e) => setFacilitatorMode(e.target.value)}>
                  <option value="agenda">Agenda (system-generated interrogation)</option>
                  <option value="interactive">Interactive (system agenda + follow-ups)</option>
                  <option value="off">Off</option>
                </select>
              </label>
              <label>
                Duration (minutes)
                <input type="number" min={5} max={240} value={durationMinutes} onChange={(e) => setDurationMinutes(e.target.value)} />
              </label>
            </div>
            <label>
              Factual Evidence Packet (up to 32,000 chars — raw protocol facts, milestones, metrics, blockers; no steering questions)
              <textarea rows={18} value={summary} onChange={(e) => setSummary(e.target.value)} maxLength={32000} required placeholder="Paste factual protocol evidence packet here…" />
            </label>
            <div className="hgov-form-footer">
              <button className="hgov-btn hgov-btn-primary" disabled={busy === "schedule"} type="submit">
                <ShieldCheck size={15} /> {busy === "schedule" ? "Pinning & Generating Deterministic Agenda…" : "Pin Evidence & Generate System Agenda"}
              </button>
            </div>
          </form>
        </section>
      )}

      <div className="hgov-layout">
        <aside className="hgov-sidebar">
          <h2>Public Session Archive ({sessions.length})</h2>
          {loading && !sessions.length && <p className="hgov-muted">Loading sessions…</p>}
          {!loading && !sessions.length && <p className="hgov-muted">No governance sessions published yet.</p>}
          <div className="hgov-list">
            {sessions.map((item) => (
              <button
                key={item.session_id}
                className={`hgov-list-item ${item.session_id === selectedId ? "is-selected" : ""}`}
                onClick={() => setSelectedId(item.session_id)}
                type="button"
              >
                <div className="hgov-list-top">
                  <strong>#{item.session_number}</strong>
                  <span className={`hgov-badge hgov-state-${item.state}`}>{item.state}</span>
                </div>
                <div className="hgov-list-title">{item.title}</div>
                <small>{formatDateTime(item.opened_at || item.scheduled_at)}</small>
              </button>
            ))}
          </div>
        </aside>

        <main className="hgov-detail">
          {!activeSession ? (
            <div className="hgov-card hgov-empty">
              <Landmark size={28} />
              <h3>Select a governance session</h3>
              <p>
                Every session pins its raw factual evidence packet, single-block protocol telemetry, system-generated
                deterministic interrogation questions &amp; candidate decisions, frozen transcript, and signed minutes to IPFS
                and the Post Fiat Ledger.
              </p>
            </div>
          ) : (
            <div className="hgov-card">
              <div className="hgov-card-head">
                <div>
                  <span className={`hgov-badge hgov-state-${activeSession.state}`}>{activeSession.state}</span>
                  <h2>
                    #{activeSession.session_number} · {activeSession.title}
                  </h2>
                  <p className="hgov-muted">
                    Session ID: <code>{activeSession.session_id}</code> · Room: <code>{activeSession.channel_id}</code> · Policy:{" "}
                    {activeSession.posting_policy} · Facilitator: {activeSession.facilitator_mode}
                  </p>
                </div>
                <div className="hgov-inline-actions">
                  {activeSession.state === "live" && (
                    <button className="hgov-btn hgov-btn-primary" onClick={() => openGovernanceRoom(activeSession.channel_id)} type="button">
                      <MessageSquare size={14} /> Open Live Room
                    </button>
                  )}
                  <button className="hgov-btn" onClick={() => void downloadBundle()} disabled={busy === "bundle"} type="button">
                    <Download size={14} /> Verification Bundle
                  </button>
                </div>
              </div>

              {meta.canManage && (
                <div className="hgov-founder-bar">
                  <strong>Founder Controls:</strong>
                  {activeSession.state === "scheduled" && (
                    <button
                      className="hgov-btn hgov-btn-primary"
                      disabled={Boolean(busy)}
                      onClick={() => void runSessionAction("open", { durationMinutes: activeSession.duration_minutes || 30 }, "Governance room is now LIVE.")}
                      type="button"
                    >
                      <Play size={14} /> Open {activeSession.duration_minutes || 30}-Min Live Room
                    </button>
                  )}
                  {activeSession.state === "live" && (
                    <button
                      className="hgov-btn hgov-btn-danger"
                      disabled={Boolean(busy)}
                      onClick={() => void runSessionAction("close", {}, "Session closed and transcript frozen.")}
                      type="button"
                    >
                      <Square size={14} /> Close &amp; Freeze Transcript
                    </button>
                  )}
                  {activeSession.state === "anchored" && (
                    <button
                      className="hgov-btn"
                      disabled={Boolean(busy)}
                      onClick={() => void runSessionAction("archive", {}, "Session archived.")}
                      type="button"
                    >
                      <CheckCircle2 size={14} /> Archive Session
                    </button>
                  )}
                </div>
              )}

              <section className="hgov-section">
                <div className="hgov-card-head">
                  <h3>System-Generated Deterministic Interrogation &amp; Candidate Decisions</h3>
                  <span className="hgov-badge hgov-state-anchored">
                    <Cpu size={11} /> System Authored · Zero Human Steering
                  </span>
                </div>
                {provenance && (
                  <div className="hgov-provenance">
                    <span>Model: <code>{provenance.model}</code></span>
                    <span>Temp: <code>{provenance.temperature}</code></span>
                    <span>Seed: <code>{provenance.seed}</code></span>
                    <span>Prompt SHA-256: <code className="hgov-code">{String(provenance.prompt_sha256 || "").slice(0, 16)}…</code></span>
                    <span>Input SHA-256: <code className="hgov-code">{String(provenance.input_sha256 || "").slice(0, 16)}…</code></span>
                  </div>
                )}
                {Array.isArray(packet.open_questions) && packet.open_questions.length > 0 && (
                  <>
                    <h4>Adversarial Questions</h4>
                    <ol className="hgov-ol">
                      {packet.open_questions.map((q, idx) => (
                        <li key={idx}>{q}</li>
                      ))}
                    </ol>
                  </>
                )}
                {Array.isArray(packet.proposed_decisions) && packet.proposed_decisions.length > 0 && (
                  <>
                    <h4>Candidate Decisions &amp; Verification Gates</h4>
                    <div className="hgov-decisions">
                      {packet.proposed_decisions.map((dec, idx) => (
                        <div key={dec.decision_id || idx} className="hgov-decision-card">
                          <div className="hgov-list-top">
                            <strong>{dec.title}</strong>
                            {dec.run_deterministic_ruling && (
                              <span className="hgov-badge hgov-state-live">Deterministic Ruling Flagged</span>
                            )}
                          </div>
                          <p>{dec.summary}</p>
                        </div>
                      ))}
                    </div>
                  </>
                )}
                {Array.isArray(packet.evidence_gaps) && packet.evidence_gaps.length > 0 && (
                  <>
                    <h4>Flagged Evidence Gaps</h4>
                    <ul>
                      {packet.evidence_gaps.map((gap, idx) => (
                        <li key={idx}>{gap}</li>
                      ))}
                    </ul>
                  </>
                )}
              </section>

              <section className="hgov-section">
                <h3>Frozen Factual Evidence Packet</h3>
                <pre className="hgov-brief">{activeSession.summary || "No evidence brief provided."}</pre>
              </section>

              <section className="hgov-section">
                <h3>Pinned Protocol Snapshot &amp; IPFS Artifacts</h3>
                <TelemetryPanel snapshot={snapshot} />
                <div className="hgov-facts" style={{ marginTop: "10px" }}>
                  <div>Packet CID: <CidLink cid={activeSession.packet_cid} /></div>
                  <div>Snapshot CID: <CidLink cid={activeSession.snapshot_cid} /></div>
                  <div>Transcript CID: <CidLink cid={activeSession.transcript_cid} /></div>
                  <div>Minutes CID: <CidLink cid={activeSession.minutes_cid} /></div>
                </div>
              </section>

              {meta.canManage && activeSession.state === "closing" && (
                <section className="hgov-section hgov-minutes-editor">
                  <h3>Review, Edit &amp; Sign Minutes (Revision {activeSession.minutes_revision || 1})</h3>
                  <label>
                    Minutes Summary
                    <textarea rows={4} value={minutesSummary} onChange={(e) => setMinutesSummary(e.target.value)} />
                  </label>
                  <label>
                    Final Decisions (`Title :: Summary`, one per line)
                    <textarea rows={3} value={minutesDecisionsText} onChange={(e) => setMinutesDecisionsText(e.target.value)} />
                  </label>
                  <label>
                    Next Session Carry-Over Deliverables (one per line — zero auto PFT bounties)
                    <textarea rows={3} value={minutesDeliverablesText} onChange={(e) => setMinutesDeliverablesText(e.target.value)} />
                  </label>
                  <div className="hgov-inline-actions">
                    <button
                      className="hgov-btn"
                      disabled={Boolean(busy)}
                      onClick={() =>
                        void runSessionAction(
                          "minutes",
                          {
                            summary: minutesSummary,
                            decisions: textToDecisions(minutesDecisionsText),
                            nextDeliverables: textToDeliverables(minutesDeliverablesText),
                          },
                          "Minutes revision pinned to IPFS."
                        )
                      }
                      type="button"
                    >
                      Save Minutes Revision
                    </button>
                  </div>
                  <div className="hgov-grid-2">
                    <label>
                      Founder Wallet Approval Signature
                      <input
                        value={approvalSignature}
                        onChange={(e) => setApprovalSignature(e.target.value)}
                        placeholder="Signed approval hex / ML-DSA-65 signature"
                      />
                    </label>
                    <label>
                      Confirmed On-Chain Anchor Tx Hash (optional — can confirm after)
                      <input value={anchorTxHash} onChange={(e) => setAnchorTxHash(e.target.value)} placeholder="Optional confirmed payment_v2 tx_id" />
                    </label>
                  </div>
                  <button
                    className="hgov-btn hgov-btn-primary"
                    disabled={Boolean(busy) || !approvalSignature.trim()}
                    onClick={() =>
                      void runSessionAction(
                        "anchor",
                        {
                          approval: {
                            signer_account: activeSession.founder_l1_address,
                            signature: approvalSignature.trim(),
                            signed_at: new Date().toISOString(),
                          },
                          txHash: anchorTxHash.trim(),
                          pinnerConfirmations: 2,
                        },
                        "Signed minutes pinned and governance anchors recorded."
                      )
                    }
                    type="button"
                  >
                    <ShieldCheck size={14} /> Sign Minutes &amp; Record Anchors
                  </button>
                </section>
              )}

              {activeAnchors.length > 0 && (
                <section className="hgov-section">
                  <h3>On-Chain Anchors (`pf.ptr` v5 · `kind = 12 GOVERNANCE`)</h3>
                  <div className="hgov-anchors">
                    {activeAnchors.map((anchor) => (
                      <div key={anchor.artifact_schema} className="hgov-anchor-row">
                        <strong>{anchor.artifact_schema}</strong>
                        <span className={`hgov-badge hgov-state-${anchor.status}`}>{anchor.status}</span>
                        <CidLink cid={anchor.cid} />
                        {anchor.tx_hash ? (
                          <span>
                            tx: <code className="hgov-code">{anchor.tx_hash.slice(0, 18)}…</code>
                            {anchor.block_height ? ` (block ${anchor.block_height})` : ""}
                          </span>
                        ) : (
                          <span className="hgov-muted">memo_hex: <code>{(anchor.memo_hex || "").slice(0, 20)}…</code></span>
                        )}
                      </div>
                    ))}
                  </div>
                  {meta.canManage && activeAnchors.some((a) => !a.tx_hash) && (
                    <div className="hgov-inline-actions" style={{ marginTop: "0.75rem" }}>
                      <input
                        className="hgov-inline-input"
                        value={anchorTxHash}
                        onChange={(e) => setAnchorTxHash(e.target.value)}
                        placeholder="Paste confirmed postfiatl1v2 payment_v2 tx_id"
                      />
                      <button
                        className="hgov-btn hgov-btn-primary"
                        disabled={Boolean(busy) || !anchorTxHash.trim()}
                        onClick={() => void runSessionAction("confirm-anchor", { txHash: anchorTxHash.trim() }, "Anchor tx verified on chain.")}
                        type="button"
                      >
                        Verify &amp; Confirm Anchor Tx
                      </button>
                    </div>
                  )}
                </section>
              )}

              {Array.isArray(minutes.next_deliverables) && minutes.next_deliverables.length > 0 && (
                <section className="hgov-section">
                  <h3>Carry-Over Deliverables for Next Session</h3>
                  <ul>
                    {minutes.next_deliverables.map((item, idx) => (
                      <li key={item.id || idx}>{item.title || item.description}</li>
                    ))}
                  </ul>
                </section>
              )}
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
