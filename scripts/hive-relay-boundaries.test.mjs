import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import WebSocket, { WebSocketServer } from "ws";
import { validateHiveGroupEvent } from "../shared/hive-group.js";
import { hiveRelayLists, validateStoredHiveRelays } from "../server/hive-relay-config.js";
import { assertStartupSecurity, securityHeaders } from "../server/server-http-boundary.js";
import { startHiveGroupWorker } from "../server/hive-group-worker.js";
import { publishHiveEvent, queryHiveRelay } from "../server/hive-group-relay.js";

const root = "a".repeat(64);
const key = generateSecretKey();
const signed = (i, tags = []) => finalizeEvent({ kind: 1, content: String(i), tags: [["e", root, "", "root"], ...tags], created_at: 100 }, key);
const file = name => readFile("ops/hive-relay/" + name, "utf8");

test("B2 only durable signed posts qualify, including malformed or future expiration", () => {
  for (const tag of [["expiration"], ["expiration", ""], ["expiration", "4000000000"]]) {
    assert.throws(() => validateHiveGroupEvent(signed(1, [tag]), { rootId: root }), { status: 400 });
  }
  validateHiveGroupEvent(signed(2), { rootId: root });
});

test("B4 a publish-only ACK cannot release delivery in either completion order", async () => {
  for (const fast of ["mirror", "read"]) {
    for (const accepts of [new Set(["mirror"]), new Set(["read"]), new Set(["mirror", "read"])]) {
      class Socket extends EventEmitter {
        constructor(url) { super(); this.url = url; queueMicrotask(() => this.emit("open")); }
        send() { setTimeout(() => this.emit("message", JSON.stringify(["OK", "id", accepts.has(this.url)])), this.url === fast ? 0 : 8); }
        close() {}
      }
      const attempt = publishHiveEvent({ id: "id" }, ["mirror", "read"], { readRelays: ["read"], WebSocketImpl: Socket });
      if (accepts.size === 2) assert.equal(await attempt, "read");
      else await assert.rejects(attempt, { status: 503 });
    }
  }
});

test("S4 validate both entry points before serving", () => {
  const previous = process.env.TASKNODE_HIVE_PUBLISH_RELAYS;
  try {
    process.env.TASKNODE_HIVE_PUBLISH_RELAYS = "";
    for (const start of [assertStartupSecurity, startHiveGroupWorker]) assert.throws(start, /invalid_hive_relay_list/);
  } finally {
    if (previous === undefined) delete process.env.TASKNODE_HIVE_PUBLISH_RELAYS;
    else process.env.TASKNODE_HIVE_PUBLISH_RELAYS = previous;
  }
});

test("N1 tabs can reach the next read origin", () => {
  const previous = process.env.TASKNODE_HIVE_PUBLISH_RELAYS;
  try {
    process.env.TASKNODE_HIVE_PUBLISH_RELAYS = "wss://next.example.org";
    assert.ok(securityHeaders()["content-security-policy"].includes("wss://next.example.org"));
  } finally {
    if (previous === undefined) delete process.env.TASKNODE_HIVE_PUBLISH_RELAYS;
    else process.env.TASKNODE_HIVE_PUBLISH_RELAYS = previous;
  }
});

test("S8 and S9 stored and configured public targets share redacted validation", () => {
  for (const bad of [["wss://redis"], ["wss://example.flycast"], ["wss://example.internal."], [],
    Array.from({ length: 6 }, (_, i) => "wss://r" + i + ".example.org"), ["wss://user:fixture-secret@example.org"]]) {
    for (const run of [() => validateStoredHiveRelays(bad, { NODE_ENV: "production" }),
      () => hiveRelayLists(undefined, { TASKNODE_HIVE_READ_RELAYS: bad.join(",") })]) {
      assert.throws(run, error => /invalid_hive_relay_list/.test(error.message) && !error.message.includes("fixture-secret"));
    }
  }
});

test("S7 query accepts a normal large legacy frame and settles closed, unavailable and hung transports", async () => {
  let budget, terminated = false;
  class Socket extends EventEmitter {
    constructor(url, options) { super(); budget = options.maxPayload; this.url = url; queueMicrotask(() => this.emit("open")); }
    send(raw, callback) {
      const [, id] = JSON.parse(raw);
      if (this.url === "closed") this.emit("message", JSON.stringify(["CLOSED", id, ""]));
      if (this.url === "error") callback?.(new Error("fixture"));
      if (this.url === "throw") throw new Error("fixture");
    }
    close() {}
    terminate() { terminated = true; }
  }
  const query = url => queryHiveRelay(url, { limit: 1 }, { timeoutMs: 25, WebSocketImpl: Socket });
  assert.equal((await query("closed")).status, "closed");
  assert.ok(budget > 256 * 1024);
  for (const url of ["error", "throw"]) assert.equal((await query(url)).status, "unavailable");
  assert.equal((await query("silent")).status, "timeout");
  assert.equal(terminated, true);
});

