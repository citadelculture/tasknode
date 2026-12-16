import { CHAIN_ID as L1_CHAIN_ID } from "../../shared/l1-domain.js";
// Checkpoint persistence, atomic state transitions, and cross-account legacy
// CID safety lookups for 1-Click Historical IPFS Port (v4 -> postfiat.message.v1).
import { randomUUID } from "node:crypto";
import { databaseEnabled, query } from "../db/pool.js";

export const HISTORY_PORT_STATUSES = Object.freeze([
  "pending",
  "pinned",
  "anchored",
  "unpinned",
  "failed",
]);

const VALID_STATUSES = new Set(HISTORY_PORT_STATUSES);
const IDEMPOTENT_STATUSES = new Set(["pinned", "anchored", "unpinned"]);

const runtimeCheckpoints = new Map();

function cleanText(value = "", max = 256) {
  return String(value ?? "").trim().slice(0, max);
}

function toIso(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : String(value);
}

function normalizeStringArray(value) {
  if (Array.isArray(value)) {
    return value.map((item) => cleanText(item, 240)).filter(Boolean);
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.map((item) => cleanText(item, 240)).filter(Boolean);
    } catch {
      return [];
    }
  }
  return [];
}

function normalizeStatus(value) {
  const status = cleanText(value, 32).toLowerCase();
  return VALID_STATUSES.has(status) ? status : "pending";
}

function httpError(status, code, message) {
  return Object.assign(new Error(message || code), { status, code });
}

function normalizeCheckpointRow(row) {
  if (!row) return null;
  return {
    portId: cleanText(row.port_id ?? row.portId, 180),
    accountId: cleanText(row.account_id ?? row.accountId, 180),
    status: normalizeStatus(row.status),
    chainId: cleanText(row.chain_id ?? row.chainId, 80) || L1_CHAIN_ID,
    sourceWallet: cleanText(row.source_wallet ?? row.sourceWallet, 180),
    targetL1Address: cleanText(row.target_l1_address ?? row.targetL1Address, 128),
    itemCount: Math.max(0, Math.trunc(Number(row.item_count ?? row.itemCount ?? 0) || 0)),
    portedContextCount: Math.max(0, Math.trunc(Number(row.ported_context_count ?? row.portedContextCount ?? 0) || 0)),
    portedTaskCount: Math.max(0, Math.trunc(Number(row.ported_task_count ?? row.portedTaskCount ?? 0) || 0)),
    portedDocCount: Math.max(0, Math.trunc(Number(row.ported_doc_count ?? row.portedDocCount ?? 0) || 0)),
    manifestCid: cleanText(row.manifest_cid ?? row.manifestCid, 240),
    chunkCids: normalizeStringArray(row.chunk_cids_json ?? row.chunkCids),
    legacyCids: normalizeStringArray(row.legacy_cids_json ?? row.legacyCids),
    unpinnedCids: normalizeStringArray(row.unpinned_cids_json ?? row.unpinnedCids),
    pointerV5MemoHex: cleanText(row.pointer_v5_memo_hex ?? row.pointerV5MemoHex, 600).toLowerCase(),
    provenanceHash: cleanText(row.provenance_hash ?? row.provenanceHash, 128).toLowerCase(),
    anchorTxHash: cleanText(row.anchor_tx_hash ?? row.anchorTxHash, 128).toLowerCase(),
    errorCode: cleanText(row.error_code ?? row.errorCode, 120),
    errorMessage: cleanText(row.error_message ?? row.errorMessage, 500),
    createdAt: toIso(row.created_at ?? row.createdAt) || new Date().toISOString(),
    updatedAt: toIso(row.updated_at ?? row.updatedAt) || new Date().toISOString(),
  };
}

