import assert from "node:assert/strict";
import test from "node:test";
import { CONTEXT_BRIEFING_MODEL, contextBriefingForAccount } from "./context-briefing.js";
import { canonicalModel } from "./inference-policy.js";
import {
  parseStressZeroThought, stressZeroSystemPrompt, stressZeroTalkTurns, stressZeroUserPrompt,
} from "./stress-zero-prompts.js";
import { handleStressZeroRoute, stressZeroGuide } from "./stress-zero-routes.js";

const reply = (content) => ({ model: CONTEXT_BRIEFING_MODEL, body: { choices: [{ message: { content } }], usage: { cost: 0.003 } } });

test("the briefing model is a known model", () => {
  assert.equal(canonicalModel(CONTEXT_BRIEFING_MODEL), "deepseek/deepseek-v4.1-flash-1214");
});

test("system prompt carries the belief, and the briefing only when given", () => {
  const bare = stressZeroSystemPrompt({ faith: "I hold this." });
  assert.ok(bare.includes("<faith>\nI hold this.\n</faith>"));
  assert.ok(!bare.includes("<user_context>"));
  const briefed = stressZeroSystemPrompt({ faith: "I hold this.", context: "Builds boats." });
  assert.ok(briefed.includes("<user_context>\nBuilds boats.\n</user_context>"));
  assert.ok(briefed.includes("do not present them as things they just told you"));
});

test("the talk prompt states the target is not yet felt", () => {
  const prompt = stressZeroUserPrompt("talk", { thought: "I am late.", from: 8, to: 2, why: "Because.", dists: [{ name: "Labeling", why: "It labels." }] });
  assert.ok(prompt.includes("coach the user down from 8/10 to 2/10"));
  assert.ok(prompt.includes("This is the TARGET"));
  assert.ok(prompt.includes("- Labeling: It labels."));
  assert.throws(() => stressZeroUserPrompt("other", {}), { message: "stress_zero_kind_unknown" });
});

test("the newest user turn reports whether the pain has moved", () => {
  const stalled = stressZeroTalkTurns({ from: 8, to: 2, chat: [
    { role: "assistant", text: "one" }, { role: "user", text: "no", pain: 8 },
    { role: "assistant", text: "two" }, { role: "user", text: "still no", pain: 8 },
  ] });
  assert.equal(stalled.length, 4);
  assert.ok(!stalled[1].content.includes("<progress>"));
  assert.ok(stalled[3].content.includes("Pain on this thought right now: 8/10. Target: 2/10."));
  assert.ok(stalled[3].content.includes("It has not come down at all. Your last 2 replies did not lower it."));
  const moved = stressZeroTalkTurns({ from: 8, to: 2, chat: [{ role: "assistant", text: "one" }, { role: "user", text: "better", pain: 5 }] });
  assert.ok(moved[1].content.includes("It has come down 3 from where it started."));
  assert.ok(!moved[1].content.includes("did not lower it"));
});

test("a thought reply keeps only listed distortions", () => {
  const parsed = parseStressZeroThought('Here: {"distortions":[{"name":"Labeling","why":"x"},{"name":"Made up","why":"y"}],"helps":"partly","helps_why":"h","positive_intention":"p"}');
  assert.deepEqual(parsed, { distortions: [{ name: "Labeling", why: "x" }], helps: "partly", helps_why: "h", positive_intention: "p" });
  assert.deepEqual(parseStressZeroThought("not json").distortions, []);
});

test("every guide call asks for zero data retention on the briefing model", async () => {
  let seen = null;
  const out = await stressZeroGuide({ kind: "intent", state: { intent: "Go." }, faith: "F", complete: async (options) => { seen = options; return reply("Set."); } });
  assert.deepEqual(out, { text: "Set." });
  assert.equal(seen.body.model, CONTEXT_BRIEFING_MODEL);
  assert.equal(seen.body.providerOptions.gateway.zeroDataRetention, true);
  assert.equal(seen.capability, "selected_model");
});

test("briefing cache: reuse, keep while young, refresh when old, make when missing", async () => {
  const source = { text: "memory text", hash: "h2", chars: 11 };
  const long = "B".repeat(400);
  let calls = 0;
  let saved = null;
  const deps = (cached) => ({
    loadSource: async () => source, loadCached: async () => cached,
    complete: async (options) => { calls += 1; assert.equal(options.body.providerOptions.gateway.zeroDataRetention, true); return reply(long); },
    save: async (row) => { saved = row; return { ...row, madeAt: new Date().toISOString() }; },
  });
  const cachedAt = (hash, ageMs) => ({ briefing: "old", sourceHash: hash, sourceChars: 5, model: "m", madeAt: new Date(Date.now() - ageMs).toISOString() });

  assert.equal((await contextBriefingForAccount("a1", deps(cachedAt("h2", 9e9)))).state, "current");
  assert.equal((await contextBriefingForAccount("a2", deps(cachedAt("h1", 60_000)))).state, "recent");
  assert.equal(calls, 0);
  const refreshing = await contextBriefingForAccount("a3", deps(cachedAt("h1", 9e9)));
  assert.equal(refreshing.state, "refreshing");
  assert.equal(refreshing.briefing, "old");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(saved.sourceHash, "h2");
  const made = await contextBriefingForAccount("a4", deps(null));
  assert.equal(made.state, "made");
  assert.equal(made.briefing, long);
  assert.equal(saved.providerCostUsd, 0.003);
  assert.equal((await contextBriefingForAccount("a5", { ...deps(cachedAt("h2", 0)), force: true })).state, "made");
  assert.equal((await contextBriefingForAccount("a6", { ...deps(null), loadSource: async () => ({ text: "", hash: "", chars: 0 }) })).state, "no_memory");
  await assert.rejects(contextBriefingForAccount("a7", { ...deps(null), complete: async () => reply("short") }), { message: "context_briefing_empty" });
});

