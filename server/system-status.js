import { databaseEnabled, databaseStatus, poolMetrics } from "./db/pool.js";
import {
  intEnv,
  iso,
  summarizeCategories,
  tableMap,
  workerHeartbeatStatus,
} from "./system-status-base.js";
import { chatPricingStatus } from "./model-pricing-status.js";
import {
  WORKER_HEARTBEAT_GROUPS,
  inferWorkerGroup,
  readWorkerGroupHeartbeats,
  workerHeartbeatScope as workerHeartbeatScopeMetadata,
} from "./background-worker-liveness.js";
import {
  DEFAULT_BOARD_MANAGER_COST_DAYS,
  DEFAULT_NETWORK_TASK_SPEND_DAYS,
  agentActivityUnavailable,
  boardManagerDailyCostUnavailable,
  readAgentActivity,
  readBoardManagerDailyCost,
  readNetworkTaskSpendByDay,
  networkTaskSpendUnavailable,
  safeStatusRead,
} from "./system-status-readers.js";
import {
  boardManagerSecretaryPacketItem,
  contextRewriteItem,
  hiveBoardSecretaryMemoItem,
  hiveQueueItem,
  networkAllocationHealthItem,
  networkTaskGenerationItem,
  taskGenerationItem,
  taskReviewItem,
} from "./system-status-task-workers.js";
import {
  pftlReducerItem,
  pftlRetentionItem,
  pftlSyncItems,
  pftlWatcherItem,
  rpcItems,
} from "./system-status-pftl.js";
import {
  dailyAirdropItem,
  dailyProfileNftItem,
  jobsPgvectorCorpusItem,
  memoryQueueItem,
} from "./system-status-aux-workers.js";

export { evaluateDailyProfileNftWorkerState } from "./system-status-profile-nft.js";
export {
  boardManagerCostWindowDays,
  networkTaskSpendWindowDays,
  readAgentActivity,
  readBoardManagerDailyCost,
  readNetworkTaskSpendByDay,
} from "./system-status-readers.js";
export {
  DAILY_AIRDROP_DEBT_SUMMARY_SQL,
  dailyAirdropDebtStaleThresholds,
} from "./system-status-aux-workers.js";

