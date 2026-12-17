import { CHAIN_ID as DEFAULT_FASTPAY_CHAIN_ID } from "../../shared/l1-domain.js";
import {
  FASTPAY_MAX_COMMITTEE_SIZE, FASTPAY_MAX_INPUTS, FASTPAY_MAX_PAYLOAD_BYTES,
  fastpayMinimumFeeAtoms as scheduleMinimum, fastpayQuorumThreshold,
} from "../../shared/fastpay-protocol.js";
import { createHash } from "node:crypto";
import { ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import {
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BYTES,
  SIGNATURE_ALGORITHM,
  addressFromPublicKey,
  hashHexDomain,
  isHexString,
  isL1Address,
  isLowerHexString,
  isOptionDAddress,
} from "./message-protocol.js";

export { DEFAULT_FASTPAY_CHAIN_ID };
export const FASTPAY_TRANSFER_ORDER_DOMAIN = "postfiat.fastpay.transfer-order.v3";
export const FASTPAY_LOCK_ID_DOMAIN_V1 = "postfiat.fastpay.lock-id.v1";
export const FASTPAY_CERTIFICATE_DIGEST_DOMAIN_V1 = "postfiat.fastpay.certificate.v1";
export const FASTPAY_OWNER_EPOCH_TAG_V1 = "postfiat.fastpay.owner-epoch.v1\0";
export const EVERYDAY_CONTEXT_PREFIX_V1 = "postfiat.account.everyday.v1/";
export const FASTPAY_ORDER_RECOVERY_SCHEMA_V1 = "postfiat-fastpay-order-recovery-v1";
export const FASTPAY_FENCE_STATUS_SCHEMA_V2 = "postfiat-fastpay-fence-status-v2";
export const FASTPAY_FENCE_STATUS_CONTEXT_V2 = "postfiat-l1-v2/fastpay-fence-status/v2";
export const FASTPAY_FENCE_STATUS_SIGNING_TAG_V2 = "postfiat.fastpay.fence-status.v2\0";
export const OWNED_CERTIFICATE_DOMAIN_SCHEMA_V2 = "postfiat-owned-certificate-domain-v2";
export const OWNED_CERTIFICATE_DOMAIN_SCHEMA_V3 = "postfiat-owned-certificate-domain-v3";
export const OWNED_TRANSFER_CONTEXT_V3 = "postfiat-l1-v2/owned-transfer/v3";
export const OWNED_NATIVE_ASSET = "PFT";

// The maximum committee's quorum is informational. Derive each live threshold from its roster.
export const FASTPAY_OPTION_D_MAX_COMMITTEE_SIZE = FASTPAY_MAX_COMMITTEE_SIZE;
export const FASTPAY_OPTION_D_QUORUM = fastpayQuorumThreshold(FASTPAY_OPTION_D_MAX_COMMITTEE_SIZE);
export const FASTPAY_OPTION_D_MAX_INPUTS = FASTPAY_MAX_INPUTS;
export const FASTPAY_OPTION_D_MAX_OUTPUTS = 8;
export const FASTPAY_OPTION_D_MAX_MEMOS = 4;
export const FASTPAY_OPTION_D_MAX_MEMO_DATA_BYTES = 256;
export const FASTPAY_OPTION_D_MAX_FILING_BYTES = FASTPAY_MAX_PAYLOAD_BYTES;

export const FASTPAY_MIN_BASE_FEE_ATOMS = 25n;
export const FASTPAY_FEE_BYTE_QUANTUM = 512n;
export const FASTPAY_FEE_PER_BYTE_QUANTUM_ATOMS = 1n;
export const FASTPAY_FEE_PER_NEW_OBJECT_ATOMS = 1_000n;
export const FASTPAY_FEE_PER_INPUT_ATOMS = 1n;
export const PFT_ATOMS_PER_PFT = 1_000_000n;

export function truthyEnv(value = "") {
  return ["1", "true", "yes", "on"].includes(String(value || "").trim().toLowerCase());
}

export function safeText(value = "", max = 2000) {
  return String(value ?? "").trim().slice(0, max);
}

export function isLowerHexOfLength(value = "", length = 0) {
  const clean = safeText(value, Math.max(length + 8, 128));
  return clean.length === length && isLowerHexString(clean);
}

export function isHexOfLength(value = "", length = 0) {
  const clean = safeText(value, Math.max(length + 8, 128));
  return clean.length === length && isHexString(clean);
}

export function isL1OnlyMode(env = process.env) {
  return truthyEnv(env?.TASKNODE_L1_ONLY);
}

export function isFastPayPayoutsEnabled(env = process.env) {
  if (env?.TASKNODE_FASTPAY_PAYOUTS_ENABLED !== undefined && safeText(env.TASKNODE_FASTPAY_PAYOUTS_ENABLED, 20) !== "") {
    return truthyEnv(env.TASKNODE_FASTPAY_PAYOUTS_ENABLED);
  }
  return isL1OnlyMode(env);
}

export function isProductionFastPayEnvironment(env = process.env) {
  if (truthyEnv(env?.TASKNODE_FASTPAY_REQUIRE_DURABLE_STORE)) return true;
  const mode = safeText(env?.TASKNODE_ENV || env?.NODE_ENV, 40).toLowerCase();
  return mode === "production" || mode === "prod";
}

export function assertDurableFastPayStore(store, env = process.env) {
  if (isProductionFastPayEnvironment(env) && store?.durable !== true) {
    throw new Error("fastpay_durable_store_required_in_production");
  }
}

// Off unless switched on: paying by another lane is safe only after a proved cancel.
export function isFastPayConsensusFallbackEnabled(env = process.env) {
  return truthyEnv(env?.TASKNODE_FASTPAY_CONSENSUS_FALLBACK_ENABLED);
}

export { isL1Address, isOptionDAddress };

// A known committee of any size pays fee-schedule-v1, which counts the whole quorum's serialized certificate: the
// six-validator r12 network refuses the older r11 floor. The floor remains only for callers that name no committee.
export function fastpayMinimumFeeAtoms({
  weightBytes = 512, inputsConsumed = 1, outputsCreated = 2,
  committeeSize = null, quorum = null, fullCertBytes = null,
} = {}) {
  const maxU64 = (1n << 64n) - 1n;
  const counts = [weightBytes, inputsConsumed, outputsCreated];
  for (const count of counts) {
    if ((typeof count !== "bigint" && !Number.isSafeInteger(count)) || count < 0 || count > maxU64) {
      throw new RangeError("FastPay fee counts must be unsigned 64-bit integers");
    }
  }
  const [w, inputs, outputs] = counts.map((count) => BigInt(count));
  const bounds = validateFastPayCommitteeBounds({ committeeSize, quorum });
  if (bounds.quorum) {
    return scheduleMinimum({
      weightBytes: w, inputs, outputs, quorumVotes: bounds.quorum, fullCertBytes,
    });
  }
  const byteQuanta = (w + FASTPAY_FEE_BYTE_QUANTUM - 1n) / FASTPAY_FEE_BYTE_QUANTUM;
  const byteFee = byteQuanta * FASTPAY_FEE_PER_BYTE_QUANTUM_ATOMS;
  const netNewObjects = outputs > inputs ? outputs - inputs : 0n;
  const newObjectFee = netNewObjects * FASTPAY_FEE_PER_NEW_OBJECT_ATOMS;
  const inputFee = inputs * FASTPAY_FEE_PER_INPUT_ATOMS;
  const total = FASTPAY_MIN_BASE_FEE_ATOMS + byteFee + newObjectFee + inputFee;
  if (total > maxU64) throw new RangeError("FastPay minimum fee exceeds u64");
  return total;
}

function u64le(value) {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value));
  return out;
}

