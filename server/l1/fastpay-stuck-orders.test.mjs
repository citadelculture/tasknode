import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { InMemoryFastPayPayoutStore, createFastPayPayoutDriver, fastpayTransferOrderDigestV3 } from "./fastpay-payout.js";
import { PostgresFastPayPayoutStore } from "./fastpay-payout-postgres.js";
import { cancelStoredOrderOnChain, recipientKeyOnChain, storedOrderView } from "./fastpay-order-cancel.js";
import { FASTPAY_STUCK_ORDERS_PATH, fastPayOperatorToken, handleFastPayStuckOrdersRoute } from "./fastpay-stuck-orders-route.js";
import { routePolicyForPath } from "../route-policies.js";
import { sweepUnsettledFastPayPayouts } from "./fastpay-payout-sweep.js";
import {
  CANCELLATION_KIND_VERSION_ADVANCED,
  FASTPAY_CANCEL_ATTESTATION_CONTEXT_V1,
  FASTPAY_CANCEL_ATTESTATION_SCHEMA_V1,
  STORED_ORDER_STATES,
  assertCancellableOrder,
  buildCancelDecisionTransaction,
  collectCancelAttestations,
  fastpayCancelAttestationSigningBytes,
  fastpayCancelReservationId,
  readStoredOrderFate,
  verifyFastPayCancelAttestation,
  wireSignedOrder,
} from "./fastpay-stuck-orders.js";
import { generateMlDsa87Keypair, generateXWingKeypair } from "./message-protocol.js";
import { makeTestCommittee, optionDAddr, optionDChainConfig } from "./fastpay-test-helpers.mjs";
import { reconcileRewardPayments } from "../task-reward-reconciliation.js";

const seed32 = (label) => createHash("sha256").update(`stuck-orders:${label}`, "utf8").digest();
const payout = generateMlDsa87Keypair(seed32("payout"), { account: optionDAddr("stuck-payout") });
const recipient = generateMlDsa87Keypair(seed32("recipient"), { account: optionDAddr("stuck-recipient") });
const recipientKem = generateXWingKeypair(seed32("recipient-kem"));
const { fastpayDomain } = optionDChainConfig(6);
const OBJECT_VALUE = 10_000_000_000n;
const notFound = () => { throw new Error("rpc_tx_not_found"); };

// A chain as the payout client sees it: a height, the payments it has, and the payout key's objects.
function fakeChain({ height = 1200, objects = [] } = {}) {
  const chain = { height, objects, payments: new Set(), calls: [], submitted: [], attest: null };
  chain.rpc = async (method, params = {}) => {
    chain.calls.push(method);
    if (method === "status") return { block_height: chain.height, ...(chain.compactFrom ? { fastpay_compact_recovery_activation_height: chain.compactFrom } : {}) };
    if (method === "tx") return chain.payments.has(params.tx_id) ? { confirmed: true, tx_id: params.tx_id } : notFound();
    if (method === "fastpay_recovery_committee") {
      (chain.committeeAsked ||= []).push(params);
      if (chain.noActiveCommittee && params.epoch === undefined) throw new Error("no FastPay v3 committee admits new orders at the current height");
      return chain.committeeReport;
    }
    if (method === "owned_cancel_attest_v3") return chain.attest(params);
    if (method === "mempool_submit_fastlane_primary_finality") {
      chain.submitted.push(params.fastlane_primary_json);
      return chain.onSubmit ? chain.onSubmit(params) : { tx_id: "ab".repeat(48) };
    }
    return null;
  };
  chain.listPayoutObjects = async () => chain.objects.map((object) => ({ ...object }));
  return chain;
}

// A payout whose send failed: the order is stored, the object is leased to it, nothing reached the chain.
async function stuckPayout(label, { readOrderFate = undefined, chain = null, objectVersion = 40, store = null, submit = null } = {}) {
  const objectId = seed32(`object:${label}`).toString("hex");
  const pool = store || new InMemoryFastPayPayoutStore([{ objectId, version: objectVersion, valueAtoms: OBJECT_VALUE, nonce: 0 }]);
  if (store) await store.seedObjects([{ objectId, version: objectVersion, valueAtoms: OBJECT_VALUE, nonce: 0 }]);
  const state = { sent: [], fail: true, chain: chain || fakeChain({ objects: [{ objectId, version: objectVersion, valueAtoms: OBJECT_VALUE }] }) };
  const driver = createFastPayPayoutDriver({
    store: pool,
    payoutSigner: { ...payout, keyEpoch: 1 },
    env: { TASKNODE_L1_ENABLED: "true", TASKNODE_FASTPAY_PAYOUTS_ENABLED: "true" },
    fastpayDomain,
    fastpayRecoveryWindow: async () => ({ committee_epoch: 1, committee_size: 6, quorum: 5, valid_from_height: 1122, expires_at_height: 1132, recovery_closes_at_height: 1142 }),
    submitFastPayOrder: submit || (async (order) => {
      state.sent.push(order);
      if (state.fail) throw new Error("fastpay_quorum_not_met:0:5");
      return { certificateDigest: "a".repeat(96), blockHeight: state.chain.height };
    }),
    queryFastPayOrder: async (orderHash) => (state.chain.payments.has(orderHash) ? { confirmed: true, orderHash, certificateDigest: "a".repeat(96) } : { confirmed: false, reason: "not_found" }),
    verifyFastPayCertificate: async () => true,
    ...(readOrderFate === undefined
      ? { readOrderFate: (persisted) => readStoredOrderFate({ persisted, rpc: state.chain.rpc, listPayoutObjects: state.chain.listPayoutObjects }) }
      : { readOrderFate }),
  });
  const id = `task-${label}`;
  const pay = () => driver.executePayout({ payoutId: id, taskId: id, recipientAccount: recipient.account, recipientPubkeyHex: recipient.publicKeyHex, recipientXWingPublicKey: recipientKem.publicKey, amountAtoms: 3_000_000n });
  await assert.rejects(pay(), /fastpay_quorum_not_met/);
  const stored = await pool.getPayout(id);
  assert.equal(stored.status, "submit_unknown");
  return { store: pool, driver, state, id, pay, stored, objectId };
}

