// Post Fiat L1 (postfiat-testnet-1) pf.ptr v5 pointer indexer.
// Consumes account_tx pages via server/l1/read-rpc.js, decodes pf.ptr v5 (and read-only v4)
// memos via decodeAnyPointerMemo, and projects unified L1 task/context/doc history records
// with cursor pagination and idempotent upsert.
import { CHAIN_ID as DEFAULT_L1_INDEXER_CHAIN_ID } from "../../shared/l1-domain.js";
import { localRpc } from "./read-rpc.js";
import {
  CONTENT_KIND,
  POINTER_FLAG,
  POINTER_MEMO_FORMAT_V5,
  POINTER_MEMO_FORMAT_V5_HEX,
  POINTER_MEMO_TYPE,
  POINTER_MEMO_TYPE_HEX,
  decodeAnyPointerMemo,
  isL1Address,
} from "./message-protocol.js";

export { DEFAULT_L1_INDEXER_CHAIN_ID };
const DEFAULT_PAGE_LIMIT = 100;
const MAX_PAGE_LIMIT = 200;
const DEFAULT_MAX_PAGES = 20;

export const L1_POSITIVE_ACCEPTANCE_CODES = Object.freeze(new Set(["accepted", "filled", "confirmed", "ok", "tessuccess"]));
export const L1_NEGATIVE_ACCEPTANCE_CODES = Object.freeze(new Set(["rejected", "failed", "invalid", "reverted", "error"]));

const TASK_CONTENT_KINDS = new Set([
  CONTENT_KIND.TASK,
  CONTENT_KIND.TASK_UPDATE,
  CONTENT_KIND.TASK_SUBMISSION,
  CONTENT_KIND.REWARD,
]);

function cleanText(value, max = 512) {
  return String(value ?? "").trim().slice(0, max);
}

function toFiniteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toIsoTimestamp(row) {
  const raw =
    row?.timestamp_iso ??
    row?.timestamp ??
    row?.block_time_iso ??
    row?.block_time ??
    row?.close_time_iso ??
    row?.timestamp_ms ??
    row?.created_at_unix_ms ??
    null;
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  const asNum = Number(raw);
  if (Number.isFinite(asNum) && String(raw).trim() !== "") {
    const ms = asNum > 1e12 ? asNum : asNum * 1000;
    return new Date(ms).toISOString();
  }
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function classifyPointerCategory(kind) {
  const code = Number(kind || 0);
  if (code === CONTENT_KIND.CONTEXT) return "context";
  if (code === CONTENT_KIND.DOCUMENT) return "doc";
  if (code === CONTENT_KIND.REWARD) return "reward";
  if (code === CONTENT_KIND.CHAT) return "chat";
  if (TASK_CONTENT_KINDS.has(code)) return "task";
  return "other";
}

function extractTxMemos(row = {}) {
  const candidates = [
    row.memos,
    row.Memos,
    row.order?.memos,
    row.certificate?.order?.memos,
    row.tx?.memos,
    row.tx?.Memos,
    row.transaction?.memos,
    row.transaction?.Memos,
    row.unsigned?.memos,
    row.unsigned?.operation?.memos,
  ];
  for (const list of candidates) {
    if (Array.isArray(list) && list.length > 0) return list;
  }
  return [];
}

function extractTxAcceptance(row = {}, { strictFinalityReport = false } = {}) {
  if (row?.confirmed === false) return false;
  if (row?.accepted === false || row?.meta?.accepted === false || row?.receipt?.accepted === false) return false;
  const code = cleanText(row?.receipt_code || row?.meta?.code || row?.receipt?.code || row?.status || "", 64).toLowerCase();
  if (code && L1_NEGATIVE_ACCEPTANCE_CODES.has(code)) return false;
  if (strictFinalityReport) {
    if (row?.confirmed !== true) return false;
    return row?.receipt?.accepted === true;
  }
  if (row?.accepted === true || row?.meta?.accepted === true || row?.receipt?.accepted === true) {
    return true;
  }
  if (code && L1_POSITIVE_ACCEPTANCE_CODES.has(code)) return true;
  return null;
}

export function isL1TxPositivelyAccepted(row = {}, reportMeta = null) {
  if (reportMeta) {
    if (reportMeta.reportConfirmed === false || reportMeta.reportAccepted === false) return false;
    if (reportMeta.isFinalityReport && reportMeta.reportAccepted !== true) return false;
  }
  const rowAcc = extractTxAcceptance(row);
  if (rowAcc === false) return false;
  if (rowAcc === true) return true;
  return reportMeta?.reportAccepted === true;
}

export function extractL1TxReportRows(txReport) {
  if (!txReport || typeof txReport !== "object" || Array.isArray(txReport)) {
    return {
      isFinalityReport: false,
      reportConfirmed: null,
      reportAccepted: null,
      reportChainId: "",
      reportBlockHeight: null,
      reportTxId: "",
      reportReceiptCode: "",
      rows: [],
    };
  }
  const hasTransactionRowsField = Array.isArray(txReport.transaction_rows);
  const looksLikeFinalityReport =
    hasTransactionRowsField ||
    typeof txReport.confirmed === "boolean" ||
    Boolean(txReport.proof_id) ||
    Boolean(txReport.receipt && typeof txReport.receipt === "object") ||
    typeof txReport.block_log_verified === "boolean";

  const reportConfirmed = typeof txReport.confirmed === "boolean" ? txReport.confirmed : null;
  const reportAccepted = extractTxAcceptance(txReport, { strictFinalityReport: looksLikeFinalityReport });
  const reportChainId = cleanText(txReport.chain_id || txReport.chainId || "", 80);
  const rawHeight = Number(
    txReport.block?.header?.height ?? txReport.block_height ?? txReport.height ?? txReport.receipt?.block_height ?? 0
  );
  const reportBlockHeight = Number.isFinite(rawHeight) && rawHeight > 0 ? Math.trunc(rawHeight) : null;
  const reportTxId = cleanText(txReport.tx_id || txReport.txId || txReport.hash || "", 128).toLowerCase();
  const reportReceiptCode = cleanText(txReport.receipt?.code || txReport.receipt_code || "", 64);

  const decorateRow = (row) => {
    const r = row && typeof row === "object" ? row : {};
    const rawTxId = cleanText(r.tx_id || r.txId || r.hash || "", 128).toLowerCase();
    const rowHeight = Number(r.block_height ?? r.height ?? 0);
    return {
      ...r,
      _raw_tx_id: rawTxId,
      tx_id: cleanText(r.tx_id || r.txId || r.hash || reportTxId, 128),
      chain_id: cleanText(r.chain_id || r.chainId || reportChainId, 80),
      block_height: Number.isFinite(rowHeight) && rowHeight > 0 ? Math.trunc(rowHeight) : (reportBlockHeight ?? 0),
      accepted: r.accepted !== undefined ? r.accepted : (reportAccepted === null ? undefined : reportAccepted),
      receipt_code: cleanText(r.receipt_code || reportReceiptCode, 64),
    };
  };

  if (hasTransactionRowsField) {
    return {
      isFinalityReport: true,
      reportConfirmed,
      reportAccepted,
      reportChainId,
      reportBlockHeight,
      reportTxId,
      reportReceiptCode,
      rows: txReport.transaction_rows.map(decorateRow),
    };
  }

  const hasFlatDetails = Boolean(
    txReport.from ||
      txReport.sender ||
      txReport.sender_account ||
      txReport.owner_account ||
      txReport.owner ||
      txReport.source ||
      txReport.memos ||
      txReport.Memos ||
      txReport.order ||
      txReport.transaction ||
      txReport.unsigned ||
      txReport.tx
  );
  if (looksLikeFinalityReport && !hasFlatDetails) {
    return {
      isFinalityReport: true,
      reportConfirmed,
      reportAccepted,
      reportChainId,
      reportBlockHeight,
      reportTxId,
      reportReceiptCode,
      rows: [],
    };
  }

  return {
    isFinalityReport: looksLikeFinalityReport,
    reportConfirmed,
    reportAccepted,
    reportChainId,
    reportBlockHeight,
    reportTxId,
    reportReceiptCode,
    rows: [decorateRow(txReport)],
  };
}

export async function queryL1VerifiedTransaction({
  rpc,
  txHash = "",
  expectedAccount = "",
  expectedChainId = "",
  matchRowFn,
  maxAccountTxPages = 10,
} = {}) {
  const targetHash = cleanText(txHash, 128).toLowerCase();
  const cleanAccount = cleanText(expectedAccount, 128);
  const cleanChainId = cleanText(expectedChainId, 80);
  if (typeof rpc !== "function" || !targetHash || typeof matchRowFn !== "function") {
    return { ok: false, reason: "l1_tx_verification_invalid_input" };
  }

  const evaluateRows = (rows, reportMeta = null) => {
    let bestFailure = null;
    for (const row of rows) {
      const check = matchRowFn(row, reportMeta);
      if (!check?.matched) continue;
      if (check.ok) return check;
      if (!bestFailure || bestFailure.reason === "anchor_tx_memo_missing") {
        bestFailure = check;
      }
    }
    return bestFailure;
  };

  let incompleteDirectResult = null;
  let verifiedDirectHeight = null;
  let directRpcError = null;
  try {
    const direct = await rpc("tx", { tx_id: targetHash });
    if (direct && typeof direct === "object") {
      const parsed = extractL1TxReportRows(direct);
      if (parsed.reportTxId && parsed.reportTxId !== targetHash) {
        return { matched: true, ok: false, reason: "anchor_tx_hash_mismatch" };
      }
      if (parsed.isFinalityReport) {
        if (cleanChainId && (!parsed.reportChainId || parsed.reportChainId !== cleanChainId)) {
          return { matched: true, ok: false, reason: "anchor_tx_chain_id_mismatch" };
        }
        if (parsed.reportConfirmed !== true || parsed.reportAccepted !== true) {
          return { matched: true, ok: false, reason: "anchor_tx_not_confirmed_accepted" };
        }
        verifiedDirectHeight = parsed.reportBlockHeight;
      } else {
        if (cleanChainId && parsed.reportChainId && parsed.reportChainId !== cleanChainId) {
          return { matched: true, ok: false, reason: "anchor_tx_chain_id_mismatch" };
        }
        if (parsed.reportConfirmed === false || parsed.reportAccepted === false) {
          return { matched: true, ok: false, reason: "anchor_tx_not_confirmed_accepted" };
        }
      }
      if (parsed.rows.length > 0) {
        const check = evaluateRows(parsed.rows, parsed);
        if (check?.matched) {
          if (check.ok || check.reason !== "anchor_tx_memo_missing") return check;
          incompleteDirectResult = check;
        }
      } else if (parsed.isFinalityReport) {
        incompleteDirectResult = { matched: true, ok: false, reason: "anchor_tx_memo_missing" };
      }
    }
  } catch (error) {
    directRpcError = error;
  }

  if (!cleanAccount) {
    return incompleteDirectResult || {
      ok: false,
      reason: directRpcError ? "l1_rpc_unavailable" : "anchor_tx_not_found_on_l1",
      rpcError: directRpcError ? cleanText(directRpcError?.message || directRpcError, 200) : undefined,
    };
  }

  let cursor = undefined;
  let toHeight = verifiedDirectHeight || undefined;
  let fromHeight = verifiedDirectHeight || undefined;
  const seenCursors = new Set();
  const seenToHeights = new Set();
  let accountTxRpcError = null;
  let scanIncomplete = false;

  for (let pageIndex = 0; pageIndex < maxAccountTxPages; pageIndex += 1) {
    const params = { address: cleanAccount, limit: 100 };
    if (fromHeight !== undefined) params.from_height = fromHeight;
    if (toHeight !== undefined) params.to_height = toHeight;
    if (cursor !== undefined) {
      params.cursor = cursor;
      params.marker = cursor;
    }
    let page;
    try {
      page = await rpc("account_tx", params);
    } catch (error) {
      accountTxRpcError = error;
      break;
    }
    const pageChainId = cleanText(page?.chain_id || page?.chainId || "", 80);
    const isAccountTxReport = Boolean(page && typeof page === "object" && !Array.isArray(page) && ("rows" in page || "chain_id" in page));
    if (cleanChainId && (isAccountTxReport ? (pageChainId && pageChainId !== cleanChainId) : false)) {
      return { matched: true, ok: false, reason: "anchor_tx_chain_id_mismatch" };
    }
    const rows = Array.isArray(page?.rows)
      ? page.rows
      : Array.isArray(page?.transactions)
        ? page.transactions
        : Array.isArray(page?.items)
          ? page.items
          : Array.isArray(page)
            ? page
            : [];
    const decorated = rows
      .filter((r) => {
        if (!verifiedDirectHeight) return true;
        const h = Number(r?.block_height ?? r?.height ?? 0);
        return Number.isFinite(h) && Math.trunc(h) === verifiedDirectHeight;
      })
      .map((r) => (r && typeof r === "object" && pageChainId && !r.chain_id ? { ...r, chain_id: pageChainId } : r));
    const check = evaluateRows(decorated, null);
    if (check?.matched) return check;

    if (fromHeight !== undefined) {
      if (page?.truncated === true) scanIncomplete = true;
      break;
    }

    const nextCursor = page?.next_cursor ?? page?.cursor ?? page?.marker ?? null;
    if (nextCursor !== null && nextCursor !== undefined && nextCursor !== "") {
      const cursorKey = JSON.stringify(nextCursor);
      if (seenCursors.has(cursorKey)) {
        scanIncomplete = true;
        break;
      }
      seenCursors.add(cursorKey);
      cursor = nextCursor;
      if (pageIndex === maxAccountTxPages - 1) scanIncomplete = true;
      continue;
    }
    if (page?.truncated === true) {
      if (rows.length === 0) {
        scanIncomplete = true;
        break;
      }
      const heights = rows
        .map((r) => Number(r?.block_height ?? r?.height ?? 0))
        .filter((h) => Number.isFinite(h) && h > 0);
      if (heights.length === 0) {
        scanIncomplete = true;
        break;
      }
      const minHeight = Math.min(...heights);
      const maxHeight = Math.max(...heights);
      // Mixed-height truncated page: re-query at minHeight first so we never drop partial boundary-block rows!
      if (minHeight === maxHeight && rows.length >= 100) {
        scanIncomplete = true;
        break;
      }
      const nextToHeight = minHeight < maxHeight && !seenToHeights.has(Math.trunc(minHeight))
        ? Math.trunc(minHeight)
        : Math.trunc(minHeight) - 1;
      if (nextToHeight < 1 || seenToHeights.has(nextToHeight)) {
        scanIncomplete = true;
        break;
      }
      seenToHeights.add(nextToHeight);
      toHeight = nextToHeight;
      if (pageIndex === maxAccountTxPages - 1) scanIncomplete = true;
      continue;
    }
    break;
  }

  if (incompleteDirectResult) return incompleteDirectResult;
  if (accountTxRpcError) {
    return {
      ok: false,
      reason: "l1_rpc_unavailable",
      rpcError: cleanText(accountTxRpcError?.message || directRpcError?.message || "rpc_failed", 200),
    };
  }
  if (scanIncomplete) {
    return { ok: false, reason: "l1_account_tx_scan_incomplete" };
  }
  return { ok: false, reason: "anchor_tx_not_found_on_l1" };
}

export async function verifyL1PointerTxOnChain({
  rpc,
  txHash = "",
  expectedAccount = "",
  expectedChainId = "",
  expectedMemoHex = "",
  expectedCid = "",
  expectedKind = null,
  maxAccountTxPages = 10,
} = {}) {
  const targetHash = cleanText(txHash, 128).toLowerCase();
  const cleanAccount = cleanText(expectedAccount, 128);
  const cleanChainId = cleanText(expectedChainId, 80);
  const targetMemoHex = cleanText(expectedMemoHex, 600).toLowerCase();
  const targetCid = cleanText(expectedCid, 240);

  if (!targetHash || !cleanAccount || (!targetMemoHex && !targetCid)) {
    return { ok: false, reason: "l1_tx_verification_unconstrained" };
  }

  return queryL1VerifiedTransaction({
    rpc,
    txHash: targetHash,
    expectedAccount: cleanAccount,
    expectedChainId: cleanChainId,
    maxAccountTxPages,
    matchRowFn: (row, reportMeta) => {
      const candidates = [
        row?.tx_id, row?.txId, row?.order_hash, row?.orderHash, row?.hash,
        row?.tx?.hash, row?.transaction?.hash, row?.decision?.Confirmed?.order_digest,
      ].map((v) => cleanText(v, 128).toLowerCase());
      if (!candidates.includes(targetHash)) return { matched: false };
      if (!isL1TxPositivelyAccepted(row, reportMeta)) {
        return { matched: true, ok: false, reason: "anchor_tx_not_confirmed_accepted" };
      }
      const rowChain = cleanText(row?.chain_id || row?.chainId || row?.unsigned?.chain_id || reportMeta?.reportChainId || "", 80);
      if (cleanChainId && rowChain && rowChain !== cleanChainId) {
        return { matched: true, ok: false, reason: "anchor_tx_chain_id_mismatch" };
      }
      const { from, to } = extractAddressPair(row);
      const origin = from || cleanText(row?.sender || row?.sender_account || "", 128);
      if (cleanAccount && (!origin || origin !== cleanAccount)) {
        return { matched: true, ok: false, reason: "anchor_tx_sender_mismatch" };
      }
      const memos = extractTxMemos(row);
      if (memos.length === 0) return { matched: true, ok: false, reason: "anchor_tx_memo_missing" };
      for (let i = 0; i < memos.length; i += 1) {
        const m = memos[i]?.Memo || memos[i];
        const mType = cleanText(m?.memo_type || m?.MemoType || m?.memoType || "", 64).toLowerCase();
        const mFormat = cleanText(m?.memo_format || m?.MemoFormat || m?.memoFormat || "", 64).toLowerCase();
        const validType = mType === POINTER_MEMO_TYPE_HEX || mType === POINTER_MEMO_TYPE;
        const validFormat = mFormat === POINTER_MEMO_FORMAT_V5_HEX || mFormat === POINTER_MEMO_FORMAT_V5;
        if (!validType || !validFormat) continue;
        if (targetMemoHex) {
          const data = cleanText(m?.memo_data || m?.MemoData || m?.memoData || "", 600).toLowerCase();
          if (data !== targetMemoHex) continue;
        }
        let pointer = null;
        if (targetCid || expectedKind !== null) {
          try { pointer = decodeAnyPointerMemo(memos[i]); } catch { pointer = null; }
          if (!pointer || pointer.version !== "v5") continue;
          if (targetCid && pointer.cid !== targetCid) continue;
          if (expectedKind !== null && Number(pointer.kind) !== Number(expectedKind)) continue;
        }
        const rawHeight = Number(row?.block_height ?? row?.height ?? reportMeta?.reportBlockHeight ?? 0);
        return {
          matched: true,
          ok: true,
          verifiedOnChain: true,
          blockHeight: Number.isFinite(rawHeight) && rawHeight > 0 ? Math.trunc(rawHeight) : null,
          destination: to || null,
          memoIndex: i,
          pointer,
        };
      }
      return { matched: true, ok: false, reason: "anchor_tx_memo_mismatch" };
    },
  });
}

function extractTxId(row = {}) {
  return cleanText(
    row.tx_id ||
      row.txId ||
      row.order_hash ||
      row.orderHash ||
      row.hash ||
      row.tx?.hash ||
      row.transaction?.hash ||
      row.decision?.Confirmed?.order_digest ||
      "",
    128
  );
}

function extractAddressPair(row = {}) {
  const op =
    row.unsigned?.operation && typeof row.unsigned.operation === "object"
      ? { ...row.unsigned, ...row.unsigned.operation }
      : row.unsigned || row.tx || row.transaction || {};
  const from = cleanText(
    row.from ||
      row.source ||
      row.owner ||
      row.account ||
      row.certificate?.owner_account ||
      op.from ||
      op.source ||
      op.owner ||
      op.Account ||
      "",
    128
  );
  const firstOutput = Array.isArray(row.order?.outputs) ? row.order.outputs[0] : null;
  const to = cleanText(
    row.to ||
      row.recipient ||
      row.destination ||
      row.order?.to_address ||
      firstOutput?.owner_account ||
      op.to ||
      op.recipient ||
      op.Destination ||
      "",
    128
  );
  return { from, to };
}

function computeDirection(indexedAccount, from, to) {
  if (!indexedAccount) return "observed";
  if (from === indexedAccount && to === indexedAccount) return "self";
  if (from === indexedAccount) return "outbound";
  if (to === indexedAccount) return "inbound";
  return "observed";
}

export function extractPointersFromAccountTxRow(
  row,
  { account = "", chainId = DEFAULT_L1_INDEXER_CHAIN_ID, includeUnaccepted = false, onlyV5 = false } = {}
) {
  if (!row || typeof row !== "object") return [];
  const accepted = extractTxAcceptance(row);
  if (accepted === false && !includeUnaccepted) return [];

  const txId = extractTxId(row);
  if (!txId) return [];
  const memos = extractTxMemos(row);
  if (!memos.length) return [];

  const { from, to } = extractAddressPair(row);
  const blockHeight = Math.max(0, Math.trunc(toFiniteNumber(row.block_height ?? row.height ?? row.ledger_index, 0)));
  const transactionIndex = Math.max(0, Math.trunc(toFiniteNumber(row.transaction_index ?? row.tx_index, 0)));
  const transactionKind = cleanText(
    row.transaction_kind || row.kind || row.tx_role || row.unsigned?.transaction_kind || "payment_v2",
    80
  );
  const receiptCode = cleanText(row.receipt_code || row.meta?.code || row.receipt?.code || "", 64);
  const amount = row.amount ?? row.order?.amount ?? row.unsigned?.amount ?? null;
  const fee = row.fee ?? row.order?.fee ?? row.unsigned?.fee ?? null;
  const assetId = cleanText(row.asset_id || row.unit || "PFT", 80);
  const orderHash = cleanText(row.order_hash || row.orderHash || "", 128);
  const certificateDigest = cleanText(row.certificate_digest || row.certificateDigest || "", 128);
  const timestampIso = toIsoTimestamp(row);
  const direction = computeDirection(account, from, to);

  const records = [];
  for (let memoIndex = 0; memoIndex < memos.length; memoIndex += 1) {
    let pointer = null;
    try {
      pointer = decodeAnyPointerMemo(memos[memoIndex]);
    } catch {
      pointer = null;
    }
    if (!pointer) continue;
    if (onlyV5 && pointer.version !== "v5") continue;

    records.push({
      recordKey: `${chainId}:${txId}:${memoIndex}:${from}:${to}`,
      chainId,
      account: cleanText(account, 128),
      txId,
      orderHash,
      certificateDigest,
      blockHeight,
      transactionIndex,
      memoIndex,
      transactionKind,
      from,
      to,
      direction,
      amount: amount !== null && amount !== undefined ? String(amount) : null,
      fee: fee !== null && fee !== undefined ? String(fee) : null,
      assetId,
      accepted,
      receiptCode,
      timestampIso,
      pointerVersion: pointer.version,
      cid: pointer.cid || "",
      cidBinHex: pointer.cidBinHex || "",
      target: Number(pointer.target || 0),
      kind: Number(pointer.kind || 0),
      kindLabel: pointer.kindLabel || "UNSPECIFIED",
      schema: Number(pointer.schema || 0),
      schemaName: pointer.schemaName || "",
      taskId: pointer.taskId || "",
      threadId: pointer.threadId || "",
      contextId: pointer.contextId || "",
      flags: Number(pointer.flags || 0),
      visibility: pointer.visibility || "private",
      isMultipart: Boolean(Number(pointer.flags || 0) & POINTER_FLAG.MULTIPART),
      isTombstone: Boolean(Number(pointer.flags || 0) & POINTER_FLAG.TOMBSTONE),
      isEphemeral: Boolean(Number(pointer.flags || 0) & POINTER_FLAG.EPHEMERAL),
      category: classifyPointerCategory(pointer.kind),
    });
  }
  return records;
}

function mergeIdempotentRecord(existing, incoming) {
  if (!existing) return { record: incoming, status: "inserted" };
  const merged = {
    ...existing,
    ...incoming,
    accepted: incoming.accepted === false
      ? false
      : existing.accepted === true || incoming.accepted === true
        ? true
        : incoming.accepted ?? existing.accepted,
    blockHeight: Math.max(existing.blockHeight || 0, incoming.blockHeight || 0),
    timestampIso: incoming.timestampIso || existing.timestampIso || null,
    receiptCode: incoming.receiptCode || existing.receiptCode || "",
    orderHash: incoming.orderHash || existing.orderHash || "",
    certificateDigest: incoming.certificateDigest || existing.certificateDigest || "",
  };
  const changed = JSON.stringify(existing) !== JSON.stringify(merged);
  return { record: merged, status: changed ? "updated" : "unchanged" };
}

function comparePointerRecordsNewestFirst(a, b) {
  if ((b.blockHeight || 0) !== (a.blockHeight || 0)) return (b.blockHeight || 0) - (a.blockHeight || 0);
  if ((b.transactionIndex || 0) !== (a.transactionIndex || 0)) return (b.transactionIndex || 0) - (a.transactionIndex || 0);
  if ((a.memoIndex || 0) !== (b.memoIndex || 0)) return (a.memoIndex || 0) - (b.memoIndex || 0);
  return String(a.txId || "").localeCompare(String(b.txId || ""));
}

export function projectL1PointerHistory(
  records = [],
  { account = "", chainId = DEFAULT_L1_INDEXER_CHAIN_ID } = {}
) {
  const deduped = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    if (!record?.recordKey) continue;
    const prev = deduped.get(record.recordKey);
    deduped.set(record.recordKey, mergeIdempotentRecord(prev, record).record);
  }
  const pointers = [...deduped.values()].sort(comparePointerRecordsNewestFirst);

  const tasks = [];
  const tasksById = {};
  const contextRevisions = [];
  const documents = [];
  const rewards = [];
  let v5Count = 0;
  let v4Count = 0;

  for (const item of pointers) {
    if (item.pointerVersion === "v5") v5Count += 1;
    else if (item.pointerVersion === "v4") v4Count += 1;

    if (item.kind === CONTENT_KIND.CONTEXT) {
      contextRevisions.push(item);
    } else if (item.kind === CONTENT_KIND.DOCUMENT) {
      documents.push(item);
    } else if (TASK_CONTENT_KINDS.has(item.kind)) {
      tasks.push(item);
      if (item.kind === CONTENT_KIND.REWARD) rewards.push(item);
      if (item.taskId) {
        if (!tasksById[item.taskId]) {
          tasksById[item.taskId] = {
            taskId: item.taskId,
            latestCid: item.cid,
            latestKind: item.kindLabel,
            latestBlockHeight: item.blockHeight,
            events: [],
          };
        }
        tasksById[item.taskId].events.push(item);
      }
    }
  }

  return {
    chainId,
    account,
    pointers,
    tasks,
    tasksById,
    contextRevisions,
    documents,
    rewards,
    counts: {
      total: pointers.length,
      tasks: tasks.length,
      contextRevisions: contextRevisions.length,
      documents: documents.length,
      rewards: rewards.length,
      v5: v5Count,
      v4: v4Count,
    },
  };
}

