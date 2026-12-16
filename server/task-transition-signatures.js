import { CHAIN_ID as TASK_TRANSITION_DEFAULT_CHAIN_ID } from "../shared/l1-domain.js";
import { createHash } from "node:crypto";
import * as keypairs from "ripple-keypairs";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { messageToHex, verifyWalletSignature } from "./wallet-proof.js";
import {
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BYTES,
  isHexString,
  isOptionDAddress,
  toBytes,
} from "./l1/message-protocol.js";

export const TASK_TRANSITION_SIGNATURE_SCHEMA_V1 = "pf.task.transition_signature.v1";
export const TASK_TRANSITION_SIGNATURE_SCHEMA_V2 = "pf.task.transition_signature.v2";
export { TASK_TRANSITION_DEFAULT_CHAIN_ID };

function safeText(value = "", max = 4000) {
  return String(value ?? "").trim().slice(0, max);
}

function safeObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function normalizePubkeyHex(value) {
  if (!value) return "";
  if (typeof value === "string") return value.trim().toLowerCase();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  const candidate = value.publicKeyHex || value.public_key_hex || value.public_hex || value.everydayPubkeyHex;
  if (candidate) return String(candidate).trim().toLowerCase();
  return value.publicKey instanceof Uint8Array ? Buffer.from(value.publicKey).toString("hex") : "";
}

function decodeHexBytes(value) {
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  const text = String(value || "").trim();
  if (!text || text.length % 2 !== 0 || !isHexString(text)) return Buffer.alloc(0);
  return Buffer.from(text, "hex");
}

export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sha256Hex(value) {
  return createHash("sha256").update(typeof value === "string" ? value : stableJson(value), "utf8").digest("hex");
}

export function taskTransitionSignatureMessage({
  payload = {},
  role = "actor",
  transition = "",
  taskId = "",
} = {}) {
  const digest = `sha256:${sha256Hex(payload)}`;
  return [
    "Post Fiat Task Node task transition",
    "Purpose: task_transition",
    `Role: ${safeText(role, 80)}`,
    `Task-ID: ${safeText(taskId || payload.task_id || payload.taskId, 180)}`,
    `Transition: ${safeText(transition || payload.transition || payload.status_after || payload.schema, 120)}`,
    `Payload-Digest: ${digest}`,
  ].join("\n");
}

export function taskTransitionSignatureMessageV2({
  payload = {},
  role = "actor",
  transition = "",
  taskId = "",
  signerWallet = "",
  keyEpoch = 1,
  chainId = TASK_TRANSITION_DEFAULT_CHAIN_ID,
} = {}) {
  const digest = `sha256:${sha256Hex(payload)}`;
  const cleanChain = safeText(chainId, 80) || TASK_TRANSITION_DEFAULT_CHAIN_ID;
  const epoch = Number(keyEpoch);
  return [
    "Post Fiat Task Node task transition",
    "Purpose: task_transition",
    `Schema: ${TASK_TRANSITION_SIGNATURE_SCHEMA_V2}`,
    `Chain-ID: ${cleanChain}`,
    `Role: ${safeText(role, 80)}`,
    `Task-ID: ${safeText(taskId || payload.task_id || payload.taskId, 180)}`,
    `Transition: ${safeText(transition || payload.transition || payload.status_after || payload.schema, 120)}`,
    `Signer: ${safeText(signerWallet, 128)}`,
    `Key-Epoch: ${Number.isInteger(epoch) ? epoch : 0}`,
    `Payload-Digest: ${digest}`,
  ].join("\n");
}