test("what became of a stored order is read from the chain, and anything short of a definite answer is unknown", async () => {
  const { stored, state, objectId } = await stuckPayout("fate");
  const { chain } = state;
  const fate = () => readStoredOrderFate({ persisted: stored, rpc: chain.rpc, listPayoutObjects: chain.listPayoutObjects });

  // Inside its recovery window the order can still be decided either way.
  chain.height = 1141;
  assert.deepEqual(await fate(), { state: STORED_ORDER_STATES.OPEN, height: 1141, closesAt: 1142 });
  // Past the close with the input untouched: not paid, not cancelled. Time alone decides nothing.
  chain.height = 1142;
  assert.equal((await fate()).state, STORED_ORDER_STATES.EXPIRED_UNANCHORED);
  chain.height = 5000;
  assert.equal((await fate()).state, STORED_ORDER_STATES.EXPIRED_UNANCHORED);

  // The chain has the payment: anchored, whatever the objects look like.
  chain.payments.add(stored.orderHash);
  chain.objects = [];
  assert.equal((await fate()).state, STORED_ORDER_STATES.ANCHORED);
  chain.payments.clear();
  // No payment and the input is gone: something spent it. Held, never read as cancelled.
  assert.equal((await fate()).state, STORED_ORDER_STATES.INPUT_GONE);

  // Cancelled: same object, same value, a higher version, and no payment.
  chain.objects = [{ objectId, version: 41, valueAtoms: OBJECT_VALUE }];
  assert.deepEqual(await fate(), {
    state: STORED_ORDER_STATES.CANCELLED, height: 5000, closesAt: 1142,
    recoveredObject: { objectId, version: 41, valueAtoms: OBJECT_VALUE.toString(), nonce: 0 },
  });

  const unknowns = {
    object_value_changed: () => { chain.objects = [{ objectId, version: 41, valueAtoms: OBJECT_VALUE - 1n }]; },
    object_version_went_back: () => { chain.objects = [{ objectId, version: 39, valueAtoms: OBJECT_VALUE }]; },
    object_listed_twice: () => { chain.objects = [{ objectId, version: 41, valueAtoms: OBJECT_VALUE }, { objectId, version: 42, valueAtoms: OBJECT_VALUE }]; },
    object_listing_failed: () => { chain.listPayoutObjects = async () => { throw new Error("l1_owned_objects_incomplete"); }; },
    chain_height_unavailable: () => { chain.rpc = async (method) => (method === "status" ? { block_height: "x" } : notFound()); },
    payment_lookup_failed: () => { chain.rpc = async (method) => { if (method === "status") return { block_height: 5000 }; throw new Error("fastpay_l1_ws_timeout"); }; },
  };
  for (const [reason, arrange] of Object.entries(unknowns)) {
    const saved = { objects: chain.objects, rpc: chain.rpc, list: chain.listPayoutObjects };
    arrange();
    const result = await fate();
    assert.equal(result.state, STORED_ORDER_STATES.UNKNOWN, reason);
    assert.equal(result.reason, reason);
    Object.assign(chain, { objects: saved.objects, rpc: saved.rpc, listPayoutObjects: saved.list });
  }
  // The payment turns up between the two lookups: anchored, not cancelled.
  let lookups = 0;
  const racing = async (method, params) => {
    if (method === "status") return { block_height: 5000 };
    lookups += 1;
    return lookups === 1 ? notFound() : { confirmed: true, tx_id: params.tx_id };
  };
  assert.equal((await readStoredOrderFate({ persisted: stored, rpc: racing, listPayoutObjects: chain.listPayoutObjects })).state, STORED_ORDER_STATES.ANCHORED);
  // A stored record that is not whole, or whose order is not the one its hash names, proves nothing.
  assert.equal((await readStoredOrderFate({ persisted: { ...stored, orderHash: "ab".repeat(48) }, rpc: chain.rpc, listPayoutObjects: chain.listPayoutObjects })).reason, "stored_order_digest_mismatch");
  assert.equal((await readStoredOrderFate({ persisted: { ...stored, objectVersion: 41 }, rpc: chain.rpc, listPayoutObjects: chain.listPayoutObjects })).reason, "stored_order_input_mismatch");
  assert.equal((await readStoredOrderFate({ persisted: { ...stored, order: null }, rpc: chain.rpc, listPayoutObjects: chain.listPayoutObjects })).reason, "stored_order_incomplete");
  assert.equal((await readStoredOrderFate({ persisted: stored })).reason, "chain_reads_unavailable");
});

test("a reward is issued again only after the chain cancelled its order, once, from the object's next version", async () => {
  const stuck = await stuckPayout("reissue");
  const { chain } = stuck.state;
  chain.height = 5000;

  // Past the close but not cancelled: reconciliation changes nothing and a retry resends the very same order.
  const waiting = await stuck.driver.reconcilePayout({ payoutId: stuck.id });
  assert.equal(waiting.ok, false);
  assert.equal(waiting.state, "submit_unknown");
  await assert.rejects(stuck.pay(), /fastpay_quorum_not_met/);
  assert.equal(stuck.state.sent.length, 2);
  assert.equal(stuck.state.sent[1].orderHash, stuck.stored.orderHash);
  assert.equal(stuck.store.pool.get(stuck.objectId).leasedBy, stuck.id);
  // Not for an input that vanished, a read that failed, or a value that changed either.
  for (const objects of [[], [{ objectId: stuck.objectId, version: 41, valueAtoms: OBJECT_VALUE - 5n }]]) {
    chain.objects = objects;
    assert.equal((await stuck.driver.reconcilePayout({ payoutId: stuck.id })).ok, false);
    assert.equal((await stuck.store.getPayout(stuck.id)).status, "submit_unknown");
  }

  // The chain cancels the order: the object moves to version 41.
  chain.objects = [{ objectId: stuck.objectId, version: 41, valueAtoms: OBJECT_VALUE }];
  const cancelled = await stuck.driver.reconcilePayout({ payoutId: stuck.id, orderHash: stuck.stored.orderHash });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.cancellation.kind, CANCELLATION_KIND_VERSION_ADVANCED);
  assert.equal((await stuck.store.getPayout(stuck.id)).status, "cancelled");
  const freed = stuck.store.pool.get(stuck.objectId);
  assert.equal(freed.version, 41);
  assert.equal(freed.leasedBy, null);
  // Asked again, it is simply cancelled; nothing is read from the chain twice.
  assert.equal((await stuck.driver.reconcilePayout({ payoutId: stuck.id })).alreadyCancelled, true);

  // The reward goes out again as a new order on the new version, and is then final.
  stuck.state.fail = false;
  const paid = await stuck.pay();
  assert.equal(paid.ok, true);
  assert.equal(stuck.state.sent.length, 3);
  const reissued = stuck.state.sent[2];
  assert.notEqual(reissued.orderHash, stuck.stored.orderHash);
  assert.deepEqual(reissued.order.inputs, [{ id: stuck.objectId, version: 41 }]);
  assert.equal(reissued.order.outputs[0].value, 3_000_000);
  const final = await stuck.store.getPayout(stuck.id);
  assert.equal(final.status, "confirmed");
  assert.deepEqual(final.cancelledOrders, [{ orderHash: stuck.stored.orderHash, lockId: stuck.stored.lockId, objectId: stuck.objectId, objectVersion: 40, cancellation: CANCELLATION_KIND_VERSION_ADVANCED }]);
  const replay = await stuck.pay();
  assert.equal(replay.idempotentReplay, true);
  assert.equal(stuck.state.sent.length, 3);
  // Reconciling the cancelled order's hash now names a payout that holds another order.
  assert.equal((await stuck.driver.reconcilePayout({ payoutId: stuck.id, orderHash: stuck.stored.orderHash })).state, "identifier_mismatch");

  // A driver with no way to read the chain keeps a cancelled payout closed, as before.
  const closed = await stuckPayout("closed", { readOrderFate: null });
  await closed.store.savePayout(closed.id, { ...closed.stored, status: "cancelled", cancellation: "cancelled_fence" });
  await assert.rejects(closed.pay(), (error) => error.message === "fastpay_payout_cancelled" && error.submissionAttempted === false);
});

