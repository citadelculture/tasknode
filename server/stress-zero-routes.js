import { practiceHistory, savePractice } from "./repositories/stress-zero-journal.js";
import { stressZeroJournalBody } from "./request-body-contracts.js";
import { validateJsonDocument } from "./request-validation.js";
import { randomUUID } from "node:crypto";
import { CONTEXT_BRIEFING_MODEL, contextBriefingForAccount, zeroRetention } from "./context-briefing.js";
import { actualChatCost, chatExecutionStatus, chatModeConfig, modelForMode, normalizedChatMode } from "./chat-mode-runtime.js";
import { openRouterUsage } from "./chat-provider-usage.js";
import { inferenceChatCompletion, outputTextFromInference } from "./inference.js";
import { recordBillableModelRun } from "./repositories/chat-billing.js";
import { usageSummary } from "./repositories/chat-billing-read.js";
import { getStressZeroProfile, saveStressZeroProfile } from "./repositories/stress-zero.js";
import {
  STRESS_ZERO_KINDS, parseStressZeroThought, stressZeroSystemPrompt, stressZeroTalkTurns, stressZeroUserPrompt,
} from "./stress-zero-prompts.js";

const paths = new Set(["/api/stress-zero/sessions", "/api/stress-zero/profile", "/api/stress-zero/briefing", "/api/stress-zero/guide"]);

const fail = (code, status, message) => Object.assign(new Error(code), { code, status, publicMessage: message });

// The model picker is the chat's own. Instant and Thinking run on the Stress
// Zero default, DeepSeek V4.1 Flash 1214 under zero data retention, and are not
// charged. The API models run exactly as they do in chat and are charged at cost.
export function stressZeroModelRequest(mode = "") {
  const label = mode ? normalizedChatMode(mode) : "Instant";
  if (!label || label === "Help") throw fail("stress_zero_mode_unknown", 400, "Choose a model from the list.");
  const config = chatModeConfig(label);
  const reasoning = config.reasoningEffort ? { effort: config.reasoningEffort, exclude: true } : undefined;
  if (!config.exactModel) {
    return { label, billed: false, capability: "selected_model", body: { model: CONTEXT_BRIEFING_MODEL, temperature: 0.7, providerOptions: zeroRetention, reasoning } };
  }
  if (!chatExecutionStatus(label).enabled) throw fail("stress_zero_mode_unavailable", 409, `${label} is not available right now. Choose another model.`);
  return {
    label, billed: true, capability: config.capability,
    body: { model: modelForMode(label), reasoning, providerOptions: config.zeroDataRetention ? zeroRetention : undefined },
  };
}

