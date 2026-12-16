// Shared wallet and payout limits. The JSON RPC certificate includes hex-encoded votes.
export const FASTPAY_MAX_COMMITTEE_SIZE = 25;
export const FASTPAY_DEFAULT_QUORUM = fastpayQuorumThreshold(FASTPAY_MAX_COMMITTEE_SIZE);
export const FASTPAY_MAX_INPUTS = 64;
export const FASTPAY_MAX_PAYLOAD_BYTES = 131_072;
export const MAX_CERT_JSON_BYTES = 512 * 1024;
export const FASTPAY_MIN_BASE_FEE_ATOMS = 25n;
export const FASTPAY_FEE_BYTE_QUANTUM = 512n;
export const FASTPAY_FEE_PER_BYTE_QUANTUM_ATOMS = 1n;
export const FASTPAY_FEE_PER_NEW_OBJECT_ATOMS = 1_000n;
export const FASTPAY_FEE_PER_INPUT_ATOMS = 1n;
const MAX_U64 = (1n << 64n) - 1n;

export function toBigIntAtoms(value, label = 'amount', { allowZero = false } = {}) {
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

const encoder = new TextEncoder();
// Measure the decoded RPC parameters, excluding escaping and the outer envelope.
export function fastPayPayloadError(method, params) {
  if (!method.startsWith('owned_') || !method.endsWith('_v3')) return null;
  if (typeof params.order_json === 'string' && encoder.encode(params.order_json).length > FASTPAY_MAX_PAYLOAD_BYTES) {
    return 'fastpay_order_too_large';
  }
  if (typeof params.cert_json === 'string' && encoder.encode(params.cert_json).length > MAX_CERT_JSON_BYTES) {
    return 'fastpay_certificate_too_large';
  }
  return null;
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
export const VOTE_OVERHEAD = 11_000;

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
