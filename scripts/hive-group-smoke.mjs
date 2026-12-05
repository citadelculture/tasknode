import { getOrCreateEmailAccount, getOrCreateProviderAccount } from "../server/repositories/accounts.js";
import { resolveOrCreateWalletLoginAccount } from "../server/repositories/wallet-accounts.js";
import { setAccountHiveHandle, setAccountProfileVisibility } from "../server/repositories/account-profiles.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { spawn } from "node:child_process";
import { WebSocketServer } from "ws";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import { npubEncode } from "nostr-tools/nip19";
import { query, closePool, transactionCommand } from "../server/db/pool.js";
import { migrateDatabase } from "../server/db/migrate.js";
import { createHiveGroupEvent, validateHiveGroupEvent, hiveMentions, mergeHiveGroupMessages } from "../shared/hive-group.js";
import { publishHiveEvent, fetchHiveRelayEvents } from "../server/hive-group-relay.js";
import { decideHiveGroupParticipation, composeHiveGroupReply, validateHiveGroupDecision } from "../server/hive-group-provider.js";
import { INFERENCE_MODELS } from "../server/inference.js";
import { ensureHiveGroupChannel, hiveGroupMembers, markHiveGroupDelivered, listHiveGroupMessages, claimHiveGroupBot, finishHiveGroupBot, listHiveGroupEscalations, hiveGroupUnread, markHiveGroupRead } from "../server/repositories/hive-group.js";
import { runHiveGroupWorkerOnce, runHiveGroupBotOnce } from "../server/hive-group-worker.js";
import { handleHiveGroupRoute } from "../server/hive-group-routes.js";
import { routeBodyPolicyForRequest, routePolicyForPath } from "../server/route-policies.js";
import { validateJsonDocument } from "../server/request-validation.js";
import { executeBoardAgentCommand } from "../server/board-agent-routes.js";
import { dispatchBoardAgent } from "../server/board-agent-dispatch.js";
import { computeBoardDuties } from "./bm/lib.mjs";
import { dutyId, openAgentRound, recordDutyResult } from "../server/board-agent-rounds.js";