function u64be(value) {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  return out;
}

function u32le(value) {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(Number(value));
  return out;
}

function u32be(value) {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(Number(value));
  return out;
}

function lenText(value = "") {
  const bytes = Buffer.from(String(value), "utf8");
  return Buffer.concat([u64le(bytes.length), bytes]);
}

function lenTextBe(value = "") {
  const bytes = Buffer.from(String(value), "utf8");
  return Buffer.concat([u64be(bytes.length), bytes]);
}

function parsePositiveEpoch(epoch) {
  if (typeof epoch === "bigint") {
    if (epoch < 1n || epoch > (1n << 64n) - 1n) throw new Error("fastpay_owner_key_epoch_invalid");
    return epoch;
  }
  const num = Number(epoch);
  if (!Number.isSafeInteger(num) || num < 1) throw new Error("fastpay_owner_key_epoch_invalid");
  return BigInt(num);
}

// Matches postfiat_types::root_accounts::everyday_context (u64 BE epoch).
export function everydayContext(epoch) {
  return Buffer.concat([
    Buffer.from(EVERYDAY_CONTEXT_PREFIX_V1, "utf8"),
    u64be(parsePositiveEpoch(epoch)),
  ]);
}

// Matches postfiat_types::root_accounts::everyday_lane_context.
export function everydayLaneContext(domain = OWNED_TRANSFER_CONTEXT_V3, epoch) {
  const domainBytes = Buffer.isBuffer(domain) || domain instanceof Uint8Array
    ? Buffer.from(domain)
    : Buffer.from(String(domain), "utf8");
  return Buffer.concat([everydayContext(epoch), domainBytes]);
}

