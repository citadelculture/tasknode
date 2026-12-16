import { CHAIN_ID as L1_CHAIN_ID } from "../../shared/l1-domain.js";
import { clearAgentAccountIdentityCache } from "../agent-connect.js";
import { getLinkedL1Wallet, getLinkedWallet } from "../repositories/account-wallets.js";
import {
  DEFAULT_L1_EXPLORER_URL,
  l1FastPayOrderExplorerUrl,
  l1TxExplorerUrl,
  transactionExplorerHref,
} from "../../src/pftl-explorer.js";
import {
  LEGACY_CHAIN_ID,
  NETWORK_MODES,
  getAccountNetworkModeSnapshot,
  setAccountNetworkMode,
} from "./account-network-mode.js";

function safeText(value = "", max = 500) {
  return String(value || "").trim().slice(0, max);
}

function isLowerHexLength(value = "", length = 0) {
  const clean = String(value || "").trim().toLowerCase();
  return clean.length === length && /^[0-9a-f]+$/.test(clean);
}

export async function activeWalletForTerminalSession(
  session = {},
  {
    env = process.env,
    getAccountNetworkModeSnapshotFn = getAccountNetworkModeSnapshot,
    getLinkedL1WalletFn = getLinkedL1Wallet,
    getLinkedWalletFn = getLinkedWallet,
  } = {}
) {
  const accountId = safeText(session?.accountId, 180);
  const snapshot = await getAccountNetworkModeSnapshotFn(accountId, {
    env,
    getLinkedL1WalletFn,
    throwOnWalletError: true,
    skipL1WalletWhenLegacy: true,
  });
  const isL1 = snapshot.mode === NETWORK_MODES.L1_TESTNET_1;

  if (isL1) {
    const l1Wallet = {
      linked: Boolean(snapshot.l1WalletLinked && snapshot.l1Address),
      address: snapshot.l1WalletLinked && snapshot.l1Address ? String(snapshot.l1Address) : "",
      keyEpoch: snapshot.l1WalletLinked ? Number(snapshot.l1KeyEpoch || 0) : 0,
      xwingKeyReady: Boolean(snapshot.l1XwingKeyReady),
    };
    return {
      networkMode: NETWORK_MODES.L1_TESTNET_1,
      isL1: true,
      chainId: snapshot.chainId || snapshot.l1ChainId || L1_CHAIN_ID,
      l1ChainId: snapshot.l1ChainId || L1_CHAIN_ID,
      available: Boolean(snapshot.available),
      forcedL1Only: Boolean(snapshot.forcedL1Only),
      status: l1Wallet.linked ? "linked" : "not_linked",
      address: l1Wallet.address,
      l1Wallet,
      legacyWallet: null,
    };
  }

  const legacy = await getLinkedWalletFn({ accountId });
  const legacyLinked = legacy?.status === "linked" && Boolean(legacy?.address);
  return {
    networkMode: NETWORK_MODES.LEGACY,
    isL1: false,
    chainId: LEGACY_CHAIN_ID,
    l1ChainId: snapshot.l1ChainId || L1_CHAIN_ID,
    available: Boolean(snapshot.available),
    forcedL1Only: Boolean(snapshot.forcedL1Only),
    status: legacyLinked ? "linked" : (legacy?.status || "not_linked"),
    address: legacyLinked ? String(legacy.address) : "",
    l1Wallet: null,
    legacyWallet: legacyLinked
      ? legacy
      : { status: legacy?.status || "not_linked", address: "" },
  };
}

export function l1WalletNotLinkedBody({
  chainId = L1_CHAIN_ID,
  handoffUrl = "/#wallet",
  actionDescription = "complete this action",
} = {}) {
  return {
    ok: false,
    error: "l1_wallet_not_linked",
    networkMode: NETWORK_MODES.L1_TESTNET_1,
    chainId,
    message: `Unlock and link your Option D L1 wallet (${chainId}) in Task Node before attempting to ${actionDescription}.`,
    handoffUrl,
  };
}

export function mapTerminalWalletError(result = {}, { handoffUrl = "/tasks", active = null, actionDescription = "complete this task action" } = {}) {
  const error = result?.body?.error || "";
  if (error === "task_l1_wallet_required" || error === "l1_wallet_not_linked") {
    return {
      status: 409,
      body: l1WalletNotLinkedBody({
        chainId: active?.chainId || L1_CHAIN_ID,
        handoffUrl,
        actionDescription,
      }),
    };
  }
  if (error === "task_request_wallet_required") {
    return {
      status: 409,
      body: {
        ok: false,
        error: "wallet_not_linked",
        message: "Link a PFT wallet in Task Node before requesting a task.",
        handoffUrl,
      },
    };
  }
  if (["task_wallet_required", "task_submission_wallet_required", "tasknode_encryption_key_missing"].includes(error)) {
    return {
      status: 409,
      body: {
        ok: false,
        error: "wallet_action_required",
        message: "Open Task Node web wallet to complete this task action.",
        handoffUrl,
        upstreamError: error,
      },
    };
  }
  return result;
}

