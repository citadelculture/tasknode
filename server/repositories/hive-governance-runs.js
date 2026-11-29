// Postgres + in-memory repository for dual-host 4x B200 DeepInfer Vast governance runs.

import { databaseEnabled, query, transactionCommand } from "../db/pool.js";
import { GOVERNANCE_ENTRY_001 } from "../../shared/governance-entry001.js";

function parseRow(row) {
  if (!row) return null;
  return {
    ...row,
    quoted_hourly_usd: Number(row.quoted_hourly_usd || 0),
    spend_ceiling_usd: Number(row.spend_ceiling_usd || 0),
  };
}

// The session brief is the description the founder uploaded on the governance page.
// A run started from that page (not from a chat mention) carries it as its question text.
const BRIEF_MIN_CHARS = 2000;

function isUploadedBriefKey(key = "") {
  const k = String(key || "");
  return !k.startsWith("nostr-") && !k.startsWith("mention-");
}

function briefFromRun(row) {
  if (!row) return null;
  return {
    run_id: row.run_id,
    title: row.title || "",
    text: row.question_text || "",
    packet_cid: row.packet_cid || "",
    packet_sha256: row.packet_sha256 || "",
    created_at: row.created_at || null,
  };
}

export function createInMemoryGovernanceRunsStore() {
  const runs = new Map();
  const byIdempotency = new Map();
  const events = new Map();
  const turns = new Map();

  return {
    async createOrGetRun(record, initialEvent) {
      const existingId = byIdempotency.get(record.idempotency_key);
      if (existingId && runs.has(existingId)) {
        return { created: false, run: runs.get(existingId) };
      }
      const nowIso = new Date().toISOString();
      const row = parseRow({
        ...record,
        created_at: record.created_at || nowIso,
        updated_at: nowIso,
      });
      runs.set(row.run_id, row);
      byIdempotency.set(row.idempotency_key, row.run_id);
      events.set(row.run_id, []);
      if (initialEvent) {
        events.get(row.run_id).push({
          run_id: row.run_id,
          seq: 1,
          state: initialEvent.state || row.state,
          summary: initialEvent.summary,
          payload_json: initialEvent.payload || {},
          created_at: nowIso,
        });
      }
      return { created: true, run: row };
    },

    async getRun(runId) {
      return runs.get(runId) || null;
    },

    async listRuns({ limit = 30 } = {}) {
      return [...runs.values()]
        .sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))
        .slice(0, limit);
    },

    async listRunEvents(runId) {
      return [...(events.get(runId) || [])].sort((a, b) => a.seq - b.seq);
    },

    async appendRunEvent(runId, { state, summary, payload = {} }) {
      const list = events.get(runId) || [];
      const seq = list.length + 1;
      const item = {
        run_id: runId,
        seq,
        state: String(state || ""),
        summary: String(summary || ""),
        payload_json: payload || {},
        created_at: new Date().toISOString(),
      };
      list.push(item);
      events.set(runId, list);
      return item;
    },

    async updateRun(runId, patch = {}) {
      const cur = runs.get(runId);
      if (!cur) return null;
      const next = parseRow({
        ...cur,
        ...patch,
        updated_at: new Date().toISOString(),
      });
      runs.set(runId, next);
      return next;
    },

    async requestStopRun(runId, { reason = "operator_stop", actor = "goodalexander" } = {}) {
      const cur = runs.get(runId);
      if (!cur) return null;
      if (cur.stop_requested_at) {
        return { alreadyStopped: true, run: cur };
      }
      const nowIso = new Date().toISOString();
      const nextOutcome = cur.outcome === "pending" ? "cancelled" : cur.outcome;
      const nextState = cur.state === "released" ? "released" : "stopping";
      const next = parseRow({
        ...cur,
        state: nextState,
        outcome: nextOutcome,
        stop_requested_at: nowIso,
        stop_reason: reason,
        public_reason: cur.public_reason || `Stop requested by ${actor}`,
        updated_at: nowIso,
      });
      runs.set(runId, next);
      await this.appendRunEvent(runId, {
        state: nextState,
        summary: `Stop requested by ${actor}`,
        payload: { reason, actor },
      });
      return { alreadyStopped: false, run: next };
    },

    async listRunsNeedingReconciliation() {
      return [...runs.values()].filter((r) => r.state !== "released");
    },

    async listTurns(runId) {
      return [...(turns.get(runId) || [])].sort((a, b) => a.seq - b.seq);
    },

    async addTurn(runId, turn) {
      const list = turns.get(runId) || [];
      const dup = turn.event_id
        ? list.find((t) => t.event_id === turn.event_id)
        : null;
      if (dup) return { created: false, turn: dup };
      const seq = list.length + 1;
      const nowIso = new Date().toISOString();
      const row = {
        run_id: runId,
        turn_id: `${runId}-t${seq}`,
        seq,
        event_id: turn.event_id || "",
        question_text: turn.question_text || "",
        question_prompt: turn.question_prompt || "",
        prompt_sha256: turn.prompt_sha256 || "",
        prompt_cid: turn.prompt_cid || "",
        status: "pending",
        receipts_json: {},
        verification_json: {},
        answer_text: "",
        prev_entry_sha256: "",
        entry_sha256: "",
        bundle_cid: "",
        created_at: nowIso,
        updated_at: nowIso,
      };
      list.push(row);
      turns.set(runId, list);
      return { created: true, turn: row };
    },

    async updateTurn(runId, turnId, patch = {}) {
      const list = turns.get(runId) || [];
      const idx = list.findIndex((t) => t.turn_id === turnId);
      if (idx < 0) return null;
      list[idx] = {
        ...list[idx],
        ...patch,
        updated_at: new Date().toISOString(),
      };
      return list[idx];
    },

    async mergeTurnReceipts(runId, turnId, incoming = {}) {
      const list = turns.get(runId) || [];
      const idx = list.findIndex((t) => t.turn_id === turnId);
      if (idx < 0) return null;
      list[idx] = {
        ...list[idx],
        receipts_json: { ...(list[idx].receipts_json || {}), ...incoming },
        updated_at: new Date().toISOString(),
      };
      return list[idx];
    },

    async claimTurnStatus(runId, turnId, fromStatus, toStatus) {
      const list = turns.get(runId) || [];
      const idx = list.findIndex(
        (t) => t.turn_id === turnId && t.status === fromStatus,
      );
      if (idx < 0) return null;
      list[idx] = {
        ...list[idx],
        status: toStatus,
        updated_at: new Date().toISOString(),
      };
      return list[idx];
    },

    async getLatestUploadedBrief() {
      const uploaded = [...runs.values()]
        .filter(
          (r) =>
            isUploadedBriefKey(r.idempotency_key) &&
            String(r.question_text || "").length >= BRIEF_MIN_CHARS,
        )
        .sort(
          (a, b) =>
            Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0),
        );
      return briefFromRun(uploaded[0]);
    },

    async getLatestVerifiedHead() {
      const verified = [...runs.values()]
        .filter((r) => r.outcome === "verified" && r.entry_sha256)
        .sort(
          (a, b) =>
            Date.parse(b.updated_at || b.created_at || 0) -
            Date.parse(a.updated_at || a.created_at || 0),
        );
      return (
        verified[0]?.entry_sha256 || GOVERNANCE_ENTRY_001.head_entry_sha256
      );
    },

    async getRolling30DayReservedUsd() {
      const cutoff = Date.now() - 30 * 86400 * 1000;
      let total = 0;
      for (const r of runs.values()) {
        if (Date.parse(r.created_at || 0) >= cutoff) {
          total += Number(r.billing_json?.final_charge_usd ?? r.spend_ceiling_usd ?? 0);
        }
      }
      return Number(total.toFixed(2));
    },
  };
}

