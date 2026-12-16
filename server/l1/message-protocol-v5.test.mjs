import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  AEAD_KEY_BYTES,
  AEAD_NONCE_BYTES,
  AEAD_TAG_BYTES,
  BODY_ENCODING,
  CIPHER_SUITE,
  CONTENT_KIND,
  MAX_MANIFEST_PLAINTEXT_BYTES,
  MAX_SINGLE_ENVELOPE_BYTES,
  POINTER_FLAG,
  POINTER_TARGET,
  SCHEMA_ID,
  SIGNATURE_ALGORITHM,
  VISIBILITY,
  assembleManifestChunks,
  computeCekCommitment,
  computeMessageAadContext,
  computeRawCidV1,
  computeRecipientKeyId,
  computeSealedRecipientTag,
  decodeEnvelopeRaw,
  decodeManifest,
  decodeMessageKeyBinding,
  decodeXWingEncryptionHeader,
  decryptPrivateEnvelope,
  encodeManifest,
  encodeMessageHeader,
  encodeMessageKeyBinding,
  encodeXWingEncryptionHeader,
  encryptPrivateEnvelope,
  generateMlDsa65Keypair,
  generateMlDsa87Keypair,
  generateXWingKeypair,
  openEnvelope,
  sealEnvelope,
  signEnvelopeMlDsa87,
  signMessageKeyBinding,
  splitManifestChunks,
  verifyCekCommitment,
  verifyMessageKeyBinding,
} from "./message-protocol.js";
import * as sharedCodec from "../../shared/l1-message-protocol.js";

const CHAIN_ID = "postfiat-testnet-1";

function seed32(label) {
  return createHash("sha256").update(`pfmsg-v5-test:${label}`, "utf8").digest();
}

function optionDAddr(label) {
  return `pf${createHash("sha256").update(`option-d-account:${label}`, "utf8").digest("hex")}`;
}

