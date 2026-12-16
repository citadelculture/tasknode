import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { exportAccountDatabaseData } from "./account-export.js";

test("export selects the full account row, excluding credentials and unrelated tables", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  // Run the actual inventory query against a small catalog. Emulate pg's array result.
  db.aggregate("array_agg", {
    start: "[]",
    step: (json, name) => JSON.stringify([...JSON.parse(json), name]),
  });
  db.exec(`
    ATTACH DATABASE ':memory:' AS information_schema;
    CREATE TABLE information_schema.tables(table_schema, table_name, table_type);
    CREATE TABLE information_schema.columns(table_schema, table_name, column_name, ordinal_position);
    CREATE TABLE chat_messages(id, account_id, body);
    INSERT INTO chat_messages VALUES (1, 'alice', 'hello'), (2, 'bob', 'private');
    CREATE TABLE terminal_auth_requests(account_id, request_hash, poll_token_hash, status);
    CREATE TABLE account_password_credentials(account_id, password_hash, created_at);
    CREATE TABLE unrelated(id, body);
  `);
  for (const name of ["chat_messages", "terminal_auth_requests", "account_password_credentials", "unrelated"]) {
    db.prepare("INSERT INTO information_schema.tables VALUES ('public', ?, 'BASE TABLE')").run(name);
    db.prepare(`INSERT INTO information_schema.columns
      SELECT 'public', ?, name, cid + 1 FROM pragma_table_info(?)`).run(name, name);
  }
  db.exec("INSERT INTO information_schema.columns VALUES ('other', 'unrelated', 'account_id', 1)");
  const selects = [];
  const result = await exportAccountDatabaseData({
    accountId: "alice",
    databaseReady: true,
    transactionImpl: (work) => work({
      query(sql, params) {
        if (!params) {
          const rows = db.prepare(sql).all();
          return { rows: rows.map(row => ({ ...row, column_names: JSON.parse(row.column_names) })) };
        }
        selects.push(sql);
        assert.deepEqual(params, ["alice"]);
        return { rows: db.prepare(sql).all({ $1: params[0] }) };
      },
    }),
  });
  assert.deepEqual(selects, [
    'SELECT "account_id", "created_at" FROM "account_password_credentials" WHERE account_id = $1',
    'SELECT "id", "account_id", "body" FROM "chat_messages" WHERE account_id = $1',
    'SELECT "account_id", "status" FROM "terminal_auth_requests" WHERE account_id = $1',
  ]);
  assert.equal(result.totalRows, 1);
  assert.equal(result.tables.chat_messages[0].body, "hello");
});