export function createPostgresGovernanceRunsStore() {
  return {
    async createOrGetRun(record, initialEvent) {
      return transactionCommand(async () => {
        const existing = await query("SELECT * FROM hive_governance_runs WHERE idempotency_key = $1", [
          record.idempotency_key,
        ]);
        if (existing.rows[0]) {
          return { created: false, run: parseRow(existing.rows[0]) };
        }
        const res = await query(
          `INSERT INTO hive_governance_runs(
            run_id, session_id, channel_id, operator_account_id, idempotency_key,
            title, question_text, state, outcome,
            model_id, model_revision, prebuilt_id, prebuilt_revision, image_digest, native_profile_sha256,
            packet_json, packet_sha256, packet_cid, snapshot_json, snapshot_cid,
            quote_json, quoted_hourly_usd, spend_ceiling_usd, quote_expires_at, deadline_at,
            hosts_json, host_tokens_sha256, prev_entry_sha256, public_reason
          ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8, $9,
            $10, $11, $12, $13, $14, $15,
            $16::jsonb, $17, $18, $19::jsonb, $20,
            $21::jsonb, $22, $23, $24, $25,
            $26::jsonb, $27::jsonb, $28, $29
          ) RETURNING *`,
          [
            record.run_id,
            record.session_id || null,
            record.channel_id || "",
            record.operator_account_id,
            record.idempotency_key,
            record.title || "",
            record.question_text || "",
            record.state || "requested",
            record.outcome || "pending",
            record.model_id,
            record.model_revision,
            record.prebuilt_id,
            record.prebuilt_revision,
            record.image_digest,
            record.native_profile_sha256 || "",
            JSON.stringify(record.packet_json || {}),
            record.packet_sha256 || "",
            record.packet_cid || "",
            JSON.stringify(record.snapshot_json || {}),
            record.snapshot_cid || "",
            JSON.stringify(record.quote_json || {}),
            Number(record.quoted_hourly_usd || 0),
            Number(record.spend_ceiling_usd || 150),
            record.quote_expires_at || null,
            record.deadline_at || null,
            JSON.stringify(record.hosts_json || {}),
            JSON.stringify(record.host_tokens_sha256 || {}),
            record.prev_entry_sha256 || "",
            record.public_reason || "",
          ]
        );
        const created = parseRow(res.rows[0]);
        if (initialEvent) {
          await query(
            `INSERT INTO hive_governance_run_events(run_id, seq, state, summary, payload_json)
             VALUES ($1, 1, $2, $3, $4::jsonb)
             ON CONFLICT (run_id, seq) DO NOTHING`,
            [
              created.run_id,
              initialEvent.state || created.state,
              initialEvent.summary || "Run requested",
              JSON.stringify(initialEvent.payload || {}),
            ]
          );
        }
        return { created: true, run: created };
      });
    },

    async getRun(runId) {
      const res = await query("SELECT * FROM hive_governance_runs WHERE run_id = $1", [runId]);
      return parseRow(res.rows[0] || null);
    },

    async listRuns({ limit = 30 } = {}) {
      const res = await query("SELECT * FROM hive_governance_runs ORDER BY created_at DESC LIMIT $1", [limit]);
      return res.rows.map(parseRow);
    },

    async listRunEvents(runId) {
      const res = await query(
        "SELECT id, run_id, seq, state, summary, payload_json, created_at FROM hive_governance_run_events WHERE run_id = $1 ORDER BY seq ASC",
        [runId]
      );
      return res.rows;
    },

    async appendRunEvent(runId, { state, summary, payload = {} }) {
      return transactionCommand(async () => {
        await query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`gov-run-ev:${runId}`]);
        const seqRes = await query(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM hive_governance_run_events WHERE run_id = $1",
          [runId]
        );
        const seq = Number(seqRes.rows[0]?.next_seq || 1);
        const res = await query(
          `INSERT INTO hive_governance_run_events(run_id, seq, state, summary, payload_json)
           VALUES ($1, $2, $3, $4, $5::jsonb)
           RETURNING id, run_id, seq, state, summary, payload_json, created_at`,
          [runId, seq, String(state || ""), String(summary || ""), JSON.stringify(payload || {})]
        );
        return res.rows[0];
      });
    },

    async updateRun(runId, patch = {}) {
      const allowed = [
        "state",
        "outcome",
        "hosts_json",
        "receipts_json",
        "verification_json",
        "answer_text",
        "reasoning_sha256",
        "raw_output_sha256",
        "output_token_ids_sha256",
        "rendered_prompt_sha256",
        "bundle_cid",
        "entry_sha256",
        "stop_requested_at",
        "stop_reason",
        "released_at",
        "billing_json",
        "public_reason",
        "deadline_at",
      ];
      const jsonCols = new Set(["hosts_json", "receipts_json", "verification_json", "billing_json"]);
      const sets = [];
      const values = [runId];
      for (const key of allowed) {
        if (!(key in patch)) continue;
        values.push(jsonCols.has(key) ? JSON.stringify(patch[key] ?? {}) : patch[key]);
        sets.push(`${key} = $${values.length}${jsonCols.has(key) ? "::jsonb" : ""}`);
      }
      if (!sets.length) return this.getRun(runId);
      sets.push("updated_at = now()");
      const res = await query(
        `UPDATE hive_governance_runs SET ${sets.join(", ")} WHERE run_id = $1 RETURNING *`,
        values
      );
      return parseRow(res.rows[0] || null);
    },

    async requestStopRun(runId, { reason = "operator_stop", actor = "goodalexander" } = {}) {
      return transactionCommand(async () => {
        const res = await query("SELECT * FROM hive_governance_runs WHERE run_id = $1 FOR UPDATE", [runId]);
        const cur = parseRow(res.rows[0] || null);
        if (!cur) return null;
        if (cur.stop_requested_at) {
          return { alreadyStopped: true, run: cur };
        }
        const nextOutcome = cur.outcome === "pending" ? "cancelled" : cur.outcome;
        const nextState = cur.state === "released" ? "released" : "stopping";
        const updatedRes = await query(
          `UPDATE hive_governance_runs
           SET state = $2,
               outcome = $3,
               stop_requested_at = now(),
               stop_reason = $4,
               public_reason = CASE WHEN public_reason = '' THEN $5 ELSE public_reason END,
               updated_at = now()
           WHERE run_id = $1
           RETURNING *`,
          [runId, nextState, nextOutcome, reason, `Stop requested by ${actor}`]
        );
        const seqRes = await query(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM hive_governance_run_events WHERE run_id = $1",
          [runId]
        );
        await query(
          `INSERT INTO hive_governance_run_events(run_id, seq, state, summary, payload_json)
           VALUES ($1, $2, $3, $4, $5::jsonb)`,
          [
            runId,
            Number(seqRes.rows[0]?.next_seq || 1),
            nextState,
            `Stop requested by ${actor}`,
            JSON.stringify({ reason, actor }),
          ]
        );
        return { alreadyStopped: false, run: parseRow(updatedRes.rows[0]) };
      });
    },

    async listRunsNeedingReconciliation() {
      const res = await query(
        "SELECT * FROM hive_governance_runs WHERE state <> 'released' ORDER BY created_at ASC LIMIT 20"
      );
      return res.rows.map(parseRow);
    },

    async listTurns(runId) {
      const res = await query(
        "SELECT * FROM hive_governance_run_turns WHERE run_id = $1 ORDER BY seq ASC",
        [runId],
      );
      return res.rows;
    },

    async addTurn(runId, turn) {
      return transactionCommand(async () => {
        await query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          `gov-run-turn:${runId}`,
        ]);
        if (turn.event_id) {
          const dup = await query(
            "SELECT * FROM hive_governance_run_turns WHERE run_id = $1 AND event_id = $2",
            [runId, turn.event_id],
          );
          if (dup.rows[0]) return { created: false, turn: dup.rows[0] };
        }
        const seqRes = await query(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM hive_governance_run_turns WHERE run_id = $1",
          [runId],
        );
        const seq = Number(seqRes.rows[0]?.next_seq || 1);
        const res = await query(
          `INSERT INTO hive_governance_run_turns(run_id, turn_id, seq, event_id, question_text, question_prompt, prompt_sha256, prompt_cid)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
          [
            runId,
            `${runId}-t${seq}`,
            seq,
            turn.event_id || "",
            turn.question_text || "",
            turn.question_prompt || "",
            turn.prompt_sha256 || "",
            turn.prompt_cid || "",
          ],
        );
        return { created: true, turn: res.rows[0] };
      });
    },

    async updateTurn(runId, turnId, patch = {}) {
      const allowed = [
        "status",
        "receipts_json",
        "verification_json",
        "answer_text",
        "prev_entry_sha256",
        "entry_sha256",
        "bundle_cid",
        "prompt_cid",
        "posted_at",
      ];
      const jsonCols = new Set(["receipts_json", "verification_json"]);
      const sets = [];
      const values = [runId, turnId];
      for (const key of allowed) {
        if (!(key in patch)) continue;
        values.push(
          jsonCols.has(key) ? JSON.stringify(patch[key] ?? {}) : patch[key],
        );
        sets.push(
          `${key} = $${values.length}${jsonCols.has(key) ? "::jsonb" : ""}`,
        );
      }
      if (!sets.length) return null;
      sets.push("updated_at = now()");
      const res = await query(
        `UPDATE hive_governance_run_turns SET ${sets.join(", ")} WHERE run_id = $1 AND turn_id = $2 RETURNING *`,
        values,
      );
      return res.rows[0] || null;
    },

    async mergeTurnReceipts(runId, turnId, incoming = {}) {
      const res = await query(
        `UPDATE hive_governance_run_turns SET receipts_json = receipts_json || $3::jsonb, updated_at = now()
         WHERE run_id = $1 AND turn_id = $2 RETURNING *`,
        [runId, turnId, JSON.stringify(incoming || {})],
      );
      return res.rows[0] || null;
    },

    async claimTurnStatus(runId, turnId, fromStatus, toStatus) {
      const res = await query(
        `UPDATE hive_governance_run_turns SET status = $4, updated_at = now()
         WHERE run_id = $1 AND turn_id = $2 AND status = $3 RETURNING *`,
        [runId, turnId, fromStatus, toStatus],
      );
      return res.rows[0] || null;
    },

    async getLatestUploadedBrief() {
      const res = await query(
        `SELECT run_id, title, question_text, packet_cid, packet_sha256, idempotency_key, created_at
         FROM hive_governance_runs
         WHERE idempotency_key NOT LIKE 'nostr-%' AND idempotency_key NOT LIKE 'mention-%'
           AND length(question_text) >= $1
         ORDER BY created_at DESC LIMIT 1`,
        [BRIEF_MIN_CHARS],
      );
      return briefFromRun(res.rows[0]);
    },

    async getLatestVerifiedHead() {
      const res = await query(
        "SELECT entry_sha256 FROM hive_governance_runs WHERE outcome = 'verified' AND entry_sha256 <> '' ORDER BY updated_at DESC LIMIT 1",
      );
      return res.rows[0]?.entry_sha256 || GOVERNANCE_ENTRY_001.head_entry_sha256;
    },

    async getRolling30DayReservedUsd() {
      const res = await query(
        `SELECT COALESCE(SUM(
           COALESCE((billing_json->>'final_charge_usd')::numeric, spend_ceiling_usd)
         ), 0) AS total
         FROM hive_governance_runs
         WHERE created_at >= now() - interval '30 days'`
      );
      return Number(Number(res.rows[0]?.total || 0).toFixed(2));
    },
  };
}

let cachedDefaultStore = null;
export function getDefaultGovernanceRunsStore() {
  if (databaseEnabled()) return createPostgresGovernanceRunsStore();
  if (!cachedDefaultStore) cachedDefaultStore = createInMemoryGovernanceRunsStore();
  return cachedDefaultStore;
}