test("a payout no waiting task leads to is still settled from the chain: by the sweep, and by the next send", async () => {
  // The sweep lists the payout key's objects once and hands the driver only payouts whose input has moved or gone.
  const a = await stuckPayout("sweep-a");
  const b = await stuckPayout("sweep-b", { store: a.store });
  const c = await stuckPayout("sweep-c", { store: a.store });
  const all = [a, b, c];
  for (const stuck of all) stuck.state.chain.height = 5000;
  const reconciled = [];
  const asked = { rows: [], listings: 0 };
  // One driver per payout in this fixture (each has its own stand-in chain); the sweep sees them as one.
  const byId = new Map(all.map((stuck) => [stuck.id, stuck]));
  const fastpayDriver = {
    store: { listUnsettledOrders: async (options) => {
      asked.rows.push(options);
      return (await Promise.all([...byId.keys()].map((id) => a.store.getPayout(id)))).filter((row) => row.status === "submit_unknown")
        .map((row) => ({ payoutId: row.payoutId, objectId: row.objectId, objectVersion: row.objectVersion }));
    } },
    listPayoutObjects: async () => { asked.listings += 1; if (asked.listingDown) throw new Error("listing down"); return all.flatMap((stuck) => stuck.state.chain.objects); },
    reconcilePayout: async ({ payoutId }) => { reconciled.push(payoutId); if (payoutId === c.id && c.broken) throw new Error("chain down"); return byId.get(payoutId).driver.reconcilePayout({ payoutId }); },
  };
  const memory = { lastRunAt: 0, running: false, retryAt: new Map() };
  let clock = 10_000_000;
  const sweep = () => sweepUnsettledFastPayPayouts({ fastpayDriver, memory, now: () => clock });
  const later = (ms = 5 * 60_000) => { clock += ms; };

  // Every input still stands at its version: one listing, no payout read, nothing reported. Not again for five minutes.
  assert.deepEqual(await sweep(), { ran: true, checked: 0, outcomes: [] });
  assert.deepEqual([asked.listings, reconciled.length], [1, 0]);
  assert.deepEqual(asked.rows[0], { minAgeMs: 15 * 60_000, limit: 500, idsOnly: true });
  later(4 * 60_000);
  assert.equal((await sweep()).reason, "not_due");
  assert.equal(asked.listings, 1);
  // The chain cancels b's order (input at the next version) and c's input is gone. Only those two are read.
  b.state.chain.objects = [{ objectId: b.objectId, version: 41, valueAtoms: OBJECT_VALUE }];
  c.state.chain.objects = [];
  c.broken = true;
  later();
  assert.deepEqual(await sweep(), { ran: true, checked: 2, outcomes: [{ payoutId: b.id, state: "cancelled" }, { payoutId: c.id, state: "error", reason: "chain down" }] });
  assert.deepEqual(reconciled, [b.id, c.id]);
  assert.equal((await a.store.getPayout(b.id)).status, "cancelled");
  assert.equal(a.store.pool.get(b.objectId).version, 41);
  assert.equal(a.store.pool.get(b.objectId).leasedBy, null);
  assert.equal((await a.store.getPayout(a.id)).status, "submit_unknown");
  assert.equal(a.store.pool.get(a.objectId).leasedBy, a.id);
  // It issued nothing: only the three first sends ever reached the validators.
  assert.deepEqual(all.map((stuck) => stuck.state.sent.length), [1, 1, 1]);
  // c could not be ended (its input is gone and no payment is found): it is left for an hour, then read again.
  c.broken = false;
  later();
  assert.deepEqual(await sweep(), { ran: true, checked: 0, outcomes: [] });
  assert.equal(reconciled.length, 2);
  later(60 * 60_000);
  assert.deepEqual(await sweep(), { ran: true, checked: 1, outcomes: [] });
  assert.deepEqual(reconciled, [b.id, c.id, c.id]);
  assert.equal((await a.store.getPayout(c.id)).status, "submit_unknown");
  // A paid one whose input is gone is confirmed by the same reading.
  c.state.chain.payments.add(c.stored.orderHash);
  later(61 * 60_000);
  assert.deepEqual(await sweep(), { ran: true, checked: 1, outcomes: [{ payoutId: c.id, state: "confirmed" }] });
  assert.equal((await a.store.getPayout(c.id)).status, "confirmed");
  // A listing that fails ends the pass with nothing read. The next pass is timed from the end of this one, and a
  // pass still running is not entered again.
  asked.listingDown = true;
  later();
  await assert.rejects(sweep(), /listing down/);
  assert.equal(memory.running, false);
  assert.equal(memory.lastRunAt, clock);
  assert.equal((await sweep()).reason, "not_due");
  memory.running = true;
  later();
  assert.equal((await sweep()).reason, "not_due");
  // A driver that cannot list objects is left alone.
  assert.equal((await sweepUnsettledFastPayPayouts({ fastpayDriver: { store: fastpayDriver.store, reconcilePayout: async () => ({}) }, memory: { lastRunAt: 0 } })).reason, "not_available");
  assert.equal((await sweepUnsettledFastPayPayouts({ fastpayDriver: null })).ran, false);

  // The next send of a reward whose stored order the chain has cancelled does not send the dead order again: the
  // payout is released and the reward goes out once, as a new order on the object's next version.
  const d = await stuckPayout("resend");
  d.state.chain.height = 5000;
  d.state.chain.objects = [{ objectId: d.objectId, version: 41, valueAtoms: OBJECT_VALUE }];
  d.state.fail = false;
  const paid = await d.pay();
  assert.equal(paid.ok, true);
  assert.equal(d.state.sent.length, 2);
  assert.notEqual(d.state.sent[1].orderHash, d.stored.orderHash);
  assert.deepEqual(d.state.sent[1].order.inputs, [{ id: d.objectId, version: 41 }]);
  const final = await d.store.getPayout(d.id);
  assert.equal(final.status, "confirmed");
  assert.equal(final.cancelledOrders.length, 1);
  assert.equal((await d.pay()).idempotentReplay, true);
  assert.equal(d.state.sent.length, 2);
  // A stored order the chain already holds as paid is confirmed by that same look, and nothing is sent.
  const e = await stuckPayout("resend-paid");
  e.state.chain.payments.add(e.stored.orderHash);
  const recovered = await e.pay();
  assert.equal(recovered.idempotentReplay, true);
  assert.equal(e.state.sent.length, 1);
  // One still open, or past its close and untouched, is sent again as it was: the same order.
  const f = await stuckPayout("resend-open");
  await assert.rejects(f.pay(), /fastpay_quorum_not_met/);
  f.state.chain.height = 5000;
  await assert.rejects(f.pay(), /fastpay_quorum_not_met/);
  assert.deepEqual(f.state.sent.map((sent) => sent.orderHash), [f.stored.orderHash, f.stored.orderHash, f.stored.orderHash]);
});

