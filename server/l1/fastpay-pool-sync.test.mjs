import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  CONTENT_KIND,
  POINTER_FLAG,
  POINTER_TARGET,
  SCHEMA_ID,
  TASK_REWARD_BADGE_LABEL,
  VISIBILITY,
  buildFastPayPointerMemo,
  computeMessageAadContext,
  computeRawCidV1,
  decodeAnyPointerMemo,
  decodeEnvelopeRaw,
  decodeXWingEncryptionHeader,
  decodeLegacyPointerV4,
  decodePointerV5,
  decodeRewardNotice,
  decryptPrivateEnvelope,
  deriveMessageKemSeed,
  encodePointerV5,
  envelopeSigningPreimage,
  generateMlDsa65Keypair,
  generateXWingKeypair,
  encryptPrivateEnvelope,
} from "./message-protocol.js";
import { computeMigratedSerial } from "./nft-protocol.js";
import {
  InMemoryFastPayPayoutStore,
  buildFastPayRewardEnvelopeAndMemo,
  classifyRewardBadge,
  computeFastPayOrderHash,
  createFastPayPayoutDriver,
  fastpayMinimumFeeAtoms,
  isFastPayPayoutsEnabled,
  readUnifiedRewardHistory,
} from "./fastpay-payout.js";
import { projectHistory } from "./history.js";
import { taskRewardOutcome } from "../task-reward-outcome.js";

function seed32(label) {
  return createHash("sha256").update(label, "utf8").digest();
}

// The chain identity and recovery window a driver needs to build an OwnedTransferOrderV3.
function chainConfig() {
  return {
    fastpayDomain: {
      schema: "postfiat-owned-certificate-domain-v2",
      chain_id: "postfiat-wan-devnet-2",
      genesis_hash: "11".repeat(48),
      protocol_version: 1,
      registry_id: "22".repeat(48),
    },
    fastpayRecoveryWindow: async () => ({ committee_epoch: 2, valid_from_height: 1900, expires_at_height: 2000, recovery_closes_at_height: 2100 }),
  };
}

