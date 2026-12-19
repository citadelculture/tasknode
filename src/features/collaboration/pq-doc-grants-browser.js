// Browser-safe PQ Docs Library & Prompts key-wrapping companion built on
// zero-dependency shared/l1-message-protocol.js and lazily loaded PQ primitives.
// Wire-compatible byte-for-byte with server/l1/pq-doc-grants.js.
import { CHAIN_ID as PQ_DOC_GRANT_CHAIN_ID } from "../../../shared/l1-domain.js";
import { canonicalJson } from "../../../shared/canonical-json.js";
import {
  AEAD_KEY_BYTES,
  AEAD_NONCE_BYTES,
  BODY_ENCODING,
  CIPHER_SUITE,
  CONTENT_KIND,
  DOMAIN_XWING_WRAP_INFO,
  MAX_SINGLE_ENVELOPE_BYTES,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BYTES,
  SCHEMA_ID,
  SIGNATURE_ALGORITHM,
  VISIBILITY,
  XWING_PUBKEY_BYTES,
  bytesToHex,
  compareBytes,
  computeCekCommitmentBytes,
  computeMessageAadContextBytes,
  computeRawCidV1Bytes,
  computeRecipientKeyIdBytes,
  concatUint8Arrays,
  constantTimeEqual,
  decodeMessageHeaderBytes,
  decodeWireFields,
  encodeMessageHeaderBytes,
  deriveXWingWrapKekBytes,
  envelopeSigningPreimageBytes,
  isOptionDAddress,
  pbBytes,
  pbString,
  pbVarint,
  toUint8Array,
  verifyCekCommitmentBytes,
} from "../../../shared/l1-message-protocol.js";

export const PQ_DOC_GRANT_VERSION = 2;
export const PQ_DOC_GRANT_ENC = "ENC_XWING_XCHACHA20P1305_MLDSA87";
export { PQ_DOC_GRANT_CHAIN_ID };
const ROOT_DOC_SCHEMA = ["pf", "docs", "root_key", "v1"].join(".");
export const PQ_DOC_GRANT_SCHEMA = Object.freeze({
  ROOT_KEY: ROOT_DOC_SCHEMA,
  SHARE_CAPABILITY: "pf.docs.share_grant.v1",
  AGENT_DEVICE: "pf.docs.device_grant.v1",
});

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function bytesToBase64(bytes) {
  const arr = toUint8Array(bytes);
  let binary = "";
  for (let i = 0; i < arr.length; i += 1) binary += String.fromCharCode(arr[i]);
  return btoa(binary);
}