test("S1 public reader and buffer limits", async () => {
  const config = await file("config.toml");
  assert.match(config, /max_conn = 32/);
  for (const setting of ["db_conns_per_client = 1", "limit_scrapers = true", "broadcast_buffer = 1024", "event_persist_buffer = 512"]) assert.ok(config.includes(setting), setting);
});

test("S2 keepalive fits the proxy idle budget", async () => {
  assert.match(await file("config.toml"), /ping_interval_seconds = 30/);
  assert.match(await file("fly.toml"), /idle_timeout = 600/);
});

test("S3 online backup and restored-volume integrity use the relay uid", async () => {
  const maintenance = await file("database.sh");
  for (const required of ["setpriv", ".timeout 15000", "integrity_check", "/data/backup"]) assert.ok(maintenance.includes(required), required);
  assert.match(await file("RUNBOOK.md"), /database.sh cleanup/);
});

test("S5 routing must survive routine deploys using the environment's release file", async () => {
  const script = await file("runbook.sh");
  assert.match(script, /TN_CONFIG/);
  assert.doesNotMatch(script, /--env "TASKNODE_HIVE/);
});

test("B3 only vetted membership feeds admission and roster updates do not deploy", async () => {
  const refresh = await file("refresh-roster.sh");
  assert.doesNotMatch(refresh, /fly deploy|\.well-known|\.sha256/);
  const roster = await file("roster.sql") + await readFile("server/db/migrations/179_hive_writer_policy.sql","utf8");
  for (const required of ["account_blacklist", "vetted", "expires_at", "nostr_pubkey_hex"]) assert.ok(roster.includes(required));
});

test("B5 private seed never installs a public author list", async () => {
  assert.doesNotMatch(await file("RUNBOOK.md"), /render "\$WORK\/historic/);
});

test("B4 rollback drains the owned volume and verifies every legacy target", async () => {
  const script = await file("runbook.sh");
  assert.match(script, /drain_owned/);
  assert.match(script, /for .* in "\$\{legacy\[@\]\}"/);
  assert.match(await file("RUNBOOK.md"), /phase "\$OLD" "\$OLD"/);
});

test("S6/S9 CLI copies, batches reads, paces writes and reuses its connection", async t => {
  const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(relay, "listening");
  t.after(() => relay.close());
  let sockets = 0, maxBatch = 0;
  const events = new Map(), times = [];
  relay.on("connection", socket => {
    sockets++;
    socket.on("message", raw => {
      const [type, item, filter] = JSON.parse(raw);
      const send = frame => socket.send(JSON.stringify(frame));
      if (type === "REQ") {
        maxBatch = Math.max(maxBatch, filter.ids.length);
        for (const id of filter.ids) if (events.has(id)) send(["EVENT", item, events.get(id)]);
        send(["EOSE", item]);
      }
      if (type === "EVENT") {
        times.push(Date.now()); events.set(item.id, item); send(["OK", item.id, true, ""]);
      }
    });
  });
  const url = "ws://127.0.0.1:" + relay.address().port;
  const manifest = Array.from({ length: 12 }, (_, i) => JSON.stringify(signed(i))).join("\n");
  const run = async mode => {
    const p = spawn(process.execPath, ["scripts/hive-relay-ops.mjs", mode, url], { stdio: ["pipe", "ignore", "ignore"] });
    p.stdin.end(mode === "health" ? "" : manifest);
    return (await once(p, "exit"))[0];
  };
  assert.equal(await run("health"), 0);
  assert.equal(await run("verify"), 1);
  assert.equal(await run("copy"), 0);
  assert.equal(await run("verify"), 0);
  assert.equal(sockets, 4);
  assert.ok(maxBatch >= 12);
  assert.ok(times.at(-1) - times[0] >= 1100);
});

test("B3 each signed author has an independent rolling allowance; expiration closes the lease", async t => {
  const { admission } = await import("../ops/hive-relay/gateway.mjs");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { getPublicKey } = await import("nostr-tools/pure");
  const directory = await mkdtemp(tmpdir() + "/relay-quota-");
  t.after(() => rm(directory,{recursive:true,force:true}));
  const second = generateSecretKey();
  const lease = { until: 2000, roots: [root], board: getPublicKey(second), authors: { [getPublicKey(key)]: 1900, [getPublicKey(second)]: 2000 } };
  await writeFile(directory + "/roster.json", JSON.stringify(lease));
  let time = 1000;
  const check = admission(directory, () => time * 1000);
  for (let i = 0; i < 30; i++) assert.equal(check(signed(i)), "");
  assert.match(check(signed(31)), /rate-limited/);
  assert.equal(check(finalizeEvent({ kind: 0, created_at: 100, content: "{}", tags: [] }, second)), "");
  time += 60;
  assert.equal(check(signed(32)), "");
  time = 1900;
  assert.match(check(signed(33)), /blocked/);
});

test("S7 a large unrelated frame does not displace the next ordinary event", async t => {
  const server = new WebSocketServer({ host:"127.0.0.1", port:0 });
  await once(server,"listening"); t.after(() => server.close());
  server.on("connection", socket => socket.on("message", raw => {
    const [, id] = JSON.parse(raw);
    socket.send(JSON.stringify(["EVENT",id,{ content:"x".repeat(200000) }]));
    socket.send(JSON.stringify(["EVENT",id,{ id:"ordinary" }]));
    socket.send(JSON.stringify(["EOSE",id]));
  }));
  const result = await queryHiveRelay("ws://127.0.0.1:"+server.address().port, { limit: 1 });
  assert.deepEqual(result, { status:"eose", events:[{ id:"ordinary" }] });
});

test("S5/S9 room gate, environment binding and release provenance", async t => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(tmpdir()+"/relay-phase-");
  t.after(() => rm(dir,{recursive:true,force:true}));
  const helpers = process.cwd()+"/ops/hive-relay/runbook.sh";
  const env = { ...process.env, WORK:dir, TN_CONFIG:"staging.toml", TN_APP:"staging-fixture", TN_IMAGE:"release-image",
    RELAY_APP:"relay-fixture", OWN:"wss://owned.example.org", TN_HTTP:"https://example.org/" };
  const bash = code => execFileSync("bash",["-ec", 'source "$1"\n'+code,"bash",helpers],{cwd:dir, env, stdio:"pipe",encoding:"utf8"});
  await writeFile(dir+"/rooms.json", JSON.stringify([{id:"room",root}]));
  await writeFile(dir+"/rooms-api", JSON.stringify({channels:[{id:"room",rootEvent:{id:root},relays:["wss://old.example.org"]}]}));
  const curl = 'curl() { [[ "$2" == "https://example.org/api/hive/group/channels?includeArchived=true" ]] && cat "$WORK/rooms-api"; }; ';
  bash(curl+'check_reads wss://old.example.org');
  assert.throws(() => bash(curl+'check_reads wss://other.example.org'));
  await writeFile(dir+"/staging.toml",'app="staging-fixture"\n[env]\nTASKNODE_HIVE_PUBLISH_RELAYS="writes"\nTASKNODE_HIVE_READ_RELAYS="reads"\nTASKNODE_HIVE_OWN_RELAY="wss://owned.example.org"\nTASKNODE_HIVE_RELAY_APP="relay-fixture"\n');
  bash("git init -q && git add staging.toml && git -c user.name=fixture -c user.email=fixture@example.org commit -qm fixture");
  const fly = 'fly() { echo "$*" >> fly-calls; }; ';
  bash(fly+'phase writes reads; relay_deploy');
  assert.throws(() => bash(fly+'unset OWN; phase writes reads'), /private transport mapping/);
  assert.throws(() => bash(fly+'OWN=wss://wrong.example.org phase writes reads'), /private transport mapping/);
  const calls = await readFile(dir+"/fly-calls","utf8");
  assert.ok(calls.includes("deploy -a staging-fixture -c staging.toml --image release-image --strategy rolling"));
  assert.ok(calls.includes("deploy . -c ops/hive-relay/fly.toml -a relay-fixture --ha=false --no-public-ips"));
  assert.throws(() => bash(fly+'phase writes other'));
  assert.throws(() => bash(fly+'TN_APP=different phase writes reads'));
  await writeFile(dir+"/staging.toml",'app="staging-fixture"\n[env]\nTASKNODE_HIVE_PUBLISH_RELAYS="writes"\nTASKNODE_HIVE_READ_RELAYS="reads"\n');
  bash("git add staging.toml && git -c user.name=fixture -c user.email=fixture@example.org commit -qm early-unset");
  assert.throws(() => bash(fly+'phase writes reads'), /private transport mapping/);
  await writeFile(dir+"/staging.toml",'# dirty\n');
  assert.throws(() => bash(fly+'phase writes reads'));
  assert.equal(await readFile(dir+"/fly-calls","utf8"), calls);
  await writeFile(dir+"/staging.toml",'app="staging-fixture"\n[env]\n');
  bash("git add staging.toml && git -c user.name=fixture -c user.email=fixture@example.org commit -qm rollback");
  bash(fly+'phase "" ""');
});

test("S6 a transient disconnect retries the batch on a fresh connection", async t => {
  const { RelaySession } = await import("./hive-relay-session.mjs");
  const relay = new WebSocketServer({ host:"127.0.0.1",port:0 });
  await once(relay,"listening");
  t.after(() => relay.close());
  let sockets=0;
  relay.on("connection", socket => {
    const attempt = ++sockets;
    socket.once("message", raw => {
      if (attempt === 1) { socket.terminate(); return; }
      const [,sub] = JSON.parse(raw);
      socket.send(JSON.stringify(["EOSE",sub]));
    });
  });
  const session = new RelaySession("ws://127.0.0.1:"+relay.address().port);
  try { assert.equal((await session.contains([signed(1)])).size,0); }
  finally { session.close(); }
  assert.equal(sockets,2);
});

test("stored URL recovery skips bad entries and respects independent overrides", () => {
  const good = "wss://relay.example.org", bad = "wss://bad.internal";
  assert.deepEqual(hiveRelayLists([bad,good], {}).read, [good]);
  assert.deepEqual(hiveRelayLists([bad], {}).publish, []);
  assert.deepEqual(hiveRelayLists([bad], {TASKNODE_HIVE_READ_RELAYS:good,TASKNODE_HIVE_PUBLISH_RELAYS:good}).read, [good]);
});

test("expired lease and frozen relay signal temporary failure", async t => {
  const {admission} = await import("../ops/hive-relay/gateway.mjs");
  const {mkdtemp, writeFile, rm} = await import("node:fs/promises");
  const dir = await mkdtemp("/tmp/hive-lease-");
  t.after(() => rm(dir,{recursive:true,force:true}));
  await writeFile(dir+"/roster.json", JSON.stringify({until:1, authors:{}, roots:[]}));
  assert.match(admission(dir)(signed(1)), /^error: temporarily/);
  await writeFile(dir+"/frozen", "");
  assert.match(admission(dir)(signed(1)), /^error: temporarily/);
});

test("shared rejection budget survives reconnect and expires", async () => {
  const {sourceBudget} = await import("../ops/hive-relay/gateway.mjs");
  let time = 0;
  const budget = sourceBudget(() => time);
  for (let i=0; i<5; i++) budget.charge("fixture");
  assert.equal(budget.blocked("fixture"), true);
  assert.equal(budget.blocked("another"), false);
  time += 60001;
  assert.equal(budget.blocked("fixture"), false);
});

test("worker caps concurrent work and rollback skips legacy repair", async () => {
  const {publishBatch} = await import("../server/hive-group-worker.js");
  const {repairsOwnedPrimary,DEFAULT_NOSTR_RELAYS} = await import("../server/hive-relay-config.js");
  let peak=0, active=0, done=0;
  await publishBatch(Array(20).fill(0), async () => {
    peak=Math.max(peak,++active);
    await new Promise(resolve=>setImmediate(resolve));
    active--; done++;
  });
  assert.equal(done,20); assert.ok(peak<=4);
  assert.equal(repairsOwnedPrimary(DEFAULT_NOSTR_RELAYS,{TASKNODE_HIVE_PUBLISH_RELAYS:DEFAULT_NOSTR_RELAYS.join(",")}),false);
});

test("failed seed removes stale upload on entry and exit", async () => {
  const {execFileSync} = await import("node:child_process");
  const trace = execFileSync("bash", ["-c", `source ops/hive-relay/runbook.sh
    fly() { echo "$*"; [[ "$*" != *private-seed.mjs* ]]; }
    private_seed || exit 0; exit 9`], {env:{...process.env,WORK:"fixture",RELAY_APP:"fixture"},encoding:"utf8"});
  assert.equal(trace.split("rm -f /data/backup/seed.jsonl").length-1,2);
});

test("the configured public ceiling leaves capacity for private EVENT admission", async t => {
  const { publicGateway } = await import("../ops/hive-relay/gateway.mjs");
  const backend = new WebSocketServer({host:"127.0.0.1", port:0});
  await once(backend,"listening");
  backend.on("connection", ws => ws.on("message", raw => {
    const [,e] = JSON.parse(raw);
    ws.send(JSON.stringify(["OK",e.id,true,""]));
  }));
  const upstream = "ws://127.0.0.1:"+backend.address().port;
  const servers = [], clients = [];
  t.after(async () => {
    for (const ws of [...clients,...backend.clients]) ws.terminate();
    await Promise.all([...servers,backend].map(server=>new Promise(resolve=>server.close(resolve))));
  });
  const endpoint = async gateway => {
    servers.push(gateway);
    gateway.listen(0,"127.0.0.1"); await once(gateway,"listening");
    return "ws://127.0.0.1:"+gateway.address().port;
  };
  const env = { HIVE_GATEWAY_MAX_PUBLIC_CONNS: "1" };
  const publicUrl = await endpoint(publicGateway({ upstream, env, check: () => "invalid: signature" }));
  const reserved = await endpoint(publicGateway({ upstream, env, writeOnly: true,
    check: (event, repair) => repair && event.id === "fixture" ? "" : "blocked: fixture" }));
  const reader = new WebSocket(publicUrl); clients.push(reader); await once(reader,"open");
  const extra = new WebSocket(publicUrl);
  clients.push(extra);
  await assert.rejects(once(extra, "open"), /429/);
  assert.equal(await publishHiveEvent({id:"fixture"},[reserved]),reserved);
  const closed = once(reader,"close",{signal:AbortSignal.timeout(2000)});
  reader.send(JSON.stringify(["EVENT",{id:"fixture"}]));
  await closed;
});

test("invalid configured public connection ceilings fail at startup", async () => {
  const { publicGateway } = await import("../ops/hive-relay/gateway.mjs");
  for (const limit of ["0", "385", "", "1.5", "abc"]) {
    assert.throws(() => publicGateway({ env: { HIVE_GATEWAY_MAX_PUBLIC_CONNS: limit } }), /invalid_public_connection_limit/);
  }
});

test("private socket mapping preserves public receipts and public query DNS policy", async () => {
  const origin = "wss://owned.example.org";
  const prior = [process.env.TASKNODE_HIVE_OWN_RELAY,process.env.TASKNODE_HIVE_RELAY_APP];
  process.env.TASKNODE_HIVE_OWN_RELAY=origin;
  process.env.TASKNODE_HIVE_RELAY_APP="relay-fixture";
  const transports=[];
  class Socket extends EventEmitter {
    constructor(url) { super(); transports.push(url); queueMicrotask(()=>this.emit("open")); }
    send(raw) {
      const [op, item] = JSON.parse(raw);
      this.emit("message",JSON.stringify(op==="EVENT" ? ["OK",item.id,true] : ["EOSE",item]));
    }
    close() {}
  }
  try {
    let receipt;
    await publishHiveEvent({id:"fixture"},[origin],{WebSocketImpl:Socket,onResult:url=>{receipt=url;}});
    assert.equal(receipt,origin);
    await queryHiveRelay(origin,{limit:1},{WebSocketImpl:Socket});
    assert.deepEqual(transports,["ws://relay-fixture.internal:8082",origin]);
    assert.equal((await queryHiveRelay("ws://localhost:8082",{limit:1})).status,"unavailable");
  } finally {
    for (const [i,k] of ["TASKNODE_HIVE_OWN_RELAY","TASKNODE_HIVE_RELAY_APP"].entries()) {
      if (prior[i]===undefined) delete process.env[k]; else process.env[k]=prior[i];
    }
  }
});

test("a reader that misses two heartbeat replies releases its slot", async t => {
  const { publicGateway } = await import("../ops/hive-relay/gateway.mjs");
  const backend = new WebSocketServer({host:"127.0.0.1",port:0});
  await once(backend,"listening");
  const gateway = publicGateway({upstream:"ws://127.0.0.1:"+backend.address().port,check:()=>""});
  gateway.listen(0,"127.0.0.1"); await once(gateway,"listening");
  const upstream = once(backend,"connection");
  const client = new WebSocket("ws://127.0.0.1:"+gateway.address().port,{autoPong:false});
  t.after(async () => {
    client.terminate();
    for (const ws of backend.clients) ws.terminate();
    await Promise.all([gateway,backend].map(s=>new Promise(resolve=>s.close(resolve))));
  });
  await once(client,"open");
  const [peer] = await upstream;
  const signal = AbortSignal.timeout(3000);
  for (let i=0;i<2;i++) {
    const ping = once(client,"ping",{signal});
    peer.ping();
    await ping;
  }
  const closed = once(client,"close",{signal});
  peer.ping(); await closed;
});

test("public room refusals count as policy denials while private sends can wait for refresh", async t => {
  const { admission } = await import("../ops/hive-relay/gateway.mjs");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const directory = await mkdtemp("/tmp/hive-room-");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const reply = signed(1);
  await writeFile(directory + "/roster.json", JSON.stringify({ until: 200, roots: [], authors: { [reply.pubkey]: 200 } }));
  const check = admission(directory, () => 100000);
  assert.equal(check(reply), "blocked: room");
  assert.match(check(reply, true), /^error: temporarily/);
});

test("subscription controls have independent rolling minutes and validate CLOSE before forwarding", async () => {
  const { subscriptionAllowance } = await import("../ops/hive-relay/gateway.mjs");
  const unicode = subscriptionAllowance();
  assert.ok(unicode(["CLOSE", "🌍".repeat(64)]));
  assert.ok(unicode(["REQ", "é".repeat(64), {}]));
  assert.equal(unicode(["CLOSE", "🌍".repeat(65)]), false);
  let time = 0;
  const allow = subscriptionAllowance(() => time);
  for (const frame of [["CLOSE"], ["CLOSE", ""], ["CLOSE", 1], ["CLOSE", "x", {}], ["CLOSE", "x".repeat(65)]]) {
    assert.equal(allow(frame), false);
  }
  for (let i = 0; i < 60; i++) assert.equal(allow(["REQ", "room", {}], 8192), true);
  assert.equal(allow(["REQ", "room", {}]), "limited");
  for (let i = 0; i < 120; i++) assert.equal(allow(["CLOSE", "room"]), true);
  assert.equal(allow(["CLOSE", "room"]), "limited");
  time = 60000;
  assert.equal(allow(["REQ", "room", {}], 8193), false);
  assert.equal(allow(["REQ", "room", ...Array(9).fill({})]), false);
  assert.equal(allow(["REQ", "room", {}], 8192), true);
  assert.equal(allow(["CLOSE", "room"]), true);
});

test("one network bucket covers a public IPv6 prefix and mapped IPv4 has its IPv4 allowance", async () => {
  const { sourceBucket } = await import("../ops/hive-relay/gateway.mjs");
  const bucket = sourceBucket("2001:db8:0:3::1");
  assert.equal(sourceBucket("2001:0DB8:0000:3:7:6:5:4"), bucket);
  assert.notEqual(sourceBucket("2001:db8:0:4::1"), bucket);
  assert.equal(sourceBucket("2001::1:2"), sourceBucket("2001:0:0:0:f::1"));
  assert.equal(sourceBucket("::ffff:c000:201"), sourceBucket("192.0.2.1"));
  assert.notEqual(sourceBucket("192.0.2.2"), sourceBucket("192.0.2.1"));
  assert.equal(sourceBucket("invalid"), null);
});

test("a single private publisher can use the reserved connection ceiling", async t => {
  const { publicGateway } = await import("../ops/hive-relay/gateway.mjs");
  const storage = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(storage, "listening");
  const gateway = publicGateway({ upstream: "ws://127.0.0.1:" + storage.address().port, writeOnly: true, maxConnections: 17 });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const url = "ws://127.0.0.1:" + gateway.address().port;
  const clients = [];
  t.after(async () => {
    for (const ws of [...clients, ...storage.clients]) ws.terminate();
    await Promise.all([gateway, storage].map(server => new Promise(resolve => server.close(resolve))));
  });
  for (let i = 0; i < 17; i++) {
    const ws = new WebSocket(url);
    clients.push(ws);
    await once(ws, "open");
  }
  await assert.rejects(once(new WebSocket(url), "open"), /429/);
});

test("rollback drain discards partial files and preserves the previous completed export on failure", async t => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtemp, writeFile, rm, access } = await import("node:fs/promises");
  const dir = await mkdtemp("/tmp/hive-drain-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(dir + "/owned.next", "partial");
  await writeFile(dir + "/owned.jsonl", "previous");
  const run = fail => execFileSync("bash", ["-ec", `source ops/hive-relay/runbook.sh
    fly() {
      case "$*" in
        *'rm -f /data/backup/owned.jsonl'*) rm -f "$WORK/remote" ;;
        *'database.sh drain'*) echo complete > "$WORK/remote" ;;
        *'sftp get'*) test ! -e "$WORK/owned.next" || return 20
          if [[ $FAIL = yes ]]; then touch "$WORK/owned.next"; return 21; fi
          cp "$WORK/remote" "$WORK/owned.next" ;;
      esac
    }
    drain_owned`], { env: { ...process.env, WORK: dir, RELAY_APP: "fixture", RELAY_MACHINE: "fixture", FAIL: fail } });
  assert.throws(() => run("yes"), error => error.status === 21);
  await assert.rejects(access(dir + "/remote"), { code: "ENOENT" });
  await assert.rejects(access(dir + "/owned.next"), { code: "ENOENT" });
  assert.equal(await readFile(dir + "/owned.jsonl", "utf8"), "previous");
  run("no");
  assert.equal(await readFile(dir + "/owned.jsonl", "utf8"), "complete\n");
  await assert.rejects(access(dir + "/remote"), { code: "ENOENT" });
});