test("PUBLIC, PRIVATE, and blinded SEALED envelopes round-trip with Option D ML-DSA-87 and resolveEverydayKey", async () => {
  const senderAddr = optionDAddr("alice-v5");
  const sender = generateMlDsa87Keypair(seed32("alice-mldsa87"), { account: senderAddr });
  const bobAddr = optionDAddr("bob-v5");
  const bobKem = generateXWingKeypair(seed32("bob-xwing"));
  const carolKem = generateXWingKeypair(seed32("carol-xwing"));
  const resolver = async (acct) => (acct === senderAddr ? { publicKeyHex: sender.publicKeyHex, keyEpoch: 2 } : null);

  // 1. PUBLIC envelope
  const pubSealed = await sealEnvelope({
    header: {
      protocolVersion: 1,
      chainId: CHAIN_ID,
      schemaName: "pf.message.text.v1",
      schemaId: SCHEMA_ID.MESSAGE_TEXT_V1,
      kind: CONTENT_KIND.CHAT,
      visibility: VISIBILITY.PUBLIC,
      bodyEncoding: BODY_ENCODING.RAW_UTF8,
      senderAccount: senderAddr,
      createdAtUnixMs: 1_750_000_000_000,
      threadId: "thread-pub-1",
    },
    bodyPlaintext: Buffer.from("hello public option-d"),
    signerPublicKey: sender.publicKey,
    signerSecretKey: sender.secretKey,
  });
  assert.equal(pubSealed.pointer.visibility, "public");
  assert.equal((pubSealed.pointer.flags & POINTER_FLAG.PUBLIC) !== 0, true);
  const pubOpened = await openEnvelope(pubSealed.rawEnvelopeBytes, {
    expectedChainId: CHAIN_ID,
    expectedSenderAccount: senderAddr,
    expectedCidBin: pubSealed.cid.cidBin,
    resolveEverydayKey: resolver,
  });
  assert.equal(pubOpened.verified.signatureAlgorithm, SIGNATURE_ALGORITHM.ML_DSA_87);
  assert.equal(pubOpened.plaintextBytes.toString("utf8"), "hello public option-d");

  // 2. PRIVATE envelope with cek_commitment
  const privSealed = await sealEnvelope({
    header: {
      protocolVersion: 1,
      chainId: CHAIN_ID,
      schemaName: "pf.message.text.v1",
      schemaId: SCHEMA_ID.MESSAGE_TEXT_V1,
      kind: CONTENT_KIND.CHAT,
      visibility: VISIBILITY.PRIVATE,
      bodyEncoding: BODY_ENCODING.RAW_UTF8,
      senderAccount: senderAddr,
      createdAtUnixMs: 1_750_000_000_100,
    },
    bodyPlaintext: Buffer.from("secret private message"),
    recipients: [
      { account: bobAddr, xwingPublicKey: bobKem.publicKey },
      { account: optionDAddr("carol-v5"), xwingPublicKey: carolKem.publicKey },
    ],
    signerPublicKey: sender.publicKey,
    signerSecretKey: sender.secretKey,
  });
  assert.equal(privSealed.pointer.visibility, "private");
  assert.equal(privSealed.cekCommitment.length, 32);
  assert.equal(verifyCekCommitment(privSealed.cekCommitment, privSealed.cek, privSealed.aadContext), true);
  const privOpened = await openEnvelope(privSealed.rawEnvelopeBytes, {
    expectedChainId: CHAIN_ID,
    expectedSenderAccount: senderAddr,
    resolveEverydayKey: resolver,
    recipientXWingPublicKey: bobKem.publicKey,
    recipientXWingSecretKey: bobKem.secretKey,
    requireCekCommitment: true,
  });
  assert.equal(privOpened.plaintextBytes.toString("utf8"), "secret private message");

  // 3. Blinded SEALED envelope: omits recipient_account, blinds recipient_key_id, decrypts without recipientXWingPublicKey
  const sealedMsg = await sealEnvelope({
    header: {
      protocolVersion: 1,
      chainId: CHAIN_ID,
      schemaName: "pf.message.text.v1",
      schemaId: SCHEMA_ID.MESSAGE_TEXT_V1,
      kind: CONTENT_KIND.CHAT,
      visibility: VISIBILITY.SEALED,
      bodyEncoding: BODY_ENCODING.RAW_UTF8,
      senderAccount: senderAddr,
      createdAtUnixMs: 1_750_000_000_200,
    },
    bodyPlaintext: Buffer.from("blinded sealed payload"),
    recipients: [
      { account: bobAddr, xwingPublicKey: bobKem.publicKey },
      { account: optionDAddr("carol-v5"), xwingPublicKey: carolKem.publicKey },
    ],
    signerPublicKey: sender.publicKey,
    signerSecretKey: sender.secretKey,
  });
  assert.equal(sealedMsg.pointer.visibility, "sealed");
  const sealedEncHdr = decodeXWingEncryptionHeader(decodeEnvelopeRaw(sealedMsg.rawEnvelopeBytes).encryptionHeaderBytes);
  assert.equal(sealedEncHdr.recipients.length, 2);
  for (const wrap of sealedEncHdr.recipients) {
    assert.equal(wrap.recipientAccount, "");
    assert.notDeepEqual(wrap.recipientKeyId, bobKem.keyId);
    assert.notDeepEqual(wrap.recipientKeyId, carolKem.keyId);
  }
  const sealedOpened = await openEnvelope(sealedMsg.rawEnvelopeBytes, {
    expectedChainId: CHAIN_ID,
    expectedSenderAccount: senderAddr,
    resolveEverydayKey: resolver,
    recipientXWingSecretKey: carolKem.secretKey,
    requireCekCommitment: true,
  });
  assert.equal(sealedOpened.plaintextBytes.toString("utf8"), "blinded sealed payload");

  // Enforce maxSealedWraps scan cap
  await assert.rejects(
    () => openEnvelope(sealedMsg.rawEnvelopeBytes, {
      expectedChainId: CHAIN_ID,
      resolveEverydayKey: resolver,
      recipientXWingSecretKey: carolKem.secretKey,
      maxSealedWraps: 1,
    }),
    /sealed_wrap_scan_cap_exceeded/
  );
});

