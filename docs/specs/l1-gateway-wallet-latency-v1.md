# Faster payments in the Task Node wallet

## Where this lives in the app

[Wallet box](../../superstructure/l1-wallet-and-fastpay/component.toml) ·
[Current wallet](l1-wallet-and-fastpay.md) · [Gateway](chain-replay-and-indexers.md)
· [Account boundary](accounts-and-auth.md). Track C candidate against `3c42d05b`.
Open Wallet → Post Fiat L1 → Send, or use `#l1-wallet` and unlock locally.
The network switch, Legacy mode, fees and consensus rules stay unchanged.

## What changes for members

- As a sender, I can leave after **Final (certified)**. Validators signed my
  payment and the proxy saved it to disk. The recipient cannot spend it yet.
  I cannot spend my change yet. I should never send the payment again.
- As a recipient, I can use the payment once validators have applied it.
  **Spendable** requires signed evidence from a quorum. A balance refresh or
  a push alone cannot establish that. Send shows this status to the sender.
  The recipient continues to use the wallet's owned objects.
- As a returning sender, I can open Send and use **Retry apply** under
  **Stalled apply recovery**. This replays the saved certificate. It creates
  no new order, signature or charge. A lost enqueue reply leaves durability
  unknown. A confirmed certificate remains final through an apply delay.
- As a member who signs out, I expect my wallet socket to stop immediately
  on that server, including queued requests and replies already on their way.

## How it fits together

Browser `Send.jsx` → `core.js` → `lib/fastpay.js` → same-origin
`/api/l1/rpc` → Fly gateway (iad) → authenticated `navcoin-relay` (EU) →
wallet-proxy (EU) → active validators. Normal transfers use the same gateway.
Only the browser signs. The relay accepts its configured bearer and Origin
and injects its own upstream credential. No browser-supplied credential passes.
Existing `postfiat-local-rpc-v1` envelopes, id matching and notifications stay valid.

### Clocks and release evidence

- **CERT**: starts when the first `owned_sign_v3` request leaves the client. Stops when the client holds a quorum of verified votes from distinct validators **and** the proxy has acknowledged that the certificate is stored durably in its outbox.
- **APPLY**: same start. Stops at the `owned_apply_v3` response carrying a quorum of verified, distinct, signed acknowledgements, retries included. This is the clock of the existing release gate (`docs/specs/network-benchmark-v1.md` §8, "FastPay T2 release gate").
- **L1**: starts at submission of `mempool_submit_signed_transfer_finality`. Stops at the matching certified block receipt whose result code is *accepted*. A committed block with a rejected receipt is a failure, not a sample.

All three exclude fee quotes, balance polling and, for FastPay, later block anchoring.

A gate passes only on a run of at least 50 consecutive sends with zero failed or unverified sends, using nearest-rank percentiles (ranks 25 and 48 of 50). p99 is taken from a second run of 200 sends (rank 198). Report each route, network and committee size separately. Never pool them.

| Gate | Clock, route | p50 | p95 | p99 | Max |
|---|---|---:|---:|---:|---:|
| G1 | CERT, direct, `r11` | ≤ 300 ms | ≤ 400 ms | ≤ 500 ms | ≤ 1,000 ms |
| G2 | CERT, Task Node route, `r11` | ≤ 500 ms | ≤ 800 ms | ≤ 1,000 ms | ≤ 1,500 ms |
| G3 | APPLY, direct, `r11` (existing T2 gate) | ≤ 500 ms | ≤ 1,000 ms | ≤ 1,000 ms | every send > 1 s is flagged and its trace kept |
| G4 | APPLY, Task Node route, `r11` | ≤ 500 ms | ≤ 1,000 ms | ≤ 1,500 ms | same flag rule |
| G5 | CERT and APPLY, direct, `r12` candidate, 17 distinct validators | same as G1 and G3 | | | |
| G6 | L1, direct, `r11` | ≤ 3.5 s | ≤ 5.0 s | ≤ 6.5 s | ≤ 8.0 s |
| G7 | L1, Task Node route, `r11` | ≤ 4.0 s | ≤ 5.5 s | ≤ 7.0 s | ≤ 8.5 s |
| G8 | L1 time spent outside the consensus round, any receiving validator | ≤ 400 ms | ≤ 1,000 ms | — | ≤ 2,000 ms |

G2 is the browser promise. One validator round still requires a subsequent
browser-to-proxy durable acknowledgement. On 2026-12-16 the EU proxy measured
1, 1, 192, 192, 230, 230 ms to r11. CERT costs at least 230 ms and APPLY
460 ms before the browser, Fly and relay path. Only 40 ms remains in G4.
The provisional 60 ms handler and persistence allowance already puts that
placement over budget. G3/G4 remain binding. r12 needs RTT(17) and twice
RTT(17), both unknown. The old r8 273 ms vote median excluded durability.
The pre-#783 Task Node medians (25 each) were 5.95 s APPLY and 15.81 s L1.
Five direct APPLY and two direct L1 sends after #783 cannot establish a
distribution. No post-fix browser or r12 baseline is asserted.

