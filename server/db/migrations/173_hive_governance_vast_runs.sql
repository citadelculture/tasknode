-- Pillar 1: Dual-host 4x B200 Vast.ai + DeepInfer reproducible governance runs
-- Supports live operator quoting, idempotent dual-host acquisition, 8-rank cross-host
-- byte-identity verification, Stop GPU Run fencing, and verified Vast instance teardown.

CREATE TABLE IF NOT EXISTS hive_governance_runs (
  run_id text PRIMARY KEY,
  session_id text REFERENCES hive_governance_sessions(session_id) ON DELETE SET NULL,
  channel_id text NOT NULL DEFAULT '',
  operator_account_id text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  title text NOT NULL DEFAULT '',
  question_text text NOT NULL DEFAULT '',
  state text NOT NULL DEFAULT 'requested'
    CHECK (state IN (
      'requested', 'renting', 'rented', 'loading', 'running', 'verifying',
      'verified', 'parity_failed', 'failed', 'stopping', 'releasing', 'released', 'cancelled'
    )),
  outcome text NOT NULL DEFAULT 'pending'
    CHECK (outcome IN ('pending', 'verified', 'parity_failed', 'failed', 'cancelled')),
  model_id text NOT NULL,
  model_revision text NOT NULL,
  prebuilt_id text NOT NULL,
  prebuilt_revision text NOT NULL,
  image_digest text NOT NULL,
  native_profile_sha256 text NOT NULL DEFAULT '',
  packet_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  packet_sha256 text NOT NULL DEFAULT '',
  packet_cid text NOT NULL DEFAULT '',
  snapshot_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  snapshot_cid text NOT NULL DEFAULT '',
  quote_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  quoted_hourly_usd numeric(10, 4) NOT NULL DEFAULT 0,
  spend_ceiling_usd numeric(10, 2) NOT NULL DEFAULT 150,
  quote_expires_at timestamptz,
  deadline_at timestamptz,
  hosts_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  host_tokens_sha256 jsonb NOT NULL DEFAULT '{}'::jsonb,
  receipts_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  verification_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  answer_text text NOT NULL DEFAULT '',
  reasoning_sha256 text NOT NULL DEFAULT '',
  raw_output_sha256 text NOT NULL DEFAULT '',
  output_token_ids_sha256 text NOT NULL DEFAULT '',
  rendered_prompt_sha256 text NOT NULL DEFAULT '',
  bundle_cid text NOT NULL DEFAULT '',
  prev_entry_sha256 text NOT NULL DEFAULT '',
  entry_sha256 text NOT NULL DEFAULT '',
  stop_requested_at timestamptz,
  stop_reason text NOT NULL DEFAULT '',
  released_at timestamptz,
  billing_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  public_reason text NOT NULL DEFAULT '',
  worker_claim text NOT NULL DEFAULT '',
  worker_lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS hive_governance_runs_state_idx
  ON hive_governance_runs(state, updated_at DESC);

CREATE INDEX IF NOT EXISTS hive_governance_runs_created_idx
  ON hive_governance_runs(created_at DESC);

CREATE TABLE IF NOT EXISTS hive_governance_run_events (
  id bigserial PRIMARY KEY,
  run_id text NOT NULL REFERENCES hive_governance_runs(run_id) ON DELETE CASCADE,
  seq integer NOT NULL,
  state text NOT NULL,
  summary text NOT NULL,
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(run_id, seq)
);

CREATE INDEX IF NOT EXISTS hive_governance_run_events_run_idx
  ON hive_governance_run_events(run_id, seq ASC);
