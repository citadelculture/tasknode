// Node Buffer protobuf codecs for Post Fiat L1v2 `postfiat.message.v1` / `pf.ptr` v5.
import {
  decodeFastPayPaymentRefBytes,
  decodeMessageHeaderBytes,
  encodeFastPayPaymentRefBytes,
  encodeMessageHeaderBytes,
  CIDV1_RAW_BYTES,
  CIPHER_SUITE,
  CONTENT_KIND,
  CONTENT_KIND_BY_VALUE,
  DOMAIN_XWING_WRAP_INFO,
  MAX_ENVELOPE_RECIPIENTS,
  MAX_PAYMENT_MEMO_DATA_BYTES,
  MAX_SINGLE_ENVELOPE_BYTES,
  POINTER_FLAG,
  POINTER_MEMO_FORMAT_V4,
  POINTER_MEMO_FORMAT_V5,
  POINTER_MEMO_FORMAT_V5_HEX,
  POINTER_MEMO_TYPE,
  POINTER_MEMO_TYPE_HEX,
  POINTER_TARGET,
  SCHEMA_ID,
  SIGNATURE_ALGORITHM,
  decodeManifestBytes,
  decodeManifestChunkBytes,
  decodeMessageKeyBindingBytes,
  decodeTextMessageBytes,
  encodeManifestBytes,
  encodeManifestChunkBytes,
  encodeMessageKeyBindingBytes,
  encodeTextMessageBytes,
  isHexString,
  validatePointerFlags,
} from "../../shared/l1-message-protocol.js";
import {
  cidBinToMultibase,
  cidMultibaseToBin,
  decodeWireFields,
  pbBytes,
  pbMsg,
  pbString,
  pbVarint,
  toBytes,
} from "./wire-codec.js";

export function encodePointerV5({
  cidBin = null,
  cid_bin = null,
  cidMultibase = "",
  target = POINTER_TARGET.CONTENT_BLOB,
  kind = CONTENT_KIND.UNSPECIFIED,
  schema = 0,
  taskId = "",
  task_id = "",
  threadId = "",
  thread_id = "",
  contextId = "",
  context_id = "",
  flags = 0,
  inlinePayload = null,
  inline_payload = null,
  schemaName = "",
  schema_name = "",
} = {}) {
  const validFlags = validatePointerFlags(flags);
  const resolvedTarget = Number(target || 0);
  const resolvedCidBin = cidBin
    ? toBytes(cidBin)
    : cid_bin
      ? toBytes(cid_bin)
      : cidMultibase
        ? cidMultibaseToBin(cidMultibase)
        : Buffer.alloc(0);
  const resolvedInline = inlinePayload
    ? toBytes(inlinePayload)
    : inline_payload
      ? toBytes(inline_payload)
      : Buffer.alloc(0);

  if (resolvedTarget === POINTER_TARGET.INLINE) {
    if (resolvedCidBin.length > 0) throw new Error("pointer_inline_must_omit_cid_bin");
    if (resolvedInline.length === 0) throw new Error("pointer_inline_requires_payload");
  } else if (resolvedTarget === POINTER_TARGET.CONTENT_BLOB || resolvedTarget === POINTER_TARGET.MANIFEST) {
    if (resolvedCidBin.length !== CIDV1_RAW_BYTES) throw new Error("pointer_requires_36_byte_cid_bin");
    if (resolvedInline.length > 0) throw new Error("pointer_blob_must_omit_inline_payload");
  } else {
    throw new Error("pointer_invalid_target");
  }

  const resolvedSchema = Number(schema || 0);
  const resolvedSchemaName = String(schemaName || schema_name || "");
  if (resolvedSchema === SCHEMA_ID.CUSTOM && !resolvedSchemaName) {
    throw new Error("pointer_custom_schema_requires_schema_name");
  }

  const encoded = Buffer.concat([
    pbBytes(1, resolvedCidBin),
    pbVarint(2, resolvedTarget),
    pbVarint(3, Number(kind || 0)),
    pbVarint(4, resolvedSchema),
    pbString(5, taskId || task_id),
    pbString(6, threadId || thread_id),
    pbString(7, contextId || context_id),
    pbVarint(8, validFlags),
    pbBytes(9, resolvedInline),
    pbString(10, resolvedSchemaName),
  ]);

  if (encoded.length > MAX_PAYMENT_MEMO_DATA_BYTES) {
    throw new Error(`pointer_v5_exceeds_256_bytes:${encoded.length}`);
  }
  return encoded;
}

