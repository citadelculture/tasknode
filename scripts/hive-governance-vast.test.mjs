import assert from "node:assert/strict";
import test from "node:test";
import { DEEPINFER_GOVERNANCE_PROFILE, GOVERNANCE_ENTRY_001 } from "../shared/governance-entry001.js";
import {
  buildVastDeepInferOnstartScript,
  quoteDualB200Pair,
  sha256Hex,
  verifyDualHostRankReceipts,
} from "../server/hive-governance-vast.js";
import { createInMemoryGovernanceRunsStore } from "../server/repositories/hive-governance-runs.js";
import { handleHiveGovernanceRunsRoute } from "../server/hive-governance-runs-routes.js";
import {
  containsGovernanceMention,
  maybeStartGovernanceRunFromHiveMention,
} from "../server/hive-governance-mention-trigger.js";
import { reconcileGovernanceVastRun } from "../server/hive-governance-vast-worker.js";

function makeFakeVastMock({ credit = 250, offers = null } = {}) {
  const instances = new Map();
  let nextId = 9001;
  const createdCalls = [];
  const deletedIds = [];

  const defaultOffers = offers || [
    { id: 101, machine_id: 137773, gpu_name: "B200", num_gpus: 4, cpu_ram: 1024000, cuda_max_good: 13.2, inet_down: 35000, inet_down_cost: 0.001, dph_base: 34.5, storage_cost: 0.15 },
    { id: 102, machine_id: 137773, gpu_name: "B200", num_gpus: 4, cpu_ram: 1024000, cuda_max_good: 13.2, inet_down: 35000, inet_down_cost: 0.001, dph_base: 38.0, storage_cost: 0.15 },
    { id: 103, machine_id: 150403, gpu_name: "B200", num_gpus: 4, cpu_ram: 1024000, cuda_max_good: 13.2, inet_down: 41000, inet_down_cost: 0.001, dph_base: 35.0, storage_cost: 0.15 },
  ];

  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET";
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    const reply = (status, data) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(data),
    });

    if (method === "GET" && u.pathname.endsWith("/users/current/")) {
      return reply(200, { credit, balance: 0 });
    }
    if (method === "PUT" && u.pathname.endsWith("/search/asks/")) {
      return reply(200, { offers: defaultOffers });
    }
    if (method === "PUT" && u.pathname.includes("/asks/")) {
      const id = nextId++;
      const offerId = Number(u.pathname.split("/asks/")[1].replace("/", ""));
      const offer = defaultOffers.find((o) => o.id === offerId) || { machine_id: 99999, dph_base: 35 };
      const inst = {
        id,
        machine_id: offer.machine_id,
        label: body.label,
        actual_status: "running",
        intended_status: "running",
        dph_total: offer.dph_base,
        gpu_name: "B200",
        num_gpus: 4,
      };
      instances.set(id, inst);
      createdCalls.push({ offerId, id, label: body.label, image: body.image, onstart: body.onstart });
      return reply(200, { success: true, new_contract: id });
    }
    if (method === "GET" && u.pathname.endsWith("/instances/")) {
      return reply(200, { instances: [...instances.values()] });
    }
    if (method === "DELETE" && u.pathname.includes("/instances/")) {
      const id = Number(u.pathname.split("/instances/")[1].replace("/", ""));
      deletedIds.push(id);
      instances.delete(id);
      return reply(200, { success: true });
    }
    return reply(404, { error: "not_found" });
  };

  return { fetchImpl, instances, createdCalls, deletedIds };
}

function makeRankReceipt({
  role,
  rank,
  machineId,
  outputTokens = [10, 20, 30, 1],
  content = "Verified governance guidance.",
  tamperToken = false,
  pythonJsonDumps = false,
  question = undefined,
}) {
  const tokens = tamperToken ? [...outputTokens.slice(0, -1), 999] : outputTokens;
  const rawBuf = Buffer.from(tamperToken ? `${content} (tampered)` : content, "utf8");
  const gpuUuids = [0, 1, 2, 3].map((i) => `GPU-${machineId}-${i}`);
  const serializedTokens = pythonJsonDumps ? `[${tokens.join(", ")}]` : JSON.stringify(tokens);
  return {
    schema: "postfiat.governance-question-receipt.v1",
    ...(question === undefined ? {} : { question }),
    model_revision: DEEPINFER_GOVERNANCE_PROFILE.model_revision,
    base_native_profile_sha256: DEEPINFER_GOVERNANCE_PROFILE.native_profile_sha256,
    rendered_prompt_sha256: sha256Hex("frozen-prompt"),
    input_token_ids: [1, 2, 3, 4],
    output_token_ids: tokens,
    output_token_ids_sha256: sha256Hex(serializedTokens),
    raw_sha256: sha256Hex(rawBuf),
    raw_output_base64: rawBuf.toString("base64"),
    content,
    reasoning: "deterministic reasoning trace",
    finish_reason: "stop",
    execution: {
      rank,
      host: {
        role,
        machine_id: machineId,
        gpu_uuids: gpuUuids,
      },
    },
  };
}