function base64ToBytes(value) {
  const text = String(value || "").trim();
  if (!text) return new Uint8Array(0);
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function randomBytesBrowser(length) {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

function encodeRecipientWrapBytes(wrap) {
  return concatUint8Arrays([
    pbBytes(1, wrap.recipientKeyId),
    pbString(2, wrap.recipientAccount || ""),
    pbBytes(3, wrap.xwingCiphertext),
    pbBytes(4, wrap.wrapNonce),
    pbBytes(5, wrap.wrappedCek),
  ]);
}

function decodeRecipientWrapBytes(buf) {
  const out = {
    recipientKeyId: new Uint8Array(0),
    recipientAccount: "",
    xwingCiphertext: new Uint8Array(0),
    wrapNonce: new Uint8Array(0),
    wrappedCek: new Uint8Array(0),
  };
  for (const { fieldNum, value } of decodeWireFields(buf)) {
    if (fieldNum === 1) out.recipientKeyId = new Uint8Array(value);
    else if (fieldNum === 2) out.recipientAccount = textDecoder.decode(value);
    else if (fieldNum === 3) out.xwingCiphertext = new Uint8Array(value);
    else if (fieldNum === 4) out.wrapNonce = new Uint8Array(value);
    else if (fieldNum === 5) out.wrappedCek = new Uint8Array(value);
  }
  return out;
}

function encodeXWingEncryptionHeaderBytes(enc) {
  const sorted = [...enc.recipients].sort((a, b) => compareBytes(a.recipientKeyId, b.recipientKeyId));
  return concatUint8Arrays([
    pbVarint(1, enc.cipherSuite ?? CIPHER_SUITE.XWING_XCHACHA20_POLY1305),
    pbBytes(2, enc.aeadNonce),
    pbBytes(3, enc.aadContext),
    pbVarint(4, enc.chunkIndex ?? 0),
    pbString(5, enc.kdfInfo || DOMAIN_XWING_WRAP_INFO),
    ...sorted.map((wrap) => pbBytes(6, encodeRecipientWrapBytes(wrap))),
    pbBytes(7, enc.cekCommitment),
  ]);
}

function decodeXWingEncryptionHeaderBytes(buf) {
  const out = {
    cipherSuite: 0,
    aeadNonce: new Uint8Array(0),
    aadContext: new Uint8Array(0),
    chunkIndex: 0,
    kdfInfo: "",
    recipients: [],
    cekCommitment: new Uint8Array(0),
  };
  for (const { fieldNum, value } of decodeWireFields(buf)) {
    if (fieldNum === 1) out.cipherSuite = Number(value);
    else if (fieldNum === 2) out.aeadNonce = new Uint8Array(value);
    else if (fieldNum === 3) out.aadContext = new Uint8Array(value);
    else if (fieldNum === 4) out.chunkIndex = Number(value);
    else if (fieldNum === 5) out.kdfInfo = textDecoder.decode(value);
    else if (fieldNum === 6) out.recipients.push(decodeRecipientWrapBytes(value));
    else if (fieldNum === 7) out.cekCommitment = new Uint8Array(value);
  }
  return out;
}

function encodeEnvelopeBytes({ version = 1, headerBytes, encryptionHeaderBytes, bodyBytes, senderPubkey, signature }) {
  const raw = concatUint8Arrays([
    pbVarint(1, version),
    pbBytes(2, headerBytes),
    pbBytes(3, encryptionHeaderBytes),
    pbBytes(4, bodyBytes),
    pbVarint(5, SIGNATURE_ALGORITHM.ML_DSA_87),
    pbBytes(6, senderPubkey),
    pbBytes(7, signature),
  ]);
  if (raw.length > MAX_SINGLE_ENVELOPE_BYTES) throw new Error(`envelope_exceeds_1mib:${raw.length}`);
  return raw;
}

function decodeEnvelopeBytes(raw) {
  const out = {
    version: 0,
    headerBytes: new Uint8Array(0),
    encryptionHeaderBytes: new Uint8Array(0),
    bodyBytes: new Uint8Array(0),
    signatureAlgorithm: 0,
    senderPubkey: new Uint8Array(0),
    signature: new Uint8Array(0),
  };
  for (const { fieldNum, value } of decodeWireFields(raw)) {
    if (fieldNum === 1) out.version = Number(value);
    else if (fieldNum === 2) out.headerBytes = new Uint8Array(value);
    else if (fieldNum === 3) out.encryptionHeaderBytes = new Uint8Array(value);
    else if (fieldNum === 4) out.bodyBytes = new Uint8Array(value);
    else if (fieldNum === 5) out.signatureAlgorithm = Number(value);
    else if (fieldNum === 6) out.senderPubkey = new Uint8Array(value);
    else if (fieldNum === 7) out.signature = new Uint8Array(value);
    else throw new Error("unknown_envelope_field");
  }
  return out;
}

async function loadPqDeps() {
  const [{ ml_dsa87 }, { ml_kem768_x25519 }, sodiumMod] = await Promise.all([
    import("@noble/post-quantum/ml-dsa.js"),
    import("@noble/post-quantum/hybrid.js"),
    import("libsodium-wrappers"),
  ]);
  const sodium = sodiumMod.default || sodiumMod;
  await sodium.ready;
  return { ml_dsa87, ml_kem768_x25519, sodium };
}

// Seals one private pf.msg.v1 envelope: body encrypted once, the content key wrapped for every recipient's X-Wing
// key, the whole signed with the sender's ML-DSA-87 everyday key. The caller supplies the header fields and the
// plaintext; the cipher suite is fixed here.
// `errorPrefix` names the caller in the error codes, and the checks run in this order for every caller.
export async function sealPqEnvelopeBrowser({ header = {}, plaintext, recipients = [], signerPublicKey, signerSecretKey, errorPrefix = "pq_envelope" } = {}) {
  const signerPk = toUint8Array(signerPublicKey);
  const signerSk = toUint8Array(signerSecretKey);
  if (signerPk.length !== ML_DSA_87_PUBLIC_KEY_BYTES) throw new Error(`${errorPrefix}_ml_dsa_87_signer_required`);
  if (!Array.isArray(recipients) || !recipients.length) throw new Error(`${errorPrefix}_recipients_required`);
  const { chainId } = header;

  const { ml_dsa87, ml_kem768_x25519, sodium } = await loadPqDeps();
  const headerBytes = encodeMessageHeaderBytes({ ...header, cipherSuite: CIPHER_SUITE.XWING_XCHACHA20_POLY1305 });
  const aadContext = computeMessageAadContextBytes({ chainId, headerBytes, chunkIndex: 0 });
  const cek = randomBytesBrowser(AEAD_KEY_BYTES);
  const aeadNonce = randomBytesBrowser(AEAD_NONCE_BYTES);
  // A caller that serializes its own payload passes a function, so that runs here, where it always did.
  const body = toUint8Array(typeof plaintext === "function" ? plaintext() : plaintext);
  const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(body, aadContext, null, aeadNonce, cek);

  const wraps = [];
  const recipientMeta = [];
  for (const recipient of recipients) {
    const pub = toUint8Array(recipient.xwingPublicKey ?? recipient.xwing_public_key ?? recipient.publicKey);
    if (pub.length !== XWING_PUBKEY_BYTES) throw new Error(`${errorPrefix}_xwing_pubkey_invalid:${pub.length}`);
    const keyId = computeRecipientKeyIdBytes(pub);
    const { cipherText, sharedSecret } = ml_kem768_x25519.encapsulate(pub);
    const kek = deriveXWingWrapKekBytes({ sharedSecret, aadContext, recipientKeyId: keyId });
    const wrapNonce = randomBytesBrowser(AEAD_NONCE_BYTES);
    const wrappedCek = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(cek, aadContext, null, wrapNonce, kek);
    const account = String(recipient.account || "").trim();
    wraps.push({ recipientKeyId: keyId, recipientAccount: account, xwingCiphertext: cipherText, wrapNonce, wrappedCek });
    recipientMeta.push({ recipient_id: bytesToHex(keyId), ...(account ? { account } : {}) });
  }

  const cekCommitment = computeCekCommitmentBytes(cek, aadContext);
  const encryptionHeaderBytes = encodeXWingEncryptionHeaderBytes({
    cipherSuite: CIPHER_SUITE.XWING_XCHACHA20_POLY1305,
    aeadNonce,
    aadContext,
    chunkIndex: 0,
    kdfInfo: DOMAIN_XWING_WRAP_INFO,
    recipients: wraps,
    cekCommitment,
  });
  const preimage = envelopeSigningPreimageBytes({
    version: 1,
    headerBytes,
    encryptionHeaderBytes,
    bodyBytes: ciphertext,
  });
  const signature = ml_dsa87.sign(preimage, signerSk);
  const rawEnvelopeBytes = encodeEnvelopeBytes({
    version: 1,
    headerBytes,
    encryptionHeaderBytes,
    bodyBytes: ciphertext,
    senderPubkey: signerPk,
    signature,
  });
  return { rawEnvelopeBytes, cid: computeRawCidV1Bytes(rawEnvelopeBytes), ciphertext, cekCommitment, recipientMeta };
}

export async function sealPqDocGrantBrowser({
  schemaName,
  payload,
  recipients = [],
  senderAccount = "",
  senderKeyEpoch = 0,
  replyToCid = null,
  paymentRef = null,
  x402Receipt = null,
  signerPublicKey,
  signerSecretKey,
  chainId = PQ_DOC_GRANT_CHAIN_ID,
  createdAtUnixMs = Date.now(),
} = {}) {
  if (!isOptionDAddress(senderAccount)) throw new Error("pq_doc_grant_option_d_sender_required");

  const { rawEnvelopeBytes, cid, ciphertext, cekCommitment, recipientMeta } = await sealPqEnvelopeBrowser({
    header: {
      protocolVersion: 1,
      chainId,
      schemaName,
      schemaId: SCHEMA_ID.CUSTOM,
      kind: CONTENT_KIND.DOCUMENT,
      visibility: VISIBILITY.PRIVATE,
      bodyEncoding: BODY_ENCODING.CANONICAL_JSON,
      senderAccount,
      senderKeyEpoch,
      replyToCid,
      paymentRef,
      x402Receipt,
      createdAtUnixMs,
    },
    plaintext: () => textEncoder.encode(canonicalJson({ schema: schemaName, ...(payload || {}) })),
    recipients,
    signerPublicKey,
    signerSecretKey,
    errorPrefix: "pq_doc_grant",
  });

  return {
    envelope: {
      version: PQ_DOC_GRANT_VERSION,
      enc: PQ_DOC_GRANT_ENC,
      schema: schemaName,
      chain_id: chainId,
      kind: CONTENT_KIND.DOCUMENT,
      envelope_cid: cid.multibaseCid,
      envelope_base64: bytesToBase64(rawEnvelopeBytes),
      sender_account: senderAccount,
      recipients: recipientMeta,
      ciphertext: bytesToBase64(ciphertext),
      cek_commitment: bytesToHex(cekCommitment),
    },
    cid,
    rawEnvelopeBytes,
  };
}

export async function openPqDocGrantBrowser(
  grant,
  {
    recipientXWingSecretKey,
    recipientXWingPublicKey,
    expectedSchema = "",
    strictOptionD = false,
    expectedChainId = "",
    expectedSenderAccount = "",
    expectedSenderPubkeyHex = "",
  } = {}
) {
  if (!grant || grant.version !== PQ_DOC_GRANT_VERSION || grant.enc !== PQ_DOC_GRANT_ENC) {
    throw new Error("pq_doc_grant_format_invalid");
  }
  const rawBytes = base64ToBytes(grant.envelope_base64);
  const cid = computeRawCidV1Bytes(rawBytes);
  if (grant.envelope_cid && grant.envelope_cid !== cid.multibaseCid) {
    throw new Error("pq_doc_grant_cid_mismatch");
  }
  const env = decodeEnvelopeBytes(rawBytes);
  if (env.version !== 1 || env.signatureAlgorithm !== SIGNATURE_ALGORITHM.ML_DSA_87) {
    throw new Error("pq_doc_grant_ml_dsa_87_required");
  }
  if (env.senderPubkey.length !== ML_DSA_87_PUBLIC_KEY_BYTES || env.signature.length !== ML_DSA_87_SIGNATURE_BYTES) {
    throw new Error("invalid_ml_dsa_87_key_or_signature_length");
  }
  if (!expectedSenderPubkeyHex) throw new Error("everyday_key_binding_required");
  if (bytesToHex(env.senderPubkey) !== String(expectedSenderPubkeyHex).trim().toLowerCase()) {
    throw new Error("sender_pubkey_mismatch");
  }

  const { ml_dsa87, ml_kem768_x25519, sodium } = await loadPqDeps();
  const preimage = envelopeSigningPreimageBytes({
    version: env.version,
    headerBytes: env.headerBytes,
    encryptionHeaderBytes: env.encryptionHeaderBytes,
    bodyBytes: env.bodyBytes,
  });
  if (!ml_dsa87.verify(env.signature, preimage, env.senderPubkey)) {
    throw new Error("invalid_ml_dsa_87_signature");
  }

  const header = decodeMessageHeaderBytes(env.headerBytes);
  if (header.kind !== CONTENT_KIND.DOCUMENT) throw new Error("pq_doc_grant_kind_mismatch");
  if (expectedChainId && header.chainId !== expectedChainId) throw new Error("chain_id_mismatch");
  if (expectedSenderAccount && header.senderAccount !== expectedSenderAccount) throw new Error("sender_account_mismatch");
  if (!isOptionDAddress(header.senderAccount)) throw new Error("invalid_option_d_sender_account");
  if (strictOptionD && !header.senderKeyEpoch) throw new Error("sender_key_epoch_required");
  if (header.visibility !== VISIBILITY.PRIVATE) throw new Error("pq_doc_grant_visibility_must_be_private");
  if (expectedSchema && header.schemaName !== expectedSchema) throw new Error("pq_doc_grant_schema_mismatch");
  if (grant.schema && grant.schema !== header.schemaName) throw new Error("pq_doc_grant_outer_schema_mismatch");
  const encHeader = decodeXWingEncryptionHeaderBytes(env.encryptionHeaderBytes);
  const expectedAad = computeMessageAadContextBytes({
    chainId: header.chainId,
    headerBytes: env.headerBytes,
    chunkIndex: encHeader.chunkIndex,
  });
  if (!constantTimeEqual(expectedAad, encHeader.aadContext)) throw new Error("envelope_aad_context_mismatch");
  const myKeyId = computeRecipientKeyIdBytes(toUint8Array(recipientXWingPublicKey));
  const wrap = encHeader.recipients.find((entry) => constantTimeEqual(entry.recipientKeyId, myKeyId));
  if (!wrap) throw new Error("envelope_recipient_wrap_not_found");
  const sharedSecret = ml_kem768_x25519.decapsulate(wrap.xwingCiphertext, toUint8Array(recipientXWingSecretKey));
  const kek = deriveXWingWrapKekBytes({
    sharedSecret,
    aadContext: expectedAad,
    recipientKeyId: wrap.recipientKeyId,
    kdfInfo: encHeader.kdfInfo || DOMAIN_XWING_WRAP_INFO,
  });
  const cek = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, wrap.wrappedCek, expectedAad, wrap.wrapNonce, kek);
  if (!verifyCekCommitmentBytes(encHeader.cekCommitment, cek, expectedAad)) {
    throw new Error("envelope_cek_commitment_mismatch");
  }
  const plaintext = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, env.bodyBytes, expectedAad, encHeader.aeadNonce, cek);
  const payload = JSON.parse(textDecoder.decode(plaintext));
  if (expectedSchema && payload?.schema !== expectedSchema) throw new Error("pq_doc_grant_schema_mismatch");
  return {
    ok: true,
    header,
    cid: cid.multibaseCid,
    schema: header.schemaName,
    senderAccount: header.senderAccount,
    payload,
  };
}
