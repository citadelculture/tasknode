#!/usr/bin/env bash
# Run on the operator host from the reviewed checkout. Announce success only after upload.
set -euo pipefail
umask 077
: "${WORK:?}" "${RELAY_APP:?}" "${RELAY_MACHINE:?}" "${RESTIC_REPOSITORY:?}" "${RESTIC_PASSWORD_FILE:?}"
exec 9>"$WORK/backup.lock"
flock -n 9
stage=$(mktemp -d "$WORK/backup.XXXXXXXX")
cleanup() {
  local status=$?
  rm -rf -- "$stage"
  fly ssh console -a "$RELAY_APP" --machine "$RELAY_MACHINE" -C "/opt/hive/database.sh cleanup" || status=1
  exit "$status"
}
trap cleanup EXIT
fly ssh console -a "$RELAY_APP" --machine "$RELAY_MACHINE" -C "/opt/hive/database.sh backup"
fly ssh sftp get -a "$RELAY_APP" --machine "$RELAY_MACHINE" /data/backup/hive.db "$stage/hive-backup.db"
test "$(sqlite3 -readonly "$stage/hive-backup.db" 'PRAGMA integrity_check')" = ok
# Include direct posts present in this exact SQLite snapshot.
sqlite3 -readonly -bail "$stage/hive-backup.db" 'SELECT content FROM event WHERE kind IN (0,1) AND hidden=0 AND (expires_at IS NULL OR expires_at>unixepoch()) ORDER BY id' > "$stage/relay.jsonl"
psql -XAt -v ON_ERROR_STOP=1 -f ops/hive-relay/history.sql > "$stage/website.jsonl"
test -s "$stage/relay.jsonl" && test -s "$stage/website.jsonl" || exit 1
fly machine list -a "$RELAY_APP" --json | jq -e --arg id "$RELAY_MACHINE" '
  map(select(.id==$id)) | select(length==1) | .[0].config |
  {image,services,checks,guest,metadata,restart,stop_config} | with_entries(select(.value!=null))
  | select((.services|length)>0 and (.image|length)>0)' > "$stage/machine.json"
(cd "$stage" && restic backup --tag "$RELAY_APP" .)
