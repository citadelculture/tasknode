// Option D FastPay v3 client. Keep the signed order limit separate from RPC certificate JSON.
import { CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION, isValidAddress } from './utils.js';
import { rpcResult } from './rpc-client.js';
import { explicitReceipt, requireAccepted } from './tx-builder.js';

export const FASTPAY_MAX_COMMITTEE_SIZE = 25;
export const FASTPAY_DEFAULT_QUORUM = fastpayQuorumThreshold(FASTPAY_MAX_COMMITTEE_SIZE);
export const FASTPAY_MAX_INPUTS = 64;
export const FASTPAY_MAX_PAYLOAD_BYTES = 131_072;
export const FASTPAY_MIN_BASE_FEE_ATOMS = 25n;
export const FASTPAY_FEE_BYTE_QUANTUM = 512n;
export const FASTPAY_FEE_PER_BYTE_QUANTUM_ATOMS = 1n;
export const FASTPAY_FEE_PER_NEW_OBJECT_ATOMS = 1_000n;
export const FASTPAY_FEE_PER_INPUT_ATOMS = 1n;
export const FASTPAY_ASSET = 'PFT';
export const OWNED_DEPOSIT_DEFAULT_FEE_ATOMS = 1_000n;
export const FASTPAY_PF_PTR_V5_MEMO_TYPE = '70662e707472';
export const FASTPAY_PF_PTR_V5_MEMO_FORMAT = '7635';

const MAX_U64 = (1n << 64n) - 1n;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const encoder = new TextEncoder();

export class FastPayQuorumError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'FastPayQuorumError';
    this.code = details.code || 'fastpay_quorum_failed';
    this.votes = details.votes || [];
    this.quorum = details.quorum || 0;
    this.failures = details.failures || [];
    this.lockId = details.lockId || '';
  }
}

function toBigIntAtoms(value, label = 'amount', { allowZero = false } = {}) {
  if (typeof value === 'bigint') {
    if (value < 0n || (!allowZero && value === 0n) || value > MAX_U64) throw new RangeError(`${label} out of u64 range`);
    return value;
  }
  const str = String(value ?? '').trim();
  if (!/^(0|[1-9][0-9]*)$/.test(str)) throw new RangeError(`${label} must be an integer atom count`);
  const parsed = BigInt(str);
  if ((!allowZero && parsed === 0n) || parsed > MAX_U64) throw new RangeError(`${label} out of u64 range`);
  return parsed;
}

function safeNumberAtom(atoms, label = 'amount') {
  if (atoms < 0n || atoms > MAX_SAFE) throw new RangeError(`${label} exceeds safe integer range`);
  return Number(atoms);
}

function hexToByteArray(hex, expectedBytes = null, label = 'hex') {
  const clean = String(hex || '').trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(clean) || clean.length % 2 !== 0) throw new Error(`${label} must be valid hex`);
  if (expectedBytes !== null && clean.length !== expectedBytes * 2) throw new Error(`${label} must be ${expectedBytes} bytes`);
  const out = [];
  for (let i = 0; i < clean.length; i += 2) out.push(parseInt(clean.slice(i, i + 2), 16));
  return out;
}

function randomNonce32(provided = null) {
  if (Array.isArray(provided) && provided.length === 32 && provided.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
    return provided.slice();
  }
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes);
}

export function fastpayQuorumThreshold(committeeSize) {
  if (!Number.isInteger(committeeSize) || committeeSize < 1 || committeeSize > FASTPAY_MAX_COMMITTEE_SIZE) {
    throw new RangeError(`FastPay committee size must be between 1 and ${FASTPAY_MAX_COMMITTEE_SIZE}`);
  }
  return Math.floor((committeeSize * 2) / 3) + 1;
}

// fee-schedule-v1 §§3.2, 3.4, 4.2 (calibrated against 17/25 empirical measurements).
const FASTPAY_VOTE_FEE = 16n;
const FASTPAY_PRUNABLE_STATE_FEE = 20n;
const FASTPAY_CERT_STATE_FEE = 193n;
const FASTPAY_UNWRAP_STATE_FEE = 162n;

// Before signing, budget for hex-encoded ML-DSA-87 material, JSON framing and
// up to 255 escaped bytes per validator ID. The wallet emits at most two outputs.
const OWNER_OVERHEAD = 16_384;
const VOTE_OVERHEAD = 11_000;
const MAX_CERT_JSON_BYTES = FASTPAY_MAX_PAYLOAD_BYTES + VOTE_OVERHEAD * FASTPAY_MAX_COMMITTEE_SIZE;

export function fastpayMinimumFeeAtoms({
  weightBytes = 0, fullCertBytes = null, inputs = 1, outputs = 1,
  quorumVotes = FASTPAY_DEFAULT_QUORUM, operation = 'transfer', pruningActive = false,
} = {}) {
  const order = toBigIntAtoms(weightBytes, 'weightBytes', { allowZero: true });
  const votes = toBigIntAtoms(quorumVotes, 'quorumVotes');
  if (votes > BigInt(FASTPAY_MAX_COMMITTEE_SIZE)) throw new RangeError('Invalid FastPay quorum');
  const i = toBigIntAtoms(inputs, 'inputs', { allowZero: true });
  const o = toBigIntAtoms(outputs, 'outputs', { allowZero: true });
  // Legacy callers know only the order size. Pad for fee/change digits,
  // the owner signature and the entire quorum unless a full size is supplied.
  const orderBudget = 16_384n + 128n * i;
  const cert = fullCertBytes == null
    ? (order + 64n > orderBudget ? order + 64n : orderBudget) + BigInt(OWNER_OVERHEAD) + BigInt(VOTE_OVERHEAD) * votes
    : toBigIntAtoms(fullCertBytes, 'fullCertBytes', { allowZero: true });
  const byteFee = bytes => ((bytes + FASTPAY_FEE_BYTE_QUANTUM - 1n) / FASTPAY_FEE_BYTE_QUANTUM)
    * FASTPAY_FEE_PER_BYTE_QUANTUM_ATOMS;
  const unwrap = operation === 'unwrap';
  const newObjects = !unwrap && o > i ? o - i : 0n;
  const stateFee = pruningActive === true ? FASTPAY_PRUNABLE_STATE_FEE
    : unwrap ? FASTPAY_UNWRAP_STATE_FEE : FASTPAY_CERT_STATE_FEE;
  const legacy = byteFee(order);
  const schedule = byteFee(cert) + FASTPAY_VOTE_FEE * votes + stateFee;
  const total = FASTPAY_MIN_BASE_FEE_ATOMS + (legacy > schedule ? legacy : schedule)
    + newObjects * FASTPAY_FEE_PER_NEW_OBJECT_ATOMS + i * FASTPAY_FEE_PER_INPUT_ATOMS;
  if (total > MAX_U64) throw new RangeError('FastPay minimum fee exceeds u64');
  return total;
}

