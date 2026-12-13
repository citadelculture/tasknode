import assert from "node:assert/strict";

process.env.VERCEL_AI_GATEWAY_API_KEY = process.env.VERCEL_AI_GATEWAY_API_KEY || "ambient-test-key";
delete process.env.AMBIENT_MODEL_FAST_TEXT;
delete process.env.AMBIENT_MODEL_REASONING;

const {
  chatModePrices,
  chatExecutionStatus,
  isKnownChatMode,
  modelForMode,
  normalizedChatMode,
} = await import("../server/chat-router.js");
const { chatEstimate } = await import("../server/chat-estimate.js");
const { chatModes } = await import("../server/product-contracts.js");

assert.deepEqual(Object.keys(chatModePrices), ["Instant", "Thinking", "GPT-6 Astra", "GPT-6.3 Astra", "Kimi K3.1 Pro", "Claude Opus 5.5", "Gemini 4 Hydrogen", "Help"]);
assert.deepEqual(chatModes().map((mode) => mode.label), ["Instant", "Thinking", "GPT-6 Astra", "GPT-6.3 Astra", "Kimi K3.1 Pro", "Claude Opus 5.5", "Gemini 4 Hydrogen", "Help"]);

assert.equal(modelForMode("Instant"), "deepseek/deepseek-v4.1-flash-1017");
assert.equal(modelForMode("Thinking"), "deepseek/deepseek-v4.1-flash-1017");
assert.equal(modelForMode("Help"), "deepseek/deepseek-v4.1-flash-1017");
assert.equal(chatExecutionStatus("Instant").provider, "vercel");
assert.equal(chatExecutionStatus("Thinking").provider, "vercel");

for (const legacy of ["Private Instant", "Frontier Instant"]) {
  assert.equal(isKnownChatMode(legacy), true);
  assert.equal(normalizedChatMode(legacy), "Instant");
}
for (const legacy of ["Kimi K3"]) {
  assert.equal(isKnownChatMode(legacy), true);
  assert.equal(normalizedChatMode(legacy), "Kimi K3.1 Pro");
}
for (const legacy of ["Private Thinking", "Discount Thinking", "Frontier Thinking"]) {
  assert.equal(isKnownChatMode(legacy), true);
  assert.equal(normalizedChatMode(legacy), "Thinking");
}

const contextEditEstimate = chatEstimate(
  { message: "Refine this context", mode: "context_edit", contextMode: "context_edit" },
  { contextDocument: null, memoryContext: null, taskContext: null, historyMessages: [], activeProposal: null }
);
assert.equal(contextEditEstimate.mode, "Thinking");
assert.equal(contextEditEstimate.model, "deepseek/deepseek-v4.1-flash-1017");
assert.equal(contextEditEstimate.estimatedWebSearchCalls, 0);

console.log("chat mode deprecation smoke ok");
