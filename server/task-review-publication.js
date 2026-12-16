import { CHAIN_ID as L1_CHAIN_ID } from "../shared/l1-domain.js";
import { pinContextIpfsJson } from "./context-ipfs.js";
import { runPftlCacheReducerOnce } from "./pftl-cache-reducer.js";
import { syncPftlWalletTransactions } from "./pftl-cache-sync.js";
import { buildPftPointerMemo, POINTER_FLAGS } from "./pftl-pointer.js";
import { NETWORK_MODES } from "./l1/account-network-mode.js";
import { isOptionDAddress } from "./l1/message-protocol.js";
import { buildL1TaskAnchorMetadata, sealAndAnchorTaskPayloadPq } from "./l1/task-lifecycle-pq.js";
import { preparePftPointerTransaction, submitSignedPftTransaction } from "./pftl-submit.js";
import { loadPrompt, promptDigest } from "./prompt-registry.js";
import { query, transaction } from "./db/pool.js";
import { applyOffchainTaskTransition } from "./offchain-task-lifecycle.js";
import { encryptTasknodePayload } from "./task-payloads.js";
import { taskPayloadRecipientPublicKeys } from "./task-payload-recipients.js";
import { INFERENCE_MODELS, inferenceChatCompletion } from "./inference.js";
import {
  TASK_POINTER_SCHEMA,
  parseJsonObject,
  safeObject,
  safeText,
  sha256,
  stableJson,
  taskReviewRetryDelayMs,
  workerClaimStaleSeconds,
} from "./task-review-core.js";

export async function callOpenAiJson({ promptPath, promptVersion, responseFormat, input, modelEnv = "TASKNODE_TASK_REVIEW_MODEL" }) {
  const systemPrompt = loadPrompt(promptPath);
  const model = safeText(process.env[modelEnv] || INFERENCE_MODELS.structured, 120);
  const startedAt = Date.now();
  const timeoutMs = Math.max(5000, Number(process.env.TASKNODE_TASK_REVIEW_PROVIDER_TIMEOUT_MS || 45000));
  try {
    const result = await inferenceChatCompletion({
      capability: "strict_json",
      timeoutMs,
      body: {
        model,
        messages: [
          { role: "system", content: systemPrompt },
          {
            role: "user",
            content: `Use this task packet and return only valid JSON.\n\n${stableJson(input)}`,
          },
        ],
        response_format: responseFormat,
        reasoning: { effort: "high" },
      },
    });
    const body = result.body;
    const output = parseJsonObject(body?.choices?.[0]?.message?.content || "");
    return {
      output,
      metadata: {
        provider: result.provider,
        model: result.model,
        prompt_version: promptVersion,
        prompt_digest: promptDigest(systemPrompt),
        input_packet_digest: sha256(input),
        output_digest: sha256(output),
        latency_ms: Date.now() - startedAt,
        parse_status: "ok",
        provider_response_id: body.id || "",
      },
    };
  } catch (error) {
    if (error?.code === "inference_timeout") throw new Error("task_review_inference_timeout");
    throw error;
  }
}

function resolvePublicationUseL1Pq({ networkMode = null, destination = "", payload = {} } = {}) {
  if (networkMode === NETWORK_MODES.L1_TESTNET_1) return true;
  if (networkMode === NETWORK_MODES.LEGACY) {
    if (isOptionDAddress(destination) || isOptionDAddress(payload?.subject_wallet)) {
      const err = new Error("task_publication_lane_mismatch");
      err.code = "task_publication_lane_mismatch";
      err.submissionAttempted = false;
      throw err;
    }
    return false;
  }
  if (isOptionDAddress(destination) || isOptionDAddress(payload?.subject_wallet)) return true;
  const payloadNetworkMode = safeText(payload?.network_mode || payload?.networkMode, 40).toLowerCase();
  if (payloadNetworkMode === NETWORK_MODES.L1_TESTNET_1) return true;
  const payloadChain = safeText(payload?.chain_id || payload?.chainId || payload?.chain, 80).toLowerCase();
  if (payloadChain === L1_CHAIN_ID || payloadChain.startsWith("postfiat-")) return true;
  if (safeText(payload?.protocol, 60).toLowerCase() === "pf.msg.v1") return true;
  return false;
}

