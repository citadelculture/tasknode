// Quantum-resistant Context Doc (pf.context.v1) publisher & zero-trust reader
// using Option D (pf<64-hex> + ML-DSA-87), X-Wing + XChaCha20-Poly1305 + cek_commitment,
// raw CIDv1 IPFS blocks, automatic >1 MiB multi-chunk Manifests (up to 16 MiB),
// and pf.ptr v5 memos for payment_v2 / FastPay anchoring.
import { CHAIN_ID as CONTEXT_PQ_DEFAULT_CHAIN_ID, configuredL1ChainId } from "../../shared/l1-domain.js";
import { createHash, randomBytes } from "node:crypto";
import { canonicalJson } from "../../shared/canonical-json.js";
import { fetchRawCidv1Block, pinRawCidv1Block } from "../context-ipfs.js";
import {
  AEAD_KEY_BYTES,
  AEAD_TAG_BYTES,
  BODY_ENCODING,
  CIPHER_SUITE,
  CONTENT_KIND,
  MAX_MANIFEST_PLAINTEXT_BYTES,
  MAX_SINGLE_ENVELOPE_BYTES,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  POINTER_FLAG,
  POINTER_TARGET,
  SCHEMA_ID,
  SIGNATURE_ALGORITHM,
  VISIBILITY,
  XWING_PUBKEY_BYTES,
  assembleManifestChunks,
  buildFastPayPointerMemo,
  cidMultibaseToBin,
  computeRawCidV1,
  computeRecipientKeyId,
  decodeAnyPointerMemo,
  decodeManifest,
  decodeXWingEncryptionHeader,
  deriveMessageKemSeed,
  encodeMessageHeader,
  generateMlDsa87Keypair,
  generateXWingKeypair,
  isHexString,
  isOptionDAddress,
  openEnvelope,
  sealEnvelope,
  splitManifestChunks,
  toBytes,
  verifyEnvelopeRawAsync,
} from "./message-protocol.js";

export const CONTEXT_PQ_SCHEMA_NAME = "pf.context.v1";
export const CONTEXT_PQ_SCHEMA_ID = SCHEMA_ID.CUSTOM;
export { CONTEXT_PQ_DEFAULT_CHAIN_ID };
export const CONTEXT_PQ_DEFAULT_CHUNK_SIZE = MAX_SINGLE_ENVELOPE_BYTES - AEAD_TAG_BYTES;
const ENVELOPE_BASE_OVERHEAD_BYTES = 10_240;
const ENVELOPE_PER_RECIPIENT_OVERHEAD_BYTES = 1_400;

