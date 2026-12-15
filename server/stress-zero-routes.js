import { CONTEXT_BRIEFING_MODEL, contextBriefingForAccount, zeroRetention } from "./context-briefing.js";
import { inferenceChatCompletion, outputTextFromInference } from "./inference.js";
import { getStressZeroProfile, saveStressZeroProfile } from "./repositories/stress-zero.js";
import {
  STRESS_ZERO_KINDS, parseStressZeroThought, stressZeroSystemPrompt, stressZeroTalkTurns, stressZeroUserPrompt,
} from "./stress-zero-prompts.js";

const paths = new Set(["/api/stress-zero/profile", "/api/stress-zero/briefing", "/api/stress-zero/guide"]);

export async function stressZeroGuide({ kind = "", state = {}, faith = "", complete = inferenceChatCompletion } = {}) {
  const messages = [
    { role: "system", content: stressZeroSystemPrompt({ faith, context: state.context }) },
    { role: "user", content: stressZeroUserPrompt(kind, state) },
    ...(kind === "talk" ? stressZeroTalkTurns(state) : []),
  ];
  const result = await complete({
    body: {
      model: CONTEXT_BRIEFING_MODEL, messages, temperature: 0.7, max_tokens: 16_000, providerOptions: zeroRetention,
      ...(kind === "thought" ? { response_format: { type: "json_object" } } : {}),
    },
    capability: "selected_model",
    timeoutMs: 150_000,
  });
  const text = outputTextFromInference(result.body);
  if (!text) throw Object.assign(new Error("stress_zero_empty_reply"), { status: 502 });
  return kind === "thought" ? parseStressZeroThought(text) : { text };
}

export async function handleStressZeroRoute({ json, readJson, req, res, session, url } = {}) {
  if (!paths.has(url.pathname)) return false;
  const accountId = session?.accountId;
  if (!accountId) {
    json(res, 401, { ok: false, error: "stress_zero_login_required", message: "Sign in to use Stress Zero." });
    return true;
  }
  try {
    if (url.pathname === "/api/stress-zero/profile") {
      if (req.method === "POST") {
        const payload = await readJson(req, 16 * 1024);
        await saveStressZeroProfile({ accountId, faith: payload?.faith });
      }
      const profile = await getStressZeroProfile({ accountId });
      json(res, 200, { ok: true, exists: Boolean(profile), faith: profile?.faith || "" });
      return true;
    }
    const payload = await readJson(req, 512 * 1024);
    if (url.pathname === "/api/stress-zero/briefing") {
      const result = await contextBriefingForAccount(accountId, { purpose: "stress-zero", force: payload?.action === "make" });
      json(res, 200, { ok: true, ...result });
      return true;
    }
    if (!STRESS_ZERO_KINDS.includes(payload?.kind)) {
      json(res, 400, { ok: false, error: "stress_zero_kind_unknown", message: "Unknown Stress Zero step." });
      return true;
    }
    const profile = await getStressZeroProfile({ accountId });
    if (!profile?.faith) {
      json(res, 409, { ok: false, error: "stress_zero_profile_required", message: "Set up Stress Zero first." });
      return true;
    }
    const reply = await stressZeroGuide({ kind: payload.kind, state: payload.state || {}, faith: profile.faith });
    json(res, 200, { ok: true, ...reply });
  } catch (error) {
    const status = Number(error?.status) >= 400 && Number(error?.status) < 500 ? Number(error.status) : 502;
    // Session text is private: log the failure code only, never a message or the request.
    console.warn("stress_zero_request_failed", { path: url.pathname, code: error?.code || "error" });
    json(res, status, { ok: false, error: "stress_zero_failed", message: "The Stress Zero guide did not answer. Try again." });
  }
  return true;
}