export function guardTerminalTaskWrite({ active = {}, terminalWriteEnabled = true, handoffUrl = "/tasks", actionDescription = "complete this task action", requireLegacyWallet = false } = {}) {
  if (active.isL1 && (active.status !== "linked" || !active.address)) {
    return { status: 409, body: l1WalletNotLinkedBody({ chainId: active.chainId, handoffUrl, actionDescription }) };
  }
  if (!active.isL1 && requireLegacyWallet && (active.status !== "linked" || !active.address)) {
    return { status: 409, body: { ok: false, error: "wallet_not_linked", message: `Link a PFT wallet in Task Node before attempting to ${actionDescription}.`, handoffUrl } };
  }
  if (!active.isL1 && !terminalWriteEnabled) {
    return { status: 409, body: { ok: false, error: "wallet_action_required", message: "This Task Node deployment still requires wallet-signed task actions.", handoffUrl } };
  }
  return null;
}

export function decorateTerminalReward(reward = {}, { active = {}, env = process.env } = {}) {
  const isL1 = Boolean(active?.isL1);
  const meta = reward?.metadata && typeof reward.metadata === "object" ? reward.metadata : {};
  const txHash = safeText(reward?.txHash || "", 240);
  const rawOrderHash = safeText(meta.orderHash || meta.order_hash || "", 240);
  const rawLane = safeText(meta.paymentLane || meta.payment_lane || meta.lane || "", 40).toLowerCase();

  if (!isL1) {
    const pftlExplorerUrl = safeText(env?.TASKNODE_PFTL_EXPLORER_URL || env?.PFTL_EXPLORER_URL || "", 500);
    return {
      ...reward,
      chainId: LEGACY_CHAIN_ID,
      lane: "legacy",
      orderHash: "",
      txHash,
      explorerUrl: transactionExplorerHref(txHash, pftlExplorerUrl, { networkMode: NETWORK_MODES.LEGACY }) || "",
    };
  }

  const chainId = safeText(meta.chainId || active.chainId || active.l1ChainId || L1_CHAIN_ID, 80);
  const l1ExplorerBase = safeText(env?.VITE_L1_EXPLORER_URL || env?.L1_EXPLORER_URL || DEFAULT_L1_EXPLORER_URL, 500);
  const inferredFastPay = rawLane === "fastpay" || Boolean(rawOrderHash) || isLowerHexLength(txHash, 96);
  const lane = rawLane || (inferredFastPay ? "fastpay" : "consensus_pft");
  const orderHash = lane === "fastpay"
    ? (rawOrderHash || (isLowerHexLength(txHash, 96) ? txHash.toLowerCase() : ""))
    : rawOrderHash;
  const explorerUrl = lane === "fastpay" && orderHash
    ? l1FastPayOrderExplorerUrl(orderHash, l1ExplorerBase, { chainId })
    : l1TxExplorerUrl(txHash || orderHash, l1ExplorerBase, { chainId });

  return {
    ...reward,
    chainId,
    lane,
    orderHash: orderHash || "",
    txHash,
    explorerUrl: explorerUrl || "",
  };
}

export async function handleTerminalNetworkModeRoute({
  json,
  readJson,
  req,
  res,
  session,
  env = process.env,
}) {
  if (req.method !== "GET" && req.method !== "PUT") {
    json(res, 405, {
      ok: false,
      error: "network_mode_method_not_allowed",
      message: "Use GET or PUT for Task Node network mode.",
    });
    return true;
  }
  try {
    if (req.method === "PUT") {
      const payload = await readJson(req, 4096);
      await setAccountNetworkMode(session.accountId, payload?.mode, { env });
      clearAgentAccountIdentityCache(session.accountId);
    }
    const snapshot = await getAccountNetworkModeSnapshot(session.accountId, { env, throwOnWalletError: true });
    json(res, 200, snapshot);
  } catch (error) {
    json(res, error?.status || 500, {
      ok: false,
      error: error?.code || error?.message || "account_network_mode_failed",
      message: error?.message || "Task Node network mode could not be updated.",
    });
  }
  return true;
}
