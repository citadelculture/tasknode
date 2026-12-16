import assert from 'node:assert/strict';
import test from 'node:test';
import { RpcClient, isL1TransportError, isL1UnsupportedMethodError, l1ReadRetryDelayMs } from './rpc-client.js';
import { L1_SUBMIT_METHODS } from './rpc-methods.js';

function createFakeWebSocketClass(onCreate) {
  const instances = [];
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.CONNECTING;
      this.sent = [];
      this.closeCalls = 0;
      this.onopen = null;
      this.onerror = null;
      this.onclose = null;
      this.onmessage = null;
      instances.push(this);
      onCreate?.(this, instances.length - 1);
    }

    open() {
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.({});
    }

    failError() {
      this.readyState = FakeWebSocket.CLOSED;
      this.onerror?.(new Error('network error'));
    }

    enterClosing() {
      this.readyState = FakeWebSocket.CLOSING;
    }

    drop() {
      this.readyState = FakeWebSocket.CLOSED;
      this.onclose?.({});
    }

    deliver(payload) {
      this.onmessage?.({ data: JSON.stringify(payload) });
    }

    send(raw) {
      if (this.sendImpl) return this.sendImpl(raw);
      if (this.readyState !== FakeWebSocket.OPEN) throw new Error('socket not open');
      this.sent.push(raw);
    }

    close() {
      this.closeCalls += 1;
      if (this.readyState !== FakeWebSocket.CLOSED) {
        this.readyState = FakeWebSocket.CLOSED;
      }
    }
  }
  return { FakeWebSocket, instances };
}

function withFakeWebSocket(onCreate, fn) {
  const originalWs = globalThis.WebSocket;
  const { FakeWebSocket, instances } = createFakeWebSocketClass(onCreate);
  globalThis.WebSocket = FakeWebSocket;
  return Promise.resolve()
    .then(() => fn({ FakeWebSocket, instances }))
    .finally(() => {
      globalThis.WebSocket = originalWs;
    });
}

test('RpcClient opens a fresh WebSocket after socket drops/closes instead of reusing stale connecting promise', async () => {
  await withFakeWebSocket(
    (ws, index) => {
      ws.sendImpl = raw => {
        if (ws.readyState !== ws.constructor.OPEN) throw new Error('not open');
        ws.sent.push(raw);
        const msg = JSON.parse(raw);
        queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { socketIndex: index, method: msg.method } }));
      };
      queueMicrotask(() => ws.open());
    },
    async ({ instances }) => {
      const rpc = new RpcClient('ws://fixture.invalid/api/l1/rpc');
      try {
        const first = await rpc.call('status');
        assert.equal(first.ok, true);
        assert.equal(first.result.socketIndex, 0);
        assert.equal(rpc.connecting, null, 'connecting promise must be cleared in onopen');

        // Simulate dropped socket
        instances[0].drop();

        const second = await rpc.call('account', { address: 'pf' + '1'.repeat(40) });
        assert.equal(second.ok, true);
        assert.equal(second.result.socketIndex, 1);
        assert.equal(instances.length, 2, 'must open a fresh WebSocket after drop');
      } finally {
        rpc.close();
      }
    },
  );
});

test('RpcClient discards a CLOSING socket, opens a new socket, and ignores stale close/message events', async () => {
  await withFakeWebSocket(
    (ws, index) => {
      ws.sendImpl = raw => {
        ws.sent.push(raw);
        const msg = JSON.parse(raw);
        if (index === 0 && msg.method === 'slow_read') return;
        queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { socketIndex: index, method: msg.method } }));
      };
      queueMicrotask(() => ws.open());
    },
    async ({ instances }) => {
      const rpc = new RpcClient('ws://fixture.invalid/api/l1/rpc');
      try {
        const initial = await rpc.call('status');
        assert.equal(initial.result.socketIndex, 0);

        // Start a request on socket 0, then put socket 0 into CLOSING before onclose fires
        const orphaned = rpc.call('slow_read', {}, 5000);
        await new Promise(resolve => setTimeout(resolve, 10));
        instances[0].enterClosing();

        // Next call must discard socket 0, reject orphaned request, and open socket 1
        const nextPromise = rpc.call('account', { address: 'pf' + '2'.repeat(40) });
        await assert.rejects(orphaned, /L1 connection closed/);

        // Fire stale onclose from socket 0 while socket 1 is active/connecting
        instances[0].drop();

        const next = await nextPromise;
        assert.equal(next.ok, true);
        assert.equal(next.result.socketIndex, 1);
        assert.equal(instances.length, 2);
      } finally {
        rpc.close();
      }
    },
  );
});

test('RpcClient clears connecting promise on onerror and reconnects cleanly on next call', async () => {
  await withFakeWebSocket(
    (ws, index) => {
      ws.sendImpl = raw => {
        ws.sent.push(raw);
        const msg = JSON.parse(raw);
        queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { socketIndex: index } }));
      };
      queueMicrotask(() => {
        if (index === 0) ws.failError();
        else ws.open();
      });
    },
    async ({ instances }) => {
      const rpc = new RpcClient('ws://fixture.invalid/api/l1/rpc');
      try {
        await assert.rejects(rpc.call('status'), /L1 gateway unavailable/);
        assert.equal(rpc.connecting, null);

        const second = await rpc.call('status');
        assert.equal(second.ok, true);
        assert.equal(second.result.socketIndex, 1);
        assert.equal(instances.length, 2);
      } finally {
        rpc.close();
      }
    },
  );
});