test("reward reconciliation requeues a reward whose order the chain cancelled, and only that", async () => {
  const stuck = await stuckPayout("requeue");
  const { chain } = stuck.state;
  chain.height = 5000;
  const guard = { status: "submit_unknown", lane: "fastpay", order_hash: stuck.stored.orderHash, fastpay_lock_id: stuck.stored.lockId, cid: stuck.stored.cid, reward_pft: "3.00" };
  const row = { task_id: stuck.id, account_id: "acct-1", subject_wallet: recipient.account, guard };
  const applied = [];
  const requeued = [];
  const touched = [];
  const run = (apply = true) => reconcileRewardPayments({ apply, env: {} }, {
    fastpayDriver: stuck.driver,
    loadPendingRows: async () => [row],
    applyFastPayUpdate: async (update) => { applied.push(update); return true; },
    touchReconciliationTimestamp: async (taskId) => { touched.push(taskId); },
    requeueCancelledReward: async (request) => { requeued.push(request); return { taskId: request.taskId, requeued: true }; },
  });

  // Not cancelled: held, nothing written, nothing requeued.
  const held = await run();
  assert.deepEqual(held.outcomes.map((outcome) => [outcome.state, outcome.reason]), [["held", "reward_reconciliation_fastpay_not_confirmed"]]);
  assert.deepEqual([applied.length, requeued.length, touched.length], [0, 0, 1]);

  // Cancelled on the chain. A dry run reports nothing new and leaves the store alone.
  chain.objects = [{ objectId: stuck.objectId, version: 41, valueAtoms: OBJECT_VALUE }];
  assert.equal((await run(false)).outcomes[0].state, "held");
  assert.equal((await stuck.store.getPayout(stuck.id)).status, "submit_unknown");
  const done = await run();
  assert.equal(done.outcomes[0].state, "cancelled_requeued");
  assert.equal(done.outcomes[0].evidence.paid, false);
  assert.equal(done.outcomes[0].evidence.cancelled, true);
  assert.equal(done.outcomes[0].evidence.result, CANCELLATION_KIND_VERSION_ADVANCED);
  assert.equal(applied.length, 1);
  assert.deepEqual(requeued, [{ taskId: stuck.id, txHash: stuck.stored.orderHash }]);
  assert.equal((await stuck.store.getPayout(stuck.id)).status, "cancelled");
  // A dry run now reads the recorded cancellation and still writes nothing.
  assert.equal((await run(false)).outcomes[0].evidence.cancelled, true);
  assert.equal(requeued.length, 1);

  // Once the reward has been issued again the payout holds another order; the old guard is not requeued twice.
  stuck.state.fail = false;
  assert.equal((await stuck.pay()).ok, true);
  const after = await run();
  assert.equal(after.outcomes[0].state, "held");
  assert.equal(requeued.length, 1);

  // A cancellation proved by fence answers alone, with the payout store still holding the order as live, marks the
  // guard failed but does not requeue: the worker would only send the dead order again.
  const fenced = await stuckPayout("requeue-fenced");
  fenced.state.chain.height = 5000;
  const fencedGuard = { status: "submit_unknown", lane: "fastpay", order_hash: fenced.stored.orderHash, fastpay_lock_id: fenced.stored.lockId };
  const fencedRun = await reconcileRewardPayments({ apply: true, env: {} }, {
    fastpayDriver: fenced.driver,
    queryFastPayOrder: async () => ({ confirmed: false, cancellation: { kind: "cancelled_fence", lockId: fenced.stored.lockId } }),
    verifyFastPayLockCancellation: async () => true,
    loadPendingRows: async () => [{ task_id: fenced.id, guard: fencedGuard }],
    applyFastPayUpdate: async () => true,
    touchReconciliationTimestamp: async () => {},
    requeueCancelledReward: async () => { throw new Error("must not be called"); },
  });
  assert.deepEqual([fencedRun.outcomes[0].state, fencedRun.outcomes[0].evidence.cancelled], ["failed_payment_requires_retry", true]);
  assert.equal((await fenced.store.getPayout(fenced.id)).status, "submit_unknown");

  // A paid reward is confirmed and never requeued, whatever the objects look like.
  const paidOne = await stuckPayout("requeue-paid");
  paidOne.state.chain.height = 5000;
  paidOne.state.chain.payments.add(paidOne.stored.orderHash);
  paidOne.state.chain.objects = [{ objectId: paidOne.objectId, version: 41, valueAtoms: OBJECT_VALUE }];
  const paidRun = await reconcileRewardPayments({ apply: true, env: {} }, {
    fastpayDriver: paidOne.driver,
    loadPendingRows: async () => [{ task_id: paidOne.id, guard: { status: "submit_unknown", lane: "fastpay", order_hash: paidOne.stored.orderHash } }],
    applyFastPayUpdate: async () => true,
    touchReconciliationTimestamp: async () => {},
    requeueCancelledReward: async () => { throw new Error("must not be called"); },
  });
  assert.equal(paidRun.outcomes[0].state, "paid_reconciled");
  assert.equal((await paidOne.store.getPayout(paidOne.id)).status, "confirmed");

  // A guard left failed by a fence-only pass, with the store not cancelled, is written again (which stamps the
  // time of this pass) and still not requeued.
  let rewrites = 0;
  const waitingRun = await reconcileRewardPayments({ apply: true, env: {} }, {
    fastpayDriver: fenced.driver,
    queryFastPayOrder: async () => ({ confirmed: false, cancellation: { kind: "cancelled_fence", lockId: fenced.stored.lockId } }),
    verifyFastPayLockCancellation: async () => true,
    loadPendingRows: async () => [{ task_id: fenced.id, guard: { ...fencedGuard, status: "failed_validated", reconciliation: { cancelled: true, paid: false, txHash: fenced.stored.orderHash } } }],
    applyFastPayUpdate: async () => { rewrites += 1; return true; },
    touchReconciliationTimestamp: async () => {},
    requeueCancelledReward: async () => { throw new Error("must not be called"); },
  });
  assert.deepEqual([waitingRun.outcomes[0].state, rewrites], ["failed_payment_requires_retry", 1]);

  // A confirmation for an order the payout row no longer holds is refused by the driver, not reported as paid.
  const moved = await stuckPayout("superseded");
  moved.store.confirmPayout = async ({ record }) => ({ ...record, status: "confirmed", orderHash: "ab".repeat(48) });
  moved.state.fail = false;
  await assert.rejects(moved.pay(), (error) => error.message === "fastpay_payout_superseded" && error.submissionAttempted === true);

  // A guard write that did not take (another worker moved it) means no requeue from this pass.
  const other = await stuckPayout("requeue-lost");
  other.state.chain.height = 5000;
  other.state.chain.objects = [{ objectId: other.objectId, version: 41, valueAtoms: OBJECT_VALUE }];
  const lost = await reconcileRewardPayments({ apply: true, env: {} }, {
    fastpayDriver: other.driver,
    loadPendingRows: async () => [{ task_id: other.id, guard: { status: "submit_unknown", lane: "fastpay", order_hash: other.stored.orderHash } }],
    applyFastPayUpdate: async () => false,
    touchReconciliationTimestamp: async () => {},
    requeueCancelledReward: async () => { throw new Error("must not be called"); },
  });
  assert.equal(lost.outcomes[0].state, "failed_payment_requires_retry");
});

