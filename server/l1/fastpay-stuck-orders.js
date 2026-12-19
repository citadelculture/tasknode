// A stored FastPay order that the chain never anchored.
//
// What the chain allows, from its own rules:
//   - a validator votes for an order only while the chain's height is inside the order's validity window, and a
//     certificate is anchored directly only while the parent height is inside it;
//   - a complete certificate can still be revealed strictly between `expires_at_height` and
//     `recovery_closes_at_height`, and a revealed one is confirmed by a decision at or after the close;
//   - at or after `recovery_closes_at_height` anyone may file a decision for the owner-signed order. With no
//     revealed certificate and a quorum of validator cancel attestations the decision is `Cancelled`: the inputs
//     keep their owner and value and each moves to its next version;
//   - a validator's vote locks the object version for good. Its lock table has no expiry, so an object some
//     validators voted on cannot be spent by another order until its version moves.
//
// So an order past its close is not dead by time alone. It is dead once its input has moved to a higher version
// while still unspent, which only a cancellation does: a payment consumes the input. That, with the order's
// digest absent from the chain, is the one state this module calls cancelled, and the only one in which the
// reward is issued again.
import { createHash } from "node:crypto";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { fastpayTransferLockIdV1, fastpayTransferOrderDigestV3, safeText, verifyOwnedTransferV3Signature } from "./fastpay-order.js";

export const FASTPAY_CANCEL_ATTESTATION_SCHEMA_V1 = "postfiat-fastpay-cancel-attestation-v1";
export const FASTPAY_CANCEL_ATTESTATION_CONTEXT_V1 = "postfiat-l1-v2/fastpay-cancel-attestation/v1";
export const FASTPAY_CANCEL_ATTESTATION_SIGNING_TAG_V1 = "postfiat.fastpay.cancel-attestation.v1\0";
export const FASTPAY_CANCEL_RESERVATION_DOMAIN_V1 = "postfiat.fastpay.cancel-reservation.v1";
export const FASTPAY_RECOVERY_DECISION_REQUEST_SCHEMA_V1 = "postfiat-fastpay-recovery-decision-request-v1";
export const CANCELLATION_KIND_VERSION_ADVANCED = "cancelled_version_advanced";

const ORDER_STATES = Object.freeze({
  ANCHORED: "anchored",                       // the chain has the payment; reconciliation confirms it
  OPEN: "open",                               // the order can still be decided either way; wait
  EXPIRED_UNANCHORED: "expired_unanchored",   // past the close, input untouched; needs the chain's cancellation
  CANCELLED: "cancelled_on_chain",            // input moved to a higher version, unspent; the order is dead
  INPUT_GONE: "input_gone",                   // input no longer listed and no payment found; held, never re-issued
  UNKNOWN: "unknown",                         // a read failed or an answer did not fit; nothing is concluded
});
export { ORDER_STATES as STORED_ORDER_STATES };

