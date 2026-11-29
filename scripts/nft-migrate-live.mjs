#!/usr/bin/env node
// Pillar 4 live burn-first NFT migration: old Post Fiat chain -> postfiatl1v2.
// This is the wiring `nft-burn-migrate.mjs --execute` did not have: real old-chain burn and
// look-up, real IPFS pinning, and a real postfiatl1v2 mint confirmed on all six validators.
//
// Every secret is read from a file path given in the environment and is never printed.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Wallet } from "xrpl";
import { FileMigrationLedgerStore, createBurnFirstNftMigrator } from "../server/l1/nft-burn-migrator.js";
import { connectNftMigrationTransports, signerFromKeyFile } from "../server/l1/nft-migration-transports.js";

const LEGACY_DERIVATION_PATH = "m/44'/144'/0'/0/0";

function arg(name, fallback = "") {
  const prefix = `--${name}=`;
  const inline = process.argv.find((a) => a.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  return index !== -1 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);

function requireEnv(name) {
  const value = String(process.env[name] || "").trim();
  if (!value) throw new Error(`missing_required_env:${name}`);
  return value;
}

async function main() {
  const allowlistPath = arg("allowlist");
  const ledgerPath = arg("ledger");
  const tokenIds = arg("tokens").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  const execute = flag("execute");
  if (!allowlistPath || !ledgerPath || !tokenIds.length) {
    console.log("Usage: nft-migrate-live.mjs --allowlist <file> --ledger <file> --tokens <id,id> [--execute]");
    console.log("Env: OLD_CHAIN_WSS, OLD_CHAIN_MNEMONIC_FILE, CLAIMANT_KEY_FILE, MIGRATION_ISSUER_KEY_FILE, PINATA_KEYS_FILE, L1_NFT_TOOL");
    process.exitCode = 2;
    return;
  }
  const loaded = JSON.parse(readFileSync(allowlistPath, "utf8"));
  const allowlist = loaded.allowlist || loaded;
  const issuer = signerFromKeyFile(requireEnv("MIGRATION_ISSUER_KEY_FILE"));
  const claimant = signerFromKeyFile(requireEnv("CLAIMANT_KEY_FILE"));
  if (allowlist.migrationIssuerAccount && allowlist.migrationIssuerAccount !== issuer.account) {
    throw new Error("allowlist_was_frozen_for_a_different_migration_issuer");
  }
  const mnemonic = readFileSync(requireEnv("OLD_CHAIN_MNEMONIC_FILE"), "utf8").trim().toLowerCase().split(/\s+/).join(" ");
  const oldWallet = Wallet.fromMnemonic(mnemonic, { mnemonicEncoding: "bip39", derivationPath: LEGACY_DERIVATION_PATH });
  const t = await connectNftMigrationTransports({
    oldChainWss: requireEnv("OLD_CHAIN_WSS"),
    pinataKeysFile: requireEnv("PINATA_KEYS_FILE"),
    l1Tool: requireEnv("L1_NFT_TOOL"),
    issuerWalletDir: requireEnv("MIGRATION_ISSUER_WALLET_DIR"),
    oldWallet,
  });

  const migrator = createBurnFirstNftMigrator({
    allowlist,
    allowlistCid: loaded.allowlistCid || null,
    ledgerStore: new FileMigrationLedgerStore(ledgerPath),
    targetChainId: allowlist.targetChainId,
    targetCollectionId: allowlist.targetCollectionId,
    migrationIssuerSigner: issuer,
    claimantSigner: claimant,
    newOwnerAccount: claimant.account,
    pinRawBlock: t.pinRawBlock,
    burnOldChainNft: t.burnOldChainNft,
    findOldChainBurn: t.findOldChainBurn,
    verifyOldChainBurn: t.verifyOldChainBurn,
    queryL1NftInfo: t.queryL1NftInfo,
    mintL1Nft: t.mintL1Nft,
    resolveImageDigest: t.resolveImageDigest,
  });

  const results = [];
  try {
    for (const tokenId of tokenIds) {
      try {
        const result = await migrator.migrateOne(tokenId, { mode: "burn_first", dryRun: !execute });
        results.push(result);
      } catch (error) {
        results.push({ ok: false, nftokenId: tokenId, error: error?.message || String(error) });
        break; // stop at the first failure; a rerun resumes from the saved ledger
      }
    }
  } finally {
    await t.close();
  }
  const digest = createHash("sha256").update(JSON.stringify(results, (k, v) => (typeof v === "bigint" ? v.toString() : v))).digest("hex");
  console.log(JSON.stringify({ execute, oldOwner: oldWallet.classicAddress, newOwner: claimant.account, issuer: issuer.account, results, digest }, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  if (results.some((r) => r.ok === false)) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error?.message || String(error));
  process.exitCode = 1;
});
