import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CONTENT_KIND,
  SIGNATURE_ALGORITHM,
  TASK_REWARD_BADGE_LABEL,
  computeRawCidV1,
  decodeEnvelopeRaw,
  decodePointerV5,
  decodeRewardNotice,
  decodeXWingEncryptionHeader,
  decryptPrivateEnvelope,
  generateMlDsa87Keypair,
  generateXWingKeypair,
} from "./l1/message-protocol.js";
import {
  DEFAULT_FASTPAY_CHAIN_ID,
  FASTPAY_OPTION_D_MAX_FILING_BYTES,
  FASTPAY_OPTION_D_MAX_INPUTS,
  InMemoryFastPayPayoutStore,
  buildFastPayRewardEnvelopeAndMemo,
  classifyRewardBadge,
  computeFastPayOrderHash,
  createFastPayPayoutDriver,
  fastpayMinimumFeeAtoms,
  fastpayTransferCertificateDigestV3,
  isFastPayPayoutsEnabled,
  isL1OnlyMode,
  ownedTransferV3SigningBytes,
  validateFastPayCommitteeBounds,
  validateFastPayOrderBounds,
  verifyOwnedTransferV3Signature,
} from "./l1/fastpay-payout.js";
import {
  createConfiguredFastPayDriver,
  pinFastPayEnvelopeRawCidv1,
  queryL1FastPayOrderStatus,
  verifyOptionDFastPayCertificate,
} from "./l1/fastpay-config.js";
import {
  makeTestCommittee,
  optionDAddr,
  optionDChainConfig,
  sha256Buf,
  sha384Hex,
} from "./l1/fastpay-test-helpers.mjs";
import { processVerificationResponse } from "./task-review-reward.js";
import { reconcileRewardPayments } from "./task-reward-reconciliation.js";
import { issueLatestDailyAirdrop } from "./profile-daily-airdrop-issuance.js";
import { reconcileDailyAirdropViaFastPay } from "./l1/fastpay-daily-airdrop.js";

const DEFAULT_TEST_COMMITTEE = makeTestCommittee(7, "val");

