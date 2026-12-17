// Filling the reward pool from the chain. The pool holds only the objects it was told about; these helpers tell it
// about the payout account's FastPay objects the chain lists.

export function recoveryWindowHeights(window) {
  const heights = {
    committee_epoch: Number(window?.committee_epoch || 0),
    valid_from_height: Number(window?.valid_from_height || 0),
    expires_at_height: Number(window?.expires_at_height || 0),
    recovery_closes_at_height: Number(window?.recovery_closes_at_height || 0),
  };
  if (
    !heights.committee_epoch ||
    !heights.valid_from_height ||
    !(heights.expires_at_height >= heights.valid_from_height) ||
    !(heights.recovery_closes_at_height > heights.expires_at_height)
  ) {
    throw new Error("fastpay_recovery_window_invalid");
  }
  return heights;
}

// The heights of a window read later, refused if the committee is no longer the one the order was priced for.
export function sameCommitteeHeights(later, { committeeEpoch, committeeSize, committeeQuorum }) {
  const { committee_epoch: laterEpoch, ...heights } = recoveryWindowHeights(later);
  if (laterEpoch !== committeeEpoch
      || (later?.committee_size ?? later?.committeeSize ?? null) !== committeeSize
      || (later?.quorum ?? later?.committee_quorum ?? null) !== committeeQuorum) {
    throw new Error("fastpay_committee_changed_during_pool_sync");
  }
  return heights;
}

// Adds the objects the pool has never seen. A known object keeps the state the pool gave it.
export async function addChainObjectsToPool({ store, listPayoutObjects, payoutAccount }) {
  const onChain = await listPayoutObjects();
  const { inserted } = await store.seedObjects(onChain);
  console.info("fastpay_payout_pool_sync", {
    payoutAccount,
    chainObjects: onChain.length,
    chainAtoms: onChain.reduce((sum, obj) => sum + BigInt(obj.valueAtoms), 0n).toString(),
    added: inserted,
  });
  return inserted;
}

function recipientError(code, recipientAccount, retryable) {
  return Object.assign(new Error(code), { code, status: retryable ? 503 : 409, submissionAttempted: false, retryable, recipientAccount });
}

// The chain's own record of an account. Anything but a well-formed answer for this address is a retry, never a
// guess: an unknown address still answers, with no key.
export async function readRecipientAccount(rpc, recipientAccount, code = "fastpay_recipient_onchain_key_unavailable") {
  let answer = null;
  try {
    answer = await rpc("account", { address: recipientAccount });
  } catch {
    answer = null;
  }
  const account = answer?.account && typeof answer.account === "object" ? answer.account : answer;
  const address = typeof account?.address === "string" ? account.address.toLowerCase() : "";
  if (!account || typeof account !== "object" || address !== recipientAccount.toLowerCase()) {
    throw recipientError(code, recipientAccount, true);
  }
  return answer;
}

// Refuses a reward whose recipient the chain does not show with this everyday key.
export function recipientKeyNotOnChain(recipientAccount) {
  return recipientError("fastpay_recipient_key_not_on_chain", recipientAccount, false);
}

// For an answer no key could be read from: only an account the chain states has no key is refused. An answer that
// leaves the key out or garbles it proves nothing, so it is a retry.
export function noRecipientKeyError(answer, recipientAccount) {
  const account = answer?.account && typeof answer.account === "object" ? answer.account : answer;
  const statesNoKey = account?.public_key_hex === null && !account.everyday_public_key_hex && !account.root_authority;
  return statesNoKey
    ? recipientKeyNotOnChain(recipientAccount)
    : recipientError("fastpay_recipient_onchain_key_unavailable", recipientAccount, true);
}