test("an empty payout pool takes in the payout account's FastPay objects from the chain before giving up", async () => {
  const { generateMlDsa87Keypair } = await import("./message-protocol.js");
  const fp = await import("./fastpay-payout.js");
  const rootAddr = (label) => `pf${seed32(label).toString("hex")}`;
  const payout = generateMlDsa87Keypair(seed32("sync-payout"), { account: rootAddr("sync-payout-root") });
  const recip = generateMlDsa87Keypair(seed32("sync-recip"), { account: rootAddr("sync-recip-root") });
  const kem = generateXWingKeypair(seed32("sync-recip-kem"));
  const objectId = seed32("sync-obj").toString("hex");
  const make = (store, listPayoutObjects, sent) => createFastPayPayoutDriver({
    store,
    payoutSigner: { ...payout, keyEpoch: 1 },
    env: { TASKNODE_L1_ONLY: "true" },
    fastpayDomain: { schema: fp.OWNED_CERTIFICATE_DOMAIN_SCHEMA_V2, chain_id: "postfiat-testnet-1", genesis_hash: "11".repeat(48), protocol_version: 1, registry_id: "22".repeat(48) },
    fastpayRecoveryWindow: async () => ({ committee_epoch: 1, committee_size: 6, quorum: 5, valid_from_height: 100, expires_at_height: 200, recovery_closes_at_height: 300 }),
    verifyFastPayCertificate: async () => true,
    listPayoutObjects,
    submitFastPayOrder: async (x) => { sent.push(x); return { certificateDigest: "a".repeat(96), blockHeight: 105 }; },
  });
  const pay = (driver, id) => driver.executePayout({ payoutId: id, taskId: id, recipientAccount: recip.account, recipientPubkeyHex: recip.publicKeyHex, recipientXWingPublicKey: kem.publicKey, amountAtoms: 15_000_000n });

  let reads = 0;
  const sent = [];
  const store = new InMemoryFastPayPayoutStore([]);
  const driver = make(store, async () => { reads += 1; return [{ objectId, version: 4, valueAtoms: 100_000_000n, nonce: 0 }]; }, sent);
  const first = await pay(driver, "task-sync-1");
  assert.equal(first.ok, true);
  assert.equal(reads, 1);
  assert.deepEqual(sent[0].order.inputs, [{ id: objectId, version: 4 }]);

  // The chain can still list the spent object for a moment. The pool knows it paid from it and does not take it back.
  await assert.rejects(pay(driver, "task-sync-2"), /fastpay_payout_pool_exhausted/);
  assert.equal(reads, 2);
  assert.equal(sent.length, 1);

  // Another worker adds the same object first, and the chain moves on while this one reads it.
  const raced = new InMemoryFastPayPayoutStore([]);
  const racedSent = [];
  let windows = 0;
  const racedDriver = createFastPayPayoutDriver({
    store: raced,
    payoutSigner: { ...payout, keyEpoch: 1 },
    env: { TASKNODE_L1_ONLY: "true" },
    fastpayDomain: { schema: fp.OWNED_CERTIFICATE_DOMAIN_SCHEMA_V2, chain_id: "postfiat-testnet-1", genesis_hash: "11".repeat(48), protocol_version: 1, registry_id: "22".repeat(48) },
    fastpayRecoveryWindow: async () => {
      windows += 1;
      const at = windows === 1 ? 100 : 150;
      return { committee_epoch: 1, committee_size: 6, quorum: 5, valid_from_height: at, expires_at_height: at + 10, recovery_closes_at_height: at + 20 };
    },
    verifyFastPayCertificate: async () => true,
    listPayoutObjects: async () => {
      const found = [{ objectId, version: 4, valueAtoms: 100_000_000n, nonce: 0 }];
      raced.seedObjects(found);
      return found;
    },
    submitFastPayOrder: async (x) => { racedSent.push(x); return { certificateDigest: "a".repeat(96), blockHeight: 155 }; },
  });
  assert.equal((await pay(racedDriver, "task-sync-raced")).ok, true);
  assert.equal(racedSent[0].order.recovery.valid_from_height, 150);
  assert.equal(racedSent[0].order.recovery.expires_at_height, 160);

  const none = [];
  await assert.rejects(pay(make(new InMemoryFastPayPayoutStore([]), async () => [], none), "task-sync-3"), /fastpay_payout_pool_exhausted/);
  assert.equal(none.length, 0);
});

