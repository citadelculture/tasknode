// Browser + Node pure-JS codec and cryptographic preimage helpers for Post Fiat L1v2
// `postfiat.message.v1` (`pf.msg.v1` / `pf.ptr` v5), supporting Option D (`pf<64-hex>` +
// ML-DSA-87) alongside legacy read-only ML-DSA-65 (`pf<40-hex>`).
// Zero external dependencies so browser and runtime closures stay minimal.

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// FIPS 180-4 SHA-256 (pure JS, zero dependencies).
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256(input) {
  const data = input instanceof Uint8Array ? input : toUint8Array(input);
  const len = data.length;
  const totalLen = (((len + 9 + 63) >>> 6) << 6);
  const padded = new Uint8Array(totalLen);
  padded.set(data, 0);
  padded[len] = 0x80;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const view = new DataView(padded.buffer);
  view.setUint32(totalLen - 8, bitLenHi, false);
  view.setUint32(totalLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ ((~e) & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

function hmacSha256(key, msg) {
  let k = key instanceof Uint8Array ? key : toUint8Array(key);
  if (k.length > 64) k = sha256(k);
  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  for (let i = 0; i < 64; i += 1) {
    const b = i < k.length ? k[i] : 0;
    ipad[i] = b ^ 0x36;
    opad[i] = b ^ 0x5c;
  }
  return sha256(concatUint8Arrays([opad, sha256(concatUint8Arrays([ipad, msg]))]));
}

function hkdfSha256Pure(ikm, salt, info, length = 32) {
  const saltBytes = salt && salt.length ? salt : new Uint8Array(32);
  const prk = hmacSha256(saltBytes, ikm);
  const blocks = [];
  let prev = new Uint8Array(0);
  let counter = 1;
  while (blocks.length * 32 < length) {
    prev = hmacSha256(prk, concatUint8Arrays([prev, info, new Uint8Array([counter])]));
    blocks.push(prev);
    counter += 1;
  }
  return concatUint8Arrays(blocks).subarray(0, length);
}

export const POINTER_MEMO_TYPE = "pf.ptr";
export const POINTER_MEMO_FORMAT_V5 = "v5";
export const POINTER_MEMO_FORMAT_V4 = "v4";
export const POINTER_MEMO_TYPE_HEX = "70662e707472";
export const POINTER_MEMO_FORMAT_V5_HEX = "7635";
export const MAX_PAYMENT_MEMO_DATA_BYTES = 256;
export const MAX_SINGLE_ENVELOPE_BYTES = 1_048_576; // 1 MiB
export const MAX_MANIFEST_PLAINTEXT_BYTES = 16_777_216; // 16 MiB
export const MAX_ENVELOPE_RECIPIENTS = 64;
export const DEFAULT_MAX_SEALED_SCAN_WRAPS = 16;
export const TASK_REWARD_BADGE_LABEL = "Task reward";

export const ADDRESS_PREFIX = "pf";
export const ADDRESS_DERIVATION_DOMAIN = "postfiat.address.v1";
export const DOMAIN_ENVELOPE_SIGN = "postfiat-l1-v2/message-envelope/v1";
export const DOMAIN_MESSAGE_AAD = "postfiat-l1-v2/message-aad/v1";
export const DOMAIN_XWING_WRAP_INFO = "postfiat-l1-v2/xwing-wrap/v1";
export const DOMAIN_MESSAGE_KEY_KDF = "postfiat-l1-v2/message-key/v1";
export const DOMAIN_MESSAGE_KEY_BIND = "postfiat-l1-v2/message-key-bind/v1";
export const DOMAIN_CEK_COMMIT = "postfiat-l1-v2/cek-commit/v1";
export const DOMAIN_SEALED_RECIPIENT_TAG = "postfiat-l1-v2/sealed-recipient-tag/v1";

export const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;
export const ML_DSA_65_SIGNATURE_BYTES = 3309;
export const ML_DSA_87_PUBLIC_KEY_BYTES = 2592;
export const ML_DSA_87_SIGNATURE_BYTES = 4627;
export const XWING_PUBKEY_BYTES = 1216;
export const XWING_CIPHERTEXT_BYTES = 1120;
export const AEAD_KEY_BYTES = 32;
export const AEAD_NONCE_BYTES = 24;
export const AEAD_TAG_BYTES = 16;
export const WRAPPED_CEK_BYTES = AEAD_KEY_BYTES + AEAD_TAG_BYTES;
export const CIDV1_RAW_PREFIX = new Uint8Array([0x01, 0x55, 0x12, 0x20]);
export const CIDV1_RAW_BYTES = 36;
export const CHAIN_HASH_BYTES = 48;

export const CONTENT_KIND = Object.freeze({
  UNSPECIFIED: 0,
  TASK: 1,
  TASK_UPDATE: 2,
  TASK_SUBMISSION: 3,
  CHAT: 4,
  CONTEXT: 5,
  REWARD: 6,
  POLICY: 7,
  IDENTITY: 8,
  ASSET: 9,
  DOCUMENT: 10,
  SYSTEM: 11,
  GOVERNANCE: 12,
  NFT: 13,
  X402: 14,
  TEST: 99,
});

export const CONTENT_KIND_BY_VALUE = Object.freeze(
  Object.fromEntries(Object.entries(CONTENT_KIND).map(([k, v]) => [v, k]))
);

export const POINTER_TARGET = Object.freeze({
  UNSPECIFIED: 0,
  CONTENT_BLOB: 1,
  MANIFEST: 2,
  INLINE: 3,
});

export const POINTER_FLAG = Object.freeze({
  UNSPECIFIED: 0,
  PRIVATE: 0x01,
  PUBLIC: 0x02,
  EPHEMERAL: 0x04,
  TOMBSTONE: 0x08,
  MULTIPART: 0x10,
  SEALED: 0x20,
});

export const VISIBILITY_FLAG_MASK = POINTER_FLAG.PRIVATE | POINTER_FLAG.PUBLIC | POINTER_FLAG.SEALED;
export const ALLOWED_POINTER_FLAG_MASK = 0x3f;

export const VISIBILITY = Object.freeze({
  UNSPECIFIED: 0,
  PUBLIC: 1,
  PRIVATE: 2,
  SEALED: 3,
});

export const CIPHER_SUITE = Object.freeze({
  UNSPECIFIED: 0,
  NONE: 1,
  XWING_XCHACHA20_POLY1305: 2,
  LEGACY_X25519_XCHACHA20_POLY1305: 3,
});

export const SIGNATURE_ALGORITHM = Object.freeze({
  UNSPECIFIED: 0,
  ML_DSA_65: 1,
  ML_DSA_87: 2,
});

export const BODY_ENCODING = Object.freeze({
  UNSPECIFIED: 0,
  PROTOBUF: 1,
  CANONICAL_JSON: 2,
  RAW_UTF8: 3,
  RAW_BYTES: 4,
});

export const PAYMENT_LANE = Object.freeze({
  UNSPECIFIED: 0,
  FASTPAY: 1,
  CONSENSUS_PFT: 2,
  CONSENSUS_ISSUED: 3,
});

export const SCHEMA_ID = Object.freeze({
  CUSTOM: 1,
  MESSAGE_TEXT_V1: 100,
  REWARD_V1: 201,
  NFT_METADATA_V1: 400,
  NFT_CLAIM_V1: 401,
  X402_REQUEST_V1: 402,
  NFT_PROVENANCE_V1: 403,
});

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const BASE32_LOOKUP = Object.freeze(
  Object.fromEntries(Array.from(BASE32_ALPHABET).map((ch, idx) => [ch, idx]))
);
const MAX_U64 = (1n << 64n) - 1n;

export function isHexString(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const digit = code >= 48 && code <= 57;
    const upper = code >= 65 && code <= 70;
    const lower = code >= 97 && code <= 102;
    if (!digit && !upper && !lower) return false;
  }
  return true;
}

export function isLowerHexString(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const digit = code >= 48 && code <= 57;
    const lower = code >= 97 && code <= 102;
    if (!digit && !lower) return false;
  }
  return true;
}

export function stripTrailingEquals(value) {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 61) end -= 1;
  return value.slice(0, end);
}

