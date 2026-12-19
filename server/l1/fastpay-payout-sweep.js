// Settles stored FastPay payouts from the chain without going through a task.
//
// Reward reconciliation reaches a payout only through a task whose payment guard is waiting on it. A payout whose
// task is not in that set (the guard is waiting for a retry, the task is parked, or it has moved on) was never read
// again, so an order the chain had cancelled kept its payout row and its pool object for good.
//
// This pass starts from the payout rows. It is made to cost the chain little: one listing of the payout key's
// objects per pass, at most every five minutes, and nothing more unless that listing shows a stored order's input
// has moved (a higher version: the order may have been cancelled) or is gone (the order may have been paid). Only
// such a payout is handed to the driver, whose own rules decide: a payment in a block confirms the row, an input
// at a higher version with the same value cancels it and puts the new version back in the pool, anything else
// leaves it as it is. A payout handed over that the driver could not end is not looked at again for an hour.
//
// It issues nothing. Paying a released reward again stays with the reward worker, which does it through the same
// payout row, so there is still one live order per payout.
const state = { lastRunAt: 0, running: false, retryAt: new Map() };

export const PAYOUT_SWEEP_INTERVAL_MS = 5 * 60_000;
export const PAYOUT_SWEEP_MIN_AGE_MS = 15 * 60_000;
export const PAYOUT_SWEEP_RETRY_MS = 60 * 60_000;

export async function sweepUnsettledFastPayPayouts({
  fastpayDriver = null,
  limit = 2,
  intervalMs = PAYOUT_SWEEP_INTERVAL_MS,
  minAgeMs = PAYOUT_SWEEP_MIN_AGE_MS,
  retryMs = PAYOUT_SWEEP_RETRY_MS,
  now = Date.now,
  memory = state,
} = {}) {
  const store = fastpayDriver?.store;
  if (typeof fastpayDriver?.reconcilePayout !== "function" || typeof fastpayDriver.listPayoutObjects !== "function"
      || typeof store?.listUnsettledOrders !== "function") {
    return { ran: false, reason: "not_available", outcomes: [] };
  }
  if (memory.running || now() - memory.lastRunAt < intervalMs) return { ran: false, reason: "not_due", outcomes: [] };
  memory.running = true;
  memory.lastRunAt = now();
  memory.retryAt ||= new Map();
  const outcomes = [];
  let checked = 0;
  try {
    const rows = await store.listUnsettledOrders({ minAgeMs, limit: 500, idsOnly: true });
    for (const id of memory.retryAt.keys()) if (!rows.some((row) => row.payoutId === id)) memory.retryAt.delete(id);
    if (!rows.length) return { ran: true, checked, outcomes };
    const listed = await fastpayDriver.listPayoutObjects();
    if (!Array.isArray(listed)) return { ran: true, checked, outcomes: [{ state: "error", reason: "object_listing_unavailable" }] };
    const versionOf = new Map(listed.map((object) => [object?.objectId, Number(object?.version)]));
    // A stored order whose input still stands at its version has not been ended by the chain: nothing to read.
    const moved = rows.filter((row) => row.payoutId && row.objectId && versionOf.get(row.objectId) !== Number(row.objectVersion)
      && !(memory.retryAt.get(row.payoutId) > now()));
    for (const row of moved.slice(0, Math.min(Math.max(Number(limit) || 1, 1), 5))) {
      checked += 1;
      memory.retryAt.set(row.payoutId, now() + retryMs);
      try {
        const outcome = await fastpayDriver.reconcilePayout({ payoutId: row.payoutId });
        if (outcome?.ok && ["cancelled", "confirmed"].includes(outcome.state)) outcomes.push({ payoutId: row.payoutId, state: outcome.state });
      } catch (error) {
        outcomes.push({ payoutId: row.payoutId, state: "error", reason: String(error?.code || error?.message || error).slice(0, 160) });
      }
    }
    return { ran: true, checked, outcomes };
  } finally {
    // Timed from the end of the pass, so a slow chain makes the passes rarer, never back to back.
    memory.lastRunAt = now();
    memory.running = false;
  }
}
