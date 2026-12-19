// Database smoke: a FastPay reward whose stored order the chain cancelled is released and requeued once, with the
// real payout store, the real guard writes and the real requeue. The chain is a stand-in; nothing is submitted.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { databaseEnabled, query, closePool } from "../server/db/pool.js";
import { migrateDatabase } from "../server/db/migrate.js";
import { createFastPayPayoutDriver } from "../server/l1/fastpay-payout.js";
import { PostgresFastPayPayoutStore } from "../server/l1/fastpay-payout-postgres.js";
import { readStoredOrderFate } from "../server/l1/fastpay-stuck-orders.js";
import { sweepUnsettledFastPayPayouts } from "../server/l1/fastpay-payout-sweep.js";
import { generateMlDsa87Keypair, generateXWingKeypair } from "../server/l1/message-protocol.js";
import { reconcileRewardPayments } from "../server/task-reward-reconciliation.js";

assert.ok(databaseEnabled(), "Run against an isolated fixture database");
assert.ok(new URL(process.env.DATABASE_URL).pathname.endsWith("_test"), "Use a disposable *_test database");

const seed = (label) => createHash("sha256").update(`cancelled-requeue:${label}`).digest();
const address = (label) => `pf${seed(`addr:${label}`).toString("hex")}`;
const payout = generateMlDsa87Keypair(seed("payout"), { account: address("payout") });
const recipient = generateMlDsa87Keypair(seed("recipient"), { account: address("recipient") });
const kem = generateXWingKeypair(seed("kem"));
const VALUE = 10_000_000_000n;
const store = new PostgresFastPayPayoutStore({ leaseTtlMs: 15_000, staleSubmitMs: 0 });
const taskIds = [];

function fixture(label) {
  const taskId = `fp_requeue_${label}_${randomUUID()}`;
  taskIds.push(taskId);
  const objectId = seed(`object:${taskId}`).toString("hex");
  const chain = { height: 5000, payments: new Set(), objects: [{ objectId, version: 40, valueAtoms: VALUE }] };
  const rpc = async (method, params = {}) => {
    if (method === "status") return { block_height: chain.height };
    if (method === "tx" && chain.payments.has(params.tx_id)) return { confirmed: true, tx_id: params.tx_id };
    throw new Error("rpc_tx_not_found");
  };
  const state = { fail: true, sent: [] };
  const driver = createFastPayPayoutDriver({
    store,
    payoutSigner: { ...payout, keyEpoch: 1 },
    env: { TASKNODE_L1_ENABLED: "true", TASKNODE_FASTPAY_PAYOUTS_ENABLED: "true" },
    fastpayDomain: { schema: "postfiat-owned-certificate-domain-v3", chain_id: "postfiat-testnet-1", genesis_hash: "11".repeat(48), protocol_version: 1, registry_id: "22".repeat(48) },
    fastpayRecoveryWindow: async () => ({ committee_epoch: 1, committee_size: 6, quorum: 5, valid_from_height: 1122, expires_at_height: 1132, recovery_closes_at_height: 1142 }),
    submitFastPayOrder: async (order) => {
      state.sent.push(order);
      if (state.fail) throw new Error("fastpay_quorum_not_met:0:5");
      return { certificateDigest: "a".repeat(96), blockHeight: chain.height };
    },
    queryFastPayOrder: async (orderHash) => (chain.payments.has(orderHash) ? { confirmed: true, orderHash, certificateDigest: "a".repeat(96) } : { confirmed: false, reason: "not_found" }),
    verifyFastPayCertificate: async () => true,
    readOrderFate: (persisted) => readStoredOrderFate({ persisted, rpc, listPayoutObjects: async () => chain.objects }),
  });
  const pay = () => driver.executePayout({ payoutId: taskId, taskId, recipientAccount: recipient.account, recipientPubkeyHex: recipient.publicKeyHex, recipientXWingPublicKey: kem.publicKey, amountAtoms: 3_000_000n });
  return { taskId, objectId, chain, state, driver, pay };
}