export function decodePointerV5(bufOrHex) {
  const raw = toBytes(bufOrHex);
  if (raw.length > MAX_PAYMENT_MEMO_DATA_BYTES) throw new Error("pointer_v5_exceeds_256_bytes");
  const out = {
    version: "v5",
    cidBin: Buffer.alloc(0),
    cidBinHex: "",
    cid: "",
    target: 0,
    kind: 0,
    kindLabel: "UNSPECIFIED",
    schema: 0,
    taskId: "",
    threadId: "",
    contextId: "",
    flags: 0,
    inlinePayload: Buffer.alloc(0),
    schemaName: "",
  };
  for (const { fieldNum, value } of decodeWireFields(raw)) {
    if (fieldNum === 1) out.cidBin = Buffer.from(value);
    else if (fieldNum === 2) out.target = Number(value);
    else if (fieldNum === 3) out.kind = Number(value);
    else if (fieldNum === 4) out.schema = Number(value);
    else if (fieldNum === 5) out.taskId = value.toString("utf8");
    else if (fieldNum === 6) out.threadId = value.toString("utf8");
    else if (fieldNum === 7) out.contextId = value.toString("utf8");
    else if (fieldNum === 8) out.flags = Number(value);
    else if (fieldNum === 9) out.inlinePayload = Buffer.from(value);
    else if (fieldNum === 10) out.schemaName = value.toString("utf8");
  }
  if (!encodePointerV5(out).equals(raw)) throw new Error("noncanonical_pointer_v5");
  out.kindLabel = CONTENT_KIND_BY_VALUE[out.kind] || String(out.kind);
  out.cidBinHex = out.cidBin.toString("hex");
  if (out.cidBin.length === CIDV1_RAW_BYTES) out.cid = cidBinToMultibase(out.cidBin);
  out.visibility =
    (out.flags & POINTER_FLAG.PUBLIC)
      ? "public"
      : (out.flags & POINTER_FLAG.SEALED)
        ? "sealed"
        : "private";
  return out;
}

export function decodeLegacyPointerV4(bufOrHex) {
  const raw = toBytes(bufOrHex);
  const out = {
    version: "v4",
    cid: "",
    target: 0,
    kind: 0,
    kindLabel: "UNSPECIFIED",
    schema: 0,
    taskId: "",
    threadId: "",
    contextId: "",
    flags: 0,
  };
  for (const { fieldNum, value } of decodeWireFields(raw)) {
    if (fieldNum === 1) out.cid = value.toString("utf8");
    else if (fieldNum === 2) out.target = Number(value);
    else if (fieldNum === 3) out.kind = Number(value);
    else if (fieldNum === 4) out.schema = Number(value);
    else if (fieldNum === 5) out.taskId = value.toString("utf8");
    else if (fieldNum === 6) out.threadId = value.toString("utf8");
    else if (fieldNum === 7) out.contextId = value.toString("utf8");
    else if (fieldNum === 8) out.flags = Number(value);
  }
  out.kindLabel = CONTENT_KIND_BY_VALUE[out.kind] || String(out.kind);
  out.visibility = (out.flags & POINTER_FLAG.PUBLIC) ? "public" : "private";
  return out;
}

export function buildFastPayPointerMemo(pointerInput = {}) {
  const bytes = encodePointerV5(pointerInput);
  return {
    memo_type: POINTER_MEMO_TYPE_HEX,
    memo_format: POINTER_MEMO_FORMAT_V5_HEX,
    memo_data: bytes.toString("hex"),
    memo_type_text: POINTER_MEMO_TYPE,
    memo_format_text: POINTER_MEMO_FORMAT_V5,
    byteLength: bytes.length,
    pointer: decodePointerV5(bytes),
  };
}

