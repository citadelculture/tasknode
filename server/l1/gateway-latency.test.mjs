import { invalidateSessions, sessionHash } from '../session-invalidation.js';
import { createRuntimeAuthChallengeStore } from '../runtime-store-auth-challenges.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { createRelayServer } from './relay.js';
import { registerL1Gateway } from './gateway.js';

const session = { authenticated: true, accountId: 'alice' };
const vote = id => ({ validator_id: 'v' + id, order_json: JSON.stringify({ order: 'x'.repeat(20000) }) });
async function fixture(t, { parallel = true, env, relayToken, relayTiming, lookup = () => session, onRequest, ...options } = {}) {
  const proxy = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(proxy, 'listening');
  const requests = [], replies = [];
  let calls = 0, started;
  const connected = once(proxy, 'connection');
  proxy.on('connection', ws => ws.on('message', data => {
    const req = JSON.parse(data);
    requests.push({ ...req, elapsed: performance.now() - started });
    const reply = result => ws.send(JSON.stringify({ id: req.id, ok: true, result }));
    if (onRequest) onRequest(req, reply, requests);
    else reply({});
  }));
  const server = createServer();
  const config = { L1_WALLET_PROXY_URL: 'ws://127.0.0.1:' + proxy.address().port, L1_GATEWAY_PARALLEL: String(parallel), ...env };
  if (relayToken) {
    const reservation = createServer();
    reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
    const port = reservation.address().port;
    await new Promise(resolve => reservation.close(resolve));
    const origin = 'http://127.0.0.1:' + port;
    const relay = createRelayServer({ ...config, L1_RELAY_PUBLIC_ORIGIN: origin, L1_RELAY_TOKEN: relayToken,
      L1_WALLET_PROXY_ORIGIN: origin }, async () => ({}), null, relayTiming);
    relay.listen(port, '127.0.0.1'); await once(relay, 'listening');
    t.after(() => relay.close());
    config.L1_RELAY_URL = origin;
    config.L1_RELAY_TOKEN = relayToken;
    delete config.L1_WALLET_PROXY_TOKEN;
  }
  const gateway = registerL1Gateway(server, {
    env: config,
    cookieValue: () => 'fixture', getSession: async () => { calls++; return lookup(); }, ...options,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const client = new WebSocket(origin.replace('http', 'ws') + '/api/l1/rpc', { origin });
  t.after(() => {
    client.terminate(); gateway.close(); server.close();
    for (const ws of proxy.clients) ws.terminate();
    proxy.close();
  });
  await once(client, 'open');
  const [peer] = await connected;
  client.on('message', data => replies.push(JSON.parse(data)));
  assert.equal(calls, 1);
  calls = 0;
  function send(id, method = 'owned_sign_v3', params = vote(id)) {
    started ??= performance.now();
    client.send(JSON.stringify({ version: 'postfiat-local-rpc-v1', id, method, params }));
  }
  return { client, peer, send, requests, replies, calls: () => calls };
}
async function until(check) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await delay(5);
  }
  assert.fail('timed out waiting for frames');
}

for (const parallel of [false, true]) {
  test(parallel ? '25 parallel votes' : 'serial rollback', async t => {
    let now = 0;
    const f = await fixture(t, { parallel, now: () => now, lookup: async () => { await delay(4); return session; } });
    now = 5000; // force a cold lookup, excluding the WebSocket upgrade
    for (let id = 1; id <= 25; id++) f.send(id);
    await until(() => f.replies.length === 25);
    t.diagnostic(`getSession calls=${f.calls()} last arrival=${f.requests[24].elapsed.toFixed(2)}ms`);
    assert.equal(f.calls(), parallel ? 1 : 75);
    assert.equal(new Set(f.requests.map(r => r.id)).size, 25);
  });
}

for (const [size, cap] of [[25, 66], [6, 32]]) {
  test(`${cap} outstanding frames including two parallel vote rounds`, async t => {
    const f = await fixture(t, { env: { L1_GATEWAY_COMMITTEE_SIZE: String(size) }, onRequest() {} });
    for (let i = 1; i <= size; i++) {
      f.send(i);
      f.send(i + size, 'owned_unwrap_sign_v3', vote(i));
    }
    for (let i = 2 * size + 1; i <= cap; i++) f.send(i, 'account', {});
    await until(() => f.requests.length === cap);
    const closed = once(f.client, 'close');
    f.send(100, 'status', {});
    assert.equal((await closed)[0], 1008);
    assert.equal(f.requests.length, cap);
  });
}
for (const [label, method] of [['ninth submission', 'owned_apply_v3'], ['ninth vote order', 'owned_sign_v3']]) {
  test(label, async t => {
    const f = await fixture(t, { onRequest() {} });
    for (let i = 1; i <= 8; i++) f.send(i, method, { validator_id: 'a', order_json: String(i) });
    await until(() => f.requests.length === 8);
    const closed = once(f.client, 'close');
    f.send(9, method, { validator_id: 'b', order_json: '9' });
    assert.equal((await closed)[0], 1008);
    assert.equal(f.requests.length, 8);
  });
}
test('duplicate during fan-out', async t => {
  const f = await fixture(t, { onRequest() {} });
  for (let i = 1; i <= 25; i++) f.send(i);
  await until(() => f.requests.length === 25);
  const closed = once(f.client, 'close');
  f.send(13, 'account', {});
  assert.equal((await closed)[0], 1008);
  assert.equal(f.requests.length, 25);
});

