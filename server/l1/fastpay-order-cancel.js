// Cancels one stored FastPay order on the chain. Run by an operator (scripts/l1-fastpay-cancel-order.mjs), one
// order at a time; the payout worker never calls this. It only reads until `submit` is set.
//
// The order needs no new signature: the chain takes the owner-signed order as it was stored, while the key that
// signed it is still the account's key. Its recipients must be known to the chain, as for a payment; an order to a
// key no account has appointed is refused by every validator and cannot be cancelled until that key is appointed.
import {
  STORED_ORDER_STATES,
  assertCancellableOrder,
  buildCancelDecisionTransaction,
  collectCancelAttestations,
  readStoredOrderFate,
  wireSignedOrder,
} from "./fastpay-stuck-orders.js";
import { fastpayTransferOrderDigestV3, safeText } from "./fastpay-order.js";
import { appointedEverydayKey } from "../../shared/l1-everyday-key.js";

// The fields of a payout row the fate reader needs, taken from the signed order alone.
export function storedOrderView(signedOrder = {}, ownerPubkeyHex = "") {
  const order = signedOrder?.order;
  const outputs = Array.isArray(order?.outputs) ? order.outputs : [];
  const owner = safeText(ownerPubkeyHex || signedOrder?.owner_pubkey_hex, 8192).toLowerCase();
  const isOwner = (output) => safeText(output?.owner_pubkey_hex, 8192).toLowerCase() === owner;
  const toOwner = outputs.filter(isOwner);
  const toOthers = outputs.filter((output) => !isOwner(output));
  const sum = (rows) => rows.reduce((total, row) => total + BigInt(row.value), 0n);
  return {
    order,
    signedOrder,
    orderHash: order ? fastpayTransferOrderDigestV3(order) : "",
    lockId: order?.recovery?.lock_id || "",
    objectId: order?.inputs?.[0]?.id || "",
    objectVersion: Number(order?.inputs?.[0]?.version),
    amountAtoms: sum(toOthers).toString(),
    changeAtoms: sum(toOwner).toString(),
    feeAtoms: String(order?.fee ?? 0),
  };
}

// The chain cancels an order only while every key it pays is a key some account has appointed. Given the account the
// order pays, says whether the chain shows that account with the key the order pays as its current key: true, false,
// or null when that cannot be told (no account named, the account not read, or more than one key paid). False is a
// warning, not a verdict: the chain also takes a key the account appointed earlier, and the cancel attempt decides.
export async function recipientKeyOnChain({ rpc, signedOrder, recipientAccount = "" } = {}) {
  const owner = safeText(signedOrder?.owner_pubkey_hex, 8192).toLowerCase();
  const paid = (Array.isArray(signedOrder?.order?.outputs) ? signedOrder.order.outputs : [])
    .map((output) => safeText(output?.owner_pubkey_hex, 8192).toLowerCase())
    .filter((key) => key && key !== owner);
  if (!paid.length) return true;
  if (!recipientAccount || new Set(paid).size !== 1) return null;
  const answer = await rpc("account", { address: recipientAccount }).catch(() => null);
  const account = answer?.account && typeof answer.account === "object" ? answer.account : answer;
  if (!account || typeof account !== "object" || String(account.address || "").toLowerCase() !== recipientAccount.toLowerCase()) return null;
  return appointedEverydayKey(account) === paid[0];
}