export function signTaskTransitionV2({
  payload = {},
  signerAccount = "",
  signerWallet = null,
  publicKey = null,
  secretKey = null,
  keyEpoch = 1,
  chainId = TASK_TRANSITION_DEFAULT_CHAIN_ID,
  role = "authority",
  transition = "",
  signedAt = new Date().toISOString(),
} = {}) {
  const account = safeText(
    signerAccount || signerWallet?.l1Address || signerWallet?.account || signerWallet?.address || "",
    128
  );
  if (!isOptionDAddress(account)) {
    throw new Error("task_transition_v2_option_d_account_required");
  }
  const epoch = Number(keyEpoch ?? signerWallet?.keyEpoch ?? signerWallet?.key_epoch ?? 1);
  if (!Number.isInteger(epoch) || epoch < 1) {
    throw new Error("task_transition_v2_key_epoch_invalid");
  }
  const pkBytes = toBytes(publicKey ?? signerWallet?.everydayPublicKey ?? signerWallet?.publicKey);
  const skBytes = toBytes(secretKey ?? signerWallet?.everydaySecretKey ?? signerWallet?.secretKey);
  if (pkBytes.length !== ML_DSA_87_PUBLIC_KEY_BYTES) {
    throw new Error("task_transition_v2_ml_dsa_87_pubkey_invalid");
  }
  if (!skBytes.length) {
    throw new Error("task_transition_v2_ml_dsa_87_secret_key_required");
  }

  const cleanChain = safeText(chainId, 80) || TASK_TRANSITION_DEFAULT_CHAIN_ID;
  const taskId = safeText(payload.task_id || payload.taskId, 180);
  const resolvedTransition = safeText(transition || payload.transition || payload.status_after || payload.schema, 120);
  const message = taskTransitionSignatureMessageV2({
    payload,
    role,
    transition: resolvedTransition,
    taskId,
    signerWallet: account,
    keyEpoch: epoch,
    chainId: cleanChain,
  });
  const sigBytes = Buffer.from(ml_dsa87.sign(Buffer.from(message, "utf8"), skBytes));

  return {
    schema: TASK_TRANSITION_SIGNATURE_SCHEMA_V2,
    role: safeText(role, 80),
    task_id: taskId,
    transition: resolvedTransition,
    chain_id: cleanChain,
    signer_wallet: account,
    key_epoch: epoch,
    public_key: pkBytes.toString("hex"),
    payload_digest: `sha256:${sha256Hex(payload)}`,
    message,
    signature: sigBytes.toString("hex"),
    signed_at: signedAt,
    algorithm: "ML-DSA-87",
  };
}

export function signTaskTransition(options = {}) {
  const {
    payload = {},
    signerWallet = null,
    signerAccount = "",
    algorithm = "",
    role = "authority",
    transition = "",
    signedAt = new Date().toISOString(),
  } = options;
  const candidateL1 = safeText(signerAccount || signerWallet?.l1Address || signerWallet?.account || "", 128);
  if (isOptionDAddress(candidateL1) || safeText(algorithm, 40).toUpperCase() === "ML-DSA-87") {
    return signTaskTransitionV2(options);
  }
  if (!signerWallet?.privateKey || !signerWallet?.publicKey || !signerWallet?.classicAddress) {
    throw new Error("task_transition_signer_wallet_required");
  }
  const taskId = safeText(payload.task_id || payload.taskId, 180);
  const message = taskTransitionSignatureMessage({ payload, role, transition, taskId });
  return {
    schema: TASK_TRANSITION_SIGNATURE_SCHEMA_V1,
    role: safeText(role, 80),
    task_id: taskId,
    transition: safeText(transition || payload.transition || payload.status_after || payload.schema, 120),
    signer_wallet: signerWallet.classicAddress,
    public_key: signerWallet.publicKey,
    payload_digest: `sha256:${sha256Hex(payload)}`,
    message,
    signature: keypairs.sign(messageToHex(message), signerWallet.privateKey),
    signed_at: signedAt,
    algorithm: "ripple-keypairs.secp256k1",
  };
}