test("cek_commitment mismatch, missing commitment when required, and SEALED recipient_account leak are rejected", async () => {
  const senderAddr = optionDAddr("alice-tamper");
  const sender = generateMlDsa87Keypair(seed32("alice-tamper-87"), { account: senderAddr });
  const bobKem = generateXWingKeypair(seed32("bob-tamper-xwing"));

  const valid = await encryptPrivateEnvelope({
    header: {
      protocolVersion: 1,
      chainId: CHAIN_ID,
      schemaName: "pf.message.text.v1",
      schemaId: SCHEMA_ID.MESSAGE_TEXT_V1,
      kind: CONTENT_KIND.CHAT,
      visibility: VISIBILITY.PRIVATE,
      senderAccount: senderAddr,
    },
    plaintextBodyBytes: Buffer.from("commitment test"),
    recipients: [{ account: optionDAddr("bob-tamper"), xwingPublicKey: bobKem.publicKey }],
    signerPublicKey: sender.publicKey,
    signerSecretKey: sender.secretKey,
  });

  // Tamper cek_commitment and re-sign with sender's key (simulating malicious multi-recipient CEK equivocation)
  const env = decodeEnvelopeRaw(valid.rawEnvelopeBytes);
  const encHdr = decodeXWingEncryptionHeader(env.encryptionHeaderBytes);
  const badCommit = Buffer.from(encHdr.cekCommitment);
  badCommit[0] ^= 0xff;
  const tamperedEncHdrBytes = encodeXWingEncryptionHeader({ ...encHdr, cekCommitment: badCommit });
  const resignedBadCommit = signEnvelopeMlDsa87({
    version: 1,
    headerBytes: env.headerBytes,
    encryptionHeaderBytes: tamperedEncHdrBytes,
    bodyBytes: env.bodyBytes,
    publicKey: sender.publicKey,
    secretKey: sender.secretKey,
  });
  await assert.rejects(
    () => decryptPrivateEnvelope({
      rawEnvelopeBytes: resignedBadCommit.rawEnvelopeBytes,
      recipientXWingSecretKey: bobKem.secretKey,
      recipientXWingPublicKey: bobKem.publicKey,
      expectedSenderPubkeyHex: sender.publicKeyHex,
    }),
    /envelope_cek_commitment_mismatch/
  );

  // Missing cek_commitment rejected when requireCekCommitment is true
  const noCommit = await encryptPrivateEnvelope({
    header: {
      protocolVersion: 1,
      chainId: CHAIN_ID,
      schemaName: "pf.message.text.v1",
      schemaId: SCHEMA_ID.MESSAGE_TEXT_V1,
      kind: CONTENT_KIND.CHAT,
      visibility: VISIBILITY.PRIVATE,
      senderAccount: senderAddr,
    },
    plaintextBodyBytes: Buffer.from("no commit"),
    recipients: [{ xwingPublicKey: bobKem.publicKey }],
    signerPublicKey: sender.publicKey,
    signerSecretKey: sender.secretKey,
    emitCekCommitment: false,
  });
  await assert.rejects(
    () => decryptPrivateEnvelope({
      rawEnvelopeBytes: noCommit.rawEnvelopeBytes,
      recipientXWingSecretKey: bobKem.secretKey,
      recipientXWingPublicKey: bobKem.publicKey,
      expectedSenderPubkeyHex: sender.publicKeyHex,
      requireCekCommitment: true,
    }),
    /envelope_cek_commitment_missing/
  );

  // SEALED envelope leaking recipient_account is rejected
  const sealedValid = await encryptPrivateEnvelope({
    header: {
      protocolVersion: 1,
      chainId: CHAIN_ID,
      schemaName: "pf.message.text.v1",
      schemaId: SCHEMA_ID.MESSAGE_TEXT_V1,
      kind: CONTENT_KIND.CHAT,
      visibility: VISIBILITY.SEALED,
      senderAccount: senderAddr,
    },
    plaintextBodyBytes: Buffer.from("sealed leak check"),
    recipients: [{ xwingPublicKey: bobKem.publicKey }],
    signerPublicKey: sender.publicKey,
    signerSecretKey: sender.secretKey,
  });
  const sealedEnv = decodeEnvelopeRaw(sealedValid.rawEnvelopeBytes);
  const sealedHdr = decodeXWingEncryptionHeader(sealedEnv.encryptionHeaderBytes);
  sealedHdr.recipients[0].recipientAccount = optionDAddr("leaked-bob");
  const leakedSealed = signEnvelopeMlDsa87({
    version: 1,
    headerBytes: sealedEnv.headerBytes,
    encryptionHeaderBytes: encodeXWingEncryptionHeader(sealedHdr),
    bodyBytes: sealedEnv.bodyBytes,
    publicKey: sender.publicKey,
    secretKey: sender.secretKey,
  });
  await assert.rejects(
    () => decryptPrivateEnvelope({
      rawEnvelopeBytes: leakedSealed.rawEnvelopeBytes,
      recipientXWingSecretKey: bobKem.secretKey,
      expectedSenderPubkeyHex: sender.publicKeyHex,
    }),
    /sealed_recipient_account_forbidden/
  );
});