function normalizeText(value, max = 4000) {
  return String(value ?? "").trim().slice(0, max);
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function decodeByteInput(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  const text = normalizeText(value, 32_000_000);
  if (!text) return Buffer.alloc(0);
  if (text.length % 2 === 0 && isHexString(text)) return Buffer.from(text, "hex");
  return Buffer.from(text, "base64");
}

export function isTasknodeL1Only(env = process.env) {
  return ["1", "true", "yes", "on"].includes(normalizeText(env.TASKNODE_L1_ONLY, 16).toLowerCase());
}

export function configuredPqChainId(env = process.env) {
  return normalizeText(configuredL1ChainId(env), 80) || CONTEXT_PQ_DEFAULT_CHAIN_ID;
}

function configuredServicePqSeed(env = process.env) {
  return normalizeText(
    env.TASKNODE_SERVICE_XWING_SEED ||
      env.TASKNODE_SERVICE_L1_SEED ||
      env.TASKNODE_SERVICE_SEED ||
      env.TASKNODE_ENCRYPTION_SEED ||
      env.TASKNODE_PFT_FAUCET_SEED ||
      env.FAUCET_SEED ||
      "",
    4000
  );
}

export function resolveTasknodeServiceXWingIdentity(env = process.env) {
  const chainId = configuredPqChainId(env);
  const explicitPubHex = normalizeText(env.TASKNODE_SERVICE_XWING_PUBKEY_HEX, XWING_PUBKEY_BYTES * 2 + 16).toLowerCase();
  const explicitAccount = normalizeText(env.TASKNODE_SERVICE_L1_ADDRESS || env.TASKNODE_FASTPAY_L1_ADDRESS, 128);
  const serviceAccount = isOptionDAddress(explicitAccount) ? explicitAccount : "";

  if (explicitPubHex) {
    if (explicitPubHex.length !== XWING_PUBKEY_BYTES * 2 || !isHexString(explicitPubHex)) {
      throw new Error("tasknode_service_xwing_pubkey_invalid");
    }
    const xwingPublicKey = Buffer.from(explicitPubHex, "hex");
    const xwingKeyId = computeRecipientKeyId(xwingPublicKey);
    return {
      chainId,
      source: "env_pubkey",
      serviceAccount,
      xwingPublicKey,
      xwingPublicKeyHex: explicitPubHex,
      xwingSecretKey: null,
      xwingKeyId,
      xwingKeyIdHex: xwingKeyId.toString("hex"),
      everydayKeypair: null,
    };
  }

  const seed = configuredServicePqSeed(env);
  if (!seed) return null;
  const masterEntropy = createHash("sha256").update(`tasknode-service-pq-master:${seed}`, "utf8").digest();
  const kemSeed = deriveMessageKemSeed({ masterEntropy, chainId });
  const xwing = generateXWingKeypair(kemSeed);
  const dsaSeed = createHash("sha256").update(`tasknode-service-mldsa87:${chainId}:${seed}`, "utf8").digest();
  const derivedAccount = serviceAccount || `pf${createHash("sha256").update(`tasknode-service-option-d:${chainId}:${seed}`, "utf8").digest("hex")}`;
  const everydayKeypair = generateMlDsa87Keypair(dsaSeed, { account: derivedAccount });

  return {
    chainId,
    source: "derived_seed",
    serviceAccount: derivedAccount,
    xwingPublicKey: xwing.publicKey,
    xwingPublicKeyHex: xwing.publicKey.toString("hex"),
    xwingSecretKey: xwing.secretKey,
    xwingKeyId: xwing.keyId,
    xwingKeyIdHex: xwing.keyIdHex,
    everydayKeypair,
  };
}

function serializeContextDocument(contextDocument) {
  if (Buffer.isBuffer(contextDocument)) return contextDocument;
  if (contextDocument instanceof Uint8Array) {
    return Buffer.from(contextDocument.buffer, contextDocument.byteOffset, contextDocument.byteLength);
  }
  if (typeof contextDocument === "string") return Buffer.from(contextDocument, "utf8");
  const normalized = contextDocument && typeof contextDocument === "object"
    ? { schema: CONTEXT_PQ_SCHEMA_NAME, ...contextDocument }
    : { schema: CONTEXT_PQ_SCHEMA_NAME };
  return Buffer.from(canonicalJson(normalized), "utf8");
}

function normalizeRecipients(recipients = []) {
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw new Error("context_pq_recipients_required");
  }
  return recipients.map((entry) => {
    const pub = toBytes(entry.xwingPublicKey ?? entry.xwing_public_key ?? entry.publicKey ?? entry.xwingPubkeyHex);
    if (pub.length !== XWING_PUBKEY_BYTES) {
      throw new Error(`context_pq_recipient_xwing_pubkey_invalid:${pub.length}`);
    }
    return {
      account: normalizeText(entry.account || entry.l1Address || "", 128),
      xwingPublicKey: pub,
    };
  });
}