export function publicCheckpointSummary(checkpoint = null) {
  if (!checkpoint) return null;
  const normalized = normalizeCheckpointRow(checkpoint);
  return {
    portId: normalized.portId,
    accountId: normalized.accountId,
    status: normalized.status,
    chainId: normalized.chainId,
    sourceWallet: normalized.sourceWallet,
    targetL1Address: normalized.targetL1Address,
    itemCount: normalized.itemCount,
    portedContextCount: normalized.portedContextCount,
    portedTaskCount: normalized.portedTaskCount,
    portedDocCount: normalized.portedDocCount,
    manifestCid: normalized.manifestCid,
    chunkCids: normalized.chunkCids,
    chunkCount: normalized.chunkCids.length,
    legacyCidCount: normalized.legacyCids.length,
    unpinnedCount: normalized.unpinnedCids.length,
    unpinnedCids: normalized.unpinnedCids,
    pointerV5MemoHex: normalized.pointerV5MemoHex,
    provenanceHash: normalized.provenanceHash,
    anchorTxHash: normalized.anchorTxHash,
    errorCode: normalized.errorCode || undefined,
    errorMessage: normalized.errorMessage || undefined,
    createdAt: normalized.createdAt,
    updatedAt: normalized.updatedAt,
  };
}

export function __resetHistoryPortCheckpointsForTests() {
  runtimeCheckpoints.clear();
}

export function createInMemoryHistoryPortStore(initial = {}) {
  const checkpoints = new Map();
  const contextHistoryByAccount = new Map(Object.entries(initial.contextHistoryByAccount || {}));
  const legacyContextRowsByAccount = new Map(Object.entries(initial.legacyContextRowsByAccount || {}));
  const legacyTasksByAccount = new Map(Object.entries(initial.legacyTasksByAccount || {}));
  const taskProjectionsByAccount = new Map(Object.entries(initial.taskProjectionsByAccount || {}));
  const taskEventsByAccount = new Map(Object.entries(initial.taskEventsByAccount || {}));
  const pointerEventsByAccount = new Map(Object.entries(initial.pointerEventsByAccount || {}));
  const linkedWalletsByAccount = new Map(Object.entries(initial.linkedWalletsByAccount || {}));
  const sharedCidsByOtherAccounts = new Set(initial.sharedCidsByOtherAccounts || []);
  for (const row of initial.checkpoints || []) {
    const normalized = normalizeCheckpointRow(row);
    if (normalized?.portId) checkpoints.set(normalized.portId, normalized);
  }
  return {
    checkpoints,
    contextHistoryByAccount,
    legacyContextRowsByAccount,
    legacyTasksByAccount,
    taskProjectionsByAccount,
    taskEventsByAccount,
    pointerEventsByAccount,
    linkedWalletsByAccount,
    sharedCidsByOtherAccounts,
  };
}

function resolveMemoryMap(store) {
  if (store?.checkpoints instanceof Map) return store.checkpoints;
  if (store instanceof Map) return store;
  return runtimeCheckpoints;
}

function getQueryFn(db) {
  if (typeof db?.query === "function") return db.query.bind(db);
  return databaseEnabled() ? query : null;
}

export async function getCheckpointById(portId, { accountId = "", db = null, store = null } = {}) {
  const cleanPortId = cleanText(portId, 180);
  const cleanAccountId = cleanText(accountId, 180);
  if (!cleanPortId) return null;

  if (store) {
    const row = resolveMemoryMap(store).get(cleanPortId) || null;
    if (!row) return null;
    if (cleanAccountId && row.accountId !== cleanAccountId) return null;
    return { ...row };
  }

  const queryFn = getQueryFn(db);
  if (queryFn) {
    try {
      const result = cleanAccountId
        ? await queryFn(
            `SELECT * FROM account_history_port_checkpoints
              WHERE port_id = $1 AND account_id = $2
              LIMIT 1`,
            [cleanPortId, cleanAccountId]
          )
        : await queryFn(
            "SELECT * FROM account_history_port_checkpoints WHERE port_id = $1 LIMIT 1",
            [cleanPortId]
          );
      return normalizeCheckpointRow(result?.rows?.[0] || null);
    } catch (error) {
      if (error?.code === "42P01") return null;
      throw error;
    }
  }

  const row = runtimeCheckpoints.get(cleanPortId) || null;
  if (!row) return null;
  if (cleanAccountId && row.accountId !== cleanAccountId) return null;
  return { ...row };
}