test("Option D ML-DSA-87 + key_epoch + pf<64-hex> + postfiat-testnet-1 envelope, pf.ptr v5, cek_commitment, raw CIDv1 pin, and v1.2 bounds", async () => {
  const payoutAccount = optionDAddr("tasknode-payout");
  const recipientAccount = optionDAddr("user-alice");
  const payoutKp = generateMlDsa87Keypair(sha256Buf("seed:payout-ml-dsa-87"), { account: payoutAccount });
  const recipKp = generateMlDsa87Keypair(sha256Buf("seed:recip-ml-dsa-87"), { account: recipientAccount });
  const recipKem = generateXWingKeypair(sha256Buf("seed:recip-xwing"));
  const serviceKem = generateXWingKeypair(sha256Buf("seed:service-xwing"));

  const built = await buildFastPayRewardEnvelopeAndMemo({
    rewardId: "rew-optd-001",
    taskId: "task-optd-001",
    recipientAccount,
    amountAtoms: 25_000_000n,
    summary: "Option D FastPay reward",
    recipients: [
      { account: recipientAccount, xwingPublicKey: recipKem.publicKey },
      { account: payoutAccount, xwingPublicKey: serviceKem.publicKey },
    ],
    payoutSigner: { ...payoutKp, keyEpoch: 4 },
  });

  assert.equal(built.chainId, "postfiat-testnet-1");
  assert.equal(built.senderAccount, payoutAccount);
  assert.equal(built.signatureAlgorithm, SIGNATURE_ALGORITHM.ML_DSA_87);
  assert.equal(built.keyEpoch, 4);
  assert.equal(built.cekCommitmentHex.length, 64);

  const encHeader = decodeXWingEncryptionHeader(decodeEnvelopeRaw(built.rawEnvelopeBytes).encryptionHeaderBytes);
  assert.equal(encHeader.cekCommitment.toString("hex"), built.cekCommitmentHex);
  assert.equal(encHeader.recipients.length, 2);

  const ptr = decodePointerV5(built.memo.memo_data);
  assert.equal(ptr.version, "v5");
  assert.equal(ptr.kind, CONTENT_KIND.REWARD);
  assert.equal(ptr.visibility, "private");
  assert.equal(ptr.cid, built.cid);
  assert.equal(ptr.taskId, "task-optd-001");

  // Badge verifies with Option D ML-DSA-87 + pinned everyday pubkey
  const badge = classifyRewardBadge({
    rawEnvelopeBytes: built.rawEnvelopeBytes,
    txSignerAccount: payoutAccount,
    officialPayoutPubkeyHex: payoutKp.publicKeyHex,
    officialPayoutAccount: payoutAccount,
  });
  assert.equal(badge.verified, true);
  assert.equal(badge.badge, TASK_REWARD_BADGE_LABEL);
  assert.equal(badge.signatureAlgorithm, SIGNATURE_ALGORITHM.ML_DSA_87);

  // Decrypt with cek_commitment enforced
  const opened = await decryptPrivateEnvelope({
    rawEnvelopeBytes: built.rawEnvelopeBytes,
    recipientXWingSecretKey: recipKem.secretKey,
    recipientXWingPublicKey: recipKem.publicKey,
    expectedChainId: "postfiat-testnet-1",
    expectedSenderAccount: payoutAccount,
    expectedSenderPubkeyHex: payoutKp.publicKeyHex,
    requireCekCommitment: true,
  });
  const notice = decodeRewardNotice(opened.plaintextBytes);
  assert.equal(notice.taskId, "task-optd-001");
  assert.equal(notice.amountAtoms, 25_000_000n);

  // Pin raw CIDv1 block through context-ipfs-raw path with exact CID verification
  const expectedCid = computeRawCidV1(built.rawEnvelopeBytes).multibaseCid;
  assert.equal(expectedCid, built.cid);
  const pinnedCalls = [];
  const pinned = await pinFastPayEnvelopeRawCidv1({
    rawEnvelopeBytes: built.rawEnvelopeBytes,
    cid: built.cid,
    taskId: "task-optd-001",
    payoutId: "task-optd-001",
    skipReplication: true,
    env: {
      IPFS_API_URL: "https://ipfs.example.test",
      IPFS_API_USERNAME: "pinuser",
      IPFS_API_PASSWORD: "pinpassword-fixture",
    },
    fetchImpl: async (url) => {
      pinnedCalls.push(url);
      return new Response(JSON.stringify({ Hash: expectedCid }), { status: 200 });
    },
  });
  assert.equal(pinned.ok, true);
  assert.equal(pinned.cid, expectedCid);
  assert.equal(pinnedCalls.length, 1);

  // Legacy 5/7 committee remains valid under the expanded bounds.
  assert.equal(validateFastPayCommitteeBounds({ committeeSize: 7, quorum: 5 }).quorum, 5);
  assert.throws(() => validateFastPayCommitteeBounds({ committeeSize: 26, quorum: 18 }), /fastpay_committee_exceeds_option_d_cap/);
  assert.throws(() => validateFastPayCommitteeBounds({ committeeSize: 7, quorum: 4 }), /fastpay_committee_quorum_invalid/);

  const store = new InMemoryFastPayPayoutStore([
    { objectId: sha256Buf("obj:optd:1").toString("hex"), valueAtoms: 200_000_000n, version: 1, nonce: 0 },
  ]);
  const driver = createFastPayPayoutDriver({
    ...optionDChainConfig(),
    store,
    payoutSigner: { ...payoutKp, keyEpoch: 4 },
    env: { TASKNODE_L1_ONLY: "true" },
    verifyFastPayCertificate: (args) => verifyOptionDFastPayCertificate({ ...args, committee: DEFAULT_TEST_COMMITTEE.asCommitteeArg() }),
    submitFastPayOrder: async ({ orderHash, signedOrder }) => {
      const { certificate, certificateDigest } = DEFAULT_TEST_COMMITTEE.makeSignedCertificate(signedOrder, 5);
      return {
        orderHash,
        certificateDigest,
        certificate,
        blockHeight: 5010,
      };
    },
  });

  // >64 inputs rejected before submission
  await assert.rejects(
    () =>
      driver.executePayout({
        payoutId: "task-too-many-inputs",
        recipientAccount,
        recipientPubkeyHex: recipKp.publicKeyHex,
        recipientXWingPublicKey: recipKem.publicKey,
        amountAtoms: 1_000_000n,
        extraInputs: Array.from({ length: FASTPAY_OPTION_D_MAX_INPUTS }, (_, i) => ({
          id: sha256Buf(`extra:${i}`).toString("hex"),
          version: 1,
        })),
      }),
    /fastpay_order_inputs_exceed_cap:65/
  );

  // Normal Option D payout succeeds and satisfies 131,072 B cap and Sui minimum fee floor
  const paid = await driver.executePayout({
    payoutId: "task-optd-bounds-ok",
    taskId: "task-optd-bounds-ok",
    recipientAccount,
    recipientPubkeyHex: recipKp.publicKeyHex,
    recipientXWingPublicKey: recipKem.publicKey,
    amountAtoms: 10_000_000n,
  });
  assert.equal(paid.ok, true);
  assert.equal(paid.keyEpoch, 4);
  assert.equal(paid.signatureAlgorithm, SIGNATURE_ALGORITHM.ML_DSA_87);
  const persisted = store.getPayout("task-optd-bounds-ok");
  assert.equal(verifyOwnedTransferV3Signature(persisted.signedOrder), true);
  assert.equal(persisted.signedOrder.key_epoch, 4);
  assert.equal(persisted.signedOrder.owner_account, payoutAccount);
  const bounds = validateFastPayOrderBounds(persisted.order, {
    signedOrderBytes: Buffer.from(persisted.signedOrderBytesHex, "hex"),
    committeeSize: 7,
    quorum: 5,
  });
  assert.ok(bounds.serializedBytes <= FASTPAY_OPTION_D_MAX_FILING_BYTES);
  const expectedMinFee = fastpayMinimumFeeAtoms({
    weightBytes: ownedTransferV3SigningBytes(persisted.order).length,
    inputsConsumed: 1,
    outputsCreated: 2,
  });
  assert.equal(BigInt(persisted.order.fee), expectedMinFee);
  assert.throws(
    () => validateFastPayOrderBounds({ ...persisted.order, fee: Number(expectedMinFee - 1n) }),
    /fastpay_order_below_minimum_fee/
  );
  assert.throws(
    () => validateFastPayOrderBounds(persisted.order, { signedOrderBytes: Buffer.alloc(FASTPAY_OPTION_D_MAX_FILING_BYTES + 1) }),
    /fastpay_order_exceeds_131072_byte_cap/
  );
  // Certificate with < 5 quorum votes rejected by Option D verifier
  const underQuorum = DEFAULT_TEST_COMMITTEE.makeSignedCertificate(persisted.signedOrder, 4);
  assert.equal(
    verifyOptionDFastPayCertificate({
      orderHash: persisted.orderHash,
      certificateDigest: underQuorum.certificateDigest,
      certificate: underQuorum.certificate,
      committee: DEFAULT_TEST_COMMITTEE.asCommitteeArg(),
    }).ok,
    false
  );
});

