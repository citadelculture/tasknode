import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { query, transaction, closePool } from "../server/db/pool.js";
import { createGeneratedProfileNft } from "../server/repositories/profile-nfts.js";
import { handleDirectoryRoute } from "../server/directory-routes.js";
import { handleProfileRoute } from "../server/profile-routes.js";
import { profileNftMintStart } from "../server/profile-nft-mint.js";
import { publicProfileNftArtSpec } from "../server/profile-nft-art-spec.js";

assert.ok(new URL(process.env.DATABASE_URL).pathname.endsWith("_test"));
const accountId = "fixture_nft_" + randomUUID();
const wallet = "fixture_wallet";
const spec = JSON.parse(await readFile(new URL("./profile-nft-art-fixture.json", import.meta.url)));
const art = { ...publicProfileNftArtSpec(spec), face: "woman" };
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("unexpected network access"); };
async function get(handler, path, session) {
  let body;
  await handler({ req: { method: "GET" }, url: new URL(path, "http://localhost"), session,
    json: (_res, status, result) => { assert.equal(status, 200); body = result; } });
  return body;
}

try {
  await query("INSERT INTO app_accounts(account_id,account_json) VALUES ($1,$2)", [accountId, { id: accountId, publicDisplayName: "Fixture" }]);
  await query("INSERT INTO account_linked_wallets(account_id,wallet_address) VALUES ($1,$2)", [accountId, wallet]);
  await query("INSERT INTO recommended_connection_profiles(account_id,embedding_model,embedding) VALUES ($1,'fixture',array_fill(0::real, ARRAY[1536])::vector)", [accountId]);
  await query(`INSERT INTO task_projections(task_id,account_id,status,reward_actual_pft,event_count,last_event_tx_hash,last_event_cid)
    VALUES ($1,$2,'rewarded',1,1,'fixture','fixture')`, [randomUUID(), accountId]);
  const nft = await createGeneratedProfileNft({ accountId, title: "Steel Operator", imageCid: "fixture_image", promptDigest: "fixture_private_digest" });
  await query("UPDATE profile_nfts SET metadata_json=$2 WHERE id=$1", [nft.id, { art }]);

  const leaderboard = await get(handleDirectoryRoute, "/api/directory/leaderboard", null);
  const member = await get(handleProfileRoute, "/api/profile/member?accountId=" + accountId, { accountId: "fixture_viewer" });
  const { creature, creature_level, hyperstition, momentum, colors } = art;
  const expected = { title: nft.title, imageCid: nft.imageCid, imageGatewayUrl: nft.imageGatewayUrl,
    metadataJson: { art: { creature, creature_level, hyperstition, momentum, colors } } };
  assert.deepEqual(leaderboard.document.operators.find(item => item.accountId === accountId).heroNft, expected);
  assert.deepEqual(member.profile.heroNft, expected);
  assert.deepEqual(member.profile.nfts, [{...expected, selected: nft.selected, minted: false}]);

  let pin;
  globalThis.fetch = async (_url, { body }) => {
    pin = JSON.parse(body.get("pinataMetadata"));
    const pinned = JSON.parse(await body.get("file").text()).art;
    for (const key of ["face","form","pose","details","environment","ink"]) assert.equal(Object.hasOwn(pinned,key), false);
    assert.deepEqual(pinned.color_scores, art.color_scores);
    return Response.json({ error: "fixture_stop_before_transaction" }, { status: 400 });
  };
  const result = await profileNftMintStart({ method: "POST", payload: { nftId: nft.id }, session: { accountId },
    state: { wallet: { pftWallet: { address: wallet } } }, env: { PINATA_JWT: "fixture" } });
  assert.equal(result.body.error, "fixture_stop_before_transaction");
  assert.deepEqual(pin.keyvalues, { type: "profile_nft_metadata", nftId: nft.id });
  assert.equal(JSON.stringify(pin).includes(accountId), false);

  // Replay the migration on populated shadow tables. Real account, job and NFT tables stay intact.
  const migration = await readFile(new URL("../server/db/migrations/177_profile_nft_face_preferences.sql", import.meta.url), "utf8");
  await transaction(async client => {
    await client.query("CREATE TEMP TABLE profile_nfts ON COMMIT DROP AS SELECT * FROM public.profile_nfts WHERE id=$1", [nft.id]);
    await client.query("CREATE TEMP TABLE profile_nft_render_jobs ON COMMIT DROP AS SELECT * FROM public.profile_nft_render_jobs LIMIT 0");
    await client.query("SET LOCAL search_path TO pg_temp");
    await client.query(migration);
    assert.equal((await client.query("SELECT face FROM profile_nft_face_preferences WHERE account_id=$1", [accountId])).rows[0].face, "woman");
    assert.deepEqual((await client.query("SELECT metadata_json FROM profile_nfts")).rows[0].metadata_json.art.form, art.form);
    assert.equal((await client.query("SELECT metadata_json FROM profile_nfts")).rows[0].metadata_json.art.face, "woman");
  });
  const limitsMigration = await readFile(new URL("../server/db/migrations/178_profile_nft_generation_limits.sql", import.meta.url), "utf8");
  await transaction(async client => {
    await client.query("CREATE TEMP TABLE profile_nfts (id text, account_id text) ON COMMIT DROP");
    await client.query("CREATE TEMP TABLE profile_nft_render_jobs (profile_nft_id text, created_at timestamptz) ON COMMIT DROP");
    await client.query("CREATE TEMP TABLE profile_nft_daily_awards (profile_nft_id text) ON COMMIT DROP");
    await client.query("SET LOCAL search_path TO pg_temp");
    await client.query("INSERT INTO profile_nfts VALUES ('manual','member'), ('daily','member')");
    await client.query("INSERT INTO profile_nft_render_jobs VALUES ('manual',now()), ('daily',now())");
    await client.query("INSERT INTO profile_nft_daily_awards VALUES ('daily')");
    await client.query(limitsMigration);
    assert.equal((await client.query("SELECT starts FROM profile_nft_manual_usage")).rows[0].starts, 1);
    await client.query("UPDATE profile_nft_manual_usage SET starts=4");
    await client.query("UPDATE profile_nft_render_jobs SET render_count=2, model_call_count=3, manual_request=true WHERE profile_nft_id='manual'");
    await client.query(limitsMigration);
    assert.equal((await client.query("SELECT starts FROM profile_nft_manual_usage")).rows[0].starts, 4);
    assert.deepEqual((await client.query("SELECT render_count, model_call_count, manual_request FROM profile_nft_render_jobs WHERE profile_nft_id='manual'")).rows[0],
      { render_count: 2, model_call_count: 3, manual_request: true });
  });
  console.log("Public leaderboard, member gallery, legacy choice migration and pin metadata passed");
} finally {
  globalThis.fetch = originalFetch;
  await closePool();
}