export function estimateFastPayFeeAtoms({
  inputs = 1, outputs = 1, quorumVotes = FASTPAY_DEFAULT_QUORUM,
  operation = 'transfer', order = null, quoteFeeAtoms = 0n,
} = {}) {
  const weightBytes = order ? estimateOrderWeightBytes(order) : 0;
  const floor = fastpayMinimumFeeAtoms({ weightBytes, inputs, outputs, quorumVotes, operation });
  const quote = toBigIntAtoms(quoteFeeAtoms, 'quoted fee', { allowZero: true });
  return floor > quote ? floor : quote;
}

export function assertFastPayPayloadBound(payload, label = 'FastPay payload') {
  return checkPayloadSize(payload, label, FASTPAY_MAX_PAYLOAD_BYTES);
}

function checkPayloadSize(payload, label, maxBytes) {
  const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const bytes = encoder.encode(json).length;
  if (bytes > maxBytes) {
    throw Object.assign(
      new Error(`${label} exceeds ${maxBytes} byte FastPay limit (${bytes} bytes)`),
      { code: 'fastpay_payload_too_large', bytes, maxBytes },
    );
  }
  return { json, bytes };
}

export function buildPfPtrV5Memo(memoDataHex) {
  const clean = String(memoDataHex || '').trim().toLowerCase();
  if (!clean || !/^[0-9a-f]+$/.test(clean) || clean.length % 2 !== 0 || clean.length > 512) {
    throw new Error('pf.ptr v5 memo data must be non-empty hex of at most 256 bytes');
  }
  return { memo_type: FASTPAY_PF_PTR_V5_MEMO_TYPE, memo_format: FASTPAY_PF_PTR_V5_MEMO_FORMAT, memo_data: clean };
}

function normalizeMemos(memo) {
  if (!memo) return [];
  if (Array.isArray(memo)) return memo.flatMap(normalizeMemos);
  if (typeof memo === 'string') return [buildPfPtrV5Memo(memo)];
  if (memo.ptrV5DataHex) return [buildPfPtrV5Memo(memo.ptrV5DataHex)];
  if (memo.memo_type && memo.memo_format && memo.memo_data) {
    return [{ memo_type: String(memo.memo_type), memo_format: String(memo.memo_format), memo_data: String(memo.memo_data) }];
  }
  throw new Error('Invalid FastPay memo format');
}

export function normalizeOwnedObjects(objects = []) {
  if (!Array.isArray(objects)) return [];
  const normalized = [];
  for (const obj of objects) {
    if (!obj || typeof obj !== 'object') continue;
    if ((obj.asset || FASTPAY_ASSET) !== FASTPAY_ASSET) continue;
    if (!obj.id || obj.version === undefined || obj.version === null) continue;
    let valueAtoms;
    try { valueAtoms = toBigIntAtoms(obj.value ?? obj.value_atoms ?? 0, 'object value', { allowZero: true }); }
    catch { continue; }
    if (valueAtoms <= 0n) continue;
    normalized.push({
      id: String(obj.id),
      version: Number(obj.version),
      value: valueAtoms.toString(),
      valueAtoms,
      asset: FASTPAY_ASSET,
    });
  }
  return normalized;
}

export function aggregateFastPayBalances({ consensusAtoms = 0n, ownedObjects = [] } = {}) {
  const consensus = toBigIntAtoms(consensusAtoms, 'consensusAtoms', { allowZero: true });
  const normalized = normalizeOwnedObjects(ownedObjects);
  const fastpay = normalized.reduce((sum, obj) => sum + obj.valueAtoms, 0n);
  return {
    consensusAtoms: consensus,
    fastpayAtoms: fastpay,
    totalPftAtoms: consensus + fastpay,
    ownedObjects: normalized,
    objectCount: normalized.length,
    needsMerge: normalized.length > FASTPAY_MAX_INPUTS,
  };
}

export function selectOwnedInputs(ownedObjects, requiredAtoms = 0n, { maxInputs = FASTPAY_MAX_INPUTS, strategy = 'cover' } = {}) {
  if (!Number.isInteger(maxInputs) || maxInputs < 1 || maxInputs > FASTPAY_MAX_INPUTS) {
    throw new RangeError(`FastPay maxInputs must be between 1 and ${FASTPAY_MAX_INPUTS}`);
  }
  const usable = normalizeOwnedObjects(ownedObjects);
  if (strategy === 'merge') {
    if (usable.length < 2) throw Object.assign(new Error('At least two FastPay objects are required to merge'), { code: 'fastpay_merge_not_needed' });
    const smallestFirst = [...usable].sort((a, b) => (a.valueAtoms < b.valueAtoms ? -1 : a.valueAtoms > b.valueAtoms ? 1 : a.id.localeCompare(b.id)));
    const selected = smallestFirst.slice(0, maxInputs);
    return { inputs: selected, totalAtoms: selected.reduce((sum, obj) => sum + obj.valueAtoms, 0n) };
  }
  const needed = toBigIntAtoms(requiredAtoms, 'requiredAtoms');
  const totalAvailable = usable.reduce((sum, obj) => sum + obj.valueAtoms, 0n);
  if (totalAvailable < needed) {
    throw Object.assign(
      new Error(`Insufficient FastPay balance: need ${needed} atoms, available ${totalAvailable}`),
      { code: 'fastpay_insufficient_balance', requiredAtoms: needed, availableAtoms: totalAvailable },
    );
  }
  const single = usable
    .filter(obj => obj.valueAtoms >= needed)
    .sort((a, b) => (a.valueAtoms < b.valueAtoms ? -1 : a.valueAtoms > b.valueAtoms ? 1 : a.id.localeCompare(b.id)))[0];
  if (single) return { inputs: [single], totalAtoms: single.valueAtoms };

  const largestFirst = [...usable].sort((a, b) => (a.valueAtoms > b.valueAtoms ? -1 : a.valueAtoms < b.valueAtoms ? 1 : a.id.localeCompare(b.id)));
  const selected = [];
  let sum = 0n;
  for (const obj of largestFirst) {
    if (selected.length >= maxInputs) break;
    selected.push(obj);
    sum += obj.valueAtoms;
    if (sum >= needed) return { inputs: selected, totalAtoms: sum };
  }
  throw Object.assign(
    new Error(`FastPay balance is fragmented across more than ${maxInputs} objects; merge objects first`),
    { code: 'fastpay_merge_required', maxInputs, objectCount: usable.length },
  );
}

export async function fetchOwnedObjects(call, { address = '', ownerPublicKeyHex = '', asset = FASTPAY_ASSET, limit = 256 } = {}) {
  if (!ownerPublicKeyHex && !address) throw new Error('An address or owner public key is required to read owned objects');
  for (let restart = 0; restart < 3; restart++) {
    const collected = [];
    let cursor = null;
    let changed = false;
    for (let page = 0; page < 32; page++) {
      const params = {
        ...(ownerPublicKeyHex ? { owner_public_key_hex: ownerPublicKeyHex } : { owner_address: address }),
        asset,
        limit,
        omit_owner_keys: true,
        ...(cursor ? { cursor } : {}),
      };
      const response = await call('owned_objects', params);
      if (response?.ok === false && response?.error?.code === 'owned_objects_view_changed') {
        changed = true;
        break;
      }
      const result = rpcResult(response);
      const rows = Array.isArray(result?.objects) ? result.objects : Array.isArray(result?.owned_objects) ? result.owned_objects : [];
      collected.push(...rows);
      if (result?.truncated && result?.next_cursor) cursor = result.next_cursor;
      else return normalizeOwnedObjects(collected);
    }
    if (!changed) return normalizeOwnedObjects(collected);
  }
  throw new Error('Owned objects view kept changing during pagination; retry shortly');
}