test("the documented heartbeat accepts a fresh symlink and ages out its target", async t => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtemp, writeFile, rm, symlink, utimes } = await import("node:fs/promises");
  const dir = await mkdtemp("/tmp/hive-heartbeat-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const line = (await file("RUNBOOK.md")).split("\n").find(line => line.includes("find ") && line.includes("last-success"));
  const command = line.slice(line.indexOf("test -n")).replace("/monitor/hive/last-success", '"$WORK/link"');
  const probe = () => execFileSync("bash", ["-c", command], { env: { ...process.env, WORK: dir } });
  await writeFile(dir + "/target", "");
  await symlink(dir + "/target", dir + "/link");
  probe();
  await utimes(dir + "/target", 1, 1);
  assert.throws(probe);
  await rm(dir + "/target");
  assert.throws(probe);
});

test("default transport and routing require no relay application", async () => {
  const { DEFAULT_NOSTR_RELAYS, ownedWriteTransport, repairsOwnedPrimary, requiresHiveApproval } = await import("../server/hive-relay-config.js");
  const { read, publish } = hiveRelayLists(undefined, {});
  assert.deepEqual(read, DEFAULT_NOSTR_RELAYS);
  assert.deepEqual(publish, DEFAULT_NOSTR_RELAYS);
  assert.equal(ownedWriteTransport({}), null);
  assert.equal(repairsOwnedPrimary(publish, {}), false);
  assert.equal(requiresHiveApproval(publish, {}), false);
});