test("a reward is refused before any object is taken when the chain does not show the recipient's key", async () => {
  const { resolveFastPayRecipient } = await import("./fastpay-config.js");
  const { generateMlDsa87Keypair } = await import("./message-protocol.js");
  const account = `pf${seed32("onchain-recip-root").toString("hex")}`;
  const key = generateMlDsa87Keypair(seed32("onchain-recip"), { account }).publicKeyHex;
  const other = generateMlDsa87Keypair(seed32("onchain-other"), { account }).publicKeyHex;
  const kem = Buffer.from(generateXWingKeypair(seed32("onchain-recip-kem")).publicKey).toString("hex");
  const linked = { status: "linked", l1Address: account, everydayPubkeyHex: key, keyEpoch: 1, xwingPubkeyHex: kem };
  const resolve = (rpc) => resolveFastPayRecipient({
    accountId: "acct-1", walletAddress: account, chainId: "postfiat-testnet-1", env: {}, rpc,
    getLinkedL1WalletFn: async () => linked, findLinkedL1WalletOwnerFn: async () => null,
  });

  await assert.rejects(resolveFastPayRecipient({
    accountId: "acct-1", walletAddress: account, chainId: "postfiat-testnet-1", env: {},
    rpc: async () => ({ address: account, balance: 5, public_key_hex: other, sequence: 0 }),
    getLinkedL1WalletFn: async () => { throw new Error("database timeout"); }, findLinkedL1WalletOwnerFn: async () => null,
  }), (error) => error.code === "fastpay_recipient_link_lookup_failed" && error.retryable === true);

  const ok = await resolve(async () => ({ address: account, balance: 5, public_key_hex: key, sequence: 0 }));
  assert.equal(ok.recipientPubkeyHex, key);

  for (const answer of [
    async () => ({ address: account, balance: 5, public_key_hex: null, sequence: 0 }),
    async () => ({ address: account, balance: 5, public_key_hex: other, sequence: 0 }),
  ]) {
    await assert.rejects(resolve(answer), (error) => error.code === "fastpay_recipient_key_not_on_chain"
      && error.submissionAttempted === false && error.retryable === false);
  }
  // A chain that cannot be read, or an answer that is not this account, is a retry and never a refusal.
  for (const answer of [
    async () => { throw new Error("socket closed"); },
    async () => { throw new Error("404 Not Found"); },
    async () => null,
    async () => ({}),
    async () => ({ address: account, balance: 5, sequence: 0 }),
    async () => ({ address: account, balance: 5, public_key_hex: "abc", sequence: 0 }),
    async () => ({ address: `pf${seed32("someone-else").toString("hex")}`, balance: 5, public_key_hex: key, sequence: 0 }),
  ]) {
    await assert.rejects(resolve(answer), (error) => error.code === "fastpay_recipient_onchain_key_unavailable"
      && error.submissionAttempted === false && error.retryable === true);
  }
});

