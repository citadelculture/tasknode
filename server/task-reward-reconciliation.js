import { query, transaction } from "./db/pool.js";
import { readPftlTransaction } from "./pftl-submit.js";
import { fetchAndDecryptTasknodePayload } from "./task-payloads.js";
import { extractPointerMemosFromTransaction, storePftlAccountTransactions } from "./repositories/pftl-cache.js";
import { runPftlCacheReducerOnce } from "./pftl-cache-reducer.js";
import { pftToDrops, sha256 } from "./task-review-core.js";
import {
  isL1Address,
  isL1OnlyMode,
  isLowerHexOfLength,
  safeText,
} from "./l1/fastpay-order.js";
import {
  queryL1FastPayOrderStatus,
  verifyOptionDFastPayCertificate,
} from "./l1/fastpay-config.js";

// A missing transaction, provisional result, or mismatched receipt never frees a guard.
export function validateRewardTransaction({ row, guard, receipt, result }) {
  const tx = result.tx_json || result.tx || result;
  const hash = result.hash || tx.hash;
  const meta = result.meta || {};
  const pointers = extractPointerMemosFromTransaction({ txHash: hash, tx });
  if (
    result.validated !== true ||
    hash !== receipt.tx_hash ||
    tx.TransactionType !== "Payment" ||
    tx.Account !== receipt.account ||
    tx.Destination !== row.subject_wallet ||
    tx.Destination !== receipt.destination ||
    String(tx.Amount ?? tx.DeliverMax) !== String(receipt.amount_drops) ||
    Number(tx.Sequence) !== Number(receipt.sequence) ||
    !pointers.some((pointer) => pointer.taskId === row.task_id && pointer.pointerKind === "REWARD" && pointer.cid === receipt.cid)
  ) {
    throw new Error("reward_reconciliation_receipt_mismatch_or_unvalidated");
  }
  const expectedDrops = Number(guard.reward_pft) > 0 ? pftToDrops(guard.reward_pft) : "1";
  if (String(receipt.amount_drops) !== expectedDrops) throw new Error("reward_reconciliation_amount_mismatch");
  const code = meta.TransactionResult;
  if (code !== "tesSUCCESS" && !(typeof code === "string" && code.startsWith("tec"))) {
    throw new Error("reward_reconciliation_result_not_final");
  }
  if (code === "tesSUCCESS") {
    const delivered = meta.delivered_amount ?? meta.DeliveredAmount;
    if (String(delivered) !== expectedDrops) throw new Error("reward_reconciliation_delivered_amount_mismatch");
  }
  return {
    txHash: hash,
    cid: receipt.cid,
    account: tx.Account,
    destination: tx.Destination,
    amountDrops: expectedDrops,
    result: code,
    ledgerIndex: result.ledger_index,
    validated: true,
    paid: code === "tesSUCCESS",
  };
}

export function isFastPayRewardGuard(guard = {}, row = {}, env = process.env, { accountOnL1 = false } = {}) {
  return Boolean(
    safeText(guard?.lane, 40).toLowerCase() === "fastpay" ||
    safeText(guard?.order_hash, 128) ||
    isL1Address(row?.subject_wallet) ||
    isL1OnlyMode(env) ||
    accountOnL1
  );
}

