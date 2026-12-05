CREATE TABLE IF NOT EXISTS profile_nft_face_preferences (
  account_id text PRIMARY KEY,
  updated_at timestamptz NOT NULL DEFAULT now(),
  face text NOT NULL CHECK (face IN ('man', 'woman', 'none', 'random'))
);

-- Include in-flight choices that have not yet reached a finished portrait.
INSERT INTO profile_nft_face_preferences (account_id, face)
SELECT DISTINCT ON (account_id) account_id, face
FROM (
  SELECT account_id, created_at, id, metadata_json->'art'->>'face' AS face
  FROM profile_nfts
  UNION ALL
  SELECT nft.account_id, job.created_at, job.id,
    COALESCE(NULLIF(substring(job.style_preference FROM '^face:(man|woman|none)$'), ''), job.art_spec->>'face')
  FROM profile_nft_render_jobs job JOIN profile_nfts nft ON nft.id = job.profile_nft_id
  WHERE job.status IN ('queued', 'rendering')
) choices
WHERE face IN ('man', 'woman', 'none')
ORDER BY account_id, created_at DESC, id DESC
ON CONFLICT (account_id) DO NOTHING;

-- Old app and renderer processes still read historical art.face during rollout.
-- Public serializers omit it. Physical removal is a later release.
