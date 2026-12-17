import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

process.env.TASKNODE_CHAT_SPIRIT_ENABLED = "true";
process.env.VERCEL_AI_GATEWAY_API_KEY = process.env.VERCEL_AI_GATEWAY_API_KEY || "ambient-test-key";

const { taskNodeInstructions } = await import("../server/chat-memory-context.js");
const { chatEstimate } = await import("../server/chat-estimate.js");
const { ambientChatRequest, chatProviderTimeoutMs, resolveChatJobsContext } = await import("../server/chat-router.js");
const { generateIChingCast } = await import("../server/i-ching-cast.js");
const { chatEstimateStart, chatSend } = await import("../server/product-contracts.js");
const {
  CHAT_PERSONAS,
  CHAT_MODALITIES,
  chatPersonaDefinition,
  chatPersonaIsModality,
  normalizeChatPersona,
} = await import("../shared/chat-personas.js");

const contextDocument = { body: "PERSONA_CONTEXT_SENTINEL" };
const memoryContext = { memories: [{ memoryText: "PERSONA_MEMORY_SENTINEL" }] };
const taskContext = { outstanding: [{ title: "PERSONA_TASK_SENTINEL", status: "Accepted" }] };
const jobsEssence = "JOBS_VECTOR_SENTINEL";
const iChingProfile = {
  input: { birth_date: "1988-03-15", true_solar_time: "14:20:01", timezone: "America/New_York" },
  bazi: { day_master: "己", four_pillars: { year: "戊辰", month: "乙卯", day: "己巳", hour: "辛未" } },
  ziwei: { chart: { palaces: [{ name: "命宫" }] } },
  warnings: [],
};

const timeoutEnvNames = [
  "CHAT_PROVIDER_VERCEL_THINKING_TIMEOUT_MS",
  "CHAT_PROVIDER_THINKING_TIMEOUT_MS",
  "CHAT_PROVIDER_TIMEOUT_MS",
];
const previousTimeoutEnv = Object.fromEntries(timeoutEnvNames.map((name) => [name, process.env[name]]));
for (const name of timeoutEnvNames) delete process.env[name];
assert.equal(chatProviderTimeoutMs({ mode: "Thinking", provider: "vercel" }), 300_000);
process.env.CHAT_PROVIDER_VERCEL_THINKING_TIMEOUT_MS = "90000";
assert.equal(chatProviderTimeoutMs({ mode: "Thinking", provider: "vercel" }), 90_000);
for (const name of timeoutEnvNames) {
  if (previousTimeoutEnv[name] === undefined) delete process.env[name];
  else process.env[name] = previousTimeoutEnv[name];
}

