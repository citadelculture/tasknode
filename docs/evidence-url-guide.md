# Public evidence URLs for contributors

This guide documents the implemented task-review URL extractor, not a promise
that a public URL will resolve on every run or earn a particular reward. It
addresses the documentation part of [issue #390](https://github.com/postfiatorg/tasknode/issues/390).
Credit to **bradsbots** for the original reliability report and examples; those
observations are not new measurements made for this guide.

## Supported forms and what gets read

The matrix is pinned to source commit
[`34d1744b260ec13b58b6b8b4a3203c582a626142`](https://github.com/postfiatorg/tasknode/commit/34d1744b260ec13b58b6b8b4a3203c582a626142).
Placeholders below are illustrative, not real evidence. All rows remain subject
to the safety, fetch and excerpt limits below.

| Submitted URL form | Implemented extraction | Important limit |
| --- | --- | --- |
| `https://github.com/OWNER/REPO/pull/NUMBER` | Fetch the page and extract bounded HTML text. | Does not automatically fetch the PR diff, checks or every linked artifact. |
| `https://github.com/OWNER/REPO/commit/SHA` or `/blob/SHA/PATH` | Same general HTML/text path. | A commit reference identifies a revision; an extracted page is not proof every claimed behavior passed. |
| `https://github.com/OWNER/REPO/pull/NUMBER.patch` | General fetch; plain text stays text and redirects undergo safety checks. | No special patch parser or completeness guarantee. |
| `https://api.github.com/repos/OWNER/REPO/pulls/NUMBER` or `/commits/SHA` | General text extraction of the response, including JSON. | No authenticated GitHub API client or special PR/check expansion in this extractor. |
| `https://raw.githubusercontent.com/OWNER/REPO/SHA/PATH` | General text extraction. | Pin a full commit SHA; long files are excerpted. |
| `https://gist.github.com/USER/ID`, including a revision suffix or file fragment | Try `https://api.github.com/gists/ID`; build a bounded multi-file text manifest. | The parser reads only USER and ID. It does **not** preserve the page revision or select the fragment's file. |
| `https://gist.githubusercontent.com/USER/ID/raw/REVISION/FILENAME` | General direct-text fetch, retaining the supplied path. | Prefer this form for a specific immutable file; the generic excerpt limit applies. |
| Other public `http://` or `https://` text/HTML URLs | Same general fetch path; not a GitHub-only host list. | The extractor does not run JavaScript, log in, or guarantee access from the review worker. |

Source: [URL extraction and gist handling](https://github.com/postfiatorg/tasknode/blob/34d1744b260ec13b58b6b8b4a3203c582a626142/server/task-review-evidence.js#L210).
If the gist API attempt does not produce a nonempty extracted excerpt, the
implementation attempts the unversioned `gist.githubusercontent.com/USER/ID/raw`
fallback. That fallback also does not pin a revision. A directly submitted
`api.github.com/gists/ID` URL follows the generic JSON-as-text path, not the
special gist-page manifest path.

## Make evidence independently inspectable

Provide the PR for review context and direct, public, immutable file links for
the decisive evidence. Use full commit SHAs and revision-specific raw gist file
URLs; avoid relying on a mutable branch or gist page. Include exact commands,
exit codes, relevant assertions and the base/head revisions. A compact text
index can identify the decisive lines in longer raw logs. Checksums help bind
bytes, but a checksum or pasted API response alone does not make a claim
independently verified.

Submit important links as URL evidence items using the surface supported by
the task contract. Text that happens to mention a URL is not necessarily fetched
by every evidence-processing path. The task-review payload processor handles
only its first two evidence items and fetches items typed `url`; the separate
Board Manager packet builder has its own bounded link extraction. Neither
means every link in a large packet is read.

Source: [task-review payload processing and classification](https://github.com/postfiatorg/tasknode/blob/34d1744b260ec13b58b6b8b4a3203c582a626142/server/task-review-evidence.js#L352)
and [Board Manager packet processing](https://github.com/postfiatorg/tasknode/blob/34d1744b260ec13b58b6b8b4a3203c582a626142/server/repositories/evidence-evaluation-packets.js#L154).

## Safety, size and resolution limits

- Only HTTP(S) URLs are eligible. Embedded credentials, localhost, blocked IP
  ranges, and DNS results containing a private address are rejected. Each
  redirect target is checked again; at most five redirects are followed.
- The fetch uses the review-worker user agent and an 8-second abort timer for
  each fetch call. This is not an end-to-end processing SLA.
- Generic text and cleaned HTML are limited to 6,000 characters. HTML scripts,
  styles and navigation boilerplate are removed; no browser rendering occurs.
- Gist manifests select up to 50 text-content files, prioritize README/text
  files and share a 30,000-character excerpt budget. Omitted/truncated content
  is not fully read. This describes the existing behavior, not a new
  gist-truncation fix.

Source: [safety and redirect handling](https://github.com/postfiatorg/tasknode/blob/34d1744b260ec13b58b6b8b4a3203c582a626142/server/task-review-evidence.js#L70)
and [configured constants](https://github.com/postfiatorg/tasknode/blob/34d1744b260ec13b58b6b8b4a3203c582a626142/server/task-review-core.js#L13).

A public HTTP200 observed in your browser or command line does not prove the
worker fetched the same content. DNS checks, redirects, timeouts, HTTP errors,
access requirements or excerpt limits can affect independent resolution. A
successful response can also be a login or error page rather than the evidence.

The implemented classifier labels an extracted public artifact `verified`, a
failed fetch `unverified`, and material without a resolver result (including
text/file claims) `self_attested`. Here `verified` describes resolution; it does
not prove task completion or determine a reward. This classification is advisory
context. The contract and reward evaluation still apply. If a verifier asks for
missing proof, supply the exact relevant content and a directly resolvable
artifact through the existing verification response; report the actual review
or merge state. Do not claim successful independent resolution from HTTP200
alone. This guide neither diagnoses the incidents in #390 nor changes fetch
policy, reward scoring, telemetry or the separate offline Orc resolver.

## Focused offline checks

After installing the locked dependencies with the repository's supported Node
version, run from the repository root:

```sh
node scripts/evidence-url-forms-smoke.mjs
node scripts/url-evidence-extraction-smoke.mjs
```

The first check exercises every matrix form against the real extractor using
mocked fetch and DNS, including the gist revision limitation and classification
outcomes. The existing extraction smoke covers safe redirects, blocked private
targets, multi-file gists and HTML cleaning. These are offline fixtures, not live
availability tests or reward-reliability measurements.
