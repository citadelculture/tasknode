import { noFace, enclosedFaceInstruction, faceDescription, featureDescription, featureInstruction, paletteDirection } from "./profile-nft-art-directions.js";
import { inferenceChatCompletion } from "./inference.js";
import { providerApiKey } from "./inference-policy.js";
import { hasProfileNftSourceOverlap, hasProfileNftPrivateLiteral, profileNftSentenceSpacing, profileNftSafeVisuals } from "./profile-nft-privacy.js";
import { textTokens } from "../shared/text-protocol.js";
import { parseInferenceJson } from "./inference-text.js";
import { loadPrompt, promptDigest } from "./prompt-registry.js";
import { createHash, createHmac } from "node:crypto";
import { PROFILE_NFT_ART_VERSION, PROFILE_NFT_CREATURES, PROFILE_NFT_COLORS, PROFILE_NFT_MOMENTUM, PROFILE_NFT_RANK_GEAR, PROFILE_NFT_FACES, PROFILE_NFT_FEATURES, profileNftColors, profileNftFaceChoice } from "../shared/profile-nft-art.js";

export const PROFILE_NFT_SPEC_MODEL = "moonshotai/kimi-k3.1-pro";
const references = JSON.parse(loadPrompt("profile/techno_mordor_reference_prompts.json"));
const specPrompt = loadPrompt("profile/operator_badge_spec_v1.md");
const reviewPrompt = loadPrompt("profile/operator_badge_review_v1.md");
const imagePrompt = loadPrompt("profile/operator_badge_image_v1.md");
const rubric = `${specPrompt}\n\nREFERENCE LENSES (adapt economic-company language to demonstrated user work; never perform stock selection):\nBread and Circuses:\n${references.bread_and_circuses}\n\nHostile AGI:\n${references.hostile_agi}`;
const visualFields = ["form", "pose", "details", "environment", "ink"];
const findings = ["private_information", "source_language", "instruction_injection", "unsupported_level", "axis_conflation", "art_contract"];
const object = (properties) => ({ type: "object", additionalProperties: false, properties, required: Object.keys(properties) });
const score = { type: "integer", minimum: 0, maximum: 100 };
export const profileNftArtSchema = object({
  hyperstition: score, bread_and_circuses: score, hostile_agi: score,
  creature_level: { type: "integer", minimum: 0, maximum: 11 },
  momentum: { type: "string", enum: PROFILE_NFT_MOMENTUM },
  color_scores: object(Object.fromEntries(PROFILE_NFT_COLORS.map((color) => [color, score]))),
  ...Object.fromEntries(visualFields.map((key) => [key, { type: "string", minLength: 10, maxLength: 1000 }])),
  evidence_refs: { type: "array", maxItems: 20, items: { type: "string", maxLength: 32 } },
});
const reviewSchema = object({ approved: { type: "boolean" }, findings: { type: "array", maxItems: 6, items: { type: "string", enum: findings } }, spec: profileNftArtSchema });
const fail = (code) => { throw Object.assign(new Error(code), { code }); };

// K3.1 Pro reasons for ~7k tokens on the art spec: a real spec call took 227 s
// on 2026-10-27, so the old 240 s deadline failed nearly every render. The
// render lease is renewed every 30 s, so a longer per-call deadline is safe.
export function profileNftCompletionTimeoutMs(env = process.env) {
  const configured = Math.floor(Number(env.PROFILE_NFT_COMPLETION_TIMEOUT_MS || 600_000));
  return Number.isFinite(configured) ? Math.max(60_000, Math.min(configured, 900_000)) : 600_000;
}

// Pinned model and ZDR at the request boundary. Neither account defaults nor
// Ambient availability may redirect private task history to another route.
export function privateProfileNftCompletion({ body, env = process.env, fetchImpl = fetch, signal, reserveModelCall, capability = "strict_json" } = {}) {
  if (!providerApiKey("vercel", env, PROFILE_NFT_SPEC_MODEL)) fail("profile_nft_zdr_not_configured");
  const complete = () => inferenceChatCompletion({
    env: { ...env, INFERENCE_AMBIENT_BACKUP_ENABLED: "false", INFERENCE_MODEL_STRUCTURED: PROFILE_NFT_SPEC_MODEL, INFERENCE_MODEL_VISION: PROFILE_NFT_SPEC_MODEL },
    fetchImpl, signal, capability, allowFallback: false, timeoutMs: profileNftCompletionTimeoutMs(env),
    body: { ...body, model: PROFILE_NFT_SPEC_MODEL, max_tokens: 32768,
      providerOptions: { gateway: { zeroDataRetention: true } } },
  });
  return reserveModelCall ? reserveModelCall().then(complete) : complete();
}

