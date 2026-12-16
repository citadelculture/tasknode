import { randomBytes, timingSafeEqual } from "node:crypto";
import { ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768_x25519 } from "@noble/post-quantum/hybrid.js";
import sodium from "libsodium-wrappers";
import {
  ADDRESS_DERIVATION_DOMAIN,
  ADDRESS_PREFIX,
  AEAD_KEY_BYTES,
  AEAD_NONCE_BYTES,
  AEAD_TAG_BYTES,
  BODY_ENCODING,
  CIDV1_RAW_BYTES,
  CIPHER_SUITE,
  CONTENT_KIND,
  DEFAULT_MAX_SEALED_SCAN_WRAPS,
  DOMAIN_MESSAGE_KEY_KDF,
  DOMAIN_XWING_WRAP_INFO,
  MAX_ENVELOPE_RECIPIENTS,
  MAX_MANIFEST_PLAINTEXT_BYTES,
  MAX_SINGLE_ENVELOPE_BYTES,
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BYTES,
  POINTER_FLAG,
  POINTER_TARGET,
  SCHEMA_ID,
  SIGNATURE_ALGORITHM,
  VISIBILITY,
  XWING_CIPHERTEXT_BYTES,
  XWING_PUBKEY_BYTES,
  computeCekCommitmentBytes,
  computeKeyBindingPreimageBytes,
  computeMessageAadContextBytes,
  computeRecipientKeyIdBytes,
  computeSealedRecipientTagBytes,
  deriveXWingWrapKekBytes,
  envelopeSigningPreimageBytes,
  isOptionDAddress,
  normalizeSenderKeyEpoch,
  validateManifest,
  verifyCekCommitmentBytes,
} from "../../shared/l1-message-protocol.js";
import {
  cidBinToMultibase,
  cidMultibaseToBin,
  computeRawCidV1,
  decodeIpfsCidRef,
  decodeWireFields,
  encodeIpfsCidRef,
  hashHexDomain,
  hkdfSha256,
  sha256Bytes,
  sha3_384Bytes,
  toBytes,
} from "./wire-codec.js";
import {
  buildFastPayPointerMemo,
  decodeAnyPointerMemo,
  decodeEnvelopeRaw,
  decodeFastPayPaymentRef,
  decodeLegacyPointerV4,
  decodeManifest,
  decodeManifestChunk,
  decodeMessageHeader,
  decodeMessageKeyBinding,
  decodePointerV5,
  decodeRecipientWrap,
  decodeRewardNotice,
  decodeTextMessage,
  decodeXWingEncryptionHeader,
  encodeEnvelope,
  encodeFastPayPaymentRef,
  encodeManifest,
  encodeManifestChunk,
  encodeMessageHeader,
  encodeMessageKeyBinding,
  encodePointerV5,
  encodeRecipientWrap,
  encodeRewardNotice,
  encodeTextMessage,
  encodeXWingEncryptionHeader,
} from "./message-codec.js";

export * from "../../shared/l1-message-protocol.js";
export {
  buildFastPayPointerMemo,
  cidBinToMultibase,
  cidMultibaseToBin,
  computeRawCidV1,
  decodeAnyPointerMemo,
  decodeEnvelopeRaw,
  decodeFastPayPaymentRef,
  decodeIpfsCidRef,
  decodeLegacyPointerV4,
  decodeManifest,
  decodeManifestChunk,
  decodeMessageHeader,
  decodeMessageKeyBinding,
  decodePointerV5,
  decodeRecipientWrap,
  decodeRewardNotice,
  decodeTextMessage,
  decodeWireFields,
  decodeXWingEncryptionHeader,
  encodeEnvelope,
  encodeFastPayPaymentRef,
  encodeIpfsCidRef,
  encodeManifest,
  encodeManifestChunk,
  encodeMessageHeader,
  encodeMessageKeyBinding,
  encodePointerV5,
  encodeRecipientWrap,
  encodeRewardNotice,
  encodeTextMessage,
  encodeXWingEncryptionHeader,
  hashHexDomain,
  hkdfSha256,
  sha256Bytes,
  sha3_384Bytes,
  toBytes,
};

export function addressFromPublicKey(publicKey) {
  const digest = sha3_384Bytes(
    Buffer.concat([Buffer.from(ADDRESS_DERIVATION_DOMAIN, "utf8"), Buffer.from([0]), toBytes(publicKey)])
  );
  return `${ADDRESS_PREFIX}${digest.subarray(0, 20).toString("hex")}`;
}

export function envelopeSigningPreimage(opts = {}) {
  return Buffer.from(envelopeSigningPreimageBytes(opts));
}

export function computeMessageAadContext({ chainId, headerBytes, chunkIndex = 0 }) {
  return Buffer.from(computeMessageAadContextBytes({ chainId, headerBytes, chunkIndex }));
}

export function computeRecipientKeyId(xwingPublicKey) {
  return Buffer.from(computeRecipientKeyIdBytes(xwingPublicKey));
}

export function computeCekCommitment(cek, aadContext) {
  return Buffer.from(computeCekCommitmentBytes(cek, aadContext));
}

export function verifyCekCommitment(commitment, cek, aadContext) {
  return verifyCekCommitmentBytes(commitment, cek, aadContext);
}

export function computeSealedRecipientTag(xwingSharedSecret, aadContext) {
  return Buffer.from(computeSealedRecipientTagBytes(xwingSharedSecret, aadContext));
}

export function deriveXWingWrapKek(opts = {}) {
  return Buffer.from(deriveXWingWrapKekBytes(opts));
}

