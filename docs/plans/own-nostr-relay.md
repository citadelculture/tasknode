# Moving Hive Chat to a Post Fiat relay

**Keep the public mirrors until an outside reader can recover a whole discussion at the same Post Fiat address after we lose the server.** A relay has two jobs in this move. It must preserve what people have already signed, and it must stop accepting new posts from a member whose access has been withdrawn. Keep production on Primal, nos.lol and Damus while the release lead measures what those providers retain. Fund a staging rehearsal only if the owner wants a permanent address with enforceable writer admission. The owner decides on production after seeing the return trip and its cost.

## What moves

Today a member signs a public Hive reply, Hive saves it in Postgres, and sends it to Primal, nos.lol and Damus. One receipt is enough to mark it delivered. If the only relay holding the reply drops it, the website still has its database copy. Someone reading the thread in another Nostr app may see a gap. No production count of such gaps is available.

A Nostr thread is a set of signed events. Copy the opening post and each delivered reply (kind 1) with their original IDs and signatures. The board’s author profile (kind 0) is replaceable, so verify the saved version or a valid newer version from the same author. Old copies stay where they are. Private Messages keep their encrypted inbox and routes. [History selected for transfer](../../ops/hive-relay/history.sql)

The proposed service is a separate Fly app in Ashburn. On one 1 GB machine a gateway checks incoming writes and passes accepted events to the open-source nostr-rs-relay store on a persistent volume. Anyone can read. The gateway checks the signature, room and approved author on each write, even on an existing connection. An approved key gets 30 writes per rolling minute. A private listener reserves space for Hive’s publisher when public connections are occupied. The operator keeps an independent daily backup and 14 days of volume snapshots.

Ownership lets Post Fiat restore the discussion where readers already look for it and apply the room’s admission policy there. It also gives us a place to test new signature formats later. Events today use secp256k1 Schnorr signatures. A quantum-resistant chat would need new author keys, a signature scheme readers can verify and a transition that prevents a reader being forced back to the old scheme. Moving storage delivers none of those changes. [Messages architecture](../wiki/architecture/nostr.md)

## Establish the baseline before copying

The release lead checks the stored relay addresses for every room, including archived rooms. Freeze the signed public history and record the event count and bytes. Ask each current provider for the same IDs on two passes and record the times. For each pass count zero, one, two and three verified copies. Record incomplete queries as unknown and repeat them. A receipt alone cannot establish that a copy survives.

If the owner needs only protection against losing one provider, two verified copies of every reply on both passes are sufficient for that narrower goal. Keep the public service and repair any gaps before purchasing additional storage. If the owner needs the Post Fiat address and admission policy, proceed even on a clean baseline. The counts then tell the operator how much history to recover and which gaps existed before the move.

## Rehearse the change in staging

Confirm the two apps share a Fly private network. Verify the permanent DNS records and certificate before placing the hostname in a signed post. The release lead and relay operator book two sessions at least 24 hours apart. Name a membership approver and someone on call. Use test accounts, a staging hostname and three controlled stand-ins for the public services. Keep production on its current routes. Complete each row before making the next change.

| Change | Who checks | Evidence required to continue |
| --- | --- | --- |
| Seed the owned store privately | Relay operator | Match the event count and bytes. Restore the independent SQLite backup on a fresh volume with the relay stopped. Install a fresh writer list, start read-only, and read the entire backup and website inventory through the original hostname from outside Fly. |
| Open the relay to writers | Membership approver | Remove an approved account/key pair. Hive must refuse its next post before saving it. Refresh the gateway and verify its next direct write fails on the same open connection. Set the staging public ceiling to one. Hold its only connection open. A second approved member must post through Hive and see the same reply on both relays. Restore the usual ceiling. |
| Add a publisher | Release lead | Keep readers on the mirrors. Require the owned relay and at least one mirror to acknowledge a fresh reply, then retrieve it from both. If one required side is down, Hive keeps the same signed reply pending. |
| Move readers | Release lead | Announce the owned address to independent publishers. Point readers there and keep publishing to both sides for 24 hours. Complete a daily backup and restore, reconcile pending and failed posts and check the full inventory. |
| Retire the staging mirrors | Relay operator | Publish to owned alone. Check its receipt and read the reply. Then complete the return below, including a post submitted directly to the relay. |

**Writer removal has two clocks.** The website sees the database change immediately. The operator refreshes the gateway after every change, with a scheduled refresh every five minutes as a fallback. If renewals stop, the independent monitor pages ten minutes after the last success. At 25 minutes from issue the gateway’s list expires and all writes stop. Earlier individual expirations take effect sooner. Reads remain available. Stop renewal and verify all three outcomes in staging.

**Recovery has two measurements.** Record when the first reply becomes readable and when the last expected signature is verified. The proposed acceptance limit is 30 minutes from requesting replacement storage through that last check. Record detection time separately. On one local CPU with 1 GB of memory, private seeding took 22.9 seconds for 1,024 events, down from 156.7 seconds after removing the public-client pacing on loopback. Restoring a 1.72 MB backup and independently reading all 1,024 signed events took 19.2 seconds. This excluded internet transfer and Fly provisioning. At 64 IDs per read and 1.05 seconds between reads, 100,000 IDs consume over 27 minutes in waits alone. Above that size a 30-minute recovery promise leaves little time to replace the Machine. Measure it on the intended inventory. [Recovery verifier](../../scripts/hive-relay-session.mjs)

