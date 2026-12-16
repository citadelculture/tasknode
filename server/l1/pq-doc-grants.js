// Quantum-resistant key-wrapping for Docs Library & Prompts:
//   - docsRootKey (pf.docs.root_key.v1)
//   - document share capability grants (pf.docs.share_grant.v1)
//   - agent device grants (pf.docs.device_grant.v1)
// All grants use CONTENT_KIND.DOCUMENT (10), X-Wing + XChaCha20-Poly1305 + cek_commitment
// + Option D ML-DSA-87 pf.msg.v1 Envelope, while local doc/prompt bodies remain AES-256-GCM.
import { CHAIN_ID as PQ_DOC_GRANT_CHAIN_ID } from "../../shared/l1-domain.js";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { canonicalJson } from "../../shared/canonical-json.js";
import {
  BODY_ENCODING,
  CONTENT_KIND,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  SCHEMA_ID,
  SIGNATURE_ALGORITHM,
  VISIBILITY,
  XWING_PUBKEY_BYTES,
  computeRawCidV1,
  computeRecipientKeyId,
  decodeEnvelopeRaw,
  decodeXWingEncryptionHeader,
  isOptionDAddress,
  openEnvelope,
  sealEnvelope,
  toBytes,
  verifyEnvelopeRawAsync,
} from "./message-protocol.js";

export const PQ_DOC_GRANT_VERSION = 2;
export const PQ_DOC_GRANT_ENC = "ENC_XWING_XCHACHA20P1305_MLDSA87";
export { PQ_DOC_GRANT_CHAIN_ID };
const ROOT_DOC_SCHEMA = ["pf", "docs", "root_key", "v1"].join(".");
export const PQ_DOC_GRANT_SCHEMA = Object.freeze({
  ROOT_KEY: ROOT_DOC_SCHEMA,
  SHARE_CAPABILITY: "pf.docs.share_grant.v1",
  AGENT_DEVICE: "pf.docs.device_grant.v1",
});

const ALLOWED_SCHEMAS = new Set(Object.values(PQ_DOC_GRANT_SCHEMA));
const AES_256_KEY_BYTES = 32;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;

function normalizeText(value, max = 4000) {
  return String(value ?? "").trim().slice(0, max);
}

export function isPqDocGrantEnvelope(envelope) {
  return Boolean(
    envelope &&
      typeof envelope === "object" &&
      !Array.isArray(envelope) &&
      envelope.version === PQ_DOC_GRANT_VERSION &&
      envelope.enc === PQ_DOC_GRANT_ENC &&
      typeof envelope.envelope_base64 === "string" &&
      envelope.envelope_base64.length > 0
  );
}

export function encryptAes256GcmPayload({ plaintext, keyBytes } = {}) {
  const key = toBytes(keyBytes);
  if (key.length !== AES_256_KEY_BYTES) throw new Error("aes_256_gcm_key_must_be_32_bytes");
  const iv = randomBytes(AES_GCM_IV_BYTES);
  const plainBuf = Buffer.isBuffer(plaintext)
    ? plaintext
    : plaintext instanceof Uint8Array
      ? Buffer.from(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength)
      : Buffer.from(typeof plaintext === "string" ? plaintext : JSON.stringify(plaintext ?? {}), "utf8");
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: 1,
    enc: "AES-256-GCM",
    iv: iv.toString("base64"),
    ciphertext: Buffer.concat([encrypted, tag]).toString("base64"),
  };
}

export function decryptAes256GcmPayload({ envelope, keyBytes, parseJson = false } = {}) {
  if (!envelope || envelope.version !== 1 || envelope.enc !== "AES-256-GCM") {
    throw new Error("aes_256_gcm_envelope_invalid");
  }
  const key = toBytes(keyBytes);
  if (key.length !== AES_256_KEY_BYTES) throw new Error("aes_256_gcm_key_must_be_32_bytes");
  const iv = Buffer.from(String(envelope.iv || ""), "base64");
  const combined = Buffer.from(String(envelope.ciphertext || ""), "base64");
  if (iv.length !== AES_GCM_IV_BYTES || combined.length < AES_GCM_TAG_BYTES) {
    throw new Error("aes_256_gcm_ciphertext_invalid");
  }
  const ciphertext = combined.subarray(0, combined.length - AES_GCM_TAG_BYTES);
  const tag = combined.subarray(combined.length - AES_GCM_TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const plaintextBytes = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  if (parseJson) return JSON.parse(plaintextBytes.toString("utf8"));
  return plaintextBytes;
}

function normalizeGrantRecipients(recipients = []) {
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw new Error("pq_doc_grant_recipients_required");
  }
  return recipients.map((entry) => {
    const pub = toBytes(entry.xwingPublicKey ?? entry.xwing_public_key ?? entry.publicKey ?? entry.xwingPubkeyHex);
    if (pub.length !== XWING_PUBKEY_BYTES) {
      throw new Error(`pq_doc_grant_xwing_pubkey_invalid:${pub.length}`);
    }
    const keyIdHex = computeRecipientKeyId(pub).toString("hex");
    return {
      account: normalizeText(entry.account || entry.l1Address || "", 128),
      xwingPublicKey: pub,
      keyIdHex,
    };
  });
}

