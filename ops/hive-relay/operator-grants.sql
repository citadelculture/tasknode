-- Run as DBA. Pre-create these NOLOGIN roles, assign distinct logins and schema USAGE.
-- DELETE also permits the installer to take its explicit table lock.
GRANT INSERT, DELETE ON hive_relay_approvals TO hive_approver;
GRANT SELECT ON hive_relay_writers TO hive_refresh;
GRANT SELECT (id, bot_pubkey, status, root_event, closed_at, created_at) ON hive_group_channels TO hive_refresh;
GRANT SELECT ON hive_group_channels, hive_group_messages TO hive_verifier;
GRANT SELECT, INSERT (event_id,relay_url,last_result,accepted_at),
  UPDATE (accepted_at,last_result,last_attempt_at) ON hive_relay_publish_results TO hive_verifier;
-- The scheduled backup runs only history.sql under this role.
GRANT SELECT (bot_pubkey, metadata_event, root_event, published_at) ON hive_group_channels TO hive_backup;
GRANT SELECT (event_json, delivery_state) ON hive_group_messages TO hive_backup;
GRANT SELECT ON hive_group_channels, hive_group_messages TO hive_importer;
GRANT INSERT (id,channel_id,account_id,author_pubkey,author_json,event_json,actor,next_publish_at),
  UPDATE (delivery_state,relay_url,delivered_at,sequence) ON hive_group_messages TO hive_importer;
GRANT USAGE ON SEQUENCE hive_group_message_sequence TO hive_importer;
GRANT SELECT (account_json,account_id,status) ON app_accounts TO hive_importer;
GRANT SELECT (wallet_address,status,account_id) ON account_linked_wallets TO hive_importer;
GRANT SELECT (account_id,nostr_pubkey_hex,preferred_relays,status,visibility,expires_at)
  ON account_nostr_identities TO hive_importer;
GRANT SELECT (account_id,image_cid,image_gateway_url,status,model,id,selected,created_at,updated_at)
  ON profile_nfts TO hive_importer;
