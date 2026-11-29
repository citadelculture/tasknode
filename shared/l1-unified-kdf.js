// Derives a postfiatl1v2 ML-DSA-65 account from a 24-word Task Node seed, the same way the
// Mac app and the wallet SDK do (unified BIP-39 KDF v1). Pure JavaScript: runs in the browser
// and in Node. The same 24 words therefore give one old-chain wallet and one new-chain account.
import { mnemonicToSeedSync } from "@scure/bip39";
import { sha3_384 } from "@noble/hashes/sha3.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

export const L1_DEFAULT_CHAIN_ID = "postfiat-wan-devnet-2";
const MASTER_SEED_DOMAIN = "postfiat.wallet.bip39.master_seed.v1";
const MASTER_SEED_PROFILE = "postfiat-controlled-testnet-v1";
const MASTER_SEED_PATH = "m/44'/1'/0'/0/0";
const WALLET_SEED_DOMAIN = "postfiat.wallet.seed.v1";
const ADDRESS_DOMAIN = "postfiat.address.v1";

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
