import { databaseEnabled, query } from "../db/pool.js";
import { getLinkedL1Wallet } from "../repositories/account-wallets.js";
import { configuredPqChainId, isTasknodeL1Only } from "./context-pq.js";
import { isLegacyPftlWritesDisabled } from "./legacy-write-gate.js";
import { l1Enabled } from "./release-config.js";

export const NETWORK_MODES = Object.freeze({
  LEGACY: "legacy",
  L1_TESTNET_1: "l1_testnet_1",
});

export const LEGACY_CHAIN_ID = "postfiatd";

const VALID_MODES = new Set([NETWORK_MODES.LEGACY, NETWORK_MODES.L1_TESTNET_1]);
const runtimeNetworkModes = new Map();

function cleanAccountId(value = "") {
  return String(value || "").trim().slice(0, 180);
}

export function parseRequestedNetworkMode(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return VALID_MODES.has(normalized) ? normalized : null;
}

export function normalizeNetworkMode(value, { fallback = NETWORK_MODES.LEGACY } = {}) {
  const parsed = parseRequestedNetworkMode(value);
  return parsed || fallback;
}

export function isL1NetworkAvailable(env = process.env) {
  return Boolean(l1Enabled(env) || isTasknodeL1Only(env));
}

function readFromStore(store, accountId) {
  if (!store || !accountId) return null;
  if (typeof store.get === "function") {
    const entry = store.get(accountId);
    return entry && typeof entry === "object" ? entry.networkMode || entry.network_mode || entry.mode || null : entry || null;
  }
  if (typeof store === "object" && Object.hasOwn(store, accountId)) {
    const entry = store[accountId];
    return entry && typeof entry === "object" ? entry.networkMode || entry.network_mode || entry.mode || null : entry || null;
  }
  return null;
}

function writeToStore(store, accountId, mode, updatedAt) {
  if (!store || !accountId) return;
  if (typeof store.set === "function") {
    store.set(accountId, { accountId, mode, updatedAt });
    return;
  }
  if (typeof store === "object") {
    store[accountId] = { accountId, mode, updatedAt };
  }
}

export function __resetAccountNetworkModesForTests() {
  runtimeNetworkModes.clear();
}

export async function getStoredAccountNetworkMode(accountId, { db = null, store = null } = {}) {
  const cleanId = cleanAccountId(accountId);
  if (!cleanId) return null;
  if (store) {
    return parseRequestedNetworkMode(readFromStore(store, cleanId));
  }
  if (db || databaseEnabled()) {
    const queryFn = typeof db?.query === "function" ? db.query.bind(db) : query;
    try {
      const result = await queryFn(
        "SELECT network_mode FROM account_network_preferences WHERE account_id = $1 LIMIT 1",
        [cleanId]
      );
      return parseRequestedNetworkMode(result?.rows?.[0]?.network_mode);
    } catch (error) {
      if (error?.code === "42P01") return null;
      throw error;
    }
  }
  return parseRequestedNetworkMode(readFromStore(runtimeNetworkModes, cleanId));
}

export async function getAccountNetworkModeRecord(accountId, { db = null, store = null, env = process.env } = {}) {
  const legacyWritesDisabled = isLegacyPftlWritesDisabled(env);
  if (isTasknodeL1Only(env)) {
    return { mode: NETWORK_MODES.L1_TESTNET_1, explicit: true, forcedL1Only: true, legacyWritesDisabled };
  }
  if (!l1Enabled(env)) {
    return { mode: NETWORK_MODES.LEGACY, explicit: false, forcedL1Only: false, legacyWritesDisabled };
  }
  const stored = await getStoredAccountNetworkMode(accountId, { db, store });
  if (!stored) {
    return { mode: NETWORK_MODES.LEGACY, explicit: false, forcedL1Only: false, legacyWritesDisabled };
  }
  return { mode: stored, explicit: true, forcedL1Only: false, legacyWritesDisabled };
}

export async function getAccountNetworkMode(accountId, { db = null, store = null, env = process.env } = {}) {
  const record = await getAccountNetworkModeRecord(accountId, { db, store, env });
  return record.mode;
}

export async function setAccountNetworkMode(accountId, mode, { db = null, store = null, env = process.env } = {}) {
  const cleanId = cleanAccountId(accountId);
  if (!cleanId) {
    throw Object.assign(new Error("account_network_mode_login_required"), {
      status: 401,
      code: "account_network_mode_login_required",
    });
  }
  const parsedMode = parseRequestedNetworkMode(mode);
  if (!parsedMode) {
    throw Object.assign(new Error("invalid_network_mode"), {
      status: 400,
      code: "invalid_network_mode",
    });
  }
  const forcedL1Only = isTasknodeL1Only(env);
  if (forcedL1Only && parsedMode !== NETWORK_MODES.L1_TESTNET_1) {
    throw Object.assign(new Error("network_mode_forced_l1_only"), {
      status: 409,
      code: "network_mode_forced_l1_only",
    });
  }
  if (parsedMode === NETWORK_MODES.L1_TESTNET_1 && !isL1NetworkAvailable(env)) {
    throw Object.assign(new Error("l1_network_mode_unavailable"), {
      status: 403,
      code: "l1_network_mode_unavailable",
    });
  }

  const updatedAt = new Date().toISOString();
  if (store) {
    writeToStore(store, cleanId, parsedMode, updatedAt);
    return { accountId: cleanId, mode: parsedMode, updatedAt };
  }
  if (db || databaseEnabled()) {
    const queryFn = typeof db?.query === "function" ? db.query.bind(db) : query;
    const result = await queryFn(
      `INSERT INTO account_network_preferences (account_id, network_mode, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (account_id) DO UPDATE
         SET network_mode = EXCLUDED.network_mode,
             updated_at = now()
       RETURNING account_id, network_mode, updated_at`,
      [cleanId, parsedMode]
    );
    const row = result?.rows?.[0] || null;
    return {
      accountId: row?.account_id || cleanId,
      mode: forcedL1Only ? NETWORK_MODES.L1_TESTNET_1 : normalizeNetworkMode(row?.network_mode, { fallback: parsedMode }),
      updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : updatedAt,
    };
  }
  writeToStore(runtimeNetworkModes, cleanId, parsedMode, updatedAt);
  return { accountId: cleanId, mode: parsedMode, updatedAt };
}