test("gateway forwards an ordinary unsubscribe and closes an invalid one locally", async t => {
  const { publicGateway } = await import("../ops/hive-relay/gateway.mjs");
  const storage = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(storage, "listening");
  const forwarded = [];
  storage.on("connection", ws => ws.on("message", data => {
    forwarded.push(JSON.parse(data));
    ws.send("[]");
  }));
  const gateway = publicGateway({ upstream: "ws://127.0.0.1:" + storage.address().port });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const ws = new WebSocket("ws://127.0.0.1:" + gateway.address().port);
  t.after(async () => {
    ws.terminate();
    for (const peer of storage.clients) peer.terminate();
    await Promise.all([gateway, storage].map(server => new Promise(resolve => server.close(resolve))));
  });
  await once(ws, "open");
  const received = once(ws, "message", {signal:AbortSignal.timeout(2000)});
  ws.send(JSON.stringify(["CLOSE","room"]));
  await received;
  const closed = once(ws, "close", {signal:AbortSignal.timeout(2000)});
  ws.send(JSON.stringify(["CLOSE","x".repeat(65)]));
  await closed;
  assert.deepEqual(forwarded, [["CLOSE","room"]]);
});

test("successive inventory batches fit the public REQ allowance", async t => {
  const { RelaySession } = await import("./hive-relay-session.mjs");
  const relay = new WebSocketServer({ host:"127.0.0.1", port:0 });
  await once(relay,"listening");
  const session = new RelaySession("ws://127.0.0.1:" + relay.address().port);
  t.after(() => { session.close(); relay.close(); });
  const control = [];
  relay.on("connection", socket => socket.on("message", raw => {
    const [type, id] = JSON.parse(raw);
    control.push({type, time:performance.now()});
    if (type === "REQ") socket.send(JSON.stringify(["EOSE",id]));
  }));
  await session.contains([signed(1)]);
  await session.contains([signed(2)]);
  assert.deepEqual(control.slice(0,3).map(item=>item.type), ["REQ","CLOSE","REQ"]);
  assert.ok(control[2].time - control[1].time >= 1000);
});

