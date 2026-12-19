import { configuredL1ChainId } from "../../shared/l1-domain.js";
import { MAX_CERT_JSON_BYTES } from "../../shared/fastpay-protocol.js";
import { readFileSync } from "node:fs";
import { ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { databaseEnabled } from "../db/pool.js";
import { fetchOwnedObjectsPaged } from "./terminal-balance.js";
import { noRecipientKeyError, readRecipientAccount, recipientKeyNotOnChain } from "./fastpay-pool-sync.js";
import { readStoredOrderFate } from "./fastpay-stuck-orders.js";
import { pinRawCidv1Block } from "../context-ipfs.js";
import {
  findLinkedL1WalletOwner,
  getLinkedL1Wallet,
} from "../repositories/account-wallets.js";
import {
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  SIGNATURE_ALGORITHM,
  XWING_PUBKEY_BYTES,
  isHexString,
  isLowerHexString,
} from "./message-protocol.js";
import {
  DEFAULT_FASTPAY_CHAIN_ID,
  OWNED_CERTIFICATE_DOMAIN_SCHEMA_V2,
  OWNED_CERTIFICATE_DOMAIN_SCHEMA_V3,
  fastpayMinimumFeeAtoms,
  fastpayTransferCertificateDigestV3,
  isCertificateIdHex,
  isFastPayPayoutsEnabled,
  isL1Address,
  isLowerHexOfLength,
  isOptionDAddress,
  ownedTransferV3SigningBytes,
  safeText,
} from "./fastpay-order.js";
import {
  createFastPayL1RpcClient,
  fetchFastPayCommitteeFromRpc,
  normalizeCertificateDigest,
  parseSafeNonNegativeInt,
  queryL1FastPayOrderStatus,
  resolveValidatedCommitteeMetadata,
  verifyOptionDFastPayCertificate,
  verifyServerValidatorVoteSignature,
  verifySignedFenceStatusV2,
} from "./fastpay-rpc-transport.js";
import { createFastPayPayoutDriver } from "./fastpay-payout.js";
import { PostgresFastPayPayoutStore } from "./fastpay-payout-postgres.js";

export {
  createFastPayL1RpcClient,
  queryL1FastPayOrderStatus,
  verifyOptionDFastPayCertificate,
  verifyServerValidatorVoteSignature,
  verifySignedFenceStatusV2,
};

function hexToBytesOrNull(value = "", expectedBytes = 0) {
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    const buf = Buffer.from(value);
    if (expectedBytes && buf.length !== expectedBytes) return null;
    return buf;
  }
  const clean = safeText(value, 16384).toLowerCase();
  if (!clean || clean.length % 2 !== 0 || !isLowerHexString(clean)) return null;
  const buf = Buffer.from(clean, "hex");
  if (expectedBytes && buf.length !== expectedBytes) return null;
  return buf;
}

