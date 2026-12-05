// Serial operator requests share a socket. Failed exchanges discard it before retry.
import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { verifyEvent } from "nostr-tools/pure";

export class RelaySession {
  constructor(url) {
    this.url = url;
    this.storageLoopback = url === "ws://127.0.0.1:8081";
    this.lastWrite = 0;
    this.lastSubscriptionClose = 0;
  }
  close() { this.socket?.terminate(); this.socket = null; }

  async exchange(request, receive) {
    for (let attempt = 0; ; attempt++) {
      try {
        this.socket ??= new WebSocket(this.url, { maxPayload: 2 ** 20, handshakeTimeout: 6000 });
        const socket = this.socket;
        // Also absorb a late socket error between exchanges.
        if (!socket.listenerCount("error")) socket.on("error", () => {});
        return await new Promise((resolve, reject) => {
          const finish = (error, result) => {
            clearTimeout(timer);
            socket.off("open", send).off("message", message).off("error", unavailable).off("close", unavailable);
            if (error) reject(new Error(error)); else resolve(result);
          };
          const unavailable = () => finish("unavailable");
          const send = () => {
            try { socket.send(JSON.stringify(request), error => { if (error) unavailable(); }); }
            catch { unavailable(); }
          };
          const message = raw => {
            try {
              const frame = JSON.parse(raw.toString());
              if (Array.isArray(frame)) receive(frame, finish);
            } catch { finish("invalid_frame"); }
          };
          const timer = setTimeout(() => finish("timeout"), 8000);
          socket.on("message", message).once("error", unavailable).once("close", unavailable);
          if (socket.readyState === WebSocket.OPEN) send();
          else if (socket.readyState === WebSocket.CONNECTING) socket.once("open", send);
          else unavailable();
        });
      } catch (error) {
        this.close();
        if (attempt >= 2 || !["timeout", "unavailable", "rate_limited"].includes(error.message)) throw error;
        await delay(1000 * 2 ** attempt);
      }
    }
  }

  async read(filter) {
    // The external gateway admits 60 REQs per minute. Private seed talks directly to storage.
    if (!this.storageLoopback) await delay(Math.max(0, 1050 - (Date.now() - this.lastSubscriptionClose)));
    const sub = randomUUID();
    const events = new Map();
    await this.exchange(["REQ", sub, filter], (frame, finish) => {
      if (frame[1] !== sub) return;
      if (frame[0] === "CLOSED") return finish(String(frame[2]).startsWith("rate-limited:") ? "rate_limited" : "closed");
      if (frame[0] === "EOSE") return finish();
      if (frame[0] === "EVENT" && events.size < filter.limit && verifyEvent(frame[2])) events.set(frame[2].id, frame[2]);
    });
    const socket = this.socket;
    socket.send(JSON.stringify(["CLOSE", sub]), error => { if (error) socket.terminate(); });
    this.lastSubscriptionClose = Date.now();
    return events;
  }

  async contains(batch) {
    const found = await this.read({ ids: batch.map(event => event.id), limit: batch.length });
    const present = new Set(batch.filter(event => found.has(event.id)).map(event => event.id));
    for (const event of batch.filter(event => event.kind === 0 && !present.has(event.id))) {
      const profiles = await this.read({ kinds: [0], authors: [event.pubkey], limit: 1 });
      if ([...profiles.values()].some(copy => copy.pubkey === event.pubkey && copy.kind === 0 &&
          (copy.created_at > event.created_at || (copy.created_at === event.created_at && copy.id <= event.id)))) present.add(event.id);
    }
    return present;
  }

  async publish(event) {
    if (!this.storageLoopback) await delay(Math.max(0, 150 - (Date.now() - this.lastWrite)));
    this.lastWrite = Date.now();
    await this.exchange(["EVENT", event], (frame, finish) => {
      if (frame[0] !== "OK" || frame[1] !== event.id) return;
      finish(frame[2] === true ? null : /^(rate-limited:|error: temporarily)/.test(String(frame[3])) ? "rate_limited" : "rejected");
    });
  }
}