export function fastpayTransferLockPreimageV1(order = {}) {
  const { domain = {}, recovery = {} } = order;
  const inputs = Array.isArray(order.inputs) ? order.inputs : [];
  const outputs = Array.isArray(order.outputs) ? order.outputs : [];
  const memos = Array.isArray(order.memos) ? order.memos : [];
  const parts = [
    Buffer.from("postfiat.fastpay.transfer-lock-preimage.v1\0", "utf8"),
    lenText(domain.schema),
    lenText(domain.chain_id),
    lenText(domain.genesis_hash),
    u32le(domain.protocol_version),
    lenText(domain.registry_id),
    u64le(recovery.committee_epoch),
    u64le(recovery.valid_from_height),
    u64le(recovery.expires_at_height),
    u64le(recovery.recovery_closes_at_height),
    u64le(inputs.length),
    ...inputs.flatMap((input) => [lenText(input.id), u64le(input.version)]),
    u64le(outputs.length),
    ...outputs.flatMap((output) => [lenText(output.owner_pubkey_hex), u64le(output.value), lenText(output.asset)]),
    u64le(order.fee),
    u64le(order.nonce),
    u64le(memos.length),
    ...memos.flatMap((memo) => [lenText(memo.memo_type), lenText(memo.memo_format), lenText(memo.memo_data)]),
  ];
  if (recovery.owner_key_epoch !== undefined && recovery.owner_key_epoch !== null) {
    parts.push(
      Buffer.from(FASTPAY_OWNER_EPOCH_TAG_V1, "utf8"),
      u64le(parsePositiveEpoch(recovery.owner_key_epoch))
    );
  }
  return Buffer.concat(parts);
}

export function fastpayTransferLockIdV1(order = {}) {
  return hashHexDomain(FASTPAY_LOCK_ID_DOMAIN_V1, fastpayTransferLockPreimageV1(order));
}

export function ownedTransferV3SigningBytes(order = {}) {
  const preimage = fastpayTransferLockPreimageV1(order);
  return Buffer.concat([
    Buffer.from("postfiat.owned-transfer.v3\0", "utf8"),
    u64le(preimage.length),
    preimage,
    lenText(order.recovery?.lock_id),
  ]);
}

export function fastpayTransferOrderDigestV3(order = {}) {
  return hashHexDomain(FASTPAY_TRANSFER_ORDER_DOMAIN, ownedTransferV3SigningBytes(order));
}

// Matches postfiat_execution::fastpay_transfer_certificate_digest_v3 byte-for-byte.
export function fastpayTransferCertificateDigestV3(certificate = {}) {
  if (!certificate || typeof certificate !== "object" || !certificate.order) {
    throw new Error("fastpay_certificate_order_required");
  }
  const ownerPubkeyHex = safeText(certificate.owner_pubkey_hex, 8192);
  const ownerSignatureHex = safeText(certificate.owner_signature_hex, 16384);
  const rawVotes = Array.isArray(certificate.votes) ? certificate.votes : [];
  const sortedVotes = rawVotes
    .map((vote) => ({
      validator_id: safeText(vote?.validator_id || vote?.validatorId, 256),
      signature_hex: safeText(vote?.signature_hex || vote?.signatureHex, 16384),
    }))
    .sort((left, right) => Buffer.compare(Buffer.from(left.validator_id, "utf8"), Buffer.from(right.validator_id, "utf8")));
  const seen = new Set();
  const voteParts = [];
  for (const vote of sortedVotes) {
    if (!vote.validator_id || seen.has(vote.validator_id)) {
      throw new Error("fastpay_certificate_duplicate_or_missing_validator");
    }
    seen.add(vote.validator_id);
    voteParts.push(lenText(vote.validator_id), lenText(vote.signature_hex));
  }
  const bytes = Buffer.concat([
    ownedTransferV3SigningBytes(certificate.order),
    lenText(ownerPubkeyHex),
    lenText(ownerSignatureHex),
    u64le(sortedVotes.length),
    ...voteParts,
  ]);
  return hashHexDomain(FASTPAY_CERTIFICATE_DIGEST_DOMAIN_V1, bytes);
}

