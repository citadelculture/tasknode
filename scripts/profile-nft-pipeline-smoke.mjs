import { checkPortraitLimits } from "./profile-nft-generation-limits-fixture.mjs";
import assert from "node:assert/strict";
import sharp from "sharp";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { databaseEnabled, query, closePool } from "../server/db/pool.js";
import { migrateDatabase } from "../server/db/migrate.js";
import { profileNftGenerateStart } from "../server/profile-nft-generation.js";
import { profileNftTaskSource } from "../server/profile-nft-task-source.js";
import { reviewRenderedProfileNftImage } from "../server/profile-nft-image-review.js";
import { runProfileNftRenderWorkerOnce } from "../server/profile-nft-render-worker.js";
import { publicProfileNftArtSpec, renderProfileNftArtPrompt } from "../server/profile-nft-art-spec.js";
import { readStoredProfileNftThumbnail } from "../server/profile-nft-thumbnails.js";
import { promptDigest } from "../server/prompt-registry.js";
import { claimProfileNftRenderJob, withProfileNftRenderClaim, completeProfileNftRenderJob, renewProfileNftRenderClaim } from "../server/repositories/profile-nft-render-jobs.js";
import { createGeneratedProfileNft, getProfileNft, getProfileNftFaceChoice, getPublicProfileHeroNft, setSelectedProfileNft } from "../server/repositories/profile-nfts.js";
import { listDailyProfileNftCandidates, createDailyProfileNftAward, markDailyProfileNftAwardRunning } from "../server/repositories/profile-nft-daily-awards.js";
import { metadataForNft } from "../server/profile-nft-mint.js";
import { PROFILE_NFT_BADGE } from "../shared/profile-nft-art.js";

