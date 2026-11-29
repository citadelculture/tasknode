// Runs on the relay host, beside the validators and the migration issuer key.
// Task Node (Fly) sends a claim the owner signed in their browser and the hash of the burn the
// owner made from their own wallet. This host re-checks both against the old chain itself, and
// only then signs the metadata and mints. A request without a real burn by the real owner
// produces nothing, whoever sends it.
import { DEFAULT_L1_CHAIN_ID, DEFAULT_OFFICIAL_COLLECTION_ID, LEGACY_SOURCE_CHAIN } from './nft-inventory.js';
import { FileMigrationLedgerStore, createBurnFirstNftMigrator } from './nft-burn-migrator.js';
import { connectNftMigrationTransports, signerFromKeyFile } from './nft-migration-transports.js';

const HEX64 = '0123456789ABCDEF';
const isTokenId = value => typeof value === 'string' && value.length === 64 && [...value].every(ch => HEX64.includes(ch));
const isL1Account = value => typeof value === 'string' && value.length === 42 && value.startsWith('pf');
const text = (value, max) => String(value ?? '').slice(0, max);

export function nftMigrationRelaySettings(env = process.env) {
  if (env.NFT_MIGRATION_ENABLED !== 'true') return null;
  const need = ['NFT_MIGRATION_ISSUER_KEY_FILE', 'NFT_MIGRATION_ISSUER_WALLET_DIR', 'NFT_MIGRATION_LEDGER_FILE',
    'NFT_MIGRATION_L1_TOOL', 'NFT_MIGRATION_OLD_CHAIN_WSS', 'NFT_MIGRATION_PINATA_KEYS_FILE'];
  for (const name of need) if (!env[name]) throw Error(`NFT migration relay configuration incomplete: ${name}`);
  return {
    issuerKeyFile: env.NFT_MIGRATION_ISSUER_KEY_FILE, issuerWalletDir: env.NFT_MIGRATION_ISSUER_WALLET_DIR,
    ledgerFile: env.NFT_MIGRATION_LEDGER_FILE, l1Tool: env.NFT_MIGRATION_L1_TOOL,
    oldChainWss: env.NFT_MIGRATION_OLD_CHAIN_WSS, pinataKeysFile: env.NFT_MIGRATION_PINATA_KEYS_FILE,
    chainId: env.NFT_MIGRATION_CHAIN_ID || DEFAULT_L1_CHAIN_ID,
    collectionId: env.NFT_MIGRATION_COLLECTION_ID || DEFAULT_OFFICIAL_COLLECTION_ID,
  };
}

// `connect` and `ledgerStore` are injectable for tests.
export function createNftMigrationRelay(settings, { connect = connectNftMigrationTransports, ledgerStore = null, issuer = null } = {}) {
  const store = ledgerStore || new FileMigrationLedgerStore(settings.ledgerFile);
  const signer = issuer || signerFromKeyFile(settings.issuerKeyFile);
  const running = new Set();
  const lastError = new Map();
  let chain = Promise.resolve();

  function parseJob(body) {
    const entry = body?.entry || {};
    const nftokenId = text(entry.nftokenId, 64).toUpperCase();
    if (!isTokenId(nftokenId)) throw Error('nft_token_id_invalid');
    if (!isL1Account(body?.newOwnerAccount)) throw Error('new_owner_account_invalid');
    const claim = Buffer.from(text(body?.claimEnvelopeBase64, 32768), 'base64');
    if (claim.length < 3000 || claim.length > 16384) throw Error('claim_envelope_invalid');
    const burnTxHash = text(body?.burnTxHash, 64).toUpperCase();
    if (!isTokenId(burnTxHash)) throw Error('burn_tx_hash_invalid');
    return {
      nftokenId, newOwnerAccount: body.newOwnerAccount, claim, burnTxHash,
      entry: {
        nftokenId, sourceChain: LEGACY_SOURCE_CHAIN,
        oldOwner: text(entry.oldOwner, 64), originalIssuer: text(entry.originalIssuer || entry.oldOwner, 64),
        originalUri: text(entry.originalUri, 300), imageCid: text(entry.imageCid, 120),
        title: text(entry.title, 160), description: text(entry.description, 600),
        attributes: Array.isArray(entry.attributes) ? entry.attributes.slice(0, 24)
          .map(a => ({ trait_type: text(a?.trait_type, 80), value: text(a?.value, 200) })) : [],
        mintTx: '', mintLedgerIndex: 0,
      },
    };
  }

  async function runJob(job) {
    const t = await connect({ oldChainWss: settings.oldChainWss, pinataKeysFile: settings.pinataKeysFile,
      l1Tool: settings.l1Tool, issuerWalletDir: settings.issuerWalletDir });
    try {
      const migrator = createBurnFirstNftMigrator({
        allowlist: { sourceChain: LEGACY_SOURCE_CHAIN, targetChainId: settings.chainId, targetCollectionId: settings.collectionId,
          migrationIssuerAccount: signer.account, cutoffLedgerIndex: 0, entries: [job.entry] },
        ledgerStore: store, targetChainId: settings.chainId, targetCollectionId: settings.collectionId,
        migrationIssuerSigner: signer, claimantAccount: job.newOwnerAccount, newOwnerAccount: job.newOwnerAccount,
        pinRawBlock: t.pinRawBlock, findOldChainBurn: t.findOldChainBurn, verifyOldChainBurn: t.verifyOldChainBurn,
        queryL1NftInfo: t.queryL1NftInfo, mintL1Nft: t.mintL1Nft, resolveImageDigest: t.resolveImageDigest,
        // No burnOldChainNft: this host never burns anything. The owner did, or nothing is minted.
      });
      const result = await migrator.migrateOne(job.nftokenId, { mode: 'burn_first', externalClaimEnvelopeBytes: job.claim, burnTxHash: job.burnTxHash });
      if (result?.ok === false) throw Error(result.error || 'migration_failed');
    } finally {
      await t.close();
    }
  }

  function start(body) {
    const job = parseJob(body);
    if (running.has(job.nftokenId)) return { accepted: true, running: true };
    running.add(job.nftokenId);
    lastError.delete(job.nftokenId);
    // One at a time: each mint is its own block round on the fleet.
    chain = chain.then(() => runJob(job)).catch(error => { lastError.set(job.nftokenId, text(error?.message || error, 300)); })
      .finally(() => { running.delete(job.nftokenId); });
    return { accepted: true, running: true };
  }

  function status(body) {
    const nftokenId = text(body?.nftokenId, 64).toUpperCase();
    if (!isTokenId(nftokenId)) throw Error('nft_token_id_invalid');
    const item = store.getItem(nftokenId);
    const publicItem = item ? Object.fromEntries(['status', 'claimCid', 'claimHashHex', 'burnTxHash', 'burnLedgerIndex', 'metadataCid',
      'metadataUri', 'metadataHash', 'mintTxHash', 'mintedHeight', 'targetNftId', 'migratedSerial', 'newOwnerAccount', 'migrationIssuerAccount',
      'targetCollectionId'].filter(k => item[k] !== undefined).map(k => [k, item[k]])) : null;
    return { nftokenId, running: running.has(nftokenId), error: lastError.get(nftokenId) || '', item: publicItem, issuer: signer.account,
      chainId: settings.chainId, collectionId: settings.collectionId };
  }

  return { start, status, issuerAccount: signer.account, idle: () => chain };
}
