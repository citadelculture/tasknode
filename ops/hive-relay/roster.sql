WITH board AS (
  SELECT bot_pubkey FROM hive_group_channels WHERE id='tasknode-hive-v1' AND bot_pubkey=:'board'
), lease AS (
  SELECT now()+interval '25 minutes' AS until
), writers AS (
  SELECT bot_pubkey AS pubkey, until FROM board, lease
  UNION ALL
  SELECT pubkey, least(expires_at, until) FROM hive_relay_writers, lease WHERE vetted
)
SELECT jsonb_build_object('board',bot_pubkey,'until',extract(epoch FROM until)::bigint,
  'authors',(SELECT jsonb_object_agg(pubkey,extract(epoch FROM until)::bigint) FROM writers),
  'roots',(SELECT COALESCE(jsonb_agg(root_event->>'id'),'[]'::jsonb) FROM hive_group_channels WHERE status='active'),
  'repairRoots',(SELECT COALESCE(jsonb_agg(root_event->>'id'),'[]'::jsonb) FROM hive_group_channels
    WHERE status='closed' AND COALESCE(closed_at,created_at)>=now()-interval '7 days'))
FROM board, lease;
