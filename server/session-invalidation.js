import { createHash } from 'node:crypto';

// Process-local only. Keep no session values, tombstones or cache entries here.
const listeners = new Set();
export const sessionHash = id => createHash('sha256').update(String(id || '')).digest('hex');

export function watchSessionInvalidation(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function invalidateSessions({ accountId, sessionId, hashes, exceptSessionId }) {
  const affected = hashes || (sessionId ? new Set([sessionHash(sessionId)]) : null);
  const except = exceptSessionId && sessionHash(exceptSessionId);
  for (const listener of listeners) listener({ accountId, affected, except });
}
