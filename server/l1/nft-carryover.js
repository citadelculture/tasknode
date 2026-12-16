import { createHash } from "node:crypto";
import { ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import rippleKeypairs from "ripple-keypairs";
import {
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BYTES,
  addressFromPublicKey,
  isLegacyL1Address,
  isOptionDAddress,
} from "./message-protocol.js";
import {
  NFT_MIGRATED_SERIAL_BIT,
  computeL1NftId,
  computeMigratedSerial,
} from "./nft-protocol.js";
import {
  DEFAULT_L1_CHAIN_ID,
  DEFAULT_OFFICIAL_COLLECTION_ID,
  LEGACY_SOURCE_CHAIN,
} from "./nft-inventory.js";

export const OWNER_MAP_SCHEMA = "pf.nft.owner_map.v1";
export const CARRYOVER_MANIFEST_SCHEMA = "pf.nft.carryover_manifest.v1";
export const OWNER_MAP_ATTESTATION_DOMAIN = "postfiat.nft.owner_map.v1";
export { CHAIN_ID as POSTFIAT_TESTNET_1_CHAIN_ID, GENESIS_HASH as POSTFIAT_TESTNET_1_GENESIS_HASH } from "../../shared/l1-domain.js";

const OFFICIAL_POLICY = Object.freeze({
  flags: 1,
  collectionFlags: 0,
  issuerTransferFee: 0,
  transferable: true,
  issuerBurnable: false,
});

function safeText(value = "", max = 2000) {
  return String(value ?? "").trim().slice(0, max);
}

function isHexOfLength(value, hexLen) {
  return typeof value === "string" && value.length === hexLen && /^[0-9a-fA-F]+$/.test(value);
}

function isClassicXrplAddress(value) {
  return typeof value === "string" && /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(value);
}

export function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    const pairs = keys
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${pairs.join(",")}}`;
  }
  return JSON.stringify(value);
}

export function ownerMapAttestationBytes({
  targetChainId = DEFAULT_L1_CHAIN_ID,
  oldOwner,
  devnet2Owner,
  testnet1Owner,
} = {}) {
  const parts = [
    OWNER_MAP_ATTESTATION_DOMAIN,
    safeText(targetChainId, 128),
    safeText(oldOwner, 128),
    safeText(devnet2Owner, 128),
    safeText(testnet1Owner, 128),
  ];
  return Buffer.from(parts.join("\0"), "utf8");
}

function normalizeResolvedEverydayKey(resolved) {
  if (!resolved) return { publicKeyHex: "", epoch: 0 };
  if (typeof resolved === "string") return { publicKeyHex: resolved.trim().toLowerCase(), epoch: 1 };
  if (resolved instanceof Uint8Array) return { publicKeyHex: Buffer.from(resolved).toString("hex"), epoch: 1 };
  const rawHex = resolved.publicKeyHex || resolved.public_key_hex || resolved.public_hex || "";
  const publicKeyHex = rawHex
    ? String(rawHex).trim().toLowerCase()
    : resolved.publicKey instanceof Uint8Array
      ? Buffer.from(resolved.publicKey).toString("hex")
      : "";
  const epoch = Number(resolved.epoch ?? resolved.keyEpoch ?? resolved.root_authority?.epoch ?? 1);
  return { publicKeyHex, epoch };
}

export async function verifyOwnerMappingProofs(
  entry,
  { targetChainId = DEFAULT_L1_CHAIN_ID, resolveEverydayKey = null } = {}
) {
  const message = ownerMapAttestationBytes({
    targetChainId,
    oldOwner: entry.oldOwner,
    devnet2Owner: entry.devnet2Owner,
    testnet1Owner: entry.testnet1Owner,
  });

  // 1. Verify oldOwnerProof (XRPL secp256k1/ed25519 OR devnet-2 ML-DSA-65).
  const oldProof = entry.oldOwnerProof;
  if (!oldProof || typeof oldProof !== "object") {
    return { ok: false, reason: "old_owner_proof_missing" };
  }
  const oldAlg = safeText(oldProof.algorithm, 40).toLowerCase();
  if (oldAlg === "secp256k1" || oldAlg === "ed25519") {
    const pubHex = safeText(oldProof.publicKey || oldProof.publicKeyHex, 256).toUpperCase();
    const sigHex = safeText(oldProof.signature || oldProof.signatureHex, 512).toUpperCase();
    if (!pubHex || !sigHex) return { ok: false, reason: "old_owner_proof_incomplete" };
    try {
      const derived = rippleKeypairs.deriveAddress(pubHex);
      if (derived !== entry.oldOwner) return { ok: false, reason: "old_owner_proof_address_mismatch" };
      const valid = rippleKeypairs.verify(message.toString("hex").toUpperCase(), sigHex, pubHex);
      if (!valid) return { ok: false, reason: "old_owner_proof_signature_invalid" };
    } catch {
      return { ok: false, reason: "old_owner_proof_verify_error" };
    }
  } else if (oldAlg === "ml-dsa-65" || oldAlg === "ml_dsa_65") {
    const pubHex = safeText(oldProof.publicKeyHex || oldProof.publicKey, 10000).toLowerCase();
    const sigHex = safeText(oldProof.signatureHex || oldProof.signature, 16000).toLowerCase();
    if (!isHexOfLength(pubHex, ML_DSA_65_PUBLIC_KEY_BYTES * 2) || !isHexOfLength(sigHex, ML_DSA_65_SIGNATURE_BYTES * 2)) {
      return { ok: false, reason: "old_owner_ml_dsa_65_length_invalid" };
    }
    const pub = Buffer.from(pubHex, "hex");
    if (addressFromPublicKey(pub) !== entry.devnet2Owner) {
      return { ok: false, reason: "old_owner_devnet2_address_mismatch" };
    }
    let valid = false;
    try { valid = ml_dsa65.verify(Buffer.from(sigHex, "hex"), message, pub); } catch { valid = false; }
    if (!valid) return { ok: false, reason: "old_owner_ml_dsa_65_signature_invalid" };
  } else {
    return { ok: false, reason: `old_owner_proof_unsupported_algorithm:${oldAlg || "none"}` };
  }

  // 2. Verify testnet1EverydayProof (Option D ML-DSA-87 + epoch >= 1 + optional on-chain resolution).
  const newProof = entry.testnet1EverydayProof;
  if (!newProof || typeof newProof !== "object") {
    return { ok: false, reason: "testnet1_everyday_proof_missing" };
  }
  const newAlg = safeText(newProof.algorithm, 40).toUpperCase();
  if (newAlg !== "ML-DSA-87" && newAlg !== "ML_DSA_87") {
    return { ok: false, reason: `testnet1_everyday_proof_unsupported_algorithm:${newAlg || "none"}` };
  }
  const keyEpoch = Number(newProof.keyEpoch ?? newProof.epoch ?? 0);
  if (!Number.isInteger(keyEpoch) || keyEpoch < 1) {
    return { ok: false, reason: "testnet1_everyday_key_epoch_invalid" };
  }
  const pubHex = safeText(newProof.publicKeyHex, 10000).toLowerCase();
  const sigHex = safeText(newProof.signatureHex, 20000).toLowerCase();
  if (!isHexOfLength(pubHex, ML_DSA_87_PUBLIC_KEY_BYTES * 2) || !isHexOfLength(sigHex, ML_DSA_87_SIGNATURE_BYTES * 2)) {
    return { ok: false, reason: "testnet1_everyday_proof_length_invalid" };
  }
  if (typeof resolveEverydayKey === "function") {
    const resolved = normalizeResolvedEverydayKey(await resolveEverydayKey(entry.testnet1Owner));
    if (!resolved.publicKeyHex) return { ok: false, reason: "testnet1_everyday_key_not_appointed" };
    if (resolved.epoch < 1 || resolved.epoch !== keyEpoch) return { ok: false, reason: "testnet1_everyday_key_epoch_mismatch" };
    if (resolved.publicKeyHex !== pubHex) return { ok: false, reason: "testnet1_everyday_key_onchain_mismatch" };
  }
  let valid = false;
  try { valid = ml_dsa87.verify(Buffer.from(sigHex, "hex"), message, Buffer.from(pubHex, "hex")); } catch { valid = false; }
  if (!valid) return { ok: false, reason: "testnet1_everyday_signature_invalid" };

  return { ok: true, keyEpoch, everydayPublicKeyHex: pubHex };
}

export async function validateOwnerMap(
  ownerMap,
  {
    targetChainId = DEFAULT_L1_CHAIN_ID,
    requiredOwners = [],
    verifyProofs = true,
    allowUnsignedPlaceholders = false,
    resolveEverydayKey = null,
  } = {}
) {
  const errors = [];
  if (!ownerMap || typeof ownerMap !== "object") {
    return { ok: false, errors: ["owner_map_missing"], byOldOwner: new Map(), entries: [], proofsVerified: false };
  }
  if (ownerMap.schema !== OWNER_MAP_SCHEMA) {
    errors.push(`owner_map_schema_invalid:${ownerMap.schema || "missing"}`);
  }
  if (ownerMap.targetChainId !== targetChainId) {
    errors.push(`owner_map_chain_mismatch:${ownerMap.targetChainId || "missing"}!=${targetChainId}`);
  }
  const mappings = Array.isArray(ownerMap.mappings) ? ownerMap.mappings : [];
  if (!mappings.length) errors.push("owner_map_empty");

  const byOldOwner = new Map();
  const seenDevnet2 = new Set();
  const entries = [];
  let allProofsVerified = mappings.length > 0;

  for (let i = 0; i < mappings.length; i += 1) {
    const row = mappings[i] || {};
    const oldOwner = safeText(row.oldOwner, 120);
    const devnet2Owner = safeText(row.devnet2Owner, 120).toLowerCase();
    const testnet1Owner = safeText(row.testnet1Owner, 120).toLowerCase();
    const isPlaceholder = Boolean(row.placeholder);

    if (!isClassicXrplAddress(oldOwner)) errors.push(`mapping[${i}]:invalid_old_owner:${oldOwner}`);
    if (!isLegacyL1Address(devnet2Owner)) errors.push(`mapping[${i}]:invalid_devnet2_owner:${devnet2Owner}`);
    if (!isOptionDAddress(testnet1Owner)) errors.push(`mapping[${i}]:invalid_testnet1_owner:${testnet1Owner}`);
    if (byOldOwner.has(oldOwner)) errors.push(`mapping[${i}]:duplicate_old_owner:${oldOwner}`);
    if (seenDevnet2.has(devnet2Owner)) errors.push(`mapping[${i}]:duplicate_devnet2_owner:${devnet2Owner}`);

    let proofStatus = "unverified";
    if (isPlaceholder) {
      allProofsVerified = false;
      proofStatus = "unsigned_placeholder";
      if (!allowUnsignedPlaceholders) {
        errors.push(`mapping[${i}]:unsigned_placeholder_forbidden:${oldOwner}`);
      }
    } else if (verifyProofs) {
      const proof = await verifyOwnerMappingProofs(
        { ...row, oldOwner, devnet2Owner, testnet1Owner },
        { targetChainId, resolveEverydayKey }
      );
      if (!proof.ok) {
        allProofsVerified = false;
        proofStatus = `invalid:${proof.reason}`;
        errors.push(`mapping[${i}]:${proof.reason}:${oldOwner}`);
      } else {
        proofStatus = "verified";
      }
    } else {
      allProofsVerified = false;
      proofStatus = "skipped_verification";
    }

    const normalized = {
      oldOwner,
      devnet2Owner,
      testnet1Owner,
      proofStatus,
      placeholder: isPlaceholder,
      keyEpoch: Number(row.testnet1EverydayProof?.keyEpoch || 0),
    };
    byOldOwner.set(oldOwner, normalized);
    seenDevnet2.add(devnet2Owner);
    entries.push(normalized);
  }

  for (const req of requiredOwners) {
    const oldOwner = typeof req === "string" ? req : req.oldOwner;
    const expectedDevnet2 = typeof req === "object" && req.devnet2Owner ? String(req.devnet2Owner).toLowerCase() : "";
    const match = byOldOwner.get(oldOwner);
    if (!match) {
      errors.push(`missing_owner_mapping:${oldOwner}`);
    } else if (expectedDevnet2 && match.devnet2Owner !== expectedDevnet2) {
      errors.push(`owner_mapping_devnet2_mismatch:${oldOwner}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    byOldOwner,
    entries,
    proofsVerified: allProofsVerified && errors.length === 0,
  };
}

