import { inferenceChatCompletion } from "./inference.js";
import { providerApiKey } from "./inference-policy.js";
import { parseInferenceJson, hasPrivateLiterals, sensitiveSourceTokens } from "./inference-text.js";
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
export function privateProfileNftCompletion({ body, env = process.env, fetchImpl = fetch, signal, capability = "strict_json" } = {}) {
  if (!providerApiKey("vercel", env)) fail("profile_nft_zdr_not_configured");
  return inferenceChatCompletion({
    env: { ...env, INFERENCE_AMBIENT_BACKUP_ENABLED: "false", INFERENCE_MODEL_STRUCTURED: PROFILE_NFT_SPEC_MODEL, INFERENCE_MODEL_VISION: PROFILE_NFT_SPEC_MODEL },
    fetchImpl, signal, capability, allowFallback: false, timeoutMs: profileNftCompletionTimeoutMs(env),
    body: { ...body, model: PROFILE_NFT_SPEC_MODEL, max_tokens: 32768,
      providerOptions: { gateway: { zeroDataRetention: true } } },
  });
}

// Deliberately small schema validator: no text extraction, regex repair or
// coercion of a provider's malformed output into an approved specification.
export function validateProfileNftArtSpec(spec, sourcePacket) {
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
  const visual = visualFields.map((key) => spec[key]).join("\n");
  if (hasPrivateLiterals(visual)) fail("profile_nft_privacy_mechanical_leak");
  if (sourcePacket) {
    const refs = new Set(sourcePacket.tasks.map((task) => task.ref));
    if (spec.evidence_refs.some((ref) => !refs.has(ref)) || (refs.size && !spec.evidence_refs.length)) fail("profile_nft_spec_grounding_invalid");
    const lower = visual.toLowerCase();
    if ([...sensitiveSourceTokens(JSON.stringify(sourcePacket))].some((token) => lower.includes(token)) || [...refs].some((ref) => lower.includes(ref))) fail("profile_nft_privacy_source_overlap");
  }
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
    ...Object.fromEntries(visualFields.map((key) => [key, spec[key]])),
  };
}

// Stable per member when a seed (the account) is given, so a new render keeps the same face; otherwise from the public spec.
export function profileNftFace(publicSpec, seed = "", choice = "") {
  const digest = createHash("sha256").update(seed ? `profile_nft_face:${seed}` : JSON.stringify(publicSpec), "utf8").digest();
  const pick = (list, at) => list[digest[at] % list.length];
  const { who, age, skin, build, hair } = PROFILE_NFT_FACES;
  // The member's own choice of man or woman always wins over the hash; the rest of the face stays hashed.
  const chosen = { man: "a man", woman: "a woman" }[choice];
  return `${chosen || pick(who, 0)}, ${pick(age, 1)}, ${pick(skin, 2)} skin, ${pick(build, 3)}, with ${pick(hair, 4)}`;
}

export function renderProfileNftArtPrompt(spec, seed = "", face = "") {
  const publicSpec = publicProfileNftArtSpec(spec);
  return `${imagePrompt}\n\nRANK GEAR (fixed): ${PROFILE_NFT_RANK_GEAR[publicSpec.creature_level]}.\nCOLORS: first (added by software, do not draw it) ${publicSpec.colors[0]}; second (the one light on the figure) ${publicSpec.colors[1] === "black" ? "black: the light is dead, a lens or slit of pure flat black with a thin pale rim, not glowing" : publicSpec.colors[1]}.\nFACE: ${publicSpec.creature_level === 11 || publicSpec.hyperstition >= 90 || face === "none" ? "none. No skin, eyes, nose or mouth anywhere; the head is entirely machine" : `where skin shows, ${profileNftFace(publicSpec, seed, face)}`}.\n\nAPPROVED ANONYMOUS ART SPECIFICATION\n${JSON.stringify(publicSpec, null, 2)}`;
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
  return `${PROFILE_NFT_FEATURES.family[digest[0] % PROFILE_NFT_FEATURES.family.length]}, on ${PROFILE_NFT_FEATURES.side[digest[1] % 2]}`;
}

export async function createProfileNftArtSpec({ sourcePacket, seed = "", face: requestedFace = "", env = process.env, fetchImpl = fetch, signal } = {}) {
  const face = profileNftFaceChoice(requestedFace);
  const feature = profileNftFeature(seed);
  const assigned = feature ? [{ role: "system", content: `SIGNATURE FEATURE ASSIGNED BY SOFTWARE (not from the evidence, not negotiable): ${feature}. The form field must describe exactly this feature on exactly this side, and may fit only its proportions and surface to the kind of completed work.` }] : [];
  const format = (name, schema) => ({ type: "json_schema", json_schema: { name, strict: true, schema } });
  const first = await privateProfileNftCompletion({ env, fetchImpl, signal, body: {
    messages: [{ role: "system", content: rubric }, ...assigned, { role: "user", content: JSON.stringify(sourcePacket) }],
    response_format: format("operator_badge_art_spec", profileNftArtSchema), temperature: 0,
  } });
  const candidate = parseInferenceJson(first.text);
  const reviewed = await privateProfileNftCompletion({ env, fetchImpl, signal, body: {
    messages: [{ role: "system", content: `${reviewPrompt}\n\n${rubric}` }, ...assigned, { role: "user", content: JSON.stringify({ private_source: sourcePacket, candidate_spec: candidate }) }],
    response_format: format("operator_badge_art_review", reviewSchema), temperature: 0,
  } });
  const result = parseInferenceJson(reviewed.text);
  if (!result || Object.keys(result).length !== 3 || result.approved !== true || !Array.isArray(result.findings) || result.findings.length) fail("profile_nft_privacy_not_approved");
  const spec = validateProfileNftArtSpec(result.spec, sourcePacket);
  const prompt = renderProfileNftArtPrompt(spec, seed, face);
  if (prompt.length > 8000) fail("profile_nft_spec_invalid");
  return { artSpec: { ...publicProfileNftArtSpec(spec), ...(face ? { face } : {}) }, prompt, promptDigest: promptDigest(prompt), templateDigest: promptDigest(`${rubric}\n${reviewPrompt}\n${imagePrompt}`), model: reviewed.model };
}