test('RpcClient rejects cleanly when send throws without auto-retrying mutations, and close aborts in-flight connect', async () => {
  await withFakeWebSocket(
    (ws, index) => {
      ws.sendImpl = raw => {
        ws.sent.push(raw);
        if (index === 0) {
          ws.readyState = ws.constructor.CLOSED;
          throw new Error('broken pipe');
        }
        const msg = JSON.parse(raw);
        queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { socketIndex: index } }));
      };
      if (index < 2) queueMicrotask(() => ws.open());
    },
    async ({ instances }) => {
      const rpc = new RpcClient('ws://fixture.invalid/api/l1/rpc');
      await assert.rejects(
        rpc.call('mempool_submit_fastlane_primary_finality', { fastlane_primary_json: '{}' }),
        /L1 RPC send failed/,
      );
      assert.equal(instances.length, 1, 'RpcClient must never auto-retry a failed send');

      const recovered = await rpc.call('status');
      assert.equal(recovered.result.socketIndex, 1);
      assert.equal(instances.length, 2);
      rpc.close();

      // Closing while connect is pending rejects immediately
      const rpc2 = new RpcClient('ws://fixture.invalid/api/l1/rpc');
      const connecting = rpc2.connect();
      rpc2.close();
      await assert.rejects(connecting, /L1 client closed/);
    },
  );
});

test('l1ReadRetryDelayMs retries reads once on closed socket but never retries submit mutations, and isL1TransportError classifies transport faults', () => {
  const closedErr = new Error('L1 connection closed; check receipt before resubmitting');
  const sendErr = new Error('L1 RPC send failed');
  const gatewayErr = new Error('could not connect to RPC server');
  const unknownMethodErr = new Error('method not found');

  // Read methods retry once on closed-socket/send failure, then stop
  assert.equal(l1ReadRetryDelayMs({ method: 'account', attempt: 0, error: closedErr, submitMethods: L1_SUBMIT_METHODS }), 150);
  assert.equal(l1ReadRetryDelayMs({ method: 'account', attempt: 1, error: closedErr, submitMethods: L1_SUBMIT_METHODS }), null);
  assert.equal(l1ReadRetryDelayMs({ method: 'owned_objects', attempt: 0, error: sendErr, submitMethods: L1_SUBMIT_METHODS }), 150);
  assert.equal(l1ReadRetryDelayMs({ method: 'owned_objects', attempt: 1, error: sendErr, submitMethods: L1_SUBMIT_METHODS }), null);

  // Gateway connect errors preserve 3-attempt backoff for read methods
  assert.equal(l1ReadRetryDelayMs({ method: 'account', attempt: 0, error: gatewayErr, submitMethods: L1_SUBMIT_METHODS }), 400);
  assert.equal(l1ReadRetryDelayMs({ method: 'account', attempt: 2, error: gatewayErr, submitMethods: L1_SUBMIT_METHODS }), 1200);
  assert.equal(l1ReadRetryDelayMs({ method: 'account', attempt: 3, error: gatewayErr, submitMethods: L1_SUBMIT_METHODS }), null);

  // wallet_unsubscribe is socket-bound and NEVER retries across sockets
  assert.equal(l1ReadRetryDelayMs({ method: 'wallet_unsubscribe', attempt: 0, error: closedErr, submitMethods: L1_SUBMIT_METHODS }), null);
  assert.equal(l1ReadRetryDelayMs({ method: 'wallet_unsubscribe', attempt: 0, error: sendErr, submitMethods: L1_SUBMIT_METHODS }), null);
  assert.equal(l1ReadRetryDelayMs({ method: 'wallet_unsubscribe', attempt: 0, error: gatewayErr, submitMethods: L1_SUBMIT_METHODS }), null);

  // Submit / mempool mutations NEVER retry under any error
  for (const method of [...L1_SUBMIT_METHODS, 'mempool_submit_custom']) {
    assert.equal(l1ReadRetryDelayMs({ method, attempt: 0, error: closedErr, submitMethods: L1_SUBMIT_METHODS }), null);
    assert.equal(l1ReadRetryDelayMs({ method, attempt: 0, error: sendErr, submitMethods: L1_SUBMIT_METHODS }), null);
    assert.equal(l1ReadRetryDelayMs({ method, attempt: 0, error: gatewayErr, submitMethods: L1_SUBMIT_METHODS }), null);
  }

  // Transport error classification keeps FastPay balance errors from silently returning 0
  assert.equal(isL1TransportError(closedErr), true);
  assert.equal(isL1TransportError(sendErr), true);
  assert.equal(isL1TransportError(new Error('L1 RPC timed out; check receipt before resubmitting')), true);
  assert.equal(isL1TransportError(new Error('L1 gateway unavailable; check sign-in and proxy configuration')), true);
  assert.equal(isL1TransportError(unknownMethodErr), false);

  // Unsupported-method classification allows graceful degradation only on explicit capability errors
  assert.equal(isL1UnsupportedMethodError(unknownMethodErr), true);
  assert.equal(isL1UnsupportedMethodError(new Error('unknown method: owned_objects')), true);
  assert.equal(isL1UnsupportedMethodError(new Error('L1 method is not allowed')), true);
  assert.equal(isL1UnsupportedMethodError(new Error('replica temporarily unavailable')), false);
});

