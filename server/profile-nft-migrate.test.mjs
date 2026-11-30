import test from "node:test";
import assert from "node:assert/strict";
import { profileNftMigrate } from "./profile-nft-migrate.js";
import { deriveL1AccountFromSeedPhrase, signL1Bytes } from "../shared/l1-unified-kdf.js";

const TOKEN = "00090000FA2BB13BA1C9DA4F153670D4F67DD7871F2F5DD1258BA1B300000018";
const OLD_OWNER = "rPo8GkCA9YMKzuJGTHbj11kdVfPqSJHxNx";
const ISSUER = "pfcb6a5522586563466c7cd23550c7c269b4314584";
const openEnv = { NFT_MIGRATION_OPEN: "true", L1_RELAY_URL: "https://relay.example", L1_RELAY_TOKEN: "t".repeat(40), PINATA_API_KEY: "k", PINATA_API_SECRET: "s" };

function harness(env = openEnv) {
  const rows = new Map();
  const relay = { jobs: [], minted: false, pins: [] };
  const store = {
    get: async (id) => rows.get(id) || null,
    save: async (id, patch) => {
      const next = { nftoken_id: id, ...(rows.get(id) || {}), ...patch, updated_at: "now" };
      rows.set(id, next);
      return next;
    },
  };
  const fetchImpl = async (url, init) => {
    const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
    if (String(url).includes("pinata")) {
      const name = init.body.get("file").name;
      relay.pins.push(name);
      return reply(200, { IpfsHash: name.slice("nft-claim-".length, -".bin".length) });
    }
    const body = JSON.parse(init.body);
    assert.equal(init.headers.Authorization, `Bearer ${openEnv.L1_RELAY_TOKEN}`);
    if (String(url).endsWith("/nft/migrate")) {
      relay.jobs.push(body);
      return reply(202, { ok: true, accepted: true, running: true });
    }
    return reply(200, {
      ok: true,
      nftokenId: body.nftokenId,
      running: false,
      error: "",
      issuer: ISSUER,
      chainId: "postfiat-wan-devnet-2",
      collectionId: "TASKNODE-PROFILE-V1",
      item: relay.minted
        ? { status: "minted", mintedHeight: 2051, mintTxHash: "MINT", metadataUri: "ipfs://meta", metadataHash: "aa", targetNftId: rows.get(TOKEN)?.target_nft_id, burnLedgerIndex: 77 }
        : null,
    });
  };
  const burns = [];
  const call = (payload, session = { accountId: "acct_1" }) =>
    profileNftMigrate({
      method: "POST",
      payload,
      session,
      linkedWalletAddress: OLD_OWNER,
      env,
      fetchImpl,
      store,
      loadNft: async ({ accountId }) =>
        accountId === "acct_1" || accountId === "acct_2"
          ? { id: "nft_1", nftTokenId: TOKEN, walletAddress: OLD_OWNER, title: "Logit Stream Purifier", imageCid: "bafyimg" }
          : null,
      prepareBurn: async (fields) => ({ txJson: { TransactionType: "NFTokenBurn", Account: fields.account, NFTokenID: fields.nftokenId, Memos: [{ Memo: { MemoType: fields.memoTypeHex, MemoData: fields.memoDataHex } }] } }),
      submitBurn: async (fields) => {
        burns.push(fields);
        return { txHash: "cd".repeat(32), ledgerIndex: 77 };
      },
    });
  return { rows, relay, burns, call };
}

test("A user migration goes claim, burn, mint, and each step is checked", async () => {
  const { rows, relay, burns, call } = harness();
  const owner = deriveL1AccountFromSeedPhrase("abandon ".repeat(11) + "about");
  const publicKeyHex = Buffer.from(owner.publicKey).toString("hex");

  assert.equal((await call({ phase: "status", nftId: "nft_1" })).body.phase, "not_started");
  assert.equal((await call({ phase: "burn", nftId: "nft_1", signedTxBlob: "00" })).body.error, "profile_nft_migration_not_started");

  const started = await call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex });
  assert.equal(started.status, 200);
  assert.equal(started.body.phase, "claim_pending");
  assert.equal(started.body.migration.newOwnerAccount, owner.account);
  assert.equal(started.body.migration.migrationIssuerAccount, ISSUER);

  // A signature from a different key is refused, and nothing is pinned or offered for burning.
  const stranger = deriveL1AccountFromSeedPhrase("legal winner thank year wave sausage worth useful legal winner thank yellow");
  const preimage = new Uint8Array(Buffer.from(started.body.claimPreimageHex, "hex"));
  const forged = await call({ phase: "claim", nftId: "nft_1", signatureHex: Buffer.from(signL1Bytes(stranger.secretKey, preimage)).toString("hex") });
  assert.equal(forged.status, 400);
  assert.match(forged.body.error, /claim_signature_invalid/);
  assert.equal(relay.pins.length, 0);

  const claimed = await call({ phase: "claim", nftId: "nft_1", signatureHex: Buffer.from(signL1Bytes(owner.secretKey, preimage)).toString("hex") });
  assert.equal(claimed.body.phase, "burn_ready");
  assert.equal(relay.pins.length, 1, "the signed claim is pinned before any burn is offered");
  const row = rows.get(TOKEN);
  assert.equal(claimed.body.txJson.NFTokenID, TOKEN);
  assert.equal(claimed.body.txJson.Memos[0].Memo.MemoData, row.claim_hash_hex);

  // Asking to start again at this point returns the same burn, not a new claim.
  const resumed = await call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex });
  assert.equal(resumed.body.phase, "burn_ready");
  assert.equal(rows.get(TOKEN).claim_hash_hex, row.claim_hash_hex);

  // Another account cannot touch this migration.
  assert.equal((await call({ phase: "status", nftId: "nft_1" }, { accountId: "acct_2" })).status, 403);

  const burned = await call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" });
  assert.equal(burned.body.phase, "minting");
  assert.equal(burns[0].expectedMemoDataHex, row.claim_hash_hex);
  assert.equal(burns[0].expectedAccount, OLD_OWNER);
  assert.equal(relay.jobs.length, 1);
  assert.equal(relay.jobs[0].burnTxHash, "CD".repeat(32));
  assert.equal(relay.jobs[0].newOwnerAccount, owner.account);
  assert.equal(relay.jobs[0].entry.imageCid, "bafyimg");

  // A second burn request is refused: the old NFT is already gone.
  assert.equal((await call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" })).body.error, "profile_nft_migration_wrong_step");
  assert.equal(burns.length, 1);

  relay.minted = true;
  const done = await call({ phase: "status", nftId: "nft_1" });
  assert.equal(done.body.phase, "minted");
  assert.equal(done.body.migration.mintedHeight, 2051);
  assert.equal(done.body.migration.burnValidated, true);
  assert.equal(done.body.migration.burnTxHash, "CD".repeat(32));
  assert.equal((await call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex })).body.phase, "minted");
});

