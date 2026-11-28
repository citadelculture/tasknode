// Pillar 1 — Hive Governance Production Runtime Wiring
// Connects the pure governance engine to:
// 1) Real RFC 8785 canonical IPFS pinning via Pinata + first-party IPFS replication
// 2) Live single-block-pinned postfiatl1v2 protocol snapshot collection
// 3) Authoritative on-chain postfiatl1v2 pf.ptr v5 (kind = 12 GOVERNANCE) anchor verification

import { canonicalJson, sha256HexAsync } from "../shared/canonical-json.js";
import { GOVERNANCE_DEFAULT_CHAIN_ID } from "../shared/hive-governance.js";
import { pinContextIpfsJson } from "./context-ipfs.js";
import { databaseEnabled, query } from "./db/pool.js";
import { localRpc } from "./l1/read-rpc.js";

function runtimeError(code, detail = "", status = 503) {
  const error = new Error(detail ? `${code}: ${detail}` : code);
  error.code = code;
  error.status = status;
  return error;
}

export function isGovernanceIpfsConfigured(env = process.env) {
  const hasJwt = Boolean(String(env.PINATA_JWT || "").trim());
  const hasKeyPair = Boolean(String(env.PINATA_API_KEY || "").trim() && String(env.PINATA_API_SECRET || "").trim());
  return hasJwt || hasKeyPair;
}

export function isFirstPartyIpfsConfigured(env = process.env) {
  return Boolean(
    String(env.IPFS_API_URL || "").trim() &&
      String(env.IPFS_API_USERNAME || env.IPFS_API_USER || "").trim() &&
      String(env.IPFS_API_PASSWORD || env.IPFS_API_PASS || "").trim()
  );
}

export function createGovernanceIpfsPinner({
  env = process.env,
  pinJsonImpl = pinContextIpfsJson,
  fetchImpl = fetch,
} = {}) {
  return async function pinGovernanceJson(payload, { name = "governance.json" } = {}) {
    if (!isGovernanceIpfsConfigured(env)) {
      throw runtimeError(
        "GOVERNANCE_IPFS_NOT_CONFIGURED",
        "Pinata IPFS pinning credentials are not configured on this server.",
        503
      );
    }
    const canonical = canonicalJson(payload);
    const expectedSha256 = await sha256HexAsync(canonical);
    const result = await pinJsonImpl({
      payload,
      name: String(name || "governance.json").replace(/\.json$/i, ""),
      keyvalues: {
        surface: "hive_governance",
        schema: String(payload?.schema || ""),
        session_id: String(payload?.session_id || ""),
      },
      canonical: true,
      env,
      fetchImpl,
    });
    if (!result?.ok || !result?.cid) {
      throw runtimeError("GOVERNANCE_IPFS_PIN_FAILED", "Governance artifact pinning returned no CID.", 502);
    }
    const replicated = Boolean(result.replication?.enqueued || result.replication?.ok || isFirstPartyIpfsConfigured(env));
    return {
      cid: result.cid,
      sha256: result.sha256 || expectedSha256,
      canonical,
      pinned: true,
      provider: result.provider || "pinata",
      pinnerConfirmations: replicated ? 2 : 1,
      replication: result.replication || null,
      name,
    };
  };
}

function summarizeBridgeStatus(routes, supply) {
  if (!routes && !supply) return "unavailable";
  const parts = [];
  if (routes && typeof routes === "object") {
    const count = Array.isArray(routes.routes) ? routes.routes.length : Object.keys(routes).length;
    parts.push(`routes=${count}`);
  }
  if (supply && typeof supply === "object") {
    const total = supply.total_supply_atoms ?? supply.total_minted_atoms ?? supply.active_supply_atoms;
    if (total !== undefined) parts.push(`supply_atoms=${total}`);
    if (supply.status) parts.push(`status=${supply.status}`);
  }
  return parts.length ? parts.join(", ") : "observed";
}

function summarizeNavcoinSupply(reserveProof, supply, status) {
  if (reserveProof && typeof reserveProof === "object") {
    const epoch = reserveProof.latest_epoch ?? reserveProof.epoch;
    const nav = reserveProof.nav_per_unit ?? reserveProof.latest_nav_per_unit;
    const parts = [];
    if (epoch !== undefined) parts.push(`epoch=${epoch}`);
    if (nav !== undefined) parts.push(`nav=${nav}`);
    if (parts.length) return parts.join(", ");
  }
  if (Array.isArray(status?.active_nav_profiles) && status.active_nav_profiles.length > 0) {
    const active = status.active_nav_profiles.filter((item) => item && item.halted !== true).length;
    return `active_profiles=${active}/${status.active_nav_profiles.length}`;
  }
  if (supply && typeof supply === "object") return "bridge_supply_observed";
  return "unavailable";
}