// Matches postfiat_types::FastPayFenceStatusV2::signing_bytes byte-for-byte.
export function fastpayFenceStatusV2SigningBytes(status = {}) {
  if (!status || typeof status !== "object") throw new Error("fastpay_fence_status_invalid");
  if (status.schema !== FASTPAY_FENCE_STATUS_SCHEMA_V2) throw new Error("fastpay_fence_status_schema_invalid");
  const parts = [
    Buffer.from(FASTPAY_FENCE_STATUS_SIGNING_TAG_V2, "utf8"),
    lenTextBe(status.schema),
    lenTextBe(status.chain_id),
    lenTextBe(status.genesis_hash),
    u32be(status.protocol_version),
    u64be(status.committee_epoch),
    lenTextBe(status.registry_root),
    lenTextBe(status.lock_id),
  ];
  const decision = status.decision;
  if (decision === null || decision === undefined) {
    parts.push(Buffer.of(0));
  } else if (decision === "cancelled" || decision === "Cancelled") {
    parts.push(Buffer.of(2));
  } else if (typeof decision === "object" && (decision.confirmed || decision.Confirmed)) {
    const confirmed = decision.confirmed || decision.Confirmed;
    parts.push(
      Buffer.of(1),
      lenTextBe(confirmed.order_digest),
      lenTextBe(confirmed.certificate_digest)
    );
  } else {
    throw new Error("fastpay_fence_status_decision_invalid");
  }
  const op = status.operation;
  if (op === null || op === undefined) parts.push(Buffer.of(0));
  else if (op === "transfer") parts.push(Buffer.of(1));
  else if (op === "unwrap") parts.push(Buffer.of(2));
  else throw new Error("fastpay_fence_status_operation_invalid");

  if (status.fence_digest === null || status.fence_digest === undefined) {
    parts.push(Buffer.of(0));
  } else {
    parts.push(Buffer.of(1), lenTextBe(status.fence_digest));
  }
  if (status.anchored_at_or_before_height === null || status.anchored_at_or_before_height === undefined) {
    parts.push(Buffer.of(0));
  } else {
    parts.push(Buffer.of(1), u64be(status.anchored_at_or_before_height));
  }
  parts.push(u64be(status.observed_height), lenTextBe(status.validator_id));
  return Buffer.concat(parts);
}

export function normalizeChangeObjectEntry(obj = null, fallbackNonce = 0) {
  if (!obj || typeof obj !== "object") return null;
  const objectId = safeText(obj.objectId || obj.object_id || obj.id, 200);
  if (!objectId) return null;
  const rawVal = obj.valueAtoms ?? obj.value_atoms ?? obj.value ?? 0;
  let valueAtoms;
  try {
    valueAtoms = BigInt(rawVal);
  } catch {
    return null;
  }
  if (valueAtoms <= 0n) return null;
  const version = Number(obj.version ?? 0);
  if (!Number.isSafeInteger(version) || version < 0) return null;
  const nonce = Number(obj.nonce ?? fallbackNonce ?? 0);
  return {
    objectId,
    version,
    valueAtoms: valueAtoms.toString(),
    nonce: Number.isSafeInteger(nonce) && nonce >= 0 ? nonce : 0,
  };
}

export function extractPayoutChangeObjects(chainRes = null, persisted = {}) {
  if (!chainRes || typeof chainRes !== "object") return [];
  const fallbackNonce = Number(persisted?.nonce || 0);
  const senderPubkey = safeText(persisted?.senderPubkeyHex, 8192).toLowerCase();
  const senderAccount = safeText(persisted?.senderAccount, 120).toLowerCase();
  let expectedChangeAtoms = 0n;
  try {
    expectedChangeAtoms = BigInt(persisted?.changeAtoms || 0);
  } catch {
    expectedChangeAtoms = 0n;
  }
  const validateExplicitEntry = (raw) => {
    if (!raw || typeof raw !== "object") return null;
    if (expectedChangeAtoms <= 0n) return null;
    const asset = safeText(raw.asset || OWNED_NATIVE_ASSET, 40);
    if (asset !== OWNED_NATIVE_ASSET) return null;
    const objPubkey = safeText(raw.owner_pubkey_hex || raw.ownerPubkeyHex, 8192).toLowerCase();
    const objAddr = safeText(raw.owner_address || raw.ownerAddress, 120).toLowerCase();
    if (objPubkey && senderPubkey && objPubkey !== senderPubkey) return null;
    if (objAddr && senderAccount && objAddr !== senderAccount) return null;
    const normalized = normalizeChangeObjectEntry(raw, fallbackNonce);
    if (!normalized) return null;
    if (BigInt(normalized.valueAtoms) > expectedChangeAtoms) return null;
    return normalized;
  };
  const explicitSingle = chainRes.changeObject || chainRes.change_object || null;
  if (explicitSingle) {
    const normalized = validateExplicitEntry(explicitSingle);
    return normalized && BigInt(normalized.valueAtoms) === expectedChangeAtoms ? [normalized] : [];
  }
  if (Array.isArray(chainRes.changeObjects) && chainRes.changeObjects.length) {
    const validated = [];
    const seen = new Set();
    for (const raw of chainRes.changeObjects) {
      const entry = validateExplicitEntry(raw);
      if (!entry) return [];
      const key = `${entry.objectId}:${entry.version}`;
      if (seen.has(key)) return [];
      seen.add(key);
      validated.push(entry);
    }
    const total = validated.reduce((sum, entry) => sum + BigInt(entry.valueAtoms), 0n);
    return total === expectedChangeAtoms ? validated : [];
  }
  const createdObjects = Array.isArray(chainRes.created_objects)
    ? chainRes.created_objects
    : Array.isArray(chainRes.createdObjects)
      ? chainRes.createdObjects
      : [];
  if (!createdObjects.length || expectedChangeAtoms <= 0n) return [];

  const ownedByPayout = [];
  for (const raw of createdObjects) {
    if (!raw || typeof raw !== "object") continue;
    const asset = safeText(raw.asset || OWNED_NATIVE_ASSET, 40);
    if (asset !== OWNED_NATIVE_ASSET) continue;
    const objPubkey = safeText(raw.owner_pubkey_hex || raw.ownerPubkeyHex, 8192).toLowerCase();
    const objAddr = safeText(raw.owner_address || raw.ownerAddress, 120).toLowerCase();
    const ownerMatches = objPubkey
      ? Boolean(senderPubkey && objPubkey === senderPubkey)
      : objAddr
        ? Boolean(senderAccount && objAddr === senderAccount)
        : false;
    if (!ownerMatches) continue;
    const normalized = normalizeChangeObjectEntry(raw, fallbackNonce);
    if (normalized) ownedByPayout.push(normalized);
  }
  if (!ownedByPayout.length) return [];
  const exactMatch = ownedByPayout.find((obj) => BigInt(obj.valueAtoms) === expectedChangeAtoms);
  return exactMatch ? [exactMatch] : [];
}