export function createInMemoryPointerStore() {
  const recordsByAccount = new Map();
  const cursors = new Map();

  const bucketKey = (account, chainId) => `${chainId || DEFAULT_L1_INDEXER_CHAIN_ID}:${account}`;

  return {
    async upsert(account, chainId, records = []) {
      const key = bucketKey(account, chainId);
      let map = recordsByAccount.get(key);
      if (!map) {
        map = new Map();
        recordsByAccount.set(key, map);
      }
      let inserted = 0;
      let updated = 0;
      let unchanged = 0;
      for (const rec of records) {
        const result = mergeIdempotentRecord(map.get(rec.recordKey), rec);
        map.set(rec.recordKey, result.record);
        if (result.status === "inserted") inserted += 1;
        else if (result.status === "updated") updated += 1;
        else unchanged += 1;
      }
      return { inserted, updated, unchanged, total: map.size };
    },
    async list(account, chainId = DEFAULT_L1_INDEXER_CHAIN_ID) {
      const map = recordsByAccount.get(bucketKey(account, chainId));
      return map ? [...map.values()] : [];
    },
    async getCursor(account, chainId = DEFAULT_L1_INDEXER_CHAIN_ID) {
      return cursors.get(bucketKey(account, chainId)) ?? null;
    },
    async setCursor(account, chainId, cursor) {
      const key = bucketKey(account, chainId);
      if (cursor === null || cursor === undefined || cursor === "") cursors.delete(key);
      else cursors.set(key, cursor);
    },
  };
}