export function computeKeyBindingPreimage(opts = {}) {
  return Buffer.from(computeKeyBindingPreimageBytes(opts));
}

export function deriveMessageKemSeed({ masterEntropy, chainId }) {
  return hkdfSha256({
    ikm: toBytes(masterEntropy),
    salt: Buffer.from(String(chainId || ""), "utf8"),
    info: Buffer.from(DOMAIN_MESSAGE_KEY_KDF, "utf8"),
    length: 32,
  });
}

export function generateMlDsa65Keypair(seed = null) {
  const kp = seed ? ml_dsa65.keygen(toBytes(seed)) : ml_dsa65.keygen();
  const publicKey = Buffer.from(kp.publicKey);
  const secretKey = Buffer.from(kp.secretKey);
  return {
    publicKey,
    secretKey,
    publicKeyHex: publicKey.toString("hex"),
    account: addressFromPublicKey(publicKey),
    algorithm: SIGNATURE_ALGORITHM.ML_DSA_65,
  };
}

export function generateMlDsa87Keypair(seed = null, { account = "" } = {}) {
  const kp = seed ? ml_dsa87.keygen(toBytes(seed)) : ml_dsa87.keygen();
  const publicKey = Buffer.from(kp.publicKey);
  const secretKey = Buffer.from(kp.secretKey);
  return {
    publicKey,
    secretKey,
    publicKeyHex: publicKey.toString("hex"),
    ...(account ? { account } : {}),
    algorithm: SIGNATURE_ALGORITHM.ML_DSA_87,
  };
}

export function generateXWingKeypair(seed = null) {
  const kp = seed ? ml_kem768_x25519.keygen(toBytes(seed)) : ml_kem768_x25519.keygen();
  const publicKey = Buffer.from(kp.publicKey);
  const secretKey = Buffer.from(kp.secretKey);
  const keyId = sha256Bytes(publicKey);
  return { publicKey, secretKey, keyId, keyIdHex: keyId.toString("hex") };
}

function normalizeResolvedPubkeyHex(resolved) {
  if (!resolved) return "";
  if (typeof resolved === "string") return resolved.trim().toLowerCase();
  if (resolved instanceof Uint8Array) return Buffer.from(resolved).toString("hex");
  const candidate = resolved.publicKeyHex || resolved.public_key_hex || resolved.public_hex || resolved.everydayPubkeyHex;
  if (candidate) return String(candidate).trim().toLowerCase();
  return resolved.publicKey instanceof Uint8Array ? Buffer.from(resolved.publicKey).toString("hex") : "";
}

function matchesResolvedEpoch(resolved, senderKeyEpoch) {
  // Older resolvers return only a key. Epoch-aware resolvers may also
  // return the appointment they selected for this account.
  const epoch = resolved?.senderKeyEpoch ?? resolved?.sender_key_epoch ?? resolved?.keyEpoch ?? resolved?.key_epoch ?? resolved?.epoch;
  if (!senderKeyEpoch || epoch == null) return true;
  try { return normalizeSenderKeyEpoch(epoch) === senderKeyEpoch; } catch { return false; }
}

function resolveSignatureAlgorithm(explicitAlgorithm, publicKeyBytes) {
  if (explicitAlgorithm) return Number(explicitAlgorithm);
  if (publicKeyBytes.length === ML_DSA_87_PUBLIC_KEY_BYTES) return SIGNATURE_ALGORITHM.ML_DSA_87;
  return SIGNATURE_ALGORITHM.ML_DSA_65;
}

export function signMessageKeyBinding({
  chainId,
  chain_id,
  account,
  xwingPublicKey,
  xwing_public_key,
  createdAtUnixMs,
  created_at_unix_ms,
  keyEpoch,
  key_epoch,
  senderKeyEpoch,
  sender_key_epoch,
  signatureAlgorithm = 0,
  accountPubkey,
  account_pubkey,
  accountSecretKey,
  account_secret_key,
} = {}) {
  const resolvedChainId = String(chainId ?? chain_id ?? "");
  const resolvedAccount = String(account ?? "");
  const xwingPk = toBytes(xwingPublicKey ?? xwing_public_key);
  if (xwingPk.length !== XWING_PUBKEY_BYTES) throw new Error(`xwing_public_key_must_be_${XWING_PUBKEY_BYTES}_bytes`);
  const pubkey = toBytes(accountPubkey ?? account_pubkey);
  const secretKey = toBytes(accountSecretKey ?? account_secret_key);
  const alg = resolveSignatureAlgorithm(signatureAlgorithm, pubkey);
  const epoch = Number(keyEpoch ?? key_epoch ?? 1);
  const senderEpoch = normalizeSenderKeyEpoch(senderKeyEpoch ?? sender_key_epoch ?? 0);
  if (!Number.isInteger(epoch) || epoch < 1) throw new Error("message_key_binding_key_epoch_invalid");
  const createdMs = createdAtUnixMs ?? created_at_unix_ms ?? Date.now();
  const keyId = computeRecipientKeyId(xwingPk);

  if (alg === SIGNATURE_ALGORITHM.ML_DSA_87) {
    if (pubkey.length !== ML_DSA_87_PUBLIC_KEY_BYTES) throw new Error("invalid_ml_dsa_87_pubkey_length");
    if (!isOptionDAddress(resolvedAccount)) throw new Error("option_d_account_required_for_ml_dsa_87");
  } else if (alg === SIGNATURE_ALGORITHM.ML_DSA_65) {
    if (pubkey.length !== ML_DSA_65_PUBLIC_KEY_BYTES) throw new Error("invalid_ml_dsa_65_pubkey_length");
    if (resolvedAccount !== addressFromPublicKey(pubkey)) throw new Error("ml_dsa_65_account_pubkey_mismatch");
  } else {
    throw new Error(`unsupported_signature_algorithm:${alg}`);
  }

  const preimage = computeKeyBindingPreimage({
    chainId: resolvedChainId,
    account: resolvedAccount,
    xwingPublicKey: xwingPk,
    keyId,
    createdAtUnixMs: createdMs,
    keyEpoch: epoch,
    senderKeyEpoch: senderEpoch,
  });
  const scheme = alg === SIGNATURE_ALGORITHM.ML_DSA_87 ? ml_dsa87 : ml_dsa65;
  const signature = Buffer.from(scheme.sign(preimage, secretKey));
  const binding = {
    chainId: resolvedChainId,
    account: resolvedAccount,
    xwingPublicKey: xwingPk,
    xwingPublicKeyHex: xwingPk.toString("hex"),
    keyId,
    keyIdHex: keyId.toString("hex"),
    createdAtUnixMs: createdMs,
    keyEpoch: epoch,
    senderKeyEpoch: senderEpoch,
    signatureAlgorithm: alg,
    accountPubkey: pubkey,
    accountPubkeyHex: pubkey.toString("hex"),
    signature,
    signatureHex: signature.toString("hex"),
  };
  return { binding, bytes: encodeMessageKeyBinding(binding) };
}

