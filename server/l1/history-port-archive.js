// Archive builder & zero-trust verifier for 1-Click Historical IPFS Port:
// X-Wing (ML-KEM-768 + X25519) + XChaCha20-Poly1305 + cek_commitment,
// Option D ML-DSA-87 signing, raw CIDv1 single block (<= 1 MiB) or multi-chunk
// Manifest (<= 16 MiB), and pf.ptr v5 checkpoint memo encoding.
import { randomBytes } from "node:crypto";
import { canonicalJson } from "../../shared/canonical-json.js";
import {
  fetchRawCidv1Block,
  normalizeContextCid,
  pinRawCidv1Block,
} from "../context-ipfs.js";
import {
  configuredPqChainId,
  resolveTasknodeServiceXWingIdentity,
} from "./context-pq.js";
import {
  HISTORY_ARCHIVE_SCHEMA,
  HISTORY_ARCHIVE_VERSION,
  compareArchiveItems,
  computeHistoryProvenanceHash,
  normalizeArchiveItem,
} from "./history-port-collector.js";
import {
  AEAD_KEY_BYTES,
  AEAD_TAG_BYTES,
  BODY_ENCODING,
  CIPHER_SUITE,
  CONTENT_KIND,
  MAX_MANIFEST_PLAINTEXT_BYTES,
  MAX_PAYMENT_MEMO_DATA_BYTES,
  MAX_SINGLE_ENVELOPE_BYTES,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  POINTER_TARGET,
  SCHEMA_ID,
  SIGNATURE_ALGORITHM,
  VISIBILITY,
  XWING_PUBKEY_BYTES,
  assembleManifestChunks,
  cidMultibaseToBin,
  computeRawCidV1,
  computeRecipientKeyId,
  decodeAnyPointerMemo,
  decodeManifest,
  encodeMessageHeader,
  isHexString,
  isOptionDAddress,
  openEnvelope,
  sealEnvelope,
  splitManifestChunks,
  toBytes,
  verifyRawCidV1Bytes,
} from "./message-protocol.js";
import { resolveTasknodeL1AuthoritySigner } from "./task-lifecycle-pq.js";

export const HISTORY_PORT_DEFAULT_CHUNK_SIZE = MAX_SINGLE_ENVELOPE_BYTES - AEAD_TAG_BYTES;

const ENVELOPE_BASE_OVERHEAD_BYTES = 12_288;
const ENVELOPE_PER_RECIPIENT_OVERHEAD_BYTES = 1_536;

function cleanText(value = "", max = 512) {
  return String(value ?? "").trim().slice(0, max);
}

