-- A live governance session waits in state 'ready' between questions. Migration 173's
-- state check did not allow it, so the update after a verified answer was refused.
-- Also record when a verified turn's answer was posted to Hive Chat, so a post that
-- failed can be repeated.

ALTER TABLE hive_governance_runs DROP CONSTRAINT IF EXISTS hive_governance_runs_state_check;
ALTER TABLE hive_governance_runs ADD CONSTRAINT hive_governance_runs_state_check
  CHECK (state IN (
    'requested', 'renting', 'rented', 'loading', 'running', 'verifying', 'ready',
    'verified', 'parity_failed', 'failed', 'stopping', 'releasing', 'released', 'cancelled'
  ));

ALTER TABLE hive_governance_run_turns ADD COLUMN IF NOT EXISTS posted_at timestamptz;