export class InMemoryFastPayPayoutStore {
  constructor(initialObjects = []) {
    this.durable = false;
    this.payouts = new Map();
    this.pool = new Map();
    this.spent = new Set(); // `${objectId}:${version}` of every object this pool has paid from
    for (const obj of initialObjects) {
      this.pool.set(obj.objectId, {
        objectId: obj.objectId,
        valueAtoms: BigInt(obj.valueAtoms),
        version: Number(obj.version || 0),
        nonce: Number(obj.nonce || 0),
        leasedBy: null,
      });
    }
  }

  seedObjects(objects = []) {
    let inserted = 0;
    for (const obj of objects) {
      if (this.pool.has(obj.objectId) || this.spent.has(`${obj.objectId}:${Number(obj.version || 0)}`)) continue;
      this.pool.set(obj.objectId, {
        objectId: obj.objectId,
        valueAtoms: BigInt(obj.valueAtoms),
        version: Number(obj.version || 0),
        nonce: Number(obj.nonce || 0),
        leasedBy: null,
      });
      inserted += 1;
    }
    return { inserted };
  }

  getPayout(payoutId) {
    const rec = this.payouts.get(payoutId);
    return rec ? { ...rec } : null;
  }

  getPayoutByOrderHash(orderHash) {
    const hash = safeText(orderHash, 128).toLowerCase();
    if (!hash) return null;
    for (const rec of this.payouts.values()) {
      if (safeText(rec?.orderHash, 128).toLowerCase() === hash) return { ...rec };
    }
    return null;
  }

  savePayout(payoutId, record) {
    this.payouts.set(payoutId, { ...record, updatedAt: new Date().toISOString() });
    return this.getPayout(payoutId);
  }

  leaseObject({ payoutId, minAtoms }) {
    const needed = BigInt(minAtoms);
    for (const obj of this.pool.values()) {
      if (obj.leasedBy === payoutId) return { ...obj };
    }
    for (const obj of this.pool.values()) {
      if (!obj.leasedBy && obj.valueAtoms >= needed) {
        obj.leasedBy = payoutId;
        return { ...obj };
      }
    }
    return null;
  }

  completeObjectLease({ objectId, payoutId, changeObject = null, changeObjects = null }) {
    const existing = this.pool.get(objectId);
    if (existing && existing.leasedBy === payoutId) {
      this.spent.add(`${objectId}:${existing.version}`);
      this.pool.delete(objectId);
    }
    const toInsert = Array.isArray(changeObjects) && changeObjects.length
      ? changeObjects
      : changeObject
        ? [changeObject]
        : [];
    for (const nextObj of toInsert) {
      if (nextObj && nextObj.objectId && BigInt(nextObj.valueAtoms || 0n) > 0n) {
        this.pool.set(nextObj.objectId, {
          objectId: nextObj.objectId,
          valueAtoms: BigInt(nextObj.valueAtoms),
          version: Number(nextObj.version || 0),
          nonce: Number(nextObj.nonce || 0),
          leasedBy: null,
        });
      }
    }
  }

  releaseObjectLease({ objectId, payoutId, replaceObject = null }) {
    const existing = this.pool.get(objectId);
    if (existing && existing.leasedBy === payoutId) {
      if (replaceObject) {
        this.spent.add(`${objectId}:${existing.version}`);
        this.pool.delete(objectId);
        this.pool.set(replaceObject.objectId, {
          objectId: replaceObject.objectId,
          valueAtoms: BigInt(replaceObject.valueAtoms),
          version: Number(replaceObject.version || 0),
          nonce: Number(replaceObject.nonce || 0),
          leasedBy: null,
        });
      } else {
        existing.leasedBy = null;
      }
    }
  }
}

