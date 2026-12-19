// Operator read of the FastPay payout orders that are stored but not settled, so the cancel tool
// (scripts/l1-fastpay-cancel-order.mjs) can run where the chain's filing encoder is, without a database connection.
//
// It answers with the owner-signed order as the validators were given it, the payout it belongs to and the account it
// pays: what the chain publishes for a payment once it is in a block. The encrypted reward envelope, its keys and
// every other column stay in the database. An order leaves the server only once the chain's height shows it can no
// longer be voted on or anchored: past the close of its recovery window. One still inside its window is a payment
// anyone holding it could have the validators make. Without the chain's height nothing is given. A payout written
// in the last ten minutes is left out as well: its worker may still be at it. The route changes nothing.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { databaseEnabled } from "../db/pool.js";
import { createFastPayL1RpcClient } from "./fastpay-rpc-client.js";
import { PostgresFastPayPayoutStore } from "./fastpay-payout-postgres.js";
import { safeText } from "./fastpay-order.js";
import { wireSignedOrder } from "./fastpay-stuck-orders.js";

export const FASTPAY_STUCK_ORDERS_PATH = "/api/operator/fastpay/stuck-orders";
const TOKEN_DOMAIN = "postfiat.tasknode.fastpay-stuck-orders.v1";
const MIN_SECRET_LENGTH = 32;

// The bearer the route takes: TASKNODE_FASTPAY_OPERATOR_TOKEN when it is set; otherwise a value derived, one way, from
// the relay token the server and the relay machine already share. The relay token itself is never sent to this route.
export function fastPayOperatorToken(env = process.env) {
  const own = String(env?.TASKNODE_FASTPAY_OPERATOR_TOKEN || "").trim();
  if (own) return own.length >= MIN_SECRET_LENGTH ? own : "";
  const relay = String(env?.L1_RELAY_TOKEN || "").trim();
  if (relay.length < MIN_SECRET_LENGTH) return "";
  return createHmac("sha256", relay).update(TOKEN_DOMAIN).digest("hex");
}

function bearerToken(header = "") {
  const text = safeText(header, 2000);
  return text.toLowerCase().startsWith("bearer ") ? text.slice("bearer ".length).trim() : "";
}

function sameText(left, right) {
  const digest = (value) => createHash("sha256").update(String(value)).digest();
  return timingSafeEqual(digest(left), digest(right));
}

// Null unless the order is past the close of its recovery window at `height`.
export function stuckOrderEntry(payout = {}, height = 0) {
  const signedOrder = payout.signedOrder;
  if (!signedOrder?.order || !signedOrder.owner_pubkey_hex || !signedOrder.owner_signature_hex) return null;
  const closesAt = Number(signedOrder.order.recovery?.recovery_closes_at_height);
  if (!Number.isSafeInteger(closesAt) || closesAt < 1 || !Number.isSafeInteger(height) || height < closesAt) return null;
  return {
    payout_id: payout.payoutId,
    status: payout.status,
    updated_at: payout.updatedAt,
    order_hash: payout.orderHash,
    recipient_account: safeText(payout.recipientAccount, 120),
    signed_order: wireSignedOrder(signedOrder),
  };
}

export async function handleFastPayStuckOrdersRoute({ json, req, res, url, env = process.env, store = null, rpc = null } = {}) {
  if (url.pathname !== FASTPAY_STUCK_ORDERS_PATH || req.method !== "GET") return false;
  // A server with no operator secret answers as it does to a wrong bearer.
  const expected = fastPayOperatorToken(env);
  const actual = bearerToken(req.headers?.authorization || "");
  if (!expected || !actual || !sameText(actual, expected)) {
    json(res, 401, { ok: false, error: "fastpay_operator_unauthorized" });
    return true;
  }
  const source = store || (databaseEnabled() ? new PostgresFastPayPayoutStore() : null);
  if (!source) {
    json(res, 503, { ok: false, error: "database_not_configured" });
    return true;
  }
  const chain = rpc || createFastPayL1RpcClient(env);
  let height = 0;
  try {
    const status = chain ? await chain("status", {}) : null;
    height = Number(status?.block_height ?? status?.height);
  } catch {
    height = 0;
  } finally {
    if (!rpc) chain?.close?.();
  }
  if (!Number.isSafeInteger(height) || height < 1) {
    json(res, 503, { ok: false, error: "fastpay_chain_height_unavailable" });
    return true;
  }
  const payouts = await source.listUnsettledOrders();
  const orders = payouts.map((payout) => stuckOrderEntry(payout, height)).filter(Boolean);
  json(res, 200, { ok: true, height, orders, withheld: payouts.length - orders.length });
  return true;
}
