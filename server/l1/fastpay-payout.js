import {
  BODY_ENCODING,
  CONTENT_KIND,
  PAYMENT_LANE,
  POINTER_FLAG,
  POINTER_TARGET,
  SCHEMA_ID,
  SIGNATURE_ALGORITHM,
  TASK_REWARD_BADGE_LABEL,
  VISIBILITY,
  buildFastPayPointerMemo,
  decodeAnyPointerMemo,
  decodeRewardNotice,
  encodeRewardNotice,
  encryptPrivateEnvelope,
  isLowerHexString,
  verifyEnvelopeRaw,
} from "./message-protocol.js";
import { pinRawCidv1Block } from "../context-ipfs.js";
import { l1Enabled } from "./release-config.js";
import {
  DEFAULT_FASTPAY_CHAIN_ID,
  FASTPAY_OPTION_D_MAX_INPUTS,
  FASTPAY_ORDER_RECOVERY_SCHEMA_V1,
  OWNED_CERTIFICATE_DOMAIN_SCHEMA_V2,
  OWNED_CERTIFICATE_DOMAIN_SCHEMA_V3,
  OWNED_NATIVE_ASSET,
  PFT_ATOMS_PER_PFT,
  assertDurableFastPayStore,
  extractPayoutChangeObjects,
  fastpayMinimumFeeAtoms,
  fastpayTransferCertificateDigestV3,
  fastpayTransferLockIdV1,
  fastpayTransferOrderDigestV3,
  isCertificateIdHex,
  isFastPayConsensusFallbackEnabled,
  isFastPayPayoutsEnabled,
  isHexOfLength,
  isL1Address,
  isLowerHexOfLength,
  isOptionDAddress,
  ownedTransferV3SigningBytes,
  resolveFastPaySigner,
  safeText,
  signFastPayRewardTransition,
  signOwnedTransferOrderV3,
  validateFastPayCommitteeBounds,
  validateFastPayOrderBounds,
  verifyOwnedTransferV3Signature,
} from "./fastpay-order.js";
import { addChainObjectsToPool, recoveryWindowHeights, sameCommitteeHeights } from "./fastpay-pool-sync.js";
import { cancellationFromOrderFate, cancelledOrderHistory, submissionAbandoned } from "./fastpay-stuck-orders.js";

export * from "./fastpay-order.js";

// Spoof-proof Explorer / Task Node "Task reward" badge verification (Pillar 2 Section 4).
// Shows "Task reward" ONLY when:
//   1. Raw-byte ML-DSA-87 (Option D) or legacy ML-DSA-65 signature is valid
//   2. Envelope sender matches txSignerAccount (when supplied)
//   3. Envelope sender_pubkey matches the pinned official Task Node payout key
//   4. Header schema_name == "pf.reward.v1" and visibility == VISIBILITY_PRIVATE (not SEALED)
export function classifyRewardBadge({
  rawEnvelopeBytes,
  txSignerAccount = "",
  officialPayoutPubkeyHex = "",
  officialPayoutAccount = "",
} = {}) {
  if (!txSignerAccount || !officialPayoutPubkeyHex) {
    return { badge: "Private message", verified: false, reason: "missing_reward_anchor_or_key" };
  }
  const pinnedPubkey = safeText(officialPayoutPubkeyHex, 8192).toLowerCase();
  const pinnedAccount = safeText(officialPayoutAccount, 120).toLowerCase();
  if (!pinnedPubkey && !pinnedAccount) {
    return { badge: "Private message", verified: false, reason: "official_payout_key_unconfigured" };
  }
  const verified = verifyEnvelopeRaw(rawEnvelopeBytes, {
    expectedSenderAccount: txSignerAccount || "",
    expectedSenderPubkeyHex: pinnedPubkey,
  });
  if (!verified.ok) {
    return { badge: "Private message", verified: false, reason: verified.reason };
  }
  if (verified.header.schemaName !== "pf.reward.v1") {
    return { badge: "Private message", verified: false, reason: "schema_not_pf_reward_v1" };
  }
  if (verified.header.visibility !== VISIBILITY.PRIVATE) {
    return { badge: "Private message", verified: false, reason: "reward_visibility_must_be_private" };
  }
  if (pinnedPubkey && verified.senderPubkeyHex !== pinnedPubkey) {
    return { badge: "Private message", verified: false, reason: "sender_pubkey_not_official_payout_key" };
  }
  if (pinnedAccount && verified.derivedAccount !== pinnedAccount) {
    return { badge: "Private message", verified: false, reason: "sender_account_not_official_payout_account" };
  }
  return {
    badge: TASK_REWARD_BADGE_LABEL,
    verified: true,
    reason: "verified_official_task_reward",
    schemaName: verified.header.schemaName,
    senderAccount: verified.derivedAccount,
    senderPubkeyHex: verified.senderPubkeyHex,
    signatureAlgorithm: verified.signatureAlgorithm,
    cid: verified.cid.multibaseCid,
    taskId: verified.header.taskId,
  };
}