export async function getLatestCheckpointForAccount(accountId, { db = null, store = null } = {}) {
  const cleanAccountId = cleanText(accountId, 180);
  if (!cleanAccountId) return null;

  if (store) {
    const matches = [...resolveMemoryMap(store).values()]
      .filter((entry) => entry.accountId === cleanAccountId)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.portId.localeCompare(a.portId));
    return matches[0] ? { ...matches[0] } : null;
  }

  const queryFn = getQueryFn(db);
  if (queryFn) {
    try {
      const result = await queryFn(
        `SELECT * FROM account_history_port_checkpoints
          WHERE account_id = $1
          ORDER BY created_at DESC, port_id DESC
          LIMIT 1`,
        [cleanAccountId]
      );
      return normalizeCheckpointRow(result?.rows?.[0] || null);
    } catch (error) {
      if (error?.code === "42P01") return null;
      throw error;
    }
  }

  const matches = [...runtimeCheckpoints.values()]
    .filter((entry) => entry.accountId === cleanAccountId)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.portId.localeCompare(a.portId));
  return matches[0] ? { ...matches[0] } : null;
}

export async function findIdempotentCheckpoint(
  accountId,
  provenanceHash,
  { chainId = "", targetL1Address = "", db = null, store = null } = {}
) {
  const cleanAccountId = cleanText(accountId, 180);
  const cleanHash = cleanText(provenanceHash, 128).toLowerCase();
  const cleanChain = cleanText(chainId, 80);
  const cleanTarget = cleanText(targetL1Address, 128);
  if (!cleanAccountId || !cleanHash) return null;

  const matchesBinding = (entry) =>
    (!cleanChain || entry.chainId === cleanChain) &&
    (!cleanTarget || entry.targetL1Address === cleanTarget);

  if (store) {
    for (const entry of resolveMemoryMap(store).values()) {
      if (
        entry.accountId === cleanAccountId &&
        entry.provenanceHash === cleanHash &&
        IDEMPOTENT_STATUSES.has(entry.status) &&
        matchesBinding(entry)
      ) {
        return { ...entry };
      }
    }
    return null;
  }

  const queryFn = getQueryFn(db);
  if (queryFn) {
    try {
      const result = await queryFn(
        `SELECT * FROM account_history_port_checkpoints
          WHERE account_id = $1
            AND provenance_hash = $2
            AND status IN ('pinned', 'anchored', 'unpinned')
            AND ($3::text = '' OR chain_id = $3)
            AND ($4::text = '' OR target_l1_address = $4)
          ORDER BY created_at DESC
          LIMIT 1`,
        [cleanAccountId, cleanHash, cleanChain, cleanTarget]
      );
      return normalizeCheckpointRow(result?.rows?.[0] || null);
    } catch (error) {
      if (error?.code === "42P01") return null;
      throw error;
    }
  }

  for (const entry of runtimeCheckpoints.values()) {
    if (
      entry.accountId === cleanAccountId &&
      entry.provenanceHash === cleanHash &&
      IDEMPOTENT_STATUSES.has(entry.status) &&
      matchesBinding(entry)
    ) {
      return { ...entry };
    }
  }
  return null;
}

