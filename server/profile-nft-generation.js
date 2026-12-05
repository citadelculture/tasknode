import { reserveManualProfileNftStart, checkDailyProfileVisibility } from "./repositories/profile-nft-generation-policy.js";
import { transactionCommand, databaseEnabled, query } from "./db/pool.js";
import { PROFILE_NFT_ART_VERSION, PROFILE_NFT_IMAGE_MODEL, PROFILE_NFT_TITLE, profileNftFaceChoice } from "../shared/profile-nft-art.js";
import { markDailyProfileNftAwardGenerated } from "./repositories/profile-nft-daily-awards.js";
import { enqueueProfileNftRenderJob } from "./repositories/profile-nft-render-jobs.js";
import { createGeneratingProfileNft, getProfileNft } from "./repositories/profile-nfts.js";
import { classifyProfileNftGenerationFailure, publicProfileNftGenerationMessage } from "./profile-nft-failures.js";

export { classifyProfileNftGenerationFailure } from "./profile-nft-failures.js";
const safeText = (value, max) => String(value || "").trim().slice(0, max);

export async function profileNftGenerateStart({ method, payload = {}, session = null, state = null, env = process.env, awardId = "" } = {}) {
  if (method !== "POST") return { status: 405, body: { ok: false, error: "profile_nft_method_not_allowed", message: "Profile NFT generation requires POST." } };
  if (!session?.accountId) return { status: 401, body: { ok: false, error: "profile_nft_login_required", message: "Sign in before generating a profile NFT." } };
  if (!databaseEnabled()) return { status: 503, body: { ok: false, error: "profile_nft_render_queue_database_required", message: "Profile artwork generation is temporarily unavailable." } };
  const size = "1024x1024";
  const quality = safeText(env.PROFILE_NFT_IMAGE_QUALITY || "high", 32);
  const outputFormat = "png";
  if (!["low", "medium", "high", "auto"].includes(quality)) return { status: 503, body: { ok: false, error: "profile_nft_image_options_invalid", message: "Artwork generation is temporarily unavailable." } };
  try {
    const result = await transactionCommand(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`profile_nft:${session.accountId}`]);
      if (awardId) {
        await checkDailyProfileVisibility(session.accountId, env);
        const ownedAward = await client.query("SELECT id FROM profile_nft_daily_awards WHERE id=$1 AND account_id=$2 AND status='running' FOR UPDATE", [awardId,session.accountId]);
        if (!ownedAward.rowCount) throw new Error("profile_nft_daily_award_not_owned");
      }
      const face = payload.face === "random" ? "random" : profileNftFaceChoice(payload.face);
      if (face) await client.query(`INSERT INTO profile_nft_face_preferences (account_id, face) VALUES ($1, $2)
        ON CONFLICT (account_id) DO UPDATE SET face=EXCLUDED.face,updated_at=now()`, [session.accountId, face]);
      const receipt = async (nft, reused) => {
        if (awardId) await markDailyProfileNftAwardGenerated({ awardId, profileNftId: nft.id });
        return { nft, reused };
      };
      const active = await query(`SELECT nft.id FROM profile_nfts nft JOIN profile_nft_render_jobs job ON job.profile_nft_id=nft.id
        WHERE nft.account_id=$1 AND job.status IN ('queued','rendering') ORDER BY job.created_at LIMIT 1`, [session.accountId]);
      if (active.rows[0]) {
        if (!awardId) await client.query("UPDATE profile_nft_render_jobs SET manual_request=true WHERE profile_nft_id=$1", [active.rows[0].id]);
        return receipt(await getProfileNft({ accountId: session.accountId, nftId: active.rows[0].id }), true);
      }
      if (!awardId) await reserveManualProfileNftStart(client, session.accountId, env);
      const nft = await createGeneratingProfileNft({
        accountId: session.accountId,
        walletAddress: safeText(state?.wallet?.pftWallet?.address || state?.session?.walletLink?.address, 120),
        title: PROFILE_NFT_TITLE, description: "An original pixel-art operator badge earned through completed work. The art guide and anonymous art traits are public; task history stays private.",
        promptSource: PROFILE_NFT_ART_VERSION, model: PROFILE_NFT_IMAGE_MODEL, size, quality, outputFormat,
      });
      // Ignore client history, context documents, identity, claimed scores and free-text style. The only thing a
      // member chooses is how the face is drawn (man, woman, none), carried to the worker as a fixed token.
      // The worker reads account-owned canonical task evidence after claiming.
      await enqueueProfileNftRenderJob({ profileNftId: nft.id, manualRequest: !awardId, stylePreference: face ? `face:${face}` : "", model: nft.model, size, quality, outputFormat });
      return receipt(nft, false);
    });
    return { status: 202, body: { ok: true, action: "profile_nft_render_queued", ...result, model: result.nft.model, size: result.nft.size, quality: result.nft.quality, outputFormat: result.nft.outputFormat, promptSource: PROFILE_NFT_ART_VERSION } };
  } catch (error) {
    if (error.message === "profile_nft_manual_daily_cap") return { status: 429, body: { ok: false, error: error.message,
      message: error.cap === 0 ? "Manual portrait generation is currently disabled." : `You have reached your daily portrait limit (${error.cap}). You can generate again at 00:00 UTC.` } };
    if (error.message === "profile_nft_daily_private") return { status: 403, body: { ok: false, error: error.message, failure: classifyProfileNftGenerationFailure(error) } };
    return { status: 503, body: { ok: false, error: "profile_nft_generation_failed", message: publicProfileNftGenerationMessage(error), failure: classifyProfileNftGenerationFailure(error) } };
  }
}
