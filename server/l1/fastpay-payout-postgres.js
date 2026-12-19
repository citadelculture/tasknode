import { randomUUID } from "node:crypto";
import { cancelledOrderHistory } from "./fastpay-stuck-orders.js";
import { databaseEnabled, query as defaultQuery, transaction as defaultTransaction } from "../db/pool.js";

function safeText(value = "", max = 2000) {
  return String(value ?? "").trim().slice(0, max);
}

function clampMs(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function rowToPoolObject(row) {
  if (!row) return null;
  return {
    objectId: row.object_id,
    valueAtoms: BigInt(row.value_atoms),
    version: Number(row.version),
    nonce: Number(row.nonce),
    leasedBy: row.leased_by_payout_id || null,
    leaseToken: row.lease_token || "",
  };
}

function rowToPayout(row) {
  if (!row) return null;
  const record = row.record_json && typeof row.record_json === "object" ? row.record_json : {};
  return {
    ...record,
    payoutId: row.payout_id,
    taskId: row.task_id || record.taskId || "",
    lane: row.lane || record.lane || "fastpay",
    status: row.status,
    objectId: row.object_id,
    objectVersion: Number(row.object_version),
    orderHash: row.order_hash,
    lockId: row.lock_id || record.lockId || "",
    fallbackAttemptId: row.fallback_attempt_id || record.fallbackAttemptId || null,
    fallbackTxHash: row.fallback_tx_hash || record.fallbackTxHash || null,
    cid: row.cid || record.cid || "",
    rawEnvelopeHex: row.raw_envelope_hex || record.rawEnvelopeHex || "",
    lastError: row.last_error || record.lastError || "",
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at || ""),
  };
}

function rowToPinJob(row) {
  if (!row) return null;
  return {
    payoutId: row.payout_id,
    cid: row.cid,
    rawEnvelopeHex: row.raw_envelope_hex,
    taskId: row.task_id || "",
    schema: row.schema_name || "pf.reward.v1",
    status: row.status,
    attempts: Number(row.attempts || 0),
    lastError: row.last_error || "",
    nextAttemptAt: row.next_attempt_at,
    claimedBy: row.claimed_by || "",
    claimedAt: row.claimed_at,
    pinnedAt: row.pinned_at,
  };
}

function makePoolAdapter(pool) {
  if (!pool) {
    return {
      query: defaultQuery,
      transaction: defaultTransaction,
      isEnabled: databaseEnabled,
    };
  }
  return {
    query: (text, params = []) => pool.query(text, params),
    transaction: async (work) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await work(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Preserve original error.
        }
        throw error;
      } finally {
        client.release();
      }
    },
    isEnabled: () => true,
  };
}