export async function sealContextDocumentPq({
  contextDocument,
  contextId = "",
  chainId = CONTEXT_PQ_DEFAULT_CHAIN_ID,
  senderAccount = "",
  signerPublicKey,
  signerSecretKey,
  recipients = [],
  createdAtUnixMs = Date.now(),
  visibility = VISIBILITY.PRIVATE,
  singleBlockMaxPlaintextBytes = null,
  chunkSizeBytes = CONTEXT_PQ_DEFAULT_CHUNK_SIZE,
} = {}) {
  const cleanChain = normalizeText(chainId, 80) || CONTEXT_PQ_DEFAULT_CHAIN_ID;
  const cleanSender = normalizeText(senderAccount, 128);
  const cleanContextId = normalizeText(contextId, 128);
  if (!isOptionDAddress(cleanSender)) throw new Error("context_pq_option_d_sender_required");
  const signerPk = toBytes(signerPublicKey);
  if (signerPk.length !== ML_DSA_87_PUBLIC_KEY_BYTES) {
    throw new Error("context_pq_ml_dsa_87_signer_required");
  }
  const normalizedRecipients = normalizeRecipients(recipients);
  const plaintextBytes = serializeContextDocument(contextDocument);
  if (plaintextBytes.length > MAX_MANIFEST_PLAINTEXT_BYTES) {
    throw new Error(`context_pq_payload_exceeds_16mib:${plaintextBytes.length}`);
  }

  const overhead = ENVELOPE_BASE_OVERHEAD_BYTES + normalizedRecipients.length * ENVELOPE_PER_RECIPIENT_OVERHEAD_BYTES;
  const maxSingle = Number.isInteger(singleBlockMaxPlaintextBytes) && singleBlockMaxPlaintextBytes > 0
    ? Math.min(singleBlockMaxPlaintextBytes, MAX_SINGLE_ENVELOPE_BYTES - overhead)
    : MAX_SINGLE_ENVELOPE_BYTES - overhead;

  if (plaintextBytes.length <= maxSingle) {
    const header = {
      protocolVersion: 1,
      chainId: cleanChain,
      schemaName: CONTEXT_PQ_SCHEMA_NAME,
      schemaId: CONTEXT_PQ_SCHEMA_ID,
      kind: CONTENT_KIND.CONTEXT,
      visibility,
      bodyEncoding: BODY_ENCODING.CANONICAL_JSON,
      senderAccount: cleanSender,
      createdAtUnixMs,
      contextId: cleanContextId,
    };
    const sealed = await sealEnvelope({
      header,
      bodyPlaintext: plaintextBytes,
      recipients: normalizedRecipients,
      signerPublicKey: signerPk,
      signerSecretKey,
      signatureAlgorithm: SIGNATURE_ALGORITHM.ML_DSA_87,
      pointerTarget: POINTER_TARGET.CONTENT_BLOB,
      emitCekCommitment: true,
    });
    return {
      mode: "single",
      chainId: cleanChain,
      contextId: cleanContextId,
      plaintextBytesLength: plaintextBytes.length,
      chunkBlocks: [],
      manifest: null,
      ...sealed,
    };
  }

  const cek = randomBytes(AEAD_KEY_BYTES);
  const manifestHeader = {
    protocolVersion: 1,
    chainId: cleanChain,
    schemaName: CONTEXT_PQ_SCHEMA_NAME,
    schemaId: CONTEXT_PQ_SCHEMA_ID,
    kind: CONTENT_KIND.CONTEXT,
    visibility,
    bodyEncoding: BODY_ENCODING.PROTOBUF,
    cipherSuite: CIPHER_SUITE.XWING_XCHACHA20_POLY1305,
    senderAccount: cleanSender,
    createdAtUnixMs,
    contextId: cleanContextId,
  };
  const headerBytes = encodeMessageHeader(manifestHeader);
  const { manifest, manifestBytes, blocks } = await splitManifestChunks(plaintextBytes, {
    chainId: cleanChain,
    headerBytes,
    mediaType: "application/json",
    innerSchemaName: CONTEXT_PQ_SCHEMA_NAME,
    innerBodyEncoding: BODY_ENCODING.CANONICAL_JSON,
    cipherSuite: CIPHER_SUITE.XWING_XCHACHA20_POLY1305,
    cek,
    chunkSizeBytes,
  });
  const sealed = await sealEnvelope({
    header: manifestHeader,
    bodyPlaintext: manifestBytes,
    recipients: normalizedRecipients,
    signerPublicKey: signerPk,
    signerSecretKey,
    signatureAlgorithm: SIGNATURE_ALGORITHM.ML_DSA_87,
    pointerTarget: POINTER_TARGET.MANIFEST,
    cek,
    emitCekCommitment: true,
  });
  return {
    mode: "manifest",
    chainId: cleanChain,
    contextId: cleanContextId,
    plaintextBytesLength: plaintextBytes.length,
    chunkBlocks: blocks,
    manifest,
    ...sealed,
  };
}

