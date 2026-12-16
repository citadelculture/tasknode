import assert from "node:assert/strict";
import test from "node:test";
import { handleSystemStatusRoute } from "./system-status.js";

const summary = { ok: 2, warning: 1, critical: 0, unknown: 0, disabled: 3, total: 6 };
const full = {
  ok: true,
  generatedAt: "2026-12-15T12:00:00.000Z",
  summary: { ...summary, futureField: "internal" },
  database: { enabled: true, durable: true, lastError: "private database failure" },
  categories: [{ items: [{ title: "private Hive job", details: ["https://internal.example/private/path"] }] }],
  agentActivity: { agents: [{ currentTask: { title: "private agent task" }, recentActions: [{ blocker: "private journal" }] }] },
};
const health = { ok: true, generatedAt: full.generatedAt, database: { enabled: true, durable: true }, summary };

async function request(session, snapshot = async () => full) {
  let response;
  const handled = await handleSystemStatusRoute({
    url: new URL("http://localhost/api/system/status?operator=true&networkSpendDays=9"),
    res: { req: { headers: session ? { cookie: "tasknode_session=fixture" } : {} } },
    json: (_res, status, body) => { response = { status, body }; },
    env: { TASKNODE_OPERATOR_ACCOUNT_IDS: "one, two" },
    getSessionImpl: async (id) => id === "fixture" ? session : null,
    snapshot,
  });
  assert.equal(handled, true);
  return response;
}

test("anonymous and ordinary users receive only allowlisted aggregate health, even after operator access", async () => {
  assert.deepEqual(await request({ accountId: "two", authenticated: true }), { status: 200, body: full });
  assert.deepEqual(await request({ accountId: "one", status: "signed_in" }), { status: 200, body: full });
  for (const session of [null, { authenticated: true, accountId: "other" }, { authenticated: false, accountId: "two" }]) {
    assert.deepEqual(await request(session), { status: 200, body: health });
  }
});

test("public status ignores operator query options and suppresses internal errors", async () => {
  let options;
  const response = await request(null, async (args) => {
    options = args;
    throw new Error("internal database message");
  });
  assert.deepEqual(response, { status: 503, body: { ok: false } });
  assert.deepEqual(options, { aggregateOnly: true });
});