export function loadFastPayPayoutSignerFromEnv(env = process.env) {
  const keyFile = safeText(env?.TASKNODE_FASTPAY_PAYOUT_KEY_FILE, 512);
  const envAccount = safeText(env?.TASKNODE_FASTPAY_PAYOUT_ACCOUNT, 120);
  const envEpochRaw = safeText(env?.TASKNODE_FASTPAY_PAYOUT_KEY_EPOCH, 20);
  const envEpoch = envEpochRaw ? Number(envEpochRaw) : 0;

  if (keyFile) {
    const raw = JSON.parse(readFileSync(keyFile, "utf8"));
    const scheme = safeText(raw.scheme || raw.algorithm || raw.algorithm_id || "ML-DSA-87", 40).toUpperCase();
    const isLegacy65 = scheme === "ML-DSA-65" || scheme === "ML_DSA_65";
    const account = safeText(envAccount || raw.root_address || raw.rootAddress || raw.address, 120);
    const keyEpoch = Number(envEpoch || raw.key_epoch || raw.keyEpoch || raw.epoch || (isLegacy65 ? 0 : 1));
    let publicKey = hexToBytesOrNull(raw.public_key_hex || raw.publicKeyHex || raw.public_hex);
    let secretKey = hexToBytesOrNull(raw.private_key_hex || raw.secret_key_hex || raw.secretKeyHex);
    if (!publicKey || !secretKey) {
      const seedBytes = Array.isArray(raw.seed)
        ? Uint8Array.from(raw.seed)
        : hexToBytesOrNull(raw.seed_hex || raw.seedHex, 32);
      if (!seedBytes || seedBytes.length !== 32) {
        throw new Error("fastpay_payout_key_file_seed_invalid");
      }
      const kp = isLegacy65 ? ml_dsa65.keygen(seedBytes) : ml_dsa87.keygen(seedBytes);
      publicKey = Buffer.from(kp.publicKey);
      secretKey = Buffer.from(kp.secretKey);
      const expectedHex = safeText(raw.public_hex || raw.public_key_hex, 8192).toLowerCase();
      if (expectedHex && publicKey.toString("hex") !== expectedHex) {
        throw new Error("fastpay_payout_key_file_pubkey_mismatch");
      }
    }
    return {
      account,
      publicKey,
      secretKey,
      publicKeyHex: publicKey.toString("hex"),
      algorithm: isLegacy65 ? SIGNATURE_ALGORITHM.ML_DSA_65 : SIGNATURE_ALGORITHM.ML_DSA_87,
      keyEpoch,
    };
  }

  const pubHex = safeText(env?.TASKNODE_FASTPAY_PAYOUT_PUBLIC_KEY_HEX, 8192);
  const secHex = safeText(env?.TASKNODE_FASTPAY_PAYOUT_SECRET_KEY_HEX, 16384);
  const seedHex = safeText(env?.TASKNODE_FASTPAY_PAYOUT_SEED_HEX, 128);
  const algName = safeText(env?.TASKNODE_FASTPAY_SIGNATURE_ALGORITHM || "ML-DSA-87", 40).toUpperCase();
  const isLegacy65 = algName === "ML-DSA-65" || algName === "ML_DSA_65";

  if (pubHex && secHex) {
    const publicKey = hexToBytesOrNull(pubHex);
    const secretKey = hexToBytesOrNull(secHex);
    if (!publicKey || !secretKey) throw new Error("fastpay_payout_keypair_hex_invalid");
    const inferred65 = isLegacy65 || publicKey.length === ML_DSA_65_PUBLIC_KEY_BYTES;
    const expectedPubLen = inferred65 ? ML_DSA_65_PUBLIC_KEY_BYTES : ML_DSA_87_PUBLIC_KEY_BYTES;
    if (publicKey.length !== expectedPubLen) throw new Error("fastpay_payout_pubkey_length_invalid");
    return {
      account: envAccount,
      publicKey,
      secretKey,
      publicKeyHex: publicKey.toString("hex"),
      algorithm: inferred65 ? SIGNATURE_ALGORITHM.ML_DSA_65 : SIGNATURE_ALGORITHM.ML_DSA_87,
      keyEpoch: envEpoch || (inferred65 ? 0 : 1),
    };
  }

  if (seedHex) {
    const seedBytes = hexToBytesOrNull(seedHex, 32);
    if (!seedBytes) throw new Error("fastpay_payout_seed_hex_invalid");
    const kp = isLegacy65 ? ml_dsa65.keygen(seedBytes) : ml_dsa87.keygen(seedBytes);
    const publicKey = Buffer.from(kp.publicKey);
    const secretKey = Buffer.from(kp.secretKey);
    return {
      account: envAccount,
      publicKey,
      secretKey,
      publicKeyHex: publicKey.toString("hex"),
      algorithm: isLegacy65 ? SIGNATURE_ALGORITHM.ML_DSA_65 : SIGNATURE_ALGORITHM.ML_DSA_87,
      keyEpoch: envEpoch || (isLegacy65 ? 0 : 1),
    };
  }

  return null;
}

