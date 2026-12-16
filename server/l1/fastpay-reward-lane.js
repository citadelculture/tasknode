import { NETWORK_MODES } from "./account-network-mode.js";
import {
  DEFAULT_FASTPAY_CHAIN_ID,
  isFastPayPayoutsEnabled,
  isL1Address,
  isL1OnlyMode,
  isOptionDAddress,
  safeText,
} from "./fastpay-order.js";
import { resolveFastPayRecipient } from "./fastpay-config.js";
import { assertVerifiedFastPayReceipt, signFastPayRewardTransition } from "./fastpay-payout.js";
import {
  reconcileDailyAirdropViaFastPay,
  resolveDailyAirdropFastPayDriver,
} from "./fastpay-daily-airdrop.js";

function safeObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function extractPersistedTaskL1Chain(row = {}) {
  const meta = safeObject(row?.metadata_json);
  const chain = safeText(
    row?.chain_id || row?.chain || meta.chain_id || meta.chainId || meta.chain,
    80
  ).toLowerCase();
  if (chain === DEFAULT_FASTPAY_CHAIN_ID || chain.startsWith("postfiat-")) return chain;
  return "";
}

// Select the task reward lane strictly from the task's immutable persisted chain/wallet,
// never from the account's current mutable network_mode toggle (GLM P0-2 / Codex P1-7).
export function isTaskOnL1Lane(row = {}) {
  const subjectWallet = safeText(row?.subject_wallet, 120);
  if (isOptionDAddress(subjectWallet) || isL1Address(subjectWallet)) return true;
  const meta = safeObject(row?.metadata_json);
  const persistedNetworkMode = safeText(
    row?.network_mode || meta.network_mode || meta.networkMode || meta.origin_network_mode,
    40
  ).toLowerCase();
  if (persistedNetworkMode === NETWORK_MODES.L1_TESTNET_1) return true;
  if (extractPersistedTaskL1Chain(row)) return true;
  if (safeText(meta.protocol, 60).toLowerCase() === "pf.msg.v1") return true;
  const guard = safeObject(meta.reward_payment_guard);
  if (safeText(guard?.lane, 40).toLowerCase() === "fastpay" || safeText(guard?.order_hash, 128)) return true;
  return false;
}

export async function resolveTaskRewardPayoutLane({
  row,
  fastpayDriver = null,
  env = process.env,
  getLinkedL1WalletFn = undefined,
  findLinkedL1WalletOwnerFn = undefined,
} = {}) {
  const l1Only = isL1OnlyMode(env);
  const taskIsL1 = isTaskOnL1Lane(row);
  const persistedChain = extractPersistedTaskL1Chain(row);
  const fastpayEnabled = isFastPayPayoutsEnabled(env);
  if (!taskIsL1 && l1Only) {
    const code = "legacy_task_blocked_in_l1_only_mode";
    throw Object.assign(new Error(code), {
      code,
      status: 409,
      submissionAttempted: false,
      actionRequired: "Legacy XRPL tasks cannot be settled on L1 when TASKNODE_L1_ONLY=true.",
    });
  }
  const effectiveL1 = taskIsL1;
  if (effectiveL1 && !fastpayDriver) {
    const code = l1Only
      ? "fastpay_driver_required_in_l1_only_mode"
      : "fastpay_driver_required_for_l1_account";
    throw Object.assign(new Error(code), {
      code,
      status: 409,
      submissionAttempted: false,
      actionRequired: "Configure the Option D FastPay payout driver before settling L1 rewards.",
    });
  }
  if (effectiveL1 && persistedChain && fastpayDriver?.chainId && persistedChain !== fastpayDriver.chainId.toLowerCase()) {
    const code = "fastpay_task_chain_mismatch";
    throw Object.assign(new Error(`${code}:${persistedChain}:${fastpayDriver.chainId}`), {
      code,
      status: 409,
      submissionAttempted: false,
    });
  }
  const targetChainId = persistedChain || fastpayDriver?.chainId || DEFAULT_FASTPAY_CHAIN_ID;
  const fastpayRecipient = (effectiveL1 || (fastpayEnabled && isL1Address(row.subject_wallet)))
    ? await resolveFastPayRecipient({
        row,
        accountId: row.account_id,
        walletAddress: row.subject_wallet,
        chainId: targetChainId,
        env,
        rpc: fastpayDriver?.rpc || null,
        ...(getLinkedL1WalletFn ? { getLinkedL1WalletFn } : {}),
        ...(findLinkedL1WalletOwnerFn ? { findLinkedL1WalletOwnerFn } : {}),
      })
    : { recipientAccount: "", recipientPubkeyHex: "", recipientXWingPublicKey: null, serviceXWingPublicKey: null };
  const useFastPay = Boolean(
    (effectiveL1 || fastpayEnabled) &&
    fastpayDriver &&
    isL1Address(fastpayRecipient.recipientAccount)
  );
  if (effectiveL1 && !useFastPay) {
    const code = "fastpay_l1_recipient_wallet_required";
    throw Object.assign(new Error(code), {
      code,
      status: 409,
      submissionAttempted: false,
      actionRequired: `Link an Option D ${targetChainId} wallet in the Wallet tab before receiving L1 task rewards.`,
    });
  }
  return { l1Only, taskIsL1, effectiveL1, useFastPay, fastpayRecipient };
}