export async function verifyMessageKeyBinding(
  bindingOrBytes,
  {
    expectedChainId = "",
    expectedAccount = "",
    minKnownEpoch = 0,
    expectedKeyEpoch = null,
    expectedAccountPubkeyHex = "",
    resolveEverydayKey = null,
    allowLegacyMlDsa65 = true,
    strictOptionD = false,
  } = {}
) {
  let binding;
  try {
    binding = Buffer.isBuffer(bindingOrBytes) || bindingOrBytes instanceof Uint8Array || typeof bindingOrBytes === "string"
      ? decodeMessageKeyBinding(bindingOrBytes)
      : {
          ...bindingOrBytes,
          xwingPublicKey: toBytes(bindingOrBytes?.xwingPublicKey ?? bindingOrBytes?.xwing_public_key),
          keyId: toBytes(bindingOrBytes?.keyId ?? bindingOrBytes?.key_id),
          accountPubkey: toBytes(bindingOrBytes?.accountPubkey ?? bindingOrBytes?.account_pubkey),
          signature: toBytes(bindingOrBytes?.signature),
          chainId: String(bindingOrBytes?.chainId ?? bindingOrBytes?.chain_id ?? ""),
          account: String(bindingOrBytes?.account ?? ""),
          createdAtUnixMs: Number(bindingOrBytes?.createdAtUnixMs ?? bindingOrBytes?.created_at_unix_ms ?? 0),
          keyEpoch: Number(bindingOrBytes?.keyEpoch ?? bindingOrBytes?.key_epoch ?? 0),
          senderKeyEpoch: normalizeSenderKeyEpoch(bindingOrBytes?.senderKeyEpoch ?? bindingOrBytes?.sender_key_epoch ?? 0),
          signatureAlgorithm: Number(bindingOrBytes?.signatureAlgorithm ?? bindingOrBytes?.signature_algorithm ?? 0),
        };
  } catch (error) {
    return { ok: false, reason: error?.message || "message_key_binding_decode_failed" };
  }

  if (binding.xwingPublicKey.length !== XWING_PUBKEY_BYTES) {
    return { ok: false, reason: "invalid_xwing_public_key_length" };
  }
  const expectedKeyId = computeRecipientKeyId(binding.xwingPublicKey);
  if (binding.keyId.length !== 32 || !timingSafeEqual(binding.keyId, expectedKeyId)) {
    return { ok: false, reason: "xwing_key_id_mismatch" };
  }
  if (expectedChainId && binding.chainId !== expectedChainId) {
    return { ok: false, reason: "chain_id_mismatch" };
  }
  if (expectedAccount && binding.account !== expectedAccount) {
    return { ok: false, reason: "account_mismatch" };
  }
  if (!Number.isInteger(binding.keyEpoch) || binding.keyEpoch < 1 || binding.keyEpoch > 0xffffffff) {
    return { ok: false, reason: "invalid_key_epoch" };
  }
  if (minKnownEpoch && binding.keyEpoch < minKnownEpoch) {
    return { ok: false, reason: "key_epoch_rollback" };
  }
  if (expectedKeyEpoch !== null && expectedKeyEpoch !== undefined && binding.keyEpoch !== Number(expectedKeyEpoch)) {
    return { ok: false, reason: "key_epoch_mismatch" };
  }

  const accountPubkeyHex = binding.accountPubkey.toString("hex");
  const preimage = computeKeyBindingPreimage(binding);

  if (binding.signatureAlgorithm === SIGNATURE_ALGORITHM.ML_DSA_65) {
    if (!allowLegacyMlDsa65 || strictOptionD) return { ok: false, reason: "legacy_ml_dsa_65_not_allowed" };
    if (binding.accountPubkey.length !== ML_DSA_65_PUBLIC_KEY_BYTES || binding.signature.length !== ML_DSA_65_SIGNATURE_BYTES) {
      return { ok: false, reason: "invalid_ml_dsa_65_key_or_signature_length" };
    }
    if (binding.account !== addressFromPublicKey(binding.accountPubkey)) {
      return { ok: false, reason: "account_pubkey_mismatch" };
    }
    if (expectedAccountPubkeyHex && accountPubkeyHex !== String(expectedAccountPubkeyHex).trim().toLowerCase()) {
      return { ok: false, reason: "account_pubkey_mismatch" };
    }
    let valid = false;
    try { valid = ml_dsa65.verify(binding.signature, preimage, binding.accountPubkey); } catch { valid = false; }
    if (!valid) return { ok: false, reason: "invalid_ml_dsa_65_signature" };
  } else if (binding.signatureAlgorithm === SIGNATURE_ALGORITHM.ML_DSA_87) {
    if (binding.accountPubkey.length !== ML_DSA_87_PUBLIC_KEY_BYTES || binding.signature.length !== ML_DSA_87_SIGNATURE_BYTES) {
      return { ok: false, reason: "invalid_ml_dsa_87_key_or_signature_length" };
    }
    if (strictOptionD && !binding.senderKeyEpoch) return { ok: false, reason: "sender_key_epoch_required" };
    if (!isOptionDAddress(binding.account)) return { ok: false, reason: "invalid_option_d_account" };
    let boundPubkeyHex = String(expectedAccountPubkeyHex || "").trim().toLowerCase();
    if (!boundPubkeyHex && typeof resolveEverydayKey === "function") {
      const resolved = await resolveEverydayKey(binding.account, binding.senderKeyEpoch);
      if (!matchesResolvedEpoch(resolved, binding.senderKeyEpoch)) return { ok: false, reason: "sender_key_epoch_mismatch" };
      boundPubkeyHex = normalizeResolvedPubkeyHex(resolved);
      if (!boundPubkeyHex) return { ok: false, reason: "everyday_key_not_found" };
    }
    if (!boundPubkeyHex) return { ok: false, reason: "everyday_key_binding_required" };
    if (accountPubkeyHex !== boundPubkeyHex) return { ok: false, reason: "everyday_pubkey_mismatch" };
    let valid = false;
    try { valid = ml_dsa87.verify(binding.signature, preimage, binding.accountPubkey); } catch { valid = false; }
    if (!valid) return { ok: false, reason: "invalid_ml_dsa_87_signature" };
  } else {
    return { ok: false, reason: "unsupported_signature_algorithm" };
  }

  return {
    ok: true,
    binding,
    signatureAlgorithm: binding.signatureAlgorithm,
    keyEpoch: binding.keyEpoch,
    senderKeyEpoch: binding.senderKeyEpoch,
    keyIdHex: expectedKeyId.toString("hex"),
    xwingPublicKeyHex: binding.xwingPublicKey.toString("hex"),
    accountPubkeyHex,
    signatureHex: binding.signature.toString("hex"),
  };
}

