import { MAX_CERT_JSON_BYTES } from '../../../../../shared/fastpay-protocol.js';
import { sha3_384 } from '@noble/hashes/sha3.js';
import { ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { assertNoCustodyMaterial } from './custody-boundary.js';
import { rpcResult } from './rpc-client.js';
import { CHAIN_ID, GENESIS_HASH } from './utils.js';

const encoder = new TextEncoder();
const utf8 = text => encoder.encode(text);
const voteContext = utf8('postfiat-l1-v2/owned-transfer/v3');
const digestPattern = /^[0-9a-f]{96}$/;
const applyTimeout = 15000;

function bytes(hex, length) {
  if (typeof hex !== 'string' || hex.length !== length * 2 || !/^[a-f0-9]+$/i.test(hex)) throw Error('Invalid FastPay signature or key');
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}
function number(value, size = 8, little = true) {
  if (!Number.isSafeInteger(value) || value < 0 || (size === 4 && value > 0xffffffff)) throw Error('Invalid FastPay signing integer');
  const out = new Uint8Array(size);
  if (size === 8) new DataView(out.buffer).setBigUint64(0, BigInt(value), little);
  else new DataView(out.buffer).setUint32(0, value, little);
  return out;
}
function text(value) {
  if (typeof value !== 'string') throw Error('Invalid FastPay signing text');
  const data = utf8(value);
  return concat(number(data.length), data);
}

// Browser equivalent of server/l1/fastpay-order.js ownedTransferV3SigningBytes.
// Bind the exact order and lock locally. Never trust proxy-supplied signing bytes.
export function transferSigningBytes({ domain: d, recovery: r, inputs, outputs, fee, nonce, memos = [] }) {
  const preimage = concat(
    utf8('postfiat.fastpay.transfer-lock-preimage.v1\0'),
    text(d.schema), text(d.chain_id), text(d.genesis_hash), number(d.protocol_version, 4), text(d.registry_id),
    number(r.committee_epoch), number(r.valid_from_height), number(r.expires_at_height), number(r.recovery_closes_at_height),
    number(inputs.length), ...inputs.flatMap(i => [text(i.id), number(i.version)]),
    number(outputs.length), ...outputs.flatMap(o => [text(o.owner_pubkey_hex), number(o.value), text(o.asset)]),
    number(fee), number(nonce), number(memos.length),
    ...memos.flatMap(m => [text(m.memo_type), text(m.memo_format), text(m.memo_data)]),
    utf8('postfiat.fastpay.owner-epoch.v1\0'), number(r.owner_key_epoch),
  );
  return concat(utf8('postfiat.owned-transfer.v3\0'), number(preimage.length), preimage, text(r.lock_id));
}

// Browser equivalent of server/l1/fastpay-order.js fastpayTransferOrderDigestV3. The chain files a FastPay payment
// under this digest: `tx` finds the payment by it, not by the certificate digest the wallet shows as the payment id.
export function transferOrderDigest(order) {
  const digest = sha3_384(concat(utf8('postfiat.fastpay.transfer-order.v3'), new Uint8Array(1), transferSigningBytes(order)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function voteVerifier(order, { validators }) {
  const message = transferSigningBytes(order);
  const unique = new Set(validators.map(v => v.publicKeyHex));
  if (unique.size !== validators.length) throw Error('Duplicate FastPay validator key');
  const keys = new Map(validators.map(({ validatorId, publicKeyHex }) => {
    const algorithm = publicKeyHex.length === ml_dsa87.lengths.publicKey * 2 ? ml_dsa87 : ml_dsa65;
    return [validatorId, { algorithm, key: bytes(publicKeyHex, algorithm.lengths.publicKey) }];
  }));
  return (id, signature) => {
    const member = keys.get(id);
    if (!member) return false;
    const { algorithm, key } = member;
    try { return algorithm.verify(bytes(signature, algorithm.lengths.signature), message, key, { context: voteContext }); }
    catch { return false; }
  };
}

const sameDomain = (a, b) => ['schema', 'chain_id', 'genesis_hash', 'protocol_version', 'registry_id']
  .every(name => a?.[name] === b[name]);

function appliedQuorum(result, { txId, order, context, wasm }) {
  const acks = result?.apply_acknowledgements;
  if (result?.applied !== true || result.certificate_digest !== txId || !Array.isArray(acks)
      || acks.length < context.quorum || acks.length > context.validators.length) return false;
  const keys = new Map(context.validators.map(v => [v.validatorId, v.publicKeyHex]));
  const seen = new Set();
  for (const ack of acks) {
    const id = ack?.validator_id;
    if (!keys.has(id) || seen.has(id) || ack.certificate_digest !== txId
        || ack.committee_epoch !== order.recovery.committee_epoch || ack.lock_id !== order.recovery.lock_id
        || !sameDomain(ack.domain, order.domain)
        || wasm.wallet_verify_fastpay_apply_ack(JSON.stringify(ack), keys.get(id)) !== true) return false;
    seen.add(id);
  }
  return seen.size >= context.quorum;
}

const prefix = owner => `fastpay:apply:v1:${CHAIN_ID}:${GENESIS_HASH}:${owner}:`;
// Check quota before asking any validator to lock the inputs. The real
// certificate is still written and read back before any proxy handoff.
export function checkRecoveryStorage(owner, maxLength, storage = globalThis.localStorage) {
  const key = prefix(owner) + 'probe-' + crypto.randomUUID();
  try {
    storage.setItem(key, '0'.repeat(maxLength));
    storage.removeItem(key);
  } catch {
    throw Error('Could not save a FastPay certificate. Check browser storage before sending.');
  }
}

export function pendingTransfers(owner, storage = globalThis.localStorage) {
  const start = prefix(owner);
  const ids = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(start) && digestPattern.test(key.slice(start.length))) ids.push(key.slice(start.length));
  }
  return ids;
}

async function applyRpc(call, params) {
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('FastPay apply timed out')), applyTimeout);
    });
    return rpcResult(await Promise.race([call('owned_apply_v3', params, applyTimeout), timeout]));
  } finally { clearTimeout(timer); }
}