test("MessageKeyBinding supports Option D ML-DSA-87 + key_epoch and legacy ML-DSA-65, rejecting rollback and unknown fields", async () => {
  const account = optionDAddr("alice-kb");
  const everyday = generateMlDsa87Keypair(seed32("alice-kb-87"), { account });
  const stranger = generateMlDsa87Keypair(seed32("stranger-kb-87"));
  const xwing1 = generateXWingKeypair(seed32("alice-xwing-e1"));
  const xwing2 = generateXWingKeypair(seed32("alice-xwing-e2"));

  // Option D ML-DSA-87 binding at epoch 1
  const signed1 = signMessageKeyBinding({
    chainId: CHAIN_ID,
    account,
    xwingPublicKey: xwing1.publicKey,
    createdAtUnixMs: 1_750_000_000_000,
    senderKeyEpoch: 1,
    accountPubkey: everyday.publicKey,
    accountSecretKey: everyday.secretKey,
  });
  assert.equal(signed1.binding.signatureAlgorithm, SIGNATURE_ALGORITHM.ML_DSA_87);
  assert.equal(signed1.binding.keyEpoch, 1);

  const decoded1 = decodeMessageKeyBinding(signed1.bytes);
  assert.equal(decoded1.account, account);
  assert.equal(decoded1.keyIdHex, xwing1.keyIdHex);
  assert.deepEqual(encodeMessageKeyBinding(decoded1), signed1.bytes);

  // Fails closed without everyday key binding
  const unbound = await verifyMessageKeyBinding(signed1.bytes, { expectedChainId: CHAIN_ID });
  assert.equal(unbound.ok, false);
  assert.equal(unbound.reason, "everyday_key_binding_required");

  // Verifies with async everyday key resolver
  const verified1 = await verifyMessageKeyBinding(signed1.bytes, {
    expectedChainId: CHAIN_ID,
    expectedAccount: account,
    minKnownEpoch: 1,
    resolveEverydayKey: async (addr) => (addr === account ? { publicKeyHex: everyday.publicKeyHex, epoch: 1 } : null),
  });
  assert.equal(verified1.ok, true);
  assert.equal(verified1.keyEpoch, 1);
  assert.equal(verified1.keyIdHex, xwing1.keyIdHex);

  // Wrong resolved pubkey rejected
  const wrongKey = await verifyMessageKeyBinding(signed1.bytes, {
    expectedChainId: CHAIN_ID,
    expectedAccountPubkeyHex: stranger.publicKeyHex,
  });
  assert.equal(wrongKey.ok, false);
  assert.equal(wrongKey.reason, "everyday_pubkey_mismatch");

  // Epoch rotation to epoch 2 succeeds; rollback to epoch 1 rejected
  const signed2 = signMessageKeyBinding({
    chainId: CHAIN_ID,
    account,
    xwingPublicKey: xwing2.publicKey,
    createdAtUnixMs: 1_750_000_010_000,
    keyEpoch: 2,
    accountPubkey: everyday.publicKey,
    accountSecretKey: everyday.secretKey,
  });
  const verified2 = await verifyMessageKeyBinding(signed2.bytes, {
    expectedChainId: CHAIN_ID,
    expectedAccount: account,
    minKnownEpoch: 2,
    expectedAccountPubkeyHex: everyday.publicKeyHex,
  });
  assert.equal(verified2.ok, true);
  assert.equal(verified2.keyEpoch, 2);

  const rollback = await verifyMessageKeyBinding(signed1.bytes, {
    expectedChainId: CHAIN_ID,
    expectedAccount: account,
    minKnownEpoch: 2,
    expectedAccountPubkeyHex: everyday.publicKeyHex,
  });
  assert.equal(rollback.ok, false);
  assert.equal(rollback.reason, "key_epoch_rollback");

  // Unknown field appended to MessageKeyBinding is rejected (unsigned field guard)
  const withUnknownField = Buffer.concat([signed1.bytes, Buffer.from([0x58, 0x01])]); // field 11 varint 1
  const unknownCheck = await verifyMessageKeyBinding(withUnknownField, {
    expectedChainId: CHAIN_ID,
    expectedAccountPubkeyHex: everyday.publicKeyHex,
  });
  assert.equal(unknownCheck.ok, false);
  assert.match(unknownCheck.reason, /unknown_message_key_binding_field/);

  // Legacy ML-DSA-65 read-only verification works when allowed and is rejected when allowLegacyMlDsa65: false
  const legacyKp = generateMlDsa65Keypair(seed32("legacy-kb-65"));
  const legacyBinding = signMessageKeyBinding({
    chainId: "postfiat-wan-devnet-2",
    account: legacyKp.account,
    xwingPublicKey: xwing1.publicKey,
    createdAtUnixMs: 1_750_000_000_000,
    keyEpoch: 1,
    accountPubkey: legacyKp.publicKey,
    accountSecretKey: legacyKp.secretKey,
  });
  const legacyOk = await verifyMessageKeyBinding(legacyBinding.bytes, { expectedChainId: "postfiat-wan-devnet-2" });
  assert.equal(legacyOk.ok, true);
  assert.equal(legacyOk.signatureAlgorithm, SIGNATURE_ALGORITHM.ML_DSA_65);

  const legacyBlocked = await verifyMessageKeyBinding(legacyBinding.bytes, {
    expectedChainId: "postfiat-wan-devnet-2",
    allowLegacyMlDsa65: false,
  });
  assert.equal(legacyBlocked.ok, false);
  assert.equal(legacyBlocked.reason, "legacy_ml_dsa_65_not_allowed");
});