function signedAttestation(member, order, { signedLock = fastpayCancelReservationId(order.recovery.lock_id), overrides = {} } = {}) {
  const attestation = {
    schema: FASTPAY_CANCEL_ATTESTATION_SCHEMA_V1,
    domain: order.domain,
    committee_epoch: 1,
    lock_id: order.recovery.lock_id,
    inputs: order.inputs,
    validator_id: member.validatorId,
    ...overrides,
  };
  const bytes = fastpayCancelAttestationSigningBytes({ ...attestation, lock_id: signedLock });
  const signature = ml_dsa87.sign(bytes, Uint8Array.from(member.secretKey), { context: Buffer.from(FASTPAY_CANCEL_ATTESTATION_CONTEXT_V1, "utf8") });
  return { ...attestation, signature_hex: Buffer.from(signature).toString("hex") };
}

test("cancelling a stored order: dry run asks no validator, a quorum of verified attestations files one decision", async () => {
  const committee = makeTestCommittee(6, "validator");
  const report = committee.asLiveCommitteeResponse({ genesisHash: fastpayDomain.genesis_hash, registryId: fastpayDomain.registry_id, epoch: 1 });
  // The live report repeats the chain's identity inside the committee.
  Object.assign(report.committee, { chain_id: fastpayDomain.chain_id, genesis_hash: fastpayDomain.genesis_hash });
  const arrange = async (label) => {
    const stuck = await stuckPayout(label);
    const { chain } = stuck.state;
    chain.height = 5000;
    chain.committeeReport = report;
    const signedOrder = stuck.stored.signedOrder;
    chain.attest = ({ validator_id: validatorId, order_json: orderJson }) => {
      assert.deepEqual(JSON.parse(orderJson), { operation: "transfer", signed_order: wireSignedOrder(signedOrder) });
      return signedAttestation(committee.members.find((member) => member.validatorId === validatorId), signedOrder.order);
    };
    const filings = [];
    const buildFiling = async (input) => { filings.push(input); return JSON.stringify({ operation: { kind: input.compact ? "fast_pay_compact_recovery_decision" : "fast_pay_recovery_decision" } }); };
    const cancel = (options = {}) => cancelStoredOrderOnChain({ rpc: chain.rpc, signedOrder, listPayoutObjects: chain.listPayoutObjects, buildFiling, ...options });
    return { stuck, chain, signedOrder, filings, cancel };
  };

  // The stored signed order alone gives the same view the payout row holds.
  const first = await arrange("cancel-ok");
  const view = storedOrderView(first.signedOrder);
  for (const field of ["orderHash", "lockId", "objectId", "objectVersion", "amountAtoms", "feeAtoms", "changeAtoms"]) {
    assert.equal(String(view[field]), String(first.stuck.stored[field]), field);
  }

  // Dry run: reads only.
  const plan = await first.cancel();
  assert.equal(plan.action, "would_cancel");
  assert.equal(plan.before.state, STORED_ORDER_STATES.EXPIRED_UNANCHORED);
  assert.ok(!first.chain.calls.includes("owned_cancel_attest_v3"));
  assert.equal(first.chain.submitted.length, 0);

  // Submit: five attestations, one decision for the next block, and the object's version moves.
  first.chain.onSubmit = () => { first.chain.objects = [{ objectId: first.stuck.objectId, version: 41, valueAtoms: OBJECT_VALUE }]; return { tx_id: "cd".repeat(48) }; };
  const done = await first.cancel({ submit: true });
  assert.equal(done.action, "cancelled");
  assert.equal(done.attestations, 5);
  assert.equal(done.after.recoveredObject.version, 41);
  assert.equal(first.chain.calls.filter((method) => method === "owned_cancel_attest_v3").length, 5);
  assert.equal(first.chain.submitted.length, 1);
  const { transaction } = first.filings[0];
  assert.equal(transaction.operation.kind, "fast_pay_recovery_decision");
  assert.equal(transaction.operation.request.submitted_at_height, 5001);
  assert.deepEqual(Object.keys(transaction.operation.request.signed_order.signed_order), ["order", "owner_pubkey_hex", "owner_signature_hex"]);
  assert.deepEqual(transaction.operation.request.cancel_attestations.map((entry) => entry.validator_id), ["validator-1", "validator-2", "validator-3", "validator-4", "validator-5"]);
  assert.equal(first.filings[0].committee, report.committee);
  // This chain names no activation height for the compact filing, so the text form is asked for.
  assert.equal(first.filings[0].compact, false);
  assert.deepEqual(first.chain.committeeAsked, [{ epoch: 1 }, {}]);
  // The payout worker then sees the cancellation and frees the reward.
  assert.equal((await first.stuck.driver.reconcilePayout({ payoutId: first.stuck.id })).state, "cancelled");
  // Asked again, there is nothing to cancel.
  assert.deepEqual([(await first.cancel({ submit: true })).action, first.chain.submitted.length], ["none", 1]);

  // Validators that refuse (an order to a key the chain does not know is refused by all): no decision is filed.
  const refused = await arrange("cancel-refused");
  refused.chain.attest = () => { throw new Error("owned_cancel_attest_v3_failed: FastPay v3 transfer admission failed: NotOwner"); };
  const refusal = await refused.cancel({ submit: true });
  assert.equal(refusal.action, "refused");
  assert.equal(refusal.reason, "fastpay_cancel_quorum_not_met:0:5");
  assert.equal(refusal.refusals.length, 6);
  assert.match(refusal.refusals[0].error, /NotOwner/);
  assert.equal(refused.chain.submitted.length, 0);

  // Attestations that do not verify are not counted: another lock, another validator's key, a wrong name.
  const forged = await arrange("cancel-forged");
  const honest = forged.chain.attest;
  forged.chain.attest = (params) => {
    const good = honest(params);
    if (params.validator_id === "validator-1") return { ...good, lock_id: "ab".repeat(48) };
    if (params.validator_id === "validator-2") return { ...good, signature_hex: honest({ ...params, validator_id: "validator-3" }).signature_hex };
    if (params.validator_id === "validator-3") return { ...good, validator_id: "validator-4" };
    return good;
  };
  const short = await forged.cancel({ submit: true });
  assert.equal(short.action, "refused");
  assert.equal(short.reason, "fastpay_cancel_quorum_not_met:3:5");
  assert.equal(forged.chain.submitted.length, 0);

  // A decision that misses its block is built again for the next one; the attestations are asked for once.
  const late = await arrange("cancel-late");
  let submits = 0;
  late.chain.onSubmit = () => {
    submits += 1;
    late.chain.height += 1;
    if (submits === 1) throw new Error("rpc_error: NotYetValid");
    late.chain.objects = [{ objectId: late.stuck.objectId, version: 41, valueAtoms: OBJECT_VALUE }];
    return { tx_id: "ef".repeat(48) };
  };
  const retried = await late.cancel({ submit: true });
  assert.deepEqual([retried.action, retried.attempts], ["cancelled", 2]);
  assert.deepEqual(late.filings.map((filing) => filing.transaction.operation.request.submitted_at_height), [5001, 5002]);
  assert.equal(late.chain.calls.filter((method) => method === "owned_cancel_attest_v3").length, 5);

  // From the chain's activation height the compact filing is asked for. With no committee admitting new orders the
  // order's own committee attests, and a named attesting epoch is passed on. A refused receipt is reported.
  const compact = await arrange("cancel-compact");
  Object.assign(compact.chain, { compactFrom: 1, noActiveCommittee: true });
  const attestParams = [];
  const attestCompact = compact.chain.attest;
  compact.chain.attest = (params) => { attestParams.push(params); return attestCompact(params); };
  compact.chain.onSubmit = () => ({ tx_id: "aa".repeat(48), finality: { receipt: { accepted: false, code: "rejected", message: "NotYetValid" } } });
  const refusedReceipt = await compact.cancel({ submit: true, attestingEpoch: 1, maxSubmitAttempts: 1 });
  assert.deepEqual([refusedReceipt.action, refusedReceipt.reason], ["not_cancelled", "receipt_refused:rejected:NotYetValid"]);
  assert.equal(compact.filings[0].compact, true);
  assert.deepEqual(compact.chain.committeeAsked, [{ epoch: 1 }, { epoch: 1 }]);
  assert.ok(attestParams.length === 5 && attestParams.every((params) => params.attesting_epoch === 1));
  const fallback = await arrange("cancel-own-committee");
  fallback.chain.noActiveCommittee = true;
  fallback.chain.onSubmit = () => { fallback.chain.objects = [{ objectId: fallback.stuck.objectId, version: 41, valueAtoms: OBJECT_VALUE }]; return {}; };
  assert.equal((await fallback.cancel({ submit: true })).action, "cancelled");
  // An order that names another committee than the chain recorded for its epoch is not sent to any validator.
  const foreign = await arrange("cancel-foreign");
  foreign.chain.committeeReport = { ...report, committee: { ...report.committee, registry_root: "9".repeat(96) } };
  assert.deepEqual([(await foreign.cancel({ submit: true })).reason, foreign.chain.calls.includes("owned_cancel_attest_v3")], ["fastpay_cancel_order_committee_mismatch", false]);

  // Validators that sign two different forms do not make one quorum: three of one and three of the other is none,
  // and the form that reaches five is the one filed, alone.
  const mixed = await arrange("cancel-mixed");
  const signForm = (params, lockForm) => signedAttestation(
    committee.members.find((member) => member.validatorId === params.validator_id), mixed.signedOrder.order,
    lockForm ? { signedLock: mixed.signedOrder.order.recovery.lock_id } : {},
  );
  mixed.chain.attest = (params) => signForm(params, ["validator-1", "validator-3", "validator-5"].includes(params.validator_id));
  const split = await mixed.cancel({ submit: true });
  assert.deepEqual([split.action, split.reason, mixed.chain.submitted.length], ["refused", "fastpay_cancel_quorum_not_met:3:5", 0]);
  mixed.chain.attest = (params) => signForm(params, params.validator_id !== "validator-1");
  mixed.chain.onSubmit = () => { mixed.chain.objects = [{ objectId: mixed.stuck.objectId, version: 41, valueAtoms: OBJECT_VALUE }]; return {}; };
  assert.equal((await mixed.cancel({ submit: true })).action, "cancelled");
  assert.deepEqual(mixed.filings[0].transaction.operation.request.cancel_attestations.map((entry) => entry.validator_id), ["validator-2", "validator-3", "validator-4", "validator-5", "validator-6"]);

  // Never before the decision height, never for an order that is paid, and never with a signature that is not the owner's.
  const early = await arrange("cancel-early");
  for (const height of [1140, 1141]) {
    early.chain.height = height;
    assert.deepEqual([(await early.cancel({ submit: true })).reason, early.chain.submitted.length], ["order_is_open", 0]);
  }
  early.chain.height = 5000;
  early.chain.payments.add(early.stuck.stored.orderHash);
  assert.equal((await early.cancel({ submit: true })).reason, "order_is_anchored");
  early.chain.payments.clear();
  const tampered = await cancelStoredOrderOnChain({ rpc: early.chain.rpc, listPayoutObjects: early.chain.listPayoutObjects, submit: true, buildFiling: async () => "{}",
    signedOrder: { ...early.signedOrder, owner_signature_hex: early.signedOrder.owner_signature_hex.replace(/^../, "00") } });
  assert.deepEqual([tampered.action, tampered.reason], ["refused", "fastpay_cancel_owner_signature_invalid"]);
  assert.throws(() => assertCancellableOrder(wireSignedOrder(early.signedOrder), { height: 1140 }), /fastpay_cancel_before_decision_height:1141:1142/);

  // The attestation bytes: a validator signs the reservation of the lock; a chain before that rule signed the lock.
  const { order } = early.signedOrder;
  const [member, otherMember] = committee.members;
  assert.equal(verifyFastPayCancelAttestation(signedAttestation(member, order), member.publicKeyHex, order), "reservation");
  assert.equal(verifyFastPayCancelAttestation(signedAttestation(member, order, { signedLock: order.recovery.lock_id }), member.publicKeyHex, order), "lock");
  assert.equal(verifyFastPayCancelAttestation(signedAttestation(member, order, { signedLock: "ab".repeat(48) }), member.publicKeyHex, order), "");
  assert.equal(verifyFastPayCancelAttestation(signedAttestation(member, order), otherMember.publicKeyHex, order), "");
  assert.equal(verifyFastPayCancelAttestation(signedAttestation(member, order, { overrides: { inputs: [{ id: order.inputs[0].id, version: 41 }] } }), member.publicKeyHex, order), "");
  assert.equal(verifyFastPayCancelAttestation(signedAttestation(member, order, { overrides: { domain: { ...order.domain, schema: "postfiat-owned-certificate-domain-v2" } } }), member.publicKeyHex, order), "");
  // Field order inside an input does not matter; the fields do.
  const reordered = signedAttestation(member, order);
  reordered.inputs = reordered.inputs.map((input) => ({ version: input.version, id: input.id }));
  assert.equal(verifyFastPayCancelAttestation(reordered, member.publicKeyHex, order), "reservation");
  assert.match(fastpayCancelReservationId(order.recovery.lock_id), /^[0-9a-f]{96}$/);
  assert.throws(() => buildCancelDecisionTransaction({ signedOrder: early.signedOrder, attestations: [], submittedAtHeight: 5001 }), /fastpay_cancel_attestations_required/);
  await assert.rejects(collectCancelAttestations({ rpc: early.chain.rpc, signedOrder: early.signedOrder, committeeReport: {} }), /fastpay_cancel_committee_unavailable/);
  assert.equal(fastpayTransferOrderDigestV3(order), early.stuck.stored.orderHash);
});

