import { CHAIN_ID as DEFAULT_OPTION_D_CHAIN_ID } from "../../shared/l1-domain.js";
import { createHash } from "node:crypto";
import { databaseEnabled, query, transaction } from "../db/pool.js";
import {
  ML_DSA_87_PUBLIC_KEY_BYTES,
  XWING_PUBKEY_BYTES,
  computeRecipientKeyId,
  isLowerHexString,
  isOptionDAddress,
} from "../l1/message-protocol.js";
import {
  delinkWalletFromAccount as delinkRuntimeWallet,
  getLinkedWallet as getRuntimeWallet,
  legacyAccountWalletSnapshotForMigration,
  linkWalletToAccount as linkRuntimeWallet,
} from "../runtime-store.js";

const unlinkedWallet = Object.freeze({
  status: "not_linked",
  address: null,
  publicKey: null,
  tasknodeEncryptionPubkey: "",
  custody: "local_seed_required",
});

function signatureHash(signature = "") {
  return `sig_${createHash("sha256").update(String(signature || "")).digest("hex").slice(0, 24)}`;
}

function walletFromRow(row = null) {
  if (!row) return { ...unlinkedWallet };
  const proof = row.proof_json && typeof row.proof_json === "object" ? row.proof_json : {};
  return {
    accountId: row.account_id,
    status: row.status || "linked",
    address: row.wallet_address,
    publicKey: row.public_key || "",
    tasknodeEncryptionPubkey: row.encryption_public_key || "",
    custody: row.custody || "local_seed_required",
    proofPurpose: row.proof_purpose || proof.purpose || null,
    walletCreatedInAccount: row.wallet_created_in_account === true,
    proof,
    linkedAt: row.linked_at ? new Date(row.linked_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

const selectColumns = `account_id, wallet_address, status, public_key, encryption_public_key,
  custody, proof_purpose, wallet_created_in_account, proof_json, linked_at, updated_at`;

export async function getLinkedWallet({ accountId = "" } = {}) {
  if (!databaseEnabled()) return getRuntimeWallet({ accountId });
  if (!accountId) return { ...unlinkedWallet };
  const result = await query(
    `SELECT ${selectColumns} FROM account_linked_wallets
      WHERE account_id = $1 AND status = 'linked' LIMIT 1`,
    [String(accountId)]
  );
  return walletFromRow(result.rows[0]);
}

export async function findLinkedWalletOwner({ address = "" } = {}) {
  if (!databaseEnabled()) return null;
  const result = await query(
    `SELECT ${selectColumns} FROM account_linked_wallets
      WHERE wallet_address = $1 AND status = 'linked'
      ORDER BY updated_at DESC LIMIT 1`,
    [String(address || "").trim()]
  );
  const wallet = walletFromRow(result.rows[0]);
  return wallet.address ? { accountId: wallet.accountId, wallet } : null;
}

export async function linkWalletToAccount(options = {}) {
  if (!databaseEnabled()) return linkRuntimeWallet(options);
  const accountId = String(options.accountId || "").trim();
  const address = String(options.address || "").trim();
  if (!accountId) return { ok: false, status: 401, error: "wallet_login_required" };
  if (!address) return { ok: false, status: 400, error: "wallet_address_required" };
  const result = await transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`wallet:${address}`]);
    // Shares the account row with the duplicate-account merge, so a wallet can never land on an
    // account that is being retired, and a retired account can never take one.
    const holder = await client.query("SELECT status FROM app_accounts WHERE account_id = $1 FOR SHARE", [accountId]);
    if (holder.rows[0]?.status === "merged") return { retired: true };
    const owner = await client.query(
      `SELECT ${selectColumns} FROM account_linked_wallets
        WHERE wallet_address = $1 AND account_id <> $2 AND status = 'linked'
        LIMIT 1 FOR UPDATE`,
      [address, accountId]
    );
    if (owner.rows[0]) {
      return {
        conflict: true,
        ownerAccountId: owner.rows[0].account_id,
      };
    }
    const prior = await client.query(
      `SELECT ${selectColumns} FROM account_linked_wallets WHERE account_id = $1 FOR UPDATE`,
      [accountId]
    );
    const previous = walletFromRow(prior.rows[0]);
    const linkedAt = previous.address ? previous.linkedAt : new Date().toISOString();
    const proofPurpose = String(options.proofPurpose || "wallet_link");
    const proof = { challengeId: String(options.challengeId || ""), purpose: proofPurpose, signatureHash: signatureHash(options.signature) };
    const saved = await client.query(
      `INSERT INTO account_linked_wallets (
         account_id, wallet_address, status, public_key, encryption_public_key,
         custody, proof_purpose, wallet_created_in_account, proof_json, linked_at, updated_at
       ) VALUES ($1, $2, 'linked', $3, $4, 'local_seed_required', $5, $6, $7::jsonb, $8, now())
       ON CONFLICT (account_id) DO UPDATE SET
         wallet_address = EXCLUDED.wallet_address, status = 'linked', public_key = EXCLUDED.public_key,
         encryption_public_key = EXCLUDED.encryption_public_key, custody = EXCLUDED.custody,
         proof_purpose = EXCLUDED.proof_purpose,
         wallet_created_in_account = account_linked_wallets.wallet_created_in_account OR EXCLUDED.wallet_created_in_account,
         proof_json = EXCLUDED.proof_json, linked_at = COALESCE(account_linked_wallets.linked_at, EXCLUDED.linked_at),
         updated_at = now()
       RETURNING ${selectColumns}`,
      [
        accountId, address, String(options.publicKey || "").trim(), String(options.tasknodeEncryptionPubkey || "").trim(),
        proofPurpose, proofPurpose === "wallet_create", JSON.stringify(proof), linkedAt,
      ]
    );
    return { wallet: walletFromRow(saved.rows[0]) };
  });
  if (result.retired) return { ok: false, status: 409, error: "wallet_account_retired" };
  if (result.conflict) {
    return { ok: false, status: 409, error: "wallet_owned_by_other_account", ownerAccountId: result.ownerAccountId };
  }
  try { linkRuntimeWallet({ ...options, databaseMirror: false }); } catch { /* Postgres remains authoritative. */ }
  return { ok: true, wallet: result.wallet, reclaimedWalletCount: 0 };
}