export async function publishAuthorityPointer({
  payload,
  contentKind = "TASK_UPDATE",
  destination,
  kind = "TASK_UPDATE",
  signerWallet,
  tasknodeKey,
  accountId = "",
  amountDrops = "1",
  onPrepared = null,
  networkMode = null,
  env = process.env,
}, {
  recipientKeys = taskPayloadRecipientPublicKeys,
  encryptPayload = encryptTasknodePayload,
  pinPayload = pinContextIpfsJson,
  prepareTransaction = preparePftPointerTransaction,
  submitTransaction = submitSignedPftTransaction,
  pinBlockImpl = null,
  l1Signer = null,
  submitL1AnchorFn = null,
  allowUnpinnedLocal = false,
  getLinkedL1WalletFn = undefined,
} = {}) {
  let stage = "payload_preparation";
  try {
    // Select publication lane strictly from the task's chain/wallet (never from the user's mutable toggle).
    const useL1Pq = resolvePublicationUseL1Pq({ networkMode, destination, payload });
    if (useL1Pq) {
      const amountDropsStr = String(amountDrops ?? "").trim();
      let amountValid = amountDropsStr.length > 0 && amountDropsStr[0] >= "1" && amountDropsStr[0] <= "9";
      for (let i = 1; amountValid && i < amountDropsStr.length; i += 1) {
        if (amountDropsStr[i] < "0" || amountDropsStr[i] > "9") amountValid = false;
      }
      const amountAtomsBig = amountValid ? BigInt(amountDropsStr) : 0n;
      const isRewardPublish =
        safeText(contentKind, 40).toUpperCase() === "REWARD"
        || safeText(kind, 40).toUpperCase() === "REWARD"
        || safeText(payload?.schema, 80) === "pf.reward.v1"
        || amountAtomsBig > 1n;
      if (isRewardPublish && !amountValid) {
        const err = new Error("l1_reward_amount_invalid");
        err.code = "l1_reward_amount_invalid";
        err.submissionAttempted = false;
        throw err;
      }
      if (isRewardPublish && typeof submitL1AnchorFn !== "function") {
        const err = new Error("l1_reward_anchor_submit_required");
        err.code = "l1_reward_anchor_submit_required";
        err.submissionAttempted = false;
        throw err;
      }
      stage = "pq_envelope_seal";
      const anchored = await sealAndAnchorTaskPayloadPq({
        payload,
        schemaName: payload?.schema || "pf.task.update.v1",
        kind: kind || contentKind,
        accountId,
        expectedRecipientAddress: destination || "",
        requireRecipientXWing: true,
        taskId: payload?.task_id || "",
        env,
        signer: l1Signer,
        pinBlockImpl,
        allowUnpinnedLocal,
        ...(getLinkedL1WalletFn ? { getLinkedL1WalletFn } : {}),
      });
      let txHash = "";
      let ledgerIndex = 0;
      let anchorState = "pending_anchor";
      let engineResult = "l1_pq_direct_write";
      let submitted = null;
      if (typeof submitL1AnchorFn === "function") {
        stage = "transaction_submit";
        submitted = await submitL1AnchorFn({
          chainId: anchored.chainId,
          senderAccount: anchored.senderAccount,
          destination,
          cid: anchored.cid,
          memo: anchored.memo,
          amountDrops: amountDropsStr || "0",
          payload,
        });
        txHash = String(submitted?.txHash || submitted?.tx_hash || "").trim();
        ledgerIndex = Number(submitted?.blockHeight || submitted?.ledgerIndex || 0);
        anchorState = txHash ? "anchored" : "pending_anchor";
        engineResult = txHash ? "l1_anchored" : "l1_pq_direct_write";
      }
      if (isRewardPublish) {
        if (!txHash) {
          const err = new Error("l1_reward_anchor_tx_hash_missing");
          err.code = "l1_reward_anchor_tx_hash_missing";
          err.submissionAttempted = true;
          throw err;
        }
        const submittedDest = String(submitted?.destination || submitted?.recipientAccount || submitted?.to || "").trim().toLowerCase();
        const submittedAmount = String(submitted?.amountDrops ?? submitted?.amountAtoms ?? submitted?.amount ?? "").trim();
        const submittedCid = String(submitted?.cid || "").trim();
        const submittedChainId = String(submitted?.chainId || submitted?.chain_id || "").trim();
        const submittedSender = String(submitted?.senderAccount || submitted?.sender_account || submitted?.from || "").trim().toLowerCase();
        const badTransfer =
          submitted?.ok !== true
          || submitted?.verified !== true
          || !submittedDest
          || submittedDest !== String(destination || "").trim().toLowerCase()
          || !submittedAmount
          || submittedAmount !== amountDropsStr
          || !submittedCid
          || submittedCid !== String(anchored.cid || "").trim()
          || !submittedChainId
          || submittedChainId !== String(anchored.chainId || "").trim()
          || !submittedSender
          || submittedSender !== String(anchored.senderAccount || "").trim().toLowerCase();
        if (badTransfer) {
          const err = new Error("l1_reward_anchor_unverified");
          err.code = "l1_reward_anchor_unverified";
          err.submissionAttempted = true;
          throw err;
        }
      }
      const l1Anchor = buildL1TaskAnchorMetadata({ ...anchored, anchorState });
      stage = "persist_transaction_receipt";
      if (onPrepared) {
        await onPrepared({
          protocol: "pf.msg.v1",
          pointer_format: "v5",
          tx_hash: txHash,
          cid: anchored.cid,
          account: anchored.senderAccount,
          destination,
          anchor_state: anchorState,
          pin_status: l1Anchor.pinStatus,
          memo: l1Anchor.memo,
        });
      }
      return {
        protocol: "pf.msg.v1",
        pointerFormat: "v5",
        chainId: anchored.chainId,
        cid: anchored.cid,
        digest: `sha256:${anchored.sha256}`,
        txHash,
        offchainEventId: payload?.event_id || `l1evt:${anchored.sha256.slice(0, 32)}`,
        ledgerIndex,
        anchorState,
        pinStatus: l1Anchor.pinStatus,
        engineResult,
        cekCommitmentHex: anchored.cekCommitmentHex,
        pointer: anchored.pointer,
        memo: l1Anchor.memo,
        l1Anchor,
      };
    }

    const recipientPublicKeys = await recipientKeys({
      tasknodeKey,
      accountId,
      walletAddress: payload.subject_wallet || destination,
    });
    const encryptedPayload = await encryptPayload({
      plaintext: stableJson(payload),
      recipientPublicKeys,
    });
    stage = "ipfs_pin";
    const pin = await pinPayload({
      payload: encryptedPayload,
      name: `tasknode-${payload.schema.split(".").join("-")}-${sha256(`${payload.task_id}:${payload.event_id}`).slice(0, 16)}`,
      keyvalues: {
        app: "tasknodeofficial",
        content_kind: contentKind,
        schema: payload.schema,
        task_id: payload.task_id,
        subject_wallet: payload.subject_wallet,
      },
    });
    const pointerMemo = buildPftPointerMemo({
      cid: pin.cid,
      kind,
      schema: TASK_POINTER_SCHEMA,
      flags: POINTER_FLAGS.encrypted,
      taskId: payload.task_id,
    });
    stage = "transaction_prepare";
    const prepared = await prepareTransaction({
      account: signerWallet.classicAddress,
      destination,
      pointerMemo,
      amountDrops,
    });
    const signed = signerWallet.sign(prepared.txJson);
    stage = "persist_transaction_receipt";
    if (onPrepared) await onPrepared({
      tx_hash: signed.hash, cid: pin.cid,
      account: prepared.txJson.Account, destination: prepared.txJson.Destination,
      amount_drops: prepared.txJson.Amount, sequence: prepared.txJson.Sequence,
      last_ledger_sequence: prepared.txJson.LastLedgerSequence,
    });
    stage = "transaction_submit";
    const submitted = await submitTransaction({
      signedTxBlob: signed.tx_blob,
      expectedAccount: signerWallet.classicAddress,
    });
    return {
      cid: pin.cid,
      digest: `sha256:${pin.sha256}`,
      txHash: submitted.txHash,
      ledgerIndex: submitted.ledgerIndex,
      engineResult: submitted.engineResult,
    };
  } catch (error) {
    if (error && typeof error === "object" && typeof error.submissionAttempted !== "boolean") {
      error.submissionAttempted = stage === "transaction_submit";
      error.submissionStage = stage;
    }
    throw error;
  }
}

