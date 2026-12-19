// Publishing the context document on the new chain. The old-chain flow lives untouched in context-publish.js; the
// app picks one or the other by the account's network mode.
//
// Steps, each one the server's or the wallet's existing path:
//   1. config   - the server names the linked wallet and Task Node's X-Wing key;
//   2. seal     - the wallet's everyday key signs a private pf.context.v1 envelope for the wallet and for Task Node;
//   3. prepare  - the server verifies the envelope, pins it and returns the pf.ptr v5 memo that commits to its CID;
//   4. anchor   - the wallet sends itself a FastPay payment carrying that memo, as the Wallet tab's Send does;
//   5. submit   - once the wallet sees the payment in a block, the server verifies it there and records the context.
//
// The publish route allows few requests per account, so the wait for the block is spent on the chain, through the
// wallet, and the server is asked once the payment is there. A pointer that was paid but not yet recorded is kept in
// this browser and recorded by the next publish of the same text, instead of being paid for twice.
import { requestJson } from "../../api.js";
import { sanitizeContextHtml } from "../../../shared/context-html.js";
import {
  CONTENT_KIND, POINTER_FLAG, POINTER_MEMO_FORMAT_V5_HEX, POINTER_MEMO_TYPE_HEX, POINTER_TARGET, SCHEMA_ID,
  bytesToHex, concatUint8Arrays, pbBytes, pbString, pbVarint,
} from "../../../shared/l1-message-protocol.js";

// What the pointer payment may cost. The wallet pays itself, so the amount comes back; only the fee is spent, and a
// quoted fee above the ceiling is refused. Nothing the server answers changes the recipient or these numbers.
export const CONTEXT_ANCHOR_ATOMS = "100";
export const CONTEXT_ANCHOR_MAX_FEE_ATOMS = "20000";
const CONTEXT_SCHEMA_NAME = "pf.context.v1";

// The one pf.ptr v5 memo the wallet will sign: a private pointer to the envelope it sealed, as a context blob.
// Matches server/l1/message-codec.js encodePointerV5 byte for byte. The context id is the server's label for the
// document; every other field is fixed here.
export function contextPointerMemoHex({ cidBinHex, contextId = "" }) {
  const cidBin = Uint8Array.from(String(cidBinHex).match(/../g) || [], (pair) => parseInt(pair, 16));
  return bytesToHex(concatUint8Arrays([
    pbBytes(1, cidBin),
    pbVarint(2, POINTER_TARGET.CONTENT_BLOB),
    pbVarint(3, CONTENT_KIND.CONTEXT),
    pbVarint(4, SCHEMA_ID.CUSTOM),
    pbString(7, String(contextId).slice(0, 128)),
    pbVarint(8, POINTER_FLAG.PRIVATE),
    pbString(10, CONTEXT_SCHEMA_NAME),
  ]));
}
// Answers of the submit step that mean this pointer can never be recorded. Only these let a paid pointer be dropped;
// every other failure keeps it, so the next publish records it instead of paying again.
const SUBMIT_FINAL_REFUSALS = new Set([
  "context_publish_cid_required", "context_publish_cid_invalid", "context_publish_l1_tx_hash_required",
  "context_publish_l1_memo_cid_mismatch", "context_publish_l1_sender_mismatch", "context_publish_l1_chain_mismatch",
]);
const PENDING_KEY_PREFIX = "tasknode.context.l1.pending-anchor:";
const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function publishError(message, code = "") {
  return Object.assign(new Error(message), code ? { code } : {});
}