function parseSafeNonNegativeInt(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  return Number.isSafeInteger(num) && num >= 0 ? num : NaN;
}

const ML_DSA_65_PUBKEY_HEX_LEN = 1952 * 2;
const ML_DSA_65_SIG_HEX_LEN = 3309 * 2;
const ML_DSA_87_PUBKEY_HEX_LEN = 2592 * 2;
const ML_DSA_87_SIG_HEX_LEN = 4627 * 2;

function isValidVoteSignatureHex(value, validatorPublicKeyHex = '') {
  const clean = String(value || '').trim();
  if (clean.length < 64 || clean.length > ML_DSA_87_SIG_HEX_LEN || clean.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(clean)) return false;
  const pkLen = String(validatorPublicKeyHex || '').trim().length;
  if (pkLen === ML_DSA_87_PUBKEY_HEX_LEN) return clean.length === ML_DSA_87_SIG_HEX_LEN;
  if (pkLen === ML_DSA_65_PUBKEY_HEX_LEN) return clean.length === ML_DSA_65_SIG_HEX_LEN;
  return true;
}

function mergePolicies(capPolicy, commPolicy) {
  const a = capPolicy && typeof capPolicy === 'object' ? capPolicy : null;
  const b = commPolicy && typeof commPolicy === 'object' ? commPolicy : null;
  if (!a && !b) return null;
  const merged = {};
  for (const field of ['activation_height', 'max_validity_blocks', 'max_recovery_blocks']) {
    const va = parseSafeNonNegativeInt(a?.[field]);
    const vb = parseSafeNonNegativeInt(b?.[field]);
    if (Number.isNaN(va) || Number.isNaN(vb)) {
      throw new Error('FastPay recovery capability window is invalid');
    }
    if (va !== null && vb !== null && va !== vb) {
      throw new Error(`FastPay recovery policy conflict on ${field}`);
    }
    if (va !== null || vb !== null) merged[field] = va ?? vb;
  }
  return merged;
}

function assertOptionalDomainMatch(candidate, { chainId, genesisHash, protocolVersion }) {
  if (!candidate || typeof candidate !== 'object') return;
  if (candidate.chain_id !== undefined && candidate.chain_id !== null && candidate.chain_id !== chainId) {
    throw new Error(`FastPay recovery committee chain does not match ${chainId}`);
  }
  if (candidate.genesis_hash !== undefined && candidate.genesis_hash !== null && candidate.genesis_hash !== genesisHash) {
    throw new Error(`FastPay recovery committee genesis hash does not match ${chainId}`);
  }
  if (candidate.protocol_version !== undefined && candidate.protocol_version !== null && Number(candidate.protocol_version) !== Number(protocolVersion)) {
    throw new Error(`FastPay recovery committee protocol version does not match ${chainId}`);
  }
}

