import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { HDNodeWallet } from "ethers";

if (!process.env.DATABASE_URL || !new URL(process.env.DATABASE_URL).pathname.endsWith("_test")) {
  throw new Error("disposable_test_database_required");
}
const directory = mkdtempSync(join(tmpdir(), "ethereum-topup-postgres-"));
process.env.TASKNODE_STORE_PATH = join(directory, "runtime.json");
process.env.TASKNODE_DATABASE_ENABLED = "true";
process.env.TASKNODE_POSTGRES_STRICT = "true";
process.env.TASKNODE_DATABASE_DISABLED = "false";
process.env.TASKNODE_POSTGRES_DISABLED = "false";
process.env.ETH_DEPOSIT_XPUB = HDNodeWallet.fromPhrase(
  "test test test test test test test test test test test junk",
  undefined, "m/44'/60'/0'/0",
).neuter().extendedKey;
process.env.ETH_DEPOSIT_ETH_USD_PRICE = "2000";
const { query, getPool, closePool } = await import("../server/db/pool.js");
const { withEthereumDepositLock } = await import("../server/ethereum-deposit-lock.js");
const deposits = await import("../server/ethereum-deposits.js");
const { getEthereumDepositAccount } = await import("../server/repositories/ethereum-deposit-accounts.js");
const { usageSummary } = await import("../server/repositories/chat-billing.js");
const prefix = `eth509_${Date.now()}_`;
const balances = new Map();
let pauseBalance = null;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const payload = JSON.parse(options.body || "{}");
  assert.ok(["eth_getBalance", "eth_call"].includes(payload.method), "unexpected network request blocked");
  const native = payload.method === "eth_getBalance";
  const address = native ? payload.params[0] : `0x${payload.params[0].data.slice(-40)}`;
  const symbol = native ? "ETH" : payload.params[0].to.toLowerCase() === "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" ? "USDC" : "USDT";
  const raw = balances.get(`${address.toLowerCase()}:${symbol}`) || 0n;
  if (pauseBalance) await pauseBalance(symbol);
  return new Response(JSON.stringify({ result: `0x${raw.toString(16)}` }), { status: 200 });
};
await query("CREATE TABLE ethereum_topup_test_failures (account_id text PRIMARY KEY, asset text)");
await query(`CREATE FUNCTION ethereum_topup_test_reject_credit() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF EXISTS (SELECT 1 FROM ethereum_topup_test_failures WHERE account_id = NEW.account_id AND asset = NEW.metadata_json->>'asset')
    THEN RAISE EXCEPTION 'staged_real_billing_insert_failure'; END IF;
    RETURN NEW;
  END $$`);
await query("CREATE TRIGGER ethereum_topup_test_credit_failure BEFORE INSERT ON billing_ledger_entries FOR EACH ROW EXECUTE FUNCTION ethereum_topup_test_reject_credit()");
after(async () => {
  globalThis.fetch = originalFetch;
  await query("DROP TRIGGER ethereum_topup_test_credit_failure ON billing_ledger_entries");
  await query("DROP FUNCTION ethereum_topup_test_reject_credit()");
  await query("DROP TABLE ethereum_topup_test_failures");
  await query("DELETE FROM ethereum_deposit_accounts WHERE account_id LIKE $1", [`${prefix}%`]);
  await query("DELETE FROM billing_ledger_entries WHERE account_id LIKE $1", [`${prefix}%`]);
  await closePool();
  rmSync(directory, { recursive: true, force: true });
});
function setBalance(account, symbol, value) { balances.set(`${account.address.toLowerCase()}:${symbol}`, value); }
async function clean(suffix) {
  const accountId = `${prefix}${suffix}`;
  const result = await deposits.getOrCreateVerifiedEthereumTopUpAccount({ accountId });
  assert.equal(result.ok, true);
  return result.depositAccount;
}

test("Postgres overlapping balance snapshots credit exactly 150 USDC", async () => {
  const account = await clean("concurrent");
  setBalance(account, "USDC", 100_000_000n);
  let entered;
  let release;
  let first = true;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  pauseBalance = async (symbol) => {
    if (symbol === "USDC" && first) { first = false; entered(); await gate; }
  };
  try {
    const a = deposits.syncEthereumTopUpAccount({ accountId: account.accountId });
    await waiting;
    setBalance(account, "USDC", 150_000_000n);
    const b = deposits.syncEthereumTopUpAccount({ accountId: account.accountId });
    await Promise.race([b, delay(150)]);
    release();
    assert.ok((await Promise.all([a, b])).every((result) => result.ok));
    assert.equal((await usageSummary({ accountId: account.accountId })).currentCreditUsd, 150);
    assert.equal((await getEthereumDepositAccount({ accountId: account.accountId })).creditedBalances.USDC.raw, "150000000");
  } finally { release(); pauseBalance = null; }
});

for (const asset of ["ETH", "USDC", "USDT"]) {
  test(`Postgres actual ${asset} insert failure rolls back and a retry credits exactly once`, async () => {
    const account = await clean(asset);
    setBalance(account, asset, asset === "ETH" ? 5_000_000_000_000_000n : 10_000_000n);
    await query("INSERT INTO ethereum_topup_test_failures VALUES ($1, $2)", [account.accountId, asset]);
    try {
      await deposits.syncEthereumTopUpAccount({ accountId: account.accountId }).catch((error) => {
        assert.match(error.message, /aborted|staged_real_billing_insert_failure/);
      });
      const saved = await getEthereumDepositAccount({ accountId: account.accountId });
      assert.equal(BigInt(saved.creditedBalances[asset]?.raw || "0"), 0n);
      assert.equal((await usageSummary({ accountId: account.accountId })).currentCreditUsd, 0);
    } finally { await query("DELETE FROM ethereum_topup_test_failures WHERE account_id = $1", [account.accountId]); }
    const retry = await deposits.syncEthereumTopUpAccount({ accountId: account.accountId });
    assert.equal(retry.depositAccount.id, account.id);
    assert.equal(retry.usage.currentCreditUsd, 10);
    assert.equal((await deposits.syncEthereumTopUpAccount({ accountId: account.accountId })).creditedEntries.length, 0);
  });
}

test("Postgres lock is visible to a separate connection, releases, and nested writes roll back", async () => {
  const accountId = `${prefix}lock`;
  const client = await getPool().connect();
  try {
    await assert.rejects(withEthereumDepositLock(accountId, async () => {
      const lock = await client.query("SELECT pg_try_advisory_lock(hashtext($1)) AS acquired", [`ethereum-deposit:${accountId}`]);
      assert.equal(lock.rows[0].acquired, false);
      await query("INSERT INTO ethereum_topup_test_failures VALUES ($1, 'rollback')", [accountId]);
      throw new Error("rollback-control");
    }), /rollback-control/);
    assert.equal((await query("SELECT * FROM ethereum_topup_test_failures WHERE account_id = $1", [accountId])).rowCount, 0);
    assert.equal((await client.query("SELECT pg_try_advisory_lock(hashtext($1)) AS acquired", [`ethereum-deposit:${accountId}`])).rows[0].acquired, true);
    await client.query("SELECT pg_advisory_unlock(hashtext($1))", [`ethereum-deposit:${accountId}`]);
  } finally { client.release(); }
});