export function buildPlaceholderOwnerMap(sourceLedger, { targetChainId = DEFAULT_L1_CHAIN_ID } = {}) {
  const items = Object.values(sourceLedger?.items || {});
  const pairs = new Map();
  for (const item of items) {
    const oldOwner = safeText(item?.oldOwner, 120);
    const devnet2Owner = safeText(item?.newOwnerAccount, 120).toLowerCase();
    if (oldOwner && !pairs.has(oldOwner)) pairs.set(oldOwner, devnet2Owner);
  }
  const mappings = [...pairs.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([oldOwner, devnet2Owner]) => {
      const placeholderHash = createHash("sha256")
        .update(`postfiat.carryover.dryrun.placeholder.v1\0${targetChainId}\0${oldOwner}\0${devnet2Owner}`, "utf8")
        .digest("hex");
      return {
        oldOwner,
        devnet2Owner,
        testnet1Owner: `pf${placeholderHash}`,
        placeholder: true,
        oldOwnerProof: null,
        testnet1EverydayProof: null,
      };
    });
  return {
    schema: OWNER_MAP_SCHEMA,
    targetChainId,
    placeholderDryRunOnly: true,
    mappings,
  };
}

export async function buildCarryoverManifest({
  sourceLedger,
  ownerMap,
  targetChainId = DEFAULT_L1_CHAIN_ID,
  targetCollectionId = DEFAULT_OFFICIAL_COLLECTION_ID,
  migrationIssuerAccount,
  hydrationRecords = {},
  allowUnsignedPlaceholders = false,
  verifyProofs = true,
  resolveEverydayKey = null,
} = {}) {
  const errors = [];
  if (!sourceLedger || sourceLedger.schema !== "postfiat-nft-migration-ledger-v1") {
    errors.push(`invalid_source_ledger_schema:${sourceLedger?.schema || "missing"}`);
  }
  if (!isOptionDAddress(migrationIssuerAccount)) {
    errors.push(`invalid_option_d_migration_issuer:${migrationIssuerAccount || "missing"}`);
  }

  const rawItems = Object.entries(sourceLedger?.items || {}).sort(([a], [b]) => a.localeCompare(b));
  const usedSerials = sourceLedger?.used_nft_serials || {};
  const requiredOwnersMap = new Map();
  for (const [, item] of rawItems) {
    const oldOwner = safeText(item?.oldOwner, 120);
    const devnet2Owner = safeText(item?.newOwnerAccount, 120).toLowerCase();
    if (oldOwner && !requiredOwnersMap.has(oldOwner)) {
      requiredOwnersMap.set(oldOwner, { oldOwner, devnet2Owner });
    }
  }
  const requiredOwners = [...requiredOwnersMap.values()].sort((a, b) => a.oldOwner.localeCompare(b.oldOwner));

  const mapCheck = await validateOwnerMap(ownerMap, {
    targetChainId,
    requiredOwners,
    verifyProofs,
    allowUnsignedPlaceholders,
    resolveEverydayKey,
  });
  errors.push(...mapCheck.errors);

  const items = [];
  const perOwner = new Map();
  let mintedCarryoverCount = 0;
  let pendingBurnedCarryoverCount = 0;
  let hydratedCount = 0;
  let needsHydrationCount = 0;
  const seenTargetNftIds = new Set();

  for (const [key, item] of rawItems) {
    const nftokenId = safeText(item?.nftokenId || key, 120).toUpperCase();
    if (nftokenId !== key.toUpperCase() || !isHexOfLength(nftokenId, 64)) {
      errors.push(`item:${key}:invalid_nftoken_id`);
      continue;
    }
    const sourceChain = safeText(item.sourceChain || LEGACY_SOURCE_CHAIN, 80);
    const oldOwner = safeText(item.oldOwner, 120);
    const devnet2Owner = safeText(item.newOwnerAccount, 120).toLowerCase();
    const mapping = mapCheck.byOldOwner.get(oldOwner);

    const recomputedSerial = computeMigratedSerial(sourceChain, nftokenId);
    if ((recomputedSerial & NFT_MIGRATED_SERIAL_BIT) === 0n) {
      errors.push(`item:${nftokenId}:serial_bit_63_unset`);
    }
    if (String(item.migratedSerial || "") !== recomputedSerial.toString()) {
      errors.push(`item:${nftokenId}:migrated_serial_mismatch:${item.migratedSerial}!=${recomputedSerial.toString()}`);
    }

    if (!safeText(item.claimCid, 160) || !isHexOfLength(String(item.claimHashHex || ""), 64)) {
      errors.push(`item:${nftokenId}:missing_claim_cid_or_hash`);
    }
    if (!safeText(item.claimCidBinHex, 160) || !(Number(item.claimByteLength) > 0)) {
      errors.push(`item:${nftokenId}:missing_claim_cid_bin_or_length`);
    }

    const status = safeText(item.status, 64);
    const hydration = hydrationRecords[nftokenId] || hydrationRecords[nftokenId.toLowerCase()] || null;
    let carryoverKind = "";
    let needsHydration = false;
    let confirmedBurnedOnOldChain = false;

    if (status === "minted") {
      carryoverKind = "devnet2_minted";
      mintedCarryoverCount += 1;
      confirmedBurnedOnOldChain = true;
      if (item.burnValidated !== true || !isHexOfLength(String(item.burnTxHash || ""), 64) || !(Number(item.burnLedgerIndex) > 0)) {
        errors.push(`item:${nftokenId}:invalid_burn_provenance`);
      }
      if (!safeText(item.metadataCid, 160) || safeText(item.metadataUri, 256) !== `ipfs://${safeText(item.metadataCid, 160)}`) {
        errors.push(`item:${nftokenId}:invalid_metadata_cid_or_uri`);
      }
      if (!isHexOfLength(String(item.metadataHash || ""), 96)) {
        errors.push(`item:${nftokenId}:invalid_metadata_hash`);
      }
      if (!isHexOfLength(String(item.imageDigestHex || ""), 96)) {
        errors.push(`item:${nftokenId}:invalid_image_digest_hex`);
      }
      const priorNftKey = safeText(item.targetNftId, 128).toLowerCase();
      if (!priorNftKey || !usedSerials[priorNftKey]) {
        errors.push(`item:${nftokenId}:missing_prior_used_serial_tombstone`);
      }
    } else if (status === "claim_signed_and_pinned") {
      carryoverKind = "burned_pending_mint";
      pendingBurnedCarryoverCount += 1;
      const hasHydration = Boolean(
        hydration &&
        safeText(hydration.imageCid, 160) &&
        safeText(hydration.title, 160) &&
        hydration.confirmedBurnedOnOldChain === true
      );
      if (hasHydration) {
        hydratedCount += 1;
        confirmedBurnedOnOldChain = true;
      } else {
        needsHydration = true;
        needsHydrationCount += 1;
      }
    } else {
      errors.push(`item:${nftokenId}:unsupported_source_status:${status}`);
      continue;
    }

    const targetNftId = isOptionDAddress(migrationIssuerAccount)
      ? computeL1NftId({
          chainId: targetChainId,
          issuer: migrationIssuerAccount,
          collectionId: targetCollectionId,
          serial: recomputedSerial,
        })
      : "";
    if (targetNftId) {
      if (seenTargetNftIds.has(targetNftId)) errors.push(`item:${nftokenId}:duplicate_target_nft_id`);
      seenTargetNftIds.add(targetNftId);
    }

    const priorProvenance = {
      prior_chain_id: safeText(item.targetChainId, 80),
      prior_nft_id: safeText(item.targetNftId, 128).toLowerCase(),
      prior_owner_devnet2: devnet2Owner,
      ...(item.mintTxHash ? { prior_mint_tx_hash: safeText(item.mintTxHash, 128) } : {}),
      ...(Number(item.mintedHeight) > 0 ? { prior_minted_height: String(Number(item.mintedHeight)) } : {}),
      ...(item.metadataCid ? { prior_metadata_cid: safeText(item.metadataCid, 160) } : {}),
      ...(item.metadataHash ? { prior_metadata_hash: safeText(item.metadataHash, 128).toLowerCase() } : {}),
    };

    const record = {
      nftokenId,
      sourceChain,
      carryoverKind,
      sourceStatus: status,
      oldOwner,
      devnet2Owner,
      testnet1Owner: mapping?.testnet1Owner || "",
      ownerProofStatus: mapping?.proofStatus || "missing",
      targetChainId,
      targetCollectionId,
      migrationIssuerAccount,
      migratedSerial: recomputedSerial.toString(),
      targetNftId,
      claimCid: safeText(item.claimCid, 160),
      claimCidBinHex: safeText(item.claimCidBinHex, 160).toLowerCase(),
      claimByteLength: Number(item.claimByteLength || 0),
      claimHashHex: safeText(item.claimHashHex, 128).toLowerCase(),
      burnTxHash: safeText(item.burnTxHash || hydration?.burnTxHash || "", 128).toUpperCase(),
      burnLedgerIndex: Number(item.burnLedgerIndex || hydration?.burnLedgerIndex || 0),
      confirmedBurnedOnOldChain,
      imageDigestHex: safeText(item.imageDigestHex || hydration?.imageDigestHex || "", 128).toLowerCase(),
      priorMetadataCid: safeText(item.metadataCid, 160),
      priorMetadataUri: safeText(item.metadataUri, 256),
      priorMetadataHash: safeText(item.metadataHash, 128).toLowerCase(),
      hydration: hydration
        ? {
            title: safeText(hydration.title, 160),
            description: safeText(hydration.description, 600),
            imageCid: safeText(hydration.imageCid, 160),
            originalUri: safeText(hydration.originalUri, 300),
            attributes: Array.isArray(hydration.attributes) ? hydration.attributes : [],
          }
        : null,
      needsHydration,
      extensions: priorProvenance,
      policy: OFFICIAL_POLICY,
    };
    items.push(record);

    const ownerSummary = perOwner.get(oldOwner) || {
      oldOwner,
      devnet2Owner,
      testnet1Owner: mapping?.testnet1Owner || "",
      proofStatus: mapping?.proofStatus || "missing",
      mintedCount: 0,
      pendingBurnedCount: 0,
      totalCount: 0,
    };
    if (carryoverKind === "devnet2_minted") ownerSummary.mintedCount += 1;
    else ownerSummary.pendingBurnedCount += 1;
    ownerSummary.totalCount += 1;
    perOwner.set(oldOwner, ownerSummary);
  }

  const ownerSummaries = [...perOwner.values()].sort((a, b) => a.oldOwner.localeCompare(b.oldOwner));
  const summary = {
    totalItems: items.length,
    mintedCarryoverCount,
    pendingBurnedCarryoverCount,
    sourceUsedSerialsCount: Object.keys(usedSerials).length,
    ownerCount: ownerSummaries.length,
    hydratedCount,
    needsHydrationCount,
    proofsVerified: mapCheck.proofsVerified,
    readyForLiveExecution: errors.length === 0 && mapCheck.proofsVerified && needsHydrationCount === 0,
  };

  const manifestCore = {
    schema: CARRYOVER_MANIFEST_SCHEMA,
    sourceLedgerSchema: sourceLedger?.schema || "",
    sourceLedgerUpdatedAt: sourceLedger?.updatedAt || null,
    targetChainId,
    targetCollectionId,
    migrationIssuerAccount,
    policy: OFFICIAL_POLICY,
    summary,
    owners: ownerSummaries,
    items,
  };
  const manifestDigestSha256 = createHash("sha256").update(canonicalJson(manifestCore), "utf8").digest("hex");

  return {
    ok: errors.length === 0,
    errors,
    manifest: {
      ...manifestCore,
      manifestDigestSha256,
    },
  };
}