export async function tryReconcileSubmitUnknownFastPayReward({
  row,
  workerName,
  existingPaymentGuard,
  fastpayDriver,
  acquireReviewPublicationLockFn = null,
  releaseReviewPublicationLockFn = null,
  publicationLockPublishedRefFn = null,
  updateRewardPaymentGuardFn,
  markRewardPaymentSubmittedFn,
  directWriteReviewTransitionFn,
  markReviewPublicationPublishedFn,
  markWorkerPublishedFn,
  logger = console,
} = {}) {
  const orderHash = safeText(existingPaymentGuard?.order_hash, 128);
  if (typeof fastpayDriver?.reconcilePayout !== "function") return null;
  const reconciled = await fastpayDriver.reconcilePayout({
    payoutId: row.task_id,
    ...(orderHash ? { orderHash } : {}),
  });
  if (reconciled?.ok && reconciled.state === "cancelled") {
    const cancellationKind = safeText(
      typeof reconciled.cancellation === "string" ? reconciled.cancellation : reconciled.cancellation?.kind,
      80
    ) || "cancelled";
    await updateRewardPaymentGuardFn({
      taskId: row.task_id,
      patch: {
        fastpay_lock_cancelled: true,
        fastpay_cancellation_kind: cancellationKind,
      },
    }).catch(() => null);
    logger.info?.("task_reward_submit_unknown_cancelled", {
      taskId: row.task_id,
      orderHash: orderHash || safeText(reconciled.payout?.orderHash, 128),
      cancellationKind,
    });
    return null;
  }
  if (!reconciled?.ok || reconciled.state !== "confirmed" || !reconciled.receipt) {
    return null;
  }
  assertVerifiedFastPayReceipt(reconciled.receipt);
  const recoveredReward = {
    cid: reconciled.receipt.cid || safeText(existingPaymentGuard.cid, 240),
    txHash: reconciled.receipt.lane === "consensus_pft" ? reconciled.receipt.txHash : reconciled.receipt.orderHash,
    orderHash: reconciled.receipt.orderHash,
    certificateDigest: reconciled.receipt.certificateDigest || "",
    lane: reconciled.receipt.lane,
    pointerVersion: reconciled.receipt.pointerVersion || "v5",
    badge: reconciled.receipt.badge || "Task reward",
    ledgerIndex: reconciled.receipt.blockHeight || 0,
    engineResult: reconciled.receipt.lane === "fastpay" ? "fastpay_certified" : "consensus_validated",
  };
  if (!safeText(recoveredReward.txHash, 240)) {
    throw new Error("task_reward_empty_tx_hash");
  }
  // Always derive recorded reward_pft from exact cryptographically certified receipt atoms first.
  const receiptAtoms = BigInt(reconciled.receipt.amountAtoms || 0);
  const derivedRewardPft = receiptAtoms > 0n
    ? `${(receiptAtoms / 1_000_000n).toString()}.${(receiptAtoms % 1_000_000n).toString().padStart(6, "0").slice(0, 2)}`
    : "";
  const guardRewardPft = safeText(existingPaymentGuard?.reward_pft, 40);
  const resolvedRewardPft = derivedRewardPft || guardRewardPft;
  if (!resolvedRewardPft) {
    throw new Error("task_reward_reconciled_amount_missing");
  }

  let publicationLock = null;
  if (typeof acquireReviewPublicationLockFn === "function") {
    publicationLock = await acquireReviewPublicationLockFn({
      taskId: row.task_id,
      workerName,
      metadata: {
        phase: "reward_scoring",
        source: "fastpay_submit_unknown_reconciled",
        subject_wallet: row.subject_wallet,
        order_hash: recoveredReward.orderHash,
      },
    });
    if (!publicationLock?.acquired) {
      const publishedRef = typeof publicationLockPublishedRefFn === "function"
        ? publicationLockPublishedRefFn(publicationLock?.row)
        : null;
      if (publishedRef) {
        await markWorkerPublishedFn({ taskId: row.task_id, workerName, published: publishedRef });
      }
      return { ok: true, taskId: row.task_id, skipped: true, reason: "reward_scoring_publication_lock_exists" };
    }
  }

  try {
    const baseRecoveredPayload = {
      schema: "pf.reward.v1",
      task_id: row.task_id,
      subject_wallet: row.subject_wallet,
      cid: recoveredReward.cid,
      tx_hash: recoveredReward.txHash,
      order_hash: recoveredReward.orderHash,
      certificate_digest: recoveredReward.certificateDigest,
      payment_lane: recoveredReward.lane,
      pointer_version: recoveredReward.pointerVersion,
      explorer_badge: recoveredReward.badge,
      reward_pft: resolvedRewardPft,
      ...(receiptAtoms > 0n ? { amount_atoms: receiptAtoms.toString() } : {}),
    };
    const rewardSignature = typeof fastpayDriver?.signTransition === "function"
      ? fastpayDriver.signTransition({
          payload: baseRecoveredPayload,
          role: "pf_reward_authority",
          transition: "rewarded",
        })
      : signFastPayRewardTransition({
          payload: baseRecoveredPayload,
          role: "pf_reward_authority",
          transition: "rewarded",
          payoutAccount: fastpayDriver?.senderAccount || "",
          keyEpoch: fastpayDriver?.keyEpoch || 1,
        });
    await updateRewardPaymentGuardFn({
      taskId: row.task_id,
      patch: {
        lane: recoveredReward.lane,
        order_hash: recoveredReward.orderHash,
        certificate_digest: recoveredReward.certificateDigest,
        pointer_version: recoveredReward.pointerVersion,
        explorer_badge: recoveredReward.badge,
        reward_pft: resolvedRewardPft,
      },
    });
    await markRewardPaymentSubmittedFn({ taskId: row.task_id, reward: recoveredReward });
    const recordedRecovered = await directWriteReviewTransitionFn({
      row,
      transition: "rewarded",
      payload: {
        ...baseRecoveredPayload,
        transition_signatures: rewardSignature ? [rewardSignature] : [],
      },
      sourceTxHash: recoveredReward.txHash,
      sourceCid: recoveredReward.cid,
      metadata: {
        phase: "reward_scoring",
        workerName,
        reconciled_from_submit_unknown: true,
        order_hash: recoveredReward.orderHash,
        payment_lane: recoveredReward.lane,
      },
    });
    const publishedRef = {
      txHash: recoveredReward.txHash,
      cid: recoveredReward.cid,
      signature: rewardSignature,
      directWriteTxHash: recordedRecovered?.event?.sourceTxHash || recoveredReward.txHash,
      directWriteCid: recordedRecovered?.event?.sourceCid || recoveredReward.cid,
    };
    await markReviewPublicationPublishedFn({
      taskId: row.task_id,
      workerName,
      published: publishedRef,
      metadata: { source: "fastpay_submit_unknown_reconciled", reward_tx_hash: recoveredReward.txHash },
    });
    await markWorkerPublishedFn({ taskId: row.task_id, workerName, published: publishedRef });
    logger.info?.("task_reward_submit_unknown_reconciled", {
      taskId: row.task_id,
      orderHash: recoveredReward.orderHash,
      certificateDigest: recoveredReward.certificateDigest,
    });
    return { ok: true, taskId: row.task_id, reconciled: true, reward: recoveredReward };
  } catch (error) {
    if (publicationLock?.acquired && typeof releaseReviewPublicationLockFn === "function") {
      await releaseReviewPublicationLockFn({ taskId: row.task_id, workerName }).catch(() => null);
    }
    throw error;
  }
}