export async function saveCheckpoint(record, { db = null, store = null } = {}) {
  const nowIso = new Date().toISOString();
  const normalized = normalizeCheckpointRow({
    ...record,
    portId: record?.portId || `hport_${randomUUID()}`,
    createdAt: record?.createdAt || nowIso,
    updatedAt: nowIso,
  });

  if (store) {
    const map = resolveMemoryMap(store);
    if (IDEMPOTENT_STATUSES.has(normalized.status) && normalized.provenanceHash) {
      for (const existing of map.values()) {
        if (
          existing.portId !== normalized.portId &&
          existing.accountId === normalized.accountId &&
          existing.provenanceHash === normalized.provenanceHash &&
          IDEMPOTENT_STATUSES.has(existing.status)
        ) {
          return { checkpoint: { ...existing }, conflictRecovered: true };
        }
      }
    }
    map.set(normalized.portId, normalized);
    return { checkpoint: { ...normalized }, conflictRecovered: false };
  }

  const queryFn = getQueryFn(db);
  if (queryFn) {
    try {
      const result = await queryFn(
        `INSERT INTO account_history_port_checkpoints (
           port_id, account_id, status, chain_id, source_wallet, target_l1_address,
           item_count, ported_context_count, ported_task_count, ported_doc_count,
           manifest_cid, chunk_cids_json, legacy_cids_json, unpinned_cids_json,
           pointer_v5_memo_hex, provenance_hash, anchor_tx_hash, error_code, error_message,
           created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10,
           $11, $12::jsonb, $13::jsonb, $14::jsonb,
           $15, $16, $17, $18, $19,
           $20, now()
         )
         RETURNING *`,
        [
          normalized.portId,
          normalized.accountId,
          normalized.status,
          normalized.chainId,
          normalized.sourceWallet,
          normalized.targetL1Address,
          normalized.itemCount,
          normalized.portedContextCount,
          normalized.portedTaskCount,
          normalized.portedDocCount,
          normalized.manifestCid,
          JSON.stringify(normalized.chunkCids),
          JSON.stringify(normalized.legacyCids),
          JSON.stringify(normalized.unpinnedCids),
          normalized.pointerV5MemoHex,
          normalized.provenanceHash,
          normalized.anchorTxHash,
          normalized.errorCode,
          normalized.errorMessage,
          normalized.createdAt,
        ]
      );
      return { checkpoint: normalizeCheckpointRow(result?.rows?.[0] || normalized), conflictRecovered: false };
    } catch (error) {
      if (error?.code === "23505" && normalized.provenanceHash) {
        const winner = await findIdempotentCheckpoint(normalized.accountId, normalized.provenanceHash, {
          chainId: normalized.chainId,
          targetL1Address: normalized.targetL1Address,
          db,
        });
        if (winner) return { checkpoint: winner, conflictRecovered: true };
      }
      throw error;
    }
  }

  if (IDEMPOTENT_STATUSES.has(normalized.status) && normalized.provenanceHash) {
    for (const existing of runtimeCheckpoints.values()) {
      if (
        existing.portId !== normalized.portId &&
        existing.accountId === normalized.accountId &&
        existing.provenanceHash === normalized.provenanceHash &&
        IDEMPOTENT_STATUSES.has(existing.status)
      ) {
        return { checkpoint: { ...existing }, conflictRecovered: true };
      }
    }
  }
  runtimeCheckpoints.set(normalized.portId, normalized);
  return { checkpoint: { ...normalized }, conflictRecovered: false };
}

// Atomic, monotonic pinned -> anchored transition: the first verified anchor hash
// is immutable and can never regress an already 'unpinned' checkpoint.
export async function transitionCheckpointToAnchored(
  portId,
  accountId,
  anchorTxHash,
  { db = null, store = null } = {}
) {
  const cleanPortId = cleanText(portId, 180);
  const cleanAccountId = cleanText(accountId, 180);
  const cleanHash = cleanText(anchorTxHash, 128).toLowerCase();

  const handleAlreadyTransitioned = (current) => {
    if (!current) {
      throw httpError(404, "history_port_checkpoint_not_found", "History port checkpoint was not found.");
    }
    if (current.status === "anchored" || current.status === "unpinned") {
      if (current.anchorTxHash && current.anchorTxHash !== cleanHash) {
        throw httpError(
          409,
          "history_port_already_anchored",
          "This checkpoint is already anchored with a different transaction hash."
        );
      }
      return { checkpoint: current, transitioned: false };
    }
    throw httpError(
      409,
      "history_port_not_pinned",
      `Checkpoint must be in 'pinned' state before anchoring (current state: '${current.status}').`
    );
  };

  if (store) {
    const map = resolveMemoryMap(store);
    const current = map.get(cleanPortId);
    if (!current || current.accountId !== cleanAccountId) return handleAlreadyTransitioned(null);
    if (current.status !== "pinned") return handleAlreadyTransitioned({ ...current });
    const updated = {
      ...current,
      status: "anchored",
      anchorTxHash: cleanHash,
      errorCode: "",
      errorMessage: "",
      updatedAt: new Date().toISOString(),
    };
    map.set(cleanPortId, updated);
    return { checkpoint: { ...updated }, transitioned: true };
  }

  const queryFn = getQueryFn(db);
  if (queryFn) {
    const result = await queryFn(
      `UPDATE account_history_port_checkpoints
          SET status = 'anchored',
              anchor_tx_hash = $3,
              error_code = '',
              error_message = '',
              updated_at = now()
        WHERE port_id = $1
          AND account_id = $2
          AND status = 'pinned'
        RETURNING *`,
      [cleanPortId, cleanAccountId, cleanHash]
    );
    if (result?.rows?.[0]) {
      return { checkpoint: normalizeCheckpointRow(result.rows[0]), transitioned: true };
    }
    const current = await getCheckpointById(cleanPortId, { accountId: cleanAccountId, db });
    return handleAlreadyTransitioned(current);
  }

  const current = runtimeCheckpoints.get(cleanPortId);
  if (!current || current.accountId !== cleanAccountId) return handleAlreadyTransitioned(null);
  if (current.status !== "pinned") return handleAlreadyTransitioned({ ...current });
  const updated = {
    ...current,
    status: "anchored",
    anchorTxHash: cleanHash,
    errorCode: "",
    errorMessage: "",
    updatedAt: new Date().toISOString(),
  };
  runtimeCheckpoints.set(cleanPortId, updated);
  return { checkpoint: { ...updated }, transitioned: true };
}