export function verifyTaskTransitionSignatureV2({
  payload = {},
  signature = {},
  expectedSignerWallet = "",
  expectedChainId = "",
  expectedKeyEpoch = null,
  minKeyEpoch = 0,
  expectedEverydayPubkeyHex = "",
  resolveEverydayKey = null,
  requireKeyBinding = true,
} = {}) {
  const envelope = safeObject(signature);
  const payloadDigest = `sha256:${sha256Hex(payload)}`;
  if (!Object.keys(envelope).length) {
    return { present: false, verified: false, reason: "signature_missing" };
  }
  const signerWallet = safeText(envelope.signer_wallet || envelope.address, 128);
  const chainId = safeText(envelope.chain_id || envelope.chainId || TASK_TRANSITION_DEFAULT_CHAIN_ID, 80);
  const keyEpoch = Number(envelope.key_epoch ?? envelope.keyEpoch ?? 0);
  const baseMeta = {
    present: true,
    schema: TASK_TRANSITION_SIGNATURE_SCHEMA_V2,
    algorithm: "ML-DSA-87",
    signerWallet,
    keyEpoch,
    chainId,
    payloadDigest,
  };

  if (!isOptionDAddress(signerWallet)) {
    return { ...baseMeta, verified: false, reason: "invalid_option_d_signer_wallet" };
  }
  if (!Number.isInteger(keyEpoch) || keyEpoch < 1) {
    return { ...baseMeta, verified: false, reason: "invalid_key_epoch" };
  }
  if (expectedSignerWallet && signerWallet !== safeText(expectedSignerWallet, 128)) {
    return { ...baseMeta, verified: false, reason: "signer_account_mismatch" };
  }
  if (expectedChainId && chainId !== safeText(expectedChainId, 80)) {
    return { ...baseMeta, verified: false, reason: "chain_id_mismatch" };
  }
  if (minKeyEpoch && keyEpoch < Number(minKeyEpoch)) {
    return { ...baseMeta, verified: false, reason: "key_epoch_rollback" };
  }
  if (expectedKeyEpoch !== null && expectedKeyEpoch !== undefined && keyEpoch !== Number(expectedKeyEpoch)) {
    return { ...baseMeta, verified: false, reason: "key_epoch_mismatch" };
  }
  if (safeText(envelope.payload_digest, 180) !== payloadDigest) {
    return {
      ...baseMeta,
      verified: false,
      reason: "payload_digest_mismatch",
      signatureDigest: safeText(envelope.payload_digest, 180),
    };
  }

  const expectedMessage = taskTransitionSignatureMessageV2({
    payload,
    role: envelope.role,
    transition: envelope.transition,
    taskId: envelope.task_id,
    signerWallet,
    keyEpoch,
    chainId,
  });
  if (safeText(envelope.message, 4000) !== expectedMessage) {
    return { ...baseMeta, verified: false, reason: "signature_message_mismatch" };
  }

  const pkBytes = decodeHexBytes(envelope.public_key || envelope.publicKey);
  const sigBytes = decodeHexBytes(envelope.signature);
  if (pkBytes.length !== ML_DSA_87_PUBLIC_KEY_BYTES) {
    return { ...baseMeta, verified: false, reason: "invalid_ml_dsa_87_pubkey_length" };
  }
  if (sigBytes.length !== ML_DSA_87_SIGNATURE_BYTES) {
    return { ...baseMeta, verified: false, reason: "invalid_ml_dsa_87_signature_length" };
  }

  const presentedPubkeyHex = pkBytes.toString("hex");
  let boundPubkeyHex = normalizePubkeyHex(expectedEverydayPubkeyHex);
  let resolvedEpoch = null;
  if (!boundPubkeyHex && typeof resolveEverydayKey === "function") {
    const resolved = resolveEverydayKey(signerWallet);
    if (resolved && typeof resolved.then === "function") {
      return { ...baseMeta, verified: false, reason: "async_resolver_requires_verifyTaskTransitionSignatureAsync" };
    }
    boundPubkeyHex = normalizePubkeyHex(resolved);
    if (resolved && typeof resolved === "object") {
      const ep = Number(resolved.keyEpoch ?? resolved.key_epoch ?? resolved.epoch ?? 0);
      if (Number.isInteger(ep) && ep >= 1) resolvedEpoch = ep;
    }
    if (!boundPubkeyHex) {
      return { ...baseMeta, verified: false, reason: "everyday_key_not_found" };
    }
  }
  if (requireKeyBinding && !boundPubkeyHex) {
    return { ...baseMeta, verified: false, reason: "everyday_key_binding_required" };
  }
  if (boundPubkeyHex && presentedPubkeyHex !== boundPubkeyHex) {
    return { ...baseMeta, verified: false, reason: "everyday_pubkey_mismatch" };
  }
  if (resolvedEpoch !== null && keyEpoch !== resolvedEpoch) {
    return { ...baseMeta, verified: false, reason: "key_epoch_mismatch" };
  }

  let verified = false;
  try {
    verified = ml_dsa87.verify(sigBytes, Buffer.from(expectedMessage, "utf8"), pkBytes);
  } catch {
    verified = false;
  }
  return {
    ...baseMeta,
    verified,
    reason: verified ? "verified" : "signature_invalid",
  };
}