test("quoteDualB200Pair selects 2 distinct physical 4x B200 hosts and rejects uncapped spend", async () => {
  const vast = makeFakeVastMock({ credit: 250 });
  const env = { VAST_API_KEY: "test_vast_key" };

  const quote = await quoteDualB200Pair({ env, fetchImpl: vast.fetchImpl, spendCeilingUsd: 150 });
  assert.notEqual(quote.hosts.primary.machine_id, quote.hosts.replay.machine_id);
  assert.equal(quote.hosts.primary.machine_id, 137773);
  assert.equal(quote.hosts.replay.machine_id, 150403);
  assert.equal(quote.profile.model_id, "deepseek-ai/DeepSeek-V4.1-Flash-1017");
  assert.equal(quote.profile.model_revision, "1bae0e1088993b9b82de08f59de5be5a34e42170");
  assert.equal(quote.credit_covers_ceiling, true);

  await assert.rejects(
    () => quoteDualB200Pair({ env, fetchImpl: vast.fetchImpl, spendCeilingUsd: 999999 }),
    (err) => err.code === "GOVERNANCE_SPEND_CEILING_INVALID" && err.status === 400
  );

  const script = buildVastDeepInferOnstartScript({
    runId: "govrun-test",
    role: "primary",
    machineId: 137773,
    callbackBaseUrl: "https://tasknode.postfiat.org",
    hostToken: "secret_token",
    packetSha256: "a".repeat(64),
    deadlineUnix: 1800000000,
  });
  assert.ok(script.includes("DEEPINFER_BATCH_INVARIANT=1"));
  assert.ok(script.includes("GOV_MACHINE_ID='137773'"));
  assert.ok(script.includes("e871ca6ddd5e39acde01e76c085f5b87a65b0f51"));
});

test("verifyDualHostRankReceipts enforces 8/8 byte-identical tokens, 2 distinct machines, and 8 distinct GPUs", () => {
  const valid = {};
  for (let rank = 0; rank < 4; rank += 1) {
    valid[`primary-rank${rank}`] = makeRankReceipt({ role: "primary", rank, machineId: 137773 });
    valid[`replay-rank${rank}`] = makeRankReceipt({ role: "replay", rank, machineId: 150403 });
  }
  const pass = verifyDualHostRankReceipts(valid);
  assert.equal(pass.complete, true);
  assert.equal(pass.verified, true);
  assert.equal(pass.distinct_gpu_count, 8);
  assert.deepEqual(pass.distinct_machine_ids.sort(), [137773, 150403]);

  // Python json.dumps(ids) uses ", " separators (matching CorbanuCore run_questions.py) -> MUST PASS
  const pythonValid = {};
  for (let rank = 0; rank < 4; rank += 1) {
    pythonValid[`primary-rank${rank}`] = makeRankReceipt({ role: "primary", rank, machineId: 158440, pythonJsonDumps: true });
    pythonValid[`replay-rank${rank}`] = makeRankReceipt({ role: "replay", rank, machineId: 146037, pythonJsonDumps: true });
  }
  const passPython = verifyDualHostRankReceipts(pythonValid);
  assert.equal(passPython.complete, true);
  assert.equal(passPython.verified, true);
  assert.equal(passPython.distinct_gpu_count, 8);
  assert.deepEqual(passPython.distinct_machine_ids.sort(), [146037, 158440]);

  // Flip a single token on replay-rank3 -> MUST FAIL parity
  const tampered = { ...valid, "replay-rank3": makeRankReceipt({ role: "replay", rank: 3, machineId: 150403, tamperToken: true }) };
  const failParity = verifyDualHostRankReceipts(tampered);
  assert.equal(failParity.complete, true);
  assert.equal(failParity.verified, false);
  assert.ok(failParity.reason.includes("output_token_mismatch"));

  // Same physical machine_id on both hosts -> MUST FAIL host overlap
  const overlap = {};
  for (let rank = 0; rank < 4; rank += 1) {
    overlap[`primary-rank${rank}`] = makeRankReceipt({ role: "primary", rank, machineId: 137773 });
    overlap[`replay-rank${rank}`] = makeRankReceipt({ role: "replay", rank, machineId: 137773 });
  }
  const failOverlap = verifyDualHostRankReceipts(overlap);
  assert.equal(failOverlap.verified, false);
  assert.ok(failOverlap.reason.includes("host_overlap"));
});