function normalizeAccountTxPage(result) {
  if (Array.isArray(result)) {
    return { rows: result, nextCursor: null, truncated: false, hasMore: false };
  }
  const rows = Array.isArray(result?.rows)
    ? result.rows
    : Array.isArray(result?.transactions)
      ? result.transactions
      : Array.isArray(result?.items)
        ? result.items
        : [];
  const nextCursor =
    result?.next_cursor ??
    result?.nextCursor ??
    result?.next_marker ??
    result?.marker ??
    result?.cursor ??
    null;
  const truncated = result?.truncated === true;
  const hasMore = Boolean(nextCursor) || truncated || result?.has_more === true || result?.hasMore === true;
  return { rows, nextCursor: nextCursor === "" ? null : nextCursor, truncated, hasMore };
}

function serializeCursor(cursor) {
  if (cursor === null || cursor === undefined) return "";
  return typeof cursor === "string" ? cursor : JSON.stringify(cursor);
}

export function createL1PointerIndexer({
  env = process.env,
  rpc = null,
  chainId = DEFAULT_L1_INDEXER_CHAIN_ID,
  store = createInMemoryPointerStore(),
  pageLimit = DEFAULT_PAGE_LIMIT,
  maxPages = DEFAULT_MAX_PAGES,
} = {}) {
  const resolveRpc = () => {
    if (typeof rpc === "function") return rpc;
    return localRpc(env);
  };

  async function indexAccount({
    address = "",
    cursor = undefined,
    limit = pageLimit,
    maxPages: maxPageOverride = maxPages,
    includeUnaccepted = false,
    onlyV5 = false,
  } = {}) {
    const cleanAddress = cleanText(address, 128);
    if (!isL1Address(cleanAddress)) {
      throw new Error("l1_indexer_invalid_address");
    }
    const callRpc = resolveRpc();
    const boundedLimit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.trunc(toFiniteNumber(limit, DEFAULT_PAGE_LIMIT))));
    const boundedPages = Math.max(1, Math.min(200, Math.trunc(toFiniteNumber(maxPageOverride, DEFAULT_MAX_PAGES))));

    const savedCursor = cursor === undefined ? await store.getCursor(cleanAddress, chainId) : cursor;
    let activeCursor = savedCursor && typeof savedCursor === "object" && "to_height" in savedCursor ? null : savedCursor;
    let activeToHeight = savedCursor && typeof savedCursor === "object" && Number.isInteger(savedCursor.to_height)
      ? savedCursor.to_height
      : undefined;
    let pagesFetched = 0;
    let transactionsScanned = 0;
    let pointersExtracted = 0;
    let hasMore = false;
    let incomplete = false;
    const totals = { inserted: 0, updated: 0, unchanged: 0, total: 0 };
    const seenCursors = new Set();
    const seenToHeights = new Set(activeToHeight !== undefined ? [activeToHeight] : []);

    while (pagesFetched < boundedPages) {
      const params = {
        address: cleanAddress,
        limit: boundedLimit,
        ...(activeToHeight !== undefined ? { to_height: activeToHeight } : {}),
        ...(activeCursor !== null && activeCursor !== undefined && activeCursor !== ""
          ? { cursor: activeCursor, marker: activeCursor }
          : {}),
      };
      const rawPage = await callRpc("account_tx", params);
      const { rows, nextCursor, truncated, hasMore: pageHasMore } = normalizeAccountTxPage(rawPage);
      pagesFetched += 1;
      transactionsScanned += rows.length;

      const batchRecords = [];
      for (const row of rows) {
        const extracted = extractPointersFromAccountTxRow(row, {
          account: cleanAddress,
          chainId,
          includeUnaccepted,
          onlyV5,
        });
        batchRecords.push(...extracted);
      }
      pointersExtracted += batchRecords.length;

      const upsertRes = await store.upsert(cleanAddress, chainId, batchRecords);
      totals.inserted += upsertRes.inserted || 0;
      totals.updated += upsertRes.updated || 0;
      totals.unchanged += upsertRes.unchanged || 0;
      totals.total = upsertRes.total || totals.total;

      const nextKey = serializeCursor(nextCursor);
      const activeKey = serializeCursor(activeCursor);
      if (nextKey) {
        if (nextKey === activeKey || seenCursors.has(nextKey) || rows.length === 0) {
          hasMore = false;
          break;
        }
        seenCursors.add(activeKey);
        activeCursor = nextCursor;
        await store.setCursor(cleanAddress, chainId, activeCursor);
        hasMore = pageHasMore || Boolean(nextCursor);
        continue;
      }
      if (truncated) {
        if (rows.length === 0) {
          hasMore = true;
          incomplete = true;
          break;
        }
        const heights = rows
          .map((r) => Number(r?.block_height ?? r?.height ?? 0))
          .filter((h) => Number.isFinite(h) && h > 0);
        const minHeight = heights.length ? Math.min(...heights) : 0;
        const maxHeight = heights.length ? Math.max(...heights) : 0;
        if (!minHeight || (minHeight === maxHeight && rows.length >= boundedLimit)) {
          hasMore = true;
          incomplete = true;
          break;
        }
        const nextToHeight = minHeight < maxHeight && !seenToHeights.has(Math.trunc(minHeight))
          ? Math.trunc(minHeight)
          : Math.trunc(minHeight) - 1;
        if (nextToHeight >= 1 && !seenToHeights.has(nextToHeight)) {
          seenToHeights.add(nextToHeight);
          activeToHeight = nextToHeight;
          await store.setCursor(cleanAddress, chainId, { to_height: activeToHeight });
          hasMore = true;
          continue;
        }
        hasMore = true;
        incomplete = true;
        break;
      }
      if (activeToHeight !== undefined) {
        await store.setCursor(cleanAddress, chainId, null);
        activeToHeight = undefined;
      }
      hasMore = false;
      break;
    }

    const allStored = await store.list(cleanAddress, chainId);
    const projection = projectL1PointerHistory(allStored, { account: cleanAddress, chainId });

    return {
      ok: true,
      chainId,
      address: cleanAddress,
      pagesFetched,
      transactionsScanned,
      pointersExtracted,
      upsertSummary: totals,
      cursor: activeCursor ?? (activeToHeight !== undefined ? { to_height: activeToHeight } : null),
      hasMore,
      incomplete,
      projection,
    };
  }

  return {
    chainId,
    store,
    indexAccount,
    async getProjection(address) {
      const cleanAddress = cleanText(address, 128);
      if (!isL1Address(cleanAddress)) throw new Error("l1_indexer_invalid_address");
      const allStored = await store.list(cleanAddress, chainId);
      return projectL1PointerHistory(allStored, { account: cleanAddress, chainId });
    },
  };
}