export async function buildFastPayRewardEnvelopeAndMemo({
  chainId = DEFAULT_FASTPAY_CHAIN_ID,
  rewardId = "",
  taskId = "",
  recipientAccount = "",
  amountAtoms = 0n,
  assetId = "PFT",
  summary = "",
  recipients = [],
  payoutSigner,
  payoutAccount = "",
  keyEpoch = null,
  signatureAlgorithm = 0,
  createdAtUnixMs = Date.now(),
} = {}) {
  const signer = resolveFastPaySigner(payoutSigner, { payoutAccount, keyEpoch, signatureAlgorithm });
  const noticeBytes = encodeRewardNotice({
    rewardId,
    taskId,
    recipientAccount,
    amountAtoms: BigInt(amountAtoms),
    assetId,
    summary,
  });

  // Pillar 2 locked decision: Task Node payouts are PRIVATE (not SEALED) so
  // task details stay confidential while explorers display the "Task reward" badge.
  const encrypted = await encryptPrivateEnvelope({
    header: {
      protocolVersion: 1,
      chainId,
      schemaName: "pf.reward.v1",
      schemaId: SCHEMA_ID.REWARD_V1,
      kind: CONTENT_KIND.REWARD,
      visibility: VISIBILITY.PRIVATE,
      bodyEncoding: BODY_ENCODING.PROTOBUF,
      senderAccount: signer.senderAccount,
      createdAtUnixMs,
      taskId,
    },
    plaintextBodyBytes: noticeBytes,
    recipients,
    signerPublicKey: signer.publicKey,
    signerSecretKey: signer.secretKey,
    signatureAlgorithm: signer.algorithm,
    emitCekCommitment: true,
  });

  const memo = buildFastPayPointerMemo({
    cidBin: encrypted.cid.cidBin,
    target: POINTER_TARGET.CONTENT_BLOB,
    kind: CONTENT_KIND.REWARD,
    schema: SCHEMA_ID.REWARD_V1,
    taskId,
    flags: POINTER_FLAG.PRIVATE,
  });

  return {
    chainId,
    senderAccount: signer.senderAccount,
    senderPubkeyHex: signer.senderPubkeyHex,
    signatureAlgorithm: signer.algorithm,
    keyEpoch: signer.keyEpoch,
    rawEnvelopeBytes: encrypted.rawEnvelopeBytes,
    cid: encrypted.cid.multibaseCid,
    cidBinHex: encrypted.cid.cidBinHex,
    cekCommitmentHex: encrypted.cekCommitment.toString("hex"),
    memo,
    badge: TASK_REWARD_BADGE_LABEL,
    pointerVersion: "v5",
  };
}

function defaultRawCidv1PinFn(env) {
  return async ({ rawEnvelopeBytes, cid, taskId = "", payoutId = "", schema = "pf.reward.v1" }) => {
    const pinned = await pinRawCidv1Block(rawEnvelopeBytes, {
      name: `tasknode-pf-reward-${safeText(taskId || payoutId, 48) || "envelope"}.bin`,
      keyvalues: {
        app: "tasknodeofficial",
        content_kind: "REWARD",
        schema,
        task_id: safeText(taskId, 180),
        payout_id: safeText(payoutId, 180),
      },
      env,
    });
    if (pinned.cid !== cid) {
      throw new Error(`fastpay_pin_cid_mismatch:${pinned.cid}:${cid}`);
    }
    return { ok: true, cid: pinned.cid, provider: pinned.provider, sha256: pinned.sha256 };
  };
}