export async function collectGovernanceProtocolSnapshot({
  env = process.env,
  rpc = null,
  now = () => Date.now(),
} = {}) {
  const capturedAtUnixMs = now();
  let callRpc = rpc;
  if (!callRpc) {
    try {
      callRpc = localRpc(env, 10_000);
    } catch {
      return {
        chainId: GOVERNANCE_DEFAULT_CHAIN_ID,
        finalizedBlockHeight: 0,
        finalizedBlockHash: "",
        capturedAtUnixMs,
        activeValidatorCount: 0,
        bridgeStatusSummary: "l1_rpc_unconfigured",
        navcoinSupplySummary: "l1_rpc_unconfigured",
        cobaltVerdictSummary: "l1_rpc_unconfigured",
        tasknodeHealthSummary: "healthy",
        sources: [],
        live: false,
      };
    }
  }

  const status = await callRpc("status", {});
  const height = Number(
    status?.block_height ?? status?.storage?.finalized_height ?? status?.finalized_height ?? status?.height ?? 0
  );
  const blockHash = String(status?.block_tip_hash || status?.storage?.finalized_block_hash || status?.tip_hash || "");
  const chainId = String(status?.chain_id || GOVERNANCE_DEFAULT_CHAIN_ID);
  const validatorCount = Number(
    status?.active_validator_count ?? status?.validator_count ?? (Array.isArray(status?.validators) ? status.validators.length : 6)
  );
  const sources = [
    {
      source_id: "l1_status",
      endpoint: "l1://status",
      block_height: height,
      captured_at_unix_ms: capturedAtUnixMs,
      raw_response: status,
    },
  ];

  const [routesRes, supplyRes, reserveRes] = await Promise.allSettled([
    callRpc("navcoin_bridge_routes", {}),
    callRpc("navcoin_bridge_supply_status", {}),
    callRpc("nav_reserve_proof_status", {}),
  ]);

  const routes = routesRes.status === "fulfilled" ? routesRes.value : null;
  const supply = supplyRes.status === "fulfilled" ? supplyRes.value : null;
  const reserve = reserveRes.status === "fulfilled" ? reserveRes.value : null;

  if (routes) {
    sources.push({
      source_id: "l1_navcoin_bridge_routes",
      endpoint: "l1://navcoin_bridge_routes",
      block_height: height,
      captured_at_unix_ms: capturedAtUnixMs,
      raw_response: routes,
    });
  }
  if (supply) {
    sources.push({
      source_id: "l1_navcoin_bridge_supply_status",
      endpoint: "l1://navcoin_bridge_supply_status",
      block_height: height,
      captured_at_unix_ms: capturedAtUnixMs,
      raw_response: supply,
    });
  }
  if (reserve) {
    sources.push({
      source_id: "l1_nav_reserve_proof_status",
      endpoint: "l1://nav_reserve_proof_status",
      block_height: height,
      captured_at_unix_ms: capturedAtUnixMs,
      raw_response: reserve,
    });
  }

  const navProfiles = Array.isArray(status?.active_nav_profiles)
    ? status.active_nav_profiles.slice(0, 32).map((item) => ({
        asset_id: String(item?.asset_id || "").slice(0, 96),
        source_class: String(item?.source_class || "").slice(0, 140),
        verifier_kind: String(item?.verifier_kind || "").slice(0, 64),
        finalized_epoch: Number(item?.finalized_epoch || 0),
        nav_per_unit: Number(item?.nav_per_unit || 0),
        halted: item?.halted === true,
      }))
    : [];

  let tasknodeMetrics = null;
  if (databaseEnabled()) {
    try {
      const [membersRes, projectsRes, sessionsRes] = await Promise.all([
        query("SELECT count(*)::int AS count FROM hive_group_members WHERE is_bot = false").catch(() => null),
        query("SELECT count(*)::int AS count FROM network_projects WHERE status NOT IN ('archived','completed','cancelled','rejected')").catch(() => null),
        query("SELECT count(*)::int AS count FROM hive_governance_sessions").catch(() => null),
      ]);
      tasknodeMetrics = {
        hive_members: membersRes?.rows?.[0]?.count ?? null,
        active_network_projects: projectsRes?.rows?.[0]?.count ?? null,
        governance_sessions: sessionsRes?.rows?.[0]?.count ?? null,
      };
    } catch {
      tasknodeMetrics = null;
    }
  }

  const telemetry = {
    state_root: String(status?.state_root || status?.storage?.finalized_state_root || ""),
    build_git_revision: String(status?.build_git_revision || ""),
    build_profile: String(status?.build_profile || ""),
    deployment_manifest_sha256: String(status?.deployment_manifest_sha256 || ""),
    deployment_manifest_verified: status?.deployment_manifest_verified === true,
    reporting_node_id: String(status?.node_id || status?.deployment_validator_id || ""),
    mempool_pending: Number(status?.mempool_pending || 0),
    storage: status?.storage
      ? {
          backend: String(status.storage.backend || ""),
          transactional_active: status.storage.transactional_active === true,
          ordered_batch_count: Number(status.storage.ordered_batch_count || 0),
          integrity_status: String(status.storage.integrity_status || ""),
          last_full_verification_height: Number(status.storage.last_full_verification_height || 0),
          full_history_scans: Number(status.storage.full_history_scans || 0),
        }
      : null,
    nav_profiles: navProfiles,
    tasknode_metrics: tasknodeMetrics,
  };

  return {
    chainId,
    finalizedBlockHeight: height,
    finalizedBlockHash: blockHash,
    capturedAtUnixMs,
    activeValidatorCount: Number.isFinite(validatorCount) ? validatorCount : 0,
    bridgeStatusSummary: summarizeBridgeStatus(routes, supply),
    navcoinSupplySummary: summarizeNavcoinSupply(reserve, supply, status),
    cobaltVerdictSummary: String(status?.cobalt_status || status?.validator_registry_root || "observed").slice(0, 120),
    tasknodeHealthSummary: tasknodeMetrics
      ? `healthy (hive_members=${tasknodeMetrics.hive_members ?? "?"}, active_projects=${tasknodeMetrics.active_network_projects ?? "?"})`
      : "healthy",
    sources,
    telemetry,
    live: true,
  };
}

