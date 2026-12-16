import { fastPayPayloadError } from "../../shared/fastpay-protocol.js";
import { readFileSync } from "node:fs";
import { localRpc } from "./read-rpc.js";
import { relaySettings } from "./release-config.js";
import { safeText } from "./fastpay-order.js";

function readWalletProxyTokenSync(env = process.env) {
  const direct = safeText(env?.L1_WALLET_PROXY_TOKEN, 16384);
  if (direct) return direct;
  const tokenFile = safeText(env?.L1_WALLET_PROXY_TOKEN_FILE, 512);
  if (!tokenFile) return "";
  try {
    const content = readFileSync(tokenFile, "utf8").trim();
    if (!content) return "";
    if (/^[{["]/.test(content)) {
      const parsed = JSON.parse(content);
      const extracted = typeof parsed === "string" ? parsed : parsed?.["local-demo"];
      return safeText(extracted, 16384);
    }
    return safeText(content, 16384);
  } catch {
    return "";
  }
}

function sameEndpointOrigin(urlA = "", urlB = "") {
  if (!urlA || !urlB) return false;
  try {
    const a = new URL(urlA);
    const b = new URL(urlB);
    const normProto = (p) => (p === "ws:" ? "http:" : p === "wss:" ? "https:" : p);
    return normProto(a.protocol) === normProto(b.protocol) && a.host === b.host;
  } catch {
    return false;
  }
}

function toWebSocketRpcUrl(rawUrl, { translateHttp = false, appendPath = "" } = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("fastpay_l1_rpc_url_invalid");
  }
  if (parsed.username || parsed.password) {
    throw new Error("fastpay_l1_rpc_url_invalid");
  }
  if (translateHttp) {
    if (parsed.protocol === "http:") parsed.protocol = "ws:";
    else if (parsed.protocol === "https:") parsed.protocol = "wss:";
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    return null;
  }
  if (appendPath) {
    const basePath = parsed.pathname.replace(/\/+$/, "");
    parsed.pathname = `${basePath}${appendPath}`;
  }
  return parsed.toString();
}

function createFastPayWebSocketRpcClient({
  wsUrl,
  proxyAuthToken = "",
  bearerToken = "",
  origin = "",
  timeoutMs = 15_000,
  idleCloseMs = 1_500,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  if (typeof WebSocketImpl !== "function") {
    throw new Error("fastpay_l1_websocket_unavailable");
  }
  let reqId = 0;
  let socket = null;
  let openingPromise = null;
  let idleTimer = null;
  const pending = new Map();

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const failPendingForSocket = (targetWs, reason) => {
    for (const [id, entry] of pending.entries()) {
      if (entry.ws !== targetWs) continue;
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(new Error(reason));
    }
  };

  const closeSocket = () => {
    clearIdleTimer();
    const current = socket;
    socket = null;
    openingPromise = null;
    if (current && (current.readyState === WebSocketImpl.OPEN || current.readyState === WebSocketImpl.CONNECTING)) {
      try {
        current.close();
      } catch {
        // Ignore close errors during teardown.
      }
    }
  };

  const scheduleIdleClose = () => {
    clearIdleTimer();
    if (pending.size > 0 || idleCloseMs <= 0) return;
    idleTimer = setTimeout(() => {
      if (pending.size === 0) closeSocket();
    }, idleCloseMs);
    idleTimer.unref?.();
  };

  const ensureOpen = () => {
    clearIdleTimer();
    if (socket && socket.readyState === WebSocketImpl.OPEN) {
      return Promise.resolve(socket);
    }
    if (openingPromise) return openingPromise;

    const headers = {};
    if (origin) headers.Origin = origin;
    if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
    const ws = Object.keys(headers).length > 0
      ? new WebSocketImpl(wsUrl, { headers })
      : new WebSocketImpl(wsUrl);
    socket = ws;

    openingPromise = new Promise((resolve, reject) => {
      let settled = false;
      const openTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        openingPromise = null;
        if (socket === ws) socket = null;
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error("fastpay_l1_ws_connect_timeout"));
      }, timeoutMs);
      openTimer.unref?.();

      ws.addEventListener("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(openTimer);
        openingPromise = null;
        resolve(ws);
      });

      ws.addEventListener("message", (event) => {
        let body;
        try {
          const text = typeof event.data === "string"
            ? event.data
            : Buffer.isBuffer(event.data)
              ? event.data.toString("utf8")
              : String(event.data || "");
          body = JSON.parse(text);
        } catch {
          return;
        }
        const entry = body && typeof body === "object" ? pending.get(body.id) : null;
        if (!entry || entry.ws !== ws) return;
        clearTimeout(entry.timer);
        pending.delete(body.id);
        scheduleIdleClose();
        if (body.ok === false || (body.error && body.ok !== true)) {
          entry.reject(new Error(safeText(body.error?.code || body.error?.message || body.error || "fastpay_l1_rpc_error", 160)));
          return;
        }
        entry.resolve("result" in body ? body.result : body);
      });

      ws.addEventListener("error", () => {
        if (!settled) {
          settled = true;
          clearTimeout(openTimer);
          if (socket === ws) openingPromise = null;
          if (socket === ws) socket = null;
          reject(new Error("fastpay_l1_ws_error"));
        }
        if (socket === ws) socket = null;
        failPendingForSocket(ws, "fastpay_l1_ws_error");
      });

      ws.addEventListener("close", () => {
        if (!settled) {
          settled = true;
          clearTimeout(openTimer);
          if (socket === ws) openingPromise = null;
          if (socket === ws) socket = null;
          reject(new Error("fastpay_l1_ws_closed"));
        }
        if (socket === ws) socket = null;
        failPendingForSocket(ws, "fastpay_l1_ws_closed");
      });
    });

    return openingPromise;
  };

  const client = async (method, params = {}) => {
    const error = fastPayPayloadError(method, params);
    if (error) throw new Error(error);
    const ws = await ensureOpen();
    reqId += 1;
    const id = `fastpay-${reqId}`;
    const envelope = {
      version: "postfiat-local-rpc-v1",
      id,
      method,
      params,
      ...(proxyAuthToken ? { proxy_auth_token: proxyAuthToken } : {}),
    };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        scheduleIdleClose();
        reject(new Error("fastpay_l1_ws_timeout"));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { ws, resolve, reject, timer });
      try {
        ws.send(JSON.stringify(envelope));
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        scheduleIdleClose();
        reject(new Error(safeText(error?.message || "fastpay_l1_ws_send_failed", 160)));
      }
    });
  };
  client.close = closeSocket;
  client.transport = "websocket";
  client.url = wsUrl;
  return client;
}

