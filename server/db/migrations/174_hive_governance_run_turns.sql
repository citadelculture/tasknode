-- Pillar 1: a governance run is a live session. The two GPU hosts stay up and answer
-- one turn per @governance message. Each turn keeps its own frozen prompt, receipts,
-- verification result and pinned bundle.

CREATE TABLE IF NOT EXISTS hive_governance_run_turns (
  run_id text NOT NULL REFERENCES hive_governance_runs(run_id) ON DELETE CASCADE,
  turn_id text NOT NULL,
  seq integer NOT NULL,
  event_id text NOT NULL DEFAULT '',
  question_text text NOT NULL DEFAULT '',
  question_prompt text NOT NULL DEFAULT '',
  prompt_sha256 text NOT NULL DEFAULT '',
  prompt_cid text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending',
  receipts_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  verification_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  answer_text text NOT NULL DEFAULT '',
  prev_entry_sha256 text NOT NULL DEFAULT '',
  entry_sha256 text NOT NULL DEFAULT '',
  bundle_cid text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, turn_id),
  UNIQUE (run_id, seq)
);

CREATE UNIQUE INDEX IF NOT EXISTS hive_governance_run_turns_event_idx
  ON hive_governance_run_turns(run_id, event_id) WHERE event_id <> '';
