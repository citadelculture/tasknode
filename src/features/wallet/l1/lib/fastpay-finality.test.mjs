import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { ownedTransferV3SigningBytes, fastpayTransferOrderDigestV3 } from '../../../../../server/l1/fastpay-order.js';
import * as wasm from '../wasm/postfiat_wallet_wasm.js';
import { CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION } from './utils.js';
import { executeFastPayTransfer, retryFastPayApply, fastpayQuorumThreshold } from './fastpay.js';
import { pendingTransfers, transferSigningBytes } from './fastpay-finality.js';

wasm.initSync({ module: await readFile(new URL('../wasm/postfiat_wallet_wasm_bg.wasm', import.meta.url)) });
const wallet = wasm.root_wallet_keygen(CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION, '11'.repeat(32), '22'.repeat(32));
const legacyKeys = Array.from({ length: 25 }, () => ml_dsa65.keygen());
const hex = value => Buffer.from(value).toString('hex');
const domain = { schema: 'postfiat-owned-certificate-domain-v3', chain_id: CHAIN_ID, genesis_hash: GENESIS_HASH,
  protocol_version: PROTOCOL_VERSION, registry_id: 'ab'.repeat(48) };
const owner = wallet.everyday_public_key_hex;
const ok = result => ({ ok: true, result });
const u64 = value => { const buf = Buffer.alloc(8); buf.writeBigUInt64LE(BigInt(value)); return buf; };
const text = value => Buffer.concat([u64(Buffer.byteLength(value)), Buffer.from(value)]);

// FastPayApplyAckV1 test encoder, checked by the bundled Rust WASM verifier.
function signedAck(order, digest, index, algorithm, keys) {
  const ack = { schema: 'postfiat-fastpay-apply-ack-v1', domain, committee_epoch: 1, lock_id: order.recovery.lock_id,
    order_digest: fastpayTransferOrderDigestV3(order), certificate_digest: digest, terminal_state_digest: 'ef'.repeat(48),
    validator_id: 'v' + index };
  const protocol = Buffer.alloc(4); protocol.writeUInt32LE(domain.protocol_version);
  const bytes = Buffer.concat([Buffer.from('postfiat.fastpay.apply-ack.v1\0'), ...[
    ack.schema, domain.schema, domain.chain_id, domain.genesis_hash, domain.registry_id, ack.lock_id, ack.order_digest,
    digest, ack.terminal_state_digest, ack.validator_id,
  ].map(text), protocol, u64(ack.committee_epoch)]);
  ack.signature_hex = hex(algorithm.sign(bytes, keys[index].secretKey, { context: Buffer.from('postfiat-l1-v2/fastpay-apply-ack/v1') }));
  return ack;
}