test("createConfiguredFastPayDriver builds Option D driver from EverydayBackup file or env and returns null when disabled", async () => {
  assert.equal(isFastPayPayoutsEnabled({}), false);
  assert.equal(isFastPayPayoutsEnabled({ TASKNODE_L1_ONLY: "true" }), true);
  assert.equal(isL1OnlyMode({ TASKNODE_L1_ONLY: "true" }), true);
  assert.equal(createConfiguredFastPayDriver({}), null);

  const payoutAccount = optionDAddr("config-payout");
  const seed = sha256Buf("seed:config-everyday-backup");
  const kp = generateMlDsa87Keypair(seed, { account: payoutAccount });
  const dir = mkdtempSync(path.join(tmpdir(), "fastpay-optd-"));
  const keyFile = path.join(dir, "everyday.json");
  try {
    writeFileSync(
      keyFile,
      JSON.stringify({
        scheme: "ML-DSA-87",
        root_address: payoutAccount,
        seed: Array.from(seed),
        public_hex: kp.publicKeyHex,
        key_epoch: 7,
      }),
      "utf8"
    );
    const store = new InMemoryFastPayPayoutStore([
      { objectId: sha256Buf("obj:cfg:1").toString("hex"), valueAtoms: 100_000_000n, version: 1, nonce: 0 },
    ]);
    const driver = createConfiguredFastPayDriver(
      {
        TASKNODE_L1_ONLY: "true",
        TASKNODE_FASTPAY_PAYOUT_KEY_FILE: keyFile,
        TASKNODE_FASTPAY_GENESIS_HASH: sha384Hex("genesis:cfg"),
        TASKNODE_FASTPAY_REGISTRY_ID: sha384Hex("registry:cfg"),
      },
      null,
      {
        store,
        rpc: async (method) => {
          if (method === "status") return { block_height: 900 };
          if (method === "fastpay_recovery_committee") return { committee_epoch: 2, committee_size: 7, quorum: 5 };
          if (method === "owned_transfer_submit_v3") return { certificateDigest: sha384Hex("cert:cfg"), blockHeight: 901 };
          return {};
        },
        pinEnvelope: async ({ cid }) => ({ ok: true, cid }),
      }
    );
    assert.ok(driver);
    assert.equal(driver.chainId, "postfiat-testnet-1");
    assert.equal(driver.senderAccount, payoutAccount);
    assert.equal(driver.keyEpoch, 7);
    assert.equal(driver.isOptionD, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("processVerificationResponse settles a verified task reward via Option D fastpayDriver with ZERO XRPL seeds (TASKNODE_L1_ONLY=true)", async () => {
  const payoutAccount = optionDAddr("worker-payout");
  const recipientAccount = optionDAddr("worker-alice");
  const payoutKp = generateMlDsa87Keypair(sha256Buf("seed:worker-payout"), { account: payoutAccount });
  const recipKp = generateMlDsa87Keypair(sha256Buf("seed:worker-alice"), { account: recipientAccount });
  const recipKem = generateXWingKeypair(sha256Buf("seed:worker-alice-xwing"));

  const store = new InMemoryFastPayPayoutStore([
    { objectId: sha256Buf("obj:worker:1").toString("hex"), valueAtoms: 500_000_000n, version: 1, nonce: 0 },
  ]);
  const submittedOrders = [];
  const driver = createFastPayPayoutDriver({
    ...optionDChainConfig(),
    store,
    payoutSigner: { ...payoutKp, keyEpoch: 2 },
    env: { TASKNODE_L1_ONLY: "true" },
    verifyFastPayCertificate: (args) => verifyOptionDFastPayCertificate({ ...args, committee: DEFAULT_TEST_COMMITTEE.asCommitteeArg() }),
    submitFastPayOrder: async ({ orderHash, order, signedOrder }) => {
      const { certificate, certificateDigest } = DEFAULT_TEST_COMMITTEE.makeSignedCertificate(signedOrder, 5);
      submittedOrders.push({ orderHash, order, signedOrder, certificateDigest });
      return {
        orderHash,
        certificateDigest,
        certificate,
        blockHeight: 5055,
      };
    },
  });

  // Clean environment with ZERO XRPL seeds configured!
  const l1OnlyEnv = { TASKNODE_L1_ONLY: "true" };
  let guardState = null;
  const guardPatches = [];
  const directWrites = [];
  let xrplSyncCalls = 0;

  const taskDetail = {
    forensics: {
      timeline: [
        {
          schema: "pf.task.offer.v1",
          rawPayload: {
            schema: "pf.task.offer.v1",
            task_id: "task_optd_zero_xrpl",
            reward_offer: { amount_estimate_pft: 12 },
          },
        },
        {
          schema: "pf.task.submission.v1",
          rawPayload: {
            schema: "pf.task.submission.v1",
            phase: "initial_submission",
            transition: "submitted",
            evidence: { value: "Implemented Option D FastPay payouts." },
          },
        },
        {
          schema: "pf.task.submission.v1",
          rawPayload: {
            schema: "pf.task.submission.v1",
            phase: "verification_response",
            transition: "verification_response_submitted",
            response: { text: "Verified with unit tests." },
          },
        },
      ],
    },
  };

  const row = {
    task_id: "task_optd_zero_xrpl",
    account_id: "acct_alice_optd",
    subject_wallet: recipientAccount,
    metadata_json: {},
  };

  const result = await processVerificationResponse(row, {
    logger: { info() {}, warn() {} },
    blacklistLookup: async () => null,
    parkClaim: async () => ({}),
    fastpayDriver: driver,
    env: l1OnlyEnv,
    deps: {
      getLinkedL1WalletFn: async ({ accountId }) => ({
        accountId,
        status: "linked",
        chainId: "postfiat-testnet-1",
        l1Address: recipientAccount,
        everydayPubkeyHex: recipKp.publicKeyHex,
        keyEpoch: 1,
        xwingPubkeyHex: recipKem.publicKey.toString("hex"),
      }),
      syncTaskWalletsFn: async () => {
        xrplSyncCalls += 1;
        throw new Error("xrpl_sync_must_not_run_in_fastpay_mode");
      },
      publishAuthorityPointerFn: async () => {
        throw new Error("xrpl_publish_must_not_run_in_fastpay_mode");
      },
      getTaskDetailFn: async () => taskDetail,
      networkTaskRewardBadgePolicyFn: async () => ({}),
      agentDecisionsEnabledFn: () => false,
      acquireReviewPublicationLockFn: async () => ({ acquired: true, row: { status: "reserved" } }),
      callOpenAiJsonFn: async () => ({
        output: {
          decision: "reward",
          reward_pft: "12",
          completion: 100,
          evidence_quality: 95,
          reason: "Complete Option D implementation.",
          user_feedback: "Great work.",
        },
        metadata: { provider: "mock", model: "mock" },
      }),
      assertNotBlacklistedFn: async () => {},
      assertMergedPrForPaymentFn: async () => {},
      claimRewardPaymentGuardFn: async ({ taskId, rewardPft }) => {
        guardState = { status: "submitting", task_id: taskId, reward_pft: Number(rewardPft).toFixed(2) };
        return { claimed: true, guard: guardState };
      },
      updateRewardPaymentGuardFn: async ({ patch }) => {
        guardPatches.push(patch);
        guardState = { ...guardState, ...patch };
        return guardState;
      },
      markRewardPaymentSubmittedFn: async () => {},
      directWriteReviewTransitionFn: async (entry) => {
        directWrites.push(entry);
        return { event: { sourceTxHash: entry.sourceTxHash, sourceCid: entry.sourceCid } };
      },
      markReviewPublicationPublishedFn: async () => {},
      markWorkerPublishedFn: async () => {},
    },
  });

  assert.equal(result.ok, true);
  assert.equal(xrplSyncCalls, 0, "XRPL wallet sync must be bypassed in FastPay/L1-only mode");
  assert.equal(submittedOrders.length, 1);
  assert.equal(result.reward.lane, "fastpay");
  assert.equal(result.reward.orderHash, submittedOrders[0].orderHash);
  assert.equal(result.reward.orderHash, computeFastPayOrderHash(submittedOrders[0].order));
  assert.equal(result.reward.txHash, submittedOrders[0].orderHash);
  assert.equal(result.reward.pointerVersion, "v5");
  assert.equal(result.reward.badge, TASK_REWARD_BADGE_LABEL);
  // Pre-broadcast onPrepared persisted the immutable order_hash before chain confirmation
  assert.equal(guardPatches[0].lane, "fastpay");
  assert.equal(guardPatches[0].order_hash, submittedOrders[0].orderHash);
  assert.equal(guardState.certificate_digest, submittedOrders[0].certificateDigest);
  assert.equal(directWrites[0].payload.order_hash, submittedOrders[0].orderHash);
  assert.equal(directWrites[0].payload.transition_signatures.at(-1).algorithm, "ml-dsa-87");

  // L1-only mode fails closed if fastpayDriver is missing (never falls back to XRPL seeds)
  await assert.rejects(
    () =>
      processVerificationResponse(row, {
        logger: { info() {}, warn() {} },
        blacklistLookup: async () => null,
        fastpayDriver: null,
        env: l1OnlyEnv,
      }),
    /fastpay_driver_required_in_l1_only_mode/
  );
});

test("reconcileRewardPayments resolves pending FastPay payouts by order_hash via L1 RPC without double-paying", async () => {
  const payoutAccount = optionDAddr("recon-payout");
  const recipientAccount = optionDAddr("recon-bob");
  const payoutKp = generateMlDsa87Keypair(sha256Buf("seed:recon-payout"), { account: payoutAccount });
  const recipKp = generateMlDsa87Keypair(sha256Buf("seed:recon-bob"), { account: recipientAccount });
  const recipKem = generateXWingKeypair(sha256Buf("seed:recon-bob-xwing"));

  const store = new InMemoryFastPayPayoutStore([
    { objectId: sha256Buf("obj:recon:1").toString("hex"), valueAtoms: 200_000_000n, version: 1, nonce: 0 },
  ]);
  let submitAttempts = 0;
  let broadcastOrderHash = "";
  let broadcastSignedOrder = null;
  const driver = createFastPayPayoutDriver({
    ...optionDChainConfig(),
    store,
    payoutSigner: { ...payoutKp, keyEpoch: 3 },
    env: { TASKNODE_L1_ONLY: "true" },
    verifyFastPayCertificate: (args) => verifyOptionDFastPayCertificate({ ...args, committee: DEFAULT_TEST_COMMITTEE.asCommitteeArg() }),
    submitFastPayOrder: async ({ orderHash, signedOrder }) => {
      submitAttempts += 1;
      broadcastOrderHash = orderHash;
      broadcastSignedOrder = signedOrder;
      // Simulate process crash / network timeout after chain actually certified the order
      throw new Error("simulated_timeout_after_broadcast");
    },
    queryFastPayOrder: async () => null,
  });

  await assert.rejects(
    () =>
      driver.executePayout({
        payoutId: "task_recon_001",
        taskId: "task_recon_001",
        recipientAccount,
        recipientPubkeyHex: recipKp.publicKeyHex,
        recipientXWingPublicKey: recipKem.publicKey,
        amountAtoms: 15_000_000n,
      }),
    /simulated_timeout_after_broadcast/
  );
  assert.equal(submitAttempts, 1);
  const persisted = store.getPayout("task_recon_001");
  assert.equal(persisted.status, "submit_unknown");
  const { certificate: reconCert, certificateDigest: certDigest } = DEFAULT_TEST_COMMITTEE.makeSignedCertificate(broadcastSignedOrder, 5);

  // 1. Reconcile via owned_certificate / owned_fence_status / tx RPC by persisted order_hash
  const appliedUpdates = [];
  const rpcCalls = [];
  const mockRpc = async (method, params) => {
    rpcCalls.push({ method, params });
    if (method === "owned_certificate" && params.lock_id === persisted.lockId) {
      return {
        operation: "transfer",
        certificate: reconCert,
        block_height: 5099,
      };
    }
    if (method === "fastpay_recovery_committee") {
      return {
        active: true,
        committee: {
          committee_epoch: 5,
          quorum: 5,
          validators: DEFAULT_TEST_COMMITTEE.members.map((m) => ({
            validator_id: m.validatorId,
            algorithm_id: "ML-DSA-87",
            public_key_hex: m.publicKeyHex,
          })),
        },
      };
    }
    return null;
  };

  const recon = await reconcileRewardPayments(
    { apply: true, env: { TASKNODE_L1_ONLY: "true" } },
    {
      rpc: mockRpc,
      fastpayStore: store,
      loadPendingRows: async () => [
        {
          task_id: "task_recon_001",
          account_id: "acct_bob",
          subject_wallet: recipientAccount,
          guard: {
            status: "submit_unknown",
            lane: "fastpay",
            order_hash: broadcastOrderHash,
            fastpay_lock_id: persisted.lockId,
            cid: persisted.cid,
            reward_pft: "15.00",
          },
        },
      ],
      applyFastPayUpdate: async (update) => {
        appliedUpdates.push(update);
        return true;
      },
      touchReconciliationTimestamp: async () => {},
    }
  );

  assert.equal(recon.outcomes.length, 1);
  assert.equal(recon.outcomes[0].state, "paid_reconciled");
  assert.equal(recon.outcomes[0].orderHash, broadcastOrderHash);
  assert.equal(recon.outcomes[0].evidence.certificateDigest, certDigest);
  assert.equal(appliedUpdates.length, 1);
  assert.equal(rpcCalls[0].method, "owned_certificate");

  // Because reconciliation confirmed the FastPay store, retrying executePayout NEVER double-pays!
  assert.equal(store.getPayout("task_recon_001").status, "confirmed");
  const replay = await driver.executePayout({
    payoutId: "task_recon_001",
    taskId: "task_recon_001",
    recipientAccount,
    recipientPubkeyHex: recipKp.publicKeyHex,
    recipientXWingPublicKey: recipKem.publicKey,
    amountAtoms: 15_000_000n,
  });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.orderHash, broadcastOrderHash);
  assert.equal(submitAttempts, 1, "Zero second broadcast after reconciliation");

  // 2. Fallback RPC queries: owned_fence_status (anchored & cancelled) and tx
  const fenceAnchored = await queryL1FastPayOrderStatus({
    orderHash: broadcastOrderHash,
    lockId: persisted.lockId,
    rpc: async (method) => {
      if (method === "owned_certificate") return { found: false };
      if (method === "owned_fence_status") {
        return { status: "anchored", order_digest: broadcastOrderHash, certificate_digest: certDigest, block_height: 5100 };
      }
      return null;
    },
  });
  assert.equal(fenceAnchored.confirmed, true);
  assert.equal(fenceAnchored.source, "owned_fence_status");

  const txConfirmed = await queryL1FastPayOrderStatus({
    orderHash: broadcastOrderHash,
    rpc: async (method) => {
      if (method === "tx") {
        return { accepted: true, tx_id: broadcastOrderHash, certificate_digest: certDigest, block_height: 5101 };
      }
      return null;
    },
  });
  assert.equal(txConfirmed.confirmed, true);
  assert.equal(txConfirmed.source, "tx");

  // 3. Unverified/missing L1 response holds guard intact; proven cancelled fence marks failed_validated
  const held = await reconcileRewardPayments(
    { apply: false, env: { TASKNODE_L1_ONLY: "true" } },
    {
      queryFastPayOrder: async () => ({ confirmed: false, reason: "not_found" }),
      loadPendingRows: async () => [
        {
          task_id: "task_recon_pending",
          account_id: "acct_bob",
          subject_wallet: recipientAccount,
          guard: { status: "submit_unknown", lane: "fastpay", order_hash: broadcastOrderHash, fastpay_lock_id: persisted.lockId },
        },
      ],
    }
  );
  assert.equal(held.outcomes[0].state, "held");

  const cancelled = await reconcileRewardPayments(
    { apply: false, env: { TASKNODE_L1_ONLY: "true" } },
    {
      queryFastPayOrder: async () => ({
        confirmed: false,
        cancellation: { kind: "cancelled_fence", lockId: persisted.lockId },
      }),
      verifyFastPayLockCancellation: async () => true,
      loadPendingRows: async () => [
        {
          task_id: "task_recon_cancelled",
          account_id: "acct_bob",
          subject_wallet: recipientAccount,
          guard: { status: "submit_unknown", lane: "fastpay", order_hash: broadcastOrderHash, fastpay_lock_id: persisted.lockId },
        },
      ],
    }
  );
  assert.equal(cancelled.outcomes[0].state, "failed_payment_requires_retry");
  assert.equal(cancelled.outcomes[0].evidence.cancelled, true);
});

test("Daily airdrop issuance and reconciliation operate via Option D FastPay with zero XRPL seeds", async () => {
  const payoutAccount = optionDAddr("airdrop-payout");
  const recipientAccount = optionDAddr("airdrop-user");
  const payoutKp = generateMlDsa87Keypair(sha256Buf("seed:airdrop-payout"), { account: payoutAccount });
  const recipKp = generateMlDsa87Keypair(sha256Buf("seed:airdrop-user"), { account: recipientAccount });
  const recipKem = generateXWingKeypair(sha256Buf("seed:airdrop-user-xwing"));

  const store = new InMemoryFastPayPayoutStore([
    { objectId: sha256Buf("obj:airdrop:1").toString("hex"), valueAtoms: 100_000_000n, version: 1, nonce: 0 },
  ]);
  let lastAirdropSignedOrder = null;
  const driver = createFastPayPayoutDriver({
    ...optionDChainConfig(),
    store,
    payoutSigner: { ...payoutKp, keyEpoch: 2 },
    env: { TASKNODE_L1_ONLY: "true" },
    verifyFastPayCertificate: (args) => verifyOptionDFastPayCertificate({ ...args, committee: DEFAULT_TEST_COMMITTEE.asCommitteeArg() }),
    submitFastPayOrder: async ({ orderHash, signedOrder }) => {
      lastAirdropSignedOrder = signedOrder;
      const { certificate, certificateDigest } = DEFAULT_TEST_COMMITTEE.makeSignedCertificate(signedOrder, 5);
      return {
        orderHash,
        certificateDigest,
        certificate,
        blockHeight: 5200,
      };
    },
  });

  const submittingCalls = [];
  const submittedCalls = [];
  const res = await issueLatestDailyAirdrop({
    accountId: "acct_airdrop_1",
    runId: "run_airdrop_1",
    fastpayDriver: driver,
    env: { TASKNODE_L1_ONLY: "true" },
    deps: {
      claimIssuance: async () => ({
        alreadySubmitted: false,
        rewardWallet: { classicAddress: payoutAccount, isFastPay: true },
        run: {
          id: "run_airdrop_1",
          account_id: "acct_airdrop_1",
          run_date: "2026-12-09",
          what_raised_today: "Strong protocol contributions.",
          input_snapshot: { airdrop_recipient: { l1_address: recipientAccount } },
        },
        issuance: {
          id: "airdrop_issue_optd_1",
          run_id: "run_airdrop_1",
          account_id: "acct_airdrop_1",
          amount_pft: 7.5,
          recipient_wallet: recipientAccount,
          attempt_count: 1,
        },
      }),
      getLinkedL1WalletFn: async () => ({
        status: "linked",
        l1Address: recipientAccount,
        everydayPubkeyHex: recipKp.publicKeyHex,
        keyEpoch: 1,
        xwingPubkeyHex: recipKem.publicKey.toString("hex"),
      }),
      markIssuanceSubmitting: async (args) => {
        submittingCalls.push(args);
        return args;
      },
      markIssuanceSubmitted: async (args) => {
        submittedCalls.push(args);
        return { ...args, status: "submitted" };
      },
      recordObservability: async () => {},
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.lane, "fastpay");
  assert.equal(res.orderHash.length, 96);
  assert.equal(submittingCalls.length, 1);
  assert.equal(submittingCalls[0].signedTxHash, res.orderHash);
  assert.equal(submittedCalls[0].txHash, res.orderHash);

  // Reconcile a submit_unknown daily airdrop by persisted order_hash with verifiable ML-DSA-87 quorum certificate
  const { certificate: airdropCert, certificateDigest: airdropCertDigest } = DEFAULT_TEST_COMMITTEE.makeSignedCertificate(lastAirdropSignedOrder, 5);
  const reconciled = await reconcileDailyAirdropViaFastPay({
    row: {
      id: "airdrop_issue_optd_1",
      run_id: "run_airdrop_1",
      signed_tx_hash: res.orderHash,
      source_cid: res.fastpayReceipt.cid,
      payload_digest: "sha256:fixture",
      recipient_wallet: recipientAccount,
      source_wallet: payoutAccount,
    },
    status: "submit_unknown",
    env: { TASKNODE_L1_ONLY: "true" },
    queryFastPayOrder: async (orderHash) => ({
      confirmed: true,
      orderHash,
      certificate: airdropCert,
      certificateDigest: airdropCertDigest,
      blockHeight: 5200,
    }),
    verifyFastPayCertificate: (args) => verifyOptionDFastPayCertificate({ ...args, committee: DEFAULT_TEST_COMMITTEE.asCommitteeArg() }),
    markIssuanceSubmitted: async (args) => ({ ...args, status: "submitted" }),
    updateReconciliationJson: async () => {},
    normalizeIssuance: (row) => row,
  });
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.found, true);
  assert.equal(reconciled.orderHash, res.orderHash);
});

test("createConfiguredFastPayDriver parses live nested committee + policy capabilities and submits via owned_sign_v3 -> owned_apply_v3", async () => {
  const payoutAccount = optionDAddr("live-wire-payout");
  const recipientAccount = optionDAddr("live-wire-recipient");
  const payoutKp = generateMlDsa87Keypair(sha256Buf("seed:live-wire-payout"), { account: payoutAccount });
  const recipKp = generateMlDsa87Keypair(sha256Buf("seed:live-wire-recipient"), { account: recipientAccount });
  const recipKem = generateXWingKeypair(sha256Buf("seed:live-wire-recipient-xwing"));
  const genesisHash = sha384Hex("genesis:live-wire");
  const registryId = sha384Hex("registry:live-wire");

  const store = new InMemoryFastPayPayoutStore([
    { objectId: sha384Hex("obj:live-wire:1"), valueAtoms: 100_000_000n, version: 1, nonce: 10 },
  ]);

  const seenRpc = [];
  const signedOrders = [];
  let appliedCert = null;
  const liveCommitteeMembers = makeTestCommittee(6, "live-validator");
  const liveCommittee = liveCommitteeMembers.asLiveCommitteeResponse({ genesisHash, registryId, height: 2238, epoch: 1 });
  const liveCapabilities = {
    committee_epoch: 1,
    current_height: 2238,
    quorum: 5,
    validator_count: 6,
    domain: {
      schema: "postfiat-owned-certificate-domain-v3",
      chain_id: DEFAULT_FASTPAY_CHAIN_ID,
      genesis_hash: genesisHash,
      protocol_version: 1,
      registry_id: registryId,
    },
    policy: {
      activation_height: 1524,
      max_validity_blocks: 10,
      max_recovery_blocks: 10,
    },
  };

  let expectedAppliedCertDigest = "";
  const proxyCertId64 = sha256Buf("proxy-cert-id-64").toString("hex");
  const driver = createConfiguredFastPayDriver(
    {
      TASKNODE_L1_ONLY: "true",
      TASKNODE_FASTPAY_GENESIS_HASH: genesisHash,
      TASKNODE_FASTPAY_REGISTRY_ID: registryId,
      TASKNODE_FASTPAY_DOMAIN_SCHEMA: "postfiat-owned-certificate-domain-v3",
    },
    null,
    {
      store,
      payoutSigner: { ...payoutKp, keyEpoch: 1 },
      payoutAccount,
      pinEnvelope: async ({ cid }) => ({ ok: true, cid }),
      rpc: async (method, params) => {
        seenRpc.push(method);
        if (method === "status") return { block_height: 2238 };
        if (method === "fastpay_recovery_committee") return liveCommittee;
        if (method === "owned_recovery_capabilities") return liveCapabilities;
        if (method === "owned_sign_v3") {
          const parsed = JSON.parse(params.order_json);
          signedOrders.push(parsed);
          // Rust SignedOwnedTransferOrderV3 uses #[serde(deny_unknown_fields)]
          assert.deepEqual(Object.keys(parsed).sort(), ["order", "owner_pubkey_hex", "owner_signature_hex"]);
          assert.equal(parsed.order.recovery.owner_key_epoch, 1);
          assert.equal(parsed.order.recovery.valid_from_height, 2238);
          assert.equal(parsed.order.recovery.expires_at_height, 2248);
          assert.equal(parsed.order.recovery.recovery_closes_at_height, 2258);
          if (params.validator_id === "live-validator-6") throw new Error("validator_offline");
          return { validator_id: params.validator_id, signature_hex: liveCommitteeMembers.signVote(params.validator_id, parsed.order) };
        }
        if (method === "owned_apply_v3") {
          appliedCert = JSON.parse(params.cert_json);
          assert.equal(appliedCert.votes.length, 5);
          expectedAppliedCertDigest = fastpayTransferCertificateDigestV3(appliedCert);
          return {
            certificate_final: true,
            certificate_id: proxyCertId64,
            created_objects: [
              { id: sha256Buf("recip-out").toString("hex"), version: 0, owner_pubkey_hex: recipKp.publicKeyHex, value: appliedCert.order.outputs[0].value, asset: "PFT" },
              { id: sha256Buf("change-out").toString("hex"), version: 0, owner_pubkey_hex: payoutKp.publicKeyHex, value: appliedCert.order.outputs[1].value, asset: "PFT" },
            ],
            block_height: 2239,
          };
        }
        throw new Error(`unexpected rpc ${method}`);
      },
    }
  );

  const receipt = await driver.executePayout({
    payoutId: "payout-live-wire-1",
    rewardId: "rew-live-wire-1",
    taskId: "task-live-wire-1",
    recipientAccount,
    recipientPubkeyHex: recipKp.publicKeyHex,
    recipientXWingPublicKey: recipKem.publicKey,
    amountAtoms: 5_000_000n,
    summary: "Live wire parity test",
  });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.verified, true);
  assert.equal(receipt.lane, "fastpay");
  assert.equal(receipt.certificateId, proxyCertId64);
  assert.equal(receipt.certificateDigest, expectedAppliedCertDigest);
  assert.ok(store.pool.has(sha256Buf("change-out").toString("hex")), "change object from created_objects must be persisted back into pool");
  assert.ok(signedOrders.length >= 5);
  assert.ok(appliedCert);
  assert.ok(seenRpc.includes("owned_sign_v3"));
  assert.ok(seenRpc.includes("owned_apply_v3"));

  // Explicit TASKNODE_FASTPAY_SUBMIT_RPC_METHOD=owned_apply_v3 still collects votes via owned_sign_v3
  // and fails closed if owned_apply_v3 reports certificate_final: false.
  const store2 = new InMemoryFastPayPayoutStore([
    { objectId: sha384Hex("obj:live-wire:2"), valueAtoms: 100_000_000n, version: 1, nonce: 20 },
  ]);
  let sawSignOnExplicitApply = false;
  const driver2 = createConfiguredFastPayDriver(
    {
      TASKNODE_L1_ONLY: "true",
      TASKNODE_FASTPAY_GENESIS_HASH: genesisHash,
      TASKNODE_FASTPAY_REGISTRY_ID: registryId,
      TASKNODE_FASTPAY_DOMAIN_SCHEMA: "postfiat-owned-certificate-domain-v3",
      TASKNODE_FASTPAY_SUBMIT_RPC_METHOD: "owned_apply_v3",
    },
    null,
    {
      store: store2,
      payoutSigner: { ...payoutKp, keyEpoch: 1 },
      payoutAccount,
      pinEnvelope: async ({ cid }) => ({ ok: true, cid }),
      rpc: async (method, params) => {
        if (method === "fastpay_recovery_committee") return liveCommittee;
        if (method === "owned_recovery_capabilities") return liveCapabilities;
        if (method === "owned_sign_v3") {
          sawSignOnExplicitApply = true;
          if (params.validator_id === "live-validator-6") return new Promise(() => {});
          const parsed = JSON.parse(params.order_json);
          return { validator_id: params.validator_id, signature_hex: liveCommitteeMembers.signVote(params.validator_id, parsed.order) };
        }
        if (method === "owned_apply_v3") {
          return { certificate_final: false, certificate_id: sha384Hex("unfinalized-cert") };
        }
        return null;
      },
    }
  );
  await assert.rejects(
    driver2.executePayout({
      payoutId: "payout-live-wire-2",
      rewardId: "rew-live-wire-2",
      taskId: "task-live-wire-2",
      recipientAccount,
      recipientPubkeyHex: recipKp.publicKeyHex,
      recipientXWingPublicKey: recipKem.publicKey,
      amountAtoms: 5_000_000n,
      summary: "Unfinalized apply must fail closed",
    }),
    /fastpay_apply_not_finalized/
  );
  assert.equal(sawSignOnExplicitApply, true);
});