export async function validateFastPayRewardReconciliation({
  guard = {},
  result = null,
  verifyFastPayCertificate = verifyOptionDFastPayCertificate,
  verifyFastPayLockCancellation = null,
} = {}) {
  const orderHash = safeText(guard?.order_hash, 128).toLowerCase();
  if (!isLowerHexOfLength(orderHash, 96)) {
    throw new Error("reward_reconciliation_fastpay_order_hash_missing");
  }
  const lockId = safeText(guard?.fastpay_lock_id, 128).toLowerCase();
  const cid = safeText(result?.cid || guard?.cid, 240);

  if (result && typeof result === "object" && result.confirmed === true) {
    const answeredHash = safeText(result.orderHash || result.order_hash || result.txHash, 128).toLowerCase();
    if (answeredHash !== orderHash) {
      throw new Error("reward_reconciliation_fastpay_order_hash_mismatch");
    }
    const certDigest = safeText(result.certificateDigest || result.certificate_digest, 128).toLowerCase();
    const verdict = await Promise.resolve()
      .then(() => verifyFastPayCertificate({
        orderHash,
        certificate: result.certificate || null,
        certificateDigest: certDigest,
        blockHeight: Number(result.blockHeight || result.block_height || 0),
      }))
      .catch(() => false);
    const ok = verdict === true || verdict?.ok === true;
    const finalDigest = safeText(verdict?.certificateDigest || certDigest, 128).toLowerCase();
    if (!ok || !isLowerHexOfLength(finalDigest, 96)) {
      throw new Error("reward_reconciliation_fastpay_certificate_unverified");
    }
    return {
      lane: "fastpay",
      orderHash,
      txHash: orderHash,
      certificateDigest: finalDigest,
      lockId: safeText(result.lockId || result.lock_id || lockId, 128).toLowerCase(),
      cid,
      blockHeight: Number(result.blockHeight || result.block_height || 0),
      validated: true,
      paid: true,
      result: "fastpay_certified",
      source: safeText(result.source || "l1_rpc", 60),
      changeObject: result.changeObject || result.change_object || null,
    };
  }

  const cancellation = result?.cancellation || null;
  if (cancellation && isLowerHexOfLength(lockId, 96)) {
    const cancelLockId = safeText(cancellation.lockId || cancellation.lock_id, 128).toLowerCase();
    const validKind = ["cancelled_fence", "recovery_certificate"].includes(cancellation.kind);
    if (validKind && cancelLockId === lockId) {
      let verified = cancellation.verified === true;
      if (typeof verifyFastPayLockCancellation === "function") {
        const verdict = await Promise.resolve()
          .then(() => verifyFastPayLockCancellation({ lockId, orderHash, cancellation }))
          .catch(() => false);
        verified = verdict === true || verdict?.ok === true;
      }
      if (verified) {
        return {
          lane: "fastpay",
          orderHash,
          txHash: orderHash,
          certificateDigest: "",
          lockId,
          cid,
          blockHeight: Number(result?.blockHeight || result?.block_height || 0),
          validated: true,
          paid: false,
          cancelled: true,
          result: cancellation.kind,
          source: safeText(result?.source || "owned_fence_status", 60),
        };
      }
    }
  }

  throw new Error("reward_reconciliation_fastpay_not_confirmed");
}

async function syncConfirmedFastPayStore({ store, taskId, evidence }) {
  if (!store || !evidence?.paid) return;
  const existing = (typeof store.getPayoutByOrderHash === "function"
    ? await Promise.resolve().then(() => store.getPayoutByOrderHash(evidence.orderHash)).catch(() => null)
    : null)
    || (typeof store.getPayout === "function"
      ? await Promise.resolve().then(() => store.getPayout(taskId)).catch(() => null)
      : null);
  if (!existing || existing.status === "confirmed") return;
  const receipt = {
    ok: true,
    verified: true,
    lane: "fastpay",
    txHash: evidence.orderHash,
    orderHash: evidence.orderHash,
    certificateDigest: evidence.certificateDigest,
    fastpayLockId: evidence.lockId || existing.lockId || "",
    blockHeight: evidence.blockHeight || 0,
    cid: evidence.cid || existing.cid || "",
    badge: existing.badge || "Task reward",
    pointerVersion: existing.pointerVersion || "v5",
    amountAtoms: existing.amountAtoms || "0",
    feeAtoms: existing.feeAtoms || "0",
    recipientAccount: existing.recipientAccount || "",
    senderAccount: existing.senderAccount || "",
  };
  if (typeof store.confirmPayout === "function") {
    await store.confirmPayout({
      payoutId: existing.payoutId || taskId,
      record: { ...existing, lane: "fastpay", status: "confirmed", receipt },
      objectId: existing.objectId,
      objectVersion: existing.objectVersion,
      changeObject: evidence.changeObject || null,
    });
  } else if (typeof store.savePayout === "function") {
    await store.savePayout(existing.payoutId || taskId, { ...existing, lane: "fastpay", status: "confirmed", receipt });
  }
}

