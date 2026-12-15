import { createHash } from "node:crypto";
import { chatMemoryContextForAccount, formatChatMemoryContext } from "./chat-memory-context.js";
import { inferenceChatCompletion, outputTextFromInference } from "./inference.js";
import { inferenceProviderUsage } from "./inference-usage.js";
import { deleteContextBriefings, getContextBriefing, saveContextBriefing } from "./repositories/stress-zero.js";

// The briefing model: the 1214 edition of DeepSeek V4.1 Flash on Vercel AI Gateway,
// routed only to providers that keep no data.
export const CONTEXT_BRIEFING_MODEL = "deepseek/deepseek-v4.1-flash-1214";
export const zeroRetention = Object.freeze({ gateway: { zeroDataRetention: true } });

// A changed memory replaces a cached briefing only after it is this old, so an
// account that chats all day is not re-digested after every turn.
const refreshAfterMs = Math.max(60_000, Number(process.env.TASKNODE_CONTEXT_BRIEFING_REFRESH_MS) || 6 * 60 * 60_000);
const minimumBriefingChars = 300;

const purposes = Object.freeze({
  "stress-zero": `Below is a person's Task Node memory: a dense log of what they have discussed with their assistant.

Write the context a Stress Zero coach needs before a session with this person tonight. Stress Zero is their own practice for cutting stress to zero: they state an intention and a gratitude, then take negative thoughts one at a time and crush each to its right size by calling on what they hold.

Cover what is in the memory about: who they are and what they are building; the people in their life; what they believe and hold; what is pressing on them now; the thoughts and fears that recur; what has helped or failed when they were distressed; how they want to be spoken to. Use their own words where the memory has them. State only what the memory says. No advice, no plan, no assessment of them. Plain prose under short labels with no markdown, as short as it can be without losing what a coach would need.

<memory>
{{MEMORY}}
</memory>`,
  chat: `Below is a person's Task Node memory: a dense log of what they have discussed with their assistant.

Write the briefing an assistant needs to pick up any new conversation with this person. Cover what the memory says about: who they are and what they are building; their current projects, the state of each and the decisions still open; the people and organisations involved; what they believe and how they make decisions; what is pressing on them now; recent events, with their dates; how they want to be answered. Keep names, numbers, dates and their own words exact. State only what the memory says. No advice, no plan, no assessment of them. Plain prose under short labels with no markdown, as short as it can be without losing what the assistant would need.

<memory>
{{MEMORY}}
</memory>`,
});

// Which accounts get the briefing in place of the full memory in ordinary chats:
// "all", or a comma-separated list of account ids. Unset means none.
export function chatBriefingEnabledFor(accountId = "", env = process.env) {
  const setting = String(env.TASKNODE_CHAT_MEMORY_BRIEFING || "").trim();
  if (!setting || !accountId) return false;
  return setting === "all" || setting.split(",").map((id) => id.trim()).includes(accountId);
}

const inFlight = new Map();

export function contextBriefingPurposeKnown(purpose = "") {
  return Object.hasOwn(purposes, purpose);
}

export async function contextBriefingSource(accountId = "", { loadMemory = chatMemoryContextForAccount } = {}) {
  const memory = await loadMemory(accountId);
  const text = formatChatMemoryContext(memory ? { ...memory, briefing: null } : memory);
  const latestAt = [...(memory?.deepMemories || []), ...(memory?.memories || [])]
    .map((entry) => Date.parse(entry?.createdAt)).filter(Number.isFinite).reduce((latest, at) => Math.max(latest, at), 0);
  return {
    text, hash: text ? createHash("sha256").update(text, "utf8").digest("hex") : "", chars: text.length,
    latestAt: new Date(latestAt).toISOString(),
  };
}

