import { databaseEnabled, query } from "./db/pool.js";
import { findBlockingAccountDeletionFaucetAudit } from "./account-deletion-audit.js";

const BLOCKING_STATUSES = ["processing", "completed", "unknown"];

function publicGrantFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    accountId: row.account_id,
    walletAddress: row.wallet_address,
    amountPft: Number(row.amount_pft || 0),
    amountDrops: row.amount_drops || "",
    source: row.source || "wallet_create",
    txHash: row.tx_hash || null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    error: row.error_message || null,
  };
}

export async function loadDurableWalletInitiationContext({ accountId = "" } = {}) {
  if (!databaseEnabled()) return { enabled: false, account: null, linkedWallet: null };
  const normalizedAccountId = String(accountId || "").trim();
  if (!normalizedAccountId) return { enabled: true, account: null, linkedWallet: null };

  const [accountResult, walletResult] = await Promise.all([
    query(
      `SELECT account_json, status
         FROM app_accounts
        WHERE account_id = $1
        LIMIT 1`,
      [normalizedAccountId]
    ),
    query(
      `SELECT account_id, wallet_address, status, proof_purpose, wallet_created_in_account, proof_json
         FROM account_linked_wallets
        WHERE account_id = $1 AND status = 'linked'
        LIMIT 1`,
      [normalizedAccountId]
    ),
  ]);

  const accountRow = accountResult.rows[0] || null;
  const account = accountRow && accountRow.status !== "merged" && accountRow.account_json && typeof accountRow.account_json === "object"
    ? accountRow.account_json
    : null;
  const walletRow = walletResult.rows[0] || null;
  const proof = walletRow?.proof_json && typeof walletRow.proof_json === "object" ? walletRow.proof_json : {};
  const linkedWallet = walletRow
    ? {
        accountId: walletRow.account_id,
        address: walletRow.wallet_address,
        status: walletRow.status || "linked",
        proofPurpose: walletRow.proof_purpose || proof.purpose || null,
        walletCreatedInAccount: walletRow.wallet_created_in_account === true,
        proof,
      }
    : null;

  return { enabled: true, account, linkedWallet };
}

export async function findBlockingWalletInitiationGrant({ accountId = "", walletAddress = "" } = {}) {
  if (!databaseEnabled()) return null;

  const filters = [];
  const params = [BLOCKING_STATUSES];
  if (accountId) {
    params.push(accountId);
    filters.push(`account_id = $${params.length}`);
  }
  if (walletAddress) {
    params.push(walletAddress);
    filters.push(`wallet_address = $${params.length}`);
  }
  if (filters.length === 0) return null;

  const result = await query(
    `SELECT *
       FROM wallet_initiation_grants
      WHERE status = ANY($1::text[])
        AND (${filters.join(" OR ")})
      ORDER BY updated_at DESC
      LIMIT 1`,
    params
  );
  return publicGrantFromRow(result.rows[0]);
}

export async function mergeWalletInitiationGrantStatus(status, { accountId = "", walletAddress = "" } = {}) {
  if (!status || !databaseEnabled() || status.eligible === false) return status;

  const providerIdentityHashes = Array.isArray(status.identities)
    ? status.identities.map((identity) => identity?.providerUserIdHash).filter(Boolean)
    : [];
  const deletionAudit = await findBlockingAccountDeletionFaucetAudit({
    accountId,
    walletAddress,
    providerIdentityHashes,
    emailHash: status.emailHash || "",
  });
  if (deletionAudit) {
    return {
      ...status,
      eligible: false,
      reason: "deleted_account_faucet_guard",
      message: "This sign-in identity previously deleted a Task Node account and is not eligible for another wallet initiation gift.",
      deletionAudit,
    };
  }

  const blocking = await findBlockingWalletInitiationGrant({ accountId, walletAddress });
  if (!blocking) return status;

  const message = blocking.status === "completed"
    ? "This account already received its wallet initiation gift."
    : "This account already has a wallet initiation gift in progress.";
  return {
    ...status,
    eligible: false,
    reason: blocking.accountId === accountId ? "account_registered" : "wallet_registered",
    message,
    grant: blocking,
  };
}

export async function reserveWalletInitiationGrantRecord(grant) {
  if (!databaseEnabled()) return { ok: true, skipped: true };

  try {
    await query(
      `INSERT INTO wallet_initiation_grants (
         id, account_id, wallet_address, source, amount_pft, amount_drops, status, trigger_json, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, 'processing', $7::jsonb, $8::timestamptz, $9::timestamptz)`,
      [
        grant.id,
        grant.accountId,
        grant.walletAddress,
        grant.source || "wallet_create",
        grant.amountPft,
        grant.amountDrops,
        grant.trigger ? JSON.stringify(grant.trigger) : null,
        grant.createdAt,
        grant.updatedAt,
      ]
    );
    return { ok: true };
  } catch (error) {
    if (error?.code !== "23505") throw error;
    const blocking = await findBlockingWalletInitiationGrant({
      accountId: grant.accountId,
      walletAddress: grant.walletAddress,
    });
    return {
      ok: false,
      error: blocking?.accountId === grant.accountId ? "account_registered" : "wallet_registered",
      grant: blocking,
    };
  }
}

export async function updateWalletInitiationGrantRecord({
  grantId = "",
  status = "",
  txHash = "",
  faucetAddress = "",
  error = "",
} = {}) {
  if (!databaseEnabled() || !grantId) return { ok: true, skipped: true, grant: null };

  const result = await query(
    `UPDATE wallet_initiation_grants
        SET status = $2,
            tx_hash = COALESCE(NULLIF($3, ''), tx_hash),
            faucet_address = COALESCE(NULLIF($4, ''), faucet_address),
            error_message = COALESCE(NULLIF($5, ''), error_message),
            updated_at = now()
      WHERE id = $1
      RETURNING *`,
    [grantId, status, txHash || "", faucetAddress || "", error || ""]
  );
  const grant = publicGrantFromRow(result.rows[0]);
  return { ok: Boolean(grant), grant };
}