function signEnvelopeWithScheme(
  scheme,
  signatureAlgorithm,
  { version = 1, headerBytes, encryptionHeaderBytes = Buffer.alloc(0), bodyBytes = Buffer.alloc(0), publicKey, secretKey } = {}
) {
  const preimage = envelopeSigningPreimage({ version, headerBytes, encryptionHeaderBytes, bodyBytes });
  const signature = Buffer.from(scheme.sign(preimage, toBytes(secretKey)));
  const rawEnvelopeBytes = encodeEnvelope({
    version,
    headerBytes,
    encryptionHeaderBytes,
    bodyBytes,
    signatureAlgorithm,
    senderPubkey: toBytes(publicKey),
    signature,
  });
  return {
    rawEnvelopeBytes,
    signature,
    cid: computeRawCidV1(rawEnvelopeBytes),
    metadataHashSha3_384: sha3_384Bytes(rawEnvelopeBytes).toString("hex"),
  };
}

export const signEnvelopeMlDsa65 = (opts) => signEnvelopeWithScheme(ml_dsa65, SIGNATURE_ALGORITHM.ML_DSA_65, opts);
export const signEnvelopeMlDsa87 = (opts) => signEnvelopeWithScheme(ml_dsa87, SIGNATURE_ALGORITHM.ML_DSA_87, opts);