async function digest({ accountId, purpose, source, complete, save }) {
  const result = await complete({
    body: {
      model: CONTEXT_BRIEFING_MODEL,
      messages: [{ role: "user", content: purposes[purpose].replace("{{MEMORY}}", () => source.text) }],
      temperature: 0.2,
      max_tokens: 32_000,
      providerOptions: zeroRetention,
    },
    capability: "selected_model",
    timeoutMs: 150_000,
  });
  const briefing = outputTextFromInference(result.body);
  if (briefing.length < minimumBriefingChars) throw Object.assign(new Error("context_briefing_empty"), { status: 502 });
  return save({
    accountId, purpose, briefing, sourceHash: source.hash, sourceChars: source.chars, sourceLatestAt: source.latestAt,
    model: result.model || CONTEXT_BRIEFING_MODEL,
    providerCostUsd: inferenceProviderUsage(result.body).providerCostUsd || 0,
  });
}

function view(saved, source, state) {
  return { state, briefing: saved.briefing, madeAt: saved.madeAt, sourceChars: saved.sourceChars || source.chars, model: saved.model };
}

// Returns the cached briefing when the memory has not changed, or has changed
// but the cache is still young. An old briefing over a changed memory is served
// once more while a new one is made in the background. With no cache, or with
// force, the briefing is made before returning.
export async function contextBriefingForAccount(accountId = "", {
  purpose = "stress-zero", force = false, cachedOnly = false, now = Date.now,
  loadSource = contextBriefingSource, loadCached = getContextBriefing,
  complete = inferenceChatCompletion, save = saveContextBriefing, clear = deleteContextBriefings,
} = {}) {
  if (!accountId) throw Object.assign(new Error("context_briefing_account_required"), { status: 401 });
  if (!contextBriefingPurposeKnown(purpose)) throw Object.assign(new Error("context_briefing_purpose_unknown"), { status: 400 });
  const [source, cached] = await Promise.all([loadSource(accountId), loadCached({ accountId, purpose })]);
  if (!source.text) {
    if (cached) await clear({ accountId });
    return { state: "no_memory", briefing: "", madeAt: "", sourceChars: 0, model: "" };
  }
  // Keyed by the memory it reads, so a request made after memory changed never joins an older digest.
  const key = `${accountId}:${purpose}:${source.hash}`;
  const make = () => {
    if (!inFlight.has(key)) {
      inFlight.set(key, digest({ accountId, purpose, source, complete, save }).finally(() => inFlight.delete(key)));
    }
    return inFlight.get(key);
  };
  if (cached && !force) {
    if (cached.sourceHash === source.hash) return view(cached, source, "current");
    const age = now() - new Date(cached.madeAt).getTime();
    if (age < refreshAfterMs) return view(cached, source, "recent");
    make().catch((error) => console.warn(`context briefing refresh failed: ${error?.code || "error"}`));
    return view(cached, source, "refreshing");
  }
  if (cachedOnly && !force) {
    make().catch((error) => console.warn(`context briefing make failed: ${error?.code || "error"}`));
    return { state: "making", briefing: "", madeAt: "", sourceChars: source.chars, model: "" };
  }
  return view(await make(), source, "made");
}

// For ordinary chats: attach the cached briefing to a loaded memory context so
// the prompt carries the digest in place of every memory record. A chat never
// waits for a briefing; until one exists the full memory is used.
export async function memoryContextWithChatBriefing(accountId = "", memoryContext = null, {
  env = process.env, briefingFor = contextBriefingForAccount,
} = {}) {
  if (!memoryContext || !chatBriefingEnabledFor(accountId, env)) return memoryContext;
  try {
    const result = await briefingFor(accountId, {
      purpose: "chat", cachedOnly: true, loadSource: (id) => contextBriefingSource(id, { loadMemory: async () => memoryContext }),
    });
    if (!result.briefing) return memoryContext;
    return { ...memoryContext, briefing: { text: result.briefing, madeAt: result.madeAt, sourceChars: result.sourceChars } };
  } catch (error) {
    console.warn(`chat memory briefing unavailable: ${error?.code || "error"}`);
    return memoryContext;
  }
}