export async function executeTaskRewardFastPayPayout({
  row,
  fastpayDriver,
  fastpayRecipient,
  rewardAmountDrops,
  summary = "Task Node reward payout",
  taskIsL1 = false,
  updateRewardPaymentGuardFn,
} = {}) {
  const fastpayReceipt = await fastpayDriver.executePayout({
    payoutId: row.task_id,
    taskId: row.task_id,
    recipientAccount: fastpayRecipient.recipientAccount,
    recipientPubkeyHex: fastpayRecipient.recipientPubkeyHex,
    recipientXWingPublicKey: fastpayRecipient.recipientXWingPublicKey,
    serviceXWingPublicKey: fastpayRecipient.serviceXWingPublicKey || null,
    amountAtoms: rewardAmountDrops,
    summary: summary || "Task Node reward payout",
    allowPerAccountOptIn: taskIsL1,
    onPrepared: ({ orderHash, lockId, cid }) => updateRewardPaymentGuardFn({
      taskId: row.task_id,
      patch: {
        lane: "fastpay",
        order_hash: orderHash,
        fastpay_lock_id: lockId,
        cid: cid || "",
        recipient_account: fastpayRecipient.recipientAccount,
        amount_atoms: rewardAmountDrops,
      },
    }),
  });
  // Paid only on a verified certificate (or a validated fallback); anything else is submit_unknown.
  assertVerifiedFastPayReceipt(fastpayReceipt);
  await updateRewardPaymentGuardFn({
    taskId: row.task_id,
    patch: {
      lane: fastpayReceipt.lane,
      order_hash: fastpayReceipt.orderHash,
      certificate_digest: fastpayReceipt.certificateDigest || "",
      pointer_version: fastpayReceipt.pointerVersion || "v5",
      explorer_badge: fastpayReceipt.badge || "Task reward",
    },
  });
  return {
    cid: fastpayReceipt.cid,
    txHash: fastpayReceipt.lane === "consensus_pft" ? fastpayReceipt.txHash : fastpayReceipt.orderHash,
    orderHash: fastpayReceipt.orderHash,
    certificateDigest: fastpayReceipt.certificateDigest || "",
    lane: fastpayReceipt.lane,
    pointerVersion: fastpayReceipt.pointerVersion || "v5",
    badge: fastpayReceipt.badge || "Task reward",
    ledgerIndex: fastpayReceipt.blockHeight || 0,
    engineResult: fastpayReceipt.lane === "fastpay" ? "fastpay_certified" : "consensus_validated",
  };
}