// Verifies CID / metadata_hash and ML-DSA-65 or Option D ML-DSA-87 signature over exact raw bytes BEFORE decoding.
function verifyEnvelope(
  rawEnvelopeBytes,
  {
    expectedCidBin = null,
    expectedMetadataHashSha3_384 = "",
    expectedChainId = "",
    expectedSenderAccount = "",
    expectedSenderPubkeyHex = "",
    resolveEverydayKey = null,
    strictOptionD = false,
  } = {},
  allowAsync = false,
) {
  const raw = toBytes(rawEnvelopeBytes);
  if (raw.length > MAX_SINGLE_ENVELOPE_BYTES) return { ok: false, reason: "envelope_too_large" };
  const cid = computeRawCidV1(raw);
  const metadataHashSha3_384 = sha3_384Bytes(raw).toString("hex");
  if (expectedCidBin && Buffer.compare(cid.cidBin, toBytes(expectedCidBin)) !== 0) {
    return { ok: false, reason: "cid_mismatch", cid, metadataHashSha3_384 };
  }
  if (expectedMetadataHashSha3_384 && metadataHashSha3_384 !== String(expectedMetadataHashSha3_384).toLowerCase()) {
    return { ok: false, reason: "metadata_hash_mismatch", cid, metadataHashSha3_384 };
  }
  let envelope;
  try { envelope = decodeEnvelopeRaw(raw); } catch (error) {
    return { ok: false, reason: error?.message || "envelope_decode_failed", cid, metadataHashSha3_384 };
  }
  const is65 = envelope.signatureAlgorithm === SIGNATURE_ALGORITHM.ML_DSA_65;
  const is87 = envelope.signatureAlgorithm === SIGNATURE_ALGORITHM.ML_DSA_87;
  if (envelope.version !== 1 || (!is65 && !is87)) {
    return { ok: false, reason: "unsupported_envelope_version_or_algorithm", cid, metadataHashSha3_384 };
  }
  const senderPubkeyHex = envelope.senderPubkey.toString("hex");
  const preimage = envelopeSigningPreimage({
    version: envelope.version,
    headerBytes: envelope.headerBytes,
    encryptionHeaderBytes: envelope.encryptionHeaderBytes,
    bodyBytes: envelope.bodyBytes,
  });
  if (is65) {
    if (strictOptionD) return { ok: false, reason: "legacy_ml_dsa_65_not_allowed" };
    const derivedAccount = addressFromPublicKey(envelope.senderPubkey);
    if (expectedSenderAccount && derivedAccount !== expectedSenderAccount) {
      return { ok: false, reason: "sender_account_mismatch", derivedAccount, senderPubkeyHex, cid, metadataHashSha3_384 };
    }
    if (expectedSenderPubkeyHex && senderPubkeyHex !== String(expectedSenderPubkeyHex).toLowerCase()) {
      return { ok: false, reason: "sender_pubkey_mismatch", derivedAccount, senderPubkeyHex, cid, metadataHashSha3_384 };
    }
    let sigValid = false;
    try { sigValid = ml_dsa65.verify(envelope.signature, preimage, envelope.senderPubkey); } catch { sigValid = false; }
    if (!sigValid) return { ok: false, reason: "invalid_ml_dsa_65_signature", derivedAccount, senderPubkeyHex, cid, metadataHashSha3_384 };
    const header = decodeMessageHeader(envelope.headerBytes);
    if (expectedChainId && expectedChainId !== header.chainId) return { ok: false, reason: "chain_id_mismatch" };
    if (header.senderAccount !== derivedAccount) {
      return { ok: false, reason: "header_sender_account_mismatch", derivedAccount, senderPubkeyHex, header, cid, metadataHashSha3_384 };
    }
    return { ok: true, envelope, header, derivedAccount, senderAccount: derivedAccount, signatureAlgorithm: envelope.signatureAlgorithm, senderPubkeyHex, cid, metadataHashSha3_384 };
  }
  if (envelope.senderPubkey.length !== ML_DSA_87_PUBLIC_KEY_BYTES || envelope.signature.length !== ML_DSA_87_SIGNATURE_BYTES) {
    return { ok: false, reason: "invalid_ml_dsa_87_key_or_signature_length", senderPubkeyHex, cid, metadataHashSha3_384 };
  }
  let sigValid = false;
  try { sigValid = ml_dsa87.verify(envelope.signature, preimage, envelope.senderPubkey); } catch { sigValid = false; }
  if (!sigValid) return { ok: false, reason: "invalid_ml_dsa_87_signature", senderPubkeyHex, cid, metadataHashSha3_384 };
  const header = decodeMessageHeader(envelope.headerBytes);
  if (!isOptionDAddress(header.senderAccount)) {
    return { ok: false, reason: "invalid_option_d_sender_account", senderPubkeyHex, header, cid, metadataHashSha3_384 };
  }
  if (expectedChainId && expectedChainId !== header.chainId) return { ok: false, reason: "chain_id_mismatch" };
  if (expectedSenderAccount && header.senderAccount !== expectedSenderAccount) {
    return { ok: false, reason: "sender_account_mismatch", derivedAccount: header.senderAccount, senderPubkeyHex, header, cid, metadataHashSha3_384 };
  }
  if (strictOptionD && !header.senderKeyEpoch) return { ok: false, reason: "sender_key_epoch_required" };
  const details = { derivedAccount: header.senderAccount, senderPubkeyHex, header, cid, metadataHashSha3_384 };
  function checkKey(resolved) {
    const boundPubkeyHex = normalizeResolvedPubkeyHex(resolved);
    if (!boundPubkeyHex) return { ok: false, reason: "everyday_key_not_found", ...details };
    if (!matchesResolvedEpoch(resolved, header.senderKeyEpoch)) return { ok: false, reason: "sender_key_epoch_mismatch", ...details };
    if (senderPubkeyHex !== boundPubkeyHex) return { ok: false, reason: "sender_pubkey_mismatch", ...details };
    return { ok: true, envelope, senderAccount: header.senderAccount, senderKeyEpoch: header.senderKeyEpoch, signatureAlgorithm: envelope.signatureAlgorithm, ...details };
  }
  if (expectedSenderPubkeyHex) return checkKey(expectedSenderPubkeyHex);
  if (typeof resolveEverydayKey !== "function") return { ok: false, reason: "everyday_key_binding_required", ...details };
  const resolved = resolveEverydayKey(header.senderAccount, header.senderKeyEpoch);
  if (resolved && typeof resolved.then === "function") {
    if (!allowAsync) return { ok: false, reason: "async_resolver_requires_verifyEnvelopeRawAsync", ...details };
    return Promise.resolve(resolved).then(checkKey);
  }
  return checkKey(resolved);
}

export function verifyEnvelopeRaw(rawEnvelopeBytes, options = {}) {
  return verifyEnvelope(rawEnvelopeBytes, options);
}

export async function verifyEnvelopeRawAsync(rawEnvelopeBytes, options = {}) {
  return verifyEnvelope(rawEnvelopeBytes, options, true);
}

