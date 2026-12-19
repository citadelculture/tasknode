import assert from "node:assert/strict";
import test from "node:test";
import { distortionMeanings } from "../shared/stress-zero-distortions.js";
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

test("the first response uses both pain ratings without counting the goal as progress", () => {
  const prompt = stressZeroUserPrompt("thought", { thought: "I missed a date.", from: 8, to: 3 });
  assert.match(prompt, /Pain the user feels now: 8\/10/);
  assert.match(prompt, /Pain the user considers appropriate: 3\/10/);
  assert.match(prompt, /not a change they have already felt/);
  assert.doesNotMatch(stressZeroUserPrompt("thought", { from: 8, to: null }), /null\/10/);
});

test("the user’s own reason for the target informs the opening and subsequent replies", () => {
  const state = { thought: "I missed a date.", from: 8, to: 3, why: "I want to repair trust.\nI still need to sleep." };
  for (const kind of ["thought", "talk"]) {
    const prompt = stressZeroUserPrompt(kind, state);
    assert.ok(prompt.includes("own reason for choosing 3/10"));
    assert.ok(prompt.includes("<target_reason>\n" + state.why + "\n</target_reason>"));
    assert.ok(!stressZeroUserPrompt(kind, { ...state, why: undefined }).includes("<target_reason>"));
  }
});

test("coaching adapts to complex questions and preserves long responses", async () => {
  const long = "The deadline matters because others depend on your estimate. ".repeat(50).trim();
  assert.equal(parseStressZeroThought(JSON.stringify({ opening: long })).opening, long);
  const result = await stressZeroGuide({ kind: "talk", state: { from: 8, to: 3 }, complete: async ({ body }) => {
    const prompt = body.messages.map(message => message.content).join("\n");
    assert.doesNotMatch(prompt, /under [0-9]+ words/i);
    assert.match(prompt, /several focused paragraphs/);
    return reply(long);
  } });
  assert.equal(result.text, long);
});

test("the talk prompt states the target is not yet felt", () => {
  const prompt = stressZeroUserPrompt("talk", { thought: "I am late.", from: 8, to: 2, why: "Because.", dists: [{ name: "Labeling", why: "It labels." }] });
  assert.ok(prompt.includes("coach the user down from 8/10 to 2/10"));
  assert.ok(prompt.includes("This is the TARGET"));
  assert.ok(prompt.includes("- Labeling: It labels."));
  assert.throws(() => stressZeroUserPrompt("other", {}), { message: "stress_zero_kind_unknown" });
});

test("feedback distinguishes a drop, a plateau, a rebound and reaching zero", () => {
  function feedback(ratings, to = 2) {
    const chat = [{ role: "assistant", text: "How does that feel?" },
      { role: "user", text: "More context", pain: ratings.at(-1) }];
    return stressZeroTalkTurns({ from: 8, ratings, to, chat }).at(-1).content;
  }
  assert.match(feedback([8, 5]), /8 → 5.*Pain eased/);
  assert.match(feedback([8, 5, 5]), /Pain stayed the same. Change approach/);
  assert.match(feedback([8, 5, 5, 7]), /5 → 7.*Pain rose.*2 consecutive ratings/);
  assert.match(feedback([8, 0], 0), /0\/10.*Goal reached/);
  assert.match(feedback([8, 3, 1]), /Goal reached/);
});

test("a reply without a rating cannot reuse feedback from an earlier turn", () => {
  const state = { from: 8, to: 3, ratings: [8, 6], chat: [
    { role: "assistant", text: "one" }, { role: "user", text: "better", pain: 6 },
    { role: "assistant", text: "two" }, { role: "user", text: "just a question" },
  ] };
  const messages = stressZeroTalkTurns(state);
  assert.match(messages[1].content, /6\/10/);
  assert.equal(messages.at(-1).content, "just a question");
  assert.match(stressZeroUserPrompt("talk", state), /No new slider rating/);
});