export async function pinSealedContextPq({
  sealed,
  contextId = "",
  accountHash = "",
  walletAddress = "",
  pinBlockImpl = pinRawCidv1Block,
  env = process.env,
  skipReplication = false,
} = {}) {
  if (!sealed?.rawEnvelopeBytes) throw new Error("context_pq_sealed_envelope_required");
  const resolvedContextId = normalizeText(contextId || sealed.contextId || "", 128);
  const baseKeyvalues = {
    app: "tasknodeofficial",
    content_kind: "CONTEXT",
    schema: CONTEXT_PQ_SCHEMA_NAME,
    ...(accountHash ? { account_hash: normalizeText(accountHash, 64) } : {}),
    ...(walletAddress ? { wallet_address: normalizeText(walletAddress, 128) } : {}),
    ...(resolvedContextId ? { context_id: resolvedContextId } : {}),
  };

  const chunkCids = [];
  const blocks = Array.isArray(sealed.chunkBlocks) ? sealed.chunkBlocks : [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    const expected = computeRawCidV1(block);
    const pinned = await pinBlockImpl({
      bytes: block,
      name: `context-${resolvedContextId || "doc"}-chunk-${i}.bin`,
      keyvalues: { ...baseKeyvalues, chunk_index: String(i) },
      skipReplication,
      env,
    });
    if (!pinned?.ok || pinned.cid !== expected.multibaseCid) {
      throw new Error(`context_pq_chunk_pin_cid_mismatch:${i}`);
    }
    chunkCids.push(pinned.cid);
  }

  const expectedRoot = computeRawCidV1(sealed.rawEnvelopeBytes);
  const rootPin = await pinBlockImpl({
    bytes: sealed.rawEnvelopeBytes,
    name: `context-${resolvedContextId || "doc"}-${sealed.mode || "single"}.bin`,
    keyvalues: { ...baseKeyvalues, mode: sealed.mode || "single" },
    skipReplication,
    env,
  });
  if (!rootPin?.ok || rootPin.cid !== expectedRoot.multibaseCid) {
    throw new Error("context_pq_root_pin_cid_mismatch");
  }

  return {
    ok: true,
    mode: sealed.mode || (chunkCids.length ? "manifest" : "single"),
    provider: rootPin.provider || "raw_cidv1",
    cid: rootPin.cid,
    cidBin: expectedRoot.cidBin,
    cidBinHex: expectedRoot.cidBinHex,
    sha256: expectedRoot.sha256Hex,
    sizeBytes: sealed.rawEnvelopeBytes.length,
    chunkCids,
    memo: sealed.memo,
    pointer: sealed.pointer,
  };
}

export async function publishContextDocumentPq(options = {}) {
  const sealed = await sealContextDocumentPq(options);
  const pinned = await pinSealedContextPq({
    sealed,
    contextId: options.contextId,
    accountHash: options.accountHash,
    walletAddress: options.senderAccount,
    pinBlockImpl: options.pinBlockImpl,
    env: options.env,
    skipReplication: options.skipReplication,
  });
  return { ...pinned, sealed };
}