test("routes need a session and a saved belief", async () => {
  const call = async ({ path, method = "POST", session, payload }) => {
    let sent = null;
    const handled = await handleStressZeroRoute({
      json: (_res, status, body) => { sent = { status, body }; }, readJson: async () => payload,
      req: { method }, res: {}, session, url: new URL(`http://x${path}`),
    });
    return { handled, ...sent };
  };
  assert.equal((await call({ path: "/api/other" })).handled, false);
  assert.equal((await call({ path: "/api/stress-zero/guide", session: null })).status, 401);
  const session = { accountId: `acct_test_${Date.now()}` };
  assert.equal((await call({ path: "/api/stress-zero/profile", method: "GET", session })).body.exists, false);
  assert.equal((await call({ path: "/api/stress-zero/guide", session, payload: { kind: "intent", state: {} } })).status, 409);
  assert.equal((await call({ path: "/api/stress-zero/guide", session, payload: { kind: "nope", state: {} } })).status, 400);
  const saved = await call({ path: "/api/stress-zero/profile", session, payload: { faith: " I hold this. " } });
  assert.deepEqual(saved.body, { ok: true, exists: true, faith: "I hold this." });
});

test("ordinary chats get the briefing only for enabled accounts, and never wait for one", async () => {
  const { chatBriefingEnabledFor, memoryContextWithChatBriefing } = await import("./context-briefing.js");
  const { formatChatMemoryContext } = await import("./chat-memory-context.js");
  assert.equal(chatBriefingEnabledFor("a", {}), false);
  assert.equal(chatBriefingEnabledFor("a", { TASKNODE_CHAT_MEMORY_BRIEFING: "b, a" }), true);
  assert.equal(chatBriefingEnabledFor("c", { TASKNODE_CHAT_MEMORY_BRIEFING: "b,a" }), false);
  assert.equal(chatBriefingEnabledFor("c", { TASKNODE_CHAT_MEMORY_BRIEFING: "all" }), true);

  const memory = { deepMemories: [], memories: [{ memoryText: "RAW RECORD", createdAt: "2026-12-01T00:00:00Z" }] };
  const on = { TASKNODE_CHAT_MEMORY_BRIEFING: "all" };
  const off = await memoryContextWithChatBriefing("a", memory, { env: {}, briefingFor: async () => { throw new Error("must not be called"); } });
  assert.equal(off, memory);
  let options = null;
  const briefed = await memoryContextWithChatBriefing("a", memory, { env: on, briefingFor: async (_id, given) => {
    options = given;
    return { state: "current", briefing: "DIGEST TEXT", madeAt: "2026-12-14T00:00:00Z", sourceChars: 10 };
  } });
  assert.equal(options.purpose, "chat");
  assert.equal(options.cachedOnly, true);
  const block = formatChatMemoryContext(briefed);
  assert.ok(block.includes("<account_memory_briefing>") && block.includes("DIGEST TEXT") && !block.includes("RAW RECORD"));
  assert.ok(formatChatMemoryContext(memory).includes("RAW RECORD"));
  const waiting = await memoryContextWithChatBriefing("a", memory, { env: on, briefingFor: async () => ({ state: "making", briefing: "" }) });
  assert.equal(waiting, memory);
  const broken = await memoryContextWithChatBriefing("a", memory, { env: on, briefingFor: async () => { throw new Error("down"); } });
  assert.equal(broken, memory);

  let made = 0;
  const first = await contextBriefingForAccount("b1", {
    purpose: "chat", cachedOnly: true, loadSource: async () => ({ text: "m", hash: "h", chars: 1 }), loadCached: async () => null,
    complete: async () => { made += 1; return reply("C".repeat(400)); }, save: async (row) => ({ ...row, madeAt: new Date().toISOString() }),
  });
  assert.equal(first.state, "making");
  assert.equal(first.briefing, "");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(made, 1);
});

test("review fixes: deleted memory clears the cache, digests are keyed by memory, duplicates dropped", async () => {
  let cleared = 0;
  const empty = await contextBriefingForAccount("r1", {
    loadSource: async () => ({ text: "", hash: "", chars: 0 }), loadCached: async () => ({ briefing: "old", sourceHash: "h", madeAt: new Date().toISOString() }),
    clear: async () => { cleared += 1; },
  });
  assert.equal(empty.state, "no_memory");
  assert.equal(cleared, 1);

  const prompts = [];
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  const deps = (text, hash) => ({
    force: true, loadSource: async () => ({ text, hash, chars: text.length, latestAt: "2026-12-01T00:00:00.000Z" }), loadCached: async () => null,
    complete: async (options) => { prompts.push(options.body.messages[0].content); await gate; return reply(`${hash}-`.repeat(100)); },
    save: async (row) => ({ ...row, madeAt: new Date().toISOString() }),
  });
  const older = contextBriefingForAccount("r2", deps("costs $& and $$ here", "old"));
  const newer = contextBriefingForAccount("r2", deps("new memory", "new"));
  release();
  assert.ok((await newer).briefing.startsWith("new-"));
  assert.ok((await older).briefing.startsWith("old-"));
  assert.ok(prompts[0].includes("costs $& and $$ here"));

  const parsed = parseStressZeroThought(JSON.stringify({ distortions: Array.from({ length: 14 }, () => ({ name: "Labeling", why: "x" })) }));
  assert.equal(parsed.distortions.length, 1);
});
