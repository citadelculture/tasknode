import assert from "node:assert/strict";
import test, { beforeEach, afterEach, mock } from "node:test";
import { dailyAgreement } from "../server/validator-identity.js";
import { L1_CHAIN_ID, L1_REGISTRY_URL, l1BindingParticipation } from "../server/l1-validator-identity.js";

// Issue #363 was reported and reproduced by @bradsbots. These regressions
// exercise the reward runner and worker using only an in-memory database and
// registry. No signing, external requests, real grants, or live DB are allowed.
const binding = { id: "fixture-binding", account_id: "fixture-account", network: "l1-devnet",
  chain_id: L1_CHAIN_ID, validator_id: "fixture-0", ml_dsa_public_key: "a".repeat(3904), master_public_key: null };
const tickAt = new Date("2026-12-01T00:00:30Z");
const afterAt = new Date("2026-12-01T00:05:00Z");
let registry, grants, ledger, memoryWrites, fetchCount;
function fixture(generatedAt = afterAt) {
  const window = dailyAgreement([], generatedAt);
  const participation = { window_start: window.windowStart, window_end: window.windowEnd,
    time_basis: "observer_brackets", available: true,
    daily: Array.from({ length: 30 }, (_, i) => ({
      date: new Date(Date.parse(window.windowStart) + i * 86400000).toISOString().slice(0, 10),
      complete: true, reported: true, committed_blocks: 100, signed_blocks: 100, score: 1,
      from_height: i * 100 + 1, to_height: (i + 1) * 100,
    })) };
  return { schema: "postfiat-tasknode-l1-registry-v1", network: binding.network, chain_id: binding.chain_id,
    genesis_hash: "c".repeat(96), registry_root: "d".repeat(96), generated_at: generatedAt.toISOString(), height: 10,
    validators: [0, 1].map(i => ({ validator_id: `fixture-${i}`, ml_dsa_public_key: (i ? "b" : "a").repeat(3904),
      active: true, participation: structuredClone(participation) })),
    latest_commit: { height: 10, block_hash: "e".repeat(96), precommit_signers: ["fixture-0", "fixture-1"] },
    source_heights: [0, 1].map(i => ({ validator_id: `fixture-${i}`, height: 10,
      registry_root: "d".repeat(96), block_hash: "e".repeat(96) })) };
}
const result = rows => ({ rows, rowCount: rows.length });
async function query(sql) {
  if (sql.includes("FROM validator_bindings")) return result([binding]);
  if (sql.includes("FROM l1_validator_reward_grants")) return result([...grants]);
  throw new Error(`Unexpected fixture query: ${sql}`);
}
mock.module("../server/db/pool.js", { namedExports: {
  databaseEnabled: () => true, query,
  transaction: async work => {
    assert.equal(memoryWrites, true, "grant transaction is forbidden in this fixture");
    return work({ query: async (sql, args) => {
      if (sql.includes("FROM validator_bindings")) return result([binding]);
      if (sql.includes("INSERT INTO l1_validator_reward_grants")) {
        assert.match(sql, /ON CONFLICT DO NOTHING/);
        assert.equal(args[0], `validator-reward:l1-devnet:${L1_CHAIN_ID}:fixture-0:2026-12`);
        if (grants.has(args[0])) return result([]);
        grants.add(args[0]);
        return result([{ idempotency_key: args[0] }]);
      }
      throw new Error(`Unexpected fixture transaction: ${sql}`);
    } });
  },
} });
mock.module("../server/repositories/chat-billing.js", { namedExports: {
  insertLedgerEntry: async (_client, entry) => {
    assert.equal(memoryWrites, true, "real ledger writes are forbidden");
    ledger.push(entry);
  },
} });
mock.module("../server/research-gateway.js", { namedExports: {
  reconcileResearchJobs: async () => { throw new Error("research requests are forbidden"); },
} });
const { runValidatorRewards } = await import("../server/validator-rewards.js");
const envKeys = ["TASKNODE_VALIDATOR_REWARDS_ENABLED", "TASKNODE_L1_UPTIME_REWARDS_ENABLED",
  "TASKNODE_L1_UPTIME_FEED_ENFORCED", "TASKNODE_L1_UPTIME_FEED_URL", "TASKNODE_L1_UPTIME_FEED_KEYSET_JSON",
  "GA_RESEARCH_URL", "GA_RESEARCH_HMAC_SECRET"];
const originalEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
beforeEach(() => {
  for (const key of envKeys) delete process.env[key];
  process.env.TASKNODE_VALIDATOR_REWARDS_ENABLED = "true";
  registry = fixture(); grants = new Set(); ledger = []; memoryWrites = false; fetchCount = 0;
  mock.method(globalThis, "fetch", async url => {
    assert.equal(url, L1_REGISTRY_URL, "unexpected external request");
    fetchCount++;
    return new Response(JSON.stringify(registry));
  });
});
afterEach(() => {
  mock.restoreAll(); mock.timers.reset();
  for (const key of envKeys) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});
const run = (now = afterAt, dryRun = true) => runValidatorRewards({ month: "2026-12", now, dryRun },
  { registryOptions: { now } });

test("fresh pre-midnight participation window is pending, not final ineligibility", async () => {
  registry = fixture(new Date("2026-11-30T23:58:00Z"));
  const { report } = await run(tickAt);
  assert.equal(report[0].eligible, false);
  assert.equal(report[0].error, "l1_registry_window_pending");
  assert.equal(report.some(row => row.error), true, "worker must keep the month pending");
  assert.equal(ledger.length, 0);
});

test("matching post-midnight data proceeds with the unchanged participation rule", async () => {
  const { report } = await run();
  assert.equal(report[0].error, undefined);
  assert.equal(report[0].eligible, true);
  assert.equal(report[0].daysReported, 30);
  assert.equal(report[0].policy, "l1-participation-v1");
  assert.equal(report[0].granted, false, "dry run cannot grant");
});

test("insufficient, malformed, and below-threshold participation stay final ineligibility", async () => {
  for (const mutate of [
    p => { p.daily = p.daily.slice(0, 24); },
    p => { p.available = false; },
    p => { p.window_end = "invalid"; },
    p => { p.time_basis = "invalid"; },
    p => { p.daily[0].signed_blocks = 101; },
    p => { p.daily[0].date = p.daily[1].date; },
    p => { for (const d of p.daily) { d.signed_blocks = 90; d.score = .9; } },
  ]) {
    registry = fixture(); mutate(registry.validators[0].participation);
    const { report } = await run();
    assert.equal(report[0].eligible, false);
    assert.equal(report[0].error, undefined);
  }
  registry = fixture(new Date("2026-11-30T23:58:00Z"));
  registry.validators[0].participation.daily[0].signed_blocks = 101;
  assert.equal((await run(tickAt)).report[0].error, undefined, "invalid data is not a rollover retry");
});

test("unavailable registry remains retryable; repeated eligible runs preserve grant idempotency", async () => {
  registry.generated_at = "2026-11-30T22:00:00Z";
  assert.equal((await run(tickAt)).report[0].error, "l1_registry_stale");
  registry = fixture(); memoryWrites = true;
  assert.equal((await run(afterAt, false)).granted, 1);
  const repeated = await run(afterAt, false);
  assert.equal(repeated.report[0].alreadyGranted, true);
  assert.equal(repeated.granted, 0);
  assert.equal(grants.size, 1);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].amountUsd, 20, "existing fixture credit amount is unchanged");
});

test("uptime policy does not acquire a legacy participation-window error", async () => {
  process.env.TASKNODE_L1_UPTIME_REWARDS_ENABLED = "true";
  registry = fixture(new Date("2026-11-30T23:58:00Z"));
  const evidence = await l1BindingParticipation(binding, tickAt, { now: tickAt });
  assert.equal(evidence.policy, "l1-uptime-v1");
  assert.equal(evidence.eligible, false);
  assert.equal(evidence.eligibilityReason, "uptime_evidence_missing_or_invalid");
});

test("worker retries rollover on its next tick, then stops after the month completes", { timeout: 2000 }, async () => {
  mock.timers.enable({ apis: ["Date"], now: tickAt });
  registry = fixture(new Date("2026-11-30T23:58:00Z"));
  memoryWrites = true;
  let tick, finish;
  const reports = [];
  mock.method(globalThis, "setInterval", callback => { tick = callback; return { unref() {} }; });
  mock.method(console, "log", (name, raw) => {
    if (name === "validator_rewards") { reports.push(JSON.parse(raw)); finish(); }
  });
  const { startValidatorResearchWorker } = await import("../server/validator-research-worker.js");
  await new Promise(resolve => { finish = resolve; startValidatorResearchWorker(); });
  assert.equal(reports[0].report[0].error, "l1_registry_window_pending");
  registry = fixture(); mock.timers.setTime(afterAt.getTime());
  await new Promise(resolve => { finish = resolve; tick(); });
  assert.equal(reports[1].granted, 1);
  const reads = fetchCount;
  tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetchCount, reads, "completed month is not attempted again");
  assert.equal(reports.length, 2);
  assert.equal(ledger.length, 1);
});
