// Moves profile NFTs from the old chain to postfiatl1v2, from the user's own browser.
//
// The user's 24 words give both keys. The new-chain key signs the claim, the old-chain key
// signs the burn. Neither key and no seed leaves this page: only signatures are sent.
//
// A move has a short part that needs the user (sign the claim, destroy the old copy: seconds)
// and a long part that does not (the new copy is created and confirmed: minutes). The two are
// separate calls so that many portraits can be signed first and then finish on their own.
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

async function call(request, nft, payload, fallback) {
  const res = await request({ nftId: nft.id, ...payload });
  if (!res?.ok || !res.body?.ok) throw new Error(reason(res?.body, fallback));
  return res.body;
}

// The derived new-chain account for a seed phrase. Loaded on demand: the signature library is large.
export async function deriveNewChainAccount(mnemonic) {
  const kdf = await import("../../../shared/l1-unified-kdf.js");
  return { kdf, account: kdf.deriveL1AccountFromSeedPhrase(mnemonic) };
}

// The part that needs the user: sign the claim, then destroy the old copy. Safe to repeat: a
// move that already got further simply reports where it is. Resolves with the record once the
// old copy is destroyed and the new one is being created.
export async function signAndBurnNft({ nft, mnemonic, linkedWalletAddress, request, onProgress = () => {} } = {}) {
  if (!nft?.id) throw new Error("This portrait cannot be moved.");
  if (!mnemonic) throw new Error("Unlock your wallet first.");
  const { kdf, account } = await deriveNewChainAccount(mnemonic);

  onProgress("claim", null);
  let step = await call(request, nft, { phase: "start", newOwnerPublicKeyHex: toHex(account.publicKey) }, "The migration could not be started.");

  if (step.phase === "claim_pending") {
    const signature = kdf.signL1Bytes(account.secretKey, fromHex(step.claimPreimageHex));
    step = await call(request, nft, { phase: "claim", signatureHex: toHex(signature) }, "Your claim could not be recorded.");
  }

  if (step.phase === "burn_ready") {
    onProgress("burn", step.migration);
    const walletCore = await import("../../wallet-core");
    const signed = walletCore.signPreparedPftlTransaction({ mnemonic, txJson: step.txJson, expectedAddress: linkedWalletAddress });
    step = await call(request, nft, { phase: "burn", signedTxBlob: signed.txBlob }, "The old copy could not be destroyed. Nothing was moved.");
  }

  onProgress(step.phase === "minted" ? "done" : "mint", step.migration);
  return step;
}

// The part that does not need the user: wait until the new copy is confirmed.
export async function waitForNftMint({
  nft,
  request,
  onProgress = () => {},
  pollMs = 5000,
  timeoutMs = 3 * 60 * 60 * 1000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  cancelled = () => false,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let step = await call(request, nft, { phase: "status" }, "Could not check progress. The move continues on its own.");
  while (step.phase !== "minted") {
    if (cancelled()) return null;
    if (Date.now() > deadline) {
      throw new Error("The new copy is taking longer than expected. Your old copy is already destroyed and the move will finish on its own. Check back here.");
    }
    await sleep(pollMs);
    step = await call(request, nft, { phase: "status" }, "Could not check progress. The move continues on its own.");
  }
  onProgress("done", step.migration);
  return step.migration;
}

// One portrait, start to finish.
export async function runNftMigration(options = {}) {
  const step = await signAndBurnNft(options);
  if (step.phase === "minted") return step.migration;
  return waitForNftMint(options);
}