export function verifyTaskTransitionSignature(options = {}) {
  const { payload = {}, signature = {}, expectedSignerWallet = "" } = options;
  const envelope = safeObject(signature);
  const payloadDigest = `sha256:${sha256Hex(payload)}`;
  if (!Object.keys(envelope).length) {
    return { present: false, verified: false, reason: "signature_missing" };
  }
  const schema = safeText(envelope.schema, 80);
  const algorithm = safeText(envelope.algorithm, 40).toUpperCase();
  if (schema === TASK_TRANSITION_SIGNATURE_SCHEMA_V2 || algorithm === "ML-DSA-87") {
    return verifyTaskTransitionSignatureV2(options);
  }

  if (expectedSignerWallet && safeText(envelope.signer_wallet || envelope.address, 128) !== safeText(expectedSignerWallet, 128)) {
    return { present: true, verified: false, reason: "signer_account_mismatch", payloadDigest };
  }
  if (safeText(envelope.payload_digest, 180) !== payloadDigest) {
    return {
      present: true,
      verified: false,
      reason: "payload_digest_mismatch",
      payloadDigest,
      signatureDigest: safeText(envelope.payload_digest, 180),
    };
  }
  const expectedMessage = taskTransitionSignatureMessage({
    payload,
    role: envelope.role,
    transition: envelope.transition,
    taskId: envelope.task_id,
  });
  if (safeText(envelope.message, 2000) !== expectedMessage) {
    return { present: true, verified: false, reason: "signature_message_mismatch", payloadDigest };
  }
  const verified = verifyWalletSignature({
    message: expectedMessage,
    signature: envelope.signature,
    publicKey: envelope.public_key || envelope.publicKey,
    address: envelope.signer_wallet || envelope.address,
  });
  return {
    present: true,
    verified,
    reason: verified ? "verified" : "signature_invalid",
    schema: schema || TASK_TRANSITION_SIGNATURE_SCHEMA_V1,
    algorithm: envelope.algorithm || "ripple-keypairs.secp256k1",
    payloadDigest,
  };
}

export async function verifyTaskTransitionSignatureAsync(options = {}) {
  const { signature = {}, resolveEverydayKey = null, expectedEverydayPubkeyHex = "", expectedKeyEpoch = null } = options;
  const envelope = safeObject(signature);
  const isV2 =
    safeText(envelope.schema, 80) === TASK_TRANSITION_SIGNATURE_SCHEMA_V2 ||
    safeText(envelope.algorithm, 40).toUpperCase() === "ML-DSA-87";

  if (isV2 && !expectedEverydayPubkeyHex && typeof resolveEverydayKey === "function") {
    const signerWallet = safeText(envelope.signer_wallet || envelope.address, 128);
    if (!isOptionDAddress(signerWallet)) {
      return verifyTaskTransitionSignatureV2({ ...options, resolveEverydayKey: null });
    }
    const resolved = await resolveEverydayKey(signerWallet);
    const resolvedHex = normalizePubkeyHex(resolved);
    if (!resolvedHex) {
      return {
        present: true,
        verified: false,
        reason: "everyday_key_not_found",
        schema: TASK_TRANSITION_SIGNATURE_SCHEMA_V2,
        algorithm: "ML-DSA-87",
        signerWallet,
      };
    }
    const resolvedEpoch = resolved && typeof resolved === "object"
      ? Number(resolved.keyEpoch ?? resolved.key_epoch ?? resolved.epoch ?? 0)
      : 0;
    const effectiveEpoch = expectedKeyEpoch !== null && expectedKeyEpoch !== undefined
      ? expectedKeyEpoch
      : Number.isInteger(resolvedEpoch) && resolvedEpoch >= 1
        ? resolvedEpoch
        : null;
    return verifyTaskTransitionSignatureV2({
      ...options,
      expectedEverydayPubkeyHex: resolvedHex,
      expectedKeyEpoch: effectiveEpoch,
      resolveEverydayKey: null,
    });
  }

  return verifyTaskTransitionSignature(options);
}

export function taskTransitionSignatureRequired(env = process.env) {
  return ["1", "true", "yes", "on"].includes(
    String(env.TASKNODE_TASK_TRANSITION_SIGNATURES_REQUIRED || "").trim().toLowerCase()
  );
}

export function signatureRecord(options = {}) {
  const { signature = {}, required = false } = options;
  const verification = verifyTaskTransitionSignature(options);
  if (required && !verification.verified) {
    const error = new Error(`task_transition_signature_invalid:${verification.reason}`);
    error.code = "task_transition_signature_invalid";
    error.status = 400;
    throw error;
  }
  return {
    ...safeObject(signature),
    verification,
  };
}

export async function signatureRecordAsync(options = {}) {
  const { signature = {}, required = false } = options;
  const verification = await verifyTaskTransitionSignatureAsync(options);
  if (required && !verification.verified) {
    const error = new Error(`task_transition_signature_invalid:${verification.reason}`);
    error.code = "task_transition_signature_invalid";
    error.status = 400;
    throw error;
  }
  return {
    ...safeObject(signature),
    verification,
  };
}
