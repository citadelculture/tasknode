// Unified Option D L1 (consensus + FastPay owned objects) balance resolver for
// `/api/terminal/tasknode/balance`, with clean fallback to legacy `fetchPftBalance`
// when no Option D L1 wallet is linked and legacy mode is still enabled.

import { configuredL1ChainId } from "../../shared/l1-domain.js";
import { isOptionDAddress } from "../../shared/l1-message-protocol.js";
import {
  getLinkedL1Wallet,
} from "../repositories/account-wallets.js";
import WebSocket from "ws";
import { createFastPayL1RpcClient } from "./fastpay-rpc-client.js";
import { appointedEverydayKey } from "../../shared/l1-everyday-key.js";
import { localRpc } from "./read-rpc.js";
import { NETWORK_MODES, getAccountNetworkModeRecord, normalizeNetworkMode } from "./account-network-mode.js";

const PFT_ATOMS_PER_PFT = 1_000_000n;
const FASTPAY_ASSET = "PFT";
const DEFAULT_TIMEOUT_MS = 10_000;

function safeText(value = "", max = 256) {
  return String(value ?? "").trim().slice(0, max);
}

function isDigitsOnly(value = "") {
  if (!value) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function parseAtomsOrZero(value) {
  if (typeof value === "bigint") return value >= 0n ? value : 0n;
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : 0n;
  }
  const text = safeText(value, 64);
  if (!isDigitsOnly(text)) return 0n;
  return BigInt(text);
}

export function atomsToPftString(atoms) {
  const value = parseAtomsOrZero(atoms);
  const whole = value / PFT_ATOMS_PER_PFT;
  const frac = value % PFT_ATOMS_PER_PFT;
  if (frac === 0n) return whole.toString();
  let fracText = frac.toString().padStart(6, "0");
  while (fracText.endsWith("0")) fracText = fracText.slice(0, -1);
  return `${whole.toString()}.${fracText}`;
}

