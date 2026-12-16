import { databaseEnabled, transaction } from "./db/pool.js";

const excludedExportColumns = Object.freeze({
  account_password_credentials: new Set(["password_hash"]),
  auth_sessions: new Set(["token_hash", "session_json"]),
  docs_accounts: new Set(["encrypted_root_key_envelope"]),
  index_viewer_codes: new Set(["code_hash"]),
  index_viewer_tokens: new Set(["token_hash"]),
  prompt_devices: new Set(["session_id", "encrypted_key_envelope"]),
  research_api_keys: new Set(["key_hash"]),
  terminal_auth_requests: new Set(["request_hash", "poll_token_hash", "user_code", "request_json"]),
  terminal_sessions: new Set(["token_hash", "session_id", "session_json"]),
  validator_connect_tokens: new Set(["token_hash", "challenge"]),
});

function quoteIdentifier(value) {
  return `"${String(value || "").replaceAll("\"", "\"\"")}"`;
}

export async function exportAccountDatabaseData({
  accountId = "",
  databaseReady = databaseEnabled(),
  transactionImpl = transaction,
} = {}) {
  if (!databaseReady) return { enabled: false, tables: {}, totalRows: 0 };
  return transactionImpl(async (client) => {
    const inventory = await client.query(
      `SELECT columns.table_name, array_agg(CAST(columns.column_name AS text) ORDER BY columns.ordinal_position) AS column_names
         FROM information_schema.columns columns
         JOIN information_schema.tables tables
           ON tables.table_schema = columns.table_schema
          AND tables.table_name = columns.table_name
        WHERE columns.table_schema = 'public'
          AND tables.table_type = 'BASE TABLE'
        GROUP BY columns.table_name
       HAVING count(*) FILTER (WHERE columns.column_name = 'account_id') > 0
        ORDER BY columns.table_name`
    );
    const tables = {};
    let totalRows = 0;
    for (const entry of inventory.rows) {
      const tableName = String(entry.table_name || "");
      if (!tableName) continue;
      const omitted = excludedExportColumns[tableName] || new Set();
      const columns = (entry.column_names || []).filter((column) => !omitted.has(column));
      if (!columns.length) continue;
      const result = await client.query(
        `SELECT ${columns.map(quoteIdentifier).join(", ")} FROM ${quoteIdentifier(tableName)} WHERE account_id = $1`,
        [accountId]
      );
      if (!result.rows.length) continue;
      tables[tableName] = result.rows;
      totalRows += result.rows.length;
    }
    return { enabled: true, tables, totalRows };
  });
}
