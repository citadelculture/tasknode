import assert from "node:assert/strict";
import test from "node:test";
import {
  VISIBILITY, computeKeyBindingPreimage, decodeMessageHeader, decodeMessageKeyBinding,
  encodeMessageHeader, encodeMessageKeyBinding, generateMlDsa87Keypair, generateXWingKeypair,
  openEnvelope, signEnvelopeMlDsa87, signMessageKeyBinding, verifyEnvelopeRaw, verifyMessageKeyBinding,
} from "./message-protocol.js";
import {
  openPqDocGrantBrowser, sealPqDocGrantBrowser, PQ_DOC_GRANT_SCHEMA,
} from "../../src/features/collaboration/pq-doc-grants-browser.js";

const account = "pf" + "ab".repeat(32);
const sender = generateMlDsa87Keypair(Buffer.alloc(32, 1), { account });
const recipient = generateXWingKeypair(Buffer.alloc(32, 2));
const binding = {
  chainId: "postfiat-testnet-1", account, xwingPublicKey: recipient.publicKey,
  createdAtUnixMs: 1750000000000, keyEpoch: 7,
  accountPubkey: sender.publicKey, accountSecretKey: sender.secretKey,
};
const maxEpoch = (1n << 64n) - 1n;
const pinned = { expectedSenderPubkeyHex: sender.publicKeyHex };

test("C1 binding fields 6 and 10 have independent widths and an optional big-endian suffix", () => {
  const wire = Buffer.from("300750ac02", "hex");
  const decoded = decodeMessageKeyBinding(wire);
  assert.equal(decoded.keyEpoch, 7);
  assert.equal(decoded.senderKeyEpoch, 300);
  assert.deepEqual(encodeMessageKeyBinding(decoded), wire);
  assert.equal(encodeMessageKeyBinding({ sender_key_epoch: 300 }).toString("hex"), "50ac02");
  const legacy = computeKeyBindingPreimage(binding);
  assert.equal(legacy.subarray(-4).toString("hex"), "00000007");
  assert.deepEqual(computeKeyBindingPreimage({ ...binding, senderKeyEpoch: 0 }), legacy);
  assert.deepEqual(computeKeyBindingPreimage({ ...binding, sender_key_epoch: 0x0102030405060708n }),
    Buffer.concat([legacy, Buffer.from("0102030405060708", "hex")]));
  assert.throws(() => encodeMessageKeyBinding({ keyEpoch: 2 ** 32 }));
  assert.throws(() => decodeMessageKeyBinding(Buffer.from("308080808010", "hex")));
  assert.throws(() => decodeMessageKeyBinding(Buffer.from("520100", "hex")), /wire_type/);
});

test("Option D binding signs the full u64 sender epoch and resolves that appointment", async () => {
  const { bytes } = signMessageKeyBinding({ ...binding, senderKeyEpoch: maxEpoch });
  const decoded = decodeMessageKeyBinding(bytes);
  assert.equal(decoded.senderKeyEpoch, maxEpoch);
  assert.deepEqual(encodeMessageKeyBinding(decoded), bytes);
  const result = await verifyMessageKeyBinding(bytes, {
    strictOptionD: true,
    resolveEverydayKey: async (addr, epoch) => {
      assert.equal(addr, account);
      assert.equal(epoch, maxEpoch);
      return sender.publicKeyHex;
    },
  });
  assert.equal(result.ok, true);
  const opts = { expectedAccountPubkeyHex: sender.publicKeyHex, strictOptionD: true };
  assert.equal((await verifyMessageKeyBinding({ ...decoded, senderKeyEpoch: 1 }, opts)).reason, "invalid_ml_dsa_87_signature");
  assert.equal((await verifyMessageKeyBinding(signMessageKeyBinding(binding).bytes, opts)).reason, "sender_key_epoch_required");
});