export function stripIpfsPrefix(value) {
  let text = String(value || "").trim();
  const lower = text.toLowerCase();
  if (lower.startsWith("ipfs://")) text = text.slice(7);
  if (text.toLowerCase().startsWith("/ipfs/")) text = text.slice(6);
  return text;
}

export function toUint8Array(input) {
  if (input instanceof Uint8Array) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (typeof input === "string") {
    const clean = input.trim();
    if (!clean) return new Uint8Array(0);
    if (clean.length % 2 === 0 && isHexString(clean)) {
      const out = new Uint8Array(clean.length / 2);
      for (let i = 0; i < out.length; i += 1) {
        out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
      }
      return out;
    }
    return textEncoder.encode(clean);
  }
  return new Uint8Array(0);
}

export function bytesToHex(bytes) {
  const arr = toUint8Array(bytes);
  let out = "";
  for (let i = 0; i < arr.length; i += 1) {
    out += arr[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function concatUint8Arrays(parts) {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function constantTimeEqual(left, right) {
  const a = toUint8Array(left);
  const b = toUint8Array(right);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function compareBytes(left, right) {
  const a = toUint8Array(left);
  const b = toUint8Array(right);
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

export function isOptionDAddress(value) {
  return typeof value === "string" && value.length === 66 && value.startsWith("pf") && isLowerHexString(value.slice(2));
}

export function isLegacyL1Address(value) {
  return typeof value === "string" && value.length === 42 && value.startsWith("pf") && isLowerHexString(value.slice(2));
}

export function isL1Address(value) {
  return isOptionDAddress(value) || isLegacyL1Address(value);
}

export function validatePointerFlags(flags) {
  const mask = Number(flags || 0);
  if (!Number.isInteger(mask) || mask < 0 || (mask & ~ALLOWED_POINTER_FLAG_MASK) !== 0) {
    throw new Error("pointer_flags_unsupported_bits");
  }
  const visBits = mask & VISIBILITY_FLAG_MASK;
  const count =
    ((visBits & POINTER_FLAG.PRIVATE) ? 1 : 0) +
    ((visBits & POINTER_FLAG.PUBLIC) ? 1 : 0) +
    ((visBits & POINTER_FLAG.SEALED) ? 1 : 0);
  if (count !== 1) {
    throw new Error("pointer_flags_must_set_exact_one_visibility_bit");
  }
  return mask;
}

export function base32LowerEncode(bytes) {
  const buf = toUint8Array(bytes);
  let bits = 0;
  let value = 0;
  let out = "";
  for (let i = 0; i < buf.length; i += 1) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32LowerDecode(text) {
  const clean = stripTrailingEquals(String(text || "").trim().toLowerCase());
  if (!clean) throw new Error("invalid_base32_empty");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = BASE32_LOOKUP[ch];
    if (idx === undefined) throw new Error("invalid_base32_character");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (bits >= 5 || (value & ((1 << bits) - 1)) !== 0) {
    throw new Error("noncanonical_base32_trailing_bits");
  }
  return new Uint8Array(out);
}

export function computeRawCidV1Bytes(blockBytes) {
  const raw = toUint8Array(blockBytes);
  const digest = sha256(raw);
  const cidBin = concatUint8Arrays([CIDV1_RAW_PREFIX, digest]);
  const multibaseCid = `b${base32LowerEncode(cidBin)}`;
  return {
    cidBin,
    cidBinHex: bytesToHex(cidBin),
    multibaseCid,
    byteLength: raw.length,
    sha256Hex: bytesToHex(digest),
  };
}

export function cidBinToMultibase(cidBin) {
  const raw = toUint8Array(cidBin);
  if (raw.length !== CIDV1_RAW_BYTES || !constantTimeEqual(raw.subarray(0, 4), CIDV1_RAW_PREFIX)) {
    throw new Error("invalid_cidv1_raw_binary");
  }
  return `b${base32LowerEncode(raw)}`;
}

export function cidMultibaseToBin(multibase) {
  const clean = stripIpfsPrefix(multibase);
  if (!clean.startsWith("b")) throw new Error("unsupported_cid_multibase_prefix");
  const bin = base32LowerDecode(clean.slice(1));
  if (bin.length !== CIDV1_RAW_BYTES || !constantTimeEqual(bin.subarray(0, 4), CIDV1_RAW_PREFIX)) {
    throw new Error("invalid_cidv1_raw_multibase");
  }
  return bin;
}

export function verifyRawCidV1Bytes(blockBytes, { expectedCidBin = null, expectedMultibaseCid = "" } = {}) {
  const computed = computeRawCidV1Bytes(blockBytes);
  if (expectedCidBin) {
    const expected = toUint8Array(expectedCidBin);
    if (expected.length !== CIDV1_RAW_BYTES || !constantTimeEqual(computed.cidBin, expected)) {
      throw new Error("ipfs_cidv1_raw_digest_mismatch");
    }
  }
  if (expectedMultibaseCid) {
    const clean = stripIpfsPrefix(expectedMultibaseCid);
    const decoded = cidMultibaseToBin(clean);
    if (!constantTimeEqual(computed.cidBin, decoded) || clean !== computed.multibaseCid) {
      throw new Error("ipfs_cidv1_raw_multibase_mismatch");
    }
  }
  return computed;
}

// ---------------------------------------------------------------------------
// Deterministic protobuf3 wire primitives (Uint8Array)
// ---------------------------------------------------------------------------

export function encodeVarint(value) {
  let n = typeof value === "bigint" ? value : BigInt(value);
  if (n < 0n || n > MAX_U64) throw new Error(`invalid_varint:${n.toString()}`);
  const out = [];
  while (n > 0x7fn) {
    out.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  out.push(Number(n));
  return new Uint8Array(out);
}

export function decodeVarint(buf, offset = 0) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (true) {
    if (pos >= buf.length) throw new Error("truncated_varint");
    const byte = buf[pos];
    pos += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      if (pos - offset > 1 && byte === 0) throw new Error("nonminimal_varint");
      if (result > MAX_U64) throw new Error("varint_overflow");
      return { value: result, offset: pos };
    }
    shift += 7n;
    if (shift > 63n) throw new Error("varint_overflow");
  }
}

function pbTag(fieldNum, wireType) {
  return encodeVarint((BigInt(fieldNum) << 3n) | BigInt(wireType));
}

export function pbVarint(fieldNum, value) {
  if (value === undefined || value === null || value === "" || value === false) return new Uint8Array(0);
  const n = typeof value === "bigint" ? value : BigInt(value === true ? 1 : value);
  if (n === 0n) return new Uint8Array(0);
  return concatUint8Arrays([pbTag(fieldNum, 0), encodeVarint(n)]);
}

export function pbBytes(fieldNum, bytes) {
  if (!bytes || !bytes.length) return new Uint8Array(0);
  const raw = toUint8Array(bytes);
  if (!raw.length) return new Uint8Array(0);
  return concatUint8Arrays([pbTag(fieldNum, 2), encodeVarint(raw.length), raw]);
}

export function pbString(fieldNum, value) {
  const text = String(value ?? "");
  if (!text) return new Uint8Array(0);
  return pbBytes(fieldNum, textEncoder.encode(text));
}

export function decodeWireFields(buf, { enforceCanonicalOrder = false } = {}) {
  const raw = toUint8Array(buf);
  const fields = [];
  let offset = 0;
  let lastField = 0;
  while (offset < raw.length) {
    const tag = decodeVarint(raw, offset);
    offset = tag.offset;
    const fieldNum = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (fieldNum === 0) throw new Error("invalid_protobuf_field_0");
    if (enforceCanonicalOrder && fieldNum < lastField) {
      throw new Error(`noncanonical_protobuf_field_order:${fieldNum}`);
    }
    lastField = fieldNum;
    if (wireType === 0) {
      const val = decodeVarint(raw, offset);
      offset = val.offset;
      fields.push({ fieldNum, wireType, value: val.value });
    } else if (wireType === 2) {
      const len = decodeVarint(raw, offset);
      offset = len.offset;
      const byteLen = Number(len.value);
      if (offset + byteLen > raw.length) throw new Error("truncated_length_delimited_field");
      fields.push({ fieldNum, wireType, value: raw.subarray(offset, offset + byteLen) });
      offset += byteLen;
    } else if (wireType === 1) {
      if (offset + 8 > raw.length) throw new Error("truncated_fixed64");
      fields.push({ fieldNum, wireType, value: raw.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wireType === 5) {
      if (offset + 4 > raw.length) throw new Error("truncated_fixed32");
      fields.push({ fieldNum, wireType, value: raw.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      throw new Error(`unsupported_wire_type:${wireType}`);
    }
  }
  return fields;
}

function expectWireType(field, expected) {
  if (field.wireType !== expected) {
    throw new Error(`unexpected_wire_type:${field.fieldNum}:${field.wireType}`);
  }
}

function u32be(n) {
  const out = new Uint8Array(4);
  const v = Number(n) >>> 0;
  out[0] = (v >>> 24) & 0xff;
  out[1] = (v >>> 16) & 0xff;
  out[2] = (v >>> 8) & 0xff;
  out[3] = v & 0xff;
  return out;
}

function u64be(n) {
  const v = typeof n === "bigint" ? n : BigInt(n || 0);
  if (v < 0n || v > MAX_U64) throw new Error(`u64_out_of_range:${v.toString()}`);
  const out = new Uint8Array(8);
  let cur = v;
  for (let i = 7; i >= 0; i -= 1) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Domain-separated cryptographic preimages & commitments (Contract C1 / v5)
// ---------------------------------------------------------------------------

export function envelopeSigningPreimageBytes({
  version = 1,
  headerBytes,
  encryptionHeaderBytes = new Uint8Array(0),
  bodyBytes = new Uint8Array(0),
} = {}) {
  const h = toUint8Array(headerBytes);
  const e = toUint8Array(encryptionHeaderBytes);
  const b = toUint8Array(bodyBytes);
  return concatUint8Arrays([
    textEncoder.encode(`${DOMAIN_ENVELOPE_SIGN}\0`),
    u32be(version),
    u32be(h.length),
    h,
    u32be(e.length),
    e,
    u32be(b.length),
    b,
  ]);
}

export function computeMessageAadContextBytes({ chainId, headerBytes, chunkIndex = 0 }) {
  const cid = String(chainId || "");
  if (!cid) throw new Error("aad_context_chain_id_required");
  if (cid.includes("\0")) throw new Error("aad_context_chain_id_nul_forbidden");
  return sha256(
    concatUint8Arrays([
      textEncoder.encode(`${DOMAIN_MESSAGE_AAD}\0`),
      textEncoder.encode(`${cid}\0`),
      sha256(toUint8Array(headerBytes)),
      u32be(chunkIndex),
    ])
  );
}

export function computeRecipientKeyIdBytes(xwingPublicKey) {
  const pk = toUint8Array(xwingPublicKey);
  if (pk.length === 0) throw new Error("xwing_public_key_required");
  return sha256(pk);
}

export function computeCekCommitmentBytes(cek, aadContext) {
  const cekBytes = toUint8Array(cek);
  const aadBytes = toUint8Array(aadContext);
  if (cekBytes.length !== AEAD_KEY_BYTES) throw new Error(`cek_must_be_32_bytes:${cekBytes.length}`);
  if (aadBytes.length !== 32) throw new Error(`aad_context_must_be_32_bytes:${aadBytes.length}`);
  return sha256(
    concatUint8Arrays([textEncoder.encode(`${DOMAIN_CEK_COMMIT}\0`), cekBytes, aadBytes])
  );
}

export function verifyCekCommitmentBytes(commitment, cek, aadContext) {
  const commitBytes = toUint8Array(commitment);
  if (commitBytes.length !== 32) return false;
  const expected = computeCekCommitmentBytes(cek, aadContext);
  return constantTimeEqual(commitBytes, expected);
}

export function computeSealedRecipientTagBytes(xwingSharedSecret, aadContext) {
  const ssBytes = toUint8Array(xwingSharedSecret);
  const aadBytes = toUint8Array(aadContext);
  if (ssBytes.length !== 32) throw new Error(`xwing_shared_secret_must_be_32_bytes:${ssBytes.length}`);
  if (aadBytes.length !== 32) throw new Error(`aad_context_must_be_32_bytes:${aadBytes.length}`);
  return sha256(
    concatUint8Arrays([textEncoder.encode(`${DOMAIN_SEALED_RECIPIENT_TAG}\0`), ssBytes, aadBytes])
  );
}

export function deriveXWingWrapKekBytes({
  sharedSecret,
  aadContext,
  recipientKeyId,
  kdfInfo = DOMAIN_XWING_WRAP_INFO,
}) {
  const ss = toUint8Array(sharedSecret);
  const aad = toUint8Array(aadContext);
  const kid = toUint8Array(recipientKeyId);
  if (ss.length !== 32) throw new Error("xwing_shared_secret_must_be_32_bytes");
  if (aad.length !== 32) throw new Error("aad_context_must_be_32_bytes");
  if (kid.length !== 32) throw new Error("recipient_key_id_must_be_32_bytes");
  const info = concatUint8Arrays([textEncoder.encode(`${kdfInfo || DOMAIN_XWING_WRAP_INFO}\0`), kid]);
  return hkdfSha256Pure(ss, aad, info, 32);
}

function isAsciiDigits(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

// Preserve the usual numeric API for small epochs, without rounding large u64s.
export function normalizeSenderKeyEpoch(value = 0) {
  if (typeof value === "number" && !Number.isSafeInteger(value)) throw new Error("invalid_sender_key_epoch");
  if (typeof value !== "bigint" && typeof value !== "number" && !isAsciiDigits(value)) {
    throw new Error("invalid_sender_key_epoch");
  }
  const epoch = BigInt(value);
  if (epoch < 0n || epoch > MAX_U64) throw new Error("invalid_sender_key_epoch");
  return epoch <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(epoch) : epoch;
}

function bindingKeyEpoch(value) {
  const epoch = normalizeSenderKeyEpoch(value);
  if (epoch > 0xffffffff) throw new Error("invalid_key_epoch");
  return epoch;
}

export function computeKeyBindingPreimageBytes({
  chainId,
  chain_id,
  account,
  xwingPublicKey,
  xwing_public_key,
  keyId,
  key_id,
  createdAtUnixMs,
  created_at_unix_ms,
  keyEpoch,
  key_epoch,
  senderKeyEpoch,
  sender_key_epoch,
} = {}) {
  const chainBuf = textEncoder.encode(String(chainId ?? chain_id ?? ""));
  const acctBuf = textEncoder.encode(String(account ?? ""));
  const xwingPk = toUint8Array(xwingPublicKey ?? xwing_public_key);
  const kid = toUint8Array(keyId ?? key_id);
  const createdMs = createdAtUnixMs ?? created_at_unix_ms ?? 0;
  const epoch = bindingKeyEpoch(keyEpoch ?? key_epoch ?? 0);
  const senderEpoch = normalizeSenderKeyEpoch(senderKeyEpoch ?? sender_key_epoch ?? 0);
  return concatUint8Arrays([
    textEncoder.encode(`${DOMAIN_MESSAGE_KEY_BIND}\0`),
    u32be(chainBuf.length),
    chainBuf,
    u32be(acctBuf.length),
    acctBuf,
    xwingPk,
    kid,
    u64be(createdMs),
    u32be(epoch),
    ...(senderEpoch > 0 ? [u64be(senderEpoch)] : []),
  ]);
}

// ---------------------------------------------------------------------------
// Protobuf codecs: IpfsCidRef, MessageKeyBinding, Manifest, TextMessage
// ---------------------------------------------------------------------------

export function encodeIpfsCidRefBytes(ref = null) {
  if (!ref) return new Uint8Array(0);
  const cidBin = toUint8Array(ref.cidBin ?? ref.cid_bin);
  const byteLength = ref.byteLength ?? ref.byte_length ?? 0;
  const multibaseCid = String(ref.multibaseCid ?? ref.multibase_cid ?? "");
  if (cidBin.length > 0 && multibaseCid && cidBinToMultibase(cidBin) !== multibaseCid) {
    throw new Error("ipfs_cid_ref_multibase_mismatch");
  }
  return concatUint8Arrays([
    pbBytes(1, cidBin),
    pbVarint(2, byteLength),
    pbString(3, multibaseCid),
  ]);
}

export function decodeIpfsCidRefBytes(buf, opts = {}) {
  const out = { cidBin: new Uint8Array(0), byteLength: 0, multibaseCid: "" };
  for (const field of decodeWireFields(buf, opts)) {
    if (field.fieldNum === 1) { expectWireType(field, 2); out.cidBin = new Uint8Array(field.value); }
    else if (field.fieldNum === 2) { expectWireType(field, 0); out.byteLength = Number(field.value); }
    else if (field.fieldNum === 3) { expectWireType(field, 2); out.multibaseCid = textDecoder.decode(field.value); }
  }
  if (out.cidBin.length > 0 && out.multibaseCid && cidBinToMultibase(out.cidBin) !== out.multibaseCid) {
    throw new Error("ipfs_cid_ref_multibase_mismatch");
  }
  out.cidBinHex = bytesToHex(out.cidBin);
  return out;
}

function chainHashBytes(value) {
  if (value == null || value === "") return new Uint8Array(0);
  if (typeof value === "string" && (value.length !== 96 || !isHexString(value))) throw new Error("invalid_chain_hash");
  if (typeof value !== "string" && !(value instanceof Uint8Array)) throw new Error("invalid_chain_hash");
  const bytes = toUint8Array(value);
  if (bytes.length && bytes.length !== CHAIN_HASH_BYTES) throw new Error("invalid_chain_hash");
  return bytes;
}

export function encodeFastPayPaymentRefBytes(ref = null) {
  if (!ref) return new Uint8Array(0);
  return concatUint8Arrays([
    pbVarint(1, ref.lane || 0),
    pbString(2, ref.chainId || ref.chain_id || ""),
    pbBytes(3, chainHashBytes(ref.orderHash || ref.order_hash)),
    pbBytes(4, chainHashBytes(ref.certificateDigest || ref.certificate_digest)),
    pbBytes(5, chainHashBytes(ref.txHash || ref.tx_hash)),
    pbString(6, ref.assetId || ref.asset_id || ""),
    pbString(7, ref.payerAccount || ref.payer_account || ""),
    pbString(8, ref.payeeAccount || ref.payee_account || ""),
    pbVarint(9, ref.amountAtoms ?? ref.amount_atoms ?? 0),
    pbVarint(10, ref.feeAtoms ?? ref.fee_atoms ?? 0),
    pbVarint(11, ref.finalizedHeight ?? ref.finalized_height ?? 0),
  ]);
}

export function decodeFastPayPaymentRefBytes(buf) {
  const out = {
    lane: 0,
    chainId: "",
    orderHash: new Uint8Array(0),
    certificateDigest: new Uint8Array(0),
    txHash: new Uint8Array(0),
    assetId: "",
    payerAccount: "",
    payeeAccount: "",
    amountAtoms: 0n,
    feeAtoms: 0n,
    finalizedHeight: 0n,
  };
  for (const { fieldNum, value } of decodeWireFields(buf)) {
    if (fieldNum === 1) out.lane = Number(value);
    else if (fieldNum === 2) out.chainId = textDecoder.decode(value);
    else if (fieldNum === 3) out.orderHash = chainHashBytes(value);
    else if (fieldNum === 4) out.certificateDigest = chainHashBytes(value);
    else if (fieldNum === 5) out.txHash = chainHashBytes(value);
    else if (fieldNum === 6) out.assetId = textDecoder.decode(value);
    else if (fieldNum === 7) out.payerAccount = textDecoder.decode(value);
    else if (fieldNum === 8) out.payeeAccount = textDecoder.decode(value);
    else if (fieldNum === 9) out.amountAtoms = value;
    else if (fieldNum === 10) out.feeAtoms = value;
    else if (fieldNum === 11) out.finalizedHeight = value;
  }
  out.orderHashHex = bytesToHex(out.orderHash);
  out.certificateDigestHex = bytesToHex(out.certificateDigest);
  out.txHashHex = bytesToHex(out.txHash);
  return out;
}

export function encodeMessageHeaderBytes(header = {}) {
  return concatUint8Arrays([
    pbVarint(1, header.protocolVersion ?? header.protocol_version ?? 1),
    pbString(2, header.chainId || header.chain_id || ""),
    pbString(3, header.schemaName || header.schema_name || ""),
    pbVarint(4, header.schemaId ?? header.schema_id ?? 0),
    pbVarint(5, header.kind ?? 0),
    pbVarint(6, header.visibility ?? 0),
    pbVarint(7, header.bodyEncoding ?? header.body_encoding ?? BODY_ENCODING.PROTOBUF),
    pbVarint(8, header.cipherSuite ?? header.cipher_suite ?? CIPHER_SUITE.NONE),
    pbString(9, header.senderAccount || header.sender_account || ""),
    pbVarint(10, header.createdAtUnixMs ?? header.created_at_unix_ms ?? 0),
    pbString(11, header.taskId || header.task_id || ""),
    pbString(12, header.threadId || header.thread_id || ""),
    pbString(13, header.contextId || header.context_id || ""),
    pbBytes(14, encodeIpfsCidRefBytes(header.replyToCid || header.reply_to_cid)),
    pbBytes(15, encodeFastPayPaymentRefBytes(header.paymentRef || header.payment_ref)),
    pbBytes(16, header.x402Receipt ?? header.x402_receipt),
    pbVarint(17, normalizeSenderKeyEpoch(header.senderKeyEpoch ?? header.sender_key_epoch ?? 0)),
  ]);
}

export function decodeMessageHeaderBytes(buf) {
  const out = {
    protocolVersion: 0,
    chainId: "",
    schemaName: "",
    schemaId: 0,
    kind: 0,
    visibility: 0,
    bodyEncoding: 0,
    cipherSuite: 0,
    senderAccount: "",
    createdAtUnixMs: 0,
    taskId: "",
    threadId: "",
    contextId: "",
    replyToCid: null,
    paymentRef: null,
    x402Receipt: new Uint8Array(0),
    senderKeyEpoch: 0,
  };
  for (const field of decodeWireFields(buf)) {
    const { fieldNum, value } = field;
    if (fieldNum <= 17) {
      expectWireType(field, [1, 4, 5, 6, 7, 8, 10, 17].includes(fieldNum) ? 0 : 2);
    }
    if (fieldNum === 1) out.protocolVersion = Number(value);
    else if (fieldNum === 2) out.chainId = textDecoder.decode(value);
    else if (fieldNum === 3) out.schemaName = textDecoder.decode(value);
    else if (fieldNum === 4) out.schemaId = Number(value);
    else if (fieldNum === 5) out.kind = Number(value);
    else if (fieldNum === 6) out.visibility = Number(value);
    else if (fieldNum === 7) out.bodyEncoding = Number(value);
    else if (fieldNum === 8) out.cipherSuite = Number(value);
    else if (fieldNum === 9) out.senderAccount = textDecoder.decode(value);
    else if (fieldNum === 10) out.createdAtUnixMs = Number(value);
    else if (fieldNum === 11) out.taskId = textDecoder.decode(value);
    else if (fieldNum === 12) out.threadId = textDecoder.decode(value);
    else if (fieldNum === 13) out.contextId = textDecoder.decode(value);
    else if (fieldNum === 14) out.replyToCid = decodeIpfsCidRefBytes(value);
    else if (fieldNum === 15) out.paymentRef = decodeFastPayPaymentRefBytes(value);
    else if (fieldNum === 16) out.x402Receipt = new Uint8Array(value);
    else if (fieldNum === 17) out.senderKeyEpoch = normalizeSenderKeyEpoch(value);
  }
  return out;
}

export function encodeMessageKeyBindingBytes(binding = {}) {
  const chainId = String(binding.chainId ?? binding.chain_id ?? "");
  const account = String(binding.account ?? "");
  const xwingPublicKey = toUint8Array(binding.xwingPublicKey ?? binding.xwing_public_key);
  const keyId = toUint8Array(binding.keyId ?? binding.key_id);
  const createdAtUnixMs = binding.createdAtUnixMs ?? binding.created_at_unix_ms ?? 0;
  const keyEpoch = bindingKeyEpoch(binding.keyEpoch ?? binding.key_epoch ?? 0);
  const senderKeyEpoch = normalizeSenderKeyEpoch(binding.senderKeyEpoch ?? binding.sender_key_epoch ?? 0);
  const signatureAlgorithm = binding.signatureAlgorithm ?? binding.signature_algorithm ?? 0;
  const accountPubkey = toUint8Array(binding.accountPubkey ?? binding.account_pubkey);
  const signature = toUint8Array(binding.signature);
  return concatUint8Arrays([
    pbString(1, chainId),
    pbString(2, account),
    pbBytes(3, xwingPublicKey),
    pbBytes(4, keyId),
    pbVarint(5, createdAtUnixMs),
    pbVarint(6, keyEpoch),
    pbVarint(7, signatureAlgorithm),
    pbBytes(8, accountPubkey),
    pbBytes(9, signature),
    pbVarint(10, senderKeyEpoch),
  ]);
}

export function decodeMessageKeyBindingBytes(buf, opts = {}) {
  const out = {
    chainId: "",
    account: "",
    xwingPublicKey: new Uint8Array(0),
    keyId: new Uint8Array(0),
    createdAtUnixMs: 0,
    keyEpoch: 0,
    senderKeyEpoch: 0,
    signatureAlgorithm: 0,
    accountPubkey: new Uint8Array(0),
    signature: new Uint8Array(0),
  };
  for (const field of decodeWireFields(buf, opts)) {
    if (field.fieldNum === 1) { expectWireType(field, 2); out.chainId = textDecoder.decode(field.value); }
    else if (field.fieldNum === 2) { expectWireType(field, 2); out.account = textDecoder.decode(field.value); }
    else if (field.fieldNum === 3) { expectWireType(field, 2); out.xwingPublicKey = new Uint8Array(field.value); }
    else if (field.fieldNum === 4) { expectWireType(field, 2); out.keyId = new Uint8Array(field.value); }
    else if (field.fieldNum === 5) { expectWireType(field, 0); out.createdAtUnixMs = Number(field.value); }
    else if (field.fieldNum === 6) { expectWireType(field, 0); out.keyEpoch = bindingKeyEpoch(field.value); }
    else if (field.fieldNum === 7) { expectWireType(field, 0); out.signatureAlgorithm = Number(field.value); }
    else if (field.fieldNum === 8) { expectWireType(field, 2); out.accountPubkey = new Uint8Array(field.value); }
    else if (field.fieldNum === 9) { expectWireType(field, 2); out.signature = new Uint8Array(field.value); }
    else if (field.fieldNum === 10) { expectWireType(field, 0); out.senderKeyEpoch = normalizeSenderKeyEpoch(field.value); }
    else { throw new Error(`unknown_message_key_binding_field:${field.fieldNum}`); }
  }
  return out;
}

export function encodeManifestChunkBytes(chunk = {}) {
  const chunkIndex = chunk.chunkIndex ?? chunk.chunk_index ?? 0;
  const cidRef = chunk.cid ? encodeIpfsCidRefBytes(chunk.cid) : new Uint8Array(0);
  const aeadNonce = toUint8Array(chunk.aeadNonce ?? chunk.aead_nonce);
  return concatUint8Arrays([
    pbVarint(1, chunkIndex),
    pbBytes(2, cidRef),
    pbBytes(3, aeadNonce),
  ]);
}

export function decodeManifestChunkBytes(buf, opts = {}) {
  const out = { chunkIndex: 0, cid: null, aeadNonce: new Uint8Array(0) };
  for (const field of decodeWireFields(buf, opts)) {
    if (field.fieldNum === 1) { expectWireType(field, 0); out.chunkIndex = Number(field.value); }
    else if (field.fieldNum === 2) { expectWireType(field, 2); out.cid = decodeIpfsCidRefBytes(field.value, opts); }
    else if (field.fieldNum === 3) { expectWireType(field, 2); out.aeadNonce = new Uint8Array(field.value); }
    else { throw new Error(`unknown_manifest_chunk_field:${field.fieldNum}`); }
  }
  return out;
}

export function validateManifest(manifest = {}) {
  const totalBytes = Number(manifest.totalPlaintextBytes ?? manifest.total_plaintext_bytes ?? 0);
  const chunkSize = Number(manifest.chunkSizeBytes ?? manifest.chunk_size_bytes ?? 0);
  const chunks = Array.isArray(manifest.chunks) ? manifest.chunks : [];
  if (!Number.isInteger(totalBytes) || totalBytes < 0 || totalBytes > MAX_MANIFEST_PLAINTEXT_BYTES) {
    throw new Error(`manifest_total_plaintext_bytes_invalid:${totalBytes}`);
  }
  if (!Number.isInteger(chunkSize) || chunkSize <= 0 || chunkSize > MAX_SINGLE_ENVELOPE_BYTES) {
    throw new Error(`manifest_chunk_size_bytes_invalid:${chunkSize}`);
  }
  chunks.forEach((chunk, idx) => {
    const chunkIdx = Number(chunk.chunkIndex ?? chunk.chunk_index ?? -1);
    if (chunkIdx !== idx) {
      throw new Error(`manifest_chunk_index_nonsequential:${idx}:${chunkIdx}`);
    }
  });
}

export function encodeManifestBytes(manifest = {}) {
  validateManifest(manifest);
  const parts = [
    pbVarint(1, manifest.version ?? 1),
    pbVarint(2, manifest.totalPlaintextBytes ?? manifest.total_plaintext_bytes ?? 0),
    pbVarint(3, manifest.chunkSizeBytes ?? manifest.chunk_size_bytes ?? 0),
    pbString(4, manifest.mediaType ?? manifest.media_type ?? ""),
    pbString(5, manifest.innerSchemaName ?? manifest.inner_schema_name ?? ""),
    pbVarint(6, manifest.innerBodyEncoding ?? manifest.inner_body_encoding ?? 0),
    pbVarint(7, manifest.cipherSuite ?? manifest.cipher_suite ?? 0),
  ];
  for (const chunk of manifest.chunks || []) {
    parts.push(pbBytes(8, encodeManifestChunkBytes(chunk)));
  }
  return concatUint8Arrays(parts);
}

export function decodeManifestBytes(buf, opts = {}) {
  const out = {
    version: 0,
    totalPlaintextBytes: 0,
    chunkSizeBytes: 0,
    mediaType: "",
    innerSchemaName: "",
    innerBodyEncoding: 0,
    cipherSuite: 0,
    chunks: [],
  };
  for (const field of decodeWireFields(buf, opts)) {
    if (field.fieldNum === 1) { expectWireType(field, 0); out.version = Number(field.value); }
    else if (field.fieldNum === 2) { expectWireType(field, 0); out.totalPlaintextBytes = Number(field.value); }
    else if (field.fieldNum === 3) { expectWireType(field, 0); out.chunkSizeBytes = Number(field.value); }
    else if (field.fieldNum === 4) { expectWireType(field, 2); out.mediaType = textDecoder.decode(field.value); }
    else if (field.fieldNum === 5) { expectWireType(field, 2); out.innerSchemaName = textDecoder.decode(field.value); }
    else if (field.fieldNum === 6) { expectWireType(field, 0); out.innerBodyEncoding = Number(field.value); }
    else if (field.fieldNum === 7) { expectWireType(field, 0); out.cipherSuite = Number(field.value); }
    else if (field.fieldNum === 8) { expectWireType(field, 2); out.chunks.push(decodeManifestChunkBytes(field.value, opts)); }
    else { throw new Error(`unknown_manifest_field:${field.fieldNum}`); }
  }
  validateManifest(out);
  return out;
}

export function encodeTextMessageBytes(msg = {}) {
  const parts = [
    pbString(1, msg.text ?? ""),
    pbString(2, msg.format ?? ""),
  ];
  for (const att of msg.attachments || []) {
    parts.push(pbBytes(3, encodeIpfsCidRefBytes(att)));
  }
  return concatUint8Arrays(parts);
}

export function decodeTextMessageBytes(buf, opts = {}) {
  const out = { text: "", format: "", attachments: [] };
  for (const field of decodeWireFields(buf, opts)) {
    if (field.fieldNum === 1) { expectWireType(field, 2); out.text = textDecoder.decode(field.value); }
    else if (field.fieldNum === 2) { expectWireType(field, 2); out.format = textDecoder.decode(field.value); }
    else if (field.fieldNum === 3) { expectWireType(field, 2); out.attachments.push(decodeIpfsCidRefBytes(field.value, opts)); }
  }
  return out;
}

// Canonical domain-separated challenge message shared by browser and server
// for Option D L1 wallet account linking.
export function buildL1WalletLinkChallengeMessage({
  accountId = "",
  l1Address = "",
  chainId = "",
  challengeId = "",
  issuedAt = "",
  expiresAt = "",
  keyEpoch = 0,
  xwingKeyId = "",
} = {}) {
  const lines = [
    "Post Fiat Task Node L1 wallet link",
    "Purpose: l1_wallet_link",
    `Chain: ${String(chainId || "").trim()}`,
    `Account: ${String(accountId || "").trim()}`,
    `Address: ${String(l1Address || "").trim().toLowerCase()}`,
    `Challenge: ${String(challengeId || "").trim()}`,
  ];
  const epoch = Number(keyEpoch || 0);
  if (Number.isInteger(epoch) && epoch >= 1) lines.push(`KeyEpoch: ${epoch}`);
  const cleanKeyId = String(xwingKeyId || "").trim().toLowerCase();
  if (cleanKeyId) lines.push(`XWingKeyId: ${cleanKeyId}`);
  lines.push(`Issued: ${String(issuedAt || "").trim()}`, `Expires: ${String(expiresAt || "").trim()}`);
  return lines.join("\n");
}