test('RpcClient rejects other pending requests immediately when a send failure discards a closed socket', async () => {
  let sendCount = 0;
  await withFakeWebSocket(
    ws => {
      ws.sendImpl = raw => {
        sendCount += 1;
        ws.sent.push(raw);
        if (sendCount === 1) return; // Keep request A pending
        ws.readyState = ws.constructor.CLOSED;
        throw new Error('broken pipe');
      };
      queueMicrotask(() => ws.open());
    },
    async () => {
      const rpc = new RpcClient('ws://fixture.invalid/api/l1/rpc');
      try {
        const reqA = rpc.call('status', {}, 5000);
        await new Promise(resolve => setTimeout(resolve, 10));
        const reqB = rpc.call('account', { address: 'pf' + '4'.repeat(40) }, 5000);
        await assert.rejects(reqB, /L1 RPC send failed/);
        await assert.rejects(reqA, /L1 connection closed; check receipt before resubmitting/);
        assert.equal(rpc.pending.size, 0);
      } finally {
        rpc.close();
      }
    },
  );
});

test('RpcClient onReconnect and onDisconnect fire only for opened sockets and clean up on unsubscribe or close', async () => {
  await withFakeWebSocket(
    (ws, index) => {
      ws.sendImpl = raw => {
        ws.sent.push(raw);
        const msg = JSON.parse(raw);
        queueMicrotask(() => ws.deliver({ id: msg.id, ok: true, result: { socketIndex: index } }));
      };
      queueMicrotask(() => {
        if (index === 0) ws.failError();
        else ws.open();
      });
    },
    async ({ instances }) => {
      const rpc = new RpcClient('ws://fixture.invalid/api/l1/rpc');
      let reconnects = 0;
      let disconnects = 0;
      const offReconnect = rpc.onReconnect(() => { reconnects += 1; });
      const offDisconnect = rpc.onDisconnect(() => { disconnects += 1; });
      try {
        assert.equal(rpc.isOpen, false);
        // Socket 0 fails before ever opening — must not count as an open/reconnect/disconnect.
        await assert.rejects(rpc.call('status'), /L1 gateway unavailable/);
        assert.equal(reconnects, 0);
        assert.equal(disconnects, 0);

        // Socket 1 is the first successful open — must NOT trigger onReconnect.
        const first = await rpc.call('status');
        assert.equal(first.result.socketIndex, 1);
        assert.equal(rpc.isOpen, true);
        assert.equal(reconnects, 0);
        assert.equal(disconnects, 0);

        // Drop socket 1 — MUST fire onDisconnect once; reconnect on socket 2 — MUST fire onReconnect once.
        instances[1].drop();
        instances[1].drop();
        assert.equal(rpc.isOpen, false);
        assert.equal(disconnects, 1);
        const second = await rpc.call('status');
        assert.equal(second.result.socketIndex, 2);
        assert.equal(rpc.isOpen, true);
        assert.equal(reconnects, 1);

        // Unsubscribe listeners; subsequent drop + reconnect must not invoke them.
        offReconnect();
        offDisconnect();
        instances[2].drop();
        const third = await rpc.call('status');
        assert.equal(third.result.socketIndex, 3);
        assert.equal(reconnects, 1);
        assert.equal(disconnects, 1);
      } finally {
        rpc.close();
        assert.equal(rpc.isOpen, false);
      }
    },
  );
});


test('FastPay order and certificate limits apply to UTF-8 bytes before dispatch', async () => {
  await withFakeWebSocket(ws => {
    ws.sendImpl = raw => {
      const { id, params } = JSON.parse(raw);
      ws.deliver({ id, ok: true, result: Buffer.byteLength(params.cert_json) });
    };
    queueMicrotask(() => ws.open());
  }, async ({ instances }) => {
    const rpc = new RpcClient('ws://fixture.invalid/api/l1/rpc');
    try {
      await assert.rejects(rpc.call('owned_sign_v3', { order_json: 'é'.repeat(65537) }), /order_too_large/);
      await assert.rejects(rpc.call('owned_apply_v3', { cert_json: 'x'.repeat(524289) }), /certificate_too_large/);
      assert.equal(instances.length, 0);
      for (const [method, size] of [['owned_apply_v3', 178635], ['owned_unwrap_apply_v3', 173498], ['owned_certify_v3', 524288]]) {
        const cert_json = JSON.stringify({ data: 'a'.repeat(size - 11) });
        assert.equal((await rpc.call(method, { cert_json })).result, size);
      }
    } finally { rpc.close(); }
  });
});