Provisional median budgets in ms, summed across rounds. These are ceilings
for selecting a placement. They do not predict the current route.

| Gate | Browser ↔ gateway | Gateway auth + dispatch | Gateway ↔ relay | Relay ↔ proxy | Proxy + disk | Validator wire | Handlers or admission + round | Browser verify + save | Total |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| G2 | 120 | 10 | 10 | 10 | 45 | 230 | 30 | 45 | 500 |
| G4 | 60 | 10 | 10 | 10 | 24 | 320 | 36 | 30 | 500 |
| G7 | 200 | 20 | 40 | 20 | 100 | 100 | 3500 | 20 | 4000 |

Use each row's fractions for provisional tail allocations at each numeric
gate limit. Evaluate whole sends at each rank. Never add measured percentiles.
For G7 allow 400 ms of 3500 for admission and forwarding. Consensus has
ranged from 2.1 to 4.1 s and stays outside this change.

### W2 gateway and relay

| ID | Observable requirement | Named test |
|---|---|---|
| W2.1 | A cold burst shares one lookup per socket. Its positive result expires within 5000 ms of lookup start or at session expiry, whichever comes first. | 25 parallel votes |
| W2.2 | Each of 25 validators can receive the same order before any replies. | 25 parallel votes |
| W2.3 | An outstanding id cannot be reused, including across reads and submissions. | duplicate during fan-out |
| W2.4 | A late response after logout, account revocation, device removal or source-account merge cannot reach the browser. | local invalidation |
| W2.5 | Only numeric durations and server times enter optional diagnostics. | safe hop timings |

Enable `L1_GATEWAY_PARALLEL=true` on both hops (default false). The active
path uses `L1_GATEWAY_SESSION_TTL_MS=5000` by default, clamps to 5000 and
disables caching at 0. A socket holds one validation and one shared refresh.
Each inbound frame checks once after upstream opens. Check the lease again
synchronously at dispatch. Local invalidation closes matching sockets even
during asynchronous work. Never accept a late lookup across invalidation.
`L1_GATEWAY_COMMITTEE_SIZE` defaults to 25, range 1–25. Bound outstanding
frames by max(32, 2 × N + 16). Two vote batches plus 16 reads fit at 25.
Eight pending submissions remain the limit. Distinct validator targets for
the same method and exact signed order share one slot, bounded by N. Each
apply or mempool write takes its own slot. Keep the 1 MiB frame limit,
64 relay connections and 16 concurrent relay HTTP reads.

### W3 browser and proxy contract

| ID | Observable requirement | Named test |
|---|---|---|
| W3.1 | The exact certificate is in local recovery storage before enqueue. | durable transfer |
| W3.2 | Only an explicit durable reply for that certificate returns certified. | ambiguous enqueue |
| W3.3 | Only distinct signed acknowledgements for that payment unlock Spendable. | signed apply quorum |
| W3.4 | After disconnection or reload Retry apply reuses exactly the saved certificate. | stalled recovery |
| W3.5 | An older proxy receives the original one-field apply request. | older proxy |

`VITE_FASTPAY_CERTIFICATE_FINALITY=true` opts Send into
`certificateFinalityMode: true` (both default off). Merge and unwrap keep
their existing calls. Read `owned_recovery_capabilities.result.durable_enqueue
=== true` alongside the committee. Without advertisement, use ordinary
`owned_apply_v3({cert_json})`. No early finality. With support, verify
ML-DSA-65 signatures on the canonical transfer v3 signing bytes, using
`postfiat-l1-v2/owned-transfer/v3`. Check unique active ids and keys. Persist
only the public certificate scoped to chain, wallet and certificate digest.
Send `owned_apply_v3({cert_json, return_on_durable_enqueue:true})`.
The proxy must fsync before returning `ok:true` and
`result:{durable_enqueued:true,certificate_digest:<96 lowercase hex>}`.
The digest must equal the wallet WASM digest. A timeout or malformed reply
keeps recovery available without claiming durability. A storage failure
blocks enqueue and surfaces an error.

The proxy retries idempotently until quorum even if the tab closes.
The browser joins via ordinary `owned_apply_v3({cert_json})` with identical
bytes. Require `applied:true`, matching `certificate_digest` and
`apply_acknowledgements` containing signed FastPayApplyAckV1 records.
Verify each counted record with `wallet_verify_fastpay_apply_ack` and the
corresponding committee key. Check digest, lock, epoch and domain. Timeout
after 15 s or invalid evidence enters stalled recovery. On reload revalidate
the saved certificate against the active committee before replay. Retain it
on failure. Never automatically sign again. HTTP 402 certificate consumers
must use the same durable boundary before releasing content.

### W7 gateway placement and Step 0

| ID | Observable requirement | Named test |
|---|---|---|
| W7.1 | At least 90% of each median is attributed on both routes. | Step 0 browser and direct traces |
| W7.2 | The selected gateway, navcoin-relay and proxy share the region with the lowest measured quorum RTT. | regional RTT matrix |