export async function openSealedContextPq({
  rawEnvelopeBytes,
  fetchChunkBlock = null,
  recipientXWingSecretKey,
  recipientXWingPublicKey = null,
  expectedChainId = "",
  expectedSenderAccount = "",
  expectedSenderPubkeyHex = "",
  expectedCidBin = null,
  resolveEverydayKey = null,
  requireCekCommitment = true,
  pointerTarget = null,
} = {}) {
  const opened = await openEnvelope(rawEnvelopeBytes, {
    recipientXWingSecretKey,
    recipientXWingPublicKey,
    expectedChainId,
    expectedSenderAccount,
    expectedSenderPubkeyHex,
    expectedCidBin,
    resolveEverydayKey,
    requireCekCommitment,
  });
  const { verified, encHeader, cek, plaintextBytes } = opened;
  if (verified.header.kind !== CONTENT_KIND.CONTEXT) {
    throw new Error(`context_pq_unexpected_kind:${verified.header.kind}`);
  }
  if (verified.header.schemaName !== CONTEXT_PQ_SCHEMA_NAME) {
    throw new Error(`context_pq_unexpected_schema:${verified.header.schemaName}`);
  }
  if (verified.signatureAlgorithm !== SIGNATURE_ALGORITHM.ML_DSA_87) {
    throw new Error(`context_pq_unsupported_signature_algorithm:${verified.signatureAlgorithm}`);
  }

  const isManifest =
    pointerTarget === POINTER_TARGET.MANIFEST ||
    verified.header.bodyEncoding === BODY_ENCODING.PROTOBUF;

  let finalBytes = plaintextBytes;
  let manifest = null;
  if (isManifest) {
    manifest = decodeManifest(plaintextBytes);
    if (manifest.innerSchemaName && manifest.innerSchemaName !== CONTEXT_PQ_SCHEMA_NAME) {
      throw new Error(`context_pq_manifest_inner_schema_mismatch:${manifest.innerSchemaName}`);
    }
    if (typeof fetchChunkBlock !== "function") {
      throw new Error("context_pq_chunk_fetcher_required");
    }
    const fetchedBlocks = [];
    for (const chunk of manifest.chunks) {
      const chunkCid = chunk.cid?.multibaseCid;
      if (!chunkCid) throw new Error(`context_pq_manifest_chunk_cid_missing:${chunk.chunkIndex}`);
      const res = await fetchChunkBlock(chunkCid, chunk);
      if (!res) throw new Error(`context_pq_chunk_fetch_failed:${chunk.chunkIndex}`);
      const bytes = Buffer.isBuffer(res) || res instanceof Uint8Array
        ? res
        : res.ok && res.bytes
          ? res.bytes
          : null;
      if (!bytes) {
        throw new Error(`context_pq_chunk_fetch_failed:${res.error || chunk.chunkIndex}`);
      }
      fetchedBlocks.push(bytes);
    }
    finalBytes = await assembleManifestChunks(manifest, fetchedBlocks, {
      chainId: verified.header.chainId,
      headerBytes: verified.envelope.headerBytes,
      cek,
    });
  }

  let document;
  try {
    document = JSON.parse(finalBytes.toString("utf8"));
  } catch {
    throw new Error("context_pq_json_decode_failed");
  }

  return {
    ok: true,
    mode: isManifest ? "manifest" : "single",
    cid: verified.cid.multibaseCid,
    cidBinHex: verified.cid.cidBinHex,
    header: verified.header,
    senderAccount: verified.senderAccount,
    signatureAlgorithm: verified.signatureAlgorithm,
    cekCommitmentHex: encHeader?.cekCommitment?.toString("hex") || "",
    plaintextBytes: finalBytes,
    document,
    manifest,
  };
}

export async function fetchAndOpenContextDocumentPq({
  cid = "",
  pointerMemo = null,
  fetchBlockImpl = fetchRawCidv1Block,
  env = process.env,
  recipientXWingSecretKey,
  recipientXWingPublicKey = null,
  expectedChainId = "",
  expectedSenderAccount = "",
  expectedSenderPubkeyHex = "",
  resolveEverydayKey = null,
  requireCekCommitment = true,
} = {}) {
  let decodedPointer = null;
  if (pointerMemo) {
    decodedPointer = pointerMemo.version === "v5" ? pointerMemo : decodeAnyPointerMemo(pointerMemo);
    if (!decodedPointer) throw new Error("context_pq_pointer_memo_invalid");
    if (decodedPointer.version !== "v5") throw new Error(`context_pq_pointer_version_not_v5:${decodedPointer.version}`);
    if (decodedPointer.kind !== CONTENT_KIND.CONTEXT) {
      throw new Error(`context_pq_pointer_kind_mismatch:${decodedPointer.kind}`);
    }
  }

  const targetCid = normalizeText(cid || decodedPointer?.cid || "", 240);
  if (!targetCid) throw new Error("context_pq_cid_required");
  const expectedCidBin = decodedPointer?.cidBin?.length ? decodedPointer.cidBin : cidMultibaseToBin(targetCid);

  const fetched = await fetchBlockImpl({ cid: targetCid, env });
  if (!fetched?.ok || !fetched.bytes) {
    throw new Error(fetched?.error || "context_pq_fetch_failed");
  }

  return openSealedContextPq({
    rawEnvelopeBytes: fetched.bytes,
    fetchChunkBlock: (chunkCid) => fetchBlockImpl({ cid: chunkCid, env }),
    recipientXWingSecretKey,
    recipientXWingPublicKey,
    expectedChainId,
    expectedSenderAccount,
    expectedSenderPubkeyHex,
    expectedCidBin,
    resolveEverydayKey,
    requireCekCommitment,
    pointerTarget: decodedPointer?.target ?? null,
  });
}