test("Migration needs a session, a linked wallet and an old-chain NFT", async () => {
  const { call } = harness();
  assert.equal((await call({ phase: "status", nftId: "nft_1" }, null)).status, 401);
  assert.equal((await call({ phase: "status", nftId: "nft_1" }, { accountId: "acct_x" })).status, 404);
});

test("While moves are closed nothing new is claimed or burned, and a burned NFT still finishes", async () => {
  const closedEnv = { ...openEnv, NFT_MIGRATION_OPEN: "" };
  const owner = deriveL1AccountFromSeedPhrase("abandon ".repeat(11) + "about");
  const publicKeyHex = Buffer.from(owner.publicKey).toString("hex");

  // A move that was never started: refused, with words a user can read. Checking progress still works.
  const fresh = harness(closedEnv);
  const refused = await fresh.call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error, "nft_migration_closed");
  assert.match(refused.body.message, /paused until the new chain is live/);
  assert.equal(fresh.rows.size, 0, "no claim is recorded");
  assert.equal((await fresh.call({ phase: "status", nftId: "nft_1" })).body.phase, "not_started");

  // A claim that was signed before the close, with nothing burned yet: no burn is accepted.
  const half = harness(openEnv);
  const started = await half.call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex });
  const preimage = new Uint8Array(Buffer.from(started.body.claimPreimageHex, "hex"));
  await half.call({ phase: "claim", nftId: "nft_1", signatureHex: Buffer.from(signL1Bytes(owner.secretKey, preimage)).toString("hex") });
  assert.equal(half.rows.get(TOKEN).status, "claim_signed");
  const closedCall = (payload) => profileNftMigrate({
    method: "POST", payload, session: { accountId: "acct_1" }, linkedWalletAddress: OLD_OWNER, env: closedEnv,
    fetchImpl: async () => { throw new Error("the relay must not be called"); },
    store: { get: async (id) => half.rows.get(id) || null, save: async () => { throw new Error("nothing may be saved"); } },
    loadNft: async () => ({ id: "nft_1", nftTokenId: TOKEN, walletAddress: OLD_OWNER }),
    prepareBurn: async () => { throw new Error("no burn may be prepared"); },
    submitBurn: async () => { throw new Error("no burn may be submitted"); },
  });
  for (const payload of [
    { phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex },
    { phase: "claim", nftId: "nft_1", signatureHex: "00" },
    { phase: "burn", nftId: "nft_1", signedTxBlob: "AB" },
  ]) {
    const answer = await closedCall(payload);
    assert.equal(answer.body.error, "nft_migration_closed", payload.phase);
  }

  // A burn that was already submitted is owed: it is still pushed to the relay and still finishes.
  const owed = harness(openEnv);
  const begun = await owed.call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex });
  const pre = new Uint8Array(Buffer.from(begun.body.claimPreimageHex, "hex"));
  await owed.call({ phase: "claim", nftId: "nft_1", signatureHex: Buffer.from(signL1Bytes(owner.secretKey, pre)).toString("hex") });
  await owed.call({ phase: "burn", nftId: "nft_1", signedTxBlob: "AB" });
  assert.equal(owed.rows.get(TOKEN).status, "minting");
  const afterClose = harness(closedEnv);
  afterClose.rows.set(TOKEN, owed.rows.get(TOKEN));
  const resumed = await afterClose.call({ phase: "start", nftId: "nft_1", newOwnerPublicKeyHex: publicKeyHex });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.phase, "minting");
  assert.equal(afterClose.relay.jobs.length, 1, "the owed mint is sent to the relay again");
  afterClose.relay.minted = true;
  assert.equal((await afterClose.call({ phase: "status", nftId: "nft_1" })).body.phase, "minted");
});
