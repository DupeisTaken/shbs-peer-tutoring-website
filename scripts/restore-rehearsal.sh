#!/usr/bin/env bash
# Safe disposable PostgreSQL backup restore rehearsal and integrity verifier.
# Always restores into an isolated `shbs_restore_test_*` database, verifies
# SHA-256/gzip/framing/migrations/core tables, and drops the disposable DB on exit.
# Usage: bash scripts/restore-rehearsal.sh [--write-status] [--identity KEY_FILE] (--latest | BACKUP_FILE) [DISPOSABLE_DB_NAME]
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
usage() {
  echo 'Usage: bash scripts/restore-rehearsal.sh [--write-status] [--identity KEY_FILE] (--latest | BACKUP_FILE) [shbs_restore_test_<suffix>]' >&2
}

USE_LATEST=0
WRITE_STATUS_FLAG=0
IDENTITY_FILE_CLI=""
POSITIONAL=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --latest)
      USE_LATEST=1
      WRITE_STATUS_FLAG=1
      shift
      ;;
    --write-status)
      WRITE_STATUS_FLAG=1
      shift
      ;;
    --identity)
      if [[ $# -lt 2 || -z "$2" ]]; then
        usage
        exit 64
      fi
      IDENTITY_FILE_CLI="$2"
      shift 2
      ;;
    --identity=*)
      IDENTITY_FILE_CLI="${1#--identity=}"
      if [[ -z "$IDENTITY_FILE_CLI" ]]; then
        usage
        exit 64
      fi
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      while [[ $# -gt 0 ]]; do
        POSITIONAL+=("$1")
        shift
      done
      ;;
    -*)
      echo "[restore-rehearsal] Unknown option: $1" >&2
      usage
      exit 64
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

# Resolve caller-supplied relative paths before switching to PROJECT_DIR.
# Preserve the final path component without dereferencing it so symlinked
# files are still rejected by the -L guard below.
resolve_caller_path() {
  local raw_path="$1"
  if [[ "$raw_path" != /* && ! "$raw_path" =~ ^[A-Za-z]:[/\\] ]]; then
    local dir_part base_part resolved_dir
    if [[ "$raw_path" == */* ]]; then
      dir_part="${raw_path%/*}"
      base_part="${raw_path##*/}"
    else
      dir_part="."
      base_part="$raw_path"
    fi
    if [[ ! -d "$dir_part" ]]; then
      return 1
    fi
    resolved_dir="$(cd -- "$dir_part" && pwd)"
    printf '%s/%s' "${resolved_dir%/}" "$base_part"
  else
    printf '%s' "$raw_path"
  fi
}

BACKUP_FILE=""
TARGET_DB_ARG=""
if (( USE_LATEST == 1 )); then
  if [[ ${#POSITIONAL[@]} -gt 1 ]]; then
    usage
    exit 64
  fi
  TARGET_DB_ARG="${POSITIONAL[0]:-}"
else
  if [[ ${#POSITIONAL[@]} -lt 1 || ${#POSITIONAL[@]} -gt 2 ]]; then
    usage
    exit 64
  fi
  BACKUP_FILE="${POSITIONAL[0]}"
  TARGET_DB_ARG="${POSITIONAL[1]:-}"
  if [[ -z "$BACKUP_FILE" || "$BACKUP_FILE" == */ ]]; then
    echo "[restore-rehearsal] Backup file must be a readable regular file: $BACKUP_FILE" >&2
    exit 64
  fi
  if ! BACKUP_FILE="$(resolve_caller_path "$BACKUP_FILE")"; then
    echo "[restore-rehearsal] Backup file must be a readable regular file: ${POSITIONAL[0]}" >&2
    exit 64
  fi
fi

if [[ -n "$IDENTITY_FILE_CLI" ]]; then
  if ! IDENTITY_FILE_CLI="$(resolve_caller_path "$IDENTITY_FILE_CLI")"; then
    echo "[restore-rehearsal] Age identity file must be a readable regular file: $IDENTITY_FILE_CLI" >&2
    exit 64
  fi
elif [[ -n "${RESTORE_AGE_IDENTITY_FILE:-}" ]]; then
  if resolved_env_identity="$(resolve_caller_path "$RESTORE_AGE_IDENTITY_FILE")"; then
    RESTORE_AGE_IDENTITY_FILE="$resolved_env_identity"
  fi
fi

cd "$PROJECT_DIR"

parse_env_file() {
  local file="$1" line key raw value loaded_keys=" "
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*($|#) ]] && continue
    if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?((POSTGRES|BACKUP|RESTORE)_[A-Z0-9_]+)=(.*)$ ]]; then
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
  parse_env_file .env
fi

umask 077
: "${POSTGRES_DB:?POSTGRES_DB must be configured}"
: "${POSTGRES_USER:?POSTGRES_USER must be configured}"

RESTORE_TIMEOUT="${RESTORE_TIMEOUT:-3600}"
RESTORE_CONTROL_TIMEOUT="${RESTORE_CONTROL_TIMEOUT:-60}"
RESTORE_CLEANUP_RETRY_DELAY="${RESTORE_CLEANUP_RETRY_DELAY:-2}"
RESTORE_WRITE_STATUS="${RESTORE_WRITE_STATUS:-0}"
BACKUP_MIN_FREE_MIB="${BACKUP_MIN_FREE_MIB:-512}"
BACKUP_DIR="${BACKUP_DIR:-$PROJECT_DIR/backups}"

if [[ ! "$RESTORE_TIMEOUT" =~ ^[1-9][0-9]*$ ]]; then
  echo "[restore-rehearsal] RESTORE_TIMEOUT must be a positive integer." >&2
  exit 64
fi
if [[ ! "$RESTORE_CONTROL_TIMEOUT" =~ ^[1-9][0-9]*$ ]]; then
  echo "[restore-rehearsal] RESTORE_CONTROL_TIMEOUT must be a positive integer." >&2
  exit 64
fi
if [[ ! "$RESTORE_CLEANUP_RETRY_DELAY" =~ ^[0-9]+$ ]] || (( 10#$RESTORE_CLEANUP_RETRY_DELAY > 60 )); then
  echo "[restore-rehearsal] RESTORE_CLEANUP_RETRY_DELAY must be an integer between 0 and 60." >&2
  exit 64
fi
if [[ "$RESTORE_WRITE_STATUS" != "0" && "$RESTORE_WRITE_STATUS" != "1" ]]; then
  echo "[restore-rehearsal] RESTORE_WRITE_STATUS must be 0 or 1." >&2
  exit 64
fi
if (( WRITE_STATUS_FLAG == 1 )); then
  RESTORE_WRITE_STATUS=1
fi
if [[ ! "$BACKUP_MIN_FREE_MIB" =~ ^[0-9]+$ ]]; then
  echo "[restore-rehearsal] BACKUP_MIN_FREE_MIB must be a non-negative integer." >&2
  exit 64
fi

TARGET_DB="${TARGET_DB_ARG:-shbs_restore_test_$(date +%Y%m%d_%H%M%S)_$$}"
if [[ "$TARGET_DB" == "$POSTGRES_DB" || ! "$TARGET_DB" =~ ^shbs_restore_test_[A-Za-z0-9_]{1,40}$ ]]; then
  echo "[restore-rehearsal] Refusing unsafe target DB '$TARGET_DB'; must match ^shbs_restore_test_[A-Za-z0-9_]{1,40}\$ and differ from POSTGRES_DB." >&2
  exit 64
fi

if [[ -d "$BACKUP_DIR" ]]; then
  BACKUP_DIR="$(cd -- "$BACKUP_DIR" && pwd -P)"
fi
STATUS_FILE="$BACKUP_DIR/.restore-rehearsal-status.prom"
START_EPOCH="$(date +%s)"
if [[ ! "$START_EPOCH" =~ ^[0-9]+$ ]]; then
  START_EPOCH=0
fi

fsync_paths() {
  (( $# > 0 )) || return 0
  if command -v sync >/dev/null 2>&1; then
    if ! sync -- "$@" >/dev/null 2>&1; then
      echo "[restore-rehearsal] Warning: failed to sync status path(s): $*" >&2
    fi
  else
    echo "[restore-rehearsal] Warning: sync utility unavailable; status publication is not fsync-verified." >&2
  fi
  return 0
}

read_prior_restore_last_success() {
  local line
  if [[ -f "$STATUS_FILE" && -r "$STATUS_FILE" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      if [[ "$line" =~ ^shbs_restore_rehearsal_last_success_timestamp_seconds[[:space:]]+([0-9]+)$ ]]; then
        printf '%s' "${BASH_REMATCH[1]}"
        return 0
      fi
    done < "$STATUS_FILE"
  fi
  printf '0'
}

write_restore_status_file_unlocked() {
  local exit_code="$1" applied="$2" tables="$3"
  local end_epoch duration last_success status_tmp mv_attempt mv_ok=0
  if [[ ! -d "$BACKUP_DIR" ]]; then
    mkdir -p -m 700 -- "$BACKUP_DIR" || {
      echo "[restore-rehearsal] Warning: could not create directory for restore rehearsal status file." >&2
      return 0
    }
    BACKUP_DIR="$(cd -- "$BACKUP_DIR" && pwd -P)"
    STATUS_FILE="$BACKUP_DIR/.restore-rehearsal-status.prom"
  fi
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
    last_success="$(read_prior_restore_last_success)"
    applied=0
    tables=0
  fi
  status_tmp="$BACKUP_DIR/.restore-rehearsal-status.prom.tmp.$$.${RANDOM:-0}"
  if ! printf '%s\n' \
    "# HELP shbs_restore_rehearsal_last_attempt_timestamp_seconds Unix timestamp of the last restore rehearsal attempt." \
    "# TYPE shbs_restore_rehearsal_last_attempt_timestamp_seconds gauge" \
    "shbs_restore_rehearsal_last_attempt_timestamp_seconds ${end_epoch}" \
    "# HELP shbs_restore_rehearsal_last_success_timestamp_seconds Unix timestamp of the last successful restore rehearsal." \
    "# TYPE shbs_restore_rehearsal_last_success_timestamp_seconds gauge" \
    "shbs_restore_rehearsal_last_success_timestamp_seconds ${last_success}" \
    "# HELP shbs_restore_rehearsal_last_exit_code Exit code of the last restore rehearsal run (0 indicates success)." \
    "# TYPE shbs_restore_rehearsal_last_exit_code gauge" \
    "shbs_restore_rehearsal_last_exit_code ${exit_code}" \
    "# HELP shbs_restore_rehearsal_duration_seconds Wall-clock duration in seconds of the last restore rehearsal run." \
    "# TYPE shbs_restore_rehearsal_duration_seconds gauge" \
    "shbs_restore_rehearsal_duration_seconds ${duration}" \
    "# HELP shbs_restore_rehearsal_applied_migrations Number of applied Prisma migrations verified in the last successful restore rehearsal." \
    "# TYPE shbs_restore_rehearsal_applied_migrations gauge" \
    "shbs_restore_rehearsal_applied_migrations ${applied}" \
    "# HELP shbs_restore_rehearsal_total_tables Total public base tables verified in the last successful restore rehearsal." \
    "# TYPE shbs_restore_rehearsal_total_tables gauge" \
    "shbs_restore_rehearsal_total_tables ${tables}" \
    > "$status_tmp"
  then
    rm -f -- "$status_tmp" || true
    echo "[restore-rehearsal] Warning: could not write restore rehearsal status file." >&2
    return 0
  fi
  fsync_paths "$status_tmp"
  for ((mv_attempt = 1; mv_attempt <= 3; mv_attempt++)); do
    if mv -f -- "$status_tmp" "$STATUS_FILE"; then
      mv_ok=1
      break
    fi
  done
  if (( mv_ok == 0 )); then
    rm -f -- "$status_tmp" || true
    echo "[restore-rehearsal] Warning: could not publish restore rehearsal status file." >&2
  else
    fsync_paths "$BACKUP_DIR"
  fi
  return 0
}

write_restore_status_file() {
  if [[ ! -d "$BACKUP_DIR" ]]; then
    mkdir -p -m 700 -- "$BACKUP_DIR" || {
      echo "[restore-rehearsal] Warning: could not create directory for restore rehearsal status file." >&2
      return 0
    }
    BACKUP_DIR="$(cd -- "$BACKUP_DIR" && pwd -P)"
    STATUS_FILE="$BACKUP_DIR/.restore-rehearsal-status.prom"
  fi
  local status_lock="$BACKUP_DIR/.restore-rehearsal-status.lock"
  if command -v flock >/dev/null 2>&1; then
    if [[ -L "$status_lock" ]]; then
      echo "[restore-rehearsal] Warning: refusing symlinked status lock; skipping status file update to avoid race." >&2
      return 0
    fi
    local lock_rc=0
    (
      flock -w 5 9 2>/dev/null || exit 99
      write_restore_status_file_unlocked "$@"
    ) 9>>"$status_lock" || lock_rc=$?
    if (( lock_rc != 0 )); then
      echo "[restore-rehearsal] Warning: could not acquire status lock; skipping status file update to avoid race." >&2
    fi
    return 0
  fi
  write_restore_status_file_unlocked "$@"
}

query_target_db_oid() {
  timeout -k 5 -- "$RESTORE_CONTROL_TIMEOUT" docker compose exec -T db psql --no-psqlrc -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -v db="$TARGET_DB" \
    <<< "SELECT oid FROM pg_database WHERE datname = :'db';"
}

acquire_target_db_lock() {
  if ! command -v flock >/dev/null 2>&1; then
    return 0
  fi
  local lock_dir="${TMPDIR:-/tmp}/shbs-restore-rehearsal-locks"
  local target_lock="${lock_dir}/${TARGET_DB}.lock"
  if [[ -L "$lock_dir" ]]; then
    echo "[restore-rehearsal] Refusing symlinked lock directory: $lock_dir" >&2
    return 1
  fi
  mkdir -p -m 700 -- "$lock_dir"
  if [[ -L "$target_lock" ]]; then
    echo "[restore-rehearsal] Refusing symlinked target DB lock file: $target_lock" >&2
    return 1
  fi
  exec 8>>"$target_lock"
  if ! flock -n 8; then
    echo "[restore-rehearsal] Target database ${TARGET_DB} is already locked by another rehearsal." >&2
    exec 8>&-
    return 1
  fi
  TARGET_LOCK_FD_OPEN=1
  return 0
}

DECRYPTED_FILE=""
DB_CREATED=0
DB_OID=""
APPLIED_MIGRATIONS=0
TOTAL_TABLES=0
RESTORE_OK_LINE=""
LATEST_LIST=""
TARGET_LOCK_FD_OPEN=0
cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n "$DECRYPTED_FILE" ]]; then
    rm -f -- "$DECRYPTED_FILE" || status=1
  fi
  if [[ -n "$LATEST_LIST" ]]; then
    rm -f -- "$LATEST_LIST" || true
  fi
  if ((DB_CREATED == 1)); then
    echo "[restore-rehearsal] Dropping disposable database ${TARGET_DB}."
    local drop_attempt drop_ok=0 drop_err="" current_oid="" oid_rc=0
    # PostgreSQL has no DROP DATABASE BY OID, so a tiny TOCTOU window remains
    # between OID verification and name-based dropdb; per-target flock plus
    # verifying DB_OID immediately before every drop attempt mitigates it.
    for ((drop_attempt = 1; drop_attempt <= 3; drop_attempt++)); do
      oid_rc=0
      current_oid="$(query_target_db_oid)" || oid_rc=$?
      current_oid="${current_oid%$'\r'}"
      if (( oid_rc != 0 )); then
        drop_err="could not verify database OID before drop attempt ${drop_attempt} (exit ${oid_rc}); refusing dropdb"
        echo "[restore-rehearsal] Error: ${drop_err} for ${TARGET_DB}." >&2
        break
      fi
      if [[ -z "$current_oid" ]]; then
        drop_ok=1
        break
      fi
      if [[ ! "$current_oid" =~ ^[1-9][0-9]*$ ]]; then
        drop_err="ambiguous database OID '${current_oid}' before drop attempt ${drop_attempt}; refusing dropdb"
        echo "[restore-rehearsal] Error: ${drop_err} for ${TARGET_DB}." >&2
        break
      fi
      if [[ "$current_oid" != "$DB_OID" ]]; then
        drop_err="database OID changed from ${DB_OID} to ${current_oid}; refusing to drop replacement database ${TARGET_DB}"
        echo "[restore-rehearsal] Error: ${drop_err}." >&2
        break
      fi
      if drop_err="$(timeout -k 5 -- "$RESTORE_CONTROL_TIMEOUT" docker compose exec -T db dropdb --if-exists --force -U "$POSTGRES_USER" "$TARGET_DB" 2>&1 >/dev/null)"; then
        drop_ok=1
        break
      fi
      if (( drop_attempt < 3 && 10#$RESTORE_CLEANUP_RETRY_DELAY > 0 )); then
        sleep "$RESTORE_CLEANUP_RETRY_DELAY"
      fi
    done
    if (( drop_ok == 0 )); then
      echo "[restore-rehearsal] Error: failed to drop disposable database ${TARGET_DB}: ${drop_err}" >&2
      status=1
    fi
  fi
  if (( TARGET_LOCK_FD_OPEN == 1 )); then
    exec 8>&- || true
    TARGET_LOCK_FD_OPEN=0
  fi
  if (( status == 0 && DB_CREATED == 1 )) && [[ -n "$RESTORE_OK_LINE" ]]; then
    printf '%s\n' "$RESTORE_OK_LINE"
  fi
  if (( RESTORE_WRITE_STATUS == 1 )); then
    write_restore_status_file "$status" "$APPLIED_MIGRATIONS" "$TOTAL_TABLES"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

if (( USE_LATEST == 1 )); then
  if [[ "$POSTGRES_DB" == */* || "$POSTGRES_DB" == *$'\n'* || "$POSTGRES_DB" == *$'\r'* ]]; then
    echo "[restore-rehearsal] POSTGRES_DB cannot contain path separators or line breaks." >&2
    exit 1
  fi
  if [[ ! -d "$BACKUP_DIR" ]]; then
    echo "[restore-rehearsal] Backup directory does not exist: $BACKUP_DIR" >&2
    exit 1
  fi
  LATEST_LIST="$(mktemp "${TMPDIR:-/tmp}/shbs-restore-latest.XXXXXXXXXX")"
  if ! find "$BACKUP_DIR" -maxdepth 1 -type f -name '*.sql.gz' -print0 > "$LATEST_LIST"; then
    echo "[restore-rehearsal] Failed to enumerate backup archives in $BACKUP_DIR." >&2
    exit 1
  fi
  latest_candidate=""
  latest_ts=""
  latest_suffix=""
  while IFS= read -r -d '' candidate; do
    [[ -f "$candidate" && ! -L "$candidate" ]] || continue
    name="${candidate##*/}"
    [[ "$name" == "${POSTGRES_DB}-daily-"* ]] || continue
    suffix="${name#"${POSTGRES_DB}-daily-"}"
    [[ "$suffix" =~ ^[0-9]{8}-[0-9]{6}-[A-Za-z0-9]{10}\.sql\.gz$ ]] || continue
    ts="${suffix:0:15}"
    if [[ -z "$latest_candidate" || "$ts" > "$latest_ts" ]]; then
      latest_candidate="$candidate"
      latest_ts="$ts"
      latest_suffix="$suffix"
    elif [[ "$ts" == "$latest_ts" ]]; then
      if [[ "$candidate" -nt "$latest_candidate" ]]; then
        latest_candidate="$candidate"
        latest_ts="$ts"
        latest_suffix="$suffix"
      elif [[ ! "$latest_candidate" -nt "$candidate" && "$suffix" > "$latest_suffix" ]]; then
        latest_candidate="$candidate"
        latest_ts="$ts"
        latest_suffix="$suffix"
      fi
    fi
  done < "$LATEST_LIST"
  rm -f -- "$LATEST_LIST"
  LATEST_LIST=""
  if [[ -z "$latest_candidate" ]]; then
    echo "[restore-rehearsal] No owned daily backup archive found in $BACKUP_DIR for ${POSTGRES_DB}." >&2
    exit 1
  fi
  BACKUP_FILE="$latest_candidate"
  if [[ ! -f "${BACKUP_FILE}.sha256" || -L "${BACKUP_FILE}.sha256" || ! -r "${BACKUP_FILE}.sha256" ]]; then
    echo "[restore-rehearsal] Latest owned backup is missing a readable regular SHA-256 sidecar (possible interrupted publication): ${BACKUP_FILE}.sha256" >&2
    exit 1
  fi
  echo "[restore-rehearsal] Selected latest owned backup: ${BACKUP_FILE}"
fi

if [[ ! -f "$BACKUP_FILE" || -L "$BACKUP_FILE" ]]; then
  echo "[restore-rehearsal] Backup file must be a readable regular file: $BACKUP_FILE" >&2
  exit 64
fi

# 1. Cryptographic SHA-256 verification when sidecar is present.
SHA_FILE="${BACKUP_FILE}.sha256"
if [[ -e "$SHA_FILE" || -L "$SHA_FILE" ]]; then
  if [[ ! -f "$SHA_FILE" || -L "$SHA_FILE" ]]; then
    echo "[restore-rehearsal] Checksum sidecar is not a regular file: $SHA_FILE" >&2
    exit 1
  fi
  expected_line="$(cat -- "$SHA_FILE")"
  if [[ ! "$expected_line" =~ ^([0-9a-f]{64})[[:space:]]+(.+)$ ]]; then
    echo "[restore-rehearsal] Malformed SHA-256 sidecar: $SHA_FILE" >&2
    exit 1
  fi
  expected_sha="${BASH_REMATCH[1]}"
  if command -v sha256sum >/dev/null 2>&1; then
    actual_sha="$(sha256sum < "$BACKUP_FILE" | awk '{ print $1 }')"
  else
    actual_sha="$(shasum -a 256 < "$BACKUP_FILE" | awk '{ print $1 }')"
  fi
  if [[ "$actual_sha" != "$expected_sha" ]]; then
    echo "[restore-rehearsal] SHA-256 mismatch for $BACKUP_FILE (expected $expected_sha, got $actual_sha)." >&2
    exit 1
  fi
  echo "[restore-rehearsal] Verified SHA-256 sidecar (${actual_sha})."
fi

ARCHIVE_TO_RESTORE="$BACKUP_FILE"
if [[ "$BACKUP_FILE" == *.sql.gz.age ]]; then
  IDENTITY_FILE="${IDENTITY_FILE_CLI:-${RESTORE_AGE_IDENTITY_FILE:-}}"
  if [[ -z "$IDENTITY_FILE" ]]; then
    echo "[restore-rehearsal] Encrypted .sql.gz.age archive requires --identity KEY_FILE or RESTORE_AGE_IDENTITY_FILE." >&2
    exit 64
  fi
  if [[ ! -f "$IDENTITY_FILE" || -L "$IDENTITY_FILE" || ! -r "$IDENTITY_FILE" ]]; then
    echo "[restore-rehearsal] Age identity file must be a readable regular file: $IDENTITY_FILE" >&2
    exit 64
  fi
  if ! command -v age >/dev/null 2>&1; then
    echo "[restore-rehearsal] age is required to decrypt .sql.gz.age backups." >&2
    exit 1
  fi
  DECRYPTED_FILE="$(umask 077 && mktemp)"
  echo "[restore-rehearsal] Decrypting ${BACKUP_FILE} with age identity."
  age -d -i "$IDENTITY_FILE" -o "$DECRYPTED_FILE" -- "$BACKUP_FILE"
  ARCHIVE_TO_RESTORE="$DECRYPTED_FILE"
fi

# 2. Single-pass gzip decompression, plain PostgreSQL dump framing check, and
# conservative decompressed SQL byte estimation before touching DB.
# Note: length($0) + 1 assumes each line is newline-terminated, overstating
# an unterminated final line by at most 1 byte (immaterial for pg_dump output).
if ! sql_bytes="$(
  gzip -cd -- "$ARCHIVE_TO_RESTORE" | LC_ALL=C awk '
    { bytes += length($0) + 1 }
    !/^-- / { next }
    /^-- PostgreSQL database dump$/ { header = 1 }
    /^-- PostgreSQL database dump complete$/ { if (header) complete = 1 }
    END {
      if (!(header && complete)) exit 1
      printf "%.0f\n", bytes
    }
  '
)"; then
  echo "[restore-rehearsal] Archive is not a complete plain PostgreSQL dump." >&2
  exit 1
fi
if [[ ! "$sql_bytes" =~ ^[0-9]+$ ]]; then
  echo "[restore-rehearsal] Unable to determine decompressed SQL size for $BACKUP_FILE." >&2
  exit 1
fi

# 3. Verify PostgreSQL data-volume headroom before allocating a full disposable database copy.
if ((10#$BACKUP_MIN_FREE_MIB > 0)); then
  avail_kib="$(
    timeout -k 5 -- "$RESTORE_CONTROL_TIMEOUT" docker compose exec -T db sh -c 'df -Pk -- "${PGDATA:-/var/lib/postgresql/data}"' |
      awk 'NR==2 { print $4 }'
  )"
  required_kib=$((10#$BACKUP_MIN_FREE_MIB * 1024))
  dynamic_kib=$(( (10#$sql_bytes * 5 + 2047) / 2048 + 65536 ))
  if (( dynamic_kib > required_kib )); then
    required_kib=$dynamic_kib
  fi
  if [[ ! "$avail_kib" =~ ^[0-9]+$ ]] || ((10#$avail_kib < required_kib)); then
    echo "[restore-rehearsal] Insufficient free disk space on PostgreSQL data volume for safe restore rehearsal (${avail_kib:-unknown} KiB available, ${required_kib} KiB required)." >&2
    exit 1
  fi
fi

acquire_target_db_lock

echo "[restore-rehearsal] Creating disposable UTF-8 database ${TARGET_DB}."
createdb_rc=0
timeout -k 5 -- "$RESTORE_CONTROL_TIMEOUT" docker compose exec -T db createdb -U "$POSTGRES_USER" -E UTF8 -T template0 "$TARGET_DB" || createdb_rc=$?
if (( createdb_rc != 0 )); then
  if (( createdb_rc == 124 || createdb_rc == 137 )); then
    echo "[restore-rehearsal] createdb timed out after ${RESTORE_CONTROL_TIMEOUT}s (exit ${createdb_rc}); database state is ambiguous, not issuing dropdb automatically." >&2
  fi
  exit "$createdb_rc"
fi
oid_rc=0
DB_OID="$(query_target_db_oid)" || oid_rc=$?
DB_OID="${DB_OID%$'\r'}"
if (( oid_rc != 0 )) || [[ ! "$DB_OID" =~ ^[1-9][0-9]*$ ]]; then
  echo "[restore-rehearsal] Failed to capture OID for newly created disposable database ${TARGET_DB}; refusing automatic dropdb without verified identity." >&2
  exit 1
fi
DB_CREATED=1

echo "[restore-rehearsal] Restoring ${BACKUP_FILE} into ${TARGET_DB}."
gzip -cd -- "$ARCHIVE_TO_RESTORE" | timeout -k 10 -- "$RESTORE_TIMEOUT" docker compose exec -T -e PGOPTIONS="-c synchronous_commit=off -c timezone=UTC" db psql --no-psqlrc -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$TARGET_DB" >/dev/null

# 4. Verify restored schema integrity: applied Prisma migrations, zero failed
# migrations, and core tables present.
integrity="$(
  timeout -k 5 -- "$RESTORE_CONTROL_TIMEOUT" docker compose exec -T db psql -At -F '|' -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$TARGET_DB" -c "
    SELECT
      (SELECT count(*) FROM \"_prisma_migrations\" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL),
      (SELECT count(*) FROM \"_prisma_migrations\" WHERE finished_at IS NULL AND rolled_back_at IS NULL),
      (SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('User', 'Term', 'ProgramSettings')),
      (SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE')
  "
)"
IFS='|' read -r applied_migrations failed_migrations core_tables total_tables <<< "$integrity"
if [[ ! "$applied_migrations" =~ ^[1-9][0-9]*$ ]] ||
   [[ "$failed_migrations" != "0" ]] ||
   [[ "$core_tables" != "3" ]] ||
   [[ ! "$total_tables" =~ ^[1-9][0-9]*$ ]]; then
  echo "[restore-rehearsal] Restored schema integrity check failed: $integrity" >&2
  exit 1
fi

APPLIED_MIGRATIONS="$applied_migrations"
TOTAL_TABLES="$total_tables"
RESTORE_OK_LINE="status=RESTORE_OK applied_migrations=${applied_migrations} failed_migrations=${failed_migrations} core_tables=${core_tables} total_tables=${total_tables}"