export function isCertificateIdHex(value = "") {
  const clean = safeText(value, 128).toLowerCase();
  return isLowerHexOfLength(clean, 64) || isLowerHexOfLength(clean, 96);
}

export function computeFastPayOrderHash(orderOrBytes) {
  if (Buffer.isBuffer(orderOrBytes) || orderOrBytes instanceof Uint8Array) {
    return hashHexDomain(FASTPAY_TRANSFER_ORDER_DOMAIN, orderOrBytes);
  }
  return fastpayTransferOrderDigestV3(orderOrBytes);
}

export function resolveFastPaySigner(
  payoutSigner,
  { payoutAccount = "", keyEpoch = null, signatureAlgorithm = 0 } = {}
) {
  if (!payoutSigner?.publicKey || !payoutSigner?.secretKey) {
    throw new Error("fastpay_payout_signer_required");
  }
  const publicKey = Buffer.from(payoutSigner.publicKey);
  const secretKey = Buffer.from(payoutSigner.secretKey);
  const explicitAlg = Number(signatureAlgorithm || payoutSigner.algorithm || 0);
  const algorithm = explicitAlg
    || (publicKey.length === ML_DSA_87_PUBLIC_KEY_BYTES
      ? SIGNATURE_ALGORITHM.ML_DSA_87
      : publicKey.length === ML_DSA_65_PUBLIC_KEY_BYTES
        ? SIGNATURE_ALGORITHM.ML_DSA_65
        : 0);

  if (algorithm === SIGNATURE_ALGORITHM.ML_DSA_87) {
    if (publicKey.length !== ML_DSA_87_PUBLIC_KEY_BYTES) {
      throw new Error("fastpay_invalid_ml_dsa_87_pubkey_length");
    }
    const senderAccount = safeText(
      payoutAccount || payoutSigner.account || payoutSigner.rootAddress || payoutSigner.root_address,
      120
    );
    if (!isOptionDAddress(senderAccount)) {
      throw new Error("fastpay_option_d_payout_account_required");
    }
    const resolvedEpoch = Number(keyEpoch ?? payoutSigner.keyEpoch ?? payoutSigner.key_epoch ?? 1);
    if (!Number.isInteger(resolvedEpoch) || resolvedEpoch < 1) {
      throw new Error("fastpay_option_d_key_epoch_invalid");
    }
    return {
      algorithm: SIGNATURE_ALGORITHM.ML_DSA_87,
      algorithmName: "ML-DSA-87",
      isOptionD: true,
      senderAccount,
      senderPubkeyHex: publicKey.toString("hex"),
      keyEpoch: resolvedEpoch,
      publicKey,
      secretKey,
    };
  }

  if (algorithm === SIGNATURE_ALGORITHM.ML_DSA_65) {
    if (publicKey.length !== ML_DSA_65_PUBLIC_KEY_BYTES) {
      throw new Error("fastpay_invalid_ml_dsa_65_pubkey_length");
    }
    const senderAccount = safeText(payoutAccount || payoutSigner.account, 120) || addressFromPublicKey(publicKey);
    const resolvedEpoch = Number(keyEpoch ?? payoutSigner.keyEpoch ?? payoutSigner.key_epoch ?? 0);
    return {
      algorithm: SIGNATURE_ALGORITHM.ML_DSA_65,
      algorithmName: "ML-DSA-65",
      isOptionD: false,
      senderAccount,
      senderPubkeyHex: publicKey.toString("hex"),
      keyEpoch: Number.isInteger(resolvedEpoch) && resolvedEpoch >= 0 ? resolvedEpoch : 0,
      publicKey,
      secretKey,
    };
  }

  throw new Error("fastpay_unsupported_signature_algorithm");
}

export function validateFastPayCommitteeBounds({ committeeSize = null, quorum = null } = {}) {
  if (committeeSize === null || committeeSize === undefined) {
    if (quorum !== null && quorum !== undefined) {
      const q = Number(quorum);
      if (!Number.isInteger(q) || q < 1 || q > FASTPAY_OPTION_D_MAX_COMMITTEE_SIZE) {
        throw new Error(`fastpay_committee_quorum_invalid:${q}`);
      }
      return { ok: true, committeeSize: null, quorum: q };
    }
    return { ok: true, committeeSize: null, quorum: null };
  }
  const n = Number(committeeSize);
  if (!Number.isInteger(n) || n < 1 || n > FASTPAY_OPTION_D_MAX_COMMITTEE_SIZE) {
    throw new Error(`fastpay_committee_exceeds_option_d_cap:${n}`);
  }
  const minQuorum = fastpayQuorumThreshold(n);
  if (quorum !== null && quorum !== undefined) {
    const q = Number(quorum);
    if (!Number.isInteger(q) || q < minQuorum || q > n) {
      throw new Error(`fastpay_committee_quorum_invalid:${q}:${n}`);
    }
    return { ok: true, committeeSize: n, quorum: q };
  }
  return { ok: true, committeeSize: n, quorum: minQuorum };
}