const guardOf = async (taskId) => (await query("SELECT metadata_json->'reward_payment_guard' guard, metadata_json->'reward_payment_history' history FROM task_projections WHERE task_id=$1", [taskId])).rows[0];
const publicationOf = async (taskId) => (await query("SELECT status FROM task_review_publications WHERE task_id=$1 AND worker_name='reward_scoring'", [taskId])).rows[0].status;
const age = (taskId) => query(`UPDATE task_projections SET updated_at=now()-interval '1 day', metadata_json=metadata_json #- '{reward_payment_guard,last_reconciliation_at}' WHERE task_id=$1`, [taskId]);

// A stuck reward: the order is stored, the send failed, the guard and the publication wait on it.
async function stuck(label) {
  const f = fixture(label);
  // Each case pays from its own object: whatever earlier cases left free in this fixture database is set aside.
  await query("UPDATE l1_fastpay_payout_objects SET status='retired' WHERE status='available'");
  await store.seedObjects([{ objectId: f.objectId, version: 40, valueAtoms: VALUE, nonce: 0 }]);
  await assert.rejects(f.pay(), /fastpay_quorum_not_met/);
  f.stored = await store.getPayout(f.taskId);
  const guard = { status: "submit_unknown", lane: "fastpay", order_hash: f.stored.orderHash, fastpay_lock_id: f.stored.lockId, cid: f.stored.cid, reward_pft: "3.00", event_id: "decision" };
  await query("INSERT INTO task_projections(task_id,account_id,subject_wallet,status,metadata_json,updated_at) VALUES($1,$1,$2,'verification_response_submitted',$3::jsonb,now()-interval '1 day')", [f.taskId, recipient.account, JSON.stringify({ reward_payment_guard: guard })]);
  await query("INSERT INTO task_review_publications(task_id,worker_name,status) VALUES($1,'reward_scoring','reserved')", [f.taskId]);
  f.reconcile = (deps = {}) => reconcileRewardPayments({ taskId: f.taskId, apply: true, env: {} }, { fastpayDriver: f.driver, ...deps });
  f.cancelOnChain = () => { f.chain.objects = [{ objectId: f.objectId, version: 41, valueAtoms: VALUE }]; };
  return f;
}