export async function pinFastPayEnvelopeRawCidv1({
  rawEnvelopeBytes,
  cid,
  taskId = "",
  payoutId = "",
  schema = "pf.reward.v1",
  skipReplication = false,
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const pinned = await pinRawCidv1Block(rawEnvelopeBytes, {
    name: `tasknode-${safeText(schema, 40).split(".").join("-")}-${safeText(taskId || payoutId, 48) || "envelope"}.bin`,
    keyvalues: {
      app: "tasknodeofficial",
      content_kind: "REWARD",
      schema: safeText(schema, 80),
      task_id: safeText(taskId, 180),
      payout_id: safeText(payoutId, 180),
    },
    skipReplication,
    env,
    fetchImpl,
  });
  if (cid && pinned.cid !== cid) {
    throw new Error(`fastpay_raw_pin_cid_mismatch:${pinned.cid}:${cid}`);
  }
  return { ok: true, cid: pinned.cid, provider: pinned.provider, sha256: pinned.sha256, sizeBytes: pinned.sizeBytes };
}

function extractOnchainAccountEverydayKey(accountResp, expectedAddress = "") {
  const acct = accountResp?.account && typeof accountResp.account === "object"
    ? accountResp.account
    : accountResp;
  if (!acct || typeof acct !== "object") return null;
  const reportedAddr = safeText(acct.address || acct.account, 120).toLowerCase();
  if (expectedAddress && reportedAddr && reportedAddr !== expectedAddress.toLowerCase()) {
    return null;
  }
  const rootAuth = acct.root_authority && typeof acct.root_authority === "object" ? acct.root_authority : null;
  let pubkeyHex = "";
  let keyEpoch = 0;
  if (rootAuth) {
    const activeEpoch = Number(rootAuth.epoch || 0);
    if (Array.isArray(rootAuth.epochs) && rootAuth.epochs.length > 0 && activeEpoch >= 1) {
      const activeRow = rootAuth.epochs.find(
        (row) => Number(row?.epoch) === activeEpoch && (row?.superseded_at_height === null || row?.superseded_at_height === undefined)
      );
      if (activeRow) {
        pubkeyHex = safeText(activeRow.public_key_hex || activeRow.publicKeyHex, 8192).toLowerCase();
        keyEpoch = activeEpoch;
      }
    }
    if (!pubkeyHex && activeEpoch >= 1 && rootAuth.everyday_public_key_hex) {
      pubkeyHex = safeText(rootAuth.everyday_public_key_hex, 8192).toLowerCase();
      keyEpoch = activeEpoch;
    }
  }
  if (!pubkeyHex) {
    pubkeyHex = safeText(acct.everyday_public_key_hex || acct.public_key_hex, 8192).toLowerCase();
    keyEpoch = keyEpoch || Number(acct.key_epoch || acct.epoch || 0);
  }
  if (!isLowerHexOfLength(pubkeyHex, ML_DSA_87_PUBLIC_KEY_BYTES * 2)) {
    return null;
  }
  const xwingPublicKey = hexToBytesOrNull(
    acct.xwing_public_key_hex || acct.xwing_pubkey_hex || rootAuth?.xwing_public_key_hex,
    XWING_PUBKEY_BYTES
  );
  return {
    everydayPubkeyHex: pubkeyHex,
    keyEpoch: Number.isSafeInteger(keyEpoch) && keyEpoch >= 1 ? keyEpoch : 0,
    xwingPublicKey,
  };
}

// A link that could not be read is a retry. Treating it as "no link" would let the chain's key stand unchecked
// against the key Task Node holds.
function linkLookupFailed() {
  throw Object.assign(new Error("fastpay_recipient_link_lookup_failed"), {
    code: "fastpay_recipient_link_lookup_failed", status: 503, retryable: true, submissionAttempted: false,
  });
}

export async function resolveFastPayRecipient({
  row = {},
  accountId = "",
  walletAddress = "",
  chainId = DEFAULT_FASTPAY_CHAIN_ID,
  env = process.env,
  rpc = null,
  fetchImpl = fetch,
  allowUnboundAccountLookup = false,
  getLinkedL1WalletFn = getLinkedL1Wallet,
  findLinkedL1WalletOwnerFn = findLinkedL1WalletOwner,
} = {}) {
  const explicitAccount = safeText(row.l1_recipient_account || row.l1RecipientAccount, 120);
  const subjectWallet = safeText(walletAddress || row.subject_wallet || row.recipient_wallet, 120);
  if (
    explicitAccount
    && isOptionDAddress(explicitAccount)
    && subjectWallet
    && isOptionDAddress(subjectWallet)
    && explicitAccount.toLowerCase() !== subjectWallet.toLowerCase()
  ) {
    throw Object.assign(new Error("fastpay_recipient_account_mismatch"), {
      code: "fastpay_recipient_account_mismatch",
      status: 409,
      submissionAttempted: false,
      recipientAccount: subjectWallet,
    });
  }
  let recipientAccount = explicitAccount || (isL1Address(subjectWallet) ? subjectWallet : "");
  const rowPubkeyHex = safeText(row.l1_recipient_pubkey_hex || row.l1RecipientPubkeyHex, 8192).toLowerCase();
  const rowSuppliedPubkey = Boolean(rowPubkeyHex);
  const rowKeyEpoch = Number(row.l1_recipient_key_epoch || row.key_epoch || 0);
  let recipientPubkeyHex = rowPubkeyHex;
  let recipientXWingPublicKey = hexToBytesOrNull(
    row.recipient_xwing_public_key || row.recipientXWingPublicKey,
    XWING_PUBKEY_BYTES
  );
  let keyEpoch = rowKeyEpoch;
  let linkedWallet = null;
  let walletRelinkMismatch = false;
  let pubkeyVerifiedForAccount = false;
  let resolutionSource = rowSuppliedPubkey ? "row" : "";

  const targetAccountId = safeText(accountId || row.account_id, 180);
  if (targetAccountId && typeof getLinkedL1WalletFn === "function") {
    const linked = await getLinkedL1WalletFn({ accountId: targetAccountId, chainId }).catch(linkLookupFailed);
    if (linked?.status === "linked" && isOptionDAddress(linked.l1Address)) {
      if (!recipientAccount && !subjectWallet && allowUnboundAccountLookup) {
        recipientAccount = linked.l1Address;
      }
      if (recipientAccount && linked.l1Address.toLowerCase() === recipientAccount.toLowerCase()) {
        linkedWallet = linked;
        const linkedPk = safeText(linked.everydayPubkeyHex, 8192).toLowerCase();
        if (linkedPk) {
          if (rowSuppliedPubkey && rowPubkeyHex !== linkedPk) {
            throw Object.assign(new Error("fastpay_recipient_pubkey_mismatch"), {
              code: "fastpay_recipient_pubkey_mismatch",
              status: 409,
              submissionAttempted: false,
              recipientAccount,
            });
          }
          recipientPubkeyHex = linkedPk;
          pubkeyVerifiedForAccount = true;
          resolutionSource = "account_l1_wallets";
        }
        const linkedEpoch = Number(linked.keyEpoch || 0);
        if (linkedEpoch > 0) {
          if (rowKeyEpoch > 0 && rowKeyEpoch !== linkedEpoch) {
            throw Object.assign(new Error("fastpay_recipient_key_epoch_mismatch"), {
              code: "fastpay_recipient_key_epoch_mismatch",
              status: 409,
              submissionAttempted: false,
              recipientAccount,
            });
          }
          keyEpoch = linkedEpoch;
        }
        if (linked.xwingPubkeyHex) {
          const linkedXWing = hexToBytesOrNull(linked.xwingPubkeyHex, XWING_PUBKEY_BYTES);
          if (linkedXWing) {
            if (recipientXWingPublicKey && !Buffer.from(recipientXWingPublicKey).equals(Buffer.from(linkedXWing))) {
              throw Object.assign(new Error("fastpay_recipient_xwing_mismatch"), {
                code: "fastpay_recipient_xwing_mismatch",
                status: 409,
                submissionAttempted: false,
                recipientAccount,
              });
            }
            recipientXWingPublicKey = linkedXWing;
          }
        }
      } else if (recipientAccount && isOptionDAddress(recipientAccount)) {
        // Codex P0-7: NEVER read Wallet B's everyday/X-Wing keys when paying Wallet A,
        // and require positive same-address verification for any row-supplied key.
        walletRelinkMismatch = true;
      }
    }
  }
  if (
    (!pubkeyVerifiedForAccount || !recipientPubkeyHex || !recipientXWingPublicKey)
    && isOptionDAddress(recipientAccount)
    && typeof findLinkedL1WalletOwnerFn === "function"
  ) {
    const owner = await findLinkedL1WalletOwnerFn({ l1Address: recipientAccount, chainId }).catch(linkLookupFailed);
    if (
      owner?.wallet?.status === "linked"
      && safeText(owner.wallet.l1Address, 120).toLowerCase() === recipientAccount.toLowerCase()
    ) {
      linkedWallet = linkedWallet || owner.wallet;
      const ownerPk = safeText(owner.wallet.everydayPubkeyHex, 8192).toLowerCase();
      if (ownerPk) {
        // Two links for one address that name different keys are a conflict, not a choice.
        if ((rowSuppliedPubkey && rowPubkeyHex !== ownerPk)
            || (pubkeyVerifiedForAccount && recipientPubkeyHex && recipientPubkeyHex !== ownerPk)) {
          throw Object.assign(new Error("fastpay_recipient_pubkey_mismatch"), {
            code: "fastpay_recipient_pubkey_mismatch",
            status: 409,
            submissionAttempted: false,
            recipientAccount,
          });
        }
        recipientPubkeyHex = ownerPk;
        pubkeyVerifiedForAccount = true;
        resolutionSource = "account_l1_wallets_owner";
      }
      const ownerEpoch = Number(owner.wallet.keyEpoch || 0);
      if (ownerEpoch > 0) {
        if (rowKeyEpoch > 0 && rowKeyEpoch !== ownerEpoch) {
          throw Object.assign(new Error("fastpay_recipient_key_epoch_mismatch"), {
            code: "fastpay_recipient_key_epoch_mismatch",
            status: 409,
            submissionAttempted: false,
            recipientAccount,
          });
        }
        keyEpoch = ownerEpoch;
      }
      if (owner.wallet.xwingPubkeyHex) {
        const ownerXWing = hexToBytesOrNull(owner.wallet.xwingPubkeyHex, XWING_PUBKEY_BYTES);
        if (ownerXWing) {
          if (recipientXWingPublicKey && !Buffer.from(recipientXWingPublicKey).equals(Buffer.from(ownerXWing))) {
            throw Object.assign(new Error("fastpay_recipient_xwing_mismatch"), {
              code: "fastpay_recipient_xwing_mismatch",
              status: 409,
              submissionAttempted: false,
              recipientAccount,
            });
          }
          recipientXWingPublicKey = ownerXWing;
        }
      }
    }
  }

  // Codex P0-7: Require positive same-address verification for EVERY Option D recipient key;
  // if mismatched or unlinked, query on-chain `account` RPC and fail closed if unavailable or conflicting.
  const storedPubkeyHex = recipientPubkeyHex; // what the row or Task Node's own link said, before the chain is asked
  const needsOnchainLookup = isOptionDAddress(recipientAccount) && (
    !recipientPubkeyHex
    || !pubkeyVerifiedForAccount
    || (walletRelinkMismatch && (!recipientXWingPublicKey || !keyEpoch))
  );
  if (needsOnchainLookup) {
    const rpcClient = typeof rpc === "function" ? rpc : createFastPayL1RpcClient(env, { fetchImpl });
    let onchainVerified = false;
    if (rpcClient) {
      const acctResp = await readRecipientAccount(rpcClient, recipientAccount, walletRelinkMismatch
        ? "fastpay_recipient_wallet_relinked_onchain_key_unavailable" : undefined);
      const onchain = extractOnchainAccountEverydayKey(acctResp, recipientAccount);
      if (!onchain?.everydayPubkeyHex) throw noRecipientKeyError(acctResp, recipientAccount);
      if (onchain?.everydayPubkeyHex) {
        if (rowSuppliedPubkey && rowPubkeyHex !== onchain.everydayPubkeyHex) {
          throw Object.assign(new Error("fastpay_recipient_pubkey_onchain_mismatch"), {
            code: "fastpay_recipient_pubkey_onchain_mismatch",
            status: 409,
            retryable: false,
            submissionAttempted: false,
            recipientAccount,
          });
        }
        if (rowKeyEpoch > 0 && onchain.keyEpoch > 0 && rowKeyEpoch !== onchain.keyEpoch) {
          throw Object.assign(new Error("fastpay_recipient_key_epoch_mismatch"), {
            code: "fastpay_recipient_key_epoch_mismatch",
            status: 409,
            submissionAttempted: false,
            recipientAccount,
          });
        }
        recipientPubkeyHex = onchain.everydayPubkeyHex;
        if (onchain.keyEpoch > 0) keyEpoch = onchain.keyEpoch;
        if (onchain.xwingPublicKey) {
          if (recipientXWingPublicKey && !Buffer.from(recipientXWingPublicKey).equals(Buffer.from(onchain.xwingPublicKey))) {
            throw Object.assign(new Error("fastpay_recipient_xwing_mismatch"), {
              code: "fastpay_recipient_xwing_mismatch",
              status: 409,
              submissionAttempted: false,
              recipientAccount,
            });
          }
          recipientXWingPublicKey = onchain.xwingPublicKey;
        }
        pubkeyVerifiedForAccount = true;
        onchainVerified = true;
        resolutionSource = "onchain_account_rpc";
      }
    }
    if (!recipientPubkeyHex || (!pubkeyVerifiedForAccount && !onchainVerified)) {
      const code = walletRelinkMismatch
        ? "fastpay_recipient_wallet_relinked_onchain_key_unavailable"
        : "fastpay_recipient_onchain_key_unavailable";
      throw Object.assign(new Error(code), {
        code,
        status: 409,
        submissionAttempted: false,
        recipientAccount,
      });
    }
  }

  // The link Task Node holds may predate a chain reset. Before any reward object is taken, the chain itself must
  // show this account with this everyday key; validators refuse an output to a key no account has appointed.
  // A key Task Node held that the chain no longer shows is refused too, whichever lookup found the difference.
  if (isOptionDAddress(recipientAccount)) {
    if (storedPubkeyHex && storedPubkeyHex !== recipientPubkeyHex) throw recipientKeyNotOnChain(recipientAccount);
    const rpcClient = typeof rpc === "function" ? rpc : createFastPayL1RpcClient(env, { fetchImpl });
    if (rpcClient && resolutionSource !== "onchain_account_rpc") {
      const answer = await readRecipientAccount(rpcClient, recipientAccount);
      const onChainKey = extractOnchainAccountEverydayKey(answer, recipientAccount)?.everydayPubkeyHex || "";
      if (!onChainKey) throw noRecipientKeyError(answer, recipientAccount);
      if (onChainKey !== recipientPubkeyHex) throw recipientKeyNotOnChain(recipientAccount);
    }
  }

  const serviceXWingPublicKey = hexToBytesOrNull(
    row.service_xwing_public_key || row.serviceXWingPublicKey || env?.TASKNODE_FASTPAY_SERVICE_XWING_PUBLIC_KEY_HEX,
    XWING_PUBKEY_BYTES
  );

  return {
    recipientAccount,
    recipientPubkeyHex,
    recipientXWingPublicKey,
    serviceXWingPublicKey,
    keyEpoch: Number(keyEpoch || 0),
    linkedWallet,
    walletRelinkMismatch,
    resolutionSource,
  };
}

function fastpayDomainFromEnv(env = process.env, chainId = DEFAULT_FASTPAY_CHAIN_ID, { isOptionD = true } = {}) {
  const genesisHash = safeText(env?.TASKNODE_FASTPAY_GENESIS_HASH || env?.TASKNODE_L1_GENESIS_HASH || env?.POSTFIAT_GENESIS_HASH, 128).toLowerCase();
  const registryId = safeText(env?.TASKNODE_FASTPAY_REGISTRY_ID, 128).toLowerCase();
  const protocolVersion = Number(env?.TASKNODE_FASTPAY_PROTOCOL_VERSION || 1);
  if (!genesisHash || !registryId) return null;
  const defaultSchema = isOptionD ? OWNED_CERTIFICATE_DOMAIN_SCHEMA_V3 : OWNED_CERTIFICATE_DOMAIN_SCHEMA_V2;
  return {
    schema: safeText(env?.TASKNODE_FASTPAY_DOMAIN_SCHEMA || defaultSchema, 120),
    chain_id: chainId,
    genesis_hash: genesisHash,
    protocol_version: protocolVersion,
    registry_id: registryId,
  };
}

async function collectServerValidatorVotes({ rpc, validators, quorum, orderJson, signingBytes = null }) {
  const votes = [];
  const seen = new Set();
  const memberIds = new Set(validators.map((v) => v.validatorId));
  let remaining = validators.length;

  return new Promise((resolve, reject) => {
    let settled = false;
    const maybeFinish = () => {
      if (settled) return;
      if (votes.length >= quorum) {
        settled = true;
        resolve(votes.slice(0, quorum));
        return;
      }
      if (remaining === 0 || votes.length + remaining < quorum) {
        settled = true;
        reject(new Error(`fastpay_quorum_not_met:${votes.length}:${quorum}`));
      }
    };

    if (validators.length < quorum) {
      settled = true;
      reject(new Error(`fastpay_quorum_not_met:0:${quorum}`));
      return;
    }

    for (const validator of validators) {
      Promise.resolve()
        .then(() => rpc("owned_sign_v3", { validator_id: validator.validatorId, order_json: orderJson }))
        .then((vote) => {
          remaining -= 1;
          if (settled) return;
          const voterId = safeText(vote?.validator_id || validator.validatorId, 160);
          const sigHex = safeText(vote?.signature_hex, 16384).toLowerCase();
          if (
            voterId === validator.validatorId
            && memberIds.has(voterId)
            && verifyServerValidatorVoteSignature(sigHex, validator.publicKeyHex, signingBytes)
            && !seen.has(voterId)
          ) {
            seen.add(voterId);
            votes.push({ validator_id: voterId, signature_hex: sigHex });
          }
          maybeFinish();
        })
        .catch(() => {
          remaining -= 1;
          if (!settled) maybeFinish();
        });
    }
  });
}

export function createConfiguredFastPayDriver(env = process.env, db = null, overrides = {}) {
  if (!overrides.forceEnabled && !isFastPayPayoutsEnabled(env) && env?.TASKNODE_L1_ENABLED !== "true") {
    return null;
  }
  const payoutSigner = overrides.payoutSigner || loadFastPayPayoutSignerFromEnv(env);
  if (!payoutSigner) {
    if (overrides.requireConfigured) throw new Error("fastpay_payout_signer_not_configured");
    return null;
  }
  const chainId = safeText(overrides.chainId || env?.TASKNODE_FASTPAY_CHAIN_ID || configuredL1ChainId(env), 120);
  const store = overrides.store || (db || databaseEnabled() ? new PostgresFastPayPayoutStore({ pool: db || null }) : null);
  if (!store) {
    if (overrides.requireConfigured) throw new Error("fastpay_payout_store_not_configured");
    return null;
  }

  const rpc = overrides.rpc || createFastPayL1RpcClient(env, { fetchImpl: overrides.fetchImpl, WebSocketImpl: overrides.WebSocketImpl });
  const isOptionDSigner = (overrides.signatureAlgorithm ?? payoutSigner.algorithm) !== SIGNATURE_ALGORITHM.ML_DSA_65
    && payoutSigner.publicKey?.length !== ML_DSA_65_PUBLIC_KEY_BYTES;
  const fastpayDomain = overrides.fastpayDomain || fastpayDomainFromEnv(env, chainId, { isOptionD: isOptionDSigner });
  const fastpayRecoveryWindow = overrides.fastpayRecoveryWindow || (rpc
    ? async () => {
        const [committee, capabilities] = await Promise.all([
          fetchFastPayCommitteeFromRpc(rpc, {}),
          rpc("owned_recovery_capabilities", {}).catch(() => null),
        ]);
        const meta = resolveValidatedCommitteeMetadata(committee, capabilities, fastpayDomain);
        const capHeight = parseSafeNonNegativeInt(capabilities?.current_height ?? committee?.height);
        if (Number.isNaN(capHeight)) throw new Error("fastpay_recovery_height_invalid");
        let height = capHeight;
        if (height === null || height < 1) {
          const status = await rpc("status", {});
          height = parseSafeNonNegativeInt(status?.block_height ?? status?.height);
        }
        if (height === null || Number.isNaN(height) || height < 1) {
          throw new Error("fastpay_recovery_height_invalid");
        }

        const envEpoch = parseSafeNonNegativeInt(env?.TASKNODE_FASTPAY_COMMITTEE_EPOCH);
        if (Number.isNaN(envEpoch)) throw new Error("fastpay_committee_epoch_invalid");
        const committeeEpoch = meta.committeeEpoch ?? envEpoch ?? 1;
        if (!Number.isSafeInteger(committeeEpoch) || committeeEpoch < 1) {
          throw new Error("fastpay_committee_epoch_invalid");
        }

        const activationHeight = parseSafeNonNegativeInt(meta.policy?.activation_height);
        const committeeValidFrom = parseSafeNonNegativeInt(meta.innerCommittee?.valid_from_height);
        const committeeNewOrdersThrough = parseSafeNonNegativeInt(meta.innerCommittee?.new_orders_through_height);
        const maxValidity = parseSafeNonNegativeInt(meta.policy?.max_validity_blocks);
        const maxRecovery = parseSafeNonNegativeInt(meta.policy?.max_recovery_blocks);
        if (
          Number.isNaN(activationHeight)
          || Number.isNaN(committeeValidFrom)
          || Number.isNaN(committeeNewOrdersThrough)
          || Number.isNaN(maxValidity)
          || Number.isNaN(maxRecovery)
        ) {
          throw new Error("fastpay_recovery_policy_invalid");
        }
        if (
          (activationHeight !== null && height < activationHeight)
          || (committeeValidFrom !== null && height < committeeValidFrom)
          || (committeeNewOrdersThrough !== null && height > committeeNewOrdersThrough)
          || (maxRecovery !== null && maxRecovery < 1)
        ) {
          throw new Error("fastpay_recovery_window_outside_committee_bounds");
        }

        const envValidity = parseSafeNonNegativeInt(env?.TASKNODE_FASTPAY_VALIDITY_SPAN_BLOCKS);
        const envRecovery = parseSafeNonNegativeInt(env?.TASKNODE_FASTPAY_RECOVERY_SPAN_BLOCKS);
        if (Number.isNaN(envValidity) || Number.isNaN(envRecovery)) {
          throw new Error("fastpay_recovery_span_env_invalid");
        }

        const validitySpan = maxValidity !== null
          ? (envValidity !== null ? Math.min(maxValidity, envValidity) : maxValidity)
          : Math.min(10_000, Math.max(10, envValidity ?? 100));
        const recoverySpan = maxRecovery !== null
          ? (envRecovery !== null ? Math.min(maxRecovery, Math.max(1, envRecovery)) : maxRecovery)
          : Math.min(10_000, Math.max(10, envRecovery ?? 100));

        if (
          height > Number.MAX_SAFE_INTEGER - validitySpan
          || height + validitySpan > Number.MAX_SAFE_INTEGER - recoverySpan
        ) {
          throw new Error("fastpay_recovery_height_overflow");
        }

        return {
          committee_epoch: committeeEpoch,
          committee_size: meta.committeeSize,
          quorum: meta.quorum,
          valid_from_height: height,
          expires_at_height: height + validitySpan,
          recovery_closes_at_height: height + validitySpan + recoverySpan,
        };
      }
    : null);

  const submitFastPayOrder = overrides.submitFastPayOrder || (rpc
    ? async ({ orderHash, signedOrder }) => {
        const explicitMethod = safeText(env?.TASKNODE_FASTPAY_SUBMIT_RPC_METHOD, 120);
        if (explicitMethod && explicitMethod !== "owned_apply_v3" && explicitMethod !== "owned_sign_v3") {
          const res = await rpc(explicitMethod, { order_hash: orderHash, signed_order: signedOrder });
          return res && typeof res === "object" ? res : {};
        }
        const [committee, capabilities] = await Promise.all([
          fetchFastPayCommitteeFromRpc(rpc, {}),
          rpc("owned_recovery_capabilities", {}).catch(() => null),
        ]);
        const meta = resolveValidatedCommitteeMetadata(committee, capabilities, signedOrder?.order?.domain || fastpayDomain);
        if (meta.validators.length === 0) {
          throw new Error("fastpay_committee_validators_unavailable");
        }
        const orderEpoch = Number(signedOrder?.order?.recovery?.committee_epoch || 0);
        if (meta.committeeEpoch !== null && orderEpoch && meta.committeeEpoch !== orderEpoch) {
          throw new Error(`fastpay_committee_snapshot_epoch_changed:${orderEpoch}:${meta.committeeEpoch}`);
        }
        const wireOrder = {
          order: signedOrder.order,
          owner_pubkey_hex: signedOrder.owner_pubkey_hex,
          owner_signature_hex: signedOrder.owner_signature_hex,
        };
        const orderJson = JSON.stringify(wireOrder);
        const signingBytes = ownedTransferV3SigningBytes(signedOrder.order);
        const votes = await collectServerValidatorVotes({
          rpc,
          validators: meta.validators,
          quorum: meta.quorum,
          orderJson,
          signingBytes,
        });
        const certificate = {
          ...wireOrder,
          votes,
        };
        const computedCertDigest = fastpayTransferCertificateDigestV3(certificate);
        const certJson = JSON.stringify(certificate);
        const fullCertBytes = Buffer.byteLength(certJson);
        if (fullCertBytes > MAX_CERT_JSON_BYTES) throw new Error("fastpay_certificate_too_large");
        const minimum = fastpayMinimumFeeAtoms({
          weightBytes: signingBytes.length, fullCertBytes,
          inputsConsumed: wireOrder.order.inputs.length, outputsCreated: wireOrder.order.outputs.length,
          committeeSize: meta.committeeSize, quorum: votes.length,
        });
        if (BigInt(wireOrder.order.fee) < minimum) throw new Error("fastpay_certificate_exceeds_signed_fee");
        const applyRes = await rpc("owned_apply_v3", { cert_json: certJson });
        if (
          !applyRes
          || typeof applyRes !== "object"
          || applyRes.certificate_final !== true
          || applyRes.applied === false
          || applyRes.ok === false
        ) {
          throw new Error("fastpay_apply_not_finalized");
        }
        // Accept both wallet-proxy 64-hex SHA-256 certificate_id and 96-hex SHA3-384 certificate_digest,
        // validating every supplied digest independently against computedCertDigest.
        const rawCertificateId = safeText(applyRes.certificate_id || applyRes.certificateId, 128).toLowerCase();
        if (rawCertificateId && !isCertificateIdHex(rawCertificateId)) {
          throw new Error("fastpay_apply_invalid_certificate_id");
        }
        const explicitDigestRaw = safeText(applyRes.certificate_digest || applyRes.certificateDigest, 128).toLowerCase();
        if (explicitDigestRaw && !normalizeCertificateDigest(explicitDigestRaw)) {
          throw new Error("fastpay_apply_invalid_certificate_digest");
        }
        const suppliedDigests = [];
        if (explicitDigestRaw) suppliedDigests.push(explicitDigestRaw);
        if (isLowerHexOfLength(rawCertificateId, 96)) suppliedDigests.push(rawCertificateId);
        if (Array.isArray(applyRes.apply_acknowledgements)) {
          for (const ack of applyRes.apply_acknowledgements) {
            const ackDigestRaw = safeText(ack?.certificate_digest || ack?.certificateDigest, 128).toLowerCase();
            if (!ackDigestRaw) continue;
            if (!normalizeCertificateDigest(ackDigestRaw)) {
              throw new Error("fastpay_apply_invalid_certificate_digest");
            }
            suppliedDigests.push(ackDigestRaw);
          }
        }
        for (const candidateDigest of suppliedDigests) {
          if (candidateDigest !== computedCertDigest) {
            throw new Error("fastpay_apply_certificate_digest_mismatch");
          }
        }
        if (suppliedDigests.length === 0 && !isCertificateIdHex(rawCertificateId)) {
          throw new Error("fastpay_apply_missing_certificate_digest");
        }
        const certificateDigest = computedCertDigest;
        return {
          ...applyRes,
          orderHash,
          certificate,
          certificateDigest,
          ...(rawCertificateId ? { certificateId: rawCertificateId } : {}),
          committee: meta,
          blockHeight: Number(applyRes.block_height || applyRes.blockHeight || 0),
        };
      }
    : null);

  if (!submitFastPayOrder) {
    if (overrides.requireConfigured) throw new Error("fastpay_l1_rpc_not_configured");
    return null;
  }

  const queryFastPayOrder = overrides.queryFastPayOrder || (rpc
    ? (orderHash, opts = {}) => queryL1FastPayOrderStatus({
        orderHash,
        lockId: opts?.lockId || "",
        expectedDomain: opts?.expectedDomain || fastpayDomain || null,
        committeeEpoch: opts?.committeeEpoch ?? null,
        rpc,
        env,
      })
    : null);

  const verifyFastPayCertificate = overrides.verifyFastPayCertificate || (async (args = {}) => {
    const orderEpoch = Number(args.certificate?.order?.recovery?.committee_epoch || args.order?.recovery?.committee_epoch || 0) || null;
    // When trusted RPC is configured, ALWAYS fetch the epoch-matched committee from RPC and fail closed
    // if unavailable (never fall back to an untrusted caller-supplied roster).
    const committee = rpc
      ? await fetchFastPayCommitteeFromRpc(rpc, orderEpoch ? { epoch: orderEpoch } : {}).catch(() => null)
      : (args.committee || null);
    return verifyOptionDFastPayCertificate({
      ...args,
      committee,
      expectedDomain: args.expectedDomain || fastpayDomain || null,
    });
  });
  const serviceXWingPublicKey = hexToBytesOrNull(
    overrides.serviceXWingPublicKey || env?.TASKNODE_FASTPAY_SERVICE_XWING_PUBLIC_KEY_HEX,
    XWING_PUBKEY_BYTES
  );
  const pinEnvelope = overrides.pinEnvelope || ((args) => pinFastPayEnvelopeRawCidv1({ ...args, env, fetchImpl: overrides.fetchImpl || fetch }));

  const listPayoutObjects = overrides.listPayoutObjects || (rpc && isOptionDSigner
    ? async () => {
        const rows = await fetchOwnedObjectsPaged(rpc, { owner_public_key_hex: payoutSigner.publicKeyHex },
          { maxPages: 256, requireAll: true });
        const objects = [];
        for (const row of rows) {
          const objectId = typeof row?.id === "string" ? row.id : "";
          const version = typeof row?.version === "number" ? row.version : NaN;
          const value = typeof row?.value === "number" ? row.value : NaN;
          if (row?.asset !== "PFT" || !/^[0-9a-f]{64}$/.test(objectId) || !Number.isSafeInteger(version) || version < 0
              || !Number.isSafeInteger(value) || value <= 0) continue;
          objects.push({ objectId, version, valueAtoms: BigInt(value), nonce: 0 });
        }
        return objects;
      }
    : null);

  const driver = createFastPayPayoutDriver({
    chainId,
    store,
    payoutSigner,
    payoutAccount: overrides.payoutAccount || payoutSigner.account || safeText(env?.TASKNODE_FASTPAY_PAYOUT_ACCOUNT, 120),
    keyEpoch: overrides.keyEpoch ?? payoutSigner.keyEpoch,
    signatureAlgorithm: overrides.signatureAlgorithm ?? payoutSigner.algorithm,
    serviceXWingPublicKey,
    fastpayDomain,
    fastpayRecoveryWindow,
    listPayoutObjects,
    submitFastPayOrder,
    queryFastPayOrder,
    verifyFastPayCertificate,
    verifyFastPayLockCancellation: overrides.verifyFastPayLockCancellation || null,
    submitConsensusFallback: overrides.submitConsensusFallback || null,
    pinEnvelope,
    signOwnedTransferOrder: overrides.signOwnedTransferOrder || null,
    // What became of a stored order the chain never anchored: read from the chain, never assumed from time alone.
    readOrderFate: overrides.readOrderFate || (rpc && listPayoutObjects
      ? (persisted) => readStoredOrderFate({ persisted, rpc, listPayoutObjects })
      : null),
    env,
  });
  return {
    ...driver,
    rpc: rpc || null,
  };
}

export function isValidHexDigest(value = "", length = 96) {
  const clean = safeText(value, length + 8);
  return clean.length === length && isHexString(clean);
}
