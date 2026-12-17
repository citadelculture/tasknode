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