export async function sealPqDocGrant({
  schemaName,
  payload,
  recipients = [],
  senderAccount = "",
  signerPublicKey,
  signerSecretKey,
  chainId = PQ_DOC_GRANT_CHAIN_ID,
  contextId = "",
  taskId = "",
  createdAtUnixMs = Date.now(),
} = {}) {
  const cleanSchema = normalizeText(schemaName, 80);
  if (!ALLOWED_SCHEMAS.has(cleanSchema)) {
    throw new Error(`pq_doc_grant_schema_unsupported:${cleanSchema}`);
  }
  const cleanChain = normalizeText(chainId, 80) || PQ_DOC_GRANT_CHAIN_ID;
  const cleanSender = normalizeText(senderAccount, 128);
  if (!isOptionDAddress(cleanSender)) {
    throw new Error("pq_doc_grant_option_d_sender_required");
  }
  const signerPk = toBytes(signerPublicKey);
  if (signerPk.length !== ML_DSA_87_PUBLIC_KEY_BYTES) {
    throw new Error("pq_doc_grant_ml_dsa_87_signer_required");
  }

  const normalizedRecipients = normalizeGrantRecipients(recipients);
  const bodyPlaintext = Buffer.from(
    canonicalJson({ schema: cleanSchema, ...(payload && typeof payload === "object" ? payload : {}) }),
    "utf8"
  );

  const sealed = await sealEnvelope({
    header: {
      protocolVersion: 1,
      chainId: cleanChain,
      schemaName: cleanSchema,
      schemaId: SCHEMA_ID.CUSTOM,
      kind: CONTENT_KIND.DOCUMENT,
      visibility: VISIBILITY.PRIVATE,
      bodyEncoding: BODY_ENCODING.CANONICAL_JSON,
      senderAccount: cleanSender,
      createdAtUnixMs,
      contextId: normalizeText(contextId, 128),
      taskId: normalizeText(taskId, 128),
    },
    bodyPlaintext,
    recipients: normalizedRecipients.map(({ account, xwingPublicKey }) => ({ account, xwingPublicKey })),
    signerPublicKey: signerPk,
    signerSecretKey,
    signatureAlgorithm: SIGNATURE_ALGORITHM.ML_DSA_87,
    emitCekCommitment: true,
  });

  const decodedRaw = decodeEnvelopeRaw(sealed.rawEnvelopeBytes);
  const envelope = {
    version: PQ_DOC_GRANT_VERSION,
    enc: PQ_DOC_GRANT_ENC,
    schema: cleanSchema,
    chain_id: cleanChain,
    kind: CONTENT_KIND.DOCUMENT,
    envelope_cid: sealed.cid.multibaseCid,
    envelope_base64: sealed.rawEnvelopeBytes.toString("base64"),
    sender_account: cleanSender,
    recipients: normalizedRecipients.map(({ keyIdHex, account }) => ({
      recipient_id: keyIdHex,
      ...(account ? { account } : {}),
    })),
    ciphertext: decodedRaw.bodyBytes.toString("base64"),
    cek_commitment: sealed.cekCommitment.toString("hex"),
  };

  return {
    envelope,
    rawEnvelopeBytes: sealed.rawEnvelopeBytes,
    cid: sealed.cid,
    pointer: sealed.pointer,
    memo: sealed.memo,
    cekCommitment: sealed.cekCommitment,
  };
}

export async function sealDocsRootKeyGrant({
  rootKeyBase64,
  accountId = "",
  keyVersion = 1,
  ownerAccount,
  ownerXWingPublicKey,
  signerPublicKey,
  signerSecretKey,
  chainId = PQ_DOC_GRANT_CHAIN_ID,
  createdAtUnixMs = Date.now(),
} = {}) {
  const keyBuf = Buffer.from(String(rootKeyBase64 || ""), "base64");
  if (keyBuf.length !== AES_256_KEY_BYTES) throw new Error("docs_root_key_must_be_32_bytes");
  return sealPqDocGrant({
    schemaName: PQ_DOC_GRANT_SCHEMA.ROOT_KEY,
    payload: {
      account_id: normalizeText(accountId, 180),
      key_version: Number(keyVersion) || 1,
      symmetric_enc: "AES-256-GCM",
      docs_root_key_base64: keyBuf.toString("base64"),
    },
    recipients: [{ account: ownerAccount, xwingPublicKey: ownerXWingPublicKey }],
    senderAccount: ownerAccount,
    signerPublicKey,
    signerSecretKey,
    chainId,
    createdAtUnixMs,
  });
}