export async function encryptPrivateEnvelope({
  header,
  plaintextBodyBytes,
  recipients = [],
  signerPublicKey,
  signerSecretKey,
  signatureAlgorithm = 0,
  chunkIndex = 0,
  cek = null,
  aeadNonce = null,
  blindSealedRecipients = true,
  emitCekCommitment = true,
} = {}) {
  if (!Array.isArray(recipients) || recipients.length === 0) throw new Error("envelope_recipients_required");
  if (recipients.length > MAX_ENVELOPE_RECIPIENTS) throw new Error(`envelope_recipients_exceed_cap:${recipients.length}`);
  await sodium.ready;
  const visibility = header.visibility || VISIBILITY.PRIVATE;
  const headerBytes = encodeMessageHeader({
    ...header,
    visibility,
    cipherSuite: CIPHER_SUITE.XWING_XCHACHA20_POLY1305,
  });
  const aadContext = computeMessageAadContext({
    chainId: header.chainId || header.chain_id || "",
    headerBytes,
    chunkIndex,
  });
  const contentKey = cek ? toBytes(cek) : randomBytes(AEAD_KEY_BYTES);
  const bodyNonce = aeadNonce ? toBytes(aeadNonce) : randomBytes(AEAD_NONCE_BYTES);
  if (contentKey.length !== AEAD_KEY_BYTES) throw new Error("envelope_cek_must_be_32_bytes");
  if (bodyNonce.length !== AEAD_NONCE_BYTES) throw new Error("envelope_nonce_must_be_24_bytes");
  const ciphertext = Buffer.from(
    sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
      toBytes(plaintextBodyBytes),
      aadContext,
      null,
      bodyNonce,
      contentKey
    )
  );

  const wraps = [];
  const seenStaticIds = new Set();
  for (const recipient of recipients) {
    const pub = toBytes(recipient.xwingPublicKey || recipient.xwing_public_key || recipient.publicKey);
    if (pub.length !== XWING_PUBKEY_BYTES) throw new Error(`xwing_public_key_must_be_${XWING_PUBKEY_BYTES}_bytes`);
    const staticKeyId = computeRecipientKeyId(pub);
    const staticHex = staticKeyId.toString("hex");
    if (seenStaticIds.has(staticHex)) throw new Error("duplicate_recipient_key_id");
    seenStaticIds.add(staticHex);

    const { cipherText, sharedSecret } = ml_kem768_x25519.encapsulate(pub);
    const wireTag = visibility === VISIBILITY.SEALED && blindSealedRecipients
      ? computeSealedRecipientTag(sharedSecret, aadContext)
      : staticKeyId;
    const kek = deriveXWingWrapKek({ sharedSecret, aadContext, recipientKeyId: wireTag });
    const wrapNonce = randomBytes(AEAD_NONCE_BYTES);
    const wrappedCek = Buffer.from(
      sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(contentKey, aadContext, null, wrapNonce, kek)
    );
    wraps.push({
      recipientKeyId: wireTag,
      recipientAccount: visibility === VISIBILITY.SEALED ? "" : String(recipient.account || ""),
      xwingCiphertext: Buffer.from(cipherText),
      wrapNonce,
      wrappedCek,
    });
  }

  const cekCommitment = emitCekCommitment ? computeCekCommitment(contentKey, aadContext) : Buffer.alloc(0);
  const encryptionHeaderBytes = encodeXWingEncryptionHeader({
    cipherSuite: CIPHER_SUITE.XWING_XCHACHA20_POLY1305,
    aeadNonce: bodyNonce,
    aadContext,
    chunkIndex,
    kdfInfo: DOMAIN_XWING_WRAP_INFO,
    recipients: wraps,
    cekCommitment,
  });

  const signerPk = toBytes(signerPublicKey);
  const alg = resolveSignatureAlgorithm(signatureAlgorithm, signerPk);
  const signFn = alg === SIGNATURE_ALGORITHM.ML_DSA_87 ? signEnvelopeMlDsa87 : signEnvelopeMlDsa65;
  const signed = signFn({
    version: 1,
    headerBytes,
    encryptionHeaderBytes,
    bodyBytes: ciphertext,
    publicKey: signerPk,
    secretKey: signerSecretKey,
  });
  return { ...signed, cek: contentKey, aeadNonce: bodyNonce, aadContext, cekCommitment };
}

export async function decryptPrivateEnvelope({ rawEnvelopeBytes, ...options } = {}) {
  const verified = await verifyEnvelopeRawAsync(rawEnvelopeBytes, options);
  if (!verified.ok) throw new Error(`envelope_verification_failed:${verified.reason}`);
  return decryptVerifiedEnvelope(verified, options);
}

