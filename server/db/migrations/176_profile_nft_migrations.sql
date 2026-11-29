-- Pillar 4: one row per old-chain profile NFT a user is moving to postfiatl1v2.
-- It carries the migration from the signed claim, through the owner's burn, to the confirmed
-- mint, so an interrupted migration resumes and a finished one can be shown with its proof.

CREATE TABLE IF NOT EXISTS profile_nft_migrations (
  nftoken_id text PRIMARY KEY,
  account_id text NOT NULL,
  profile_nft_id text NOT NULL DEFAULT '',
  old_owner text NOT NULL,
  new_owner_account text NOT NULL,
  new_owner_pubkey_hex text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'claim_pending',
  target_chain_id text NOT NULL DEFAULT '',
  target_collection_id text NOT NULL DEFAULT '',
  migration_issuer_account text NOT NULL DEFAULT '',
  migrated_serial text NOT NULL DEFAULT '',
  target_nft_id text NOT NULL DEFAULT '',
  claim_header_hex text NOT NULL DEFAULT '',
  claim_body_hex text NOT NULL DEFAULT '',
  claim_envelope_b64 text NOT NULL DEFAULT '',
  claim_cid text NOT NULL DEFAULT '',
  claim_hash_hex text NOT NULL DEFAULT '',
  burn_tx_hash text NOT NULL DEFAULT '',
  burn_ledger_index bigint NOT NULL DEFAULT 0,
  metadata_uri text NOT NULL DEFAULT '',
  metadata_hash text NOT NULL DEFAULT '',
  mint_tx_hash text NOT NULL DEFAULT '',
  minted_height bigint NOT NULL DEFAULT 0,
  last_error text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS profile_nft_migrations_account_idx
  ON profile_nft_migrations(account_id, updated_at DESC);
