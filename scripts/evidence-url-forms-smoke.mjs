#!/usr/bin/env node
import assert from "node:assert/strict";
import { fetchUrlExcerpt, classifyProcessedEvidenceArtifact } from "../server/task-review-evidence.js";

// No production requests or DNS: every extractor call below injects both dependencies.
globalThis.fetch = async () => { throw new Error("unmocked network is forbidden"); };
const lookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
const sha = "a".repeat(40);
const forms = [
  ["PR page", "https://github.com/example/project/pull/1", true],
  ["commit page", `https://github.com/example/project/commit/${sha}`, true],
  ["blob page", `https://github.com/example/project/blob/${sha}/proof.txt`, true],
  ["patch", "https://github.com/example/project/pull/1.patch", false],
  ["PR API", "https://api.github.com/repos/example/project/pulls/1", false],
  ["commit API", `https://api.github.com/repos/example/project/commits/${sha}`, false],
  ["raw commit file", `https://raw.githubusercontent.com/example/project/${sha}/proof.txt`, false],
  ["raw gist revision", `https://gist.githubusercontent.com/example/abc123/raw/${sha}/proof.txt`, false],
  ["direct gist API", "https://api.github.com/gists/abc123", false],
  ["other public HTTPS", "https://example.org/proof.txt", false],
  ["other public HTTP", "http://example.org/proof.txt", false],
];
for (const [label, url, html] of forms) {
  const calls = [];
  const result = await fetchUrlExcerpt(url, {
    lookupFn,
    fetchImpl: async (target) => {
      calls.push(String(target));
      return new Response(html ? "<title>Fixture</title><main>offline proof</main>" : "offline proof", {
        headers: { "content-type": html ? "text/html" : "text/plain" },
      });
    },
  });
  assert.equal(result.status, "extracted", label);
  assert.equal(result.excerpt, "offline proof", label);
  assert.deepEqual(calls, [url], `${label}: no API/diff/check expansion`);
  assert.equal(classifyProcessedEvidenceArtifact({ artifact_type: "url", ...result }).status, "verified");
  console.log(`PASS ${label}: direct bounded extraction`);
}

for (const suffix of ["", "#file-proof-txt", `/${sha}#file-proof-txt`]) {
  const source = `https://gist.github.com/example/abc123${suffix}`;
  const calls = [];
  const result = await fetchUrlExcerpt(source, {
    lookupFn,
    fetchImpl: async (target) => {
      calls.push(String(target));
      return new Response(JSON.stringify({ files: {
        "proof.txt": { filename: "proof.txt", content: "current gist content" },
      } }), { headers: { "content-type": "application/json" } });
    },
  });
  assert.equal(result.status, "extracted");
  assert.equal(result.source_url, source);
  assert.deepEqual(calls, ["https://api.github.com/gists/abc123"]);
  assert.match(result.excerpt, /current gist content/);
  console.log(`PASS gist page suffix ${suffix || "(none)"}: uses current gist API, not pinned revision`);
}

for (const url of ["file:///proof.txt", "https://user:pass@example.org/proof", "http://127.0.0.1/proof"]) {
  let called = false;
  const result = await fetchUrlExcerpt(url, {
    lookupFn,
    fetchImpl: async () => { called = true; throw new Error("must be rejected before fetch"); },
  });
  assert.equal(result.status, "blocked");
  assert.equal(called, false);
  assert.equal(classifyProcessedEvidenceArtifact({ artifact_type: "url", ...result }).status, "unverified");
}
const unavailable = await fetchUrlExcerpt("https://example.org/proof.txt", {
  lookupFn, fetchImpl: async () => new Response("not available", { status: 404 }),
});
assert.equal(unavailable.status, "http_error");
assert.equal(classifyProcessedEvidenceArtifact({ artifact_type: "url", ...unavailable }).status, "unverified");
assert.equal(classifyProcessedEvidenceArtifact({ artifact_type: "url", status: "provided", url: "https://example.org/proof.txt" }).status, "self_attested");
const bounded = await fetchUrlExcerpt("https://example.org/long.txt", {
  lookupFn, fetchImpl: async () => new Response("x".repeat(7000), { headers: { "content-type": "text/plain" } }),
});
assert.equal(bounded.excerpt.length, 6000);
console.log("PASS safety rejection, failed/unresolved classification and 6000-character excerpt boundary");
console.log("evidence URL forms smoke ok (all fetch and DNS calls mocked)");