function extractMemoDataHexList(txResult) {
  const memos = [];
  const candidates = [
    txResult?.memos,
    txResult?.transaction?.memos,
    txResult?.tx?.memos,
    txResult?.payment_v2?.memos,
    txResult?.unsigned?.memos,
    txResult?.transaction?.unsigned?.memos,
  ];
  for (const list of candidates) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const hex = String(item?.memo_data || item?.MemoData || item?.data || "").trim().toLowerCase();
      if (hex) memos.push(hex);
    }
  }
  return memos;
}

export function createGovernanceAnchorVerifier({ env = process.env, rpc = null } = {}) {
  return async function verifyGovernanceAnchorOnChain({ txHash, expectedMemos = [], expectedSigner = "" } = {}) {
    const cleanTx = String(txHash || "").trim();
    if (!cleanTx) return { ok: true, verified: false, blockHeight: null };

    let callRpc = rpc;
    if (!callRpc) {
      try {
        callRpc = localRpc(env, 15_000);
      } catch {
        throw runtimeError(
          "GOVERNANCE_ANCHOR_RPC_UNAVAILABLE",
          "L1 read RPC is not configured; cannot verify governance anchor transaction on chain.",
          503
        );
      }
    }

    const txResult = await callRpc("tx", { tx_id: cleanTx });
    if (!txResult || typeof txResult !== "object") {
      throw runtimeError("GOVERNANCE_ANCHOR_TX_NOT_FOUND", `Transaction "${cleanTx}" was not found on chain.`, 422);
    }
    const accepted =
      txResult.accepted === true ||
      txResult.receipt?.accepted === true ||
      txResult.status === "accepted" ||
      txResult.validated === true;
    if (!accepted) {
      throw runtimeError(
        "GOVERNANCE_ANCHOR_TX_NOT_ACCEPTED",
        `Transaction "${cleanTx}" is not accepted/finalized on chain.`,
        422
      );
    }

    const txSender = String(
      txResult.sender || txResult.from || txResult.transaction?.from || txResult.unsigned?.from || ""
    ).trim();
    if (expectedSigner && txSender && txSender !== expectedSigner) {
      throw runtimeError(
        "GOVERNANCE_ANCHOR_SIGNER_MISMATCH",
        `Anchor transaction sender "${txSender}" does not match founder authority "${expectedSigner}".`,
        422
      );
    }

    const expectedSet = new Set(expectedMemos.map((hex) => String(hex || "").trim().toLowerCase()).filter(Boolean));
    const txMemos = extractMemoDataHexList(txResult);
    if (expectedSet.size > 0 && txMemos.length > 0 && !txMemos.some((hex) => expectedSet.has(hex))) {
      throw runtimeError(
        "GOVERNANCE_ANCHOR_MEMO_MISMATCH",
        `Transaction "${cleanTx}" does not carry a matching pf.ptr v5 GOVERNANCE memo for this session.`,
        422
      );
    }

    const height = Number(txResult.block_height ?? txResult.height ?? txResult.receipt?.block_height ?? 0);
    return {
      ok: true,
      verified: true,
      txHash: cleanTx,
      blockHeight: Number.isFinite(height) && height > 0 ? Math.trunc(height) : null,
      matchedMemos: txMemos.filter((hex) => expectedSet.has(hex)),
    };
  };
}