async function flyGatewayFixture(t, check) {
  const { publicGateway } = await import("../ops/hive-relay/gateway.mjs");
  const backend = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(backend, "listening");
  backend.on("connection", ws => ws.on("message", raw => {
    const [type, value] = JSON.parse(raw);
    if (type === "REQ") ws.send(JSON.stringify(["EOSE", value]));
    if (type === "EVENT") ws.send(JSON.stringify(["OK", value.id, true, ""]));
  }));
  const server = publicGateway({ behindFly: true, check, upstream: "ws://127.0.0.1:" + backend.address().port });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const clients = [];
  t.after(async () => {
    for (const ws of [...clients, ...backend.clients]) if (ws.readyState === WebSocket.OPEN) ws.terminate();
    await Promise.all([server, backend].map(s => new Promise(resolve => s.close(resolve))));
  });
  return async address => {
    const ws = new WebSocket("ws://127.0.0.1:" + server.address().port, { headers: { "fly-client-ip": address } });
    clients.push(ws);
    await once(ws, "open");
    return ws;
  };
}

async function response(ws, frame) {
  const result = once(ws, "message", { signal: AbortSignal.timeout(2000) });
  ws.send(JSON.stringify(frame));
  return JSON.parse((await result)[0]);
}

test("the 65th public connection from one source in a minute is refused after earlier sockets close", async t => {
  const connect = await flyGatewayFixture(t, () => "");
  for (let i = 0; i < 64; i++) {
    const ws = await connect("192.0.2.1");
    const closed = once(ws, "close");
    ws.close();
    await closed;
  }
  await assert.rejects(connect("192.0.2.1"), /429/);
  await connect("192.0.2.2");
});

