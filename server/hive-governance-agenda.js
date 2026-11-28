// Pillar 1 — System-Generated Deterministic Governance Agenda & Challenge Engine
// Strictly NO regular expressions on this inference path (checked by inference-no-regex-check).
// The founder submits raw factual evidence only; this module deterministically derives
// adversarial open questions, candidate decisions, and evidence gaps from the frozen packet
// and live protocol snapshot with pinned prompt_sha256 + input_sha256 provenance.

import { createHash } from "node:crypto";
import { inferenceChatCompletion, inferenceConfigured, INFERENCE_MODELS } from "./inference.js";
import { parseInferenceJson } from "./inference-text.js";
import { loadPrompt, promptDigest } from "./prompt-registry.js";

export function isGovernanceAgendaConfigured(env = process.env) {
  return inferenceConfigured(env);
}

const AGENDA_PROMPT = loadPrompt("hive/governance_agenda_v1.md");
const AGENDA_PROMPT_SHA256 = promptDigest(AGENDA_PROMPT);
const DETERMINISTIC_SEED = 42;
const DETERMINISTIC_TEMPERATURE = 0;

const AGENDA_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["open_questions", "proposed_decisions", "evidence_gaps"],
  properties: {
    open_questions: {
      type: "array",
      minItems: 3,
      maxItems: 8,
      items: { type: "string", minLength: 16, maxLength: 500 },
    },
    proposed_decisions: {
      type: "array",
      minItems: 2,
      maxItems: 6,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["decision_id", "title", "summary", "evidence_refs", "run_deterministic_ruling"],
        properties: {
          decision_id: { type: "string", minLength: 2, maxLength: 60 },
          title: { type: "string", minLength: 8, maxLength: 240 },
          summary: { type: "string", minLength: 16, maxLength: 1600 },
          evidence_refs: {
            type: "array",
            minItems: 1,
            maxItems: 8,
            items: { type: "string", minLength: 2, maxLength: 160 },
          },
          run_deterministic_ruling: { type: "boolean" },
        },
      },
    },
    evidence_gaps: {
      type: "array",
      minItems: 1,
      maxItems: 6,
      items: { type: "string", minLength: 12, maxLength: 400 },
    },
  },
};

function stableJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
}

function sha256Text(text) {
  return createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function cleanText(value, maxLen) {
  return String(value ?? "").trim().slice(0, maxLen);
}

export function validateGeneratedAgenda(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("governance_agenda_invalid_root");
  }
  const questions = Array.isArray(parsed.open_questions)
    ? parsed.open_questions.map((item) => cleanText(item, 500)).filter((item) => item.length >= 12).slice(0, 8)
    : [];
  if (questions.length < 3) {
    throw new Error("governance_agenda_too_few_questions");
  }
  const rawDecisions = Array.isArray(parsed.proposed_decisions) ? parsed.proposed_decisions : [];
  const decisions = rawDecisions
    .map((item, idx) => {
      if (!item || typeof item !== "object") return null;
      const title = cleanText(item.title, 240);
      const summary = cleanText(item.summary, 1600);
      if (!title || !summary) return null;
      const refs = Array.isArray(item.evidence_refs)
        ? item.evidence_refs.map((ref) => cleanText(ref, 160)).filter(Boolean).slice(0, 8)
        : [];
      return {
        decision_id: cleanText(item.decision_id, 60) || `sys-dec-${idx + 1}`,
        title,
        summary,
        evidence_refs: refs.length ? refs : ["evidence_packet"],
        run_deterministic_ruling: item.run_deterministic_ruling === true,
      };
    })
    .filter(Boolean)
    .slice(0, 6);
  if (decisions.length < 2) {
    throw new Error("governance_agenda_too_few_decisions");
  }
  const gaps = Array.isArray(parsed.evidence_gaps)
    ? parsed.evidence_gaps.map((item) => cleanText(item, 400)).filter((item) => item.length >= 8).slice(0, 6)
    : [];
  return { openQuestions: questions, proposedDecisions: decisions, evidenceGaps: gaps };
}

export function createDeterministicGovernanceAgendaGenerator({
  env = process.env,
  complete = inferenceChatCompletion,
} = {}) {
  return async function generateDeterministicGovernanceAgenda({
    title = "",
    summary = "",
    snapshot = {},
    carryOver = {},
    signal,
  } = {}) {
    const frozenInput = {
      title: cleanText(title, 240),
      evidence_brief: cleanText(summary, 32000),
      protocol_snapshot: {
        chain_id: snapshot?.chain_id || snapshot?.chainId || "",
        finalized_block_height: Number(snapshot?.finalized_block_height ?? snapshot?.finalizedBlockHeight ?? 0),
        finalized_block_hash: cleanText(snapshot?.finalized_block_hash || snapshot?.finalizedBlockHash || "", 128),
        active_validator_count: Number(snapshot?.active_validator_count ?? snapshot?.activeValidatorCount ?? 0),
        bridge_status_summary: cleanText(snapshot?.bridge_status_summary || snapshot?.bridgeStatusSummary || "", 400),
        navcoin_supply_summary: cleanText(snapshot?.navcoin_supply_summary || snapshot?.navcoinSupplySummary || "", 400),
        cobalt_verdict_summary: cleanText(snapshot?.cobalt_verdict_summary || snapshot?.cobaltVerdictSummary || "", 400),
        tasknode_health_summary: cleanText(snapshot?.tasknode_health_summary || snapshot?.tasknodeHealthSummary || "", 400),
        telemetry: snapshot?.telemetry || null,
      },
      previous_carry_over: Array.isArray(carryOver?.carried_deliverables) ? carryOver.carried_deliverables : [],
    };
    const canonicalInput = stableJson(frozenInput);
    const inputSha256 = sha256Text(canonicalInput);

    const result = await complete({
      env: { ...env, INFERENCE_MODEL_STRUCTURED: INFERENCE_MODELS.instantText },
      capability: "strict_json",
      signal,
      timeoutMs: 60_000,
      totalTimeoutMs: 75_000,
      body: {
        model: INFERENCE_MODELS.instantText,
        temperature: DETERMINISTIC_TEMPERATURE,
        seed: DETERMINISTIC_SEED,
        max_tokens: 4096,
        messages: [
          { role: "system", content: AGENDA_PROMPT },
          { role: "user", content: canonicalInput },
        ],
        response_format: {
          type: "json_schema",
          json_schema: { name: "postfiat_governance_agenda_v1", strict: true, schema: AGENDA_SCHEMA },
        },
      },
    });

    const validated = validateGeneratedAgenda(parseInferenceJson(result.text));
    return {
      ...validated,
      provenance: {
        generator: "system_deterministic_v1",
        model: cleanText(result.model || INFERENCE_MODELS.instantText, 120),
        prompt_path: "prompts/hive/governance_agenda_v1.md",
        prompt_sha256: AGENDA_PROMPT_SHA256,
        input_sha256: inputSha256,
        temperature: DETERMINISTIC_TEMPERATURE,
        seed: DETERMINISTIC_SEED,
      },
    };
  };
}