async function categoryItems(tables, nowMs) {
  const hiveItems = await Promise.all([
    networkAllocationHealthItem(tables, nowMs),
    hiveBoardSecretaryMemoItem(tables, nowMs),
    boardManagerSecretaryPacketItem(tables, nowMs),
    hiveQueueItem({
      tables,
      id: "hive_secretary",
      title: "Hive Secretary Worker",
      description: "Builds the network context report from validated Hive inputs.",
      owner: "worker process",
      jobTable: "hive_secretary_jobs",
      resultTable: "hive_secretary_reports",
      resultTimeColumn: "completed_at",
      enabled: process.env.TASKNODE_HIVE_SECRETARY_ENABLED !== "false",
      trigger: "validated Hive Context input",
      cadence: `${intEnv(process.env.TASKNODE_HIVE_SECRETARY_INTERVAL_MS, 15000, { min: 1000 })}ms`,
      nowMs,
    }),
  ]);

  const taskItems = await Promise.all([
    contextRewriteItem(tables),
    networkTaskGenerationItem(tables, nowMs),
    taskGenerationItem(tables, nowMs),
    taskReviewItem(tables, nowMs),
  ]);

  const syncItems = await pftlSyncItems(tables, nowMs);
  const pftlItems = [
    ...syncItems,
    await pftlWatcherItem(tables, nowMs),
    await pftlReducerItem(tables, nowMs),
    await pftlRetentionItem(tables, nowMs),
    ...rpcItems(syncItems),
  ];

  const memoryItems = await Promise.all([
    jobsPgvectorCorpusItem(tables),
    memoryQueueItem({
      tables,
      id: "chat_turn_memory",
      title: "Turn Memory Worker",
      description: "Summarizes individual user/assistant chat turns.",
      jobTable: "chat_memory_jobs",
      entryKind: "turn_memory",
      enabled: process.env.TASKNODE_MEMORY_ENABLED !== "false",
      trigger: "assistant chat message",
      cadence: `${intEnv(process.env.TASKNODE_MEMORY_INTERVAL_MS, 15000, { min: 5000 })}ms`,
      nowMs,
    }),
    memoryQueueItem({
      tables,
      id: "rewarded_task_memory",
      title: "Rewarded Task Memory Worker",
      description: "Persists each positive rewarded task as durable user memory using DeepSeek Flash.",
      jobTable: "task_reward_memory_jobs",
      entryKind: "rewarded_task_memory",
      enabled: process.env.TASKNODE_MEMORY_ENABLED !== "false",
      trigger: "canonical positive task reward",
      cadence: `${intEnv(process.env.TASKNODE_MEMORY_INTERVAL_MS, 15000, { min: 5000 })}ms`,
      nowMs,
    }),
    memoryQueueItem({
      tables,
      id: "deep_memory",
      title: "Deep Memory Worker",
      description: "Compresses batches of turn memory into account-level memory.",
      jobTable: "chat_deep_memory_jobs",
      entryKind: "deep_memory",
      enabled: process.env.TASKNODE_MEMORY_ENABLED !== "false",
      trigger: "turn memory block threshold",
      cadence: `${intEnv(process.env.TASKNODE_MEMORY_INTERVAL_MS, 15000, { min: 5000 })}ms`,
      nowMs,
    }),
    memoryQueueItem({
      tables,
      id: "network_task_profile",
      title: "Network Task Profile Worker",
      description: "Builds compact routing profiles for future Network Tasks.",
      jobTable: "network_task_profile_jobs",
      resultTable: "network_task_profiles",
      enabled: process.env.TASKNODE_MEMORY_ENABLED !== "false",
      trigger: "profile refresh request or prompt version change",
      cadence: `${intEnv(process.env.TASKNODE_MEMORY_INTERVAL_MS, 15000, { min: 5000 })}ms`,
      nowMs,
    }),
    dailyAirdropItem(tables, nowMs),
    dailyProfileNftItem(tables, nowMs),
  ]);

  return [
    {
      id: "hive",
      title: "Hive And Board Agents",
      summary: "Board Manager, Secretary, project planning, and board compression jobs.",
      items: hiveItems,
    },
    {
      id: "task_engine",
      title: "Task Systems",
      summary: "Network Task generation, task offer generation, and verification/reward review.",
      items: taskItems,
    },
    {
      id: "pftl",
      title: "PFTL And RPCs",
      summary: "Current and archive RPC paths, websocket watcher, wallet sync, reducer, and retention.",
      items: pftlItems,
    },
    {
      id: "memory",
      title: "Memory, Retrieval, Profiles, And Airdrops",
      summary: "Jobs pgvector retrieval, chat memory, routing profiles, and daily airdrop scoring/issuance.",
      items: memoryItems,
    },
  ];
}

export async function readSystemStatus({
  networkSpendDays = DEFAULT_NETWORK_TASK_SPEND_DAYS,
  boardManagerCostDays = DEFAULT_BOARD_MANAGER_COST_DAYS,
  workerHeartbeatGroup = null,
  aggregateOnly = false,
} = {}) {
  const generatedAt = new Date();
  const nowMs = generatedAt.getTime();
  if (aggregateOnly) {
    const categories = await categoryItems(await tableMap(), nowMs);
    const { enabled, durable } = databaseStatus();
    return {
      ok: true,
      generatedAt: generatedAt.toISOString(),
      database: { enabled, durable },
      summary: summarizeCategories(categories),
    };
  }
  const selfGroup = workerHeartbeatGroup || inferWorkerGroup();
  const workerHeartbeatScope = workerHeartbeatScopeMetadata({ selfGroup });
  const workerHeartbeats = workerHeartbeatStatus(
    readWorkerGroupHeartbeats({
      now: nowMs,
      groups: WORKER_HEARTBEAT_GROUPS,
      selfGroup,
    }),
    WORKER_HEARTBEAT_GROUPS,
    { selfGroup }
  );
  const database = databaseStatus();
  const databasePool = poolMetrics();
  if (!databaseEnabled()) {
    const [categories, chatPricing, networkTaskSpendByDay, boardManagerDailyCost, agentActivity] = await Promise.all([
      categoryItems(new Map(), nowMs),
      chatPricingStatus(),
      readNetworkTaskSpendByDay({ tables: new Map(), days: networkSpendDays }),
      readBoardManagerDailyCost({ tables: new Map(), days: boardManagerCostDays }),
      readAgentActivity({ tables: new Map(), databaseReady: false }),
    ]);
    return {
      ok: true,
      generatedAt: generatedAt.toISOString(),
      database,
      databasePool,
      workerHeartbeats,
      workerHeartbeatScope,
      summary: summarizeCategories(categories),
      chatPricing,
      networkTaskSpendByDay,
      boardManagerDailyCost,
      agentActivity,
      categories,
    };
  }
  const tables = await tableMap();
  const [categories, chatPricing, networkTaskSpendByDay, boardManagerDailyCost, agentActivity] = await Promise.all([
    safeStatusRead(categoryItems(tables, nowMs), []),
    safeStatusRead(chatPricingStatus(), { ok: false, modes: [], live: { enabled: false, status: "unknown" } }),
    safeStatusRead(
      readNetworkTaskSpendByDay({ tables, days: networkSpendDays }),
      () => networkTaskSpendUnavailable({ days: networkSpendDays })
    ),
    safeStatusRead(
      readBoardManagerDailyCost({ tables, days: boardManagerCostDays }),
      () => boardManagerDailyCostUnavailable({ days: boardManagerCostDays })
    ),
    safeStatusRead(
      readAgentActivity({ tables }),
      () => agentActivityUnavailable({ reason: "query_failed" })
    ),
  ]);
  return {
    ok: true,
    generatedAt: generatedAt.toISOString(),
    database,
    databasePool,
    workerHeartbeats,
    workerHeartbeatScope,
    summary: summarizeCategories(categories),
    chatPricing,
    networkTaskSpendByDay,
    boardManagerDailyCost,
    agentActivity,
    categories,
  };
}