test("Multi-chunk Manifest encrypts/decrypts payloads with chunk-index-bound AAD and rejects tampering/reordering/oversize", async () => {
  const senderAddr = optionDAddr("alice-manifest");
  const sender = generateMlDsa87Keypair(seed32("alice-manifest-87"), { account: senderAddr });
  const bobKem = generateXWingKeypair(seed32("bob-manifest-xwing"));
  const cek = seed32("manifest-cek");

  const headerObj = {
    protocolVersion: 1,
    chainId: CHAIN_ID,
    schemaName: "pf.manifest.v1",
    schemaId: SCHEMA_ID.CUSTOM,
    kind: CONTENT_KIND.DOCUMENT,
    visibility: VISIBILITY.PRIVATE,
    bodyEncoding: BODY_ENCODING.PROTOBUF,
    cipherSuite: CIPHER_SUITE.XWING_XCHACHA20_POLY1305,
    senderAccount: senderAddr,
    createdAtUnixMs: 1_750_000_000_500,
  };
  const headerBytes = encodeMessageHeader(headerObj);

  // Multi-chunk encrypted payload (2.2 MiB split across 3 <= 1 MiB blocks)
  const payload = randomBytes(2_300_000);
  const { manifest, manifestBytes, blocks } = await splitManifestChunks(payload, {
    chainId: CHAIN_ID,
    headerBytes,
    mediaType: "application/octet-stream",
    innerSchemaName: "pf.document.v1",
    innerBodyEncoding: BODY_ENCODING.RAW_BYTES,
    cipherSuite: CIPHER_SUITE.XWING_XCHACHA20_POLY1305,
    cek,
  });
  assert.equal(blocks.length, 3);
  for (const blk of blocks) {
    assert.ok(blk.length <= MAX_SINGLE_ENVELOPE_BYTES);
  }
  assert.deepEqual(encodeManifest(decodeManifest(manifestBytes)), manifestBytes);

  // Seal manifest inside an Option D PRIVATE envelope with POINTER_TARGET.MANIFEST
  const sealedManifest = await sealEnvelope({
    header: headerObj,
    bodyPlaintext: manifestBytes,
    recipients: [{ xwingPublicKey: bobKem.publicKey }],
    signerPublicKey: sender.publicKey,
    signerSecretKey: sender.secretKey,
    pointerTarget: POINTER_TARGET.MANIFEST,
    cek,
  });
  assert.equal(sealedManifest.pointer.target, POINTER_TARGET.MANIFEST);
  assert.equal((sealedManifest.pointer.flags & POINTER_FLAG.MULTIPART) !== 0, true);

  const openedManifestEnv = await openEnvelope(sealedManifest.rawEnvelopeBytes, {
    expectedChainId: CHAIN_ID,
    expectedSenderPubkeyHex: sender.publicKeyHex,
    recipientXWingPublicKey: bobKem.publicKey,
    recipientXWingSecretKey: bobKem.secretKey,
    requireCekCommitment: true,
  });
  const recovered = await assembleManifestChunks(openedManifestEnv.plaintextBytes, blocks, {
    chainId: CHAIN_ID,
    headerBytes: openedManifestEnv.verified.envelope.headerBytes,
    cek: openedManifestEnv.cek,
  });
  assert.deepEqual(recovered, payload);

  // Tampering a single byte in chunk 1 fails zero-trust CID verification
  const tamperedBlocks = blocks.map((b) => Buffer.from(b));
  tamperedBlocks[1][10] ^= 0x01;
  await assert.rejects(
    () => assembleManifestChunks(manifestBytes, tamperedBlocks, { chainId: CHAIN_ID, headerBytes, cek }),
    /manifest_chunk_cid_mismatch:1/
  );

  // Swapping chunk 0 and chunk 1 (even if attacker updates chunk CIDs & nonces in manifest!) fails chunk-index-bound AAD!
  const swappedManifest = decodeManifest(manifestBytes);
  const c0 = swappedManifest.chunks[0];
  const c1 = swappedManifest.chunks[1];
  swappedManifest.chunks[0] = { chunkIndex: 0, cid: c1.cid, aeadNonce: c1.aeadNonce };
  swappedManifest.chunks[1] = { chunkIndex: 1, cid: c0.cid, aeadNonce: c0.aeadNonce };
  await assert.rejects(
    () => assembleManifestChunks(swappedManifest, [blocks[1], blocks[0], blocks[2]], { chainId: CHAIN_ID, headerBytes, cek }),
    /manifest_chunk_aead_decrypt_failed:0/
  );

  // Exceeding 16 MiB limit or 1 MiB chunk limit is rejected
  await assert.rejects(
    () => splitManifestChunks(Buffer.alloc(MAX_MANIFEST_PLAINTEXT_BYTES + 1), {
      chainId: CHAIN_ID,
      headerBytes,
      cipherSuite: CIPHER_SUITE.NONE,
    }),
    /manifest_payload_exceeds_16mib/
  );
  await assert.rejects(
    () => splitManifestChunks(Buffer.from("small"), {
      chainId: CHAIN_ID,
      headerBytes,
      cipherSuite: CIPHER_SUITE.XWING_XCHACHA20_POLY1305,
      cek,
      chunkSizeBytes: MAX_SINGLE_ENVELOPE_BYTES - AEAD_TAG_BYTES + 1,
    }),
    /manifest_chunk_size_exceeds_limit/
  );

  // Unencrypted (PUBLIC) manifest round-trip
  const pubPayload = Buffer.from("chunk-a-chunk-b-chunk-c");
  const pubSplit = await splitManifestChunks(pubPayload, {
    chainId: CHAIN_ID,
    headerBytes,
    cipherSuite: CIPHER_SUITE.NONE,
    chunkSizeBytes: 8,
  });
  assert.equal(pubSplit.blocks.length, 3);
  const pubAssembled = await assembleManifestChunks(pubSplit.manifestBytes, pubSplit.blocks, {
    chainId: CHAIN_ID,
    headerBytes,
  });
  assert.deepEqual(pubAssembled, pubPayload);
});

