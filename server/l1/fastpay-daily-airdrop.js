import {
  DEFAULT_FASTPAY_CHAIN_ID,
  isFastPayPayoutsEnabled,
  isL1Address,
  isL1OnlyMode,
  isLowerHexOfLength,
  safeText,
} from "./fastpay-order.js";
import { assertVerifiedFastPayReceipt } from "./fastpay-payout.js";
import {
  createConfiguredFastPayDriver,
  queryL1FastPayOrderStatus,
  resolveFastPayRecipient,
  verifyOptionDFastPayCertificate,
} from "./fastpay-config.js";

export function resolveDailyAirdropFastPayDriver({ fastpayDriver = undefined, env = process.env } = {}) {
  if (fastpayDriver !== undefined) return fastpayDriver;
  return createConfiguredFastPayDriver(env);
}

export function shouldUseDailyAirdropFastPay({ recipientWallet = "", fastpayDriver = null, accountOnL1 = false, env = process.env } = {}) {
  if (isL1OnlyMode(env) || accountOnL1) return true;
  if (!isFastPayPayoutsEnabled(env) || !fastpayDriver) return false;
  return isL1Address(recipientWallet);
}

export function isFastPayAirdropRow(row = {}, env = process.env, { accountOnL1 = false } = {}) {
  if (isL1OnlyMode(env) || accountOnL1) return true;
  if (isL1Address(row.recipient_wallet) || isL1Address(row.source_wallet)) return true;
  const candidateHash = safeText(row.signed_tx_hash || row.tx_hash, 128).toLowerCase();
  return isLowerHexOfLength(candidateHash, 96);
}

export async function issueDailyAirdropViaFastPay({
  claim,
  accountId,
  amountPft,
  recipientWallet,
  payload,
  fastpayDriver,
  env = process.env,
  markIssuanceSubmitting,
  markIssuanceSubmitted,
  recordUserObservabilityEvent,
  pftToDrops,
  sha256,
  getLinkedL1WalletFn,
  findLinkedL1WalletOwnerFn,
  accountOnL1 = false,
} = {}) {
  if (!fastpayDriver) {
    const error = new Error("daily_airdrop_fastpay_driver_required");
    error.submissionAttempted = false;
    throw error;
  }
  const snapshotRecipient = claim?.run?.input_snapshot?.airdrop_recipient || {};
  const recipient = await resolveFastPayRecipient({
    row: {
      account_id: claim.run.account_id || accountId,
      subject_wallet: recipientWallet,
      l1_recipient_account: snapshotRecipient.l1_address || snapshotRecipient.l1Address || "",
      l1_recipient_pubkey_hex: snapshotRecipient.everyday_pubkey_hex || snapshotRecipient.everydayPubkeyHex || "",
      recipient_xwing_public_key: snapshotRecipient.xwing_pubkey_hex || snapshotRecipient.xwingPubkeyHex || "",
      service_xwing_public_key: snapshotRecipient.service_xwing_pubkey_hex || "",
    },
    chainId: fastpayDriver.chainId || DEFAULT_FASTPAY_CHAIN_ID,
    env,
    ...(getLinkedL1WalletFn ? { getLinkedL1WalletFn } : {}),
    ...(findLinkedL1WalletOwnerFn ? { findLinkedL1WalletOwnerFn } : {}),
  });
  if (!isL1Address(recipient.recipientAccount)) {
    const error = Object.assign(new Error("daily_airdrop_l1_wallet_required"), {
      code: "daily_airdrop_l1_wallet_required",
      status: 409,
      submissionAttempted: false,
      actionRequired: `Link an Option D ${fastpayDriver.chainId || DEFAULT_FASTPAY_CHAIN_ID} wallet in the Wallet tab before receiving L1 daily airdrops.`,
    });
    throw error;
  }
  const payloadDigest = `sha256:${sha256(payload)}`;
  const amountAtoms = pftToDrops(amountPft);
  const fastpayReceipt = await fastpayDriver.executePayout({
    payoutId: claim.issuance.id,
    taskId: claim.run.id,
    recipientAccount: recipient.recipientAccount,
    recipientPubkeyHex: recipient.recipientPubkeyHex,
    recipientXWingPublicKey: recipient.recipientXWingPublicKey,
    serviceXWingPublicKey: recipient.serviceXWingPublicKey,
    amountAtoms,
    summary: safeText(claim.run.what_raised_today || "Post Fiat daily airdrop payout", 500),
    allowPerAccountOptIn: Boolean(accountOnL1),
    onPrepared: async ({ orderHash, cid }) => {
      await markIssuanceSubmitting({
        issuanceId: claim.issuance.id,
        signedTxHash: orderHash,
        attemptCount: claim.issuance.attempt_count,
        cid: cid || "",
        digest: payloadDigest,
      });
    },
  });
  assertVerifiedFastPayReceipt(fastpayReceipt);
  const finalTxHash = fastpayReceipt.lane === "consensus_pft" ? fastpayReceipt.txHash : fastpayReceipt.orderHash;
  const issuance = await markIssuanceSubmitted({
    issuanceId: claim.issuance.id,
    cid: fastpayReceipt.cid,
    digest: payloadDigest,
    txHash: finalTxHash,
    ledgerIndex: fastpayReceipt.blockHeight || null,
  });
  if (typeof recordUserObservabilityEvent === "function") {
    await recordUserObservabilityEvent({
      eventType: "user.profile.daily_airdrop_issued",
      accountId: claim.run.account_id || accountId,
      walletAddress: recipient.recipientAccount,
      walletScope: "recipient_wallet",
      txHash: finalTxHash,
      cid: fastpayReceipt.cid || "",
      sourceSurface: "profile",
      sourceRoute: "server/profile-daily-airdrop-issuance.js::issueLatestDailyAirdrop",
      resultStatus: "submitted",
      reasonCode: "daily_airdrop_issuance_fastpay",
      metadata: {
        runId: claim.run.id,
        issuanceId: claim.issuance.id,
        sourceWallet: fastpayDriver.senderAccount,
        payloadDigest,
        orderHash: fastpayReceipt.orderHash,
        certificateDigest: fastpayReceipt.certificateDigest || "",
        lane: fastpayReceipt.lane,
        pointerVersion: fastpayReceipt.pointerVersion || "v5",
        ledgerIndex: fastpayReceipt.blockHeight || null,
        alreadySubmitted: false,
      },
      metrics: { amountPft },
    }).catch(() => {});
  }
  return {
    ok: true,
    alreadySubmitted: false,
    lane: fastpayReceipt.lane,
    orderHash: fastpayReceipt.orderHash,
    certificateDigest: fastpayReceipt.certificateDigest || "",
    runId: claim.run.id,
    issuance,
    payload,
    fastpayReceipt,
  };
}

