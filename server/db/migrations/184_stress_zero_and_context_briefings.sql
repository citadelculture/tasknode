-- Stress Zero: the belief a member holds, written once and used in every session.
CREATE TABLE IF NOT EXISTS stress_zero_profiles (
  account_id text PRIMARY KEY REFERENCES app_accounts(account_id) ON DELETE CASCADE,
  faith text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Context briefings: a short model-written digest of an account's memory, cached
-- per purpose so a chat does not carry the full memory on every call.
CREATE TABLE IF NOT EXISTS account_context_briefings (
  account_id text NOT NULL REFERENCES app_accounts(account_id) ON DELETE CASCADE,
  purpose text NOT NULL,
  briefing text NOT NULL,
  source_hash text NOT NULL,
  source_chars integer NOT NULL DEFAULT 0,
  source_latest_at timestamptz NOT NULL DEFAULT 'epoch',
  model text NOT NULL DEFAULT '',
  provider_cost_usd numeric(12, 6) NOT NULL DEFAULT 0,
  made_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, purpose)
);