test("a source shares 240 public requests across sockets in one minute", async t => {
  const connect = await flyGatewayFixture(t, () => "");
  for (let i = 0; i < 4; i++) {
    const ws = await connect("192.0.2.1");
    for (let j = 0; j < 60; j++) {
      assert.deepEqual(await response(ws, ["REQ", "room", {}]), ["EOSE", "room"]);
    }
  }
  const same = await connect("192.0.2.1");
  assert.deepEqual(await response(same, ["REQ", "room", {}]), ["CLOSED", "room", "rate-limited: subscriptions"]);
  const other = await connect("192.0.2.2");
  assert.deepEqual(await response(other, ["REQ", "room", {}]), ["EOSE", "room"]);
});

test("private storage starts each read and write without public pacing", async () => {
  const { RelaySession } = await import("./hive-relay-session.mjs");
  const session = new RelaySession("ws://127.0.0.1:8081");
  const frames = [];
  session.socket = { send: () => {} };
  session.exchange = async ([type]) => { frames.push(type); };
  const filter = { limit: 1 }, event = { id: "fixture" };
  await session.read(filter);
  const read = session.read(filter);
  assert.deepEqual(frames, ["REQ", "REQ"], "a storage read starts before yielding to a pacing timer");
  await read;
  await session.publish(event);
  const write = session.publish(event);
  assert.deepEqual(frames, ["REQ", "REQ", "EVENT", "EVENT"], "a storage write starts before yielding to a pacing timer");
  await write;
});

