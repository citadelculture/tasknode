import { checkDailyProfileVisibility } from "./repositories/profile-nft-generation-policy.js";
import { createProfileNftArtSpec, profileNftArtSeed, PROFILE_NFT_SPEC_MODEL } from "./profile-nft-art-spec.js";
import { profileNftTaskSource } from "./profile-nft-task-source.js";
import { promptDigest } from "./prompt-registry.js";
import { PROFILE_NFT_ART_VERSION, PROFILE_NFT_RENDER_REVIEW_NOTE, profileNftFaceChoice } from "../shared/profile-nft-art.js";
import { getProfileNftFaceChoice } from "./repositories/profile-nfts.js";
import { createProfileNftThumbnail } from "./profile-nft-thumbnails.js";
import { pinIpfsFile } from "./context-ipfs.js";
import { renderProfileNftImage } from "./profile-nft-image-provider.js";
import { composeProfileNftBadge } from "./profile-nft-badge.js";
import { reviewRenderedProfileNftImage } from "./profile-nft-image-review.js";
import { generateProfileNftTitle, validateProfileNftTitle } from "./profile-nft-title.js";
import { classifyProfileNftGenerationFailure, isHardImageRejection } from "./profile-nft-failures.js";
import { reserveProfileNftCall, completeProfileNftRenderJob, claimProfileNftRenderJob, failProfileNftRenderJob, renewProfileNftRenderClaim, withProfileNftRenderClaim, saveProfileNftArtSpec, saveProfileNftRenderAsset } from "./repositories/profile-nft-render-jobs.js";
import { confirmDailyProfileNftAwardGenerated, failDailyProfileNftAwardForRender } from "./repositories/profile-nft-daily-awards.js";
import { markProfileNftFailed, markProfileNftGenerated } from "./repositories/profile-nfts.js";

let timer = null;
let activeRuns = 0;

export function profileNftRenderConcurrency(env = process.env) {
  const configured = Number(env.TASKNODE_PROFILE_NFT_RENDER_CONCURRENCY || 3);
  return Number.isFinite(configured) ? Math.max(1, Math.min(6, Math.trunc(configured))) : 3;
}


async function renderReviewedBadge({ job, deps, modelOptions }) {
  const { env, signal } = modelOptions;
  // A hard rejection gets one fresh image immediately, under the same job and lease.
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    await reserveProfileNftCall(job, "render");
    const rendered = await (deps.render || renderProfileNftImage)({ prompt: job.sanitizedPrompt, model: job.model, size: job.size, quality: job.quality, outputFormat: "png", background: "transparent", env, signal });
    const base64 = rendered?.data?.[0]?.b64_json;
    if (!base64) throw new Error("profile_nft_image_missing");
    const badge = await (deps.compose || composeProfileNftBadge)({ imageBytes: Buffer.from(base64, "base64"), artSpec: job.artSpec });
    try {
      const review = await (deps.review || reviewRenderedProfileNftImage)({ imageBase64: badge.bytes.toString("base64"), mimeType: "image/png", ...modelOptions, sanitizedPrompt: job.sanitizedPrompt + PROFILE_NFT_RENDER_REVIEW_NOTE });
      signal.throwIfAborted();
      return { imageBytes: badge.bytes, review };
    } catch (error) {
      if (attempt || !isHardImageRejection(error.code)) throw error;
      console.warn("profile_nft_image_rerender_requested", { jobId: job.id, attempt: job.attemptCount, code: error.code });
    }
  }
}

