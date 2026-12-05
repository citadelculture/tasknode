import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const roots = ["server", "scripts", "ops/bm-runtime"];
const configFiles = ["fly.toml", "docker-compose.dev.yml", "docker-compose.reward-test.yml"];
const allowOpenAiHost = new Set(["server/profile-nft-image-provider.js"]);
const selfPath = "scripts/provider-egress-check.mjs";
const retired = [
  /api\.openrouter\.ai/i,
  /api\.deepseek\.com/i,
  /\bOPENROUTER(?:_API_KEY|_BASE_URL|_REFERER|_TITLE)?\b/,
  /\bDEEPSEEK(?:_API_KEY|_BASE_URL)?\b/,
  /\bOPENAI_API_KEY\b/,
  /\bOPENAI_BASE_URL\b/,
];

async function filesUnder(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesUnder(relative));
    else if (/\.(?:js|mjs|sh)$/.test(entry.name) && !/-smoke\.mjs$/.test(entry.name) && !/-test\.mjs$/.test(entry.name)) files.push(relative);
  }
  return files;
}

const files = [...configFiles];
for (const root of roots) files.push(...await filesUnder(root));
const violations = [];
for (const file of files) {
  if (file === selfPath) continue;
  const body = await readFile(file, "utf8");
  if (["api.ambient.xyz", "ai-gateway.vercel.sh"].some((host) => body.includes(host)) && !["server/inference-policy.js", ...configFiles].includes(file)) violations.push(`${file}: inference host outside shared policy`);
  for (const pattern of retired) if (pattern.test(body)) violations.push(`${file}: ${pattern}`);
  if (/api\.openai\.com/i.test(body) && !allowOpenAiHost.has(file)) violations.push(`${file}: non-allowlisted OpenAI host`);
  if (/PROFILE_NFT_OPENAI_API_KEY/.test(body) && ![
    "server/profile-nft-image-provider.js",
    "fly.toml",
  ].includes(file)) violations.push(`${file}: renderer credential outside isolation allowlist`);
}

const fly = await readFile("fly.toml", "utf8");
const processes = fly.split("[processes]")[1].split(/^\[/m)[0];
for (const line of processes.split("\n").map(value => value.trim()).filter(value => value && !value.startsWith("#"))) {
  const match = /^([\w-]+)\s*=\s*(["'])(.*?)\2$/.exec(line);
  if (!match) { violations.push("fly.toml: unrecognized process declaration"); continue; }
  const [, role, , command] = match;
  const unset = /^env\s+((?:-u\s+\w+\s+)+)/.exec(command)?.[1]?.trim().split(/\s+/) || [];
  for (const key of ["PROFILE_NFT_ART_SECRET", "PROFILE_NFT_OPENAI_API_KEY"]) {
    if (unset.includes(key) !== (role !== "worker-nft-renderer")) violations.push(`fly.toml: renderer secret isolation for ${role}`);
  }
}
if (!/release_command\s*=\s*"env -u PROFILE_NFT_ART_SECRET -u PROFILE_NFT_OPENAI_API_KEY /.test(fly)) violations.push("fly.toml: migration must drop both renderer secrets");

if (violations.length) {
  console.error(violations.join("\n"));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ ok: true, checkedFiles: files.length, openAiAllowlist: [...allowOpenAiHost] }));
}