test("the Fly listener shares IPv6 prefix and mapped IPv4 connection limits", async t => {
  const connect = await flyGatewayFixture(t, () => "");
  for (let i = 1; i <= 16; i++) {
    await connect("2001:db8:1:2::" + i);
    await connect(i % 2 ? "203.0.113.5" : "::ffff:203.0.113.5");
  }
  await assert.rejects(connect("2001:db8:1:2::17"), /429/);
  await assert.rejects(connect("::ffff:203.0.113.5"), /429/);
  await connect("2001:db8:1:3::1");
});

test("policy denials stay with the socket and a restored lease works immediately", async t => {
  let frozen = false;
  const connect = await flyGatewayFixture(t, e => frozen ? "error: temporarily frozen" : e.id === "member" ? "" : "blocked: roster");
  const member = await connect("2001:db8:1:2::1"), neighbor = await connect("2001:db8:1:2::2");
  assert.deepEqual(await response(member, ["REQ","live",{}]), ["EOSE","live"]);
  const write = (ws,id) => response(ws, ["EVENT",{id}]);
  for (let i = 0; i < 5; i++) assert.equal((await write(neighbor,"other"))[3], "blocked: roster");
  assert.match((await write(neighbor,"other"))[3], /^rate-limited:/);
  assert.equal((await write(member,"member"))[2], true);
  frozen = true;
  for (let i = 0; i < 6; i++) assert.equal((await write(member,"member"))[3], "error: temporarily frozen");
  frozen = false;
  assert.equal((await write(member,"member"))[2], true);
});

