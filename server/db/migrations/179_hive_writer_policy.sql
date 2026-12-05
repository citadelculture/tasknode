SET LOCAL lock_timeout = '2s';
-- Signed payloads stay in hive_group_channels and hive_group_messages.
CREATE TABLE hive_relay_publish_results (
  event_id text NOT NULL,
  relay_url text NOT NULL,
  permanent_rejections integer NOT NULL DEFAULT 0,
  attempts bigint NOT NULL DEFAULT 1,
  last_result text NOT NULL CHECK (last_result IN ('accepted','rejected','timeout','unavailable')),
  last_attempt_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz,
  PRIMARY KEY (event_id, relay_url)
);

-- Approval pins both identities. Changing the Nostr key requires a new approval.
CREATE TABLE hive_relay_approvals (
  account_id text PRIMARY KEY,
  pubkey text NOT NULL CHECK (pubkey ~ '^[a-f0-9]{64}$')
);

CREATE VIEW hive_relay_writers AS
SELECT i.account_id, i.nostr_pubkey_hex AS pubkey, i.expires_at,
       approval.account_id IS NOT NULL AS vetted
FROM account_nostr_identities i
JOIN app_accounts a ON a.account_id=i.account_id AND a.status='active'
JOIN account_linked_wallets w ON w.account_id=i.account_id AND w.wallet_address=i.source_wallet_address AND w.status='linked'
LEFT JOIN hive_relay_approvals approval ON approval.account_id=i.account_id AND approval.pubkey=i.nostr_pubkey_hex
WHERE i.status='active' AND i.visibility='public' AND i.expires_at>now()
  AND a.hive_handle IS NOT NULL AND a.hive_handle <> ''
  AND COALESCE(a.account_json->>'profileVisibility','public') <> 'private'
  AND COALESCE(a.account_json->>'profileDiscoverable','true') <> 'false'
  AND NOT EXISTS (SELECT FROM account_blacklist b WHERE b.status='active'
    AND (b.account_id=i.account_id OR EXISTS (SELECT FROM account_linked_wallets linked
      WHERE linked.account_id=i.account_id AND linked.wallet_address=ANY(b.wallet_addresses))));

-- NOWAIT prevents even a short queue behind a busy reader. Retry the release later.
LOCK TABLE hive_group_messages IN ACCESS EXCLUSIVE MODE NOWAIT;
ALTER TABLE hive_group_messages
  DROP CONSTRAINT hive_group_messages_delivery_state_check,
  ADD CONSTRAINT hive_group_messages_delivery_state_check
    CHECK (delivery_state IN ('pending','delivered','failed')) NOT VALID,
  ADD COLUMN permanent_rejections integer NOT NULL DEFAULT 0;
