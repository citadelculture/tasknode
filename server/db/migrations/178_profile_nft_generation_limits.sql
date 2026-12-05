CREATE TABLE IF NOT EXISTS profile_nft_manual_usage (
  account_id text PRIMARY KEY,
  utc_day date NOT NULL,
  starts integer NOT NULL CHECK (starts > 0)
);

-- Include existing manual starts today when the new app first admits work.
INSERT INTO profile_nft_manual_usage (account_id, utc_day, starts)
SELECT nft.account_id, (now() AT TIME ZONE 'UTC')::date, count(*)::integer
FROM profile_nft_render_jobs job JOIN profile_nfts nft ON nft.id = job.profile_nft_id
WHERE job.created_at >= (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
  AND NOT EXISTS (SELECT FROM profile_nft_daily_awards award WHERE award.profile_nft_id=nft.id)
GROUP BY nft.account_id
ON CONFLICT (account_id) DO NOTHING;

ALTER TABLE profile_nft_render_jobs
  ADD COLUMN IF NOT EXISTS render_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS model_call_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS manual_request boolean;
