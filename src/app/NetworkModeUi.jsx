import { CHAIN_ID as L1_CHAIN_ID } from "../../shared/l1-domain.js";
import { lazy, Suspense, useEffect, useState } from "react";
import { Archive, Radio, Wallet } from "lucide-react";
import "./network-mode.css";

// Loaded on demand so the main application bundle stays inside its gzip budget.
const HistoryPortModal = lazy(() => import("./HistoryPortModal.jsx"));

export function NetworkModeSwitch({ network, onLegacy }) {
  const { isL1, l1ChainId, forcedL1Only, saving, error, setMode } = network;
  if (forcedL1Only) return null;
  return (
    <div className="network-tabs">
      <div className="network-tabs-options" role="group" aria-label="Account network" aria-busy={saving}>
        <button type="button" aria-pressed={!isL1} disabled={saving} title="Legacy · postfiatd"
          onClick={() => { if (isL1) onLegacy(); }}>
          Legacy
        </button>
        <button type="button" aria-pressed={isL1} disabled={saving} title={l1ChainId}
          onClick={() => { if (!isL1) setMode("l1_testnet_1"); }}>
          Post Fiat L1
        </button>
      </div>
      {saving && <small role="status">Switching network…</small>}
      {error && <small role="alert">{error}</small>}
    </div>
  );
}

export function NetworkModeBanner({
  accountId = "",
  isL1,
  chainId = L1_CHAIN_ID,
  l1WalletLinked = false,
  l1ExplorerUrl = "",
  saving = false,
  onOpenWallet,
}) {
  const [portOpen, setPortOpen] = useState(false);
  useEffect(() => {
    setPortOpen(false);
  }, [accountId, chainId]);
  if (!isL1) return null;
  return (
    <>
      <div className="network-mode-banner" role="status">
        <Radio size={14} strokeWidth={1.75} aria-hidden />
        <span>
          <strong>Post Fiat L1 · {chainId}</strong>
          {saving && " · Switching…"}
          {!l1WalletLinked && " · Link a wallet for signing and FastPay rewards."}
        </span>
        {!saving && !l1WalletLinked && typeof onOpenWallet === "function" && (
          <button className="is-accent" onClick={() => onOpenWallet()} type="button">
            <Wallet size={14} aria-hidden />
            Set up wallet
          </button>
        )}
        {!saving && l1WalletLinked && (
          <button className="is-accent" onClick={() => setPortOpen(true)} type="button">
            <Archive size={14} aria-hidden />
            Port history
          </button>
        )}
      </div>
      {portOpen && (
        <Suspense fallback={null}>
          <HistoryPortModal
            key={`${accountId}:${chainId}`}
            accountId={accountId}
            chainId={chainId}
            l1ExplorerUrl={l1ExplorerUrl}
            onClose={() => setPortOpen(false)}
          />
        </Suspense>
      )}
    </>
  );
}
