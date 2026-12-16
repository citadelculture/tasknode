import { CHAIN_ID as L1_CHAIN_ID } from "../../shared/l1-domain.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { Archive, Check, Copy, ExternalLink, RefreshCw, ShieldCheck, Trash2, X } from "lucide-react";
import { transactionExplorerHref } from "../pftl-explorer.js";
import "./history-port-modal.css";

async function apiJson(path, { method = "GET", body = null } = {}) {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const parsed = await response.json().catch(() => ({}));
  if (!response.ok || parsed?.ok === false) {
    throw new Error(parsed?.message || parsed?.error || "History port request failed.");
  }
  return parsed;
}

export default function HistoryPortModal({
  accountId = "",
  chainId = L1_CHAIN_ID,
  l1ExplorerUrl = "",
  onClose,
}) {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [unpinning, setUnpinning] = useState(false);
  const [anchorTxInput, setAnchorTxInput] = useState("");
  const [unpinOptIn, setUnpinOptIn] = useState(false);
  const [copiedField, setCopiedField] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const reqSeqRef = useRef(0);
  const lastPortIdRef = useRef("");

  const syncCheckpointUiState = useCallback((nextCheckpoint) => {
    const nextPortId = nextCheckpoint?.portId || "";
    if (nextPortId !== lastPortIdRef.current) {
      lastPortIdRef.current = nextPortId;
      setAnchorTxInput(nextCheckpoint?.anchorTxHash || "");
      setUnpinOptIn(false);
    } else if (nextCheckpoint?.anchorTxHash) {
      setAnchorTxInput(nextCheckpoint.anchorTxHash);
    }
  }, []);

  const loadStatus = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError("");
    try {
      const next = await apiJson("/api/account/history-port/status");
      if (reqSeqRef.current !== seq) return;
      setStatus(next);
      syncCheckpointUiState(next?.checkpoint || null);
    } catch (err) {
      if (reqSeqRef.current !== seq) return;
      setError(err?.message || "Could not load legacy history inventory.");
    } finally {
      if (reqSeqRef.current === seq) setLoading(false);
    }
  }, [syncCheckpointUiState]);

  useEffect(() => {
    lastPortIdRef.current = "";
    setStatus(null);
    setAnchorTxInput("");
    setUnpinOptIn(false);
    setNotice("");
    setError("");
    loadStatus();
  }, [accountId, chainId, loadStatus]);

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === "Escape" && typeof onClose === "function") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const copyValue = async (field, value) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      setTimeout(() => setCopiedField((current) => (current === field ? "" : current)), 1800);
    } catch {
      setError("Could not copy to clipboard.");
    }
  };

  const handleRunPort = async () => {
    setRunning(true);
    setError("");
    setNotice("");
    try {
      const result = await apiJson("/api/account/history-port/run", {
        method: "POST",
        body: accountId ? { expectedAccountId: accountId } : {},
      });
      setStatus((prev) => ({
        ...(prev || {}),
        checkpoint: result.checkpoint,
      }));
      syncCheckpointUiState(result.checkpoint);
      setNotice(
        result.idempotent
          ? "Loaded existing X-Wing checkpoint for this history snapshot."
          : "Encrypted archive pinned as CIDv1 raw block(s). Anchor the pf.ptr v5 memo on Post Fiat L1 to finalize."
      );
    } catch (err) {
      setError(err?.message || "Could not seal and pin legacy history.");
    } finally {
      setRunning(false);
    }
  };

  const handleConfirmAnchor = async (event) => {
    event.preventDefault();
    const portId = status?.checkpoint?.portId || "";
    const anchorTxHash = anchorTxInput.trim().toLowerCase();
    if (!portId || !anchorTxHash) return;
    setConfirming(true);
    setError("");
    setNotice("");
    try {
      const result = await apiJson("/api/account/history-port/confirm-anchor", {
        method: "POST",
        body: {
          ...(accountId ? { expectedAccountId: accountId } : {}),
          portId,
          anchorTxHash,
          unpinLegacy: false,
        },
      });
      setStatus((prev) => ({
        ...(prev || {}),
        checkpoint: result.checkpoint,
      }));
      syncCheckpointUiState(result.checkpoint);
      setNotice("Post Fiat L1 anchor transaction confirmed. You may now optionally unpin old v4 IPFS blobs.");
    } catch (err) {
      setError(err?.message || "Could not confirm L1 anchor transaction.");
    } finally {
      setConfirming(false);
    }
  };

  const handleUnpinLegacy = async () => {
    const cp = status?.checkpoint;
    if (!cp?.portId || !cp?.anchorTxHash || cp.status !== "anchored" || !unpinOptIn) return;
    setUnpinning(true);
    setError("");
    setNotice("");
    try {
      const result = await apiJson("/api/account/history-port/confirm-anchor", {
        method: "POST",
        body: {
          ...(accountId ? { expectedAccountId: accountId } : {}),
          portId: cp.portId,
          anchorTxHash: cp.anchorTxHash,
          unpinLegacy: true,
        },
      });
      setStatus((prev) => ({
        ...(prev || {}),
        checkpoint: result.checkpoint,
      }));
      const count = result?.unpin?.unpinnedCount ?? result?.checkpoint?.unpinnedCount ?? 0;
      const failedCount = result?.unpin?.failedCount ?? 0;
      if (result?.unpin?.ok === false) {
        setError(
          `Cleanup incomplete: ${failedCount} legacy v4 blob(s) could not be verified or unpinned (${count} unpinned). Retry once providers recover.`
        );
      } else {
        setNotice(`Unpinned ${count} verified legacy v4 blob(s).`);
      }
    } catch (err) {
      setError(err?.message || "Could not unpin legacy v4 blobs.");
    } finally {
      setUnpinning(false);
    }
  };

  const checkpoint = status?.checkpoint || null;
  const legacy = status?.legacy || { contextCount: 0, taskCount: 0, legacyCidCount: 0, totalCount: 0 };
  const resolvedChain = status?.chainId || chainId || L1_CHAIN_ID;
  const isAnchored = checkpoint?.status === "anchored";
  const isUnpinned = checkpoint?.status === "unpinned";
  const anchorExplorerHref = checkpoint?.anchorTxHash
    ? transactionExplorerHref(checkpoint.anchorTxHash, l1ExplorerUrl || "", {
        networkMode: "l1_testnet_1",
        chainId: resolvedChain,
      })
    : "";

  return (
    <div className="history-port-backdrop" role="presentation">
      <div
        aria-labelledby="history-port-title"
        aria-modal="true"
        className="history-port-modal"
        role="dialog"
      >
        <div className="history-port-header">
          <div>
            <h2 id="history-port-title">Port legacy v4 history to Post Fiat L1</h2>
            <p>
              Seal historical Context Docs and Tasks into an X-Wing + ML-DSA-87{" "}
              <code>postfiat.message.v1</code> checkpoint on <strong>{resolvedChain}</strong>.
            </p>
          </div>
          <button
            aria-label="Close history port dialog"
            className="history-port-close"
            onClick={() => onClose?.()}
            type="button"
          >
            <X size={16} aria-hidden />
          </button>
        </div>

        {error && (
          <div className="history-port-alert is-error" role="alert">
            {error}
          </div>
        )}
        {notice && (
          <div className="history-port-alert is-ok" role="status">
            {notice}
          </div>
        )}

        <div className="history-port-stats" aria-label="Legacy v4 history inventory">
          <div className="history-port-stat">
            <strong>{loading ? "…" : legacy.contextCount}</strong>
            <span>Context versions</span>
          </div>
          <div className="history-port-stat">
            <strong>{loading ? "…" : legacy.taskCount}</strong>
            <span>Historical tasks</span>
          </div>
          <div className="history-port-stat">
            <strong>{loading ? "…" : legacy.legacyCidCount}</strong>
            <span>Pinned v4 CIDs</span>
          </div>
        </div>

        {!loading && status && !status.xwingKeyReady && (
          <div className="history-port-alert is-error" role="alert">
            Your linked Option D wallet is missing an X-Wing encryption key. Open the Wallet tab to finish L1 wallet setup first.
          </div>
        )}

        <div className="history-port-actions">
          <button
            className="history-port-btn is-primary"
            disabled={loading || running || !status?.l1WalletLinked || !status?.xwingKeyReady || legacy.totalCount === 0}
            onClick={handleRunPort}
            type="button"
          >
            <Archive size={15} aria-hidden />
            {running ? "Sealing & pinning…" : "Port to Post Fiat L1 (X-Wing)"}
          </button>
          <button
            className="history-port-btn"
            disabled={loading || running}
            onClick={loadStatus}
            type="button"
          >
            <RefreshCw size={14} aria-hidden />
            Refresh
          </button>
        </div>

        {checkpoint && (
          <div className="history-port-card">
            <div className="history-port-field">
              <div className="history-port-field-label">
                <span>
                  Checkpoint status: <strong>{checkpoint.status}</strong> ({checkpoint.itemCount} ported
                  {checkpoint.unpinnedCount > 0 ? `, ${checkpoint.unpinnedCount} v4 unpinned` : ""})
                </span>
              </div>
            </div>

            {checkpoint.manifestCid && (
              <div className="history-port-field">
                <div className="history-port-field-label">
                  <span>CIDv1 Manifest / Block ({checkpoint.chunkCount > 0 ? `${checkpoint.chunkCount} chunks` : "single block"})</span>
                  <button
                    className="history-port-btn is-small"
                    onClick={() => copyValue("cid", checkpoint.manifestCid)}
                    type="button"
                  >
                    {copiedField === "cid" ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
                    {copiedField === "cid" ? "Copied" : "Copy"}
                  </button>
                </div>
                <code className="history-port-code">{checkpoint.manifestCid}</code>
              </div>
            )}

            {checkpoint.pointerV5MemoHex && (
              <div className="history-port-field">
                <div className="history-port-field-label">
                  <span>pf.ptr v5 checkpoint memo (hex)</span>
                  <button
                    className="history-port-btn is-small"
                    onClick={() => copyValue("memo", checkpoint.pointerV5MemoHex)}
                    type="button"
                  >
                    {copiedField === "memo" ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
                    {copiedField === "memo" ? "Copied" : "Copy"}
                  </button>
                </div>
                <code className="history-port-code">{checkpoint.pointerV5MemoHex}</code>
              </div>
            )}

            {checkpoint.status === "pinned" && (
              <form className="history-port-field" onSubmit={handleConfirmAnchor}>
                <label className="history-port-field-label" htmlFor="history-port-anchor-tx">
                  <span>Confirm L1 anchor tx_id / FastPay order_hash</span>
                </label>
                <input
                  className="history-port-input"
                  id="history-port-anchor-tx"
                  onChange={(event) => setAnchorTxInput(event.target.value)}
                  placeholder="64- or 96-character lowercase hex hash"
                  type="text"
                  value={anchorTxInput}
                />
                <div className="history-port-actions">
                  <button
                    className="history-port-btn is-primary"
                    disabled={confirming || anchorTxInput.trim().length < 64}
                    type="submit"
                  >
                    <ShieldCheck size={15} aria-hidden />
                    {confirming ? "Confirming…" : "Confirm L1 anchor"}
                  </button>
                </div>
              </form>
            )}

            {checkpoint.anchorTxHash && (
              <div className="history-port-field">
                <div className="history-port-field-label">
                  <span>Confirmed L1 anchor transaction</span>
                  {anchorExplorerHref && (
                    <a
                      className="history-port-link"
                      href={anchorExplorerHref}
                      rel="noreferrer"
                      target="_blank"
                    >
                      View on explorer
                      <ExternalLink size={12} aria-hidden />
                    </a>
                  )}
                </div>
                <code className="history-port-code">{checkpoint.anchorTxHash}</code>
              </div>
            )}

            <label
              className={isAnchored ? "history-port-checkbox" : "history-port-checkbox is-disabled"}
              htmlFor="history-port-unpin-opt-in"
            >
              <input
                checked={isUnpinned || unpinOptIn}
                disabled={!isAnchored || unpinning}
                id="history-port-unpin-opt-in"
                onChange={(event) => setUnpinOptIn(event.target.checked)}
                type="checkbox"
              />
              <span>
                Unpin old v4 blobs after L1 confirmation
                {!isAnchored && !isUnpinned && " (enabled after L1 anchor is confirmed)"}
                {isUnpinned && ` (completed — ${checkpoint.unpinnedCount} unpinned)`}
              </span>
            </label>

            {isAnchored && unpinOptIn && (
              <div className="history-port-actions">
                <button
                  className="history-port-btn"
                  disabled={unpinning}
                  onClick={handleUnpinLegacy}
                  type="button"
                >
                  <Trash2 size={14} aria-hidden />
                  {unpinning ? "Unpinning legacy blobs…" : "Unpin verified legacy v4 blobs"}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