const DATABASE_URL = String(process.env.DATABASE_URL || "").trim();

test("the operator route gives the signed orders of unsettled payouts to the operator bearer, and nothing else to anyone", async () => {
  const { stored } = await stuckPayout("route");
  const relay = "r".repeat(40);
  const env = { L1_RELAY_TOKEN: relay };
  const token = fastPayOperatorToken(env);
  // One-way from the relay token, never the relay token; a dedicated token replaces it; a short secret gives none.
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.notEqual(token, relay);
  assert.equal(fastPayOperatorToken({ L1_RELAY_TOKEN: relay, TASKNODE_FASTPAY_OPERATOR_TOKEN: "o".repeat(32) }), "o".repeat(32));
  assert.equal(fastPayOperatorToken({ L1_RELAY_TOKEN: relay, TASKNODE_FASTPAY_OPERATOR_TOKEN: "short" }), "");
  assert.equal(fastPayOperatorToken({ L1_RELAY_TOKEN: "short" }), "");
  assert.equal(fastPayOperatorToken({}), "");

  const policy = routePolicyForPath(FASTPAY_STUCK_ORDERS_PATH);
  assert.equal(policy.auth, "admin_bearer");
  assert.deepEqual(policy.methods, ["GET"]);

  const asked = [];
  const taskState = { status: "verification_response_submitted", updatedAt: "t", guardStatus: "retry_wait", guardHoldsThisOrder: true, guardRetryAfter: "", guardLastReconciliationAt: "", guardLastError: "x".repeat(900), rewardPublished: false, workerRetryAfter: "", publicationStatus: "retry_wait", publicationError: "", publicationUpdatedAt: "", publicationRetryAfter: "" };
  const describedIds = [];
  const store = {
    listUnsettledOrders: async () => { asked.push(1); return [stored, { payoutId: "no-order", status: "submitting" }]; },
    describePayoutTasks: async (ids) => {
      describedIds.push(ids);
      return ids.filter((id) => id !== "unknown").map((id) => ({ payoutId: id, status: id === "released" ? "cancelled" : stored.status, orderHash: stored.orderHash, objectVersion: 40, lastError: "", updatedAt: "u", cancelledOrders: 0, task: id === "released" ? null : taskState, signedOrder: stored.signedOrder }));
    },
  };
  const closesAt = stored.signedOrder.order.recovery.recovery_closes_at_height;
  const chainAsked = [];
  const call = async ({ authorization, method = "GET", pathname = FASTPAY_STUCK_ORDERS_PATH, useEnv = env, height = closesAt, search = "" } = {}) => {
    const answer = { handled: false, status: 0, body: null };
    answer.handled = await handleFastPayStuckOrdersRoute({
      json: (_res, status, body) => { answer.status = status; answer.body = body; },
      req: { method, headers: authorization ? { authorization } : {} }, res: {}, url: { pathname, searchParams: new URLSearchParams(search) }, env: useEnv, store,
      rpc: async (rpcMethod) => { chainAsked.push(rpcMethod); if (height instanceof Error) throw height; return { block_height: height }; },
    });
    return answer;
  };
  assert.equal((await call({ pathname: "/api/operator/fastpay/other" })).handled, false);
  assert.equal((await call({ method: "POST", authorization: `Bearer ${token}` })).handled, false);
  assert.equal((await call({ authorization: `Bearer ${token}`, useEnv: {} })).status, 401);
  for (const authorization of [undefined, "Bearer nope", `Bearer ${relay}`, `Basic ${token}`, `Bearer ${token}x`]) {
    assert.equal((await call({ authorization })).status, 401);
  }
  assert.equal(asked.length, 0);
  assert.equal(chainAsked.length, 0);

  // Without the chain's height nothing is given; an order not yet past its close stays on the server.
  for (const height of [new Error("down"), 0, null, "x"]) {
    const answer = await call({ authorization: `Bearer ${token}`, height });
    assert.equal(answer.status, 503);
    assert.equal(answer.body.orders, undefined);
  }
  assert.equal(asked.length, 0);
  for (const height of [1, stored.signedOrder.order.recovery.expires_at_height, closesAt - 1]) {
    const answer = await call({ authorization: `Bearer ${token}`, height });
    assert.equal(answer.status, 200);
    assert.deepEqual([answer.body.orders.length, answer.body.withheld], [0, 2]);
  }
  assert.deepEqual(chainAsked.filter((method) => method !== "status"), []);

  const ok = await call({ authorization: `Bearer ${token}` });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.orders.length, 1);
  assert.equal(ok.body.withheld, 1);
  const [entry] = ok.body.orders;
  assert.deepEqual(Object.keys(entry).sort(), ["order_hash", "payout_id", "recipient_account", "signed_order", "status", "task", "updated_at"]);
  // Where the payout's task stands comes with it: states and times, cut to length.
  assert.equal(entry.task.guard_status, "retry_wait");
  assert.equal(entry.task.guard_holds_this_order, true);
  assert.equal(entry.task.guard_last_error.length, 200);
  assert.deepEqual(ok.body.payouts, []);
  // A payout asked for by id is described whatever its state, and never with an order.
  const named = await call({ authorization: `Bearer ${token}`, search: "payout=released,unknown" });
  assert.deepEqual(describedIds.at(-1), [stored.payoutId, "released", "unknown"]);
  assert.deepEqual(named.body.payouts.map((row) => [row.payout_id, row.found, row.status, row.task]), [["released", true, "cancelled", null], ["unknown", false, undefined, undefined]]);
  assert.ok(!JSON.stringify(named.body.payouts).includes("owner_signature_hex"));
  assert.equal((await call({ authorization: "Bearer nope", search: "payout=released" })).body.payouts, undefined);
  assert.deepEqual(Object.keys(entry.signed_order).sort(), ["order", "owner_pubkey_hex", "owner_signature_hex"]);
  assert.equal(entry.order_hash, fastpayTransferOrderDigestV3(entry.signed_order.order));
  assert.equal(entry.recipient_account, recipient.account);
  // The encrypted reward envelope and its commitment stay behind.
  const sent = JSON.stringify(ok.body);
  assert.ok(stored.rawEnvelopeHex.length > 100 && !sent.includes(stored.rawEnvelopeHex));
  assert.ok(!sent.includes(stored.cekCommitmentHex));
  // What it gives is what the cancel takes: the dry run reads it as a stored order.
  assert.equal(storedOrderView(entry.signed_order).orderHash, stored.orderHash);

  // Whether the chain shows the account paid with the key the order pays.
  const epochs = (key) => ({ address: recipient.account, public_key_hex: key, root_authority: { epoch: 1, everyday_scheme: "ML-DSA-87", epochs: [{ epoch: 1, public_key_hex: key, everyday_scheme: "ML-DSA-87", superseded_at_height: null }] } });
  const keyCheck = (account, recipientAccount = entry.recipient_account) => recipientKeyOnChain({ rpc: async () => account, signedOrder: entry.signed_order, recipientAccount });
  assert.equal(await keyCheck(epochs(recipient.publicKeyHex)), true);
  assert.equal(await keyCheck({ account: epochs(recipient.publicKeyHex) }), true);
  assert.equal(await keyCheck(epochs(payout.publicKeyHex)), false);
  assert.equal(await keyCheck({ address: recipient.account, public_key_hex: null }), false);
  assert.equal(await keyCheck({ ...epochs(recipient.publicKeyHex), address: payout.account }), null);
  assert.equal(await keyCheck(null), null);
  assert.equal(await keyCheck(epochs(recipient.publicKeyHex), ""), null);
  assert.equal(await recipientKeyOnChain({ rpc: async () => { throw new Error("down"); }, signedOrder: entry.signed_order, recipientAccount: entry.recipient_account }), null);
});