export async function verifyContextPqRawEnvelopeUpload({
  rawEnvelope,
  expectedChainId = CONTEXT_PQ_DEFAULT_CHAIN_ID,
  expectedSenderAccount = "",
  expectedSenderPubkeyHex = "",
  requiredTasknodeXWingKeyIdHex = "",
  resolveEverydayKey = null,
  isMultipart = false,
  contextId = "",
} = {}) {
  const rawBytes = decodeByteInput(rawEnvelope);
  if (!rawBytes.length) return { ok: false, error: "context_pq_envelope_required" };

  const verified = await verifyEnvelopeRawAsync(rawBytes, {
    expectedChainId,
    expectedSenderAccount,
    expectedSenderPubkeyHex,
    resolveEverydayKey,
  });
  if (!verified.ok) return { ok: false, error: `context_pq_envelope_invalid:${verified.reason}` };
  if (verified.signatureAlgorithm !== SIGNATURE_ALGORITHM.ML_DSA_87) {
    return { ok: false, error: "context_pq_ml_dsa_87_required" };
  }
  if (verified.header.kind !== CONTENT_KIND.CONTEXT) {
    return { ok: false, error: "context_pq_kind_mismatch" };
  }
  if (verified.header.schemaName !== CONTEXT_PQ_SCHEMA_NAME) {
    return { ok: false, error: "context_pq_schema_mismatch" };
  }
  if (verified.header.visibility !== VISIBILITY.PRIVATE) {
    return { ok: false, error: "context_pq_private_visibility_required" };
  }

  let encHeader;
  try {
    encHeader = decodeXWingEncryptionHeader(verified.envelope.encryptionHeaderBytes);
  } catch {
    return { ok: false, error: "context_pq_encryption_header_invalid" };
  }
  if (encHeader.cekCommitment.length !== 32) {
    return { ok: false, error: "context_pq_cek_commitment_required" };
  }
  if (requiredTasknodeXWingKeyIdHex) {
    const targetHex = normalizeText(requiredTasknodeXWingKeyIdHex, 64).toLowerCase();
    const hasTasknode = encHeader.recipients.some(
      (entry) => entry.recipientKeyId.toString("hex") === targetHex
    );
    if (!hasTasknode) return { ok: false, error: "context_tasknode_recipient_missing" };
  }

  const pointerTarget = isMultipart || verified.header.bodyEncoding === BODY_ENCODING.PROTOBUF
    ? POINTER_TARGET.MANIFEST
    : POINTER_TARGET.CONTENT_BLOB;
  const resolvedContextId = normalizeText(contextId || verified.header.contextId || "", 128);
  const flags = POINTER_FLAG.PRIVATE | (pointerTarget === POINTER_TARGET.MANIFEST ? POINTER_FLAG.MULTIPART : 0);
  const memo = buildFastPayPointerMemo({
    cidBin: verified.cid.cidBin,
    target: pointerTarget,
    kind: CONTENT_KIND.CONTEXT,
    schema: CONTEXT_PQ_SCHEMA_ID,
    schemaName: CONTEXT_PQ_SCHEMA_NAME,
    contextId: resolvedContextId,
    flags,
  });

  return {
    ok: true,
    rawEnvelopeBytes: rawBytes,
    mode: pointerTarget === POINTER_TARGET.MANIFEST ? "manifest" : "single",
    cid: verified.cid,
    sha256: sha256Hex(rawBytes),
    header: verified.header,
    encHeader,
    memo,
    pointer: memo.pointer,
  };
}