## Return without stranding a reply

1. The lead first gives every Hive reader both routes. From owned-only, keep publishing to owned until every serving instance advertises both. Then switch all publishers to the mirrors.
2. Once the last publisher moves, the operator stops owned writes and restarts the store to flush it. Export its final events and import direct replies into Hive. Take a fresh database export for website posts too.
3. Each mirror must return every signed ID from **both** exports. Only then narrow reads, verify once more and remove the temporary settings. If one provider refuses historical replies, retain both read routes. The owner can authorize an explicit list of two mirrors after each returns both complete exports and the outgoing queue is clear. Record which provider refused which IDs. Keep that list across releases until every saved default passes again. A single complete mirror leaves the owned volume and read route in service. In the local drill, two stand-ins each returned all ten events, including a direct-only reply. [Operator commands and sign-off record](../../ops/hive-relay/RUNBOOK.md)

## Keeping the address open

A member who signs up or rotates a key contacts Hive support from their account with their handle and public key. The approver checks the linked wallet, installs the reviewed pair and refreshes the gateway. The proposed commitment is to acknowledge a request within one business hour and complete it within four. Name the approver and backup before advertising those hours. A key removal takes priority over the signup queue.

The operator schedules a daily encrypted backup to independently controlled storage. A separate monitor pages when the newest copy is more than 25 hours old or the roster heartbeat reaches ten minutes. Page on two missed outside reads, an OOM kill, sustained RAM above 85%, or less than half the volume free. SQLite needs room for a second copy. A single-Machine restart interrupts reads and writes. Keep a public mirror readable if that interruption exceeds the service owner's limit.

The runbook gives exact database grants, an app-scoped Fly credential, cron paths and heartbeat transport. It also documents the public gateway limits: 16 connections per source, 60 subscription requests and 120 closes per socket per minute, and a separate private publisher lane. Temporary failures consume no rejection allowance. Five invalid signatures restrict writes from the same address for one minute. An ordinary policy refusal affects only the writer's connection. [Operator procedures](../../ops/hive-relay/RUNBOOK.md)

## Decide who operates the address

Cap the rehearsal and inventory at $1,600: eight active hours each for the lead and operator, four shared hours for inventory, approvals and incident handling, and $100 in expenses at a planning rate of $75/hour. Record actuals. A failed gate ends the trial.

A Fly planning month costs about $14: $6.70 for the machine, $1.50 for a 10 GB volume, $2 for 100 GB outgoing traffic, $0.80 for billable snapshots and $3 for independent backup. Four staff hours a month bring the first year to $3,768 plus setup. Flotilla advertises a custom domain and export/import at $300 a year before labor. Nine extra minutes of staff time per month use up Fly’s hosting-price advantage. Ask the managed provider to pass the same tests with original signatures and price the private connection Hive would need. Compare first-year totals including integration. [Fly prices](https://docs.fly.io/about/pricing) · [Managed offer](https://flotilla.social/articles/hosting-with-flotilla)

The owner must accept the measured interruption and the loss window. Hive polls every five seconds for direct replies, but it can miss one. If the volume fails, as much as a day of unimported direct posts can disappear since the last successful independent backup. If the owner needs uninterrupted independent reads through a regional failure, keep a mirror as a read route. A missed backup blocks cutover. Repeat the gates with actual providers before retiring a production mirror.

## Shipping the web service before moving any room

The release lead can ship this version on the original routes after a clean address audit and a populated migration rehearsal inside the maintenance window. Members need no new approval and the website keeps using the three public relays. If all three are down or refuse an eligible reply, Hive keeps its signed ID and retries every 15 seconds indefinitely.

| What changes now | Why it applies to today's rooms |
| --- | --- |
| Account and wallet eligibility | Hive refuses posts and imports from blacklisted accounts or a signing identity disconnected from its linked wallet. If an author loses eligibility while a reply waits, only its sender sees the stopped-delivery notice. |
| Expiring posts | The website keeps a permanent feed, so it declines external posts that ask to disappear. Hive's composer already creates durable posts. |
| Sending twice | The first sender reserves 15 seconds for delivery. A repeated submission returns the current status. A repeated import preserves the original sequence and delivery address. |
| Room addresses | Hide unsafe addresses, check DNS before dialing and refuse posts when either required route is missing. A governance post cannot accidentally land in the main room. A broken room can retry without suspending the others. Blank routing overrides stop startup. |
| Database | Migration 179 gives up immediately on a busy message table. Migration 180 validates old rows and builds the index concurrently. For reversal, stop writers and run the tested script that archives failed rows before the old worker starts. |

Individual relay receipts, four-at-a-time retry batches, backoff up to 64 minutes and a stop after six definitive refusals start only when the owned publisher participates. The PR description lists the decisions for the default release. The service owner signs the measured copy counts, recovery time, potential loss of direct posts and staffed first-year cost before proposing production cutover.
