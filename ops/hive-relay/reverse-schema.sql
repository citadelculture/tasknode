-- Execute once after fencing all Hive writers and taking a restorable database backup.
-- Preserve every parked payload and the operator's evidence outside the old app's outbox.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '2s';
LOCK TABLE hive_group_messages IN ACCESS EXCLUSIVE MODE NOWAIT;
CREATE SCHEMA hive_relay_rollback;
CREATE TABLE hive_relay_rollback.failed_messages AS
  SELECT * FROM hive_group_messages WHERE delivery_state='failed';
DELETE FROM hive_group_messages m USING hive_relay_rollback.failed_messages f WHERE m.id=f.id;
ALTER TABLE hive_group_messages DROP CONSTRAINT hive_group_messages_delivery_state_check,
  ADD CONSTRAINT hive_group_messages_delivery_state_check CHECK (delivery_state IN ('pending','delivered')) NOT VALID,
  DROP COLUMN permanent_rejections;
DROP INDEX IF EXISTS hive_group_messages_fair_outbox;
DROP VIEW hive_relay_writers;
ALTER TABLE hive_relay_approvals SET SCHEMA hive_relay_rollback;
ALTER TABLE hive_relay_publish_results SET SCHEMA hive_relay_rollback;
DELETE FROM tasknode_schema_migrations WHERE name IN ('179_hive_writer_policy.sql','180_hive_outbox_index.sql');
COMMIT;
SET lock_timeout = '2s';
ALTER TABLE hive_group_messages VALIDATE CONSTRAINT hive_group_messages_delivery_state_check;
