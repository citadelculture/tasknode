import { databaseEnabled, query } from "../db/pool.js";

const runtimeProfiles = new Map();
const runtimeBriefings = new Map();
const accountKey = (accountId = "") => String(accountId || "").trim().slice(0, 160);
const iso = (value) => (value instanceof Date ? value.toISOString() : String(value || ""));

export async function getStressZeroProfile({ accountId = "" } = {}) {
  const id = accountKey(accountId);
  if (!id) return null;
  if (!databaseEnabled()) return runtimeProfiles.get(id) || null;
  const result = await query("SELECT faith, updated_at FROM stress_zero_profiles WHERE account_id = $1", [id]);
  const row = result.rows[0];
  return row ? { faith: row.faith, updatedAt: iso(row.updated_at) } : null;
}

export async function clearStressZeroProfile({ accountId = "" } = {}) {
  const id = accountKey(accountId);
  if (!id) throw new Error("stress_zero_account_required");
  if (!databaseEnabled()) {
    runtimeProfiles.delete(id);
    return null;
  }
  await query("DELETE FROM stress_zero_profiles WHERE account_id = $1", [id]);
  return null;
}

export async function saveStressZeroProfile({ accountId = "", faith = "" } = {}) {
  const id = accountKey(accountId);
  const text = String(faith || "").trim();
  if (!id) throw new Error("stress_zero_account_required");
  if (!text) return clearStressZeroProfile({ accountId: id });
  if (!databaseEnabled()) {
    const profile = { faith: text, updatedAt: new Date().toISOString() };
    runtimeProfiles.set(id, profile);
    return profile;
  }
  const result = await query(
    `INSERT INTO stress_zero_profiles (account_id, faith) VALUES ($1, $2)
     ON CONFLICT (account_id) DO UPDATE SET faith = EXCLUDED.faith, updated_at = now()
     RETURNING faith, updated_at`,
    [id, text]
  );
  return { faith: result.rows[0].faith, updatedAt: iso(result.rows[0].updated_at) };
}

function briefingFromRow(row = null) {
  if (!row) return null;
  return {
    briefing: row.briefing,
    sourceHash: row.source_hash,
    sourceChars: Number(row.source_chars || 0),
    model: row.model,
    providerCostUsd: Number(row.provider_cost_usd || 0),
    madeAt: iso(row.made_at),
  };
}

export async function getContextBriefing({ accountId = "", purpose = "" } = {}) {
  const id = accountKey(accountId);
  if (!id || !purpose) return null;
  if (!databaseEnabled()) return runtimeBriefings.get(`${id}:${purpose}`) || null;
  const result = await query(
    `SELECT briefing, source_hash, source_chars, model, provider_cost_usd, made_at
       FROM account_context_briefings WHERE account_id = $1 AND purpose = $2`,
    [id, purpose]
  );
  return briefingFromRow(result.rows[0]);
}

export async function saveContextBriefing({
  accountId = "", purpose = "", briefing = "", sourceHash = "", sourceChars = 0, sourceLatestAt = "", model = "", providerCostUsd = 0,
} = {}) {
  const id = accountKey(accountId);
  if (!id || !purpose || !briefing) throw new Error("context_briefing_invalid");
  if (!databaseEnabled()) {
    const saved = { briefing, sourceHash, sourceChars, model, providerCostUsd, madeAt: new Date().toISOString() };
    runtimeBriefings.set(`${id}:${purpose}`, saved);
    return saved;
  }
  const result = await query(
    // A digest made from older memory never replaces one made from newer memory,
    // so two servers finishing out of order cannot move the cache backwards.
    `INSERT INTO account_context_briefings (account_id, purpose, briefing, source_hash, source_chars, source_latest_at, model, provider_cost_usd)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (account_id, purpose) DO UPDATE SET
       briefing = EXCLUDED.briefing, source_hash = EXCLUDED.source_hash, source_chars = EXCLUDED.source_chars,
       source_latest_at = EXCLUDED.source_latest_at, model = EXCLUDED.model,
       provider_cost_usd = EXCLUDED.provider_cost_usd, made_at = now()
     WHERE account_context_briefings.source_latest_at <= EXCLUDED.source_latest_at
     RETURNING briefing, source_hash, source_chars, model, provider_cost_usd, made_at`,
    [id, purpose, briefing, sourceHash, Math.floor(Number(sourceChars) || 0), sourceLatestAt || new Date(0).toISOString(), model, Number(providerCostUsd) || 0]
  );
  return briefingFromRow(result.rows[0]) || getContextBriefing({ accountId: id, purpose });
}

// Called whenever memory is deleted, so a digest of deleted memory is never served.
export async function deleteContextBriefings({ accountId = "" } = {}) {
  const id = accountKey(accountId);
  if (!id) return;
  if (!databaseEnabled()) {
    for (const key of runtimeBriefings.keys()) if (key.startsWith(`${id}:`)) runtimeBriefings.delete(key);
    return;
  }
  await query("DELETE FROM account_context_briefings WHERE account_id = $1", [id]);
}
