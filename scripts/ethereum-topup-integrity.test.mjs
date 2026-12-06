import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { HDNodeWallet } from "ethers";

const directory = mkdtempSync(join(tmpdir(), "ethereum-topup-integrity-"));
process.env.TASKNODE_STORE_PATH = join(directory, "runtime.json");
process.env.TASKNODE_DATABASE_DISABLED = "true";
process.env.ETH_DEPOSIT_XPUB = HDNodeWallet.fromPhrase(
  "test test test test test test test test test test test junk",
  undefined, "m/44'/60'/0'/0",
).neuter().extendedKey;
process.env.ETH_DEPOSIT_START_INDEX = "1";
delete process.env.ETH_DEPOSIT_ETH_USD_PRICE;
delete process.env.ETH_USD_PRICE;

const billing = await import("../server/repositories/chat-billing.js");
let failCredit = "";
let nullCredit = "";
let beforeCredit = null;
mock.module("../server/repositories/chat-billing.js", { namedExports: {
  ...billing,
  appendUsageCredit: async (options) => {
    if (beforeCredit) await beforeCredit(options);
    if (options.metadata.asset === failCredit) throw new Error("staged_billing_write_failure");
    if (options.metadata.asset === nullCredit) return null;
    return billing.appendUsageCredit(options);
  },
} });
const deposits = await import("../server/ethereum-deposits.js");
const repository = await import("../server/repositories/ethereum-deposit-accounts.js");
const runtime = await import("../server/runtime-store.js");
const balances = new Map();
let failPrice = false;
let failRpc = false;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  if (String(url).startsWith("https://api.coingecko.com/")) {
    return new Response(JSON.stringify({ ethereum: { usd: failPrice ? 0 : 2000 } }), { status: failPrice ? 503 : 200 });
  }
  const body = JSON.parse(options.body || "{}");
  assert.ok(["eth_getBalance", "eth_call"].includes(body.method), "unexpected network request blocked");
  const native = body.method === "eth_getBalance";
  const address = native ? body.params[0] : `0x${body.params[0].data.slice(-40)}`;
  const symbol = native ? "ETH" : body.params[0].to.toLowerCase() === "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" ? "USDC" : "USDT";
  if (failRpc) throw new Error("staged_rpc_failure");
  const raw = balances.get(`${address.toLowerCase()}:${symbol}`) || 0n;
  return new Response(JSON.stringify({ result: `0x${raw.toString(16)}` }), { status: 200 });
};
after(() => {
  globalThis.fetch = originalFetch;
  mock.restoreAll();
  rmSync(directory, { recursive: true, force: true });
});
function setBalance(account, symbol, raw) { balances.set(`${account.address.toLowerCase()}:${symbol}`, raw); }
async function clean(accountId) {
  const result = await deposits.getOrCreateVerifiedEthereumTopUpAccount({ accountId });
  assert.equal(result.ok, true);
  return result.depositAccount;
}
const credited = (account, symbol) => BigInt(account.creditedBalances[symbol]?.raw || "0");

test("overlapping 100 then 150 USDC syncs credit a total of 150, not 250", async () => {
  const account = await clean("integrity-concurrent");
  setBalance(account, "USDC", 100_000_000n);
  let entered;
  let release;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  let first = true;
  beforeCredit = async (entry) => {
    if (entry.metadata.asset === "USDC" && first) { first = false; entered(); await gate; }
  };
  try {
    const a = deposits.syncEthereumTopUpAccount({ accountId: account.accountId });
    await waiting;
    setBalance(account, "USDC", 150_000_000n);
    const b = deposits.syncEthereumTopUpAccount({ accountId: account.accountId });
    await tick();
    release();
    assert.ok((await Promise.all([a, b])).every((result) => result.ok));
    const usage = await billing.usageSummary({ accountId: account.accountId });
    assert.equal(usage.currentCreditUsd, 150);
    assert.equal(credited(await repository.getEthereumDepositAccount({ accountId: account.accountId }), "USDC"), 150_000_000n);
    const replay = await deposits.syncEthereumTopUpAccount({ accountId: account.accountId });
    assert.equal(replay.creditedEntries.length, 0);
  } finally { release(); beforeCredit = null; }
});

