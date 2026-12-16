// Port of wallet-web RPC framing and custody boundary. Requests are never retried
// automatically: a submit timeout can mean an accepted transaction.
import { assertNoCustodyMaterial } from './custody-boundary.js';
import { defaultRpcEndpoint } from './vault.js';
import { fastPayPayloadError } from '../../../../../shared/fastpay-protocol.js';

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSING = 2;
const WS_CLOSED = 3;
const TRANSIENT_DISCONNECT_RE = /L1 connection closed|L1 RPC send failed/;
const TRANSPORT_ERROR_RE = /could not connect to RPC server|L1 connection closed|L1 connection timed out|L1 RPC send failed|L1 RPC timed out|L1 gateway unavailable|L1 client closed/i;
const UNSUPPORTED_METHOD_RE = /method not found|unknown method|not supported|unsupported|not allowed|fastpay.*disabled/i;

export function isL1TransportError(error) {
  return TRANSPORT_ERROR_RE.test(String(error?.message || error || ''));
}

export function isL1UnsupportedMethodError(error) {
  return UNSUPPORTED_METHOD_RE.test(String(error?.message || error || ''));
}

export function l1ReadRetryDelayMs({ method, attempt, error, submitMethods }) {
  if (method.startsWith('mempool_') || submitMethods?.has(method) || method === 'wallet_unsubscribe') return null;
  const msg = String(error?.message || error || '');
  if (attempt < 3 && /could not connect to RPC server/.test(msg)) return 400 * (attempt + 1);
  if (attempt < 1 && TRANSIENT_DISCONNECT_RE.test(msg)) return 150;
  return null;
}

function wsState(name, fallback) {
  return typeof WebSocket !== 'undefined' && typeof WebSocket[name] === 'number' ? WebSocket[name] : fallback;
}

