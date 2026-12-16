import { CHAIN_ID as DEFAULT_CHAIN_ID } from "../../../shared/l1-domain.js";
import { validateWalletChallengeMessage } from "../../../shared/wallet-challenge-guard.js";
import { bytesToHex, isOptionDAddress, toUint8Array } from "../../../shared/l1-message-protocol.js";

const TASK_TRANSITION_SCHEMA_V2 = "pf.task.transition_signature.v2";

function safeText(value = "", max = 4000) {
  return String(value ?? "").trim().slice(0, max);
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function sha256Hex(value = "") {
  const bytes = new TextEncoder().encode(String(value || ""));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function taskTransitionSignatureMessageV2({
  payload = {},
  role = "actor",
  transition = "",
  taskId = "",
  signerWallet = "",
  keyEpoch = 1,
  chainId = DEFAULT_CHAIN_ID,
} = {}) {
  const digest = `sha256:${await sha256Hex(stableJson(payload))}`;
  const cleanChain = safeText(chainId, 80) || DEFAULT_CHAIN_ID;
  const epoch = Number(keyEpoch);
  return {
    digest,
    message: [
      "Post Fiat Task Node task transition",
      "Purpose: task_transition",
      `Schema: ${TASK_TRANSITION_SCHEMA_V2}`,
      `Chain-ID: ${cleanChain}`,
      `Role: ${safeText(role, 80)}`,
      `Task-ID: ${safeText(taskId || payload.task_id || payload.taskId, 180)}`,
      `Transition: ${safeText(transition || payload.transition || payload.status_after || payload.schema, 120)}`,
      `Signer: ${safeText(signerWallet, 128)}`,
      `Key-Epoch: ${Number.isInteger(epoch) ? epoch : 0}`,
      `Payload-Digest: ${digest}`,
    ].join("\n"),
  };
}

export async function buildActorTransitionSignatureV2({
  accountId = "",
  linkedWalletAddress = "",
  payload = {},
  taskId = "",
  transition = "",
  walletSecret = null,
  chainId = DEFAULT_CHAIN_ID,
} = {}) {
  const signerAddress = safeText(walletSecret?.l1Address || walletSecret?.address || "", 128);
  const keyEpoch = Number(walletSecret?.keyEpoch ?? walletSecret?.key_epoch ?? 1);
  if (
    !walletSecret ||
    walletSecret.accountId !== accountId ||
    !isOptionDAddress(signerAddress) ||
    (linkedWalletAddress && signerAddress !== linkedWalletAddress) ||
    !walletSecret.everydayPublicKey ||
    !walletSecret.everydaySecretKey ||
    !Number.isInteger(keyEpoch) ||
    keyEpoch < 1
  ) {
    return null;
  }

  const resolvedTaskId = safeText(taskId || payload.task_id || payload.taskId, 180);
  const resolvedTransition = safeText(transition || payload.transition || payload.status_after || payload.schema, 120);
  const cleanChain = safeText(chainId || walletSecret.chainId || DEFAULT_CHAIN_ID, 80) || DEFAULT_CHAIN_ID;
  const { digest, message } = await taskTransitionSignatureMessageV2({
    payload,
    role: "actor",
    transition: resolvedTransition,
    taskId: resolvedTaskId,
    signerWallet: signerAddress,
    keyEpoch,
    chainId: cleanChain,
  });
  validateWalletChallengeMessage(message, { purpose: "task_transition" });
  const { ml_dsa87 } = await import("@noble/post-quantum/ml-dsa.js");
  const pubBytes = toUint8Array(walletSecret.everydayPublicKey);
  const secBytes = toUint8Array(walletSecret.everydaySecretKey);
  const sigBytes = ml_dsa87.sign(new TextEncoder().encode(message), secBytes);
  return {
    schema: TASK_TRANSITION_SCHEMA_V2,
    role: "actor",
    task_id: resolvedTaskId,
    transition: resolvedTransition,
    chain_id: cleanChain,
    signer_wallet: signerAddress,
    key_epoch: keyEpoch,
    public_key: bytesToHex(pubBytes),
    payload_digest: digest,
    message,
    signature: bytesToHex(sigBytes),
    signed_at: new Date().toISOString(),
    algorithm: "ML-DSA-87",
  };
}