export async function delinkWalletFromAccount(options = {}) {
  if (!databaseEnabled()) return delinkRuntimeWallet(options);
  const accountId = String(options.accountId || "").trim();
  if (!accountId) return { ok: false, status: 401, error: "wallet_login_required" };
  const result = await transaction(async (client) => {
    const deleted = await client.query(
      `DELETE FROM account_linked_wallets WHERE account_id = $1 AND status = 'linked'
       RETURNING ${selectColumns}`,
      [accountId]
    );
    return deleted.rows[0] || null;
  });
  if (!result) return { ok: false, status: 409, error: "wallet_not_linked" };
  try { delinkRuntimeWallet({ ...options, databaseMirror: false }); } catch { /* Postgres remains authoritative. */ }
  return { ok: true, wallet: { ...walletFromRow(result), status: "delinked", delinkedAt: new Date().toISOString() } };
}

export function accountWalletStorageStatus() {
  return { adapter: databaseEnabled() ? "postgres" : "runtime" };
}

export async function migrateLegacyAccountWallets() {
  if (!databaseEnabled()) return { migrated: false, adapter: "runtime", count: 0 };
  const snapshot = legacyAccountWalletSnapshotForMigration();
  return transaction(async (client) => {
    const name = "account_wallets_to_postgres_v1";
    const existing = await client.query("SELECT name, record_count FROM runtime_state_migrations WHERE name = $1 FOR UPDATE", [name]);
    if (existing.rows[0]) return { migrated: false, adapter: "postgres", count: Number(existing.rows[0].record_count || 0) };
    let count = 0;
    for (const [accountId, wallet] of Object.entries(snapshot)) {
      if (!wallet?.address || wallet.status === "delinked") continue;
      const proof = wallet.proof && typeof wallet.proof === "object" ? wallet.proof : {};
      await client.query(
        `INSERT INTO account_linked_wallets (
           account_id, wallet_address, status, public_key, encryption_public_key, custody,
           proof_purpose, wallet_created_in_account, proof_json, linked_at, updated_at
         ) VALUES ($1, $2, 'linked', $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
         ON CONFLICT (account_id) DO UPDATE SET
           public_key = CASE WHEN account_linked_wallets.public_key = '' THEN EXCLUDED.public_key ELSE account_linked_wallets.public_key END,
           encryption_public_key = CASE WHEN account_linked_wallets.encryption_public_key = '' THEN EXCLUDED.encryption_public_key ELSE account_linked_wallets.encryption_public_key END,
           custody = CASE WHEN account_linked_wallets.custody = '' THEN EXCLUDED.custody ELSE account_linked_wallets.custody END,
           proof_purpose = CASE WHEN account_linked_wallets.proof_purpose = '' THEN EXCLUDED.proof_purpose ELSE account_linked_wallets.proof_purpose END,
           wallet_created_in_account = account_linked_wallets.wallet_created_in_account OR EXCLUDED.wallet_created_in_account,
           proof_json = CASE WHEN account_linked_wallets.proof_json = '{}'::jsonb THEN EXCLUDED.proof_json ELSE account_linked_wallets.proof_json END`,
        [
          accountId, wallet.address, wallet.publicKey || "", wallet.tasknodeEncryptionPubkey || "",
          wallet.custody || "local_seed_required", proof.purpose || "", wallet.walletCreatedInAccount === true || proof.purpose === "wallet_create",
          JSON.stringify(proof), wallet.linkedAt || null, wallet.updatedAt || wallet.linkedAt || new Date().toISOString(),
        ]
      );
      count += 1;
    }
    await client.query(
      "INSERT INTO runtime_state_migrations (name, record_count, metadata_json) VALUES ($1, $2, $3::jsonb)",
      [name, count, JSON.stringify({ source: "runtime-store.accountWallets", schemaVersion: 1 })]
    );
    return { migrated: true, adapter: "postgres", count };
  });
}