function decodeHexTextSafe(value = "") {
  const text = String(value || "").trim();
  if (!text) return "";
  if (text.length % 2 === 0 && isHexString(text)) {
    return Buffer.from(text, "hex").toString("utf8");
  }
  return text;
}

export function decodeAnyPointerMemo(memo = {}) {
  const inner = memo?.Memo || memo || {};
  const typeText = inner.memo_type_text || decodeHexTextSafe(inner.memo_type || inner.MemoType || "");
  const formatText = inner.memo_format_text || decodeHexTextSafe(inner.memo_format || inner.MemoFormat || "");
  const dataHex = String(inner.memo_data || inner.MemoData || "").trim();
  if (typeText !== POINTER_MEMO_TYPE || !dataHex) return null;
  if (formatText === POINTER_MEMO_FORMAT_V5) return decodePointerV5(dataHex);
  if (formatText === POINTER_MEMO_FORMAT_V4) return decodeLegacyPointerV4(dataHex);
  return null;
}

// Keep Node Buffer return types while sharing the C1 wire codec with the browser.
export function encodeFastPayPaymentRef(ref = null) {
  return Buffer.from(encodeFastPayPaymentRefBytes(ref));
}

function paymentRefBuffers(ref) {
  return {
    ...ref,
    orderHash: Buffer.from(ref.orderHash),
    certificateDigest: Buffer.from(ref.certificateDigest),
    txHash: Buffer.from(ref.txHash),
  };
}

export function decodeFastPayPaymentRef(buf) {
  return paymentRefBuffers(decodeFastPayPaymentRefBytes(buf));
}

export function encodeMessageHeader(header = {}) {
  return Buffer.from(encodeMessageHeaderBytes(header));
}

export function decodeMessageHeader(buf) {
  const header = decodeMessageHeaderBytes(buf);
  if (header.replyToCid) header.replyToCid.cidBin = Buffer.from(header.replyToCid.cidBin);
  if (header.paymentRef) header.paymentRef = paymentRefBuffers(header.paymentRef);
  header.x402Receipt = Buffer.from(header.x402Receipt);
  return header;
}

export function encodeRecipientWrap(wrap = {}) {
  return Buffer.concat([
    pbBytes(1, wrap.recipientKeyId || wrap.recipient_key_id),
    pbString(2, wrap.recipientAccount || wrap.recipient_account || ""),
    pbBytes(3, wrap.xwingCiphertext || wrap.xwing_ciphertext),
    pbBytes(4, wrap.wrapNonce || wrap.wrap_nonce),
    pbBytes(5, wrap.wrappedCek || wrap.wrapped_cek),
  ]);
}

export function decodeRecipientWrap(buf) {
  const out = {
    recipientKeyId: Buffer.alloc(0),
    recipientAccount: "",
    xwingCiphertext: Buffer.alloc(0),
    wrapNonce: Buffer.alloc(0),
    wrappedCek: Buffer.alloc(0),
  };
  for (const { fieldNum, value } of decodeWireFields(buf)) {
    if (fieldNum === 1) out.recipientKeyId = Buffer.from(value);
    else if (fieldNum === 2) out.recipientAccount = value.toString("utf8");
    else if (fieldNum === 3) out.xwingCiphertext = Buffer.from(value);
    else if (fieldNum === 4) out.wrapNonce = Buffer.from(value);
    else if (fieldNum === 5) out.wrappedCek = Buffer.from(value);
  }
  return out;
}

