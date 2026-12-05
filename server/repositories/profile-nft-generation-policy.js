import { query } from "../db/pool.js";

export const dailyPrivateEnabled = env => env.PROFILE_NFT_DAILY_INCLUDE_PRIVATE === "true";
export const privateDailyAccountSql = account => `EXISTS (SELECT FROM app_accounts account
  WHERE account.account_id=${account} AND account.account_json->>'profileVisibility'='private')`;

export async function checkDailyProfileVisibility(accountId, env, jobId = "") {
  if (dailyPrivateEnabled(env)) return;
  // Reads the current preference again before pinning. An explicit Generate can
  // adopt an already queued daily job. Legacy jobs are identified by their award.
  const result = await query(`SELECT ${privateDailyAccountSql("$1")} AND ($2='' OR EXISTS (
    SELECT FROM profile_nft_render_jobs job WHERE job.id=$2 AND
      COALESCE(job.manual_request = false, EXISTS (SELECT FROM profile_nft_daily_awards award WHERE award.profile_nft_id=job.profile_nft_id))
  )) AS blocked`, [accountId, jobId]);
  if (result.rows[0].blocked) throw new Error("profile_nft_daily_private");
}

export async function reserveManualProfileNftStart(client, accountId, env) {
  const configured = Number(String(env.PROFILE_NFT_MANUAL_DAILY_CAP ?? "").trim() || 5);
  const cap = Number.isSafeInteger(configured) && configured >= 0 && configured <= 2147483647 ? configured : 5;
  const reached = () => Object.assign(new Error("profile_nft_manual_daily_cap"), { cap });
  if (cap === 0) throw reached();
  const result = await client.query(`INSERT INTO profile_nft_manual_usage(account_id, utc_day, starts)
    VALUES ($1, (statement_timestamp() AT TIME ZONE 'UTC')::date, 1)
    ON CONFLICT (account_id) DO UPDATE SET utc_day=EXCLUDED.utc_day,
      starts=CASE WHEN profile_nft_manual_usage.utc_day=EXCLUDED.utc_day THEN profile_nft_manual_usage.starts+1 ELSE 1 END
    WHERE profile_nft_manual_usage.utc_day<>EXCLUDED.utc_day OR profile_nft_manual_usage.starts<$2
    RETURNING starts`, [accountId, cap]);
  if (!result.rowCount) throw reached();
}