export async function cancelStoredOrderOnChain({
  rpc,
  signedOrder,
  listPayoutObjects,
  buildFiling,
  submit = false,
  attestingEpoch = null,
  maxSubmitAttempts = 3,
  log = () => {},
} = {}) {
  if (typeof rpc !== "function" || typeof listPayoutObjects !== "function") throw new Error("fastpay_cancel_chain_access_required");
  const persisted = storedOrderView(signedOrder);
  const before = await readStoredOrderFate({ persisted, rpc, listPayoutObjects });
  const base = { orderHash: persisted.orderHash, lockId: persisted.lockId, objectId: persisted.objectId, objectVersion: persisted.objectVersion, before };
  if (before.state !== STORED_ORDER_STATES.EXPIRED_UNANCHORED) {
    return { ...base, action: "none", reason: `order_is_${before.state}` };
  }
  try {
    assertCancellableOrder(wireSignedOrder(signedOrder), { height: before.height });
  } catch (error) {
    return { ...base, action: "refused", reason: safeText(error?.message, 200) };
  }
  if (!submit) return { ...base, action: "would_cancel" };
  if (typeof buildFiling !== "function") throw new Error("fastpay_cancel_filing_builder_required");

  // The order must name the committee the chain recorded for its epoch. The attesting committee is the one named,
  // else the one admitting orders now, else the order's own when none admits orders any more.
  const { order } = signedOrder;
  const orderCommittee = await rpc("fastpay_recovery_committee", { epoch: Number(order.recovery.committee_epoch) }).catch(() => null);
  if (!orderCommittee?.committee || orderCommittee.committee.registry_root !== order.domain.registry_id
      || orderCommittee.committee.chain_id !== order.domain.chain_id || orderCommittee.committee.genesis_hash !== order.domain.genesis_hash) {
    return { ...base, action: "refused", reason: "fastpay_cancel_order_committee_mismatch" };
  }
  const committeeReport = attestingEpoch
    ? await rpc("fastpay_recovery_committee", { epoch: Number(attestingEpoch) })
    : await rpc("fastpay_recovery_committee", {}).catch(() => orderCommittee);
  let collected = null;
  try {
    collected = await collectCancelAttestations({ rpc, signedOrder, committeeReport, attestingEpoch });
  } catch (error) {
    return { ...base, action: "refused", reason: safeText(error?.message, 200), refusals: error?.refusals || [] };
  }
  log("attestations", { orderHash: persisted.orderHash, count: collected.attestations.length, refusals: collected.refusals });

  let lastError = "";
  for (let attempt = 1; attempt <= maxSubmitAttempts; attempt += 1) {
    // The decision names the block it is meant for. A block that passes in between makes it stale, not wrong.
    const status = await rpc("status", {});
    const submittedAtHeight = Number(status?.block_height ?? status?.height) + 1;
    const transaction = buildCancelDecisionTransaction({ signedOrder, attestations: collected.attestations, submittedAtHeight });
    // The chain takes the compact filing from its activation height and the text form before it.
    const activation = status?.fastpay_compact_recovery_activation_height;
    const compact = Number.isSafeInteger(activation) && activation > 0 && submittedAtHeight >= activation;
    const filingJson = await buildFiling({ committee: collected.committee, transaction, compact });
    try {
      const result = await rpc("mempool_submit_fastlane_primary_finality", { fastlane_primary_json: filingJson });
      const receipt = result?.finality?.receipt;
      if (receipt?.accepted === false) lastError = safeText(`receipt_refused:${receipt.code || ""}:${receipt.message || ""}`, 300);
      log("submitted", { orderHash: persisted.orderHash, attempt, submittedAtHeight, compact, txId: result?.tx_id || receipt?.tx_id || "", accepted: receipt?.accepted ?? null });
    } catch (error) {
      lastError = safeText(error?.message || error, 300);
      log("submit_failed", { orderHash: persisted.orderHash, attempt, submittedAtHeight, error: lastError });
    }
    const after = await readStoredOrderFate({ persisted, rpc, listPayoutObjects });
    if (after.state === STORED_ORDER_STATES.CANCELLED) {
      return { ...base, action: "cancelled", after, attestations: collected.attestations.length, attempts: attempt };
    }
    if (after.state !== STORED_ORDER_STATES.EXPIRED_UNANCHORED) {
      return { ...base, action: "stopped", reason: `order_is_${after.state}`, after, attempts: attempt };
    }
  }
  return { ...base, action: "not_cancelled", reason: lastError || "decision_not_in_a_block", attempts: maxSubmitAttempts };
}