// Crash-safe FastPay payout driver (Option D ML-DSA-87 + key_epoch + pf<64-hex> default;
// preserves backward compatibility when legacy ML-DSA-65 signer options are passed):
// 1. Persists (payout_id, object_id, order_hash, signed_order_bytes) BEFORE validator submission.
// 2. Checks committee, input, signed order and fee limits before submission.
// 3. Retries ALWAYS query / resubmit the EXACT persisted order_hash (zero equivocation, zero double-pay).
// 4. Falls back to consensus payment_v2 only when switched on and only after the FastPay lock is proved cancelled.
// 5. Async IPFS raw-CIDv1 pinning runs in parallel so IPFS I/O never stalls FastPay finality.
export function createFastPayPayoutDriver({
  chainId = DEFAULT_FASTPAY_CHAIN_ID,
  store,
  payoutSigner,
  payoutAccount = "",
  keyEpoch = null,
  signatureAlgorithm = 0,
  serviceXWingPublicKey = null,
  submitFastPayOrder,
  queryFastPayOrder,
  verifyFastPayCertificate = null,
  verifyFastPayLockCancellation = null,
  submitConsensusFallback = null,
  pinEnvelope = null,
  useRawCidv1Pin = false,
  fastpayDomain = null,
  fastpayRecoveryWindow = null,
  listPayoutObjects = null,
  signOwnedTransferOrder = null,
  readOrderFate = null,
  env = process.env,
} = {}) {
  if (!store) throw new Error("fastpay_payout_store_required");
  assertDurableFastPayStore(store, env);
  const signer = resolveFastPaySigner(payoutSigner, { payoutAccount, keyEpoch, signatureAlgorithm });
  if (typeof submitFastPayOrder !== "function") throw new Error("fastpay_submit_fn_required");
  const { senderAccount, senderPubkeyHex } = signer;
  const resolvedPinFn = typeof pinEnvelope === "function"
    ? pinEnvelope
    : useRawCidv1Pin
      ? defaultRawCidv1PinFn(env)
      : null;

  async function verifyChainResult(res, persisted, source) {
    if (!res || typeof res !== "object") return { ok: false, reason: "no_answer" };
    if (res.ok === false || res.accepted === false || res.refused === true || res.rejected === true || res.error) {
      return { ok: false, reason: `refused:${safeText(res.error || res.reason || "refused", 120)}` };
    }
    if (source === "query" && res.confirmed !== true) return { ok: false, reason: "not_confirmed" };
    const answeredHash = safeText(res.orderHash || res.order_hash, 128).toLowerCase();
    if (source === "query" && !answeredHash) return { ok: false, reason: "query_without_order_hash" };
    if (answeredHash && answeredHash !== persisted.orderHash) return { ok: false, reason: "order_hash_mismatch" };
    const certificate = res.certificate ?? null;
    const rawCertId = safeText(res.certificateId || res.certificate_id, 128).toLowerCase();
    if (rawCertId && !isCertificateIdHex(rawCertId)) return { ok: false, reason: "certificate_id_invalid" };
    const certificateId = rawCertId;
    const rawExplicitDigest = safeText(res.certificateDigest || res.certificate_digest, 128).toLowerCase();
    if (rawExplicitDigest && !isLowerHexOfLength(rawExplicitDigest, 96)) {
      return { ok: false, reason: "certificate_digest_invalid" };
    }
    let certificateDigest = rawExplicitDigest;
    if (certificateDigest && isLowerHexOfLength(certificateId, 96) && certificateDigest !== certificateId) {
      return { ok: false, reason: "certificate_digest_mismatch" };
    }
    if (!certificateDigest && isLowerHexOfLength(certificateId, 96)) {
      certificateDigest = certificateId;
    }
    if (!isLowerHexOfLength(certificateDigest, 96) && certificate?.order && Array.isArray(certificate?.votes) && certificate.votes.length > 0) {
      try {
        certificateDigest = fastpayTransferCertificateDigestV3(certificate);
      } catch {
        certificateDigest = "";
      }
    }
    if (!certificate && !isLowerHexOfLength(certificateDigest, 96)) return { ok: false, reason: "no_certificate" };
    if (typeof verifyFastPayCertificate !== "function") return { ok: false, reason: "certificate_verifier_missing" };
    const verdict = await Promise.resolve()
      .then(() => verifyFastPayCertificate({
        orderHash: persisted.orderHash,
        order: persisted.order,
        certificate,
        certificateDigest,
        certificateId,
        expectedOwnerPubkeyHex: persisted.senderPubkeyHex || senderPubkeyHex,
        committee: res.committee || null,
        expectedDomain: fastpayDomain || persisted.order?.domain || null,
        fenceAnswers: res.fenceAnswers || null,
        blockHeight: Number(res.blockHeight || res.block_height || 0),
      }))
      .catch(() => false);
    if (verdict !== true && verdict?.ok !== true) return { ok: false, reason: safeText(verdict?.reason || "certificate_not_verified", 120) };
    const digest = safeText(verdict?.certificateDigest || certificateDigest, 128).toLowerCase();
    if (!isLowerHexOfLength(digest, 96)) return { ok: false, reason: "certificate_digest_missing" };
    return { ok: true, certificateDigest: digest, certificateId };
  }

  const replayReceipt = (payout) => ({
    ...payout.receipt, idempotentReplay: true, orderHash: payout.orderHash, lane: payout.lane, badge: TASK_REWARD_BADGE_LABEL, pointerVersion: "v5",
  });

  async function provenLockCancellation(res, persisted) {
    const cancellation = res?.cancellation;
    const lockId = safeText(persisted.lockId, 128).toLowerCase();
    if (!cancellation || !isLowerHexOfLength(lockId, 96)) return null;
    if (!["cancelled_fence", "recovery_certificate"].includes(cancellation.kind)) return null;
    if (safeText(cancellation.lockId || cancellation.lock_id, 128).toLowerCase() !== lockId) return null;
    const recovered = cancellation.recoveredObject || cancellation.recovered_object;
    if (!recovered || recovered.objectId !== persisted.objectId) return null;
    if (!(Number(recovered.version) > Number(persisted.objectVersion || 0))) return null;
    if (typeof verifyFastPayLockCancellation !== "function") return null;
    const verdict = await Promise.resolve()
      .then(() => verifyFastPayLockCancellation({ lockId, orderHash: persisted.orderHash, cancellation }))
      .catch(() => false);
    if (verdict !== true && verdict?.ok !== true) return null;
    return { kind: cancellation.kind, recoveredObject: { ...recovered, version: Number(recovered.version) } };
  }

  const unverifiedError = (reason) => Object.assign(new Error(`fastpay_unverified_result:${reason}`), { submissionAttempted: true });

  function scheduleAsyncPin(rawEnvelopeBytes, cid, meta) {
    if (typeof resolvedPinFn !== "function") return Promise.resolve({ ok: true, cid, skipped: true });
    const payoutId = meta?.payoutId || "";
    return Promise.resolve()
      .then(() => resolvedPinFn({ rawEnvelopeBytes, cid, ...meta }))
      .then(async (res) => {
        if (res && res.ok === false) {
          const errMsg = safeText(res.error || "pin_failed", 500);
          if (payoutId && typeof store.markPinOutboxFailed === "function") {
            await store.markPinOutboxFailed({ payoutId, cid, error: errMsg }).catch(() => null);
          }
          return { ok: false, cid, error: errMsg };
        }
        if (payoutId && typeof store.markPinOutboxPinned === "function") {
          await store.markPinOutboxPinned({ payoutId, cid }).catch(() => null);
        }
        return res && typeof res === "object" ? { ok: true, cid, ...res } : { ok: true, cid };
      })
      .catch(async (error) => {
        const errMsg = error?.message || "pin_failed";
        if (payoutId && typeof store.markPinOutboxFailed === "function") {
          await store.markPinOutboxFailed({ payoutId, cid, error: errMsg }).catch(() => null);
        }
        return { ok: false, cid, error: errMsg };
      });
  }

  const queryOpts = (p) => ({
    lockId: p.lockId || "",
    expectedDomain: fastpayDomain || p.order?.domain || null,
    committeeEpoch: p.order?.recovery?.committee_epoch ?? null,
  });

  async function persistConfirmed(id, persisted, receipt, changeInput = null, cancelledOk = false) {
    const changeObjects = Array.isArray(changeInput) ? changeInput.filter(Boolean) : changeInput ? [changeInput] : [];
    const primaryChange = changeObjects[0] || null;
    if (typeof store.confirmPayout === "function") {
      const committed = await store.confirmPayout({
        payoutId: id,
        record: { ...persisted, lane: receipt.lane, status: "confirmed", receipt },
        objectId: persisted.objectId,
        objectVersion: persisted.objectVersion,
        changeObject: primaryChange,
        changeObjects,
      });
      if (committed?.orderHash !== persisted.orderHash || !(committed.status === "confirmed" || (cancelledOk && committed.status === "cancelled"))) {
        throw Object.assign(new Error("fastpay_payout_superseded"), { submissionAttempted: true });
      }
      return committed;
    }
    if (receipt.lane === "fastpay") {
      await store.completeObjectLease({ objectId: persisted.objectId, objectVersion: persisted.objectVersion, payoutId: id, changeObject: primaryChange, changeObjects });
    }
    return store.savePayout(id, { ...persisted, lane: receipt.lane, status: "confirmed", receipt });
  }

  async function executePayout({
    payoutId,
    taskId = "",
    recipientAccount,
    recipientPubkeyHex = "",
    recipientXWingPublicKey,
    serviceXWingPublicKey: callServiceXWingKey = null,
    amountAtoms,
    summary = "",
    awaitPin = false,
    onPrepared = null,
    extraInputs = null,
    allowPerAccountOptIn = false,
  } = {}) {
    if (!isFastPayPayoutsEnabled(env) && !(allowPerAccountOptIn && l1Enabled(env))) {
      throw new Error("fastpay_payouts_disabled");
    }
    const id = safeText(payoutId || taskId, 180);
    if (!id) throw new Error("fastpay_payout_id_required");
    if (!isL1Address(recipientAccount)) throw new Error("fastpay_invalid_recipient_account");
    if (signer.isOptionD && !isOptionDAddress(recipientAccount)) {
      throw new Error("fastpay_option_d_recipient_address_required");
    }
    const payAtoms = BigInt(amountAtoms);
    if (payAtoms <= 0n) throw new Error("fastpay_positive_amount_required");

    let existing = await store.getPayout(id);
    // A stored order is settled from the chain before it is sent again: one the chain has cancelled is released
    // here and the reward issued as a new order below, in place of sending the dead one for ever.
    if (["order_persisted", "submit_unknown"].includes(existing?.status) && typeof readOrderFate === "function") {
      await reconcilePayout({ payoutId: id }).catch(() => null);
      existing = await store.getPayout(id);
    }
    if (existing?.status === "fallback_unknown") {
      throw Object.assign(new Error("fastpay_fallback_outcome_unknown"), { submissionAttempted: true });
    }
    // A cancelled order is dead on the chain. With a fate reader the reward is issued again in the same payout row.
    if (existing?.status === "cancelled" && typeof readOrderFate !== "function") {
      throw Object.assign(new Error("fastpay_payout_cancelled"), { submissionAttempted: false });
    }
    if (existing?.status === "confirmed") return replayReceipt(existing);

    let persisted = existing?.status === "cancelled" ? null : existing;
    let pinPromise = null;

    if (!persisted || !persisted.orderHash || !persisted.signedOrderBytesHex) {
      try {
        const recipients = [{ account: recipientAccount, xwingPublicKey: recipientXWingPublicKey }];
        const resolvedServiceKey = callServiceXWingKey || serviceXWingPublicKey;
        if (resolvedServiceKey) {
          recipients.push({ account: senderAccount, xwingPublicKey: resolvedServiceKey });
        }
        const artifact = await buildFastPayRewardEnvelopeAndMemo({
          chainId,
          rewardId: id,
          taskId: taskId || id,
          recipientAccount,
          amountAtoms: payAtoms,
          assetId: "PFT",
          summary,
          recipients,
          payoutSigner,
          payoutAccount: senderAccount,
          keyEpoch: signer.keyEpoch,
          signatureAlgorithm: signer.algorithm,
        });

        const cleanRecipientPubkey = safeText(recipientPubkeyHex, 8192).toLowerCase();
        if (!cleanRecipientPubkey || !isLowerHexString(cleanRecipientPubkey)) {
          throw new Error("fastpay_recipient_pubkey_required");
        }
        const defaultDomainSchema = signer.isOptionD
          ? OWNED_CERTIFICATE_DOMAIN_SCHEMA_V3
          : OWNED_CERTIFICATE_DOMAIN_SCHEMA_V2;
        const domain = {
          schema: safeText(fastpayDomain?.schema || defaultDomainSchema, 120),
          chain_id: safeText(fastpayDomain?.chain_id || chainId, 120),
          genesis_hash: safeText(fastpayDomain?.genesis_hash, 128).toLowerCase(),
          protocol_version: Number(fastpayDomain?.protocol_version || 0),
          registry_id: safeText(fastpayDomain?.registry_id, 128).toLowerCase(),
        };
        if (!domain.genesis_hash || !domain.registry_id || !domain.protocol_version) {
          throw new Error("fastpay_order_domain_required");
        }
        if (typeof fastpayRecoveryWindow !== "function") throw new Error("fastpay_recovery_window_required");
        const window = await fastpayRecoveryWindow({ chainId: domain.chain_id });
        const committeeSize = window?.committee_size ?? window?.committeeSize ?? null;
        const committeeQuorum = window?.quorum ?? window?.committee_quorum ?? null;
        if (committeeSize !== null || committeeQuorum !== null) {
          validateFastPayCommitteeBounds({ committeeSize, quorum: committeeQuorum });
        }
        const { committee_epoch: committeeEpoch, ...firstHeights } = recoveryWindowHeights(window);
        const recoveryBase = {
          schema: FASTPAY_ORDER_RECOVERY_SCHEMA_V1,
          ...(signer.isOptionD ? { owner_key_epoch: signer.keyEpoch } : {}),
          committee_epoch: committeeEpoch,
          lock_id: "00".repeat(48),
          ...firstHeights,
        };
        const memos = [{ memo_type: artifact.memo.memo_type, memo_format: artifact.memo.memo_format, memo_data: artifact.memo.memo_data }];
        const buildOrder = (leasedObj, withChange) => {
          const outputs = [{ owner_pubkey_hex: cleanRecipientPubkey, value: Number(payAtoms), asset: OWNED_NATIVE_ASSET }];
          if (withChange) outputs.push({ owner_pubkey_hex: senderPubkeyHex, value: 0, asset: OWNED_NATIVE_ASSET });
          const inputs = [{ id: leasedObj.objectId, version: Number(leasedObj.version || 0) }];
          if (Array.isArray(extraInputs) && extraInputs.length) {
            for (const extra of extraInputs) {
              inputs.push({ id: safeText(extra.id || extra.objectId, 200), version: Number(extra.version || 0) });
            }
          }
          if (inputs.length > FASTPAY_OPTION_D_MAX_INPUTS) {
            throw new Error(`fastpay_order_inputs_exceed_cap:${inputs.length}`);
          }
          const draft = {
            domain,
            recovery: { ...recoveryBase },
            inputs,
            outputs,
            fee: 0,
            nonce: Number(leasedObj.nonce || 0) + 1,
            memos,
          };
          const minimum = fastpayMinimumFeeAtoms({
            committeeSize, quorum: committeeQuorum,
            weightBytes: ownedTransferV3SigningBytes(draft).length,
            inputsConsumed: draft.inputs.length,
            outputsCreated: outputs.length,
          });
          return { draft, minimum };
        };

        const probe = buildOrder({ objectId: "00".repeat(32), version: 0, nonce: 0 }, true);
        const leaseArgs = { payoutId: id, minAtoms: payAtoms + probe.minimum };
        let leased = await store.leaseObject(leaseArgs);
        // A caller that names extra inputs manages those objects itself, so the pool is not filled around them.
        const namesOwnInputs = Array.isArray(extraInputs) && extraInputs.length > 0;
        if (!leased && !namesOwnInputs && typeof listPayoutObjects === "function"
            && typeof store.seedObjects === "function") {
          await addChainObjectsToPool({ store, listPayoutObjects, payoutAccount: senderAccount });
          // Reading the chain took time, so the order's heights are read again before anything is leased or signed.
          Object.assign(recoveryBase, sameCommitteeHeights(
            await fastpayRecoveryWindow({ chainId: domain.chain_id }), { committeeEpoch, committeeSize, committeeQuorum }));
          // Another worker may have added the same objects first, so the pool is asked again whatever this one added.
          leased = await store.leaseObject(leaseArgs);
        }
        if (leased?.alreadyPersisted && leased.existingPayout) {
          persisted = leased.existingPayout;
        } else {
          if (!leased) throw new Error("fastpay_payout_pool_exhausted");
          const leasedValue = BigInt(leased.valueAtoms);
          let { draft: order, minimum } = buildOrder(leased, true);
          let changeAtoms = leasedValue - payAtoms - minimum;
          if (changeAtoms > 0n) {
            order.fee = Number(minimum);
            order.outputs[1].value = Number(changeAtoms);
          } else {
            ({ draft: order, minimum } = buildOrder(leased, false));
            const fee = leasedValue - payAtoms;
            if (fee < minimum) {
              await store.releaseObjectLease({ objectId: leased.objectId, objectVersion: leased.version, payoutId: id });
              throw new Error("fastpay_leased_object_insufficient_for_fee");
            }
            order.fee = Number(fee);
            changeAtoms = 0n;
          }
          if (!order.outputs.every((out) => Number.isSafeInteger(out.value)) || !Number.isSafeInteger(order.fee)) {
            await store.releaseObjectLease({ objectId: leased.objectId, objectVersion: leased.version, payoutId: id });
            throw new Error("fastpay_order_value_exceeds_safe_integer");
          }
          order.recovery.lock_id = fastpayTransferLockIdV1(order);
          const exactFee = BigInt(order.fee);
          const finalChangeAtoms = changeAtoms;

          const signedOrder = typeof signOwnedTransferOrder === "function"
            ? await signOwnedTransferOrder(order)
            : signOwnedTransferOrderV3(order, payoutSigner, {
                payoutAccount: senderAccount,
                keyEpoch: signer.keyEpoch,
                signatureAlgorithm: signer.algorithm,
              });
          if (
            !verifyOwnedTransferV3Signature(signedOrder) ||
            signedOrder.owner_pubkey_hex !== senderPubkeyHex ||
            fastpayTransferOrderDigestV3(signedOrder.order) !== fastpayTransferOrderDigestV3(order)
          ) {
            await store.releaseObjectLease({ objectId: leased.objectId, objectVersion: leased.version, payoutId: id });
            throw new Error("fastpay_owner_signature_invalid");
          }
          const signedOrderBytes = Buffer.from(JSON.stringify(signedOrder), "utf8");
          try {
            validateFastPayOrderBounds(order, { signedOrderBytes, committeeSize, quorum: committeeQuorum });
          } catch (boundError) {
            await store.releaseObjectLease({ objectId: leased.objectId, objectVersion: leased.version, payoutId: id });
            throw boundError;
          }
          const orderHash = fastpayTransferOrderDigestV3(order);
          const recordToPersist = {
            payoutId: id,
            taskId: taskId || id,
            chainId: domain.chain_id,
            lane: "fastpay",
            status: "order_persisted",
            objectId: leased.objectId,
            objectVersion: Number(leased.version || 0),
            changeAtoms: finalChangeAtoms.toString(),
            nonce: order.nonce,
            orderHash,
            lockId: order.recovery.lock_id,
            order,
            signedOrder,
            signedOrderBytesHex: signedOrderBytes.toString("hex"),
            cid: artifact.cid,
            cidBinHex: artifact.cidBinHex,
            cekCommitmentHex: artifact.cekCommitmentHex,
            memo: artifact.memo,
            rawEnvelopeHex: artifact.rawEnvelopeBytes.toString("hex"),
            amountAtoms: payAtoms.toString(),
            feeAtoms: exactFee.toString(),
            recipientAccount,
            senderAccount,
            senderPubkeyHex,
            signatureAlgorithm: signer.algorithm,
            keyEpoch: signer.keyEpoch,
            badge: TASK_REWARD_BADGE_LABEL,
            pointerVersion: "v5",
            ...cancelledOrderHistory(existing),
          };
          if (typeof store.commitPreparedPayout === "function") {
            const committed = await store.commitPreparedPayout(id, recordToPersist, {
              pinOutbox: {
                cid: artifact.cid,
                rawEnvelopeHex: artifact.rawEnvelopeBytes.toString("hex"),
                taskId: taskId || id,
                schema: "pf.reward.v1",
              },
            });
            persisted = committed.payout;
          } else {
            persisted = await store.savePayout(id, recordToPersist);
          }
        }
        pinPromise = scheduleAsyncPin(
          Buffer.from(persisted.rawEnvelopeHex || artifact.rawEnvelopeBytes.toString("hex"), "hex"),
          persisted.cid || artifact.cid,
          { taskId: persisted.taskId || taskId || id, payoutId: id, schema: "pf.reward.v1" }
        );
      } catch (error) {
        if (error && error.submissionAttempted === undefined) error.submissionAttempted = false;
        throw error;
      }
    } else if (persisted.rawEnvelopeHex) {
      pinPromise = scheduleAsyncPin(Buffer.from(persisted.rawEnvelopeHex, "hex"), persisted.cid, {
        taskId: persisted.taskId,
        payoutId: id,
        schema: "pf.reward.v1",
      });
    }

    if (typeof queryFastPayOrder === "function" && persisted.status !== "order_persisted") {
      const checked = await queryFastPayOrder(persisted.orderHash, queryOpts(persisted)).catch(() => null);
      const checkedVerdict = await verifyChainResult(checked, persisted, "query");
      if (checkedVerdict.ok) {
        const receipt = buildConfirmedReceipt(
          persisted,
          { ...checked, certificateDigest: checkedVerdict.certificateDigest, certificateId: checkedVerdict.certificateId },
          "fastpay"
        );
        await persistConfirmed(id, persisted, receipt, extractPayoutChangeObjects(checked, persisted));
        if (awaitPin && pinPromise) await pinPromise;
        return { ...receipt, idempotentReplay: true, recoveredFromChain: true };
      }
    }

    if (typeof onPrepared === "function") {
      try {
        await onPrepared({
          orderHash: persisted.orderHash,
          lockId: persisted.lockId || "",
          cid: persisted.cid || "",
          recipientAccount: persisted.recipientAccount || recipientAccount,
          senderAccount: persisted.senderAccount || senderAccount,
          amountAtoms: persisted.amountAtoms || payAtoms.toString(),
        });
      } catch (error) {
        if (error && error.submissionAttempted === undefined) error.submissionAttempted = false;
        throw error;
      }
    }
    if (typeof store.claimSubmission === "function") {
      const claim = await store.claimSubmission(id);
      if (!claim.claimed) {
        if (claim.payout?.status === "confirmed") return replayReceipt(claim.payout);
        throw Object.assign(new Error(claim.reason === "fallback_unknown" ? "fastpay_fallback_outcome_unknown" : "fastpay_payout_in_progress"), {
          submissionAttempted: claim.reason === "fallback_unknown", retryable: claim.reason === "in_progress",
        });
      }
      persisted = claim.payout;
    } else {
      await store.savePayout(id, { ...persisted, status: "submitting" });
    }
    try {
      const submitted = await submitFastPayOrder({
        orderHash: persisted.orderHash,
        order: persisted.order,
        signedOrder: persisted.signedOrder,
        signedOrderBytes: Buffer.from(persisted.signedOrderBytesHex, "hex"),
      });
      const submitVerdict = await verifyChainResult(submitted, persisted, "submit");
      if (!submitVerdict.ok) throw unverifiedError(submitVerdict.reason);
      const receipt = buildConfirmedReceipt(
        persisted,
        { ...submitted, certificateDigest: submitVerdict.certificateDigest, certificateId: submitVerdict.certificateId },
        "fastpay"
      );
      await persistConfirmed(id, persisted, receipt, extractPayoutChangeObjects(submitted, persisted));
      if (awaitPin && pinPromise) await pinPromise;
      return { ...receipt, idempotentReplay: false };
    } catch (submitError) {
      await store.savePayout(id, { ...persisted, status: "submit_unknown", lastError: submitError?.message || "fastpay_submit_failed" });
      const statusCheck = typeof queryFastPayOrder === "function"
        ? await queryFastPayOrder(persisted.orderHash, queryOpts(persisted)).catch(() => null)
        : null;
      const statusVerdict = await verifyChainResult(statusCheck, persisted, "query");
      if (statusVerdict.ok) {
        const receipt = buildConfirmedReceipt(
          persisted,
          { ...statusCheck, certificateDigest: statusVerdict.certificateDigest, certificateId: statusVerdict.certificateId },
          "fastpay"
        );
        await persistConfirmed(id, persisted, receipt, extractPayoutChangeObjects(statusCheck, persisted));
        if (awaitPin && pinPromise) await pinPromise;
        return { ...receipt, idempotentReplay: false, recoveredFromChain: true };
      }
      const cancelled = isFastPayConsensusFallbackEnabled(env) && typeof submitConsensusFallback === "function"
        ? await provenLockCancellation(statusCheck, persisted)
        : null;
      if (cancelled) {
        const fallbackAttemptId = persisted.fallbackAttemptId || `fp_fb_${id}_${persisted.orderHash.slice(0, 24)}`;
        if (typeof store.beginConsensusFallback === "function") {
          persisted = await store.beginConsensusFallback({
            payoutId: id,
            record: persisted,
            objectId: persisted.objectId,
            objectVersion: persisted.objectVersion,
            recoveredObject: cancelled.recoveredObject,
            cancellationKind: cancelled.kind,
            fallbackAttemptId,
          });
        } else {
          await store.releaseObjectLease({ objectId: persisted.objectId, objectVersion: persisted.objectVersion, payoutId: id, replaceObject: cancelled.recoveredObject });
          persisted = await store.savePayout(id, { ...persisted, lane: "consensus_pft", status: "fallback_unknown", cancellation: cancelled.kind, fallbackAttemptId });
        }
        const fallbackRes = await submitConsensusFallback({
          payoutId: id,
          fallbackAttemptId: persisted.fallbackAttemptId || fallbackAttemptId,
          taskId: persisted.taskId,
          recipientAccount: persisted.recipientAccount,
          amountAtoms: persisted.amountAtoms,
          memo: persisted.memo,
          cid: persisted.cid,
          originalOrderHash: persisted.orderHash,
        });
        if (fallbackRes?.validated !== true || !isHexOfLength(fallbackRes?.txHash || "", 96) || fallbackRes?.ok === false) {
          throw unverifiedError("consensus_fallback_not_validated");
        }
        const receipt = {
          ok: true,
          verified: true,
          lane: "consensus_pft",
          txHash: fallbackRes.txHash,
          orderHash: persisted.orderHash,
          fallbackAttemptId: persisted.fallbackAttemptId || fallbackAttemptId,
          certificateDigest: "",
          cid: persisted.cid,
          memo: persisted.memo,
          badge: TASK_REWARD_BADGE_LABEL,
          pointerVersion: "v5",
          amountAtoms: persisted.amountAtoms,
          feeAtoms: String(fallbackRes.feeAtoms ?? persisted.feeAtoms),
          recipientAccount: persisted.recipientAccount,
          senderAccount: persisted.senderAccount,
          fallbackFromFastPay: true,
          fastpayLockCancellation: cancelled.kind,
        };
        await persistConfirmed(id, persisted, receipt, null);
        if (awaitPin && pinPromise) await pinPromise;
        return { ...receipt, idempotentReplay: false };
      }
      throw submitError;
    }
  }

  // Reconciles a persisted payout (especially `submit_unknown`) via `owned_certificate` /
  // `owned_fence_status` without minting a second order.
  async function reconcilePayout({ payoutId = "", orderHash = "" } = {}) {
    const id = safeText(payoutId, 180);
    const cleanHash = safeText(orderHash, 128).toLowerCase();
    if (!id && !cleanHash) return { ok: false, state: "not_found", receipt: null };
    const byId = id && typeof store.getPayout === "function" ? await store.getPayout(id) : null;
    const byHash = cleanHash && typeof store.getPayoutByOrderHash === "function"
      ? await store.getPayoutByOrderHash(cleanHash)
      : null;
    // Cross-check both identifiers when both are supplied so one task/issuance can never claim another's receipt.
    if (id && cleanHash) {
      if (byId && safeText(byId.orderHash, 128).toLowerCase() !== cleanHash) {
        return { ok: false, state: "identifier_mismatch", receipt: null };
      }
      if (byHash && safeText(byHash.payoutId, 180) !== id) {
        return { ok: false, state: "identifier_mismatch", receipt: null };
      }
      if (!byId || !byHash || byId.payoutId !== byHash.payoutId) {
        return { ok: false, state: "not_found", receipt: null };
      }
    }
    const persisted = byId || byHash;
    if (!persisted) return { ok: false, state: "not_found", receipt: null };
    if (persisted.status === "confirmed") {
      return { ok: true, state: "confirmed", alreadyConfirmed: true, receipt: persisted.receipt || null };
    }
    if (persisted.status === "cancelled") {
      return { ok: true, state: "cancelled", alreadyCancelled: true, cancellation: persisted.cancellation || null, payout: persisted };
    }
    if (persisted.status === "fallback_unknown") {
      return { ok: false, state: "fallback_unknown", reason: "consensus_fallback_pending", payout: persisted };
    }
    if (persisted.status === "submitting" && !(submissionAbandoned(persisted) && await cancellationFromOrderFate(readOrderFate, persisted))) {
      return { ok: false, state: "submitting", reason: "payout_in_progress", payout: persisted };
    }
    if (typeof queryFastPayOrder !== "function") {
      return { ok: false, state: "query_unavailable", payout: persisted };
    }
    const checked = await queryFastPayOrder(persisted.orderHash, queryOpts(persisted)).catch(() => null);
    const verdict = await verifyChainResult(checked, persisted, "query");
    if (verdict.ok) {
      const receipt = buildConfirmedReceipt(persisted, { ...checked, certificateDigest: verdict.certificateDigest, certificateId: verdict.certificateId }, "fastpay");
      const committed = await persistConfirmed(persisted.payoutId, persisted, receipt, extractPayoutChangeObjects(checked, persisted), true);
      if (committed?.status === "cancelled") {
        return { ok: true, state: "cancelled", alreadyCancelled: true, cancellation: committed.cancellation || null, payout: committed };
      }
      return { ok: true, state: "confirmed", recoveredFromChain: true, receipt: committed?.receipt || receipt };
    }
    const cancelled = await provenLockCancellation(checked, persisted) || await cancellationFromOrderFate(readOrderFate, persisted);
    if (cancelled) {
      let updatedPayout = persisted;
      if (typeof store.cancelPayout === "function") {
        updatedPayout = await store.cancelPayout({
          payoutId: persisted.payoutId, record: persisted, objectId: persisted.objectId,
          objectVersion: persisted.objectVersion, recoveredObject: cancelled.recoveredObject || null, cancellationKind: cancelled.kind,
        });
      } else {
        if (typeof store.releaseObjectLease === "function") {
          await store.releaseObjectLease({ objectId: persisted.objectId, objectVersion: persisted.objectVersion, payoutId: persisted.payoutId, replaceObject: cancelled.recoveredObject || null });
        }
        if (typeof store.savePayout === "function") {
          updatedPayout = await store.savePayout(persisted.payoutId, { ...persisted, status: "cancelled", cancellation: cancelled.kind });
        }
      }
      if (updatedPayout?.status === "confirmed") {
        return { ok: true, state: "confirmed", alreadyConfirmed: true, receipt: updatedPayout.receipt || null };
      }
      // The store cancels only the row that still holds this order. Any other answer is not a cancellation.
      if (updatedPayout?.status !== "cancelled" || updatedPayout.orderHash !== persisted.orderHash) {
        return { ok: false, state: updatedPayout?.status || "not_found", reason: "payout_superseded", payout: updatedPayout };
      }
      return { ok: true, state: "cancelled", cancellation: cancelled, payout: updatedPayout };
    }
    return { ok: false, state: persisted.status || "submit_unknown", reason: verdict.reason, payout: persisted };
  }

  return {
    chainId,
    senderAccount,
    senderPubkeyHex,
    signatureAlgorithm: signer.algorithm,
    keyEpoch: signer.keyEpoch,
    isOptionD: signer.isOptionD,
    serviceXWingPublicKey,
    store,
    queryFastPayOrder: typeof queryFastPayOrder === "function" ? queryFastPayOrder : null,
    verifyFastPayCertificate: typeof verifyFastPayCertificate === "function" ? verifyFastPayCertificate : null,
    signTransition: ({ payload, role = "pf_reward_authority", transition = "rewarded" } = {}) =>
      signFastPayRewardTransition({
        payload,
        role,
        transition,
        signer: payoutSigner,
        payoutAccount: senderAccount,
        keyEpoch: signer.keyEpoch,
      }),
    executePayout,
    reconcilePayout,
    listPayoutObjects: typeof listPayoutObjects === "function" ? listPayoutObjects : null,
  };
}

