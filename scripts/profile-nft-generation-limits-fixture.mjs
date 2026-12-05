import assert from "node:assert/strict";
import sharp from "sharp";
import { createProfileNftArtSpec } from "../server/profile-nft-art-spec.js";
import { query, transaction } from "../server/db/pool.js";
import { deleteAccountRows } from "../server/account-deletion-db.js";
import { profileNftGenerateStart } from "../server/profile-nft-generation.js";
import { runProfileNftRenderWorkerOnce } from "../server/profile-nft-render-worker.js";
import { reviewRenderedProfileNftImage } from "../server/profile-nft-image-review.js";
import { claimProfileNftRenderJob, reserveProfileNftCall, renewProfileNftRenderClaim } from "../server/repositories/profile-nft-render-jobs.js";
import { listDailyProfileNftBackfillSlots, verifyDailyProfileNftBackfillSlot, listDailyProfileNftCandidates,
  createDailyProfileNftAward, markDailyProfileNftAwardRunning } from "../server/repositories/profile-nft-daily-awards.js";

export async function checkPortraitLimits({ accountId, zeroTaskAccount, prepared, spec }) {
  const start = (id, options = {}) => profileNftGenerateStart({ method: "POST", session: { accountId: id }, ...options });
  const optIn = { PROFILE_NFT_DAILY_INCLUDE_PRIVATE: "true" };
  await query("INSERT INTO app_accounts(account_id,account_json) VALUES ($1,$2)", [accountId, {profileVisibility:"private"}]);
  await query("INSERT INTO pftl_sync_wallets(wallet_address,account_id,role,status) VALUES($1,$2,'user','active')", ["fixture_" + accountId,accountId]);
  try {
    for (const includePrivate of [false, true]) {
      const env = includePrivate ? optIn : {};
      const rows = await listDailyProfileNftCandidates({limit:100, env});
      assert.equal(rows.some(r => r.accountId === accountId), includePrivate);
      const slot = { runDate:"2026-01-01", accountId, personalTaskThreshold:1, env };
      const slots = await listDailyProfileNftBackfillSlots({...slot,runDates:[slot.runDate]});
      assert.equal(slots.some(r => r.accountId === accountId), includePrivate);
      assert.equal(Boolean(await verifyDailyProfileNftBackfillSlot(slot)), includePrivate);
    }
    const award = await createDailyProfileNftAward({accountId, personalCompletedCount:3});
    await markDailyProfileNftAwardRunning({awardId:award.id});
    assert.equal((await start(accountId,{awardId:award.id})).body.failure.code, "profile_nft_daily_private");
    assert.equal((await start(accountId,{awardId:award.id,env:optIn})).status, 202);
    const privateJob = await runProfileNftRenderWorkerOnce({deps:{taskSource:assert.fail}});
    assert.equal(privateJob.error,"profile_nft_daily_private", "privacy is checked again after enqueue");
    assert.equal((await query("SELECT starts FROM profile_nft_manual_usage WHERE account_id=$1",[accountId])).rowCount,0);

    const manual = await start(accountId);
    assert.equal(manual.status,202);
    let renders = 0, reviews = 0;
    const deps = {
      prepare: async () => prepared,
      render: async () => {
        if (++renders === 2) throw Object.assign(new Error("temporary outage"),{status:503});
        return {data:[{b64_json:"ZmFrZQ=="}]};
      },
      compose: async () => ({bytes:Buffer.from("fixture")}),
      review: args => reviewRenderedProfileNftImage({...args, env:{VERCEL_KIMI_API_KEY:"fixture"},fetchImpl: async () => {
        reviews++;
        const response = {approved:false,privacy_violations:["text"],art_direction_violations:[],title:"Grey Steel"};
        return Response.json({choices:[{message:{content:JSON.stringify(response)}}]});
      }}),
      pin: assert.fail,
    };
    assert.equal((await runProfileNftRenderWorkerOnce({deps})).error,"profile_nft_provider_transient");
    await query("UPDATE profile_nft_render_jobs SET available_at=now() WHERE profile_nft_id=$1",[manual.body.nft.id]);
    assert.equal((await runProfileNftRenderWorkerOnce({deps})).error,"profile_nft_call_budget_exhausted");
    const usage = await query("SELECT render_count,model_call_count,status FROM profile_nft_render_jobs WHERE profile_nft_id=$1",[manual.body.nft.id]);
    assert.deepEqual(usage.rows[0], {render_count:3,model_call_count:2,status:"failed"});
    assert.equal(renders,3);
    assert.equal(reviews,2);

    const capped = await start(accountId,{env:{PROFILE_NFT_MANUAL_DAILY_CAP:"1"}});
    assert.equal(capped.status,429);
    assert.match(capped.body.message,/daily portrait limit \(1\).*00:00 UTC/);
    // A private member's explicit generation completes even with a leaking reviewed field.
    const retry = await start(accountId);
    assert.equal(retry.status, 202);
    const candidate = { ...spec, ink: "Paint the trim with 100 CAD." };
    const env = { VERCEL_KIMI_API_KEY: "fixture" };
    let modelCalls = 0;
    const image = await sharp({create:{width:64,height:64,channels:4,background:"grey"}}).png().toBuffer();
    const success = await runProfileNftRenderWorkerOnce({env, deps:{
      prepare: args => createProfileNftArtSpec({...args,fetchImpl: async () => Response.json({choices:[{message:{
        content:JSON.stringify(++modelCalls === 1 ? candidate : { approved:true, findings:[], spec:candidate })
      }}]})}),
      render: async ({prompt}) => {
        assert.ok(!prompt.includes("100 CAD"));
        return {data:[{b64_json:image.toString("base64")}]};
      },
      compose: async () => ({bytes:image}),
      review: args => reviewRenderedProfileNftImage({...args,fetchImpl:async () => Response.json({choices:[{message:{
        content:JSON.stringify({approved:true,privacy_violations:[],art_direction_violations:[],title:"Steel Crest"})
      }}]})}),
      pin: async ({bytes}) => { assert.deepEqual(bytes,image); return {cid:"fixture_repaired",sizeBytes:bytes.length,sha256:"fixture"}; },
    }});
    assert.equal(success.ok,true);
    const published = await query(`SELECT nft.status,nft.image_cid,job.render_count,job.model_call_count
      FROM profile_nfts nft JOIN profile_nft_render_jobs job ON nft.id=job.profile_nft_id WHERE nft.id=$1`,[retry.body.nft.id]);
    assert.deepEqual(published.rows[0],{status:"generated",image_cid:"fixture_repaired",render_count:1,model_call_count:3});

    // An account can change visibility after its automatic job has started.
    const setVisibility = visibility => query("UPDATE app_accounts SET account_json=$2 WHERE account_id=$1", [accountId, {profileVisibility:visibility}]);
    await setVisibility("public");
    const queued = await createDailyProfileNftAward({accountId, runDate:"2026-01-02", personalCompletedCount:3});
    await markDailyProfileNftAwardRunning({awardId:queued.id});
    assert.equal((await start(accountId,{awardId:queued.id})).status,202);
    const changed = await runProfileNftRenderWorkerOnce({deps:{
      prepare:async () => prepared,
      render:async () => ({data:[{b64_json:image.toString("base64")}]}),
      compose:async () => ({bytes:image}),
      review:async () => { await setVisibility("private"); return {title:"Grey Crest"}; },
      pin:assert.fail,
    }});
    assert.equal(changed.error,"profile_nft_daily_private");
    assert.equal((await query("SELECT status FROM profile_nft_daily_awards WHERE id=$1",[queued.id])).rows[0].status,"failed_permanent");
    const oversized = await createDailyProfileNftAward({accountId,runDate:"2026-01-03",personalCompletedCount:3});
    await markDailyProfileNftAwardRunning({awardId:oversized.id});
    await start(accountId,{awardId:oversized.id,env:optIn});
    assert.equal((await runProfileNftRenderWorkerOnce({env:optIn,deps:{prepare:async () => prepared,
      render:async () => { throw new Error("profile_nft_image_too_large"); },pin:assert.fail}})).error,"profile_nft_image_too_large");
    assert.equal((await query("SELECT status FROM profile_nft_daily_awards WHERE id=$1",[oversized.id])).rows[0].status,"failed_permanent");

    // Defaults, concurrent clicks, spent jobs and the next UTC day.
    for (let i=0; i<5; i++) {
      const requests = await Promise.all(Array.from({length:3},() => start(zeroTaskAccount)));
      assert.equal(requests.filter(r => r.status===202 && !r.body.reused).length,1);
      assert.ok(requests.every(r => r.body.nft.id === requests[0].body.nft.id));
      await query("UPDATE profile_nft_render_jobs SET status='completed' WHERE profile_nft_id=$1",[requests[0].body.nft.id]);
    }
    assert.equal((await start(zeroTaskAccount)).status,429);
    await query("UPDATE profile_nft_manual_usage SET utc_day=utc_day-1 WHERE account_id=$1",[zeroTaskAccount]);
    const fresh = await start(zeroTaskAccount);
    assert.equal(fresh.status,202);
    const worker = await claimProfileNftRenderJob({staleMinutes:6});
    assert.equal(worker.profileNftId,fresh.body.nft.id);
    assert.equal(await renewProfileNftRenderClaim(worker),true);
    assert.equal((await query("SELECT lease_expires_at BETWEEN now()+interval '5 minutes' AND now()+interval '7 minutes' AS ok FROM profile_nft_render_jobs WHERE id=$1",[worker.id])).rows[0].ok,true);
    assert.equal(await renewProfileNftRenderClaim({id:worker.id, workerAttemptId:worker.workerAttemptId}),true);
    assert.equal((await query("SELECT lease_expires_at BETWEEN now()+interval '14 minutes' AND now()+interval '16 minutes' AS ok FROM profile_nft_render_jobs WHERE id=$1",[worker.id])).rows[0].ok,true);
    const settled = await Promise.allSettled(Array.from({length:9}, () => reserveProfileNftCall(worker,"model")));
    assert.equal(settled.filter(r => r.status==="fulfilled").length,8);
    assert.equal(settled.find(r => r.status==="rejected").reason.message,"profile_nft_call_budget_exhausted");
    // Null-expiry legacy claim should be reclaimed at the configured six minutes.
    await query("UPDATE profile_nft_render_jobs SET lease_expires_at=NULL,claimed_at=now()-interval '7 minutes' WHERE id=$1",[worker.id]);
    const reclaimed = await claimProfileNftRenderJob({staleMinutes:6});
    assert.equal(reclaimed.id,worker.id);
    await assert.rejects(reserveProfileNftCall(worker,"model"),{code:"profile_nft_render_lease_lost"});
    await assert.rejects(reserveProfileNftCall(reclaimed,"model"),{message:"profile_nft_call_budget_exhausted"});
    assert.equal((await query("SELECT model_call_count FROM profile_nft_render_jobs WHERE id=$1",[worker.id])).rows[0].model_call_count,8);
    const erasureId = zeroTaskAccount + "_erased";
    await query("INSERT INTO profile_nft_manual_usage VALUES ($1, current_date, 5)", [erasureId]);
    assert.equal((await start(erasureId)).status, 429);
    const deleted = await transaction(client => deleteAccountRows(client, {accountId: erasureId}));
    assert.equal(deleted.tables.profile_nft_manual_usage, 1);
    const recreated = await start(erasureId);
    assert.equal(recreated.status, 202);
    await query("UPDATE profile_nft_render_jobs SET status='completed' WHERE profile_nft_id=$1", [recreated.body.nft.id]);
  } finally {
    await query("DELETE FROM pftl_sync_wallets WHERE account_id=$1",[accountId]);
    await query("DELETE FROM app_accounts WHERE account_id=$1",[accountId]);
  }
}
