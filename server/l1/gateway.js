import { FASTPAY_MAX_COMMITTEE_SIZE, fastPayPayloadError } from '../../shared/fastpay-protocol.js';
import { readFile } from 'node:fs/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { requestOriginFromBoundary } from '../trusted-proxy.js';
import { l1Enabled, relaySettings, solanaWithdrawalOrigin } from './release-config.js';
import { findCustodyMaterial } from '../../src/features/wallet/l1/lib/custody-boundary.js';
import { handleBridgeRoutes } from './bridge-routes.js';
import { handlePqRoutes } from './pq-routes.js';
import { handleNavcoinRoutes } from './navcoin-routes.js';
import { createHistoryReader } from './history.js';
import { createSubmitRecovery } from './submit-recovery.js';
import { createProfileHandler } from './navcoin-profile.js';

import { L1_READ_METHODS, L1_SUBMIT_METHODS } from '../../src/features/wallet/l1/lib/rpc-methods.js';
import { signedIn, socketSession } from './gateway-session.js';

const MAX_BYTES = 1024 * 1024;
const sameOrigin = (req, env) => req.headers.origin === requestOriginFromBoundary(req, env);
export async function readProxyToken(env = process.env) {
  let token = String(env.L1_WALLET_PROXY_TOKEN || '').trim();
  if (env.L1_WALLET_PROXY_TOKEN_FILE) {
    let content;
    try { content = (await readFile(env.L1_WALLET_PROXY_TOKEN_FILE, 'utf8')).trim(); }
    catch { throw new Error('L1 proxy credential file unavailable'); }
    if (/^[{["]/.test(content)) {
      try {
        const parsed = JSON.parse(content);
        token = typeof parsed === 'string' ? parsed : parsed?.['local-demo'];
      } catch { throw new Error('L1 proxy credential file invalid'); }
    } else token = content;
    if (typeof token !== 'string' || !token.trim()) throw new Error('L1 proxy credential file invalid');
    token = token.trim();
  }
  if (token.length > 16384 || Array.from(token).some(character => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127)) throw new Error('L1 proxy credential invalid');
  return token;
}
function proxyOriginFromEnv(env) {
  const origin = String(env.L1_WALLET_PROXY_ORIGIN || '').trim();
  if (!origin) return '';
  try {
    const parsed = new URL(origin);
    if (['http:', 'https:'].includes(parsed.protocol) && parsed.origin === origin) return origin;
  } catch { /* Report only the configuration error, never its value. */ }
  throw new Error('L1 proxy Origin configuration invalid');
}
function proxyWebSocketUrl(value) {
  const url = new URL(value);
  if (url.protocol === 'http:') url.protocol = 'ws:';
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid proxy URL');
  return url.toString();
}
function validateRequest(request) {
  if (!request || Array.isArray(request) || request.version !== 'postfiat-local-rpc-v1'
    || !['string', 'number'].includes(typeof request.id)
    || typeof request.method !== 'string' || !request.params || Array.isArray(request.params) || typeof request.params !== 'object') return 'l1_invalid_request';
  if (!L1_READ_METHODS.has(request.method) && !L1_SUBMIT_METHODS.has(request.method)) return 'l1_method_not_allowed';
  if (findCustodyMaterial(request).length) return 'l1_custody_material_rejected';
  return fastPayPayloadError(request.method, request.params);
}
export function registerL1Gateway(server, { getSession, getTerminalSession = null, sessionCookieName, cookieValue, json, readJson, env = process.env, recoverSubmit = createSubmitRecovery(env),
  now = () => performance.now(), relayCredential = '', timing = values => console.info(JSON.stringify(values)) }) {
  const parallel = env.L1_GATEWAY_PARALLEL === 'true';
  const debug = env.L1_LATENCY_DEBUG === 'true';
  const ttl = parallel ? Math.max(0, Math.min(5000, Number(env.L1_GATEWAY_SESSION_TTL_MS ?? 5000) || 0)) : 0;
  const size = Number(env.L1_GATEWAY_COMMITTEE_SIZE ?? FASTPAY_MAX_COMMITTEE_SIZE);
  const committeeSize = Number.isInteger(size) && size >= 1 && size <= FASTPAY_MAX_COMMITTEE_SIZE ? size : FASTPAY_MAX_COMMITTEE_SIZE;
  const maxFrames = parallel ? Math.max(32, 2 * committeeSize + 16) : 32;
  const enabled = l1Enabled(env);
  const relay = enabled ? relaySettings(env) : null;
  const solanaOrigin = enabled && !relay ? solanaWithdrawalOrigin(env) : null;
  // Snapshot credentials at registration/startup, never from browser input.
  const proxyOrigin = proxyOriginFromEnv(env);
  const credentials = (relay ? Promise.resolve('') : readProxyToken(env)).then(token => ({ token })).catch(() => null);
  const sessions = new Set();
  const readHistory = createHistoryReader(env);
  const handleProfile = createProfileHandler();
  const bearerHeader = req => {
    const raw = String(req.headers.authorization || '').trim();
    return raw.toLowerCase().startsWith('bearer ') ? raw.slice(7).trim() : '';
  };
  const authenticate = async (req, allowBearer = false) => {
    if (allowBearer && getTerminalSession) {
      const token = bearerHeader(req);
      if (token) {
        const terminal = await getTerminalSession(token);
        if (terminal?.accountId) return { accountId: terminal.accountId, authenticated: true, viaBearer: true };
        return null;
      }
    }
    return getSession(cookieValue(req, sessionCookieName));
  };
  const handlers = server.listeners('request');
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { json(res, 400, { error: 'l1_invalid_url' }); return; }
    if (!url.pathname.startsWith('/api/l1/')) { for (const handler of handlers) handler(req, res); return; }
    if (!enabled) { json(res, 404, { error: 'l1_unavailable' }); return; }
    void (async () => {
      res.setHeader('cache-control', 'no-store');
      if (await handleProfile({ req, res, url, json })) return;
      const pqPath = url.pathname.startsWith('/api/l1/pq/');
      const session = await authenticate(req, pqPath);
      if (!signedIn(session)) { json(res, 401, { error: 'l1_login_required' }); return; }
      if (url.pathname === '/api/l1/history' && req.method === 'GET') {
        if (!readHistory) { json(res, 503, { error: 'History recovery is unavailable' }); return; }
        try { json(res, 200, await readHistory(url.searchParams.get('address') || '', url.searchParams.get('limit'))); }
        catch (error) { json(res, 502, { error: error.message }); }
        return;
      }
      if (!['GET', 'HEAD'].includes(req.method) && !session.viaBearer && !sameOrigin(req, env)) { json(res, 403, { error: 'l1_origin_rejected' }); return; }
      const context = { req, res, url, session, json, readJson, proxyUrl: env.L1_WALLET_PROXY_URL || '' };
      if (url.pathname.startsWith('/api/l1/bridge/')) {
        const credential = await credentials;
        if (!credential) { json(res, 503, { error: 'l1_proxy_credential_unavailable' }); return; }
        if (await handleBridgeRoutes({ ...context, env, solanaOrigin, bridgeProxyUrl: relay?.origin || env.L1_BRIDGE_PROXY_URL || '',
          proxyToken: relay?.token || credential.token, proxyOrigin: relay?.origin || env.L1_BRIDGE_PROXY_ORIGIN || proxyOrigin,
          bridgePathPrefix: relay ? '/api/l1/bridge' : '/api/bridge', withdrawViaRelay: Boolean(relay) })) return;
      }
      if (url.pathname.startsWith('/api/l1/pq/')) {
        const credential = await credentials;
        if (!credential) { json(res, 503, { error: 'l1_proxy_credential_unavailable' }); return; }
        if (await handlePqRoutes({ ...context, bridgeProxyUrl: relay?.origin || env.L1_BRIDGE_PROXY_URL || '',
          proxyToken: relay?.token || credential.token, proxyOrigin: relay?.origin || env.L1_BRIDGE_PROXY_ORIGIN || proxyOrigin,
          pqPathPrefix: relay ? '/api/l1/pq' : '/api/private/v1/pq' })) return;
      }
      if (await handleNavcoinRoutes(context)) return;
      json(res, url.pathname === '/api/l1/rpc' ? 426 : 404, { error: url.pathname === '/api/l1/rpc' ? 'l1_websocket_required' : 'l1_route_not_found' });
    })().catch(() => { if (!res.headersSent) json(res, 502, { error: 'l1_gateway_unavailable' }); else res.destroy(); });
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BYTES, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    const reject = status => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); };
    if (!enabled || req.url !== '/api/l1/rpc') { reject('404 Not Found'); return; }
    void (async () => {
      if (!sameOrigin(req, env)) { reject('403 Forbidden'); return; }
      let client;
      const revoke = () => client?.close(1008, 'L1 session changed');
      const auth = socketSession({ sessionId: cookieValue(req, sessionCookieName), getSession, ttl, now, revoke });
      socket.once('close', auth.stop);
      const session = await auth.check();
      if (!auth.valid(session)) { reject('401 Unauthorized'); return; }
      if (!relay && !env.L1_WALLET_PROXY_URL) { reject('503 Service Unavailable'); return; }
      const upstreamUrl = proxyWebSocketUrl(relay ? `${relay.origin}/api/l1/rpc` : env.L1_WALLET_PROXY_URL);
      const authentication = await credentials;
      if (!authentication) { reject('503 Service Unavailable'); return; }
      if (!auth.valid(session)) { reject('401 Unauthorized'); return; }
      const proxyToken = authentication.token;
      const secrets = new Set();
      for (const value of [proxyToken, relay?.token, relayCredential].filter(Boolean)) {
        secrets.add(value);
        secrets.add(JSON.stringify(value).slice(1, -1));
      }
      const unsafe = text => {
        for (const value of secrets) if (text.includes(value)) return true;
        return false;
      };
      wss.handleUpgrade(req, socket, head, ws => {
        client = ws;
        sessions.add(client);
        const upstream = new WebSocket(upstreamUrl, { maxPayload: MAX_BYTES, handshakeTimeout: 10000,
          ...(relay ? { origin: relay.origin, headers: { Authorization: `Bearer ${relay.token}` } } : proxyOrigin ? { origin: proxyOrigin } : {}) });
        const pending = new Map(), submissions = new Map();
        const opened = new Promise((resolve, rejectOpen) => { upstream.once('open', resolve); upstream.once('error', rejectOpen); });
        opened.catch(() => {});
        const stop = () => {
          pending.clear(); submissions.clear(); sessions.delete(client);
          if (upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
          else upstream.close();
        };
        client.on('close', stop);
        client.on('error', stop);
        upstream.on('error', () => client.close(1011, 'L1 proxy unavailable'));
        upstream.on('close', () => client.close(1011, 'L1 proxy disconnected'));
        function respond(payload, lease) {
          if (unsafe(payload) || findCustodyMaterial(payload).length) { client.close(1011, 'Unsafe L1 proxy response'); return; }
          if (!auth.valid(lease)) { revoke(); return; }
          if (client.readyState === WebSocket.OPEN) client.send(payload);
        }
        upstream.on('message', data => {
          void (async () => {
            let payload = data.toString();
            const response = JSON.parse(payload);
            // Check both the original wire text and decoded JSON escapes.
            if (unsafe(payload) || unsafe(JSON.stringify(response))) { client.close(1011, 'Unsafe L1 proxy response'); return; }
            const entry = pending.get(response.id);
            if (entry && (!entry.sent || entry.responding)) { client.close(1011, 'Unexpected L1 response'); return; }
            if (entry) entry.responding = true;
            // Reuse a still-current inbound lease. Pushes and late replies
            // must obtain their own, including after a slow recovery.
            let lease = ttl && auth.valid(entry?.lease) ? entry.lease : await auth.check();
            if (!auth.valid(lease)) { revoke(); return; }
            if (entry?.recoverable && response.ok === false && response.error?.code === 'proxy_connection_error' && recoverSubmit) {
              const recovered = await recoverSubmit(entry.recoverable).catch(() => null);
              lease = await auth.check();
              if (recovered) payload = JSON.stringify({ version: response.version, id: response.id, ok: true, result: recovered });
            }
            if (entry) {
              pending.delete(response.id);
              if (entry.group && --entry.group.count === 0) submissions.delete(entry.group.key);
              else entry.group?.targets.delete(entry.target);
            }
            respond(payload, lease);
          })().catch(() => client.close(1011, 'L1 session unavailable'));
        });

        // A signed order is one submission. Only distinct validator targets
        // for those exact bytes may share its slot. Every frame owns an id.
        function reserve(request, entry) {
          if (!L1_SUBMIT_METHODS.has(request.method)) return true;
          const { method, params } = request;
          const vote = (method === 'owned_sign_v3' || method === 'owned_unwrap_sign_v3')
            && typeof params.order_json === 'string' && params.order_json
            && typeof params.validator_id === 'string' && params.validator_id
            && Object.keys(params).length === 2;
          const key = vote ? method + '\0' + params.order_json : Symbol();
          let group = submissions.get(key);
          if (!group) {
            if (submissions.size >= 8) return false;
            group = { key, count: 0, targets: new Set() };
            submissions.set(key, group);
          }
          if (group.count >= committeeSize || group.targets.has(params.validator_id)) return false;
          entry.target = params.validator_id;
          entry.group = group;
          group.targets.add(entry.target);
          group.count++;
          if (method.startsWith('mempool_submit_')) entry.recoverable = request;
          return true;
        }
        let serial = Promise.resolve(), queued = 0;
        client.on('message', (data, binary) => {
          if (client.readyState !== WebSocket.OPEN) return;
          if (binary || ++queued + pending.size > maxFrames) { client.close(1008, 'Invalid L1 request'); return; }
          const start = performance.now();
          const forward = async () => {
            let reserved = false;
            try {
              let authMs = 0;
              if (!parallel) {
                const first = performance.now();
                if (!auth.valid(await auth.check())) { revoke(); return; }
                authMs = performance.now() - first;
              }
              let request;
              try { request = JSON.parse(data.toString()); } catch { client.close(1008, 'Invalid L1 JSON'); return; }
              const error = validateRequest(request);
              if (pending.has(request?.id)) { client.close(1008, 'Duplicate L1 request id'); return; }
              const entry = {};
              if (!error) {
                if (!reserve(request, entry)) { client.close(1008, 'Too many pending submissions'); return; }
                pending.set(request.id, entry);
                queued--; reserved = true;
                await opened;
              }
              const authStart = performance.now();
              const lease = await auth.check();
              authMs += performance.now() - authStart;
              if (error) {
                const id = ['string', 'number'].includes(typeof request?.id) ? request.id : null;
                respond(JSON.stringify({ version: 'postfiat-local-rpc-v1', id, ok: false, error: { code: error, message: error } }), lease);
                return;
              }
              const payload = JSON.stringify({ version: request.version, id: request.id, method: request.method, params: request.params,
                ...(proxyToken ? { proxy_auth_token: proxyToken } : {}) });
              if (!auth.valid(lease)) { revoke(); return; }
              if (client.readyState !== WebSocket.OPEN || upstream.readyState !== WebSocket.OPEN) return;
              entry.lease = lease;
              entry.sent = true;
              upstream.send(payload);
              if (debug) {
                const elapsed = performance.now() - start;
                timing({ at_ms: Date.now(), gateway_auth_ms: authMs, gateway_forward_ms: elapsed });
              }
            } finally { if (!reserved) queued--; }
          };
          const fail = () => client.close(1011, 'L1 gateway unavailable');
          if (parallel) void forward().catch(fail);
          else serial = serial.then(forward).catch(fail);
        });
      });
    })().catch(() => reject('503 Service Unavailable'));
  });
  server.on('close', () => { for (const client of sessions) client.close(1001, 'Server stopping'); wss.close(); });
  return { ready: credentials.then(Boolean), close: () => { for (const client of sessions) client.close(); wss.close(); } };
}