async function decryptVerifiedEnvelope(verified, {
  recipientXWingSecretKey,
  recipientXWingPublicKey = null,
  recipientKeyId = null,
  requireCekCommitment = false,
  maxSealedWraps = DEFAULT_MAX_SEALED_SCAN_WRAPS,
}) {
  if (verified.header.visibility !== VISIBILITY.PRIVATE && verified.header.visibility !== VISIBILITY.SEALED) {
    throw new Error(`invalid_visibility:${verified.header.visibility}`);
  }
  await sodium.ready;
  const encHeader = decodeXWingEncryptionHeader(verified.envelope.encryptionHeaderBytes);
  if (verified.header.visibility === VISIBILITY.SEALED) {
    for (const entry of encHeader.recipients) {
      if (entry.recipientAccount) throw new Error("sealed_recipient_account_forbidden");
    }
  }
  const expectedAad = computeMessageAadContext({
    chainId: verified.header.chainId,
    headerBytes: verified.envelope.headerBytes,
    chunkIndex: encHeader.chunkIndex,
  });
  if (encHeader.aadContext.length !== 32 || !timingSafeEqual(expectedAad, encHeader.aadContext)) {
    throw new Error("envelope_aad_context_mismatch");
  }
  const secretKey = toBytes(recipientXWingSecretKey);
  if (!secretKey.length) throw new Error("recipient_xwing_secret_key_required");
  const targetKeyId = recipientKeyId
    ? toBytes(recipientKeyId)
    : recipientXWingPublicKey
      ? computeRecipientKeyId(recipientXWingPublicKey)
      : null;

  let wrap = targetKeyId
    ? encHeader.recipients.find((entry) => entry.recipientKeyId.length === targetKeyId.length && timingSafeEqual(entry.recipientKeyId, targetKeyId))
    : null;
  let sharedSecret;
  if (wrap) {
    sharedSecret = ml_kem768_x25519.decapsulate(wrap.xwingCiphertext, secretKey);
  } else if (verified.header.visibility === VISIBILITY.SEALED) {
    if (maxSealedWraps !== null && maxSealedWraps !== undefined && encHeader.recipients.length > maxSealedWraps) {
      throw new Error(`sealed_wrap_scan_cap_exceeded:${encHeader.recipients.length}`);
    }
    for (const entry of encHeader.recipients) {
      if (entry.recipientKeyId.length !== 32 || entry.xwingCiphertext.length !== XWING_CIPHERTEXT_BYTES) continue;
      const candidate = ml_kem768_x25519.decapsulate(entry.xwingCiphertext, secretKey);
      const tag = computeSealedRecipientTag(candidate, expectedAad);
      if (timingSafeEqual(tag, entry.recipientKeyId)) {
        wrap = entry;
        sharedSecret = candidate;
        break;
      }
    }
  }
  if (!wrap) throw new Error("envelope_recipient_wrap_not_found");
  const kek = deriveXWingWrapKek({
    sharedSecret,
    aadContext: expectedAad,
    recipientKeyId: wrap.recipientKeyId,
    kdfInfo: encHeader.kdfInfo || DOMAIN_XWING_WRAP_INFO,
  });
  const cek = Buffer.from(
    sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, wrap.wrappedCek, expectedAad, wrap.wrapNonce, kek)
  );
  if (encHeader.cekCommitment.length) {
    if (!verifyCekCommitment(encHeader.cekCommitment, cek, expectedAad)) {
      throw new Error("envelope_cek_commitment_mismatch");
    }
  } else if (requireCekCommitment) {
    throw new Error("envelope_cek_commitment_missing");
  }
  const plaintextBytes = Buffer.from(
    sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      verified.envelope.bodyBytes,
      expectedAad,
      encHeader.aeadNonce,
      cek
    )
  );
  return { verified, encHeader, cek, plaintextBytes };
}

export async function sealEnvelope({
  header,
  bodyPlaintext,
  signerPublicKey,
  signerSecretKey,
  signatureAlgorithm = 0,
  recipients = [],
  chunkIndex = 0,
  pointerTarget = POINTER_TARGET.CONTENT_BLOB,
  extraPointerFlags = 0,
  cek = null,
  aeadNonce = null,
  blindSealedRecipients = true,
  emitCekCommitment = true,
} = {}) {
  const visibility = header.visibility ?? VISIBILITY.PUBLIC;
  let signed;
  let visFlag;
  if (visibility === VISIBILITY.PUBLIC) {
    if (recipients.length > 0) throw new Error("public_envelope_cannot_include_recipients");
    const headerBytes = encodeMessageHeader({ ...header, visibility: VISIBILITY.PUBLIC, cipherSuite: CIPHER_SUITE.NONE });
    const signerPk = toBytes(signerPublicKey);
    const alg = resolveSignatureAlgorithm(signatureAlgorithm, signerPk);
    const signFn = alg === SIGNATURE_ALGORITHM.ML_DSA_87 ? signEnvelopeMlDsa87 : signEnvelopeMlDsa65;
    signed = signFn({ version: 1, headerBytes, bodyBytes: toBytes(bodyPlaintext), publicKey: signerPk, secretKey: signerSecretKey });
    visFlag = POINTER_FLAG.PUBLIC;
  } else if (visibility === VISIBILITY.PRIVATE || visibility === VISIBILITY.SEALED) {
    signed = await encryptPrivateEnvelope({
      header: { ...header, visibility },
      plaintextBodyBytes: bodyPlaintext,
      recipients,
      signerPublicKey,
      signerSecretKey,
      signatureAlgorithm,
      chunkIndex,
      cek,
      aeadNonce,
      blindSealedRecipients,
      emitCekCommitment,
    });
    visFlag = visibility === VISIBILITY.SEALED ? POINTER_FLAG.SEALED : POINTER_FLAG.PRIVATE;
  } else {
    throw new Error(`invalid_visibility:${visibility}`);
  }
  const flags = visFlag | extraPointerFlags | (pointerTarget === POINTER_TARGET.MANIFEST ? POINTER_FLAG.MULTIPART : 0);
  const memo = buildFastPayPointerMemo({
    cidBin: signed.cid.cidBin,
    target: pointerTarget,
    kind: header.kind ?? CONTENT_KIND.UNSPECIFIED,
    schema: header.schemaId ?? header.schema_id ?? 0,
    taskId: header.taskId || header.task_id || "",
    threadId: header.threadId || header.thread_id || "",
    contextId: header.contextId || header.context_id || "",
    flags,
    schemaName: (header.schemaId ?? header.schema_id) === SCHEMA_ID.CUSTOM ? (header.schemaName || header.schema_name || "") : "",
  });
  return { ...signed, memo, pointer: memo.pointer };
}