// Compact reveals and signed orders use this limit. Never pass certificate JSON here.
export function validateFastPayFilingBytes(bytes) {
  const size = Buffer.byteLength(bytes);
  if (size > FASTPAY_OPTION_D_MAX_FILING_BYTES) {
    throw new Error(`fastpay_order_exceeds_131072_byte_cap:${size}`);
  }
  return size;
}

export function validateFastPayOrderBounds(
  order = {},
  { signedOrderBytes = null, committeeSize = null, quorum = null } = {}
) {
  const inputs = Array.isArray(order?.inputs) ? order.inputs : [];
  const outputs = Array.isArray(order?.outputs) ? order.outputs : [];
  const memos = Array.isArray(order?.memos) ? order.memos : [];
  if (inputs.length < 1) throw new Error("fastpay_order_inputs_required");
  if (inputs.length > FASTPAY_OPTION_D_MAX_INPUTS) {
    throw new Error(`fastpay_order_inputs_exceed_cap:${inputs.length}`);
  }
  if (outputs.length < 1 || outputs.length > FASTPAY_OPTION_D_MAX_OUTPUTS) {
    throw new Error(`fastpay_order_outputs_out_of_bounds:${outputs.length}`);
  }
  if (memos.length > FASTPAY_OPTION_D_MAX_MEMOS) {
    throw new Error(`fastpay_order_memos_exceed_cap:${memos.length}`);
  }
  for (const memo of memos) {
    const dataHex = safeText(memo?.memo_data, 4096);
    const byteLen = isHexString(dataHex) && dataHex.length % 2 === 0
      ? dataHex.length / 2
      : Buffer.byteLength(dataHex, "utf8");
    if (byteLen > FASTPAY_OPTION_D_MAX_MEMO_DATA_BYTES) {
      throw new Error(`fastpay_order_memo_data_exceeds_256_bytes:${byteLen}`);
    }
  }
  const serializedBytes = validateFastPayFilingBytes(signedOrderBytes ?? JSON.stringify(order));
  const signingBytes = ownedTransferV3SigningBytes(order);
  const minimumFeeAtoms = fastpayMinimumFeeAtoms({
    committeeSize, quorum,
    weightBytes: signingBytes.length,
    inputsConsumed: inputs.length,
    outputsCreated: outputs.length,
  });
  if (BigInt(order?.fee ?? 0) < minimumFeeAtoms) {
    throw new Error(`fastpay_order_below_minimum_fee:${order?.fee ?? 0}:${minimumFeeAtoms}`);
  }
  return {
    ok: true,
    inputs: inputs.length,
    outputs: outputs.length,
    memos: memos.length,
    serializedBytes,
    signingBytesLength: signingBytes.length,
    minimumFeeAtoms,
  };
}

// SignedOwnedTransferOrderV3: signs with Option D ML-DSA-87 using everyday_lane_context(OWNED_TRANSFER_CONTEXT_V3, owner_key_epoch)
// or legacy ML-DSA-65 under bare OWNED_TRANSFER_CONTEXT_V3.
export function signOwnedTransferOrderV3(
  order,
  signer,
  { payoutAccount = "", keyEpoch = null, signatureAlgorithm = 0 } = {}
) {
  if (!signer?.publicKey || !signer?.secretKey) throw new Error("fastpay_owner_signer_required");
  const resolved = resolveFastPaySigner(signer, { payoutAccount, keyEpoch, signatureAlgorithm });
  if (resolved.isOptionD) {
    const orderEpoch = order?.recovery?.owner_key_epoch;
    if (orderEpoch === undefined || orderEpoch === null) {
      throw new Error("fastpay_option_d_owner_key_epoch_required");
    }
    const parsedEpoch = Number(parsePositiveEpoch(orderEpoch));
    if (parsedEpoch !== resolved.keyEpoch) {
      throw new Error(`fastpay_option_d_owner_key_epoch_mismatch:${parsedEpoch}:${resolved.keyEpoch}`);
    }
    const context = everydayLaneContext(OWNED_TRANSFER_CONTEXT_V3, resolved.keyEpoch);
    const signature = ml_dsa87.sign(ownedTransferV3SigningBytes(order), Uint8Array.from(resolved.secretKey), {
      context,
    });
    return {
      order,
      owner_account: resolved.senderAccount,
      owner_pubkey_hex: resolved.senderPubkeyHex,
      owner_signature_hex: Buffer.from(signature).toString("hex"),
      signature_algorithm: resolved.algorithmName,
      key_epoch: resolved.keyEpoch,
    };
  }
  if (order?.recovery?.owner_key_epoch !== undefined && order?.recovery?.owner_key_epoch !== null) {
    throw new Error("fastpay_legacy_owner_key_epoch_forbidden");
  }
  const signature = ml_dsa65.sign(ownedTransferV3SigningBytes(order), Uint8Array.from(resolved.secretKey), {
    context: Buffer.from(OWNED_TRANSFER_CONTEXT_V3, "utf8"),
  });
  return {
    order,
    owner_pubkey_hex: resolved.senderPubkeyHex,
    owner_signature_hex: Buffer.from(signature).toString("hex"),
  };
}