async function postPhase(request, path, body) {
  return request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

async function defaultCreateWallet(accountId, isCurrent) {
  const { L1WalletCore } = await import("../wallet/l1/core.js");
  return new L1WalletCore(accountId, isCurrent);
}

async function defaultOrderDigest(order) {
  const { transferOrderDigest } = await import("../wallet/l1/lib/fastpay-finality.js");
  return transferOrderDigest(order);
}

async function textDigest(text) {
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function readPending(storage, accountId) {
  try {
    const parsed = JSON.parse(storage?.getItem?.(`${PENDING_KEY_PREFIX}${accountId}`) || "null");
    return parsed && typeof parsed === "object" && parsed.cid && parsed.txHash ? parsed : null;
  } catch {
    return null;
  }
}

function writePending(storage, accountId, record) {
  try {
    if (record) storage?.setItem?.(`${PENDING_KEY_PREFIX}${accountId}`, JSON.stringify(record));
    else storage?.removeItem?.(`${PENDING_KEY_PREFIX}${accountId}`);
  } catch {
    // Without storage a paid pointer that is not recorded in this session is simply paid for again next time.
  }
}

function pendingError(record) {
  return Object.assign(
    publishError("The pointer was sent but is not recorded yet. Publish again once it is in a block.", "context_publish_anchor_pending"),
    { txHash: record.txHash, cid: record.cid },
  );
}

// True once the chain shows the payment in a block; false while it does not have it yet.
async function paymentInBlock(wallet, txHash) {
  try {
    const answer = await wallet.call("tx", { tx_id: txHash });
    const result = answer?.result ?? answer;
    return result?.confirmed === true || result?.receipt?.accepted === true;
  } catch {
    return false;
  }
}


export async function publishContextToL1({
  accountId = "",
  passphrase = "",
  context = {},
  path = "/api/context/manifest/ink",
  onPublished = null,
  onProgress = () => {},
  request = requestJson,
  createWallet = defaultCreateWallet,
  orderDigest = defaultOrderDigest,
  storage = globalThis.localStorage,
  isCurrent = () => true,
  blockAttempts = 60,
  blockIntervalMs = 4000,
  submitAttempts = 3,
  submitIntervalMs = 8000,
  now = () => Date.now(),
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (!accountId) throw publishError("Sign in before publishing.");
  if (!passphrase) throw publishError("Enter your L1 wallet passphrase to publish.", "l1_passphrase_required");

  const config = await postPhase(request, path, { phase: "config" });
  if (!config.ok || config.body?.ok !== true) {
    throw publishError(config.body?.message || "Context publishing is not configured.", config.body?.error || "");
  }
  if (config.body.protocol !== "pf.msg.v1" || !config.body.tasknodeXWingPubkeyHex || !config.body.l1Address) {
    throw publishError("This account is not set to the new chain. Switch networks and publish again.", "context_publish_mode_mismatch");
  }

  const body = sanitizeContextHtml(context.body || "");
  const title = String(context.title || "Task Node Context").trim().slice(0, 120) || "Task Node Context";
  const revision = Number(context.revision || 0);
  const digest = await textDigest(`${revision}\n${title}\n${body}`);
  const submitOnce = (record) => postPhase(request, path, {
    phase: "submit", cid: record.cid, txHash: record.txHash, pointer: record.pointer, context: record.context,
  });
  const finish = async (submitted, extra = {}) => {
    writePending(storage, accountId, null);
    await onPublished?.(submitted.body);
    return { ...submitted.body, ...extra };
  };

  // A pointer this browser already paid for, for this very revision, text and wallet: record it instead of paying
  // again. Recording needs no key, so the wallet is not opened for it. Unless the server says that pointer can
  // never be recorded, it stays remembered.
  const pending = readPending(storage, accountId);
  const pendingFresh = pending && now() - Number(pending.savedAt || 0) < PENDING_MAX_AGE_MS;
  if (pendingFresh && pending.digest === digest && pending.l1Address === config.body.l1Address) {
    onProgress("Recording the pointer already sent");
    const resumed = await submitOnce(pending);
    if (resumed.ok && resumed.body?.ok === true) return finish(resumed, { destination: pending.destination, resumed: true });
    if (!SUBMIT_FINAL_REFUSALS.has(resumed.body?.error)) throw pendingError(pending);
  }

  const wallet = await createWallet(accountId, isCurrent);
  try {
    onProgress("Unlocking wallet");
    const address = await wallet.unlock(passphrase);
    if (address !== config.body.l1Address) {
      throw publishError("The wallet in this browser is not the one linked to your account. Open the Wallet tab to link it.", "context_publish_wallet_mismatch");
    }

    onProgress("Encrypting");
    const sealed = await wallet.sealContextDocument({
      contextDocument: {
        title,
        body,
        body_format: "html",
        revision,
        published_at: new Date().toISOString(),
      },
      tasknodeXWingPublicKeyHex: config.body.tasknodeXWingPubkeyHex,
      tasknodeAccount: config.body.tasknodeServiceAddress || "",
    });

    onProgress("Pinning to IPFS");
    const prepared = await postPhase(request, path, {
      phase: "prepare",
      pqEnvelopeBase64: bytesToBase64(sealed.rawEnvelopeBytes),
      title,
      body,
      wordCount: context.wordCount || 0,
    });
    if (!prepared.ok || prepared.body?.ok !== true) {
      throw publishError(prepared.body?.message || "Context could not be prepared for publishing.", prepared.body?.error || "");
    }
    // The wallet signs one memo only: the pointer it builds itself for the envelope it sealed. The server's answer
    // has to be that same memo, byte for byte, or nothing is sent.
    const memo = prepared.body.l1Anchor?.memos?.[0] || prepared.body.memo || {};
    const memoData = contextPointerMemoHex({ cidBinHex: sealed.cidBinHex, contextId: prepared.body.context?.id || "" });
    if (
      prepared.body.cid !== sealed.cid
      || memo.memo_type !== POINTER_MEMO_TYPE_HEX
      || memo.memo_format !== POINTER_MEMO_FORMAT_V5_HEX
      || String(memo.memo_data || "").toLowerCase() !== memoData
    ) {
      throw publishError("The server's pointer does not match the encrypted document. Nothing was sent.", "context_publish_pointer_mismatch");
    }

    onProgress("Signing the pointer");
    if (!isCurrent()) throw publishError("Publishing was left before the pointer was signed. Nothing was sent.", "context_publish_abandoned");
    // `toSelf` makes the wallet use the key it holds as the recipient, not a key the chain reports for its address.
    const destination = address;
    const anchorMemo = { memo_type: POINTER_MEMO_TYPE_HEX, memo_format: POINTER_MEMO_FORMAT_V5_HEX, memo_data: memoData };
    const quote = await wallet.quoteFastPay({ toSelf: true, amountAtoms: CONTEXT_ANCHOR_ATOMS, memo: anchorMemo });
    let quotedFee = null;
    try { quotedFee = BigInt(quote?.minimum_fee); } catch { quotedFee = null; }
    if (quotedFee === null || quotedFee < 0n || quotedFee > BigInt(CONTEXT_ANCHOR_MAX_FEE_ATOMS)) {
      throw publishError("The network fee quoted for the pointer is higher than this page allows. Nothing was sent.", "context_publish_fee_too_high");
    }
    if (!isCurrent()) throw publishError("Publishing was left before the pointer was signed. Nothing was sent.", "context_publish_abandoned");
    const payment = await wallet.sendFastPay({
      toSelf: true,
      amountAtoms: CONTEXT_ANCHOR_ATOMS,
      maxFeeAtoms: quotedFee.toString(),
      memo: anchorMemo,
    });
    if (payment?.applyCompletion) await payment.applyCompletion.catch(() => null);
    const order = payment?.certificate?.order;
    if (!order) throw publishError("The pointer payment returned no order. Check the Wallet tab before publishing again.", "context_publish_anchor_unknown");
    const txHash = await orderDigest(order);
    // From here the pointer is signed and with the validators, in a block already or still on its way. It is
    // remembered until the server has recorded it, in place of any older record: a fresh one for this revision, text
    // and wallet was tried above and stopped the publish unless finally refused, so what is left is expired, for
    // other text, or for another wallet.
    const record = { cid: prepared.body.cid, txHash, pointer: prepared.body.pointer, context: prepared.body.context, digest, destination, l1Address: address, savedAt: now() };
    writePending(storage, accountId, record);

    onProgress("Waiting for the chain");
    let inBlock = false;
    for (let attempt = 0; attempt < blockAttempts && !inBlock; attempt += 1) {
      inBlock = await paymentInBlock(wallet, txHash);
      if (!inBlock && attempt + 1 < blockAttempts) await wait(blockIntervalMs);
    }
    if (!inBlock) throw pendingError(record);

    onProgress("Recording");
    let submitted = null;
    for (let attempt = 0; attempt < submitAttempts; attempt += 1) {
      submitted = await submitOnce(record);
      if (submitted.ok && submitted.body?.ok === true) break;
      if (SUBMIT_FINAL_REFUSALS.has(submitted.body?.error)) {
        writePending(storage, accountId, null);
        throw publishError(submitted.body?.message || "Context publish could not be recorded.", submitted.body?.error || "");
      }
      // Asked for again only while the server's own read of the chain may lag the wallet's by a moment.
      if (!["context_publish_l1_tx_not_confirmed", "context_publish_l1_verification_unavailable"].includes(submitted.body?.error)) break;
      if (attempt + 1 < submitAttempts) await wait(submitIntervalMs);
    }
    if (!submitted?.ok || submitted.body?.ok !== true) throw pendingError(record);
    return await finish(submitted, { destination });
  } finally {
    wallet.dispose?.();
  }
}