export function encodeXWingEncryptionHeader(header = {}) {
  const recipients = header.recipients || [];
  if (recipients.length > MAX_ENVELOPE_RECIPIENTS) {
    throw new Error(`envelope_recipients_exceed_cap:${recipients.length}`);
  }
  const sorted = [...recipients].sort((a, b) =>
    Buffer.compare(toBytes(a.recipientKeyId || a.recipient_key_id), toBytes(b.recipientKeyId || b.recipient_key_id))
  );
  return Buffer.concat([
    pbVarint(1, header.cipherSuite ?? header.cipher_suite ?? CIPHER_SUITE.XWING_XCHACHA20_POLY1305),
    pbBytes(2, header.aeadNonce || header.aead_nonce),
    pbBytes(3, header.aadContext || header.aad_context),
    pbVarint(4, header.chunkIndex ?? header.chunk_index ?? 0),
    pbString(5, header.kdfInfo || header.kdf_info || DOMAIN_XWING_WRAP_INFO),
    ...sorted.map((wrap) => pbMsg(6, encodeRecipientWrap(wrap))),
    pbBytes(7, header.cekCommitment || header.cek_commitment),
  ]);
}

export function decodeXWingEncryptionHeader(buf) {
  const out = {
    cipherSuite: 0,
    aeadNonce: Buffer.alloc(0),
    aadContext: Buffer.alloc(0),
    chunkIndex: 0,
    kdfInfo: "",
    recipients: [],
    cekCommitment: Buffer.alloc(0),
  };
  for (const { fieldNum, value } of decodeWireFields(buf)) {
    if (fieldNum === 1) out.cipherSuite = Number(value);
    else if (fieldNum === 2) out.aeadNonce = Buffer.from(value);
    else if (fieldNum === 3) out.aadContext = Buffer.from(value);
    else if (fieldNum === 4) out.chunkIndex = Number(value);
    else if (fieldNum === 5) out.kdfInfo = value.toString("utf8");
    else if (fieldNum === 6) {
      if (out.recipients.length >= MAX_ENVELOPE_RECIPIENTS) {
        throw new Error(`envelope_recipients_exceed_cap:${MAX_ENVELOPE_RECIPIENTS}`);
      }
      out.recipients.push(decodeRecipientWrap(value));
    } else if (fieldNum === 7) out.cekCommitment = Buffer.from(value);
  }
  return out;
}

export function encodeRewardNotice(notice = {}) {
  return Buffer.concat([
    pbString(1, notice.rewardId || notice.reward_id || ""),
    pbString(2, notice.taskId || notice.task_id || ""),
    pbString(3, notice.recipientAccount || notice.recipient_account || ""),
    pbVarint(4, notice.amountAtoms ?? notice.amount_atoms ?? 0),
    pbString(5, notice.assetId || notice.asset_id || "PFT"),
    pbString(6, notice.summary || ""),
    pbMsg(7, encodeFastPayPaymentRef(notice.paymentRef || notice.payment_ref)),
  ]);
}

export function decodeRewardNotice(buf) {
  const out = {
    rewardId: "",
    taskId: "",
    recipientAccount: "",
    amountAtoms: 0n,
    assetId: "",
    summary: "",
    paymentRef: null,
  };
  for (const { fieldNum, value } of decodeWireFields(buf)) {
    if (fieldNum === 1) out.rewardId = value.toString("utf8");
    else if (fieldNum === 2) out.taskId = value.toString("utf8");
    else if (fieldNum === 3) out.recipientAccount = value.toString("utf8");
    else if (fieldNum === 4) out.amountAtoms = value;
    else if (fieldNum === 5) out.assetId = value.toString("utf8");
    else if (fieldNum === 6) out.summary = value.toString("utf8");
    else if (fieldNum === 7) out.paymentRef = decodeFastPayPaymentRef(value);
  }
  return out;
}

export function encodeEnvelope({
  version = 1,
  headerBytes,
  encryptionHeaderBytes = Buffer.alloc(0),
  bodyBytes = Buffer.alloc(0),
  signatureAlgorithm = SIGNATURE_ALGORITHM.ML_DSA_65,
  senderPubkey,
  signature,
} = {}) {
  const raw = Buffer.concat([
    pbVarint(1, version),
    pbBytes(2, headerBytes),
    pbBytes(3, encryptionHeaderBytes),
    pbBytes(4, bodyBytes),
    pbVarint(5, signatureAlgorithm),
    pbBytes(6, senderPubkey),
    pbBytes(7, signature),
  ]);
  if (raw.length > MAX_SINGLE_ENVELOPE_BYTES) throw new Error(`envelope_exceeds_1mib:${raw.length}`);
  return raw;
}

