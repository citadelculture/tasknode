import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { hiveRelayLists } from "../server/hive-relay-config.js";
import { checkHiveRelay, publishHiveEvent } from "../server/hive-group-relay.js";
import { securityHeaders } from "../server/server-http-boundary.js";

test("existing channel lists survive until overridden independently", () => {
  const old = ["wss://old.example.org"];
  const owned = "wss://hive.example.org";
  assert.deepEqual(hiveRelayLists(old, {}), { read: old, publish: old });
  const env = { TASKNODE_HIVE_PUBLISH_RELAYS: [owned, ...old, owned].join(",") };
  assert.deepEqual(hiveRelayLists(old, env), { read: old, publish: [owned, ...old] });
  env.TASKNODE_HIVE_READ_RELAYS = owned;
  assert.deepEqual(hiveRelayLists(old, env).read, [owned]);
  for (const bad of ["", "*", "ws://relay.example.org", "wss://user:pass@relay.example.org", "wss://example.org?q=1"]) {
    assert.throws(() => hiveRelayLists(old, { TASKNODE_HIVE_READ_RELAYS: bad }));
  }
  process.env.TASKNODE_HIVE_READ_RELAYS = owned;
  try {
    const csp = Object.values(securityHeaders()).find(value => value.includes("connect-src"));
    assert.ok(csp.includes(owned) && csp.includes("wss://relay.damus.io"));
  } finally {
    delete process.env.TASKNODE_HIVE_READ_RELAYS;
  }
});

async function relayFixture(t, respond) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise(resolve => server.once("listening", resolve));
  server.on("connection", socket => socket.on("message", raw => respond(socket, JSON.parse(raw))));
  t.after(() => server.close());
  return `ws://127.0.0.1:${server.address().port}`;
}

test("first ACK returns while all relay outcomes are recorded, including timeouts", async t => {
  const accepted = await relayFixture(t, (socket, [, e]) => socket.send(JSON.stringify(["OK", e.id, true, ""])));
  const rejected = await relayFixture(t, (socket, [, e]) => socket.send(JSON.stringify(["OK", e.id, false, "blocked: test"])));
  const silent = await relayFixture(t, (socket) => socket.send(JSON.stringify(["OK", "wrong-id", true, ""])));
  const results = new Map();
  let complete;
  const finished = new Promise(resolve => { complete = resolve; });
  const options = { timeoutMs: 250, onResult(url, status) {
    results.set(url, status);
    if (results.size === 3) complete();
  } };
  assert.equal(await publishHiveEvent({ id: "abc" }, [rejected, accepted, silent], options), accepted);
  assert.equal(results.has(silent), false);
  await finished;
  assert.deepEqual(results, new Map([[accepted, "accepted"], [rejected, "rejected"], [silent, "timeout"]]));
  await assert.rejects(publishHiveEvent({ id: "abc" }, [rejected]), { status: 503 });
});

test("health requires EOSE for this subscription; a successful upgrade is insufficient", async t => {
  const good = await relayFixture(t, (socket, [, id]) => socket.send(JSON.stringify(["EOSE", id])));
  const bad = await relayFixture(t, socket => socket.send(JSON.stringify(["EOSE", "other"])));
  assert.equal((await checkHiveRelay(good)).ok, true);
  assert.equal((await checkHiveRelay(bad, { timeoutMs: 100 })).ok, false);
});

test("roster refresh replaces live lease and fails closed on SQL, key or install errors", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hive-roster-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const board = "a".repeat(64), alice = "c".repeat(64);
  const env = { ...process.env, PATH: dir + ":" + process.env.PATH, ROSTER_STATE: dir,
    RELAY_APP: "fixture", HIVE_BOARD_PUBKEY: board, VETTED_ROSTER: join(dir, "approved") };
  await writeFile(env.VETTED_ROSTER, JSON.stringify({ alice }));
  await writeFile(join(dir, "psql"), '#!/bin/sh\n[ -z "$FAIL_SQL" ] && cat "$ROSTER_STATE/lease"\n', { mode: 0o700 });
  await writeFile(join(dir, "fly"), `#!/bin/sh
case "$1/$2" in
 ssh/sftp) [ "$3" = put ] && cp "$4" "$ROSTER_STATE/upload" ;;
 ssh/console) case "$*" in *"rm -f"*) rm -f "$ROSTER_STATE/upload" ;; *) [ -z "$FAIL_INSTALL" ] && mv "$ROSTER_STATE/upload" "$ROSTER_STATE/live" ;; esac ;;
 *) exit 77 ;;
esac
`, { mode: 0o700 });
  const lease = async (key, member) => {
    const until = Math.floor(Date.now()/1000) + 600;
    await writeFile(join(dir, "lease"), JSON.stringify({ board: key, until, roots: [board], authors: { [key]: until, ...(member && { [member]: until }) } }));
  };
  const run = () => execFileSync("bash", ["ops/hive-relay/refresh-roster.sh"], { env, stdio: "pipe" });
  const active = async () => JSON.parse(await readFile(join(dir, "live"), "utf8")).authors;
  await writeFile(join(dir, "fixture.sha256"), "prior release");
  await lease(board, alice); run(); assert.ok((await active())[alice]);
  await lease(alice); assert.throws(run);
  await lease(board); env.FAIL_INSTALL="1"; assert.throws(run); delete env.FAIL_INSTALL;
  await assert.rejects(readFile(join(dir,"upload")), {code:"ENOENT"});
  assert.ok((await active())[alice]);
  env.FAIL_SQL="1"; assert.throws(run); delete env.FAIL_SQL;
  run(); assert.ok(!(await active())[alice]);
  const holder = spawn("flock", ["-x", join(dir, "refresh.lock"), "sh", "-c", "echo locked; read answer"], { stdio:["pipe","pipe","ignore"] });
  await once(holder.stdout, "data");
  await lease(board, alice);
  const released = once(holder, "exit");
  try {
    assert.throws(run);
    assert.ok(!(await active())[alice], "contending updater cannot publish a lease out of order");
  } finally { holder.stdin.end("release\n"); await released; }
  run();
  assert.ok((await active())[alice]);
  await writeFile(join(dir,"lease"),JSON.stringify({board,until:Math.floor(Date.now()/1000)+600,
    authors:{[board]:Math.floor(Date.now()/1000)+600},roots:[]}));
  run();
  assert.deepEqual(JSON.parse(await readFile(join(dir,"live"),"utf8")).roots,[]);
  await writeFile(env.VETTED_ROSTER, '{"alice":"bad"}');
  assert.throws(() => execFileSync("bash", ["ops/hive-relay/install-approvals.sh"], {env, stdio:"pipe"}));
});

test("an expired lease retries and a roster denial is a permanent destination refusal", async t => {
  for (const [reason,permanent,status] of [
    ["error: temporarily expired lease",false,"unavailable"],
    ["error: temporarily frozen",false,"unavailable"],
    ["blocked: roster",true,"rejected"],
  ]) {
    const url = await relayFixture(t,(socket,[,event]) => socket.send(JSON.stringify(["OK",event.id,false,reason])));
    let result;
    await assert.rejects(publishHiveEvent({id:"fixture"},[url],{onResult:(_,value)=>{result=value;}}),{status:503,permanent});
    assert.equal(result,status);
  }
});