// ---------------------------------------------------------------------------
// Option D L1 (pf<64-hex> + ML-DSA-87) + X-Wing key bootstrap persistence
// ---------------------------------------------------------------------------

export { DEFAULT_OPTION_D_CHAIN_ID };

const unlinkedL1Wallet = Object.freeze({
  status: "not_linked",
  chainId: DEFAULT_OPTION_D_CHAIN_ID,
  l1Address: null,
  everydayPubkeyHex: "",
  keyEpoch: 0,
  xwingPubkeyHex: "",
  xwingKeyId: "",
  xwingBindSigHex: "",
  proof: {},
  linkedAt: null,
  updatedAt: null,
});

const l1SelectColumns = `account_id, chain_id, l1_address, status, everyday_pubkey_hex,
  key_epoch, xwing_pubkey_hex, xwing_key_id, xwing_bind_sig_hex, proof_json, linked_at, updated_at`;

const runtimeL1Wallets = new Map();

function runtimeL1Key(accountId, chainId) {
  return `${String(chainId || DEFAULT_OPTION_D_CHAIN_ID)}:${String(accountId || "")}`;
}

function l1WalletFromRow(row = null, chainId = DEFAULT_OPTION_D_CHAIN_ID) {
  if (!row) return { ...unlinkedL1Wallet, chainId };
  const proof = row.proof_json && typeof row.proof_json === "object" ? row.proof_json : {};
  return {
    accountId: row.account_id,
    chainId: row.chain_id || chainId,
    status: row.status || "linked",
    l1Address: row.l1_address || null,
    everydayPubkeyHex: row.everyday_pubkey_hex || "",
    keyEpoch: Number(row.key_epoch || 0),
    xwingPubkeyHex: row.xwing_pubkey_hex || "",
    xwingKeyId: row.xwing_key_id || "",
    xwingBindSigHex: row.xwing_bind_sig_hex || "",
    proof,
    linkedAt: row.linked_at ? new Date(row.linked_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

function normalizeHexLower(value = "") {
  return String(value || "").trim().toLowerCase();
}

function validateL1LinkInput(options = {}) {
  const accountId = String(options.accountId || "").trim();
  const chainId = String(options.chainId || DEFAULT_OPTION_D_CHAIN_ID).trim() || DEFAULT_OPTION_D_CHAIN_ID;
  const l1Address = String(options.l1Address || options.l1_address || "").trim();
  const everydayPubkeyHex = normalizeHexLower(options.everydayPubkeyHex || options.everyday_pubkey_hex);
  const keyEpoch = Number(options.keyEpoch ?? options.key_epoch ?? 1);
  const xwingPubkeyHex = normalizeHexLower(options.xwingPubkeyHex || options.xwing_pubkey_hex);
  let xwingKeyId = normalizeHexLower(options.xwingKeyId || options.xwing_key_id);
  const xwingBindSigHex = normalizeHexLower(options.xwingBindSigHex || options.xwing_bind_sig_hex);

  if (!accountId) return { ok: false, status: 401, error: "wallet_login_required" };
  if (!isOptionDAddress(l1Address)) return { ok: false, status: 400, error: "option_d_l1_address_invalid" };
  if (!isLowerHexString(everydayPubkeyHex) || everydayPubkeyHex.length !== ML_DSA_87_PUBLIC_KEY_BYTES * 2) {
    return { ok: false, status: 400, error: "option_d_everyday_pubkey_invalid" };
  }
  if (!Number.isInteger(keyEpoch) || keyEpoch < 1) {
    return { ok: false, status: 400, error: "option_d_key_epoch_invalid" };
  }
  if (xwingPubkeyHex) {
    if (!isLowerHexString(xwingPubkeyHex) || xwingPubkeyHex.length !== XWING_PUBKEY_BYTES * 2) {
      return { ok: false, status: 400, error: "option_d_xwing_pubkey_invalid" };
    }
    const derivedKeyId = computeRecipientKeyId(Buffer.from(xwingPubkeyHex, "hex")).toString("hex");
    if (xwingKeyId && xwingKeyId !== derivedKeyId) {
      return { ok: false, status: 400, error: "option_d_xwing_key_id_mismatch" };
    }
    xwingKeyId = derivedKeyId;
  } else if (xwingKeyId && (xwingKeyId.length !== 64 || !isLowerHexString(xwingKeyId))) {
    return { ok: false, status: 400, error: "option_d_xwing_key_id_invalid" };
  }
  if (xwingBindSigHex && !isLowerHexString(xwingBindSigHex)) {
    return { ok: false, status: 400, error: "option_d_xwing_bind_sig_invalid" };
  }

  return {
    ok: true,
    value: {
      accountId,
      chainId,
      l1Address,
      everydayPubkeyHex,
      keyEpoch,
      xwingPubkeyHex,
      xwingKeyId,
      xwingBindSigHex,
      proof: options.proof && typeof options.proof === "object" ? options.proof : {},
      linkedAt: options.linkedAt || new Date().toISOString(),
    },
  };
}

export async function getLinkedL1Wallet({ accountId = "", chainId = DEFAULT_OPTION_D_CHAIN_ID } = {}) {
  const cleanChain = String(chainId || DEFAULT_OPTION_D_CHAIN_ID).trim() || DEFAULT_OPTION_D_CHAIN_ID;
  if (!accountId) return { ...unlinkedL1Wallet, chainId: cleanChain };
  if (!databaseEnabled()) {
    const entry = runtimeL1Wallets.get(runtimeL1Key(accountId, cleanChain));
    return entry && entry.status === "linked" ? { ...entry } : { ...unlinkedL1Wallet, chainId: cleanChain };
  }
  const result = await query(
    `SELECT ${l1SelectColumns} FROM account_l1_wallets
      WHERE account_id = $1 AND chain_id = $2 AND status = 'linked' LIMIT 1`,
    [String(accountId), cleanChain]
  );
  return l1WalletFromRow(result.rows[0], cleanChain);
}

export async function findLinkedL1WalletOwner({ l1Address = "", chainId = DEFAULT_OPTION_D_CHAIN_ID } = {}) {
  const cleanChain = String(chainId || DEFAULT_OPTION_D_CHAIN_ID).trim() || DEFAULT_OPTION_D_CHAIN_ID;
  const cleanAddr = String(l1Address || "").trim();
  if (!isOptionDAddress(cleanAddr)) return null;
  if (!databaseEnabled()) {
    for (const entry of runtimeL1Wallets.values()) {
      if (entry.status === "linked" && entry.chainId === cleanChain && entry.l1Address === cleanAddr) {
        return { accountId: entry.accountId, wallet: { ...entry } };
      }
    }
    return null;
  }
  const result = await query(
    `SELECT ${l1SelectColumns} FROM account_l1_wallets
      WHERE chain_id = $1 AND l1_address = $2 AND status = 'linked'
      ORDER BY updated_at DESC LIMIT 1`,
    [cleanChain, cleanAddr]
  );
  const wallet = l1WalletFromRow(result.rows[0], cleanChain);
  return wallet.l1Address ? { accountId: wallet.accountId, wallet } : null;
}

export async function resolveLinkedL1EverydayKey({ l1Address = "", chainId = DEFAULT_OPTION_D_CHAIN_ID } = {}) {
  const found = await findLinkedL1WalletOwner({ l1Address, chainId });
  if (!found?.wallet?.everydayPubkeyHex) return null;
  return {
    accountId: found.accountId,
    chainId: found.wallet.chainId,
    l1Address: found.wallet.l1Address,
    publicKeyHex: found.wallet.everydayPubkeyHex,
    keyEpoch: found.wallet.keyEpoch,
    xwingPubkeyHex: found.wallet.xwingPubkeyHex,
    xwingKeyId: found.wallet.xwingKeyId,
  };
}

export async function linkL1WalletToAccount(options = {}) {
  const validated = validateL1LinkInput(options);
  if (!validated.ok) return validated;
  const data = validated.value;

  if (!databaseEnabled()) {
    for (const entry of runtimeL1Wallets.values()) {
      if (entry.status === "linked" && entry.chainId === data.chainId && entry.l1Address === data.l1Address && entry.accountId !== data.accountId) {
        return { ok: false, status: 409, error: "l1_wallet_owned_by_other_account", ownerAccountId: entry.accountId };
      }
    }
    const key = runtimeL1Key(data.accountId, data.chainId);
    const prior = runtimeL1Wallets.get(key);
    if (prior?.status === "linked" && prior.l1Address === data.l1Address && data.keyEpoch < prior.keyEpoch) {
      return { ok: false, status: 409, error: "l1_key_epoch_rollback", currentKeyEpoch: prior.keyEpoch };
    }
    const now = new Date().toISOString();
    const saved = {
      accountId: data.accountId,
      chainId: data.chainId,
      status: "linked",
      l1Address: data.l1Address,
      everydayPubkeyHex: data.everydayPubkeyHex,
      keyEpoch: data.keyEpoch,
      xwingPubkeyHex: data.xwingPubkeyHex || prior?.xwingPubkeyHex || "",
      xwingKeyId: data.xwingKeyId || prior?.xwingKeyId || "",
      xwingBindSigHex: data.xwingBindSigHex || prior?.xwingBindSigHex || "",
      proof: data.proof,
      linkedAt: prior?.linkedAt || data.linkedAt || now,
      updatedAt: now,
    };
    runtimeL1Wallets.set(key, saved);
    return { ok: true, wallet: { ...saved } };
  }

  const result = await transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`l1wallet:${data.chainId}:${data.l1Address}`]);
    const holder = await client.query("SELECT status FROM app_accounts WHERE account_id = $1 FOR SHARE", [data.accountId]);
    if (holder.rows[0]?.status === "merged") return { retired: true };

    const owner = await client.query(
      `SELECT ${l1SelectColumns} FROM account_l1_wallets
        WHERE chain_id = $1 AND l1_address = $2 AND account_id <> $3 AND status = 'linked'
        LIMIT 1 FOR UPDATE`,
      [data.chainId, data.l1Address, data.accountId]
    );
    if (owner.rows[0]) {
      return { conflict: true, ownerAccountId: owner.rows[0].account_id };
    }

    const priorRes = await client.query(
      `SELECT ${l1SelectColumns} FROM account_l1_wallets
        WHERE account_id = $1 AND chain_id = $2 FOR UPDATE`,
      [data.accountId, data.chainId]
    );
    const prior = priorRes.rows[0] ? l1WalletFromRow(priorRes.rows[0], data.chainId) : null;
    if (prior?.status === "linked" && prior.l1Address === data.l1Address && data.keyEpoch < prior.keyEpoch) {
      return { rollback: true, currentKeyEpoch: prior.keyEpoch };
    }

    const saved = await client.query(
      `INSERT INTO account_l1_wallets (
         account_id, chain_id, l1_address, status, everyday_pubkey_hex, key_epoch,
         xwing_pubkey_hex, xwing_key_id, xwing_bind_sig_hex, proof_json, linked_at, updated_at
       ) VALUES ($1, $2, $3, 'linked', $4, $5, $6, $7, $8, $9::jsonb, $10, now())
       ON CONFLICT (account_id, chain_id) DO UPDATE SET
         l1_address = EXCLUDED.l1_address,
         status = 'linked',
         everyday_pubkey_hex = EXCLUDED.everyday_pubkey_hex,
         key_epoch = EXCLUDED.key_epoch,
         xwing_pubkey_hex = CASE WHEN EXCLUDED.xwing_pubkey_hex <> '' THEN EXCLUDED.xwing_pubkey_hex ELSE account_l1_wallets.xwing_pubkey_hex END,
         xwing_key_id = CASE WHEN EXCLUDED.xwing_key_id <> '' THEN EXCLUDED.xwing_key_id ELSE account_l1_wallets.xwing_key_id END,
         xwing_bind_sig_hex = CASE WHEN EXCLUDED.xwing_bind_sig_hex <> '' THEN EXCLUDED.xwing_bind_sig_hex ELSE account_l1_wallets.xwing_bind_sig_hex END,
         proof_json = EXCLUDED.proof_json,
         linked_at = COALESCE(account_l1_wallets.linked_at, EXCLUDED.linked_at),
         updated_at = now()
       RETURNING ${l1SelectColumns}`,
      [
        data.accountId,
        data.chainId,
        data.l1Address,
        data.everydayPubkeyHex,
        data.keyEpoch,
        data.xwingPubkeyHex,
        data.xwingKeyId,
        data.xwingBindSigHex,
        JSON.stringify(data.proof),
        prior?.linkedAt || data.linkedAt,
      ]
    );
    return { wallet: l1WalletFromRow(saved.rows[0], data.chainId) };
  });

  if (result.retired) return { ok: false, status: 409, error: "wallet_account_retired" };
  if (result.conflict) return { ok: false, status: 409, error: "l1_wallet_owned_by_other_account", ownerAccountId: result.ownerAccountId };
  if (result.rollback) return { ok: false, status: 409, error: "l1_key_epoch_rollback", currentKeyEpoch: result.currentKeyEpoch };
  return { ok: true, wallet: result.wallet };
}