Enable `L1_LATENCY_DEBUG=true` temporarily on both hops (default off).
Measure gateway_auth_ms during validation, gateway_forward_ms from ingress
to upstream send and relay_hop_ms from relay ingress to proxy dispatch.
Subtract nested auth time. Match isolated test bursts by server timestamp
and order, with synchronized clocks. Measure network residuals against
proxy ingress and browser send/receive. Never log parameters, ids or credentials.
Use a fresh directory for each 50/200 browser CDP and direct benchmark,
keeping measurements.jsonl, samples.jsonl and trace.jsonl even on failure.
Collect keep-alive RTT to every validator in every candidate region. If no
region fits 2 × RTT(k) + 60 ms ≤ 500 ms, report failed by placement and the
matrix. At minimum reduce RTT(k) to 220 ms, further by half the measured
additional path overhead. Never lower quorum or select a lucky rerun.

| Pending hypothesis | Trace to settle it before changes |
|---|---|
| W1 SSH overhead | Compare tunnel and mutual TLS on identical payloads and placement. |
| W2 database versus ocean crossing | Compare auth spans to Fly and relay send/receive times with cold and warm cache. |
| W5 validator slowdown | Bisect r8 to r11 with load_state_ms, verify_ms, sign_ms, lock_fsync_ms and journal_ms. |
| W6 non-proposer delay | Correlate admission, forward sent/received, proposal built, round start and certificate after idle. |

### Safety and release checks

Named tests here include required external release checks. A name alone
does not indicate a pass.

| ID | Required outcome | Named test |
|---|---|---|
| I1 | Forged ML-DSA-65 votes or acks never count. Consensus still verifies ML-DSA-87. | forged vote and signed apply quorum, consensus signature replay |
| I2 | A restarted validator refuses a conflicting order after releasing a vote. | kill before and after lock fsync |
| I3 | The active threshold is floor(2N/3)+1 or higher, 5/6 and 17/25. | four of six and seventeen of twenty-five |
| I4 | A durable certificate survives restart and applies exactly once. | kill after enqueue and before terminal append |
| I5 | Revocation blocks locally at 0 ms and elsewhere within 5 s. Custody fields and credential echoes never cross. | local invalidation, remote expiry, parallel custody and token rejection |
| I6 | Socket caps, IP buckets and peer limits hold under abuse. | 66 outstanding frames, ninth submission, abusive peer and client soak |
| I7 | Mixed versions interoperate during rollback with no downtime. | older proxy, serial rollback, rolling canary |
| I8 | Count success only with a verified accepted receipt and expected balance changes. | rejected receipt and both balance deltas |

Instrument first. Establish Step 0 before changing placement. Canary the
relay then gateway with caching and parallelism, then the proxy capability
and browser flag. Require crash tests and sustained load at the raised cap.
Change only one validator at a time on r11, waiting for rejoin and signing.
Roll back Send by clearing its build flag and redeploying. Keep recovery and
the outbox running. Disable cache with TTL 0, restore serial forwarding
with the parallel flag off on both hops and restore the prior region.
Restart one instance at a time. Keep old JSON support throughout.

Review status is pending. The external consumer standard, earlier W0–W4
spec, Text Improvement Harness and independent Gemini review are unavailable
in this checkout. Reconcile the earlier workstreams before release. Require
one score ≥75, then the nine-run gate ≥86 and a filed independent review
with zero open findings. No live gate is claimed here.

## Local verification record

Track C measured five paired loopback bursts with Node 24.22.1. Each used
25 distinct targets, one synthetic order with a 20,000-character field and
a 4 ms timer per simulated session lookup. The proxy immediately answered
each vote. Start at the first browser-stub send and stop at the 25th
request parsed by the proxy stub. Count all getSession calls through the
25th response, excluding the upgrade. Force the cached upgrade to expire
before the first vote. The original source came from `3c42d05b`.

| Gateway | Calls per burst | Arrival times in ms, in run order | Median |
|---|---:|---|---:|
| Original | 75 | 223.49, 222.82, 218.62, 228.96, 234.96 | 223.49 ms |
| Parallel, cold cache | 1 | 17.86, 15.34, 17.57, 17.54, 16.51 | 17.54 ms |

The test measures gateway dispatch on loopback. It excludes real Postgres,
the WAN, validator work and proxy disk writes. No payment gate uses this
sample. For a local comparison, run
`node --test server/l1/gateway-latency.test.mjs`. The serial rollback
case exercises the retained two-inbound, one-outbound check path.

- [Gateway tests](../../server/l1/gateway-latency.test.mjs) exercise both
  capacity bounds, delayed and revoked lookups, command commit and rollback,
  and the relay. The repository tests use a simulated PostgreSQL driver.
- [FastPay tests](../../src/features/wallet/l1/lib/fastpay-finality.test.mjs)
  use generated validators, the server encoder and the wallet WASM verifier.
  A storage quota probe runs before voting. Reload requires the same wallet
  and committee. Keep data for manual recovery if the committee has rotated.
- [Send tests](../../src/features/wallet/l1/lib/fastpay-send.test.mjs) run
  the screen with simulated React hooks. A real signed-in browser, actual
  proxy capability and fsync, crash tests and placement remain release checks.
