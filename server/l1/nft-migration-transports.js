// The real connections a burn-first NFT migration needs: the old chain (look up and verify a
// burn, and optionally make one), IPFS pinning, and postfiatl1v2 (mint and six-validator read).
// Used by the command-line migrator and by the relay host that finishes user migrations.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { Client } from "xrpl";

const run = promisify(execFile);
export const CLAIM_MEMO_TYPE_HEX = Buffer.from("pf.nft.claim.v1", "utf8").toString("hex").toUpperCase();
// Task Node's first-party gateway holds the profile images; the others are fallbacks.
const GATEWAYS = [
  "https://pft-ipfs-testnet-clean.fly.dev/ipfs/",
  "https://ipfs-testnet.postfiat.org/ipfs/",
  "https://gateway.pinata.cloud/ipfs/",
];

export function signerFromKeyFile(path) {
  const key = JSON.parse(readFileSync(path, "utf8"));
  return {
    account: key.address,
    publicKey: Buffer.from(key.public_key_hex, "hex"),
    secretKey: Buffer.from(key.private_key_hex, "hex"),
  };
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

export function burnProofFromTx(tx, meta, { validated, hash, ledgerIndex }) {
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

// `l1Tool` is the path of l1-nft-settle.py; `issuerWalletDir` holds the migration issuer's wallet.
export async function connectNftMigrationTransports({ oldChainWss, pinataKeysFile, l1Tool, issuerWalletDir, oldWallet = null }) {
  const [pinataKey, pinataSecret] = readFileSync(pinataKeysFile, "utf8").trim().split(":");
  const client = new Client(oldChainWss);
  await client.connect();
  const tool = async (args) => {
    const started = Date.now();
    const { stdout } = await run(l1Tool, args, { maxBuffer: 32 * 1024 * 1024, timeout: 600_000 });
    const out = JSON.parse(stdout);
    // One line per call, so a slow move can be explained from the log. No secrets pass through here.
    console.error(`nft-l1-tool ${args[0]} ${Date.now() - started}ms${out.timings ? ` ${JSON.stringify(out.timings)}` : ""}`);
    return out;
  };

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

  // Present only when a local old-chain wallet was supplied (command-line use). The relay never burns.
  const burnOldChainNft = oldWallet
    ? async ({ nftokenId, oldOwner, claimHashHex }) => {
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
      }
    : undefined;

  const queryL1NftInfo = async (nftId) => {
    const out = await tool(["info", "--nft-id", nftId]);
    // "ok" means all six validators returned the same view; "found" says whether the NFT exists.
    if (!out.ok || out.present !== 6) throw new Error("l1_nft_info_not_agreed_by_six");
    const view = out.views?.[0];
    if (!view?.found || !view.nft) return null;
    // The tool reads the height in the same run. Older copies of the tool do not, so ask once more then.
    const height = out.height ?? (await tool(["status"])).height;
    return { ...view.nft, final: true, height: Number(height) };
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
    const out = await tool(["submit", "--wallet-dir", issuerWalletDir, "--operation-json", operation]);
    if (!out.ok) return { ok: false, error: `l1_round_not_settled:${out.round_error || "unknown"}` };
    return { ok: true, txHash: out.tx_id, height: out.height };
  };

  const resolveImageDigest = async ({ imageCid }) => {
    if (!imageCid) return null;
    return createHash("sha3-384").update(await fetchIpfsBytes(imageCid)).digest();
  };

  const accountNfts = async (account) => {
    const out = await tool(["account-nfts", "--account", account]);
    return out?.result?.nfts || [];
  };

  return {
    pinRawBlock,
    verifyOldChainBurn,
    findOldChainBurn,
    burnOldChainNft,
    queryL1NftInfo,
    mintL1Nft,
    resolveImageDigest,
    accountNfts,
    close: () => client.disconnect().catch(() => null),
  };
}
