#!/usr/bin/env bash
# Database backup: private validated daily dumps, upload-aware 14-day rotation,
# optional dead-man's-switch heartbeats, and Prometheus textfile status telemetry.
# Schedule via cron, e.g.:  0 3 * * *  /opt/shbs/scripts/backup.sh >> /var/log/shbs-backup.log 2>&1
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_DIR"

# Safely load only POSTGRES_* and BACKUP_* assignments from .env without shell execution.
parse_env_file() {
  local file="$1" line key raw value
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*($|#) ]] && continue
    if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?((POSTGRES|BACKUP)_[A-Z0-9_]+)=(.*)$ ]]; then
      key="${BASH_REMATCH[2]}"
      raw="${BASH_REMATCH[4]}"
      if [[ "$raw" =~ ^\$\'(.*)\'[[:space:]]*$ ]]; then
        value="${BASH_REMATCH[1]}"
        value="${value//\\n/$'\n'}"
        value="${value//\\r/$'\r'}"
        value="${value//\\\'/\'}"
        value="${value//\\\\/\\}"
      elif [[ "$raw" =~ ^\'(.*)\'[[:space:]]*$ ]]; then
        value="${BASH_REMATCH[1]}"
      elif [[ "$raw" =~ ^\"(.*)\"[[:space:]]*$ ]]; then
        value="${BASH_REMATCH[1]}"
      else
        value="$raw"
      fi
      printf -v "$key" '%s' "$value"
      export "$key"
    fi
  done < "$file"
}
if [ -f .env ]; then
  parse_env_file .env
fi

BACKUP_DUMP_TIMEOUT="${BACKUP_DUMP_TIMEOUT:-3600}"
BACKUP_UPLOAD_TIMEOUT="${BACKUP_UPLOAD_TIMEOUT:-1800}"

BACKUP_DIR="${BACKUP_DIR:-$PROJECT_DIR/backups}"
umask 077
: "${POSTGRES_DB:?POSTGRES_DB must be configured}"
: "${POSTGRES_USER:?POSTGRES_USER must be configured}"
# The database is also a filename prefix. Never allow it to select another path.
if [[ "$POSTGRES_DB" == */* || "$POSTGRES_DB" == *$'\n'* || "$POSTGRES_DB" == *$'\r'* ]]; then
  echo "[backup] POSTGRES_DB cannot contain path separators or line breaks." >&2
  exit 1
fi
if [[ -n "${BACKUP_HEARTBEAT_URL:-}" ]]; then
  if [[ ! "$BACKUP_HEARTBEAT_URL" =~ ^https?://[^[:space:][:cntrl:]]+$ ]]; then
    echo "[backup] BACKUP_HEARTBEAT_URL must start with http:// or https:// and contain no whitespace or control characters." >&2
    exit 1
  fi
fi

mkdir -p -m 700 -- "$BACKUP_DIR"
BACKUP_DIR="$(cd -- "$BACKUP_DIR" && pwd -P)"
STATUS_FILE="$BACKUP_DIR/.backup-status.prom"

START_EPOCH="$(date +%s)"
if [[ ! "$START_EPOCH" =~ ^[0-9]+$ ]]; then
  START_EPOCH=0
fi
BACKUP_SIZE_BYTES=0

send_heartbeat() {
  local suffix="$1"
  if [[ -z "${BACKUP_HEARTBEAT_URL:-}" ]]; then
    return 0
  fi
  if ! command -v curl >/dev/null 2>&1; then
    echo "[backup] Warning: BACKUP_HEARTBEAT_URL is set but curl is not installed; skipping heartbeat." >&2
    return 0
  fi
  local base="${BACKUP_HEARTBEAT_URL%/}"
  local url="${base}${suffix}"
  if ! curl -fsS --max-time 10 -- "$url" >/dev/null 2>&1; then
    echo "[backup] Warning: heartbeat ping (${suffix:-success}) failed." >&2
  fi
  return 0
}

read_prior_last_success() {
  local line
  if [[ -f "$STATUS_FILE" && -r "$STATUS_FILE" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      if [[ "$line" =~ ^shbs_backup_last_success_timestamp_seconds[[:space:]]+([0-9]+)$ ]]; then
        printf '%s' "${BASH_REMATCH[1]}"
        return 0
      fi
    done < "$STATUS_FILE"
  fi
  printf '0'
}

write_status_file() {
  local exit_code="$1" lock_blocked="$2" size_bytes="$3"
  local end_epoch duration last_success status_tmp
  end_epoch="$(date +%s)"
  if [[ ! "$end_epoch" =~ ^[0-9]+$ ]]; then
    end_epoch=0
  fi
  duration=$(( end_epoch - START_EPOCH ))
  if (( duration < 0 )); then
    duration=0
  fi
  if (( exit_code == 0 )); then
    last_success="$end_epoch"
  else
    last_success="$(read_prior_last_success)"
  fi
  status_tmp="$BACKUP_DIR/.backup-status.prom.tmp.$$"
  if ! printf '%s\n' \
    "# HELP shbs_backup_last_attempt_timestamp_seconds Unix timestamp of the last backup attempt." \
    "# TYPE shbs_backup_last_attempt_timestamp_seconds gauge" \
    "shbs_backup_last_attempt_timestamp_seconds ${end_epoch}" \
    "# HELP shbs_backup_last_success_timestamp_seconds Unix timestamp of the last successful backup." \
    "# TYPE shbs_backup_last_success_timestamp_seconds gauge" \
    "shbs_backup_last_success_timestamp_seconds ${last_success}" \
    "# HELP shbs_backup_last_exit_code Exit code of the last backup run (0 indicates success)." \
    "# TYPE shbs_backup_last_exit_code gauge" \
    "shbs_backup_last_exit_code ${exit_code}" \
    "# HELP shbs_backup_lock_blocked Whether the last backup attempt was blocked by an existing .backup.lock (1=blocked, 0=not blocked)." \
    "# TYPE shbs_backup_lock_blocked gauge" \
    "shbs_backup_lock_blocked ${lock_blocked}" \
    "# HELP shbs_backup_size_bytes Size in bytes of the published backup archive from the last run." \
    "# TYPE shbs_backup_size_bytes gauge" \
    "shbs_backup_size_bytes ${size_bytes}" \
    "# HELP shbs_backup_duration_seconds Wall-clock duration in seconds of the last backup run." \
    "# TYPE shbs_backup_duration_seconds gauge" \
    "shbs_backup_duration_seconds ${duration}" \
    > "$status_tmp"
  then
    rm -f -- "$status_tmp" || true
    echo "[backup] Warning: could not write backup status file." >&2
    return 0
  fi
  if ! mv -f -- "$status_tmp" "$STATUS_FILE"; then
    rm -f -- "$status_tmp" || true
    echo "[backup] Warning: could not publish backup status file." >&2
  fi
  return 0
}

# Keep ownership for the entire dump/upload/rotation lifecycle. A mkdir lock also
# fails closed after SIGKILL or power loss; never guess that a PID/lock is stale.
LOCK_DIR="$BACKUP_DIR/.backup.lock"
if ! mkdir -m 700 -- "$LOCK_DIR"; then
  echo "[backup] Backup lock exists or cannot be created: $LOCK_DIR. Inspect the owner before retrying." >&2
  write_status_file 1 1 0
  send_heartbeat "/fail"
  exit 1
fi
TEMP_FILE=""
RETENTION_LIST="$LOCK_DIR/retention.list"
cleanup() {
  local status=$?
  trap - EXIT
  # These exact paths belong to this invocation. Never sweep other partials.
  if [[ -n "$TEMP_FILE" ]]; then rm -f -- "$TEMP_FILE" || status=1; fi
  rm -f -- "$RETENTION_LIST" || status=1
  rmdir -- "$LOCK_DIR" || status=1
  write_status_file "$status" 0 "$BACKUP_SIZE_BYTES"
  if (( status == 0 )); then
    send_heartbeat ""
  else
    send_heartbeat "/fail"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

send_heartbeat "/start"

# Check configured upload tools before spending time on a dump. No rotation is
# permitted until every configured transfer has returned success.
for setting in BACKUP_RCLONE_REMOTE BACKUP_S3_URI BACKUP_SCP_DEST; do
  if [[ -z "${!setting:-}" ]]; then continue; fi
  case "$setting" in
    BACKUP_RCLONE_REMOTE) tool=rclone ;;
    BACKUP_S3_URI) tool=aws ;;
    BACKUP_SCP_DEST) tool=scp ;;
  esac
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "[backup] $setting is set but $tool is not installed." >&2
    exit 1
  fi
done

TEMP_FILE="$(mktemp "$LOCK_DIR/dump.partial.XXXXXXXXXX")"
TS="$(date +%Y%m%d-%H%M%S)"
FILE="$BACKUP_DIR/${POSTGRES_DB}-daily-${TS}-${TEMP_FILE##*.}.sql.gz"

echo "[backup] Dumping ${POSTGRES_DB} into private staging."
timeout -- "$BACKUP_DUMP_TIMEOUT" docker compose exec -T db pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB" | gzip > "$TEMP_FILE"
gzip -t -- "$TEMP_FILE"
# CRC integrity alone accepts an empty gzip. Require the plain pg_dump framing,
# consuming the whole stream so pipefail also catches decompression errors.
if ! gzip -cd -- "$TEMP_FILE" | awk '
  /^-- PostgreSQL database dump$/ { header = 1 }
  /^-- PostgreSQL database dump complete$/ { if (header) complete = 1 }
  END { exit !(header && complete) }
'; then
  echo "[backup] Archive is not a complete plain PostgreSQL dump; nothing published." >&2
  exit 1
fi
# Same-filesystem hard-link publication is atomic and refuses an existing name.
# A failed publication cannot overwrite a prior recovery point.
ln -T -- "$TEMP_FILE" "$FILE"
rm -- "$TEMP_FILE"
TEMP_FILE=""
BACKUP_SIZE_BYTES="$(wc -c < "$FILE" | awk '{print $1}')"
if [[ ! "$BACKUP_SIZE_BYTES" =~ ^[0-9]+$ ]]; then
  BACKUP_SIZE_BYTES=0
fi
echo "[backup] Published validated local backup: ${FILE}"

if [ -n "${BACKUP_RCLONE_REMOTE:-}" ]; then
  echo "[backup] Copying ${FILE} to rclone remote ${BACKUP_RCLONE_REMOTE}"
  timeout -- "$BACKUP_UPLOAD_TIMEOUT" rclone copy "$FILE" "$BACKUP_RCLONE_REMOTE"
fi

if [ -n "${BACKUP_S3_URI:-}" ]; then
  S3_TARGET="${BACKUP_S3_URI%/}/${FILE##*/}"
  echo "[backup] Copying ${FILE} to S3 URI ${S3_TARGET}"
  timeout -- "$BACKUP_UPLOAD_TIMEOUT" aws s3 cp "$FILE" "$S3_TARGET"
fi

if [ -n "${BACKUP_SCP_DEST:-}" ]; then
  echo "[backup] Copying ${FILE} to SCP destination ${BACKUP_SCP_DEST}"
  timeout -- "$BACKUP_UPLOAD_TIMEOUT" scp -o BatchMode=yes -o ConnectTimeout=30 -- "$FILE" "$BACKUP_SCP_DEST"
fi

# Only this script's daily namespace is retention-owned. Legacy archives, release
# checkpoints, nested recovery-hold directories and other databases stay intact.
# Preserve find's existing -mtime +14 boundary (15 completed 24-hour periods).
find "$BACKUP_DIR" -maxdepth 1 -type f -name '*.sql.gz' -mtime +14 -print0 > "$RETENTION_LIST"
while IFS= read -r -d '' candidate; do
  name="${candidate##*/}"
  [[ "$name" == "${POSTGRES_DB}-daily-"* ]] || continue
  suffix="${name#"${POSTGRES_DB}-daily-"}"
  [[ "$suffix" =~ ^[0-9]{8}-[0-9]{6}-[A-Za-z0-9]{10}\.sql\.gz$ ]] || continue
  [[ "$candidate" != "$FILE" ]] || continue
  # Any marker, including a directory or dangling symlink, conservatively holds it.
  [[ ! -e "$candidate.hold" && ! -L "$candidate.hold" ]] || continue
  rm -- "$candidate"
done < "$RETENTION_LIST"

echo "[backup] Done. Configured uploads and daily retention completed."