test("shared/l1-message-protocol.js browser-safe primitives match server/l1/message-protocol.js byte-for-byte", () => {
  const cek = seed32("parity-cek");
  const ss = seed32("parity-ss");
  const hdrBytes = encodeMessageHeader({
    protocolVersion: 1,
    chainId: CHAIN_ID,
    senderAccount: optionDAddr("parity"),
  });
  const serverAad = computeMessageAadContext({ chainId: CHAIN_ID, headerBytes: hdrBytes, chunkIndex: 3 });
  const sharedAad = sharedCodec.computeMessageAadContextBytes({ chainId: CHAIN_ID, headerBytes: hdrBytes, chunkIndex: 3 });
  assert.deepEqual(Buffer.from(sharedAad), serverAad);

  assert.deepEqual(Buffer.from(sharedCodec.computeCekCommitmentBytes(cek, sharedAad)), computeCekCommitment(cek, serverAad));
  assert.deepEqual(Buffer.from(sharedCodec.computeSealedRecipientTagBytes(ss, sharedAad)), computeSealedRecipientTag(ss, serverAad));
  assert.equal(sharedCodec.computeRawCidV1Bytes(hdrBytes).multibaseCid, computeRawCidV1(hdrBytes).multibaseCid);
  assert.equal(sharedCodec.AEAD_KEY_BYTES, AEAD_KEY_BYTES);
  assert.equal(sharedCodec.AEAD_NONCE_BYTES, AEAD_NONCE_BYTES);
  assert.deepEqual(Buffer.from(sharedCodec.computeRecipientKeyIdBytes(seed32("xwing-pk"))), computeRecipientKeyId(seed32("xwing-pk")));
});
