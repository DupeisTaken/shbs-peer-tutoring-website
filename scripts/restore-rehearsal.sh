#!/usr/bin/env bash
# Safe disposable PostgreSQL backup restore rehearsal and integrity verifier.
# Always restores into an isolated `shbs_restore_test_*` database, verifies
# SHA-256/gzip/framing/migrations/core tables, and drops the disposable DB on exit.
# Usage: bash scripts/restore-rehearsal.sh BACKUP_FILE [DISPOSABLE_DB_NAME]
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ $# -lt 1 || $# -gt 2 ]]; then
  echo 'Usage: bash scripts/restore-rehearsal.sh BACKUP_FILE [shbs_restore_test_<suffix>]' >&2
  exit 64
fi

BACKUP_FILE="$1"
if [[ -z "$BACKUP_FILE" || "$BACKUP_FILE" == */ ]]; then
  echo "[restore-rehearsal] Backup file must be a readable regular file: $BACKUP_FILE" >&2
  exit 64
fi
# Resolve caller-supplied relative backup paths before switching to PROJECT_DIR.
# Preserve the final path component without dereferencing it so symlinked backup
# files are still rejected by the -L guard below.
if [[ "$BACKUP_FILE" != /* && ! "$BACKUP_FILE" =~ ^[A-Za-z]:[/\\] ]]; then
  if [[ "$BACKUP_FILE" == */* ]]; then
    backup_dir="${BACKUP_FILE%/*}"
    backup_base="${BACKUP_FILE##*/}"
  else
    backup_dir="."
    backup_base="$BACKUP_FILE"
  fi
  if [[ ! -d "$backup_dir" ]]; then
    echo "[restore-rehearsal] Backup file must be a readable regular file: $BACKUP_FILE" >&2
    exit 64
  fi
  resolved_dir="$(cd -- "$backup_dir" && pwd)"
  BACKUP_FILE="${resolved_dir%/}/${backup_base}"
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

if [[ ! -f "$BACKUP_FILE" || -L "$BACKUP_FILE" ]]; then
  echo "[restore-rehearsal] Backup file must be a readable regular file: $BACKUP_FILE" >&2
  exit 64
fi

: "${POSTGRES_DB:?POSTGRES_DB must be configured}"
: "${POSTGRES_USER:?POSTGRES_USER must be configured}"

RESTORE_TIMEOUT="${RESTORE_TIMEOUT:-3600}"
BACKUP_MIN_FREE_MIB="${BACKUP_MIN_FREE_MIB:-512}"
if [[ ! "$RESTORE_TIMEOUT" =~ ^[1-9][0-9]*$ ]]; then
  echo "[restore-rehearsal] RESTORE_TIMEOUT must be a positive integer." >&2
  exit 64
fi
if [[ ! "$BACKUP_MIN_FREE_MIB" =~ ^[0-9]+$ ]]; then
  echo "[restore-rehearsal] BACKUP_MIN_FREE_MIB must be a non-negative integer." >&2
  exit 64
fi

TARGET_DB="${2:-shbs_restore_test_$(date +%Y%m%d_%H%M%S)_$$}"
if [[ "$TARGET_DB" == "$POSTGRES_DB" || ! "$TARGET_DB" =~ ^shbs_restore_test_[A-Za-z0-9_]{1,40}$ ]]; then
  echo "[restore-rehearsal] Refusing unsafe target DB '$TARGET_DB'; must match ^shbs_restore_test_[A-Za-z0-9_]{1,40}\$ and differ from POSTGRES_DB." >&2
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

# 2. Validate gzip stream and plain PostgreSQL dump framing before touching DB.
gzip -t -- "$BACKUP_FILE"
if ! gzip -cd -- "$BACKUP_FILE" | awk '
  /^-- PostgreSQL database dump$/ { header = 1 }
  /^-- PostgreSQL database dump complete$/ { if (header) complete = 1 }
  END { exit !(header && complete) }
'; then
  echo "[restore-rehearsal] Archive is not a complete plain PostgreSQL dump." >&2
  exit 1
fi

# 3. Verify PostgreSQL data-volume headroom before allocating a full disposable database copy.
if ((10#$BACKUP_MIN_FREE_MIB > 0)); then
  avail_kib="$(
    docker compose exec -T db sh -c 'df -Pk -- "${PGDATA:-/var/lib/postgresql/data}"' |
      awk 'NR==2 { print $4 }'
  )"
  if [[ ! "$avail_kib" =~ ^[0-9]+$ ]] || ((10#$avail_kib < 10#$BACKUP_MIN_FREE_MIB * 1024)); then
    echo "[restore-rehearsal] Insufficient free disk space on PostgreSQL data volume for safe restore rehearsal." >&2
    exit 1
  fi
fi

DB_CREATED=0
cleanup() {
  local status=$?
  trap - EXIT
  if ((DB_CREATED == 1)); then
    echo "[restore-rehearsal] Dropping disposable database ${TARGET_DB}."
    docker compose exec -T db dropdb --if-exists --force -U "$POSTGRES_USER" "$TARGET_DB" >/dev/null 2>&1 || status=1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

echo "[restore-rehearsal] Creating disposable UTF-8 database ${TARGET_DB}."
docker compose exec -T db createdb -U "$POSTGRES_USER" -E UTF8 -T template0 "$TARGET_DB"
DB_CREATED=1

echo "[restore-rehearsal] Restoring ${BACKUP_FILE} into ${TARGET_DB}."
gzip -cd -- "$BACKUP_FILE" | timeout -- "$RESTORE_TIMEOUT" docker compose exec -T db psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$TARGET_DB" >/dev/null

# 4. Verify restored schema integrity: applied Prisma migrations, zero failed
# migrations, and core tables present.
integrity="$(
  docker compose exec -T db psql -At -F '|' -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$TARGET_DB" -c "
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

echo "status=RESTORE_OK applied_migrations=${applied_migrations} failed_migrations=${failed_migrations} core_tables=${core_tables} total_tables=${total_tables}"