function fixture({ size = 6, algorithm = ml_dsa65, durable = true, badVotes = false, badEnqueue = false, modifyAcks, wait } = {}) {
  const keys = algorithm === ml_dsa65 ? legacyKeys : Array.from({ length: size }, () => algorithm.keygen());
  const members = keys.map(({ publicKey }, i) => ({ validator_id: 'v' + i, public_key_hex: hex(publicKey) }));
  const rows = new Map(), applies = [], signs = [];
  const storage = { get length() { return rows.size; }, key: i => Array.from(rows.keys())[i],
    setItem: (k, v) => rows.set(k, v), getItem: k => rows.get(k), removeItem: k => rows.delete(k) };
  const call = async (method, params, timeout) => {
    if (method === 'owned_recovery_capabilities') return ok({ domain, committee_epoch: 1, current_height: 150,
      expires_at_height: 160, recovery_closes_at_height: 170, ...(durable ? { durable_enqueue: true } : {}) });
    if (method === 'fastpay_recovery_committee') return ok({ active: true, committee_epoch: 1, validators: members.slice(0, size) });
    if (method === 'fastpay_fee_quote') return ok({ minimum_fee: 0 });
    if (method === 'owned_sign_v3') {
      signs.push(params);
      const { order } = JSON.parse(params.order_json);
      const index = Number(params.validator_id.slice(1));
      const bytes = ownedTransferV3SigningBytes(order);
      const signature = algorithm.sign(bytes, keys[index].secretKey, { context: Buffer.from('postfiat-l1-v2/owned-transfer/v3') });
      if (badVotes && index === 4) signature[0] ^= 1;
      return ok({ validator_id: badVotes && index === 5 ? 'v0' : params.validator_id, signature_hex: hex(signature) });
    }
    assert.equal(method, 'owned_apply_v3');
    applies.push(params);
    if (!durable) return ok({ applied: true });
    assert.equal(timeout, 15000);
    const digest = wasm.wallet_fastpay_transfer_certificate_digest(params.cert_json);
    assert.deepEqual(pendingTransfers(owner, storage), [digest]);
    assert.equal([...rows.values()][0], params.cert_json);
    if (params.return_on_durable_enqueue) {
      return ok({ durable_enqueued: true, certificate_digest: badEnqueue ? 'aa'.repeat(48) : digest });
    }
    if (wait) await wait();
    const { order } = JSON.parse(params.cert_json);
    const acks = Array.from({ length: fastpayQuorumThreshold(size) }, (_, i) => signedAck(order, digest, i, algorithm, keys));
    modifyAcks?.(acks);
    return ok({ applied: true, certificate_digest: digest, apply_acknowledgements: acks });
  };
  const args = { wasm, storage, call, certificateFinalityMode: true, ownerPublicKeyHex: owner, recipientPubkeyHex: owner,
    ownedObjects: [{ id: '12'.repeat(32), version: 1, value: '10000000', asset: 'PFT' }],
    amountAtoms: 1000000n, everydayBackup: wallet.everyday_backup_json, memo: { ptrV5DataHex: 'abcd' } };
  return { args, rows, applies, signs, keys, send: () => executeFastPayTransfer(args) };
}

for (const size of [6, 25]) {
  test('durable transfer and signed apply quorum ' + (size === 6 ? 'five of six' : 'seventeen of twenty-five'), async () => {
    let resume;
    const pending = new Promise(resolve => { resume = resolve; });
    const f = fixture({ size, wait: () => pending });
    const result = await f.send();
    assert.equal(result.status, 'certified');
    assert.equal(result.votes.length, size === 6 ? 5 : 17);
    assert.equal(f.signs.length, size);
    assert.deepEqual(Buffer.from(transferSigningBytes(result.certificate.order)), ownedTransferV3SigningBytes(result.certificate.order));
    assert.equal(f.rows.size, 1);
    assert.deepEqual(pendingTransfers('other', f.args.storage), []);
    assert.equal(f.applies[0].return_on_durable_enqueue, true);
    assert.deepEqual(f.applies[1], { cert_json: f.applies[0].cert_json });
    resume();
    assert.equal((await result.applyCompletion).status, 'applied');
    assert.equal(f.rows.size, 0);
  });
}