export async function syncTaskWallets({
  accountId,
  subjectWallet,
  authorityWallet,
  allocationWallet = "",
  taskId = "",
  txHash = "",
}) {
  const syncs = await Promise.all([
    authorityWallet
      ? syncPftlWalletTransactions({
        walletAddress: authorityWallet,
        accountId,
        role: "task_authority",
        limit: 120,
        maxPages: 1,
        syncKind: "task_review_authority",
      })
      : null,
    allocationWallet
      ? syncPftlWalletTransactions({
        walletAddress: allocationWallet,
        accountId,
        role: "allocation_reward",
        limit: 120,
        maxPages: 1,
        syncKind: "task_review_allocation",
      })
      : null,
    subjectWallet
      ? syncPftlWalletTransactions({
        walletAddress: subjectWallet,
        accountId,
        role: "user",
        limit: 120,
        maxPages: 1,
        syncKind: "task_review_subject",
      })
      : null,
  ]);
  const targeted = taskId || txHash
    ? await runPftlCacheReducerOnce({ batchLimit: 12, logger: console, taskId, txHash })
    : { claimed: 0 };
  const reduced = targeted.claimed > 0
    ? targeted
    : await runPftlCacheReducerOnce({ batchLimit: 40, logger: console });
  return { syncs, reduced, targeted: Boolean(targeted.claimed > 0) };
}