test("Postgres store: a cancelled payout takes its new order in the same row, and the table allows the status", { skip: !DATABASE_URL }, async () => {
  const schemaName = `fastpay_stuck_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const admin = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
  const scoped = new pg.Pool({ connectionString: DATABASE_URL, max: 4, options: `-c search_path=${schemaName}` });
  try {
    await admin.query(`CREATE SCHEMA ${schemaName}`);
    await scoped.query(await readFile(new URL("../db/migrations/169_fastpay_payouts.sql", import.meta.url), "utf8"));
    const store = new PostgresFastPayPayoutStore({ pool: scoped, leaseTtlMs: 15_000, staleSubmitMs: 0 });
    // Before the migration the table refuses the status the store writes.
    await assert.rejects(scoped.query("INSERT INTO l1_fastpay_payouts (payout_id, status, object_id, object_version, order_hash, record_json) VALUES ('probe', 'cancelled', 'x', 1, 'h', '{}')"), /l1_fastpay_payouts_status_check/);
    await scoped.query(await readFile(new URL("../db/migrations/186_fastpay_payout_cancelled.sql", import.meta.url), "utf8"));

    const stuck = await stuckPayout("pg", { store });
    const { chain } = stuck.state;
    chain.height = 5000;
    chain.objects = [{ objectId: stuck.objectId, version: 41, valueAtoms: OBJECT_VALUE }];
    assert.equal((await stuck.driver.reconcilePayout({ payoutId: stuck.id })).state, "cancelled");
    const objects = await store.listPoolObjects();
    assert.deepEqual(objects.map((object) => [object.version, object.status]), [[40, "retired"], [41, "available"]]);

    stuck.state.fail = false;
    const paid = await stuck.pay();
    assert.equal(paid.ok, true);
    assert.equal(stuck.state.sent.length, 2);
    assert.deepEqual(stuck.state.sent[1].order.inputs, [{ id: stuck.objectId, version: 41 }]);
    const final = await store.getPayout(stuck.id);
    assert.equal(final.status, "confirmed");
    assert.notEqual(final.orderHash, stuck.stored.orderHash);
    assert.equal(final.cancelledOrders[0].orderHash, stuck.stored.orderHash);
    assert.equal((await scoped.query("SELECT count(*)::int AS n FROM l1_fastpay_payouts")).rows[0].n, 1);
    assert.equal((await scoped.query("SELECT cid FROM l1_fastpay_pin_outbox WHERE payout_id = $1", [stuck.id])).rows[0].cid, final.cid);
    assert.equal((await stuck.pay()).idempotentReplay, true);
    assert.equal(stuck.state.sent.length, 2);
  } finally {
    await admin.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => null);
    await scoped.end();
    await admin.end();
  }
});