async function waitForApply({ call, certJson, storage, key, txId, ...verification }) {
  try {
    const result = await applyRpc(call, { cert_json: certJson });
    if (!appliedQuorum(result, { txId, ...verification })) throw Error('Missing apply quorum');
    try { storage.removeItem(key); } catch { /* Replay remains safe if storage became read-only. */ }
    return { txId, status: 'applied', applyResult: result };
  } catch {
    return { txId, status: 'stalled' };
  }
}

export async function enqueueTransfer({ call, wasm, certificate, context, certJson, txId, storage = globalThis.localStorage }) {
  if (!digestPattern.test(txId)) throw Error('Invalid FastPay certificate digest');
  assertNoCustodyMaterial(certificate);
  const key = prefix(certificate.owner_pubkey_hex) + txId;
  try {
    storage.setItem(key, certJson);
    if (storage.getItem(key) !== certJson) throw Error();
  } catch {
    throw Error('Could not save the FastPay certificate. Do not send again. Check wallet recovery storage.');
  }
  try {
    const ack = await applyRpc(call, { cert_json: certJson, return_on_durable_enqueue: true });
    if (ack?.durable_enqueued !== true || ack.certificate_digest !== txId || ack.ok === false) throw Error('Unconfirmed enqueue');
    const applyCompletion = waitForApply({ call, wasm, certJson, context, storage, key, txId, order: certificate.order });
    return { status: 'certified', applyResult: ack, applyCompletion };
  } catch {
    return { status: 'stalled', txId };
  }
}

export async function replayTransfer({ call, wasm, context, ownerPublicKeyHex, txId, storage = globalThis.localStorage }) {
  const key = prefix(ownerPublicKeyHex) + txId;
  const certJson = storage.getItem(key);
  if (!digestPattern.test(txId) || !certJson || utf8(certJson).length > MAX_CERT_JSON_BYTES) throw Error('Missing saved FastPay certificate');
  assertNoCustodyMaterial(certJson);
  const { order, owner_pubkey_hex: owner, owner_signature_hex: signature, votes } = JSON.parse(certJson);
  if (owner !== ownerPublicKeyHex || !sameDomain(order.domain, context.domain)
      || order.recovery.committee_epoch !== context.recovery.committee_epoch
      || wasm.wallet_fastpay_transfer_certificate_digest(certJson) !== txId
      || wasm.wallet_fastpay_transfer_lock_id(JSON.stringify(order)) !== order.recovery.lock_id
      || !Array.isArray(votes) || votes.length < context.quorum || votes.length > context.validators.length
      || new Set(votes.map(v => v.validator_id)).size !== votes.length) throw Error('Saved FastPay certificate does not match this wallet or committee');
  const verify = voteVerifier(order, context);
  const ownerContext = concat(utf8('postfiat.account.everyday.v1/'), number(order.recovery.owner_key_epoch, 8, false), voteContext);
  if (!ml_dsa87.verify(bytes(signature, 4627), transferSigningBytes(order), bytes(owner, 2592), { context: ownerContext })
      || !votes.every(v => verify(v.validator_id, v.signature_hex))) throw Error('Invalid saved FastPay certificate');
  return waitForApply({ call, wasm, certJson, storage, key, txId, order, context });
}
