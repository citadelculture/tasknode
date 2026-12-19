import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  FASTPAY_DEFAULT_QUORUM,
  OWNED_DEPOSIT_DEFAULT_FEE_ATOMS,
  FASTPAY_MAX_COMMITTEE_SIZE,
  FASTPAY_MAX_INPUTS,
  FASTPAY_MAX_PAYLOAD_BYTES,
  MAX_CERT_JSON_BYTES,
  FASTPAY_PF_PTR_V5_MEMO_FORMAT,
  FASTPAY_PF_PTR_V5_MEMO_TYPE,
  FastPayQuorumError,
  aggregateFastPayBalances,
  assertFastPayPayloadBound,
  buildFastPayMerge,
  buildFastPayTransfer,
  buildPfPtrV5Memo,
  buildUnwrapFromFastPay,
  buildWrapToFastPay,
  executeFastPayMerge,
  executeFastPayTransfer,
  executeUnwrapFromFastPay,
  executeWrapToFastPay,
  fastpayMinimumFeeAtoms,
  fastpayQuorumThreshold,
  fetchOwnedObjects,
  quoteFastPayTransfer,
  selectOwnedInputs,
  validateCommitteeAndCapabilities,
  waitForAccountSync,
} from './fastpay.js';
import { CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION } from './utils.js';
import * as wasmModule from '../wasm/postfiat_wallet_wasm.js';

const wasmBytes = await readFile(new URL('../wasm/postfiat_wallet_wasm_bg.wasm', import.meta.url));
wasmModule.initSync({ module: wasmBytes });

function deriveHex(label, bytes = 32) {
  const out = [];
  for (let i = 0; out.join('').length < bytes * 2; i++) {
    out.push(createHash('sha256').update(`${label}:${i}`).digest('hex'));
  }
  return out.join('').slice(0, bytes * 2);
}

function makeWallet(tag) {
  return wasmModule.root_wallet_keygen(
    CHAIN_ID,
    GENESIS_HASH,
    PROTOCOL_VERSION,
    deriveHex(`root:${tag}`, 32),
    deriveHex(`everyday:${tag}`, 32),
  );
}

const alice = makeWallet('alice-fastpay-test');
const bob = makeWallet('bob-fastpay-test');

function makeDomainAndRecovery() {
  return {
    domain: {
      schema: 'postfiat-owned-certificate-domain-v2',
      chain_id: CHAIN_ID,
      genesis_hash: GENESIS_HASH,
      protocol_version: PROTOCOL_VERSION,
      registry_id: deriveHex('registry', 48),
    },
    recovery: {
      schema: 'postfiat-fastpay-order-recovery-v1',
      committee_epoch: 1,
      lock_id: '00'.repeat(48),
      valid_from_height: 100,
      expires_at_height: 200,
      recovery_closes_at_height: 300,
    },
  };
}

function makeCommittee(count = 7) {
  return {
    committee_epoch: 1,
    validators: Array.from({ length: count }, (_, idx) => ({
      validator_id: `validator-${idx}`,
      public_key_hex: deriveHex(`val-pk-${idx}`, 32),
    })),
  };
}

function makeOwnedObject(tag, valueAtoms, version = 0) {
  return {
    id: deriveHex(`obj:${tag}`, 32),
    version,
    value: String(valueAtoms),
    asset: 'PFT',
  };
}

test('FastPay v3 bounds: committee quorum, fee floor schedule, and 131,072 B payload cap', () => {
  assert.equal(FASTPAY_MAX_COMMITTEE_SIZE, 25);
  assert.equal(FASTPAY_DEFAULT_QUORUM, 17);
  assert.equal(FASTPAY_MAX_INPUTS, 64);
  assert.equal(MAX_CERT_JSON_BYTES, 512 * 1024);
  assert.equal(FASTPAY_MAX_PAYLOAD_BYTES, 131_072);

  assert.equal(fastpayQuorumThreshold(7), 5);
  assert.equal(fastpayQuorumThreshold(6), 5);
  assert.equal(fastpayQuorumThreshold(5), 4);
  assert.equal(fastpayQuorumThreshold(4), 3);
  assert.equal(fastpayQuorumThreshold(1), 1);
  assert.throws(() => fastpayQuorumThreshold(0), RangeError);
  assert.throws(() => fastpayQuorumThreshold(26), RangeError);

  assert.ok(OWNED_DEPOSIT_DEFAULT_FEE_ATOMS >= 22n);
  assert.equal(fastpayQuorumThreshold(25), 17);

  assert.doesNotThrow(() => assertFastPayPayloadBound('x'.repeat(FASTPAY_MAX_PAYLOAD_BYTES)));
  assert.throws(() => assertFastPayPayloadBound('x'.repeat(FASTPAY_MAX_PAYLOAD_BYTES + 1)), /131072/);
});