test("the mapped IPv4 listener uses the same signature budget across reconnects", async t => {
  const connect = await flyGatewayFixture(t, event => event.id === "refused" ? "invalid: signature" : "");
  for (let i = 0; i < 5; i++) {
    const ws = await connect("203.0.113.5");
    const closed = once(ws, "close", { signal: AbortSignal.timeout(2000) });
    ws.send(JSON.stringify(["EVENT",{id:"refused"}]));
    await closed;
  }
  const alias = await connect("::ffff:203.0.113.5");
  assert.match((await response(alias, ["EVENT",{id:"member"}]))[3], /^rate-limited:/);
  assert.deepEqual(await response(alias, ["REQ","read",{}]), ["EOSE","read"]);
  const separate = await connect("203.0.113.6");
  assert.equal((await response(separate, ["EVENT",{id:"member"}]))[2], true);
});

test("sixty public queries can close independently and the fourth excess query disconnects", async t => {
  const connect = await flyGatewayFixture(t, () => "");
  const ws = await connect("192.0.2.9");
  for (let i = 0; i < 60; i++) {
    const id = String(i);
    assert.deepEqual(await response(ws, ["REQ",id,{}]), ["EOSE",id]);
    if (i) ws.send(JSON.stringify(["CLOSE",id]));
  }
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await response(ws, ["REQ","extra",{}]), ["CLOSED","extra","rate-limited: subscriptions"]);
  }
  assert.equal((await response(ws, ["EVENT",{id:"member"}]))[2], true);
  const outcome = Promise.race([
    once(ws, "close", { signal: AbortSignal.timeout(2000) }).then(() => "disconnect"),
    once(ws, "message").then(([raw]) => JSON.parse(raw)),
  ]);
  ws.send(JSON.stringify(["REQ", "fourth", {}]));
  assert.equal(await outcome, "disconnect");
});