export async function reconcileDailyAirdropViaFastPay({
  row,
  status,
  env = process.env,
  queryFastPayOrder = null,
  verifyFastPayCertificate = verifyOptionDFastPayCertificate,
  markIssuanceSubmitted,
  updateReconciliationJson,
  normalizeIssuance,
} = {}) {
  const orderHash = safeText(row.signed_tx_hash || row.tx_hash, 128).toLowerCase();
  if (!isLowerHexOfLength(orderHash, 96)) {
    const reconciliation = {
      status: "fastpay_order_hash_missing",
      lane: "fastpay",
      checkedAt: new Date().toISOString(),
      runId: row.run_id,
      issuanceId: row.id,
    };
    if (typeof updateReconciliationJson === "function") {
      await updateReconciliationJson(row.id, reconciliation);
    }
    return { ok: true, found: false, lane: "fastpay", status, issuance: normalizeIssuance(row), reconciliation };
  }
  const chainRes = typeof queryFastPayOrder === "function"
    ? await queryFastPayOrder(orderHash, { lockId: "" })
    : await queryL1FastPayOrderStatus({ orderHash, env });
  const answeredHash = safeText(chainRes?.orderHash || chainRes?.order_hash || chainRes?.txHash, 128).toLowerCase();
  const certDigest = safeText(chainRes?.certificateDigest || chainRes?.certificate_digest, 128).toLowerCase();
  if (chainRes?.confirmed === true && answeredHash === orderHash) {
    const verdict = await Promise.resolve()
      .then(() => verifyFastPayCertificate({
        orderHash,
        certificate: chainRes.certificate || null,
        certificateDigest: certDigest,
        blockHeight: Number(chainRes.blockHeight || chainRes.block_height || 0),
      }))
      .catch(() => false);
    const verified = verdict === true || verdict?.ok === true;
    const finalDigest = safeText(verdict?.certificateDigest || certDigest, 128).toLowerCase();
    if (verified && isLowerHexOfLength(finalDigest, 96)) {
      const updated = await markIssuanceSubmitted({
        issuanceId: row.id,
        cid: row.source_cid || "",
        digest: row.payload_digest || "",
        txHash: orderHash,
        ledgerIndex: Number(chainRes.blockHeight || chainRes.block_height || 0) || null,
      });
      const reconciliation = {
        status: "found_submitted",
        lane: "fastpay",
        checkedAt: new Date().toISOString(),
        orderHash,
        txHash: orderHash,
        certificateDigest: finalDigest,
        blockHeight: Number(chainRes.blockHeight || chainRes.block_height || 0) || null,
        cid: row.source_cid || "",
      };
      if (typeof updateReconciliationJson === "function") {
        await updateReconciliationJson(row.id, reconciliation);
      }
      return {
        ok: true,
        found: true,
        lane: "fastpay",
        orderHash,
        txHash: orderHash,
        certificateDigest: finalDigest,
        issuance: updated,
        reconciliation,
      };
    }
  }
  const reconciliation = {
    status: "not_found",
    lane: "fastpay",
    checkedAt: new Date().toISOString(),
    orderHash,
    runId: row.run_id,
    issuanceId: row.id,
  };
  if (typeof updateReconciliationJson === "function") {
    await updateReconciliationJson(row.id, reconciliation);
  }
  return { ok: true, found: false, lane: "fastpay", orderHash, status, issuance: normalizeIssuance(row), reconciliation };
}