export function verifyOwnedTransferV3Signature(signed = {}) {
  const pubkey = safeText(signed?.owner_pubkey_hex, 8192);
  const signature = safeText(signed?.owner_signature_hex, 16384);
  if (!isLowerHexString(pubkey) || !isLowerHexString(signature) || !signed?.order) return false;
  if (pubkey.length % 2 !== 0 || signature.length % 2 !== 0) return false;
  const pubkeyBytes = Buffer.from(pubkey, "hex");
  const signatureBytes = Buffer.from(signature, "hex");
  try {
    if (pubkeyBytes.length === ML_DSA_87_PUBLIC_KEY_BYTES && signatureBytes.length === ML_DSA_87_SIGNATURE_BYTES) {
      if (signed.owner_account !== undefined && !isOptionDAddress(signed.owner_account)) return false;
      const orderEpoch = signed.order?.recovery?.owner_key_epoch;
      if (orderEpoch === undefined || orderEpoch === null) return false;
      const parsedOrderEpoch = Number(parsePositiveEpoch(orderEpoch));
      if (signed.key_epoch !== undefined && Number(signed.key_epoch) !== parsedOrderEpoch) {
        return false;
      }
      return ml_dsa87.verify(signatureBytes, ownedTransferV3SigningBytes(signed.order), pubkeyBytes, {
        context: everydayLaneContext(OWNED_TRANSFER_CONTEXT_V3, parsedOrderEpoch),
      });
    }
    if (pubkeyBytes.length === ML_DSA_65_PUBLIC_KEY_BYTES && signatureBytes.length === ML_DSA_65_SIGNATURE_BYTES) {
      if (signed.order?.recovery?.owner_key_epoch !== undefined && signed.order?.recovery?.owner_key_epoch !== null) {
        return false;
      }
      return ml_dsa65.verify(signatureBytes, ownedTransferV3SigningBytes(signed.order), pubkeyBytes, {
        context: Buffer.from(OWNED_TRANSFER_CONTEXT_V3, "utf8"),
      });
    }
    return false;
  } catch {
    return false;
  }
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function signFastPayRewardTransition({
  payload = {},
  role = "pf_reward_authority",
  transition = "rewarded",
  signer = null,
  payoutAccount = "",
  keyEpoch = null,
  signedAt = new Date().toISOString(),
} = {}) {
  const digest = `sha256:${createHash("sha256").update(stableJson(payload), "utf8").digest("hex")}`;
  const taskId = safeText(payload.task_id || payload.taskId, 180);
  const message = [
    "Post Fiat Task Node task transition",
    "Purpose: task_transition",
    `Role: ${safeText(role, 80)}`,
    `Task-ID: ${taskId}`,
    `Transition: ${safeText(transition || payload.transition || payload.status_after || payload.schema, 120)}`,
    `Payload-Digest: ${digest}`,
  ].join("\n");
  if (signer?.publicKey && signer?.secretKey) {
    const resolved = resolveFastPaySigner(signer, { payoutAccount, keyEpoch });
    const scheme = resolved.isOptionD ? ml_dsa87 : ml_dsa65;
    const sigBytes = scheme.sign(Buffer.from(message, "utf8"), Uint8Array.from(resolved.secretKey));
    return {
      schema: "pf.task.transition_signature.v1",
      role: safeText(role, 80),
      task_id: taskId,
      transition: safeText(transition, 120),
      signer_wallet: resolved.senderAccount,
      public_key: resolved.senderPubkeyHex,
      payload_digest: digest,
      message,
      signature: Buffer.from(sigBytes).toString("hex"),
      signed_at: signedAt,
      algorithm: resolved.isOptionD ? "ml-dsa-87" : "ml-dsa-65",
      ...(resolved.isOptionD ? { key_epoch: resolved.keyEpoch } : {}),
    };
  }
  const fallbackWallet = safeText(payoutAccount, 120);
  return {
    schema: "pf.task.transition_signature.v1",
    role: safeText(role, 80),
    task_id: taskId,
    transition: safeText(transition, 120),
    signer_wallet: fallbackWallet,
    public_key: safeText(signer?.publicKeyHex, 8192),
    payload_digest: digest,
    message,
    signature: "",
    signed_at: signedAt,
    algorithm: "fastpay-order-anchor",
    ...(keyEpoch ? { key_epoch: Number(keyEpoch) } : {}),
  };
}