export async function openEnvelope(rawEnvelopeBytes, options = {}) {
  const verified = await verifyEnvelopeRawAsync(rawEnvelopeBytes, options);
  if (!verified.ok) throw new Error(`envelope_verification_failed:${verified.reason}`);
  if (verified.header.visibility === VISIBILITY.PUBLIC) {
    if (verified.envelope.encryptionHeaderBytes.length !== 0) {
      throw new Error("public_envelope_must_omit_encryption_header");
    }
    return { verified, encHeader: null, cek: null, plaintextBytes: verified.envelope.bodyBytes };
  }
  return decryptVerifiedEnvelope(verified, options);
}

export async function splitManifestChunks(
  payload,
  {
    chainId,
    headerBytes,
    mediaType = "application/octet-stream",
    innerSchemaName = "",
    innerBodyEncoding = BODY_ENCODING.RAW_BYTES,
    cipherSuite = CIPHER_SUITE.XWING_XCHACHA20_POLY1305,
    cek = null,
    chunkSizeBytes = MAX_SINGLE_ENVELOPE_BYTES - AEAD_TAG_BYTES,
  } = {}
) {
  const buf = toBytes(payload);
  if (buf.length > MAX_MANIFEST_PLAINTEXT_BYTES) throw new Error(`manifest_payload_exceeds_16mib:${buf.length}`);
  const encrypted = cipherSuite === CIPHER_SUITE.XWING_XCHACHA20_POLY1305;
  const maxChunk = encrypted ? MAX_SINGLE_ENVELOPE_BYTES - AEAD_TAG_BYTES : MAX_SINGLE_ENVELOPE_BYTES;
  if (!Number.isInteger(chunkSizeBytes) || chunkSizeBytes <= 0 || chunkSizeBytes > maxChunk) {
    throw new Error(`manifest_chunk_size_exceeds_limit:${chunkSizeBytes}:${maxChunk}`);
  }
  const keyBuf = encrypted ? toBytes(cek) : null;
  if (encrypted && keyBuf.length !== AEAD_KEY_BYTES) throw new Error("manifest_encrypted_requires_32_byte_cek");
  if (encrypted) await sodium.ready;

  const blocks = [];
  const chunks = [];
  let idx = 0;
  for (let offset = 0; offset < Math.max(buf.length, 1); offset += chunkSizeBytes) {
    const slice = buf.subarray(offset, offset + chunkSizeBytes);
    let block = Buffer.from(slice);
    let aeadNonce = Buffer.alloc(0);
    if (encrypted) {
      aeadNonce = randomBytes(AEAD_NONCE_BYTES);
      const aad = computeMessageAadContext({ chainId, headerBytes, chunkIndex: idx });
      block = Buffer.from(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(slice, aad, null, aeadNonce, keyBuf));
    }
    const cid = computeRawCidV1(block);
    blocks.push(block);
    chunks.push({
      chunkIndex: idx,
      cid: { cidBin: cid.cidBin, byteLength: block.length, multibaseCid: cid.multibaseCid },
      aeadNonce,
    });
    idx += 1;
    if (buf.length === 0) break;
  }

  const manifest = {
    version: 1,
    totalPlaintextBytes: buf.length,
    chunkSizeBytes,
    mediaType,
    innerSchemaName,
    innerBodyEncoding,
    cipherSuite,
    chunks,
  };
  validateManifest(manifest);
  return { manifest, manifestBytes: encodeManifest(manifest), blocks };
}

export async function assembleManifestChunks(manifestOrBytes, blocks, { chainId, headerBytes, cek = null } = {}) {
  const manifest = Buffer.isBuffer(manifestOrBytes) || manifestOrBytes instanceof Uint8Array || typeof manifestOrBytes === "string"
    ? decodeManifest(manifestOrBytes)
    : manifestOrBytes;
  validateManifest(manifest);
  if (!Array.isArray(blocks) || blocks.length !== manifest.chunks.length) {
    throw new Error("manifest_blocks_length_mismatch");
  }
  const encrypted = manifest.cipherSuite === CIPHER_SUITE.XWING_XCHACHA20_POLY1305;
  const keyBuf = encrypted ? toBytes(cek) : null;
  if (encrypted && keyBuf.length !== AEAD_KEY_BYTES) throw new Error("manifest_encrypted_requires_32_byte_cek");
  if (encrypted) await sodium.ready;

  const parts = [];
  for (let i = 0; i < manifest.chunks.length; i += 1) {
    const chunk = manifest.chunks[i];
    const block = toBytes(blocks[i]);
    if (!chunk.cid?.cidBin || chunk.cid.cidBin.length !== CIDV1_RAW_BYTES) {
      throw new Error(`manifest_chunk_cid_invalid:${chunk.chunkIndex}`);
    }
    const actualCid = computeRawCidV1(block);
    if (!timingSafeEqual(actualCid.cidBin, chunk.cid.cidBin)) {
      throw new Error(`manifest_chunk_cid_mismatch:${chunk.chunkIndex}`);
    }
    if (block.length !== chunk.cid.byteLength) {
      throw new Error(`manifest_chunk_byte_length_mismatch:${chunk.chunkIndex}`);
    }
    if (encrypted) {
      const aad = computeMessageAadContext({ chainId, headerBytes, chunkIndex: chunk.chunkIndex });
      try {
        parts.push(
          Buffer.from(sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, block, aad, chunk.aeadNonce, keyBuf))
        );
      } catch {
        throw new Error(`manifest_chunk_aead_decrypt_failed:${chunk.chunkIndex}`);
      }
    } else {
      parts.push(block);
    }
  }
  const out = Buffer.concat(parts);
  if (out.length !== manifest.totalPlaintextBytes) {
    throw new Error(`manifest_reassembled_length_mismatch:${out.length}:${manifest.totalPlaintextBytes}`);
  }
  return out;
}