const jobsInstructions = taskNodeInstructions({
  persona: "jobs",
  contextDocument,
  memoryContext,
  taskContext,
  jobsEssence,
});
assert.match(jobsInstructions, /JOBS_VECTOR_SENTINEL/);
assert.match(jobsInstructions, /## Experience Promise/);

const odvInstructions = taskNodeInstructions({
  persona: "odv",
  contextDocument,
  memoryContext,
  taskContext,
  jobsEssence,
});
assert.match(odvInstructions, /You are ODV/);
assert.match(odvInstructions, /PERSONA_CONTEXT_SENTINEL/);
assert.match(odvInstructions, /PERSONA_MEMORY_SENTINEL/);
assert.match(odvInstructions, /PERSONA_TASK_SENTINEL/);
assert.doesNotMatch(odvInstructions, /JOBS_VECTOR_SENTINEL/);
assert.doesNotMatch(odvInstructions, /## Experience Promise/);
// One identity per request: a selected personality is not also "Task Node".
assert.ok(jobsInstructions.includes("You are Task Node"));
assert.ok(!odvInstructions.includes("You are Task Node"));
assert.ok(odvInstructions.includes("Stay ODV for the whole conversation"));
assert.ok(odvInstructions.includes("explicitly says they intend or are thinking about harming themselves"));

// Personality chats carry the user's own tasks one line each: no ids, steps,
// evidence, event log, eligibility block or collaborator tasks.
const detailedTasks = {
  outstanding: [{ title: "OWN_OUTSTANDING", description: "OWN_DESCRIPTION", status: "Accepted", fullId: "TASK_ID_SENTINEL", steps: ["STEP_SENTINEL"] }],
  verification: [{ title: "OWN_VERIFYING", status: "Submitted", verification: { body: "EVIDENCE_SENTINEL" } }],
  rewarded: [{ title: "OWN_REWARDED", status: "Rewarded" }],
  refused: [{ title: "OWN_REFUSED", status: "Refused" }],
  activity: { members: [{ self: false, tasks: [{ title: "COLLABORATOR_TASK", status: "accepted" }], events: [] }] },
};
const compactOdv = taskNodeInstructions({ persona: "odv", taskContext: detailedTasks });
for (const kept of ["OWN_OUTSTANDING: OWN_DESCRIPTION", "OWN_VERIFYING", "OWN_REWARDED", "Outstanding (1)", "Awaiting verification (1)", "Rewarded (1)"]) {
  assert.ok(compactOdv.includes(kept), kept);
}
for (const dropped of ["TASK_ID_SENTINEL", "STEP_SENTINEL", "EVIDENCE_SENTINEL", "OWN_REFUSED", "COLLABORATOR_TASK", "task_activity_context", "network_task_eligibility"]) {
  assert.ok(!compactOdv.includes(dropped), dropped);
}
const detailedJobs = taskNodeInstructions({ persona: "jobs", taskContext: detailedTasks, jobsEssence });
for (const kept of ["TASK_ID_SENTINEL", "EVIDENCE_SENTINEL", "COLLABORATOR_TASK"]) assert.ok(detailedJobs.includes(kept), kept);

const coachInstructions = taskNodeInstructions({
  persona: "trading-coach",
  contextDocument,
  memoryContext,
  taskContext,
  jobsEssence,
});
assert.match(coachInstructions, /WORLD CLASS SPECULATOR/);
assert.match(coachInstructions, /PERSONA_CONTEXT_SENTINEL/);
assert.match(coachInstructions, /PERSONA_MEMORY_SENTINEL/);
assert.match(coachInstructions, /PERSONA_TASK_SENTINEL/);
assert.doesNotMatch(coachInstructions, /JOBS_VECTOR_SENTINEL/);
assert.doesNotMatch(coachInstructions, /## Experience Promise/);

const kravisInstructions = taskNodeInstructions({
  persona: "kravis",
  contextDocument,
  memoryContext,
  taskContext,
  jobsEssence,
});
assert.match(kravisInstructions, /## 0 · PRIME DIRECTIVE/);
assert.match(kravisInstructions, /## 3 · THE SEQUENCE/);
assert.match(kravisInstructions, /PERSONA_CONTEXT_SENTINEL/);
assert.match(kravisInstructions, /PERSONA_MEMORY_SENTINEL/);
assert.match(kravisInstructions, /PERSONA_TASK_SENTINEL/);
assert.doesNotMatch(kravisInstructions, /JOBS_VECTOR_SENTINEL/);
assert.doesNotMatch(kravisInstructions, /## Experience Promise/);
assert.doesNotMatch(kravisInstructions, /How to use:/);
assert.doesNotMatch(kravisInstructions, /APPENDIX — Design Notes/);

const basedgptInstructions = taskNodeInstructions({
  persona: "basedgpt",
  contextDocument,
  memoryContext,
  taskContext,
  jobsEssence,
});
assert.ok(basedgptInstructions.includes("You have the following attributes:"));
assert.ok(basedgptInstructions.includes("Selected Task Node personality: BasedGPT."));
assert.ok(basedgptInstructions.includes("PERSONA_CONTEXT_SENTINEL"));
assert.ok(basedgptInstructions.includes("PERSONA_MEMORY_SENTINEL"));
assert.ok(basedgptInstructions.includes("PERSONA_TASK_SENTINEL"));
assert.ok(!basedgptInstructions.includes("JOBS_VECTOR_SENTINEL"));
assert.ok(!basedgptInstructions.includes("## Experience Promise"));
assert.ok(!basedgptInstructions.includes("Canonical prompt for the BasedGPT chat personality"));
assert.ok(!basedgptInstructions.includes("SYSTEM PROMPT ENDS"));

let retrievalCalls = 0;
const retrieve = async () => {
  retrievalCalls += 1;
  return { ok: true, text: jobsEssence, chunks: [{ title: "Jobs" }] };
};
for (const persona of ["odv", "trading-coach", "kravis", "basedgpt"]) {
  const result = await resolveChatJobsContext({ persona, retrieve, jobsEssence });
  assert.equal(result.skipped, true);
  assert.equal(result.text, "");
}

assert.deepEqual(
  CHAT_MODALITIES.map((modality) => modality.id),
  [
    "brainstorming",
    "motivation",
    "five-mirrors",
    "i-ching",
    "odv-lindy",
    "sprint-planner",
    "validator",
    "post-fiat-qa",
    "stress-zero",
  ]
);
for (const modality of CHAT_MODALITIES) {
  const instructions = taskNodeInstructions({
    message: "MODALITY_QUESTION_SENTINEL",
    persona: modality.id,
    contextDocument,
    memoryContext,
    taskContext,
    jobsEssence,
    iChingProfile: modality.id === "i-ching" ? iChingProfile : null,
  });
  assert.equal(chatPersonaIsModality(modality.id), true);
  assert.match(instructions, /PERSONA_CONTEXT_SENTINEL/);
  assert.match(instructions, /PERSONA_TASK_SENTINEL/);
  assert.doesNotMatch(instructions, /JOBS_VECTOR_SENTINEL/);
  assert.doesNotMatch(instructions, /___[A-Z0-9_]+___/, `${modality.id} left a legacy runtime placeholder unresolved`);
  const estimate = chatEstimate({
    message: "Estimate this modality turn",
    mode: "Instant",
    persona: modality.id,
  });
  assert.equal(estimate.mode, "Instant", `${modality.id} must preserve the selected model`);
}

const modalityRequest = ambientChatRequest({
  mode: "Thinking",
  model: "deepseek/deepseek-v4.1-flash-1017",
  message: "Current modality question",
  conversationId: "conversation-modality-smoke",
  historyMessages: [
    { role: "user", body: "PRIOR_USER_TURN_SENTINEL" },
    { role: "assistant", body: "PRIOR_ASSISTANT_TURN_SENTINEL" },
  ],
  contextDocument,
  memoryContext,
  taskContext,
  persona: "five-mirrors",
});
assert.equal(modalityRequest.model, "deepseek/deepseek-v4.1-flash-1017");
assert.ok(modalityRequest.messages.some((message) => message.content === "PRIOR_USER_TURN_SENTINEL"));
assert.ok(modalityRequest.messages.some((message) => message.content === "PRIOR_ASSISTANT_TURN_SENTINEL"));

const deterministicCast = generateIChingCast({
  question: "Should I proceed?",
  coin: () => 2,
});
assert.deepEqual(deterministicCast.lineValues, [6, 6, 6, 6, 6, 6]);
assert.deepEqual(deterministicCast.changingLines, [1, 2, 3, 4, 5, 6]);
assert.equal(deterministicCast.primary.number, 2);
assert.equal(deterministicCast.relating.number, 1);
assert.throws(() => generateIChingCast({ question: " " }), /i_ching_question_required/);
assert.equal(retrievalCalls, 0, "non-Jobs personas must not invoke Jobs retrieval");
const jobsResult = await resolveChatJobsContext({ persona: "jobs", retrieve });
assert.equal(retrievalCalls, 1, "Jobs should invoke Jobs retrieval");
assert.equal(jobsResult.text, jobsEssence);

for (const persona of ["odv", "trading-coach", "kravis", "basedgpt"]) {
  const estimate = chatEstimate(
    { message: "Give me a useful next step", mode: "Instant", persona },
    { contextDocument, memoryContext, taskContext }
  );
  assert.equal(estimate.persona, persona);
  assert.equal(estimate.jobsRetrievalInputTokens, 0);
}
assert.ok(chatEstimate({ message: "Help with product", mode: "Instant", persona: "jobs" }).jobsRetrievalInputTokens > 0);

assert.equal(normalizeChatPersona("coach"), "trading-coach");
assert.equal(normalizeChatPersona("steve-jobs"), "jobs");
assert.equal(normalizeChatPersona("henry-kravis"), "kravis");
assert.equal(normalizeChatPersona("BasedGPT"), "basedgpt");
assert.equal(normalizeChatPersona("based-gpt"), "basedgpt");
assert.equal(normalizeChatPersona("brainstorm"), "brainstorming");
assert.equal(normalizeChatPersona("five_mirrors"), "five-mirrors");
assert.equal(normalizeChatPersona("i_ching"), "i-ching");
assert.equal(normalizeChatPersona("post-fiat-clarity"), "post-fiat-qa");
assert.equal(normalizeChatPersona("app-clarity"), "");
assert.equal(normalizeChatPersona("app-help"), "");
assert.equal(chatPersonaDefinition("kravis").name, "Kravis");
assert.ok(CHAT_PERSONAS.some((persona) => persona.id === "kravis"));
assert.equal(chatPersonaDefinition("basedgpt").name, "BasedGPT");
assert.ok(CHAT_PERSONAS.some((persona) => persona.id === "basedgpt"));
const validatorDefinition = chatPersonaDefinition("validator");
assert.equal(validatorDefinition.tagline, "Operate and troubleshoot Post Fiat validators.");
assert.equal(validatorDefinition.inputPlaceholder, "What validator do you need to run or troubleshoot?");
const validatorInstructions = taskNodeInstructions({
  message: "Help me bring a validator online",
  persona: "validator",
  contextDocument,
  memoryContext,
  taskContext,
});
assert.match(validatorInstructions, /validator infrastructure/);
assert.match(validatorInstructions, /postfiatd operations/);
assert.match(validatorInstructions, /You are a technical operator/);
assert.doesNotMatch(validatorInstructions, /Stress-test an idea, claim, or plan/);
const invalid = await chatEstimateStart({ message: "Hello", mode: "Instant", persona: "not-real" });
assert.equal(invalid.status, 400);
assert.equal(invalid.body.error, "unknown_chat_persona");
const anonymousPersona = await chatSend(
  { message: "Hello", mode: "Help", persona: "odv", dryRun: true },
  "POST"
);
assert.equal(anonymousPersona.status, 401);
assert.equal(anonymousPersona.body.error, "chat_login_required");
const iChingWithoutQuestion = await chatSend(
  {
    message: "",
    mode: "Instant",
    persona: "i-ching",
    attachments: [{ name: "question.txt", mimeType: "text/plain", kind: "text", textContent: "attachment only" }],
    dryRun: true,
  },
  "POST"
);
assert.equal(iChingWithoutQuestion.status, 400);
assert.equal(iChingWithoutQuestion.body.error, "i_ching_question_required");
const iChingWithoutProfile = await chatSend(
  {
    accountId: "i-ching-profile-gate-smoke",
    message: "What should I prioritize next?",
    mode: "Instant",
    persona: "i-ching",
    dryRun: true,
  },
  "POST"
);
assert.equal(iChingWithoutProfile.status, 409);
assert.equal(iChingWithoutProfile.body.error, "i_ching_profile_required");
assert.equal(iChingWithoutProfile.body.setupPath, "/api/i-ching/profile");

const frontendSource = (await Promise.all(["../src/features/chat/ChatSurface.jsx", "../src/features/chat/AppChatDialogs.jsx", "../src/app/app-shell-shared.jsx"].map((file) => readFile(new URL(file, import.meta.url), "utf8")))).join("\n");
const chatDocsSource = await readFile(new URL("../docs/wiki/surfaces/chat.md", import.meta.url), "utf8");
assert.match(frontendSource, /label="Personality"/);
assert.match(frontendSource, /persona: isContextEdit \? DEFAULT_CHAT_PERSONA : selectedPersona/);
assert.match(frontendSource, /CHAT_PERSONAS\.map/);
assert.match(frontendSource, /CHAT_SURFACE_MODES\.concat\(CHAT_MODALITIES\)\.map/);
assert.ok(frontendSource.includes('mode: isContextEdit ? "Thinking" : signedOut ? "Help" : selectedMode'));
assert.match(frontendSource, /Ask a specific question before casting the I Ching/);
assert.match(frontendSource, /IChingSetupDialog/);
assert.match(frontendSource, /kravis: Landmark/);
assert.ok(frontendSource.includes("basedgpt: HoodIcon"));
assert.match(chatDocsSource, /Validator \| Operate and troubleshoot Post Fiat validators/);
assert.doesNotMatch(chatDocsSource, /Validator \| Stress-test an idea, claim, or plan/);

console.log("chat persona routing smoke ok");