test("C1 header field 16 carries opaque receipt bytes and field 17 carries a u64", () => {
  const wire = encodeMessageHeader({ x402_receipt: Buffer.from("0801", "hex"), sender_key_epoch: maxEpoch });
  assert.equal(wire.subarray(-17).toString("hex"), "82010208018801ffffffffffffffffff01");
  const decoded = decodeMessageHeader(wire);
  assert.equal(decoded.senderKeyEpoch, maxEpoch);
  assert.deepEqual(decoded.x402Receipt, Buffer.from([8, 1]));
  assert.deepEqual(encodeMessageHeader(decoded), wire);
  assert.throws(() => decodeMessageHeader(Buffer.from("8a010100", "hex")), /wire_type/);
  assert.throws(() => encodeMessageHeader({ senderKeyEpoch: Number.MAX_SAFE_INTEGER + 1 }));
});

function signed(visibility, senderKeyEpoch = 0) {
  const headerBytes = encodeMessageHeader({ senderAccount: account, visibility, senderKeyEpoch });
  return signEnvelopeMlDsa87({ ...sender, headerBytes, bodyBytes: Buffer.from("example") }).rawEnvelopeBytes;
}

test("open rejects signed unspecified and unknown visibility before attempting decryption", async () => {
  for (const visibility of [0, 4, 255]) {
    await assert.rejects(openEnvelope(signed(visibility), pinned), /invalid_visibility/);
  }
});

test("strict Option D requires the sender epoch and forwards it to both resolvers", async () => {
  const legacy = signed(VISIBILITY.PUBLIC);
  assert.equal(verifyEnvelopeRaw(legacy, pinned).ok, true);
  await assert.rejects(openEnvelope(legacy, { ...pinned, strictOptionD: true }), /sender_key_epoch_required/);
  const raw = signed(VISIBILITY.PUBLIC, 300);
  const resolve = (addr, epoch) => {
    assert.equal(addr, account);
    assert.equal(epoch, 300);
    return { publicKeyHex: sender.publicKeyHex, keyEpoch: 300 };
  };
  assert.equal(verifyEnvelopeRaw(raw, { resolveEverydayKey: resolve, strictOptionD: true }).ok, true);
  const opened = await openEnvelope(raw, { resolveEverydayKey: async (...args) => resolve(...args), strictOptionD: true });
  assert.equal(opened.verified.header.senderKeyEpoch, 300);
  await assert.rejects(openEnvelope(raw, {
    resolveEverydayKey: async () => ({ publicKeyHex: sender.publicKeyHex, keyEpoch: 299 }),
  }), /sender_key_epoch_mismatch/);
});

test("browser grants retain fields 14–17 and check the signed schema before opening", async () => {
  const schemaName = PQ_DOC_GRANT_SCHEMA.ROOT_KEY;
  const { envelope, rawEnvelopeBytes } = await sealPqDocGrantBrowser({
    schemaName, payload: { example: true }, senderAccount: account, senderKeyEpoch: 42,
    replyToCid: { byteLength: 123 }, paymentRef: { lane: 1, amountAtoms: 7 },
    x402Receipt: new Uint8Array([8, 1]),
    signerPublicKey: sender.publicKey, signerSecretKey: sender.secretKey,
    recipients: [{ account, xwingPublicKey: recipient.publicKey }],
  });
  const opts = { ...pinned, recipientXWingPublicKey: recipient.publicKey, recipientXWingSecretKey: recipient.secretKey };
  await assert.rejects(openPqDocGrantBrowser(envelope, { ...opts, expectedSchema: PQ_DOC_GRANT_SCHEMA.AGENT_DEVICE }), /schema_mismatch/);
  const { header } = verifyEnvelopeRaw(rawEnvelopeBytes, pinned);
  assert.equal(header.replyToCid.byteLength, 123);
  assert.equal(header.paymentRef.amountAtoms, 7n);
  assert.deepEqual(header.x402Receipt, Buffer.from([8, 1]));
  assert.equal(header.senderKeyEpoch, 42);
  const opened = await openPqDocGrantBrowser(envelope, { ...opts, expectedSchema: schemaName });
  assert.equal(opened.header.senderKeyEpoch, 42);
  assert.equal(opened.payload.example, true);
});