export function assertVerifiedFastPayReceipt(receipt = {}) {
  const digestOk =
    receipt?.lane === "fastpay" &&
    isLowerHexOfLength(receipt.certificateDigest || "", 96) &&
    isLowerHexOfLength(receipt.orderHash || "", 96);
  const fallbackOk = receipt?.lane === "consensus_pft" && isHexOfLength(receipt.txHash || "", 96);
  if (receipt?.ok !== true || receipt?.verified !== true || !(digestOk || fallbackOk)) {
    const error = new Error("fastpay_receipt_not_verified");
    error.submissionAttempted = true;
    throw error;
  }
  return receipt;
}

function buildConfirmedReceipt(persisted, chainRes = {}, lane = "fastpay") {
  const certificateId = safeText(chainRes.certificateId || chainRes.certificate_id, 128).toLowerCase();
  return {
    ok: true,
    verified: true,
    lane,
    chainId: persisted.chainId || DEFAULT_FASTPAY_CHAIN_ID,
    txHash: persisted.orderHash,
    orderHash: persisted.orderHash,
    certificateDigest: safeText(chainRes.certificateDigest || chainRes.certificate_digest, 128),
    ...(isCertificateIdHex(certificateId) ? { certificateId } : {}),
    fastpayLockId: safeText(chainRes.lockId || chainRes.fastpay_lock_id || persisted.lockId, 128),
    blockHeight: Number(chainRes.blockHeight || chainRes.block_height || 0),
    cid: persisted.cid,
    cekCommitmentHex: persisted.cekCommitmentHex || "",
    memo: persisted.memo,
    badge: TASK_REWARD_BADGE_LABEL,
    pointerVersion: "v5",
    amountAtoms: persisted.amountAtoms,
    feeAtoms: persisted.feeAtoms,
    recipientAccount: persisted.recipientAccount,
    senderAccount: persisted.senderAccount,
    senderPubkeyHex: persisted.senderPubkeyHex,
    signatureAlgorithm: persisted.signatureAlgorithm || SIGNATURE_ALGORITHM.ML_DSA_87,
    keyEpoch: persisted.keyEpoch || 0,
  };
}

