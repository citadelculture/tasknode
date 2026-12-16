import { CHAIN_ID as L1_CHAIN_ID } from "../../shared/l1-domain.js";
import { useCallback, useEffect, useRef, useState } from "react";

const L1 = "l1_testnet_1";
const LEGACY = "legacy";

function toState(raw, available, l1ChainId) {
  const forcedL1Only = raw?.forcedL1Only === true;
  const avail = Boolean(available || raw?.available === true || forcedL1Only);
  const chain = raw?.l1ChainId || l1ChainId || L1_CHAIN_ID;
  const isL1 = forcedL1Only || (avail && raw?.mode === L1);
  return {
    available: avail,
    forcedL1Only,
    mode: isL1 ? L1 : LEGACY,
    isL1,
    chainId: isL1 ? (raw?.chainId || chain) : "postfiatd",
    l1ChainId: chain,
    l1WalletLinked: Boolean(raw?.l1WalletLinked && raw?.l1Address),
    l1Address: raw?.l1WalletLinked && raw?.l1Address ? String(raw.l1Address) : null,
  };
}

export function useAccountNetworkMode({ accountId = "", available = false, l1ChainId = L1_CHAIN_ID, bootstrap = null, onChanged = null } = {}) {
  const [state, setState] = useState(() => toState(bootstrap, available, l1ChainId));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const ref = useRef({ accountId, state, opId: 0, writeOpId: 0, writing: false });
  ref.current.accountId = accountId;
  ref.current.state = state;

  useEffect(() => {
    ref.current.opId += 1;
    ref.current.writeOpId += 1;
    ref.current.writing = false;
    setSaving(false);
    setError("");
    setState(toState(bootstrap, available, l1ChainId));
  }, [accountId, available, bootstrap, l1ChainId]);

  useEffect(() => {
    if (!accountId || !available || bootstrap) return undefined;
    let live = true;
    import("./network-mode-store.js")
      .then((m) => m.fetchAccountNetworkMode())
      .then((snap) => { if (live && !ref.current.writing && ref.current.accountId === accountId) setState(toState(snap, available, l1ChainId)); })
      .catch(() => {});
    return () => { live = false; };
  }, [accountId, available, bootstrap, l1ChainId]);

  const setMode = useCallback(async (nextMode) => {
    const prev = ref.current.state;
    if (!accountId || !prev.available) return false;
    const target = nextMode === L1 ? L1 : LEGACY;
    if (prev.forcedL1Only && target !== L1) return false;
    ref.current.opId += 1;
    const myWrite = ++ref.current.writeOpId;
    ref.current.writing = true;
    setError("");
    setSaving(true);
    setState({ ...prev, mode: target, isL1: target === L1, chainId: target === L1 ? prev.l1ChainId : "postfiatd" });
    try {
      const { saveAccountNetworkMode } = await import("./network-mode-store.js");
      if (ref.current.accountId !== accountId || ref.current.writeOpId !== myWrite) return false;
      const updated = await saveAccountNetworkMode(target, globalThis.fetch, { expectedAccountId: accountId });
      if (ref.current.accountId !== accountId || ref.current.writeOpId !== myWrite) return false;
      const next = toState(updated, available, l1ChainId);
      setState(next);
      if (typeof onChanged === "function") await Promise.resolve(onChanged(next)).catch(() => {});
      return true;
    } catch (err) {
      if (ref.current.accountId === accountId && ref.current.writeOpId === myWrite) {
        setState(prev);
        setError(err?.message || "Could not switch network.");
      }
      return false;
    } finally {
      if (ref.current.writeOpId === myWrite) {
        ref.current.writing = false;
        setSaving(false);
      }
    }
  }, [accountId, available, l1ChainId, onChanged]);

  const refresh = useCallback(async () => {
    if (!accountId || !available || ref.current.writing) return null;
    const myOp = ++ref.current.opId;
    const writeAtStart = ref.current.writeOpId;
    try {
      const { fetchAccountNetworkMode } = await import("./network-mode-store.js");
      if (ref.current.accountId !== accountId || ref.current.opId !== myOp || ref.current.writing || ref.current.writeOpId !== writeAtStart) return null;
      const snap = await fetchAccountNetworkMode();
      if (ref.current.accountId !== accountId || ref.current.opId !== myOp || ref.current.writing || ref.current.writeOpId !== writeAtStart) return null;
      const next = toState(snap, available, l1ChainId);
      setState(next);
      if (typeof onChanged === "function") await Promise.resolve(onChanged(next)).catch(() => {});
      return next;
    } catch {
      return null;
    }
  }, [accountId, available, l1ChainId, onChanged]);

  const toggleMode = useCallback(() => setMode(ref.current.state.isL1 ? LEGACY : L1), [setMode]);
  return { ...state, saving, error, setMode, toggleMode, refresh };
}