export async function claimSubmittedTasks({ limit = 1 } = {}) {
  const staleSeconds = workerClaimStaleSeconds();
  return transaction(async (client) => {
    const result = await client.query(
      `
        SELECT *
        FROM task_projections
        WHERE status = 'submitted'
          AND COALESCE(metadata_json->'workers'->'verification_request'->>'published', '') <> 'true'
          AND NOT EXISTS (
            SELECT 1
            FROM task_review_publications pub
            WHERE pub.task_id = task_projections.task_id
              AND pub.worker_name = 'verification_request'
              AND (
                pub.status = 'published'
                OR (
                  pub.status = 'retry_wait'
                  AND COALESCE(
                        NULLIF(pub.metadata_json->>'retry_after', '')::timestamptz,
                        '-infinity'::timestamptz
                      ) > now()
                )
                OR (
                  pub.status IN ('reserved', 'error')
                  AND pub.updated_at >= now() - ($1::int * interval '1 second')
                )
              )
          )
          AND NOT EXISTS (
            SELECT 1
            FROM task_events existing
            WHERE existing.task_id = task_projections.task_id
              AND (
                existing.event_type = 'pf.reward.v1'
                OR (
                  existing.event_type = 'pf.task.update.v1'
                  AND (
                    existing.payload_json->>'transition' = 'verification_requested'
                    OR existing.payload_json->>'status_after' = 'verification_requested'
                  )
                )
                OR existing.event_type = 'pf.task.verification_request.v1'
              )
          )
          AND (
            COALESCE(metadata_json->'workers'->'verification_request'->>'processing', '') <> 'true'
            OR NULLIF(metadata_json->'workers'->'verification_request'->>'claimed_at', '')::timestamptz
                 < now() - ($1::int * interval '1 second')
          )
          AND COALESCE(
                NULLIF(metadata_json->'workers'->'verification_request'->>'retry_after', '')::timestamptz,
                '-infinity'::timestamptz
              ) <= now()
        ORDER BY updated_at ASC, task_id ASC
        LIMIT $2
        FOR UPDATE SKIP LOCKED
      `,
      [staleSeconds, Math.min(Math.max(Number(limit) || 1, 1), 3)]
    );
    for (const row of result.rows) {
      await client.query(
        `
          UPDATE task_projections
          SET metadata_json = jsonb_set(
                jsonb_set(metadata_json, '{workers}', COALESCE(metadata_json->'workers', '{}'::jsonb), true),
                '{workers,verification_request}',
                COALESCE(metadata_json->'workers'->'verification_request', '{}'::jsonb) || $2::jsonb,
                true
              ),
              updated_at = now()
          WHERE task_id = $1
        `,
        [
          row.task_id,
          JSON.stringify({
            processing: "true",
            claimed_at: new Date().toISOString(),
            published: "false",
            retry_after: "",
          }),
        ]
      );
    }
    return result.rows;
  });
}