// A payout the store holds as cancelled, or that the driver finds cancelled on the chain now. Only with `apply`
// may the driver change the store; a dry run reads what is already recorded.
async function cancelledPayoutEvidence({ fastpayDriver, row, guard, orderHash, lockId, apply }) {
  if (typeof fastpayDriver?.reconcilePayout !== "function") return null;
  let outcome = null;
  if (apply) {
    outcome = await fastpayDriver.reconcilePayout({ payoutId: row.task_id, orderHash });
  } else {
    const stored = await Promise.resolve().then(() => fastpayDriver.store?.getPayout?.(row.task_id)).catch(() => null);
    if (stored?.status === "cancelled" && safeText(stored.orderHash, 128).toLowerCase() === orderHash) {
      outcome = { ok: true, state: "cancelled", cancellation: stored.cancellation, payout: stored };
    }
  }
  if (!outcome?.ok || outcome.state !== "cancelled" || outcome.payout?.status !== "cancelled") return null;
  // The store keeps the last order of a payout. A payout already issued again holds another order; its guard is
  // not this cancelled one's to requeue.
  if (safeText(outcome.payout?.orderHash, 128).toLowerCase() !== orderHash) return null;
  const kind = safeText(typeof outcome.cancellation === "string" ? outcome.cancellation : outcome.cancellation?.kind, 80) || "cancelled";
  return {
    lane: "fastpay",
    orderHash,
    txHash: orderHash,
    certificateDigest: "",
    lockId,
    cid: safeText(guard?.cid, 240),
    blockHeight: 0,
    validated: true,
    paid: false,
    cancelled: true,
    result: kind,
    source: "fastpay_payout_store",
  };
}

function requeueStillOwed(guard, evidence) {
  return guard?.status === "failed_validated" && evidence.cancelled === true && guard.reconciliation?.cancelled === true
    && guard.reconciliation.paid === false && guard.reconciliation.txHash === evidence.txHash;
}

async function findReceipt(row, guard, { readTransaction, readPayload }) {
  if (guard.transaction_receipt?.tx_hash) {
    const receipt = guard.transaction_receipt;
    return { receipt, result: await readTransaction({ txHash: receipt.tx_hash }) };
  }
  // Historical guards did not save a hash. Require the original encrypted payload
  // to match the guard's immutable digest and event ID, not just a similar payment.
  const candidates = await query(
    `SELECT DISTINCT t.tx_hash,m.cid FROM pftl_pointer_memos m
    JOIN pftl_transactions t USING(tx_hash) WHERE m.task_id=$1 AND m.pointer_kind='REWARD'
    AND t.destination=$2 LIMIT 6`,
    [row.task_id, row.subject_wallet]
  );
  if (candidates.rows.length !== 1) throw new Error("reward_reconciliation_legacy_reference_ambiguous");
  const candidate = candidates.rows[0];
  const { payload } = await readPayload({ cid: candidate.cid });
  if (
    payload.task_id !== row.task_id ||
    payload.event_id !== guard.event_id ||
    sha256(payload) !== guard.payload_digest ||
    payload.schema !== "pf.reward.v1" ||
    payload.subject_wallet !== row.subject_wallet
  ) {
    throw new Error("reward_reconciliation_legacy_payload_mismatch");
  }
  const result = await readTransaction({ txHash: candidate.tx_hash });
  const tx = result.tx_json || result.tx || result;
  if (![payload.allocation_wallet, payload.authority_wallet].filter(Boolean).includes(tx.Account)) {
    throw new Error("reward_reconciliation_signer_mismatch");
  }
  return {
    result,
    receipt: {
      tx_hash: candidate.tx_hash,
      cid: candidate.cid,
      account: tx.Account,
      destination: tx.Destination,
      amount_drops: tx.Amount ?? tx.DeliverMax,
      sequence: tx.Sequence,
      last_ledger_sequence: tx.LastLedgerSequence,
    },
  };
}