export async function reconcileDailyAirdropViaFastPayDriver({
  row,
  status,
  env = process.env,
  fastpayDriver = undefined,
  queryFastPayOrder = null,
  verifyFastPayCertificate = undefined,
  markIssuanceSubmitted,
  updateReconciliationJson,
  normalizeIssuance,
} = {}) {
  const activeDriver = fastpayDriver !== undefined
    ? fastpayDriver
    : (queryFastPayOrder ? null : resolveDailyAirdropFastPayDriver({ env }));
  const orderHash = safeText(row.signed_tx_hash || row.tx_hash, 128).toLowerCase();
  if (
    activeDriver
    && typeof activeDriver.reconcilePayout === "function"
    && !queryFastPayOrder
    && !verifyFastPayCertificate
    && orderHash
  ) {
    // Do NOT swallow durable store confirmation errors into a bypass path.
    const driverRec = await activeDriver.reconcilePayout({ payoutId: row.id, orderHash });
    if (driverRec?.ok && driverRec.state === "confirmed" && driverRec.receipt) {
      const receipt = assertVerifiedFastPayReceipt(driverRec.receipt);
      const actualLane = receipt.lane || "fastpay";
      const actualTxHash = actualLane === "consensus_pft" ? receipt.txHash : receipt.orderHash;
      const updated = await markIssuanceSubmitted({
        issuanceId: row.id,
        cid: receipt.cid || row.source_cid || "",
        digest: row.payload_digest || "",
        txHash: actualTxHash,
        ledgerIndex: Number(receipt.blockHeight || 0) || null,
      });
      const reconciliation = {
        status: "found_submitted",
        lane: actualLane,
        checkedAt: new Date().toISOString(),
        orderHash: receipt.orderHash,
        txHash: actualTxHash,
        certificateDigest: receipt.certificateDigest || "",
        lockId: receipt.fastpayLockId || "",
        blockHeight: Number(receipt.blockHeight || 0) || null,
        cid: receipt.cid || row.source_cid || "",
      };
      await updateReconciliationJson(row.id, reconciliation);
      return {
        ok: true,
        found: true,
        lane: actualLane,
        orderHash: receipt.orderHash,
        txHash: actualTxHash,
        certificateDigest: receipt.certificateDigest || "",
        issuance: updated,
        reconciliation,
      };
    }
    if (driverRec && driverRec.state !== "not_found") {
      const reconciliation = {
        status: driverRec.state || "not_found",
        lane: "fastpay",
        checkedAt: new Date().toISOString(),
        orderHash,
        reason: safeText(driverRec.reason, 160),
        runId: row.run_id,
        issuanceId: row.id,
      };
      await updateReconciliationJson(row.id, reconciliation);
      return { ok: true, found: false, lane: "fastpay", orderHash, status, issuance: normalizeIssuance(row), reconciliation };
    }
  }
  let persistedLockId = safeText(row.reconciliation_json?.lockId || row.reconciliation_json?.fastpay_lock_id, 128).toLowerCase();
  if (!persistedLockId && activeDriver?.store && typeof activeDriver.store.getPayout === "function") {
    const persistedPayout = await Promise.resolve()
      .then(() => activeDriver.store.getPayout(row.id))
      .catch(() => null);
    persistedLockId = safeText(persistedPayout?.lockId, 128).toLowerCase();
  }
  const baseQueryFn = queryFastPayOrder || activeDriver?.queryFastPayOrder || null;
  const wrappedQueryFn = baseQueryFn
    ? (hash, opts = {}) => baseQueryFn(hash, { ...opts, lockId: opts?.lockId || persistedLockId || "" })
    : null;
  const effectiveVerifyFn = verifyFastPayCertificate || activeDriver?.verifyFastPayCertificate || undefined;
  return reconcileDailyAirdropViaFastPay({
    row,
    status,
    env,
    queryFastPayOrder: wrappedQueryFn,
    ...(effectiveVerifyFn ? { verifyFastPayCertificate: effectiveVerifyFn } : {}),
    markIssuanceSubmitted,
    updateReconciliationJson,
    normalizeIssuance,
  });
}
