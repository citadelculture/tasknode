-- migrate:autocommit
ALTER TABLE hive_group_messages VALIDATE CONSTRAINT hive_group_messages_delivery_state_check;
-- migrate:next
-- A canceled concurrent build may leave an invalid index. Rebuild it on retry.
DROP INDEX CONCURRENTLY IF EXISTS hive_group_messages_fair_outbox;
-- migrate:next
CREATE INDEX CONCURRENTLY hive_group_messages_fair_outbox
  ON hive_group_messages(channel_id,publish_attempts,next_publish_at,id) WHERE delivery_state='pending';
