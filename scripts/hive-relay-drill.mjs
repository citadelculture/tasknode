// Run with a locally built relay image. Uses only disposable Docker volumes and loopback ports.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import WebSocket from "ws";
import { checkHiveRelay } from "../server/hive-group-relay.js";

const image = process.argv[2];
if (!image) throw new Error("expected local Docker image tag");
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 90000 }).trim();
const dir = mkdtempSync(join(tmpdir(), "hive-drill-"));
const name = "hive-drill-" + randomUUID().slice(0, 8);
const containers = [], volumes = [];
const key = generateSecretKey(), member = generateSecretKey(), former = generateSecretKey();
const board = getPublicKey(key), author = getPublicKey(member);
const now = Math.floor(Date.now() / 1000);
const sign = (who, kind, content, tags = [], time = now) => finalizeEvent({ kind, content, tags, created_at: time }, who);
const root = sign(key, 1, "Room", [["t", "tasknode-hive"]]);
const profile = sign(key, 0, "{}");
const post = (who, body) => sign(who, 1, body, [["e",root.id,"","root"]]);
const history = [root, profile, ...Array.from({ length: 5 }, (_, i) => post(former, "Historic " + i))];
const lines = events => events.map(e => JSON.stringify(e)).join("\n") + "\n";
const path = (file, body) => { const p = join(dir,file); writeFileSync(p,body, { mode: 0o644 }); return p; };
const ops = (mode, relay, manifest) => JSON.parse(execFileSync(process.execPath, ["scripts/hive-relay-ops.mjs", mode, relay], {
  input: manifest, encoding: "utf8", stdio: ["pipe","pipe","pipe"],
}));
async function ready(url) {
  for (let i = 0; i < 60; i++) { if ((await checkHiveRelay(url, { timeoutMs: 300 })).ok) return; await delay(250); }
  throw new Error("relay_startup_timeout");
}
const address = container => "ws://" + docker("port",container,"8080").split("\n")[0];
async function restart(relay) {
  docker("restart",relay.container); relay.url = address(relay.container); await ready(relay.url);
}
async function boot(suffix, restoreFrom, port = "") {
  const container = name + "-" + suffix, volume = container + "-data";
  docker("volume","create",volume); volumes.push(volume);
  if (restoreFrom) {
    docker("run","--pull=never","--rm","--network=none","-e","HIVE_RELAY_OFFLINE_RESTORE=true",
      "-v",volume+":/data","-v",restoreFrom+":/restore.db:ro","--entrypoint","sh",image,"-ec",
      "mkdir -p /data/backup && cp /restore.db /data/backup/restore.db && /opt/hive/database.sh restore");
  }
  docker("run","--pull=never","-d","--name",container,"-e","HIVE_RELAY_READ_ONLY="+Boolean(restoreFrom),
    "-p","127.0.0.1:"+port+":8080","-v",volume+":/data",image);
  containers.push(container);
  const url = address(container);
  await ready(url);
  return { container, url };
}
function lease(relay, writers) {
  const until = Math.floor(Date.now()/1000) + 600;
  const data = { board, until, roots: [root.id], authors: Object.fromEntries(writers.map(pub => [pub, until])) };
  docker("cp",path("lease.json", JSON.stringify(data)),relay.container+":/data/policy/next.json");
  docker("exec",relay.container,"mv","/data/policy/next.json","/data/policy/roster.json");
}
async function socketFor(url) {
  const socket = new WebSocket(url, { handshakeTimeout: 3000 });
  await once(socket,"open");
  return socket;
}
async function ack(socket, event) {
  const response = once(socket,"message",{ signal: AbortSignal.timeout(10000) });
  socket.send(JSON.stringify(["EVENT",event]));
  const [,id,accepted,reason] = JSON.parse((await response)[0]);
  assert.equal(id,event.id); return { accepted, reason };
}