for (const relay of [false, true]) {
  test('parallel custody and token rejection, safe hop timings ' + (relay ? 'relay' : 'gateway'), async t => {
    const secret = 'fixture-only-credential'.repeat(2);
    const timings = [];
    const f = await fixture(t, {
      env: { L1_LATENCY_DEBUG: 'true', L1_WALLET_PROXY_TOKEN: 'proxy-fixture-only' },
      relayToken: relay ? secret : '', relayTiming: sample => timings.push(sample),
      timing: sample => { if (!relay) timings.push(sample); }, onRequest() {},
    });
    for (let i = 1; i <= 25; i++) f.send(i);
    f.send(26, 'owned_sign_v3', { order_json: '{"private_key":"no"}' });
    await until(() => f.requests.length === 25 && f.replies.length === 1);
    assert.equal(f.replies[0].error.code, 'l1_custody_material_rejected');
    assert.equal(timings.length, 25);
    for (const sample of timings) {
      assert.deepEqual(Object.keys(sample), relay ? ['at_ms', 'relay_hop_ms'] : ['at_ms', 'gateway_auth_ms', 'gateway_forward_ms']);
      assert.ok(Object.values(sample).every(Number.isFinite));
    }
    const closed = once(f.client, 'close');
    f.peer.send(JSON.stringify({ id: 13, result: relay ? secret : 'proxy-fixture-only' }).replace('fixture', '\\u0066ixture'));
    assert.equal((await closed)[0], 1011);
    assert.equal(f.replies.length, 1);
  });
}
test('remote expiry is capped at 5000 ms and tied to lookup start', async t => {
  let now = 0, current = session;
  const f = await fixture(t, { now: () => now, env: { L1_GATEWAY_SESSION_TTL_MS: '90000' },
    lookup: () => { now += 100; return current; } });
  current = null;
  now = 4999;
  f.send(1);
  await until(() => f.replies.length === 1);
  assert.equal(f.calls(), 0);
  now = 5000;
  const closed = once(f.client, 'close');
  f.send(2);
  assert.equal((await closed)[0], 1008);
  assert.equal(f.requests.length, 1);
  assert.equal(f.calls(), 1);
});
test('zero TTL bypasses the cached upgrade', async t => {
  let current = session;
  const f = await fixture(t, { env: { L1_GATEWAY_SESSION_TTL_MS: '0' }, lookup: () => current });
  current = null;
  const closed = once(f.client, 'close');
  f.send(1);
  assert.equal((await closed)[0], 1008);
  assert.equal(f.requests.length, 0);
});

for (const action of ['logout', 'revoke', 'device', 'merge']) {
  test('local invalidation at 0 ms during ' + action, async t => {
    const state = { sessions: { fixture: { ...session, deviceAccountSetId: 'device' } } };
    const store = createRuntimeAuthChallengeStore({ state, saveState() {} });
    const f = await fixture(t, { now: () => 0, onRequest() {} });
    f.send(1);
    await until(() => f.requests.length === 1);
    const closed = once(f.client, 'close');
    if (action === 'logout') store.destroySession('fixture');
    if (action === 'revoke') store.revokeSessionsForAccount({ accountId: 'alice' });
    if (action === 'device') store.revokeSessionsForDeviceAccountSet({ setId: 'device' });
    if (action === 'merge') invalidateSessions({ accountId: 'alice' });
    f.send(2);
    f.peer.send(JSON.stringify({ id: 1, ok: true }));
    assert.equal((await closed)[0], 1008);
    assert.equal(f.requests.length, 1);
    assert.equal(f.replies.length, 0);
  });
}
test('a stale refresh cannot resurrect a locally revoked session', async t => {
  let now = 0, resume;
  const f = await fixture(t, { now: () => now, lookup: () => now ? new Promise(resolve => { resume = resolve; }) : session });
  now = 5000;
  for (let i = 1; i <= 25; i++) f.send(i);
  await until(() => resume);
  const closed = once(f.client, 'close');
  invalidateSessions({ sessionId: 'fixture' });
  resume(session);
  assert.equal((await closed)[0], 1008);
  assert.equal(f.requests.length, 0);
  assert.equal(f.calls(), 1);
});