export class RpcClient {
  #abortConnect = null;
  #hasOpened = false;
  #openSocket = null;
  #reconnectHandlers = new Set();
  #disconnectHandlers = new Set();
  constructor(url = defaultRpcEndpoint()) {
    this.url = url;
    this.pending = new Map();
    this.handlers = new Set();
    this.counter = 0;
    this.closed = false;
    this.socket = null;
    this.connecting = null;
  }
  get isOpen() {
    return !this.closed && this.socket?.readyState === wsState('OPEN', WS_OPEN);
  }
  #notifyDisconnect(socket) {
    if (!socket || this.#openSocket !== socket) return;
    this.#openSocket = null;
    if (this.closed) return;
    for (const handler of [...this.#disconnectHandlers]) {
      try { handler(); } catch { /* ignore */ }
    }
  }
  #rejectPending(message) {
    for (const task of this.pending.values()) {
      clearTimeout(task.timer);
      task.reject(new Error(message));
    }
    this.pending.clear();
  }
  connect() {
    if (this.closed) return Promise.reject(new Error('L1 client closed'));
    const openState = wsState('OPEN', WS_OPEN);
    const connectingState = wsState('CONNECTING', WS_CONNECTING);
    const closingState = wsState('CLOSING', WS_CLOSING);
    const closedState = wsState('CLOSED', WS_CLOSED);
    const currentState = this.socket?.readyState;
    if (currentState === openState) {
      this.connecting = null;
      return Promise.resolve();
    }
    if (this.socket && (currentState === closingState || currentState === closedState)) {
      const staleSocket = this.socket;
      const abort = this.#abortConnect;
      this.socket = null;
      this.connecting = null;
      this.#abortConnect = null;
      abort?.(new Error('L1 connection closed'));
      this.#rejectPending('L1 connection closed; check receipt before resubmitting');
      this.#notifyDisconnect(staleSocket);
    }
    if (this.connecting && this.socket?.readyState === connectingState) {
      return this.connecting;
    }
    this.connecting = null;
    let socket;
    try {
      socket = new WebSocket(this.url);
    } catch (error) {
      return Promise.reject(error);
    }
    this.socket = socket;
    let settled = false;
    let pendingConnect;
    pendingConnect = new Promise((resolve, reject) => {
      const clearRefs = () => {
        if (this.connecting === pendingConnect) this.connecting = null;
        if (this.#abortConnect === abortConnect) this.#abortConnect = null;
      };
      const settleReject = error => {
        clearTimeout(timeout);
        if (settled) return;
        settled = true;
        clearRefs();
        if (this.socket === socket) this.socket = null;
        reject(error);
      };
      const abortConnect = error => {
        settleReject(error);
        try { socket.close?.(); } catch { /* ignore */ }
      };
      this.#abortConnect = abortConnect;
      const timeout = setTimeout(() => {
        if (this.socket !== socket) return;
        abortConnect(new Error('L1 connection timed out'));
      }, 10000);
      socket.onopen = () => {
        clearTimeout(timeout);
        if (this.socket !== socket) {
          try { socket.close?.(); } catch { /* ignore */ }
          return;
        }
        clearRefs();
        if (this.closed) {
          abortConnect(new Error('L1 client closed'));
          return;
        }
        const isReconnect = this.#hasOpened;
        this.#hasOpened = true;
        this.#openSocket = socket;
        settled = true;
        resolve();
        if (isReconnect) {
          for (const handler of [...this.#reconnectHandlers]) {
            try { handler(); } catch { /* ignore */ }
          }
        }
      };
      socket.onerror = () => {
        clearTimeout(timeout);
        if (this.socket !== socket) return;
        clearRefs();
        if (!settled) {
          abortConnect(new Error('L1 gateway unavailable; check sign-in and proxy configuration'));
        } else if (socket.readyState === closingState || socket.readyState === closedState) {
          this.socket = null;
          this.#rejectPending('L1 connection closed; check receipt before resubmitting');
          this.#notifyDisconnect(socket);
        }
      };
      socket.onclose = () => {
        clearTimeout(timeout);
        if (this.socket !== socket) return;
        clearRefs();
        this.socket = null;
        if (!settled) {
          settled = true;
          reject(new Error('L1 connection closed'));
        }
        this.#rejectPending('L1 connection closed; check receipt before resubmitting');
        this.#notifyDisconnect(socket);
      };
      socket.onmessage = event => {
        if (this.socket !== socket) return;
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        const task = this.pending.get(message.id);
        if (task) {
          clearTimeout(task.timer);
          this.pending.delete(message.id);
          task.resolve(message);
        } else {
          for (const handler of [...this.handlers]) handler(message);
        }
      };
    });
    if (!settled && this.socket === socket) {
      this.connecting = pendingConnect;
    }
    return pendingConnect;
  }
  // guard (optional): asked once the connection is established, synchronously and as the last step
  // before the request leaves; anything but true sends nothing and rejects with l1_not_dispatched.
  async call(method, params = {}, timeoutMs = 60000, guard) {
    assertNoCustodyMaterial(params, 'L1 RPC');
    const error = fastPayPayloadError(method, params);
    if (error) throw Object.assign(new Error(error), { code: error });
    await this.connect();
    if (this.closed) throw new Error('L1 client closed');
    if (guard && guard() !== true) throw Object.assign(new Error('L1 request not sent: its operation was cancelled'), { code: 'l1_not_dispatched' });
    const socket = this.socket;
    const openState = wsState('OPEN', WS_OPEN);
    const connectingState = wsState('CONNECTING', WS_CONNECTING);
    if (!socket || (typeof socket.readyState === 'number' && socket.readyState !== openState)) {
      if (socket && this.socket === socket && socket.readyState !== connectingState) {
        this.socket = null;
        this.connecting = null;
        this.#rejectPending('L1 connection closed; check receipt before resubmitting');
        this.#notifyDisconnect(socket);
      }
      throw new Error('L1 connection closed');
    }
    const id = `tn-l1-${++this.counter}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error('L1 RPC timed out; check receipt before resubmitting'), { code: 'l1_rpc_timeout', requestId: id }));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        socket.send(JSON.stringify({ version: 'postfiat-local-rpc-v1', id, method, params }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error('L1 RPC send failed'));
        if (this.socket === socket && typeof socket.readyState === 'number' && socket.readyState !== openState) {
          this.socket = null;
          this.connecting = null;
          this.#rejectPending('L1 connection closed; check receipt before resubmitting');
          this.#notifyDisconnect(socket);
        }
      }
    });
  }
  onNotification(handler) { this.handlers.add(handler); return () => this.handlers.delete(handler); }
  onReconnect(handler) { this.#reconnectHandlers.add(handler); return () => this.#reconnectHandlers.delete(handler); }
  onDisconnect(handler) { this.#disconnectHandlers.add(handler); return () => this.#disconnectHandlers.delete(handler); }
  close() {
    this.closed = true;
    const socket = this.socket;
    const abort = this.#abortConnect;
    this.socket = null;
    this.connecting = null;
    this.#abortConnect = null;
    this.#openSocket = null;
    abort?.(new Error('L1 client closed'));
    this.#rejectPending('L1 client closed');
    try { socket?.close?.(); } catch { /* ignore */ }
    this.handlers.clear();
    this.#reconnectHandlers.clear();
    this.#disconnectHandlers.clear();
  }
}
export function rpcResult(response) {
  if (response?.ok !== true) throw new Error(response?.error?.message || response?.error?.code || 'L1 RPC failed');
  return response.result;
}