// Monotonic cleanup progress update: unions unpinned_cids_json and ONLY updates
// rows currently in 'anchored' state so concurrent calls never lose progress or
// regress a completed 'unpinned' checkpoint.
export async function recordCheckpointUnpinProgress(
  portId,
  accountId,
  { newlyUnpinnedCids = [], markCompleted = false, errorCode = "", errorMessage = "" } = {},
  { db = null, store = null } = {}
) {
  const cleanPortId = cleanText(portId, 180);
  const cleanAccountId = cleanText(accountId, 180);
  const additions = [...new Set(normalizeStringArray(newlyUnpinnedCids))].sort();
  const nextStatus = markCompleted ? "unpinned" : "anchored";

  const applyMemory = (map) => {
    const current = map.get(cleanPortId);
    if (!current || current.accountId !== cleanAccountId) {
      throw httpError(404, "history_port_checkpoint_not_found", "History port checkpoint was not found.");
    }
    if (current.status === "unpinned") return { ...current };
    if (current.status !== "anchored") {
      throw httpError(409, "history_port_unpin_requires_anchor", "Checkpoint must be anchored before recording cleanup.");
    }
    const merged = [...new Set([...(current.unpinnedCids || []), ...additions])].sort();
    const updated = {
      ...current,
      status: nextStatus,
      unpinnedCids: merged,
      errorCode: cleanText(errorCode, 120),
      errorMessage: cleanText(errorMessage, 500),
      updatedAt: new Date().toISOString(),
    };
    map.set(cleanPortId, updated);
    return { ...updated };
  };

  if (store) return applyMemory(resolveMemoryMap(store));

  const queryFn = getQueryFn(db);
  if (queryFn) {
    const result = await queryFn(
      `UPDATE account_history_port_checkpoints
          SET status = CASE WHEN $4::boolean THEN 'unpinned' ELSE status END,
              unpinned_cids_json = (
                SELECT COALESCE(jsonb_agg(DISTINCT elem ORDER BY elem), '[]'::jsonb)
                  FROM jsonb_array_elements_text(
                    COALESCE(account_history_port_checkpoints.unpinned_cids_json, '[]'::jsonb) || $3::jsonb
                  ) AS t(elem)
              ),
              error_code = $5,
              error_message = $6,
              updated_at = now()
        WHERE port_id = $1
          AND account_id = $2
          AND status = 'anchored'
        RETURNING *`,
      [cleanPortId, cleanAccountId, JSON.stringify(additions), Boolean(markCompleted), cleanText(errorCode, 120), cleanText(errorMessage, 500)]
    );
    if (result?.rows?.[0]) return normalizeCheckpointRow(result.rows[0]);
    const current = await getCheckpointById(cleanPortId, { accountId: cleanAccountId, db });
    if (current?.status === "unpinned") return current;
    throw httpError(409, "history_port_unpin_requires_anchor", "Checkpoint is no longer in anchored state.");
  }

  return applyMemory(runtimeCheckpoints);
}