export async function runProfileNftRenderWorkerOnce({ env = process.env, deps = {} } = {}) {
  const job = await claimProfileNftRenderJob({ staleMinutes: Number(env.PROFILE_NFT_RENDER_STALE_MINUTES || 15) });
  if (!job) return { ok: true, processed: false };
  const controller = new AbortController();
  const modelOptions = { env, signal: controller.signal, reserveModelCall: () => reserveProfileNftCall(job, "model") };
  const heartbeat = setInterval(() => {
    renewProfileNftRenderClaim(job).then((owned) => { if (!owned) controller.abort(); }).catch(() => controller.abort());
  }, 30_000);
  heartbeat.unref?.();
  try {
    await checkDailyProfileVisibility(job.accountId, env, job.id);
    // A picture checkpointed under an earlier spec must never be published under the new spec's traits: saving a new spec clears it.
    const respecced = job.artSpec.version !== PROFILE_NFT_ART_VERSION || !job.sanitizedPrompt;
    if (respecced) {
      const sourcePacket = await (deps.taskSource || profileNftTaskSource)({ accountId: job.accountId });
      // The member's face choice: from this request, else the one they made for an earlier portrait (daily portraits carry none).
      const face = job.stylePreference.startsWith("face:")
        ? profileNftFaceChoice(job.stylePreference.slice(5))
        : profileNftFaceChoice(job.artSpec?.face) || await (deps.faceChoice || getProfileNftFaceChoice)({ accountId: job.accountId });
      const seed = profileNftArtSeed(job.accountId, env);
      const prepared = await (deps.prepare || createProfileNftArtSpec)({ sourcePacket, jobId: job.id, seed, face, ...modelOptions });
      await saveProfileNftArtSpec(job, prepared);
      Object.assign(job, { artSpec: prepared.artSpec, sanitizedPrompt: prepared.prompt, promptDigest: prepared.promptDigest, templateDigest: prepared.templateDigest, renderAsset: {} });
    }
    if (promptDigest(job.sanitizedPrompt) !== job.promptDigest) throw new Error("profile_nft_spec_digest_mismatch");
    let asset = job.renderAsset;
    if (!asset.cid) {
      const { imageBytes, review } = await renderReviewedBadge({ job, deps, modelOptions });
      const mimeType = "image/png";
      const thumbnail = await createProfileNftThumbnail(imageBytes);
      await withProfileNftRenderClaim(job, () => checkDailyProfileVisibility(job.accountId, env, job.id));
      controller.signal.throwIfAborted();
      const pin = await (deps.pin || pinIpfsFile)({
        bytes: imageBytes, name: `profile_nft_${job.profileNftId}.png`,
        mimeType, keyvalues: { type: "profile_nft_image", profileNftId: job.profileNftId }, env,
      });
      asset = { cid: pin.cid, sizeBytes: pin.sizeBytes, sha256: pin.sha256, mimeType, thumbnail,
        artDirectionNotes: review.artDirectionNotes, title: review.title, titleModel: review.model, titlePromptDigest: review.titlePromptDigest };
      await saveProfileNftRenderAsset(job, asset);
    }
    if (!asset.title) {
      const named = await (deps.name || generateProfileNftTitle)({ artSpec: job.artSpec, ...modelOptions });
      asset = { ...asset, title: validateProfileNftTitle(named.title), titleModel: named.model, titlePromptDigest: named.titlePromptDigest };
      await saveProfileNftRenderAsset(job, asset);
    }
    const title = validateProfileNftTitle(asset.title);
    await withProfileNftRenderClaim(job, async () => {
      await markProfileNftGenerated({
        accountId: job.accountId, nftId: job.profileNftId, imageCid: asset.cid, title,
        imageGatewayUrl: `https://dweb.link/ipfs/${encodeURIComponent(asset.cid)}`,
        imageMimeType: asset.mimeType, imageSizeBytes: asset.sizeBytes, imageSha256: asset.sha256,
        model: job.model, size: job.size, quality: job.quality, outputFormat: job.outputFormat,
        promptSource: PROFILE_NFT_ART_VERSION, promptDigest: job.promptDigest, templateDigest: job.templateDigest,
        metadataJson: { art: job.artSpec, specModel: PROFILE_NFT_SPEC_MODEL, naming: { model: asset.titleModel, promptDigest: asset.titlePromptDigest } },
      });
      await completeProfileNftRenderJob(job);
      await confirmDailyProfileNftAwardGenerated({ profileNftId: job.profileNftId });
    });
    return { ok: true, processed: true, jobId: job.id, profileNftId: job.profileNftId };
  } catch (error) {
    const failure = classifyProfileNftGenerationFailure(controller.signal.aborted ? new Error("profile_nft_render_lease_lost") : error);
    // Codes and HTTP status only: provider messages can echo prompt text.
    console.warn("profile_nft_render_failed", {
      jobId: job.id,
      attempt: job.attemptCount,
      code: failure.code,
      status: Number(error?.status || error?.httpStatus || 0) || null,
    });
    try {
      await withProfileNftRenderClaim(job, async () => {
        await failProfileNftRenderJob({ job, error: failure.message, retryable: failure.retryable });
        if (!failure.retryable || job.attemptCount >= 3) {
          await markProfileNftFailed({ accountId: job.accountId, nftId: job.profileNftId, error: failure.message });
          await failDailyProfileNftAwardForRender({ profileNftId: job.profileNftId, error: failure.message, errorCode: failure.code, retryable: false });
        }
      });
    } catch (finalizeError) {
      if (finalizeError.code !== "profile_nft_render_lease_lost") throw finalizeError;
    }
    return { ok: false, processed: true, jobId: job.id, error: failure.code };
  } finally {
    clearInterval(heartbeat);
    controller.abort();
  }
}

export function startProfileNftRenderWorker({
  env = process.env,
  runOnce = runProfileNftRenderWorkerOnce,
} = {}) {
  if (timer || env.TASKNODE_PROFILE_NFT_RENDER_WORKER_ENABLED === "false") return;
  if (String(env.PROFILE_NFT_ART_SECRET || "").trim().length < 32) console.warn("profile_nft_art_secret_missing");
  const intervalMs = Math.max(2000, Number(env.TASKNODE_PROFILE_NFT_RENDER_INTERVAL_MS || 5000));
  const concurrency = profileNftRenderConcurrency(env);
  const tick = () => {
    while (activeRuns < concurrency) {
      activeRuns += 1;
      let processed = false;
      Promise.resolve()
        .then(() => runOnce({ env }))
        .then((result) => {
          processed = Boolean(result?.processed);
        })
        .catch(() => console.error("profile_nft_render_worker_failed"))
        .finally(() => {
          activeRuns -= 1;
          if (processed) queueMicrotask(tick);
        });
    }
  };
  timer = setInterval(tick, intervalMs);
  timer.unref?.();
  tick();
  return { concurrency };
}