test('balance aggregation computes unified PFT, pagination retry, and needsMerge above 64 objects', async () => {
  const objects = Array.from({ length: 65 }, (_, i) => makeOwnedObject(`frag-${i}`, 100_000n, i));
  const agg = aggregateFastPayBalances({ consensusAtoms: 5_000_000n, ownedObjects: objects });
  assert.equal(agg.consensusAtoms, 5_000_000n);
  assert.equal(agg.fastpayAtoms, 6_500_000n);
  assert.equal(agg.totalPftAtoms, 11_500_000n);
  assert.equal(agg.objectCount, 65);
  assert.equal(agg.needsMerge, true);

  const smallAgg = aggregateFastPayBalances({ consensusAtoms: 1_000_000n, ownedObjects: objects.slice(0, 64) });
  assert.equal(smallAgg.needsMerge, false);

  let callCount = 0;
  const paged = await fetchOwnedObjects(async (method, params) => {
    assert.equal(method, 'owned_objects');
    callCount += 1;
    if (callCount === 1) return { ok: true, result: { objects: objects.slice(0, 2), truncated: true, next_cursor: 'c1' } };
    if (callCount === 2) return { ok: false, error: { code: 'owned_objects_view_changed', message: 'view changed' } };
    if (!params.cursor) return { ok: true, result: { objects: objects.slice(0, 2), truncated: true, next_cursor: 'c2' } };
    return { ok: true, result: { objects: objects.slice(2, 4), truncated: false, next_cursor: null } };
  }, { ownerPublicKeyHex: alice.everyday_public_key_hex });
  assert.equal(paged.length, 4);
  assert.equal(callCount, 4);
});

test('64-input cap rejects fragmented covers and merges only the smallest 64 objects', () => {
  const fragments = Array.from({ length: 65 }, (_, i) => makeOwnedObject(`cap-${i}`, 100_000n + BigInt(i)));
  assert.throws(() => selectOwnedInputs(fragments, 6_450_000n), { code: 'fastpay_merge_required' });
  assert.throws(() => selectOwnedInputs(fragments, 9_999_999n), { code: 'fastpay_insufficient_balance' });
  assert.throws(() => selectOwnedInputs(fragments, 100_000n, { maxInputs: 65 }), RangeError);
  const mergePick = selectOwnedInputs(fragments, 0n, { strategy: 'merge' });
  assert.equal(mergePick.inputs.length, 64);
  assert.equal(mergePick.inputs[0].valueAtoms, 100_000n);
  assert.equal(mergePick.inputs[63].valueAtoms, 100_063n);
});

test('fee-schedule-v1 §4.3 cert and unwrap fixtures, quantum rounding, object growth and legacy floor', () => {
  const cert = { fullCertBytes: 48_577, quorumVotes: 5, inputs: 1, outputs: 1 };
  const unwrap = { ...cert, fullCertBytes: 44_696, operation: 'unwrap' };
  assert.equal(fastpayMinimumFeeAtoms(cert), 394n);
  assert.ok(fastpayMinimumFeeAtoms({ weightBytes: 4582, quorumVotes: 5 }) >= 394n);
  assert.equal(fastpayMinimumFeeAtoms({ ...cert, pruningActive: true }), 221n);
  assert.equal(fastpayMinimumFeeAtoms(unwrap), 356n);
  assert.equal(fastpayMinimumFeeAtoms({ ...unwrap, pruningActive: true }), 214n);
  assert.equal(fastpayMinimumFeeAtoms({ ...cert, outputs: 2 }), 1394n);
  assert.equal(fastpayMinimumFeeAtoms({ ...cert, fullCertBytes: 512 }), 300n);
  assert.equal(fastpayMinimumFeeAtoms({ ...cert, fullCertBytes: 513 }), 301n);
  assert.equal(fastpayMinimumFeeAtoms({ fullCertBytes: 153600, inputs: 64, outputs: 2 }), 854n);
  assert.equal(fastpayMinimumFeeAtoms({ ...cert, weightBytes: 512_000 }), 1026n);
  assert.throws(() => fastpayMinimumFeeAtoms({ ...cert, quorumVotes: 0 }), RangeError);
  assert.throws(() => fastpayMinimumFeeAtoms({ ...cert, outputs: 1n << 63n }), RangeError);
});

