import { databaseEnabled, query } from "../db/pool.js";

// Match the existing local, database-free Task Node development mode.
const local = new Map();
const pageSize = 15;
const conflict = () => Object.assign(new Error("session_changed"), {
  status: 409, publicMessage: "This session changed elsewhere. Reopen it from History before saving.",
});
function entry(row) {
  return {
    id: row.session_id, revision: row.revision, practice: row.practice,
    createdAt: row.created_at, updatedAt: row.updated_at, completedAt: row.completed_at,
  };
}
function validatePractice(p) {
  if (!p || (p.step !== "thought" && !p.thoughts.length) ||
      (p.step === "thought" && !p.thoughts.length && !p.intention.trim() && !p.gratitude.trim()) ||
      p.thoughts.some(({ text, scores, notes, target }, i) =>
        !text.trim() || !scores.length || (target === null && (p.step !== "reflect" || i !== p.thoughts.length - 1 || scores.length !== 1)) || target > scores[0] || notes.length !== scores.length - 1 ||
        ((i < p.thoughts.length - 1 || p.step !== "reflect") && scores.length < 2))) {
    throw Object.assign(new Error("invalid_practice"), { status: 400, publicMessage: "Check the thought and its ratings." });
  }
}
export async function savePractice(accountId, { id, action, revision, practice }) {
  const parts = id.split("-");
  if (!accountId || parts.map(part => part.length).join("-") !== "8-4-4-4-12" ||
      !Array.from(parts.join("")).every(c => "0123456789abcdef".includes(c))) {
    throw Object.assign(new Error("invalid_session"), { status: 400, publicMessage: "Invalid session ID." });
  }
  if (action === "save") validatePractice(practice);
  if (!databaseEnabled()) {
    const key = accountId + "/" + id;
    const saved = local.get(key)?.data;
    if ((saved?.revision ?? 0) !== revision) throw conflict();
    if (action === "delete") {
      if (!local.delete(key)) throw conflict();
      return null;
    }
    if (saved?.completedAt) throw conflict();
    const now = new Date();
    const next = { id, practice, revision: revision + 1, createdAt: saved?.createdAt || now,
      updatedAt: now, completedAt: practice.step === "done" ? now : null };
    local.set(key, { accountId, data: next });
    return next;
  }
  const result = action === "delete"
    ? await query("DELETE FROM stress_zero_sessions WHERE account_id=$1 AND session_id=$2 AND revision=$3 RETURNING session_id", [accountId, id, revision])
    : revision === 0
      ? await query(`INSERT INTO stress_zero_sessions (account_id,session_id,practice,completed_at)
          VALUES ($1,$2,$3,CASE WHEN $4 THEN now() END) ON CONFLICT DO NOTHING RETURNING *`,
        [accountId, id, practice, practice.step === "done"])
      : await query(`UPDATE stress_zero_sessions SET practice=$4, updated_at=now(), revision=revision+1,
          completed_at=CASE WHEN $5 THEN now() END
          WHERE account_id=$1 AND session_id=$2 AND revision=$3 AND completed_at IS NULL RETURNING *`,
        [accountId, id, revision, practice, practice.step === "done"]);
  if (!result.rowCount) throw conflict();
  return action === "delete" ? null : entry(result.rows[0]);
}

export async function practiceHistory(accountId, offset = 0) {
  if (!databaseEnabled()) {
    const sessions = [...local.values()].filter(row => row.accountId === accountId).map(row => row.data)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
    const done = sessions.filter(s => s.completedAt);
    const recent = done.filter(s => Date.now() - s.completedAt < 7 * 86400000);
    const thoughts = recent.flatMap(s => s.practice.thoughts);
    const reached = thoughts.filter(t => t.scores.at(-1) <= t.target).length;
    return { sessions: sessions.slice(offset, offset + pageSize), total: sessions.length,
      completed: done.length, recent: recent.length, rated: thoughts.length, reached };
  }
  const { rows } = await query(`WITH recent AS (
      SELECT practice FROM stress_zero_sessions
      WHERE account_id=$1 AND completed_at >= now() - interval '7 days'
    )
    SELECT count(*)::int AS total, count(completed_at)::int AS completed,
      (SELECT count(*)::int FROM recent) AS recent,
      (SELECT count(*)::int FROM recent, jsonb_array_elements(practice->'thoughts')) AS rated,
      (SELECT count(*)::int FROM recent, jsonb_array_elements(practice->'thoughts') AS t
        WHERE (t->'scores'->>-1)::int <= (t->>'target')::int) AS reached
    FROM stress_zero_sessions WHERE account_id=$1`, [accountId]);
  const page = await query(`SELECT * FROM stress_zero_sessions WHERE account_id=$1
    ORDER BY updated_at DESC, session_id DESC LIMIT $2 OFFSET $3`, [accountId, pageSize, offset]);
  return { ...rows[0], sessions: page.rows.map(entry) };
}
