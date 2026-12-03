import assert from "node:assert/strict";
import test from "node:test";
import { createRuntimeWalletGrantStore } from "../server/runtime-store-wallet-grants.js";

function makeSafeId(value) {
  return String(value || "").trim();
}

function makeOauthAccount({ accountId, provider = "x", providerUserId = "123456", username = "member" }) {
  return {
    id: accountId,
    status: "active",
    primaryProvider: provider,
    primaryEmailCanonical: "",
    linkedProviders: [
      {
        id: provider,
        kind: "oauth",
        status: "linked",
        providerUserId,
        username,
      },
    ],
  };
}

function makeEmptyRuntimeState() {
  return {
    accounts: {},
    accountWallets: {},
    walletInitiationGrants: [],
    accountDeletionAudits: [],
  };
}

test("resolveWalletInitiationGrantStatus reads durable Postgres OAuth accounts when local runtime cache is empty", async () => {
  for (const provider of ["x", "github", "discord", "telegram"]) {
    const accountId = `acct_oauth_${provider}_cold`;
    const walletAddress = `rTestWallet${provider.toUpperCase()}111111111111`;
    const durableAccount = makeOauthAccount({ accountId, provider, providerUserId: `uid_${provider}` });
    const state = makeEmptyRuntimeState();
    let saves = 0;

    const store = createRuntimeWalletGrantStore({
      state,
      saveState: () => { saves += 1; },
      safeId: makeSafeId,
      walletCreatedInAccountForRecord: () => false,
      loadDurableContext: async ({ accountId: requested }) => {
        assert.equal(requested, accountId);
        return { enabled: true, account: durableAccount, linkedWallet: null };
      },
      mergeDurableStatus: async (status) => status,
      reserveDurableGrant: async () => ({ ok: true }),
      updateDurableGrant: async ({ grantId, status, txHash, faucetAddress }) => ({
        ok: true,
        grant: { id: grantId, status, txHash: txHash || null, faucetAddress: faucetAddress || null },
      }),
    });

    const status = await store.resolveWalletInitiationGrantStatus({ accountId, walletAddress });
    assert.equal(status.eligible, true, `expected ${provider} account to be eligible despite empty state.accounts`);
    assert.equal(status.reason, null);
    assert.equal(status.provider, provider);
    assert.equal(status.identities.length, 1);

    const reserved = await store.reserveWalletInitiationGrant({ accountId, walletAddress });
    assert.equal(reserved.ok, true);
    assert.equal(reserved.grant.accountId, accountId);
    assert.equal(reserved.grant.walletAddress, walletAddress);
    assert.equal(saves, 1);
  }
});

test("durable Postgres account supersedes stale email-only runtime cache and respects deleted/merged accounts", async () => {
  const accountId = "acct_stale_local_cache";
  const state = makeEmptyRuntimeState();
  state.accounts[accountId] = {
    id: accountId,
    status: "active",
    primaryProvider: "email",
    primaryEmailCanonical: "member@example.com",
    linkedProviders: [],
  };

  const upgradedStore = createRuntimeWalletGrantStore({
    state,
    saveState: () => {},
    safeId: makeSafeId,
    walletCreatedInAccountForRecord: () => false,
    loadDurableContext: async () => ({
      enabled: true,
      account: makeOauthAccount({ accountId, provider: "x", providerUserId: "x_999" }),
      linkedWallet: null,
    }),
    mergeDurableStatus: async (status) => status,
  });
  const upgraded = await upgradedStore.resolveWalletInitiationGrantStatus({ accountId });
  assert.equal(upgraded.eligible, true);
  assert.equal(upgraded.provider, "x");

  const deletedStore = createRuntimeWalletGrantStore({
    state,
    saveState: () => {},
    safeId: makeSafeId,
    walletCreatedInAccountForRecord: () => false,
    loadDurableContext: async () => ({ enabled: true, account: null, linkedWallet: null }),
    mergeDurableStatus: async (status) => status,
  });
  const deleted = await deletedStore.resolveWalletInitiationGrantStatus({ accountId });
  assert.equal(deleted.eligible, false);
  assert.equal(deleted.reason, "account_not_found");
});

test("usdc_top_up eligibility reads durable linked wallet from Postgres when local accountWallets cache is empty", async () => {
  const accountId = "acct_email_usdc";
  const walletAddress = "rEmailUsdcWallet1111111111111111";
  const state = makeEmptyRuntimeState();
  const emailAccount = {
    id: accountId,
    status: "active",
    primaryProvider: "email",
    primaryEmailCanonical: "email-user@example.com",
    linkedProviders: [],
  };

  const store = createRuntimeWalletGrantStore({
    state,
    saveState: () => {},
    safeId: makeSafeId,
    walletCreatedInAccountForRecord: () => false,
    loadDurableContext: async () => ({
      enabled: true,
      account: emailAccount,
      linkedWallet: {
        accountId,
        address: walletAddress,
        status: "linked",
        proofPurpose: "wallet_create",
        walletCreatedInAccount: true,
        proof: { purpose: "wallet_create" },
      },
    }),
    mergeDurableStatus: async (status) => status,
  });

  const status = await store.resolveWalletInitiationGrantStatus({
    accountId,
    walletAddress,
    source: "usdc_top_up",
  });
  assert.equal(status.eligible, true);
  assert.equal(status.source, "usdc_top_up");
});

test("completeWalletInitiationGrant and failWalletInitiationGrant succeed via durable DB when grant is absent from local memory", async () => {
  const state = makeEmptyRuntimeState();
  const updates = [];
  const store = createRuntimeWalletGrantStore({
    state,
    saveState: () => {},
    safeId: makeSafeId,
    walletCreatedInAccountForRecord: () => false,
    loadDurableContext: async () => ({ enabled: true, account: null, linkedWallet: null }),
    mergeDurableStatus: async (status) => status,
    updateDurableGrant: async (payload) => {
      updates.push(payload);
      return {
        ok: true,
        grant: {
          id: payload.grantId,
          status: payload.status,
          txHash: payload.txHash || null,
          error: payload.error || null,
        },
      };
    },
  });

  const completed = await store.completeWalletInitiationGrant({
    grantId: "wallet_init_cross_machine_1",
    txHash: "TXHASH123",
    faucetAddress: "rFaucet111",
  });
  assert.equal(completed.ok, true);
  assert.equal(completed.grant.status, "completed");
  assert.equal(completed.grant.txHash, "TXHASH123");

  const failed = await store.failWalletInitiationGrant({
    grantId: "wallet_init_cross_machine_2",
    error: "faucet_timeout",
  });
  assert.equal(failed.ok, true);
  assert.equal(failed.grant.status, "failed");
  assert.equal(updates.length, 2);
});

test("non-database mode falls back cleanly to local runtime state", async () => {
  const accountId = "acct_local_only";
  const state = makeEmptyRuntimeState();
  state.accounts[accountId] = makeOauthAccount({ accountId, provider: "x", providerUserId: "local_x" });
  const store = createRuntimeWalletGrantStore({
    state,
    saveState: () => {},
    safeId: makeSafeId,
    walletCreatedInAccountForRecord: () => false,
    loadDurableContext: async () => ({ enabled: false, account: null, linkedWallet: null }),
    mergeDurableStatus: async (status) => status,
  });

  const status = await store.resolveWalletInitiationGrantStatus({ accountId });
  assert.equal(status.eligible, true);
  assert.equal(status.provider, "x");
});
