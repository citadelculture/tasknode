#!/usr/bin/env node
// Pillar 4 live burn-first NFT migration: old Post Fiat chain -> postfiatl1v2.
// This is the wiring `nft-burn-migrate.mjs --execute` did not have: real old-chain burn and
// look-up, real IPFS pinning, and a real postfiatl1v2 mint confirmed on all six validators.
//
// Every secret is read from a file path given in the environment and is never printed.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { Client, Wallet } from "xrpl";
import { FileMigrationLedgerStore, createBurnFirstNftMigrator } from "../server/l1/nft-burn-migrator.js";

const run = promisify(execFile);
const CLAIM_MEMO_TYPE_HEX = Buffer.from("pf.nft.claim.v1", "utf8").toString("hex").toUpperCase();
const LEGACY_DERIVATION_PATH = "m/44'/144'/0'/0/0";
// Task Node's first-party gateway holds the profile images; the others are fallbacks.
const GATEWAYS = [
  "https://pft-ipfs-testnet-clean.fly.dev/ipfs/",
  "https://ipfs-testnet.postfiat.org/ipfs/",
  "https://gateway.pinata.cloud/ipfs/",
];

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

function signerFromKeyFile(path) {
  const key = JSON.parse(readFileSync(path, "utf8"));
  return {
    account: key.address,
    publicKey: Buffer.from(key.public_key_hex, "hex"),
    secretKey: Buffer.from(key.private_key_hex, "hex"),
  };
}

async function l1Tool(args) {
  const { stdout } = await run(requireEnv("L1_NFT_TOOL"), args, { maxBuffer: 32 * 1024 * 1024, timeout: 600_000 });
  return JSON.parse(stdout);
}