try {
  const owned = await boot("owned");
  let socket = await socketFor(owned.url);
  assert.equal((await ack(socket,post(member,"No lease"))).accepted,false);
  const http = owned.url.replace("ws:", "http:");
  assert.equal((await fetch(http+"/metrics")).status,404);
  const info = await (await fetch(http+"/", { headers:{ Accept:"application/nostr+json" } })).json();
  assert.equal(info.version,"0.10.0"); assert.equal(info.limitation.restricted_writes,true);
  assert.throws(() => ops("verify",owned.url,lines(history)));
  const seed = path("seed.jsonl",lines(history));
  const privateSeed = target => {
    docker("cp",seed,target.container+":/data/backup/seed.jsonl");
    docker("exec","-u","appuser",target.container,"node","/opt/hive/ops/hive-relay/private-seed.mjs");
  };
  privateSeed(owned);
  assert.equal(ops("verify",owned.url,lines(history)).checked,7);
  lease(owned,[board,author]);
  const active = post(member,"First live post");
  assert.equal((await ack(socket,active)).accepted,true);
  lease(owned,[board]);
  assert.equal((await ack(socket,post(member,"Removed"))).accepted,false);
  privateSeed(owned);
  assert.equal((await ack(socket,post(former,"Still removed"))).accepted,false);
  assert.equal((await ack(socket,sign(key,1059,"fixture"))).accepted,false);
  const newer = sign(key,0,'{"name":"Board"}',[],now+1);
  assert.equal((await ack(socket,newer)).accepted,true);
  assert.equal(ops("copy",owned.url,lines(history)).copied,0);
  socket.terminate();
  await restart(owned);
  assert.equal(ops("verify",owned.url,lines([...history,active])).checked,8);
  docker("exec",owned.container,"/opt/hive/database.sh","backup");
  const backup = join(dir,"backup.db");
  docker("cp",owned.container+":/data/backup/hive.db",backup);
  docker("exec",owned.container,"/opt/hive/database.sh","cleanup");
  assert.equal(execFileSync("sqlite3",["-readonly",backup,"PRAGMA integrity_check"],{encoding:"utf8"}).trim(),"ok");
  const afterRestart = await socketFor(owned.url);
  assert.equal((await ack(afterRestart,sign(key,0,"{}",[["expiration","4000000000"]]))).accepted,false);
  afterRestart.terminate();
  const restoreStarted = performance.now();
  docker("stop",owned.container);
  const restored = await boot("restore",backup,new URL(owned.url).port);
  assert.equal(restored.url, owned.url);
  lease(restored,[board,author]);
  docker("exec",restored.container,"/opt/hive/database.sh","integrity");
  assert.equal(ops("verify",restored.url,lines([...history,active])).checked,8);
  const reader = await socketFor(restored.url);
  assert.equal((await ack(reader,post(member,"Fenced during recovery"))).accepted,false);
  reader.terminate();
  const restoreSeconds = Number(((performance.now() - restoreStarted) / 1000).toFixed(2));
  docker("stop",restored.container);
  docker("start",owned.container);
  owned.url = address(owned.container);
  await ready(owned.url);
  // No permission change or restart on the public relay is required to replay old signatures.
  lease(owned,[board,author]);
  const legacy = [await boot("legacy-a"),await boot("legacy-b")];
  for (const relay of legacy) { privateSeed(relay); lease(relay,[board,author]); }
  const common = post(member,"Dual write");
  for (const relay of [owned,...legacy]) assert.equal(ops("copy",relay.url,lines([common])).copied,1);
  socket = await socketFor(owned.url);
  const direct = post(member,"Direct, outside the Postgres fixture");
  assert.equal((await ack(socket,direct)).accepted,true);
  docker("exec",owned.container,"touch","/data/policy/frozen");
  assert.equal((await ack(socket,post(member,"After fence"))).accepted,false);
  socket.terminate();
  await restart(owned);
  const drain = docker("exec",owned.container,"/opt/hive/database.sh","drain");
  assert.ok(drain.split("\n").map(line => JSON.parse(line).id).includes(direct.id));
  for (const relay of legacy) {
    assert.throws(() => ops("verify",relay.url,lines([direct])));
    ops("copy",relay.url,drain);
    assert.equal(ops("verify",relay.url,drain).failed,0);
  }
  console.log(JSON.stringify({ history:7, verifiedAfterRestore:8, backupBytes:statSync(backup).size, restoreSeconds, rollbackTargets:2, drained:drain.split("\n").length }));
} finally {
  for (const c of containers.reverse()) docker("rm","-f",c);
  for (const v of volumes) docker("volume","rm",v);
  rmSync(dir,{recursive:true,force:true});
}
