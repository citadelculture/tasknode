// Pillar 1 — Dual-Host 4x B200 Vast.ai + Pinned DeepInfer Reproducible Governance Engine
// Rents two distinct physical Vast.ai hosts (4x NVIDIA B200 each, 8 GPU ranks total),
// boots nvidia/cuda + CorbanuCore DeepInfer payload + deepseek-ai/DeepSeek-V4.1-Flash-1017
// at pinned revision 1bae0e1088993b9b82de08f59de5be5a34e42170 with DEEPINFER_BATCH_INVARIANT=1,
// verifies byte-identical output tokens & raw bytes across all 8 ranks on 2 distinct physical
// machines, and enforces strict spend ceilings + guaranteed Vast teardown until confirmed absent.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { DEEPINFER_GOVERNANCE_PROFILE } from "../shared/governance-entry001.js";

const VAST_API_BASE = "https://console.vast.ai/api/v0/";
const ROLES = ["primary", "replay"];

function vastError(code, message, status = 502) {
  const err = new Error(message || code);
  err.code = code;
  err.status = status;
  return err;
}

export function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

export function generateHostToken() {
  return randomBytes(32).toString("hex");
}

export function verifyHostToken(providedToken, expectedHash) {
  const clean = String(providedToken || "").trim();
  const expected = String(expectedHash || "").trim().toLowerCase();
  if (!clean || expected.length !== 64) return false;
  const actual = sha256Hex(clean);
  try {
    return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
  } catch {
    return false;
  }
}

export function isVastGovernanceConfigured(env = process.env) {
  return Boolean(String(env.VAST_API_KEY || "").trim());
}