function isNotFoundError(error) {
  const text = [
    error?.code,
    error?.message,
    error?.error?.code,
    error?.error?.message,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return text.includes("not_found") || text.includes("not found") || text.includes("unknown_account");
}

function unwrapRpcResult(response) {
  if (!response || typeof response !== "object") return null;
  if (response.ok === false) {
    const code = safeText(response.error?.code || response.error?.message || response.error || "l1_rpc_error", 120);
    const err = new Error(code);
    err.code = code;
    throw err;
  }
  return "result" in response ? response.result : response;
}

export function createL1BalanceRpcClient(
  env = process.env,
  { fetchImpl = fetch, rpcUrl = "", timeoutMs = DEFAULT_TIMEOUT_MS } = {}
) {
  const configuredUrl = safeText(
    rpcUrl || env?.TASKNODE_FASTPAY_RPC_URL || env?.TASKNODE_L1_RPC_URL || env?.L1_RPC_URL,
    512
  );
  if (configuredUrl) {
    let parsed;
    try {
      parsed = new URL(configuredUrl);
    } catch {
      return null;
    }
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      const token = safeText(env?.TASKNODE_FASTPAY_RPC_TOKEN || env?.L1_RELAY_TOKEN, 16384);
      let reqId = 0;
      return async (method, params = {}) => {
        reqId += 1;
        const headers = { "Content-Type": "application/json" };
        if (token) headers.Authorization = `Bearer ${token}`;
        const response = await fetchImpl(parsed.toString(), {
          method: "POST",
          headers,
          body: JSON.stringify({
            version: "postfiat-local-rpc-v1",
            id: `terminal-balance-${reqId}`,
            method,
            params,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          throw new Error(`l1_balance_rpc_http_${response.status}`);
        }
        const body = await response.json();
        return unwrapRpcResult(body);
      };
    }
  }
  // The history replica can lack same-height FastPay effects. Use the
  // wallet transport for both balances and for link verification.
  if (env?.L1_RELAY_URL || env?.L1_WALLET_PROXY_URL || configuredUrl) {
    try {
      const client = createFastPayL1RpcClient(env, { fetchImpl, rpcUrl, timeoutMs, WebSocketImpl: WebSocket });
      if (!client) return null;
      return (method, params) => {
        if (method !== "account" && method !== "owned_objects") throw new Error("l1_balance_method_invalid");
        return client(method, params);
      };
    } catch {
      return null;
    }
  }
  if (env?.L1_HISTORY_RPC_URL) {
    try {
      return localRpc(env, timeoutMs);
    } catch {
      return null;
    }
  }
  return null;
}

export async function fetchOwnedObjectsPaged(callRpc, ownerParams, { maxPages = 32, requireAll = false } = {}) {
  for (let restart = 0; restart < 3; restart += 1) {
    const collected = [];
    let cursor = "";
    let changed = false;
    for (let page = 0; page < maxPages; page += 1) {
      const params = {
        ...ownerParams,
        asset: FASTPAY_ASSET,
        limit: 256,
        omit_owner_keys: true,
        ...(cursor ? { cursor } : {}),
      };
      let response;
      try {
        response = await callRpc("owned_objects", params);
      } catch (error) {
        if (safeText(error?.code || error?.message, 80) === "owned_objects_view_changed") {
          changed = true;
          break;
        }
        throw error;
      }
      if (response?.ok === false && response?.error?.code === "owned_objects_view_changed") {
        changed = true;
        break;
      }
      const result = unwrapRpcResult(response);
      const rows = Array.isArray(result?.objects)
        ? result.objects
        : Array.isArray(result?.owned_objects)
          ? result.owned_objects
          : [];
      if (requireAll && !Array.isArray(result?.objects) && !Array.isArray(result?.owned_objects)) {
        throw new Error("l1_owned_objects_incomplete");
      }
      collected.push(...rows);
      if (result?.truncated && result?.next_cursor) {
        cursor = String(result.next_cursor);
      } else {
        if (requireAll && (result?.truncated || result?.next_cursor)) throw new Error("l1_owned_objects_incomplete");
        return collected;
      }
    }
    if (!changed) {
      if (requireAll) throw new Error("l1_owned_objects_too_many");
      return collected;
    }
  }
  throw new Error("l1_owned_objects_view_changed");
}

function sumOwnedPftObjects(rows = []) {
  let fastpayAtoms = 0n;
  let objectCount = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== "object") continue;
    if ((row.asset || FASTPAY_ASSET) !== FASTPAY_ASSET) continue;
    const valueAtoms = parseAtomsOrZero(row.value ?? row.value_atoms ?? 0);
    if (valueAtoms <= 0n) continue;
    fastpayAtoms += valueAtoms;
    objectCount += 1;
  }
  return { fastpayAtoms, objectCount };
}

export async function fetchOptionDL1UnifiedBalance({
  l1Address = "",
  everydayPubkeyHex = "",
  chainId = "",
  env = process.env,
  rpc = null,
  fetchImpl = fetch,
  now = () => Date.now(),
} = {}) {
  const cleanAddress = safeText(l1Address, 120).toLowerCase();
  const cleanChain = safeText(chainId, 80) || configuredL1ChainId(env);
  if (!isOptionDAddress(cleanAddress)) {
    return {
      ok: false,
      status: 400,
      error: "l1_balance_invalid_address",
      chainId: cleanChain,
      message: "The linked L1 wallet address is not a valid Option D pf<64-hex> address.",
    };
  }

  const callRpc = typeof rpc === "function" ? rpc : createL1BalanceRpcClient(env, { fetchImpl });
  if (!callRpc) {
    return {
      ok: false,
      status: 503,
      error: "l1_balance_not_configured",
      chainId: cleanChain,
      address: cleanAddress,
      message: "Option D L1 RPC is not configured for this environment.",
    };
  }

  let consensusAtoms = 0n;
  let accountFound = false;
  let ownerKey = safeText(everydayPubkeyHex, 8192).toLowerCase();
  let accountError = null;
  try {
    const rawAccount = await callRpc("account", { address: cleanAddress });
    const accountRes = unwrapRpcResult(rawAccount);
    const accountObj = accountRes?.account || accountRes;
    if (accountObj && typeof accountObj === "object" && (accountObj.balance !== undefined || accountObj.pft_balance !== undefined)) {
      consensusAtoms = parseAtomsOrZero(accountObj.balance ?? accountObj.pft_balance);
      accountFound = true;
      ownerKey = appointedEverydayKey(accountObj) || ownerKey;
    }
  } catch (error) {
    if (!isNotFoundError(error)) {
      accountError = error;
    }
  }

  let ownedRows = [];
  let ownedError = null;
  try {
    ownedRows = await fetchOwnedObjectsPaged(callRpc,
      ownerKey ? { owner_public_key_hex: ownerKey } : { owner_address: cleanAddress });
  } catch (error) {
    if (!isNotFoundError(error)) ownedError = error;
  }

  if (accountError || ownedError) {
    return {
      ok: false,
      status: 502,
      error: "l1_balance_unavailable",
      chainId: cleanChain,
      address: cleanAddress,
      message: "Could not read Option D L1 consensus or FastPay balance.",
      fetchedAt: new Date(now()).toISOString(),
    };
  }

  const { fastpayAtoms, objectCount } = sumOwnedPftObjects(ownedRows);
  const totalAtoms = consensusAtoms + fastpayAtoms;

  return {
    ok: true,
    source: "l1_option_d_unified",
    chainId: cleanChain,
    address: cleanAddress,
    l1Address: cleanAddress,
    balanceAtoms: totalAtoms.toString(),
    balanceDrops: totalAtoms.toString(),
    balancePft: atomsToPftString(totalAtoms),
    consensusAtoms: consensusAtoms.toString(),
    consensusPft: atomsToPftString(consensusAtoms),
    fastpayAtoms: fastpayAtoms.toString(),
    fastpayPft: atomsToPftString(fastpayAtoms),
    fastpayObjectCount: objectCount,
    accountExists: accountFound || objectCount > 0,
    fetchedAt: new Date(now()).toISOString(),
    cached: false,
  };
}

export async function resolveTerminalBalance({
  accountId = "",
  legacyWallet = null,
  force = false,
  env = process.env,
  networkMode = null,
  getAccountNetworkModeFn = null,
  getLinkedL1WalletFn = getLinkedL1Wallet,
  fetchL1BalanceFn = fetchOptionDL1UnifiedBalance,
  fetchLegacyBalanceFn = null,
  rpc = null,
  fetchImpl = fetch,
} = {}) {
  const chainId = configuredL1ChainId(env);
  let accountOnL1 = env?.TASKNODE_L1_ONLY === "true";
  let explicitlyLegacy = false;
  if (networkMode) {
    const normalized = normalizeNetworkMode(networkMode, { fallback: null });
    if (normalized === NETWORK_MODES.L1_TESTNET_1) accountOnL1 = true;
    else if (normalized === NETWORK_MODES.LEGACY && !accountOnL1) explicitlyLegacy = true;
  } else if (typeof getAccountNetworkModeFn === "function") {
    const resolved = await getAccountNetworkModeFn(accountId, { env });
    const normalized = normalizeNetworkMode(resolved, { fallback: null });
    if (normalized === NETWORK_MODES.L1_TESTNET_1) accountOnL1 = true;
    else if (normalized === NETWORK_MODES.LEGACY && !accountOnL1) explicitlyLegacy = true;
  } else {
    const record = await getAccountNetworkModeRecord(accountId, { env });
    if (record.mode === NETWORK_MODES.L1_TESTNET_1) accountOnL1 = true;
    else if (record.explicit && record.mode === NETWORK_MODES.LEGACY) explicitlyLegacy = true;
  }

  if (!explicitlyLegacy && accountId && typeof getLinkedL1WalletFn === "function") {
    const l1Wallet = await getLinkedL1WalletFn({ accountId, chainId }).catch(() => null);
    if (l1Wallet?.status === "linked" && isOptionDAddress(l1Wallet.l1Address)) {
      return fetchL1BalanceFn({
        l1Address: l1Wallet.l1Address,
        everydayPubkeyHex: l1Wallet.everydayPubkeyHex || "",
        chainId: l1Wallet.chainId || chainId,
        env,
        rpc,
        fetchImpl,
      });
    }
  }

  if (accountOnL1) {
    return {
      ok: false,
      status: 409,
      error: "l1_wallet_not_linked",
      chainId,
      message: `Link an Option D L1 wallet (${chainId}) in Task Node before reading a balance.`,
    };
  }

  if (legacyWallet?.status !== "linked" || !legacyWallet?.address) {
    return {
      ok: false,
      status: 409,
      error: "wallet_not_linked",
      message: "Link a PFT wallet in Task Node before reading a balance.",
    };
  }

  return fetchLegacyBalanceFn(legacyWallet.address, { force });
}