const TERMINAL_TASK_STATUSES = new Set([
  "rewarded",
  "completed",
  "cancelled",
  "expired",
  "refused",
  "rejected",
]);

// Structured cross-account & live-table reference lookup distinguishing confirmed shared refs
// from lookup uncertainty so transient DB/config errors stay retryable and fail closed.
export async function checkLegacyCidReference(
  cid,
  accountId,
  { db = null, store = null } = {}
) {
  const cleanCid = cleanText(cid, 240);
  const cleanAccountId = cleanText(accountId, 180);
  if (!cleanCid || !cleanAccountId) {
    return { referenced: true, uncertain: true, reason: "invalid_reference_lookup_input" };
  }

  if (store) {
    if (store.sharedCidsByOtherAccounts?.has(cleanCid)) {
      return { referenced: true, uncertain: false, reason: "referenced_by_other_account" };
    }
    for (const entry of resolveMemoryMap(store).values()) {
      if (entry.manifestCid === cleanCid || entry.chunkCids.includes(cleanCid)) {
        return { referenced: true, uncertain: false, reason: "referenced_by_checkpoint_archive" };
      }
      if (entry.accountId !== cleanAccountId && entry.legacyCids.includes(cleanCid)) {
        return { referenced: true, uncertain: false, reason: "referenced_by_other_checkpoint" };
      }
    }
    if (store.contextHistoryByAccount instanceof Map) {
      for (const [otherAcct, hist] of store.contextHistoryByAccount.entries()) {
        if (otherAcct === cleanAccountId || !hist) continue;
        const ptrs = [...(hist.contextUpdates || []), ...(hist.taskEvents || [])];
        if (ptrs.some((p) => cleanText(p?.cid, 240) === cleanCid)) {
          return { referenced: true, uncertain: false, reason: "referenced_in_context_history" };
        }
      }
    }
    if (store.legacyContextRowsByAccount instanceof Map) {
      for (const [otherAcct, rows] of store.legacyContextRowsByAccount.entries()) {
        if (otherAcct === cleanAccountId || !Array.isArray(rows)) continue;
        if (rows.some((r) => cleanText(r?.cid, 240) === cleanCid)) {
          return { referenced: true, uncertain: false, reason: "referenced_in_legacy_context" };
        }
      }
    }
    if (store.taskProjectionsByAccount instanceof Map) {
      for (const [ownerAcct, rows] of store.taskProjectionsByAccount.entries()) {
        if (!Array.isArray(rows)) continue;
        for (const r of rows) {
          const matchesCid =
            cleanText(r?.last_event_cid, 240) === cleanCid ||
            cleanText(r?.request_bundle_cid, 240) === cleanCid ||
            cleanText(r?.context_cid, 240) === cleanCid;
          if (!matchesCid) continue;
          if (ownerAcct !== cleanAccountId) {
            return { referenced: true, uncertain: false, reason: "referenced_in_task_projections" };
          }
          const st = cleanText(r?.status || "", 64).toLowerCase();
          if (!st || !TERMINAL_TASK_STATUSES.has(st)) {
            return { referenced: true, uncertain: false, reason: "referenced_by_active_task_projection" };
          }
        }
      }
    }
    const ownTaskStatusById = new Map();
    if (store.taskProjectionsByAccount instanceof Map) {
      for (const r of store.taskProjectionsByAccount.get(cleanAccountId) || []) {
        const tid = cleanText(r?.task_id, 180);
        if (tid) ownTaskStatusById.set(tid, cleanText(r?.status || "", 64).toLowerCase());
      }
    }
    if (store.taskEventsByAccount instanceof Map) {
      for (const [ownerAcct, rows] of store.taskEventsByAccount.entries()) {
        if (!Array.isArray(rows)) continue;
        for (const r of rows) {
          if (cleanText(r?.source_cid ?? r?.cid, 240) !== cleanCid) continue;
          if (ownerAcct !== cleanAccountId) {
            return { referenced: true, uncertain: false, reason: "referenced_in_task_events" };
          }
          const st = ownTaskStatusById.get(cleanText(r?.task_id, 180)) || "";
          if (!st || !TERMINAL_TASK_STATUSES.has(st)) {
            return { referenced: true, uncertain: false, reason: "referenced_by_unresolved_task_event" };
          }
        }
      }
    }
    if (store.pointerEventsByAccount instanceof Map) {
      for (const [ownerAcct, rows] of store.pointerEventsByAccount.entries()) {
        if (!Array.isArray(rows)) continue;
        for (const r of rows) {
          if (cleanText(r?.source_cid ?? r?.cid, 240) !== cleanCid) continue;
          if (ownerAcct !== cleanAccountId) {
            return { referenced: true, uncertain: false, reason: "referenced_in_pftl_task_pointer_events" };
          }
          const st = ownTaskStatusById.get(cleanText(r?.task_id, 180)) || "";
          if (!st || !TERMINAL_TASK_STATUSES.has(st)) {
            return { referenced: true, uncertain: false, reason: "referenced_by_unresolved_pointer_event" };
          }
        }
      }
    }
    return { referenced: false, uncertain: false, reason: "" };
  }

  const queryFn = getQueryFn(db);
  if (!queryFn) {
    // Fail closed when no database or explicit test store backs the shared-reference check.
    return { referenced: true, uncertain: true, reason: "database_required_for_shared_cid_check" };
  }

  const checks = [
    {
      name: "context_history_pointers",
      required: true,
      sql: "SELECT 1 FROM context_history_pointers WHERE cid = $1 AND (account_id IS NULL OR account_id = '' OR account_id <> $2) LIMIT 1",
      params: [cleanCid, cleanAccountId],
    },
    {
      name: "task_projections",
      required: true,
      sql: `SELECT 1
              FROM task_projections
             WHERE (last_event_cid = $1 OR request_bundle_cid = $1 OR context_cid = $1)
               AND (
                 account_id IS NULL
                 OR account_id = ''
                 OR account_id <> $2
                 OR status IS NULL
                 OR status NOT IN ('rewarded', 'completed', 'cancelled', 'expired', 'refused', 'rejected')
               )
             LIMIT 1`,
      params: [cleanCid, cleanAccountId],
    },
    {
      name: "task_events",
      required: true,
      sql: `SELECT 1
              FROM task_events te
              LEFT JOIN task_projections tp ON tp.task_id = te.task_id
             WHERE te.source_cid = $1
               AND (
                 te.account_id IS NULL
                 OR te.account_id = ''
                 OR te.account_id <> $2
                 OR tp.task_id IS NULL
                 OR tp.status IS NULL
                 OR tp.status NOT IN ('rewarded', 'completed', 'cancelled', 'expired', 'refused', 'rejected')
               )
             LIMIT 1`,
      params: [cleanCid, cleanAccountId],
    },
    {
      name: "pftl_task_pointer_events",
      required: true,
      sql: `SELECT 1
              FROM pftl_task_pointer_events pe
              LEFT JOIN task_projections tp ON tp.task_id = pe.task_id
             WHERE pe.source_cid = $1
               AND (
                 pe.account_id IS NULL
                 OR pe.account_id = ''
                 OR pe.account_id <> $2
                 OR tp.task_id IS NULL
                 OR tp.status IS NULL
                 OR tp.status NOT IN ('rewarded', 'completed', 'cancelled', 'expired', 'refused', 'rejected')
               )
             LIMIT 1`,
      params: [cleanCid, cleanAccountId],
    },
    {
      name: "account_history_port_checkpoints",
      required: true,
      sql: `SELECT 1
              FROM account_history_port_checkpoints
             WHERE manifest_cid = $1
                OR chunk_cids_json @> to_jsonb(ARRAY[$1::text])
                OR (account_id <> $2 AND legacy_cids_json @> to_jsonb(ARRAY[$1::text]))
             LIMIT 1`,
      params: [cleanCid, cleanAccountId],
    },
    {
      name: "legacy_pftasks_context_revisions",
      required: false,
      sql: `SELECT 1
              FROM legacy_pftasks_context_revisions rev
              LEFT JOIN account_linked_wallets w
                ON w.wallet_address = rev.wallet_address
               AND w.status = 'linked'
             WHERE rev.cid = $1
               AND (w.account_id IS NULL OR w.account_id <> $2)
             LIMIT 1`,
      params: [cleanCid, cleanAccountId],
    },
    {
      name: "task_requests",
      required: false,
      sql: "SELECT 1 FROM task_requests WHERE request_bundle_cid = $1 OR request_event_cid = $1 LIMIT 1",
      params: [cleanCid],
    },
    {
      name: "network_task_generation_jobs",
      required: false,
      sql: `SELECT 1
              FROM network_task_generation_jobs
             WHERE (request_bundle_cid = $1 OR offer_cid = $1)
               AND (
                 candidate_account_id IS NULL
                 OR candidate_account_id = ''
                 OR candidate_account_id <> $2
                 OR status IS NULL
                 OR status NOT IN ('published', 'failed')
               )
             LIMIT 1`,
      params: [cleanCid, cleanAccountId],
    },
    {
      name: "pftl_pointer_memos",
      required: false,
      sql: `SELECT 1
              FROM pftl_pointer_memos pm
              LEFT JOIN account_linked_wallets w
                ON w.wallet_address = pm.wallet_address
               AND w.status = 'linked'
             WHERE pm.cid = $1
               AND (w.account_id IS NULL OR w.account_id <> $2)
             LIMIT 1`,
      params: [cleanCid, cleanAccountId],
    },
    {
      name: "task_review_publications",
      required: false,
      sql: "SELECT 1 FROM task_review_publications WHERE source_cid = $1 OR forensic_cid = $1 LIMIT 1",
      params: [cleanCid],
    },
    {
      name: "profile_daily_airdrop_issuances",
      required: false,
      sql: "SELECT 1 FROM profile_daily_airdrop_issuances WHERE source_cid = $1 AND account_id <> $2 LIMIT 1",
      params: [cleanCid, cleanAccountId],
    },
    {
      name: "profile_nfts",
      required: false,
      sql: "SELECT 1 FROM profile_nfts WHERE image_cid = $1 OR metadata_cid = $1 LIMIT 1",
      params: [cleanCid],
    },
    {
      name: "profile_nft_migrations",
      required: false,
      sql: "SELECT 1 FROM profile_nft_migrations WHERE claim_cid = $1 LIMIT 1",
      params: [cleanCid],
    },
    {
      name: "hive_governance_sessions",
      required: false,
      sql: `SELECT 1
              FROM hive_governance_sessions
             WHERE eligible_pubkeys_cid = $1
                OR snapshot_cid = $1
                OR packet_cid = $1
                OR transcript_cid = $1
                OR minutes_cid = $1
             LIMIT 1`,
      params: [cleanCid],
    },
    {
      name: "hive_governance_anchors",
      required: false,
      sql: "SELECT 1 FROM hive_governance_anchors WHERE cid = $1 LIMIT 1",
      params: [cleanCid],
    },
    {
      name: "l1_fastpay_payouts",
      required: false,
      sql: "SELECT 1 FROM l1_fastpay_payouts WHERE cid = $1 LIMIT 1",
      params: [cleanCid],
    },
    {
      name: "l1_fastpay_pin_outbox",
      required: false,
      sql: "SELECT 1 FROM l1_fastpay_pin_outbox WHERE cid = $1 LIMIT 1",
      params: [cleanCid],
    },
  ];

  for (const check of checks) {
    try {
      const result = await queryFn(check.sql, check.params);
      if (result?.rows?.length > 0) {
        return { referenced: true, uncertain: false, reason: `referenced_in_${check.name}` };
      }
    } catch (error) {
      const msg = String(error?.message || "").toLowerCase();
      if (error?.code === "42P01" && !check.required && msg.includes(check.name)) continue;
      return {
        referenced: true,
        uncertain: true,
        reason: `reference_lookup_failed:${check.name}`,
      };
    }
  }
  return { referenced: false, uncertain: false, reason: "" };
}

export async function isLegacyCidReferencedByOtherAccount(
  cid,
  accountId,
  opts = {}
) {
  const result = await checkLegacyCidReference(cid, accountId, opts);
  return result.referenced;
}