async function defaultLoadPendingRows({ taskId, limit }) {
  const res = await query(
    `SELECT task_id,account_id,subject_wallet,metadata_json->'reward_payment_guard' AS guard
    FROM task_projections WHERE ($1='' OR task_id=$1) AND status='verification_response_submitted'
    AND (metadata_json->'reward_payment_guard'->>'status' IN ('submitting','submitted','submit_unknown')
      OR (metadata_json->'reward_payment_guard'->>'status' = 'failed_validated'
        AND metadata_json->'reward_payment_guard'->'reconciliation'->>'cancelled' = 'true'
        AND metadata_json->'reward_payment_guard'->'reconciliation'->>'paid' = 'false'))
    AND updated_at < now() - interval '15 minutes'
    AND COALESCE(NULLIF(metadata_json->'reward_payment_guard'->>'last_reconciliation_at','')::timestamptz,'-infinity'::timestamptz) < now() - interval '15 minutes'
    ORDER BY updated_at LIMIT $2`,
    [taskId, Math.min(10, Math.max(1, Number(limit) || 2))]
  );
  return res.rows;
}

async function defaultApplyFastPayReconciliation({ row, guard, evidence }) {
  return transaction(async (client) => {
    const next = {
      ...guard,
      lane: "fastpay",
      order_hash: evidence.orderHash,
      certificate_digest: evidence.certificateDigest || guard.certificate_digest || "",
      status: evidence.paid ? "submitted" : "failed_validated",
      reconciliation: evidence,
      last_reconciliation_at: new Date().toISOString(),
    };
    const updated = await client.query(
      `UPDATE task_projections SET metadata_json=jsonb_set(metadata_json,'{reward_payment_guard}',$3::jsonb),updated_at=now()
      WHERE task_id=$1 AND status='verification_response_submitted' AND metadata_json->'reward_payment_guard'=$2::jsonb RETURNING task_id`,
      [row.task_id, JSON.stringify(guard), JSON.stringify(next)]
    );
    if (!updated.rowCount) return false;
    await client.query(
      `UPDATE task_review_publications SET status=$2,error=$3,source_tx_hash=$4,source_cid=$5,
      metadata_json=metadata_json||jsonb_build_object('reconciliation',$6::jsonb,'order_hash',$4::text,'payment_lane','fastpay'),updated_at=now()
      WHERE task_id=$1 AND worker_name='reward_scoring'`,
      [
        row.task_id,
        evidence.paid ? "published" : "error",
        evidence.paid ? "" : `reward_payment_failed:${evidence.result}`,
        evidence.orderHash,
        evidence.cid || "",
        JSON.stringify(evidence),
      ]
    );
    return true;
  });
}

async function defaultTouchReconciliationTimestamp(taskId, guard) {
  await query(
    `UPDATE task_projections SET metadata_json=jsonb_set(metadata_json,'{reward_payment_guard}',
      (metadata_json->'reward_payment_guard')||jsonb_build_object('last_reconciliation_at',now()))
      WHERE task_id=$1 AND metadata_json->'reward_payment_guard'=$2::jsonb`,
    [taskId, JSON.stringify(guard)]
  );
}