try {
  await migrateDatabase();

  // 1. Not cancelled: held. Cancelled: guard failed and requeued in one pass, payout cancelled, object at v41.
  const a = await stuck("a");
  assert.deepEqual((await a.reconcile()).outcomes.map((o) => o.state), ["held"]);
  assert.equal((await guardOf(a.taskId)).guard.status, "submit_unknown");
  await age(a.taskId);
  a.cancelOnChain();
  const done = await a.reconcile();
  assert.equal(done.outcomes[0].state, "cancelled_requeued");
  const after = await guardOf(a.taskId);
  assert.equal(after.guard.status, "retry_wait");
  assert.equal(after.history.length, 1);
  assert.equal(after.history[0].status, "failed_validated");
  assert.equal(after.history[0].reconciliation.cancelled, true);
  assert.equal(after.history[0].reconciliation.txHash, a.stored.orderHash);
  assert.equal(await publicationOf(a.taskId), "retry_wait");
  assert.equal((await store.getPayout(a.taskId)).status, "cancelled");
  // Nothing is pending any more: a second pass finds no row and requeues nothing.
  await age(a.taskId);
  assert.deepEqual((await a.reconcile()).outcomes, []);
  assert.equal((await guardOf(a.taskId)).history.length, 1);

  // 2. The reward goes out once as a new order from version 41. Writes left over from the cancelled order do nothing.
  a.state.fail = false;
  assert.equal((await a.pay()).ok, true);
  const live = await store.getPayout(a.taskId);
  assert.equal(live.status, "confirmed");
  assert.notEqual(live.orderHash, a.stored.orderHash);
  assert.deepEqual(a.state.sent.at(-1).order.inputs, [{ id: a.objectId, version: 41 }]);
  assert.equal(live.cancelledOrders[0].orderHash, a.stored.orderHash);
  const stale = { payoutId: a.taskId, record: a.stored, objectId: a.objectId, objectVersion: 40 };
  assert.equal((await store.cancelPayout({ ...stale, recoveredObject: { objectId: a.objectId, version: 41, valueAtoms: VALUE.toString() }, cancellationKind: "late" })).status, "confirmed");
  assert.equal((await store.savePayout(a.taskId, { ...a.stored, status: "submit_unknown", lastError: "late" })).status, "confirmed");
  assert.equal((await store.confirmPayout({ ...stale, record: { ...a.stored, lane: "fastpay", receipt: {} } })).orderHash, live.orderHash);
  await assert.rejects(store.beginConsensusFallback({ ...stale, recoveredObject: null, cancellationKind: "late", fallbackAttemptId: "late" }), /fastpay_fallback_payout_superseded/);
  const settled = await store.getPayout(a.taskId);
  assert.deepEqual([settled.status, settled.orderHash, settled.lane], ["confirmed", live.orderHash, "fastpay"]);
  assert.equal((await a.pay()).idempotentReplay, true);

  // 3. A new order that is stored but not yet paid is not cancelled by the old order's cancellation either, and a
  //    late pin of the old envelope does not mark the new one pinned.
  const b = await stuck("b");
  b.cancelOnChain();
  await age(b.taskId);
  assert.equal((await b.reconcile()).outcomes[0].state, "cancelled_requeued");
  await assert.rejects(b.pay(), /fastpay_quorum_not_met/);
  const second = await store.getPayout(b.taskId);
  assert.equal(second.status, "submit_unknown");
  assert.notEqual(second.orderHash, b.stored.orderHash);
  assert.equal((await store.cancelPayout({ payoutId: b.taskId, record: b.stored, objectId: b.objectId, objectVersion: 40, cancellationKind: "late" })).status, "submit_unknown");
  assert.equal((await b.driver.reconcilePayout({ payoutId: b.taskId, orderHash: b.stored.orderHash })).state, "identifier_mismatch");
  await store.markPinOutboxPinned({ payoutId: b.taskId, cid: b.stored.cid });
  const pin = (await query("SELECT cid,status,attempts FROM l1_fastpay_pin_outbox WHERE payout_id=$1", [b.taskId])).rows[0];
  assert.equal(pin.cid, second.cid);
  assert.notEqual(pin.status, "pinned");

  // 4. A pass that stops between marking the guard failed and requeueing it is finished by the next pass.
  const c = await stuck("c");
  c.cancelOnChain();
  await assert.rejects(c.reconcile({ requeueCancelledReward: async () => { throw new Error("database connection lost"); } }).then((result) => {
    if (result.outcomes[0].state === "held") throw new Error("held");
    return result;
  }), /held/);
  assert.equal((await guardOf(c.taskId)).guard.status, "failed_validated");
  assert.equal(await publicationOf(c.taskId), "error");
  await age(c.taskId);
  assert.equal((await c.reconcile()).outcomes[0].state, "cancelled_requeued");
  assert.equal((await guardOf(c.taskId)).guard.status, "retry_wait");
  assert.equal((await guardOf(c.taskId)).history.length, 1);

  // 5. A send recorded as in progress whose order the chain has cancelled is released too; one that is not stays.
  const d = await stuck("d");
  await store.claimSubmission(d.taskId, "worker-that-died");
  assert.equal((await d.driver.reconcilePayout({ payoutId: d.taskId })).state, "submitting");
  d.cancelOnChain();
  // While the claim is recent the worker may still be at it, so even a cancelled order waits.
  assert.equal((await d.driver.reconcilePayout({ payoutId: d.taskId })).state, "submitting");
  // The operator list leaves out an order that may still be in flight, and has it once it has sat for ten minutes.
  assert.ok(!(await store.listUnsettledOrders()).some((row) => row.payoutId === d.taskId));
  await query("UPDATE l1_fastpay_payouts SET updated_at=now()-interval '11 minutes' WHERE payout_id=$1", [d.taskId]);
  const listed = (await store.listUnsettledOrders()).filter((row) => row.payoutId === d.taskId);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].signedOrder.order.inputs[0].id, d.objectId);
  assert.equal((await d.driver.reconcilePayout({ payoutId: d.taskId })).state, "cancelled");

  // 6. The chain lists a cancelled object's new version before the payout is reconciled: filling the pool skips it
  //    and still takes in the objects that are new.
  const e = await stuck("e");
  e.cancelOnChain();
  const fresh = seed(`fresh:${e.taskId}`).toString("hex");
  assert.deepEqual(await store.seedObjects([{ objectId: e.objectId, version: 41, valueAtoms: VALUE, nonce: 0 }, { objectId: fresh, version: 1, valueAtoms: VALUE, nonce: 0 }]), { inserted: 1 });
  assert.equal((await e.driver.reconcilePayout({ payoutId: e.taskId })).state, "cancelled");
  const versions = (await query("SELECT version,status FROM l1_fastpay_payout_objects WHERE object_id=$1 ORDER BY version", [e.objectId])).rows;
  assert.deepEqual(versions.map((row) => [Number(row.version), row.status]), [[40, "retired"], [41, "available"]]);

  // 7. A payout whose consensus fallback has started is closed to the order's leftover writes and to a second start.
  const h = await stuck("h");
  h.cancelOnChain();
  const fallbackArgs = { payoutId: h.taskId, record: h.stored, objectId: h.objectId, objectVersion: 40, recoveredObject: { objectId: h.objectId, version: 41, valueAtoms: VALUE.toString() }, cancellationKind: "cancelled_fence", fallbackAttemptId: "attempt-1" };
  assert.equal((await store.beginConsensusFallback(fallbackArgs)).status, "fallback_unknown");
  await assert.rejects(store.beginConsensusFallback({ ...fallbackArgs, fallbackAttemptId: "attempt-2" }), /fastpay_fallback_payout_superseded/);
  assert.equal((await store.savePayout(h.taskId, { ...h.stored, status: "submit_unknown" })).status, "fallback_unknown");
  assert.equal((await h.driver.reconcilePayout({ payoutId: h.taskId })).state, "fallback_unknown");
  assert.deepEqual((await h.reconcile({ requeueCancelledReward: async () => { throw new Error("must not requeue"); } })).outcomes.map((o) => o.state), ["held"]);

  // 8. A paid reward is confirmed, never requeued.
  const g = await stuck("g");
  g.chain.payments.add(g.stored.orderHash);
  g.chain.objects = [];
  assert.equal((await g.reconcile({ requeueCancelledReward: async () => { throw new Error("must not requeue a paid reward"); } })).outcomes[0].state, "paid_reconciled");
  assert.equal((await guardOf(g.taskId)).guard.status, "submitted");
  assert.equal((await store.getPayout(g.taskId)).status, "confirmed");

  // 9. A payout whose task reconciliation does not select (its guard waits for a retry): reconciliation never
  //    reaches it, the sweep releases it from the chain's answer, and the worker's next send issues it once.
  const k = await stuck("k");
  await query(`UPDATE task_projections SET metadata_json=jsonb_set(metadata_json,'{reward_payment_guard,status}','"retry_wait"') WHERE task_id=$1`, [k.taskId]);
  await query("UPDATE task_review_publications SET status='retry_wait' WHERE task_id=$1", [k.taskId]);
  k.cancelOnChain();
  assert.deepEqual((await k.reconcile()).outcomes, []);
  assert.equal((await store.getPayout(k.taskId)).status, "submit_unknown");
  const [waitingRow] = await store.describePayoutTasks([k.taskId, "no_such_payout"]);
  assert.deepEqual([waitingRow.status, waitingRow.objectVersion, waitingRow.cancelledOrders, waitingRow.task.status, waitingRow.task.guardStatus, waitingRow.task.guardHoldsThisOrder, waitingRow.task.publicationStatus],
    ["submit_unknown", 40, 0, "verification_response_submitted", "retry_wait", true, "retry_wait"]);
  assert.ok(!JSON.stringify(waitingRow).includes(k.stored.signedOrder.owner_signature_hex));
  // The sweep leaves a row written in the last fifteen minutes to its worker, then takes it.
  const sweep = (memory) => sweepUnsettledFastPayPayouts({ fastpayDriver: { ...k.driver, listPayoutObjects: async () => k.chain.objects }, memory, limit: 5 });
  assert.ok(!(await sweep({ lastRunAt: 0, cursor: "" })).outcomes.some((o) => o.payoutId === k.taskId));
  await query("UPDATE l1_fastpay_payouts SET updated_at=now()-interval '16 minutes' WHERE payout_id=$1", [k.taskId]);
  assert.ok((await store.listUnsettledOrders({ minAgeMs: 900_000, idsOnly: true })).some((row) => row.payoutId === k.taskId && row.signedOrder === null && row.objectId === k.objectId && row.objectVersion === 40));
  // Other fixtures' rows are unsettled too; their objects are not in this listing, so they are set aside first.
  await query("UPDATE l1_fastpay_payouts SET updated_at=now() WHERE payout_id<>$1 AND status IN ('order_persisted','submitting','submit_unknown')", [k.taskId]);
  assert.deepEqual((await sweep({ lastRunAt: 0, cursor: "" })).outcomes.filter((o) => o.payoutId === k.taskId), [{ payoutId: k.taskId, state: "cancelled" }]);
  assert.equal((await store.getPayout(k.taskId)).status, "cancelled");
  assert.equal((await query("SELECT status FROM l1_fastpay_payout_objects WHERE object_id=$1 AND version=41", [k.objectId])).rows[0].status, "available");
  assert.equal((await guardOf(k.taskId)).guard.status, "retry_wait");
  assert.equal(k.state.sent.length, 1);
  k.state.fail = false;
  assert.equal((await k.pay()).ok, true);
  assert.equal((await k.pay()).idempotentReplay, true);
  assert.equal(k.state.sent.length, 2);
  assert.deepEqual(k.state.sent[1].order.inputs, [{ id: k.objectId, version: 41 }]);
  const [reissuedRow] = await store.describePayoutTasks([k.taskId]);
  assert.deepEqual([reissuedRow.status, reissuedRow.objectVersion, reissuedRow.cancelledOrders], ["confirmed", 41, 1]);

  // 10. Without the sweep: the worker's next send finds the stored order cancelled and issues the reward once.
  const m = await stuck("m");
  m.cancelOnChain();
  m.state.fail = false;
  assert.equal((await m.pay()).ok, true);
  assert.equal(m.state.sent.length, 2);
  assert.notEqual(m.state.sent[1].orderHash, m.stored.orderHash);
  assert.equal((await store.getPayout(m.taskId)).cancelledOrders.length, 1);

  console.log("FastPay cancelled-reward requeue passed: held until cancelled, requeued once, re-issued once, stale writes ignored. No payment was submitted.");
} finally {
  for (const taskId of taskIds) {
    await query("DELETE FROM task_review_publications WHERE task_id=$1", [taskId]).catch(() => null);
    await query("DELETE FROM task_projections WHERE task_id=$1", [taskId]).catch(() => null);
    await query("DELETE FROM l1_fastpay_payouts WHERE payout_id=$1", [taskId]).catch(() => null);
  }
  await closePool();
}