export async function sealDocumentShareGrant({
  documentId,
  channelHash,
  documentKeyBase64,
  accessRole = "viewer",
  title = "",
  ownerAccount,
  recipientAccount = "",
  recipientXWingPublicKey,
  signerPublicKey,
  signerSecretKey,
  chainId = PQ_DOC_GRANT_CHAIN_ID,
  createdAtUnixMs = Date.now(),
} = {}) {
  const role = normalizeText(accessRole, 20).toLowerCase();
  if (!["viewer", "editor"].includes(role)) throw new Error("docs_share_role_invalid");
  const keyBuf = Buffer.from(String(documentKeyBase64 || ""), "base64");
  if (keyBuf.length !== AES_256_KEY_BYTES) throw new Error("document_key_must_be_32_bytes");
  return sealPqDocGrant({
    schemaName: PQ_DOC_GRANT_SCHEMA.SHARE_CAPABILITY,
    payload: {
      document_id: normalizeText(documentId, 80),
      channel_hash: normalizeText(channelHash, 128),
      access_role: role,
      title: normalizeText(title, 240),
      symmetric_enc: "AES-256-GCM",
      document_key_base64: keyBuf.toString("base64"),
    },
    recipients: [{ account: recipientAccount, xwingPublicKey: recipientXWingPublicKey }],
    senderAccount: ownerAccount,
    signerPublicKey,
    signerSecretKey,
    chainId,
    createdAtUnixMs,
  });
}

export async function sealAgentDeviceGrant({
  deviceId,
  promptLibraryKeyBase64,
  docsRootKeyBase64 = "",
  scopes = ["prompts"],
  ownerAccount,
  deviceXWingPublicKey,
  signerPublicKey,
  signerSecretKey,
  chainId = PQ_DOC_GRANT_CHAIN_ID,
  createdAtUnixMs = Date.now(),
} = {}) {
  const promptKeyBuf = Buffer.from(String(promptLibraryKeyBase64 || ""), "base64");
  if (promptKeyBuf.length !== AES_256_KEY_BYTES) throw new Error("prompt_library_key_must_be_32_bytes");
  const payload = {
    device_id: normalizeText(deviceId, 80),
    scopes: Array.isArray(scopes) ? scopes.map((s) => normalizeText(s, 40)).filter(Boolean) : ["prompts"],
    symmetric_enc: "AES-256-GCM",
    prompt_library_key_base64: promptKeyBuf.toString("base64"),
  };
  if (docsRootKeyBase64) {
    const rootBuf = Buffer.from(String(docsRootKeyBase64), "base64");
    if (rootBuf.length !== AES_256_KEY_BYTES) throw new Error("docs_root_key_must_be_32_bytes");
    payload.docs_root_key_base64 = rootBuf.toString("base64");
  }
  return sealPqDocGrant({
    schemaName: PQ_DOC_GRANT_SCHEMA.AGENT_DEVICE,
    payload,
    recipients: [{ account: "", xwingPublicKey: deviceXWingPublicKey }],
    senderAccount: ownerAccount,
    signerPublicKey,
    signerSecretKey,
    chainId,
    createdAtUnixMs,
  });
}

