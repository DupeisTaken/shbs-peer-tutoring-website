#!/usr/bin/env bash
# Database backup: preflight headroom check, private validated daily dumps with
# SHA-256 integrity sidecars, off-host upload, and upload-aware age/byte rotation.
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
BACKUP_LOCK_WAIT_TIMEOUT="${BACKUP_LOCK_WAIT_TIMEOUT:-60000}"
BACKUP_GZIP_LEVEL="${BACKUP_GZIP_LEVEL:-9}"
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
mkdir -p -m 700 -- "$BACKUP_DIR"
BACKUP_DIR="$(cd -- "$BACKUP_DIR" && pwd -P)"

# Keep ownership for the entire dump/upload/rotation lifecycle. A mkdir lock also
# fails closed after SIGKILL or power loss; never guess that a PID/lock is stale.
LOCK_DIR="$BACKUP_DIR/.backup.lock"
if ! mkdir -m 700 -- "$LOCK_DIR"; then
  echo "[backup] Backup lock exists or cannot be created: $LOCK_DIR. Inspect the owner before retrying." >&2
  exit 1
fi
TEMP_FILE=""
TEMP_SHA_FILE=""
RETENTION_LIST="$LOCK_DIR/retention.list"
BUDGET_LIST="$LOCK_DIR/budget.list"
cleanup() {
  local status=$?
  trap - EXIT
  # These exact paths belong to this invocation. Never sweep other partials.
  if [[ -n "$TEMP_FILE" ]]; then rm -f -- "$TEMP_FILE" || status=1; fi
  if [[ -n "$TEMP_SHA_FILE" ]]; then rm -f -- "$TEMP_SHA_FILE" || status=1; fi
  rm -f -- "$RETENTION_LIST" "$BUDGET_LIST" || status=1
  rmdir -- "$LOCK_DIR" || status=1
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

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
  if ((10#$avail_kib < required_kib)); then
    echo "[backup] Insufficient free space in $BACKUP_DIR (${avail_kib} KiB available, ${required_kib} KiB required)." >&2
    exit 1
  fi
fi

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
TEMP_SHA_FILE="${TEMP_FILE}.sha256"
TS="$(date +%Y%m%d-%H%M%S)"
FILE="$BACKUP_DIR/${POSTGRES_DB}-daily-${TS}-${TEMP_FILE##*.}.sql.gz"
SHA_FILE="${FILE}.sha256"

# Exclude purely ephemeral rate-limit, lease, and short-lived CAPTCHA token DATA
# (schema DDL stays intact; operator-reconcile already clears these on restore).
echo "[backup] Dumping ${POSTGRES_DB} into private staging."
timeout -- "$BACKUP_DUMP_TIMEOUT" docker compose exec -T db pg_dump \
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
ln -T -- "$TEMP_FILE" "$FILE"
rm -- "$TEMP_FILE"
TEMP_FILE=""
ln -T -- "$TEMP_SHA_FILE" "$SHA_FILE"
rm -- "$TEMP_SHA_FILE"
TEMP_SHA_FILE=""
echo "[backup] Published validated local backup: ${FILE} (sha256:${archive_sha256})"

upload_file() {
  local target_file="$1"
  if [ -n "${BACKUP_RCLONE_REMOTE:-}" ]; then
    echo "[backup] Copying ${target_file} to rclone remote ${BACKUP_RCLONE_REMOTE}"
    timeout -- "$BACKUP_UPLOAD_TIMEOUT" rclone copy "$target_file" "$BACKUP_RCLONE_REMOTE"
  fi

  if [ -n "${BACKUP_S3_URI:-}" ]; then
    local s3_target="${BACKUP_S3_URI%/}/${target_file##*/}"
    echo "[backup] Copying ${target_file} to S3 URI ${s3_target}"
    timeout -- "$BACKUP_UPLOAD_TIMEOUT" aws s3 cp "$target_file" "$s3_target"
  fi

  if [ -n "${BACKUP_SCP_DEST:-}" ]; then
    echo "[backup] Copying ${target_file} to SCP destination ${BACKUP_SCP_DEST}"
    timeout -- "$BACKUP_UPLOAD_TIMEOUT" scp -o BatchMode=yes -o ConnectTimeout=30 -- "$target_file" "$BACKUP_SCP_DEST"
  fi
}

upload_file "$FILE"
upload_file "$SHA_FILE"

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
# Always preserves the current publication and every .hold archive.
if ((10#$BACKUP_MAX_LOCAL_MIB > 0)); then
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
      printf '%s\t%s\t%s\n' "$suffix" "$size" "$candidate" >> "$BUDGET_LIST"
    fi
  done < "$RETENTION_LIST"
  if ((total_bytes > max_bytes)) && [[ -s "$BUDGET_LIST" ]]; then
    while IFS=$'\t' read -r _suffix size candidate; do
      ((total_bytes > max_bytes)) || break
      is_owned_unheld_rotatable "$candidate" || continue
      rm -- "$candidate"
      if [[ -f "$candidate.sha256" && ! -L "$candidate.sha256" ]]; then
        rm -- "$candidate.sha256"
      fi
      total_bytes=$((total_bytes - 10#$size))
    done < <(LC_ALL=C sort "$BUDGET_LIST")
  fi
fi

echo "[backup] Done. Configured uploads and daily retention completed."