async function fetchIpfsBytes(cid) {
  let lastError = null;
  for (const gateway of GATEWAYS) {
    try {
      const response = await fetch(`${gateway}${cid}`, { signal: AbortSignal.timeout(90_000) });
      if (!response.ok) throw new Error(`gateway_status_${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`ipfs_fetch_failed:${cid}:${lastError?.message || "unknown"}`);
}

function burnProofFromTx(tx, meta, { validated, hash, ledgerIndex }) {
  if (!tx || tx.TransactionType !== "NFTokenBurn") return null;
  if (validated !== true || meta?.TransactionResult !== "tesSUCCESS") return null;
  const memo = (tx.Memos || []).map((m) => m.Memo || {}).find((m) => String(m.MemoType || "").toUpperCase() === CLAIM_MEMO_TYPE_HEX);
  return {
    validated: true,
    account: tx.Account,
    nftokenId: tx.NFTokenID,
    claimHashHex: String(memo?.MemoData || "").toLowerCase(),
    txHash: hash,
    ledgerIndex,
  };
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
  const [pinataKey, pinataSecret] = readFileSync(requireEnv("PINATA_KEYS_FILE"), "utf8").trim().split(":");

  const mnemonic = readFileSync(requireEnv("OLD_CHAIN_MNEMONIC_FILE"), "utf8").trim().toLowerCase().split(/\s+/).join(" ");
  const oldWallet = Wallet.fromMnemonic(mnemonic, { mnemonicEncoding: "bip39", derivationPath: LEGACY_DERIVATION_PATH });
  const client = new Client(requireEnv("OLD_CHAIN_WSS"));
  await client.connect();

  const pinRawBlock = async ({ bytes, cid, kind }) => {
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: "application/octet-stream" }), `${kind}-${cid}.bin`);
    form.append("pinataOptions", JSON.stringify({ cidVersion: 1 }));
    form.append("pinataMetadata", JSON.stringify({ name: `pf-nft-migration-${kind}-${cid.slice(0, 16)}` }));
    const response = await fetch("https://api.pinata.cloud/pinning/pinFileToIPFS", {
      method: "POST",
      headers: { pinata_api_key: pinataKey, pinata_secret_api_key: pinataSecret },
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`pin_failed:${response.status}`);
    if (body.IpfsHash !== cid) throw new Error(`pin_cid_mismatch:${body.IpfsHash}:${cid}`);
    return { cid };
  };

  const verifyOldChainBurn = async ({ txHash }) => {
    const res = await client.request({ command: "tx", transaction: txHash }).catch(() => null);
    const r = res?.result;
    if (!r) return null;
    const tx = r.tx_json || r;
    return burnProofFromTx(tx, r.meta, { validated: r.validated, hash: r.hash || txHash, ledgerIndex: r.ledger_index });
  };

  const findOldChainBurn = async ({ nftokenId, oldOwner, claimHashHex }) => {
    let marker;
    do {
      const res = await client.request({ command: "account_tx", account: oldOwner, limit: 200, marker, ledger_index_min: -1, ledger_index_max: -1 });
      for (const row of res.result.transactions || []) {
        const tx = row.tx_json || row.tx || {};
        if (tx.TransactionType !== "NFTokenBurn" || String(tx.NFTokenID).toUpperCase() !== nftokenId) continue;
        const proof = burnProofFromTx(tx, row.meta, { validated: row.validated, hash: row.hash || tx.hash, ledgerIndex: row.ledger_index || tx.ledger_index });
        if (proof && proof.claimHashHex === String(claimHashHex).toLowerCase()) return proof;
      }
      marker = res.result.marker;
    } while (marker);
    return null;
  };

  const burnOldChainNft = async ({ nftokenId, oldOwner, claimHashHex }) => {
    if (oldOwner !== oldWallet.classicAddress) throw new Error("old_owner_is_not_the_loaded_wallet");
    // The old chain rejects a transaction that does not name its network.
    const info = await client.request({ command: "server_info" });
    const networkId = Number(info.result.info.network_id || 0);
    const prepared = await client.autofill({
      TransactionType: "NFTokenBurn",
      Account: oldWallet.classicAddress,
      NFTokenID: nftokenId,
      ...(networkId > 1024 ? { NetworkID: networkId } : {}),
      Memos: [{ Memo: { MemoType: CLAIM_MEMO_TYPE_HEX, MemoData: String(claimHashHex).toUpperCase() } }],
    });
    const signed = oldWallet.sign(prepared);
    const result = await client.submitAndWait(signed.tx_blob);
    const code = result.result.meta?.TransactionResult;
    if (code !== "tesSUCCESS") throw new Error(`old_chain_burn_failed:${code}`);
    return { txHash: result.result.hash || signed.hash };
  };

  const queryL1NftInfo = async (nftId) => {
    const out = await l1Tool(["info", "--nft-id", nftId]);
    // "ok" means all six validators returned the same view; "found" says whether the NFT exists.
    if (!out.ok || out.present !== 6) throw new Error("l1_nft_info_not_agreed_by_six");
    const view = out.views?.[0];
    if (!view?.found || !view.nft) return null;
    const status = await l1Tool(["status"]);
    return { ...view.nft, final: true, height: Number(status.height) };
  };

  const mintL1Nft = async (payload) => {
    // The migrated serial has bit 63 set, beyond a JavaScript number, so its digits are spliced in as text.
    const operation = JSON.stringify({
      operation: "nft_mint",
      issuer: payload.issuer,
      collection_id: payload.collection_id,
      serial: "__SERIAL__",
      owner: payload.owner,
      metadata_hash: payload.metadata_hash,
      metadata_uri: payload.metadata_uri,
      flags: payload.flags,
    }).replace('"__SERIAL__"', String(BigInt(payload.serial)));
    const out = await l1Tool(["submit", "--wallet-dir", requireEnv("MIGRATION_ISSUER_WALLET_DIR"), "--operation-json", operation]);
    if (!out.ok) return { ok: false, error: `l1_round_not_settled:${out.round_error || "unknown"}` };
    return { ok: true, txHash: out.tx_id, height: out.height };
  };

  const resolveImageDigest = async ({ imageCid }) => {
    if (!imageCid) return null;
    return createHash("sha3-384").update(await fetchIpfsBytes(imageCid)).digest();
  };

  const migrator = createBurnFirstNftMigrator({
    allowlist,
    allowlistCid: loaded.allowlistCid || null,
    ledgerStore: new FileMigrationLedgerStore(ledgerPath),
    targetChainId: allowlist.targetChainId,
    targetCollectionId: allowlist.targetCollectionId,
    migrationIssuerSigner: issuer,
    claimantSigner: claimant,
    newOwnerAccount: claimant.account,
    pinRawBlock,
    burnOldChainNft,
    findOldChainBurn,
    verifyOldChainBurn,
    queryL1NftInfo,
    mintL1Nft,
    resolveImageDigest,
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
    await client.disconnect();
  }
  const digest = createHash("sha256").update(JSON.stringify(results, (k, v) => (typeof v === "bigint" ? v.toString() : v))).digest("hex");
  console.log(JSON.stringify({ execute, oldOwner: oldWallet.classicAddress, newOwner: claimant.account, issuer: issuer.account, results, digest }, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  if (results.some((r) => r.ok === false)) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error?.message || String(error));
  process.exitCode = 1;
});
