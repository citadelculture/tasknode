import { CHAIN_ID as DEFAULT_L1_CHAIN_ID } from "../../shared/l1-domain.js";
export const NETWORK_MODES = Object.freeze({
  LEGACY: "legacy",
  L1_TESTNET_1: "l1_testnet_1",
});

export { DEFAULT_L1_CHAIN_ID };
export const LEGACY_CHAIN_ID = "postfiatd";

export function normalizeNetworkModeValue(value) {
  return String(value || "").trim().toLowerCase() === NETWORK_MODES.L1_TESTNET_1
    ? NETWORK_MODES.L1_TESTNET_1
    : NETWORK_MODES.LEGACY;
}

export function normalizeNetworkModeState(
  raw = null,
  { available = false, l1ChainId = DEFAULT_L1_CHAIN_ID } = {}
) {
  const forcedL1Only = raw?.forcedL1Only === true;
  const effectiveAvailable = Boolean(available || raw?.available === true || forcedL1Only);
  const resolvedL1ChainId = String(raw?.l1ChainId || l1ChainId || DEFAULT_L1_CHAIN_ID).trim() || DEFAULT_L1_CHAIN_ID;
  const mode = forcedL1Only
    ? NETWORK_MODES.L1_TESTNET_1
    : effectiveAvailable
      ? normalizeNetworkModeValue(raw?.mode)
      : NETWORK_MODES.LEGACY;
  const isL1 = mode === NETWORK_MODES.L1_TESTNET_1;
  return {
    available: effectiveAvailable,
    forcedL1Only,
    mode,
    isL1,
    chainId: isL1 ? String(raw?.chainId || resolvedL1ChainId) : LEGACY_CHAIN_ID,
    l1ChainId: resolvedL1ChainId,
    l1WalletLinked: Boolean(raw?.l1WalletLinked === true && raw?.l1Address),
    l1Address: raw?.l1WalletLinked === true && raw?.l1Address ? String(raw.l1Address) : null,
  };
}

export function applyOptimisticNetworkMode(current, nextMode) {
  const mode = normalizeNetworkModeValue(nextMode);
  const isL1 = mode === NETWORK_MODES.L1_TESTNET_1;
  return {
    ...current,
    mode,
    isL1,
    chainId: isL1 ? current.l1ChainId || DEFAULT_L1_CHAIN_ID : LEGACY_CHAIN_ID,
  };
}

export async function fetchAccountNetworkMode(fetchImpl = globalThis.fetch) {
  const response = await fetchImpl("/api/account/network-mode", {
    method: "GET",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body?.ok === false) {
    throw new Error(body?.message || body?.error || "Failed to load account network mode.");
  }
  return body;
}

export async function saveAccountNetworkMode(mode, fetchImpl = globalThis.fetch, { expectedAccountId = "" } = {}) {
  const normalized = normalizeNetworkModeValue(mode);
  const payload = expectedAccountId ? { mode: normalized, expectedAccountId } : { mode: normalized };
  const response = await fetchImpl("/api/account/network-mode", {
    method: "PUT",
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body?.ok === false) {
    throw new Error(body?.message || body?.error || "Failed to update account network mode.");
  }
  return body;
}