export async function reconcileRewardPayments(
  { taskId = "", limit = 2, apply = false, env = process.env } = {},
  {
    readTransaction = readPftlTransaction,
    readPayload = fetchAndDecryptTasknodePayload,
    storeTransactions = storePftlAccountTransactions,
    reduce = runPftlCacheReducerOnce,
    fastpayDriver = null,
    fastpayStore = null,
    rpc = null,
    queryFastPayOrder = null,
    verifyFastPayCertificate = null,
    verifyFastPayLockCancellation = null,
    loadPendingRows = defaultLoadPendingRows,
    applyFastPayUpdate = defaultApplyFastPayReconciliation,
    touchReconciliationTimestamp = defaultTouchReconciliationTimestamp,
    requeueCancelledReward = retryReconciledReward,
  } = {}
) {
  const rows = await loadPendingRows({ taskId, limit });
  const activeStore = fastpayStore || fastpayDriver?.store || null;
  const activeQueryFastPay = queryFastPayOrder
    || fastpayDriver?.queryFastPayOrder
    || (({ orderHash, lockId }) => queryL1FastPayOrderStatus({ orderHash, lockId, rpc, env }));
  const activeVerifyCert = verifyFastPayCertificate
    || fastpayDriver?.verifyFastPayCertificate
    || verifyOptionDFastPayCertificate;

  const outcomes = [];
  for (const row of rows) {
    const guard = row.guard;
    try {
      // Classify pending payments from the persisted guard/row (never from the
      // account's current toggle) so toggling networks never strands in-flight payouts.
      if (isFastPayRewardGuard(guard, row, env)) {
        const orderHash = safeText(guard?.order_hash, 128).toLowerCase();
        const lockId = safeText(guard?.fastpay_lock_id, 128).toLowerCase();
        if (!isLowerHexOfLength(orderHash, 96)) {
          throw new Error("reward_reconciliation_fastpay_order_hash_missing");
        }
        const chainResult = queryFastPayOrder || fastpayDriver?.queryFastPayOrder
          ? await activeQueryFastPay(orderHash, { lockId })
          : await activeQueryFastPay({ orderHash, lockId });
        let evidence = null;
        try {
          evidence = await validateFastPayRewardReconciliation({
            guard,
            result: chainResult,
            verifyFastPayCertificate: activeVerifyCert,
            verifyFastPayLockCancellation,
          });
        } catch (notConfirmed) {
          // Not paid as far as the certificate goes. The payout driver knows one more definite ending: the chain
          // cancelled the order. Anything else stays held.
          evidence = await cancelledPayoutEvidence({ fastpayDriver, row, guard, orderHash, lockId, apply });
          if (!evidence) throw notConfirmed;
        }
        // A cancellation is requeued only once the payout store holds this order as cancelled; until then the
        // worker would only send the dead order again.
        const storeCancelled = !evidence.paid && evidence.cancelled && (evidence.source === "fastpay_payout_store"
          || Boolean(await cancelledPayoutEvidence({ fastpayDriver, row, guard, orderHash, lockId, apply })));
        let changed = false;
        let requeued = false;
        if (apply) {
          // A guard already marked failed for this cancelled order is a pass that stopped before its requeue.
          changed = (storeCancelled && requeueStillOwed(guard, evidence)) || await applyFastPayUpdate({ row, guard, evidence });
          if (evidence.paid) {
            await syncConfirmedFastPayStore({ store: activeStore, taskId: row.task_id, evidence });
          } else if (changed && storeCancelled) {
            // The cancelled order can never pay, so the reward goes back into the queue. The requeue itself takes
            // the guard only in the failed state and moves it on, so it happens once per cancelled order.
            requeued = Boolean((await requeueCancelledReward({ taskId: row.task_id, txHash: evidence.txHash }))?.requeued);
          }
        }
        outcomes.push({
          taskId: row.task_id,
          lane: "fastpay",
          orderHash: evidence.orderHash,
          state: evidence.paid ? "paid_reconciled" : requeued ? "cancelled_requeued" : "failed_payment_requires_retry",
          applied: changed,
          evidence,
        });
        continue;
      }

      if (isL1OnlyMode(env)) {
        throw new Error("xrpl_reconciliation_disabled_in_l1_only_mode");
      }

      const { receipt, result } = await findReceipt(row, guard, { readTransaction, readPayload });
      const evidence = validateRewardTransaction({ row, guard, receipt, result });
      let changed = false;
      if (apply) {
        // Preserve chain evidence before marking successful publications for replay.
        await storeTransactions({ walletAddress: row.subject_wallet, transactions: [result], syncKind: "reward_reconciliation" });
        changed = await transaction(async (client) => {
          const next = {
            ...guard,
            transaction_receipt: receipt,
            status: evidence.paid ? "submitted" : "failed_validated",
            reconciliation: evidence,
            last_reconciliation_at: new Date().toISOString(),
          };
          const updated = await client.query(
            `UPDATE task_projections SET metadata_json=jsonb_set(metadata_json,'{reward_payment_guard}',$3::jsonb),updated_at=now()
            WHERE task_id=$1 AND status='verification_response_submitted' AND metadata_json->'reward_payment_guard'=$2::jsonb RETURNING task_id`,
            [row.task_id, JSON.stringify(guard), JSON.stringify(next)]
          );
          if (!updated.rowCount) return false;
          await client.query(
            `UPDATE task_review_publications SET status=$2,error=$3,source_tx_hash=$4,source_cid=$5,
            metadata_json=metadata_json||jsonb_build_object('reconciliation',$6::jsonb),updated_at=now()
            WHERE task_id=$1 AND worker_name='reward_scoring'`,
            [
              row.task_id,
              evidence.paid ? "published" : "error",
              evidence.paid ? "" : `reward_payment_failed:${evidence.result}`,
              receipt.tx_hash,
              receipt.cid,
              JSON.stringify(evidence),
            ]
          );
          return true;
        });
        if (changed && evidence.paid) await reduce({ taskId: row.task_id, txHash: receipt.tx_hash, batchLimit: 12, logger: {} });
      }
      outcomes.push({
        taskId: row.task_id,
        lane: "legacy_pftl_v4",
        state: evidence.paid ? "paid_replay_required" : "failed_payment_requires_retry",
        applied: changed,
        evidence,
      });
    } catch (error) {
      // Bound repeated reads, while leaving the payment guard intact.
      if (apply) await touchReconciliationTimestamp(row.task_id, guard);
      outcomes.push({
        taskId: row.task_id,
        state: "held",
        reason: String(error?.code || error?.message || "reconciliation_unavailable").slice(0, 200),
      });
    }
  }
  return { outcomes };
}