function normalizePoolChangeObjects({ changeObject = null, changeObjects = null, createdObjects = null } = {}) {
  const raw = Array.isArray(changeObjects) && changeObjects.length
    ? changeObjects
    : Array.isArray(createdObjects) && createdObjects.length
      ? createdObjects
      : changeObject
        ? [changeObject]
        : [];
  const normalized = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const objectId = safeText(item.objectId || item.object_id || item.id, 200);
    if (!objectId) continue;
    const version = Number(item.version ?? 0);
    if (!Number.isSafeInteger(version) || version < 0) continue;
    let valueAtoms;
    try {
      valueAtoms = BigInt(item.valueAtoms ?? item.value_atoms ?? item.value ?? 0n);
    } catch {
      continue;
    }
    if (valueAtoms <= 0n) continue;
    const key = `${objectId}:${version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const nonce = Number(item.nonce ?? 0);
    normalized.push({
      objectId,
      version,
      valueAtoms: valueAtoms.toString(),
      nonce: Number.isSafeInteger(nonce) && nonce >= 0 ? nonce : 0,
    });
  }
  return normalized;
}

export class PostgresFastPayPayoutStore {
  constructor({
    pool = null,
    leaseTtlMs = 60_000,
    staleSubmitMs = 30_000,
  } = {}) {
    this.durable = true;
    this.db = makePoolAdapter(pool);
    this.leaseTtlMs = clampMs(leaseTtlMs, 60_000, 100, 3_600_000);
    this.staleSubmitMs = clampMs(staleSubmitMs, 30_000, 0, 3_600_000);
  }

  assertDatabaseReady() {
    if (!this.db.isEnabled()) {
      throw new Error("fastpay_postgres_store_database_disabled");
    }
  }

  async seedObjects(objects = []) {
    this.assertDatabaseReady();
    if (!Array.isArray(objects) || objects.length === 0) return { inserted: 0 };
    return this.db.transaction(async (client) => {
      let inserted = 0;
      for (const obj of objects) {
        const objectId = safeText(obj?.objectId, 200);
        const valueAtoms = BigInt(obj?.valueAtoms ?? 0n);
        const version = Number(obj?.version ?? 0);
        const nonce = Number(obj?.nonce ?? 0);
        if (!objectId || valueAtoms <= 0n || !Number.isSafeInteger(version) || version < 0) {
          throw new Error("fastpay_invalid_pool_object");
        }
        const res = await client.query(
          `
            INSERT INTO l1_fastpay_payout_objects (
              object_id, version, value_atoms, nonce, status
            )
            VALUES ($1, $2, $3, $4, 'available')
            ON CONFLICT DO NOTHING
          `,
          [objectId, version, valueAtoms.toString(), nonce]
        );
        inserted += res.rowCount || 0;
      }
      return { inserted };
    });
  }

  async listPoolObjects() {
    this.assertDatabaseReady();
    const res = await this.db.query(
      `
        SELECT *
        FROM l1_fastpay_payout_objects
        ORDER BY object_id ASC, version ASC
      `
    );
    return res.rows.map((row) => ({
      ...rowToPoolObject(row),
      status: row.status,
      spentBy: row.spent_by_payout_id || null,
    }));
  }

  async getPayout(payoutId) {
    this.assertDatabaseReady();
    const id = safeText(payoutId, 180);
    if (!id) return null;
    const res = await this.db.query(
      "SELECT * FROM l1_fastpay_payouts WHERE payout_id = $1",
      [id]
    );
    return rowToPayout(res.rows[0]);
  }

  // Orders stored but not settled, oldest first, for the operator route and the payout sweep. Ones younger than
  // `minAgeMs` may still be in flight and are left out. `idsOnly` leaves the orders in the database.
  async listUnsettledOrders({ minAgeMs = 600_000, limit = 200, idsOnly = false } = {}) {
    this.assertDatabaseReady();
    const res = await this.db.query(
      `SELECT payout_id, status, order_hash, updated_at, object_id, object_version,
              CASE WHEN $3 THEN NULL ELSE record_json->'signedOrder' END AS signed_order,
              CASE WHEN $3 THEN NULL ELSE record_json->>'recipientAccount' END AS recipient_account
         FROM l1_fastpay_payouts
        WHERE status IN ('order_persisted', 'submitting', 'submit_unknown')
          AND updated_at < now() - ($1::bigint * interval '1 millisecond')
        ORDER BY updated_at ASC LIMIT $2`,
      [clampMs(minAgeMs, 600_000, 0, 86_400_000), Math.min(Math.max(Number(limit) || 200, 1), 500), idsOnly === true]
    );
    return res.rows.map((row) => ({
      payoutId: row.payout_id, status: row.status, orderHash: row.order_hash, signedOrder: row.signed_order,
      recipientAccount: row.recipient_account || "", objectId: row.object_id, objectVersion: Number(row.object_version),
      updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at || ""),
    }));
  }

  // Where the payouts named and their tasks stand, for the operator route: states and times only. No order, no
  // envelope, no task content.
  async describePayoutTasks(payoutIds = []) {
    this.assertDatabaseReady();
    const ids = [...new Set((Array.isArray(payoutIds) ? payoutIds : []).map((id) => safeText(id, 180)).filter(Boolean))].slice(0, 500);
    if (!ids.length) return [];
    const iso = (value) => (value instanceof Date ? value.toISOString() : String(value || ""));
    const res = await this.db.query(
      `SELECT p.payout_id, p.status, p.order_hash, p.object_version, p.last_error, p.updated_at,
              CASE WHEN jsonb_typeof(p.record_json->'cancelledOrders') = 'array'
                   THEN jsonb_array_length(p.record_json->'cancelledOrders') ELSE 0 END AS cancelled_orders,
              t.status AS task_status, t.updated_at AS task_updated_at,
              t.metadata_json->'reward_payment_guard'->>'status' AS guard_status,
              t.metadata_json->'reward_payment_guard'->>'order_hash' AS guard_order_hash,
              t.metadata_json->'reward_payment_guard'->>'retry_after' AS guard_retry_after,
              t.metadata_json->'reward_payment_guard'->>'last_reconciliation_at' AS guard_last_reconciliation_at,
              t.metadata_json->'reward_payment_guard'->>'last_error' AS guard_last_error,
              t.metadata_json->'workers'->'reward_scoring'->>'published' AS reward_published,
              t.metadata_json->'workers'->'reward_scoring'->>'retry_after' AS worker_retry_after,
              pub.status AS publication_status, pub.error AS publication_error, pub.updated_at AS publication_updated_at,
              pub.metadata_json->>'retry_after' AS publication_retry_after
         FROM l1_fastpay_payouts p
         LEFT JOIN task_projections t ON t.task_id = p.task_id
         LEFT JOIN task_review_publications pub ON pub.task_id = p.task_id AND pub.worker_name = 'reward_scoring'
        WHERE p.payout_id = ANY($1::text[])`,
      [ids]
    );
    return res.rows.map((row) => ({
      payoutId: row.payout_id, status: row.status, orderHash: row.order_hash, objectVersion: Number(row.object_version),
      lastError: safeText(row.last_error, 200), updatedAt: iso(row.updated_at), cancelledOrders: Number(row.cancelled_orders || 0),
      task: row.task_status === null ? null : {
        status: row.task_status, updatedAt: iso(row.task_updated_at),
        guardStatus: row.guard_status || "", guardHoldsThisOrder: Boolean(row.guard_order_hash) && row.guard_order_hash === row.order_hash,
        guardRetryAfter: row.guard_retry_after || "", guardLastReconciliationAt: row.guard_last_reconciliation_at || "",
        guardLastError: safeText(row.guard_last_error, 200), rewardPublished: row.reward_published === "true",
        workerRetryAfter: row.worker_retry_after || "",
        publicationStatus: row.publication_status || "", publicationError: safeText(row.publication_error, 200),
        publicationUpdatedAt: iso(row.publication_updated_at), publicationRetryAfter: row.publication_retry_after || "",
      },
    }));
  }

  async getPayoutByOrderHash(orderHash) {
    this.assertDatabaseReady();
    const hash = safeText(orderHash, 128).toLowerCase();
    if (!hash) return null;
    const res = await this.db.query(
      "SELECT * FROM l1_fastpay_payouts WHERE order_hash = $1 LIMIT 1",
      [hash]
    );
    return rowToPayout(res.rows[0]);
  }

  async leaseObject({ payoutId, minAtoms, ownerToken = "" } = {}) {
    this.assertDatabaseReady();
    const id = safeText(payoutId, 180);
    const needed = BigInt(minAtoms ?? 0n);
    const token = safeText(ownerToken, 120) || `lease_${randomUUID()}`;
    return this.db.transaction(async (client) => {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('tasknode:fastpay:payout'), hashtext($1))",
        [id]
      );

      const persisted = await client.query(
        "SELECT * FROM l1_fastpay_payouts WHERE payout_id = $1",
        [id]
      );
      // A cancelled row holds a dead order; the reward takes a fresh object and replaces it (commitPreparedPayout).
      if (persisted.rows[0] && persisted.rows[0].status !== "cancelled") {
        return { alreadyPersisted: true, existingPayout: rowToPayout(persisted.rows[0]) };
      }

      const held = await client.query(
        `
          SELECT *,
            (leased_at IS NOT NULL AND leased_at > now() - ($2::text || ' milliseconds')::interval) AS lease_fresh
          FROM l1_fastpay_payout_objects
          WHERE status = 'leased' AND leased_by_payout_id = $1
          FOR UPDATE
        `,
        [id, String(this.leaseTtlMs)]
      );
      if (held.rows[0]) {
        const row = held.rows[0];
        if (row.lease_fresh && row.lease_token && row.lease_token !== token) {
          const error = new Error("fastpay_payout_in_progress");
          error.submissionAttempted = false;
          error.retryable = true;
          throw error;
        }
        const reclaimed = await client.query(
          `
            UPDATE l1_fastpay_payout_objects
            SET lease_token = $3, leased_at = now(), updated_at = now()
            WHERE object_id = $1 AND version = $2
            RETURNING *
          `,
          [row.object_id, row.version, token]
        );
        return rowToPoolObject(reclaimed.rows[0]);
      }

      const candidate = await client.query(
        `
          SELECT object_id, version
          FROM l1_fastpay_payout_objects
          WHERE status = 'available' AND value_atoms >= $1
          ORDER BY value_atoms ASC, object_id ASC, version ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        `,
        [needed.toString()]
      );
      if (!candidate.rows[0]) return null;

      const updated = await client.query(
        `
          UPDATE l1_fastpay_payout_objects
          SET
            status = 'leased',
            leased_by_payout_id = $3,
            lease_token = $4,
            leased_at = now(),
            updated_at = now()
          WHERE object_id = $1 AND version = $2 AND status = 'available'
          RETURNING *
        `,
        [candidate.rows[0].object_id, candidate.rows[0].version, id, token]
      );
      return rowToPoolObject(updated.rows[0]);
    });
  }

  async commitPreparedPayout(payoutId, record, { pinOutbox = null } = {}) {
    this.assertDatabaseReady();
    const id = safeText(payoutId, 180);
    return this.db.transaction(async (client) => {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('tasknode:fastpay:payout'), hashtext($1))",
        [id]
      );

      const existing = await client.query(
        "SELECT * FROM l1_fastpay_payouts WHERE payout_id = $1 FOR UPDATE",
        [id]
      );
      const reissue = existing.rows[0]?.status === "cancelled";
      if (existing.rows[0] && !reissue) {
        return { created: false, payout: rowToPayout(existing.rows[0]) };
      }

      const leased = await client.query(
        `
          SELECT *
          FROM l1_fastpay_payout_objects
          WHERE object_id = $1 AND version = $2 AND status = 'leased' AND leased_by_payout_id = $3
          FOR UPDATE
        `,
        [record.objectId, Number(record.objectVersion || 0), id]
      );
      if (!leased.rows[0]) {
        const error = new Error("fastpay_object_lease_lost");
        error.submissionAttempted = false;
        throw error;
      }

      // Issued again after a cancellation: the same row takes the new order, only while it is still cancelled.
      // The cancelled order goes into the row's history here, under the row lock, whatever the caller last read.
      if (reissue) record = { ...record, ...cancelledOrderHistory(rowToPayout(existing.rows[0])) };
      const inserted = await client.query(
        reissue
          ? `
          UPDATE l1_fastpay_payouts
          SET task_id = $2, lane = $3, status = 'order_persisted', object_id = $4, object_version = $5,
              order_hash = $6, lock_id = $7, cid = $8, raw_envelope_hex = $9, record_json = $10::jsonb,
              fallback_attempt_id = NULL, fallback_tx_hash = NULL,
              active_worker_token = '', active_worker_claimed_at = NULL, last_error = '', updated_at = now()
          WHERE payout_id = $1 AND status = 'cancelled'
          RETURNING *
        `
          : `
          INSERT INTO l1_fastpay_payouts (
            payout_id, task_id, lane, status, object_id, object_version,
            order_hash, lock_id, cid, raw_envelope_hex, record_json
          )
          VALUES ($1, $2, $3, 'order_persisted', $4, $5, $6, $7, $8, $9, $10::jsonb)
          RETURNING *
        `,
        [
          id,
          safeText(record.taskId, 180),
          safeText(record.lane || "fastpay", 40),
          record.objectId,
          Number(record.objectVersion || 0),
          safeText(record.orderHash, 128).toLowerCase(),
          safeText(record.lockId, 128).toLowerCase(),
          safeText(record.cid, 240),
          safeText(record.rawEnvelopeHex, 2_200_000),
          JSON.stringify(record),
        ]
      );

      if (!inserted.rows[0]) {
        throw Object.assign(new Error("fastpay_payout_reissue_lost"), { submissionAttempted: false, retryable: true });
      }

      if (pinOutbox?.cid && pinOutbox?.rawEnvelopeHex) {
        await client.query(
          `
            INSERT INTO l1_fastpay_pin_outbox (
              payout_id, cid, raw_envelope_hex, task_id, schema_name, status
            )
            VALUES ($1, $2, $3, $4, $5, 'queued')
            ON CONFLICT (payout_id) DO ${reissue ? `UPDATE SET cid = EXCLUDED.cid, raw_envelope_hex = EXCLUDED.raw_envelope_hex,
              status = 'queued', attempts = 0, last_error = '', next_attempt_at = now(), claimed_by = '', claimed_at = NULL,
              pinned_at = NULL, updated_at = now()` : "NOTHING"}
          `,
          [
            id,
            safeText(pinOutbox.cid, 240),
            safeText(pinOutbox.rawEnvelopeHex, 2_200_000),
            safeText(pinOutbox.taskId || record.taskId, 180),
            safeText(pinOutbox.schema || "pf.reward.v1", 120),
          ]
        );
      }

      return { created: true, payout: rowToPayout(inserted.rows[0]) };
    });
  }

  async claimSubmission(payoutId, workerToken = "") {
    this.assertDatabaseReady();
    const id = safeText(payoutId, 180);
    const token = safeText(workerToken, 120) || `sub_${randomUUID()}`;
    return this.db.transaction(async (client) => {
      const current = await client.query(
        `
          SELECT *,
            (
              active_worker_claimed_at IS NOT NULL
              AND active_worker_claimed_at > now() - ($2::text || ' milliseconds')::interval
            ) AS claim_fresh
          FROM l1_fastpay_payouts
          WHERE payout_id = $1
          FOR UPDATE
        `,
        [id, String(this.staleSubmitMs)]
      );
      const row = current.rows[0];
      if (!row) return { claimed: false, reason: "missing", payout: null };
      if (row.status === "confirmed" || row.status === "fallback_unknown" || row.status === "cancelled") {
        return { claimed: false, reason: row.status, payout: rowToPayout(row) };
      }
      if (row.status === "submitting" && row.claim_fresh && row.active_worker_token && row.active_worker_token !== token) {
        return { claimed: false, reason: "in_progress", payout: rowToPayout(row) };
      }
      const updated = await client.query(
        `
          UPDATE l1_fastpay_payouts
          SET
            status = 'submitting',
            active_worker_token = $2,
            active_worker_claimed_at = now(),
            record_json = record_json || jsonb_build_object('status', 'submitting'),
            updated_at = now()
          WHERE payout_id = $1
          RETURNING *
        `,
        [id, token]
      );
      return { claimed: true, workerToken: token, payout: rowToPayout(updated.rows[0]) };
    });
  }

  async savePayout(payoutId, record) {
    this.assertDatabaseReady();
    const id = safeText(payoutId, 180);
    const clearClaim = ["confirmed", "submit_unknown", "fallback_unknown", "cancelled"].includes(record.status);
    const res = await this.db.query(
      `
        UPDATE l1_fastpay_payouts
        SET
          lane = $2,
          status = $3,
          fallback_attempt_id = COALESCE($4, fallback_attempt_id),
          fallback_tx_hash = COALESCE($5, fallback_tx_hash),
          last_error = $6,
          active_worker_token = CASE WHEN $7::boolean THEN '' ELSE active_worker_token END,
          active_worker_claimed_at = CASE WHEN $7::boolean THEN NULL ELSE active_worker_claimed_at END,
          record_json = $8::jsonb,
          updated_at = now()
        WHERE payout_id = $1 AND order_hash = $9 AND status NOT IN ('confirmed', 'cancelled', 'fallback_unknown')
        RETURNING *
      `,
      [
        id,
        safeText(record.lane || "fastpay", 40),
        safeText(record.status, 40),
        record.fallbackAttemptId ? safeText(record.fallbackAttemptId, 180) : null,
        record.fallbackTxHash ? safeText(record.fallbackTxHash, 128).toLowerCase() : null,
        safeText(record.lastError, 1000),
        clearClaim,
        JSON.stringify(record),
        safeText(record.orderHash, 128).toLowerCase(),
      ]
    );
    // A row that is closed, or that now holds another order, is not this record's to write; it is returned as it is.
    return res.rows[0] ? rowToPayout(res.rows[0]) : this.getPayout(id);
  }

  async confirmPayout({ payoutId, record, objectId, objectVersion, changeObject = null, changeObjects = null, createdObjects = null } = {}) {
    this.assertDatabaseReady();
    const id = safeText(payoutId, 180);
    const nextObjects = normalizePoolChangeObjects({ changeObject, changeObjects, createdObjects });
    const isConsensusFallback = record.receipt?.lane === "consensus_pft" || record.lane === "consensus_pft";
    return this.db.transaction(async (client) => {
      // Claim the terminal confirmation transition FIRST so a losing/stale update NEVER mutates the object pool.
      const statusClause = isConsensusFallback
        ? "status NOT IN ('confirmed', 'cancelled')"
        : "status NOT IN ('confirmed', 'cancelled', 'fallback_unknown')";
      const updated = await client.query(
        `
          UPDATE l1_fastpay_payouts
          SET
            lane = $2,
            status = 'confirmed',
            fallback_tx_hash = COALESCE($3, fallback_tx_hash),
            active_worker_token = '',
            active_worker_claimed_at = NULL,
            last_error = '',
            record_json = $4::jsonb,
            updated_at = now()
          WHERE payout_id = $1 AND order_hash = $5 AND ${statusClause}
          RETURNING *
        `,
        [
          id,
          safeText(record.lane || "fastpay", 40),
          record.receipt?.lane === "consensus_pft" ? safeText(record.receipt.txHash, 128).toLowerCase() : null,
          JSON.stringify({ ...record, status: "confirmed" }),
          safeText(record.orderHash, 128).toLowerCase(),
        ]
      );
      if (!updated.rows[0]) {
        const current = await client.query("SELECT * FROM l1_fastpay_payouts WHERE payout_id = $1", [id]);
        return rowToPayout(current.rows[0]);
      }
      await client.query(
        `
          UPDATE l1_fastpay_payout_objects
          SET
            status = 'spent',
            leased_by_payout_id = NULL,
            lease_token = '',
            leased_at = NULL,
            spent_by_payout_id = $3,
            updated_at = now()
          WHERE object_id = $1 AND version = $2 AND leased_by_payout_id = $3
        `,
        [objectId, Number(objectVersion || 0), id]
      );
      for (const nextObj of nextObjects) {
        await client.query(
          `
            INSERT INTO l1_fastpay_payout_objects (
              object_id, version, value_atoms, nonce, status
            )
            VALUES ($1, $2, $3, $4, 'available')
            ON CONFLICT DO NOTHING
          `,
          [
            nextObj.objectId,
            nextObj.version,
            nextObj.valueAtoms,
            nextObj.nonce,
          ]
        );
      }
      return rowToPayout(updated.rows[0]);
    });
  }

  async beginConsensusFallback({
    payoutId,
    record,
    objectId,
    objectVersion,
    recoveredObject,
    cancellationKind,
    fallbackAttemptId,
  } = {}) {
    this.assertDatabaseReady();
    const id = safeText(payoutId, 180);
    const attemptId = safeText(fallbackAttemptId, 180) || `fp_fb_${randomUUID()}`;
    return this.db.transaction(async (client) => {
      // The fallback pays on another lane. It may start only for the order the row still holds, and never for a
      // row that is closed; a worker left behind by an earlier order of this payout stops here.
      const current = await client.query("SELECT order_hash, status FROM l1_fastpay_payouts WHERE payout_id = $1 FOR UPDATE", [id]);
      if (current.rows[0]?.order_hash !== safeText(record?.orderHash, 128).toLowerCase()
          || ["confirmed", "cancelled", "fallback_unknown"].includes(current.rows[0].status)) {
        throw Object.assign(new Error("fastpay_fallback_payout_superseded"), { submissionAttempted: false });
      }
      await client.query(
        `
          UPDATE l1_fastpay_payout_objects
          SET
            status = 'retired',
            leased_by_payout_id = NULL,
            lease_token = '',
            leased_at = NULL,
            updated_at = now()
          WHERE object_id = $1 AND version = $2 AND leased_by_payout_id = $3
        `,
        [objectId, Number(objectVersion || 0), id]
      );
      if (recoveredObject && BigInt(recoveredObject.valueAtoms || 0n) > 0n) {
        await client.query(
          `
            INSERT INTO l1_fastpay_payout_objects (
              object_id, version, value_atoms, nonce, status
            )
            VALUES ($1, $2, $3, $4, 'available')
            ON CONFLICT DO NOTHING
          `,
          [
            safeText(recoveredObject.objectId, 200),
            Number(recoveredObject.version || 0),
            BigInt(recoveredObject.valueAtoms).toString(),
            Number(recoveredObject.nonce || 0),
          ]
        );
      }
      const nextRecord = {
        ...record,
        lane: "consensus_pft",
        status: "fallback_unknown",
        cancellation: cancellationKind,
        fallbackAttemptId: attemptId,
      };
      const updated = await client.query(
        `
          UPDATE l1_fastpay_payouts
          SET
            lane = 'consensus_pft',
            status = 'fallback_unknown',
            fallback_attempt_id = COALESCE(fallback_attempt_id, $2),
            active_worker_token = '',
            active_worker_claimed_at = NULL,
            record_json = $3::jsonb,
            updated_at = now()
          WHERE payout_id = $1
          RETURNING *
        `,
        [id, attemptId, JSON.stringify(nextRecord)]
      );
      return rowToPayout(updated.rows[0]);
    });
  }

  async cancelPayout({
    payoutId,
    record,
    objectId,
    objectVersion,
    recoveredObject = null,
    cancellationKind = "cancelled",
  } = {}) {
    this.assertDatabaseReady();
    const id = safeText(payoutId, 180);
    return this.db.transaction(async (client) => {
      const nextRecord = {
        ...record,
        status: "cancelled",
        cancellation: cancellationKind,
      };
      const updated = await client.query(
        `
          UPDATE l1_fastpay_payouts
          SET
            status = 'cancelled',
            active_worker_token = '',
            active_worker_claimed_at = NULL,
            last_error = $2,
            record_json = $3::jsonb,
            updated_at = now()
          WHERE payout_id = $1 AND order_hash = $4 AND status NOT IN ('confirmed', 'cancelled', 'fallback_unknown')
          RETURNING *
        `,
        [id, safeText(cancellationKind, 160), JSON.stringify(nextRecord), safeText(record?.orderHash, 128).toLowerCase()]
      );
      if (!updated.rows[0]) {
        const current = await client.query("SELECT * FROM l1_fastpay_payouts WHERE payout_id = $1", [id]);
        return rowToPayout(current.rows[0]);
      }
      // Never mark the old object version 'available' again without a verified higher-version recoveredObject;
      // retire the spent/locked version and only insert the recovered higher-version object when proven.
      await client.query(
        `
          UPDATE l1_fastpay_payout_objects
          SET status = 'retired', leased_by_payout_id = NULL, lease_token = '', leased_at = NULL, updated_at = now()
          WHERE object_id = $1 AND version = $2 AND leased_by_payout_id = $3
        `,
        [objectId, Number(objectVersion || 0), id]
      );
      if (
        recoveredObject
        && safeText(recoveredObject.objectId, 200) === safeText(objectId, 200)
        && Number(recoveredObject.version || 0) > Number(objectVersion || 0)
        && BigInt(recoveredObject.valueAtoms || 0n) > 0n
      ) {
        await client.query(
          `
            INSERT INTO l1_fastpay_payout_objects (
              object_id, version, value_atoms, nonce, status
            )
            VALUES ($1, $2, $3, $4, 'available')
            ON CONFLICT DO NOTHING
          `,
          [
            safeText(recoveredObject.objectId, 200),
            Number(recoveredObject.version || 0),
            BigInt(recoveredObject.valueAtoms).toString(),
            Number(recoveredObject.nonce || 0),
          ]
        );
      }
      return rowToPayout(updated.rows[0]);
    });
  }

  async completeObjectLease({ objectId, objectVersion = null, payoutId, changeObject = null, changeObjects = null, createdObjects = null } = {}) {
    this.assertDatabaseReady();
    const nextObjects = normalizePoolChangeObjects({ changeObject, changeObjects, createdObjects });
    return this.db.transaction(async (client) => {
      if (objectVersion !== null && objectVersion !== undefined) {
        await client.query(
          `
            UPDATE l1_fastpay_payout_objects
            SET status = 'spent', leased_by_payout_id = NULL, lease_token = '', leased_at = NULL,
                spent_by_payout_id = $3, updated_at = now()
            WHERE object_id = $1 AND version = $2 AND leased_by_payout_id = $3
          `,
          [objectId, Number(objectVersion), payoutId]
        );
      } else {
        await client.query(
          `
            UPDATE l1_fastpay_payout_objects
            SET status = 'spent', leased_by_payout_id = NULL, lease_token = '', leased_at = NULL,
                spent_by_payout_id = $2, updated_at = now()
            WHERE object_id = $1 AND status = 'leased' AND leased_by_payout_id = $2
          `,
          [objectId, payoutId]
        );
      }
      for (const nextObj of nextObjects) {
        await client.query(
          `
            INSERT INTO l1_fastpay_payout_objects (
              object_id, version, value_atoms, nonce, status
            )
            VALUES ($1, $2, $3, $4, 'available')
            ON CONFLICT DO NOTHING
          `,
          [
            nextObj.objectId,
            nextObj.version,
            nextObj.valueAtoms,
            nextObj.nonce,
          ]
        );
      }
    });
  }

  async releaseObjectLease({ objectId, objectVersion = null, payoutId, replaceObject = null } = {}) {
    this.assertDatabaseReady();
    return this.db.transaction(async (client) => {
      // Taken with the payout's own lock, so a release cannot interleave with the commit of that payout's order.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('tasknode:fastpay:payout'), hashtext($1))", [safeText(payoutId, 180)]);
      const targetFilter = objectVersion !== null && objectVersion !== undefined
        ? { sql: "object_id = $1 AND version = $2 AND leased_by_payout_id = $3", params: [objectId, Number(objectVersion), payoutId] }
        : { sql: "object_id = $1 AND status = 'leased' AND leased_by_payout_id = $2", params: [objectId, payoutId] };
      if (replaceObject) {
        await client.query(
          `
            UPDATE l1_fastpay_payout_objects
            SET status = 'retired', leased_by_payout_id = NULL, lease_token = '', leased_at = NULL, updated_at = now()
            WHERE ${targetFilter.sql}
          `,
          targetFilter.params
        );
        await client.query(
          `
            INSERT INTO l1_fastpay_payout_objects (
              object_id, version, value_atoms, nonce, status
            )
            VALUES ($1, $2, $3, $4, 'available')
            ON CONFLICT DO NOTHING
          `,
          [
            safeText(replaceObject.objectId, 200),
            Number(replaceObject.version || 0),
            BigInt(replaceObject.valueAtoms).toString(),
            Number(replaceObject.nonce || 0),
          ]
        );
      } else {
        // An object that a stored, live order of this payout names stays leased: that order may still spend it.
        await client.query(
          `
            UPDATE l1_fastpay_payout_objects
            SET status = 'available', leased_by_payout_id = NULL, lease_token = '', leased_at = NULL, updated_at = now()
            WHERE ${targetFilter.sql}
              AND NOT EXISTS (
                SELECT 1 FROM l1_fastpay_payouts live
                WHERE live.payout_id = l1_fastpay_payout_objects.leased_by_payout_id
                  AND live.object_id = l1_fastpay_payout_objects.object_id
                  AND live.object_version = l1_fastpay_payout_objects.version
                  AND live.status <> 'cancelled'
              )
          `,
          targetFilter.params
        );
      }
    });
  }

  async getPinOutboxJob(payoutId) {
    this.assertDatabaseReady();
    const res = await this.db.query(
      "SELECT * FROM l1_fastpay_pin_outbox WHERE payout_id = $1",
      [safeText(payoutId, 180)]
    );
    return rowToPinJob(res.rows[0]);
  }

  async markPinOutboxPinned({ payoutId, cid = "" } = {}) {
    this.assertDatabaseReady();
    const res = await this.db.query(
      `
        UPDATE l1_fastpay_pin_outbox
        SET
          status = 'pinned',
          attempts = GREATEST(attempts, 1),
          last_error = '',
          claimed_by = '',
          claimed_at = NULL,
          pinned_at = now(),
          updated_at = now()
        WHERE payout_id = $1 AND ($2 = '' OR cid = $2)
        RETURNING *
      `,
      [safeText(payoutId, 180), safeText(cid, 240)]
    );
    return rowToPinJob(res.rows[0]);
  }

  async markPinOutboxFailed({ payoutId, cid = "", error = "pin_failed", retryDelayMs = 5_000, maxAttempts = 20 } = {}) {
    this.assertDatabaseReady();
    const delayMs = clampMs(retryDelayMs, 5_000, 0, 3_600_000);
    const max = Math.max(1, Number(maxAttempts) || 20);
    const res = await this.db.query(
      `
        UPDATE l1_fastpay_pin_outbox
        SET
          attempts = CASE WHEN claimed_at IS NULL THEN attempts + 1 ELSE attempts END,
          status = CASE WHEN (CASE WHEN claimed_at IS NULL THEN attempts + 1 ELSE attempts END) >= $3::integer THEN 'failed' ELSE 'retry_wait' END,
          last_error = $2,
          next_attempt_at = now() + ($4::text || ' milliseconds')::interval,
          claimed_by = '',
          claimed_at = NULL,
          updated_at = now()
        WHERE payout_id = $1 AND status <> 'pinned' AND ($5 = '' OR cid = $5)
        RETURNING *
      `,
      [safeText(payoutId, 180), safeText(error, 1000), max, String(delayMs), safeText(cid, 240)]
    );
    return rowToPinJob(res.rows[0]);
  }

  async claimDuePinOutboxJobs({ workerId = `fastpay_pin_${process.pid}`, limit = 10, staleClaimMs = 60_000 } = {}) {
    this.assertDatabaseReady();
    const bounded = Math.min(100, Math.max(1, Number(limit) || 10));
    const staleMs = clampMs(staleClaimMs, 60_000, 0, 3_600_000);
    const res = await this.db.query(
      `
        UPDATE l1_fastpay_pin_outbox
        SET
          status = 'pinning',
          claimed_by = $1,
          claimed_at = now(),
          attempts = attempts + 1,
          updated_at = now()
        WHERE payout_id IN (
          SELECT payout_id
          FROM l1_fastpay_pin_outbox
          WHERE
            (status IN ('queued', 'retry_wait') AND next_attempt_at <= now())
            OR (status = 'pinning' AND claimed_at < now() - ($2::text || ' milliseconds')::interval)
          ORDER BY created_at ASC, payout_id ASC
          LIMIT $3
          FOR UPDATE SKIP LOCKED
        )
        RETURNING *
      `,
      [safeText(workerId, 160), String(staleMs), bounded]
    );
    return res.rows.map(rowToPinJob);
  }
}

export async function drainFastPayPinOutbox({
  store,
  pinEnvelope,
  workerId = `fastpay_pin_${process.pid}`,
  limit = 10,
  staleClaimMs = 60_000,
  retryDelayMs = 5_000,
} = {}) {
  if (!store || typeof store.claimDuePinOutboxJobs !== "function") {
    throw new Error("fastpay_pin_outbox_store_required");
  }
  if (typeof pinEnvelope !== "function") {
    throw new Error("fastpay_pin_envelope_fn_required");
  }
  const jobs = await store.claimDuePinOutboxJobs({ workerId, limit, staleClaimMs });
  const results = [];
  for (const job of jobs) {
    try {
      const res = await pinEnvelope({
        rawEnvelopeBytes: Buffer.from(job.rawEnvelopeHex, "hex"),
        cid: job.cid,
        taskId: job.taskId,
        payoutId: job.payoutId,
        schema: job.schema,
      });
      if (res && res.ok === false) {
        throw new Error(safeText(res.error || "pin_returned_not_ok", 500));
      }
      const updated = await store.markPinOutboxPinned({ payoutId: job.payoutId, cid: job.cid });
      results.push({ ok: true, payoutId: job.payoutId, cid: job.cid, job: updated });
    } catch (error) {
      const updated = await store.markPinOutboxFailed({
        payoutId: job.payoutId,
        cid: job.cid,
        error: error?.message || "pin_failed",
        retryDelayMs,
      });
      results.push({ ok: false, payoutId: job.payoutId, cid: job.cid, error: error?.message || "pin_failed", job: updated });
    }
  }
  return { claimed: jobs.length, pinned: results.filter((r) => r.ok).length, results };
}