export async function stressZeroGuide({
  kind = "", state = {}, faith = "", mode = "", accountId = "",
  complete = inferenceChatCompletion, credit = usageSummary, bill = recordBillableModelRun,
} = {}) {
  const request = stressZeroModelRequest(mode);
  const messages = [
    { role: "system", content: stressZeroSystemPrompt({ faith, context: state.context }) },
    { role: "user", content: stressZeroUserPrompt(kind, state) },
    ...(kind === "talk" ? stressZeroTalkTurns(state) : []),
  ];
  const call = () => stressZeroCall({ request, messages, kind, complete });
  const answer = (result) => {
    const text = outputTextFromInference(result.body);
    if (!text) throw Object.assign(new Error("stress_zero_empty_reply"), { status: 502 });
    if (kind !== "thought") return { text };
    const reading = parseStressZeroThought(text);
    if (!reading.opening || !reading.positive_intention.trim() || !reading.helps || !reading.helps_why.trim() ||
        reading.distortions.some(item => !item.why.trim())) {
      throw fail("stress_zero_incomplete", 502, "The coach returned an incomplete reading. Try again.");
    }
    return reading;
  };
  if (!request.billed) return answer(await call());
  // One charged call per account at a time, so two requests cannot both pass
  // the credit check against the same balance on this server.
  if (charging.has(accountId)) throw fail("stress_zero_busy", 429, "The coach is still answering. Wait for that reply first.");
  charging.add(accountId);
  try {
    // As in chat: the balance must cover an estimate of this call before it is made.
    const config = chatModeConfig(request.label);
    const promptChars = messages.reduce((total, message) => total + message.content.length, 0);
    const estimateUsd = actualChatCost(request.label, { inputTokens: Math.ceil(promptChars / 3), outputTokens: config.estimatedOutputTokens || 1800 });
    if (Number((await credit({ accountId })).availableCreditUsd || 0) < estimateUsd) {
      throw fail("stress_zero_credit_required", 402, `${request.label} is charged at cost and needs chat credit. Top up, or choose Instant, which is free here.`);
    }
    const result = await call();
    // Charged for what the provider billed, whether or not the reply is usable.
    // The key makes the second attempt a no-op if the first one did land.
    const id = result.id || result.body?.id || randomUUID();
    const charge = {
      accountId, conversationId: "stress-zero", requestMessageId: `sz_req_${id}`, responseMessageId: `sz_res_${id}`,
      provider: result.provider || "vercel", model: result.model || request.body.model, mode: request.label, responseId: id,
      usage: openRouterUsage(result.body, request.label), source: "stress_zero_model_run", note: "Stress Zero",
      metadata: { step: kind }, uniqueKey: `stress_zero:${id}`,
    };
    await bill(charge).catch(() => bill(charge));
    return answer(result);
  } finally {
    charging.delete(accountId);
  }
}

const charging = new Set();

function stressZeroCall({ request, messages, kind, complete }) {
  return complete({
    body: {
      ...request.body, messages, max_tokens: 16_000,
      ...(kind === "thought" ? { response_format: { type: "json_object" } } : {}),
    },
    capability: request.capability,
    timeoutMs: 280_000,
  });
}

export async function handleStressZeroRoute({ json, readJson, req, res, session, url } = {}) {
  if (!paths.has(url.pathname)) return false;
  const accountId = session?.accountId;
  if (!accountId) {
    json(res, 401, { ok: false, error: "stress_zero_login_required", message: "Sign in to use Stress Zero." });
    return true;
  }
  try {
    if (url.pathname === "/api/stress-zero/sessions") {
      res.setHeader?.("Cache-Control", "private, no-store");
      if (req.method === "GET") {
        const offset = Number(url.searchParams.get("offset") || 0);
        if (!Number.isSafeInteger(offset) || offset < 0) throw fail("offset_invalid", 400, "Invalid history page.");
        json(res, 200, { ok: true, ...await practiceHistory(accountId, offset) });
      } else if (req.method === "POST") {
        const payload = await readJson(req, stressZeroJournalBody.maxBytes);
        validateJsonDocument(payload, stressZeroJournalBody.schema);
        json(res, 200, { ok: true, session: await savePractice(accountId, payload) });
      } else {
        json(res, 405, { ok: false, error: "method_not_allowed" });
      }
      return true;
    }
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
    if (!profile?.faith && !["thought", "talk"].includes(payload.kind)) {
      json(res, 409, { ok: false, error: "stress_zero_profile_required", message: "Set up Stress Zero first." });
      return true;
    }
    const reply = await stressZeroGuide({ kind: payload.kind, state: payload.state || {}, faith: profile?.faith || "", mode: payload.mode, accountId });
    json(res, 200, { ok: true, ...reply });
  } catch (error) {
    const status = Number(error?.status) >= 400 && Number(error?.status) < 500 ? Number(error.status) : 502;
    // Session text is private: log the failure code only, never a message or the request.
    console.warn("stress_zero_request_failed", { path: url.pathname, code: error?.code || "error" });
    json(res, status, { ok: false, error: "stress_zero_failed", message: error?.publicMessage || (url.pathname.endsWith("/sessions") ? "Couldn’t save or load this session. Try again." : "The Stress Zero guide did not answer. Try again.") });
  }
  return true;
}