test("a payment the chain anchored is confirmed from the block its `tx` answer carries once the lock reads are empty", async () => {
  const { generateMlDsa87Keypair } = await import("./message-protocol.js");
  const { queryL1FastPayOrderStatus, verifyOptionDFastPayCertificate } = await import("./fastpay-config.js");
  const { makeTestCommittee, optionDAddr, optionDChainConfig } = await import("./fastpay-test-helpers.mjs");
  const committee = makeTestCommittee(6);
  const { fastpayDomain } = optionDChainConfig(6);
  const payout = generateMlDsa87Keypair(seed32("anchored-payout"), { account: optionDAddr("anchored-payout") });
  const recip = generateMlDsa87Keypair(seed32("anchored-recip"), { account: optionDAddr("anchored-recip") });
  const kem = generateXWingKeypair(seed32("anchored-recip-kem"));
  const liveCommittee = committee.asLiveCommitteeResponse({ genesisHash: fastpayDomain.genesis_hash, registryId: fastpayDomain.registry_id, epoch: 1 });

  // What a validator answers some blocks after the payment is in a block: no certificate, an empty fence status,
  // and a `tx` answer whose block lists the effect with its certificate.
  const chainAfter = (txAnswer, calls = []) => async (method, params) => {
    calls.push({ method, params });
    if (method === "fastpay_recovery_committee") return liveCommittee;
    if (method === "owned_certificate") throw new Error("FastPay certificate not found");
    if (method === "owned_fence_status") {
      return { schema: "postfiat-fastpay-fence-status-v2", lock_id: params.lock_id, decision: null, operation: null,
        fence_digest: null, anchored_at_or_before_height: null, observed_height: 140, validator_id: "val-1" };
    }
    if (method === "tx") return typeof txAnswer === "function" ? txAnswer(params) : txAnswer;
    return null;
  };
  const txAnswerFor = (signedOrder, orderHash, { votes = committee.quorum, edit = (x) => x } = {}) => {
    const { certificate, certificateDigest } = committee.makeSignedCertificate(signedOrder, votes);
    const lockId = signedOrder.order.recovery.lock_id;
    const row = { accepted: true, tx_id: orderHash, order_hash: orderHash, block_height: 123, batch_kind: "fastpay",
      certificate_digest: certificateDigest, fastpay_lock_id: lockId, transaction_kind: "owned_transfer_v3" };
    return edit({
      schema: "postfiat-tx-finality-v1", confirmed: true, tx_id: orderHash,
      receipt: { accepted: true, code: "accepted", tx_id: orderHash },
      transaction_rows: [row, { ...row, tx_role: "fastpay_self_transfer" }],
      block: {
        header: { height: 123 },
        fastpay_pre_state_effects: [{
          schema: "postfiat-fastpay-version-fence-v1", operation: "transfer", lock_id: lockId, committee_epoch: 1,
          decided_at_height: 122, decision: { confirmed: { certificate_digest: certificateDigest, order_digest: orderHash } },
          certificate: { certificate, operation: "transfer" },
        }],
      },
    });
  };

  const setup = async (label) => {
    const store = new InMemoryFastPayPayoutStore([{ objectId: seed32(`anchored-obj-${label}`).toString("hex"), version: 40, valueAtoms: 10_000_000_000n, nonce: 0 }]);
    const state = { rpc: async () => null, sent: null };
    const driver = createFastPayPayoutDriver({
      store,
      payoutSigner: { ...payout, keyEpoch: 1 },
      env: { TASKNODE_L1_ENABLED: "true", TASKNODE_FASTPAY_PAYOUTS_ENABLED: "true" },
      fastpayDomain,
      fastpayRecoveryWindow: async () => ({ committee_epoch: 1, committee_size: 6, quorum: 5, valid_from_height: 122, expires_at_height: 132, recovery_closes_at_height: 142 }),
      // The chain stops while the order is being sent, so the answer never arrives.
      submitFastPayOrder: async (x) => { state.sent = x; throw new Error("fastpay_quorum_not_met:0:5"); },
      queryFastPayOrder: (orderHash, opts = {}) => queryL1FastPayOrderStatus({ orderHash, lockId: opts.lockId, expectedDomain: opts.expectedDomain, committeeEpoch: opts.committeeEpoch, rpc: state.rpc }),
      verifyFastPayCertificate: async (args) => verifyOptionDFastPayCertificate({ ...args, committee: liveCommittee, expectedDomain: fastpayDomain }),
    });
    const id = `task-anchored-${label}`;
    await assert.rejects(driver.executePayout({ payoutId: id, taskId: id, recipientAccount: recip.account, recipientPubkeyHex: recip.publicKeyHex, recipientXWingPublicKey: kem.publicKey, amountAtoms: 3_800_000n }), /fastpay_quorum_not_met/);
    const stored = await store.getPayout(id);
    assert.equal(stored.status, "submit_unknown");
    return { store, state, driver, id, stored };
  };

  const paid = await setup("paid");
  const calls = [];
  paid.state.rpc = chainAfter(txAnswerFor(paid.state.sent.signedOrder, paid.stored.orderHash), calls);
  const confirmed = await paid.driver.reconcilePayout({ payoutId: paid.id, orderHash: paid.stored.orderHash });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.state, "confirmed");
  assert.equal(confirmed.receipt.orderHash, paid.stored.orderHash);
  assert.equal(confirmed.receipt.blockHeight, 123);
  assert.match(confirmed.receipt.certificateDigest, /^[0-9a-f]{96}$/);
  assert.equal((await paid.store.getPayout(paid.id)).status, "confirmed");
  // The certificate came from the block, so the lock is not asked for it a second time.
  assert.equal(calls.filter((call) => call.method === "owned_certificate").length, 1);

  // Nothing below is proof of payment; each leaves the payout as it was, still holding its object.
  const firstEffect = (answer) => answer.block.fastpay_pre_state_effects[0];
  const refusals = {
    "another order's effect": ["no_certificate", (answer) => { firstEffect(answer).decision.confirmed.order_digest = "ab".repeat(48); }],
    "no effects in the block": ["no_certificate", (answer) => { answer.block.fastpay_pre_state_effects = []; }],
    "no block": ["no_certificate", (answer) => { delete answer.block; }],
    "two effects that name the order": ["no_certificate", (answer) => {
      answer.block.fastpay_pre_state_effects.push({ ...firstEffect(answer), decision: { confirmed: { ...firstEffect(answer).decision.confirmed, certificate_digest: "aa".repeat(48) } } });
    }],
    "a second effect for the order ahead of the true one": ["no_certificate", (answer) => {
      answer.block.fastpay_pre_state_effects.unshift({ ...firstEffect(answer), certificate: { certificate: {}, operation: "transfer" } });
    }],
    "a digest the certificate does not hash to": ["no_certificate", (answer) => {
      firstEffect(answer).decision.confirmed.certificate_digest = "cd".repeat(48);
      for (const row of answer.transaction_rows) row.certificate_digest = "cd".repeat(48);
    }],
    "a row that names another certificate": ["no_certificate", (answer) => { answer.transaction_rows[1].certificate_digest = "ef".repeat(48); }],
    "a row digest that is not a digest": ["no_certificate", (answer) => { answer.transaction_rows[0].certificate_digest = "not-a-digest"; }],
    "an unwrap effect": ["no_certificate", (answer) => { firstEffect(answer).operation = "unwrap"; }],
    "a certificate marked as an unwrap": ["no_certificate", (answer) => { firstEffect(answer).certificate.operation = "unwrap"; }],
    "a lock id that is not the order's": ["no_certificate", (answer) => { firstEffect(answer).lock_id = "12".repeat(48); }],
    "an effect without a lock id": ["no_certificate", (answer) => { delete firstEffect(answer).lock_id; }],
    "a row with another lock id": ["no_certificate", (answer) => { answer.transaction_rows[1].fastpay_lock_id = "34".repeat(48); }],
    "a certificate with no votes": ["no_certificate", (answer) => { firstEffect(answer).certificate.certificate.votes = []; }],
    "a certificate with no order": ["no_certificate", (answer) => { firstEffect(answer).certificate.certificate = {}; }],
    "a certificate with one validator twice": ["no_certificate", (answer) => {
      const { votes } = firstEffect(answer).certificate.certificate;
      votes[1] = { ...votes[0] };
    }],
    "a receipt that refused the order in a confirmed block": ["not_confirmed", (answer) => { answer.receipt.accepted = false; }],
    "a row that refused the order": ["not_confirmed", (answer) => { answer.transaction_rows[1].accepted = false; }],
    "an answer that says it is not confirmed beside an accepted receipt": ["not_confirmed", (answer) => { answer.confirmed = false; }],
    "an answer that says it is not validated": ["not_confirmed", (answer) => { answer.validated = false; }],
    "an answer with no word on acceptance": ["not_confirmed", (answer) => { delete answer.confirmed; delete answer.receipt; }],
    "a refusing row found by its order hash": ["not_confirmed", (answer) => {
      answer.transaction_rows.push({ order_hash: answer.tx_id, accepted: false });
    }],
    "a row found by its order hash that names another certificate": ["no_certificate", (answer) => {
      answer.transaction_rows.push({ order_hash: answer.tx_id, certificate_digest: "ef".repeat(48) });
    }],
    "a cancelled effect on the same lock": ["no_certificate", (answer) => {
      answer.block.fastpay_pre_state_effects.push({ operation: "transfer", lock_id: firstEffect(answer).lock_id, decision: "cancelled" });
    }],
  };
  for (const [label, [reason, edit]] of Object.entries(refusals)) {
    const held = await setup(label.replace(/[^a-z]/g, "-"));
    held.state.rpc = chainAfter(txAnswerFor(held.state.sent.signedOrder, held.stored.orderHash, { edit: (answer) => { edit(answer); return answer; } }));
    const result = await held.driver.reconcilePayout({ payoutId: held.id });
    assert.equal(result.ok, false, label);
    assert.equal(result.reason, reason, label);
    assert.equal((await held.store.getPayout(held.id)).status, "submit_unknown", label);
    assert.equal(held.store.pool.get(held.stored.objectId).leasedBy, held.id, label);
  }
  // A certificate short of the quorum is in the block's shape but is not a certificate.
  const short = await setup("short");
  short.state.rpc = chainAfter(txAnswerFor(short.state.sent.signedOrder, short.stored.orderHash, { votes: committee.quorum - 1 }));
  const shortResult = await short.driver.reconcilePayout({ payoutId: short.id });
  assert.equal(shortResult.ok, false);
  assert.equal(shortResult.reason, "certificate_quorum_not_met");

  // An order the chain never anchored is not found by its digest and stays unknown.
  const never = await setup("never");
  never.state.rpc = chainAfter(() => { throw new Error("tx not found"); });
  const neverResult = await never.driver.reconcilePayout({ payoutId: never.id });
  assert.equal(neverResult.ok, false);
  assert.equal(neverResult.state, "submit_unknown");

  // Asked directly: the committee read is the one of the certificate's epoch, a caller's lock id that is not the
  // order's takes no certificate from the block, and a certificate at the top of the answer is still used as before.
  const direct = await setup("direct");
  const answer = () => txAnswerFor(direct.state.sent.signedOrder, direct.stored.orderHash);
  const directCalls = [];
  const viaBlock = await queryL1FastPayOrderStatus({ orderHash: direct.stored.orderHash, rpc: chainAfter(answer(), directCalls) });
  assert.equal(viaBlock.confirmed, true);
  assert.equal(viaBlock.source, "tx");
  assert.equal(viaBlock.lockId, direct.stored.lockId);
  assert.deepEqual(directCalls.filter((call) => call.method === "fastpay_recovery_committee").map((call) => call.params), [{ epoch: 1 }]);
  assert.equal(verifyOptionDFastPayCertificate({ orderHash: direct.stored.orderHash, certificate: viaBlock.certificate, certificateDigest: viaBlock.certificateDigest, expectedDomain: fastpayDomain }).ok, true);
  // A block holds the effects of every payment in it; the others do not stand in the way, and the height is read
  // from the block's header when no row states it.
  const busy = answer();
  busy.transaction_rows = [];
  busy.block.fastpay_pre_state_effects.unshift({
    ...firstEffect(busy), lock_id: "78".repeat(48),
    decision: { confirmed: { certificate_digest: "9a".repeat(48), order_digest: "bc".repeat(48) } },
  });
  const viaBusy = await queryL1FastPayOrderStatus({ orderHash: direct.stored.orderHash, lockId: direct.stored.lockId, rpc: chainAfter(busy) });
  assert.equal(viaBusy.certificate, busy.block.fastpay_pre_state_effects[1].certificate.certificate);
  assert.equal(viaBusy.blockHeight, 123);
  const otherLock = await queryL1FastPayOrderStatus({ orderHash: direct.stored.orderHash, lockId: "56".repeat(48), rpc: chainAfter(answer()) });
  assert.equal(otherLock.certificate, null);
  assert.equal(otherLock.certificateDigest, "");
  const topLevel = answer();
  topLevel.certificate = firstEffect(topLevel).certificate.certificate;
  topLevel.block.fastpay_pre_state_effects = [];
  const viaTop = await queryL1FastPayOrderStatus({ orderHash: direct.stored.orderHash, rpc: chainAfter(topLevel) });
  assert.equal(viaTop.certificate, topLevel.certificate);
  assert.match(viaTop.certificateDigest, /^[0-9a-f]{96}$/);
  // A certificate at the top of the answer that cannot be hashed gives no digest instead of an error.
  const broken = answer();
  broken.certificate = { order: firstEffect(broken).certificate.certificate.order, votes: [{ validator_id: "val-1" }, { validator_id: "val-1" }] };
  const viaBroken = await queryL1FastPayOrderStatus({ orderHash: direct.stored.orderHash, rpc: chainAfter(broken) });
  assert.equal(viaBroken.certificateDigest, "");
});