export function validateCommitteeAndCapabilities({ committee, capabilities, chainId = CHAIN_ID, genesisHash = GENESIS_HASH, protocolVersion = PROTOCOL_VERSION } = {}) {
  const domain = capabilities?.domain;
  if (!domain || domain.chain_id !== chainId || domain.genesis_hash !== genesisHash || Number(domain.protocol_version) !== Number(protocolVersion)) {
    throw new Error(`FastPay recovery domain does not match ${chainId}`);
  }
  if (committee?.active === false || committee?.committee?.active === false) {
    throw new Error('FastPay recovery committee is not active');
  }
  const innerCommittee = committee?.committee && typeof committee.committee === 'object'
    ? committee.committee
    : committee;
  assertOptionalDomainMatch(committee, { chainId, genesisHash, protocolVersion });
  assertOptionalDomainMatch(innerCommittee, { chainId, genesisHash, protocolVersion });
  if (innerCommittee?.registry_root && domain.registry_id && innerCommittee.registry_root !== domain.registry_id) {
    throw new Error('FastPay recovery committee registry does not match capability domain');
  }
  const rawValidators = Array.isArray(innerCommittee?.validators)
    ? innerCommittee.validators
    : Array.isArray(innerCommittee?.members)
      ? innerCommittee.members
      : Array.isArray(committee?.validators)
        ? committee.validators
        : Array.isArray(committee?.members)
          ? committee.members
          : [];
  const validators = [];
  const seenValidatorIds = new Set();
  for (const v of rawValidators) {
    const validatorId = String(v?.validator_id || v?.node_id || v?.id || '').trim();
    if (!validatorId || encoder.encode(validatorId).length > 255) throw new Error('Invalid FastPay validator ID');
    if (seenValidatorIds.has(validatorId)) {
      throw new Error(`FastPay committee contains duplicate validator (${validatorId})`);
    }
    seenValidatorIds.add(validatorId);
    validators.push({
      validatorId,
      publicKeyHex: String(v?.public_key_hex || v?.pubkey_hex || '').trim().toLowerCase(),
    });
  }
  if (validators.length === 0 || validators.length > FASTPAY_MAX_COMMITTEE_SIZE) {
    throw new Error(`FastPay committee must contain between 1 and ${FASTPAY_MAX_COMMITTEE_SIZE} validators (got ${validators.length})`);
  }
  const capValidatorCount = parseSafeNonNegativeInt(capabilities?.validator_count);
  if (capValidatorCount !== null) {
    if (Number.isNaN(capValidatorCount) || capValidatorCount !== validators.length) {
      throw new Error(`FastPay capability validator count (${capabilities.validator_count}) does not match committee size (${validators.length})`);
    }
  }
  const minQuorum = fastpayQuorumThreshold(validators.length);
  const committeeQuorumRaw = innerCommittee?.quorum ?? innerCommittee?.quorum_threshold ?? committee?.quorum ?? committee?.quorum_threshold;
  const committeeQuorum = parseSafeNonNegativeInt(committeeQuorumRaw);
  const capQuorum = parseSafeNonNegativeInt(capabilities?.quorum);
  if (Number.isNaN(committeeQuorum) || Number.isNaN(capQuorum)) {
    throw new Error('FastPay committee quorum is invalid');
  }
  if (committeeQuorum !== null && capQuorum !== null && committeeQuorum !== capQuorum) {
    throw new Error(`FastPay committee quorum (${committeeQuorum}) does not match capability quorum (${capQuorum})`);
  }
  const quorum = committeeQuorum ?? capQuorum ?? minQuorum;
  if (quorum < minQuorum) throw new Error(`FastPay committee quorum (${quorum}) below BFT minimum (${minQuorum})`);
  if (quorum > validators.length) throw new Error(`FastPay committee quorum (${quorum}) exceeds active validators (${validators.length})`);

  const committeeEpochFromCommittee = parseSafeNonNegativeInt(innerCommittee?.committee_epoch ?? committee?.committee_epoch);
  const committeeEpochFromCaps = parseSafeNonNegativeInt(capabilities?.committee_epoch);
  if (Number.isNaN(committeeEpochFromCommittee) || Number.isNaN(committeeEpochFromCaps)) {
    throw new Error('FastPay recovery capability window is invalid');
  }
  if (
    committeeEpochFromCommittee !== null
    && committeeEpochFromCaps !== null
    && committeeEpochFromCommittee !== committeeEpochFromCaps
  ) {
    throw new Error(`FastPay committee epoch (${committeeEpochFromCommittee}) does not match capability epoch (${committeeEpochFromCaps})`);
  }
  const committeeEpoch = committeeEpochFromCaps ?? committeeEpochFromCommittee ?? 0;

  const policy = mergePolicies(capabilities?.policy, committee?.policy);
  const currentHeight = parseSafeNonNegativeInt(capabilities.current_height ?? committee?.height);
  const explicitValidFrom = parseSafeNonNegativeInt(capabilities.valid_from_height);
  if (Number.isNaN(currentHeight) || Number.isNaN(explicitValidFrom)) {
    throw new Error('FastPay recovery capability window is invalid');
  }
  const validFromHeight = explicitValidFrom ?? currentHeight ?? 0;
  const maxValidityBlocks = policy?.max_validity_blocks ?? null;
  const maxRecoveryBlocks = policy?.max_recovery_blocks ?? null;
  const activationHeight = policy?.activation_height ?? null;
  const committeeValidFrom = parseSafeNonNegativeInt(innerCommittee?.valid_from_height);
  const committeeNewOrdersThrough = parseSafeNonNegativeInt(innerCommittee?.new_orders_through_height);

  if (
    Number.isNaN(committeeValidFrom)
    || Number.isNaN(committeeNewOrdersThrough)
  ) {
    throw new Error('FastPay recovery capability window is invalid');
  }

  const explicitExpires = parseSafeNonNegativeInt(capabilities.expires_at_height);
  const explicitCloses = parseSafeNonNegativeInt(capabilities.recovery_closes_at_height);
  if (Number.isNaN(explicitExpires) || Number.isNaN(explicitCloses)) {
    throw new Error('FastPay recovery capability window is invalid');
  }

  let expiresAtHeight = 0;
  if (explicitExpires !== null) {
    expiresAtHeight = explicitExpires;
  } else if (validFromHeight >= 1 && maxValidityBlocks !== null && validFromHeight <= Number.MAX_SAFE_INTEGER - maxValidityBlocks) {
    expiresAtHeight = validFromHeight + maxValidityBlocks;
  }

  let recoveryClosesAtHeight = 0;
  if (explicitCloses !== null) {
    recoveryClosesAtHeight = explicitCloses;
  } else if (expiresAtHeight >= validFromHeight && maxRecoveryBlocks !== null && maxRecoveryBlocks >= 1 && expiresAtHeight <= Number.MAX_SAFE_INTEGER - maxRecoveryBlocks) {
    recoveryClosesAtHeight = expiresAtHeight + maxRecoveryBlocks;
  }

  const recovery = {
    schema: capabilities.recovery_schema || 'postfiat-fastpay-order-recovery-v1',
    committee_epoch: committeeEpoch,
    lock_id: '00'.repeat(48),
    valid_from_height: validFromHeight,
    expires_at_height: expiresAtHeight,
    recovery_closes_at_height: recoveryClosesAtHeight,
  };
  if (
    !Number.isSafeInteger(recovery.committee_epoch) || recovery.committee_epoch < 1
    || !Number.isSafeInteger(recovery.valid_from_height) || recovery.valid_from_height < 1
    || !Number.isSafeInteger(recovery.expires_at_height) || recovery.expires_at_height < recovery.valid_from_height
    || !Number.isSafeInteger(recovery.recovery_closes_at_height) || recovery.recovery_closes_at_height <= recovery.expires_at_height
    || (activationHeight !== null && recovery.valid_from_height < activationHeight)
    || (committeeValidFrom !== null && recovery.valid_from_height < committeeValidFrom)
    || (committeeNewOrdersThrough !== null && recovery.valid_from_height > committeeNewOrdersThrough)
    || (currentHeight !== null && (
      currentHeight > recovery.expires_at_height
      || (activationHeight !== null && currentHeight < activationHeight)
      || (committeeValidFrom !== null && currentHeight < committeeValidFrom)
      || (committeeNewOrdersThrough !== null && currentHeight > committeeNewOrdersThrough)
    ))
    || (maxValidityBlocks !== null && recovery.expires_at_height - recovery.valid_from_height > maxValidityBlocks)
    || (maxRecoveryBlocks !== null && recovery.recovery_closes_at_height - recovery.expires_at_height > maxRecoveryBlocks)
  ) {
    throw new Error('FastPay recovery capability window is invalid');
  }
  return { domain, recovery, validators, quorum };
}

function quoteFloorOrZero(quote) {
  const raw = quote?.minimum_fee ?? quote?.minimum_fee_atoms ?? 0;
  return toBigIntAtoms(raw, 'quoted fee', { allowZero: true });
}

function estimateOrderWeightBytes(order) {
  return encoder.encode(JSON.stringify(order)).length;
}

export function buildWrapToFastPay({
  address,
  ownerPublicKeyHex,
  amountAtoms,
  sequence,
  blockHeight = 0,
  feeAtoms = OWNED_DEPOSIT_DEFAULT_FEE_ATOMS,
  chainId = CHAIN_ID,
  genesisHash = GENESIS_HASH,
  protocolVersion = PROTOCOL_VERSION,
  everydayBackup,
  keyEpoch = 1,
  wasm,
  nonce = null,
}) {
  if (!isValidAddress(address)) throw new Error('Valid Post Fiat address required to wrap PFT');
  const amount = toBigIntAtoms(amountAtoms, 'wrap amount');
  const fee = toBigIntAtoms(feeAtoms, 'wrap fee', { allowZero: true });
  if (!Number.isSafeInteger(Number(sequence)) || Number(sequence) < 1) throw new Error('Valid account sequence required to wrap PFT');
  if (!wasm?.root_wallet_sign_everyday_tx) throw new Error('Wallet WASM Option D signer is unavailable');
  const pubkeyBytes = hexToByteArray(ownerPublicKeyHex, null, 'everyday public key');
  const deposit = {
    domain: {
      chain_id: chainId,
      genesis_hash: hexToByteArray(genesisHash, 48, 'genesis hash'),
      protocol_version: Number(protocolVersion),
    },
    source_address: address,
    source_pubkey: pubkeyBytes,
    sequence: Number(sequence),
    fee_pft: safeNumberAtom(fee, 'wrap fee'),
    destination_owner_pubkey: pubkeyBytes,
    asset: FASTPAY_ASSET,
    amount_atoms: safeNumberAtom(amount, 'wrap amount'),
    valid_through_height: Math.max(1, Number(blockHeight || 0)) + 100,
    nonce: randomNonce32(nonce),
  };
  const signed = wasm.root_wallet_sign_everyday_tx(everydayBackup, BigInt(keyEpoch), 'owned-deposit', JSON.stringify(deposit));
  const { json, bytes } = assertFastPayPayloadBound(signed, 'Owned deposit');
  return {
    family: 'owned-deposit',
    method: 'mempool_submit_fastlane_primary_finality',
    params: { fastlane_primary_json: json },
    deposit,
    signed,
    amountAtoms: amount,
    feeAtoms: fee,
    bytes,
  };
}