for (const [size, quorum] of [[6, 5], [7, 5], [25, 17]]) {
  test(`FastPay ${quorum}/${size} applies only at quorum, with full ML-DSA-87 vote sizes`, async () => {
    const { domain, recovery } = makeDomainAndRecovery();
    const capabilities = { domain, ...recovery, validator_count: size };
    const committee = makeCommittee(size);
    for (const v of committee.validators) v.public_key_hex = v.public_key_hex.padEnd(2592 * 2, 'a');
    assert.equal(validateCommitteeAndCapabilities({ committee, capabilities }).quorum, quorum);
    assert.throws(() => validateCommitteeAndCapabilities({ committee: { ...committee, committee_size: size - 1 }, capabilities }), /committee size/);
    assert.throws(() => validateCommitteeAndCapabilities({ committee: { ...committee, quorum: size + 1 }, capabilities }), /quorum/);
    if (size === 25) {
      assert.throws(() => validateCommitteeAndCapabilities({ committee: { ...committee, quorum: 5 }, capabilities }), /quorum/);
    }
    const inputs = size === 25 ? 64 : 1;
    let available = quorum - 1;
    let applies = 0;
    let requests = 0;
    const args = {
      ownerPublicKeyHex: alice.everyday_public_key_hex, recipientPubkeyHex: bob.everyday_public_key_hex,
      amountAtoms: BigInt(inputs) * 100_000n - 10_000n,
      ownedObjects: Array.from({ length: inputs }, (_, i) => makeOwnedObject(`v3-${i}`, 100_000n)),
      everydayBackup: alice.everyday_backup_json, wasm: wasmModule,
      call: async (method, params) => {
        if (method === 'owned_recovery_capabilities') return { ok: true, result: capabilities };
        if (method === 'fastpay_recovery_committee') return { ok: true, result: committee };
        if (method === 'fastpay_fee_quote') return { ok: true, result: { minimum_fee: 35 } };
        if (method === 'owned_sign_v3') {
          requests++;
          const index = Number(params.validator_id.split('-')[1]);
          return { ok: index < available, result: { validator_id: params.validator_id, signature_hex: 'ab'.repeat(4627) } };
        }
        assert.equal(method, 'owned_apply_v3');
        applies++;
        const cert = JSON.parse(params.cert_json);
        assert.equal(cert.votes.length, quorum);
        assert.equal(cert.order.inputs.length, inputs);
        const minimum = 25 + Math.ceil(Buffer.byteLength(params.cert_json) / 512) + 16 * quorum + inputs + (inputs === 1 ? 1000 : 0) + 193;
        assert.ok(cert.order.fee >= minimum);
        return { ok: true, result: { applied: true } };
      },
    };
    const review = await quoteFastPayTransfer(args);
    assert.equal(review.quorum, quorum);
    assert.equal(review.inputs, inputs);
    await assert.rejects(executeFastPayTransfer({ ...args, maxFeeAtoms: 1 }), /fee increased/);
    assert.equal(requests, 0);
    // A session that ends while the fee is re-read: the quote forgives the failed read, signing must not follow.
    let ended = false;
    await assert.rejects(executeFastPayTransfer({
      ...args,
      call: async (method, params) => {
        if (method === 'fastpay_fee_quote') { ended = true; throw new Error('L1 account session changed or locked'); }
        return args.call(method, params);
      },
      assertCurrent: () => { if (ended) throw new Error('L1 account session changed or locked'); },
    }), /session changed or locked/);
    assert.equal(requests, 0);
    await assert.rejects(executeFastPayTransfer(args), err => err instanceof FastPayQuorumError && err.quorum === quorum);
    assert.equal(applies, 0);
    available++;
    const result = await executeFastPayTransfer({ ...args, maxFeeAtoms: review.minimum_fee });
    assert.equal(String(result.feeAtoms), review.minimum_fee);
    assert.equal(result.votes.length, quorum);
    assert.equal(applies, 1);
    if (size === 25) {
      const oversizedSigner = {
        wallet_fastpay_transfer_lock_id: wasmModule.wallet_fastpay_transfer_lock_id,
        root_wallet_sign_everyday_tx: (...params) => ({
          ...wasmModule.root_wallet_sign_everyday_tx(...params),
          owner_signature_hex: 'ab'.repeat(48_000),
        }),
      };
      await assert.rejects(executeFastPayTransfer({ ...args, wasm: oversizedSigner }), /signed fee budget/);
      assert.equal(applies, 1, 'never submit a certificate above the signed budget');
    }
  });
}

test('25-validator merge and unwrap meter 64 inputs and 17 votes even without a fee quote', async () => {
  const { domain, recovery } = makeDomainAndRecovery();
  const committee = makeCommittee(25);
  const args = {
    ownerPublicKeyHex: alice.everyday_public_key_hex, everydayBackup: alice.everyday_backup_json, wasm: wasmModule,
    ownedObjects: Array.from({ length: 64 }, (_, i) => makeOwnedObject(`v3-batch-${i}`, 100_000n)),
    call: async (method, params) => {
      if (method === 'owned_recovery_capabilities') return { ok: true, result: { domain, ...recovery } };
      if (method === 'fastpay_recovery_committee') return { ok: true, result: committee };
      if (method === 'fastpay_fee_quote') throw new Error('quote unavailable');
      if (method.endsWith('_sign_v3')) {
        return { ok: true, result: { validator_id: params.validator_id, signature_hex: 'ab'.repeat(4627) } };
      }
      assert.match(method, /^owned_(unwrap_)?apply_v3$/);
      const cert = JSON.parse(params.cert_json);
      assert.equal(cert.order.inputs.length, 64);
      assert.equal(cert.votes.length, 17);
      const state = method === 'owned_unwrap_apply_v3' ? 162 : 193;
      assert.ok(cert.order.fee >= 25 + Math.ceil(Buffer.byteLength(params.cert_json) / 512) + 170 + 64 + state);
      return { ok: true, result: { applied: true } };
    },
  };
  const merge = await executeFastPayMerge(args);
  assert.equal(merge.mergedAtoms + merge.feeAtoms, 6_400_000n);
  const unwrap = await executeUnwrapFromFastPay({ ...args, toAddress: alice.address, amountAtoms: 6_350_000n });
  assert.equal(unwrap.amountAtoms + unwrap.changeAtoms + unwrap.feeAtoms, 6_400_000n);
});

