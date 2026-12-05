#!/usr/bin/env bash
# Run as the approval owner when the reviewed account/key map changes.
set -euo pipefail
umask 077
rows=$(mktemp)
trap 'rm -f -- "$rows"' EXIT
jq -ser 'if length != 1 then error("expected one approval map") else .[0] end |
  if type=="object" and all(to_entries[]; (.key|test("^[A-Za-z0-9_-]+$")) and
  (.value|type=="string" and test("^[a-f0-9]{64}$"))) then
  [to_entries[] | [.key,.value] | @csv] | join("\n") else error("invalid approval file") end' "${VETTED_ROSTER:?}" > "$rows"
{
  echo 'BEGIN; LOCK TABLE hive_relay_approvals IN EXCLUSIVE MODE; DELETE FROM hive_relay_approvals;'
  echo 'COPY hive_relay_approvals(account_id,pubkey) FROM STDIN WITH (FORMAT csv);'
  sed '/^$/d' "$rows"
  echo '\.'
  echo 'COMMIT;'
} | psql -Xq -v ON_ERROR_STOP=1