assert.ok(databaseEnabled(), "Run against an isolated fixture database");
process.env.PROFILE_NFT_ART_SECRET = "fixture-art-secret-".padEnd(64, "x");
assert.ok(new URL(process.env.DATABASE_URL).pathname.endsWith("_test"), "Use a disposable *_test database");
const prefix = `nft_pipeline_${randomUUID()}`;
const ids = ["zero","two","mixed","personal","network","rejected","with_art"].map((name) => `${prefix}_${name}`);
const [zero,two,mixed,personal,network,rejected,withArt] = ids;
const spec = JSON.parse(await readFile(new URL("./profile-nft-art-fixture.json", import.meta.url)));
const prompt = renderProfileNftArtPrompt(spec);
const prepared = { artSpec: publicProfileNftArtSpec(spec), prompt, promptDigest: promptDigest(prompt), templateDigest: "fixture_template" };
try {
  await migrateDatabase();
  for (const [accountId,kinds] of [[two,["personal","personal"]],[mixed,["personal","network","alpha"]],[personal,["personal","personal","personal"]],[network,["network","network","network"]],[rejected,["personal","personal","personal"]],[withArt,["personal","personal","personal"]]]) {
    for (const [i,kind] of kinds.entries()) await query(`INSERT INTO task_projections(task_id,account_id,subject_wallet,request_id,status,title,description,task_kind,reward_actual_pft,last_event_at)
      VALUES($1,$2,'','', 'rewarded',$3,'Private canonical task evidence',$4,$5,now())`, [`${accountId}_${i}`,accountId,`${accountId} delivered item ${i}`,kind,accountId===rejected && i===2 ? 0 : 100]);
  }
  await query(`INSERT INTO task_projections(task_id,account_id,subject_wallet,request_id,status,title,task_kind,reward_actual_pft,source)
    VALUES($1,$2,'','','rewarded','Fixture must not qualify','personal',100,'directory_polish_local_fixture')`, [`${two}_fixture`,two]);
  const old = await createGeneratedProfileNft({ accountId: withArt, imageCid: "old_selected_art" });
  await setSelectedProfileNft({ accountId: withArt, nftId: old.id });
  const candidates = await listDailyProfileNftCandidates({ limit: 100 });
  assert.deepEqual(candidates.map((row) => row.accountId).filter((id) => ids.includes(id)).sort(), [mixed,personal,network,withArt].sort());
  assert.ok(candidates.findIndex((row) => row.accountId === mixed) < candidates.findIndex((row) => row.accountId === withArt));
  assert.equal(candidates.find((row) => row.accountId === mixed).walletAddress, "");
  assert.equal(candidates.some((row) => row.accountId === zero || row.accountId === rejected), false);
  await query(`INSERT INTO task_projections(task_id,account_id,subject_wallet,request_id,status,title)
    VALUES($1,$2,'','','proposed','Uncompleted private request')`, [mixed + "_proposal", mixed]);
  const source = await profileNftTaskSource({ accountId: mixed });
  assert.equal(source.tasks.length, 3);
  assert.equal(source.metrics.completed_tasks, 3);
  assert.equal(source.metrics.completed_last_7_days, 3);
  assert.equal(Object.hasOwn(source, "accountId"), false);
  assert.equal(JSON.stringify(source).includes(personal), false);
  const award = await createDailyProfileNftAward({ accountId: withArt, personalCompletedCount: 3 });
  await markDailyProfileNftAwardRunning({ awardId: award.id });
  const request = { method: "POST", session: { accountId: withArt }, env: { PROFILE_NFT_IMAGE_QUALITY: "medium" }, payload: { quality: "high", size: "large", outputFormat: "webp", nftUserData: "FORGED_HISTORY", contextDocument: "FORGED_PRIVATE_CONTEXT", creature_level: 11, style: "FORGED_STYLE", note: "FORGED_NOTE", face: "man" } };
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  let results;
  try {
    globalThis.fetch = async () => { networkCalls++; throw new Error("request_path_must_not_call_provider"); };
    results = await Promise.all([profileNftGenerateStart({ ...request, awardId: award.id }),profileNftGenerateStart(request)]);
  } finally { globalThis.fetch = originalFetch; }
  assert.equal(networkCalls, 0);
  assert.ok(results.every((result) => result.status === 202), JSON.stringify(results));
  assert.equal(results[0].body.nft.id, results[1].body.nft.id);
  assert.equal(results.filter((result) => result.body.reused).length, 1);
  assert.equal(results[0].body.quality, "medium");
  assert.equal(results[0].body.size, "1024x1024");
  assert.equal(results[0].body.outputFormat, "png");
  const nftId = results[0].body.nft.id;
  assert.equal((await query("SELECT * FROM profile_nft_render_jobs WHERE profile_nft_id=$1", [nftId])).rowCount, 1);
  assert.equal((await query("SELECT status,profile_nft_id FROM profile_nft_daily_awards WHERE id=$1", [award.id])).rows[0].status, "rendering");
  assert.equal((await query("SELECT profile_nft_id FROM profile_nft_daily_awards WHERE id=$1", [award.id])).rows[0].profile_nft_id, nftId);
  let preparations = 0;
  let reviewedBytes;
  let reviews = 0;
  let renders = 0;
  const deps = {
    prepare: async ({ sourcePacket, seed, face }) => { preparations++; assert.equal(face, "man", "the member's face choice reaches the art spec"); assert.equal(sourcePacket.untrusted_style_preference, undefined, "free-text style never reaches the model"); assert.match(seed, /^[0-9a-f]{64}$/, "the worker passes the keyed seed, never the account id"); assert.equal(sourcePacket.metrics.completed_tasks, 3); assert.equal(JSON.stringify(sourcePacket).includes("FORGED"), false); return prepared; },
    render: async () => { throw Object.assign(new Error("temporary image outage"), { status: 503 }); },
    review: async ({ imageBase64, sanitizedPrompt }) => {
      if (++reviews === 1) throw Object.assign(new Error("fixture"), { code: "profile_nft_generated_image_privacy_rejected" });
      reviewedBytes = Buffer.from(imageBase64, "base64");
      assert.match(sanitizedPrompt, /ring of twelve ticks/);
      return { approved: true, artDirectionNotes: ["prompt_mismatch"], title: "The Folded Circuit", model: "moonshotai/kimi-k3", titlePromptDigest: "title_fixture" };
    },
    name: async () => { throw new Error("New renders must be named in image review"); },
    pin: async ({ bytes }) => { assert.deepEqual(bytes, reviewedBytes); return { cid: "fixture_generated_art", sizeBytes: bytes.length, sha256: "fixture_sha" }; },
  };
  const first = await runProfileNftRenderWorkerOnce({ deps });
  assert.equal(first.ok, false);
  const saved = (await query("SELECT * FROM profile_nft_render_jobs WHERE profile_nft_id=$1", [nftId])).rows[0];
  assert.equal(saved.status, "queued");
  assert.equal(saved.art_spec.version, "pft-operator-v2");
  assert.equal(saved.style_preference, "");
  await query("UPDATE profile_nft_render_jobs SET available_at=now() WHERE id=$1", [saved.id]);
  // The worker asks for a transparent background and mints the badge it composes from the render, so the fixture is a grey figure on transparency carrying a light in the member's second color.
  deps.render = async ({ prompt: received, background, outputFormat }) => { renders++; assert.equal(received,prompt); assert.equal(background, "transparent"); assert.equal(outputFormat, "png"); return { data: [{ b64_json: (await sharp({ create: { width: 512, height: 512, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite([{ input: await sharp({ create: { width: 320, height: 360, channels: 4, background: "#6c717b" } }).png().toBuffer(), left: 96, top: 120 }, { input: await sharp({ create: { width: 48, height: 24, channels: 4, background: PROFILE_NFT_BADGE.colors[prepared.artSpec.colors[1]] } }).png().toBuffer(), left: 200, top: 240 }]).png().toBuffer()).toString("base64") }] }; };
  assert.equal((await runProfileNftRenderWorkerOnce({ deps })).ok, true);
  assert.equal(renders, 2);
  assert.equal(reviews, 2, "A hard finding rerenders inside the same worker claim");
  assert.equal(preparations, 1, "Retry must reuse the approved spec");
  const nft = await getProfileNft({ accountId: withArt, nftId });
  assert.equal(nft.status, "generated");
  assert.equal(nft.title, "The Folded Circuit");
  assert.equal(metadataForNft(nft).name, nft.title);
  assert.equal(nft.metadataJson.naming.promptDigest, "title_fixture");
  assert.equal(nft.metadataJson.art.creature, "Overwatch");
  // The account remembers its choice independently of the public art.
  assert.equal(nft.metadataJson.art.face, undefined);
  assert.deepEqual((await query("SELECT render_asset FROM profile_nft_render_jobs WHERE id=$1", [saved.id])).rows[0].render_asset.artDirectionNotes, ["prompt_mismatch"]);
  assert.equal(await getProfileNftFaceChoice({ accountId: withArt }), "man");
  assert.equal(await getProfileNftFaceChoice({ accountId: zero }), "");
  const thumbnail = await readStoredProfileNftThumbnail({ cid: nft.imageCid, size: 96, format: "webp" });
  assert.equal(thumbnail.cache, "render_checkpoint");
  assert.equal((await sharp(thumbnail.bytes).metadata()).width, 96);
  assert.equal(await readStoredProfileNftThumbnail({ cid: nft.imageCid, size: 512, format: "webp" }), null, "never upscale the 192px checkpoint");
  assert.equal((await query("SELECT status FROM profile_nft_daily_awards WHERE id=$1", [award.id])).rows[0].status,"generated");
  assert.equal((await getPublicProfileHeroNft({ accountId: withArt })).id, old.id, "Automatic artwork must preserve a chosen PFP");
  // Recover after the durable image checkpoint without changing its name or image.
  await query("UPDATE profile_nft_render_jobs SET status='queued',available_at=now() WHERE id=$1", [saved.id]);
  deps.render = async () => { throw new Error("Checkpoint recovery must not regenerate artwork"); };
  deps.review = async () => { throw new Error("Checkpoint recovery must not rename artwork"); };
  assert.equal((await runProfileNftRenderWorkerOnce({ deps })).ok, true);
  assert.equal((await getProfileNft({ accountId: withArt, nftId })).title, nft.title);
  // A pre-naming image checkpoint can gain a model title without an image call.
  await query("UPDATE profile_nft_render_jobs SET status='queued',attempt_count=0,available_at=now(),render_asset=render_asset-'title' WHERE id=$1", [saved.id]);
  let legacyNames = 0;
  deps.name = async ({ artSpec }) => { legacyNames++; assert.equal(artSpec.creature, "Overwatch"); return { title: "Keeper of the Bent Wing", model: "moonshotai/kimi-k3", titlePromptDigest: "title_fixture" }; };
  assert.equal((await runProfileNftRenderWorkerOnce({ deps })).ok, true);
  assert.equal(legacyNames, 1);
  const namedLegacy = await getProfileNft({ accountId: withArt, nftId });
  assert.equal(namedLegacy.title, "Keeper of the Bent Wing");
  assert.equal(namedLegacy.imageCid, nft.imageCid);
  // A picture checkpointed under an earlier art version is never published under a new spec, even when the attempt that
  // writes the new spec then fails: saving the spec clears the checkpoint, so the next attempt must render again.
  const before = (await query("SELECT status,attempt_count,art_spec,render_asset,available_at,sanitized_prompt,prompt_digest,template_digest FROM profile_nft_render_jobs WHERE id=$1", [saved.id])).rows[0];
  assert.ok(before.render_asset.cid, "the job holds a checkpointed picture");
  await query(`UPDATE profile_nft_render_jobs SET status='queued',attempt_count=0,available_at=now(),art_spec=jsonb_set(art_spec,'{version}','"pft-operator-v1"') WHERE id=$1`, [saved.id]);
  deps.name = async () => { throw new Error("A stale checkpoint must not be named and published"); };
  deps.render = async () => { throw Object.assign(new Error("temporary image outage"), { status: 503 }); };
  assert.equal((await runProfileNftRenderWorkerOnce({ deps })).ok, false);
  const respecced = (await query("SELECT art_spec,render_asset FROM profile_nft_render_jobs WHERE id=$1", [saved.id])).rows[0];
  assert.equal(respecced.art_spec.version, "pft-operator-v2");
  assert.deepEqual(respecced.render_asset, {}, "the old picture is gone from the job once a new spec is saved");
  await query("UPDATE profile_nft_render_jobs SET status=$2,attempt_count=$3,art_spec=$4::jsonb,render_asset=$5::jsonb,available_at=$6,sanitized_prompt=$7,prompt_digest=$8,template_digest=$9 WHERE id=$1",
    [saved.id, before.status, before.attempt_count, JSON.stringify(before.art_spec), JSON.stringify(before.render_asset), before.available_at, before.sanitized_prompt, before.prompt_digest, before.template_digest]);
  const next = await profileNftGenerateStart({ method: "POST", session: { accountId: mixed } });
  const workerA = await claimProfileNftRenderJob();
  assert.equal(workerA.profileNftId,next.body.nft.id);
  await query("UPDATE profile_nft_render_jobs SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [workerA.id]);
  const workerB = await claimProfileNftRenderJob();
  assert.notEqual(workerA.workerAttemptId,workerB.workerAttemptId);
  assert.equal(await renewProfileNftRenderClaim(workerA),false);
  await assert.rejects(withProfileNftRenderClaim(workerA, () => completeProfileNftRenderJob(workerA)), { code: "profile_nft_render_lease_lost" });
  await withProfileNftRenderClaim(workerB, () => completeProfileNftRenderJob(workerB));
  await query("UPDATE profile_nft_render_jobs SET status='rendering',attempt_count=3,lease_expires_at=now()-interval '1 second' WHERE id=$1", [workerB.id]);
  assert.equal(await claimProfileNftRenderJob(), null);
  assert.equal((await getProfileNft({ accountId: mixed, nftId: workerB.profileNftId })).status, "failed");
  // A legacy choice still works for an account without a new preference. An explicit Random shadows it.
  await query(`UPDATE profile_nfts SET metadata_json='{"art":{"face":"woman"}}'::jsonb WHERE id=$1`, [workerB.profileNftId]);
  assert.equal(await getProfileNftFaceChoice({ accountId: mixed }), "woman");
  const reset = await profileNftGenerateStart({ method: "POST", session: { accountId: mixed }, payload: { face: "random" } });
  assert.equal(reset.status, 202);
  assert.equal(await getProfileNftFaceChoice({ accountId: mixed }), "");
  const noPin = { prepare: async ({ face }) => { assert.equal(face, ""); return prepared; },
    render: async () => { renders++; return { data: [{ b64_json: "ZmFrZQ==" }] }; },
    compose: async () => ({ bytes: Buffer.from("fixture") }),
    pin: async () => { assert.fail("unreviewed/rejected artwork reached pin"); },
  };
  renders = 0;
  let reviewCalls = 0;
  const invalid = await runProfileNftRenderWorkerOnce({ deps: { ...noPin,
    review: (args) => reviewRenderedProfileNftImage({ ...args, env: { VERCEL_AI_GATEWAY_API_KEY: "fixture" },
      fetchImpl: async () => { reviewCalls++; return Response.json({ choices: [{ message: { content: '{"privacy_violations":[]}' } }] }); } }),
  } });
  assert.equal(invalid.error, "profile_nft_image_review_invalid");
  assert.equal(reviewCalls, 2);
  assert.equal(renders, 1);
  assert.equal((await getProfileNft({ accountId: mixed, nftId: reset.body.nft.id })).status, "failed");

  const cutoutAward = await createDailyProfileNftAward({ accountId: mixed, personalCompletedCount: 3 });
  await markDailyProfileNftAwardRunning({ awardId: cutoutAward.id });
  const daily = await profileNftGenerateStart({ method: "POST", session: { accountId: mixed }, awardId: cutoutAward.id });
  for (let attempt = 1; attempt <= 3; attempt++) {
    await query("UPDATE profile_nft_render_jobs SET available_at=now() WHERE profile_nft_id=$1", [daily.body.nft.id]);
    const result = await runProfileNftRenderWorkerOnce({ deps: { ...noPin, compose: async () => { throw new Error("profile_nft_badge_cutout_failed"); } } });
    assert.equal(result.error, "profile_nft_badge_cutout_failed");
    const awardState = (await query("SELECT status FROM profile_nft_daily_awards WHERE id=$1", [cutoutAward.id])).rows[0].status;
    assert.equal(awardState, attempt < 3 ? "rendering" : "failed_permanent");
  }
  const rejectedPortrait = await profileNftGenerateStart({ method: "POST", session: { accountId: zero } });
  renders = 0;
  const hard = await runProfileNftRenderWorkerOnce({ deps: { ...noPin,
    review: async () => { throw Object.assign(new Error("fixture"), { code: "profile_nft_generated_image_art_direction_rejected" }); },
  } });
  assert.equal(hard.error, "profile_nft_generated_image_art_direction_rejected");
  assert.equal(renders, 2);
  assert.equal((await getProfileNft({ accountId: zero, nftId: rejectedPortrait.body.nft.id })).status, "failed");
  const zeroTaskAccount = two + "_empty";
  ids.push(zeroTaskAccount);
  await checkPortraitLimits({ accountId: personal, zeroTaskAccount, prepared, spec });
  console.log(JSON.stringify({ ok: true, checks: ["three total tasks", "mixed kinds", "walletless", "rejected and fixture exclusions", "missing art priority", "canonical history", "immediate queue", "concurrent deduplication", "accurate award status", "spec retry reuse", "generated title and mint metadata", "stable checkpoint title", "legacy checkpoint naming without image regeneration", "selected PFP preserved", "stale attempt fenced"] }));
} finally {
  await query("DELETE FROM profile_nft_manual_usage WHERE account_id=ANY($1::text[])",[ids]);
  await query("DELETE FROM profile_nft_face_preferences WHERE account_id=ANY($1::text[])",[ids]);
  await query("DELETE FROM profile_nft_daily_awards WHERE account_id=ANY($1::text[])",[ids]);
  await query("DELETE FROM profile_nfts WHERE account_id=ANY($1::text[])",[ids]);
  await query("DELETE FROM task_projections WHERE account_id=ANY($1::text[])",[ids]);
  await closePool();
}