// Blacklisted accounts are never paid (value accountability policy), so the
// reward scorer must never claim their verification responses: each claim used
// to spend a full scoring pass and then fail at the payment-time blacklist
// check, retrying forever and starving every other account's queue
// (2026-11-04). Lifting the blacklist makes the task claimable again.
export const REWARD_CLAIM_BLACKLIST_EXCLUSION_SQL = `
          AND NOT EXISTS (
            SELECT 1
            FROM account_blacklist bl
            WHERE bl.status = 'active'
              AND (
                (COALESCE(task_projections.account_id, '') <> '' AND bl.account_id = task_projections.account_id)
                OR (COALESCE(task_projections.subject_wallet, '') <> '' AND task_projections.subject_wallet = ANY(bl.wallet_addresses))
              )
          )`;

// A blacklisted task is parked, not failed: a fixed wait (no exponential
// retry streak) long enough that it never competes for the review slot.
export const BLACKLIST_PARK_RETRY = Object.freeze({ retryMode: "fixed", retryDelayMs: 6 * 60 * 60 * 1000 });

export function isAccountBlacklistedError(error) {
  if (!error) return false;
  if (error.code === "account_blacklisted") return true;
  return String(error.message || error).startsWith("account_blacklisted");
}

export async function claimVerificationResponses({ limit = 1 } = {}) {
  const staleSeconds = workerClaimStaleSeconds();
  return transaction(async (client) => {
    const result = await client.query(
      `
        SELECT *
        FROM task_projections
        WHERE status = 'verification_response_submitted'
          AND COALESCE(metadata_json->'workers'->'reward_scoring'->>'published', '') <> 'true'
          AND NOT EXISTS (SELECT FROM reinstatement_cases rc WHERE rc.task_id=task_projections.task_id)
          ${REWARD_CLAIM_BLACKLIST_EXCLUSION_SQL}
          AND NOT EXISTS (
            SELECT 1
            FROM task_review_publications pub
            WHERE pub.task_id = task_projections.task_id
              AND pub.worker_name = 'reward_scoring'
              AND NOT (
                pub.status = 'retry_wait'
                AND COALESCE(NULLIF(pub.metadata_json->>'retry_after', '')::timestamptz, '-infinity'::timestamptz) <= now()
              )
          )
          AND NOT EXISTS (
            SELECT 1
            FROM task_events existing
            WHERE existing.task_id = task_projections.task_id
              AND existing.event_type = 'pf.reward.v1'
          )
          AND (
            COALESCE(metadata_json->'workers'->'reward_scoring'->>'processing', '') <> 'true'
            OR NULLIF(metadata_json->'workers'->'reward_scoring'->>'claimed_at', '')::timestamptz
                 < now() - ($1::int * interval '1 second')
          )
          AND COALESCE(
                NULLIF(metadata_json->'workers'->'reward_scoring'->>'retry_after', '')::timestamptz,
                '-infinity'::timestamptz
              ) <= now()
        ORDER BY updated_at ASC, task_id ASC
        LIMIT $2
        FOR UPDATE SKIP LOCKED
      `,
      [staleSeconds, Math.min(Math.max(Number(limit) || 1, 1), 3)]
    );
    for (const row of result.rows) {
      await client.query(
        `
          UPDATE task_projections
          SET metadata_json = jsonb_set(
                jsonb_set(metadata_json, '{workers}', COALESCE(metadata_json->'workers', '{}'::jsonb), true),
                '{workers,reward_scoring}',
                COALESCE(metadata_json->'workers'->'reward_scoring', '{}'::jsonb) || $2::jsonb,
                true
              ),
              updated_at = now()
          WHERE task_id = $1
        `,
        [
          row.task_id,
          JSON.stringify({
            processing: "true",
            claimed_at: new Date().toISOString(),
            published: "false",
            retry_after: "",
          }),
        ]
      );
    }
    return result.rows;
  });
}