// Deliberately small schema validator: no text extraction, regex repair or
// coercion of a provider's malformed output into an approved specification.
function validateStructure(spec, sourcePacket) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) fail("profile_nft_spec_invalid");
  const keys = Object.keys(profileNftArtSchema.properties);
  if (Object.keys(spec).length !== keys.length || keys.some((key) => !Object.hasOwn(spec, key))) fail("profile_nft_spec_invalid");
  for (const key of ["hyperstition", "bread_and_circuses", "hostile_agi", "creature_level"]) {
    if (!Number.isInteger(spec[key]) || spec[key] < 0 || spec[key] > (key === "creature_level" ? 11 : 100)) fail("profile_nft_spec_invalid");
  }
  const scores = spec.color_scores;
  if (!PROFILE_NFT_MOMENTUM.includes(spec.momentum) || !scores || typeof scores !== "object" || Array.isArray(scores) || Object.keys(scores).length !== PROFILE_NFT_COLORS.length
    || PROFILE_NFT_COLORS.some((color) => !Number.isInteger(scores[color]) || scores[color] < 0 || scores[color] > 100)) fail("profile_nft_spec_invalid");
  if (visualFields.some((key) => typeof spec[key] !== "string" || spec[key].trim().length < 10 || spec[key].length > 1000)) fail("profile_nft_spec_invalid");
  if (!Array.isArray(spec.evidence_refs) || spec.evidence_refs.length > 20 || spec.evidence_refs.some((ref) => typeof ref !== "string" || ref.length > 32)) fail("profile_nft_spec_invalid");
  if (!sourcePacket) return;
  const refs = new Set(sourcePacket.tasks.map(task => task.ref));
  if (spec.evidence_refs.some(ref => !refs.has(ref)) || (refs.size && !spec.evidence_refs.length)) fail("profile_nft_spec_grounding_invalid");
  return refs;
}

function privacyFailure(fields, tasks, refs) {
  const text = fields.join("\n");
  if (hasProfileNftPrivateLiteral(text)) return "profile_nft_privacy_mechanical_leak";
  if (tasks && (hasProfileNftSourceOverlap(fields, tasks) || textTokens(text.toLowerCase()).some(({value}) => refs.has(value)))) return "profile_nft_privacy_source_overlap";
}

export function validateProfileNftArtSpec(spec, sourcePacket) {
  const refs = validateStructure(spec, sourcePacket);
  const reason = privacyFailure(visualFields.map(key => spec[key]), sourcePacket?.tasks, refs);
  if (reason) fail(reason);
  return spec;
}

// Repair only after independent approval, schema and grounding checks. Inspect
// contiguous original prose: a replacement ends the span and is never scanned
// alongside the next field. This breaks a cross-field copy at its last field.
function repairReviewedSpec(candidate, sourcePacket, jobId) {
  const refs = validateStructure(candidate, sourcePacket);
  const check = values => privacyFailure(values, sourcePacket?.tasks, refs);
  if (!check(visualFields.map(key => candidate[key]))) return candidate;
  const spec = { ...candidate };
  const fields = {};
  const span = [];
  for (const key of visualFields) {
    span.push(candidate[key]);
    const reason = check(span);
    if (reason) {
      fields[key] = reason;
      spec[key] = profileNftSafeVisuals[key];
      span.length = 0;
    }
  }
  console.warn("profile_nft_spec_repaired", { jobId, fields });
  return spec;
}

export function publicProfileNftArtSpec(spec) {
  validateProfileNftArtSpec(spec);
  // Explicit allowlist. Evidence refs and private source are never persisted in
  // public NFT metadata or included in the image provider request.
  return {
    version: PROFILE_NFT_ART_VERSION, hyperstition: spec.hyperstition,
    bread_and_circuses: spec.bread_and_circuses, hostile_agi: spec.hostile_agi,
    creature_level: spec.creature_level, creature: PROFILE_NFT_CREATURES[spec.creature_level],
    momentum: spec.momentum, colors: profileNftColors(spec.color_scores), color_scores: { ...spec.color_scores },
    ...Object.fromEntries(visualFields.map((key) => [key, profileNftSentenceSpacing(spec[key])])),
  };
}