test("Full dual-host Vast governance lifecycle: operator gating, idempotency, 8-rank verification, and Stop GPU Run teardown", async () => {
  const store = createInMemoryGovernanceRunsStore();
  const vast = makeFakeVastMock({ credit: 250 });
  const env = {
    VAST_API_KEY: "test_vast_key",
    TASKNODE_HIVE_GOVERNANCE_MUTATIONS_ENABLED: "true",
    TASKNODE_GOVERNANCE_FOUNDER_ACCOUNT_IDS: "acct_goodalexander",
  };
  let capturedTokens = null;
  let pendingReconcile = Promise.resolve();
  const chatPosts = [];

  const callRoute = async ({ method = "GET", pathname = "/api/hive/governance/runs", session = null, body = {}, headers = {} }) => {
    let response = null;
    const url = new URL(pathname, "https://tasknode.postfiat.org");
    const handled = await handleHiveGovernanceRunsRoute({
      req: { method, headers },
      res: {},
      url,
      session,
      json: (_, status, payload) => {
        response = { status, body: payload };
      },
      readJson: async () => body,
      runsStore: store,
      env,
      fetchImpl: vast.fetchImpl,
      collectSnapshot: async () => ({ chainId: "postfiat-wan-devnet-2", finalizedBlockHeight: 2041, activeValidatorCount: 6, live: true }),
      pinJson: async (payload) => ({ cid: `bafkrei${sha256Hex(JSON.stringify(payload)).slice(0, 40)}`, sha256: sha256Hex(JSON.stringify(payload)) }),
      postToHiveChat: async (msg) => {
        chatPosts.push(msg);
        return { posted: true, channelId: msg.channelId, eventIds: [`evt-${chatPosts.length}`] };
      },
      triggerReconcile: (run, opts) => {
        if (opts?.launchTokens) capturedTokens = opts.launchTokens;
        pendingReconcile = reconcileGovernanceVastRun(run, {
          store,
          env,
          fetchImpl: vast.fetchImpl,
          postToHiveChat: async (msg) => {
            chatPosts.push(msg);
            return { posted: true, channelId: msg.channelId, eventIds: [`evt-${chatPosts.length}`] };
          },
          ...opts,
        });
      },
    });
    assert.equal(handled, true);
    await pendingReconcile;
    return response;
  };

  // Non-founder receives 401/403 on quote, start, and stop
  const anonQuote = await callRoute({ method: "POST", pathname: "/api/hive/governance/runs/quote", body: {} });
  assert.equal(anonQuote.status, 401);
  const memberQuote = await callRoute({
    method: "POST",
    pathname: "/api/hive/governance/runs/quote",
    session: { accountId: "acct_other" },
    body: {},
  });
  assert.equal(memberQuote.status, 403);

  // Founder gets live quote (0 spend)
  const quoteRes = await callRoute({
    method: "POST",
    pathname: "/api/hive/governance/runs/quote",
    session: { accountId: "acct_goodalexander" },
    body: { spendCeilingUsd: 150 },
  });
  assert.equal(quoteRes.status, 200);
  assert.equal(vast.createdCalls.length, 0);

  // Founder starts dual-4xB200 run; duplicate idempotencyKey reuses the exact same run and NEVER rents a second pair
  const startBody = {
    title: "Session #2 Protocol Priorities",
    questionText: "Evaluate Layer 1 migration gates and NAVCoin TVL sequencing.",
    idempotencyKey: "idem-run-1",
    spendCeilingUsd: 150,
    quote: quoteRes.body.quote,
  };
  const started = await callRoute({
    method: "POST",
    pathname: "/api/hive/governance/runs",
    session: { accountId: "acct_goodalexander" },
    body: startBody,
  });
  assert.equal(started.status, 201);
  const runId = started.body.run.run_id;
  assert.equal(started.body.run.prev_entry_sha256, GOVERNANCE_ENTRY_001.head_entry_sha256);
  assert.equal(vast.createdCalls.length, 2);

  const duplicate = await callRoute({
    method: "POST",
    pathname: "/api/hive/governance/runs",
    session: { accountId: "acct_goodalexander" },
    body: startBody,
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.idempotentReplay, true);
  assert.equal(duplicate.body.run.run_id, runId);
  assert.equal(vast.createdCalls.length, 2);

  // Public member can read live timeline & sees zero host secrets
  const memberRead = await callRoute({ method: "GET", pathname: `/api/hive/governance/runs/${runId}` });
  assert.equal(memberRead.status, 200);
  assert.equal("host_tokens_sha256" in memberRead.body.run, false);
  assert.ok(memberRead.body.events.length >= 2);

  // The run is a live session: the uploaded brief is turn 1, and the host sees it as pending.
  const [turn1] = await store.listTurns(runId);
  assert.equal(turn1.status, "pending");
  assert.ok(turn1.question_prompt.includes("## Pinned session brief"));
  const hostPacket = await callRoute({
    method: "GET",
    pathname: `/api/hive/governance/runs/${runId}/packet`,
    headers: { authorization: `Bearer ${capturedTokens.primary}` },
  });
  assert.equal(hostPacket.body.turns.length, 1);
  assert.equal(hostPacket.body.turns[0].question_prompt, turn1.question_prompt);
  assert.ok(hostPacket.body.deadline_unix > 0);

  // Both hosts upload 4 identical rank receipts for the turn -> verified 8/8 -> answer posted.
  // The hosts are NOT released: the session stays up for follow-up questions.
  const question = turn1.question_prompt;
  const primaryReceipts = Object.fromEntries(
    [0, 1, 2, 3].map((rank) => [
      `rank${rank}`,
      makeRankReceipt({ role: "primary", rank, machineId: 137773, question }),
    ]),
  );
  const replayReceipts = Object.fromEntries(
    [0, 1, 2, 3].map((rank) => [
      `rank${rank}`,
      makeRankReceipt({ role: "replay", rank, machineId: 150403, question }),
    ]),
  );

  const r1 = await callRoute({
    method: "POST",
    pathname: `/api/hive/governance/runs/${runId}/receipts`,
    headers: { authorization: `Bearer ${capturedTokens.primary}` },
    body: {
      role: "primary",
      turnId: turn1.turn_id,
      host: { machine_id: 137773 },
      receipts: primaryReceipts,
    },
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.complete, false);

  const r2 = await callRoute({
    method: "POST",
    pathname: `/api/hive/governance/runs/${runId}/receipts`,
    headers: { authorization: `Bearer ${capturedTokens.replay}` },
    body: {
      role: "replay",
      turnId: turn1.turn_id,
      host: { machine_id: 150403 },
      receipts: replayReceipts,
    },
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.verified, true);
  assert.ok(r2.body.bundle_cid.startsWith("bafkrei"));

  // A watchdog tick after the answer must leave both hosts running.
  await reconcileGovernanceVastRun(await store.getRun(runId), {
    store,
    env,
    fetchImpl: vast.fetchImpl,
  });
  const liveRun = await store.getRun(runId);
  assert.equal(liveRun.state, "ready");
  assert.equal(liveRun.outcome, "verified");
  assert.equal(liveRun.stop_requested_at ?? null, null);
  assert.equal(vast.instances.size, 2);
  assert.equal(vast.deletedIds.length, 0);
  assert.equal((await store.listTurns(runId))[0].status, "verified");

  // A duplicate upload for a finished turn changes nothing.
  const r3 = await callRoute({
    method: "POST",
    pathname: `/api/hive/governance/runs/${runId}/receipts`,
    headers: { authorization: `Bearer ${capturedTokens.replay}` },
    body: {
      role: "replay",
      turnId: turn1.turn_id,
      host: { machine_id: 150403 },
      receipts: replayReceipts,
    },
  });
  assert.equal(r3.body.status, "verified");

  // The founder stops the session -> both hosts destroyed -> released.
  const stopLive = await callRoute({
    method: "POST",
    pathname: `/api/hive/governance/runs/${runId}/stop`,
    session: { accountId: "acct_goodalexander" },
    body: { reason: "operator_stop" },
  });
  assert.equal(stopLive.status, 200);
  const afterDestroy = await store.getRun(runId);
  await reconcileGovernanceVastRun(afterDestroy, {
    store,
    env,
    fetchImpl: vast.fetchImpl,
    postToHiveChat: async (msg) => {
      chatPosts.push(msg);
      return { posted: true, channelId: msg.channelId, eventIds: [`evt-${chatPosts.length}`] };
    },
  });
  const finalRun = await store.getRun(runId);
  assert.equal(finalRun.outcome, "verified");
  assert.equal(finalRun.state, "released");
  assert.equal(vast.instances.size, 0);
  assert.equal(vast.deletedIds.length, 2);
  assert.ok(
    chatPosts.some((m) => m.content.includes("Starting two GPU servers")),
  );
  assert.ok(
    chatPosts.some((m) => m.content.includes("identical token for token")),
  );
  assert.ok(
    chatPosts.some((m) => m.content.includes("The GPU servers are shut down")),
  );

  // Re-verify endpoint promotes stored Python-json.dumps receipts at $0 GPU spend and blocks non-founders
  await store.updateRun(runId, { outcome: "parity_failed", bundle_cid: "", answer_text: "" });
  const memberReverify = await callRoute({
    method: "POST",
    pathname: `/api/hive/governance/runs/${runId}/reverify`,
    session: { accountId: "acct_other" },
    body: {},
  });
  assert.equal(memberReverify.status, 403);
  const postsBeforeReverify = chatPosts.length;
  const founderReverify = await callRoute({
    method: "POST",
    pathname: `/api/hive/governance/runs/${runId}/reverify`,
    session: { accountId: "acct_goodalexander" },
    body: { postToChat: true },
  });
  assert.equal(founderReverify.status, 200);
  assert.equal(founderReverify.body.verified, true);
  assert.equal(founderReverify.body.run.outcome, "verified");
  assert.equal(chatPosts.length, postsBeforeReverify + 1);
  assert.equal(vast.createdCalls.length, 2);

  // Test Stop GPU Run on a second run mid-flight + member 403 rejection
  const run2 = await callRoute({
    method: "POST",
    pathname: "/api/hive/governance/runs",
    session: { accountId: "acct_goodalexander" },
    body: { ...startBody, idempotencyKey: "idem-run-2" },
  });
  const run2Id = run2.body.run.run_id;
  assert.equal(vast.instances.size, 2);

  const memberStop = await callRoute({
    method: "POST",
    pathname: `/api/hive/governance/runs/${run2Id}/stop`,
    session: { accountId: "acct_other" },
    body: {},
  });
  assert.equal(memberStop.status, 403);
  assert.equal(vast.instances.size, 2);

  const founderStop = await callRoute({
    method: "POST",
    pathname: `/api/hive/governance/runs/${run2Id}/stop`,
    session: { accountId: "acct_goodalexander" },
    body: { reason: "operator_stop" },
  });
  assert.equal(founderStop.status, 200);
  assert.equal(vast.instances.size, 0);
  await reconcileGovernanceVastRun(await store.getRun(run2Id), { store, env, fetchImpl: vast.fetchImpl });
  const stoppedRun = await store.getRun(run2Id);
  assert.equal(stoppedRun.state, "released");
  assert.equal(stoppedRun.outcome, "cancelled");
});

test("@governance mention in Hive Chat auto-starts dual-4xB200 run for founder only and ignores non-founders", async () => {
  assert.equal(containsGovernanceMention("@governance what should we prioritize?"), true);
  assert.equal(containsGovernanceMention("hey @Governance: check L1"), true);
  assert.equal(containsGovernanceMention("email foo@governance.org"), false);
  assert.equal(containsGovernanceMention("just chatting"), false);

  const store = createInMemoryGovernanceRunsStore();
  const vast = makeFakeVastMock({ credit: 250 });
  const env = {
    VAST_API_KEY: "test_vast_key",
    TASKNODE_HIVE_GOVERNANCE_MUTATIONS_ENABLED: "true",
    TASKNODE_GOVERNANCE_FOUNDER_ACCOUNT_IDS: "acct_goodalexander",
  };
  const chatPosts = [];
  let pending = Promise.resolve();

  const nonFounder = await maybeStartGovernanceRunFromHiveMention({
    session: { accountId: "acct_other" },
    channelId: "tasknode-hive-v1",
    eventId: "evt-other-1",
    content: "@governance give me an answer",
    runsStore: store,
    env,
    fetchImpl: vast.fetchImpl,
    postToHiveChat: async (m) => {
      chatPosts.push(m);
      return { posted: true };
    },
  });
  assert.equal(nonFounder.triggered, false);
  assert.equal(nonFounder.reason, "not_founder");
  assert.equal(vast.createdCalls.length, 0);
  assert.equal(chatPosts.length, 0);

  const founder = await maybeStartGovernanceRunFromHiveMention({
    session: { accountId: "acct_goodalexander" },
    channelId: "tasknode-hive-v1",
    eventId: "evt-founder-1",
    content: "@governance What are our top 3 priorities this week?",
    runsStore: store,
    env,
    fetchImpl: vast.fetchImpl,
    collectSnapshot: async () => ({ chainId: "postfiat-wan-devnet-2", finalizedBlockHeight: 3000, activeValidatorCount: 6, live: true }),
    pinJson: async () => ({ cid: "bafkreimentiontest" }),
    postToHiveChat: async (m) => {
      chatPosts.push(m);
      return { posted: true };
    },
    triggerReconcile: (run, opts) => {
      pending = reconcileGovernanceVastRun(run, { store, env, fetchImpl: vast.fetchImpl, ...opts });
    },
  });
  await pending;
  assert.equal(founder.triggered, true);
  assert.equal(founder.created, true);
  assert.equal(vast.createdCalls.length, 2);
  assert.equal(chatPosts.length, 1);
  assert.ok(chatPosts[0].content.includes("Starting two GPU servers"));
  const runId = founder.run.run_id;
  const [turn1] = await store.listTurns(runId);
  assert.ok(
    turn1.question_prompt.includes("What are our top 3 priorities this week?"),
  );

  // A follow-up while the servers are up joins the same session: no new rental.
  const mention = (eventId, content, extra = {}) =>
    maybeStartGovernanceRunFromHiveMention({
      session: { accountId: "acct_goodalexander" },
      channelId: "tasknode-hive-v1",
      eventId,
      content,
      runsStore: store,
      env,
      fetchImpl: vast.fetchImpl,
      collectSnapshot: async () => ({}),
      pinJson: async () => ({ cid: "bafkreimentiontest" }),
      listMessages: async () => [
        {
          id: "evt-m1",
          actor: "member",
          author_json: { handle: "alice" },
          event_json: { content: "I think validators come first." },
        },
      ],
      postToHiveChat: async (m) => {
        chatPosts.push(m);
        return { posted: true };
      },
      triggerReconcile: (run, opts) => {
        pending = reconcileGovernanceVastRun(run, {
          store,
          env,
          fetchImpl: vast.fetchImpl,
          ...opts,
        });
      },
      ...extra,
    });
  await store.updateTurn(runId, turn1.turn_id, {
    status: "verified",
    answer_text: "Ship the validator program first.",
  });
  await store.updateRun(runId, { state: "ready", outcome: "verified" });
  const followUp = await mention(
    "evt-founder-2",
    "@governance and what comes second?",
  );
  assert.equal(followUp.queued, true);
  assert.equal(vast.createdCalls.length, 2);
  const turns = await store.listTurns(runId);
  assert.equal(turns.length, 2);
  assert.ok(
    turns[1].question_prompt.includes("Ship the validator program first."),
  );
  assert.ok(
    turns[1].question_prompt.includes("@alice: I think validators come first."),
  );
  assert.ok(turns[1].question_prompt.endsWith("and what comes second?"));
  assert.equal((await store.getRun(runId)).state, "running");

  // The same chat event never becomes two turns.
  const repeat = await mention(
    "evt-founder-2",
    "@governance and what comes second?",
  );
  assert.equal(repeat.queued, false);
  assert.equal((await store.listTurns(runId)).length, 2);

  // "@governance stop" shuts the servers down from chat.
  const stop = await mention("evt-founder-3", "@governance stop");
  await pending;
  assert.equal(stop.stopped, true);
  assert.equal(vast.instances.size, 0);
  assert.equal((await store.listTurns(runId)).length, 2);
});

test("the database state rule allows every state a live session uses", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const dir = new URL("../server/db/migrations/", import.meta.url);
  const sql = readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => readFileSync(new URL(name, dir), "utf8"))
    .filter((text) => text.includes("hive_governance_runs_state_check") || text.includes("CREATE TABLE IF NOT EXISTS hive_governance_runs "))
    .pop();
  for (const state of ["requested", "renting", "rented", "loading", "running", "verifying", "ready", "stopping", "releasing", "released"]) {
    assert.ok(sql.includes(`'${state}'`), `state ${state} is missing from the latest state check`);
  }
});
