import { ownedWriteTransport } from "./hive-relay-config.js";
import WebSocket from "ws";
import { lookup } from "node:dns";
import { isPrivateIpAddress } from "./task-review-evidence.js";
import { randomUUID } from "node:crypto";

// Check the answers supplied to the socket, so a second DNS lookup cannot change the peer.
function publicLookup(host, options, callback) {
  lookup(host, { ...options, all: true }, (error, records) => {
    if (error || !records.length || records.some(record => isPrivateIpAddress(record.address))) {
      callback(new Error("relay_dns_unavailable"));
    } else if (options.all) callback(null, records);
    else callback(null, records[0].address, records[0].family);
  });
}

// Fly private DNS is allowed only for the operator-pinned EVENT transport.
function privateFlyLookup(host, options, callback) {
  lookup(host, { family: 6, all: true }, (error, records) => {
    if (error || !records.length || records.some(record => !record.address.startsWith("fdaa:"))) {
      callback(new Error("private_relay_unavailable"));
    } else if (options.all) callback(null, records);
    else callback(null, records[0].address, 6);
  });
}

// Each exchange owns its socket and deadline, even after another relay accepts.
function exchange(url, request, onFrame, { WebSocketImpl = WebSocket, timeoutMs, socketLookup = publicLookup }) {
  return new Promise(resolve => {
    let socket;
    let timer;
    let done = false;
    function finish(status) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(status);
      try {
        if (status === "timeout" || status === "unavailable") socket?.terminate?.();
        else socket?.close();
      } catch { /* The exchange has already settled. */ }
    }
    try {
      socket = new WebSocketImpl(url, { maxPayload: 2 * 1024 * 1024, handshakeTimeout: timeoutMs, lookup: socketLookup });
    } catch {
      finish("unavailable");
      return;
    }
    timer = setTimeout(() => finish("timeout"), timeoutMs);
    socket.on("error", () => finish("unavailable"));
    socket.on("close", () => finish("unavailable"));
    socket.on("open", () => {
      try { socket.send(JSON.stringify(request), error => { if (error) finish("unavailable"); }); }
      catch { finish("unavailable"); }
    });
    socket.on("message", raw => {
      if (raw.length > 128 * 1024) return; // Ignore oversized individual events without losing the subscription.
      let frame;
      try { frame = JSON.parse(String(raw)); } catch { return; }
      if (Array.isArray(frame)) onFrame(frame, finish);
    });
  });
}

export async function publishHiveEvent(event, relays, { onResult, timeoutMs = 8000, WebSocketImpl, readRelays = relays } = {}) {
  const transport = ownedWriteTransport();
  const attempts = relays.map(async url => {
    const privateWrite = transport?.origin === url;
    const status = await exchange(privateWrite ? transport.socketUrl : url, ["EVENT", event], (frame, finish) => {
      if (frame[0] !== "OK" || frame[1] !== event.id) return;
      if (frame[2] === true) finish("accepted");
      else finish(typeof frame[3] === "string" && (frame[3].startsWith("rate-limited:") || frame[3].startsWith("error: temporarily")) ? "unavailable" : "rejected");
    }, { WebSocketImpl, timeoutMs, socketLookup: privateWrite ? privateFlyLookup : publicLookup });
    await onResult?.(url, status);
    if (status !== "accepted") throw new Error(status);
    return url;
  });
  const readable = attempts.filter((_, index) => readRelays.includes(relays[index]));
  const mirrors = attempts.filter((_, index) => !readRelays.includes(relays[index]));
  // A required side is permanently blocked only when every target on that side refused.
  const groups = [Promise.any(readable)];
  if (mirrors.length) groups.push(Promise.any(mirrors));
  const results = await Promise.allSettled(groups);
  const failures = results.filter(result => result.status === "rejected");
  if (failures.length) {
    const permanent = failures.some(({reason}) => reason.errors?.length && reason.errors.every(e => e.message === "rejected"));
    throw Object.assign(new Error("hive_group_relay_unavailable"), { status: 503, permanent });
  }
  return results[0].value;
}

export async function queryHiveRelay(url, filter, { WebSocketImpl, timeoutMs = 6000 } = {}) {
  const events = [];
  const id = randomUUID();
  const status = await exchange(url, ["REQ", id, filter], (frame, finish) => {
    if (frame[1] !== id) return;
    if (frame[0] === "EVENT" && events.length < filter.limit) events.push(frame[2]);
    if (frame[0] === "EOSE") finish("eose");
    if (frame[0] === "CLOSED") finish("closed");
  }, { WebSocketImpl, timeoutMs });
  return { status, events };
}

export async function checkHiveRelay(url, options) {
  const started = Date.now();
  const { status } = await queryHiveRelay(url, { ids: ["0".repeat(64)], limit: 1 }, options);
  return { relay: url, ok: status === "eose", status, elapsedMs: Date.now() - started };
}

export async function fetchHiveRelayEvents({ rootId, relays, since = 0, limit = 200 }, options) {
  const filter = { kinds: [1], "#e": [rootId], since, limit };
  const batches = await Promise.all(relays.map(async relay => {
    const { events } = await queryHiveRelay(relay, filter, options);
    return events.map(event => ({ event, relay }));
  }));
  return batches.flat();
}