export async function delinkL1WalletFromAccount({ accountId = "", chainId = DEFAULT_OPTION_D_CHAIN_ID } = {}) {
  const cleanAccount = String(accountId || "").trim();
  const cleanChain = String(chainId || DEFAULT_OPTION_D_CHAIN_ID).trim() || DEFAULT_OPTION_D_CHAIN_ID;
  if (!cleanAccount) return { ok: false, status: 401, error: "wallet_login_required" };
  if (!databaseEnabled()) {
    const key = runtimeL1Key(cleanAccount, cleanChain);
    const existing = runtimeL1Wallets.get(key);
    if (!existing || existing.status !== "linked") return { ok: false, status: 409, error: "l1_wallet_not_linked" };
    runtimeL1Wallets.delete(key);
    return { ok: true, wallet: { ...existing, status: "delinked", delinkedAt: new Date().toISOString() } };
  }
  const deleted = await transaction(async (client) => {
    const res = await client.query(
      `DELETE FROM account_l1_wallets
        WHERE account_id = $1 AND chain_id = $2 AND status = 'linked'
       RETURNING ${l1SelectColumns}`,
      [cleanAccount, cleanChain]
    );
    return res.rows[0] || null;
  });
  if (!deleted) return { ok: false, status: 409, error: "l1_wallet_not_linked" };
  return { ok: true, wallet: { ...l1WalletFromRow(deleted, cleanChain), status: "delinked", delinkedAt: new Date().toISOString() } };
}
