-- One statement / snapshot. Select only material already delivered in public Hive.
-- Kind 0 is replaceable. Keep the newest published profile per author (NIP-01).
WITH profiles AS (
  SELECT DISTINCT ON (bot_pubkey) metadata_event AS event
  FROM hive_group_channels WHERE published_at IS NOT NULL
  ORDER BY bot_pubkey, (metadata_event->>'created_at')::bigint DESC, metadata_event->>'id'
), history(event) AS (
SELECT event FROM profiles
UNION ALL
SELECT root_event FROM hive_group_channels WHERE published_at IS NOT NULL
UNION ALL
SELECT event_json FROM hive_group_messages WHERE delivery_state='delivered'
)
SELECT event FROM history
WHERE NOT EXISTS (
  SELECT FROM jsonb_array_elements(event->'tags') tag
  WHERE tag->>0 = 'expiration' AND CASE WHEN length(tag->>1) <= 500 AND tag->>1 ~ '^[+-]?[0-9]+$'
    THEN (tag->>1)::numeric <= extract(epoch FROM statement_timestamp()) ELSE false END
);
