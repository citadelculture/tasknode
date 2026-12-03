#!/usr/bin/env node
import assert from "node:assert/strict";
import {
  applyWalletBalanceResult,
  copyLinkedWalletAddress,
  markWalletBalanceChecking,
  mergeAppStateWithClientWalletBalance,
  walletInitiationGiftBannerState,
  walletVaultPersistenceDecision,
  walletRestoreAddressDecision,
} from "../src/features/wallet/wallet-state.js";
import {
  acceptAccountBoundaryResponse,
  accountBoundaryCaptureIsCurrent,
  beginAccountBoundaryTransition,
  cancelAccountBoundaryTransition,
  initialAccountBoundary,
} from "../src/features/settings/account-transition-boundary.js";

const linkedAddress = "rPo8GkCA9YMKzuJGTHbj11kdVfPqSJHxNx";

function stateWithWallet(wallet = {}) {
  return {
    wallet: {
      pftWallet: {
        status: "linked",
        address: linkedAddress,
      },
      pftBalanceDrops: null,
      pftBalanceStatus: "checking",
      pftBalanceSource: null,
      pftBalanceFetchedAt: null,
      pftBalanceError: "",
      ...wallet,
    },
  };
}

const readyState = stateWithWallet({
  pftBalanceDrops: "876328422435",
  pftBalanceStatus: "ready",
  pftBalanceSource: "pftl_wss",
  pftBalanceFetchedAt: "2026-05-17T01:27:32.293Z",
});
const appStateSnapshot = stateWithWallet({
  pftBalanceDrops: null,
  pftBalanceStatus: "checking",
});

const merged = mergeAppStateWithClientWalletBalance(readyState, appStateSnapshot);
assert.equal(merged.wallet.pftBalanceDrops, "876328422435");
assert.equal(merged.wallet.pftBalanceStatus, "ready");
assert.equal(merged.wallet.pftBalanceSource, "pftl_wss");

const changedWalletSnapshot = {
  wallet: {
    ...appStateSnapshot.wallet,
    pftWallet: {
      status: "linked",
      address: "rDifferentWalletAddress",
    },
  },
};
const changed = mergeAppStateWithClientWalletBalance(readyState, changedWalletSnapshot);
assert.equal(changed.wallet.pftBalanceDrops, null);
assert.equal(changed.wallet.pftBalanceStatus, "checking");

const checking = markWalletBalanceChecking(readyState, linkedAddress);
assert.equal(checking.wallet.pftBalanceDrops, "876328422435");
assert.equal(checking.wallet.pftBalanceStatus, "ready");

const refreshed = applyWalletBalanceResult(readyState, linkedAddress, {
  ok: true,
  body: {
    ok: true,
    balanceDrops: "900000000000",
    source: "pftl_wss",
    fetchedAt: "2026-05-17T01:30:00.000Z",
  },
});
assert.equal(refreshed.wallet.pftBalanceDrops, "900000000000");
assert.equal(refreshed.wallet.pftBalanceStatus, "ready");
assert.equal(refreshed.wallet.pftBalanceFetchedAt, "2026-05-17T01:30:00.000Z");

const vaultMatch = {
  challengeAccountId: "acct_a",
  capturedAccountId: "acct_a",
  derivedAddress: linkedAddress,
  liveAccountId: "acct_a",
  responseAccountId: "acct_a",
  responseAddress: linkedAddress,
};
assert.deepEqual(walletVaultPersistenceDecision(vaultMatch), { ok: true });
assert.equal(walletVaultPersistenceDecision({ ...vaultMatch, liveAccountId: "acct_b" }).error, "wallet_vault_account_mismatch");
assert.equal(walletVaultPersistenceDecision({ ...vaultMatch, challengeAccountId: "acct_b" }).error, "wallet_account_changed");
assert.equal(walletVaultPersistenceDecision({ ...vaultMatch, responseAddress: "rOtherWallet" }).error, "wallet_vault_address_mismatch");
assert.deepEqual(walletRestoreAddressDecision({ derivedAddress: linkedAddress, expectedAddress: linkedAddress }), { ok: true });
assert.equal(walletRestoreAddressDecision({ derivedAddress: "rOtherWallet", expectedAddress: linkedAddress }).error, "wallet_vault_address_mismatch");

const emptyBoundary = initialAccountBoundary();
const initialCapture = { ...emptyBoundary };
const acceptedA = acceptAccountBoundaryResponse(emptyBoundary, initialCapture, "acct_a");
assert.equal(acceptedA.ok, true);
const accountACapture = { ...acceptedA.boundary };
const switching = beginAccountBoundaryTransition(acceptedA.boundary);
assert.equal(accountBoundaryCaptureIsCurrent(switching, accountACapture), false);
assert.equal(acceptAccountBoundaryResponse(switching, accountACapture, "acct_a").error, "account_switch_session_changed");
const cancelled = cancelAccountBoundaryTransition(switching);
assert.equal(accountBoundaryCaptureIsCurrent(cancelled, accountACapture), false);
const freshCapture = { ...cancelled };
assert.equal(acceptAccountBoundaryResponse(cancelled, freshCapture, "acct_b").error, "account_switch_session_changed");

