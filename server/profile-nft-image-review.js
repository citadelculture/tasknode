import { stripMarkdownFence } from "./inference-text.js";
import { loadPrompt } from "./prompt-registry.js";
import { privateProfileNftCompletion } from "./profile-nft-art-spec.js";
import { profileNftTitlePrompt, profileNftTitlePromptDigest, profileNftTitleSchema, validateProfileNftTitle } from "./profile-nft-title.js";

const reviewPrompt = loadPrompt("profile/operator_badge_image_review_v2.md");
const privacy = ["text", "numbers", "username", "logo_or_brand", "wallet_or_qr", "document_or_code", "identifiable_real_person", "financial_symbol", "other_sensitive_detail"];
const hard = ["weapons_gore_or_offensive", "no_readable_central_figure", "emblem_or_symbol_as_subject", "collage_or_diagram"];
const soft = ["prompt_mismatch", "no_clear_action", "generic_or_stock", "glossy_3d_toy", "weak_profile_silhouette", "low_visual_specificity", "palette_or_style_mismatch"];
const direction = [...hard, ...soft];
const findingList = (values) => ({ type: "array", maxItems: values.length, items: { type: "string", enum: values } });
const properties = { approved: { type: "boolean" }, privacy_violations: findingList(privacy), art_direction_violations: findingList(direction), title: profileNftTitleSchema };
const schema = { type: "object", additionalProperties: false, required: Object.keys(properties), properties };
const validList = (list, allowed) => Array.isArray(list) && list.length <= allowed.length && list.every(value => allowed.includes(value));
const errorCode = (code) => Object.assign(new Error(code), { code });

function parseReview(text) {
  const review = JSON.parse(stripMarkdownFence(text));
  if (!review || typeof review !== "object" || Array.isArray(review) || Object.keys(review).length !== schema.required.length || !schema.required.every(key => Object.hasOwn(review, key))
    || typeof review.approved !== "boolean" || typeof review.title !== "string"
    || review.title.length < profileNftTitleSchema.minLength || review.title.length > profileNftTitleSchema.maxLength
    || !validList(review.privacy_violations, privacy) || !validList(review.art_direction_violations, direction)) return null;
  return review;
}

export async function reviewRenderedProfileNftImage({ imageBase64, mimeType = "image/png", sanitizedPrompt = "", env = process.env, fetchImpl = fetch, signal, reserveModelCall } = {}) {
  if (!imageBase64) throw new Error("profile_nft_privacy_review_image_missing");
  const body = {
    messages: [
      { role: "system", content: reviewPrompt },
      { role: "system", content: profileNftTitlePrompt },
      { role: "user", content: [
        { type: "text", text: `Sanitized render prompt:\n${String(sanitizedPrompt).slice(0, 9000)}` },
        { type: "image_url", image_url: { url: `data:${mimeType};base64,${imageBase64}` } },
      ] },
    ],
    response_format: { type: "json_schema", json_schema: { name: "profile_nft_image_art_review", strict: true, schema } },
    reasoning: { effort: "high", exclude: true }, temperature: 0,
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    let result, review;
    try {
      result = await privateProfileNftCompletion({ body, env, fetchImpl, signal, reserveModelCall, capability: "verification_vision" });
      review = parseReview(result.text);
    } catch (error) {
      if (!(error instanceof SyntaxError) && !["inference_empty_response", "inference_response_truncated", "inference_response_invalid_json"].includes(error.code)) throw error;
    }
    if (!review) continue;
    if (review.privacy_violations.length) throw errorCode("profile_nft_generated_image_privacy_rejected");
    const findings = review.art_direction_violations;
    if (findings.some(item => hard.includes(item)) || (!review.approved && !findings.length)) throw errorCode("profile_nft_generated_image_art_direction_rejected");
    let title = "";
    try { title = validateProfileNftTitle(review.title); } catch (error) {
      if (error.message !== "profile_nft_title_invalid") throw error;
      // The accepted picture can receive a replacement title without another render.
    }
    return { approved: true, model: result.model, title, titlePromptDigest: profileNftTitlePromptDigest, artDirectionNotes: [...new Set(findings)] };
  }
  throw errorCode("profile_nft_image_review_invalid");
}
