// Lazy-loaded sealing of the context document for the new chain. Dynamically imported by L1WalletCore, like
// account-link.js, so the signature library stays out of the first chunk and the everyday key never leaves the core.
// The output is the envelope server/l1/context-pq.js verifies: pf.context.v1, private, ML-DSA-87, readable by the
// wallet's own X-Wing key and by Task Node's.
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { canonicalJson } from '../../../../../shared/canonical-json.js';
import {
  BODY_ENCODING,
  CONTENT_KIND,
  MAX_SINGLE_ENVELOPE_BYTES,
  SCHEMA_ID,
  VISIBILITY,
  XWING_PUBKEY_BYTES,
  bytesToHex,
  isOptionDAddress,
  toUint8Array,
} from '../../../../../shared/l1-message-protocol.js';
import { sealPqEnvelopeBrowser } from '../../../collaboration/pq-doc-grants-browser.js';
import { deriveDeterministicXWingKeypair } from './account-link.js';

export const CONTEXT_PQ_SCHEMA_NAME = 'pf.context.v1';
// One envelope holds the signature, the sender key and one wrap per recipient beside the document.
const ENVELOPE_ROOM_BYTES = 16 * 1024;
export const CONTEXT_PQ_MAX_DOCUMENT_BYTES = MAX_SINGLE_ENVELOPE_BYTES - ENVELOPE_ROOM_BYTES;

const textEncoder = new TextEncoder();

function everydaySeedBytes(everydayBackupJson = '') {
  const parsed = typeof everydayBackupJson === 'string' ? JSON.parse(everydayBackupJson) : everydayBackupJson;
  const seed = parsed?.seed;
  if (!Array.isArray(seed) || seed.length !== 32) throw new Error('Option D everyday key seed is unavailable');
  return Uint8Array.from(seed);
}

function hexToBytes(hex, length, label) {
  const clean = String(hex || '').trim().toLowerCase();
  if (clean.length !== length * 2 || !/^[0-9a-f]+$/.test(clean)) throw new Error(`${label} is not valid`);
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = parseInt(clean.slice(2 * i, 2 * i + 2), 16);
  return out;
}

export async function sealContextDocumentBrowser({
  everydayBackupJson,
  expectedEverydayPublicKeyHex = '',
  l1Address,
  chainId,
  keyEpoch = 0,
  contextDocument = {},
  contextId = '',
  tasknodeXWingPublicKeyHex,
  tasknodeAccount = '',
  createdAtUnixMs = Date.now(),
} = {}) {
  if (!isOptionDAddress(l1Address)) throw new Error('Option D pf<64-hex> address required to publish context');
  const dsa = ml_dsa87.keygen(everydaySeedBytes(everydayBackupJson));
  const publicKeyHex = bytesToHex(dsa.publicKey);
  if (expectedEverydayPublicKeyHex && publicKeyHex !== String(expectedEverydayPublicKeyHex).trim().toLowerCase()) {
    throw new Error('Derived ML-DSA-87 public key did not match active Option D wallet');
  }
  const tasknodeXWingPublicKey = hexToBytes(tasknodeXWingPublicKeyHex, XWING_PUBKEY_BYTES, 'Task Node encryption key');
  const own = await deriveDeterministicXWingKeypair({ everydayBackupJson, chainId });

  const plaintext = textEncoder.encode(canonicalJson({ schema: CONTEXT_PQ_SCHEMA_NAME, ...contextDocument }));
  if (plaintext.length > CONTEXT_PQ_MAX_DOCUMENT_BYTES) {
    throw new Error('This context document is too large to publish in one piece. Shorten it and publish again.');
  }
  const epoch = Number(keyEpoch) || 0;
  const sealed = await sealPqEnvelopeBrowser({
    header: {
      protocolVersion: 1,
      chainId,
      schemaName: CONTEXT_PQ_SCHEMA_NAME,
      schemaId: SCHEMA_ID.CUSTOM,
      kind: CONTENT_KIND.CONTEXT,
      visibility: VISIBILITY.PRIVATE,
      bodyEncoding: BODY_ENCODING.CANONICAL_JSON,
      senderAccount: l1Address,
      ...(epoch >= 1 ? { senderKeyEpoch: epoch } : {}),
      createdAtUnixMs,
      contextId: String(contextId || ''),
    },
    plaintext,
    recipients: [
      { account: l1Address, xwingPublicKey: own.publicKey },
      { account: String(tasknodeAccount || ''), xwingPublicKey: tasknodeXWingPublicKey },
    ],
    signerPublicKey: dsa.publicKey,
    signerSecretKey: dsa.secretKey,
  });
  const rawEnvelopeBytes = toUint8Array(sealed.rawEnvelopeBytes);
  return {
    rawEnvelopeBytes,
    cid: sealed.cid.multibaseCid,
    cidBinHex: bytesToHex(sealed.cid.cidBin),
    sizeBytes: rawEnvelopeBytes.length,
    ownXWingKeyIdHex: own.keyIdHex,
  };
}