function safeHeight(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

function unknown(reason, extra = {}) {
  return { state: ORDER_STATES.UNKNOWN, reason, ...extra };
}

// Reads what became of a stored order. Every conclusion needs a definite answer; a failed read is `unknown`.
// `rpc` is the payout client; a transaction the chain does not have is its `rpc_tx_not_found` error.
export async function readStoredOrderFate({ persisted, rpc, listPayoutObjects } = {}) {
  const order = persisted?.order;
  const orderHash = safeText(persisted?.orderHash, 128).toLowerCase();
  const objectId = safeText(persisted?.objectId, 200);
  const objectVersion = Number(persisted?.objectVersion);
  const closesAt = safeHeight(order?.recovery?.recovery_closes_at_height);
  if (!order || !/^[0-9a-f]{96}$/.test(orderHash) || !objectId || !Number.isSafeInteger(objectVersion) || !closesAt) {
    return unknown("stored_order_incomplete");
  }
  let computed = "";
  try {
    computed = fastpayTransferOrderDigestV3(order);
  } catch {
    computed = "";
  }
  if (computed !== orderHash) return unknown("stored_order_digest_mismatch");
  const input = Array.isArray(order.inputs) && order.inputs.length === 1 ? order.inputs[0] : null;
  if (!input || input.id !== objectId || Number(input.version) !== objectVersion) return unknown("stored_order_input_mismatch");
  if (typeof rpc !== "function" || typeof listPayoutObjects !== "function") return unknown("chain_reads_unavailable");

  let height = 0;
  try {
    const status = await rpc("status", {});
    height = safeHeight(status?.block_height ?? status?.height);
  } catch {
    height = 0;
  }
  if (!height) return unknown("chain_height_unavailable");

  const findPayment = async () => {
    try {
      const answer = await rpc("tx", { tx_id: orderHash });
      return answer && typeof answer === "object" ? "found" : "unreadable";
    } catch (error) {
      return safeText(error?.code || error?.message, 80) === "rpc_tx_not_found" ? "absent" : "unreadable";
    }
  };
  const first = await findPayment();
  if (first === "found") return { state: ORDER_STATES.ANCHORED, height, closesAt };
  if (first !== "absent") return unknown("payment_lookup_failed", { height, closesAt });
  if (height < closesAt) return { state: ORDER_STATES.OPEN, height, closesAt };

  let listed = null;
  try {
    listed = await listPayoutObjects();
  } catch {
    listed = null;
  }
  if (!Array.isArray(listed)) return unknown("object_listing_failed", { height, closesAt });
  // The payment is looked for again after the listing, so both answers describe a chain past the order's close.
  const second = await findPayment();
  if (second === "found") return { state: ORDER_STATES.ANCHORED, height, closesAt };
  if (second !== "absent") return unknown("payment_lookup_failed", { height, closesAt });

  const matches = listed.filter((object) => object?.objectId === objectId);
  if (matches.length > 1) return unknown("object_listed_twice", { height, closesAt });
  if (matches.length === 0) return { state: ORDER_STATES.INPUT_GONE, height, closesAt };
  const [object] = matches;
  const version = Number(object.version);
  let valueAtoms = null;
  let storedValue = null;
  try {
    valueAtoms = BigInt(object.valueAtoms);
    storedValue = BigInt(persisted.amountAtoms || 0) + BigInt(persisted.feeAtoms || 0) + BigInt(persisted.changeAtoms || 0);
  } catch {
    return unknown("object_value_unreadable", { height, closesAt });
  }
  if (!Number.isSafeInteger(version) || version < objectVersion) return unknown("object_version_went_back", { height, closesAt });
  if (version === objectVersion) return { state: ORDER_STATES.EXPIRED_UNANCHORED, height, closesAt };
  // A cancellation moves the version and nothing else. The order spent the whole object: amount, fee and change.
  if (valueAtoms <= 0n || valueAtoms !== storedValue) return unknown("object_value_changed", { height, closesAt });
  return {
    state: ORDER_STATES.CANCELLED,
    height,
    closesAt,
    recoveredObject: { objectId, version, valueAtoms: valueAtoms.toString(), nonce: 0 },
  };
}

// For the payout driver: a cancellation proved by the input's move to a higher version, or nothing. The driver asks
// for a payout still marked as being sent only once that send was abandoned (submissionAbandoned), and takes a
// confirmation from the store only for the row that still holds the order.
export async function cancellationFromOrderFate(readOrderFate, persisted) {
  if (typeof readOrderFate !== "function") return null;
  const fate = await Promise.resolve().then(() => readOrderFate(persisted)).catch(() => null);
  if (fate?.state !== ORDER_STATES.CANCELLED || !fate.recoveredObject) return null;
  if (fate.recoveredObject.objectId !== persisted.objectId) return null;
  if (!(Number(fate.recoveredObject.version) > Number(persisted.objectVersion))) return null;
  return { kind: CANCELLATION_KIND_VERSION_ADVANCED, recoveredObject: { ...fate.recoveredObject, version: Number(fate.recoveredObject.version) } };
}

// A send still marked as in progress long after any send could be: the worker that claimed it is gone. A worker
// that is merely slow keeps its claim, so its own bookkeeping is never pulled from under it.
export const SUBMISSION_ABANDONED_AFTER_MS = 10 * 60 * 1000;
export function submissionAbandoned(persisted, nowMs = Date.now()) {
  const updated = Date.parse(persisted?.updatedAt || "");
  return Number.isFinite(updated) && nowMs - updated > SUBMISSION_ABANDONED_AFTER_MS;
}

// The orders a payout row has already had cancelled, kept when the reward is issued again in the same row.
export function cancelledOrderHistory(cancelled = null) {
  if (cancelled?.status !== "cancelled") return {};
  return {
    cancelledOrders: [
      ...(Array.isArray(cancelled.cancelledOrders) ? cancelled.cancelledOrders : []),
      {
        orderHash: cancelled.orderHash,
        lockId: cancelled.lockId || "",
        objectId: cancelled.objectId,
        objectVersion: cancelled.objectVersion,
        cancellation: typeof cancelled.cancellation === "string" ? cancelled.cancellation : cancelled.cancellation?.kind || "cancelled",
      },
    ],
  };
}

function u64be(value) {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  return out;
}

function u32be(value) {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(Number(value));
  return out;
}

function textBe(value) {
  const bytes = Buffer.from(String(value), "utf8");
  return Buffer.concat([u64be(bytes.length), bytes]);
}

// Matches postfiat_execution::fastpay_cancel_reservation_id.
export function fastpayCancelReservationId(lockId) {
  return createHash("sha3-384")
    .update(Buffer.from(FASTPAY_CANCEL_RESERVATION_DOMAIN_V1, "utf8"))
    .update(Buffer.from([0]))
    .update(Buffer.from(String(lockId), "utf8"))
    .digest("hex");
}

// Matches postfiat_types::FastPayCancelAttestationV1::signing_bytes byte-for-byte.
export function fastpayCancelAttestationSigningBytes(attestation = {}) {
  const { domain = {} } = attestation;
  const inputs = Array.isArray(attestation.inputs) ? attestation.inputs : [];
  return Buffer.concat([
    Buffer.from(FASTPAY_CANCEL_ATTESTATION_SIGNING_TAG_V1, "utf8"),
    textBe(attestation.schema),
    textBe(domain.schema),
    textBe(domain.chain_id),
    textBe(domain.genesis_hash),
    u32be(domain.protocol_version),
    textBe(domain.registry_id),
    u64be(attestation.committee_epoch),
    textBe(attestation.lock_id),
    u64be(inputs.length),
    ...inputs.flatMap((input) => [textBe(input.id), u64be(input.version)]),
    textBe(attestation.validator_id),
  ]);
}

// The attestation on the wire names the order's lock. What a validator signs names the reservation of that lock,
// `fastpayCancelReservationId(lock)`; a chain before that rule signs the lock itself. Both are taken, as the
// chain's own filing builder does (verify_fastpay_cancel_reservation, then verify_fastpay_cancel_attestation_v1).
// Returns which form verified, "reservation" or "lock", or "" when neither did. The two forms never count towards
// one quorum: the chain's builder refuses a mix.
export function verifyFastPayCancelAttestation(attestation, validatorPublicKeyHex, order) {
  try {
    if (!attestation || attestation.schema !== FASTPAY_CANCEL_ATTESTATION_SCHEMA_V1) return "";
    const lockId = order?.recovery?.lock_id;
    const inputs = Array.isArray(attestation.inputs) ? attestation.inputs : [];
    if (attestation.lock_id !== lockId || inputs.length !== order.inputs.length
        || inputs.some((input, index) => input?.id !== order.inputs[index].id || Number(input.version) !== Number(order.inputs[index].version))) {
      return "";
    }
    const { domain } = attestation;
    if (!domain || domain.schema !== order.domain.schema || domain.chain_id !== order.domain.chain_id
        || domain.genesis_hash !== order.domain.genesis_hash
        || Number(domain.protocol_version) !== Number(order.domain.protocol_version)) return "";
    const publicKey = Buffer.from(String(validatorPublicKeyHex), "hex");
    const signature = Buffer.from(String(attestation.signature_hex), "hex");
    if (publicKey.length !== ml_dsa87.lengths.publicKey || signature.length !== ml_dsa87.lengths.signature) return "";
    const context = Buffer.from(FASTPAY_CANCEL_ATTESTATION_CONTEXT_V1, "utf8");
    const signedOver = (signedLock) => ml_dsa87.verify(
      signature, fastpayCancelAttestationSigningBytes({ ...attestation, lock_id: signedLock }), publicKey, { context }
    );
    if (signedOver(fastpayCancelReservationId(lockId))) return "reservation";
    return signedOver(lockId) ? "lock" : "";
  } catch {
    return "";
  }
}

function committeeMembers(committeeReport) {
  const committee = committeeReport?.committee && typeof committeeReport.committee === "object" ? committeeReport.committee : null;
  const validators = Array.isArray(committee?.validators) ? committee.validators : [];
  const quorum = Number(committee?.quorum);
  if (!committee || !validators.length || !Number.isSafeInteger(quorum) || quorum < 1 || quorum > validators.length) {
    throw new Error("fastpay_cancel_committee_unavailable");
  }
  return { committee, validators, quorum };
}

// The stored signed order carries bookkeeping beside the three fields the chain takes.
export function wireSignedOrder(signedOrder = {}) {
  return { order: signedOrder.order, owner_pubkey_hex: signedOrder.owner_pubkey_hex, owner_signature_hex: signedOrder.owner_signature_hex };
}

// The checks made before any validator is asked: the order is ours, whole, owner-signed, and past its close.
export function assertCancellableOrder(signedOrder, { height } = {}) {
  const order = signedOrder?.order;
  if (!order || !signedOrder.owner_pubkey_hex || !signedOrder.owner_signature_hex) throw new Error("fastpay_cancel_signed_order_required");
  if (order.recovery?.lock_id !== fastpayTransferLockIdV1(order)) throw new Error("fastpay_cancel_lock_id_mismatch");
  if (!verifyOwnedTransferV3Signature(signedOrder)) throw new Error("fastpay_cancel_owner_signature_invalid");
  const closesAt = safeHeight(order.recovery.recovery_closes_at_height);
  const next = safeHeight(height) + 1;
  if (!closesAt || next <= 1) throw new Error("fastpay_cancel_height_unavailable");
  if (next < closesAt) throw new Error(`fastpay_cancel_before_decision_height:${next}:${closesAt}`);
  return { order, orderHash: fastpayTransferOrderDigestV3(order), lockId: order.recovery.lock_id, closesAt };
}

// Asks the committee's validators, one after another, to attest that the expired order may be cancelled, and stops
// at a quorum. Asking makes a validator reserve the order's inputs, so this is not a read: call it only to cancel.
export async function collectCancelAttestations({ rpc, signedOrder, committeeReport, attestingEpoch = null } = {}) {
  const { committee, validators, quorum } = committeeMembers(committeeReport);
  const order = signedOrder.order;
  const orderJson = JSON.stringify({ operation: "transfer", signed_order: wireSignedOrder(signedOrder) });
  const byForm = { reservation: [], lock: [] };
  let attestations = [];
  const refusals = [];
  for (const validator of validators) {
    const validatorId = safeText(validator.validator_id, 256);
    let answer = null;
    try {
      // The epoch of the attesting committee goes with the request: a proxy routes by it, a node ignores it.
      answer = await rpc("owned_cancel_attest_v3", {
        validator_id: validatorId, order_json: orderJson, attesting_epoch: Number(attestingEpoch || committee.committee_epoch),
      });
    } catch (error) {
      refusals.push({ validatorId, error: safeText(error?.message || error, 300) });
      continue;
    }
    const form = answer?.validator_id === validatorId
      && Number(answer.committee_epoch) === Number(committee.committee_epoch)
      && answer.domain?.registry_id === committee.registry_root
      ? verifyFastPayCancelAttestation(answer, validator.public_key_hex, order)
      : "";
    if (!form) {
      refusals.push({ validatorId, error: "attestation_not_verified" });
      continue;
    }
    byForm[form].push(answer);
    if (byForm[form].length === quorum) {
      attestations = byForm[form];
      break;
    }
  }
  if (attestations.length < quorum) {
    const most = Math.max(byForm.reservation.length, byForm.lock.length);
    throw Object.assign(new Error(`fastpay_cancel_quorum_not_met:${most}:${quorum}`), { refusals, attestations: most });
  }
  attestations.sort((left, right) => Buffer.compare(Buffer.from(left.validator_id, "utf8"), Buffer.from(right.validator_id, "utf8")));
  return { attestations, refusals, committee, quorum };
}

// The decision the chain's filing encoder takes: the owner-signed order as it was stored, the attestations, and the
// height of the block it is meant for.
export function buildCancelDecisionTransaction({ signedOrder, attestations, submittedAtHeight } = {}) {
  const height = safeHeight(submittedAtHeight);
  if (!height) throw new Error("fastpay_cancel_submit_height_required");
  if (!Array.isArray(attestations) || !attestations.length) throw new Error("fastpay_cancel_attestations_required");
  return {
    operation: {
      kind: "fast_pay_recovery_decision",
      request: {
        schema: FASTPAY_RECOVERY_DECISION_REQUEST_SCHEMA_V1,
        submitted_at_height: height,
        signed_order: { operation: "transfer", signed_order: wireSignedOrder(signedOrder) },
        cancel_attestations: attestations,
      },
    },
  };
}