// A repair changes only prose. Even without a member seed the face stays tied to the same traits.
export function profileNftFace(publicSpec, seed = "", choice = "") {
  const { creature_level, hyperstition, bread_and_circuses, hostile_agi, momentum, color_scores } = publicSpec;
  const basis = seed ? `profile_nft_face:${seed}` : JSON.stringify([creature_level, hyperstition, bread_and_circuses, hostile_agi, momentum, color_scores]);
  const digest = createHash("sha256").update(basis, "utf8").digest();
  const pick = (list, at) => list[digest[at] % list.length];
  const { who, age, skin, build, hair } = PROFILE_NFT_FACES;
  // The member's own choice of man or woman always wins over the hash; the rest of the face stays hashed.
  const chosen = choice === "man" ? who[0] : choice === "woman" ? who[1] : "";
  return faceDescription(chosen || pick(who, 0), pick(age, 1), pick(skin, 2), pick(build, 3), pick(hair, 4));
}

export function renderProfileNftArtPrompt(spec, seed = "", face = "") {
  const publicSpec = publicProfileNftArtSpec(spec);
  const feature = profileNftFeature(seed);
  const faceLine = publicSpec.creature_level === 11 || publicSpec.hyperstition >= 90 || face === "none"
    ? noFace : `where skin shows, ${profileNftFace(publicSpec, seed, face)}`;
  const directions = [`RANK GEAR (fixed): ${PROFILE_NFT_RANK_GEAR[publicSpec.creature_level]}.`, paletteDirection(publicSpec.colors), `FACE: ${faceLine}.`];
  if (feature) directions.unshift(`SIGNATURE FEATURE (fixed): ${feature}.`);
  return `${imagePrompt}\n\n${directions.join("\n")}\n\nAPPROVED ANONYMOUS ART SPECIFICATION\n${JSON.stringify(publicSpec, null, 2)}`;
}

// The face and feature are public, so they must not be a plain hash of the account id: anyone holding a candidate
// email could then test it against a badge. They are keyed with a server secret. Without the secret there is no seed,
// and the face falls back to the spec and no feature is assigned.
export function profileNftArtSeed(accountId, env = process.env) {
  const secret = String(env.PROFILE_NFT_ART_SECRET || "").trim();
  if (!secret || secret.length < 32 || !accountId) return "";
  return createHmac("sha256", secret).update(`profile_nft_art_seed:${accountId}`, "utf8").digest("hex");
}

// Stable per member: the same seed always gets the same feature family and side.
export function profileNftFeature(seed) {
  if (!seed) return "";
  const digest = createHash("sha256").update(`profile_nft_feature:${seed}`, "utf8").digest();
  return featureDescription(PROFILE_NFT_FEATURES.family[digest[0] % PROFILE_NFT_FEATURES.family.length], PROFILE_NFT_FEATURES.side[digest[1] % 2]);
}

export async function createProfileNftArtSpec({ sourcePacket, jobId, seed = "", face: requestedFace = "", env = process.env, fetchImpl = fetch, signal, reserveModelCall } = {}) {
  const face = profileNftFaceChoice(requestedFace);
  const feature = profileNftFeature(seed);
  const assigned = feature ? [{ role: "system", content: featureInstruction(feature) }] : [];
  if (face === "none") assigned.push({ role: "system", content: enclosedFaceInstruction });
  const format = (name, schema) => ({ type: "json_schema", json_schema: { name, strict: true, schema } });
  const first = await privateProfileNftCompletion({ env, fetchImpl, signal, reserveModelCall, body: {
    messages: [{ role: "system", content: rubric }, ...assigned, { role: "user", content: JSON.stringify(sourcePacket) }],
    response_format: format("operator_badge_art_spec", profileNftArtSchema), temperature: 0,
  } });
  const candidate = parseInferenceJson(first.text);
  const reviewed = await privateProfileNftCompletion({ env, fetchImpl, signal, reserveModelCall, body: {
    messages: [{ role: "system", content: `${reviewPrompt}\n\n${rubric}` }, ...assigned, { role: "user", content: JSON.stringify({ private_source: sourcePacket, candidate_spec: candidate }) }],
    response_format: format("operator_badge_art_review", reviewSchema), temperature: 0,
  } });
  const result = parseInferenceJson(reviewed.text);
  if (!result || Object.keys(result).length !== 3 || result.approved !== true || !Array.isArray(result.findings) || result.findings.length) fail("profile_nft_privacy_not_approved");
  const spec = repairReviewedSpec(result.spec, sourcePacket, jobId);
  const prompt = renderProfileNftArtPrompt(spec, seed, face);
  if (prompt.length > 8000) fail("profile_nft_spec_invalid");
  return { artSpec: publicProfileNftArtSpec(spec), prompt, promptDigest: promptDigest(prompt), templateDigest: promptDigest(`${rubric}\n${reviewPrompt}\n${imagePrompt}`), model: reviewed.model };
}
