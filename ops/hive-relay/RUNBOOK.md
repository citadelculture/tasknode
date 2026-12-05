# Hive relay release and recovery

Use a reviewed checkout with Node 24, `npm ci`, Bash, flock, jq, curl, Python 3.11+, Fly CLI, psql, sqlite3, dig and restic. Rehearse in staging. Run one operator session per environment. In the examples, use the login assigned to that step. For an approval update followed by refresh, switch PGSERVICE between commands (for example, PGSERVICE=hive_approver for install and PGSERVICE=hive_refresh for refresh). Task Node and the relay have separate app names, images and volumes. The relay build context is the repository root.

Before deploying even the default configuration, run this from the reviewed source against the intended database with a **read-only** libpq role. It examines every room, including archived ones, and prints only affected room IDs and totals. Exit zero is the release gate. Investigate flagged rows separately. The runtime skips invalid stored URLs and logs a redacted warning. A room with no usable route waits for repair. Invalid environment overrides still fail startup.

```bash
set -eo pipefail
psql -XAt -v ON_ERROR_STOP=1 -c "SELECT json_build_object('id',id,'relays',relays) FROM hive_group_channels ORDER BY id" |
  node scripts/hive-relay-check-stored.mjs
```

Release the reviewed Task Node image on the original routes with routing and private transport overrides unset. Confirm migrations 179 and 180. Give the approver write access to `hive_relay_approvals`. The refresh job only needs SELECT. The evidence recorder and rollback importer need separate, limited write permissions.

### Default release sign-off

The release lead can ship the web service on its original routes only after the stored-URL audit exits zero and a populated migration rehearsal fits the release window. The owned relay has its own later release decision.

| Effect with the relay settings absent | Evidence to review |
| --- | --- |
| Schema | 179 takes the message-table lock with NOWAIT and installs an unvalidated constraint. A busy table aborts the release. 180 validates after commit and builds the pending index concurrently. Retry the same image after contention clears. |
| Writers and history | An active blacklist or a signing identity disconnected from its source wallet prevents web posting and worker imports. The worker stops queued posts by those authors. A sender sees why delivery stopped. Hive rejects expiring replies because its permanent database feed could otherwise retain them past expiry. |
| Delivery | Retries on public mirrors stay at 15 seconds, including definitive refusals. Duplicate submissions share the first delivery attempt. Repeated imports keep the first delivery receipt and sequence. Owned-only features include per-destination accounting, ordered four-at-a-time retries, exponential delay and six-refusal parking. These apply whenever the owned publisher participates, including dual publishing. |
| Room and transport | Filter unsafe saved addresses, refuse unroutable posts and isolate a broken room. The signing guard and socket DNS checks prevent private destinations. An explicitly empty override stops startup. |