function planFastPayTransfer({
  ownerPublicKeyHex,
  recipientPubkeyHex,
  amountAtoms,
  ownedObjects,
  domain,
  recovery,
  feeAtoms = null,
  quoteFeeAtoms = null,
  quorumVotes = FASTPAY_DEFAULT_QUORUM,
  memo = null,
  nonce = Date.now() * 1000,
  keyEpoch = 1,
}) {
  if (!ownerPublicKeyHex || !/^[0-9a-f]+$/i.test(ownerPublicKeyHex)) throw new Error('Owner public key hex is required');
  if (!recipientPubkeyHex || !/^[0-9a-f]+$/i.test(recipientPubkeyHex)) throw new Error('Recipient public key hex is required');
  const amount = toBigIntAtoms(amountAtoms, 'transfer amount');
  const memos = normalizeMemos(memo);
  const ownerPk = ownerPublicKeyHex.toLowerCase();
  const recipientPk = recipientPubkeyHex.toLowerCase();
  const explicitFloor = [feeAtoms, quoteFeeAtoms]
    .filter(v => v !== null && v !== undefined)
    .reduce((max, v) => { const n = toBigIntAtoms(v, 'fee', { allowZero: true }); return n > max ? n : max; }, 0n);

  const buildOrderWithOutputs = (inputs, withChange, feeValue, changeValue) => {
    const outputs = [{ owner_pubkey_hex: recipientPk, value: safeNumberAtom(amount, 'transfer amount'), asset: FASTPAY_ASSET }];
    if (withChange) outputs.push({ owner_pubkey_hex: ownerPk, value: safeNumberAtom(changeValue, 'change amount'), asset: FASTPAY_ASSET });
    return {
      domain,
      recovery: { ...recovery, owner_key_epoch: Number(keyEpoch), lock_id: '00'.repeat(48) },
      inputs: inputs.map(input => ({ id: input.id, version: input.version })),
      outputs,
      fee: safeNumberAtom(feeValue, 'fee'),
      nonce: Number(nonce),
      memos,
    };
  };

  // Adding an input can remove the change-object charge. Start with the
  // no-change floor and reselect until the actual input count is funded.
  let requiredFee = explicitFloor;
  let selection, order, finalFee, changeAtoms;
  for (;;) {
    selection = selectOwnedInputs(ownedObjects, amount + requiredFee);
    const feeFor = outputs => estimateFastPayFeeAtoms({
      inputs: selection.inputs.length, outputs, quorumVotes, quoteFeeAtoms: explicitFloor,
      order: buildOrderWithOutputs(selection.inputs, outputs === 2, 0n, 0n),
    });
    const remaining = selection.totalAtoms - amount;
    const withChange = feeFor(2);
    if (remaining > withChange) {
      finalFee = withChange;
      changeAtoms = remaining - finalFee;
    } else {
      requiredFee = feeFor(1);
      if (remaining < requiredFee) continue;
      finalFee = remaining;
      changeAtoms = 0n;
    }
    order = buildOrderWithOutputs(selection.inputs, changeAtoms > 0n, finalFee, changeAtoms);
    break;
  }

  return { order, inputs: selection.inputs, amountAtoms: amount, feeAtoms: finalFee, changeAtoms };
}

export function buildFastPayTransfer({ everydayBackup, wasm, maxFeeAtoms = null, ...options }) {
  if (!wasm?.root_wallet_sign_everyday_tx) throw new Error('Wallet WASM Option D signer is unavailable');
  const plan = planFastPayTransfer(options);
  if (maxFeeAtoms != null && plan.feeAtoms > toBigIntAtoms(maxFeeAtoms, 'reviewed fee')) {
    throw new Error('FastPay fee increased. Review the transfer again.');
  }
  const { order } = plan;
  if (typeof wasm.wallet_fastpay_transfer_lock_id === 'function') {
    order.recovery.lock_id = wasm.wallet_fastpay_transfer_lock_id(JSON.stringify(order));
  }
  const signedOrder = wasm.root_wallet_sign_everyday_tx(everydayBackup, BigInt(options.keyEpoch ?? 1), 'fastpay-transfer', JSON.stringify(order));
  const { json: signedOrderJson, bytes } = assertFastPayPayloadBound(signedOrder, 'FastPay transfer order');
  return {
    ...plan,
    family: 'fastpay-transfer',
    order: signedOrder?.order || order,
    signedOrder,
    signedOrderJson,
    bytes,
  };
}

export function buildFastPayMerge({
  ownerPublicKeyHex,
  ownedObjects,
  domain,
  recovery,
  feeAtoms = null,
  quoteFeeAtoms = null,
  quorumVotes = FASTPAY_DEFAULT_QUORUM,
  nonce = Date.now() * 1000,
  everydayBackup,
  keyEpoch = 1,
  wasm,
}) {
  if (!ownerPublicKeyHex || !/^[0-9a-f]+$/i.test(ownerPublicKeyHex)) throw new Error('Owner public key hex is required');
  if (!wasm?.root_wallet_sign_everyday_tx) throw new Error('Wallet WASM Option D signer is unavailable');
  const ownerPk = ownerPublicKeyHex.toLowerCase();
  const selection = selectOwnedInputs(ownedObjects, 0n, { maxInputs: FASTPAY_MAX_INPUTS, strategy: 'merge' });
  const explicitFloor = [feeAtoms, quoteFeeAtoms]
    .filter(v => v !== null && v !== undefined)
    .reduce((max, v) => { const n = toBigIntAtoms(v, 'fee', { allowZero: true }); return n > max ? n : max; }, 0n);

  const buildOrder = (feeValue, outValue) => ({
    domain,
    recovery: { ...recovery, owner_key_epoch: Number(keyEpoch), lock_id: '00'.repeat(48) },
    inputs: selection.inputs.map(input => ({ id: input.id, version: input.version })),
    outputs: [{ owner_pubkey_hex: ownerPk, value: safeNumberAtom(outValue, 'merged amount'), asset: FASTPAY_ASSET }],
    fee: safeNumberAtom(feeValue, 'merge fee'),
    nonce: Number(nonce),
    memos: [],
  });
  const draft = buildOrder(0n, selection.totalAtoms);
  const minFee = estimateFastPayFeeAtoms({
    order: draft, inputs: selection.inputs.length, outputs: 1, quorumVotes, quoteFeeAtoms: explicitFloor,
  });
  if (selection.totalAtoms <= minFee) throw new Error('Selected FastPay fragments cannot cover the merge fee');

  const mergedAtoms = selection.totalAtoms - minFee;
  const order = buildOrder(minFee, mergedAtoms);
  if (typeof wasm.wallet_fastpay_transfer_lock_id === 'function') {
    order.recovery.lock_id = wasm.wallet_fastpay_transfer_lock_id(JSON.stringify(order));
  }
  const signedOrder = wasm.root_wallet_sign_everyday_tx(everydayBackup, BigInt(keyEpoch), 'fastpay-transfer', JSON.stringify(order));
  const { json: signedOrderJson, bytes } = assertFastPayPayloadBound(signedOrder, 'FastPay merge order');
  return {
    family: 'fastpay-transfer',
    order: signedOrder?.order || order,
    signedOrder,
    signedOrderJson,
    inputs: selection.inputs,
    mergedAtoms,
    feeAtoms: minFee,
    bytes,
  };
}