// Waiting and failing are different states. A "fixed" wait is a successful
// worker pass that found nothing to do yet (for example no manager decision);
// it counts in wait_count and resets the failure streak. Only "exponential"
// failures grow retry_count, so one transient error after a long wait gets the
// first-failure backoff rather than the ceiling.
export function nextWorkerClaimState(current = {}, {
  error = "",
  retryMode = "none",
  retryDelayMs = 60_000,
  nowMs = Date.now(),
} = {}) {
  const prior = safeObject(current);
  const priorRetries = Math.max(0, Number(prior.retry_count) || 0);
  const priorWaits = Math.max(0, Number(prior.wait_count) || 0);
  const retryCount = retryMode === "exponential" ? priorRetries + 1 : retryMode === "fixed" ? 0 : priorRetries;
  const waitCount = retryMode === "fixed" ? priorWaits + 1 : priorWaits;
  const delayMs = retryMode === "exponential"
    ? taskReviewRetryDelayMs(Math.max(0, retryCount - 1))
    : retryMode === "fixed"
      ? Math.max(1000, Number(retryDelayMs) || 60_000)
      : 0;
  return {
    ...prior,
    processing: "false",
    last_error: safeText(error, 1000),
    updated_at: new Date(nowMs).toISOString(),
    retry_count: retryCount,
    wait_count: waitCount,
    retry_after: delayMs > 0 ? new Date(nowMs + delayMs).toISOString() : "",
  };
}

export async function clearWorkerClaim({
  taskId,
  workerName,
  error = "",
  retryMode = "none",
  retryDelayMs = 60_000,
}) {
  return transaction(async (client) => {
    const current = await client.query(
      `
        SELECT metadata_json #> $2::text[] AS worker_state
        FROM task_projections
        WHERE task_id = $1
        FOR UPDATE
      `,
      [taskId, ["workers", workerName]]
    );
    if (!current.rows[0]) return null;
    const next = nextWorkerClaimState(current.rows[0].worker_state, {
      error,
      retryMode,
      retryDelayMs,
    });
    await client.query(
      `
        UPDATE task_projections
        SET metadata_json = jsonb_set(
              jsonb_set(metadata_json, '{workers}', COALESCE(metadata_json->'workers', '{}'::jsonb), true),
              $2::text[],
              $3::jsonb,
              true
            ),
            updated_at = now()
        WHERE task_id = $1
      `,
      [taskId, ["workers", workerName], JSON.stringify(next)]
    );
    return next;
  });
}

export async function markWorkerPublished({ taskId, workerName, published = {} }) {
  await query(
    `
      UPDATE task_projections
      SET metadata_json = jsonb_set(
            jsonb_set(metadata_json, '{workers}', COALESCE(metadata_json->'workers', '{}'::jsonb), true),
            $2::text[],
            $3::jsonb,
            true
          ),
          updated_at = now()
      WHERE task_id = $1
    `,
    [
      taskId,
      ["workers", workerName],
      JSON.stringify({
        processing: "false",
        published: "true",
        published_at: new Date().toISOString(),
        tx_hash: safeText(published.txHash, 120),
        cid: safeText(published.cid, 240),
      }),
    ]
  );
}

export async function acquireReviewPublicationLock({ taskId, workerName, metadata = {} } = {}) {
  const staleSeconds = workerClaimStaleSeconds();
  const result = await query(
    `
      INSERT INTO task_review_publications (
        task_id, worker_name, status, metadata_json, reserved_at, updated_at
      )
      VALUES ($1, $2, 'reserved', $3::jsonb, now(), now())
      ON CONFLICT (task_id, worker_name) DO UPDATE
      SET status = 'reserved',
          error = '',
          metadata_json = task_review_publications.metadata_json || EXCLUDED.metadata_json,
          reserved_at = now(),
          updated_at = now()
      WHERE (
          task_review_publications.status = 'retry_wait'
          AND COALESCE(
                NULLIF(task_review_publications.metadata_json->>'retry_after', '')::timestamptz,
                '-infinity'::timestamptz
              ) <= now()
        )
        OR (
          task_review_publications.worker_name = 'verification_request'
          AND task_review_publications.status IN ('reserved', 'error')
          AND task_review_publications.source_tx_hash = ''
          AND task_review_publications.source_cid = ''
          AND task_review_publications.updated_at < now() - ($4::int * interval '1 second')
        )
      RETURNING task_id, worker_name, status, source_tx_hash, source_cid, metadata_json
    `,
    [taskId, workerName, JSON.stringify(safeObject(metadata)), staleSeconds]
  );
  if (result.rows[0]) return { acquired: true, row: result.rows[0] };
  const existing = await query(
    `
      SELECT task_id, worker_name, status, source_tx_hash, source_cid, metadata_json, reserved_at, published_at, updated_at
      FROM task_review_publications
      WHERE task_id = $1 AND worker_name = $2
      LIMIT 1
    `,
    [taskId, workerName]
  );
  return { acquired: false, row: existing.rows[0] || null };
}

