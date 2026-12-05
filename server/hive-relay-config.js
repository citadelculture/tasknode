import { isAsciiLetter, isAsciiDigit } from "../shared/text-protocol.js";
import { sanitizeRelayList } from "../shared/nostr-signing-guard.js";

export const DEFAULT_NOSTR_RELAYS = Object.freeze([
  "wss://relay.primal.net",
  "wss://nos.lol",
  "wss://relay.damus.io",
]);

function configuredList(items, name, env) {
  try {
    if (!Array.isArray(items) || !items.length) throw new Error();
    // Disposable integration servers bind only on loopback.
    const urls = items.map(value => {
      if (typeof value !== "string") throw new Error();
      if (env.NODE_ENV === "test" && value.startsWith("ws://127.0.0.1:")) {
        const local = new URL(value);
        if (local.port && value === local.origin) return value;
      }
      const [url] = sanitizeRelayList([value], { production: true, strict: true });
      if (new URL(url).search || url.includes("\\")) throw new Error();
      return url;
    });
    const unique = [...new Set(urls)];
    if (unique.length > 5) throw new Error();
    return unique;
  } catch {
    throw new Error(`invalid_hive_relay_list:${name}`);
  }
}

export function validateStoredHiveRelays(stored, env = process.env) {
  return configuredList(stored, "stored", env);
}

let lastWarning = 0;
function usableStoredRelays(stored, env) {
  try { return validateStoredHiveRelays(stored, env); }
  catch {
    if (Date.now() - lastWarning > 60000) {
      lastWarning = Date.now();
      console.warn("invalid_stored_hive_relays_skipped");
    }
    const safe = new Set();
    for (const value of Array.isArray(stored) ? stored : []) {
      try { safe.add(configuredList([value], "stored", env)[0]); }
      catch { continue; }
      if (safe.size === 5) break;
    }
    return [...safe];
  }
}

export function hiveRelayLists(stored = DEFAULT_NOSTR_RELAYS, env = process.env) {
  let fallback;
  const get = name => env[name] === undefined
    ? (fallback ??= usableStoredRelays(stored, env))
    : configuredList(env[name].split(","), name, env);
  return { read: get("TASKNODE_HIVE_READ_RELAYS"), publish: get("TASKNODE_HIVE_PUBLISH_RELAYS") };
}

// A custom publish phase pins its first relay as primary. Legacy rollback never repairs to a public mirror.
export function repairsOwnedPrimary(relays, env = process.env) {
  if (!env.TASKNODE_HIVE_PUBLISH_RELAYS || !relays[0]) return false;
  return env.TASKNODE_HIVE_OWN_RELAY ? relays[0] === env.TASKNODE_HIVE_OWN_RELAY : !DEFAULT_NOSTR_RELAYS.includes(relays[0]);
}

export function requiresHiveApproval(relays, env = process.env) {
  if (env.TASKNODE_HIVE_OWN_RELAY) return relays.includes(env.TASKNODE_HIVE_OWN_RELAY);
  return Boolean(env.TASKNODE_HIVE_PUBLISH_RELAYS) && relays.some(url => !DEFAULT_NOSTR_RELAYS.includes(url));
}

export function ownedWriteTransport(env = process.env) {
  const origin = env.TASKNODE_HIVE_OWN_RELAY, app = env.TASKNODE_HIVE_RELAY_APP;
  if (origin === undefined && app === undefined) return null;
  const validApp = app && app.length <= 63 && !app.startsWith("-") && !app.endsWith("-") && app === app.toLowerCase()
    && [...app].every(char => isAsciiLetter(char) || isAsciiDigit(char) || char === "-");
  if (!validApp ||
      configuredList([origin], "TASKNODE_HIVE_OWN_RELAY", env)[0] !== origin) {
    throw new Error("invalid_owned_write_transport");
  }
  return { origin, socketUrl: `ws://${app}.internal:8082` };
}