test('repository logout, account revocation and merge invalidate sockets at command commit', async t => {
  // Use real repository and transaction boundaries with a memory-only pg adapter.
  const { default: pg } = await import('pg');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(tmpdir() + '/gateway-repository-');
  const prior = process.env;
  process.env = { ...prior, TASKNODE_STORE_PATH: dir + '/fixture.json', DATABASE_URL: 'postgres://fixture.invalid/fixture',
    TASKNODE_DATABASE_ENABLED: 'true', TASKNODE_DATABASE_DISABLED: 'false', TASKNODE_POSTGRES_DISABLED: 'false' };
  t.after(async () => { process.env = prior; await rm(dir, { recursive: true, force: true }); });
  const query = async (config, params) => {
    const sql = config.text || config;
    const rows = [];
    if (sql.includes('SELECT account_json FROM app_accounts')) rows.push({ account_json: { id: params[0], status: 'active' } });
    if (sql.includes('AS extra_credits')) rows.push({ wallets: 0 });
    if (sql.includes('SELECT set_id, rotation_version')) rows.push({ set_id: 'd' });
    if (sql.includes('RETURNING account_id')) rows.push({ account_id: 'alice' });
    if (sql.includes('RETURNING token_hash')) rows.push({ token_hash: sessionHash('fixture') });
    return { rows, rowCount: 1 };
  };
  t.mock.method(pg.Pool.prototype, 'connect', async () => ({ query, on() {}, off() {}, release() {} }));
  t.mock.method(pg.Pool.prototype, 'query', query);
  const { transactionCommand, closePool } = await import('../db/pool.js');
  t.after(closePool);
  const { removeDeviceAccount, revokeDeviceAccountSet } = await import('../repositories/device-account-sets.js');
  const { absorbEmptyDuplicateAccount } = await import('../repositories/accounts.js');
  const { destroySession, revokeSessionsForAccount } = await import('../repositories/auth-sessions.js');
  for (const action of [
    () => destroySession('fixture'),
    () => removeDeviceAccount({ token: 'fixture', accountId: 'alice' }),
    () => revokeDeviceAccountSet({ token: 'fixture' }),
    () => revokeSessionsForAccount({ accountId: 'alice' }),
    () => absorbEmptyDuplicateAccount({ sourceAccountId: 'alice', targetAccountId: 'bob', reason: 'test', moveSessions: true }),
  ]) {
    const f = await fixture(t, { now: () => 0 });
    const closed = once(f.client, 'close');
    await assert.rejects(transactionCommand(async () => {
      await destroySession('fixture');
      throw Error('rollback');
    }), /rollback/);
    await transactionCommand(async () => {
      const result = await action();
      assert.notEqual(result?.ok, false);
      f.send(1);
      await until(() => f.replies.length === 1);
    });
    f.send(2);
    assert.equal((await closed)[0], 1008);
    assert.equal(f.requests.length, 1);
  }
});

test('with TTL zero a blocked vote lookup does not serialize independent votes', async t => {
  let calls = 0, resume;
  const f = await fixture(t, { env: { L1_GATEWAY_SESSION_TTL_MS: '0' },
    lookup: () => ++calls === 2 ? new Promise(resolve => { resume = resolve; }) : session });
  for (let id = 1; id <= 25; id++) f.send(id);
  await until(() => f.replies.length === 24);
  assert.ok(!f.requests.some(frame => frame.id === 1));
  resume(session);
  await until(() => f.replies.length === 25);
  assert.equal(f.requests[24].id, 1);
});

test('serial gateway holds one signed order for 25 distinct validators before any reply', async t => {
  const f = await fixture(t, { parallel: false, onRequest() {} });
  for (let id = 1; id <= 25; id++) f.send(id);
  await until(() => f.requests.length === 25 || f.client.readyState !== WebSocket.OPEN);
  assert.equal(f.requests.length, 25);
});

test('gateway passes full certificate JSON and enforces separate signed-order and certificate limits', async t => {
  const f = await fixture(t, { onRequest(req, reply) { reply({ bytes: Buffer.byteLength(req.params.cert_json || '') }); } });
  for (const [id, method, bytes] of [
    [1, 'owned_apply_v3', 178635], [2, 'owned_unwrap_apply_v3', 173498], [3, 'owned_certify_v3', 512 * 1024],
  ]) {
    const votes = Array.from({ length: id === 3 ? 25 : 17 }, (_, i) => ({ validator_id: 'v' + i, signature_hex: 'ab'.repeat(4627) }));
    // Pad synthetic order content to the runbook's exact transport sizes.
    const cert = { order: { data: '' }, votes, owner_signature_hex: 'cd'.repeat(4627), owner_pubkey_hex: 'ef'.repeat(2592) };
    cert.order.data = 'a'.repeat(bytes - Buffer.byteLength(JSON.stringify(cert)));
    f.send(id, method, { cert_json: JSON.stringify(cert) });
    await until(() => f.replies.length === id);
    assert.equal(f.replies.at(-1).result?.bytes, bytes);
  }
  f.send(4, 'owned_sign_v3', { order_json: 'x'.repeat(131073) });
  f.send(5, 'owned_apply_v3', { cert_json: 'x'.repeat(512 * 1024 + 1) });
  await until(() => f.replies.length === 5);
  assert.equal(f.requests.length, 3);
  for (const reply of f.replies.slice(3)) assert.match(reply.error.code, /too_large/);
});
