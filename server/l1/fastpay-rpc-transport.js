import { fastpayQuorumThreshold, MAX_CERT_JSON_BYTES } from "../../shared/fastpay-protocol.js";
import { ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import {
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BYTES,
  isHexString,
} from "./message-protocol.js";
import {
  createFastPayL1RpcClient,
  fetchFastPayCommitteeFromRpc,
} from "./fastpay-rpc-client.js";
import {
  FASTPAY_FENCE_STATUS_CONTEXT_V2,
  FASTPAY_OPTION_D_MAX_COMMITTEE_SIZE,
  OWNED_TRANSFER_CONTEXT_V3,
  fastpayFenceStatusV2SigningBytes,
  fastpayTransferCertificateDigestV3,
  fastpayTransferLockIdV1,
  fastpayTransferOrderDigestV3,
  isCertificateIdHex,
  isLowerHexOfLength,
  ownedTransferV3SigningBytes,
  safeText,
  validateFastPayCommitteeBounds,
  verifyOwnedTransferV3Signature,
} from "./fastpay-order.js";

export { createFastPayL1RpcClient, fetchFastPayCommitteeFromRpc };

const committeeByFetchedCertificate = new WeakMap();

export function normalizeCertificateDigest(value = "") {
  const clean = safeText(value, 128).toLowerCase();
  return isLowerHexOfLength(clean, 96) ? clean : "";
}

export function normalizeCertificateId(value = "") {
  const clean = safeText(value, 128).toLowerCase();
  return isCertificateIdHex(clean) ? clean : "";
}

export function normalizeChainHash(value = "") {
  const clean = safeText(value, 128).toLowerCase();
  return isLowerHexOfLength(clean, 96) ? clean : "";
}

export function parseSafeNonNegativeInt(value) {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  return Number.isSafeInteger(num) && num >= 0 ? num : NaN;
}

export function verifyServerValidatorVoteSignature(
  sigHex = "",
  validatorPublicKeyHex = "",
  signingBytes = null,
  { requireMlDsa87 = false } = {}
) {
  const cleanSig = safeText(sigHex, 16384).toLowerCase();
  if (cleanSig.length < 64 || cleanSig.length % 2 !== 0 || !isHexString(cleanSig)) return false;
  const cleanPk = safeText(validatorPublicKeyHex, 8192).toLowerCase();
  // Fail closed: never accept missing, malformed, or unknown-length validator keys or missing signing bytes.
  if (!cleanPk || cleanPk.length % 2 !== 0 || !isHexString(cleanPk)) return false;
  if (!(Buffer.isBuffer(signingBytes) || signingBytes instanceof Uint8Array) || signingBytes.length === 0) return false;
  const pkBytes = Buffer.from(cleanPk, "hex");
  const sigBytes = Buffer.from(cleanSig, "hex");
  const context = Buffer.from(OWNED_TRANSFER_CONTEXT_V3, "utf8");
  if (pkBytes.length === ML_DSA_87_PUBLIC_KEY_BYTES) {
    if (sigBytes.length !== ML_DSA_87_SIGNATURE_BYTES) return false;
    try {
      return ml_dsa87.verify(sigBytes, signingBytes, pkBytes, { context });
    } catch {
      return false;
    }
  }
  if (!requireMlDsa87 && pkBytes.length === ML_DSA_65_PUBLIC_KEY_BYTES) {
    if (sigBytes.length !== ML_DSA_65_SIGNATURE_BYTES) return false;
    try {
      return ml_dsa65.verify(sigBytes, signingBytes, pkBytes, { context });
    } catch {
      return false;
    }
  }
  return false;
}

export function verifySignedFenceStatusV2(statusObj, validatorPublicKeyHex = "", { requireMlDsa87 = false } = {}) {
  if (!statusObj || typeof statusObj !== "object") return false;
  if (statusObj.schema !== "postfiat-fastpay-fence-status-v2") return false;
  const sigHex = safeText(statusObj.signature_hex, 16384).toLowerCase();
  const pkHex = safeText(validatorPublicKeyHex, 8192).toLowerCase();
  if (!sigHex || !pkHex || sigHex.length % 2 !== 0 || pkHex.length % 2 !== 0) return false;
  if (!isHexString(sigHex) || !isHexString(pkHex)) return false;
  let signingBytes;
  try {
    signingBytes = fastpayFenceStatusV2SigningBytes(statusObj);
  } catch {
    return false;
  }
  const pkBytes = Buffer.from(pkHex, "hex");
  const sigBytes = Buffer.from(sigHex, "hex");
  const context = Buffer.from(FASTPAY_FENCE_STATUS_CONTEXT_V2, "utf8");
  try {
    if (pkBytes.length === ML_DSA_87_PUBLIC_KEY_BYTES && sigBytes.length === ML_DSA_87_SIGNATURE_BYTES) {
      return ml_dsa87.verify(sigBytes, signingBytes, pkBytes, { context });
    }
    if (!requireMlDsa87 && pkBytes.length === ML_DSA_65_PUBLIC_KEY_BYTES && sigBytes.length === ML_DSA_65_SIGNATURE_BYTES) {
      return ml_dsa65.verify(sigBytes, signingBytes, pkBytes, { context });
    }
    return false;
  } catch {
    return false;
  }
}

function mergeServerPolicies(capPolicy, commPolicy) {
  const a = capPolicy && typeof capPolicy === "object" ? capPolicy : null;
  const b = commPolicy && typeof commPolicy === "object" ? commPolicy : null;
  if (!a && !b) return null;
  const merged = {};
  for (const field of ["activation_height", "max_validity_blocks", "max_recovery_blocks"]) {
    const va = parseSafeNonNegativeInt(a?.[field]);
    const vb = parseSafeNonNegativeInt(b?.[field]);
    if (Number.isNaN(va) || Number.isNaN(vb)) {
      throw new Error("fastpay_recovery_policy_invalid");
    }
    if (va !== null && vb !== null && va !== vb) {
      throw new Error(`fastpay_recovery_policy_conflict:${field}`);
    }
    if (va !== null || vb !== null) merged[field] = va ?? vb;
  }
  return merged;
}

function assertServerDomainFieldsMatch(candidate, expectedDomain) {
  if (!candidate || typeof candidate !== "object" || !expectedDomain) return;
  if (expectedDomain.chain_id && candidate.chain_id !== undefined && candidate.chain_id !== null && candidate.chain_id !== expectedDomain.chain_id) {
    throw new Error("fastpay_committee_chain_id_mismatch");
  }
  if (
    expectedDomain.genesis_hash
    && candidate.genesis_hash !== undefined
    && candidate.genesis_hash !== null
    && safeText(candidate.genesis_hash, 128).toLowerCase() !== safeText(expectedDomain.genesis_hash, 128).toLowerCase()
  ) {
    throw new Error("fastpay_committee_genesis_hash_mismatch");
  }
  if (
    expectedDomain.protocol_version
    && candidate.protocol_version !== undefined
    && candidate.protocol_version !== null
    && Number(candidate.protocol_version) !== Number(expectedDomain.protocol_version)
  ) {
    throw new Error("fastpay_committee_protocol_version_mismatch");
  }
}

function unwrapCommitteeInfo(committee, capabilities = null) {
  if (committee?.active === false || committee?.committee?.active === false) {
    throw new Error("fastpay_recovery_committee_inactive");
  }
  const innerCommittee = committee?.committee && typeof committee.committee === "object"
    ? committee.committee
    : committee;
  const rawValidators = Array.isArray(innerCommittee?.validators)
    ? innerCommittee.validators
    : Array.isArray(innerCommittee?.members)
      ? innerCommittee.members
      : Array.isArray(committee?.validators)
        ? committee.validators
        : Array.isArray(committee?.members)
          ? committee.members
          : [];
  const validators = [];
  const seenValidatorIds = new Set();
  const seenPublicKeys = new Set();
  for (const entry of rawValidators) {
    const validatorId = safeText(entry?.validator_id || entry?.node_id || entry?.id, 160);
    if (!validatorId) throw new Error("fastpay_committee_validator_id_invalid");
    if (seenValidatorIds.has(validatorId)) {
      throw new Error(`fastpay_committee_duplicate_validator:${validatorId}`);
    }
    seenValidatorIds.add(validatorId);
    const publicKeyHex = safeText(entry?.public_key_hex || entry?.pubkey_hex, 8192).toLowerCase();
    if (publicKeyHex) {
      if (seenPublicKeys.has(publicKeyHex)) {
        throw new Error(`fastpay_committee_duplicate_public_key:${validatorId}`);
      }
      seenPublicKeys.add(publicKeyHex);
    }
    validators.push({ validatorId, publicKeyHex });
  }
  const policy = mergeServerPolicies(capabilities?.policy, committee?.policy);
  return { innerCommittee, validators, policy };
}

export function resolveValidatedCommitteeMetadata(committee, capabilities = null, expectedDomain = null) {
  if (!committee && !capabilities) {
    throw new Error("fastpay_recovery_metadata_unavailable");
  }
  const { innerCommittee, validators, policy } = unwrapCommitteeInfo(committee, capabilities);

  const capDomain = capabilities?.domain && typeof capabilities.domain === "object" ? capabilities.domain : null;
  const referenceDomain = expectedDomain || capDomain;
  assertServerDomainFieldsMatch(committee, referenceDomain);
  assertServerDomainFieldsMatch(innerCommittee, referenceDomain);
  assertServerDomainFieldsMatch(capDomain, expectedDomain);

  const registryRoot = safeText(innerCommittee?.registry_root, 128).toLowerCase();
  const capRegistryId = safeText(capDomain?.registry_id, 128).toLowerCase();
  const expectedRegistryId = safeText(expectedDomain?.registry_id, 128).toLowerCase();
  if (registryRoot && capRegistryId && registryRoot !== capRegistryId) {
    throw new Error("fastpay_committee_registry_mismatch");
  }
  if (expectedRegistryId && registryRoot && registryRoot !== expectedRegistryId) {
    throw new Error("fastpay_committee_registry_mismatch");
  }
  if (expectedRegistryId && capRegistryId && capRegistryId !== expectedRegistryId) {
    throw new Error("fastpay_capability_registry_mismatch");
  }

  const epochFromCommittee = parseSafeNonNegativeInt(innerCommittee?.committee_epoch ?? committee?.committee_epoch ?? committee?.epoch);
  const epochFromCaps = parseSafeNonNegativeInt(capabilities?.committee_epoch);
  if (Number.isNaN(epochFromCommittee) || Number.isNaN(epochFromCaps)) {
    throw new Error("fastpay_committee_epoch_invalid");
  }
  if (epochFromCommittee !== null && epochFromCaps !== null && epochFromCommittee !== epochFromCaps) {
    throw new Error(`fastpay_committee_epoch_mismatch:${epochFromCommittee}:${epochFromCaps}`);
  }

  const capValidatorCount = parseSafeNonNegativeInt(capabilities?.validator_count);
  if (Number.isNaN(capValidatorCount)) {
    throw new Error("fastpay_capability_validator_count_invalid");
  }
  if (validators.length > 0 && capValidatorCount !== null && capValidatorCount !== validators.length) {
    throw new Error(`fastpay_committee_size_mismatch:${validators.length}:${capValidatorCount}`);
  }
  const declaredSize = parseSafeNonNegativeInt(innerCommittee?.committee_size ?? committee?.committee_size);
  if (Number.isNaN(declaredSize)) {
    throw new Error("fastpay_committee_size_invalid");
  }
  if (declaredSize !== null && validators.length > 0 && declaredSize !== validators.length) {
    throw new Error(`fastpay_committee_size_mismatch:${validators.length}:${declaredSize}`);
  }
  if (declaredSize !== null && capValidatorCount !== null && declaredSize !== capValidatorCount) {
    throw new Error(`fastpay_committee_size_mismatch:${declaredSize}:${capValidatorCount}`);
  }
  const committeeSize = validators.length || (capValidatorCount ?? declaredSize);
  if (committeeSize === null) throw new Error("fastpay_committee_size_required");

  const quorumFromCommittee = parseSafeNonNegativeInt(
    innerCommittee?.quorum ?? innerCommittee?.quorum_threshold ?? committee?.quorum ?? committee?.quorum_threshold
  );
  const quorumFromCaps = parseSafeNonNegativeInt(capabilities?.quorum);
  if (Number.isNaN(quorumFromCommittee) || Number.isNaN(quorumFromCaps)) {
    throw new Error("fastpay_committee_quorum_invalid");
  }
  if (quorumFromCommittee !== null && quorumFromCaps !== null && quorumFromCommittee !== quorumFromCaps) {
    throw new Error(`fastpay_committee_quorum_mismatch:${quorumFromCommittee}:${quorumFromCaps}`);
  }
  const { quorum } = validateFastPayCommitteeBounds({ committeeSize, quorum: quorumFromCommittee ?? quorumFromCaps });

  return {
    innerCommittee,
    validators,
    policy,
    committeeEpoch: epochFromCaps ?? epochFromCommittee,
    committeeSize,
    quorum,
    registryRoot: registryRoot || capRegistryId,
  };
}

function extractConfirmedDecision(fenceObj = null) {
  if (!fenceObj || typeof fenceObj !== "object") return null;
  const decision = fenceObj.decision;
  if (decision && typeof decision === "object") {
    const node = decision.confirmed || decision.Confirmed || null;
    if (node && typeof node === "object") return node;
  }
  if (fenceObj.confirmed && typeof fenceObj.confirmed === "object") return fenceObj.confirmed;
  return null;
}

function extractFenceCancellation(fenceRes, expectedLockId = "") {
  if (!fenceRes || typeof fenceRes !== "object") return null;
  const rawState = safeText(fenceRes.status || fenceRes.state || fenceRes.decision_kind, 60).toLowerCase();
  const decisionStr = typeof fenceRes.decision === "string" ? fenceRes.decision.trim().toLowerCase() : "";
  const cancelledNode = fenceRes.cancellation || fenceRes.decision?.Cancelled || fenceRes.decision?.cancelled || null;
  const isCancelled = rawState === "cancelled"
    || rawState === "cancelled_fence"
    || decisionStr === "cancelled"
    || Boolean(cancelledNode);
  if (!isCancelled) return null;
  // NEVER synthesize lockId from caller request; require explicit lock_id matching expectedLockId.
  const lockId = normalizeChainHash(
    cancelledNode?.lock_id || cancelledNode?.lockId || fenceRes.lock_id || fenceRes.lockId || ""
  );
  if (!lockId || (expectedLockId && lockId !== expectedLockId)) return null;
  const recovered = cancelledNode?.recovered_object || cancelledNode?.recoveredObject || fenceRes.recovered_object || null;
  const kind = safeText(cancelledNode?.kind || fenceRes.cancellation_kind, 60) || "cancelled_fence";
  return {
    kind: kind === "recovery_certificate" ? "recovery_certificate" : "cancelled_fence",
    lockId,
    recoveredObject: recovered,
  };
}

function unwrapCertificateResponse(certRes) {
  if (!certRes || typeof certRes !== "object" || certRes.found === false) return null;
  const cert = certRes.certificate && typeof certRes.certificate === "object"
    ? certRes.certificate
    : certRes.order && typeof certRes.order === "object"
      ? certRes
      : null;
  if (!cert) return null;
  let computedOrderHash = "";
  let computedCertDigest = "";
  if (cert.order && typeof cert.order === "object") {
    try {
      computedOrderHash = fastpayTransferOrderDigestV3(cert.order);
    } catch {
      computedOrderHash = "";
    }
    if (Array.isArray(cert.votes) && cert.votes.length > 0) {
      try {
        computedCertDigest = fastpayTransferCertificateDigestV3(cert);
      } catch {
        computedCertDigest = "";
      }
    }
  }
  const explicitOrderHashRaw = safeText(
    certRes.order_hash || certRes.order_digest || certRes.orderHash,
    128
  ).toLowerCase();
  if (explicitOrderHashRaw && !normalizeChainHash(explicitOrderHashRaw)) {
    return null;
  }
  const explicitOrderHash = normalizeChainHash(explicitOrderHashRaw);
  if (explicitOrderHash && computedOrderHash && explicitOrderHash !== computedOrderHash) {
    return null;
  }
  const explicitCertDigestRaw = safeText(
    certRes.certificate_digest || certRes.certificateDigest,
    128
  ).toLowerCase();
  if (explicitCertDigestRaw && !normalizeCertificateDigest(explicitCertDigestRaw)) {
    return null;
  }
  const explicitCertDigest = normalizeCertificateDigest(explicitCertDigestRaw);
  if (explicitCertDigest && computedCertDigest && explicitCertDigest !== computedCertDigest) {
    return null;
  }
  const rawCertificateId = safeText(certRes.certificate_id || certRes.certificateId, 128).toLowerCase();
  if (rawCertificateId && !isCertificateIdHex(rawCertificateId)) {
    return null;
  }
  if (isLowerHexOfLength(rawCertificateId, 96) && computedCertDigest && rawCertificateId !== computedCertDigest) {
    return null;
  }
  return {
    cert,
    orderHash: computedOrderHash || explicitOrderHash,
    certificateDigest: computedCertDigest || explicitCertDigest,
    certificateId: normalizeCertificateId(rawCertificateId),
    blockHeight: Number(certRes.block_height || certRes.blockHeight || certRes.anchored_height || 0),
    changeObject: certRes.change_object || certRes.changeObject || null,
    createdObjects: Array.isArray(certRes.created_objects) ? certRes.created_objects : null,
  };
}

function extractCommitteeForVerification(committee = null, fallbackSize = null, fallbackQuorum = null, expectedDomain = null, expectedEpoch = null) {
  if (!committee) return null;
  const validateDistinctKeys = (validators) => {
    const seenIds = new Set();
    const seenPks = new Set();
    for (const v of validators) {
      if (!v.validatorId || !v.publicKeyHex) return false;
      if (seenIds.has(v.validatorId) || seenPks.has(v.publicKeyHex)) return false;
      seenIds.add(v.validatorId);
      seenPks.add(v.publicKeyHex);
    }
    return validators.length > 0 && validators.length <= FASTPAY_OPTION_D_MAX_COMMITTEE_SIZE;
  };
  if (Array.isArray(committee)) {
    const validators = committee.map((entry) => ({
      validatorId: safeText(entry?.validatorId || entry?.validator_id || entry?.node_id || entry?.id, 160),
      publicKeyHex: safeText(entry?.publicKeyHex || entry?.public_key_hex || entry?.pubkey_hex, 8192).toLowerCase(),
    }));
    if (!validateDistinctKeys(validators)) return null;
    const committeeSize = fallbackSize ?? validators.length;
    if (Number(committeeSize) !== validators.length) return null;
    const quorum = fallbackQuorum ?? fastpayQuorumThreshold(validators.length);
    return { validators, committeeSize, quorum, committeeEpoch: null, registryRoot: "" };
  }
  if (typeof committee === "object") {
    if (Array.isArray(committee.validators) && committee.validators.length > 0 && committee.validators[0]?.validatorId !== undefined) {
      const validators = committee.validators.map((v) => ({
        validatorId: safeText(v.validatorId, 160),
        publicKeyHex: safeText(v.publicKeyHex, 8192).toLowerCase(),
      }));
      if (!validateDistinctKeys(validators)) return null;
      const registryRoot = safeText(committee.registryRoot || committee.registry_root, 128).toLowerCase();
      const expectedReg = safeText(expectedDomain?.registry_id, 128).toLowerCase();
      if (registryRoot && expectedReg && registryRoot !== expectedReg) return null;
      const committeeEpoch = parseSafeNonNegativeInt(committee.committeeEpoch ?? committee.committee_epoch ?? committee.epoch);
      if (Number.isNaN(committeeEpoch)) return null;
      if (committeeEpoch !== null && expectedEpoch && committeeEpoch !== Number(expectedEpoch)) return null;
      const committeeSize = Number(committee.committeeSize ?? fallbackSize ?? validators.length);
      if (committeeSize !== validators.length) return null;
      const quorum = Number(committee.quorum ?? fallbackQuorum ?? fastpayQuorumThreshold(committeeSize));
      return { validators, committeeSize, quorum, committeeEpoch, registryRoot };
    }
    try {
      const meta = resolveValidatedCommitteeMetadata(committee, null, expectedDomain);
      if (!validateDistinctKeys(meta.validators)) return null;
      if (meta.committeeEpoch !== null && expectedEpoch && meta.committeeEpoch !== Number(expectedEpoch)) {
        return null;
      }
      return {
        validators: meta.validators,
        committeeSize: meta.committeeSize,
        quorum: meta.quorum,
        committeeEpoch: meta.committeeEpoch,
        registryRoot: meta.registryRoot,
      };
    } catch {
      return null;
    }
  }
  return null;
}

// The certificate of a payment, read from the block a `tx` answer carries. A validator stops answering
// `owned_certificate` and `owned_fence_status` for a lock a few blocks after the payment is in a block, but the block
// keeps every FastPay effect it anchored together with the full certificate. The certificate is taken only when one
// effect alone names this order, it is a transfer, and the certificate itself hashes to the order, to the digest the
// effect states and to every digest and lock id the answer states elsewhere. Anything else reads as no certificate.
function anchoredCertificateFromTx(txRes, orderHash, { lockId = "", statedDigests = [], statedLockIds = [] } = {}) {
  const effects = Array.isArray(txRes?.block?.fastpay_pre_state_effects) ? txRes.block.fastpay_pre_state_effects : [];
  const named = effects.filter((effect) => {
    const confirmed = extractConfirmedDecision(effect);
    return Boolean(confirmed) && normalizeChainHash(confirmed.order_digest || confirmed.order_hash) === orderHash;
  });
  if (named.length !== 1) return null;
  const [effect] = named;
  const wrapper = effect.certificate && typeof effect.certificate === "object" ? effect.certificate : null;
  const cert = wrapper?.certificate && typeof wrapper.certificate === "object" ? wrapper.certificate : null;
  if (!cert || !cert.order || typeof cert.order !== "object" || !Array.isArray(cert.votes) || cert.votes.length === 0) {
    return null;
  }
  if (effect.operation !== "transfer" || (wrapper.operation !== undefined && wrapper.operation !== "transfer")) return null;
  let certificateDigest = "";
  let certLockId = "";
  try {
    if (fastpayTransferOrderDigestV3(cert.order) !== orderHash) return null;
    certificateDigest = fastpayTransferCertificateDigestV3(cert);
    certLockId = fastpayTransferLockIdV1(cert.order);
  } catch {
    return null;
  }
  const decidedDigest = normalizeCertificateDigest(extractConfirmedDecision(effect).certificate_digest);
  if (!decidedDigest || decidedDigest !== certificateDigest) return null;
  if (statedDigests.some((digest) => digest !== certificateDigest)) return null;
  if (normalizeChainHash(cert.order.recovery?.lock_id) !== certLockId || normalizeChainHash(effect.lock_id) !== certLockId) {
    return null;
  }
  if ((lockId && lockId !== certLockId) || statedLockIds.some((stated) => stated !== certLockId)) return null;
  // A second effect on the same lock, whatever it decides, contradicts this one.
  if (effects.filter((other) => normalizeChainHash(other?.lock_id) === certLockId).length !== 1) return null;
  return { cert, lockId: certLockId };
}

// Queries L1 RPC (`owned_certificate`, `owned_fence_status`, and `tx`) to resolve a persisted
// FastPay `order_hash` (and optional `lock_id`) without double-paying.
export async function queryL1FastPayOrderStatus({
  orderHash = "",
  lockId = "",
  expectedDomain = null,
  committeeEpoch = null,
  rpc = null,
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const cleanOrderHash = normalizeChainHash(orderHash);
  const cleanLockId = normalizeChainHash(lockId);
  if (!cleanOrderHash) throw new Error("fastpay_reconcile_order_hash_invalid");
  const client = typeof rpc === "function" ? rpc : createFastPayL1RpcClient(env, { fetchImpl });
  if (!client) throw new Error("fastpay_l1_rpc_unconfigured");

  const persistedEpoch = Number.isSafeInteger(Number(committeeEpoch)) && Number(committeeEpoch) > 0
    ? Number(committeeEpoch)
    : null;
  const committeeCache = new Map();
  const loadCommittee = async (epoch = null) => {
    const cleanEpoch = Number.isSafeInteger(Number(epoch)) && Number(epoch) > 0 ? Number(epoch) : persistedEpoch;
    const key = cleanEpoch ? String(cleanEpoch) : "latest";
    if (committeeCache.has(key)) return committeeCache.get(key);
    const fetched = await fetchFastPayCommitteeFromRpc(client, cleanEpoch ? { epoch: cleanEpoch } : {});
    committeeCache.set(key, fetched);
    return fetched;
  };
  const attachCommittee = (cert, committee) => {
    if (committee && cert && typeof cert === "object") {
      committeeByFetchedCertificate.set(cert, committee);
    }
  };

  let pendingFenceConfirmed = null;

  if (cleanLockId) {
    const certRes = await client("owned_certificate", { lock_id: cleanLockId }).catch(() => null);
    const parsedCert = unwrapCertificateResponse(certRes);
    if (parsedCert && parsedCert.orderHash === cleanOrderHash && parsedCert.certificateDigest) {
      const certEpoch = Number(parsedCert.cert?.order?.recovery?.committee_epoch || 0) || persistedEpoch;
      const committee = await loadCommittee(certEpoch);
      attachCommittee(parsedCert.cert, committee);
      return {
        confirmed: true,
        source: "owned_certificate",
        orderHash: parsedCert.orderHash,
        lockId: cleanLockId,
        certificate: parsedCert.cert,
        certificateDigest: parsedCert.certificateDigest,
        ...(parsedCert.certificateId ? { certificateId: parsedCert.certificateId } : {}),
        committee,
        blockHeight: parsedCert.blockHeight,
        changeObject: parsedCert.changeObject,
        ...(parsedCert.createdObjects ? { created_objects: parsedCert.createdObjects } : {}),
      };
    }

    const fenceRes = await client("owned_fence_status", { lock_id: cleanLockId }).catch(() => null);
    if (fenceRes && typeof fenceRes === "object") {
      if (Array.isArray(fenceRes.answers)) {
        const validAnswers = fenceRes.answers.filter((a) => a && a.ok === true && a.status && typeof a.status === "object");
        const targetEpoch = persistedEpoch
          || validAnswers.map((a) => Number(a?.status?.committee_epoch || 0)).find((e) => Number.isSafeInteger(e) && e > 0)
          || null;
        const committee = await loadCommittee(targetEpoch);
        const committeeMeta = extractCommitteeForVerification(committee, null, null, expectedDomain, targetEpoch);
        const validatorMap = committeeMeta
          ? new Map(committeeMeta.validators.map((v) => [v.validatorId, v.publicKeyHex]))
          : null;
        const confirmedMatches = [];
        const cancelledMatches = [];
        const seenValidators = new Set();
        const expChainId = safeText(expectedDomain?.chain_id || committee?.chain_id || committee?.committee?.chain_id, 120);
        const expGenesis = safeText(expectedDomain?.genesis_hash || committee?.genesis_hash || committee?.committee?.genesis_hash, 128).toLowerCase();
        const expRegistry = safeText(expectedDomain?.registry_id || committeeMeta?.registryRoot, 128).toLowerCase();
        const expProto = Number(expectedDomain?.protocol_version || committee?.protocol_version || 0) || null;
        for (const ans of validAnswers) {
          const st = ans.status;
          const validatorId = safeText(ans.validator_id || st.validator_id, 160);
          if (!validatorId || seenValidators.has(validatorId)) continue;
          // Require signed FastPayFenceStatusV2 verified against an active committee validator
          // and bound to transfer operation, committee epoch, protocol_version, chain_id, genesis_hash, and registry_root.
          if (st.schema !== "postfiat-fastpay-fence-status-v2") continue;
          if (safeText(st.operation, 40).toLowerCase() !== "transfer") continue;
          if (targetEpoch && Number(st.committee_epoch) !== Number(targetEpoch)) continue;
          if (committeeMeta?.committeeEpoch && Number(st.committee_epoch) !== Number(committeeMeta.committeeEpoch)) continue;
          if (expProto && Number(st.protocol_version) !== expProto) continue;
          if (expChainId && safeText(st.chain_id, 120) !== expChainId) continue;
          if (expGenesis && safeText(st.genesis_hash, 128).toLowerCase() !== expGenesis) continue;
          if (expRegistry && safeText(st.registry_root, 128).toLowerCase() !== expRegistry) continue;
          const pkHex = validatorMap?.get(validatorId) || "";
          if (!pkHex || !verifySignedFenceStatusV2(st, pkHex, { requireMlDsa87: true })) continue;
          if (normalizeChainHash(st.lock_id) !== cleanLockId) continue;
          if (st.validator_id !== validatorId) continue;
          seenValidators.add(validatorId);
          const confirmedNode = extractConfirmedDecision(st);
          const ansOrderHash = normalizeChainHash(confirmedNode?.order_digest || confirmedNode?.order_hash);
          const ansCertDigest = normalizeCertificateDigest(confirmedNode?.certificate_digest);
          if (confirmedNode && ansOrderHash === cleanOrderHash && ansCertDigest) {
            confirmedMatches.push({
              validatorId,
              status: st,
              orderHash: ansOrderHash,
              certificateDigest: ansCertDigest,
              blockHeight: Number(st.anchored_at_or_before_height || st.observed_height || 0),
            });
          } else if (st.decision === "cancelled") {
            cancelledMatches.push({ validatorId, status: st });
          }
        }
        if (confirmedMatches.length > 0) {
          const first = confirmedMatches[0];
          const certByDigestRes = await client("owned_certificate", { lock_id: first.certificateDigest }).catch(() => null);
          const parsedByDigest = unwrapCertificateResponse(certByDigestRes);
          const certificate = parsedByDigest && parsedByDigest.orderHash === cleanOrderHash ? parsedByDigest.cert : null;
          const certCommittee = certificate
            ? await loadCommittee(Number(certificate.order?.recovery?.committee_epoch || 0) || targetEpoch)
            : committee;
          attachCommittee(certificate, certCommittee);
          const candidate = {
            confirmed: true,
            source: "owned_fence_status",
            orderHash: first.orderHash,
            lockId: cleanLockId,
            certificate,
            certificateDigest: first.certificateDigest,
            committee: certCommittee,
            fenceAnswers: confirmedMatches.map((m) => m.status),
            blockHeight: first.blockHeight,
            changeObject: parsedByDigest?.changeObject || null,
            ...(parsedByDigest?.createdObjects ? { created_objects: parsedByDigest.createdObjects } : {}),
          };
          if (certificate) return candidate;
          pendingFenceConfirmed = candidate;
        }
        // Evaluate cancellation quorum independently so one unretrievable confirmed answer cannot suppress it.
        if (committeeMeta && cancelledMatches.length >= committeeMeta.quorum) {
          return {
            confirmed: false,
            certified: false,
            source: "owned_fence_status",
            orderHash: cleanOrderHash,
            lockId: cleanLockId,
            reason: "cancelled",
            committee,
            fenceAnswers: cancelledMatches.map((m) => m.status),
            cancellation: {
              kind: "cancelled_fence",
              lockId: cleanLockId,
              verifiedQuorum: cancelledMatches.length,
              recoveredObject: null,
            },
          };
        }
      } else {
        const fenceState = safeText(fenceRes.status || fenceRes.state, 60).toLowerCase();
        const confirmedNode = extractConfirmedDecision(fenceRes);
        const certDigest = normalizeCertificateDigest(
          fenceRes.certificate_digest || fenceRes.certificateDigest || confirmedNode?.certificate_digest
        );
        // NEVER default/substitute cleanOrderHash when owned_fence_status omits order_digest/order_hash.
        const resOrderHash = normalizeChainHash(
          fenceRes.order_digest || fenceRes.order_hash || fenceRes.orderHash || confirmedNode?.order_digest || confirmedNode?.order_hash
        );
        if ((["anchored", "confirmed", "certified"].includes(fenceState) || Boolean(confirmedNode)) && resOrderHash === cleanOrderHash) {
          const committee = await loadCommittee();
          let certificate = fenceRes.certificate || null;
          let parsedByDigest = null;
          if (!certificate && certDigest) {
            const certByDigestRes = await client("owned_certificate", { lock_id: certDigest }).catch(() => null);
            parsedByDigest = unwrapCertificateResponse(certByDigestRes);
            if (parsedByDigest && parsedByDigest.orderHash === cleanOrderHash) {
              certificate = parsedByDigest.cert;
            }
          }
          attachCommittee(certificate, committee);
          const candidate = {
            confirmed: true,
            source: "owned_fence_status",
            orderHash: resOrderHash,
            lockId: cleanLockId,
            certificate,
            certificateDigest: certDigest,
            committee,
            blockHeight: Number(
              fenceRes.block_height || fenceRes.blockHeight || fenceRes.anchored_height || fenceRes.anchored_at_or_before_height || 0
            ),
            changeObject: fenceRes.change_object || fenceRes.changeObject || parsedByDigest?.changeObject || null,
            ...(Array.isArray(fenceRes.created_objects)
              ? { created_objects: fenceRes.created_objects }
              : parsedByDigest?.createdObjects
                ? { created_objects: parsedByDigest.createdObjects }
                : {}),
          };
          if (certificate) return candidate;
          pendingFenceConfirmed = candidate;
        }
        const cancellation = extractFenceCancellation(fenceRes, cleanLockId);
        if (cancellation) {
          const committee = await loadCommittee();
          return {
            confirmed: false,
            certified: false,
            source: "owned_fence_status",
            orderHash: cleanOrderHash,
            lockId: cleanLockId,
            reason: "cancelled",
            committee,
            cancellation,
          };
        }
      }
    }
  }

  const txRes = await client("tx", { tx_id: cleanOrderHash }).catch(() => null);
  if (txRes && typeof txRes === "object") {
    const rows = Array.isArray(txRes.transaction_rows) ? txRes.transaction_rows : [];
    const matchingRows = rows.filter((r) => normalizeChainHash(r?.tx_id) === cleanOrderHash
      || normalizeChainHash(r?.order_hash || r?.order_digest) === cleanOrderHash);
    const matchingRow = matchingRows[0] || null;
    const txHash = normalizeChainHash(
      matchingRow?.tx_id || txRes.tx_id || txRes.order_hash || txRes.order_digest || txRes.hash
    );
    const certDigest = normalizeCertificateDigest(txRes.certificate_digest || txRes.certificateDigest);
    const accepted =
      txRes.receipt?.accepted === true ||
      txRes.accepted === true ||
      txRes.validated === true ||
      txRes.confirmed === true ||
      ["confirmed", "finalized", "anchored", "accepted"].includes(safeText(txRes.status, 40).toLowerCase());
    // A transaction can be in a block with a receipt that refused it. A refusal anywhere in the answer wins.
    const refused = txRes.ok === false || txRes.confirmed === false || txRes.validated === false
      || txRes.receipt?.accepted === false || txRes.accepted === false
      || matchingRows.some((r) => r?.accepted === false);
    if (accepted && !refused && txHash === cleanOrderHash) {
      const stated = (values, normalize) => values
        .filter((value) => value !== undefined && value !== null && value !== "")
        .map((value) => normalize(value));
      const anchored = txRes.certificate ? null : anchoredCertificateFromTx(txRes, cleanOrderHash, {
        lockId: cleanLockId,
        statedDigests: stated(
          [txRes.certificate_digest, txRes.certificateDigest, ...matchingRows.map((r) => r?.certificate_digest)],
          normalizeCertificateDigest
        ),
        statedLockIds: stated(
          [txRes.lock_id, txRes.fastpay_lock_id, ...matchingRows.map((r) => r?.fastpay_lock_id)],
          normalizeChainHash
        ),
      });
      const resolvedLockId = normalizeChainHash(txRes.lock_id || txRes.fastpay_lock_id || cleanLockId || anchored?.lockId);
      let certificate = txRes.certificate || anchored?.cert || null;
      if (!certificate && (resolvedLockId || certDigest)) {
        const certLookup = await client("owned_certificate", { lock_id: resolvedLockId || certDigest }).catch(() => null);
        const parsedLookup = unwrapCertificateResponse(certLookup);
        if (parsedLookup && parsedLookup.orderHash === cleanOrderHash) {
          certificate = parsedLookup.cert;
        }
      }
      // The committee that signed is the one of the certificate's epoch, which need not be the latest one.
      const committee = await loadCommittee(Number(certificate?.order?.recovery?.committee_epoch || 0) || null);
      attachCommittee(certificate, committee);
      let computedCertDigest = "";
      if (!certDigest && certificate) {
        try {
          computedCertDigest = fastpayTransferCertificateDigestV3(certificate);
        } catch {
          computedCertDigest = "";
        }
      }
      return {
        confirmed: true,
        source: "tx",
        orderHash: txHash,
        txHash,
        lockId: resolvedLockId,
        certificate,
        certificateDigest: certDigest || computedCertDigest,
        committee,
        blockHeight: Number(
          matchingRow?.block_height || txRes.block?.height || txRes.block?.header?.height || txRes.block_height
            || txRes.blockHeight || txRes.height || 0
        ),
        changeObject: txRes.change_object || txRes.changeObject || null,
        ...(Array.isArray(txRes.created_objects) ? { created_objects: txRes.created_objects } : {}),
      };
    }
  }

  if (pendingFenceConfirmed) return pendingFenceConfirmed;
  return { confirmed: false, certified: false, orderHash: cleanOrderHash, lockId: cleanLockId, reason: "not_found" };
}

export function verifyOptionDFastPayCertificate({
  orderHash = "",
  order = null,
  certificate = null,
  certificateDigest = "",
  certificateId = "",
  expectedOwnerPubkeyHex = "",
  committee = null,
  expectedDomain = null,
  committeeSize = null,
  quorum = null,
} = {}) {
  const cleanOrderHash = normalizeChainHash(orderHash);
  if (!cleanOrderHash) return { ok: false, reason: "missing_order_hash" };
  // Fail closed: NEVER accept a null or missing certificate as proof of finality.
  if (!certificate || typeof certificate !== "object") {
    return { ok: false, reason: "certificate_required" };
  }
  try {
    if (Buffer.byteLength(JSON.stringify(certificate)) > MAX_CERT_JSON_BYTES) {
      return { ok: false, reason: "fastpay_certificate_too_large" };
    }
  } catch {
    return { ok: false, reason: "fastpay_certificate_invalid_json" };
  }
  if (!certificate.order || typeof certificate.order !== "object") {
    return { ok: false, reason: "certificate_order_missing" };
  }

  let computedOrderHash = "";
  try {
    const computedLockId = fastpayTransferLockIdV1(certificate.order);
    if (safeText(certificate.order?.recovery?.lock_id, 128).toLowerCase() !== computedLockId) {
      return { ok: false, reason: "certificate_lock_id_mismatch" };
    }
    computedOrderHash = fastpayTransferOrderDigestV3(certificate.order);
  } catch {
    return { ok: false, reason: "certificate_order_invalid" };
  }
  if (computedOrderHash !== cleanOrderHash) {
    return { ok: false, reason: "certificate_order_digest_mismatch" };
  }
  if (order) {
    let expectedOrderHash = "";
    try {
      expectedOrderHash = fastpayTransferOrderDigestV3(order);
    } catch {
      return { ok: false, reason: "order_invalid" };
    }
    if (expectedOrderHash !== cleanOrderHash) {
      return { ok: false, reason: "order_digest_mismatch" };
    }
  }
  if (expectedDomain) {
    try {
      assertServerDomainFieldsMatch(certificate.order.domain, expectedDomain);
      const expReg = safeText(expectedDomain.registry_id, 128).toLowerCase();
      const ordReg = safeText(certificate.order.domain?.registry_id, 128).toLowerCase();
      if (expReg && ordReg !== expReg) return { ok: false, reason: "certificate_domain_registry_mismatch" };
    } catch {
      return { ok: false, reason: "certificate_domain_mismatch" };
    }
  }

  // Verify the owner's ML-DSA-87 (Option D epoch-qualified) or legacy ML-DSA-65 signature
  // and bind it to expectedOwnerPubkeyHex when supplied by the persisted payout.
  const cleanExpectedOwnerPk = safeText(expectedOwnerPubkeyHex, 8192).toLowerCase();
  if (cleanExpectedOwnerPk) {
    const certOwnerPk = safeText(certificate.owner_pubkey_hex, 8192).toLowerCase();
    if (certOwnerPk !== cleanExpectedOwnerPk) {
      return { ok: false, reason: "certificate_owner_pubkey_mismatch" };
    }
  }
  if (!verifyOwnedTransferV3Signature(certificate)) {
    return { ok: false, reason: "certificate_owner_signature_invalid" };
  }

  // Require an active FastPay committee bound to the order's domain and committee_epoch with distinct keys.
  const effectiveCommittee = committee || committeeByFetchedCertificate.get(certificate) || null;
  const orderEpoch = Number(certificate.order?.recovery?.committee_epoch || 0) || null;
  const resolvedCommittee = extractCommitteeForVerification(
    effectiveCommittee,
    committeeSize,
    quorum,
    expectedDomain || certificate.order.domain,
    orderEpoch
  );
  if (!resolvedCommittee || resolvedCommittee.validators.length === 0) {
    return { ok: false, reason: "committee_required" };
  }
  try {
    validateFastPayCommitteeBounds({
      committeeSize: resolvedCommittee.committeeSize,
      quorum: resolvedCommittee.quorum,
    });
  } catch (error) {
    return { ok: false, reason: error?.message || "committee_bounds_invalid" };
  }

  if (!Array.isArray(certificate.votes) || certificate.votes.length === 0) {
    return { ok: false, reason: "certificate_votes_missing" };
  }
  const validatorMap = new Map(
    resolvedCommittee.validators.map((v) => [v.validatorId, v.publicKeyHex])
  );
  const signingBytes = ownedTransferV3SigningBytes(certificate.order);
  const requireMlDsa87 =
    certificate.order?.domain?.schema === "postfiat-owned-certificate-domain-v3"
    || certificate.order?.recovery?.owner_key_epoch !== undefined;
  const voters = new Set();
  for (const vote of certificate.votes) {
    const id = safeText(vote?.validator_id || vote?.validatorId, 160);
    if (!id || voters.has(id)) return { ok: false, reason: "duplicate_or_missing_validator_vote" };
    const validatorPkHex = validatorMap.get(id);
    if (!validatorPkHex) return { ok: false, reason: "unknown_committee_validator" };
    const sigHex = safeText(vote?.signature_hex || vote?.signatureHex, 16384).toLowerCase();
    if (!verifyServerValidatorVoteSignature(sigHex, validatorPkHex, signingBytes, { requireMlDsa87 })) {
      return { ok: false, reason: "invalid_validator_vote_signature" };
    }
    voters.add(id);
  }
  if (voters.size > FASTPAY_OPTION_D_MAX_COMMITTEE_SIZE) {
    return { ok: false, reason: "certificate_votes_exceed_option_d_cap" };
  }
  if (voters.size < resolvedCommittee.quorum) {
    return { ok: false, reason: "certificate_quorum_not_met" };
  }

  let computedDigest = "";
  try {
    computedDigest = fastpayTransferCertificateDigestV3(certificate);
  } catch {
    return { ok: false, reason: "certificate_digest_computation_failed" };
  }
  // Validate EVERY supplied digest and 96-hex certificate_id independently against computedDigest.
  const digestCandidates = [
    safeText(certificateDigest, 128).toLowerCase(),
    safeText(certificate.certificate_digest, 128).toLowerCase(),
    safeText(certificate.certificateDigest, 128).toLowerCase(),
  ];
  for (const rawDigest of digestCandidates) {
    if (!rawDigest) continue;
    if (!normalizeCertificateDigest(rawDigest)) {
      return { ok: false, reason: "certificate_digest_invalid" };
    }
    if (rawDigest !== computedDigest) {
      return { ok: false, reason: "certificate_digest_mismatch" };
    }
  }
  const cleanCertId = safeText(certificateId || certificate.certificate_id || certificate.certificateId, 128).toLowerCase();
  if (cleanCertId && !isCertificateIdHex(cleanCertId)) {
    return { ok: false, reason: "certificate_id_invalid" };
  }
  if (isLowerHexOfLength(cleanCertId, 96) && cleanCertId !== computedDigest) {
    return { ok: false, reason: "certificate_digest_mismatch" };
  }
  return {
    ok: true,
    certificateDigest: computedDigest,
    validVotes: voters.size,
    quorum: resolvedCommittee.quorum,
  };
}