test('forged vote and substituted voter leave four of six', async () => {
  const f = fixture({ badVotes: true });
  await assert.rejects(f.send, /4\/5 validator votes/);
  assert.equal(f.applies.length, 0);
  assert.equal(f.rows.size, 0);
});
test('ambiguous enqueue retains recovery without announcing finality', async () => {
  const f = fixture({ badEnqueue: true });
  const result = await f.send();
  assert.equal(result.status, 'stalled');
  assert.equal(f.applies.length, 1);
  assert.equal(f.rows.size, 1);
});
test('local storage failure blocks enqueue', async () => {
  const f = fixture();
  f.args.storage.setItem = () => { throw Error('quota'); };
  await assert.rejects(f.send, /Could not save/);
  assert.equal(f.signs.length, 0);
  assert.equal(f.applies.length, 0);
});
test('stalled recovery survives reload and retries identical bytes without another vote', async () => {
  let offline = true;
  const f = fixture({ wait: () => { if (offline) throw Error('disconnected'); } });
  const result = await f.send();
  assert.equal((await result.applyCompletion).status, 'stalled');
  const [txId] = pendingTransfers(owner, f.args.storage);
  offline = false;
  const resumed = await retryFastPayApply({ ...f.args, txId });
  assert.equal(resumed.status, 'applied');
  assert.equal(f.signs.length, 6);
  assert.equal(f.applies.length, 3);
  assert.equal(new Set(f.applies.map(p => p.cert_json)).size, 1);
  assert.equal(f.rows.size, 0);
});
for (const [name, modifyAcks] of [
  ['duplicate signer', acks => { acks[4] = acks[0]; }],
  ['forged signature', acks => { acks[4].signature_hex = '00'.repeat(3309); }],
  ['wrong certificate', acks => { acks[4].certificate_digest = 'ff'.repeat(48); }],
  ['short quorum', acks => acks.pop()],
]) {
  test('signed apply quorum rejects ' + name, async () => {
    const f = fixture({ modifyAcks });
    const result = await f.send();
    assert.equal((await result.applyCompletion).status, 'stalled');
    assert.equal(f.rows.size, 1);
  });
}
test('older proxy receives only standard two-round apply', async () => {
  const f = fixture({ durable: false });
  assert.equal((await f.send()).status, 'finalized');
  assert.equal(f.applies.length, 1);
  assert.deepEqual(Object.keys(f.applies[0]), ['cert_json']);
  assert.equal(f.rows.size, 0);
});

test('an apply that never answers stalls after 15 seconds and keeps its certificate', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture({ wait: () => new Promise(() => {}) });
  const result = await f.send();
  assert.equal(result.status, 'certified');
  t.mock.timers.tick(15000);
  assert.equal((await result.applyCompletion).status, 'stalled');
  assert.equal(f.rows.size, 1);
});

test('recovery rejects tampered local bytes before replay', async () => {
  const f = fixture({ badEnqueue: true });
  const { txId } = await f.send();
  const [[key, value]] = f.rows;
  const cert = JSON.parse(value);
  cert.votes[0] = cert.votes[1];
  f.rows.set(key, JSON.stringify(cert));
  await assert.rejects(retryFastPayApply({ ...f.args, txId }));
  assert.equal(f.applies.length, 1);
  assert.equal(f.rows.size, 1);
});

test('disabled certificate mode ignores durable advertisement', async () => {
  const f = fixture();
  f.args.certificateFinalityMode = false;
  const original = f.args.call;
  f.args.call = async (method, params) => {
    if (method !== 'owned_apply_v3') return original(method, params);
    assert.deepEqual(Object.keys(params), ['cert_json']);
    return ok({ applied: true });
  };
  assert.equal((await f.send()).status, 'finalized');
  assert.equal(f.rows.size, 0);
});

test('17 ML-DSA-87 votes survive durable enqueue and signed apply acknowledgement checks', async () => {
  const f = fixture({ size: 25, algorithm: ml_dsa87 });
  const result = await f.send();
  assert.equal(result.status, 'certified');
  assert.equal(result.votes.length, 17);
  assert.ok(Buffer.byteLength(f.applies[0].cert_json) > 131_072);
  assert.equal((await result.applyCompletion).status, 'applied');
  assert.equal(f.rows.size, 0);
});

test('recovery accepts all 25 distinct, verified votes for a 17-vote threshold', async () => {
  const f = fixture({ size: 25, algorithm: ml_dsa87, badEnqueue: true });
  const { txId, certificate } = await f.send();
  const [[key]] = f.rows;
  const bytes = transferSigningBytes(certificate.order);
  certificate.votes = f.keys.map((key, index) => ({
    validator_id: 'v' + index,
    signature_hex: hex(ml_dsa87.sign(bytes, key.secretKey, { context: Buffer.from('postfiat-l1-v2/owned-transfer/v3') })),
  }));
  const json = JSON.stringify(certificate);
  const digest = wasm.wallet_fastpay_transfer_certificate_digest(json);
  f.rows.delete(key);
  f.rows.set(key.replace(txId, digest), json);
  const resumed = await retryFastPayApply({ ...f.args, txId: digest });
  assert.equal(resumed.status, 'applied');
  assert.equal(f.applies.at(-1).cert_json, json);
});