export function buildUnwrapFromFastPay({
  ownerPublicKeyHex,
  toAddress,
  amountAtoms,
  ownedObjects,
  domain,
  recovery,
  feeAtoms = null,
  quoteFeeAtoms = null,
  quorumVotes = FASTPAY_DEFAULT_QUORUM,
  memo = null,
  nonce = Date.now() * 1000,
  everydayBackup,
  keyEpoch = 1,
  wasm,
}) {
  if (!ownerPublicKeyHex || !/^[0-9a-f]+$/i.test(ownerPublicKeyHex)) throw new Error('Owner public key hex is required');
  if (!isValidAddress(toAddress)) throw new Error('Valid Post Fiat destination address is required to unwrap');
  if (!wasm?.root_wallet_sign_everyday_tx) throw new Error('Wallet WASM Option D signer is unavailable');
  const amount = toBigIntAtoms(amountAtoms, 'unwrap amount');
  const memos = normalizeMemos(memo);
  const explicitFloor = [feeAtoms, quoteFeeAtoms]
    .filter(v => v !== null && v !== undefined)
    .reduce((max, v) => { const n = toBigIntAtoms(v, 'fee', { allowZero: true }); return n > max ? n : max; }, 0n);

  const buildOrder = (inputs, feeValue) => ({
    domain,
    recovery: { ...recovery, owner_key_epoch: Number(keyEpoch), lock_id: '00'.repeat(48) },
    inputs: inputs.map(input => ({ id: input.id, version: input.version })),
    to_address: toAddress,
    amount: safeNumberAtom(amount, 'unwrap amount'),
    asset: FASTPAY_ASSET,
    fee: safeNumberAtom(feeValue, 'unwrap fee'),
    nonce: Number(nonce),
    memos,
  });

  let selection, minFee = explicitFloor;
  do {
    selection = selectOwnedInputs(ownedObjects, amount + minFee);
    minFee = estimateFastPayFeeAtoms({
      order: buildOrder(selection.inputs, 0n), inputs: selection.inputs.length, outputs: 1,
      quorumVotes, operation: 'unwrap', quoteFeeAtoms: explicitFloor,
    });
  } while (selection.totalAtoms < amount + minFee);

  const order = buildOrder(selection.inputs, minFee);
  const changeAtoms = selection.totalAtoms - amount - minFee;
  if (typeof wasm.wallet_fastpay_unwrap_lock_id === 'function') {
    order.recovery.lock_id = wasm.wallet_fastpay_unwrap_lock_id(JSON.stringify(order));
  }
  const signedOrder = wasm.root_wallet_sign_everyday_tx(everydayBackup, BigInt(keyEpoch), 'fastpay-unwrap', JSON.stringify(order));
  const { json: signedOrderJson, bytes } = assertFastPayPayloadBound(signedOrder, 'FastPay unwrap order');
  return {
    family: 'fastpay-unwrap',
    order: signedOrder?.order || order,
    signedOrder,
    signedOrderJson,
    inputs: selection.inputs,
    amountAtoms: amount,
    feeAtoms: minFee,
    changeAtoms,
    bytes,
  };
}

function serializeFastPayCertificate(built, votes, operation) {
  const certificate = {
    order: built.signedOrder.order,
    owner_pubkey_hex: built.signedOrder.owner_pubkey_hex,
    owner_signature_hex: built.signedOrder.owner_signature_hex,
    votes,
  };
  const { json: certJson, bytes } = checkPayloadSize(certificate, `FastPay ${operation} certificate`, MAX_CERT_JSON_BYTES);
  // The v1 verifier meters the complete JSON certificate. Fail closed if a
  // signer or vote format change ever exceeds the pre-signing estimate.
  const minimum = fastpayMinimumFeeAtoms({
    weightBytes: built.bytes, fullCertBytes: bytes, quorumVotes: votes.length, operation,
    inputs: certificate.order.inputs.length, outputs: certificate.order.outputs?.length ?? 0,
  });
  if (BigInt(certificate.order.fee) < minimum) throw new Error('FastPay certificate exceeds the signed fee budget');
  return { certificate, certJson };
}

async function collectValidatorVotes({ call, method, signedOrderJson, validators, quorum, lockId, verifyVote }) {
  const votes = [];
  const failures = [];
  const seen = new Set();
  const memberIds = new Set(validators.map(v => v.validatorId));
  let remaining = validators.length;

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishFailure = () => {
      if (settled) return;
      settled = true;
      const detail = failures.slice(0, 3).map(f => `${f.validator_id}: ${f.message}`).join('; ');
      reject(new FastPayQuorumError(
        `FastPay collected ${votes.length}/${quorum} validator votes${detail ? ` (${detail})` : ''}`,
        { votes, quorum, failures, lockId },
      ));
    };
    const maybeComplete = () => {
      if (settled) return;
      if (votes.length >= quorum) {
        settled = true;
        resolve({ votes: votes.slice(0, quorum), failures });
        return;
      }
      if (remaining === 0 || votes.length + remaining < quorum) {
        finishFailure();
      }
    };

    if (validators.length < quorum) {
      finishFailure();
      return;
    }

    for (const validator of validators) {
      Promise.resolve()
        .then(() => call(method, { order_json: signedOrderJson, validator_id: validator.validatorId }))
        .then(resp => {
          remaining -= 1;
          if (settled) return;
          const sig = String(resp?.result?.signature_hex || '').trim().toLowerCase();
          const voterId = String(resp?.result?.validator_id || validator.validatorId).trim();
          if (resp?.ok && voterId === validator.validatorId && memberIds.has(voterId) && isValidVoteSignatureHex(sig, validator.publicKeyHex)
              && (!verifyVote || (resp.result.validator_id === voterId && verifyVote(voterId, sig)))) {
            if (!seen.has(voterId)) {
              seen.add(voterId);
              votes.push({ validator_id: voterId, signature_hex: sig });
            }
          } else {
            const reason = resp?.ok
              ? 'invalid validator vote response'
              : (resp?.error?.message || resp?.error?.code || `${method} refused`);
            failures.push({ validator_id: validator.validatorId, message: reason });
          }
          maybeComplete();
        })
        .catch(error => {
          remaining -= 1;
          if (settled) return;
          failures.push({ validator_id: validator.validatorId, message: error?.message || String(error) });
          maybeComplete();
        });
    }
  });
}