test('buildWrapToFastPay, buildFastPayTransfer (with pf.ptr v5 memo), buildFastPayMerge, and buildUnwrapFromFastPay sign with real Option D ML-DSA-87 WASM', () => {
  const { domain, recovery } = makeDomainAndRecovery();

  const wrapped = buildWrapToFastPay({
    address: alice.address,
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    amountAtoms: 2_000_000n,
    sequence: 2,
    blockHeight: 150,
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(wrapped.family, 'owned-deposit');
  assert.equal(wrapped.method, 'mempool_submit_fastlane_primary_finality');
  assert.ok(wrapped.params.fastlane_primary_json);
  assert.ok(wrapped.bytes <= FASTPAY_MAX_PAYLOAD_BYTES);

  const memo = buildPfPtrV5Memo('0a2401551220' + deriveHex('cid', 16));
  assert.equal(memo.memo_type, FASTPAY_PF_PTR_V5_MEMO_TYPE);
  assert.equal(memo.memo_format, FASTPAY_PF_PTR_V5_MEMO_FORMAT);

  const objects = [makeOwnedObject('main', 5_000_000n, 2), makeOwnedObject('spare', 1_000_000n, 0)];
  const transfer = buildFastPayTransfer({
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    recipientPubkeyHex: bob.everyday_public_key_hex,
    amountAtoms: 1_500_000n,
    ownedObjects: objects,
    domain,
    recovery,
    memo,
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(transfer.family, 'fastpay-transfer');
  assert.equal(transfer.signedOrder.owner_pubkey_hex, alice.everyday_public_key_hex);
  assert.equal(transfer.order.outputs.length, 2);
  assert.equal(transfer.order.memos.length, 1);
  assert.equal(transfer.order.memos[0].memo_type, FASTPAY_PF_PTR_V5_MEMO_TYPE);
  assert.equal(BigInt(transfer.order.outputs[0].value) + BigInt(transfer.order.outputs[1].value) + transfer.feeAtoms, 5_000_000n);
  assert.ok(transfer.feeAtoms >= fastpayMinimumFeeAtoms({ weightBytes: 512, inputs: 1, outputs: 2 }));
  assert.ok(transfer.bytes <= FASTPAY_MAX_PAYLOAD_BYTES);

  const manyObjects = Array.from({ length: 65 }, (_, i) => makeOwnedObject(`m-${i}`, 250_000n, i));
  const merged = buildFastPayMerge({
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    ownedObjects: manyObjects,
    domain,
    recovery,
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(merged.inputs.length, 64);
  assert.equal(merged.order.outputs.length, 1);
  assert.equal(merged.order.outputs[0].owner_pubkey_hex, alice.everyday_public_key_hex);
  assert.equal(merged.mergedAtoms + merged.feeAtoms, 64n * 250_000n);
  assert.ok(merged.feeAtoms < 1_500n, 'merge creates zero net-new objects (no 1,000-atom growth surcharge)');

  const unwrapped = buildUnwrapFromFastPay({
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    toAddress: alice.address,
    amountAtoms: 1_000_000n,
    ownedObjects: objects,
    domain,
    recovery,
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(unwrapped.family, 'fastpay-unwrap');
  assert.equal(unwrapped.order.to_address, alice.address);
  assert.equal(unwrapped.signedOrder.owner_pubkey_hex, alice.everyday_public_key_hex);
  assert.ok(unwrapped.bytes <= FASTPAY_MAX_PAYLOAD_BYTES);
});

test('executors run wrap, transfer, merge, and unwrap end-to-end and fail closed on quorum shortfall', async () => {
  const { domain, recovery } = makeDomainAndRecovery();
  const committee = makeCommittee(7);
  assert.equal(validateCommitteeAndCapabilities({ committee, capabilities: { domain, ...recovery } }).quorum, 5);
  assert.throws(
    () => validateCommitteeAndCapabilities({ committee: makeCommittee(26), capabilities: { domain, ...recovery } }),
    /between 1 and 25/,
  );

  // 1. Wrap executor
  const wrapCalls = [];
  const wrapRes = await executeWrapToFastPay({
    call: async (method, params) => {
      wrapCalls.push({ method, params });
      if (method === 'account') return { ok: true, result: { account: { balance: '5000000', sequence: 3 } } };
      if (method === 'status') return { ok: true, result: { block_height: 150 } };
      if (method === 'mempool_submit_fastlane_primary_finality') {
        assert.ok(params.fastlane_primary_json);
        return { ok: true, result: { tx_id: 'wrap-tx-1', finality: { receipt: { tx_id: 'wrap-tx-1', accepted: true, code: 'owned_deposit_applied' } } } };
      }
      throw new Error(`unexpected ${method}`);
    },
    address: alice.address,
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    amountAtoms: 2_000_000n,
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(wrapRes.txId, 'wrap-tx-1');
  assert.equal(wrapRes.receipt.accepted, true);
  assert.equal(wrapRes.sequence, 4);

  // 2. Transfer executor with 5-of-7 quorum (2 validators fail, 5 succeed)
  const applied = [];
  const makeStubCall = ({ okVotes = 5, unwrapMode = false } = {}) => async (method, params) => {
    if (method === 'account') return { ok: true, result: { account: { root_authority: { everyday_public_key_hex: bob.everyday_public_key_hex } } } };
    if (method === 'owned_recovery_capabilities') return { ok: true, result: { domain, ...recovery } };
    if (method === 'fastpay_recovery_committee') return { ok: true, result: committee };
    if (method === 'fastpay_fee_quote') return { ok: true, result: { minimum_fee: 1050 } };
    if (method === (unwrapMode ? 'owned_unwrap_sign_v3' : 'owned_sign_v3')) {
      const idx = Number(String(params.validator_id).split('-')[1]);
      if (idx < okVotes) return { ok: true, result: { validator_id: params.validator_id, signature_hex: deriveHex(`vote-${idx}`, 32) } };
      return { ok: false, error: { code: 'validator_offline', message: 'offline' } };
    }
    if (method === (unwrapMode ? 'owned_unwrap_apply_v3' : 'owned_apply_v3')) {
      applied.push({ method, cert: JSON.parse(params.cert_json) });
      return { ok: true, result: { applied: true, acks: okVotes } };
    }
    throw new Error(`unexpected ${method}`);
  };

  const transferRes = await executeFastPayTransfer({
    call: makeStubCall({ okVotes: 5 }),
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    recipientAddress: bob.address,
    amountAtoms: 1_000_000n,
    ownedObjects: [makeOwnedObject('tx-in', 3_000_000n, 1)],
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(transferRes.status, 'finalized');
  assert.equal(transferRes.votes.length, 5);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].method, 'owned_apply_v3');

  // 3. Quorum failure: only 4 of 7 votes (< q = 5) throws FastPayQuorumError and NEVER calls owned_apply_v3
  const appliedBeforeFail = applied.length;
  await assert.rejects(
    executeFastPayTransfer({
      call: makeStubCall({ okVotes: 4 }),
      ownerPublicKeyHex: alice.everyday_public_key_hex,
      recipientAddress: bob.address,
      amountAtoms: 1_000_000n,
      ownedObjects: [makeOwnedObject('tx-fail', 3_000_000n, 1)],
      everydayBackup: alice.everyday_backup_json,
      keyEpoch: 1,
      wasm: wasmModule,
    }),
    error => error instanceof FastPayQuorumError && error.votes.length === 4 && error.quorum === 5 && error.failures.length === 3,
  );
  assert.equal(applied.length, appliedBeforeFail, 'owned_apply_v3 must not be called without quorum');

  // 4. Merge executor
  const mergeRes = await executeFastPayMerge({
    call: makeStubCall({ okVotes: 6 }),
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    ownedObjects: Array.from({ length: 17 }, (_, i) => makeOwnedObject(`mg-${i}`, 200_000n, i)),
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(mergeRes.mergedCount, 17);
  assert.equal(mergeRes.votes.length, 5);

  // 5. Unwrap executor
  const unwrapRes = await executeUnwrapFromFastPay({
    call: makeStubCall({ okVotes: 5, unwrapMode: true }),
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    toAddress: alice.address,
    amountAtoms: 1_000_000n,
    ownedObjects: [makeOwnedObject('uw-in', 2_000_000n, 1)],
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(unwrapRes.status, 'finalized');
  assert.equal(applied.at(-1).method, 'owned_unwrap_apply_v3');
});

test('live postfiat-testnet-1 nested committee and policy-derived capabilities validate and run transfer + unwrap + wrap receipt polling', async () => {
  const registryId = deriveHex('live-registry', 48);
  const liveCommittee = {
    active: true,
    chain_id: CHAIN_ID,
    genesis_hash: GENESIS_HASH,
    protocol_version: PROTOCOL_VERSION,
    height: 2238,
    schema: 'postfiat-fastpay-recovery-committee-v1',
    committee: {
      schema: 'postfiat-fastpay-recovery-committee-v2',
      chain_id: CHAIN_ID,
      genesis_hash: GENESIS_HASH,
      protocol_version: PROTOCOL_VERSION,
      committee_epoch: 1,
      quorum: 5,
      registry_root: registryId,
      valid_from_height: 1524,
      new_orders_through_height: 501524,
      validators: Array.from({ length: 6 }, (_, idx) => ({
        validator_id: `validator-${idx}`,
        algorithm_id: 'ML-DSA-87',
        public_key_hex: deriveHex(`live-val-pk-${idx}`, 32),
      })),
    },
    policy: {
      schema: 'postfiat-fastpay-recovery-policy-v1',
      activation_height: 1524,
      max_validity_blocks: 10,
      max_recovery_blocks: 10,
    },
  };
  const liveCapabilities = {
    schema: 'postfiat-fastpay-recovery-capabilities-v1',
    committee_epoch: 1,
    current_height: 2238,
    quorum: 5,
    validator_count: 6,
    domain: {
      schema: 'postfiat-owned-certificate-domain-v3',
      chain_id: CHAIN_ID,
      genesis_hash: GENESIS_HASH,
      protocol_version: PROTOCOL_VERSION,
      registry_id: registryId,
    },
    policy: {
      schema: 'postfiat-fastpay-recovery-policy-v1',
      activation_height: 1524,
      max_validity_blocks: 10,
      max_recovery_blocks: 10,
    },
  };

  const validated = validateCommitteeAndCapabilities({ committee: liveCommittee, capabilities: liveCapabilities });
  assert.equal(validated.validators.length, 6);
  assert.equal(validated.quorum, 5);
  assert.equal(validated.recovery.committee_epoch, 1);
  assert.equal(validated.recovery.valid_from_height, 2238);
  assert.equal(validated.recovery.expires_at_height, 2248);
  assert.equal(validated.recovery.recovery_closes_at_height, 2258);

  assert.throws(
    () => validateCommitteeAndCapabilities({ committee: { ...liveCommittee, active: false }, capabilities: liveCapabilities }),
    /not active/,
  );
  assert.throws(
    () => validateCommitteeAndCapabilities({
      committee: { ...liveCommittee, committee: { ...liveCommittee.committee, registry_root: deriveHex('wrong-reg', 48) } },
      capabilities: liveCapabilities,
    }),
    /registry/,
  );
  assert.throws(
    () => validateCommitteeAndCapabilities({
      committee: liveCommittee,
      capabilities: { ...liveCapabilities, current_height: 1500 },
    }),
    /window is invalid/,
  );
  assert.throws(
    () => validateCommitteeAndCapabilities({
      committee: liveCommittee,
      capabilities: { ...liveCapabilities, expires_at_height: 2260, recovery_closes_at_height: 2270 },
    }),
    /window is invalid/,
  );

  const seenMethods = [];
  const liveStubCall = async (method, params) => {
    seenMethods.push(method);
    if (method === 'account') return { ok: true, result: { address: bob.address, public_key_hex: bob.everyday_public_key_hex, balance: 5000000, sequence: 2 } };
    if (method === 'owned_recovery_capabilities') return { ok: true, result: liveCapabilities };
    if (method === 'fastpay_recovery_committee') return { ok: true, result: liveCommittee };
    if (method === 'fastpay_fee_quote') return { ok: true, result: { minimum_fee: 0, fee_v1_active: false } };
    if (method === 'owned_sign_v3' || method === 'owned_unwrap_sign_v3') {
      const parsed = JSON.parse(params.order_json);
      assert.deepEqual(Object.keys(parsed).sort(), ['order', 'owner_pubkey_hex', 'owner_signature_hex']);
      assert.equal(parsed.order.recovery.expires_at_height, 2248);
      assert.equal(parsed.order.recovery.recovery_closes_at_height, 2258);
      return { ok: true, result: { validator_id: params.validator_id, signature_hex: deriveHex(`live-vote-${params.validator_id}`, 32) } };
    }
    if (method === 'owned_apply_v3' || method === 'owned_unwrap_apply_v3') {
      const cert = JSON.parse(params.cert_json);
      assert.equal(cert.votes.length, 5);
      return { ok: true, result: { certificate_final: true, certificate_id: deriveHex(`cert-${method}`, 48) } };
    }
    throw new Error(`unexpected ${method}`);
  };

  const txRes = await executeFastPayTransfer({
    call: liveStubCall,
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    recipientAddress: bob.address,
    amountAtoms: 25_000n,
    ownedObjects: [makeOwnedObject('live-tx', 50_000n, 1)],
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(txRes.status, 'finalized');
  assert.equal(txRes.votes.length, 5);
  assert.ok(seenMethods.includes('owned_sign_v3'));
  assert.ok(seenMethods.includes('owned_apply_v3'));

  const uwRes = await executeUnwrapFromFastPay({
    call: liveStubCall,
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    toAddress: alice.address,
    amountAtoms: 20_000n,
    ownedObjects: [makeOwnedObject('live-uw', 50_000n, 1)],
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(uwRes.status, 'finalized');
  assert.equal(uwRes.votes.length, 5);
  assert.ok(seenMethods.includes('owned_unwrap_sign_v3'));
  assert.ok(seenMethods.includes('owned_unwrap_apply_v3'));

  // Wrap without inline finality.receipt polls receipts and tolerates a transient failure.
  let pollAttempt = 0;
  let observedTimeout = null;
  const polledWrap = await executeWrapToFastPay({
    call: async (method, params, timeoutMs) => {
      if (method === 'account') return { ok: true, result: { address: alice.address, balance: 100_000, sequence: 1 } };
      if (method === 'status') return { ok: true, result: { block_height: 2238 } };
      if (method === 'mempool_submit_fastlane_primary_finality') {
        observedTimeout = timeoutMs;
        const payload = JSON.parse(params.fastlane_primary_json);
        assert.equal(payload.operation.kind, 'owned_deposit');
        return { ok: true, result: { tx_id: 'wrap-polled-1', block_height: 2239 } };
      }
      if (method === 'receipts') {
        pollAttempt += 1;
        if (pollAttempt === 1) throw new Error('transient replica lag');
        return { ok: true, result: [{ tx_id: 'wrap-polled-1', accepted: true, code: 'owned_deposit_applied' }] };
      }
      throw new Error(`unexpected ${method}`);
    },
    address: alice.address,
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    amountAtoms: 50_000n,
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(observedTimeout, 180_000);
  assert.equal(pollAttempt, 2);
  assert.equal(polledWrap.txId, 'wrap-polled-1');
  assert.equal(polledWrap.receipt.accepted, true);
  assert.equal(polledWrap.sequence, 2);

  // Strict cross-field consistency & safe-integer bounds
  assert.throws(
    () => validateCommitteeAndCapabilities({
      committee: liveCommittee,
      capabilities: { ...liveCapabilities, quorum: 6 },
    }),
    /quorum/,
  );
  assert.throws(
    () => validateCommitteeAndCapabilities({
      committee: liveCommittee,
      capabilities: { ...liveCapabilities, committee_epoch: 2 },
    }),
    /epoch/,
  );
  assert.throws(
    () => validateCommitteeAndCapabilities({
      committee: liveCommittee,
      capabilities: { ...liveCapabilities, validator_count: 5 },
    }),
    /validator count/,
  );
  assert.throws(
    () => validateCommitteeAndCapabilities({
      committee: {
        ...liveCommittee,
        committee: {
          ...liveCommittee.committee,
          validators: [liveCommittee.committee.validators[0], liveCommittee.committee.validators[0]],
        },
      },
      capabilities: { ...liveCapabilities, validator_count: 2 },
    }),
    /duplicate validator/,
  );
  assert.throws(
    () => validateCommitteeAndCapabilities({
      committee: liveCommittee,
      capabilities: { ...liveCapabilities, current_height: 501525 },
    }),
    /window is invalid/,
  );
  assert.throws(
    () => validateCommitteeAndCapabilities({
      committee: liveCommittee,
      capabilities: { ...liveCapabilities, current_height: Number.MAX_SAFE_INTEGER },
    }),
    /window is invalid/,
  );
  assert.throws(
    () => validateCommitteeAndCapabilities({
      committee: liveCommittee,
      capabilities: { ...liveCapabilities, policy: { ...liveCapabilities.policy, activation_height: -1 } },
    }),
    /window is invalid/,
  );

  // Early quorum resolves without waiting for a stalled 6th validator and rejects spoofed/malformed votes.
  let neverResolvedValidatorCalled = false;
  const earlyRes = await executeFastPayTransfer({
    call: async (method, params) => {
      if (method === 'owned_recovery_capabilities') return { ok: true, result: liveCapabilities };
      if (method === 'fastpay_recovery_committee') return { ok: true, result: liveCommittee };
      if (method === 'fastpay_fee_quote') return { ok: true, result: { minimum_fee: 0 } };
      if (method === 'owned_sign_v3') {
        if (params.validator_id === 'validator-5') {
          neverResolvedValidatorCalled = true;
          return new Promise(() => {});
        }
        return { ok: true, result: { validator_id: params.validator_id, signature_hex: deriveHex(`fast-${params.validator_id}`, 32) } };
      }
      if (method === 'owned_apply_v3') {
        return { ok: true, result: { certificate_final: true, certificate_id: deriveHex('early-cert', 48) } };
      }
      throw new Error(`unexpected ${method}`);
    },
    ownerPublicKeyHex: alice.everyday_public_key_hex,
    recipientPubkeyHex: bob.everyday_public_key_hex,
    amountAtoms: 10_000n,
    ownedObjects: [makeOwnedObject('early-tx', 50_000n, 1)],
    everydayBackup: alice.everyday_backup_json,
    keyEpoch: 1,
    wasm: wasmModule,
  });
  assert.equal(neverResolvedValidatorCalled, true);
  assert.equal(earlyRes.votes.length, 5);
});

test('waitForAccountSync waits for post-wrap sequence and post-unwrap balance, tolerates transient errors, and times out non-fatally', async () => {
  // 1. Post-wrap sequence sync: replica lags for 2 reads + 1 transient error, then catches up to sequence 4
  let wrapReads = 0;
  const syncedWrap = await waitForAccountSync({
    call: async method => {
      assert.equal(method, 'account');
      wrapReads += 1;
      if (wrapReads === 1) return { ok: true, result: { account: { balance: '4999000', sequence: 3 } } };
      if (wrapReads === 2) throw new Error('transient replica timeout');
      return { ok: true, result: { account: { balance: '2998000', sequence: 4 } } };
    },
    address: alice.address,
    predicate: account => Number(account?.sequence ?? 0) >= 4,
    timeoutMs: 1_000,
    intervalMs: 15,
  });
  assert.equal(syncedWrap, true);
  assert.equal(wrapReads, 3);

  // 2. Post-unwrap balance sync: ignores unrelated 1-atom credit, resolves when full unwrapped credit lands
  let unwrapReads = 0;
  const syncedUnwrap = await waitForAccountSync({
    call: async () => {
      unwrapReads += 1;
      const balance = unwrapReads === 1 ? '2998000' : unwrapReads === 2 ? '2998001' : '3998000';
      return { ok: true, result: { account: { balance, sequence: 4 } } };
    },
    address: alice.address,
    predicate: account => BigInt(account?.balance ?? 0) >= 2_998_000n + 1_000_000n,
    timeoutMs: 1_000,
    intervalMs: 15,
  });
  assert.equal(syncedUnwrap, true);
  assert.equal(unwrapReads, 3);

  // 3. Non-fatal timeout bounds even a hung underlying account read
  const startedHung = Date.now();
  const hungTimedOut = await waitForAccountSync({
    call: () => new Promise(() => {}),
    address: alice.address,
    predicate: () => true,
    timeoutMs: 50,
    intervalMs: 15,
  });
  assert.equal(hungTimedOut, false);
  assert.ok(Date.now() - startedHung < 500, 'waitForAccountSync must enforce timeoutMs against hung calls');

  // 4. Non-fatal timeout when replica stays behind
  let timeoutReads = 0;
  const timedOut = await waitForAccountSync({
    call: async () => {
      timeoutReads += 1;
      return { ok: true, result: { account: { balance: '4999000', sequence: 3 } } };
    },
    address: alice.address,
    predicate: account => Number(account?.sequence ?? 0) >= 4,
    timeoutMs: 45,
    intervalMs: 15,
  });
  assert.equal(timedOut, false);
  assert.ok(timeoutReads >= 2);

  // 5. Session lock / generation change aborts immediately instead of swallowing
  await assert.rejects(
    waitForAccountSync({
      call: async () => ({ ok: true, result: { account: { sequence: 3 } } }),
      address: alice.address,
      predicate: () => false,
      timeoutMs: 500,
      intervalMs: 15,
      assertCurrent: () => { throw new Error('L1 account session changed or locked'); },
    }),
    /session changed or locked/,
  );
});

test('17/25 unwrap signs only the order and transports the full certificate', async () => {
  const committee = makeCommittee(25);
  const { domain, recovery } = makeDomainAndRecovery();
  let appliedBytes = 0;
  const result = await executeUnwrapFromFastPay({
    wasm: wasmModule, everydayBackup: alice.everyday_backup_json,
    ownerPublicKeyHex: alice.everyday_public_key_hex, toAddress: alice.address,
    amountAtoms: 1_000_000n, ownedObjects: [makeOwnedObject('unwrap-25', 2_000_000n)],
    call: async (method, params) => {
      if (method === 'fastpay_recovery_committee') return { ok: true, result: committee };
      if (method === 'owned_recovery_capabilities') return { ok: true, result: { domain, ...recovery, validator_count: 25 } };
      if (method === 'fastpay_fee_quote') return { ok: true, result: { minimum_fee: 0 } };
      if (method === 'owned_unwrap_sign_v3') {
        assert.ok(Buffer.byteLength(params.order_json) <= FASTPAY_MAX_PAYLOAD_BYTES);
        return { ok: true, result: { validator_id: params.validator_id, signature_hex: 'ab'.repeat(4627) } };
      }
      assert.equal(method, 'owned_unwrap_apply_v3');
      appliedBytes = Buffer.byteLength(params.cert_json);
      return { ok: true, result: { applied: true } };
    },
  });
  assert.equal(result.votes.length, 17);
  assert.ok(appliedBytes > FASTPAY_MAX_PAYLOAD_BYTES && appliedBytes <= MAX_CERT_JSON_BYTES);
  assert.ok(result.feeAtoms >= fastpayMinimumFeeAtoms({ fullCertBytes: appliedBytes, quorumVotes: 17, operation: 'unwrap' }));
});