export async function isAccountOnL1Network(accountId, opts = {}) {
  const { getAccountNetworkModeFn = null, ...rest } = opts || {};
  if (isTasknodeL1Only(rest.env)) return true;
  if (typeof getAccountNetworkModeFn === "function") {
    const mode = await getAccountNetworkModeFn(accountId, rest);
    return normalizeNetworkMode(mode) === NETWORK_MODES.L1_TESTNET_1;
  }
  const mode = await getAccountNetworkMode(accountId, rest);
  return mode === NETWORK_MODES.L1_TESTNET_1;
}

// Classifies an account against the legacy-write cutover gate without mislabeling
// an explicitly l1_testnet_1 account as LEGACY when L1 is temporarily unavailable.
export async function classifyAccountForLegacyWriteGate(
  accountId,
  { db = null, store = null, env = process.env, getAccountNetworkModeFn = undefined } = {}
) {
  if (!isLegacyPftlWritesDisabled(env)) {
    return { blocked: false };
  }
  if (isTasknodeL1Only(env)) {
    return { blocked: false };
  }
  if (typeof getAccountNetworkModeFn === "function") {
    const mode = normalizeNetworkMode(await getAccountNetworkModeFn(accountId, { db, store, env }));
    if (mode === NETWORK_MODES.L1_TESTNET_1) {
      return isL1NetworkAvailable(env)
        ? { blocked: false }
        : { blocked: true, status: 503, isL1Unavailable: true };
    }
    return { blocked: true, status: 410, isLegacy410: true };
  }
  const stored = await getStoredAccountNetworkMode(accountId, { db, store });
  if (stored === NETWORK_MODES.L1_TESTNET_1) {
    if (!isL1NetworkAvailable(env)) {
      return { blocked: true, status: 503, isL1Unavailable: true };
    }
    return { blocked: false };
  }
  return { blocked: true, status: 410, isLegacy410: true };
}

export async function getAccountNetworkModeSnapshot(
  accountId,
  {
    db = null,
    store = null,
    env = process.env,
    getLinkedL1WalletFn = getLinkedL1Wallet,
    throwOnWalletError = false,
    skipL1WalletWhenLegacy = false,
  } = {}
) {
  const forcedL1Only = isTasknodeL1Only(env);
  const legacyWritesDisabled = isLegacyPftlWritesDisabled(env);
  const available = isL1NetworkAvailable(env);
  const l1ChainId = configuredPqChainId(env);
  const cleanId = cleanAccountId(accountId);
  const mode = await getAccountNetworkMode(cleanId, { db, store, env });
  let l1Wallet = null;
  const shouldReadL1Wallet = Boolean(
    cleanId
    && available
    && typeof getLinkedL1WalletFn === "function"
    && !(skipL1WalletWhenLegacy && mode === NETWORK_MODES.LEGACY)
  );
  if (shouldReadL1Wallet) {
    try {
      l1Wallet = await getLinkedL1WalletFn({ accountId: cleanId, chainId: l1ChainId });
    } catch (error) {
      if (throwOnWalletError) {
        throw Object.assign(new Error("l1_wallet_storage_unavailable"), {
          status: 503,
          code: "l1_wallet_storage_unavailable",
          cause: error,
        });
      }
      l1Wallet = null;
    }
  }
  const l1WalletLinked = Boolean(l1Wallet?.status === "linked" && l1Wallet.l1Address);
  return {
    ok: true,
    available,
    forcedL1Only,
    legacyWritesDisabled,
    mode,
    chainId: mode === NETWORK_MODES.L1_TESTNET_1 ? l1ChainId : LEGACY_CHAIN_ID,
    l1ChainId,
    l1WalletLinked,
    l1Address: l1WalletLinked ? l1Wallet.l1Address : null,
    l1KeyEpoch: l1WalletLinked ? Number(l1Wallet.keyEpoch || 0) : 0,
    l1XwingKeyId: l1WalletLinked ? String(l1Wallet.xwingKeyId || "") : "",
    l1XwingKeyReady: Boolean(l1WalletLinked && l1Wallet.xwingPubkeyHex && l1Wallet.xwingKeyId),
  };
}
