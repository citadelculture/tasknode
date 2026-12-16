// Derives a postfiatl1v2 ML-DSA-65 account from a 24-word Task Node seed, the same way the
// Mac app and the wallet SDK do (unified BIP-39 KDF v1). Pure JavaScript: runs in the browser
// and in Node. The same 24 words therefore give one old-chain wallet and one new-chain account.
import { CHAIN_ID as L1_OPTION_D_CHAIN_ID } from "./l1-domain.js";
import { mnemonicToSeedSync } from "@scure/bip39";
import { sha3_384 } from "@noble/hashes/sha3.js";
import { ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";

export const L1_DEFAULT_CHAIN_ID = "postfiat-wan-devnet-2";
export { L1_OPTION_D_CHAIN_ID };
const MASTER_SEED_DOMAIN = "postfiat.wallet.bip39.master_seed.v1";
const MASTER_SEED_PROFILE = "postfiat-controlled-testnet-v1";
const MASTER_SEED_PATH = "m/44'/1'/0'/0/0";
const WALLET_SEED_DOMAIN = "postfiat.wallet.seed.v1";
const ADDRESS_DOMAIN = "postfiat.address.v1";
const OPTION_D_ROOT_DOMAIN = "postfiat.option_d.root_address.v1";
const LOWER_HEX = "0123456789abcdef";

const encoder = new TextEncoder();

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function domainHash(domain, payloadBytes) {
  const d = encoder.encode(domain);
  const buf = new Uint8Array(d.length + 1 + payloadBytes.length);
  buf.set(d, 0);
  buf.set(payloadBytes, d.length + 1);
  return sha3_384(buf);
}

export function normalizeSeedPhrase(mnemonic) {
  return String(mnemonic || "").trim().toLowerCase().split(/\s+/).join(" ").normalize("NFKD");
}

export function deriveL1MasterSeedHex(mnemonic) {
  const seed64 = mnemonicToSeedSync(normalizeSeedPhrase(mnemonic), "");
  const payload = encoder.encode(JSON.stringify([toHex(seed64), L1_DEFAULT_CHAIN_ID, MASTER_SEED_PROFILE, MASTER_SEED_PATH, 0, 0]));
  return toHex(domainHash(MASTER_SEED_DOMAIN, payload).slice(0, 32));
}

export function l1AddressFromPublicKey(publicKey) {
  return `pf${toHex(domainHash(ADDRESS_DOMAIN, publicKey).slice(0, 20))}`;
}

// Returns { account, publicKey, secretKey }. The secret key stays with the caller.
export function deriveL1AccountFromMasterSeed(masterSeedHex, { chainId = L1_DEFAULT_CHAIN_ID, accountIndex = 0 } = {}) {
  const payload = encoder.encode(JSON.stringify([WALLET_SEED_DOMAIN, "ML-DSA-65", chainId, accountIndex, "transparent-spend", masterSeedHex]));
  const keys = ml_dsa65.keygen(domainHash(WALLET_SEED_DOMAIN, payload).slice(0, 32));
  return { account: l1AddressFromPublicKey(keys.publicKey), publicKey: keys.publicKey, secretKey: keys.secretKey };
}

export function deriveL1AccountFromSeedPhrase(mnemonic, options = {}) {
  return deriveL1AccountFromMasterSeed(deriveL1MasterSeedHex(mnemonic), options);
}

export function signL1Bytes(secretKey, bytes) {
  return ml_dsa65.sign(bytes, secretKey);
}

export function isOptionDAddress(value) {
  if (typeof value !== "string" || value.length !== 66 || !value.startsWith("pf")) return false;
  for (let i = 2; i < value.length; i += 1) {
    if (!LOWER_HEX.includes(value[i])) return false;
  }
  return true;
}

function fromHexBytes(hex) {
  const clean = String(hex || "").trim().toLowerCase();
  if (!clean || clean.length % 2 !== 0) return new Uint8Array(0);
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function deriveOptionDEverydayKeyFromSeed(seed32Bytes, { account = "" } = {}) {
  const seed = seed32Bytes instanceof Uint8Array ? seed32Bytes : Uint8Array.from(seed32Bytes || []);
  if (seed.length !== 32) throw new Error("Option D everyday key seed must be 32 bytes");
  const keys = ml_dsa87.keygen(seed);
  const cleanAccount = String(account || "").trim().toLowerCase();
  return {
    account: cleanAccount,
    publicKey: keys.publicKey,
    secretKey: keys.secretKey,
    algorithm: "ML-DSA-87",
  };
}

export function deriveOptionDAccountFromEverydayBackup(everydayBackupJson, newOwnerAccount = "") {
  const parsed = typeof everydayBackupJson === "string" ? JSON.parse(everydayBackupJson) : everydayBackupJson;
  const seed = Array.isArray(parsed?.seed)
    ? Uint8Array.from(parsed.seed)
    : typeof parsed?.seed_hex === "string"
      ? fromHexBytes(parsed.seed_hex)
      : null;
  if (!seed || seed.length !== 32) throw new Error("Option D everyday backup seed is unavailable");
  const account = String(newOwnerAccount || parsed?.root_address || parsed?.rootAddress || parsed?.address || "").trim().toLowerCase();
  if (!isOptionDAddress(account)) throw new Error("Option D pf<64-hex> destination account is required");
  const derived = deriveOptionDEverydayKeyFromSeed(seed, { account });
  const expectedPubHex = String(parsed?.public_hex || parsed?.public_key_hex || "").trim().toLowerCase();
  if (expectedPubHex && toHex(derived.publicKey) !== expectedPubHex) {
    throw new Error("Derived ML-DSA-87 everyday public key did not match backup");
  }
  return derived;
}

export function deriveOptionDAccountFromSeedPhrase(
  mnemonic,
  { chainId = L1_OPTION_D_CHAIN_ID, accountIndex = 0, newOwnerAccount = "" } = {}
) {
  const masterSeedHex = deriveL1MasterSeedHex(mnemonic);
  const everydayPayload = encoder.encode(
    JSON.stringify([WALLET_SEED_DOMAIN, "ML-DSA-87", chainId, accountIndex, "everyday-spend", masterSeedHex])
  );
  const everydaySeed = domainHash(WALLET_SEED_DOMAIN, everydayPayload).slice(0, 32);
  const cleanOverride = String(newOwnerAccount || "").trim().toLowerCase();
  const derivedAccount = cleanOverride || `pf${toHex(domainHash(OPTION_D_ROOT_DOMAIN, encoder.encode(JSON.stringify([chainId, accountIndex, masterSeedHex]))).slice(0, 32))}`;
  return deriveOptionDEverydayKeyFromSeed(everydaySeed, { account: derivedAccount });
}

export function signOptionDBytes(secretKey, bytes) {
  return ml_dsa87.sign(bytes, secretKey);
}