function toIsoString(value, fallback = "") {
  if (!value) return fallback;
  if (value instanceof Date) return value.toISOString();
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

function httpError(status, code, message) {
  return Object.assign(new Error(message || code), { status, code });
}

export async function buildAndPinHistoryArchive({
  accountId = "",
  sourceWallet = "",
  targetL1Address = "",
  recipientXWingPubkeyHex = "",
  items = [],
  legacyCids = [],
  provenanceHash = "",
  chainId = "",
  createdAt = "",
  env = process.env,
  pinBlockFn = pinRawCidv1Block,
  serviceSigner = null,
  includeTasknodeReader = "auto",
  tasknodeXWingPublicKey = null,
  tasknodeAccount = "",
  singleBlockMaxPlaintextBytes = null,
  chunkSizeBytes = HISTORY_PORT_DEFAULT_CHUNK_SIZE,
  skipReplication = false,
} = {}) {
  const cleanAccountId = cleanText(accountId, 180);
  if (!cleanAccountId) {
    throw httpError(401, "history_port_login_required", "Account ID is required to build a history archive.");
  }
  const cleanTarget = cleanText(targetL1Address, 128);
  if (!isOptionDAddress(cleanTarget)) {
    throw httpError(409, "history_port_l1_wallet_required", "Link an Option D Post Fiat L1 wallet before porting history.");
  }
  const cleanUserXWingHex = cleanText(recipientXWingPubkeyHex, XWING_PUBKEY_BYTES * 2 + 16).toLowerCase();
  if (cleanUserXWingHex.length !== XWING_PUBKEY_BYTES * 2 || !isHexString(cleanUserXWingHex)) {
    throw httpError(409, "history_port_xwing_key_required", "User X-Wing encryption key is required to seal the history archive.");
  }
  if (!Array.isArray(items) || items.length === 0) {
    throw httpError(409, "history_port_nothing_to_port", "No legacy history items were found to port.");
  }

  const resolvedChainId = cleanText(chainId, 80) || configuredPqChainId(env);
  const activeSigner = serviceSigner || resolveTasknodeL1AuthoritySigner(env);
  if (
    !activeSigner?.publicKey ||
    !activeSigner?.secretKey ||
    !isOptionDAddress(activeSigner.account) ||
    toBytes(activeSigner.publicKey).length !== ML_DSA_87_PUBLIC_KEY_BYTES
  ) {
    throw httpError(
      409,
      "history_port_signer_unavailable",
      "Task Node Option D ML-DSA-87 signing key is not configured for history archive checkpoints."
    );
  }

  const userXWingPub = Buffer.from(cleanUserXWingHex, "hex");
  const userKeyIdHex = computeRecipientKeyId(userXWingPub).toString("hex");
  const normalizedItems = items.map((item, idx) => normalizeArchiveItem(item, idx)).sort(compareArchiveItems);
  const resolvedProvenanceHash =
    cleanText(provenanceHash, 128).toLowerCase() ||
    computeHistoryProvenanceHash({
      accountId: cleanAccountId,
      sourceWallet,
      chainId: resolvedChainId,
      targetL1Address: cleanTarget,
      recipientXWingKeyIdHex: userKeyIdHex,
      legacyCids,
      items: normalizedItems,
    });
  const createdAtIso = toIsoString(createdAt, new Date().toISOString());
  const createdAtUnixMs = Date.parse(createdAtIso) || Date.now();

  // Pillar 2 reader policy: user-only docs (`kind === "doc"`) are strictly
  // encrypted to the user's X-Wing key only — never to Task Node's service key.
  const hasUserOnlyDocs = normalizedItems.some((item) => item.kind === "doc");
  if (includeTasknodeReader === true && hasUserOnlyDocs) {
    throw httpError(
      400,
      "pillar2_tasknode_reader_forbidden_for_user_docs",
      "User-only documents cannot include Task Node as an encryption recipient."
    );
  }

  const recipients = [{ account: cleanTarget, xwingPublicKey: userXWingPub }];
  let includesTasknodeReader = false;

  if (!hasUserOnlyDocs && (includeTasknodeReader === true || includeTasknodeReader === "auto")) {
    const pqIdentity = tasknodeXWingPublicKey ? null : resolveTasknodeServiceXWingIdentity(env);
    const servicePub = tasknodeXWingPublicKey
      ? toBytes(tasknodeXWingPublicKey)
      : pqIdentity?.xwingPublicKey || null;
    if (servicePub?.length === XWING_PUBKEY_BYTES) {
      const serviceKeyIdHex = computeRecipientKeyId(servicePub).toString("hex");
      if (serviceKeyIdHex !== userKeyIdHex) {
        recipients.push({
          account: cleanText(tasknodeAccount || pqIdentity?.serviceAccount || activeSigner.account, 128),
          xwingPublicKey: servicePub,
        });
      }
      includesTasknodeReader = true;
    }
  }

  const archive = {
    schema: HISTORY_ARCHIVE_SCHEMA,
    version: HISTORY_ARCHIVE_VERSION,
    chainId: resolvedChainId,
    accountId: cleanAccountId,
    sourceWallet: cleanText(sourceWallet, 180),
    targetL1Address: cleanTarget,
    createdAt: createdAtIso,
    provenanceHash: resolvedProvenanceHash,
    recipientPolicy: hasUserOnlyDocs
      ? "user_only"
      : includesTasknodeReader
        ? "user_and_tasknode_service"
        : "user_only",
    items: normalizedItems,
  };

  const plaintextBytes = Buffer.from(canonicalJson(archive), "utf8");
  if (plaintextBytes.length > MAX_MANIFEST_PLAINTEXT_BYTES) {
    throw httpError(
      413,
      "history_archive_exceeds_16mib",
      `History archive (${plaintextBytes.length} bytes) exceeds the 16 MiB Manifest limit.`
    );
  }

  const overhead = ENVELOPE_BASE_OVERHEAD_BYTES + recipients.length * ENVELOPE_PER_RECIPIENT_OVERHEAD_BYTES;
  const maxSingle = Number.isInteger(singleBlockMaxPlaintextBytes) && singleBlockMaxPlaintextBytes > 0
    ? Math.min(singleBlockMaxPlaintextBytes, MAX_SINGLE_ENVELOPE_BYTES - overhead)
    : MAX_SINGLE_ENVELOPE_BYTES - overhead;

  const checkpointContextId = `hport:${resolvedProvenanceHash.slice(0, 24)}`;
  let mode;
  let sealed;
  let chunkBlocks = [];
  let manifest = null;

  if (plaintextBytes.length <= maxSingle) {
    mode = "single";
    sealed = await sealEnvelope({
      header: {
        protocolVersion: 1,
        chainId: resolvedChainId,
        schemaName: HISTORY_ARCHIVE_SCHEMA,
        schemaId: SCHEMA_ID.CUSTOM,
        kind: CONTENT_KIND.CONTEXT,
        visibility: VISIBILITY.PRIVATE,
        bodyEncoding: BODY_ENCODING.CANONICAL_JSON,
        senderAccount: activeSigner.account,
        createdAtUnixMs,
        contextId: checkpointContextId,
      },
      bodyPlaintext: plaintextBytes,
      recipients,
      signerPublicKey: activeSigner.publicKey,
      signerSecretKey: activeSigner.secretKey,
      signatureAlgorithm: SIGNATURE_ALGORITHM.ML_DSA_87,
      pointerTarget: POINTER_TARGET.CONTENT_BLOB,
      emitCekCommitment: true,
    });
  } else {
    mode = "manifest";
    const cek = randomBytes(AEAD_KEY_BYTES);
    const manifestHeader = {
      protocolVersion: 1,
      chainId: resolvedChainId,
      schemaName: HISTORY_ARCHIVE_SCHEMA,
      schemaId: SCHEMA_ID.CUSTOM,
      kind: CONTENT_KIND.CONTEXT,
      visibility: VISIBILITY.PRIVATE,
      bodyEncoding: BODY_ENCODING.PROTOBUF,
      cipherSuite: CIPHER_SUITE.XWING_XCHACHA20_POLY1305,
      senderAccount: activeSigner.account,
      createdAtUnixMs,
      contextId: checkpointContextId,
    };
    const headerBytes = encodeMessageHeader(manifestHeader);
    const split = await splitManifestChunks(plaintextBytes, {
      chainId: resolvedChainId,
      headerBytes,
      mediaType: "application/json",
      innerSchemaName: HISTORY_ARCHIVE_SCHEMA,
      innerBodyEncoding: BODY_ENCODING.CANONICAL_JSON,
      cipherSuite: CIPHER_SUITE.XWING_XCHACHA20_POLY1305,
      cek,
      chunkSizeBytes,
    });
    manifest = split.manifest;
    chunkBlocks = split.blocks;
    sealed = await sealEnvelope({
      header: manifestHeader,
      bodyPlaintext: split.manifestBytes,
      recipients,
      signerPublicKey: activeSigner.publicKey,
      signerSecretKey: activeSigner.secretKey,
      signatureAlgorithm: SIGNATURE_ALGORITHM.ML_DSA_87,
      pointerTarget: POINTER_TARGET.MANIFEST,
      cek,
      emitCekCommitment: true,
    });
  }

  if (!sealed?.memo?.memo_data || sealed.memo.byteLength > MAX_PAYMENT_MEMO_DATA_BYTES) {
    throw httpError(500, "history_port_pointer_v5_invalid", "Generated pf.ptr v5 checkpoint memo exceeded 256 bytes.");
  }

  const baseKeyvalues = {
    app: "tasknodeofficial",
    protocol: "pf.msg.v1",
    pointer_format: "v5",
    chain_id: resolvedChainId,
    schema: HISTORY_ARCHIVE_SCHEMA,
    provenance_hash: resolvedProvenanceHash.slice(0, 32),
  };

  const chunkCids = [];
  for (let i = 0; i < chunkBlocks.length; i += 1) {
    const block = chunkBlocks[i];
    const expected = computeRawCidV1(block);
    const pinned = await pinBlockFn({
      bytes: block,
      name: `history-port-${resolvedProvenanceHash.slice(0, 12)}-chunk-${i}.bin`,
      keyvalues: { ...baseKeyvalues, chunk_index: String(i) },
      skipReplication,
      env,
    });
    if (!pinned?.ok || pinned.cid !== expected.multibaseCid) {
      throw httpError(
        502,
        "history_port_chunk_pin_cid_mismatch",
        `Pinned chunk ${i} CID did not match locally computed CIDv1.`
      );
    }
    chunkCids.push(pinned.cid);
  }

  const expectedRoot = computeRawCidV1(sealed.rawEnvelopeBytes);
  const rootPin = await pinBlockFn({
    bytes: sealed.rawEnvelopeBytes,
    name: `history-port-${resolvedProvenanceHash.slice(0, 12)}-${mode}.bin`,
    keyvalues: { ...baseKeyvalues, mode },
    skipReplication,
    env,
  });
  if (!rootPin?.ok || rootPin.cid !== expectedRoot.multibaseCid) {
    throw httpError(
      502,
      "history_port_manifest_pin_cid_mismatch",
      "Pinned manifest CID did not match locally computed CIDv1."
    );
  }

  return {
    ok: true,
    mode,
    chainId: resolvedChainId,
    manifestCid: expectedRoot.multibaseCid,
    manifestCidBinHex: expectedRoot.cidBinHex,
    chunkCids,
    pointerV5MemoHex: sealed.memo.memo_data,
    memo: sealed.memo,
    pointer: sealed.pointer,
    cekCommitmentHex: sealed.cekCommitment ? Buffer.from(sealed.cekCommitment).toString("hex") : "",
    plaintextBytesLength: plaintextBytes.length,
    rawEnvelopeBytesLength: sealed.rawEnvelopeBytes.length,
    senderAccount: activeSigner.account,
    senderPubkeyHex: toBytes(activeSigner.publicKey).toString("hex"),
    recipientPolicy: archive.recipientPolicy,
    provenanceHash: resolvedProvenanceHash,
    archive,
    manifest,
  };
}

async function resolveFetchedBlockBytes(fetchBlockFn, cid, env) {
  const fetched = await fetchBlockFn({ cid, env });
  if (Buffer.isBuffer(fetched) || fetched instanceof Uint8Array) {
    return Buffer.from(fetched);
  }
  if (fetched && typeof fetched === "object" && fetched.ok && fetched.bytes) {
    return Buffer.isBuffer(fetched.bytes) ? fetched.bytes : Buffer.from(fetched.bytes);
  }
  throw new Error(fetched?.error || `history_port_block_fetch_failed:${cid}`);
}

export async function readAndVerifyHistoryArchive({
  manifestCid = "",
  pointerMemo = null,
  fetchBlockFn = fetchRawCidv1Block,
  recipientXWingSecretKey,
  recipientXWingPublicKey = null,
  expectedChainId = "",
  expectedSenderAccount = "",
  expectedSenderPubkeyHex = "",
  resolveEverydayKey = null,
  requireCekCommitment = true,
  env = process.env,
} = {}) {
  let decodedPointer = null;
  if (pointerMemo) {
    decodedPointer = pointerMemo.version === "v5" ? pointerMemo : decodeAnyPointerMemo(pointerMemo);
    if (!decodedPointer || decodedPointer.version !== "v5") {
      throw new Error("history_port_pointer_v5_required");
    }
  }

  const targetCid = normalizeContextCid(manifestCid || decodedPointer?.cid || "");
  if (!targetCid) throw new Error("history_port_manifest_cid_required");
  const expectedCidBin = decodedPointer?.cidBin?.length
    ? decodedPointer.cidBin
    : cidMultibaseToBin(targetCid);

  const rootBytes = await resolveFetchedBlockBytes(fetchBlockFn, targetCid, env);
  verifyRawCidV1Bytes(rootBytes, { expectedCidBin, expectedMultibaseCid: targetCid });

  const opened = await openEnvelope(rootBytes, {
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
  if (verified.signatureAlgorithm !== SIGNATURE_ALGORITHM.ML_DSA_87) {
    throw new Error(`history_port_unsupported_signature_algorithm:${verified.signatureAlgorithm}`);
  }
  if (verified.header.schemaName !== HISTORY_ARCHIVE_SCHEMA) {
    throw new Error(`history_port_unexpected_schema:${verified.header.schemaName}`);
  }

  const isManifest =
    decodedPointer?.target === POINTER_TARGET.MANIFEST ||
    verified.header.bodyEncoding === BODY_ENCODING.PROTOBUF;

  let finalBytes = plaintextBytes;
  let manifest = null;
  const chunkCids = [];
  if (isManifest) {
    manifest = decodeManifest(plaintextBytes);
    if (manifest.innerSchemaName && manifest.innerSchemaName !== HISTORY_ARCHIVE_SCHEMA) {
      throw new Error(`history_port_manifest_inner_schema_mismatch:${manifest.innerSchemaName}`);
    }
    const fetchedBlocks = [];
    for (const chunk of manifest.chunks) {
      const chunkCid = normalizeContextCid(chunk.cid?.multibaseCid || "");
      if (!chunkCid) throw new Error(`history_port_chunk_cid_missing:${chunk.chunkIndex}`);
      const blockBytes = await resolveFetchedBlockBytes(fetchBlockFn, chunkCid, env);
      verifyRawCidV1Bytes(blockBytes, {
        expectedCidBin: chunk.cid.cidBin,
        expectedMultibaseCid: chunkCid,
      });
      chunkCids.push(chunkCid);
      fetchedBlocks.push(blockBytes);
    }
    finalBytes = await assembleManifestChunks(manifest, fetchedBlocks, {
      chainId: verified.header.chainId,
      headerBytes: verified.envelope.headerBytes,
      cek,
    });
  }

  let archive;
  try {
    archive = JSON.parse(finalBytes.toString("utf8"));
  } catch {
    throw new Error("history_port_archive_json_invalid");
  }
  if (!archive || archive.schema !== HISTORY_ARCHIVE_SCHEMA || archive.version !== HISTORY_ARCHIVE_VERSION) {
    throw new Error("history_port_archive_schema_invalid");
  }

  return {
    ok: true,
    mode: isManifest ? "manifest" : "single",
    manifestCid: verified.cid.multibaseCid,
    chunkCids,
    header: verified.header,
    senderAccount: verified.senderAccount,
    signatureAlgorithm: verified.signatureAlgorithm,
    cekCommitmentHex: encHeader?.cekCommitment?.toString("hex") || "",
    archive,
    manifest,
  };
}