const statusSnapshots = new Map();
async function systemStatusSnapshot(options) {
  const key = JSON.stringify(options);
  const cached = statusSnapshots.get(key);
  if (cached && Date.now() - cached.startedAt < 15_000) return cached.promise;
  const entry = { startedAt: Date.now(), promise: null };
  entry.promise = readSystemStatus(options).catch((error) => { statusSnapshots.delete(key); throw error; });
  statusSnapshots.set(key, entry);
  if (statusSnapshots.size > 8) statusSnapshots.delete(statusSnapshots.keys().next().value);
  return entry.promise;
}

async function isStatusOperator(req, env, getSessionImpl) {
  if (!req?.headers?.cookie) return false;
  const accounts = [env.TASKNODE_OPERATOR_ACCOUNT_IDS, env.TASKNODE_ADMIN_ACCOUNT_IDS]
    .join(",").split(/[,\s]+/).filter(Boolean);
  if (!accounts.length) return false;
  // The router passes ServerResponse without its session. Use the same cookie
  // parser and verified session lookup as the HTTP boundary.
  const { cookieValue } = await import("./server-http-boundary.js");
  const { sessionCookieName } = await import("./runtime-store.js");
  const id = cookieValue(req, sessionCookieName);
  if (!id) return false;
  const getSession = getSessionImpl ?? (await import("./repositories/auth-sessions.js")).getSession;
  const session = await getSession(id);
  const signedIn = session?.authenticated === true || (session?.authenticated === undefined && session?.status === "signed_in");
  return signedIn && accounts.includes(session.accountId);
}

function publicHealth(status) {
  const summary = {};
  for (const key of ["ok", "warning", "critical", "unknown", "disabled", "total"]) {
    const count = status.summary?.[key];
    summary[key] = Number.isSafeInteger(count) && count >= 0 ? count : 0;
  }
  return {
    ok: status.ok === true,
    generatedAt: iso(status.generatedAt),
    database: { enabled: status.database?.enabled === true, durable: status.database?.durable === true },
    summary,
  };
}

export async function handleSystemStatusRoute({
  json, res, url, env = process.env, getSessionImpl, snapshot = systemStatusSnapshot,
} = {}) {
  if (url.pathname !== "/api/system/status") return false;
  let body;
  try {
    const operator = await isStatusOperator(res?.req, env, getSessionImpl);
    const status = await snapshot(operator ? {
      networkSpendDays: url.searchParams.get("networkSpendDays") || DEFAULT_NETWORK_TASK_SPEND_DAYS,
      boardManagerCostDays: url.searchParams.get("boardManagerCostDays") || DEFAULT_BOARD_MANAGER_COST_DAYS,
    } : { aggregateOnly: true });
    body = operator ? status : publicHealth(status);
  } catch {
    json(res, 503, { ok: false });
    return true;
  }
  json(res, 200, body);
  return true;
}