assert.equal(new URL(process.env.DATABASE_URL).pathname, "/tasknode_hive_20260906", "Use only the disposable Hive fixture database");
process.env.NODE_ENV = "test";
process.env.TASKNODE_HIVE_NOSTR_SECRET_KEY = randomBytes(32).toString("hex");
const board = "board_pf_terminal", otherBoard = "board_capital_markets";
const waitDecision = { respond: false, escalate: false, board_id: "", source_event_id: "", escalation_summary: "", reply_brief: "" };
const wire = value => JSON.parse(JSON.stringify(value));
const relay = new WebSocketServer({ port: 0 });
await new Promise(resolve => relay.once("listening", resolve));
const relayUrl = `ws://127.0.0.1:${relay.address().port}`;
const refusingRelay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
await new Promise(resolve => refusingRelay.once("listening", resolve));
const refusingUrl = `ws://127.0.0.1:${refusingRelay.address().port}`;
refusingRelay.on("connection", socket => socket.on("message", raw => {
  const [type, item] = JSON.parse(String(raw));
  if (type === "EVENT") socket.send(JSON.stringify(["OK", item.id, false, "blocked: fixture"]));
}));
const received = new Map();
let rejectPublications = false;
relay.on("connection", socket => socket.on("message", raw => {
  const [type, item, filter] = JSON.parse(String(raw));
  if (type === "EVENT") {
    socket.send("null"); socket.send("{}"); // Malformed protocol frames must not crash delivery.
    if (!rejectPublications) received.set(item.id, item);
    socket.send(JSON.stringify(["OK", item.id, !rejectPublications, rejectPublications ? "blocked: fixture outage" : ""]));
  }
  if (type === "REQ") {
    socket.send("null"); socket.send("{}");
    for (const event of received.values()) {
      if (filter.ids?.includes(event.id) || (event.kind === 1 && event.tags.some(tag => tag[0] === "e" && filter["#e"]?.includes(tag[1])))) {
        socket.send(JSON.stringify(["EVENT", item, event]));
      }
    }
    socket.send(JSON.stringify(["EOSE", item]));
  }
}));
const members = ["elm", "lichen"].map(handle => { const key = randomBytes(32); return { handle, key, pubkey: getPublicKey(key), accountId: `hive_fixture_${handle}` }; });
let channel;
const event = (member, content, options = {}) => wire(createHiveGroupEvent({ privateKey: member.key, rootId: channel.root_event.id, relay: relayUrl, content, ...options }));
const reopenBot = () => query("UPDATE hive_group_channels SET bot_next_at=now(),bot_claim='',bot_lease_until=NULL");
async function route(accountId, method, path, body) {
  let response;
  const url = new URL(path, "https://fixture.invalid");
  const contract = routeBodyPolicyForRequest({ pathname: url.pathname, method });
  await handleHiveGroupRoute({ req: { method }, res: {}, url, session: accountId ? { accountId } : null,
    json: (_, status, body) => { response = { status, body }; }, readJson: async () => { if (contract) validateJsonDocument(body, contract.schema); return body; } });
  return response;
}
try {
  await migrateDatabase();
  // This explicitly named disposable integration DB retains identities across runs.
  await query("TRUNCATE hive_group_channels CASCADE");
  await query("TRUNCATE hive_relay_approvals, hive_relay_publish_results");
  const fixtureAccounts = (await query("SELECT account_id FROM app_accounts WHERE hive_handle=ANY($1)", [["elm","lichen","cedar","alder"]])).rows.map(r => r.account_id);
  await query("DELETE FROM account_nostr_identities WHERE account_id=ANY($1)", [fixtureAccounts]);
  await query("DELETE FROM account_linked_wallets WHERE account_id=ANY($1)", [fixtureAccounts]);
  await query("DELETE FROM recommended_connection_profiles WHERE account_id='recovered-fixture'");
  channel = await ensureHiveGroupChannel();
  await query("UPDATE hive_group_channels SET relays=$1::jsonb", [JSON.stringify([relayUrl])]);
  channel.relays = [relayUrl];
  for (const member of members) {
    const account = member === members[0]
      ? (await resolveOrCreateWalletLoginAccount({ address: "rFixtureelm" })).account
      : await getOrCreateEmailAccount({ email: "private_context_canary@example.invalid", canonicalEmail: "private_context_canary@example.invalid" });
    member.accountId = account.id;
    assert.ok((await setAccountHiveHandle({ accountId: account.id, handle: member.handle })).ok);
    await query("INSERT INTO account_linked_wallets(account_id,wallet_address) VALUES($1,$2)", [member.accountId, `rFixture${member.handle}`]);
    await query("INSERT INTO account_nostr_identities(account_id,nostr_pubkey_hex,npub,source_wallet_address,wallet_proof,visibility,expires_at) VALUES($1,$2,$3,$4,'{}'::jsonb,'public',now()+interval '1 day')",
      [member.accountId, member.pubkey, npubEncode(member.pubkey), `rFixture${member.handle}`]);
  }
  assert.equal((await hiveGroupMembers()).length, 3);
  assert.equal((await ensureHiveGroupChannel()).root_event.id, channel.root_event.id, "restarts keep the same public thread");
  await assert.rejects(ensureHiveGroupChannel({ ...process.env, TASKNODE_HIVE_NOSTR_SECRET_KEY: randomBytes(32).toString("hex") }), { message: "hive_group_bot_identity_changed" });
  await runHiveGroupWorkerOnce({ deps: { decide: async () => { throw new Error("No new member messages, so no model call"); } } });
  channel.published_at = new Date();
  const receipt = async id => (await query("SELECT * FROM hive_relay_publish_results WHERE event_id=$1 AND relay_url=$2", [id, relayUrl])).rows[0];
  assert.equal(await receipt(channel.metadata_event.id), undefined);
  assert.equal(await receipt(channel.root_event.id), undefined);
  assert.ok(received.has(channel.root_event.id)); assert.ok(received.has(channel.metadata_event.id));
  const replications = [];
  class DelayedRelaySocket extends EventEmitter {
    constructor(url) { super(); this.url=url; this.closed=false; setTimeout(() => { if (!this.closed) this.emit("open"); }, url === "fast" ? 1 : 40); }
    send(raw) { const event=JSON.parse(raw)[1]; replications.push(this.url); this.emit("message", JSON.stringify(["OK",event.id,true,""])); }
    close() { this.closed=true; this.emit("close"); }
  }
  assert.equal(await publishHiveEvent(channel.root_event,["fast","slow"],{WebSocketImpl:DelayedRelaySocket}),"fast");
  assert.deepEqual(replications,["fast"],"a slow relay must not delay send acknowledgement");
  await new Promise(resolve=>setTimeout(resolve,60));
  assert.deepEqual(replications,["fast","slow"],"first ACK must not cancel replication to slower relays");
  assert.equal(routePolicyForPath("/api/hive/group/messages").auth, "session");
  assert.equal((await route("", "POST", "/api/hive/group/messages", {})).status, 401);
  const first = event(members[0], "Hello @lichen. An email user@lichen should not tag anyone.");
  assert.deepEqual(hiveMentions(first.content, members).map(item => item.member.handle), ["lichen"]);
  validateHiveGroupEvent(first, { rootId: channel.root_event.id, authorPubkey: members[0].pubkey });
  assert.throws(() => validateHiveGroupEvent({ ...first, sig: "0".repeat(128) }, { rootId: channel.root_event.id }));
  assert.throws(() => validateHiveGroupEvent(first, { rootId: "a".repeat(64) }));
  assert.throws(() => validateHiveGroupEvent(first, { rootId: channel.root_event.id, authorPubkey: members[1].pubkey }));
  assert.equal((await route(members[1].accountId, "POST", "/api/hive/group/messages", { event: first })).status, 400);
  await query("UPDATE hive_group_channels SET relays=$1::jsonb WHERE id=$2", [JSON.stringify([refusingUrl, relayUrl]), channel.id]);
  const accepted = await route(members[0].accountId, "POST", "/api/hive/group/messages", { event: first });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.message.delivery, "delivered");
  assert.equal((await query("SELECT count(*)::int n FROM hive_relay_publish_results")).rows[0].n, 0);
  await query("UPDATE hive_group_channels SET relays=$1::jsonb WHERE id=$2", [JSON.stringify([relayUrl]), channel.id]);
  const repeated = await route(members[0].accountId, "POST", "/api/hive/group/messages", { event: first });
  assert.equal(repeated.body.message.id, first.id);
  assert.equal((await query("SELECT count(*)::int n FROM hive_group_messages")).rows[0].n, 1);
  assert.equal((await fetchHiveRelayEvents({ rootId: channel.root_event.id, relays: [relayUrl] })).length, 1);
  assert.equal((await route(members[1].accountId, "GET", "/api/hive/group")).body.messages[0].id, first.id);
  assert.equal((await route("", "GET", "/api/hive/group")).body.messages[0].id, first.id, "public read does not require wallet unlock");
  assert.equal(await hiveGroupUnread(members[1].accountId), 1);
  await markHiveGroupRead(members[1].accountId, accepted.body.message.sequence);
  assert.equal(await hiveGroupUnread(members[1].accountId), 0);
  assert.equal((await query("SELECT count(*)::int n FROM hive_group_bot_runs")).rows[0].n, 0, "sending never invokes the model");

  const claims = await Promise.all(Array.from({ length: 10 }, () => claimHiveGroupBot()));
  assert.equal(claims.filter(Boolean).length, 1, "only one process may classify the batch");
  await finishHiveGroupBot({ claim: claims.find(Boolean), through: accepted.body.message.sequence, decision: waitDecision, decisionModel: "fixture-flash" });
  assert.equal(await claimHiveGroupBot(), null);
  rejectPublications = true;
  const pending = event(members[0], "This waits for relay delivery.");
  const queued = await route(members[0].accountId, "POST", "/api/hive/group/messages", { event: pending });
  assert.equal(await receipt(pending.id), undefined);
  assert.equal(queued.status, 202); assert.equal(queued.body.message.sequence, 0);
  assert.equal((await route(members[1].accountId, "GET", "/api/hive/group")).body.messages.some(row => row.id === pending.id), false);
  const second = event(members[1], "@hive-board please investigate the terminal task sync blocker before routing more work.");
  rejectPublications = false;
  const secondAccepted = await route(members[1].accountId, "POST", "/api/hive/group/messages", { event: second });
  await markHiveGroupDelivered(pending.id, await publishHiveEvent(pending, [relayUrl]));
  const late = (await query("SELECT * FROM hive_group_messages WHERE id=$1", [pending.id])).rows[0];
  assert.ok(Number(late.sequence) > secondAccepted.body.message.sequence, "late delivery gets a fresh sequence and cannot be skipped by the bot cursor");
  const outsiderKey = randomBytes(32);
  const outsider = event({ key: outsiderKey }, "Unregistered event must stay outside the room.");
  const forged = { ...first, id: "b".repeat(64) };
  received.set(outsider.id, outsider); received.set(forged.id, forged);
  let composed = 0, classified = 0;
  await reopenBot();
  const result = await runHiveGroupWorkerOnce({ deps: {
    decide: async ({ context }) => {
      classified++;
      assert.equal(JSON.stringify(context).includes("private_context_canary"), false);
      assert.equal(context.messages.some(item => item.id === outsider.id || item.id === forged.id), false);
      assert.ok(context.messages.find(item => item.id === pending.id)?.new);
      return { model: INFERENCE_MODELS.instantText, decision: validateHiveGroupDecision({ respond: true, escalate: true, board_id: board, source_event_id: second.id, escalation_summary: "Investigate a reported terminal task synchronization blocker.", reply_brief: "Acknowledge escalation without claiming a fix." }, context) };
    }, reply: async () => { composed++; return { text: "@lichen I’m passing the sync blocker to the Kimi board manager.", model: INFERENCE_MODELS.reasoningText }; },
  } });
  assert.equal(classified, 1); assert.equal(composed, 1); assert.equal(result.bot.escalated, true);
  assert.equal((await query("SELECT count(*)::int n FROM hive_group_messages WHERE id=ANY($1::text[])", [[outsider.id, forged.id]])).rows[0].n, 0);
  assert.equal((await runHiveGroupBotOnce({ channel, members: await hiveGroupMembers(), deps: { decide: async () => { throw new Error("Idle room must not classify again"); } } })).processed, false);
  const inbox = await listHiveGroupEscalations([board]); assert.equal(inbox.length, 1);
  const duties = (await computeBoardDuties([board], { idleContributors: async () => [] })).duties.filter(item => item.type === "hive_chat_escalation");
  assert.equal(duties.length, 1); assert.equal(duties[0].escalation_id, inbox[0].id);
  assert.notEqual(dutyId(duties[0]), dutyId({ ...duties[0], escalation_id: "another" }));
  const credential = randomUUID(), token = randomUUID();
  await query("INSERT INTO board_agent_credentials(id,token_hash,actor,board_ids,expires_at) VALUES($1,$2,$1,$3::jsonb,now()+interval '1 hour')", [credential, createHash("sha256").update(token).digest("hex"), JSON.stringify([board])]);
  const command = (argv, requestKey = randomUUID(), options) => executeBoardAgentCommand({ token, payload: { argv, requestKey } }, options);
  assert.equal((await command(["hive-inbox", board])).result.length, 1);
  await assert.rejects(command(["hive-inbox", otherBoard]), { status: 403 });
  const computeDuties = () => computeBoardDuties([board], { idleContributors: async () => [] }).then(result => ({ ...result, duties: result.duties.filter(item => item.type === "hive_chat_escalation") }));
  const round = (await command(["round-open", board], "round", { dispatch: () => openAgentRound([board], { computeDuties }) })).result;
  const dutyResult = { roundId: round.id, dutyId: round.duties_json[0].id, outcome: "completed", reason: "The inbox item should be closed by a durable public response." };
  await assert.rejects(command(["duty-result"], "false-completion", { dispatch: () => recordDutyResult(dutyResult, { computeDuties }) }), { status: 409 });
  const reply = ["hive-reply", inbox[0].id, "--message", "@lichen I checked the board. Please provide the task ID so the sync issue can be traced.", "--outcome", "resolved"];
  const setRoutes = urls => query("UPDATE hive_group_channels SET relays=$2 WHERE id=$1", [channel.id, JSON.stringify(urls)]);
  const { postGovernanceMessageToHiveChat } = await import("../server/hive-governance-chat-post.js");
  const messageCount = async () => (await query("SELECT count(*)::int n FROM hive_group_messages")).rows[0].n;
  const beforeUnavailable = await messageCount();
  await setRoutes(["wss://bad.internal"]);
  for (const override of ["TASKNODE_HIVE_READ_RELAYS", "TASKNODE_HIVE_PUBLISH_RELAYS"]) {
    process.env[override] = relayUrl;
    try {
      const unavailable = await route(members[0].accountId, "POST", "/api/hive/group/messages", {event:first});
      assert.equal(unavailable.status,503);
      assert.deepEqual(await postGovernanceMessageToHiveChat({content:"Room route unavailable"}), {posted:false, reason:"channel_not_ready"});
      await assert.rejects(command(reply), { status:503, message:"hive_group_starting" });
    } finally { delete process.env[override]; }
  }
  assert.equal(await messageCount(), beforeUnavailable);
  assert.equal((await listHiveGroupEscalations([board])).length,1);
  await setRoutes([relayUrl]);
  await assert.rejects(command(reply, "rollback", { dispatch: async argv => { await dispatchBoardAgent(argv); throw new Error("fixture_transaction_failure"); } }), { message: "fixture_transaction_failure" });
  assert.equal((await listHiveGroupEscalations([board])).length, 1, "failed command cannot close inbox or leak reply");
  const responses = await Promise.all(Array.from({ length: 5 }, () => command(reply, "reply-once")));
  assert.equal(responses.filter(row => !row.replayed).length, 1);
  assert.equal((await listHiveGroupEscalations([board])).length, 0);
  assert.equal((await query("SELECT count(*)::int n FROM hive_group_messages WHERE actor='board_manager'")).rows[0].n, 1);
  assert.equal((await command(["duty-result"], "complete", { dispatch: () => recordDutyResult(dutyResult, { computeDuties }) })).result.state, "complete");
  await runHiveGroupWorkerOnce();
  assert.ok(received.has(responses[0].result.responseEventId), "board reply reaches the same Nostr relay thread");

  const context = { boards: [{ id: board }], messages: [{ id: second.id, actor: "member", new: true, content: second.content }] };
  const decision = await decideHiveGroupParticipation({ context, env: { INFERENCE_MODEL_STRUCTURED: "wrong-model" }, complete: async input => {
    assert.equal(input.body.model, INFERENCE_MODELS.instantText); assert.equal(input.env.INFERENCE_MODEL_STRUCTURED, INFERENCE_MODELS.instantText);
    assert.equal(input.body.response_format.json_schema.strict, true); return { text: JSON.stringify(waitDecision), model: input.body.model };
  } });
  assert.equal(decision.decision.respond, false);
  await composeHiveGroupReply({ context, decision: waitDecision, env: { INFERENCE_MODEL_REASONING: "wrong-model" }, complete: async input => {
    assert.equal(input.body.model, INFERENCE_MODELS.reasoningText); assert.equal(input.env.INFERENCE_MODEL_REASONING, INFERENCE_MODELS.reasoningText);
    return { text: "A useful public contribution.", model: input.body.model };
  } });
  assert.throws(() => validateHiveGroupDecision({ ...waitDecision, respond: "false" }, context));
  assert.throws(() => validateHiveGroupDecision({ ...waitDecision, escalate: true, board_id: otherBoard, source_event_id: second.id, escalation_summary: "Unassigned board should be rejected." }, context));
  assert.throws(() => validateHiveGroupDecision({ ...waitDecision, respond: true, source_event_id: first.id }, context));
  const current = { id: first.id, event: first, sequence: 42, delivery: "delivered", actor: "board_manager", escalation: { state: "resolved" } };
  const merged = mergeHiveGroupMessages([current], [{ id: first.id, event: first, sequence: 0, delivery: "pending", actor: "board" }]);
  assert.equal(merged.length, 1); assert.equal(merged[0].delivery, "delivered"); assert.equal(merged[0].actor, "board_manager"); assert.equal(merged[0].sequence, 42);
  await query("UPDATE account_nostr_identities SET status='revoked' WHERE account_id=$1", [members[0].accountId]);
  assert.equal((await route(members[0].accountId, "POST", "/api/hive/group/messages", { event: event(members[0], "Revoked identity") })).status, 409);
  const outsideRoot = finalizeEvent({ kind: 1, created_at: Math.floor(Date.now()/1000), tags: [], content: "Private legacy content is never imported" }, members[0].key);
  assert.equal((await listHiveGroupMessages()).some(row => row.id === outsideRoot.id), false);
  const { createHiveGroupChannel, updateHiveGroupChannelStatus, recordHiveGroupEvent } = await import("../server/repositories/hive-group.js");
  const { getNostrWellKnownDirectory } = await import("../server/repositories/nostr-messages.js");
  const { execFileSync } = await import("node:child_process");
  const old = relayUrl, owned = refusingUrl;
  const acceptedIds = new Set();
  refusingRelay.removeAllListeners("connection");
  refusingRelay.on("connection", socket => socket.on("message", raw => {
    const [type, item] = JSON.parse(raw);
    if (type === "REQ") return socket.send(JSON.stringify(["EOSE", item]));
    const ok = [channel.bot_pubkey, members[1].pubkey].includes(item.pubkey);
    if (ok) acceptedIds.add(item.id);
    socket.send(JSON.stringify(["OK", item.id, ok, ok ? "" : "blocked: roster"]));
  }));
  const closed = await createHiveGroupChannel({ id: "governance-repair", status: "active", relays: [old] });
  const last = createHiveGroupEvent({ privateKey: members[1].key, rootId: closed.root_event.id, content: "Last before close" });
  await recordHiveGroupEvent({ event: last, channel: closed, member: members[1], relay: old });
  await query("UPDATE hive_group_channels SET published_at=now() WHERE id=$1", [closed.id]);
  await updateHiveGroupChannelStatus(closed.id, { status: "closed", closedAt: new Date() });
  for (let i = 0; i < 35; i++) {
    await recordHiveGroupEvent({ event: event(members[0], "Historical " + i), channel, member: members[0], relay: old });
  }
  const newest = event(members[1], "Recent missed copy");
  await recordHiveGroupEvent({ event: newest, channel, member: members[1], relay: old });
  const stored = await recordHiveGroupEvent({ event: newest, channel, member: members[1], relay: owned });
  assert.equal(stored.relay_url, old, "repeat import keeps the original receipt");
  process.env.TASKNODE_HIVE_PUBLISH_RELAYS = [owned, old].join(",");
  process.env.TASKNODE_HIVE_READ_RELAYS = old;
  const denied = event(members[1], "Approval required");
  const deniedPost = () => route(members[1].accountId, "POST", "/api/hive/group/messages", {event:denied});
  assert.equal((await deniedPost()).status,403,"unvetted account cannot enqueue");
  received.set(denied.id, denied);
  await runHiveGroupWorkerOnce();
  assert.equal((await query("SELECT 1 FROM hive_group_messages WHERE id=$1",[denied.id])).rowCount,0,"direct import uses same policy");
  received.delete(denied.id);
  await query("INSERT INTO hive_relay_approvals(account_id,pubkey) VALUES($1,$2)",[members[1].accountId,members[1].pubkey]);
  for (const [account,wallets] of [[members[1].accountId,[]],["other",["rFixturelichen"]]]) {
    await assert.rejects(transactionCommand(async () => {
      await query("INSERT INTO account_blacklist(id,account_id,wallet_addresses,reason_code) VALUES(gen_random_uuid()::text,$1,$2,'fixture')",[account,wallets]);
      assert.equal((await deniedPost()).status,403,"blacklist supersedes approval");
      throw new Error("rollback test blacklist");
    }), /rollback test blacklist/);
  }
  await runHiveGroupWorkerOnce();
  for (const id of [closed.root_event.id, channel.root_event.id, closed.metadata_event.id, last.id, newest.id]) {
    assert.ok(acceptedIds.has(id), "new post, recently closed reply, root and current profile reach primary");
  }
  const missing = (await query("SELECT * FROM hive_relay_publish_results WHERE relay_url=$1 AND last_result='rejected' AND event_id<>$2 LIMIT 1", [owned, first.id])).rows[0];
  assert.ok(missing);
  await runHiveGroupWorkerOnce();
  assert.equal((await query("SELECT attempts FROM hive_relay_publish_results WHERE event_id=$1 AND relay_url=$2", [missing.event_id, owned])).rows[0].attempts, missing.attempts);
  await query("UPDATE hive_relay_publish_results SET attempts=3,permanent_rejections=3,last_attempt_at=now()-interval '1 hour' WHERE event_id=$1 AND relay_url=$2", [missing.event_id, owned]);
  await runHiveGroupWorkerOnce();
  assert.equal(Number((await query("SELECT attempts FROM hive_relay_publish_results WHERE event_id=$1 AND relay_url=$2", [missing.event_id, owned])).rows[0].attempts), 3, "repeated historical policy rejections stop consuming writes");
  rejectPublications = true;
  const onlyOwned = event(members[1], "Owned ACK alone waits for readable copy");
  const waiting = await route(members[1].accountId, "POST", "/api/hive/group/messages", { event: onlyOwned });
  assert.equal(waiting.status, 202);
  assert.ok(acceptedIds.has(onlyOwned.id));
  rejectPublications = false;
  await query("UPDATE hive_group_messages SET next_publish_at=now() WHERE id=$1", [onlyOwned.id]);
  await runHiveGroupWorkerOnce();
  assert.equal((await receipt(onlyOwned.id)).last_result, "accepted");
  process.env.TASKNODE_HIVE_READ_RELAYS = owned;
  assert.deepEqual((await getNostrWellKnownDirectory({ name: "hive-board" })).relays[channel.bot_pubkey], [owned]);
  assert.equal((await postGovernanceMessageToHiveChat({ channelId:"missing-governance-room", content:"Must stay in its room" })).posted, false);
  const post = await postGovernanceMessageToHiveChat({ content: "Routing fixture" });
  assert.ok(acceptedIds.has(post.eventIds[0]) && received.has(post.eventIds[0]));
  const expired = finalizeEvent({ kind:1, created_at:100, content:"Historic expiration", tags:[["expiration","101"]] }, members[1].key);
  await query("INSERT INTO hive_group_messages(id,channel_id,author_pubkey,event_json,delivery_state) VALUES($1,$2,$3,$4,'delivered')", [expired.id, channel.id, expired.pubkey, JSON.stringify(expired)]);
  const history = (await query(readFileSync("ops/hive-relay/history.sql", "utf8"))).rows.map(row => row.event.id);
  assert.ok(history.includes(newest.id) && history.includes(closed.root_event.id) && !history.includes(expired.id));
  const writer = members[1], approved = { [writer.accountId]: writer.pubkey };
  const roster = (vetted, blacklist = false) => JSON.parse(execFileSync("psql",
    [process.env.DATABASE_URL, "-XqAt", "-v", "ON_ERROR_STOP=1", "-v", "board="+channel.bot_pubkey,
      "-v", "target="+writer.accountId, "-v", "vetted="+JSON.stringify(vetted)],
    { encoding: "utf8", input: ["BEGIN;", blacklist ? "INSERT INTO account_blacklist(id,account_id,reason_code) VALUES(gen_random_uuid()::text,:'target','fixture');" : "",
      "DELETE FROM hive_relay_approvals; INSERT INTO hive_relay_approvals SELECT key,value FROM jsonb_each_text(:'vetted'::jsonb);",
      readFileSync("ops/hive-relay/roster.sql", "utf8"), "ROLLBACK;"].join("\n") }));
  const oauth = await getOrCreateProviderAccount({ provider: "github", providerUserId: "relay-fixture-user" });
  await setAccountHiveHandle({ accountId: oauth.id, handle: "cedar" });
  const recovered = "recovered-fixture";
  await query(`INSERT INTO recommended_connection_profiles(account_id,hive_handle,embedding_model,embedding)
    VALUES($1,'alder','fixture',array_fill(0,ARRAY[1536])::vector)`, [recovered]);
  await query(readFileSync("server/db/migrations/121_recover_profile_accounts.sql", "utf8"));
  await query("UPDATE account_nostr_identities SET status='active' WHERE account_id=$1", [members[0].accountId]);
  const accountPaths = [...members];
  for (const id of [oauth.id, recovered]) {
    const pubkey = getPublicKey(randomBytes(32)), wallet = "rFixture" + id;
    await query("INSERT INTO account_linked_wallets(account_id,wallet_address) VALUES($1,$2)", [id,wallet]);
    await query(`INSERT INTO account_nostr_identities(account_id,nostr_pubkey_hex,npub,source_wallet_address,wallet_proof,visibility,expires_at)
      VALUES($1,$2,$3,$4,'{}','public',now()+interval '1 day')`, [id,pubkey,npubEncode(pubkey),wallet]);
    accountPaths.push({ accountId:id, pubkey });
  }
  const allApproved = Object.fromEntries(accountPaths.map(m => [m.accountId,m.pubkey]));
  const grants = roster(allApproved);
  for (const {accountId,pubkey} of accountPaths) {
    const {account_json} = (await query("SELECT account_json FROM app_accounts WHERE account_id=$1",[accountId])).rows[0];
    assert.equal(account_json.profileDiscoverable, undefined);
    assert.ok(grants.authors[pubkey], "production account writer grants " + accountId);
  }
  await setAccountProfileVisibility({ accountId:oauth.id, visibility:"private" });
  assert.ok(!roster(allApproved).authors[allApproved[oauth.id]]);
  await setAccountProfileVisibility({ accountId:oauth.id, visibility:"public" });
  assert.ok(roster(allApproved).authors[allApproved[oauth.id]]);
  assert.ok(grants.until - Date.now()/1000 > 19*60, "lease survives a missed refresh");
  assert.deepEqual(Object.keys(roster({}).authors), [channel.bot_pubkey], "open signup is insufficient");
  assert.ok(roster(approved).authors[writer.pubkey]);
  assert.ok(!roster({ [writer.accountId]: members[0].pubkey }).authors[writer.pubkey], "approval pins the key");
  assert.ok(!roster(approved, true).authors[writer.pubkey], "blacklist supersedes operator admission");
  assert.ok(grants.roots.includes(channel.root_event.id));
  assert.ok(!grants.roots.includes(closed.root_event.id));
  assert.ok(grants.repairRoots.includes(closed.root_event.id));
  const fixtureDb = new URL(process.env.DATABASE_URL);
  const shellEnv = { ...process.env, PGHOST: fixtureDb.hostname, PGPORT: fixtureDb.port, PGUSER: decodeURIComponent(fixtureDb.username),
    PGPASSWORD: decodeURIComponent(fixtureDb.password), PGDATABASE: fixtureDb.pathname.slice(1), OWN: owned, OLD: old };
  // Exercise the operator's COPY stream beyond the per-argument OS size limit.
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const work = mkdtempSync(tmpdir()+"/hive-approvals-");
  try {
    const install = () => execFileSync("bash", ["ops/hive-relay/install-approvals.sh"], {
      env:{...shellEnv,VETTED_ROSTER:work+"/approvals.json"},stdio:"pipe"
    });
    const large = Object.fromEntries(Array.from({length:2000}, (_,i) => ["fixture_"+i,writer.pubkey]));
    const save = data => writeFileSync(work+"/approvals.json", JSON.stringify(data));
    save(large); install();
    assert.equal((await query("SELECT count(*)::int AS n FROM hive_relay_approvals")).rows[0].n,2000);
    save({fixture:"bad"}); assert.throws(install);
    assert.equal((await query("SELECT count(*)::int AS n FROM hive_relay_approvals")).rows[0].n,2000);
    save({}); install();
    assert.equal((await query("SELECT count(*)::int AS n FROM hive_relay_approvals")).rows[0].n,0);
    save(approved); install();
  } finally { rmSync(work,{recursive:true,force:true}); }
  const gate = (id, mode) => execFileSync("bash", ["-ec", 'source ops/hive-relay/runbook.sh; check_post "$1" "$2"', "bash", id, mode], { env:shellEnv, stdio:"pipe" });
  gate(post.eventIds[0], "dual");
  assert.throws(() => gate(post.eventIds[0], "owned"));
  const lost = event({key:randomBytes(32)}, "Direct owned post by a departed author before rollback fence");
  process.env.TASKNODE_HIVE_READ_RELAYS = [old, owned].join(",");
  const importDrain = () => execFileSync(process.execPath, ["scripts/hive-relay-import.mjs", owned], { env:process.env, input:JSON.stringify(lost), stdio:["pipe","pipe","pipe"] });
  importDrain(); importDrain();
  assert.equal((await query("SELECT author_json->>'handle' AS handle FROM hive_group_messages WHERE id=$1",[lost.id])).rows[0].handle,lost.pubkey.slice(0,8));
  assert.equal((await query("SELECT channel_id FROM hive_group_messages WHERE id=$1", [lost.id])).rows[0].channel_id, channel.id);
  const verified = event(members[1], "A seeded exact signed ID");
  received.set(verified.id, verified);
  const verify = spawn(process.execPath, ["scripts/hive-relay-ops.mjs", "verify", old], {
    env: { ...process.env, HIVE_RECORD_VERIFIED: "true" }, stdio:["pipe","ignore","inherit"],
  });
  verify.stdin.end(JSON.stringify(verified));
  assert.equal((await once(verify,"exit"))[0], 0);
  assert.ok((await receipt(verified.id)).accepted_at, "operator read-back seeds the durable receipt");
  assert.equal((await query("SELECT count(*)::int n FROM hive_group_messages WHERE id=$1", [lost.id])).rows[0].n,1);
  process.env.TASKNODE_HIVE_READ_RELAYS = owned;
  process.env.TASKNODE_HIVE_PUBLISH_RELAYS = owned;
  const sole = await postGovernanceMessageToHiveChat({content:"Verified owned-only destination"});
  gate(sole.eventIds[0],"owned");
  assert.throws(() => gate(sole.eventIds[0],"dual"));
  await assert.rejects(createHiveGroupChannel({ id:"bad-route", relays:["wss://fixture.flycast"] }), /invalid_hive_relay_list/);
  delete process.env.TASKNODE_HIVE_READ_RELAYS;
  delete process.env.TASKNODE_HIVE_PUBLISH_RELAYS;
  assert.deepEqual((await ensureHiveGroupChannel()).relays, [old]);
  // A bad archived route cannot disable the active room, including in the worker.
  await updateHiveGroupChannelStatus(closed.id, {status:"archived"});
  await query("UPDATE hive_group_channels SET relays=$2 WHERE id=$1",[closed.id,JSON.stringify(["wss://bad.internal"])]);
  const archivedList = await route("", "GET", "/api/hive/group/channels?includeArchived=true");
  assert.equal(archivedList.status,200);
  assert.deepEqual(archivedList.body.channels.find(room => room.id===closed.id).relays,[]);
  const checkStored = result => execFileSync(process.execPath, ["scripts/hive-relay-check-stored.mjs"], {input:result,stdio:"pipe"});
  const audit = (await query("SELECT id,relays FROM hive_group_channels")).rows.map(r=>JSON.stringify(r)).join("\n");
  assert.throws(() => checkStored(audit), error => error.status===1 && error.stderr.includes(closed.id) && !error.stderr.includes("bad.internal"));
  assert.ok(checkStored(JSON.stringify({id:"approved",relays:["wss://relay.example.org"]})).includes('"invalid":0'));
  await runHiveGroupWorkerOnce();
  // A refusal or an outage on the public mirrors keeps the ordinary 15-second retry.
  const refused = event(writer,"Test durable rejection");
  await recordHiveGroupEvent({event:refused,channel,member:writer});
  const state = async () => (await query("SELECT *, next_publish_at-now() AS delay FROM hive_group_messages WHERE id=$1",[refused.id])).rows[0];
  const tick = async temporary => {
    await query("UPDATE hive_group_messages SET next_publish_at=now() WHERE id=$1",[refused.id]);
    await runHiveGroupWorkerOnce({deps:{fetchEvents:async()=>[],publish:async e=>{
      if(e.id===refused.id) throw Object.assign(new Error("fixture refusal"), {permanent:!temporary});
      return old;
    }}});
    return state();
  };
  for (const temporary of [true,true,false,false,false,false]) {
    const row = await tick(temporary);
    assert.equal(row.delivery_state, "pending");
    assert.equal(row.permanent_rejections, 0);
    assert.ok(row.delay.seconds >= 14 && row.delay.seconds <= 15);
  }
  assert.equal((await route(writer.accountId,"POST","/api/hive/group/messages",{event:refused})).status,202);
  assert.equal((await state()).publish_attempts,6);
  // On an owned route six new consecutive definitive refusals park the same signed ID.
  process.env.TASKNODE_HIVE_PUBLISH_RELAYS = owned;
  process.env.TASKNODE_HIVE_READ_RELAYS = owned;
  for (let i = 1; i <= 6; i++) {
    const row = await tick(false);
    assert.equal(row.permanent_rejections, i);
    assert.equal(row.delivery_state, i === 6 ? "failed" : "pending");
  }
  assert.equal((await route(writer.accountId,"POST","/api/hive/group/messages",{event:refused})).status,409);
  const senderFeed = await route(writer.accountId,"GET","/api/hive/group");
  const publicFeed = await route("","GET","/api/hive/group");
  assert.equal(senderFeed.body.messages.find(message => message.id === refused.id)?.delivery, "failed");
  assert.ok(!publicFeed.body.messages.some(message => message.id === refused.id));
  // Same database approval, stale gateway roster. Advance each scheduled retry without sleeping.
  process.env.TASKNODE_HIVE_PUBLISH_RELAYS = owned;
  process.env.TASKNODE_HIVE_READ_RELAYS = owned;
  const newlyApprovedPost = event(writer, "New approval awaiting its first roster refresh");
  const ownedRoute = await ensureHiveGroupChannel();
  const { deliverHiveGroupMessage } = await import("../server/hive-group-worker.js");
  let newRow = await recordHiveGroupEvent({event:newlyApprovedPost,channel:ownedRoute,member:writer});
  const staleRoster = async () => { throw Object.assign(new Error("blocked: roster"), { permanent:true }); };
  for (const seconds of [15,30,60,120,240]) {
    // Two workers observing one due row must advance the rejection streak only once.
    const attempts = await Promise.all([1, 2].map(() => deliverHiveGroupMessage(newRow, ownedRoute, {publish:staleRoster})));
    assert.equal(attempts[0].publish_attempts, newRow.publish_attempts + 1);
    assert.equal(attempts[1].publish_attempts, attempts[0].publish_attempts);
    newRow = attempts[0];
    assert.equal(newRow.delivery_state,"pending");
    const delay = Date.parse(newRow.next_publish_at) - Date.now();
    assert.ok(delay > seconds * 1000 - 2000 && delay <= seconds * 1000 + 100);
  }
  newRow = await deliverHiveGroupMessage(newRow, ownedRoute);
  assert.equal(newRow.delivery_state,"delivered");
  assert.ok(acceptedIds.has(newlyApprovedPost.id));
  delete process.env.TASKNODE_HIVE_PUBLISH_RELAYS;
  delete process.env.TASKNODE_HIVE_READ_RELAYS;
  for (const mutation of [
    () => query("INSERT INTO account_blacklist(id,account_id,reason_code) VALUES(gen_random_uuid()::text,$1,'fixture')",[writer.accountId]),
    () => query("INSERT INTO account_blacklist(id,account_id,wallet_addresses,reason_code) VALUES(gen_random_uuid()::text,'other',$1,'fixture')",[["rFixturelichen"]]),
    () => query("UPDATE account_nostr_identities SET source_wallet_address='rFixtureOld' WHERE account_id=$1",[writer.accountId]),
  ]) {
    await assert.rejects(transactionCommand(async () => {
      const held = await recordHiveGroupEvent({event:event(writer,"Pending before eligibility change"),channel,member:writer});
      await mutation();
      const disallowed = event(writer,"Ineligible legacy identity");
      const reported = await route(writer.accountId,"POST","/api/hive/group/messages",{event:disallowed});
      assert.equal(reported.status,403);
      await runHiveGroupWorkerOnce({deps:{fetchEvents:async()=>[{event:disallowed,relay:old}],publish:async()=>old}});
      assert.equal((await query("SELECT id FROM hive_group_messages WHERE id=$1",[disallowed.id])).rowCount,0);
      assert.equal((await query("SELECT delivery_state FROM hive_group_messages WHERE id=$1",[held.id])).rows[0].delivery_state,"failed");
      throw new Error("restore fixture writer");
    }), /restore fixture writer/);
  }
  const evidence = mkdtempSync(tmpdir()+"/hive-outbox-");
  try {
    const outboxGate = () => execFileSync("bash", ["-ec","source ops/hive-relay/runbook.sh; check_outbox"], {env:{...shellEnv,WORK:evidence},stdio:"pipe"});
    assert.throws(outboxGate);
    writeFileSync(evidence+"/reviewed-failed.ids",refused.id+"\n");
    outboxGate();
  } finally { rmSync(evidence,{recursive:true,force:true}); }
  const mixedEnv = {...process.env, TASKNODE_HIVE_OWN_RELAY: owned, TASKNODE_HIVE_PUBLISH_RELAYS: [old,owned].join(",")};
  const fresh = event(writer,"Fresh eligible traffic");
  for (let i=0;i<21;i++) {
    const held = await recordHiveGroupEvent({event:event(writer,"Previous eligible attempt "+i),channel,member:writer});
    await query("UPDATE hive_group_messages SET publish_attempts=2 WHERE id=$1",[held.id]);
  }
  await recordHiveGroupEvent({event:fresh,channel,member:writer});
  let sends=0, active=0, peak=0;
  await runHiveGroupWorkerOnce({env:mixedEnv,deps:{fetchEvents:async()=>[],publish:async()=>{
    sends++; peak=Math.max(peak,++active); await new Promise(resolve=>setImmediate(resolve)); active--; return old;
  }}});
  assert.equal(sends,20); assert.ok(peak<=4);
  assert.equal((await query("SELECT delivery_state FROM hive_group_messages WHERE id=$1",[fresh.id])).rows[0].delivery_state,"delivered");
  // Finish the two ordinary sends, then use the exact release setting for legacy rollback.
  const localOnly = {fetchEvents:async()=>[],publish:async()=>old};
  await runHiveGroupWorkerOnce({deps:localOnly});
  // Insert newest first. Oldest first must win over insertion order and retry priority.
  const legacyBatch = [];
  for (let i = 0; i < 5; i++) {
    const row = await recordHiveGroupEvent({event:event(writer, "Public retry order " + i), channel, member:writer});
    await query("UPDATE hive_group_messages SET created_at=timestamptz '2020-01-01 00:00:00Z' + $2 * interval '1 second', publish_attempts=$3 WHERE id=$1",
      [row.id, 5 - i, i]);
    legacyBatch.unshift(row.id);
  }
  const started = [];
  let inFlight = 0, legacyPeak = 0;
  await runHiveGroupWorkerOnce({deps:{...localOnly, publish:async post => {
    started.push(post.id);
    legacyPeak = Math.max(legacyPeak, ++inFlight);
    await new Promise(resolve => setImmediate(resolve));
    inFlight--;
    return old;
  }}});
  assert.deepEqual(started, legacyBatch, "default retries start in creation order");
  assert.equal(legacyPeak, 5, "default routes start more than four concurrent sends");
  delete process.env.TASKNODE_HIVE_PUBLISH_RELAYS;
  const { DEFAULT_NOSTR_RELAYS } = await import("../server/hive-relay-config.js");
  const rollbackEnv = { ...process.env, TASKNODE_HIVE_PUBLISH_RELAYS:DEFAULT_NOSTR_RELAYS.join(","), TASKNODE_HIVE_READ_RELAYS:DEFAULT_NOSTR_RELAYS.join(",") };
  const outbound = [];
  await runHiveGroupWorkerOnce({env:rollbackEnv,deps:{fetchEvents:async()=>[],publish:async(e,urls)=>{
    outbound.push(...urls); return urls[0];
  }}});
  assert.deepEqual(outbound,[],"rollback must not replay unreceipted archive rows into legacy");
  const stopped = event(writer, "Pending while my identity becomes private");
  await recordHiveGroupEvent({event:stopped, channel, member:writer});
  await query("UPDATE account_nostr_identities SET visibility='private' WHERE account_id=$1", [writer.accountId]);
  await runHiveGroupWorkerOnce({deps:localOnly});
  await query("UPDATE account_nostr_identities SET visibility='public' WHERE account_id=$1", [writer.accountId]);
  const replay = await route(writer.accountId, "POST", "/api/hive/group/messages", {event:stopped});
  assert.equal(replay.status, 409);
  assert.deepEqual(replay.body, {ok:false, error:"hive_delivery_failed", message:"Delivery stopped. Contact the Hive operator about this post."});
  await updateHiveGroupChannelStatus(channel.id,{status:"closed",closedAt:new Date()});
  assert.deepEqual(roster(approved).roots,[],"closing the last room installs an empty public root set");
  console.log(JSON.stringify({ ok: true, relay: "local WebSocket Nostr fixture", database: "isolated Postgres", checks: ["signed shared feed", "wrong account and signature rejected", "relay ACK and durable retry", "late delivery cursor", "ten concurrent bot claims", "public-only context", "idle bot silence", "Flash/GLM model contracts", "outsider and forged relay events ignored", "Kimi scoped inbox", "atomic rollback and five reply retries", "duty completion proof", "public reply relay delivery", "revoked identity rejected"] }));
} finally {
  await closePool();
  for (const socket of refusingRelay.clients) socket.terminate();
  await new Promise(resolve => refusingRelay.close(resolve));
  for (const socket of relay.clients) socket.terminate();
  await new Promise(resolve => relay.close(resolve));
}