export async function verifyPqDocGrantEnvelope(
  grant,
  {
    expectedSchema = "",
    expectedChainId = "",
    expectedSenderAccount = "",
    expectedSenderPubkeyHex = "",
    expectedRecipientKeyIdHex = "",
    resolveEverydayKey = null,
  } = {}
) {
  if (!isPqDocGrantEnvelope(grant)) {
    return { ok: false, reason: "pq_doc_grant_format_invalid" };
  }
  let rawBytes;
  try {
    rawBytes = Buffer.from(grant.envelope_base64, "base64");
  } catch {
    return { ok: false, reason: "pq_doc_grant_base64_invalid" };
  }
  if (!rawBytes.length) return { ok: false, reason: "pq_doc_grant_empty" };

  const computedCid = computeRawCidV1(rawBytes);
  if (grant.envelope_cid && grant.envelope_cid !== computedCid.multibaseCid) {
    return { ok: false, reason: "pq_doc_grant_cid_mismatch" };
  }

  const verified = await verifyEnvelopeRawAsync(rawBytes, {
    expectedChainId,
    expectedSenderAccount,
    expectedSenderPubkeyHex,
    resolveEverydayKey,
  });
  if (!verified.ok) return { ok: false, reason: verified.reason };
  if (verified.signatureAlgorithm !== SIGNATURE_ALGORITHM.ML_DSA_87) {
    return { ok: false, reason: "pq_doc_grant_ml_dsa_87_required" };
  }
  if (verified.header.kind !== CONTENT_KIND.DOCUMENT) {
    return { ok: false, reason: "pq_doc_grant_kind_mismatch" };
  }
  if (verified.header.visibility !== VISIBILITY.PRIVATE) {
    return { ok: false, reason: "pq_doc_grant_visibility_must_be_private" };
  }
  if (!ALLOWED_SCHEMAS.has(verified.header.schemaName)) {
    return { ok: false, reason: "pq_doc_grant_schema_unsupported" };
  }
  if (expectedSchema && verified.header.schemaName !== expectedSchema) {
    return { ok: false, reason: "pq_doc_grant_schema_mismatch" };
  }
  if (grant.schema && grant.schema !== verified.header.schemaName) {
    return { ok: false, reason: "pq_doc_grant_outer_schema_mismatch" };
  }

  let encHeader;
  try {
    encHeader = decodeXWingEncryptionHeader(verified.envelope.encryptionHeaderBytes);
  } catch {
    return { ok: false, reason: "pq_doc_grant_encryption_header_invalid" };
  }
  if (encHeader.cekCommitment.length !== 32) {
    return { ok: false, reason: "pq_doc_grant_cek_commitment_required" };
  }
  const cekCommitmentHex = encHeader.cekCommitment.toString("hex");
  if (grant.cek_commitment && String(grant.cek_commitment).toLowerCase() !== cekCommitmentHex) {
    return { ok: false, reason: "pq_doc_grant_cek_commitment_outer_mismatch" };
  }

  const recipientKeyIds = encHeader.recipients.map((entry) => entry.recipientKeyId.toString("hex"));
  if (expectedRecipientKeyIdHex) {
    const target = normalizeText(expectedRecipientKeyIdHex, 64).toLowerCase();
    if (!recipientKeyIds.includes(target)) {
      return { ok: false, reason: "pq_doc_grant_recipient_missing" };
    }
  }

  return {
    ok: true,
    cid: computedCid.multibaseCid,
    schema: verified.header.schemaName,
    chainId: verified.header.chainId,
    senderAccount: verified.senderAccount,
    signatureAlgorithm: verified.signatureAlgorithm,
    recipientKeyIds,
    cekCommitmentHex,
    header: verified.header,
    encHeader,
    rawEnvelopeBytes: rawBytes,
  };
}

export async function openPqDocGrant(
  grant,
  {
    recipientXWingSecretKey,
    recipientXWingPublicKey = null,
    expectedSchema = "",
    expectedChainId = "",
    expectedSenderAccount = "",
    expectedSenderPubkeyHex = "",
    resolveEverydayKey = null,
  } = {}
) {
  const checked = await verifyPqDocGrantEnvelope(grant, {
    expectedSchema,
    expectedChainId,
    expectedSenderAccount,
    expectedSenderPubkeyHex,
    resolveEverydayKey,
  });
  if (!checked.ok) {
    throw new Error(`pq_doc_grant_verification_failed:${checked.reason}`);
  }

  const opened = await openEnvelope(checked.rawEnvelopeBytes, {
    recipientXWingSecretKey,
    recipientXWingPublicKey,
    expectedChainId,
    expectedSenderAccount,
    expectedSenderPubkeyHex,
    resolveEverydayKey,
    requireCekCommitment: true,
  });
  const payload = JSON.parse(opened.plaintextBytes.toString("utf8"));
  return {
    ok: true,
    schema: checked.schema,
    cid: checked.cid,
    chainId: checked.chainId,
    senderAccount: checked.senderAccount,
    cekCommitmentHex: checked.cekCommitmentHex,
    payload,
    verified: opened.verified,
  };
}

export async function validateDocsEnvelopeForStorage(
  envelope,
  {
    expectedSchema = "",
    expectedSenderAccount = "",
    expectedSenderPubkeyHex = "",
    expectedRecipientKeyIdHex = "",
  } = {}
) {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    return { ok: false, mode: "invalid", reason: "docs_envelope_invalid" };
  }
  if (isPqDocGrantEnvelope(envelope)) {
    const verified = await verifyPqDocGrantEnvelope(envelope, {
      expectedSchema,
      expectedSenderAccount,
      expectedSenderPubkeyHex,
      expectedRecipientKeyIdHex,
    });
    return verified.ok
      ? { ok: true, mode: "pq_v2", verified }
      : { ok: false, mode: "pq_v2", reason: verified.reason };
  }
  if (!envelope.ciphertext || !Array.isArray(envelope.recipients) || !envelope.recipients.length) {
    return { ok: false, mode: "legacy_v1", reason: "docs_envelope_invalid" };
  }
  return { ok: true, mode: "legacy_v1" };
}
