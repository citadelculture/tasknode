import { CHAIN_ID as L1_CHAIN_ID } from "../shared/l1-domain.js";
import * as keypairs from "ripple-keypairs";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import {
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BYTES,
  isHexString,
  isOptionDAddress,
  toBytes,
  verifyMessageKeyBinding,
} from "./l1/message-protocol.js";

const textEncoder = new TextEncoder();

export function messageToHex(message) {
  return Array.from(textEncoder.encode(String(message || "")))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

export function verifyWalletSignature({ message, signature, publicKey, address } = {}) {
  if (!message || !signature || !publicKey || !address) return false;

  try {
    if (keypairs.deriveAddress(publicKey) !== address) return false;
    return keypairs.verify(messageToHex(message), signature, publicKey);
  } catch {
    return false;
  }
}

function normalizePubkeyHex(value) {
  if (!value) return "";
  if (typeof value === "string") return value.trim().toLowerCase();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  const candidate = value.publicKeyHex || value.public_key_hex || value.public_hex || value.everydayPubkeyHex;
  if (candidate) return String(candidate).trim().toLowerCase();
  return value.publicKey instanceof Uint8Array ? Buffer.from(value.publicKey).toString("hex") : "";
}

function decodeHexField(value) {
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  const text = String(value || "").trim();
  if (!text || text.length % 2 !== 0 || !isHexString(text)) return Buffer.alloc(0);
  return Buffer.from(text, "hex");
}

// Verifies an Option D (pf<64-hex> + ML-DSA-87 everyday key) wallet challenge signature.
// Because Option D addresses derive from the offline SLH-DSA root key, callers must supply
// expectedEverydayPubkeyHex or resolveEverydayKey(address) unless requireKeyBinding is false.
export async function verifyOptionDWalletChallenge({
  message,
  signature = null,
  signatureHex = "",
  publicKey = null,
  publicKeyHex = "",
  address = "",
  expectedEverydayPubkeyHex = "",
  resolveEverydayKey = null,
  requireKeyBinding = true,
} = {}) {
  const cleanAddress = String(address || "").trim();
  if (!isOptionDAddress(cleanAddress)) {
    return { ok: false, reason: "invalid_option_d_address" };
  }
  const msgBytes = message instanceof Uint8Array
    ? Buffer.from(message.buffer, message.byteOffset, message.byteLength)
    : Buffer.from(String(message || ""), "utf8");
  if (!msgBytes.length) return { ok: false, reason: "challenge_message_required" };

  const pkBytes = decodeHexField(publicKey ?? publicKeyHex);
  const sigBytes = decodeHexField(signature ?? signatureHex);
  if (pkBytes.length !== ML_DSA_87_PUBLIC_KEY_BYTES) {
    return { ok: false, reason: "invalid_ml_dsa_87_pubkey_length" };
  }
  if (sigBytes.length !== ML_DSA_87_SIGNATURE_BYTES) {
    return { ok: false, reason: "invalid_ml_dsa_87_signature_length" };
  }

  const presentedPubkeyHex = pkBytes.toString("hex");
  let boundPubkeyHex = normalizePubkeyHex(expectedEverydayPubkeyHex);
  let resolvedEpoch = null;
  if (!boundPubkeyHex && typeof resolveEverydayKey === "function") {
    const resolved = await resolveEverydayKey(cleanAddress);
    boundPubkeyHex = normalizePubkeyHex(resolved);
    if (resolved && typeof resolved === "object") {
      const epoch = Number(resolved.keyEpoch ?? resolved.key_epoch ?? resolved.epoch ?? 0);
      if (Number.isInteger(epoch) && epoch >= 1) resolvedEpoch = epoch;
    }
    if (!boundPubkeyHex) return { ok: false, reason: "everyday_key_not_found" };
  }
  if (requireKeyBinding && !boundPubkeyHex) {
    return { ok: false, reason: "everyday_key_binding_required" };
  }
  if (boundPubkeyHex && presentedPubkeyHex !== boundPubkeyHex) {
    return { ok: false, reason: "everyday_pubkey_mismatch" };
  }

  let valid = false;
  try {
    valid = ml_dsa87.verify(sigBytes, msgBytes, pkBytes);
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: "invalid_ml_dsa_87_signature" };

  return {
    ok: true,
    algorithm: "ML-DSA-87",
    address: cleanAddress,
    publicKeyHex: presentedPubkeyHex,
    ...(resolvedEpoch !== null ? { keyEpoch: resolvedEpoch } : {}),
  };
}

// Verifies a signed MessageKeyBinding (defaulting to strict Option D ML-DSA-87 + pf<64-hex>).
export async function verifyOptionDMessageKeyBinding(
  bindingOrBytes,
  {
    expectedChainId = L1_CHAIN_ID,
    expectedAccount = "",
    minKnownEpoch = 0,
    expectedKeyEpoch = null,
    expectedAccountPubkeyHex = "",
    resolveEverydayKey = null,
    allowLegacyMlDsa65 = false,
  } = {}
) {
  const verified = await verifyMessageKeyBinding(bindingOrBytes, {
    expectedChainId,
    expectedAccount,
    minKnownEpoch,
    expectedKeyEpoch,
    expectedAccountPubkeyHex,
    resolveEverydayKey,
    allowLegacyMlDsa65,
  });
  if (!verified.ok) return verified;
  return {
    ...verified,
    l1Address: verified.binding.account,
    chainId: verified.binding.chainId,
    everydayPubkeyHex: verified.accountPubkeyHex,
    xwingPubkeyHex: verified.xwingPublicKeyHex,
    xwingKeyId: verified.keyIdHex,
    xwingBindSigHex: verified.signatureHex,
  };
}

// Verifies both an Option D ML-DSA-87 wallet challenge AND a signed X-Wing MessageKeyBinding,
// ensuring they bind the exact same pf<64-hex> account and everyday ML-DSA-87 public key.
export async function verifyOptionDWalletBootstrap({
  challengeMessage,
  challengeSignature = null,
  challengeSignatureHex = "",
  bindingOrBytes,
  expectedChainId = L1_CHAIN_ID,
  expectedAddress = "",
  expectedEverydayPubkeyHex = "",
  minKnownEpoch = 0,
  resolveEverydayKey = null,
} = {}) {
  const bindingResult = await verifyOptionDMessageKeyBinding(bindingOrBytes, {
    expectedChainId,
    expectedAccount: expectedAddress,
    minKnownEpoch,
    expectedAccountPubkeyHex: expectedEverydayPubkeyHex,
    resolveEverydayKey,
    allowLegacyMlDsa65: false,
  });
  if (!bindingResult.ok) {
    return { ok: false, reason: `key_binding_${bindingResult.reason}` };
  }

  const challengeResult = await verifyOptionDWalletChallenge({
    message: challengeMessage,
    signature: challengeSignature,
    signatureHex: challengeSignatureHex,
    publicKeyHex: bindingResult.everydayPubkeyHex,
    address: bindingResult.l1Address,
    expectedEverydayPubkeyHex: bindingResult.everydayPubkeyHex,
    requireKeyBinding: true,
  });
  if (!challengeResult.ok) {
    return { ok: false, reason: `challenge_${challengeResult.reason}` };
  }

  return {
    ok: true,
    l1Address: bindingResult.l1Address,
    chainId: bindingResult.chainId,
    everydayPubkeyHex: bindingResult.everydayPubkeyHex,
    keyEpoch: bindingResult.keyEpoch,
    xwingPubkeyHex: bindingResult.xwingPubkeyHex,
    xwingKeyId: bindingResult.xwingKeyId,
    xwingBindSigHex: bindingResult.xwingBindSigHex,
    bindingBytesHex: toBytes(
      bindingOrBytes instanceof Uint8Array || typeof bindingOrBytes === "string"
        ? bindingOrBytes
        : bindingResult.binding.signature
    ).toString("hex"),
  };
}