export async function retryReconciledReward({ taskId, txHash }) {
  return transaction(async (client) => {
    const current = await client.query(
      `SELECT metadata_json->'reward_payment_guard' guard FROM task_projections
      WHERE task_id=$1 AND status='verification_response_submitted' FOR UPDATE`,
      [taskId]
    );
    const guard = current.rows[0]?.guard;
    if (
      guard?.status !== "failed_validated" ||
      guard.reconciliation?.paid !== false ||
      guard.reconciliation?.validated !== true ||
      guard.reconciliation.txHash !== txHash
    ) {
      throw new Error("reward_retry_requires_matching_failed_transaction");
    }
    const next = { ...guard, status: "retry_wait", retry_after: new Date().toISOString() };
    await client.query(
      `UPDATE task_projections SET metadata_json=jsonb_set(metadata_json||jsonb_build_object('reward_payment_history',
      COALESCE(metadata_json->'reward_payment_history','[]'::jsonb)||$2::jsonb),'{reward_payment_guard}',$3::jsonb),updated_at=now() WHERE task_id=$1`,
      [taskId, JSON.stringify([guard]), JSON.stringify(next)]
    );
    await client.query(
      `UPDATE task_review_publications SET status='retry_wait',source_tx_hash='',source_cid='',error='',
      metadata_json=metadata_json||jsonb_build_object('retry_after',now(),'retry_authorization','operator_reconciled_failure'),updated_at=now()
      WHERE task_id=$1 AND worker_name='reward_scoring'`,
      [taskId]
    );
    return { taskId, requeued: true, failedTxHash: txHash };
  });
}