export async function vastApi(method, path, payload = null, { env = process.env, fetchImpl = fetch, timeoutMs = 35_000 } = {}) {
  const apiKey = String(env.VAST_API_KEY || "").trim();
  if (!apiKey) {
    throw vastError("VAST_API_KEY_NOT_CONFIGURED", "VAST_API_KEY is not configured on this server.", 503);
  }
  const init = {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (payload !== null && payload !== undefined) {
    init.body = JSON.stringify(payload);
  }
  const response = await fetchImpl(`${VAST_API_BASE}${path}`, init);
  const rawText = await response.text();
  let parsed = null;
  try {
    parsed = rawText ? JSON.parse(rawText) : {};
  } catch {
    parsed = { message: rawText.slice(0, 300) };
  }
  if (!response.ok) {
    const detail = parsed?.msg || parsed?.message || parsed?.error || `HTTP ${response.status}`;
    throw vastError(`VAST_HTTP_${response.status}`, `Vast API ${method} ${path} failed: ${detail}`, response.status >= 500 ? 502 : 422);
  }
  if (parsed && typeof parsed === "object" && parsed.success === false) {
    throw vastError("VAST_REQUEST_REJECTED", `Vast rejected ${path}: ${parsed.msg || parsed.error || "unknown"}`, 422);
  }
  return parsed;
}

export async function getVastAvailableCredit({ env = process.env, fetchImpl = fetch } = {}) {
  const user = await vastApi("GET", "users/current/", null, { env, fetchImpl });
  const credit = Number(user?.credit || 0);
  const balance = Number(user?.balance || 0);
  return Number((credit + balance).toFixed(4));
}

export async function quoteDualB200Pair({
  env = process.env,
  fetchImpl = fetch,
  spendCeilingUsd = DEEPINFER_GOVERNANCE_PROFILE.default_spend_ceiling_usd,
  maxHostDphUsd = DEEPINFER_GOVERNANCE_PROFILE.max_host_dph_usd,
  now = () => Date.now(),
} = {}) {
  const ceiling = Number(spendCeilingUsd);
  if (!Number.isFinite(ceiling) || ceiling <= 20 || ceiling > DEEPINFER_GOVERNANCE_PROFILE.max_spend_ceiling_usd) {
    throw vastError(
      "GOVERNANCE_SPEND_CEILING_INVALID",
      `Spend ceiling must be between $20 and $${DEEPINFER_GOVERNANCE_PROFILE.max_spend_ceiling_usd} (uncapped runs are forbidden).`,
      400
    );
  }

  const [availableCreditUsd, searchRes] = await Promise.all([
    getVastAvailableCredit({ env, fetchImpl }),
    vastApi(
      "PUT",
      "search/asks/",
      {
        q: {
          gpu_name: { eq: DEEPINFER_GOVERNANCE_PROFILE.gpu_name },
          num_gpus: { eq: DEEPINFER_GOVERNANCE_PROFILE.gpus_per_host },
          rentable: { eq: true },
          rented: { eq: false },
          disk_space: { gte: DEEPINFER_GOVERNANCE_PROFILE.disk_gb },
          allocated_storage: DEEPINFER_GOVERNANCE_PROFILE.disk_gb,
          type: "ondemand",
          order: [["dph_total", "asc"]],
          limit: 40,
        },
      },
      { env, fetchImpl }
    ),
  ]);

  const byMachine = new Map();
  for (const row of searchRes?.offers || []) {
    if (!row || !row.id || !row.machine_id) continue;
    if (Number(row.cpu_ram || 0) < DEEPINFER_GOVERNANCE_PROFILE.min_cpu_ram_mb) continue;
    if (Number(row.cuda_max_good || 0) < DEEPINFER_GOVERNANCE_PROFILE.min_cuda) continue;
    if (Number(row.inet_down || 0) < DEEPINFER_GOVERNANCE_PROFILE.min_inet_down_mbps) continue;
    if (Number(row.inet_down_cost ?? 1e9) > DEEPINFER_GOVERNANCE_PROFILE.max_inet_down_cost) continue;
    const baseDph = Number(row.dph_base ?? row.dph_total ?? 0);
    const storageDph = (Number(row.storage_cost || 0) * DEEPINFER_GOVERNANCE_PROFILE.disk_gb) / 720;
    const effectiveDph = Number((baseDph + storageDph).toFixed(4));
    if (!Number.isFinite(effectiveDph) || effectiveDph <= 0 || effectiveDph > maxHostDphUsd) continue;
    const existing = byMachine.get(row.machine_id);
    if (!existing || effectiveDph < existing.effective_dph_usd) {
      byMachine.set(row.machine_id, {
        offer_id: Number(row.id),
        machine_id: Number(row.machine_id),
        gpu_name: String(row.gpu_name || "B200"),
        num_gpus: Number(row.num_gpus || 4),
        cpu_ram_gb: Math.round(Number(row.cpu_ram || 0) / 1024),
        cuda_max_good: Number(row.cuda_max_good || 0),
        inet_down_mbps: Math.round(Number(row.inet_down || 0)),
        effective_dph_usd: effectiveDph,
        geolocation: String(row.geolocation || ""),
      });
    }
  }

  const eligible = [...byMachine.values()].sort((a, b) => a.effective_dph_usd - b.effective_dph_usd);
  if (eligible.length < 2) {
    throw vastError(
      "VAST_INSUFFICIENT_B200_PAIR",
      `Need 2 distinct physical 4x B200 hosts (>=900GB RAM, CUDA >=13.2, >=1200GB disk, <=$${maxHostDphUsd}/hr each); found ${eligible.length}.`,
      503
    );
  }

  const pair = [eligible[0], eligible[1]];
  const combinedHourlyUsd = Number((pair[0].effective_dph_usd + pair[1].effective_dph_usd).toFixed(4));
  const nowMs = now();
  const networkReserveUsd = 10;
  const maxHoursByCeiling = Math.max(0, (ceiling - networkReserveUsd) / combinedHourlyUsd);
  const leaseHours = Number(Math.min(DEEPINFER_GOVERNANCE_PROFILE.max_lease_hours, maxHoursByCeiling).toFixed(3));
  const minimumRunCreditUsd = Number((combinedHourlyUsd * 0.6 + networkReserveUsd).toFixed(2));
  const sufficientCredit = availableCreditUsd >= Math.min(ceiling, minimumRunCreditUsd);
  const creditCoversCeiling = availableCreditUsd >= ceiling + 2;

  return {
    quoted_at_utc: new Date(nowMs).toISOString(),
    quote_expires_at_utc: new Date(nowMs + DEEPINFER_GOVERNANCE_PROFILE.quote_ttl_seconds * 1000).toISOString(),
    available_credit_usd: availableCreditUsd,
    spend_ceiling_usd: ceiling,
    combined_hourly_usd: combinedHourlyUsd,
    lease_hours: leaseHours,
    estimated_40m_usd: Number((combinedHourlyUsd * (40 / 60)).toFixed(2)),
    sufficient_credit: sufficientCredit,
    credit_covers_ceiling: creditCoversCeiling,
    credit_warning: !creditCoversCeiling
      ? `Vast credit ($${availableCreditUsd.toFixed(2)}) is below the $${ceiling} cap; max safe lease is ~${Math.max(0, Math.floor(((availableCreditUsd - 5) / combinedHourlyUsd) * 60))} min. Top up Vast credit for a full $${ceiling} ceiling.`
      : "",
    hosts: {
      primary: pair[0],
      replay: pair[1],
    },
    profile: {
      model_id: DEEPINFER_GOVERNANCE_PROFILE.model_id,
      model_revision: DEEPINFER_GOVERNANCE_PROFILE.model_revision,
      prebuilt_id: DEEPINFER_GOVERNANCE_PROFILE.prebuilt_id,
      prebuilt_revision: DEEPINFER_GOVERNANCE_PROFILE.prebuilt_revision,
      image_digest: DEEPINFER_GOVERNANCE_PROFILE.image_digest,
      corbanu_commit: DEEPINFER_GOVERNANCE_PROFILE.corbanu_commit,
      native_profile_sha256: DEEPINFER_GOVERNANCE_PROFILE.native_profile_sha256,
    },
  };
}

export function buildVastDeepInferOnstartScript({
  runId,
  role,
  machineId = 0,
  callbackBaseUrl,
  hostToken,
  packetSha256,
  deadlineUnix,
}) {
  const baseUrl = String(callbackBaseUrl || "https://tasknode.postfiat.org").replace(/\/+$/, "");
  const cleanRunId = String(runId || "").trim();
  const cleanRole = role === "replay" ? "replay" : "primary";
  const cleanMachineId = Math.trunc(Number(machineId) || 0);
  const commit = DEEPINFER_GOVERNANCE_PROFILE.corbanu_commit;
  const repo = DEEPINFER_GOVERNANCE_PROFILE.corbanu_repo;

  return [
    "#!/bin/bash",
    "set -euo pipefail",
    "mkdir -p /workspace/trial/evidence /workspace/trial/commands",
    "cd /workspace/trial",
    `export GOV_RUN_ID='${cleanRunId}'`,
    `export GOV_ROLE='${cleanRole}'`,
    `export GOV_MACHINE_ID='${cleanMachineId}'`,
    `export GOV_BASE_URL='${baseUrl}'`,
    `export GOV_HOST_TOKEN='${hostToken}'`,
    `export GOV_PACKET_SHA256='${packetSha256}'`,
    `export GOV_DEADLINE_UNIX='${Math.trunc(Number(deadlineUnix) || 0)}'`,
    `export CORBANU_REPO='${repo}'`,
    `export CORBANU_COMMIT='${commit}'`,
    "cat > /workspace/trial/report_event.py <<'PYEOF'",
    "import json, os, sys, urllib.request",
    "stage = sys.argv[1]",
    "detail = sys.argv[2] if len(sys.argv) > 2 else ''",
    "url = f\"{os.environ['GOV_BASE_URL']}/api/hive/governance/runs/{os.environ['GOV_RUN_ID']}/host-event\"",
    "body = json.dumps({'role': os.environ['GOV_ROLE'], 'stage': stage, 'detail': detail}).encode()",
    "req = urllib.request.Request(url, data=body, method='POST', headers={'Authorization': 'Bearer ' + os.environ['GOV_HOST_TOKEN'], 'Content-Type': 'application/json'})",
    "try:",
    "    with urllib.request.urlopen(req, timeout=25) as r: r.read()",
    "except Exception as exc:",
    "    print('report_event error:', exc, file=sys.stderr)",
    "PYEOF",
    "trap 'rc=$?; if [ $rc -ne 0 ]; then python3 /workspace/trial/report_event.py error \"host script exited with code $rc\" || true; fi' EXIT",
    "export DEBIAN_FRONTEND=noninteractive",
    "apt-get update -qq && apt-get install -y -qq python3 python3.12-venv zstd libdw-dev libnuma-dev git ninja-build curl > evidence/apt.log 2>&1",
    "python3 /workspace/trial/report_event.py booting 'Dependencies installed; fetching pinned Corbanu DeepInfer runner'",
    "git init -q /workspace/corbanu && git -C /workspace/corbanu remote add origin \"$CORBANU_REPO\"",
    "git -C /workspace/corbanu fetch --depth 1 origin \"$CORBANU_COMMIT\" && git -C /workspace/corbanu checkout --detach FETCH_HEAD",
    "cp -r /workspace/corbanu/ops/deepseek_replay_payload/* /workspace/trial/",
    "cp -r /workspace/corbanu/ops/governance_questions/payload-overlay/* /workspace/trial/",
    "nvidia-smi --query-gpu=name,uuid,memory.total,driver_version --format=csv > evidence/gpus.csv",
    "nvidia-smi topo -m > evidence/topology.txt",
    "python3 - <<'PYEOF'",
    "import csv, json, os, pathlib, socket",
    "rows = list(csv.DictReader(pathlib.Path('/workspace/trial/evidence/gpus.csv').read_text().splitlines()))",
    "uuids = [r.get(' uuid', r.get('uuid', '')).strip() for r in rows if r]",
    "host = {",
    "  'role': os.environ['GOV_ROLE'],",
    "  'hostname': socket.gethostname(),",
    "  'machine_id': int(os.environ.get('VAST_MACHINE_ID') or os.environ.get('GOV_MACHINE_ID') or 0),",
    "  'instance_id': int(os.environ.get('VAST_CONTAINERLABEL', '0').split('.')[-1] if os.environ.get('VAST_CONTAINERLABEL', '').split('.')[-1].isdigit() else 0),",
    "  'gpu_uuids': uuids,",
    "  'deadline': int(os.environ['GOV_DEADLINE_UNIX']),",
    "}",
    "pathlib.Path('/workspace/trial/host-identity.json').write_text(json.dumps(host, indent=2))",
    "pathlib.Path('/workspace/trial/lease.json').write_text(json.dumps({'deadline': host['deadline']}))",
    "PYEOF",
    "python3 /workspace/trial/report_event.py downloading 'Downloading DeepSeek-V4.1-Flash-1017 (1bae0e10) and DeepInfer sm100 prebuilt'",
    "python3.12 -m venv /workspace/download-venv",
    "/workspace/download-venv/bin/pip install -q huggingface_hub==0.36.2 hf_xet",
    "/workspace/download-venv/bin/python download.py model > evidence/download-model.log 2>&1 &",
    "model_pid=$!",
    "/workspace/download-venv/bin/python download.py prebuilt > evidence/download-prebuilt.log 2>&1",
    "bash /workspace/prebuilt/install.sh /workspace/di-venv /workspace > evidence/install.log 2>&1",
    "/workspace/di-venv/bin/pip install -q cryptography==41.0.7 >> evidence/install.log 2>&1",
    "zstd -dc /workspace/prebuilt/jit-cache/jit-cache-4xb200-ep4.tar.zst | tar -x -C /workspace",
    "wait \"$model_pid\"",
    "/workspace/di-venv/bin/python patch_runtime.py /workspace/DeepInfer",
    "python3 /workspace/trial/report_event.py loading 'Loading DeepSeek-V4.1-Flash-1017 across 4 B200 ranks with DEEPINFER_BATCH_INVARIANT=1'",
    "python3 - <<'PYEOF'",
    "import hashlib, json, os, pathlib, urllib.request",
    "url = f\"{os.environ['GOV_BASE_URL']}/api/hive/governance/runs/{os.environ['GOV_RUN_ID']}/packet\"",
    "req = urllib.request.Request(url, headers={'Authorization': 'Bearer ' + os.environ['GOV_HOST_TOKEN']})",
    "with urllib.request.urlopen(req, timeout=30) as r: payload = json.load(r)",
    "assert payload['packet_sha256'] == os.environ['GOV_PACKET_SHA256'], 'packet_sha256 mismatch'",
    "cmd = {'round': os.environ['GOV_RUN_ID'], 'mode': 'question', 'question': payload['question_prompt']}",
    "pathlib.Path('/workspace/trial/commands/' + os.environ['GOV_RUN_ID'] + '.json').write_text(json.dumps(cmd))",
    "PYEOF",
    "export DEEPINFER_ACCELERATOR=nvidia DEEPINFER_BATCH_INVARIANT=1 DEEPINFER_ENABLE_MTP_VARLEN=0 DEEPINFER_USE_NEXTN_DECODE=0 DEEPINFER_OVERRIDE_NUM_EXTRA_EXPERTS=0 DEEPINFER_EXPERT_REARRANGEMENT_STEP_INTERVAL=0 DEEPINFER_ENGRAM_LOCAL=1 DEEPINFER_NCCL_NVLS_ENABLE=0 DEEPINFER_YOCO_PREFILL_TRUNCATION_MODE=off DEEPINFER_LOGGING_INTERVAL_STEP=100",
    "export DG_JIT_CACHE_DIR=/workspace/jit-cache/deep_gemm TILELANG_CACHE_DIR=/workspace/jit-cache/tilelang PYTHONPATH=/workspace/DeepInfer RANK=0 WORLD_SIZE=1 PYTHONUNBUFFERED=1",
    "python3 /workspace/trial/report_event.py running 'Executing 4-rank batch-invariant inference on 4x B200'",
    "/workspace/di-venv/bin/python run_questions.py --round boot-smoke --mode canary --copies 1 > evidence/ready-engine.log 2>&1 &",
    "engine_pid=$!",
    "export ENGINE_PID=\"$engine_pid\"",
    "python3 - <<'PYEOF'",
    "import json, os, pathlib, subprocess, sys, time, urllib.request",
    "run_id = os.environ['GOV_RUN_ID']",
    "engine_pid = int(os.environ['ENGINE_PID'])",
    "qdir = pathlib.Path('/workspace/trial/evidence/questions') / run_id",
    "edir = pathlib.Path('/workspace/trial/evidence/command-errors')",
    "deadline = int(os.environ['GOV_DEADLINE_UNIX'])",
    "while time.time() < deadline:",
    "    ranks = [qdir / f'rank{i}.json' for i in range(4)]",
    "    if all(p.exists() for p in ranks):",
    "        receipts = {f'rank{i}': json.loads(ranks[i].read_text()) for i in range(4)}",
    "        host = json.loads(pathlib.Path('/workspace/trial/host-identity.json').read_text())",
    "        body = json.dumps({'role': os.environ['GOV_ROLE'], 'host': host, 'receipts': receipts}).encode()",
    "        url = f\"{os.environ['GOV_BASE_URL']}/api/hive/governance/runs/{run_id}/receipts\"",
    "        req = urllib.request.Request(url, data=body, method='POST', headers={'Authorization': 'Bearer ' + os.environ['GOV_HOST_TOKEN'], 'Content-Type': 'application/json'})",
    "        with urllib.request.urlopen(req, timeout=60) as r: print(r.read().decode())",
    "        break",
    "    errs = [edir / f'{run_id}-rank{i}.json' for i in range(4) if (edir / f'{run_id}-rank{i}.json').exists()]",
    "    if errs:",
    "        msg = json.loads(errs[0].read_text()).get('error', 'command_error')",
    "        subprocess.run(['python3', '/workspace/trial/report_event.py', 'error', f'run_questions error: {msg}'])",
    "        sys.exit(1)",
    "    if not pathlib.Path('/proc', str(engine_pid)).exists():",
    "        tail = ''",
    "        logp = pathlib.Path('/workspace/trial/evidence/ready-engine.log')",
    "        if logp.exists(): tail = logp.read_text(errors='replace')[-300:]",
    "        subprocess.run(['python3', '/workspace/trial/report_event.py', 'error', f'engine exited early: {tail}'])",
    "        sys.exit(1)",
    "    time.sleep(5)",
    "PYEOF",
    "kill \"$engine_pid\" 2>/dev/null || true",
  ].join("\n");
}

export async function launchVastHostInstance({
  runId,
  role,
  offerId,
  machineId = 0,
  callbackBaseUrl,
  hostToken,
  packetSha256,
  deadlineUnix,
  env = process.env,
  fetchImpl = fetch,
}) {
  const label = `postfiat-gov-${runId}-${role}`;
  const onstart = buildVastDeepInferOnstartScript({
    runId,
    role,
    machineId,
    callbackBaseUrl,
    hostToken,
    packetSha256,
    deadlineUnix,
  });
  const created = await vastApi(
    "PUT",
    `asks/${encodeURIComponent(String(offerId))}/`,
    {
      client_id: "me",
      image: DEEPINFER_GOVERNANCE_PROFILE.image_digest,
      disk: DEEPINFER_GOVERNANCE_PROFILE.disk_gb,
      label,
      runtype: "ssh_direct",
      cancel_unavail: true,
      onstart,
      env: {},
    },
    { env, fetchImpl }
  );
  return {
    label,
    instance_id: Number(created?.new_contract || 0) || null,
    raw: created,
  };
}

export async function listOwnedVastInstances(labels = [], { env = process.env, fetchImpl = fetch } = {}) {
  const wanted = new Set(labels.filter(Boolean));
  const res = await vastApi("GET", "instances/", null, { env, fetchImpl });
  const rows = Array.isArray(res?.instances) ? res.instances : [];
  return rows
    .filter((row) => row && wanted.has(String(row.label || "")))
    .map((row) => ({
      id: Number(row.id),
      machine_id: Number(row.machine_id || 0),
      label: String(row.label || ""),
      actual_status: String(row.actual_status || ""),
      intended_status: String(row.intended_status || ""),
      dph_total: Number(row.dph_total || 0),
      gpu_name: String(row.gpu_name || ""),
      num_gpus: Number(row.num_gpus || 0),
    }));
}

export async function destroyVastInstance(instanceId, { env = process.env, fetchImpl = fetch } = {}) {
  return vastApi("DELETE", `instances/${encodeURIComponent(String(instanceId))}/`, null, { env, fetchImpl });
}

// Implements the exact cross-host 8-rank byte-identity rules from check_archive.py.
export function verifyDualHostRankReceipts(
  receiptsByKey = {},
  {
    expectedModelRevision = DEEPINFER_GOVERNANCE_PROFILE.model_revision,
    expectedNativeProfileSha256 = "",
  } = {}
) {
  const requiredKeys = [];
  for (const role of ROLES) {
    for (let rank = 0; rank < 4; rank += 1) {
      requiredKeys.push(`${role}-rank${rank}`);
    }
  }
  const missing = requiredKeys.filter((key) => !receiptsByKey[key]);
  if (missing.length > 0) {
    return {
      complete: false,
      verified: false,
      reason: `awaiting_ranks:${missing.join(",")}`,
      present_count: requiredKeys.length - missing.length,
    };
  }

  const machineIds = new Set();
  const gpuUuids = new Set();
  const rankTokenHashes = {};
  let refInputs = null;
  let refOutputs = null;
  let refPromptHash = null;
  let refRawHash = null;
  let refContent = null;
  let refReasoning = null;

  for (const role of ROLES) {
    let roleMachineId = null;
    for (let rank = 0; rank < 4; rank += 1) {
      const key = `${role}-rank${rank}`;
      const r = receiptsByKey[key];
      const host = r?.execution?.host || {};
      if (Number(r?.execution?.rank) !== rank) {
        return { complete: true, verified: false, reason: `wrong_rank:${key}` };
      }
      const machineId = Number(host.machine_id || 0);
      if (!machineId) {
        return { complete: true, verified: false, reason: `missing_machine_id:${key}` };
      }
      if (rank === 0) {
        roleMachineId = machineId;
        machineIds.add(machineId);
      } else if (machineId !== roleMachineId) {
        return { complete: true, verified: false, reason: `physical_host_changed:${key}` };
      }
      for (const uuid of Array.isArray(host.gpu_uuids) ? host.gpu_uuids : []) {
        if (uuid) gpuUuids.add(String(uuid));
      }
      if (expectedModelRevision && String(r.model_revision || "") !== expectedModelRevision) {
        return { complete: true, verified: false, reason: `model_revision_drift:${key}` };
      }
      if (expectedNativeProfileSha256 && String(r.base_native_profile_sha256 || "") !== expectedNativeProfileSha256) {
        return { complete: true, verified: false, reason: `native_profile_drift:${key}` };
      }
      if (!Array.isArray(r.input_token_ids) || !Array.isArray(r.output_token_ids)) {
        return { complete: true, verified: false, reason: `missing_token_ids:${key}` };
      }
      const rawBytes = Buffer.from(String(r.raw_output_base64 || ""), "base64");
      const computedRawHash = sha256Hex(rawBytes);
      if (computedRawHash !== String(r.raw_sha256 || "")) {
        return { complete: true, verified: false, reason: `raw_sha256_mismatch:${key}` };
      }
      // Python json.dumps(ids) uses ", " separators (matching check_archive.py); accept both Python and compact JS JSON.
      const pythonStyleOutTokHash = sha256Hex(`[${r.output_token_ids.join(", ")}]`);
      const compactOutTokHash = sha256Hex(JSON.stringify(r.output_token_ids));
      const reportedOutTokHash = String(r.output_token_ids_sha256 || "");
      if (reportedOutTokHash !== pythonStyleOutTokHash && reportedOutTokHash !== compactOutTokHash) {
        return { complete: true, verified: false, reason: `output_token_hash_mismatch:${key}` };
      }
      rankTokenHashes[key] = reportedOutTokHash;

      if (refInputs === null) {
        refInputs = JSON.stringify(r.input_token_ids);
        refOutputs = JSON.stringify(r.output_token_ids);
        refPromptHash = String(r.rendered_prompt_sha256 || "");
        refRawHash = computedRawHash;
        refContent = String(r.content || "");
        refReasoning = String(r.reasoning || "");
      } else {
        if (JSON.stringify(r.input_token_ids) !== refInputs) {
          return { complete: true, verified: false, reason: `input_token_mismatch:${key}`, rank_output_token_hashes: rankTokenHashes };
        }
        if (JSON.stringify(r.output_token_ids) !== refOutputs) {
          return { complete: true, verified: false, reason: `output_token_mismatch:${key}`, rank_output_token_hashes: rankTokenHashes };
        }
        if (String(r.rendered_prompt_sha256 || "") !== refPromptHash) {
          return { complete: true, verified: false, reason: `prompt_hash_mismatch:${key}`, rank_output_token_hashes: rankTokenHashes };
        }
        if (computedRawHash !== refRawHash) {
          return { complete: true, verified: false, reason: `raw_output_mismatch:${key}`, rank_output_token_hashes: rankTokenHashes };
        }
      }
    }
  }

  if (machineIds.size !== 2) {
    return {
      complete: true,
      verified: false,
      reason: `host_overlap:distinct_machines=${machineIds.size}`,
      rank_output_token_hashes: rankTokenHashes,
    };
  }
  if (gpuUuids.size !== 8) {
    return {
      complete: true,
      verified: false,
      reason: `gpu_overlap:distinct_gpus=${gpuUuids.size}`,
      rank_output_token_hashes: rankTokenHashes,
    };
  }

  return {
    complete: true,
    verified: true,
    reason: "all_8_ranks_identical_across_2_distinct_hosts",
    distinct_machine_ids: [...machineIds],
    distinct_gpu_count: gpuUuids.size,
    rank_output_token_hashes: rankTokenHashes,
    output_token_ids_sha256: Object.values(rankTokenHashes)[0],
    rendered_prompt_sha256: refPromptHash,
    raw_output_sha256: refRawHash,
    reasoning_sha256: refReasoning ? sha256Hex(refReasoning) : "",
    answer_text: refContent,
    output_tokens: JSON.parse(refOutputs).length,
  };
}

export function publicGovernanceRun(row) {
  if (!row) return null;
  const hostsRaw = row.hosts_json && typeof row.hosts_json === "object" ? row.hosts_json : {};
  const publicHosts = {};
  let rentedCount = 0;
  let activeInstanceCount = 0;
  for (const role of ROLES) {
    const h = hostsRaw[role] || {};
    if (h.leased || h.instance_id) rentedCount += 1;
    if (h.active) activeInstanceCount += 1;
    publicHosts[role] = {
      machine_id: h.machine_id || null,
      gpu_name: h.gpu_name || "B200",
      num_gpus: h.num_gpus || 4,
      stage: h.stage || "pending",
      leased: Boolean(h.leased || h.instance_id),
      active: Boolean(h.active),
      released: Boolean(h.released),
      effective_dph_usd: h.effective_dph_usd || null,
      ranks_received: Number(h.ranks_received || 0),
    };
  }
  return {
    run_id: row.run_id,
    session_id: row.session_id || null,
    channel_id: row.channel_id || "",
    title: row.title || "",
    question_text: row.question_text || "",
    state: row.state,
    outcome: row.outcome,
    model_id: row.model_id,
    model_revision: row.model_revision,
    prebuilt_id: row.prebuilt_id,
    prebuilt_revision: row.prebuilt_revision,
    image_digest: row.image_digest,
    native_profile_sha256: row.native_profile_sha256 || "",
    packet_sha256: row.packet_sha256 || "",
    packet_cid: row.packet_cid || "",
    snapshot_json: row.snapshot_json || {},
    snapshot_cid: row.snapshot_cid || "",
    quoted_hourly_usd: Number(row.quoted_hourly_usd || 0),
    spend_ceiling_usd: Number(row.spend_ceiling_usd || 0),
    quote_expires_at: row.quote_expires_at || null,
    deadline_at: row.deadline_at || null,
    hosts_rented: rentedCount,
    hosts_active: activeInstanceCount,
    hosts: publicHosts,
    verification: row.verification_json || {},
    answer_text: row.answer_text || "",
    reasoning_sha256: row.reasoning_sha256 || "",
    raw_output_sha256: row.raw_output_sha256 || "",
    output_token_ids_sha256: row.output_token_ids_sha256 || "",
    rendered_prompt_sha256: row.rendered_prompt_sha256 || "",
    bundle_cid: row.bundle_cid || "",
    prev_entry_sha256: row.prev_entry_sha256 || "",
    entry_sha256: row.entry_sha256 || "",
    stop_requested_at: row.stop_requested_at || null,
    stop_reason: row.stop_reason || "",
    released_at: row.released_at || null,
    billing: row.billing_json || {},
    public_reason: row.public_reason || "",
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