const copyOptions = {
  address: "rSyntheticPublicAddressNoFunds111111",
  linked: true,
  isCurrent: () => true,
};
for (const clipboard of [undefined, null, {}, { writeText: true }]) {
  assert.equal(await copyLinkedWalletAddress({ ...copyOptions, getClipboard: () => clipboard }), "manual");
}
assert.equal(await copyLinkedWalletAddress({
  ...copyOptions,
  getClipboard: () => { throw new Error("Clipboard access unavailable"); },
}), "manual");
assert.equal(await copyLinkedWalletAddress({
  ...copyOptions,
  getClipboard: () => ({ writeText: async () => { throw new Error("Permission denied"); } }),
}), "manual");
const writes = [];
const clipboard = { async writeText(address) { assert.equal(this, clipboard); writes.push(address); } };
assert.equal(await copyLinkedWalletAddress({ ...copyOptions, getClipboard: () => clipboard }), "copied");
assert.deepEqual(writes, [copyOptions.address]);
const mustNotAccessClipboard = () => { assert.fail("Ineligible copy accessed clipboard"); };
for (const options of [{ linked: false }, { address: "" }]) {
  assert.equal(await copyLinkedWalletAddress({ ...copyOptions, ...options, getClipboard: mustNotAccessClipboard }), "unlinked");
}
assert.equal(await copyLinkedWalletAddress({
  ...copyOptions, getClipboard: mustNotAccessClipboard, isCurrent: () => false,
}), "stale");
for (const reject of [false, true]) {
  let settle;
  let current = true;
  const pendingCopy = copyLinkedWalletAddress({
    ...copyOptions,
    getClipboard: () => ({ writeText: () => new Promise((resolve, rejectCopy) => {
      settle = () => reject ? rejectCopy(new Error("Late denial")) : resolve();
    }) }),
    isCurrent: () => current,
  });
  current = false;
  settle();
  assert.equal(await pendingCopy, "stale");
}

const oauthCreateBannerUnlocked = walletInitiationGiftBannerState({
  signedIn: true,
  walletLinked: true,
  linkedWallet: { status: "linked", address: linkedAddress, proofPurpose: "wallet_create", walletCreatedInAccount: true },
  vaultUnlocked: true,
  initiationGift: { eligible: true, amountPft: 12 },
  usdcTopUpGift: { eligible: false, reason: "usdc_top_up_required", amountPft: 12 },
});
assert.equal(oauthCreateBannerUnlocked.eligibleSource, "wallet_create");
assert.equal(oauthCreateBannerUnlocked.showGrantClaimRow, true);
assert.equal(oauthCreateBannerUnlocked.showGrantVaultRequiredRow, false);
assert.equal(oauthCreateBannerUnlocked.grantAlreadySent, false);

const oauthCreateBannerLocked = walletInitiationGiftBannerState({
  signedIn: true,
  walletLinked: true,
  linkedWallet: { status: "linked", address: linkedAddress, proofPurpose: "wallet_create", walletCreatedInAccount: true },
  vaultUnlocked: false,
  initiationGift: { eligible: true, amountPft: 12 },
  usdcTopUpGift: { eligible: false, reason: "usdc_top_up_required", amountPft: 12 },
});
assert.equal(oauthCreateBannerLocked.eligibleSource, "wallet_create");
assert.equal(oauthCreateBannerLocked.showGrantClaimRow, false);
assert.equal(oauthCreateBannerLocked.showGrantVaultRequiredRow, true);

const relinkedBanner = walletInitiationGiftBannerState({
  signedIn: true,
  walletLinked: true,
  linkedWallet: { status: "linked", address: linkedAddress, proofPurpose: "wallet_link", walletCreatedInAccount: false },
  vaultUnlocked: true,
  initiationGift: { eligible: true, amountPft: 12 },
  usdcTopUpGift: { eligible: false, reason: "wallet_create_proof_required", amountPft: 12 },
});
assert.equal(relinkedBanner.eligibleSource, null);
assert.equal(relinkedBanner.showGrantClaimRow, false);

const completedOauthBanner = walletInitiationGiftBannerState({
  signedIn: true,
  walletLinked: true,
  linkedWallet: { status: "linked", address: linkedAddress, proofPurpose: "wallet_create", walletCreatedInAccount: true },
  vaultUnlocked: true,
  initiationGift: {
    eligible: false,
    reason: "account_registered",
    amountPft: 12,
    grant: { status: "completed", amountPft: 12, txHash: "ABCD1234" },
  },
  usdcTopUpGift: { eligible: false, reason: "account_registered", amountPft: 12 },
});
assert.equal(completedOauthBanner.grantAlreadySent, true);
assert.equal(completedOauthBanner.completedGrant?.txHash, "ABCD1234");
assert.equal(completedOauthBanner.showGrantClaimRow, false);

const usdcBanner = walletInitiationGiftBannerState({
  signedIn: true,
  walletLinked: true,
  linkedWallet: { status: "linked", address: linkedAddress, proofPurpose: "wallet_create", walletCreatedInAccount: true },
  vaultUnlocked: true,
  initiationGift: { eligible: false, reason: "email_ineligible", amountPft: 12 },
  usdcTopUpGift: { eligible: true, amountPft: 12 },
});
assert.equal(usdcBanner.eligibleSource, "usdc_top_up");
assert.equal(usdcBanner.showGrantClaimRow, true);

console.log("wallet state regression ok (including clipboard failure, success, stale completion and initiation gift retry state)");