test("failed first ETH price lookup keeps the assigned address and retries the full deposit", async () => {
  const account = await clean("integrity-eth-price");
  setBalance(account, "ETH", 500_000_000_000_000_000n);
  failPrice = true;
  try {
    const failed = await deposits.syncEthereumTopUpAccount({ accountId: account.accountId });
    assert.match(failed.syncErrors.join(" "), /eth_usd_price_unavailable/);
    assert.equal(credited(failed.depositAccount, "ETH"), 0n);
    const restarted = await deposits.getOrCreateVerifiedEthereumTopUpAccount({ accountId: account.accountId });
    assert.equal(restarted.depositAccount.id, account.id);
  } finally { failPrice = false; }
  const retry = await deposits.syncEthereumTopUpAccount({ accountId: account.accountId });
  assert.equal(retry.usage.currentCreditUsd, 1000);
  assert.equal(credited(retry.depositAccount, "ETH"), 500_000_000_000_000_000n);
});

for (const symbol of ["ETH", "USDC", "USDT"]) {
  test(`${symbol} failed billing write leaves the watermark retryable`, async () => {
    const account = await clean(`integrity-write-${symbol}`);
    const raw = symbol === "ETH" ? 5_000_000_000_000_000n : 10_000_000n;
    setBalance(account, symbol, raw);
    failCredit = symbol;
    try {
      const failed = await deposits.syncEthereumTopUpAccount({ accountId: account.accountId });
      assert.match(failed.syncErrors.join(" "), /staged_billing_write_failure/);
      assert.equal(credited(failed.depositAccount, symbol), 0n);
      assert.equal(failed.usage.currentCreditUsd, 0);
    } finally { failCredit = ""; }
    const retry = await deposits.syncEthereumTopUpAccount({ accountId: account.accountId });
    assert.equal(retry.depositAccount.id, account.id);
    assert.equal(retry.usage.currentCreditUsd, 10);
    assert.equal(credited(retry.depositAccount, symbol), raw);
    assert.equal((await deposits.syncEthereumTopUpAccount({ accountId: account.accountId })).creditedEntries.length, 0);
  });
}

test("missing credit entry does not advance a stablecoin watermark", async () => {
  const account = await clean("integrity-null-credit");
  setBalance(account, "USDC", 1_000_000n);
  nullCredit = "USDC";
  try { assert.equal(credited((await deposits.syncEthereumTopUpAccount({ accountId: account.accountId })).depositAccount, "USDC"), 0n); }
  finally { nullCredit = ""; }
  assert.equal((await deposits.syncEthereumTopUpAccount({ accountId: account.accountId })).usage.currentCreditUsd, 1);
});

test("new prefunded and historical baseline-only addresses still retire", async () => {
  for (const historical of [false, true]) {
    const accountId = `integrity-prefunded-${historical}`;
    const { depositAccount: account } = await deposits.getOrCreateEthereumTopUpAccount({ accountId });
    setBalance(account, "USDC", 5_000_000n);
    if (historical) await repository.updateEthereumDepositSync({ accountId,
      observedBalances: { USDC: { raw: "5000000", amount: "5" } },
      creditedBalances: { USDC: { raw: "5000000", amount: "5" } },
    });
    const result = await deposits.getOrCreateVerifiedEthereumTopUpAccount({ accountId });
    assert.equal(result.ok, true);
    assert.notEqual(result.depositAccount.id, account.id);
    assert.equal((await billing.usageSummary({ accountId })).currentCreditUsd, 0);
  }
});

test("spending deposited credit does not retire the deposit address", async () => {
  const account = await clean("integrity-spent");
  setBalance(account, "USDC", 10_000_000n);
  await deposits.syncEthereumTopUpAccount({ accountId: account.accountId });
  runtime.appendChatTurn({ accountId: account.accountId, conversationId: "integrity-spent-chat", mode: "Frontier Instant",
    provider: "offline", model: "fixture", responseId: "integrity-spent", userMessage: "fixture", assistantMessage: "fixture",
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 10 } });
  assert.equal((await billing.usageSummary({ accountId: account.accountId })).availableCreditUsd, 0);
  assert.equal((await deposits.getOrCreateVerifiedEthereumTopUpAccount({ accountId: account.accountId })).depositAccount.id, account.id);
});

test("failed clean-address probe fails closed and the account can retry", async () => {
  failRpc = true;
  try { assert.equal((await deposits.getOrCreateVerifiedEthereumTopUpAccount({ accountId: "integrity-rpc" })).status, 503); }
  finally { failRpc = false; }
  assert.equal((await deposits.getOrCreateVerifiedEthereumTopUpAccount({ accountId: "integrity-rpc" })).ok, true);
});