export function normalizeUnifiedRewardHistoryRow(row = {}, { officialPayoutPubkeyHex = "", officialPayoutAccount = "" } = {}) {
  const memos = Array.isArray(row.memos) ? row.memos : Array.isArray(row.tx?.Memos) ? row.tx.Memos : [];
  let decodedPointer = null;
  for (const memo of memos) {
    const parsed = decodeAnyPointerMemo(memo);
    if (parsed) {
      decodedPointer = parsed;
      break;
    }
  }

  const isFastPay =
    row.lane === "fastpay" ||
    row.batch_kind === "fastpay" ||
    row.transaction_kind === "owned_transfer_v3" ||
    (!row.lane && Boolean(row.order_hash || row.orderHash));
  const pointerVersion = row.pointerVersion || row.pointer_version || decodedPointer?.version || (isFastPay ? "v5" : "v4");
  const orderHash = safeText(row.order_hash || row.orderHash, 128);
  const txHash = safeText(row.tx_id || row.txHash || row.tx_hash || orderHash, 128);
  const cid = safeText(row.cid || decodedPointer?.cid, 200);
  const taskId = safeText(row.taskId || row.task_id || decodedPointer?.taskId, 180);

  let badge = null;
  if (row.rawEnvelopeBytes) {
    badge = classifyRewardBadge({
      rawEnvelopeBytes: row.rawEnvelopeBytes,
      txSignerAccount: row.from || row.senderAccount || "",
      officialPayoutPubkeyHex,
      officialPayoutAccount,
    });
  } else if (isFastPay && decodedPointer?.kind === CONTENT_KIND.REWARD) {
    badge = { badge: "Private message", verified: false };
  }

  const amountAtoms = row.amountAtoms ?? row.amount_atoms ?? row.amount ?? row.deliveredDrops ?? "0";

  return {
    id: isFastPay ? orderHash || txHash : txHash,
    txHash,
    orderHash: orderHash || null,
    certificateDigest: safeText(row.certificate_digest || row.certificateDigest, 128) || null,
    lane: isFastPay ? "fastpay" : row.lane || "legacy_pftl_v4",
    pointerVersion,
    taskId,
    cid,
    from: safeText(row.from || row.account || row.senderAccount, 120),
    to: safeText(row.to || row.destination || row.recipientAccount, 120),
    amountAtoms: String(amountAtoms),
    amountPft: Number((Number(amountAtoms) / Number(PFT_ATOMS_PER_PFT)).toFixed(6)),
    feeAtoms: String(row.fee ?? row.feeAtoms ?? row.feeDrops ?? "0"),
    blockHeight: Number(row.block_height ?? row.blockHeight ?? row.ledgerIndex ?? 0),
    timestamp: row.timestamp || row.closeTime || row.observedAt || null,
    badge: badge?.badge || (decodedPointer?.kind === CONTENT_KIND.REWARD && pointerVersion === "v4" ? "Legacy task reward" : null),
    badgeVerified: Boolean(badge?.verified),
    pointer: decodedPointer,
  };
}

export function readUnifiedRewardHistory({
  fastpayRows = [],
  legacyRows = [],
  officialPayoutPubkeyHex = "",
  officialPayoutAccount = "",
} = {}) {
  const seen = new Set();
  const merged = [];
  for (const raw of [...(Array.isArray(fastpayRows) ? fastpayRows : []), ...(Array.isArray(legacyRows) ? legacyRows : [])]) {
    const normalized = normalizeUnifiedRewardHistoryRow(raw, {
      officialPayoutPubkeyHex,
      officialPayoutAccount,
    });
    const key = normalized.orderHash || normalized.txHash;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    merged.push(normalized);
  }
  merged.sort((a, b) => {
    const timeDiff = Date.parse(b.timestamp || 0) - Date.parse(a.timestamp || 0);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return (b.blockHeight || 0) - (a.blockHeight || 0);
  });
  return merged;
}

export { decodeRewardNotice, PAYMENT_LANE };
