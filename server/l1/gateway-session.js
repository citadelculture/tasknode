import { sessionHash, watchSessionInvalidation } from '../session-invalidation.js';

export const signedIn = session => Boolean(session?.accountId && (session.authenticated === true || session.status === 'signed_in'));

// One lease per socket. Subscribe before the upgrade SELECT so even a stale
// result racing a local revoke cannot create a usable socket.
export function socketSession({ sessionId, getSession, ttl, now, revoke }) {
  const hash = sessionHash(sessionId);
  let accountId, invalid = false, cached, refreshing;
  const stop = watchSessionInvalidation(({ affected, accountId: target, except }) => {
    if (invalid || hash === except) return;
    if (affected ? !affected.has(hash) : (!target || (accountId && target !== accountId))) return;
    invalid = true;
    revoke();
  });
  const valid = lease => !invalid && lease && now() < lease.until && Date.now() < lease.expires;
  async function lookup() {
    const start = now(), wallStart = Date.now();
    const session = await getSession(sessionId);
    if (!signedIn(session) || (accountId && accountId !== session.accountId)) return null;
    accountId = session.accountId;
    // No-cache callers still have a hard deadline for an in-progress lookup.
    const lifetime = ttl || 5000;
    const expires = Math.min(wallStart + lifetime, session.expiresAt ? Date.parse(session.expiresAt) : Infinity);
    const lease = { until: start + lifetime, expires };
    if (!valid(lease)) return null;
    if (ttl) cached = lease;
    return lease;
  }
  function check() {
    if (invalid) return null;
    if (!ttl) return lookup();
    if (valid(cached)) return cached;
    refreshing ??= lookup().finally(() => { refreshing = null; });
    return refreshing;
  }
  return { check, valid, stop };
}
