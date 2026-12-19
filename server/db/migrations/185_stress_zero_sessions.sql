-- Private practice history. Independent of chat summaries and model requests.
CREATE TABLE IF NOT EXISTS stress_zero_sessions (
  account_id text NOT NULL REFERENCES app_accounts(account_id) ON DELETE CASCADE,
  session_id uuid NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  practice jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (account_id, session_id)
);
CREATE INDEX IF NOT EXISTS stress_zero_session_history
  ON stress_zero_sessions (account_id, updated_at DESC, session_id DESC);
