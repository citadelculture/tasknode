# Independent Task Node PR494 review — 2026-12-07

Public COMMENT: https://github.com/postfiatorg/tasknode/pull/494#pullrequestreview-6223698578

## Review and verdict

Independent review of the complete five-file PR494 change at **26c5202c612110fc405ecb238058fbd5c230c727**, against **a91dad931ca65f7d4fadb8e8a4877766181b8b24**. Verdict: **qualified no confirmed findings in the reviewed scope**, not a merge approval or a production-readiness claim.

The implementation and prerequisite work belong to **goodalexander**. Required merge order is **[PR487](https://github.com/postfiatorg/tasknode/pull/487) → [PR491](https://github.com/postfiatorg/tasknode/pull/491) → PR494**: PR491's base is PR487 head `a6488cc6863f150a14fa6734ae313d33ca70bf91`, and PR494's base is PR491 head `a91dad931ca65f7d4fadb8e8a4877766181b8b24`. The two-fresh-observer/current-row enforcement comes from PR487; pre-window date equivalence comes from PR491. Reviewing PR494 alone does not establish that either prerequisite is deployed.

Concrete boundaries checked:

* [Reader lines393–450 and496–520](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/server/l1-uptime-feed.js#L393): metric/source lists are exact and ordered, unknown/prototype-name metrics fail, v1 served days exclude `on_time_blocks`, and v2 served days require it. A structurally malformed third attestation (negative, string, null, noncanonical numeric literal) rejects the **whole feed before signature/quorum processing**. It is not a tolerated third-observer fault.
* [Claim validation lines211–245 and280–296](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/server/l1-uptime-feed.js#L211): a structurally valid, correctly signed observer with a missing v2 field or `on_time_blocks > signed_blocks` is excluded individually. Two remaining good observers are sufficient **only with a served array matching their reconstructed rows**. Leaving the bad observer in the served result rejects the bundle. Two excluded observers produce indeterminate/no new bindings/no credits/no revocations.
* [Signed body lines141–150](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/server/l1-uptime-feed.js#L141): both `window_spec` and validator claims are authenticated. Transplanting v1 attestations into v2, altering on-time counts, and recomputing only the digest cannot create a valid signature. The original controls use independently serialized bodies and public synthetic fixture seeds only.
* [Reconciliation lines330–362](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/server/l1-uptime-feed.js#L330): on-time differences do not define policy agreement; the selected observer's whole row is retained. Lower score with two / median with three and observer-ID tie breaking remain in force. Controls cover all observer positions and ordering permutations, distinct pre-window dates, and exclusion of an in-window date-disagreement row. On-time zero and signed-count boundaries do not change signed-based participation or credit eligibility.
* [Raw-number parsing lines553–575](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/server/l1-uptime-feed.js#L553) is reached by the real [fetch path at lines45–64](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/server/l1-validator-access.js#L45). An already-parsed JavaScript object cannot retain numeric lexical spelling; raw-text controls exercise that boundary under Node24.21.0.

Validation actually run locally: **93/93 existing focused Node tests**, **125/125 original offline cases**, and independent Python integer arithmetic for **48 rows / 992 day records** across v1/v2. Both fixture versions yield served `(observed_days,mean_bps,streak)` values: v0 `(28,9900,28)`, v1 `(4,9850,4)`, v2 `(3,9800,3)`, v3 `(28,9307,1)`, v4 `(28,2450,0)`, pending v5 `(0,null,0)`.

The new fixture matches upstream postfiatl1v2 commit `c3cf4670bc52f0b91e24374796b04ed57eead8f4` byte for byte, SHA256 `09abb678cb3c19871b4834d5126ad732b879cf4781652b583e3609bc89ad0906`. The inherited 42-vector file matches `614e0de27db27499d9d508baddb5b7ec6ad865dd`, SHA256 `6191b0764cabc8471ce08aa7a45a4d01e17bc9125f5539be37278624e7be071a`. README provenance is accurate. The new 1,146-line fixture fits the 1,300-line exception (owner goodalexander, removeBy2027-11-30); the actual file-size checker passed.

CI wiring: `.github/workflows/ci.yml` runs `npm run check`; package scripts route through `check:fast`/file-size and `test:unit`, including reader/freshness/access/agreement suites. The extra `l1-uptime-rewards.test.mjs` was run explicitly here; it is not individually named in `test:unit`. Separately, GitHub reports head workflow run [47470161197](https://github.com/postfiatorg/tasknode/actions/runs/47470161197) successful and prior run47470160005 cancelled. Local results are not claimed as hosted CI.

Limits: no upstream edits, deployment, live-feed exercise, real keys, database integration, full application build, cryptographic implementation audit, or merge approval. The included replay fetches public pinned source/dependencies, then exercises offline fixtures. These passes support the stated narrow verdict, not exhaustive correctness. The immutable report includes original control source, all commands, raw stdout/stderr, exit codes, source hashes and a fresh-download replay procedure; its URL will be supplied with the paid-task evidence.


## Complete changed-file coverage

| Changed file | Inspection and verification |
| --- | --- |
| server/l1-uptime-feed.js | Entire reader and every changed hunk; signed-body, schema, semantic validation, numeric parser, quorum/served-row paths. |
| scripts/l1-uptime-feed.test.mjs | All changed test additions: v2 fixture acceptance; exact metric/source pairing; served vs attestation field presence; strict bounds and raw numeric spellings; mixed metrics; preserved diagnostic on-time selection. Existing tests run unchanged. |
| scripts/fixtures/l1-uptime-feed/postfiat-validator-uptime-v1.metric-v2.fixture.json | Whole 241,045-byte fixture compared against pinned upstream; all served and signed day arithmetic recomputed, including zero-block days, recovery floor and pending empty days. |
| scripts/fixtures/l1-uptime-feed/README.md | Provenance, hash, source commit, consumer names, and file-size explanation compared with actual files. |
| quality/file-size-limits.json | Only new fixture exception: 1,300 lines, named owner and expiry; actual 1,146 lines and repository checker exit0. |

## Source hashes and permalinks

All hashes refer to PR494 head, not an unpinned branch. Integration files are included as context. The full five-file diff is reproducible with `git diff a91dad931ca65f7d4fadb8e8a4877766181b8b24 26c5202c612110fc405ecb238058fbd5c230c727` in the public tasknode repository.

| File | Changed | Lines | SHA256 |
| --- | --- | --- | --- |
| [quality/file-size-limits.json](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/quality/file-size-limits.json) | True | 63 | a10890827308e43870ac6b3b3d8a9d07c1e2e30dd9f768ece9ce844732398c86 |
| [scripts/fixtures/l1-uptime-feed/README.md](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/scripts/fixtures/l1-uptime-feed/README.md) | True | 13 | 0923889fb8b6fa27c7f297bb6c156120314111285450581eda4e2e7cb8d8e5b6 |
| [scripts/fixtures/l1-uptime-feed/postfiat-validator-uptime-v1.metric-v2.fixture.json](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/scripts/fixtures/l1-uptime-feed/postfiat-validator-uptime-v1.metric-v2.fixture.json) | True | 1146 | 09abb678cb3c19871b4834d5126ad732b879cf4781652b583e3609bc89ad0906 |
| [scripts/l1-uptime-feed.test.mjs](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/scripts/l1-uptime-feed.test.mjs) | True | 616 | be6e4c50222e0d9d5d46251e9e2222aec1d1ffcace520d05dda0d83078a5d1de |
| [server/l1-uptime-feed.js](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/server/l1-uptime-feed.js) | True | 682 | ef7341aef0a0147f0f91ee69cb9f6603df2b02a026570c0ddaa567eeda4ce2da |
| [package.json](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/package.json) | False | 244 | ce5e1261fa23c39065c917ec577431c132f7e203fff5379bfa8a32dff812e1e4 |
| [package-lock.json](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/package-lock.json) | False | 7163 | 2da180786981b659a15ab5f9099fd46b239164b8c9ef51e1751cc671c91eaf83 |
| [.nvmrc](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/.nvmrc) | False | 1 | 73fb1b615e2043a933be1c0895cde4358036acc28d785692509b822aa53c761f |
| [.github/workflows/ci.yml](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/.github/workflows/ci.yml) | False | 168 | 426e00886b7bed08828afed8cce015216c9c9ef9d30fbadc0b18bf4e4d2286b4 |
| [server/l1-validator-access.js](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/server/l1-validator-access.js) | False | 321 | 708e414851cd3ae892d2e35d7274bca9e5e10d2a0893cd429d56279b4944abb7 |
| [server/l1-validator-identity.js](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/server/l1-validator-identity.js) | False | 139 | d6ad9922e10580b0185d8bd20457620746e6005fcca3d700ed3eb6a4aaf17074 |
| [server/l1-validator-uptime.js](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/server/l1-validator-uptime.js) | False | 38 | faddb98e42ae0b3f093d52f1864fbd7b198aa1de65afc4bd97af87a48a8899fd |
| [scripts/check-file-size.mjs](https://github.com/postfiatorg/tasknode/blob/26c5202c612110fc405ecb238058fbd5c230c727/scripts/check-file-size.mjs) | False | 153 | cd11de89cb39625c5e4e7563c319f1ee3d01d796d850f88acb46152a7bf86336 |

## Replay from a fresh anonymous download

Requirements: Python3.12 or later, Node24.21.0 or later within24.x, npm11.x, and network access to public GitHub and the npm registry. No login, vault, account credentials or live service is needed. Dependency installation uses the pinned lockfile with lifecycle scripts disabled. The program derives ONLY the publicly documented synthetic fixture signing seeds; it never loads real keys.

Save this immutable report as `REPORT.md` in a new empty directory, verify its SHA256 against the submitted value, then extract the original control files:

```sh
python3 - <<'PY'
import json, pathlib, re
p = pathlib.Path('REPORT.md')
m = re.search(r'<!-- REVIEW_FILES_JSON -->\n```json\n(.*?)\n```', p.read_text(), re.S)
assert m, 'missing embedded files'
for name, text in json.loads(m.group(1)).items():
    q = pathlib.Path(name)
    assert not q.is_absolute() and '..' not in q.parts
    q.parent.mkdir(parents=True, exist_ok=True)
    q.write_text(text)
PY
python3 replay.py
```

Expected replay exit0: source hashes13/13; two anonymous upstream byte comparisons; npm ci; 93 native focused tests; 125 original independent cases; 48-row/992-day arithmetic and fixture hashes; file-size check. `replay-logs/commands.json` records each actual command and exit code; corresponding `.stdout` and `.stderr` files retain raw output. A fresh source tarball is downloaded at the exact PR head when `--source` is omitted. The optional `--source` flag is only for a pinned existing checkout and is not the fresh-download demonstration.

The publication-time report contains the original local executions below. The anonymous fresh-download execution is performed after this immutable report is published; its actual result and report SHA256 accompany the official submission. This avoids claiming a future execution inside its own immutable artifact.

## Original commands and raw execution results

`npm-ci` and `head-focused` ran from the pinned source root; `independent` and `fixture-audit` ran from the review directory with `source` pointing at that root; `file-size` ran from the source root. Node version24.21.0. No local test output is hosted-CI evidence. The GitHub observation and separate workflow IDs are embedded below.

### npm-ci

```json
{
  "command": [
    "npm",
    "ci",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund"
  ],
  "exitCode": 0,
  "node": "v24.21.0"
}
```

stdout:

```text

added 406 packages in 4s

```

stderr:

```text
npm warn deprecated text-encoding@0.6.4: no longer maintained

```

### head-focused

```json
{
  "command": [
    "node",
    "--test",
    "scripts/l1-uptime-feed.test.mjs",
    "scripts/l1-uptime-freshness-vectors.test.mjs",
    "scripts/l1-validator-access.test.mjs",
    "scripts/l1-validator-agreement.test.mjs",
    "scripts/l1-uptime-rewards.test.mjs"
  ],
  "exitCode": 0
}
```

stdout:

```text
✔ the Python-signed fixture verifies and reads the same (44.863666ms)
✔ a feed signed by postfiat-node on the live devnet verifies (21.537459ms)
✔ one wrong observer is dropped; two make the feed indeterminate and revoke nobody (247.624041ms)
✔ every field of a served row is covered by the signatures (132.189208ms)
✔ stale, replayed, another chain, moved constants (84.596875ms)
✔ canonical JSON is the bytes the other implementations sign (0.098042ms)
✔ observers that share a state and differ on the credit or the grace date do not agree (1.565708ms)
✔ two-observer first_active_date agreement treats pre-window dates as equal and keeps recovery_floor_date exact (2.944375ms)
✔ too few days are not judged outside the ramp-in (0.801959ms)
✔ full structure check runs on the whole feed before reading attestations (30.4765ms)
✔ odd JSON number forms (5.0, 5e0, -0, unsafe integers) are refused in feed and keyset text (95.156041ms)
✔ the Python-signed metric v2 fixture verifies byte-for-byte with on_time_blocks (69.901708ms)
✔ metric v1 and v2 reject mixed, reordered, missing, extra credit_sources and unknown metric_version (12.421083ms)
✔ v1 rejects on_time_blocks and v2 requires on_time_blocks on every day (172.586042ms)
✔ on_time_blocks must be a strict non-negative integer and at most signed_blocks (142.833542ms)
✔ mixed-metric observers cannot form agreement; v2 observers with differing on_time_blocks agree (57.587959ms)
✔ the vectors file is the one copied from postfiatl1v2 (0.736042ms)
✔ vector: three fresh observers agree (33.307417ms)
✔ vector: two fresh observers agree; the third went stale after the bundle was made (21.020916ms)
✔ vector: two fresh observers agree; the stale third is left out of the served rows (20.173458ms)
✔ vector: two fresh observers agree; the fresh third disagrees on validator-3 (19.480625ms)
✔ vector: one fresh observer and two stale ones (18.672125ms)
✔ vector: two stale observers agree; the one fresh observer disagrees (18.411542ms)
✔ vector: a stale observer cannot complete one validator's quorum (20.497625ms)
✔ vector: an old bundle replayed whole after an hour (18.004125ms)
✔ vector: an old bundle replayed whole after a newer one was accepted (18.147917ms)
✔ vector: one observer older than the one already accepted; two fresh agree (19.196542ms)
✔ vector: served rows that no honest bundle of these attestations gives (18.813959ms)
✔ vector: a future-dated third is excused by the served-array rule (19.1055ms)
✔ vector: a bundle older than the one accepted from one observer is still read on the other two (18.694417ms)
✔ vector: an unreadable memory entry drops that observer outright: garbage (17.680917ms)
✔ vector: an unreadable memory entry drops that observer outright: an offset instead of Z (17.719333ms)
✔ vector: an unreadable memory entry drops that observer outright: a date without a time (17.35275ms)
✔ vector: an unreadable memory entry drops that observer; served rows without it are read (18.106167ms)
✔ vector: a stale observer with an unreadable memory entry is not excused (18.411167ms)
✔ vector: a keyset with threshold 0 is refused (0.57675ms)
✔ vector: a keyset with threshold 1 is refused (0.638625ms)
✔ vector: a memory entry in year 0000 drops that observer outright (18.620416ms)
✔ vector: a memory entry before 1970 drops that observer outright (18.736709ms)
✔ vector: a memory entry in year 0000, served rows without that observer (18.090917ms)
✔ vector: generated_at in year 0000 is refused (4.009166ms)
✔ vector: generated_at before 1970 is refused (4.360333ms)
✔ vector: a signed claim dated in year 0000 drops that observer (17.643541ms)
✔ vector: a signed claim dated before 1970 drops that observer (17.429583ms)
✔ vector: a keyset with an extra top-level field is refused (1.5525ms)
✔ vector: a keyset with an extra field in an observer entry is refused (1.408416ms)
✔ vector: a keyset without chain is refused (1.391584ms)
✔ vector: a keyset without keyset_id is refused (1.414959ms)
✔ vector: a keyset with threshold as text is refused (1.796708ms)
✔ vector: a keyset with threshold true is refused (1.343292ms)
✔ vector: a keyset with a pinned key in uppercase hex is refused (1.387541ms)
✔ vector: two counted observers that agree on the dates form every row (12.902459ms)
✔ vector: two counted observers whose first_active_date both fall on or before window_start agree (13.144917ms)
✔ vector: two counted observers that differ on recovery_floor_date form no row for that validator (12.487959ms)
✔ vector: three counted observers, one with another first_active_date: the middle row, as before (19.236333ms)
✔ vector: a stale third leaves two whose first_active_date both fall on or before window_start: they agree (18.940959ms)
✔ vector: two counted observers that differ on first_active_date after window_start form no row for that validator (12.46325ms)
✔ vector: a stale third leaves two that differ on first_active_date after window_start: no row for that validator (18.859834ms)
✔ vector: two counted observers with first_active_date on window_start vs one day after form no row for that validator (13.362958ms)
✔ a stale observer that is also unsound is not let back in by the served array (26.425458ms)
✔ the pinned keyset is checked before any feed is read (10.292333ms)
✔ a reader without a clock refuses instead of calling everything fresh (4.085875ms)
✔ a served array that changes one byte of a row the fresh observers agree on is refused (18.139167ms)
✔ only the rebuilt rows are stored: a stale third named in the served array never reaches the database (44.764084ms)
✔ flag defaults off; current participation stays unchanged; enabled uptime counts idle days (0.91175ms)
✔ uptime requires full identity-bound probe evidence; block coverage is not uptime (0.529416ms)
✔ existing observation minimum and inclusive 95 percent boundary are preserved (0.648292ms)
✔ only a revoked validator is suspended; grace keeps access (1.021209ms)
✔ a suspended binding is restored when the feed gives access again, and not suspended twice (0.101125ms)
✔ a binding the feed says nothing about is left alone (0.087958ms)
✔ the credit follows a fresh row and nothing else (0.234041ms)
✔ the latest read decides whether a new action is allowed (0.10375ms)
✔ off by default; the URL must be https; the keyset must be a real keyset (0.921083ms)
✔ refresh: read without enforcement stores rows and touches no binding (47.042542ms)
✔ refresh: enforcement suspends the revoked, revokes its research keys, restores the recovered (21.054125ms)
✔ refresh: two bindings of one account are settled before its research keys are (44.870292ms)
✔ refresh: a read that another refresh has overtaken is not applied (20.344125ms)
✔ refresh: a bad, stale or unreachable feed changes nothing (38.583916ms)
✔ a new binding waits while the feed is indeterminate (2.110333ms)
✔ an accepted read marks every row: current for the validators it gave a row, not current for the rest (42.959958ms)
✔ a read that is indeterminate, refused, unreachable or overtaken clears no flag and no row (44.417458ms)
✔ a validator without a row keeps its bindings exactly as they are (14.772959ms)
✔ no new credit from an old row once the latest read gives the validator none, up to the hour and after (0.277375ms)
✔ rowIsCurrent: only the latest applied read's own rows (0.110625ms)
✔ no new binding for a validator the observers do not currently agree on (3.678125ms)
✔ binding rechecks feed freshness after registry verification, even for a first binding (1.162375ms)
✔ a previously revoked validator is never re-bound by this path while the observers disagree (0.62375ms)
✔ the dashboard says plainly that the observers do not currently agree, and shows no old row as current (0.42725ms)
✔ a keyset written with threshold 2.0 is refused, as the reference reader refuses it (0.633416ms)
✔ refresh refuses a feed whose JSON writes numbers as 5.0 or 5e0 (10.594875ms)
✔ unknown validator (no current row) binds suspended and is restored once the feed names it (0.169541ms)
✔ monthly credit blocked by indeterminate feed or disagreement is delayed and retried without double-paying (1.319667ms)
✔ worker retries delayed monthly credit across day 2 once the feed recovers, then stops until next month (0.248792ms)
ℹ tests 93
ℹ suites 0
ℹ pass 93
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1197.972334

```

stderr:

```text

```

### independent

```json
{
  "command": [
    "node",
    "independent-review.mjs",
    "source"
  ],
  "exitCode": 0
}
```

stdout:

```text
PASS 1 v1 baseline object/raw + independent signature digest + served selection
PASS 2 v1 reject source permutation precommit_certificate,proposer_vote_record,prepare_certificate
PASS 3 v1 reject source permutation prepare_certificate,precommit_certificate,proposer_vote_record
PASS 4 v1 reject source permutation prepare_certificate,proposer_vote_record,precommit_certificate
PASS 5 v1 reject source permutation proposer_vote_record,precommit_certificate,prepare_certificate
PASS 6 v1 reject source permutation proposer_vote_record,prepare_certificate,precommit_certificate
PASS 7 v1 reject missing/duplicate/cross-metric sources 
PASS 8 v1 reject missing/duplicate/cross-metric sources precommit_certificate,prepare_certificate,proposer_vote_record,precommit_certificate
PASS 9 v1 reject missing/duplicate/cross-metric sources prepare_certificate,proposer_vote_record
PASS 10 v1 reject missing/duplicate/cross-metric sources precommit_certificate,prepare_certificate,block_certificate,late_vote_on_chain
PASS 11 v1 reject unsupported metric __proto__
PASS 12 v1 reject unsupported metric constructor
PASS 13 v1 reject unsupported metric toString
PASS 14 v1 reject unsupported metric accepted-votes-observer-brackets-v3
PASS 15 v1 reject unsupported metric null
PASS 16 v1 reject unsupported metric 2
PASS 17 v1 schema rejection at served: literal 0.0
PASS 18 v1 schema rejection at served: literal 1e0
PASS 19 v1 schema rejection at served: literal 1E+0
PASS 20 v1 schema rejection at served: literal -0
PASS 21 v1 schema rejection at served: literal 9007199254740992
PASS 22 v1 schema rejection at served: literal -1
PASS 23 v1 schema rejection at served: literal null
PASS 24 v1 schema rejection at served: literal "1"
PASS 25 v1 schema rejection at third-observer: literal 0.0
PASS 26 v1 schema rejection at third-observer: literal 1e0
PASS 27 v1 schema rejection at third-observer: literal 1E+0
PASS 28 v1 schema rejection at third-observer: literal -0
PASS 29 v1 schema rejection at third-observer: literal 9007199254740992
PASS 30 v1 schema rejection at third-observer: literal -1
PASS 31 v1 schema rejection at third-observer: literal null
PASS 32 v1 schema rejection at third-observer: literal "1"
PASS 33 v1 wrong-metric observer 0 excluded; all order permutations preserve two-good result
PASS 34 v1 only observer 0 matches metric: indeterminate/no grants
PASS 35 v1 signed metric field-presence error at observer 0
PASS 36 v1 wrong-metric observer 1 excluded; all order permutations preserve two-good result
PASS 37 v1 only observer 1 matches metric: indeterminate/no grants
PASS 38 v1 signed metric field-presence error at observer 1
PASS 39 v1 wrong-metric observer 2 excluded; all order permutations preserve two-good result
PASS 40 v1 only observer 2 matches metric: indeterminate/no grants
PASS 41 v1 signed metric field-presence error at observer 2
PASS 42 v2 baseline object/raw + independent signature digest + served selection
PASS 43 v2 reject source permutation precommit_certificate,prepare_certificate,late_vote_on_chain,block_certificate
PASS 44 v2 reject source permutation precommit_certificate,block_certificate,prepare_certificate,late_vote_on_chain
PASS 45 v2 reject source permutation precommit_certificate,block_certificate,late_vote_on_chain,prepare_certificate
PASS 46 v2 reject source permutation precommit_certificate,late_vote_on_chain,prepare_certificate,block_certificate
PASS 47 v2 reject source permutation precommit_certificate,late_vote_on_chain,block_certificate,prepare_certificate
PASS 48 v2 reject source permutation prepare_certificate,precommit_certificate,block_certificate,late_vote_on_chain
PASS 49 v2 reject source permutation prepare_certificate,precommit_certificate,late_vote_on_chain,block_certificate
PASS 50 v2 reject source permutation prepare_certificate,block_certificate,precommit_certificate,late_vote_on_chain
PASS 51 v2 reject source permutation prepare_certificate,block_certificate,late_vote_on_chain,precommit_certificate
PASS 52 v2 reject source permutation prepare_certificate,late_vote_on_chain,precommit_certificate,block_certificate
PASS 53 v2 reject source permutation prepare_certificate,late_vote_on_chain,block_certificate,precommit_certificate
PASS 54 v2 reject source permutation block_certificate,precommit_certificate,prepare_certificate,late_vote_on_chain
PASS 55 v2 reject source permutation block_certificate,precommit_certificate,late_vote_on_chain,prepare_certificate
PASS 56 v2 reject source permutation block_certificate,prepare_certificate,precommit_certificate,late_vote_on_chain
PASS 57 v2 reject source permutation block_certificate,prepare_certificate,late_vote_on_chain,precommit_certificate
PASS 58 v2 reject source permutation block_certificate,late_vote_on_chain,precommit_certificate,prepare_certificate
PASS 59 v2 reject source permutation block_certificate,late_vote_on_chain,prepare_certificate,precommit_certificate
PASS 60 v2 reject source permutation late_vote_on_chain,precommit_certificate,prepare_certificate,block_certificate
PASS 61 v2 reject source permutation late_vote_on_chain,precommit_certificate,block_certificate,prepare_certificate
PASS 62 v2 reject source permutation late_vote_on_chain,prepare_certificate,precommit_certificate,block_certificate
PASS 63 v2 reject source permutation late_vote_on_chain,prepare_certificate,block_certificate,precommit_certificate
PASS 64 v2 reject source permutation late_vote_on_chain,block_certificate,precommit_certificate,prepare_certificate
PASS 65 v2 reject source permutation late_vote_on_chain,block_certificate,prepare_certificate,precommit_certificate
PASS 66 v2 reject missing/duplicate/cross-metric sources 
PASS 67 v2 reject missing/duplicate/cross-metric sources precommit_certificate,prepare_certificate,block_certificate,late_vote_on_chain,precommit_certificate
PASS 68 v2 reject missing/duplicate/cross-metric sources prepare_certificate,block_certificate,late_vote_on_chain
PASS 69 v2 reject missing/duplicate/cross-metric sources precommit_certificate,prepare_certificate,proposer_vote_record
PASS 70 v2 reject unsupported metric __proto__
PASS 71 v2 reject unsupported metric constructor
PASS 72 v2 reject unsupported metric toString
PASS 73 v2 reject unsupported metric accepted-votes-observer-brackets-v3
PASS 74 v2 reject unsupported metric null
PASS 75 v2 reject unsupported metric 2
PASS 76 v2 schema rejection at served: literal 0.0
PASS 77 v2 schema rejection at served: literal 1e0
PASS 78 v2 schema rejection at served: literal 1E+0
PASS 79 v2 schema rejection at served: literal -0
PASS 80 v2 schema rejection at served: literal 9007199254740992
PASS 81 v2 schema rejection at served: literal -1
PASS 82 v2 schema rejection at served: literal null
PASS 83 v2 schema rejection at served: literal "1"
PASS 84 v2 schema rejection at third-observer: literal 0.0
PASS 85 v2 schema rejection at third-observer: literal 1e0
PASS 86 v2 schema rejection at third-observer: literal 1E+0
PASS 87 v2 schema rejection at third-observer: literal -0
PASS 88 v2 schema rejection at third-observer: literal 9007199254740992
PASS 89 v2 schema rejection at third-observer: literal -1
PASS 90 v2 schema rejection at third-observer: literal null
PASS 91 v2 schema rejection at third-observer: literal "1"
PASS 92 v2 wrong-metric observer 0 excluded; all order permutations preserve two-good result
PASS 93 v2 only observer 0 matches metric: indeterminate/no grants
PASS 94 v2 signed metric field-presence error at observer 0
PASS 95 v2 wrong-metric observer 1 excluded; all order permutations preserve two-good result
PASS 96 v2 only observer 1 matches metric: indeterminate/no grants
PASS 97 v2 signed metric field-presence error at observer 1
PASS 98 v2 wrong-metric observer 2 excluded; all order permutations preserve two-good result
PASS 99 v2 only observer 2 matches metric: indeterminate/no grants
PASS 100 v2 signed metric field-presence error at observer 2
PASS 101 v2 signed semantic missing, invalid observers 0
PASS 102 v2 signed semantic missing, invalid observers 1
PASS 103 v2 signed semantic missing, invalid observers 2
PASS 104 v2 signed semantic missing, invalid observers 0,1
PASS 105 v2 signed semantic missing, invalid observers 1,2
PASS 106 v2 signed semantic missing, invalid observers 0,2
PASS 107 v2 signed semantic above-signed, invalid observers 0
PASS 108 v2 signed semantic above-signed, invalid observers 1
PASS 109 v2 signed semantic above-signed, invalid observers 2
PASS 110 v2 signed semantic above-signed, invalid observers 0,1
PASS 111 v2 signed semantic above-signed, invalid observers 1,2
PASS 112 v2 signed semantic above-signed, invalid observers 0,2
PASS 113 v2 on-time zero is diagnostic; signed-based rewards unchanged
PASS 114 v2 on-time signed is diagnostic; signed-based rewards unchanged
PASS 115 v2 on-time different-per-observer is diagnostic; signed-based rewards unchanged
PASS 116 v2 tampered on-time observer 0; digest recomputed=false
PASS 117 v2 tampered on-time observer 0; digest recomputed=true
PASS 118 v2 tampered on-time observer 1; digest recomputed=false
PASS 119 v2 tampered on-time observer 1; digest recomputed=true
PASS 120 v2 tampered on-time observer 2; digest recomputed=false
PASS 121 v2 tampered on-time observer 2; digest recomputed=true
PASS 122 changing metric and all required shape fields without resigning cannot transplant signatures
PASS 123 all-stale v2 blocks grants; malformed third still rejects the whole feed
PASS 124 two-good v2 accepts distinct pre-window dates (PR491 prerequisite)
PASS 125 two-good v2 differing in-window ramp dates excludes that validator only
{"cases":125,"failed":0,"scope":"offline synthetic controls; no live keys, services or hosted CI"}

```

stderr:

```text

```

### fixture-audit

```json
{
  "command": [
    "python3",
    "fixture-audit.py",
    "source"
  ],
  "exitCode": 0
}
```

stdout:

```text
v1 served arithmetic: [["validator-0", 28, 9900, 28], ["validator-1", 4, 9850, 4], ["validator-2", 3, 9800, 3], ["validator-3", 28, 9307, 1], ["validator-4", 28, 2450, 0], ["validator-5", 0, null, 0]]
v2 served arithmetic: [["validator-0", 28, 9900, 28], ["validator-1", 4, 9850, 4], ["validator-2", 3, 9800, 3], ["validator-3", 28, 9307, 1], ["validator-4", 28, 2450, 0], ["validator-5", 0, null, 0]]
SHA256 09abb678cb3c19871b4834d5126ad732b879cf4781652b583e3609bc89ad0906 postfiat-validator-uptime-v1.metric-v2.fixture.json
SHA256 6191b0764cabc8471ce08aa7a45a4d01e17bc9125f5539be37278624e7be071a postfiat-validator-uptime-v1.freshness-vectors.json
fixture exception {"lines": 1146, "maxLines": 1300, "owner": "goodalexander", "removeBy": "2027-11-30", "reason": "Byte-for-byte copy of the metric v2 uptime feed fixture of postfiatl1v2 (docs/specs/schemas). Its sha256 must match the source, so it cannot be reflowed. Data, not source."}
{"checkedRows": 48, "checkedDays": 992, "failures": 0, "oracle": "Python exact integer arithmetic"}

```

stderr:

```text

```

### file-size

```json
{
  "command": [
    "node",
    "scripts/check-file-size.mjs"
  ],
  "exitCode": 0
}
```

stdout:

```text
file size check ok: 2 active exceptions, no file over its configured limit

```

stderr:

```text

```

## Self-contained original control source and evidence files

<!-- REVIEW_FILES_JSON -->
```json
{
  "independent-review.mjs": "// Original offline review controls for tasknode PR494; synthetic public fixture keys only.\nimport assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\nimport { resolve } from 'node:path';\nimport { pathToFileURL } from 'node:url';\nimport { createHash } from 'node:crypto';\nconst root = resolve(process.argv[2] || 'source');\nconst { verifyUptimeFeed, FeedRejected } = await import(pathToFileURL(root + '/server/l1-uptime-feed.js'));\nconst { ml_dsa65 } = await import(pathToFileURL(root + '/node_modules/@noble/post-quantum/ml-dsa.js'));\nconst fixture = name => JSON.parse(readFileSync(root + '/scripts/fixtures/l1-uptime-feed/' + name));\nconst make = v => fixture(`postfiat-validator-uptime-v1${v === 2 ? '.metric-v2' : ''}.fixture.json`);\nconst keyset = fixture('postfiat-observer-keyset-v1.fixture.json');\nconst now = new Date('2026-11-27T01:40:40Z');\nconst read = (f, extra = {}) => verifyUptimeFeed(f, { keyset, now, ...extra });\nlet cases = 0;\nconst check = (label, f) => { f(); console.log('PASS ' + (++cases) + ' ' + label); };\n// Independent canonical serialization; no production canonicalJson/deriveRow/reconcile oracle.\nconst sorted = x => Array.isArray(x) ? x.map(sorted) : x && typeof x === 'object'\n  ? Object.fromEntries(Object.keys(x).sort().map(k => [k, sorted(x[k])])) : x;\nconst body = (f, a) => Buffer.from(JSON.stringify(sorted({\n  chain: f.chain, committee_epoch: a.committee_epoch, finalized_block_hash: a.finalized_block_hash,\n  finalized_height: a.finalized_height, observed_at: a.observed_at, observer_id: a.observer_id,\n  operator_group: a.operator_group, quorum_policy: f.quorum_policy, region: a.region,\n  registry_root: a.registry_root, schema: f.schema, schema_version: f.schema_version,\n  validator_claims: a.validator_claims, window_spec: f.window_spec,\n})));\nconst digest = b => createHash('sha256').update(b).digest('hex');\nconst sign = (f, a) => {\n  const seed = createHash('sha256').update('postfiat-validator-uptime-v1 fixture key ' + a.observer_id).digest();\n  const pair = ml_dsa65.keygen(seed);\n  assert.equal(Buffer.from(pair.publicKey).toString('hex'), a.public_key_hex);\n  const bytes = body(f, a); a.claim_digest_sha256 = digest(bytes);\n  a.signature_hex = Buffer.from(ml_dsa65.sign(bytes, pair.secretKey,\n    { context: new TextEncoder().encode('postfiat-l1-v2/validator-uptime-feed/v1') })).toString('hex');\n};\n// These controlled claims retain identical policy fields. Choose the documented lower/median score.\nconst served = (f, indices) => {\n  const aa = indices.map(i => f.observer_attestations[i]);\n  f.validators = aa[0].validator_claims.map((r, j) => {\n    const candidates = aa.map(a => [a.observer_id, a.validator_claims[j]]).sort((x, y) =>\n      (x[1].mean_daily_participation_bps ?? -1) - (y[1].mean_daily_participation_bps ?? -1) ||\n      (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));\n    const pick = candidates[candidates.length === 3 ? 1 : 0];\n    return { ...structuredClone(pick[1]), source_observer_id: pick[0], agreeing_observer_ids: aa.map(a => a.observer_id).sort() };\n  }); return f;\n};\nconst noGrants = r => assert.deepEqual([r.indeterminate, r.allowNewBindings, r.allowCreditGrants, r.revokeExistingAccess, r.validators], [true, false, false, false, []]);\nconst permutations = a => a.length ? a.flatMap((x, i) => permutations(a.filter((_, j) => j !== i)).map(t => [x, ...t])) : [[]];\nfor (const v of [1, 2]) {\n  check(`v${v} baseline object/raw + independent signature digest + served selection`, () => {\n    const f = make(v); assert.deepEqual(read(f), read(JSON.stringify(f)));\n    assert.equal(read(f).verifiedObservers.length, 3); assert.equal(read(f).validators.length, 6);\n    for (const a of f.observer_attestations) assert.equal(digest(body(f, a)), a.claim_digest_sha256);\n    assert.deepEqual(served(structuredClone(f), [0, 1, 2]).validators, f.validators);\n  });\n  const sources = make(v).window_spec.credit_sources;\n  for (const order of permutations(sources).filter(x => JSON.stringify(x) !== JSON.stringify(sources)))\n    check(`v${v} reject source permutation ${order.join(',')}`, () => {\n      const f = make(v); f.window_spec.credit_sources = order; assert.throws(() => read(f), FeedRejected);\n    });\n  for (const sourcesBad of [[], [...sources, sources[0]], sources.slice(1), make(3 - v).window_spec.credit_sources])\n    check(`v${v} reject missing/duplicate/cross-metric sources ${sourcesBad}`, () => {\n      const f = make(v); f.window_spec.credit_sources = sourcesBad; assert.throws(() => read(f), FeedRejected);\n    });\n  for (const metric of ['__proto__', 'constructor', 'toString', 'accepted-votes-observer-brackets-v3', null, 2])\n    check(`v${v} reject unsupported metric ${metric}`, () => {\n      const f = make(v); f.window_spec.metric_version = metric; assert.throws(() => read(f), FeedRejected);\n    });\n  for (const position of ['served', 'third-observer']) for (const literal of ['0.0', '1e0', '1E+0', '-0', '9007199254740992', '-1', 'null', '\"1\"'])\n    check(`v${v} schema rejection at ${position}: literal ${literal}`, () => {\n      const f = make(v); const row = position === 'served' ? f.validators[0] : f.observer_attestations[2].validator_claims[0];\n      row.days[0][v === 2 ? 'on_time_blocks' : 'signed_blocks'] = 'REVIEW_NUMBER_LITERAL';\n      if (position !== 'served') served(f, [0, 1]);\n      const raw = JSON.stringify(f).replace('\"REVIEW_NUMBER_LITERAL\"', literal);\n      assert.throws(() => read(raw), e => e instanceof FeedRejected && e.message.startsWith('schema:'));\n    });\n  for (let bad = 0; bad < 3; bad++) {\n    const good = [0, 1, 2].filter(i => i !== bad);\n    check(`v${v} wrong-metric observer ${bad} excluded; all order permutations preserve two-good result`, () => {\n      const f = make(v); f.observer_attestations[bad] = make(3 - v).observer_attestations[bad]; served(f, good);\n      const expected = read(f); assert.equal(expected.verifiedObservers.length, 2); assert.equal(expected.validators.length, 6);\n      for (const order of permutations([0, 1, 2])) {\n        const g = structuredClone(f); g.observer_attestations = order.map(i => f.observer_attestations[i]);\n        assert.deepEqual(read(g), expected);\n      }\n    });\n    check(`v${v} only observer ${bad} matches metric: indeterminate/no grants`, () => {\n      const f = make(v); for (const i of good) f.observer_attestations[i] = make(3 - v).observer_attestations[i]; noGrants(read(f));\n    });\n    check(`v${v} signed metric field-presence error at observer ${bad}`, () => {\n      const f = make(v), a = f.observer_attestations[bad], d = a.validator_claims[0].days[0];\n      if (v === 2) delete d.on_time_blocks; else d.on_time_blocks = 0;\n      sign(f, a); assert.throws(() => read(f), FeedRejected);\n      const r = read(served(f, good)); assert.equal(r.verifiedObservers.length, 2); assert.equal(r.validators.length, 6);\n      assert.match(r.rejectedObservers[a.observer_id], /on_time_blocks/);\n    });\n  }\n}\nfor (const kind of ['missing', 'above-signed']) for (const invalid of [[0], [1], [2], [0, 1], [1, 2], [0, 2]])\n  check(`v2 signed semantic ${kind}, invalid observers ${invalid}`, () => {\n    const f = make(2); for (const i of invalid) {\n      const a = f.observer_attestations[i], d = a.validator_claims[0].days[0];\n      if (kind === 'missing') delete d.on_time_blocks; else d.on_time_blocks = d.signed_blocks + 1;\n      sign(f, a);\n    }\n    if (invalid.length === 2) noGrants(read(f));\n    else {\n      assert.throws(() => read(f), FeedRejected);\n      const r = read(served(f, [0, 1, 2].filter(i => !invalid.includes(i))));\n      assert.equal(r.verifiedObservers.length, 2); assert.equal(r.validators.length, 6);\n    }\n  });\nfor (const bound of ['zero', 'signed', 'different-per-observer']) check(`v2 on-time ${bound} is diagnostic; signed-based rewards unchanged`, () => {\n  const f = make(2), baseline = f.validators.map(r => [r.validator_id, r.mean_daily_participation_bps, r.reward_eligible, r.access_state]);\n  f.observer_attestations.forEach((a, i) => {\n    for (const c of a.validator_claims) for (const d of c.days) d.on_time_blocks = bound === 'zero' ? 0 : bound === 'signed' ? d.signed_blocks : Math.max(0, d.signed_blocks - i);\n    sign(f, a);\n  }); served(f, [0, 1, 2]);\n  const r = read(f); assert.equal(r.verifiedObservers.length, 3);\n  assert.deepEqual(r.validators.map(r => [r.validator_id, r.mean_daily_participation_bps, r.reward_eligible, r.access_state]), baseline);\n  assert.deepEqual(r.validators, f.validators);\n});\nfor (let i = 0; i < 3; i++) for (const repairDigest of [false, true]) check(`v2 tampered on-time observer ${i}; digest recomputed=${repairDigest}`, () => {\n  const f = make(2), a = f.observer_attestations[i]; a.validator_claims[0].days[0].on_time_blocks--;\n  if (repairDigest) a.claim_digest_sha256 = digest(body(f, a));\n  const r = read(served(f, [0, 1, 2].filter(j => j !== i)));\n  assert.equal(r.verifiedObservers.length, 2);\n  assert.match(r.rejectedObservers[a.observer_id], repairDigest ? /signature does not verify/ : /claim_digest_sha256/);\n});\ncheck('changing metric and all required shape fields without resigning cannot transplant signatures', () => {\n  const f = make(1); f.window_spec = make(2).window_spec;\n  for (const r of f.validators) for (const d of r.days) d.on_time_blocks = 0;\n  for (const a of f.observer_attestations) for (const c of a.validator_claims) for (const d of c.days) d.on_time_blocks = 0;\n  noGrants(read(f));\n});\ncheck('all-stale v2 blocks grants; malformed third still rejects the whole feed', () => {\n  const f = make(2), extra = { now: new Date('2026-11-27T04:00:00Z') };\n  noGrants(read(f, extra)); f.observer_attestations[2].validator_claims[0].days[0].on_time_blocks = -1;\n  assert.throws(() => read(f, extra), FeedRejected);\n});\ncheck('two-good v2 accepts distinct pre-window dates (PR491 prerequisite)', () => {\n  const f = make(2); f.observer_attestations = f.observer_attestations.slice(0, 2);\n  f.observer_attestations[0].validator_claims[0].first_active_date = '2026-10-01';\n  sign(f, f.observer_attestations[0]); served(f, [0, 1]);\n  const r = read(f); assert.equal(r.validators.length, 6); assert.deepEqual(r.validatorsWithoutQuorum, []);\n});\ncheck('two-good v2 differing in-window ramp dates excludes that validator only', () => {\n  const f = make(2); f.observer_attestations = f.observer_attestations.slice(0, 2);\n  const c = f.observer_attestations[0].validator_claims[1]; c.first_active_date = '2026-11-24'; c.days = c.days.slice(1);\n  const scored = c.days.filter(d => d.complete && d.committed_blocks > 0);\n  c.observed_days = scored.length; c.mean_daily_participation_bps = Math.floor(scored.reduce((n, d) => n + d.participation_bps, 0) / scored.length);\n  c.consecutive_passing_days = 0; for (const d of scored.toReversed()) { if (d.participation_bps < 9500) break; c.consecutive_passing_days++; }\n  sign(f, f.observer_attestations[0]); served(f, [0, 1]); f.validators = f.validators.filter(r => r.validator_id !== 'validator-1');\n  const r = read(f); assert.equal(r.verifiedObservers.length, 2); assert.equal(r.validators.length, 5); assert.deepEqual(r.validatorsWithoutQuorum, ['validator-1']);\n});\nconsole.log(JSON.stringify({ cases, failed: 0, scope: 'offline synthetic controls; no live keys, services or hosted CI' }));\n",
  "fixture-audit.py": "import datetime as dt\nimport hashlib\nimport json\nfrom pathlib import Path\nimport sys\n\nroot = Path(sys.argv[1] if len(sys.argv) > 1 else 'source')\nfixtures = root / 'scripts/fixtures/l1-uptime-feed'\nday_count = row_count = 0\nfor version in (1, 2):\n    filename = 'postfiat-validator-uptime-v1' + ('.metric-v2' if version == 2 else '') + '.fixture.json'\n    f = json.loads((fixtures / filename).read_text())\n    end = dt.date.fromisoformat(f['window_spec']['window_end'][:10])\n    rows = f['validators'] + [c for a in f['observer_attestations'] for c in a['validator_claims']]\n    for row in rows:\n        row_count += 1\n        floor = dt.date.fromisoformat(row['recovery_floor_date']) if row['recovery_floor_date'] else None\n        recovery = floor is not None and end < floor + dt.timedelta(days=30)\n        scored = []\n        for d in row['days']:\n            day_count += 1\n            assert type(d['committed_blocks']) is int and type(d['signed_blocks']) is int\n            assert 0 <= d['signed_blocks'] <= d['committed_blocks']\n            assert ('on_time_blocks' in d) == (version == 2)\n            if version == 2:\n                assert type(d['on_time_blocks']) is int and 0 <= d['on_time_blocks'] <= d['signed_blocks']\n            bps = d['signed_blocks'] * 10000 // d['committed_blocks'] if d['complete'] and d['committed_blocks'] else None\n            assert d['participation_bps'] == bps\n            if bps is not None and (not recovery or dt.date.fromisoformat(d['date']) >= floor):\n                scored.append(bps)\n        mean = sum(scored) // len(scored) if scored else None\n        streak = 0\n        for bps in reversed(scored):\n            if bps < 9500:\n                break\n            streak += 1\n        assert (row['observed_days'], row['mean_daily_participation_bps'], row['consecutive_passing_days']) == (len(scored), mean, streak)\n    print('v%d served arithmetic:' % version, json.dumps([[r['validator_id'], r['observed_days'], r['mean_daily_participation_bps'], r['consecutive_passing_days']] for r in f['validators']]))\n\npins = {\n    'postfiat-validator-uptime-v1.metric-v2.fixture.json': '09abb678cb3c19871b4834d5126ad732b879cf4781652b583e3609bc89ad0906',\n    'postfiat-validator-uptime-v1.freshness-vectors.json': '6191b0764cabc8471ce08aa7a45a4d01e17bc9125f5539be37278624e7be071a',\n}\nfor filename, expected in pins.items():\n    assert hashlib.sha256((fixtures / filename).read_bytes()).hexdigest() == expected\n    print('SHA256', expected, filename)\nlimits = json.loads((root / 'quality/file-size-limits.json').read_text())\nkey = 'scripts/fixtures/l1-uptime-feed/postfiat-validator-uptime-v1.metric-v2.fixture.json'\nexception = limits['exceptions'][key]\nlines = len((root / key).read_text().splitlines())\nassert lines <= exception['maxLines'] == 1300\nassert exception['owner'] == 'goodalexander' and exception['removeBy'] == '2027-11-30'\nprint('fixture exception', json.dumps(dict(lines=lines, **exception)))\nprint(json.dumps(dict(checkedRows=row_count, checkedDays=day_count, failures=0, oracle='Python exact integer arithmetic')))\n",
  "replay.py": "\"\"\"Replay this independent review using only public sources and offline fixture keys.\"\"\"\nfrom pathlib import Path\nimport argparse\nimport hashlib\nimport io\nimport json\nimport os\nimport subprocess\nimport tarfile\nimport urllib.request\n\nHEAD = '26c5202c612110fc405ecb238058fbd5c230c727'\nHERE = Path(__file__).resolve().parent\nap = argparse.ArgumentParser()\nap.add_argument('--source', type=Path, help='optional existing pinned checkout; omitted for a fresh public download')\nargs = ap.parse_args()\nlogs = HERE / 'replay-logs'\nlogs.mkdir(exist_ok=True)\nresults = []\ndef run(name, cmd, cwd):\n    r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)\n    (logs / (name + '.stdout')).write_text(r.stdout)\n    (logs / (name + '.stderr')).write_text(r.stderr)\n    results.append(dict(name=name, command=cmd, exitCode=r.returncode))\n    (logs / 'commands.json').write_text(json.dumps(results, indent=2) + '\\n')\n    print(name, 'exit', r.returncode, flush=True)\n    if r.returncode:\n        print(r.stdout[-3000:], r.stderr[-3000:])\n        raise SystemExit(r.returncode)\n    return r.stdout\nversion = run('node-version', ['node', '--version'], HERE).strip()\nassert version.startswith('v24.') and tuple(map(int, version[1:].split('.'))) >= (24, 21, 0), version\nif args.source:\n    source = args.source.resolve()\nelse:\n    url = f'https://codeload.github.com/postfiatorg/tasknode/tar.gz/{HEAD}'\n    blob = urllib.request.urlopen(url, timeout=60).read()\n    (logs / 'source-download.json').write_text(json.dumps(dict(url=url, bytes=len(blob), sha256=hashlib.sha256(blob).hexdigest()), indent=2))\n    with tarfile.open(fileobj=io.BytesIO(blob), mode='r:gz') as archive:\n        archive.extractall(HERE / 'downloaded-source', filter='data')\n    source = HERE / 'downloaded-source' / ('tasknode-' + HEAD)\nfor entry in json.loads((HERE / 'source-hashes.json').read_text()):\n    assert hashlib.sha256((source / entry['path']).read_bytes()).hexdigest() == entry['sha256'], entry['path']\nprint('pinned source hashes: 13/13', flush=True)\nupstream = [\n    ('postfiat-validator-uptime-v1.metric-v2.fixture.json', 'c3cf4670bc52f0b91e24374796b04ed57eead8f4'),\n    ('postfiat-validator-uptime-v1.freshness-vectors.json', '614e0de27db27499d9d508baddb5b7ec6ad865dd'),\n]\nfor name, sha in upstream:\n    url = f'https://raw.githubusercontent.com/postfiatorg/postfiatl1v2/{sha}/docs/specs/schemas/{name}'\n    data = urllib.request.urlopen(url, timeout=60).read()\n    assert data == (source / 'scripts/fixtures/l1-uptime-feed' / name).read_bytes(), name\n    print('upstream bytes match:', name, flush=True)\nrun('npm-ci', ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], source)\nrun('focused', ['node', '--test', 'scripts/l1-uptime-feed.test.mjs', 'scripts/l1-uptime-freshness-vectors.test.mjs', 'scripts/l1-validator-access.test.mjs', 'scripts/l1-validator-agreement.test.mjs', 'scripts/l1-uptime-rewards.test.mjs'], source)\nrun('independent', ['node', str(HERE / 'independent-review.mjs'), str(source)], HERE)\nrun('fixture-audit', ['python3', str(HERE / 'fixture-audit.py'), str(source)], HERE)\nrun('file-size', ['node', 'scripts/check-file-size.mjs'], source)\nprint('PASS: 93 focused tests; 125 independent cases; 48 rows/992 days; fixture and file-size checks. Local offline execution, not hosted CI.')\n",
  "source-hashes.json": "[\n  {\n    \"path\": \"quality/file-size-limits.json\",\n    \"sha256\": \"a10890827308e43870ac6b3b3d8a9d07c1e2e30dd9f768ece9ce844732398c86\",\n    \"bytes\": 1493,\n    \"lines\": 63,\n    \"changed\": true\n  },\n  {\n    \"path\": \"scripts/fixtures/l1-uptime-feed/README.md\",\n    \"sha256\": \"0923889fb8b6fa27c7f297bb6c156120314111285450581eda4e2e7cb8d8e5b6\",\n    \"bytes\": 2150,\n    \"lines\": 13,\n    \"changed\": true\n  },\n  {\n    \"path\": \"scripts/fixtures/l1-uptime-feed/postfiat-validator-uptime-v1.metric-v2.fixture.json\",\n    \"sha256\": \"09abb678cb3c19871b4834d5126ad732b879cf4781652b583e3609bc89ad0906\",\n    \"bytes\": 241045,\n    \"lines\": 1146,\n    \"changed\": true\n  },\n  {\n    \"path\": \"scripts/l1-uptime-feed.test.mjs\",\n    \"sha256\": \"be6e4c50222e0d9d5d46251e9e2222aec1d1ffcace520d05dda0d83078a5d1de\",\n    \"bytes\": 33547,\n    \"lines\": 616,\n    \"changed\": true\n  },\n  {\n    \"path\": \"server/l1-uptime-feed.js\",\n    \"sha256\": \"ef7341aef0a0147f0f91ee69cb9f6603df2b02a026570c0ddaa567eeda4ce2da\",\n    \"bytes\": 39443,\n    \"lines\": 682,\n    \"changed\": true\n  },\n  {\n    \"path\": \"package.json\",\n    \"sha256\": \"ce5e1261fa23c39065c917ec577431c132f7e203fff5379bfa8a32dff812e1e4\",\n    \"bytes\": 17729,\n    \"lines\": 244,\n    \"changed\": false\n  },\n  {\n    \"path\": \"package-lock.json\",\n    \"sha256\": \"2da180786981b659a15ab5f9099fd46b239164b8c9ef51e1751cc671c91eaf83\",\n    \"bytes\": 247635,\n    \"lines\": 7163,\n    \"changed\": false\n  },\n  {\n    \"path\": \".nvmrc\",\n    \"sha256\": \"73fb1b615e2043a933be1c0895cde4358036acc28d785692509b822aa53c761f\",\n    \"bytes\": 8,\n    \"lines\": 1,\n    \"changed\": false\n  },\n  {\n    \"path\": \".github/workflows/ci.yml\",\n    \"sha256\": \"426e00886b7bed08828afed8cce015216c9c9ef9d30fbadc0b18bf4e4d2286b4\",\n    \"bytes\": 9469,\n    \"lines\": 168,\n    \"changed\": false\n  },\n  {\n    \"path\": \"server/l1-validator-access.js\",\n    \"sha256\": \"708e414851cd3ae892d2e35d7274bca9e5e10d2a0893cd429d56279b4944abb7\",\n    \"bytes\": 19016,\n    \"lines\": 321,\n    \"changed\": false\n  },\n  {\n    \"path\": \"server/l1-validator-identity.js\",\n    \"sha256\": \"d6ad9922e10580b0185d8bd20457620746e6005fcca3d700ed3eb6a4aaf17074\",\n    \"bytes\": 8644,\n    \"lines\": 139,\n    \"changed\": false\n  },\n  {\n    \"path\": \"server/l1-validator-uptime.js\",\n    \"sha256\": \"faddb98e42ae0b3f093d52f1864fbd7b198aa1de65afc4bd97af87a48a8899fd\",\n    \"bytes\": 2395,\n    \"lines\": 38,\n    \"changed\": false\n  },\n  {\n    \"path\": \"scripts/check-file-size.mjs\",\n    \"sha256\": \"cd11de89cb39625c5e4e7563c319f1ee3d01d796d850f88acb46152a7bf86336\",\n    \"bytes\": 5042,\n    \"lines\": 153,\n    \"changed\": false\n  }\n]\n",
  "public-review-proof.json": "{\n  \"retrievedAt\": \"2026-12-07T15:06:15.811109+00:00\",\n  \"httpStatus\": 200,\n  \"apiUrl\": \"https://api.github.com/repos/postfiatorg/tasknode/pulls/494/reviews/6223698578\",\n  \"reviewUrl\": \"https://github.com/postfiatorg/tasknode/pull/494#pullrequestreview-6223698578\",\n  \"reviewId\": 6223698578,\n  \"state\": \"COMMENTED\",\n  \"author\": \"citadelculture\",\n  \"commitId\": \"26c5202c612110fc405ecb238058fbd5c230c727\",\n  \"bodySha256\": \"21aa1d750e05ee6b911810c45fcc40f670f04e70da5a419e43a27ad24c87d774\",\n  \"bodyMatchesLocalReview\": true\n}\n",
  "public-source-observation.json": "{\n  \"observedAt\": \"2026-12-07T14:55:38.850Z\",\n  \"stack\": [\n    {\n      \"url\": \"https://github.com/postfiatorg/tasknode/pull/487\",\n      \"state\": \"open\",\n      \"merged\": false,\n      \"head_sha\": \"a6488cc6863f150a14fa6734ae313d33ca70bf91\",\n      \"base_sha\": \"344abc6fe72567a80f3ccecc7e70a47521bc0473\",\n      \"user\": {\n        \"login\": \"goodalexander\",\n        \"name\": \"goodalexander\",\n        \"email\": null,\n        \"avatar_url\": \"https://avatars.githubusercontent.com/u/5717393?v=4\",\n        \"id\": 5717393\n      }\n    },\n    {\n      \"url\": \"https://github.com/postfiatorg/tasknode/pull/491\",\n      \"state\": \"open\",\n      \"merged\": false,\n      \"head_sha\": \"a91dad931ca65f7d4fadb8e8a4877766181b8b24\",\n      \"base_sha\": \"a6488cc6863f150a14fa6734ae313d33ca70bf91\",\n      \"user\": {\n        \"login\": \"goodalexander\",\n        \"name\": \"goodalexander\",\n        \"email\": null,\n        \"avatar_url\": \"https://avatars.githubusercontent.com/u/5717393?v=4\",\n        \"id\": 5717393\n      }\n    },\n    {\n      \"url\": \"https://github.com/postfiatorg/tasknode/pull/494\",\n      \"state\": \"open\",\n      \"merged\": false,\n      \"head_sha\": \"26c5202c612110fc405ecb238058fbd5c230c727\",\n      \"base_sha\": \"a91dad931ca65f7d4fadb8e8a4877766181b8b24\",\n      \"user\": {\n        \"login\": \"goodalexander\",\n        \"name\": \"goodalexander\",\n        \"email\": null,\n        \"avatar_url\": \"https://avatars.githubusercontent.com/u/5717393?v=4\",\n        \"id\": 5717393\n      }\n    }\n  ],\n  \"workflowRuns\": [\n    {\n      \"id\": 47470161197,\n      \"conclusion\": \"success\"\n    },\n    {\n      \"id\": 47470160005,\n      \"conclusion\": \"cancelled\"\n    }\n  ],\n  \"workflowSource\": \"GitHub plugin fetch_commit_workflow_runs with PR494 head and pull_request event; observed during this review, distinct from local test execution\"\n}\n",
  "npm-ci.stdout": "\nadded 406 packages in 4s\n",
  "npm-ci.stderr": "npm warn deprecated text-encoding@0.6.4: no longer maintained\n",
  "npm-ci-result.json": "{\n  \"command\": [\n    \"npm\",\n    \"ci\",\n    \"--ignore-scripts\",\n    \"--no-audit\",\n    \"--no-fund\"\n  ],\n  \"exitCode\": 0,\n  \"node\": \"v24.21.0\"\n}\n",
  "head-focused.stdout": "✔ the Python-signed fixture verifies and reads the same (44.863666ms)\n✔ a feed signed by postfiat-node on the live devnet verifies (21.537459ms)\n✔ one wrong observer is dropped; two make the feed indeterminate and revoke nobody (247.624041ms)\n✔ every field of a served row is covered by the signatures (132.189208ms)\n✔ stale, replayed, another chain, moved constants (84.596875ms)\n✔ canonical JSON is the bytes the other implementations sign (0.098042ms)\n✔ observers that share a state and differ on the credit or the grace date do not agree (1.565708ms)\n✔ two-observer first_active_date agreement treats pre-window dates as equal and keeps recovery_floor_date exact (2.944375ms)\n✔ too few days are not judged outside the ramp-in (0.801959ms)\n✔ full structure check runs on the whole feed before reading attestations (30.4765ms)\n✔ odd JSON number forms (5.0, 5e0, -0, unsafe integers) are refused in feed and keyset text (95.156041ms)\n✔ the Python-signed metric v2 fixture verifies byte-for-byte with on_time_blocks (69.901708ms)\n✔ metric v1 and v2 reject mixed, reordered, missing, extra credit_sources and unknown metric_version (12.421083ms)\n✔ v1 rejects on_time_blocks and v2 requires on_time_blocks on every day (172.586042ms)\n✔ on_time_blocks must be a strict non-negative integer and at most signed_blocks (142.833542ms)\n✔ mixed-metric observers cannot form agreement; v2 observers with differing on_time_blocks agree (57.587959ms)\n✔ the vectors file is the one copied from postfiatl1v2 (0.736042ms)\n✔ vector: three fresh observers agree (33.307417ms)\n✔ vector: two fresh observers agree; the third went stale after the bundle was made (21.020916ms)\n✔ vector: two fresh observers agree; the stale third is left out of the served rows (20.173458ms)\n✔ vector: two fresh observers agree; the fresh third disagrees on validator-3 (19.480625ms)\n✔ vector: one fresh observer and two stale ones (18.672125ms)\n✔ vector: two stale observers agree; the one fresh observer disagrees (18.411542ms)\n✔ vector: a stale observer cannot complete one validator's quorum (20.497625ms)\n✔ vector: an old bundle replayed whole after an hour (18.004125ms)\n✔ vector: an old bundle replayed whole after a newer one was accepted (18.147917ms)\n✔ vector: one observer older than the one already accepted; two fresh agree (19.196542ms)\n✔ vector: served rows that no honest bundle of these attestations gives (18.813959ms)\n✔ vector: a future-dated third is excused by the served-array rule (19.1055ms)\n✔ vector: a bundle older than the one accepted from one observer is still read on the other two (18.694417ms)\n✔ vector: an unreadable memory entry drops that observer outright: garbage (17.680917ms)\n✔ vector: an unreadable memory entry drops that observer outright: an offset instead of Z (17.719333ms)\n✔ vector: an unreadable memory entry drops that observer outright: a date without a time (17.35275ms)\n✔ vector: an unreadable memory entry drops that observer; served rows without it are read (18.106167ms)\n✔ vector: a stale observer with an unreadable memory entry is not excused (18.411167ms)\n✔ vector: a keyset with threshold 0 is refused (0.57675ms)\n✔ vector: a keyset with threshold 1 is refused (0.638625ms)\n✔ vector: a memory entry in year 0000 drops that observer outright (18.620416ms)\n✔ vector: a memory entry before 1970 drops that observer outright (18.736709ms)\n✔ vector: a memory entry in year 0000, served rows without that observer (18.090917ms)\n✔ vector: generated_at in year 0000 is refused (4.009166ms)\n✔ vector: generated_at before 1970 is refused (4.360333ms)\n✔ vector: a signed claim dated in year 0000 drops that observer (17.643541ms)\n✔ vector: a signed claim dated before 1970 drops that observer (17.429583ms)\n✔ vector: a keyset with an extra top-level field is refused (1.5525ms)\n✔ vector: a keyset with an extra field in an observer entry is refused (1.408416ms)\n✔ vector: a keyset without chain is refused (1.391584ms)\n✔ vector: a keyset without keyset_id is refused (1.414959ms)\n✔ vector: a keyset with threshold as text is refused (1.796708ms)\n✔ vector: a keyset with threshold true is refused (1.343292ms)\n✔ vector: a keyset with a pinned key in uppercase hex is refused (1.387541ms)\n✔ vector: two counted observers that agree on the dates form every row (12.902459ms)\n✔ vector: two counted observers whose first_active_date both fall on or before window_start agree (13.144917ms)\n✔ vector: two counted observers that differ on recovery_floor_date form no row for that validator (12.487959ms)\n✔ vector: three counted observers, one with another first_active_date: the middle row, as before (19.236333ms)\n✔ vector: a stale third leaves two whose first_active_date both fall on or before window_start: they agree (18.940959ms)\n✔ vector: two counted observers that differ on first_active_date after window_start form no row for that validator (12.46325ms)\n✔ vector: a stale third leaves two that differ on first_active_date after window_start: no row for that validator (18.859834ms)\n✔ vector: two counted observers with first_active_date on window_start vs one day after form no row for that validator (13.362958ms)\n✔ a stale observer that is also unsound is not let back in by the served array (26.425458ms)\n✔ the pinned keyset is checked before any feed is read (10.292333ms)\n✔ a reader without a clock refuses instead of calling everything fresh (4.085875ms)\n✔ a served array that changes one byte of a row the fresh observers agree on is refused (18.139167ms)\n✔ only the rebuilt rows are stored: a stale third named in the served array never reaches the database (44.764084ms)\n✔ flag defaults off; current participation stays unchanged; enabled uptime counts idle days (0.91175ms)\n✔ uptime requires full identity-bound probe evidence; block coverage is not uptime (0.529416ms)\n✔ existing observation minimum and inclusive 95 percent boundary are preserved (0.648292ms)\n✔ only a revoked validator is suspended; grace keeps access (1.021209ms)\n✔ a suspended binding is restored when the feed gives access again, and not suspended twice (0.101125ms)\n✔ a binding the feed says nothing about is left alone (0.087958ms)\n✔ the credit follows a fresh row and nothing else (0.234041ms)\n✔ the latest read decides whether a new action is allowed (0.10375ms)\n✔ off by default; the URL must be https; the keyset must be a real keyset (0.921083ms)\n✔ refresh: read without enforcement stores rows and touches no binding (47.042542ms)\n✔ refresh: enforcement suspends the revoked, revokes its research keys, restores the recovered (21.054125ms)\n✔ refresh: two bindings of one account are settled before its research keys are (44.870292ms)\n✔ refresh: a read that another refresh has overtaken is not applied (20.344125ms)\n✔ refresh: a bad, stale or unreachable feed changes nothing (38.583916ms)\n✔ a new binding waits while the feed is indeterminate (2.110333ms)\n✔ an accepted read marks every row: current for the validators it gave a row, not current for the rest (42.959958ms)\n✔ a read that is indeterminate, refused, unreachable or overtaken clears no flag and no row (44.417458ms)\n✔ a validator without a row keeps its bindings exactly as they are (14.772959ms)\n✔ no new credit from an old row once the latest read gives the validator none, up to the hour and after (0.277375ms)\n✔ rowIsCurrent: only the latest applied read's own rows (0.110625ms)\n✔ no new binding for a validator the observers do not currently agree on (3.678125ms)\n✔ binding rechecks feed freshness after registry verification, even for a first binding (1.162375ms)\n✔ a previously revoked validator is never re-bound by this path while the observers disagree (0.62375ms)\n✔ the dashboard says plainly that the observers do not currently agree, and shows no old row as current (0.42725ms)\n✔ a keyset written with threshold 2.0 is refused, as the reference reader refuses it (0.633416ms)\n✔ refresh refuses a feed whose JSON writes numbers as 5.0 or 5e0 (10.594875ms)\n✔ unknown validator (no current row) binds suspended and is restored once the feed names it (0.169541ms)\n✔ monthly credit blocked by indeterminate feed or disagreement is delayed and retried without double-paying (1.319667ms)\n✔ worker retries delayed monthly credit across day 2 once the feed recovers, then stops until next month (0.248792ms)\nℹ tests 93\nℹ suites 0\nℹ pass 93\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 1197.972334\n",
  "head-focused.stderr": "",
  "head-focused-result.json": "{\n  \"command\": [\n    \"node\",\n    \"--test\",\n    \"scripts/l1-uptime-feed.test.mjs\",\n    \"scripts/l1-uptime-freshness-vectors.test.mjs\",\n    \"scripts/l1-validator-access.test.mjs\",\n    \"scripts/l1-validator-agreement.test.mjs\",\n    \"scripts/l1-uptime-rewards.test.mjs\"\n  ],\n  \"exitCode\": 0\n}\n",
  "independent.stdout": "PASS 1 v1 baseline object/raw + independent signature digest + served selection\nPASS 2 v1 reject source permutation precommit_certificate,proposer_vote_record,prepare_certificate\nPASS 3 v1 reject source permutation prepare_certificate,precommit_certificate,proposer_vote_record\nPASS 4 v1 reject source permutation prepare_certificate,proposer_vote_record,precommit_certificate\nPASS 5 v1 reject source permutation proposer_vote_record,precommit_certificate,prepare_certificate\nPASS 6 v1 reject source permutation proposer_vote_record,prepare_certificate,precommit_certificate\nPASS 7 v1 reject missing/duplicate/cross-metric sources \nPASS 8 v1 reject missing/duplicate/cross-metric sources precommit_certificate,prepare_certificate,proposer_vote_record,precommit_certificate\nPASS 9 v1 reject missing/duplicate/cross-metric sources prepare_certificate,proposer_vote_record\nPASS 10 v1 reject missing/duplicate/cross-metric sources precommit_certificate,prepare_certificate,block_certificate,late_vote_on_chain\nPASS 11 v1 reject unsupported metric __proto__\nPASS 12 v1 reject unsupported metric constructor\nPASS 13 v1 reject unsupported metric toString\nPASS 14 v1 reject unsupported metric accepted-votes-observer-brackets-v3\nPASS 15 v1 reject unsupported metric null\nPASS 16 v1 reject unsupported metric 2\nPASS 17 v1 schema rejection at served: literal 0.0\nPASS 18 v1 schema rejection at served: literal 1e0\nPASS 19 v1 schema rejection at served: literal 1E+0\nPASS 20 v1 schema rejection at served: literal -0\nPASS 21 v1 schema rejection at served: literal 9007199254740992\nPASS 22 v1 schema rejection at served: literal -1\nPASS 23 v1 schema rejection at served: literal null\nPASS 24 v1 schema rejection at served: literal \"1\"\nPASS 25 v1 schema rejection at third-observer: literal 0.0\nPASS 26 v1 schema rejection at third-observer: literal 1e0\nPASS 27 v1 schema rejection at third-observer: literal 1E+0\nPASS 28 v1 schema rejection at third-observer: literal -0\nPASS 29 v1 schema rejection at third-observer: literal 9007199254740992\nPASS 30 v1 schema rejection at third-observer: literal -1\nPASS 31 v1 schema rejection at third-observer: literal null\nPASS 32 v1 schema rejection at third-observer: literal \"1\"\nPASS 33 v1 wrong-metric observer 0 excluded; all order permutations preserve two-good result\nPASS 34 v1 only observer 0 matches metric: indeterminate/no grants\nPASS 35 v1 signed metric field-presence error at observer 0\nPASS 36 v1 wrong-metric observer 1 excluded; all order permutations preserve two-good result\nPASS 37 v1 only observer 1 matches metric: indeterminate/no grants\nPASS 38 v1 signed metric field-presence error at observer 1\nPASS 39 v1 wrong-metric observer 2 excluded; all order permutations preserve two-good result\nPASS 40 v1 only observer 2 matches metric: indeterminate/no grants\nPASS 41 v1 signed metric field-presence error at observer 2\nPASS 42 v2 baseline object/raw + independent signature digest + served selection\nPASS 43 v2 reject source permutation precommit_certificate,prepare_certificate,late_vote_on_chain,block_certificate\nPASS 44 v2 reject source permutation precommit_certificate,block_certificate,prepare_certificate,late_vote_on_chain\nPASS 45 v2 reject source permutation precommit_certificate,block_certificate,late_vote_on_chain,prepare_certificate\nPASS 46 v2 reject source permutation precommit_certificate,late_vote_on_chain,prepare_certificate,block_certificate\nPASS 47 v2 reject source permutation precommit_certificate,late_vote_on_chain,block_certificate,prepare_certificate\nPASS 48 v2 reject source permutation prepare_certificate,precommit_certificate,block_certificate,late_vote_on_chain\nPASS 49 v2 reject source permutation prepare_certificate,precommit_certificate,late_vote_on_chain,block_certificate\nPASS 50 v2 reject source permutation prepare_certificate,block_certificate,precommit_certificate,late_vote_on_chain\nPASS 51 v2 reject source permutation prepare_certificate,block_certificate,late_vote_on_chain,precommit_certificate\nPASS 52 v2 reject source permutation prepare_certificate,late_vote_on_chain,precommit_certificate,block_certificate\nPASS 53 v2 reject source permutation prepare_certificate,late_vote_on_chain,block_certificate,precommit_certificate\nPASS 54 v2 reject source permutation block_certificate,precommit_certificate,prepare_certificate,late_vote_on_chain\nPASS 55 v2 reject source permutation block_certificate,precommit_certificate,late_vote_on_chain,prepare_certificate\nPASS 56 v2 reject source permutation block_certificate,prepare_certificate,precommit_certificate,late_vote_on_chain\nPASS 57 v2 reject source permutation block_certificate,prepare_certificate,late_vote_on_chain,precommit_certificate\nPASS 58 v2 reject source permutation block_certificate,late_vote_on_chain,precommit_certificate,prepare_certificate\nPASS 59 v2 reject source permutation block_certificate,late_vote_on_chain,prepare_certificate,precommit_certificate\nPASS 60 v2 reject source permutation late_vote_on_chain,precommit_certificate,prepare_certificate,block_certificate\nPASS 61 v2 reject source permutation late_vote_on_chain,precommit_certificate,block_certificate,prepare_certificate\nPASS 62 v2 reject source permutation late_vote_on_chain,prepare_certificate,precommit_certificate,block_certificate\nPASS 63 v2 reject source permutation late_vote_on_chain,prepare_certificate,block_certificate,precommit_certificate\nPASS 64 v2 reject source permutation late_vote_on_chain,block_certificate,precommit_certificate,prepare_certificate\nPASS 65 v2 reject source permutation late_vote_on_chain,block_certificate,prepare_certificate,precommit_certificate\nPASS 66 v2 reject missing/duplicate/cross-metric sources \nPASS 67 v2 reject missing/duplicate/cross-metric sources precommit_certificate,prepare_certificate,block_certificate,late_vote_on_chain,precommit_certificate\nPASS 68 v2 reject missing/duplicate/cross-metric sources prepare_certificate,block_certificate,late_vote_on_chain\nPASS 69 v2 reject missing/duplicate/cross-metric sources precommit_certificate,prepare_certificate,proposer_vote_record\nPASS 70 v2 reject unsupported metric __proto__\nPASS 71 v2 reject unsupported metric constructor\nPASS 72 v2 reject unsupported metric toString\nPASS 73 v2 reject unsupported metric accepted-votes-observer-brackets-v3\nPASS 74 v2 reject unsupported metric null\nPASS 75 v2 reject unsupported metric 2\nPASS 76 v2 schema rejection at served: literal 0.0\nPASS 77 v2 schema rejection at served: literal 1e0\nPASS 78 v2 schema rejection at served: literal 1E+0\nPASS 79 v2 schema rejection at served: literal -0\nPASS 80 v2 schema rejection at served: literal 9007199254740992\nPASS 81 v2 schema rejection at served: literal -1\nPASS 82 v2 schema rejection at served: literal null\nPASS 83 v2 schema rejection at served: literal \"1\"\nPASS 84 v2 schema rejection at third-observer: literal 0.0\nPASS 85 v2 schema rejection at third-observer: literal 1e0\nPASS 86 v2 schema rejection at third-observer: literal 1E+0\nPASS 87 v2 schema rejection at third-observer: literal -0\nPASS 88 v2 schema rejection at third-observer: literal 9007199254740992\nPASS 89 v2 schema rejection at third-observer: literal -1\nPASS 90 v2 schema rejection at third-observer: literal null\nPASS 91 v2 schema rejection at third-observer: literal \"1\"\nPASS 92 v2 wrong-metric observer 0 excluded; all order permutations preserve two-good result\nPASS 93 v2 only observer 0 matches metric: indeterminate/no grants\nPASS 94 v2 signed metric field-presence error at observer 0\nPASS 95 v2 wrong-metric observer 1 excluded; all order permutations preserve two-good result\nPASS 96 v2 only observer 1 matches metric: indeterminate/no grants\nPASS 97 v2 signed metric field-presence error at observer 1\nPASS 98 v2 wrong-metric observer 2 excluded; all order permutations preserve two-good result\nPASS 99 v2 only observer 2 matches metric: indeterminate/no grants\nPASS 100 v2 signed metric field-presence error at observer 2\nPASS 101 v2 signed semantic missing, invalid observers 0\nPASS 102 v2 signed semantic missing, invalid observers 1\nPASS 103 v2 signed semantic missing, invalid observers 2\nPASS 104 v2 signed semantic missing, invalid observers 0,1\nPASS 105 v2 signed semantic missing, invalid observers 1,2\nPASS 106 v2 signed semantic missing, invalid observers 0,2\nPASS 107 v2 signed semantic above-signed, invalid observers 0\nPASS 108 v2 signed semantic above-signed, invalid observers 1\nPASS 109 v2 signed semantic above-signed, invalid observers 2\nPASS 110 v2 signed semantic above-signed, invalid observers 0,1\nPASS 111 v2 signed semantic above-signed, invalid observers 1,2\nPASS 112 v2 signed semantic above-signed, invalid observers 0,2\nPASS 113 v2 on-time zero is diagnostic; signed-based rewards unchanged\nPASS 114 v2 on-time signed is diagnostic; signed-based rewards unchanged\nPASS 115 v2 on-time different-per-observer is diagnostic; signed-based rewards unchanged\nPASS 116 v2 tampered on-time observer 0; digest recomputed=false\nPASS 117 v2 tampered on-time observer 0; digest recomputed=true\nPASS 118 v2 tampered on-time observer 1; digest recomputed=false\nPASS 119 v2 tampered on-time observer 1; digest recomputed=true\nPASS 120 v2 tampered on-time observer 2; digest recomputed=false\nPASS 121 v2 tampered on-time observer 2; digest recomputed=true\nPASS 122 changing metric and all required shape fields without resigning cannot transplant signatures\nPASS 123 all-stale v2 blocks grants; malformed third still rejects the whole feed\nPASS 124 two-good v2 accepts distinct pre-window dates (PR491 prerequisite)\nPASS 125 two-good v2 differing in-window ramp dates excludes that validator only\n{\"cases\":125,\"failed\":0,\"scope\":\"offline synthetic controls; no live keys, services or hosted CI\"}\n",
  "independent.stderr": "",
  "independent-result.json": "{\n  \"command\": [\n    \"node\",\n    \"independent-review.mjs\",\n    \"source\"\n  ],\n  \"exitCode\": 0\n}",
  "fixture-audit.stdout": "v1 served arithmetic: [[\"validator-0\", 28, 9900, 28], [\"validator-1\", 4, 9850, 4], [\"validator-2\", 3, 9800, 3], [\"validator-3\", 28, 9307, 1], [\"validator-4\", 28, 2450, 0], [\"validator-5\", 0, null, 0]]\nv2 served arithmetic: [[\"validator-0\", 28, 9900, 28], [\"validator-1\", 4, 9850, 4], [\"validator-2\", 3, 9800, 3], [\"validator-3\", 28, 9307, 1], [\"validator-4\", 28, 2450, 0], [\"validator-5\", 0, null, 0]]\nSHA256 09abb678cb3c19871b4834d5126ad732b879cf4781652b583e3609bc89ad0906 postfiat-validator-uptime-v1.metric-v2.fixture.json\nSHA256 6191b0764cabc8471ce08aa7a45a4d01e17bc9125f5539be37278624e7be071a postfiat-validator-uptime-v1.freshness-vectors.json\nfixture exception {\"lines\": 1146, \"maxLines\": 1300, \"owner\": \"goodalexander\", \"removeBy\": \"2027-11-30\", \"reason\": \"Byte-for-byte copy of the metric v2 uptime feed fixture of postfiatl1v2 (docs/specs/schemas). Its sha256 must match the source, so it cannot be reflowed. Data, not source.\"}\n{\"checkedRows\": 48, \"checkedDays\": 992, \"failures\": 0, \"oracle\": \"Python exact integer arithmetic\"}\n",
  "fixture-audit.stderr": "",
  "fixture-audit-result.json": "{\n  \"command\": [\n    \"python3\",\n    \"fixture-audit.py\",\n    \"source\"\n  ],\n  \"exitCode\": 0\n}",
  "file-size.stdout": "file size check ok: 2 active exceptions, no file over its configured limit\n",
  "file-size.stderr": "",
  "file-size-result.json": "{\n  \"command\": [\n    \"node\",\n    \"scripts/check-file-size.mjs\"\n  ],\n  \"exitCode\": 0\n}",
  "upstream/verification.json": "[\n  {\n    \"url\": \"https://raw.githubusercontent.com/postfiatorg/postfiatl1v2/c3cf4670bc52f0b91e24374796b04ed57eead8f4/docs/specs/schemas/postfiat-validator-uptime-v1.metric-v2.fixture.json\",\n    \"sha256\": \"09abb678cb3c19871b4834d5126ad732b879cf4781652b583e3609bc89ad0906\",\n    \"bytes\": 241045,\n    \"equalsPinnedTasknodeCopy\": true\n  },\n  {\n    \"url\": \"https://raw.githubusercontent.com/postfiatorg/postfiatl1v2/614e0de27db27499d9d508baddb5b7ec6ad865dd/docs/specs/schemas/postfiat-validator-uptime-v1.freshness-vectors.json\",\n    \"sha256\": \"6191b0764cabc8471ce08aa7a45a4d01e17bc9125f5539be37278624e7be071a\",\n    \"bytes\": 266524,\n    \"equalsPinnedTasknodeCopy\": true\n  }\n]\n"
}
```
