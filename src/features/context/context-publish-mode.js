// Picks the publish flow by the account's chain. The old-chain flow is called exactly as before.
import { publishContextToPft } from "./context-publish";

export async function publishContextForMode({
  isL1 = false,
  accountId = "",
  linkedWalletAddress = "",
  walletSecret = null,
  onPublished = null,
  title = "Task Node Context",
  body = "",
  revision = 0,
  wordCount = 0,
  path = "/api/context/manifest/ink",
  passphrase = "",
  onProgress = undefined,
  isCurrent = undefined,
} = {}) {
  const context = { title, body, revision, wordCount };
  if (isL1) {
    const { publishContextToL1 } = await import("./context-publish-l1.js");
    return publishContextToL1({ accountId, passphrase, path, context, onPublished, onProgress, ...(isCurrent ? { isCurrent } : {}) });
  }
  return publishContextToPft({ accountId, linkedWalletAddress, walletSecret, path, context, onPublished });
}