export function createFastPayL1RpcClient(
  env = process.env,
  { fetchImpl = fetch, rpcUrl = "", timeoutMs = 15_000, WebSocketImpl = globalThis.WebSocket, idleCloseMs = 1_500 } = {}
) {
  const explicitUrl = safeText(
    rpcUrl || env?.TASKNODE_FASTPAY_RPC_URL || env?.TASKNODE_L1_RPC_URL || env?.L1_RPC_URL,
    512
  );
  const walletProxyUrl = safeText(env?.L1_WALLET_PROXY_URL, 512);
  const origin = safeText(env?.TASKNODE_FASTPAY_RPC_ORIGIN || env?.L1_WALLET_PROXY_ORIGIN, 256);

  if (explicitUrl) {
    let parsed;
    try {
      parsed = new URL(explicitUrl);
    } catch {
      throw new Error("fastpay_l1_rpc_url_invalid");
    }
    if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
      const explicitToken = safeText(env?.TASKNODE_FASTPAY_RPC_TOKEN, 16384);
      const matchesProxy = sameEndpointOrigin(parsed.toString(), walletProxyUrl);
      const proxyAuthToken = explicitToken || (matchesProxy ? readWalletProxyTokenSync(env) : "");
      return createFastPayWebSocketRpcClient({
        wsUrl: parsed.toString(),
        proxyAuthToken,
        origin: safeText(env?.TASKNODE_FASTPAY_RPC_ORIGIN || (matchesProxy ? env?.L1_WALLET_PROXY_ORIGIN : ""), 256),
        timeoutMs,
        idleCloseMs,
        WebSocketImpl,
      });
    }
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      const explicitToken = safeText(env?.TASKNODE_FASTPAY_RPC_TOKEN, 16384);
      const relayUrl = safeText(env?.L1_RELAY_URL, 512);
      const matchesRelay = Boolean(relayUrl) && sameEndpointOrigin(parsed.toString(), relayUrl);
      const token = explicitToken || (matchesRelay ? safeText(env?.L1_RELAY_TOKEN, 16384) : "");
      let reqId = 0;
      return async (method, params = {}) => {
        const error = fastPayPayloadError(method, params);
        if (error) throw new Error(error);
        reqId += 1;
        const headers = { "Content-Type": "application/json" };
        if (token) headers.Authorization = `Bearer ${token}`;
        const response = await fetchImpl(parsed.toString(), {
          method: "POST",
          headers,
          body: JSON.stringify({
            version: "postfiat-local-rpc-v1",
            id: `fastpay-${reqId}`,
            method,
            params,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          throw new Error(`fastpay_l1_rpc_http_${response.status}`);
        }
        const body = await response.json();
        if (body && body.ok === false) {
          throw new Error(safeText(body.error?.code || body.error?.message || body.error || "fastpay_l1_rpc_error", 160));
        }
        return body && typeof body === "object" && "result" in body ? body.result : body;
      };
    }
    throw new Error("fastpay_l1_rpc_url_invalid");
  }

  if (walletProxyUrl) {
    const wsUrl = toWebSocketRpcUrl(walletProxyUrl, { translateHttp: true });
    if (!wsUrl) throw new Error("fastpay_l1_rpc_url_invalid");
    return createFastPayWebSocketRpcClient({
      wsUrl,
      proxyAuthToken: safeText(env?.TASKNODE_FASTPAY_RPC_TOKEN, 16384) || readWalletProxyTokenSync(env),
      origin,
      timeoutMs,
      idleCloseMs,
      WebSocketImpl,
    });
  }

  const relay = relaySettings(env);
  if (relay) {
    const wsUrl = toWebSocketRpcUrl(relay.origin, { translateHttp: true, appendPath: "/api/l1/rpc" });
    if (!wsUrl) throw new Error("fastpay_l1_rpc_url_invalid");
    return createFastPayWebSocketRpcClient({
      wsUrl,
      bearerToken: relay.token,
      origin: relay.origin,
      timeoutMs,
      idleCloseMs,
      WebSocketImpl,
    });
  }

  if (env?.L1_HISTORY_RPC_URL) {
    return localRpc(env, timeoutMs);
  }
  return null;
}

export async function fetchFastPayCommitteeFromRpc(rpc, params = {}) {
  if (typeof rpc !== "function") return null;
  try {
    const res = await rpc("fastpay_recovery_committee", params);
    if (res && typeof res === "object") return res;
  } catch {
    // Fall back to owned_committee below.
  }
  try {
    const fallback = await rpc("owned_committee", params);
    if (fallback && typeof fallback === "object") return fallback;
  } catch {
    // Fail closed when neither committee endpoint responds.
  }
  return null;
}