**Schema reversal.** Complete routing handback first. Fence every Hive producer, including HTTP, board, governance and worker processes. Take and verify a PostgreSQL backup. Record counts by delivery state. Run `psql -X -v ON_ERROR_STOP=1 -f ops/hive-relay/reverse-schema.sql` as the schema owner before booting the older image. The transaction archives complete failed rows, receipts and approvals in `hive_relay_rollback`. Pending and delivered rows stay in place. Compare archive counts and event IDs to the backup. The old worker cannot accidentally send the archived refusals. A foreign-key dependency or existing archive aborts the transaction. Retain that evidence, investigate and retry under the fence. If only the final validation times out, rerun its last ALTER statement. A later forward release can reapply both migration markers. Restore approvals only after a fresh membership review. [PostgreSQL concurrent index recovery](https://www.postgresql.org/docs/16/sql-createindex.html)

## Inventory and private seed

For staging, set `OLD` to the three controlled legacy fixtures recorded for that environment. Publish only disposable public test events there. The production default is `wss://relay.primal.net,wss://nos.lol,wss://relay.damus.io`. Compare every stored room list before using it. Fixture acceptance leaves real legacy acceptance open.

Set `TN_CONFIG` to the environment’s canonical tracked Fly config, relative to the repo root. Set `TN_IMAGE` to the approved image containing migrations 179 and 180. Configure libpq for the intended Postgres database. The operator CLI also needs `DATABASE_URL` and `TASKNODE_DATABASE_ENABLED=true` to record verified copies or import during rollback. Scope the release credentials to the necessary tables and apps. Keep the operator’s reviewed account-ID-to-key JSON object outside the repository at `VETTED_ROSTER`. An empty object admits only the pinned board. Signups and directory discovery confer no admission.

```bash
set -euo pipefail
: "${ORG:?}" "${RELAY_APP:?}" "${TN_APP:?}" "${TN_CONFIG:?}" "${TN_HTTP:?}" "${TN_IMAGE:?}"
: "${WORK:?absolute release evidence directory}" "${VETTED_ROSTER:?}" "${DATABASE_URL:?}"
test "$TN_APP" != "$RELAY_APP"
umask 077
mkdir -p "$WORK"
export TASKNODE_DATABASE_ENABLED=true
export RELAY_APP VETTED_ROSTER ROSTER_STATE="$WORK/roster"
source ops/hive-relay/runbook.sh
: "${RELAY_HOST:?set an organization-controlled permanent DNS name}"
[[ "$RELAY_HOST" != *.fly.dev && "$RELAY_HOST" == *.* ]]
OWN="wss://$RELAY_HOST"
: "${OLD:?set the recorded legacy list for this environment}"
DUAL="$OWN,$OLD"
test "$(sql -c "SELECT to_regclass('hive_relay_publish_results') IS NOT NULL")" = t
test "$(sql -c "SELECT to_regclass('hive_relay_writers') IS NOT NULL")" = t
sql -c 'SELECT id,status,relays FROM hive_group_channels ORDER BY id'
channels | jq -e '[.channels[] | {id, root: .rootEvent.id}] | select(length>0)' > "$WORK/rooms.json"
fly releases -a "$TN_APP" --image > "$WORK/releases.txt"
HIVE_BOARD_PUBKEY=$(sql -c "SELECT bot_pubkey FROM hive_group_channels WHERE id='tasknode-hive-v1'")
test "$(curl -fsS "${TN_HTTP%/}/api/hive/group" | jq -er .channel.botPubkey)" = "$HIVE_BOARD_PUBKEY"
export HIVE_BOARD_PUBKEY
snapshot
jq -se 'all(.[]; all(.tags[]; .[0]!="expiration"))' "$WORK/history.jsonl"
# Baseline before the first copy. No writes or receipt recording on these passes.
jq -c 'select(.kind==1)' "$WORK/history.jsonl" > "$WORK/baseline.jsonl"
expected=$(wc -l < "$WORK/baseline.jsonl")
test "$expected" -gt 0
IFS=, read -ra legacy <<< "$OLD"
for pass in 1 2; do
  for i in "${!legacy[@]}"; do
    log="$WORK/baseline-$pass-$i"
    date -u > "$log.time"
    if ! HIVE_RECORD_VERIFIED=false ops verify "${legacy[i]}" < "$WORK/baseline.jsonl" > "$log.summary" 2> "$log.missing"; then
      # Only a completed verification can establish absence. A transport failure is unknown.
      test -s "$log.summary" && jq -e --argjson n "$expected" '.checked==$n and .failed>0' "$log.summary" >/dev/null || exit 1
    fi
  done
done
fly apps create "$RELAY_APP" --org "$ORG"
fly apps list -o "$ORG" --json | jq -e --arg a "$TN_APP" --arg b "$RELAY_APP" '
  map(.Name // .name) as $apps | all([$a,$b][]; . as $name | $apps | index($name)!=null)'
fly volumes create hive_events -a "$RELAY_APP" --region iad --size 10 --scheduled-snapshots --snapshot-retention 14
relay_deploy
fly ips list -a "$RELAY_APP"
```

For each pass, count distinct destinations with a missing record for each manifest ID. Three minus that count is the number of verified legacy copies. Compare both passes, including IDs seen at only one relay and IDs absent from all three. Keep uncompleted queries as unknown and repeat them before making a retention claim.

Proceed when every room has the recorded legacy route, both initial overrides are unset, and the **new** app has no public IP. If routes differ, record a transition for each room before using global overrides. Resolve outstanding unexpired historical expiration tags before promising durable history. Choose the permanent DNS name before signing new thread hints.

```bash
private_seed
# Run as the approval owner, then refresh under the read-only roster role.
ops/hive-relay/install-approvals.sh
ops/hive-relay/refresh-roster.sh
fly ips allocate-v4 --shared -a "$RELAY_APP"
fly ips allocate-v6 -a "$RELAY_APP"
if [[ "$RELAY_HOST" != "$RELAY_APP.fly.dev" ]]; then
  fly certs add "$RELAY_HOST" -a "$RELAY_APP"
  fly certs setup "$RELAY_HOST" -a "$RELAY_APP"
  # Install the displayed records in the authoritative DNS zone. Enter the allocated IPs.
  : "${RELAY_V4:?}" "${RELAY_V6:?}"
  for resolver in 1.1.1.1 8.8.8.8; do
    dig @"$resolver" +short A "$RELAY_HOST" | grep -Fx "$RELAY_V4"
    dig @"$resolver" +short AAAA "$RELAY_HOST" | grep -Fix "$RELAY_V6"
  done
  # On a mismatch, wait for propagation and repeat before continuing.
  fly certs check "$RELAY_HOST" -a "$RELAY_APP"
fi
curl -fsS -H 'Accept: application/nostr+json' "https://$RELAY_HOST/" |
  jq -e '.version=="0.10.0" and .limitation.restricted_writes'
ops health "$OWN"
HIVE_RECORD_VERIFIED=true ops verify "$OWN" < "$WORK/history.jsonl"
```

The private seed uses operator SSH and the storage listener on loopback. Repeating it leaves public admission intact. Public IP allocation is a first-install step. Install the reviewed, pinned release checkout under /opt/hive-release on one maintained operator host. Use a dedicated OS user, `npm ci`, a Node 24 executable and the Fly CLI in /usr/local/bin. Keep /etc/hive/*.env readable only by the corresponding service user. The DBA creates separate approver, refresh, verifier, importer and backup roles, grants CONNECT and schema USAGE, then applies [the table and sequence grants](operator-grants.sql). Use the read-only `hive_backup` role for the scheduled history export. Keep the importer login offline outside handback. An administrator issues the scheduler its own expiring app-scoped credential with `fly tokens create deploy -a "$RELAY_APP" --expiry 720h`, stores the output directly in its secret store, and rotates before expiry. Treat it as root on the relay. Keep Task Node deployment credentials off that host. Install this cron entry on the operator host. Supply a protected environment file with libpq settings, relay app, roster-state path and board pin. Replace the example paths and mailbox with the monitored on-call address. Confirm delivery of a failed-job alert and monitor the last successful refresh independently. Page when it is ten minutes old, including if cron itself has stopped. A full lease has fifteen minutes left at that threshold.

```cron
SHELL=/bin/bash
PATH=/usr/local/bin:/usr/bin:/bin
MAILTO=relay-oncall@example.org
*/5 * * * * set -a; source /etc/hive/roster.env && cd /opt/hive-release && ops/hive-relay/refresh-roster.sh && touch "$ROSTER_STATE/last-success" || { echo 'Hive roster refresh failed'; exit 1; }
```

On a separate monitor, mount only the scheduler's heartbeat directory read-only at /monitor/hive using a read-only NFS export restricted to that monitor over the management network. For example, mount with `mount -t nfs -o ro,soft,timeo=20,retrans=1 "$ROSTER_EXPORT" /monitor/hive`. Keep the export, mount and clocks under monitoring. An independent dead-man check covers the monitor itself. A missing or unreadable heartbeat must alert. Test both an expired timestamp and a stopped scheduler during staging.

```cron
MAILTO=relay-oncall@example.org
* * * * * test -n "$(find -L /monitor/hive/last-success -type f -mmin -10 -print -quit 2>/dev/null)" || { echo 'Hive roster heartbeat missing or over ten minutes old'; exit 1; }
```

For every approval addition or removal, run `ops/hive-relay/install-approvals.sh && ops/hive-relay/refresh-roster.sh` with the respective approval and refresh roles. Confirm that both succeed. A newly approved send on an owned route has six scheduled attempts before a definitive refusal parks it. With backoff, the sixth attempt is at least 7 minutes 45 seconds after the first. A still-ineligible pending writer stops at the next eligibility check. Verify a removed account is denied by the API immediately and by the gateway on an existing connection after refresh. Refresh on room open and close. Until the next refresh, a newly active room can wait up to five minutes and a just-closed room can still accept direct posts. Only the private writer can repair recently closed rooms through the gateway. If refresh stops, existing grants expire within 25 minutes, earlier for expiring identities. Install the previous reviewed map and refresh to undo an erroneous approval change.

## Online backup and independent restore

Use a remote encrypted restic repository under a separate storage account with retention protection and separately held recovery credentials. Provision the SSH host key and a scoped account for `RESTIC_REPOSITORY=sftp:backup-host:/repos/hive`. Set `RESTIC_PASSWORD_FILE` through the operator secret store and run `restic init` once on the empty repository. Set WORK to a mode-0700 local directory. Set RELAY_MACHINE to the sole serving Machine. The scheduled helper runs SQLite online backup, verifies integrity, stores manifests from the backed-up relay and Postgres, and saves the serving Machine settings. A failed transfer uses a new private directory on retry. Remote cleanup uses `database.sh cleanup`. Serialize maintenance on this Machine. [restic backup](https://restic.readthedocs.io/en/stable/040_backup.html)

```cron
SHELL=/bin/bash
PATH=/usr/local/bin:/usr/bin:/bin
MAILTO=relay-oncall@example.org
15 2 * * * set -ae; source /etc/hive/backup.env; cd /opt/hive-release; ops/hive-relay/daily-backup.sh
```

From the independent monitor, use its read-only repository credentials. Run the following every 15 minutes with pipefail. Page on any nonzero exit, including missing snapshots, a storage outage or a clock in the future.

```bash
restic snapshots --no-lock --tag "$RELAY_APP" --json | python3 -c 'import datetime as d,json,sys,time; t=max(d.datetime.fromisoformat(s["time"]).timestamp() for s in json.load(sys.stdin)); sys.exit(not 0 <= time.time()-t < 25*3600)'
```

For the additional Fly snapshot drill, run the following separately.

```bash
snapshot
cp "$WORK/history.jsonl" "$WORK/backup-manifest.jsonl"
ops verify "$OWN" < "$WORK/backup-manifest.jsonl"
fly volumes list -a "$RELAY_APP"
: "${VOL_ID:?attached hive_events ID}"
fly volumes snapshots create "$VOL_ID" -a "$RELAY_APP"
fly volumes snapshots list "$VOL_ID" -a "$RELAY_APP"
```

Keep the backup and manifest in independently controlled encrypted storage. Choose a completed snapshot taken after the manifest verified. A restore must pass both database integrity and signed-event checks. The restore-only env setting takes precedence over any lease in the snapshot.

```bash
: "${RESTORE_APP:?new private drill app}" "${SNAPSHOT_ID:?completed snapshot}"
test "$RESTORE_APP" != "$RELAY_APP" && test "$RESTORE_APP" != "$TN_APP"
SECONDS=0
fly apps create "$RESTORE_APP" --org "$ORG"
fly volumes create hive_events -a "$RESTORE_APP" --region iad --snapshot-id "$SNAPSHOT_ID"
fly deploy . -c ops/hive-relay/fly.toml -a "$RESTORE_APP" --ha=false --no-public-ips --env HIVE_RELAY_READ_ONLY=true
fly ssh console -a "$RESTORE_APP" -C "/opt/hive/database.sh integrity"
fly proxy 18081:8080 -a "$RESTORE_APP" > "$WORK/restore-proxy.log" 2>&1 &
proxy_pid=$!
RESTORED=ws://127.0.0.1:18081
for attempt in {1..20}; do ops health "$RESTORED" && break; sleep 1; done
ops verify "$RESTORED" < "$WORK/backup-manifest.jsonl"
echo "Restore verified in $SECONDS seconds"
kill "$proxy_pid"
```

Kind 1 requires an exact ID. For a superseded kind 0 the CLI also accepts a valid newer profile for the same public key under NIP-01 ordering. Measure restore time with the actual room size. Keep dual writes if the run exceeds 30 minutes. Record volume size, daily growth, uptime, peak subscriptions and outbox age. Retire the disposable drill app through the normal resource process.

### Restore the independent copy at the original address

The release lead fences publishers, records the first missing write time, and retains the original app, IP allocation, certificate, DNS and volume. Cordon and stop every old Machine that could serve the hostname. Use the recovery account on a clean operator host. Select a dated snapshot and a reviewed image digest. The operator creates a **fresh** volume in the surviving region and a maintenance Machine with no services and no relay process. Read-only gateway mode alone would still let SQLite open its WAL.

```bash
: "${BACKUP_ID:?verified restic snapshot}" "${REGION:?}" "${RELAY_IMAGE:?reviewed immutable relay image}"
recover=$(mktemp -d "$WORK/recover.XXXXXXXX")
restic restore "$BACKUP_ID" --target "$recover"
test "$(sqlite3 -readonly "$recover/hive-backup.db" 'PRAGMA integrity_check')" = ok
fly volumes create hive_events -a "$RELAY_APP" --region "$REGION" --size 10 --scheduled-snapshots --snapshot-retention 14
: "${NEW_VOL:?fresh volume ID from preceding command}"
jq --arg vol "$NEW_VOL" --arg img "$RELAY_IMAGE" '.image=$img | .mounts=[{volume:$vol,path:"/data"}] |
  .env={HIVE_RELAY_READ_ONLY:"true"}' "$recover/machine.json" > "$recover/serving.json"
jq '.services=[] | del(.checks) | .env.HIVE_RELAY_OFFLINE_RESTORE="true" |
  .init={exec:["/bin/sleep","infinity"]}' "$recover/serving.json" > "$recover/offline.json"
fly machine create "$RELAY_IMAGE" -a "$RELAY_APP" -r "$REGION" --machine-config "$recover/offline.json"
: "${NEW_MACHINE:?new maintenance Machine ID}"
fly machine start "$NEW_MACHINE" -a "$RELAY_APP"
fly ssh console -a "$RELAY_APP" --machine "$NEW_MACHINE" -C "mkdir -p /data/backup"
fly ssh sftp put "$recover/hive-backup.db" /data/backup/restore.db -a "$RELAY_APP" --machine "$NEW_MACHINE" --mode 0600
fly ssh console -a "$RELAY_APP" --machine "$NEW_MACHINE" -C "/opt/hive/database.sh restore"
fly ssh console -a "$RELAY_APP" --machine "$NEW_MACHINE" -C "/opt/hive/database.sh integrity"
fly ssh console -a "$RELAY_APP" --machine "$NEW_MACHINE" -C "rm /data/backup/restore.db"
fly machine update "$NEW_MACHINE" -a "$RELAY_APP" --machine-config "$recover/serving.json"
# Keep the old machines stopped. Target this ID on every roster transfer.
export RELAY_MACHINE="$NEW_MACHINE"
ops/hive-relay/refresh-roster.sh
ops health "$OWN"
ops verify "$OWN" < "$recover/relay.jsonl"
ops verify "$OWN" < "$recover/website.jsonl"
```

Run the last three checks outside Fly through the original public hostname. Record time to first reply and time to complete both manifests. If Postgres has newer signed posts, take a fresh snapshot, seed the missing IDs privately and repeat the checks. Reconcile post-backup direct traffic against the drained old volume or mirror where available. Record any remaining loss window. Only after sign-off remove the freeze file on the replacement and roll its reviewed serving config with read-only disabled. Update the scheduler Machine ID. Confirm an approved post and a denied post on an existing connection. If the original app cannot be recovered, add its custom certificate on the replacement app, move the DNS records by the verification procedure above and repeat the outside checks before moving any publisher. Keep mirrors serving throughout. [Fly Machine configuration](https://docs.fly.io/flyctl/cmd/fly_machine_update)

## Switch routing

Before **each** phase, put its exact publish and read lists in the `[env]` section of the canonical release config as `TASKNODE_HIVE_PUBLISH_RELAYS` and `TASKNODE_HIVE_READ_RELAYS`. For every nondefault phase, including rollback to custom legacy fixtures, also set `TASKNODE_HIVE_OWN_RELAY` to the exact public OWN URL and `TASKNODE_HIVE_RELAY_APP` to the dedicated relay app name. Both apps must share a Fly private network. Task Node connects to the app’s private IPv6 port 8082 for EVENT only. Verify an API post there while the public test lane is at its connection ceiling. Readers and receipt keys use the public URL. Approve and land that config in the source used for routine releases. Check all four settings for conflicting Fly secrets. The helper verifies the local file against HEAD, its app name and both values before deploying the approved image. All ten process groups roll. Check release completion and per-Machine configuration; the single API response in `check_reads` only checks the served room list and original root IDs. `catch_up` separately verifies the relay contents.

```bash
phase "$DUAL" "$OLD"
check_reads "$OLD"
catch_up
check_post "${POST_ID:?new dual-write member post}" dual
check_outbox
catch_up
phase "$DUAL" "$OWN"
check_reads "$OWN"
catch_up
```

Before moving reads, notify independent publishers and confirm both sides acknowledged the same new member post. Ask a second browser to open a previously loaded tab and read it. Keep both writers for at least 24 hours. Record the daily backup and restore and fetch the root and a reply from each governance room on the owned endpoint. A rejected historical author can be seeded privately by exact signed event. Pending rows retain their IDs. Inspect failed rows with `SELECT id, publish_attempts, next_publish_at FROM hive_group_messages WHERE delivery_state='failed'`. For a confirmed policy denial, record the reason in the release evidence and its exact ID on a separate line in `$WORK/reviewed-failed.ids`. For an eligible post, correct the cause and requeue that exact ID with an authorized database role, resetting `permanent_rejections` and `publish_attempts` to zero, `next_publish_at` to now and `delivery_state` to pending. The worker rechecks eligibility. The gate blocks on any pending or unreviewed failed ID. Investigate any pending row older than five minutes or two consecutive failed one-minute relay probes.

```bash
check_outbox
catch_up
phase "$OWN" "$OWN"
check_reads "$OWN"
check_post "${OWNED_POST_ID:?new owned-only post}" owned
catch_up
```

## Roll back

Keep the owned volume, its hostname and the original room IDs. A rollback from the initial dual/legacy-read phase already has a legacy read path. From either phase reading **OWN**, first broaden reads and keep OWN mandatory for new writes using the first command below. From the initial phase reading **OLD**, start at the second phase command, which keeps legacy acknowledgement mandatory. The bridge lets every Machine finish serving a read set containing OWN and OLD before changing publishers. Keep both private transport settings, including `TASKNODE_HIVE_OWN_RELAY`, through the final explicit legacy phase. Removing the owned URL early can make a custom staging legacy relay look like an owned destination. Remove both settings together with both route overrides in `phase "" ""`. Freeze only after the last publisher has moved.

```bash
phase "$OWN" "$DUAL"     # owned-only starting phase
check_reads "$DUAL"
phase "$OLD" "$DUAL"
check_reads "$DUAL"
: "${RELAY_MACHINE:?single owned Machine ID}"
drain_owned
TASKNODE_HIVE_READ_RELAYS="$DUAL" node scripts/hive-relay-import.mjs "$OWN" < "$WORK/owned.jsonl"
backfill_legacy
check_outbox
phase "$OLD" "$OLD"
check_reads "$OLD"
backfill_legacy
# Commit removal of both routing overrides and both private transport settings.
phase "" ""
check_reads "$OLD"
```

The persistent write fence applies to existing connections. Restarting the single fenced Machine finishes the storage handoff before the database export. Keep reads on the union during this step. The export includes direct posts the polling worker missed. The importer verifies signatures, matches canonical roots, and idempotently records the posts in Postgres. Every recorded legacy target must return the signed IDs from the owned drain and a fresh Postgres snapshot. A refusal invokes the partial-handback decision below. If OWN is unreachable, preserve the volume, restore and reconcile the missing interval before declaring the drain complete. Preserve the fenced relay until the rollback owner signs off. A future cutover must refresh the live lease and explicitly remove /data/policy/frozen after the inventory and recovery checks.


## Staging sign-off record

Use one release record for the rehearsal. Enter the release lead, relay operator, membership approver, dates and staff hours. Attach the pre-deploy report, room inventory, counts missing per legacy relay, approved config revision, image digest and both transfer manifests. Record detection time separately from provisioning, restore and signed read-back. Include the revocation latency, public and private connection checks, two-sided and owned-only receipts, queue dispositions, peak readers, growth, complete monthly cost and rollback result. The service owner records the production decision after reviewing these measurements.

### Staging private-publisher check and operating limits

Use the dedicated staging relay during the dual-publish, legacy-read phase. Set `HIVE_GATEWAY_MAX_PUBLIC_CONNS=1` on that relay's staging release. The normal public ceiling is 384. Each public IPv4 address or IPv6 /64 gets 16 sockets, 64 new connections and 240 forwarded subscriptions per minute. Each socket gets 60 requests and 120 closes per rolling minute. Requests allow at most eight filters and 8 KiB. Excess requests receive CLOSED. Persistent excess or malformed controls disconnect the socket. Five bad signatures restrict writes from the source for one minute. Other policy denials restrict only that connection. Temporary failures spend neither write allowance. The private port accepts up to 32 publisher connections.

From a staging reader run the following in a terminal. While it holds the only public slot, post through the authenticated staging Hive web UI from a second terminal/browser. Record the post ID and run `check_post "$POST_ID" dual`. Confirm it appears on the legacy reader. Stop the holder, read that ID on OWN, remove the staging limit, then repeat the normal health check.

```bash
OWN="$OWN" node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { once } from "node:events";
import WS from "ws";
const holder = new WS(process.env.OWN);
await once(holder,"open");
await assert.rejects(once(new WS(process.env.OWN),"open"), /429/);
console.log("Public slot occupied. Submit the test post now.");
const heartbeat = setInterval(() => holder.ping(), 15000);
holder.once("close", () => { clearInterval(heartbeat); process.exitCode=1; });
JS
```

### Partial handback and ongoing service

If a mirror refuses historical events, record its reason and missing IDs. Keep reads on the union and keep the fenced owned volume. The lead may shorten the explicit legacy list only when **at least two independent mirrors** each return the entire drain and the fresh website manifest, the outbox gate passes, and the owner accepts the named exception in writing. Set `OLD` to those verified origins, set `DUAL="$OWN,$OLD"`, and commit the matching config at each step. Run `phase "$OLD" "$DUAL"`, `backfill_legacy`, `check_outbox`, then `phase "$OLD" "$OLD"`, `check_reads "$OLD"` and repeat both manifest checks. Keep this explicit phase across releases. Remove overrides only once every room's saved default destinations independently pass the original gate. If fewer than two copies survive, continue serving the union or restore OWN. Record the current route and incident owner at each handoff.

At cutover, publish the support contact in the member help channel. Members who see a 403 after signup or rotation send their account handle and **public** key through the authenticated support channel. The approver confirms control and the current linked wallet, reviews the pair, replaces a superseded key, installs and refreshes the lease, and has the member resend the saved draft. Target acknowledgement within one business hour and completion within four business hours. Escalate overdue requests to the named on-call owner. For removal, apply the database revocation immediately and refresh in the same incident. A rotation never inherits the old key's approval.

Set an external one-minute `node scripts/hive-relay-ops.mjs health "$OWN"` probe with a page after two misses. Every minute sample volume free space (`df -Pk /data`), database size (`du -sk /data/db`), memory use (`/sys/fs/cgroup/memory.current` versus `memory.max`) and OOM kills (`memory.events` or Fly host metrics). Page before volume free space falls below the DB size plus 1 GiB, at 50% free, above 85% RAM for five minutes, or on any new OOM kill. Alert on missing samples as well. Extend the volume before the next backup. The single Machine stops serving briefly during restarts and releases. Schedule the interval, retain a mirror read path and check the outbox after each restart.
