// Moves one profile NFT from the old chain to postfiatl1v2, from the user's own browser.
//
// The user's 24 words give both keys. The new-chain key signs the claim, the old-chain key
// signs the burn. Neither key and no seed leaves this page: only signatures are sent.
import { nftMigrationBadge } from "./dual-chain-nfts.js";

export const MIGRATION_STEPS = [
  { key: "claim", label: "Sign your claim" },
  { key: "burn", label: "Destroy the old copy" },
  { key: "mint", label: "Create the new copy" },
  { key: "done", label: "Confirmed on the new chain" },
];

export function nftCanMigrate(nft = {}) {
  const badge = nftMigrationBadge(nft);
  return badge.canMigrate || badge.status === "migrating";
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function reason(body, fallback) {
  const known = {
    nft_migration_unavailable: "Migration is not available right now. Nothing was changed. Try again later.",
    profile_nft_wallet_required: "Link and unlock your wallet first.",
    profile_nft_wallet_mismatch: "This portrait belongs to a different wallet than the one linked now.",
    profile_nft_not_on_old_chain: "This portrait was never minted on the old chain, so there is nothing to move.",
    nft_migration_claim_pin_failed: "Your signed claim could not be stored. Nothing was destroyed. Try again.",
  };
  return known[body?.error] || body?.message || body?.error || fallback;
}

// The derived new-chain account for a seed phrase. Loaded on demand: the signature library is large.
export async function deriveNewChainAccount(mnemonic) {
  const kdf = await import("../../../shared/l1-unified-kdf.js");
  return { kdf, account: kdf.deriveL1AccountFromSeedPhrase(mnemonic) };
}

// Runs (or resumes) one migration to the end. `request(payload)` posts to the migrate route.
// Calls onProgress(stepKey, migration) as each step starts. Resolves with the finished record.
export async function runNftMigration({
  nft,
  mnemonic,
  linkedWalletAddress,
  request,
  onProgress = () => {},
  pollMs = 4000,
  timeoutMs = 10 * 60 * 1000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (!nft?.id) throw new Error("This portrait cannot be moved.");
  if (!mnemonic) throw new Error("Unlock your wallet first.");
  const { kdf, account } = await deriveNewChainAccount(mnemonic);
  const call = async (payload, fallback) => {
    const res = await request({ nftId: nft.id, ...payload });
    if (!res?.ok || !res.body?.ok) throw new Error(reason(res?.body, fallback));
    return res.body;
  };

  onProgress("claim", null);
  let step = await call({ phase: "start", newOwnerPublicKeyHex: toHex(account.publicKey) }, "The migration could not be started.");

  if (step.phase === "claim_pending") {
    const signature = kdf.signL1Bytes(account.secretKey, fromHex(step.claimPreimageHex));
    step = await call({ phase: "claim", signatureHex: toHex(signature) }, "Your claim could not be recorded.");
  }

  if (step.phase === "burn_ready") {
    onProgress("burn", step.migration);
    const walletCore = await import("../../wallet-core");
    const signed = walletCore.signPreparedPftlTransaction({ mnemonic, txJson: step.txJson, expectedAddress: linkedWalletAddress });
    step = await call({ phase: "burn", signedTxBlob: signed.txBlob }, "The old copy could not be destroyed. Nothing was moved.");
  }

  onProgress("mint", step.migration);
  const deadline = Date.now() + timeoutMs;
  while (step.phase !== "minted") {
    if (Date.now() > deadline) {
      throw new Error("The new copy is taking longer than expected. Your old copy is already destroyed and the move will finish on its own. Check back here.");
    }
    await sleep(pollMs);
    step = await call({ phase: "status" }, "Could not check progress. The move continues in the background.");
  }
  onProgress("done", step.migration);
  return step.migration;
}