async function fetchFastPayContext(call, { operation, ownerPublicKeyHex, inputsCount, outputsCount, memoBytes = 0 }) {
  const [capResp, committeeResp, quoteResp] = await Promise.all([
    call('owned_recovery_capabilities', {}),
    call('fastpay_recovery_committee', {}),
    call('fastpay_fee_quote', {
      operation,
      owner_pubkey_hex: ownerPublicKeyHex,
      inputs_count: inputsCount,
      outputs_count: outputsCount,
      memo_bytes: memoBytes,
    }).catch(() => null),
  ]);
  const capabilities = rpcResult(capResp);
  const committee = rpcResult(committeeResp);
  const validated = validateCommitteeAndCapabilities({ committee, capabilities });
  const quoteFeeAtoms = quoteResp?.ok ? quoteFloorOrZero(quoteResp.result) : 0n;
  return { ...validated, quoteFeeAtoms, durable: capabilities.durable_enqueue === true };
}

export async function executeWrapToFastPay({
  call,
  address,
  ownerPublicKeyHex,
  amountAtoms,
  feeAtoms = OWNED_DEPOSIT_DEFAULT_FEE_ATOMS,
  everydayBackup,
  keyEpoch = 1,
  wasm,
}) {
  const amount = toBigIntAtoms(amountAtoms, 'wrap amount');
  const fee = toBigIntAtoms(feeAtoms, 'wrap fee', { allowZero: true });
  const [acctResp, statusResp] = await Promise.all([call('account', { address }), call('status', {})]);
  const acctResult = rpcResult(acctResp);
  const account = acctResult?.account || acctResult;
  const status = rpcResult(statusResp);
  const balance = toBigIntAtoms(account?.balance ?? 0, 'account balance', { allowZero: true });
  if (balance < amount + fee) throw new Error('Insufficient L1 consensus PFT balance to wrap');
  const sequence = Number(account?.sequence ?? 0) + 1;
  const built = buildWrapToFastPay({
    address,
    ownerPublicKeyHex,
    amountAtoms: amount,
    sequence,
    blockHeight: Number(status?.block_height ?? status?.height ?? 0),
    feeAtoms: fee,
    everydayBackup,
    keyEpoch,
    wasm,
  });
  const submitRes = rpcResult(await call(built.method, built.params, 180_000));
  const txId = submitRes?.tx_id;
  if (typeof txId !== 'string' || !txId) throw new Error('Wrap submission returned no transaction id');
  let receipt = explicitReceipt(txId, submitRes);
  const deadline = Date.now() + 30_000;
  const PERMANENT_POLL_CODES = new Set(['l1_method_not_allowed', 'l1_custody_material_rejected', 'l1_invalid_request']);
  while (!receipt && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    let receiptsResp;
    try {
      receiptsResp = await call('receipts', { tx_id: txId }, Math.max(1000, remainingMs));
    } catch (error) {
      const msg = String(error?.message || '');
      if (PERMANENT_POLL_CODES.has(error?.code) || /session changed|Unlock your L1 wallet|not allowed/i.test(msg)) {
        throw error;
      }
      // Transient receipt poll error while block propagates; keep polling until deadline.
      continue;
    }
    if (receiptsResp?.ok) {
      receipt = explicitReceipt(txId, receiptsResp.result);
    } else if (PERMANENT_POLL_CODES.has(receiptsResp?.error?.code)) {
      throw Object.assign(
        new Error(receiptsResp.error.message || receiptsResp.error.code),
        { code: receiptsResp.error.code },
      );
    }
  }
  return { txId, receipt: requireAccepted(txId, receipt), amountAtoms: amount, feeAtoms: fee, sequence };
}

export async function waitForAccountSync({
  call,
  address,
  predicate,
  timeoutMs = 6_000,
  intervalMs = 500,
  assertCurrent = null,
}) {
  const budgetMs = Math.max(0, Number(timeoutMs) || 0);
  const deadline = Date.now() + budgetMs;
  const stepMs = Math.max(10, Number(intervalMs) || 500);
  for (let attempt = 0; ; attempt += 1) {
    assertCurrent?.();
    const remainingMs = deadline - Date.now();
    if (attempt > 0 && remainingMs <= 0) return false;
    const callBudgetMs = Math.max(1, remainingMs);
    let timer = null;
    let timedOut = false;
    try {
      const callPromise = Promise.resolve().then(() => call('account', { address }, Math.max(250, callBudgetMs)));
      const resp = await Promise.race([
        callPromise,
        new Promise(resolve => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve(null);
          }, callBudgetMs);
        }),
      ]);
      if (timedOut) {
        void callPromise.catch(() => {});
        return false;
      }
      assertCurrent?.();
      if (resp?.ok) {
        const result = resp.result;
        const account = result?.account || result;
        if (predicate(account)) return true;
      }
    } catch (error) {
      assertCurrent?.();
      if (/session changed|Unlock your L1 wallet/i.test(String(error?.message || ''))) {
        throw error;
      }
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
    const left = deadline - Date.now();
    if (left <= 0) return false;
    await new Promise(resolve => setTimeout(resolve, Math.min(stepMs, left)));
  }
}

async function prepareFastPayTransfer({
  call,
  ownerPublicKeyHex,
  recipientAddress = '',
  recipientPubkeyHex = '',
  amountAtoms,
  ownedObjects,
  memo = null,
  keyEpoch = 1,
}) {
  let targetPubkey = String(recipientPubkeyHex || '').trim().toLowerCase();
  if (!targetPubkey) {
    if (!isValidAddress(recipientAddress)) throw new Error('Enter a valid pf recipient');
    const recipientResp = rpcResult(await call('account', { address: recipientAddress }));
    const acct = recipientResp?.account || recipientResp;
    targetPubkey = String(
      acct?.root_authority?.everyday_public_key_hex
      || acct?.everyday_public_key_hex
      || acct?.public_key_hex
      || '',
    ).trim().toLowerCase();
    if (!targetPubkey) throw new Error('Recipient has not activated an L1 everyday key for FastPay yet; use L1 Consensus send instead.');
  }
  const memos = normalizeMemos(memo);
  const memoBytes = memos.reduce((sum, item) => sum + item.memo_data.length / 2, 0);
  const context = await fetchFastPayContext(call, {
    operation: 'transfer',
    ownerPublicKeyHex,
    inputsCount: Math.min(FASTPAY_MAX_INPUTS, Math.max(1, ownedObjects?.length || 1)),
    outputsCount: 2,
    memoBytes,
  });
  return {
    context,
    options: {
      ownerPublicKeyHex, recipientPubkeyHex: targetPubkey, amountAtoms, ownedObjects, keyEpoch,
      domain: context.domain, recovery: context.recovery, memo: memos,
      quoteFeeAtoms: context.quoteFeeAtoms, quorumVotes: context.quorum,
    },
  };
}