test("thought analysis uses the displayed meanings and asks for evidence in the current thought", () => {
  const prompt = stressZeroUserPrompt("thought", { thought: "Everyone must think I failed." });
  assert.match(prompt, /quote a short exact phrase from the current thought/);
  assert.match(prompt, /only evidence explicitly stated inside <thought>/);
  for (const [name, meaning] of Object.entries(distortionMeanings)) {
    assert.ok(meaning.trim() && prompt.includes(name + ": " + meaning));
    const distortions = [{ name, why: "An explanation in context." }];
    assert.deepEqual(parseStressZeroThought(JSON.stringify({ distortions })).distortions, distortions);
  }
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

test("routes require authentication and legacy intention setup requires a saved focus", async () => {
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

test("model picker: free default, at-cost models charged, no credit refused", async () => {
  const { stressZeroModelRequest } = await import("./stress-zero-routes.js");
  process.env.VERCEL_AI_GATEWAY_API_KEY ||= "test-key";
  const instant = stressZeroModelRequest("");
  assert.equal(instant.billed, false);
  assert.equal(instant.body.model, CONTEXT_BRIEFING_MODEL);
  assert.equal(instant.body.providerOptions.gateway.zeroDataRetention, true);
  assert.equal(stressZeroModelRequest("Thinking").body.reasoning.effort, "xhigh");
  assert.throws(() => stressZeroModelRequest("Help"), { code: "stress_zero_mode_unknown" });
  assert.throws(() => stressZeroModelRequest("Nope"), { code: "stress_zero_mode_unknown" });
  const opus = stressZeroModelRequest("Claude Opus 5.5");
  assert.equal(opus.billed, true);
  assert.equal(opus.body.model, "anthropic/claude-opus-5.5");
  assert.equal(opus.body.temperature, undefined);

  const paid = { model: "anthropic/claude-opus-5.5", provider: "vercel", body: { id: "r1", choices: [{ message: { content: "Set." } }], usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.0123 } } };
  let charged = null;
  let free = 0;
  const base = { kind: "intent", state: { intent: "Go." }, faith: "F", accountId: "a1" };
  await stressZeroGuide({ ...base, mode: "Claude Opus 5.5", complete: async () => paid, credit: async () => ({ availableCreditUsd: 1 }), bill: async (row) => { charged = row; } });
  assert.equal(charged.usage.costUsd, 0.0123);
  assert.equal(charged.mode, "Claude Opus 5.5");
  assert.equal(charged.source, "stress_zero_model_run");
  await assert.rejects(
    stressZeroGuide({ ...base, mode: "Claude Opus 5.5", complete: async () => { throw new Error("must not be called"); }, credit: async () => ({ availableCreditUsd: 0 }) }),
    { code: "stress_zero_credit_required", status: 402 }
  );
  await stressZeroGuide({ ...base, mode: "Instant", complete: async () => reply("Set."), credit: async () => { throw new Error("no credit check"); }, bill: async () => { free += 1; } });
  assert.equal(free, 0);
  assert.equal(charged.uniqueKey, "stress_zero:r1");
  let attempts = 0;
  await stressZeroGuide({ ...base, mode: "Claude Opus 5.5", complete: async () => paid, credit: async () => ({ availableCreditUsd: 1 }), bill: async () => { attempts += 1; if (attempts === 1) throw new Error("db"); } });
  assert.equal(attempts, 2);
  let release = null;
  const slow = stressZeroGuide({ ...base, mode: "Claude Opus 5.5", complete: () => new Promise((resolve) => { release = () => resolve(paid); }), credit: async () => ({ availableCreditUsd: 1 }), bill: async () => {} });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(stressZeroGuide({ ...base, mode: "Claude Opus 5.5", complete: async () => paid, credit: async () => ({ availableCreditUsd: 1 }), bill: async () => {} }), { code: "stress_zero_busy" });
  release();
  await slow;
  await assert.rejects(
    stressZeroGuide({ ...base, mode: "Claude Opus 5.5", complete: async () => paid, credit: async () => ({ availableCreditUsd: 0.000001 }), bill: async () => {} }),
    { code: "stress_zero_credit_required" }
  );
});

test("stress-zero runs as a first-class chat modality with persistent memory and clearable focus", async () => {
  const { normalizeChatPersona, chatPersonaIsModality } = await import("../shared/chat-personas.js");
  const { formatSelectedChatPersona } = await import("./chat-persona-prompts.js");
  const { getStressZeroProfile, saveStressZeroProfile } = await import("./repositories/stress-zero.js");

  assert.equal(normalizeChatPersona("stress-zero"), "stress-zero");
  assert.equal(chatPersonaIsModality("stress-zero"), true);

  const withoutFocus = formatSelectedChatPersona({
    persona: "stress-zero",
    message: "This release stressed me out (8/10 -> target 2/10).",
    memoryBlock: "Prefers blunt concise coaching.",
    contextDocumentBlock: "Building Post Fiat L1.",
  });
  assert.ok(withoutFocus.includes("No saved focus set."));
  assert.ok(withoutFocus.includes("Prefers blunt concise coaching."));
  assert.ok(withoutFocus.includes("Building Post Fiat L1."));
  assert.ok(withoutFocus.includes("NEVER assume an optional saved focus"));
  assert.ok(withoutFocus.includes("NEVER invent timers"));
  assert.ok(withoutFocus.includes("NEVER feel obligated to recite"));
  assert.ok(withoutFocus.includes("<tactical_pivots>"));
  assert.ok(withoutFocus.includes("Vary your message length"));

  const withFocus = formatSelectedChatPersona({
    persona: "stress-zero",
    message: "Work this thought.",
    stressZeroProfile: { faith: "Stay calm and ship clean systems." },
    stressZeroState: {
      thought: "Shipping deadline pressure",
      coachContext: "Possible positive intention: Protect trust.",
      currentStress: 8,
      targetStress: 2,
      overallStress: 7,
      scoreHistory: [8, 8],
      workedThoughts: [{ text: "Earlier worry", from: 6, to: 1, now: 1 }],
    },
  });
  assert.ok(withFocus.includes("Stay calm and ship clean systems."));
  assert.ok(withFocus.includes("Possible positive intention: Protect trust."));
  assert.ok(withFocus.includes("Current stress on this thought (from UI tracker): 8/10"));
  assert.ok(withFocus.includes("Target stress user set for this thought (from UI tracker): 2/10"));
  assert.ok(withFocus.includes("STALLED: stress did not drop across the last 1 turn(s)"));
  assert.ok(withFocus.includes("Earlier worry (6/10 -> 1/10, target 1/10)"));

  await saveStressZeroProfile({ accountId: "acct_sz_clear_1", faith: "Old stale focus." });
  assert.equal((await getStressZeroProfile({ accountId: "acct_sz_clear_1" }))?.faith, "Old stale focus.");
  await saveStressZeroProfile({ accountId: "acct_sz_clear_1", faith: "   " });
  assert.equal(await getStressZeroProfile({ accountId: "acct_sz_clear_1" }), null);
});

test("private sessions survive a reload, isolate accounts, and count a multi-thought finish once", async () => {
  const { randomUUID } = await import("node:crypto");
  const id = randomUUID();
  const owner = "sz_test_" + randomUUID(), other = owner + "_other";
  async function call(accountId, body) {
    let answer;
    await handleStressZeroRoute({
      url: new URL("https://example.org/api/stress-zero/sessions"),
      req: { method: body ? "POST" : "GET" }, session: { accountId }, res: {},
      readJson: async () => body, json: (_, status, data) => { answer = { status, ...data }; },
    });
    return answer;
  }
  const opening = "Which part of your schedule is in your control? ".repeat(55).trim();
  const thought = { text: "One change", target: null, scores: [8], notes: [],
    analysis: { positive_intention: "Protect time.", helps: "partly", helps_why: "A useful signal.",
      distortions: [], opening },
    dialogue: [{ role: "assistant", text: opening }, { role: "user", text: "Time to plan." }] };
  const first = { id, revision: 0, action: "save", practice: { step: "reflect", intention: "Build", gratitude: "Time", thoughts: [thought] } };
  assert.equal((await call("", first)).status, 401);
  assert.equal((await call(owner, { ...first, accountId: other })).status, 400);
  assert.equal((await call(owner, { ...first, id: "x".repeat(36) })).status, 400);
  for (const scores of [[11], [null], [], [0.5]]) {
    const practice = { ...first.practice, thoughts: [{ ...thought, scores }] };
    assert.equal((await call(owner, { ...first, practice })).status, 400);
  }
  assert.equal((await call(owner, first)).session.revision, 1);
  assert.equal((await call(owner)).completed, 0);
  assert.deepEqual((await call(owner)).sessions[0].practice.thoughts[0], thought);
  assert.equal((await call(other)).total, 0);
  assert.equal((await call(other, { ...first, revision: 1 })).status, 409);
  assert.equal((await call(owner, first)).status, 409);
  const finish = { ...first, revision: 1, practice: { ...first.practice, step: "done", thoughts: [
    { ...thought, target: 2, scores: [8, 8, 2], notes: ["same", "different"] },
    { ...thought, target: 0, text: "Second", scores: [5, 0], notes: [""] },
  ] } };
  assert.equal((await call(owner, { ...finish, practice: { ...first.practice, step: "done" } })).status, 400);
  const noTarget = { ...finish, practice: { ...finish.practice, thoughts: [{ ...thought, scores: [8, 2], notes: [""] }] } };
  assert.equal((await call(owner, noTarget)).status, 400);
  finish.practice.thoughts[0].targetReason = "I want to notice the issue and keep working.";
  finish.practice.thoughts[0].dialogue = [{ role: "user", text: "Still here", pain: 8 }];
  assert.equal((await call(owner, finish)).status, 200);
  assert.equal((await call(owner)).sessions[0].practice.thoughts[0].dialogue[0].pain, 8);
  assert.equal((await call(owner)).sessions[0].practice.thoughts[0].targetReason, finish.practice.thoughts[0].targetReason);
  assert.equal((await call(owner, finish)).status, 409);
  const history = await call(owner);
  assert.equal(history.completed, 1);
  assert.equal(history.recent, 1);
  assert.equal(history.rated, 2);
  assert.equal(history.reached, 2);
  assert.deepEqual(history.sessions[0].practice, finish.practice);
  const remove = { id, revision: 2, action: "delete" };
  assert.equal((await call(other, remove)).status, 409);
  assert.equal((await call(owner, remove)).status, 200);
  assert.equal((await call(owner)).total, 0);
});

test("journal migration preserves sessions on rerun and cascades account deletion", {
  skip: process.env.STRESS_ZERO_TEST_DATABASE !== "true",
}, async () => {
  const { readFile } = await import("node:fs/promises");
  const { randomUUID } = await import("node:crypto");
  const { transactionCommand, closePool } = await import("./db/pool.js");
  const { practiceHistory, savePractice } = await import("./repositories/stress-zero-journal.js");
  const sql = await readFile(new URL("./db/migrations/185_stress_zero_sessions.sql", import.meta.url), "utf8");
  const schema = "stress_test_" + randomUUID().replaceAll("-", "");
  const rollback = new Error("rollback synthetic journal");
  try {
    await assert.rejects(transactionCommand(async client => {
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query("CREATE TABLE app_accounts(account_id text PRIMARY KEY)");
      await client.query("INSERT INTO app_accounts VALUES ('a'),('b')");
      await client.query(sql);
      const fresh = { id: randomUUID(), action: "save", revision: 0,
        practice: { step: "reflect", intention: "", gratitude: "", thoughts: [
          { text: "Test", target: 2, scores: [7], notes: [] },
        ] } };
      const started = await savePractice("a", fresh);
      await client.query(sql);
      assert.equal((await practiceHistory("a")).sessions[0].id, started.id);
      const done = { ...fresh, revision: started.revision, practice: { ...fresh.practice, step: "done",
        thoughts: [{ ...fresh.practice.thoughts[0], scores: [7, 4], notes: ["Still above target"] }] } };
      await assert.rejects(savePractice("b", done), { status: 409 });
      const saved = await savePractice("a", done);
      await assert.rejects(savePractice("a", done), { status: 409 });
      assert.equal(saved.revision, 2);
      const history = await practiceHistory("a");
      assert.deepEqual([history.completed, history.recent, history.rated, history.reached], [1, 1, 1, 0]);
      await client.query("DELETE FROM app_accounts WHERE account_id='a'");
      assert.equal((await practiceHistory("a")).total, 0);
      throw rollback;
    }), e => e === rollback);
  } finally {
    await closePool();
  }
});

test("thought analysis separates a higher-order aim from the positive intention and opens a dialogue", async () => {
  const reading = {
    positive_intention: "You may want your team to be able to trust your estimates.",
    helps: "partly", helps_why: "Accountability helps. The global judgment gets in the way.",
    distortions: [{ name: "Labeling", why: "‘Useless’ labels your entire self." }],
    opening: "What would make it easier to flag a slipping estimate?",
  };
  const state = { intent: "Be a dependable leader.", grat: "My team helped.", thought: "I missed a date so I am useless.", from: 8 };
  const out = await stressZeroGuide({ kind: "thought", state, complete: async ({ body }) => {
    assert.equal(body.response_format.type, "json_object");
    assert.ok(body.messages[1].content.includes(state.intent));
    assert.ok(body.messages[1].content.includes(state.grat));
    return reply(JSON.stringify(reading));
  } });
  assert.deepEqual(out, reading);
  await assert.rejects(stressZeroGuide({ kind: "thought", state, complete: async () => reply("{}") }), { code: "stress_zero_incomplete" });
  const chat = [{ role: "assistant", text: out.opening }, { role: "user", text: "I'm worried about the overtime." }];
  await stressZeroGuide({ kind: "talk", state: { ...state, positive: out.positive_intention,
    dists: out.distortions, chat, ratings: [8, 6], to: 2 }, complete: async ({ body }) => {
    const prompt = body.messages[1].content;
    assert.ok(prompt.includes("8 → 6"));
    assert.ok(prompt.includes("coach the user down from 6/10 to 2/10"));
    assert.ok(prompt.includes(reading.positive_intention));
    assert.equal(body.messages.at(-1).content, chat[1].text);
    return reply("Which part of that was avoidable?");
  } });
  const unset = stressZeroUserPrompt("talk", { ...state, to: null });
  assert.ok(unset.includes("not chosen a target"));
  assert.ok(!unset.includes("null/10"));
});
