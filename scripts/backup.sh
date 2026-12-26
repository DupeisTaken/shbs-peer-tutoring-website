#!/usr/bin/env bash
# Database backup: preflight headroom check, private validated daily dumps with
# SHA-256 integrity sidecars, off-host upload, upload-aware age/byte rotation,
# optional dead-man's-switch heartbeats, and Prometheus textfile status telemetry.
# Schedule via cron, e.g.:  0 3 * * *  /bin/bash /opt/shbs/scripts/backup.sh >> /var/log/shbs-backup.log 2>&1
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_DIR"

# Safely load only POSTGRES_* and BACKUP_* assignments from .env without shell execution.
parse_env_file() {
  local file="$1" line key raw value loaded_keys=" "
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
      # Preserve explicit caller overrides while retaining last-line-wins within .env.
      if [[ -z "${!key+x}" || "$loaded_keys" == *" ${key} "* ]]; then
        printf -v "$key" '%s' "$value"
        export "$key"
        if [[ "$loaded_keys" != *" ${key} "* ]]; then
          loaded_keys="${loaded_keys}${key} "
        fi
      fi
    fi
  done < "$file"
}
if [ -f .env ]; then
  if command -v stat >/dev/null 2>&1; then
    env_mode="$(stat -c '%a' .env 2>/dev/null || stat -f '%Lp' .env 2>/dev/null || true)"
    if [[ "$env_mode" =~ ^[0-7]{3,4}$ ]] && (( (8#${env_mode} & 8#077) != 0 )); then
      echo "[backup] Warning: .env permissions are ${env_mode}; tighten with 'chmod 600 .env'." >&2
    fi
  fi
  parse_env_file .env
fi

BACKUP_DUMP_TIMEOUT="${BACKUP_DUMP_TIMEOUT:-3600}"
BACKUP_UPLOAD_TIMEOUT="${BACKUP_UPLOAD_TIMEOUT:-1800}"
BACKUP_UPLOAD_RETRIES="${BACKUP_UPLOAD_RETRIES:-3}"
BACKUP_UPLOAD_RETRY_DELAY="${BACKUP_UPLOAD_RETRY_DELAY:-5}"
BACKUP_LOCK_WAIT_TIMEOUT="${BACKUP_LOCK_WAIT_TIMEOUT:-60000}"
BACKUP_GZIP_LEVEL="${BACKUP_GZIP_LEVEL:-6}"
BACKUP_MIN_FREE_MIB="${BACKUP_MIN_FREE_MIB:-512}"
BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
BACKUP_MAX_LOCAL_MIB="${BACKUP_MAX_LOCAL_MIB:-0}"

require_uint() {
  local name="$1" val="$2" min="$3" max="$4"
  if [[ ! "$val" =~ ^[0-9]+$ ]] || ((10#$val < min || 10#$val > max)); then
    echo "[backup] $name must be an integer between $min and $max." >&2
    exit 1
  fi
}

require_uint BACKUP_DUMP_TIMEOUT "$BACKUP_DUMP_TIMEOUT" 1 86400
require_uint BACKUP_UPLOAD_TIMEOUT "$BACKUP_UPLOAD_TIMEOUT" 1 86400
require_uint BACKUP_UPLOAD_RETRIES "$BACKUP_UPLOAD_RETRIES" 1 5
require_uint BACKUP_UPLOAD_RETRY_DELAY "$BACKUP_UPLOAD_RETRY_DELAY" 0 300
require_uint BACKUP_LOCK_WAIT_TIMEOUT "$BACKUP_LOCK_WAIT_TIMEOUT" 1000 3600000
require_uint BACKUP_GZIP_LEVEL "$BACKUP_GZIP_LEVEL" 1 9
require_uint BACKUP_MIN_FREE_MIB "$BACKUP_MIN_FREE_MIB" 0 1048576
require_uint BACKUP_RETENTION_DAYS "$BACKUP_RETENTION_DAYS" 0 3650
require_uint BACKUP_MAX_LOCAL_MIB "$BACKUP_MAX_LOCAL_MIB" 0 1048576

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
if [[ -n "${BACKUP_RCLONE_REMOTE:-}" ]]; then
  if [[ "$BACKUP_RCLONE_REMOTE" == -* || "$BACKUP_RCLONE_REMOTE" == *$'\n'* || "$BACKUP_RCLONE_REMOTE" == *$'\r'* ]]; then
    echo "[backup] BACKUP_RCLONE_REMOTE cannot start with '-' or contain line breaks." >&2
    exit 1
  fi
fi
if [[ -n "${BACKUP_S3_URI:-}" ]]; then
  if [[ ! "$BACKUP_S3_URI" =~ ^s3://[^[:space:][:cntrl:]]+$ ]]; then
    echo "[backup] BACKUP_S3_URI must start with s3:// and contain no whitespace or control characters." >&2
    exit 1
  fi
fi
if [[ -n "${BACKUP_SCP_DEST:-}" ]]; then
  if [[ "$BACKUP_SCP_DEST" == -* || "$BACKUP_SCP_DEST" == *$'\n'* || "$BACKUP_SCP_DEST" == *$'\r'* ]]; then
    echo "[backup] BACKUP_SCP_DEST cannot start with '-' or contain line breaks." >&2
    exit 1
  fi
fi
if [[ -n "${BACKUP_AGE_RECIPIENT:-}" ]]; then
  if [[ "$BACKUP_AGE_RECIPIENT" == -* || "$BACKUP_AGE_RECIPIENT" =~ [[:space:][:cntrl:]] ]]; then
    echo "[backup] BACKUP_AGE_RECIPIENT cannot start with '-' or contain whitespace or control characters." >&2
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
  local escaped_url="${url//\\/\\\\}"
  escaped_url="${escaped_url//\"/\\\"}"
  # Pass heartbeat URL via curl stdin (-K -) so secret ping tokens never appear on argv.
  if ! printf 'url = "%s"\n' "$escaped_url" | curl -fsS --max-time 10 -K - >/dev/null 2>&1; then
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

fsync_paths_strict() {
  (( $# > 0 )) || return 0
  if ! command -v sync >/dev/null 2>&1; then
    echo "[backup] sync is required to guarantee durable backup publication." >&2
    return 1
  fi
  if ! sync -- "$@"; then
    echo "[backup] Failed to fsync backup publication path(s)." >&2
    return 1
  fi
  return 0
}

fsync_paths_best_effort() {
  (( $# > 0 )) || return 0
  if command -v sync >/dev/null 2>&1; then
    sync -- "$@" >/dev/null 2>&1 || true
  fi
  return 0
}

write_status_file_unlocked() {
  local exit_code="$1" lock_blocked="$2" size_bytes="$3"
  local end_epoch duration last_success status_tmp mv_attempt mv_ok=0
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
  status_tmp="$BACKUP_DIR/.backup-status.prom.tmp.$$.${RANDOM:-0}"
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
  fsync_paths_best_effort "$status_tmp"
  for ((mv_attempt = 1; mv_attempt <= 3; mv_attempt++)); do
    if mv -f -- "$status_tmp" "$STATUS_FILE"; then
      mv_ok=1
      break
    fi
  done
  if (( mv_ok == 0 )); then
    rm -f -- "$status_tmp" || true
    echo "[backup] Warning: could not publish backup status file." >&2
  fi
  return 0
}

write_status_file() {
  local status_lock="$BACKUP_DIR/.backup-status.lock"
  if command -v flock >/dev/null 2>&1; then
    if [[ -L "$status_lock" ]]; then
      echo "[backup] Warning: refusing symlinked status lock; skipping status file update to avoid race." >&2
      return 0
    fi
    local lock_rc=0
    (
      flock -w 5 9 2>/dev/null || exit 99
      write_status_file_unlocked "$@"
    ) 9>>"$status_lock" || lock_rc=$?
    if (( lock_rc != 0 )); then
      echo "[backup] Warning: could not acquire status lock; skipping status file update to avoid race." >&2
    fi
    return 0
  fi
  write_status_file_unlocked "$@"
}

# Keep ownership for the entire dump/upload/rotation lifecycle. A mkdir lock also
# fails closed after SIGKILL or power loss; never guess that a PID/lock is stale.
LOCK_DIR="$BACKUP_DIR/.backup.lock"
OWNER_FILE="$LOCK_DIR/owner"
if ! mkdir -m 700 -- "$LOCK_DIR"; then
  owner_summary=""
  if [[ -f "$OWNER_FILE" && ! -L "$OWNER_FILE" && -r "$OWNER_FILE" ]]; then
    owner_raw=""
    IFS= read -r -n 256 owner_raw < "$OWNER_FILE" || true
    owner_summary="$(printf '%s' "$owner_raw" | LC_ALL=C awk '{ gsub(/[^[:print:]]/, " "); gsub(/[[:space:]]+/, " "); sub(/^ /, ""); sub(/ $/, ""); print substr($0, 1, 200); exit }')"
  fi
  if [[ -n "$owner_summary" ]]; then
    echo "[backup] Backup lock exists or cannot be created: $LOCK_DIR (${owner_summary}). Inspect the owner before retrying." >&2
  else
    echo "[backup] Backup lock exists or cannot be created: $LOCK_DIR. Inspect the owner before retrying." >&2
  fi
  write_status_file 1 1 0
  send_heartbeat "/fail"
  exit 1
fi
TEMP_FILE=""
TEMP_SHA_FILE=""
TEMP_AGE_FILE=""
TEMP_AGE_SHA_FILE=""
RETENTION_LIST="$LOCK_DIR/retention.list"
BUDGET_LIST="$LOCK_DIR/budget.list"
cleanup() {
  local status=$?
  trap - EXIT
  # These exact paths belong to this invocation. Never sweep other partials.
  if [[ -n "$TEMP_FILE" ]]; then rm -f -- "$TEMP_FILE" || status=1; fi
  if [[ -n "$TEMP_SHA_FILE" ]]; then rm -f -- "$TEMP_SHA_FILE" || status=1; fi
  if [[ -n "$TEMP_AGE_FILE" ]]; then rm -f -- "$TEMP_AGE_FILE" || status=1; fi
  if [[ -n "$TEMP_AGE_SHA_FILE" ]]; then rm -f -- "$TEMP_AGE_SHA_FILE" || status=1; fi
  rm -f -- "$OWNER_FILE" "$RETENTION_LIST" "$BUDGET_LIST" || status=1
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

boot_id="unknown"
if [[ -r /proc/sys/kernel/random/boot_id ]]; then
  IFS= read -r boot_id < /proc/sys/kernel/random/boot_id || boot_id="unknown"
  boot_id="${boot_id%$'\r'}"
  [[ -n "$boot_id" ]] || boot_id="unknown"
fi
printf 'owner=backup pid=%s boot_id=%s started_epoch=%s\n' "$$" "$boot_id" "$START_EPOCH" > "$OWNER_FILE"

send_heartbeat "/start"

# Verify filesystem headroom before staging a dump so a constrained 40 GiB disk
# cannot be filled to 100% by a backup run.
if ((10#$BACKUP_MIN_FREE_MIB > 0)); then
  if ! command -v df >/dev/null 2>&1; then
    echo "[backup] df is required to verify BACKUP_MIN_FREE_MIB headroom." >&2
    exit 1
  fi
  avail_kib="$(df -Pk -- "$BACKUP_DIR" | awk 'NR==2 { print $4 }')"
  if [[ ! "$avail_kib" =~ ^[0-9]+$ ]]; then
    echo "[backup] Unable to read available space for $BACKUP_DIR." >&2
    exit 1
  fi
  required_kib=$((10#$BACKUP_MIN_FREE_MIB * 1024))
  latest_archive=""
  latest_suffix=""
  find "$BACKUP_DIR" -maxdepth 1 -type f -name '*.sql.gz' -print0 > "$RETENTION_LIST"
  while IFS= read -r -d '' candidate; do
    name="${candidate##*/}"
    [[ "$name" == "${POSTGRES_DB}-daily-"* ]] || continue
    suffix="${name#"${POSTGRES_DB}-daily-"}"
    [[ "$suffix" =~ ^[0-9]{8}-[0-9]{6}-[A-Za-z0-9]{10}\.sql\.gz$ ]] || continue
    if [[ -z "$latest_archive" || "$candidate" -nt "$latest_archive" ]] || \
       { [[ ! "$latest_archive" -nt "$candidate" ]] && [[ "$suffix" > "$latest_suffix" ]]; }; then
      latest_archive="$candidate"
      latest_suffix="$suffix"
    fi
  done < "$RETENTION_LIST"
  rm -f -- "$RETENTION_LIST"
  if [[ -n "$latest_archive" ]]; then
    latest_bytes="$(wc -c < "$latest_archive" | awk '{ print $1 }')"
    if [[ "$latest_bytes" =~ ^[0-9]+$ ]]; then
      latest_kib=$(( (10#$latest_bytes + 1023) / 1024 ))
      dynamic_kib=$(( (latest_kib * 5 + 3) / 4 + 65536 ))
      if (( dynamic_kib > required_kib )); then
        required_kib=$dynamic_kib
      fi
    fi
  fi
  if ((10#$avail_kib < required_kib)); then
    echo "[backup] Insufficient free space in $BACKUP_DIR (${avail_kib} KiB available, ${required_kib} KiB required)." >&2
    exit 1
  fi
fi

# Check configured upload tools before spending time on a dump. No rotation is
# permitted until every configured transfer has returned success.
HAS_REMOTE=0
for setting in BACKUP_RCLONE_REMOTE BACKUP_S3_URI BACKUP_SCP_DEST; do
  if [[ -z "${!setting:-}" ]]; then continue; fi
  HAS_REMOTE=1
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
if (( HAS_REMOTE == 1 )) && [[ -n "${BACKUP_AGE_RECIPIENT:-}" ]]; then
  if ! command -v age >/dev/null 2>&1; then
    echo "[backup] BACKUP_AGE_RECIPIENT is set but age is not installed." >&2
    exit 1
  fi
fi

TEMP_FILE="$(mktemp "$LOCK_DIR/dump.partial.XXXXXXXXXX")"
TEMP_SHA_FILE="${TEMP_FILE}.sha256"
TS="$(date +%Y%m%d-%H%M%S)"
FILE="$BACKUP_DIR/${POSTGRES_DB}-daily-${TS}-${TEMP_FILE##*.}.sql.gz"
SHA_FILE="${FILE}.sha256"

# Exclude purely ephemeral rate-limit, lease, and short-lived CAPTCHA token DATA
# (schema DDL stays intact; operator-reconcile already clears these on restore).
echo "[backup] Dumping ${POSTGRES_DB} into private staging."
timeout -k 10 -- "$BACKUP_DUMP_TIMEOUT" docker compose exec -T db pg_dump \
  --encoding=UTF8 \
  --no-owner \
  --no-privileges \
  --lock-wait-timeout="$BACKUP_LOCK_WAIT_TIMEOUT" \
  --exclude-table-data='public."SignupLease"' \
  --exclude-table-data='public."CaptchaGrant"' \
  --exclude-table-data='public."CaptchaProof"' \
  --exclude-table-data='public."SignupQuota"' \
  --exclude-table-data='public."PublicApplicationRateLimit"' \
  -U "$POSTGRES_USER" "$POSTGRES_DB" | gzip "-$BACKUP_GZIP_LEVEL" > "$TEMP_FILE"

# Single-read full decompression + plain pg_dump framing validation.
# Consuming the whole stream to EOF under pipefail catches gzip CRC,
# truncation, and trailing-garbage errors without a redundant gzip -t pass.
if ! gzip -cd -- "$TEMP_FILE" | LC_ALL=C awk '
  !/^-- / { next }
  /^-- PostgreSQL database dump$/ { header = 1 }
  /^-- PostgreSQL database dump complete$/ { if (header) complete = 1 }
  END { exit !(header && complete) }
'; then
  echo "[backup] Archive is not a complete plain PostgreSQL dump; nothing published." >&2
  exit 1
fi

# Generate cryptographic SHA-256 verification sidecar before atomic publication.
# Feed via stdin so paths with backslashes never trigger GNU sha256sum escaping.
if command -v sha256sum >/dev/null 2>&1; then
  archive_sha256="$(sha256sum < "$TEMP_FILE" | awk '{ print $1 }')"
else
  archive_sha256="$(shasum -a 256 < "$TEMP_FILE" | awk '{ print $1 }')"
fi
if [[ ! "$archive_sha256" =~ ^[0-9a-f]{64}$ ]]; then
  echo "[backup] Failed to compute SHA-256 digest for staged backup." >&2
  exit 1
fi
printf '%s  %s\n' "$archive_sha256" "${FILE##*/}" > "$TEMP_SHA_FILE"

# Same-filesystem hard-link publication is atomic and refuses an existing name.
# A failed publication cannot overwrite a prior recovery point.
fsync_paths_strict "$TEMP_FILE" "$TEMP_SHA_FILE"
ln -T -- "$TEMP_FILE" "$FILE"
rm -- "$TEMP_FILE"
TEMP_FILE=""
ln -T -- "$TEMP_SHA_FILE" "$SHA_FILE"
rm -- "$TEMP_SHA_FILE"
TEMP_SHA_FILE=""
fsync_paths_strict "$BACKUP_DIR"
BACKUP_SIZE_BYTES="$(wc -c < "$FILE" | awk '{print $1}')"
if [[ ! "$BACKUP_SIZE_BYTES" =~ ^[0-9]+$ ]]; then
  BACKUP_SIZE_BYTES=0
fi
echo "[backup] Published validated local backup: ${FILE} (sha256:${archive_sha256})"

run_upload_with_retry() {
  local label="$1"
  shift
  local start_sec="$SECONDS" elapsed remaining attempt rc sleep_secs
  for ((attempt = 1; attempt <= 10#$BACKUP_UPLOAD_RETRIES; attempt++)); do
    elapsed=$(( SECONDS - start_sec ))
    remaining=$(( 10#$BACKUP_UPLOAD_TIMEOUT - elapsed ))
    if (( remaining <= 0 )); then
      echo "[backup] ${label} upload exceeded total timeout (${BACKUP_UPLOAD_TIMEOUT}s)." >&2
      return 124
    fi
    rc=0
    timeout -k 5 -- "$remaining" "$@" || rc=$?
    if (( rc == 0 )); then
      return 0
    fi
    if (( attempt >= 10#$BACKUP_UPLOAD_RETRIES )); then
      return "$rc"
    fi
    elapsed=$(( SECONDS - start_sec ))
    remaining=$(( 10#$BACKUP_UPLOAD_TIMEOUT - elapsed ))
    if (( remaining <= 0 )); then
      echo "[backup] ${label} upload exhausted total timeout (${BACKUP_UPLOAD_TIMEOUT}s) before retry." >&2
      return 124
    fi
    sleep_secs=$((10#$BACKUP_UPLOAD_RETRY_DELAY))
    if (( sleep_secs > 0 )); then
      if (( sleep_secs >= remaining )); then
        echo "[backup] ${label} upload has insufficient remaining timeout (${remaining}s) for retry delay (${sleep_secs}s)." >&2
        return 124
      fi
      echo "[backup] Warning: ${label} upload failed (attempt ${attempt}/${BACKUP_UPLOAD_RETRIES}, exit ${rc}); retrying in ${sleep_secs}s." >&2
      sleep "$sleep_secs"
    else
      echo "[backup] Warning: ${label} upload failed (attempt ${attempt}/${BACKUP_UPLOAD_RETRIES}, exit ${rc}); retrying immediately." >&2
    fi
  done
  return 1
}

upload_file() {
  local target_file="$1"
  if [ -n "${BACKUP_RCLONE_REMOTE:-}" ]; then
    echo "[backup] Copying ${target_file} to rclone remote ${BACKUP_RCLONE_REMOTE}"
    run_upload_with_retry "rclone" rclone copy -- "$target_file" "$BACKUP_RCLONE_REMOTE"
  fi

  if [ -n "${BACKUP_S3_URI:-}" ]; then
    local s3_target="${BACKUP_S3_URI%/}/${target_file##*/}"
    echo "[backup] Copying ${target_file} to S3 URI ${s3_target}"
    run_upload_with_retry "S3" aws s3 cp "$target_file" "$s3_target"
  fi

  if [ -n "${BACKUP_SCP_DEST:-}" ]; then
    echo "[backup] Copying ${target_file} to SCP destination ${BACKUP_SCP_DEST}"
    run_upload_with_retry "SCP" scp -o BatchMode=yes -o ConnectTimeout=30 -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -- "$target_file" "$BACKUP_SCP_DEST"
  fi
}

if (( HAS_REMOTE == 1 )); then
  if [[ -n "${BACKUP_AGE_RECIPIENT:-}" ]]; then
    AGE_BASENAME="${FILE##*/}.age"
    TEMP_AGE_FILE="$LOCK_DIR/${AGE_BASENAME}"
    TEMP_AGE_SHA_FILE="${TEMP_AGE_FILE}.sha256"
    echo "[backup] Encrypting off-host staging copy with age recipient."
    age -r "$BACKUP_AGE_RECIPIENT" -o "$TEMP_AGE_FILE" -- "$FILE"
    if command -v sha256sum >/dev/null 2>&1; then
      age_sha256="$(sha256sum < "$TEMP_AGE_FILE" | awk '{ print $1 }')"
    else
      age_sha256="$(shasum -a 256 < "$TEMP_AGE_FILE" | awk '{ print $1 }')"
    fi
    if [[ ! "$age_sha256" =~ ^[0-9a-f]{64}$ ]]; then
      echo "[backup] Failed to compute SHA-256 digest for encrypted backup." >&2
      exit 1
    fi
    printf '%s  %s\n' "$age_sha256" "$AGE_BASENAME" > "$TEMP_AGE_SHA_FILE"
    upload_file "$TEMP_AGE_FILE"
    upload_file "$TEMP_AGE_SHA_FILE"
    rm -f -- "$TEMP_AGE_FILE" "$TEMP_AGE_SHA_FILE"
    TEMP_AGE_FILE=""
    TEMP_AGE_SHA_FILE=""
  elif [[ "${BACKUP_ALLOW_UNENCRYPTED_REMOTE:-0}" == "1" ]]; then
    echo "[backup] Warning: BACKUP_ALLOW_UNENCRYPTED_REMOTE=1 is set; uploading unencrypted backup to remote destination. Configure BACKUP_AGE_RECIPIENT." >&2
    upload_file "$FILE"
    upload_file "$SHA_FILE"
  else
    echo "[backup] Refusing unencrypted off-host upload: set BACKUP_AGE_RECIPIENT (or temporary BACKUP_ALLOW_UNENCRYPTED_REMOTE=1). Local backup preserved at ${FILE}." >&2
    exit 1
  fi
fi

is_owned_unheld_rotatable() {
  local candidate="$1" name suffix
  name="${candidate##*/}"
  [[ "$name" == "${POSTGRES_DB}-daily-"* ]] || return 1
  suffix="${name#"${POSTGRES_DB}-daily-"}"
  [[ "$suffix" =~ ^[0-9]{8}-[0-9]{6}-[A-Za-z0-9]{10}\.sql\.gz$ ]] || return 1
  [[ "$candidate" != "$FILE" ]] || return 1
  # Any marker, including a directory or dangling symlink, conservatively holds it.
  [[ ! -e "$candidate.hold" && ! -L "$candidate.hold" ]] || return 1
  return 0
}

# Only this script's daily namespace is retention-owned. Legacy archives, release
# checkpoints, nested recovery-hold directories and other databases stay intact.
# Default BACKUP_RETENTION_DAYS=14 preserves find's -mtime +14 boundary.
find "$BACKUP_DIR" -maxdepth 1 -type f -name '*.sql.gz' -mtime "+$BACKUP_RETENTION_DAYS" -print0 > "$RETENTION_LIST"
while IFS= read -r -d '' candidate; do
  is_owned_unheld_rotatable "$candidate" || continue
  rm -- "$candidate"
  if [[ -f "$candidate.sha256" && ! -L "$candidate.sha256" ]]; then
    rm -- "$candidate.sha256"
  fi
done < "$RETENTION_LIST"

# Optional local byte-budget cap: after verified off-host upload and age rotation,
# prune oldest owned unheld daily archives until total bytes fit BACKUP_MAX_LOCAL_MIB.
# Requires at least one configured off-host remote (all configured uploads already
# succeeded above) and always preserves the current publication and every .hold archive.
if ((10#$BACKUP_MAX_LOCAL_MIB > 0)); then
  if [[ -z "${BACKUP_RCLONE_REMOTE:-}" && -z "${BACKUP_S3_URI:-}" && -z "${BACKUP_SCP_DEST:-}" ]]; then
    echo "[backup] Warning: BACKUP_MAX_LOCAL_MIB is set but no off-host remote (BACKUP_RCLONE_REMOTE, BACKUP_S3_URI, BACKUP_SCP_DEST) is configured; skipping local byte-budget pruning." >&2
  else
    max_bytes=$((10#$BACKUP_MAX_LOCAL_MIB * 1048576))
    total_bytes=0
    : > "$BUDGET_LIST"
    find "$BACKUP_DIR" -maxdepth 1 -type f -name '*.sql.gz' -print0 > "$RETENTION_LIST"
    while IFS= read -r -d '' candidate; do
      name="${candidate##*/}"
      [[ "$name" == "${POSTGRES_DB}-daily-"* ]] || continue
      suffix="${name#"${POSTGRES_DB}-daily-"}"
      [[ "$suffix" =~ ^[0-9]{8}-[0-9]{6}-[A-Za-z0-9]{10}\.sql\.gz$ ]] || continue
      [[ ! -e "$candidate.hold" && ! -L "$candidate.hold" ]] || continue
      size="$(wc -c < "$candidate" | awk '{ print $1 }')"
      [[ "$size" =~ ^[0-9]+$ ]] || continue
      total_bytes=$((total_bytes + 10#$size))
      if [[ "$candidate" != "$FILE" ]]; then
        # Store only the validated ASCII suffix and byte size so unusual characters
        # (spaces, tabs, newlines) in BACKUP_DIR or POSTGRES_DB stay NUL-safe.
        printf '%s %s\n' "$suffix" "$size" >> "$BUDGET_LIST"
      fi
    done < "$RETENTION_LIST"
    if ((total_bytes > max_bytes)) && [[ -s "$BUDGET_LIST" ]]; then
      while IFS=' ' read -r suffix size; do
        ((total_bytes > max_bytes)) || break
        candidate="${BACKUP_DIR%/}/${POSTGRES_DB}-daily-${suffix}"
        is_owned_unheld_rotatable "$candidate" || continue
        rm -- "$candidate"
        if [[ -f "$candidate.sha256" && ! -L "$candidate.sha256" ]]; then
          rm -- "$candidate.sha256"
        fi
        total_bytes=$((total_bytes - 10#$size))
      done < <(LC_ALL=C sort "$BUDGET_LIST")
    fi
  fi
fi

echo "[backup] Done. Configured uploads and daily retention completed."