// Read-only review uses the same input selection and fee floor as signing.
export async function quoteFastPayTransfer(args) {
  const { options, context } = await prepareFastPayTransfer(args);
  const plan = planFastPayTransfer(options);
  return { minimum_fee: plan.feeAtoms.toString(), quorum: context.quorum, inputs: plan.inputs.length };
}

export async function retryFastPayApply({ call, wasm, ownerPublicKeyHex, txId, storage }) {
  const [caps, committee] = await Promise.all([call('owned_recovery_capabilities', {}), call('fastpay_recovery_committee', {})]);
  const context = validateCommitteeAndCapabilities({ capabilities: rpcResult(caps), committee: rpcResult(committee) });
  const { replayTransfer } = await import('./fastpay-finality.js');
  return replayTransfer({ call, wasm, ownerPublicKeyHex, txId, storage, context });
}

export async function executeFastPayTransfer(args) {
  const { call, everydayBackup, wasm, maxFeeAtoms } = args;
  const { options, context } = await prepareFastPayTransfer(args);
  const finality = args.certificateFinalityMode === true ? await import('./fastpay-finality.js') : null;
  const built = buildFastPayTransfer({ ...options, everydayBackup, wasm, maxFeeAtoms });
  const lockId = built.order?.recovery?.lock_id || '';
  const verifyVote = finality?.voteVerifier(built.order, context);
  if (finality && context.durable) {
    if (typeof wasm.wallet_fastpay_transfer_certificate_digest !== 'function'
        || typeof wasm.wallet_verify_fastpay_apply_ack !== 'function'
        || typeof wasm.wallet_fastpay_transfer_lock_id !== 'function') throw Error('FastPay verifier unavailable');
    finality.checkRecoveryStorage(built.signedOrder.owner_pubkey_hex, built.bytes + context.quorum * VOTE_OVERHEAD, args.storage);
  }
  const { votes } = await collectValidatorVotes({
    call,
    method: 'owned_sign_v3', verifyVote,
    signedOrderJson: built.signedOrderJson,
    validators: context.validators,
    quorum: context.quorum,
    lockId,
  });
  const { certificate, certJson } = serializeFastPayCertificate(built, votes, 'transfer');
  const txId = typeof wasm?.wallet_fastpay_transfer_certificate_digest === 'function'
    ? wasm.wallet_fastpay_transfer_certificate_digest(certJson)
    : lockId;
  const outcome = finality && context.durable
    ? await finality.enqueueTransfer({ call, wasm, context, certificate, certJson, txId, storage: args.storage })
    : { status: 'finalized', applyResult: rpcResult(await call('owned_apply_v3', { cert_json: certJson })) };
  return {
    ...outcome,
    lane: 'fastpay',
    txId,
    lockId,
    amountAtoms: built.amountAtoms,
    feeAtoms: built.feeAtoms,
    changeAtoms: built.changeAtoms,
    votes,
    certificate,
  };
}

export async function executeFastPayMerge({
  call,
  ownerPublicKeyHex,
  ownedObjects,
  everydayBackup,
  keyEpoch = 1,
  wasm,
}) {
  const mergeCount = Math.min(FASTPAY_MAX_INPUTS, normalizeOwnedObjects(ownedObjects).length);
  const context = await fetchFastPayContext(call, {
    operation: 'transfer',
    ownerPublicKeyHex,
    inputsCount: Math.max(2, mergeCount),
    outputsCount: 1,
  });
  const built = buildFastPayMerge({
    ownerPublicKeyHex,
    ownedObjects,
    domain: context.domain,
    recovery: context.recovery,
    quoteFeeAtoms: context.quoteFeeAtoms,
    quorumVotes: context.quorum,
    everydayBackup,
    keyEpoch,
    wasm,
  });
  const lockId = built.order?.recovery?.lock_id || '';
  const { votes } = await collectValidatorVotes({
    call,
    method: 'owned_sign_v3',
    signedOrderJson: built.signedOrderJson,
    validators: context.validators,
    quorum: context.quorum,
    lockId,
  });
  const { certificate, certJson } = serializeFastPayCertificate(built, votes, 'merge');
  const applyResult = rpcResult(await call('owned_apply_v3', { cert_json: certJson }));
  const txId = typeof wasm?.wallet_fastpay_transfer_certificate_digest === 'function'
    ? wasm.wallet_fastpay_transfer_certificate_digest(certJson)
    : lockId;
  return {
    status: 'finalized',
    lane: 'fastpay',
    txId,
    lockId,
    mergedCount: built.inputs.length,
    mergedAtoms: built.mergedAtoms,
    feeAtoms: built.feeAtoms,
    votes,
    certificate,
    applyResult,
  };
}

export async function executeUnwrapFromFastPay({
  call,
  ownerPublicKeyHex,
  toAddress,
  amountAtoms,
  ownedObjects,
  memo = null,
  everydayBackup,
  keyEpoch = 1,
  wasm,
}) {
  const memos = normalizeMemos(memo);
  const memoBytes = memos.reduce((sum, item) => sum + item.memo_data.length / 2, 0);
  const context = await fetchFastPayContext(call, {
    operation: 'unwrap',
    ownerPublicKeyHex,
    inputsCount: Math.min(FASTPAY_MAX_INPUTS, Math.max(1, ownedObjects?.length || 1)),
    outputsCount: 1,
    memoBytes,
  });
  const built = buildUnwrapFromFastPay({
    ownerPublicKeyHex,
    toAddress,
    amountAtoms,
    ownedObjects,
    domain: context.domain,
    recovery: context.recovery,
    quoteFeeAtoms: context.quoteFeeAtoms,
    quorumVotes: context.quorum,
    memo: memos.length ? memos : null,
    everydayBackup,
    keyEpoch,
    wasm,
  });
  const lockId = built.order?.recovery?.lock_id || '';
  const { votes } = await collectValidatorVotes({
    call,
    method: 'owned_unwrap_sign_v3',
    signedOrderJson: built.signedOrderJson,
    validators: context.validators,
    quorum: context.quorum,
    lockId,
  });
  const { certificate, certJson } = serializeFastPayCertificate(built, votes, 'unwrap');
  const applyResult = rpcResult(await call('owned_unwrap_apply_v3', { cert_json: certJson }));
  const txId = typeof wasm?.wallet_fastpay_unwrap_certificate_digest === 'function'
    ? wasm.wallet_fastpay_unwrap_certificate_digest(certJson)
    : lockId;
  return {
    status: 'finalized',
    lane: 'fastpay',
    txId,
    lockId,
    amountAtoms: built.amountAtoms,
    feeAtoms: built.feeAtoms,
    changeAtoms: built.changeAtoms,
    votes,
    certificate,
    applyResult,
  };
}
