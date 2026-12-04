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
import { classifyProfileNftGenerationFailure } from "./profile-nft-failures.js";
import { completeProfileNftRenderJob, claimProfileNftRenderJob, failProfileNftRenderJob, renewProfileNftRenderClaim, withProfileNftRenderClaim, saveProfileNftArtSpec, saveProfileNftRenderAsset } from "./repositories/profile-nft-render-jobs.js";
import { confirmDailyProfileNftAwardGenerated, failDailyProfileNftAwardForRender } from "./repositories/profile-nft-daily-awards.js";
import { markProfileNftFailed, markProfileNftGenerated } from "./repositories/profile-nfts.js";

let timer = null;
let activeRuns = 0;

export function profileNftRenderConcurrency(env = process.env) {
  const configured = Number(env.TASKNODE_PROFILE_NFT_RENDER_CONCURRENCY || 3);
  return Number.isFinite(configured) ? Math.max(1, Math.min(6, Math.trunc(configured))) : 3;
}


export async function runProfileNftRenderWorkerOnce({ env = process.env, deps = {} } = {}) {
  const job = await claimProfileNftRenderJob({ staleMinutes: Number(env.PROFILE_NFT_RENDER_STALE_MINUTES || 15) });
  if (!job) return { ok: true, processed: false };
  const controller = new AbortController();
  const heartbeat = setInterval(() => {
    renewProfileNftRenderClaim(job).then((owned) => { if (!owned) controller.abort(); }).catch(() => controller.abort());
  }, 30_000);
  heartbeat.unref?.();
  try {
    // A picture checkpointed under an earlier spec must never be published under the new spec's traits: saving a new spec clears it.
    const respecced = job.artSpec.version !== PROFILE_NFT_ART_VERSION || !job.sanitizedPrompt;
    if (respecced) {
      const sourcePacket = await (deps.taskSource || profileNftTaskSource)({ accountId: job.accountId, style: "" });
      // The member's face choice: from this request, else the one they made for an earlier portrait (daily portraits carry none).
      const face = profileNftFaceChoice(String(job.stylePreference || "").startsWith("face:") ? String(job.stylePreference).slice(5) : "") || profileNftFaceChoice(job.artSpec?.face) || await (deps.faceChoice || getProfileNftFaceChoice)({ accountId: job.accountId });
      const seed = profileNftArtSeed(job.accountId, env);
      // Without the secret the badge is still made, but the member gets no assigned feature and no stable face: say so loudly.
      if (!seed) console.warn("profile_nft_art_secret_missing", { jobId: job.id });
      const prepared = await (deps.prepare || createProfileNftArtSpec)({ sourcePacket, seed, face, env, signal: controller.signal });
      await saveProfileNftArtSpec(job, prepared);
      Object.assign(job, { artSpec: prepared.artSpec, sanitizedPrompt: prepared.prompt, promptDigest: prepared.promptDigest, templateDigest: prepared.templateDigest, renderAsset: {} });
    }
    if (promptDigest(job.sanitizedPrompt) !== job.promptDigest) throw new Error("profile_nft_spec_digest_mismatch");
    let asset = job.renderAsset;
    if (!asset.cid) {
      const rendered = await (deps.render || renderProfileNftImage)({ prompt: job.sanitizedPrompt, model: job.model, size: job.size, quality: job.quality, outputFormat: "png", background: "transparent", env, signal: controller.signal });
      const renderedBase64 = rendered?.data?.[0]?.b64_json || "";
      if (!renderedBase64) throw new Error("profile_nft_image_missing");
      // The minted picture is the badge composed here, never the raw render: one grid, one palette, one frame.
      // The reviewer is shown the render itself, which is what the prompt describes; the badge is made from it by fixed code.
      const badge = await (deps.compose || composeProfileNftBadge)({ imageBytes: Buffer.from(renderedBase64, "base64"), artSpec: job.artSpec });
      const mimeType = "image/png";
      const review = await (deps.review || reviewRenderedProfileNftImage)({ imageBase64: renderedBase64, mimeType, sanitizedPrompt: `${job.sanitizedPrompt}${PROFILE_NFT_RENDER_REVIEW_NOTE}`, env, signal: controller.signal });
      if (controller.signal.aborted) throw new Error("profile_nft_render_lease_lost");
      const imageBytes = badge.bytes;
      const thumbnail = await createProfileNftThumbnail(imageBytes);
      const pin = await (deps.pin || pinIpfsFile)({
        bytes: imageBytes, name: `profile_nft_${job.profileNftId}.png`,
        mimeType, keyvalues: { type: "profile_nft_image", profileNftId: job.profileNftId }, env,
      });
      asset = { cid: pin.cid, sizeBytes: pin.sizeBytes, sha256: pin.sha256, mimeType, thumbnail,
        title: review.title, titleModel: review.model, titlePromptDigest: review.titlePromptDigest };
      await saveProfileNftRenderAsset(job, asset);
    }
    if (!asset.title) {
      const named = await (deps.name || generateProfileNftTitle)({ artSpec: job.artSpec, env, signal: controller.signal });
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
    const failure = classifyProfileNftGenerationFailure(error);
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
          await failDailyProfileNftAwardForRender({ profileNftId: job.profileNftId, error: failure.message, errorCode: failure.code, retryable: failure.retryable });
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