export function decodeEnvelopeRaw(bufOrHex) {
  const raw = toBytes(bufOrHex);
  if (raw.length > MAX_SINGLE_ENVELOPE_BYTES) throw new Error("envelope_too_large");
  const out = {
    version: 0,
    headerBytes: Buffer.alloc(0),
    encryptionHeaderBytes: Buffer.alloc(0),
    bodyBytes: Buffer.alloc(0),
    signatureAlgorithm: 0,
    senderPubkey: Buffer.alloc(0),
    signature: Buffer.alloc(0),
  };
  for (const { fieldNum, value } of decodeWireFields(raw)) {
    if (fieldNum === 1) out.version = Number(value);
    else if (fieldNum === 2) out.headerBytes = Buffer.from(value);
    else if (fieldNum === 3) out.encryptionHeaderBytes = Buffer.from(value);
    else if (fieldNum === 4) out.bodyBytes = Buffer.from(value);
    else if (fieldNum === 5) out.signatureAlgorithm = Number(value);
    else if (fieldNum === 6) out.senderPubkey = Buffer.from(value);
    else if (fieldNum === 7) out.signature = Buffer.from(value);
    else throw new Error("unknown_envelope_field");
  }
  return out;
}

export function encodeMessageKeyBinding(binding = {}) {
  return Buffer.from(encodeMessageKeyBindingBytes(binding));
}

export function decodeMessageKeyBinding(bufOrHex, opts = {}) {
  const decoded = decodeMessageKeyBindingBytes(toBytes(bufOrHex), opts);
  const xwingPublicKey = Buffer.from(decoded.xwingPublicKey);
  const keyId = Buffer.from(decoded.keyId);
  const accountPubkey = Buffer.from(decoded.accountPubkey);
  const signature = Buffer.from(decoded.signature);
  return {
    ...decoded,
    xwingPublicKey,
    xwingPublicKeyHex: xwingPublicKey.toString("hex"),
    keyId,
    keyIdHex: keyId.toString("hex"),
    accountPubkey,
    accountPubkeyHex: accountPubkey.toString("hex"),
    signature,
    signatureHex: signature.toString("hex"),
  };
}

export function encodeManifestChunk(chunk = {}) {
  return Buffer.from(encodeManifestChunkBytes(chunk));
}

export function decodeManifestChunk(bufOrHex, opts = {}) {
  const decoded = decodeManifestChunkBytes(toBytes(bufOrHex), opts);
  return {
    chunkIndex: decoded.chunkIndex,
    cid: decoded.cid ? { ...decoded.cid, cidBin: Buffer.from(decoded.cid.cidBin) } : null,
    aeadNonce: Buffer.from(decoded.aeadNonce),
  };
}

export function encodeManifest(manifest = {}) {
  return Buffer.from(encodeManifestBytes(manifest));
}

export function decodeManifest(bufOrHex, opts = {}) {
  const decoded = decodeManifestBytes(toBytes(bufOrHex), opts);
  return {
    ...decoded,
    chunks: decoded.chunks.map((chunk) => ({
      chunkIndex: chunk.chunkIndex,
      cid: chunk.cid ? { ...chunk.cid, cidBin: Buffer.from(chunk.cid.cidBin) } : null,
      aeadNonce: Buffer.from(chunk.aeadNonce),
    })),
  };
}

export function encodeTextMessage(msg = {}) {
  return Buffer.from(encodeTextMessageBytes(msg));
}

export function decodeTextMessage(bufOrHex, opts = {}) {
  const decoded = decodeTextMessageBytes(toBytes(bufOrHex), opts);
  return {
    ...decoded,
    attachments: decoded.attachments.map((att) => ({ ...att, cidBin: Buffer.from(att.cidBin) })),
  };
}