export async function markReviewPublicationPublished({ taskId, workerName, published = {}, metadata = {} } = {}) {
  await query(
    `
      UPDATE task_review_publications
      SET status = 'published',
          source_tx_hash = $3,
          source_cid = $4,
          metadata_json = COALESCE(metadata_json, '{}'::jsonb) || $5::jsonb,
          forensic_cid = CASE WHEN $6::text <> '' THEN $6 ELSE forensic_cid END,
          forensic_digest = CASE WHEN $7::text <> '' THEN $7 ELSE forensic_digest END,
          signature_json = CASE WHEN $8::jsonb <> '{}'::jsonb THEN $8::jsonb ELSE signature_json END,
          published_at = now(),
          updated_at = now()
      WHERE task_id = $1 AND worker_name = $2
    `,
    [
      taskId,
      workerName,
      safeText(published.txHash, 120),
      safeText(published.cid, 240),
      JSON.stringify(safeObject(metadata)),
      safeText(published.forensicCid, 240),
      safeText(published.forensicDigest, 180),
      JSON.stringify(safeObject(published.signature)),
    ]
  );
}

export async function markReviewPublicationError({ taskId, workerName, error = "", metadata = {} } = {}) {
  await query(
    `
      UPDATE task_review_publications
      SET status = 'error',
          error = $3,
          metadata_json = COALESCE(metadata_json, '{}'::jsonb) || $4::jsonb,
          updated_at = now()
      WHERE task_id = $1 AND worker_name = $2
    `,
    [taskId, workerName, safeText(error, 1000), JSON.stringify(safeObject(metadata))]
  );
}

export async function markReviewPublicationRetryWait({ taskId, workerName, error = "", metadata = {} } = {}) {
  return transaction(async (client) => {
    const current = await client.query(
      `
        SELECT metadata_json
        FROM task_review_publications
        WHERE task_id = $1 AND worker_name = $2
        FOR UPDATE
      `,
      [taskId, workerName]
    );
    if (!current.rows[0]) return null;
    const currentMetadata = safeObject(current.rows[0].metadata_json);
    const retryCount = Math.max(0, Number(currentMetadata.retry_count) || 0) + 1;
    const retryAfter = new Date(Date.now() + taskReviewRetryDelayMs(retryCount - 1)).toISOString();
    const nextMetadata = {
      ...currentMetadata,
      ...safeObject(metadata),
      retry_count: retryCount,
      retry_after: retryAfter,
      submission_attempted: false,
    };
    await client.query(
      `
        UPDATE task_review_publications
        SET status = 'retry_wait',
            error = $3,
            metadata_json = $4::jsonb,
            updated_at = now()
        WHERE task_id = $1 AND worker_name = $2
      `,
      [taskId, workerName, safeText(error, 1000), JSON.stringify(nextMetadata)]
    );
    return { retryCount, retryAfter };
  });
}

export async function releaseReviewPublicationLock({ taskId, workerName } = {}) {
  await query(
    `
      DELETE FROM task_review_publications
      WHERE task_id = $1 AND worker_name = $2 AND status = 'reserved'
    `,
    [taskId, workerName]
  );
}

export function publicationLockPublishedRef(lockRow = {}) {
  const txHash = safeText(lockRow?.source_tx_hash, 120);
  const cid = safeText(lockRow?.source_cid, 240);
  if (!txHash && !cid) return null;
  return { txHash, cid };
}

export function directWritePublishedRef(recorded = {}, extra = {}) {
  const event = safeObject(recorded.event);
  return {
    txHash: safeText(event.sourceTxHash, 240),
    cid: safeText(event.sourceCid, 240),
    digest: event.eventDigest ? `sha256:${event.eventDigest}` : "",
    ...safeObject(extra),
  };
}

export async function directWriteReviewTransition({
  row = {},
  transition = "",
  payload = {},
  metadata = {},
  sourceTxHash = "",
  sourceCid = "",
} = {}) {
  return applyOffchainTaskTransition({
    accountId: row.account_id,
    walletAddress: row.subject_wallet,
    task: row,
    transition,
    payload: {
      offchainPayload: payload,
      sourceTxHash,
      sourceCid,
      cid: sourceCid,
    },
    metadata: {
      source: "task_review_worker",
      ...safeObject(metadata),
    },
  });
}
