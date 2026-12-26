#!/usr/bin/env bash
# Zero-downtime blue/green deployment helper for single-VPS Docker Compose.
# Usage:
#   bash scripts/deploy.sh <image-ref> [--allow-mutable] [--allow-schema-ahead] [--skip-backup] [--skip-storage-check] [--skip-memory-check] [--skip-attestation-verify] [--storage-peak-gib <N>]
#   bash scripts/deploy.sh --rollback [--force-across-migrations] [--skip-memory-check]
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_DIR"
umask 077

usage() {
  cat >&2 <<'EOF'
Usage:
  bash scripts/deploy.sh <image-ref> [options]
  bash scripts/deploy.sh --rollback [--force-across-migrations] [--skip-memory-check]

Options:
  --allow-mutable             Allow mutable image tags such as :latest (default: require @sha256:... or :sha-<hex>)
  --allow-schema-ahead        Allow deploying an image whose migration set is a verified clean prefix of the live DB
  --rollback                  Roll back to the previous local image recorded in .caddy-state/release-state.env (no pull)
  --force-across-migrations   Allow --rollback even when migrations were applied after the previous release
  --skip-backup               Skip the pre-deploy backup when pending Prisma migrations are detected
  --skip-storage-check        Skip scripts/check-storage-capacity.sh preflight
  --skip-memory-check         Skip host physical MemAvailable headroom preflight
  --skip-attestation-verify   Skip gh attestation verify even when DEPLOY_VERIFY_ATTESTATION=1
  --storage-peak-gib <N>      Peak GiB headroom budget passed to check-storage-capacity.sh (default: 4)
EOF
}

# Safely load selected deployment and DB role keys from .env without executing shell code.
# Records only whether .env defines a non-empty literal OPS_METRICS_TOKEN (matching
# what Docker Compose env_file: [.env] injects into containers); never exports its value.
HAS_OPS_METRICS_TOKEN=0
OPS_METRICS_TOKEN_ERROR_REASON=""
PARSED_ENV_VALUE=""
PARSED_ENV_QUOTE_STYLE=""

parse_env_value() {
  local raw="$1" value="" trimmed_raw=""
  local sq="'"
  local re_ansi_quoted='^[[:space:]]*\$'"${sq}"'(([^'"${sq}"'\]|\\.)*)'"${sq}"'[[:space:]]*(#.*)?$'
  local re_single_quoted='^[[:space:]]*'"${sq}"'([^'"${sq}"']*)'"${sq}"'[[:space:]]*(#.*)?$'
  local re_double_quoted='^[[:space:]]*"(([^"\]|\\.)*)"[[:space:]]*(#.*)?$'
  local re_inline_comment='^(.*)[[:space:]]+#.*$'

  PARSED_ENV_VALUE=""
  PARSED_ENV_QUOTE_STYLE="unquoted"

  if [[ "$raw" =~ $re_ansi_quoted ]]; then
    PARSED_ENV_QUOTE_STYLE="ansi"
    value="${BASH_REMATCH[1]}"
    value="${value//\\n/$'\n'}"
    value="${value//\\r/$'\r'}"
    value="${value//\\\'/\'}"
    value="${value//\\\\/\\}"
  elif [[ "$raw" =~ $re_single_quoted ]]; then
    PARSED_ENV_QUOTE_STYLE="single"
    value="${BASH_REMATCH[1]}"
  elif [[ "$raw" =~ $re_double_quoted ]]; then
    PARSED_ENV_QUOTE_STYLE="double"
    value="${BASH_REMATCH[1]}"
  else
    trimmed_raw="${raw#"${raw%%[![:space:]]*}"}"
    if [[ "$trimmed_raw" == \"* || "$trimmed_raw" == \'* || "$trimmed_raw" == \$\'* ]]; then
      PARSED_ENV_QUOTE_STYLE="invalid"
      return 1
    fi
    if [[ "$trimmed_raw" == \#* ]]; then
      value=""
    else
      value="$trimmed_raw"
      while [[ "$value" =~ $re_inline_comment ]]; do
        value="${BASH_REMATCH[1]}"
      done
      value="${value%"${value##*[![:space:]]}"}"
    fi
  fi
  PARSED_ENV_VALUE="$value"
  return 0
}

parse_env_file() {
  local file="$1" line key raw value dd='$$' unescaped_check loaded_keys=" "
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*($|#) ]] && continue
    if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?(OPS_METRICS_TOKEN|BACKUP_DIR|DOMAIN|POSTGRES_DB|POSTGRES_USER|POSTGRES_PASSWORD|POSTGRES_APP_USER|POSTGRES_APP_PASSWORD|DEPLOY_[A-Z0-9_]+)[[:space:]]*=[[:space:]]*(.*)$ ]]; then
      key="${BASH_REMATCH[2]}"
      raw="${BASH_REMATCH[3]}"
      if [[ "$key" == "OPS_METRICS_TOKEN" ]]; then
        OPS_METRICS_TOKEN_ERROR_REASON=""
        if ! parse_env_value "$raw"; then
          HAS_OPS_METRICS_TOKEN=0
          continue
        fi
        value="$PARSED_ENV_VALUE"
        if [[ "$PARSED_ENV_QUOTE_STYLE" != "single" ]]; then
          # Docker Compose interpolates $VAR / ${...} in unquoted and double-quoted
          # .env values (only $$ is an escaped literal $). Reject unescaped $ so
          # unset/empty interpolations cannot bypass preflight and fail readiness
          # after migrations have already run.
          unescaped_check="${value//"$dd"/}"
          if [[ "$unescaped_check" == *'$'* ]]; then
            HAS_OPS_METRICS_TOKEN=0
            OPS_METRICS_TOKEN_ERROR_REASON="do not use \$VAR/\${...} interpolation in .env for OPS_METRICS_TOKEN; set a literal token or wrap it in single quotes ('...')"
            continue
          fi
        fi
        if [[ -n "${value//[[:space:]]/}" ]]; then
          HAS_OPS_METRICS_TOKEN=1
        else
          HAS_OPS_METRICS_TOKEN=0
        fi
        continue
      fi
      if ! parse_env_value "$raw"; then
        continue
      fi
      value="$PARSED_ENV_VALUE"
      # Preserve explicit environment overrides passed by the caller while
      # retaining last-line-wins within .env.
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

if [[ -f .env ]]; then
  if command -v stat >/dev/null 2>&1; then
    env_mode="$(stat -c '%a' .env 2>/dev/null || stat -f '%Lp' .env 2>/dev/null || true)"
    if [[ "$env_mode" =~ ^[0-7]{3,4}$ ]] && (( (8#${env_mode} & 8#077) != 0 )); then
      echo "[deploy] Warning: .env permissions are ${env_mode}; tighten with 'chmod 600 .env'." >&2
    fi
  fi
  parse_env_file .env
fi

if [[ "${POSTGRES_PASSWORD:-}" == "password" ]]; then
  echo "[deploy] Refusing default POSTGRES_PASSWORD=password in production." >&2
  exit 1
fi

if [[ -n "${POSTGRES_APP_USER:-}" && -z "${POSTGRES_APP_PASSWORD:-}" ]]; then
  echo "[deploy] Incomplete least-privilege DB role config: POSTGRES_APP_USER is set without POSTGRES_APP_PASSWORD." >&2
  exit 1
fi
if [[ -z "${POSTGRES_APP_USER:-}" && -n "${POSTGRES_APP_PASSWORD:-}" ]]; then
  echo "[deploy] Incomplete least-privilege DB role config: POSTGRES_APP_PASSWORD is set without POSTGRES_APP_USER." >&2
  exit 1
fi

IMAGE_REF=""
ALLOW_MUTABLE=0
ALLOW_SCHEMA_AHEAD=0
ROLLBACK_MODE=0
FORCE_ACROSS_MIGRATIONS=0
SKIP_BACKUP=0
SKIP_STORAGE_CHECK=0
SKIP_MEMORY_CHECK=0
SKIP_ATTESTATION_VERIFY=0
STORAGE_PEAK_GIB="${DEPLOY_STORAGE_PEAK_GIB:-4}"
DEPLOY_VERIFY_ATTESTATION="${DEPLOY_VERIFY_ATTESTATION:-0}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --allow-mutable)
      ALLOW_MUTABLE=1
      shift
      ;;
    --allow-schema-ahead)
      ALLOW_SCHEMA_AHEAD=1
      shift
      ;;
    --rollback)
      ROLLBACK_MODE=1
      shift
      ;;
    --force-across-migrations)
      FORCE_ACROSS_MIGRATIONS=1
      shift
      ;;
    --skip-backup)
      SKIP_BACKUP=1
      shift
      ;;
    --skip-storage-check)
      SKIP_STORAGE_CHECK=1
      shift
      ;;
    --skip-memory-check)
      SKIP_MEMORY_CHECK=1
      shift
      ;;
    --skip-attestation-verify)
      SKIP_ATTESTATION_VERIFY=1
      shift
      ;;
    --storage-peak-gib)
      if [[ $# -lt 2 ]]; then
        echo "[deploy] --storage-peak-gib requires a positive integer argument." >&2
        usage
        exit 64
      fi
      STORAGE_PEAK_GIB="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --*)
      echo "[deploy] Unknown option: $1" >&2
      usage
      exit 64
      ;;
    *)
      if [[ -n "$IMAGE_REF" ]]; then
        echo "[deploy] Unexpected extra positional argument: $1" >&2
        usage
        exit 64
      fi
      IMAGE_REF="$1"
      shift
      ;;
  esac
done

if (( ROLLBACK_MODE == 1 )); then
  if [[ -n "$IMAGE_REF" ]]; then
    echo "[deploy] --rollback does not accept a positional <image-ref> argument." >&2
    usage
    exit 64
  fi
else
  if [[ -z "$IMAGE_REF" ]]; then
    echo "[deploy] Missing required <image-ref> argument." >&2
    usage
    exit 64
  fi
  if [[ "$IMAGE_REF" =~ [[:space:][:cntrl:]] ]]; then
    echo "[deploy] Image reference cannot contain whitespace or control characters." >&2
    exit 64
  fi
fi

require_uint() {
  local name="$1" val="$2" min="$3" max="$4"
  if [[ ! "$val" =~ ^[0-9]+$ ]] || (( 10#$val < min || 10#$val > max )); then
    echo "[deploy] ${name} must be an integer between ${min} and ${max}." >&2
    exit 64
  fi
  printf -v "$name" '%d' "$(( 10#$val ))"
}

# 1. Reject mutable image tags unless --allow-mutable is explicitly supplied.
is_immutable_ref() {
  local ref="$1"
  if [[ "$ref" =~ @sha256:[0-9a-fA-F]{64}$ ]]; then
    return 0
  fi
  if [[ "$ref" =~ :sha-[0-9a-fA-F]{7,40}$ ]]; then
    return 0
  fi
  return 1
}

if (( ROLLBACK_MODE == 0 && ALLOW_MUTABLE == 0 )); then
  if [[ "$IMAGE_REF" == *:latest ]] || ! is_immutable_ref "$IMAGE_REF"; then
    echo "[deploy] Refusing mutable image reference '${IMAGE_REF}'. Pin an @sha256:<digest> or :sha-<7+> tag, or pass --allow-mutable." >&2
    exit 1
  fi
fi

BACKUP_DIR="${BACKUP_DIR:-$PROJECT_DIR/backups}"
LOCK_DIR="$BACKUP_DIR/.backup.lock"
DEPLOY_LOCK_DIR="${DEPLOY_LOCK_DIR:-$PROJECT_DIR/.deploy.lock}"
DEPLOY_LOCK_HELD=0
BACKUP_LOCK_HELD=0
CADDY_STATE_DIR="$PROJECT_DIR/.caddy-state"
UPSTREAM_CADDY="$CADDY_STATE_DIR/upstream.caddy"
RELEASE_STATE_FILE="$CADDY_STATE_DIR/release-state.env"
COMPOSE_ARGS=(-f "$PROJECT_DIR/docker-compose.yml" -f "$PROJECT_DIR/docker-compose.bluegreen.yml")
DEPLOY_HEALTH_TIMEOUT="${DEPLOY_HEALTH_TIMEOUT:-60}"
DEPLOY_HEALTH_INTERVAL="${DEPLOY_HEALTH_INTERVAL:-1}"
DEPLOY_VERIFY_RETRIES="${DEPLOY_VERIFY_RETRIES:-3}"
DEPLOY_VERIFY_INTERVAL="${DEPLOY_VERIFY_INTERVAL:-1}"
DEPLOY_DRAIN_DELAY="${DEPLOY_DRAIN_DELAY:-3}"
DEPLOY_MIN_AVAIL_RAM_MIB="${DEPLOY_MIN_AVAIL_RAM_MIB:-256}"
DEPLOY_MEMINFO_FILE="${DEPLOY_MEMINFO_FILE:-/proc/meminfo}"
DEPLOY_STORAGE_CHECK_DIR="${DEPLOY_STORAGE_CHECK_DIR:-$PROJECT_DIR}"
DEPLOY_MIGRATE_LOCK_TIMEOUT_MS="${DEPLOY_MIGRATE_LOCK_TIMEOUT_MS:-2000}"
DEPLOY_MIGRATE_STATEMENT_TIMEOUT_MS="${DEPLOY_MIGRATE_STATEMENT_TIMEOUT_MS:-60000}"
DEPLOY_MIGRATE_IDLE_TX_TIMEOUT_MS="${DEPLOY_MIGRATE_IDLE_TX_TIMEOUT_MS:-30000}"
DEPLOY_MIGRATE_ADVISORY_RETRIES="${DEPLOY_MIGRATE_ADVISORY_RETRIES:-3}"
DEPLOY_MIGRATE_RETRY_DELAY="${DEPLOY_MIGRATE_RETRY_DELAY:-2}"
DEPLOY_ALLOW_BLANK_METRICS_TOKEN="${DEPLOY_ALLOW_BLANK_METRICS_TOKEN:-0}"

require_uint STORAGE_PEAK_GIB "$STORAGE_PEAK_GIB" 1 1048576
require_uint DEPLOY_HEALTH_TIMEOUT "$DEPLOY_HEALTH_TIMEOUT" 1 600
require_uint DEPLOY_HEALTH_INTERVAL "$DEPLOY_HEALTH_INTERVAL" 0 30
require_uint DEPLOY_VERIFY_RETRIES "$DEPLOY_VERIFY_RETRIES" 1 20
require_uint DEPLOY_VERIFY_INTERVAL "$DEPLOY_VERIFY_INTERVAL" 0 30
require_uint DEPLOY_DRAIN_DELAY "$DEPLOY_DRAIN_DELAY" 0 60
require_uint DEPLOY_MIN_AVAIL_RAM_MIB "$DEPLOY_MIN_AVAIL_RAM_MIB" 0 65536
require_uint DEPLOY_MIGRATE_LOCK_TIMEOUT_MS "$DEPLOY_MIGRATE_LOCK_TIMEOUT_MS" 100 60000
require_uint DEPLOY_MIGRATE_STATEMENT_TIMEOUT_MS "$DEPLOY_MIGRATE_STATEMENT_TIMEOUT_MS" 1000 3600000
require_uint DEPLOY_MIGRATE_IDLE_TX_TIMEOUT_MS "$DEPLOY_MIGRATE_IDLE_TX_TIMEOUT_MS" 1000 300000
require_uint DEPLOY_MIGRATE_ADVISORY_RETRIES "$DEPLOY_MIGRATE_ADVISORY_RETRIES" 1 5
require_uint DEPLOY_MIGRATE_RETRY_DELAY "$DEPLOY_MIGRATE_RETRY_DELAY" 0 30

# Require a nonblank OPS_METRICS_TOKEN in production unless explicitly opted out:
# Next.js 16 standalone populates x-forwarded-for on loopback sockets, causing
# /api/internal/status to return 404 when OPS_METRICS_TOKEN is empty.
if (( HAS_OPS_METRICS_TOKEN == 0 )) && [[ "$DEPLOY_ALLOW_BLANK_METRICS_TOKEN" != "1" ]]; then
  if [[ -n "$OPS_METRICS_TOKEN_ERROR_REASON" ]]; then
    echo "[deploy] OPS_METRICS_TOKEN in .env is invalid: ${OPS_METRICS_TOKEN_ERROR_REASON} (generate with: openssl rand -hex 32)." >&2
  else
    echo "[deploy] OPS_METRICS_TOKEN must be configured in .env for production readiness verification (generate with: openssl rand -hex 32)." >&2
  fi
  exit 1
fi

BOOT_ID="unknown"
if [[ -r /proc/sys/kernel/random/boot_id ]]; then
  IFS= read -r BOOT_ID < /proc/sys/kernel/random/boot_id || BOOT_ID="unknown"
  BOOT_ID="${BOOT_ID%$'\r'}"
fi
START_EPOCH="$(date +%s 2>/dev/null || printf '0')"
PROC_START_TICKS="unknown"
if [[ -r "/proc/$$/stat" ]]; then
  stat_line=""
  IFS= read -r stat_line < "/proc/$$/stat" || stat_line=""
  # Field 22 in /proc/<pid>/stat is process start time in clock ticks (after closing ')' of comm).
  if [[ "$stat_line" == *") "* ]]; then
    stat_rest="${stat_line##*) }"
    read -r -a stat_fields <<< "$stat_rest"
    if [[ "${#stat_fields[@]}" -ge 20 && "${stat_fields[19]}" =~ ^[0-9]+$ ]]; then
      PROC_START_TICKS="${stat_fields[19]}"
    fi
  fi
fi

fsync_paths() {
  if ! command -v sync >/dev/null 2>&1; then
    echo "[deploy] Required 'sync' utility not found; refusing to proceed without durability flush." >&2
    return 1
  fi
  if ! sync -- "$@" 2>/dev/null; then
    echo "[deploy] Durability flush (sync) failed for: $*" >&2
    return 1
  fi
  return 0
}

compute_file_sha256() {
  local target="$1" out=""
  if command -v sha256sum >/dev/null 2>&1; then
    out="$(sha256sum -- "$target" 2>/dev/null || true)"
    out="${out%%[[:space:]]*}"
  elif command -v shasum >/dev/null 2>&1; then
    out="$(shasum -a 256 -- "$target" 2>/dev/null || true)"
    out="${out%%[[:space:]]*}"
  else
    return 1
  fi
  out="${out%$'\r'}"
  if [[ "$out" =~ ^[0-9a-f]{64}$ ]]; then
    printf '%s' "$out"
    return 0
  fi
  return 1
}

write_deploy_lock_owner() {
  local stage="$1"
  if (( DEPLOY_LOCK_HELD == 1 )); then
    local tmp="$DEPLOY_LOCK_DIR/owner.tmp.$$"
    printf 'owner=deploy pid=%s boot_id=%s start_ticks=%s started_epoch=%s stage=%s image=%s\n' \
      "$$" "$BOOT_ID" "$PROC_START_TICKS" "$START_EPOCH" "$stage" "${IMAGE_REF:-rollback}" > "$tmp" 2>/dev/null || return 0
    mv -f -- "$tmp" "$DEPLOY_LOCK_DIR/owner" 2>/dev/null || rm -f -- "$tmp" 2>/dev/null || true
  fi
}

read_sanitized_lock_owner() {
  local owner_file="$1" raw=""
  if [[ -f "$owner_file" && ! -L "$owner_file" && -r "$owner_file" ]]; then
    IFS= read -r raw < "$owner_file" || raw=""
    raw="${raw%$'\r'}"
    raw="${raw//[^a-zA-Z0-9_.:\/=@ -]/}"
    printf '%s' "${raw:0:200}"
  fi
}

release_backup_lock() {
  if (( BACKUP_LOCK_HELD == 1 )); then
    rm -f -- "$LOCK_DIR/owner" || true
    rmdir -- "$LOCK_DIR" || true
    BACKUP_LOCK_HELD=0
  fi
}

release_deploy_lock() {
  if (( DEPLOY_LOCK_HELD == 1 )); then
    rm -f -- "$DEPLOY_LOCK_DIR/owner" "$DEPLOY_LOCK_DIR/owner.tmp.$$" || true
    rmdir -- "$DEPLOY_LOCK_DIR" || true
    DEPLOY_LOCK_HELD=0
  fi
}

cleanup() {
  local status=$?
  trap - EXIT
  release_backup_lock
  release_deploy_lock
  exit "$status"
}

trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ -n "${DEPLOY_VERIFY_URL:-}" ]]; then
  VERIFY_URL="$DEPLOY_VERIFY_URL"
elif [[ -n "${DOMAIN:-}" ]]; then
  VERIFY_URL="https://${DOMAIN}/api/trpc/health"
else
  VERIFY_URL="http://127.0.0.1/api/trpc/health"
fi
if [[ ! "$VERIFY_URL" =~ ^https?://[^[:space:][:cntrl:]]+$ ]]; then
  echo "[deploy] VERIFY_URL must start with http:// or https:// and contain no whitespace or control characters." >&2
  exit 1
fi

# 2. Acquire atomic fail-closed deploy mutex across slot selection, DDL migration, and cutover.
if ! (umask 077 && mkdir -m 700 -- "$DEPLOY_LOCK_DIR") 2>/dev/null; then
  owner_summary="$(read_sanitized_lock_owner "$DEPLOY_LOCK_DIR/owner")"
  if [[ -n "$owner_summary" ]]; then
    echo "[deploy] Active or uninspected deploy lock found at ${DEPLOY_LOCK_DIR} (${owner_summary}); refusing concurrent deploy." >&2
  else
    echo "[deploy] Active or uninspected deploy lock found at ${DEPLOY_LOCK_DIR}; refusing concurrent deploy." >&2
  fi
  exit 1
fi
DEPLOY_LOCK_HELD=1
write_deploy_lock_owner "preflight"

# 2b. Check $BACKUP_DIR/.backup.lock mutex — never run DDL while a backup dump is in flight.
if [[ -e "$LOCK_DIR" || -L "$LOCK_DIR" ]]; then
  backup_owner="$(read_sanitized_lock_owner "$LOCK_DIR/owner")"
  if [[ -n "$backup_owner" ]]; then
    echo "[deploy] Active or uninspected backup lock found at ${LOCK_DIR} (${backup_owner}); refusing to deploy while backup is in flight." >&2
  else
    echo "[deploy] Active or uninspected backup lock found at ${LOCK_DIR}; refusing to deploy while backup is in flight." >&2
  fi
  exit 1
fi

check_host_memory_headroom() {
  local phase="$1"
  if (( SKIP_MEMORY_CHECK == 1 || 10#$DEPLOY_MIN_AVAIL_RAM_MIB == 0 )); then
    return 0
  fi
  if [[ ! -r "$DEPLOY_MEMINFO_FILE" ]]; then
    return 0
  fi
  local line mem_avail_kib=""
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^MemAvailable:[[:space:]]+([0-9]+)[[:space:]]+kB ]]; then
      mem_avail_kib="${BASH_REMATCH[1]}"
      break
    fi
  done < "$DEPLOY_MEMINFO_FILE"
  if [[ ! "$mem_avail_kib" =~ ^[0-9]+$ ]]; then
    return 0
  fi
  local mem_avail_mib=$(( 10#$mem_avail_kib / 1024 ))
  if (( mem_avail_mib < 10#$DEPLOY_MIN_AVAIL_RAM_MIB )); then
    echo "[deploy] Insufficient physical RAM before ${phase}: MemAvailable=${mem_avail_mib} MiB < required ${DEPLOY_MIN_AVAIL_RAM_MIB} MiB (pass --skip-memory-check or adjust DEPLOY_MIN_AVAIL_RAM_MIB)." >&2
    return 1
  fi
  return 0
}

resolve_existing_path() {
  local target="$1"
  target="${target%/}"
  if [[ -z "$target" ]]; then
    printf '/'
    return 0
  fi
  if [[ -d "$target" ]]; then
    (cd -- "$target" 2>/dev/null && pwd -P) || printf '%s' "$target"
  elif [[ -e "$target" ]]; then
    local dir="${target%/*}"
    local base="${target##*/}"
    if [[ "$dir" == "$target" ]]; then
      dir="."
    elif [[ -z "$dir" ]]; then
      dir="/"
    fi
    local resolved_dir
    resolved_dir="$(cd -- "$dir" 2>/dev/null && pwd -P || true)"
    if [[ -n "$resolved_dir" ]]; then
      printf '%s/%s' "${resolved_dir%/}" "$base"
    else
      printf '%s' "$target"
    fi
  else
    printf '%s' "$target"
  fi
}

print_bluegreen_transition_instructions() {
  printf '%s\n' >&2 \
    "[deploy] One-time transition from single-slot Compose to blue/green:" \
    "[deploy]   1. Confirm legacy 'app' is serving traffic (docker compose ps) and reconcile segmented networks ('edge'/'backend'):" \
    "[deploy]        docker compose up -d db app" \
    "[deploy]   2. Seed .caddy-state/upstream.caddy:" \
    "[deploy]        mkdir -p -m 755 .caddy-state" \
    "[deploy]        printf 'reverse_proxy app:3000 {\n\timport proxy_common\n}\n' > .caddy-state/upstream.caddy" \
    "[deploy]        chmod 644 .caddy-state/upstream.caddy" \
    "[deploy]   3. Recreate Caddy with docker-compose.bluegreen.yml (brief one-time proxy restart):" \
    "[deploy]        docker compose -f docker-compose.yml -f docker-compose.bluegreen.yml up -d --no-deps --force-recreate caddy" \
    "[deploy]   4. Re-run:" \
    "[deploy]        bash scripts/deploy.sh ${IMAGE_REF:-<image-ref>}"
}

verify_caddy_bluegreen_mounts() {
  local caddy_cid_raw="" caddy_cid=""
  caddy_cid_raw="$(docker compose "${COMPOSE_ARGS[@]}" ps --status running -q caddy 2>/dev/null || true)"
  IFS= read -r caddy_cid <<< "$caddy_cid_raw" || true
  caddy_cid="${caddy_cid%$'\r'}"
  if [[ -z "$caddy_cid" ]]; then
    echo "[deploy] Running Caddy container not found for blue/green Compose stack; aborting before migrations." >&2
    print_bluegreen_transition_instructions
    return 1
  fi

  local mounts=""
  if ! mounts="$(docker inspect --format '{{range .Mounts}}{{.Destination}}={{.Source}}{{"\n"}}{{end}}' "$caddy_cid" 2>/dev/null)"; then
    echo "[deploy] Failed to inspect mounts on running Caddy container (${caddy_cid}); aborting before migrations." >&2
    print_bluegreen_transition_instructions
    return 1
  fi

  local caddyfile_src="" state_src="" line dest src
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" == *=* ]] || continue
    dest="${line%%=*}"
    src="${line#*=}"
    if [[ "$dest" == "/etc/caddy/Caddyfile" ]]; then
      caddyfile_src="$src"
    elif [[ "$dest" == "/etc/caddy/state" ]]; then
      state_src="${src%/}"
    fi
  done <<< "$mounts"

  local resolved_project_dir expected_caddyfile expected_state_dir
  resolved_project_dir="$(resolve_existing_path "$PROJECT_DIR")"
  expected_caddyfile="${resolved_project_dir}/Caddyfile.bluegreen"
  expected_state_dir="${resolved_project_dir}/.caddy-state"

  local caddyfile_ok=0 state_ok=0
  if [[ -n "$caddyfile_src" ]]; then
    local resolved_caddyfile_src
    resolved_caddyfile_src="$(resolve_existing_path "$caddyfile_src")"
    if [[ "$resolved_caddyfile_src" == "$expected_caddyfile" || "$caddyfile_src" == "$PROJECT_DIR/Caddyfile.bluegreen" ]]; then
      caddyfile_ok=1
    fi
  fi

  if [[ -n "$state_src" ]]; then
    local resolved_state_src
    resolved_state_src="$(resolve_existing_path "$state_src")"
    if [[ "$resolved_state_src" == "$expected_state_dir" || "$state_src" == "$CADDY_STATE_DIR" ]]; then
      state_ok=1
    fi
  fi

  if (( caddyfile_ok == 0 || state_ok == 0 )); then
    echo "[deploy] Running Caddy container (${caddy_cid}) has incompatible mounts for blue/green cutover; aborting before migrations." >&2
    echo "[deploy]   /etc/caddy/Caddyfile: ${caddyfile_src:-<missing>} (expected: ${expected_caddyfile})" >&2
    echo "[deploy]   /etc/caddy/state:     ${state_src:-<missing>} (expected: ${expected_state_dir})" >&2
    print_bluegreen_transition_instructions
    return 1
  fi
  return 0
}

validate_state_file_path() {
  local target="$1"
  if [[ -L "$CADDY_STATE_DIR" ]] || { [[ -e "$CADDY_STATE_DIR" ]] && [[ ! -d "$CADDY_STATE_DIR" ]]; }; then
    echo "[deploy] Refusing symlink or non-directory state directory at ${CADDY_STATE_DIR}." >&2
    return 1
  fi
  if [[ -L "$target" || -d "$target" ]]; then
    echo "[deploy] Refusing directory or symlink state file destination at ${target}." >&2
    return 1
  fi
  return 0
}

read_upstream_caddy_slot() {
  local line
  if [[ -f "$UPSTREAM_CADDY" && ! -L "$UPSTREAM_CADDY" && -r "$UPSTREAM_CADDY" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      [[ "$line" =~ ^[[:space:]]*($|#) ]] && continue
      if [[ "$line" =~ reverse_proxy[[:space:]]+(app-blue|app-green|app):3000([[:space:]{]|$) ]]; then
        printf '%s' "${BASH_REMATCH[1]}"
        return 0
      elif [[ "$line" =~ (app-blue|app-green) ]]; then
        printf '%s' "${BASH_REMATCH[1]}"
        return 0
      fi
    done < "$UPSTREAM_CADDY"
  fi
  printf ''
}

query_caddy_live_upstreams() {
  local config_json=""
  if ! config_json="$(
    docker compose "${COMPOSE_ARGS[@]}" exec -T caddy \
      wget -qO- -T 5 http://127.0.0.1:2019/config/apps/http 2>/dev/null
  )" || [[ -z "$config_json" ]]; then
    return 1
  fi

  local flat="${config_json//$'\r'/ }"
  flat="${flat//$'\n'/ }"

  local slot dial_re matched=""
  for slot in app app-blue app-green; do
    dial_re="\"dial\"[[:space:]]*:[[:space:]]*\"${slot}:3000\""
    if [[ "$flat" =~ $dial_re ]]; then
      if [[ -n "$matched" ]]; then
        matched="${matched},${slot}"
      else
        matched="$slot"
      fi
    fi
  done
  printf '%s' "$matched"
  return 0
}

CADDY_LIVE_SLOT=""

verify_caddy_live_alignment() {
  local live_slots=""
  if ! live_slots="$(query_caddy_live_upstreams)"; then
    echo "[deploy] Unable to query Caddy live HTTP config from admin API (http://127.0.0.1:2019/config/apps/http); aborting before migrations." >&2
    return 1
  fi

  if [[ "$live_slots" == *,* ]]; then
    echo "[deploy] Caddy live config references multiple competing upstreams (${live_slots}); resolve before deploying." >&2
    return 1
  fi

  CADDY_LIVE_SLOT="$live_slots"
  local file_slot
  file_slot="$(read_upstream_caddy_slot)"

  if [[ -n "$CADDY_LIVE_SLOT" && -n "$file_slot" && "$CADDY_LIVE_SLOT" != "$file_slot" ]]; then
    printf '%s\n' >&2 \
      "[deploy] Split-brain Caddy routing detected before migrations: ${UPSTREAM_CADDY} specifies ${file_slot}:3000, but Caddy's live config is serving ${CADDY_LIVE_SLOT}:3000." \
      "[deploy] Refusing to deploy until on-disk upstream state and Caddy's live config agree (reconcile Caddy before re-running deploy.sh)." \
      "[deploy]   1. Inspect on-disk file: cat \"${UPSTREAM_CADDY}\"" \
      "[deploy]   2. Inspect live config:  docker compose -f docker-compose.yml -f docker-compose.bluegreen.yml exec -T caddy wget -qO- http://127.0.0.1:2019/config/apps/http" \
      "[deploy]   3. Align ${UPSTREAM_CADDY} with the intended live slot and run caddy reload, then re-run bash scripts/deploy.sh ${IMAGE_REF:-<image-ref>}."
    return 1
  fi
  return 0
}

# Read allowlisted release-state ledger keys without executing shell code.
LEDGER_CURRENT_SLOT=""
LEDGER_CURRENT_IMAGE=""
LEDGER_CURRENT_IMAGE_ID=""
LEDGER_PREVIOUS_SLOT=""
LEDGER_PREVIOUS_IMAGE=""
LEDGER_PREVIOUS_IMAGE_ID=""
LEDGER_LAST_DEPLOY_APPLIED_MIGRATIONS="0"
LEDGER_LAST_DEPLOY_BACKUP_HOLD=""

read_release_ledger() {
  local line key val
  [[ -f "$RELEASE_STATE_FILE" && ! -L "$RELEASE_STATE_FILE" && -r "$RELEASE_STATE_FILE" ]] || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*($|#) ]] && continue
    if [[ "$line" =~ ^(CURRENT_SLOT|CURRENT_IMAGE|CURRENT_IMAGE_ID|PREVIOUS_SLOT|PREVIOUS_IMAGE|PREVIOUS_IMAGE_ID|LAST_DEPLOY_APPLIED_MIGRATIONS|LAST_DEPLOY_BACKUP_HOLD)=(.*)$ ]]; then
      key="${BASH_REMATCH[1]}"
      val="${BASH_REMATCH[2]}"
      case "$key" in
        CURRENT_SLOT) LEDGER_CURRENT_SLOT="$val" ;;
        CURRENT_IMAGE) LEDGER_CURRENT_IMAGE="$val" ;;
        CURRENT_IMAGE_ID) LEDGER_CURRENT_IMAGE_ID="$val" ;;
        PREVIOUS_SLOT) LEDGER_PREVIOUS_SLOT="$val" ;;
        PREVIOUS_IMAGE) LEDGER_PREVIOUS_IMAGE="$val" ;;
        PREVIOUS_IMAGE_ID) LEDGER_PREVIOUS_IMAGE_ID="$val" ;;
        LAST_DEPLOY_APPLIED_MIGRATIONS) LEDGER_LAST_DEPLOY_APPLIED_MIGRATIONS="$val" ;;
        LAST_DEPLOY_BACKUP_HOLD) LEDGER_LAST_DEPLOY_BACKUP_HOLD="$val" ;;
      esac
    fi
  done < "$RELEASE_STATE_FILE"
  return 0
}

write_release_ledger() {
  local cur_slot="$1" cur_img="$2" cur_id="$3" prev_slot="$4" prev_img="$5" prev_id="$6" applied_mig="$7" hold_path="$8"
  if ! validate_state_file_path "$RELEASE_STATE_FILE"; then
    return 1
  fi
  mkdir -p -m 755 -- "$CADDY_STATE_DIR" || return 1
  local tmp="${RELEASE_STATE_FILE}.tmp.$$"
  local ts
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || printf '%s' "$START_EPOCH")"
  if ! printf '%s\n' \
    "CURRENT_SLOT=${cur_slot}" \
    "CURRENT_IMAGE=${cur_img}" \
    "CURRENT_IMAGE_ID=${cur_id}" \
    "PREVIOUS_SLOT=${prev_slot}" \
    "PREVIOUS_IMAGE=${prev_img}" \
    "PREVIOUS_IMAGE_ID=${prev_id}" \
    "LAST_DEPLOY_APPLIED_MIGRATIONS=${applied_mig}" \
    "LAST_DEPLOY_BACKUP_HOLD=${hold_path}" \
    "DEPLOYED_AT_UTC=${ts}" \
    > "$tmp"
  then
    rm -f -- "$tmp" 2>/dev/null || true
    return 1
  fi
  chmod 644 -- "$tmp" || { rm -f -- "$tmp" 2>/dev/null || true; return 1; }
  if ! fsync_paths "$tmp"; then
    rm -f -- "$tmp" 2>/dev/null || true
    return 1
  fi
  mv -fT -- "$tmp" "$RELEASE_STATE_FILE" || { rm -f -- "$tmp" 2>/dev/null || true; return 1; }
  if ! fsync_paths "$CADDY_STATE_DIR"; then
    return 1
  fi
  return 0
}

# 2c. Fail closed before pull/migrations if state file destinations are directories/symlinks, or if Caddy lacks blue/green mounts, has an unreachable admin API, or is in split-brain routing state.
if ! validate_state_file_path "$UPSTREAM_CADDY" || ! validate_state_file_path "$RELEASE_STATE_FILE"; then
  exit 1
fi
if ! verify_caddy_bluegreen_mounts; then
  exit 1
fi
if ! verify_caddy_live_alignment; then
  exit 1
fi

extract_image_repo() {
  local ref="$1"
  ref="${ref%%@*}"
  local last_segment="${ref##*/}"
  if [[ "$last_segment" == *:* ]]; then
    ref="${ref%:*}"
  fi
  printf '%s' "$ref"
}

normalize_image_repo() {
  local repo="$1"
  local registry="" rest=""
  if [[ "$repo" == */* ]]; then
    local first="${repo%%/*}"
    if [[ "$first" == *.* || "$first" == *:* || "$first" == "localhost" ]]; then
      registry="$first"
      rest="${repo#*/}"
    else
      registry="docker.io"
      rest="$repo"
    fi
  else
    registry="docker.io"
    rest="library/${repo}"
  fi
  if [[ "$registry" == "index.docker.io" || "$registry" == "registry-1.docker.io" ]]; then
    registry="docker.io"
  fi
  if [[ "$registry" == "docker.io" && "$rest" != */* ]]; then
    rest="library/${rest}"
  fi
  printf '%s/%s' "$registry" "$rest"
}

extract_pull_digest() {
  local pull_out="$1"
  local line found=""
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^[[:space:]]*Digest:[[:space:]]*(sha256:[0-9a-fA-F]{64})[[:space:]]*$ ]]; then
      found="${BASH_REMATCH[1]}"
    fi
  done <<< "$pull_out"
  printf '%s' "$found"
}

resolve_pulled_digest() {
  local ref="$1"
  local pull_out="${2:-}"
  if [[ "$ref" =~ ^[^[:space:]]+@sha256:[0-9a-fA-F]{64}$ ]]; then
    printf '%s' "$ref"
    return 0
  fi

  local repo_part pull_digest
  repo_part="$(extract_image_repo "$ref")"
  pull_digest="$(extract_pull_digest "$pull_out")"
  if [[ -n "$pull_digest" ]]; then
    printf '%s@%s' "$repo_part" "$pull_digest"
    return 0
  fi

  local requested_repo
  requested_repo="$(normalize_image_repo "$repo_part")"

  local digests=""
  if ! digests="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' -- "$ref" 2>/dev/null)"; then
    return 1
  fi

  local entry entry_repo entry_digest entry_digest_lc
  local matched_entry="" matched_digest="" ambiguous=0
  while IFS= read -r entry || [[ -n "$entry" ]]; do
    entry="${entry%$'\r'}"
    [[ "$entry" =~ ^([^[:space:]]+)@(sha256:[0-9a-fA-F]{64})$ ]] || continue
    entry_repo="$(normalize_image_repo "${BASH_REMATCH[1]}")"
    entry_digest="${BASH_REMATCH[2]}"
    if (( BASH_VERSINFO[0] >= 4 )); then
      entry_digest_lc="${entry_digest,,}"
    else
      entry_digest_lc="$entry_digest"
    fi
    if [[ "$entry_repo" == "$requested_repo" ]]; then
      if [[ -z "$matched_digest" ]]; then
        matched_entry="$entry"
        matched_digest="$entry_digest_lc"
      elif [[ "$entry_digest_lc" != "$matched_digest" ]]; then
        ambiguous=1
      fi
    fi
  done <<< "$digests"

  if (( ambiguous == 1 )); then
    echo "[deploy] Ambiguous RepoDigests for '${ref}': multiple distinct @sha256: digests match '${requested_repo}'. Pass an explicit '@sha256:<64-hex>' image reference." >&2
    return 2
  fi

  if [[ -n "$matched_entry" ]]; then
    printf '%s' "$matched_entry"
    return 0
  fi

  return 1
}

detect_active_slot() {
  if [[ -n "$CADDY_LIVE_SLOT" ]]; then
    printf '%s' "$CADDY_LIVE_SLOT"
    return 0
  fi

  local file_slot
  file_slot="$(read_upstream_caddy_slot)"
  if [[ -n "$file_slot" ]]; then
    printf '%s' "$file_slot"
    return 0
  fi

  local line running
  running="$(docker compose "${COMPOSE_ARGS[@]}" ps --status running --services 2>/dev/null || true)"
  local has_blue=0 has_green=0 has_legacy_app=0
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" == "app-blue" ]]; then has_blue=1; fi
    if [[ "$line" == "app-green" ]]; then has_green=1; fi
    if [[ "$line" == "app" ]]; then has_legacy_app=1; fi
  done <<< "$running"

  if (( has_green == 1 && has_blue == 0 )); then
    printf 'app-green'
  elif (( has_blue == 1 )); then
    printf 'app-blue'
  else
    if (( has_legacy_app == 0 )); then
      local legacy_running
      legacy_running="$(docker compose -f "$PROJECT_DIR/docker-compose.yml" ps --status running --services 2>/dev/null || true)"
      while IFS= read -r line; do
        line="${line%$'\r'}"
        if [[ "$line" == "app" ]]; then has_legacy_app=1; fi
      done <<< "$legacy_running"
    fi
    if (( has_legacy_app == 1 )); then
      printf 'app'
    else
      printf ''
    fi
  fi
}

ACTIVE_SLOT="$(detect_active_slot)"

# Inspect image ID locally (returns empty if unavailable).
inspect_local_image_id() {
  local ref="$1" out=""
  out="$(docker image inspect --format '{{.Id}}' -- "$ref" 2>/dev/null || true)"
  out="${out%$'\r'}"
  if [[ "$out" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    printf '%s' "$out"
  fi
}

resolve_single_running_slot_cid() {
  local slot="$1" cid_raw="" line="" cid="" count=0
  if [[ "$slot" == "app" ]]; then
    cid_raw="$(docker compose -f "$PROJECT_DIR/docker-compose.yml" ps --status running -q app 2>/dev/null || true)"
  elif [[ -n "$slot" ]]; then
    cid_raw="$(docker compose "${COMPOSE_ARGS[@]}" ps --status running -q "$slot" 2>/dev/null || true)"
  else
    return 1
  fi
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ -n "$line" ]] || continue
    count=$(( count + 1 ))
    if (( count > 1 )); then
      return 1
    fi
    cid="$line"
  done <<< "$cid_raw"
  if (( count == 1 )); then
    printf '%s' "$cid"
    return 0
  fi
  return 1
}

inspect_slot_image_id() {
  local slot="$1" cid="" img_id=""
  cid="$(resolve_single_running_slot_cid "$slot")" || return 0
  img_id="$(docker inspect --format '{{.Image}}' "$cid" 2>/dev/null || true)"
  img_id="${img_id%$'\r'}"
  if [[ "$img_id" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    printf '%s' "$img_id"
  fi
}

inspect_slot_image_ref() {
  local slot="$1" cid="" img_ref=""
  cid="$(resolve_single_running_slot_cid "$slot")" || return 0
  img_ref="$(docker inspect --format '{{.Config.Image}}' "$cid" 2>/dev/null || true)"
  img_ref="${img_ref%$'\r'}"
  if [[ -n "$img_ref" && ! "$img_ref" =~ [[:space:][:cntrl:]] ]]; then
    printf '%s' "$img_ref"
  fi
}

ACTUAL_ACTIVE_IMAGE_ID=""
if [[ -n "$ACTIVE_SLOT" ]]; then
  ACTUAL_ACTIVE_IMAGE_ID="$(inspect_slot_image_id "$ACTIVE_SLOT")"
fi

inspect_any_slot_image_id() {
  local slot="$1" cid_raw="" line="" cid="" cid_count=0 img_id=""
  if [[ "$slot" == "app" ]]; then
    if ! cid_raw="$(docker compose -f "$PROJECT_DIR/docker-compose.yml" ps -a -q app 2>/dev/null)"; then
      return 1
    fi
  else
    if ! cid_raw="$(docker compose "${COMPOSE_ARGS[@]}" ps -a -q "$slot" 2>/dev/null)"; then
      return 1
    fi
  fi
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ -n "$line" ]] || continue
    cid_count=$(( cid_count + 1 ))
    cid="$line"
  done <<< "$cid_raw"
  if (( cid_count == 0 )); then
    return 0
  fi
  if (( cid_count > 1 )); then
    return 1
  fi
  if ! img_id="$(docker inspect --format '{{.Image}}' -- "$cid" 2>/dev/null)"; then
    return 1
  fi
  img_id="${img_id%$'\r'}"
  if [[ ! "$img_id" =~ ^sha256:[0-9a-fA-F]{64}$ ]]; then
    return 1
  fi
  printf '%s' "$img_id"
  return 0
}

PREVIOUS_IMAGE_REF=""
PREVIOUS_IMAGE_ID=""
if (( ROLLBACK_MODE == 0 )) && [[ -n "$ACTIVE_SLOT" ]]; then
  if [[ ! "$ACTUAL_ACTIVE_IMAGE_ID" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    echo "[deploy] Failed to inspect unambiguous immutable image ID for active slot ${ACTIVE_SLOT}; aborting fail-closed." >&2
    exit 1
  fi
  if read_release_ledger && \
     [[ "$LEDGER_CURRENT_SLOT" == "$ACTIVE_SLOT" ]] && \
     [[ -n "$ACTUAL_ACTIVE_IMAGE_ID" && "$LEDGER_CURRENT_IMAGE_ID" == "$ACTUAL_ACTIVE_IMAGE_ID" ]]; then
    PREVIOUS_IMAGE_REF="$LEDGER_CURRENT_IMAGE"
    PREVIOUS_IMAGE_ID="$ACTUAL_ACTIVE_IMAGE_ID"
  else
    PREVIOUS_IMAGE_ID="$ACTUAL_ACTIVE_IMAGE_ID"
    PREVIOUS_IMAGE_REF="$ACTUAL_ACTIVE_IMAGE_ID"
    actual_active_ref="$(inspect_slot_image_ref "$ACTIVE_SLOT")"
    if [[ -n "$actual_active_ref" ]]; then
      PREVIOUS_IMAGE_REF="$actual_active_ref"
    fi
  fi
  if [[ -z "$PREVIOUS_IMAGE_REF" && -n "$PREVIOUS_IMAGE_ID" ]]; then
    PREVIOUS_IMAGE_REF="$PREVIOUS_IMAGE_ID"
  fi
fi

if (( ROLLBACK_MODE == 1 )); then
  if ! read_release_ledger; then
    echo "[deploy] Cannot --rollback: missing or unreadable release ledger at ${RELEASE_STATE_FILE}." >&2
    exit 1
  fi
  if [[ -z "$CADDY_LIVE_SLOT" ]]; then
    echo "[deploy] Cannot --rollback: Caddy live config has no recognized active app upstream (expected ${LEDGER_CURRENT_SLOT:-<unknown>}; refusing to infer active slot from disk)." >&2
    exit 1
  fi
  if [[ -z "$LEDGER_CURRENT_SLOT" || "$CADDY_LIVE_SLOT" != "$LEDGER_CURRENT_SLOT" ]]; then
    echo "[deploy] Cannot --rollback: release ledger CURRENT_SLOT (${LEDGER_CURRENT_SLOT:-<empty>}) disagrees with live Caddy slot (${CADDY_LIVE_SLOT})." >&2
    exit 1
  fi
  if [[ ! "$ACTUAL_ACTIVE_IMAGE_ID" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    echo "[deploy] Cannot --rollback: failed to inspect unambiguous immutable image ID of live active slot ${ACTIVE_SLOT}." >&2
    exit 1
  fi
  if [[ ! "$LEDGER_CURRENT_IMAGE_ID" =~ ^sha256:[0-9a-f]{64}$ || "$LEDGER_CURRENT_IMAGE_ID" != "$ACTUAL_ACTIVE_IMAGE_ID" ]]; then
    echo "[deploy] Cannot --rollback: release ledger CURRENT_IMAGE_ID (${LEDGER_CURRENT_IMAGE_ID:-<empty>}) disagrees with live ${ACTIVE_SLOT} image ID (${ACTUAL_ACTIVE_IMAGE_ID})." >&2
    exit 1
  fi
  if [[ -z "$LEDGER_PREVIOUS_SLOT" ]]; then
    echo "[deploy] Cannot --rollback: release ledger does not record a previous slot." >&2
    exit 1
  fi
  if [[ "$LEDGER_PREVIOUS_SLOT" != "app-blue" && "$LEDGER_PREVIOUS_SLOT" != "app-green" && "$LEDGER_PREVIOUS_SLOT" != "app" ]]; then
    echo "[deploy] Cannot --rollback: unsupported previous slot '${LEDGER_PREVIOUS_SLOT}'." >&2
    exit 1
  fi
  if [[ "$LEDGER_PREVIOUS_SLOT" == "$ACTIVE_SLOT" ]]; then
    echo "[deploy] Cannot --rollback: release ledger PREVIOUS_SLOT (${LEDGER_PREVIOUS_SLOT}) equals active slot (${ACTIVE_SLOT})." >&2
    exit 1
  fi
  if [[ ! "$LEDGER_PREVIOUS_IMAGE_ID" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    echo "[deploy] Cannot --rollback: release ledger does not record a valid immutable PREVIOUS_IMAGE_ID (${LEDGER_PREVIOUS_IMAGE_ID:-<empty>})." >&2
    exit 1
  fi
  if [[ "$LEDGER_LAST_DEPLOY_APPLIED_MIGRATIONS" == "1" && "$FORCE_ACROSS_MIGRATIONS" == "0" ]]; then
    echo "[deploy] Refusing --rollback: last deploy applied Prisma migrations. Inspect database compatibility or restore backup hold (${LEDGER_LAST_DEPLOY_BACKUP_HOLD:-<none>}), or pass --force-across-migrations." >&2
    exit 1
  fi
  # Verify local immutable image exists (never pulls, builds, or falls back to mutable tags during rollback).
  ROLLBACK_LOCAL_ID="$(inspect_local_image_id "$LEDGER_PREVIOUS_IMAGE_ID")"
  if [[ "$ROLLBACK_LOCAL_ID" != "$LEDGER_PREVIOUS_IMAGE_ID" ]]; then
    echo "[deploy] Cannot --rollback: previous local image ID ${LEDGER_PREVIOUS_IMAGE_ID} is no longer present locally." >&2
    exit 1
  fi
  IMAGE_REF="${LEDGER_PREVIOUS_IMAGE:-$LEDGER_PREVIOUS_IMAGE_ID}"
  RESOLVED_IMAGE_REF="$IMAGE_REF"
  TARGET_IMAGE_PIN="$LEDGER_PREVIOUS_IMAGE_ID"
  TARGET_SLOT="$LEDGER_PREVIOUS_SLOT"
  PREVIOUS_SLOT="$ACTIVE_SLOT"
  PREVIOUS_IMAGE_REF="${LEDGER_CURRENT_IMAGE:-$ACTUAL_ACTIVE_IMAGE_ID}"
  PREVIOUS_IMAGE_ID="$ACTUAL_ACTIVE_IMAGE_ID"
  echo "[deploy] Rollback target: slot=${TARGET_SLOT}, image=${IMAGE_REF} (${TARGET_IMAGE_PIN}); active slot=${PREVIOUS_SLOT}."
else
  # 3. Storage capacity preflight.
  if (( SKIP_STORAGE_CHECK == 0 )); then
    echo "[deploy] Checking storage capacity (${STORAGE_PEAK_GIB} GiB peak budget)..."
    bash "$PROJECT_DIR/scripts/check-storage-capacity.sh" "$DEPLOY_STORAGE_CHECK_DIR" "$STORAGE_PEAK_GIB"
  fi

  # 4. Pull target image, resolve exact immutable @sha256: RepoDigest, optionally verify SLSA attestation, and pin local immutable image ID.
  write_deploy_lock_owner "pull"
  echo "[deploy] Pulling image ${IMAGE_REF}..."
  PULL_OUT=""
  PULL_RC=0
  PULL_OUT="$(docker pull -- "$IMAGE_REF" 2>&1)" || PULL_RC=$?
  if [[ -n "$PULL_OUT" ]]; then
    printf '%s\n' "$PULL_OUT"
  fi
  if (( PULL_RC != 0 )); then
    exit "$PULL_RC"
  fi

  RESOLVED_IMAGE_REF=""
  RESOLVE_RC=0
  RESOLVED_IMAGE_REF="$(resolve_pulled_digest "$IMAGE_REF" "$PULL_OUT")" || RESOLVE_RC=$?
  if (( RESOLVE_RC != 0 )); then
    if (( RESOLVE_RC != 2 )); then
      echo "[deploy] Failed to resolve immutable @sha256: RepoDigest for pulled image '${IMAGE_REF}'." >&2
    fi
    exit 1
  fi
  echo "[deploy] Resolved pulled image digest: ${RESOLVED_IMAGE_REF}"

  if [[ "$DEPLOY_VERIFY_ATTESTATION" == "1" ]] && (( SKIP_ATTESTATION_VERIFY == 0 )); then
    if ! command -v gh >/dev/null 2>&1; then
      echo "[deploy] DEPLOY_VERIFY_ATTESTATION=1 requires gh CLI on PATH (or pass --skip-attestation-verify)." >&2
      exit 1
    fi
    ATTEST_REPO="${DEPLOY_GITHUB_REPO:-}"
    if [[ -z "$ATTEST_REPO" && "$RESOLVED_IMAGE_REF" =~ ^ghcr\.io/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)@sha256:[0-9a-fA-F]{64}$ ]]; then
      ATTEST_REPO="${BASH_REMATCH[1]}"
    fi
    if [[ ! "$ATTEST_REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
      echo "[deploy] DEPLOY_VERIFY_ATTESTATION=1 requires DEPLOY_GITHUB_REPO (owner/repo)." >&2
      exit 1
    fi
    echo "[deploy] Verifying SLSA build provenance attestation for ${RESOLVED_IMAGE_REF}..."
    gh attestation verify "oci://${RESOLVED_IMAGE_REF}" \
      --repo "$ATTEST_REPO" \
      --signer-workflow "${ATTEST_REPO}/.github/workflows/docker-build.yml"
  fi

  TARGET_IMAGE_PIN="$(inspect_local_image_id "$RESOLVED_IMAGE_REF")"
  if [[ -z "$TARGET_IMAGE_PIN" ]]; then
    echo "[deploy] Failed to resolve local immutable image ID for '${IMAGE_REF}' after pull; aborting fail-closed." >&2
    exit 1
  fi

  # 5. Choose inactive target slot.
  if [[ "$ACTIVE_SLOT" == "app-blue" ]]; then
    TARGET_SLOT="app-green"
    PREVIOUS_SLOT="app-blue"
  elif [[ "$ACTIVE_SLOT" == "app-green" ]]; then
    TARGET_SLOT="app-blue"
    PREVIOUS_SLOT="app-green"
  elif [[ "$ACTIVE_SLOT" == "app" ]]; then
    TARGET_SLOT="app-blue"
    PREVIOUS_SLOT="app"
  else
    TARGET_SLOT="app-blue"
    PREVIOUS_SLOT=""
  fi
  echo "[deploy] Active slot: ${ACTIVE_SLOT:-none}; target slot: ${TARGET_SLOT}."
fi

# Defense-in-depth invariant: target slot must never equal the currently active previous slot.
if [[ -n "$PREVIOUS_SLOT" && "$TARGET_SLOT" == "$PREVIOUS_SLOT" ]]; then
  echo "[deploy] Refusing to deploy into active slot (${TARGET_SLOT} == ${PREVIOUS_SLOT})." >&2
  exit 1
fi

export APP_IMAGE="$TARGET_IMAGE_PIN"
if [[ "$TARGET_SLOT" == "app-blue" ]]; then
  export APP_BLUE_IMAGE="$TARGET_IMAGE_PIN"
elif [[ "$TARGET_SLOT" == "app-green" ]]; then
  export APP_GREEN_IMAGE="$TARGET_IMAGE_PIN"
fi

ROLLBACK_INSPECT_OK=1
PREVIOUS_ROLLBACK_IMAGE_ID=""
TARGET_PRE_DEPLOY_IMAGE_ID=""
LEGACY_APP_IMAGE_ID=""
if (( ROLLBACK_MODE == 0 )); then
  if [[ -n "$PREVIOUS_SLOT" ]]; then
    # When PREVIOUS_SLOT identifies an active upstream, require a non-empty,
    # validated image ID so an empty/unexpected lookup can never allow pruning
    # the rollback image or bypassing the same-image redeployment guard.
    if ! PREVIOUS_ROLLBACK_IMAGE_ID="$(inspect_any_slot_image_id "$PREVIOUS_SLOT")" || [[ -z "$PREVIOUS_ROLLBACK_IMAGE_ID" ]]; then
      ROLLBACK_INSPECT_OK=0
      PREVIOUS_ROLLBACK_IMAGE_ID=""
    fi
  fi
  if ! TARGET_PRE_DEPLOY_IMAGE_ID="$(inspect_any_slot_image_id "$TARGET_SLOT")"; then
    ROLLBACK_INSPECT_OK=0
    TARGET_PRE_DEPLOY_IMAGE_ID=""
  fi
  if ! LEGACY_APP_IMAGE_ID="$(inspect_any_slot_image_id "app")"; then
    ROLLBACK_INSPECT_OK=0
    LEGACY_APP_IMAGE_ID=""
  fi
fi

# Pure-Bash strict RFC 8259 JSON parser used for both migration-state verification
# and public /api/trpc/health envelope validation (zero jq/node/python host deps).
DJ_JSON_SRC=""
DJ_JSON_LEN=0
DJ_JSON_POS=0
DJ_JSON_DEPTH=0
DJ_JSON_MAX_DEPTH=16
DJ_JSON_MAX_BYTES=65536
DJ_JSON_TOK_TYPE=""
DJ_JSON_TOK_VAL=""
DJ_JSON_MODE=""
DJ_JSON_SCHEMA_INVALID=0
DJ_MIG_HAS_STATUS=0
DJ_MIG_STATUS=""
DJ_MIG_HAS_STATE_HASH=0
DJ_MIG_STATE_HASH=""
DJ_HEALTH_HAS_OK=0
DJ_HEALTH_OK=""

dj_skip_ws() {
  local ch
  while (( DJ_JSON_POS < DJ_JSON_LEN )); do
    ch="${DJ_JSON_SRC:DJ_JSON_POS:1}"
    if [[ "$ch" == " " || "$ch" == $'\t' || "$ch" == $'\r' || "$ch" == $'\n' ]]; then
      DJ_JSON_POS=$(( DJ_JSON_POS + 1 ))
    else
      break
    fi
  done
}

dj_is_delim() {
  local ch="$1"
  [[ -z "$ch" || "$ch" == " " || "$ch" == $'\t' || "$ch" == $'\r' || "$ch" == $'\n' || "$ch" == "," || "$ch" == "]" || "$ch" == "}" ]]
}

dj_parse_string() {
  local out="" ch esc hex code oct dec chunk
  local chunk_re='^([^[:cntrl:]\\"]+)'
  if (( DJ_JSON_POS >= DJ_JSON_LEN )) || [[ "${DJ_JSON_SRC:DJ_JSON_POS:1}" != '"' ]]; then
    return 1
  fi
  DJ_JSON_POS=$(( DJ_JSON_POS + 1 ))

  while (( DJ_JSON_POS < DJ_JSON_LEN )); do
    if [[ "${DJ_JSON_SRC:DJ_JSON_POS}" =~ $chunk_re ]]; then
      chunk="${BASH_REMATCH[1]}"
      out="${out}${chunk}"
      DJ_JSON_POS=$(( DJ_JSON_POS + ${#chunk} ))
      if (( DJ_JSON_POS >= DJ_JSON_LEN )); then
        return 1
      fi
    fi

    ch="${DJ_JSON_SRC:DJ_JSON_POS:1}"
    if [[ "$ch" == '"' ]]; then
      DJ_JSON_POS=$(( DJ_JSON_POS + 1 ))
      DJ_JSON_TOK_TYPE="string"
      DJ_JSON_TOK_VAL="$out"
      return 0
    elif [[ "$ch" == '\' ]]; then
      DJ_JSON_POS=$(( DJ_JSON_POS + 1 ))
      if (( DJ_JSON_POS >= DJ_JSON_LEN )); then
        return 1
      fi
      esc="${DJ_JSON_SRC:DJ_JSON_POS:1}"
      DJ_JSON_POS=$(( DJ_JSON_POS + 1 ))
      case "$esc" in
        '"') out="${out}\"" ;;
        '\') out="${out}\\" ;;
        '/') out="${out}/" ;;
        'b') out="${out}"$'\b' ;;
        'f') out="${out}"$'\f' ;;
        'n') out="${out}"$'\n' ;;
        'r') out="${out}"$'\r' ;;
        't') out="${out}"$'\t' ;;
        'u')
          if (( DJ_JSON_POS + 4 > DJ_JSON_LEN )); then
            return 1
          fi
          hex="${DJ_JSON_SRC:DJ_JSON_POS:4}"
          if [[ ! "$hex" =~ ^[0-9a-fA-F]{4}$ ]]; then
            return 1
          fi
          DJ_JSON_POS=$(( DJ_JSON_POS + 4 ))
          code=$(( 16#$hex ))
          if (( code >= 32 && code <= 126 )); then
            printf -v oct '%03o' "$code"
            printf -v dec '%b' "\\0${oct}"
            out="${out}${dec}"
          else
            out="${out}\\u${hex}"
          fi
          ;;
        *)
          return 1
          ;;
      esac
    else
      return 1
    fi
  done
  return 1
}

dj_parse_number() {
  local num next_ch
  if [[ "${DJ_JSON_SRC:DJ_JSON_POS}" =~ ^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)? ]]; then
    num="${BASH_REMATCH[0]}"
    DJ_JSON_POS=$(( DJ_JSON_POS + ${#num} ))
    if (( DJ_JSON_POS < DJ_JSON_LEN )); then
      next_ch="${DJ_JSON_SRC:DJ_JSON_POS:1}"
      dj_is_delim "$next_ch" || return 1
    fi
    DJ_JSON_TOK_TYPE="number"
    DJ_JSON_TOK_VAL="$num"
    return 0
  fi
  return 1
}

dj_parse_literal() {
  local next_ch
  if [[ "${DJ_JSON_SRC:DJ_JSON_POS:4}" == "true" ]]; then
    DJ_JSON_POS=$(( DJ_JSON_POS + 4 ))
    if (( DJ_JSON_POS < DJ_JSON_LEN )); then
      next_ch="${DJ_JSON_SRC:DJ_JSON_POS:1}"
      dj_is_delim "$next_ch" || return 1
    fi
    DJ_JSON_TOK_TYPE="boolean"
    DJ_JSON_TOK_VAL="true"
    return 0
  elif [[ "${DJ_JSON_SRC:DJ_JSON_POS:5}" == "false" ]]; then
    DJ_JSON_POS=$(( DJ_JSON_POS + 5 ))
    if (( DJ_JSON_POS < DJ_JSON_LEN )); then
      next_ch="${DJ_JSON_SRC:DJ_JSON_POS:1}"
      dj_is_delim "$next_ch" || return 1
    fi
    DJ_JSON_TOK_TYPE="boolean"
    DJ_JSON_TOK_VAL="false"
    return 0
  elif [[ "${DJ_JSON_SRC:DJ_JSON_POS:4}" == "null" ]]; then
    DJ_JSON_POS=$(( DJ_JSON_POS + 4 ))
    if (( DJ_JSON_POS < DJ_JSON_LEN )); then
      next_ch="${DJ_JSON_SRC:DJ_JSON_POS:1}"
      dj_is_delim "$next_ch" || return 1
    fi
    DJ_JSON_TOK_TYPE="null"
    DJ_JSON_TOK_VAL="null"
    return 0
  fi
  return 1
}

dj_parse_array() {
  local ch
  if (( DJ_JSON_POS >= DJ_JSON_LEN )) || [[ "${DJ_JSON_SRC:DJ_JSON_POS:1}" != "[" ]]; then
    return 1
  fi
  DJ_JSON_POS=$(( DJ_JSON_POS + 1 ))
  dj_skip_ws
  if (( DJ_JSON_POS < DJ_JSON_LEN )) && [[ "${DJ_JSON_SRC:DJ_JSON_POS:1}" == "]" ]]; then
    DJ_JSON_POS=$(( DJ_JSON_POS + 1 ))
    DJ_JSON_TOK_TYPE="array"
    DJ_JSON_TOK_VAL=""
    return 0
  fi

  while true; do
    dj_skip_ws
    dj_parse_value "" || return 1
    dj_skip_ws
    if (( DJ_JSON_POS >= DJ_JSON_LEN )); then
      return 1
    fi
    ch="${DJ_JSON_SRC:DJ_JSON_POS:1}"
    if [[ "$ch" == "]" ]]; then
      DJ_JSON_POS=$(( DJ_JSON_POS + 1 ))
      DJ_JSON_TOK_TYPE="array"
      DJ_JSON_TOK_VAL=""
      return 0
    elif [[ "$ch" == "," ]]; then
      DJ_JSON_POS=$(( DJ_JSON_POS + 1 ))
    else
      return 1
    fi
  done
}

dj_parse_object() {
  local path="$1"
  local ch key child_path seen_keys=" "
  if (( DJ_JSON_POS >= DJ_JSON_LEN )) || [[ "${DJ_JSON_SRC:DJ_JSON_POS:1}" != "{" ]]; then
    return 1
  fi
  DJ_JSON_POS=$(( DJ_JSON_POS + 1 ))
  dj_skip_ws
  if (( DJ_JSON_POS < DJ_JSON_LEN )) && [[ "${DJ_JSON_SRC:DJ_JSON_POS:1}" == "}" ]]; then
    DJ_JSON_POS=$(( DJ_JSON_POS + 1 ))
    DJ_JSON_TOK_TYPE="object"
    DJ_JSON_TOK_VAL=""
    return 0
  fi

  while true; do
    dj_skip_ws
    dj_parse_string || return 1
    key="$DJ_JSON_TOK_VAL"
    dj_skip_ws
    if (( DJ_JSON_POS >= DJ_JSON_LEN )) || [[ "${DJ_JSON_SRC:DJ_JSON_POS:1}" != ":" ]]; then
      return 1
    fi
    DJ_JSON_POS=$(( DJ_JSON_POS + 1 ))
    dj_skip_ws

    child_path=""
    if [[ "$DJ_JSON_MODE" == "migration" && "$path" == '$' ]]; then
      if [[ "$key" == "status" || "$key" == "stateHash" ]]; then
        if [[ "$seen_keys" == *" ${key} "* ]]; then
          DJ_JSON_SCHEMA_INVALID=1
        else
          seen_keys="${seen_keys}${key} "
        fi
      fi
    elif [[ "$DJ_JSON_MODE" == "health" ]]; then
      case "$path" in
        '$')
          if [[ "$key" == "result" ]]; then
            if [[ "$seen_keys" == *" result "* ]]; then
              DJ_JSON_SCHEMA_INVALID=1
            else
              seen_keys="${seen_keys}result "
              child_path='$.result'
            fi
          fi
          ;;
        '$.result')
          if [[ "$key" == "data" ]]; then
            if [[ "$seen_keys" == *" data "* ]]; then
              DJ_JSON_SCHEMA_INVALID=1
            else
              seen_keys="${seen_keys}data "
              child_path='$.result.data'
            fi
          fi
          ;;
        '$.result.data')
          if [[ "$key" == "json" ]]; then
            if [[ "$seen_keys" == *" json "* ]]; then
              DJ_JSON_SCHEMA_INVALID=1
            else
              seen_keys="${seen_keys}json "
              child_path='$.result.data.json'
            fi
          fi
          ;;
        '$.result.data.json')
          if [[ "$key" == "ok" ]]; then
            if [[ "$seen_keys" == *" ok "* ]]; then
              DJ_JSON_SCHEMA_INVALID=1
            else
              seen_keys="${seen_keys}ok "
            fi
          fi
          ;;
      esac
    fi

    dj_parse_value "$child_path" || return 1

    if [[ "$DJ_JSON_MODE" == "migration" && "$path" == '$' ]]; then
      if [[ "$key" == "status" ]]; then
        if [[ "$DJ_JSON_TOK_TYPE" != "string" ]]; then
          DJ_JSON_SCHEMA_INVALID=1
        else
          DJ_MIG_HAS_STATUS=1
          DJ_MIG_STATUS="$DJ_JSON_TOK_VAL"
        fi
      elif [[ "$key" == "stateHash" ]]; then
        if [[ "$DJ_JSON_TOK_TYPE" == "string" ]]; then
          DJ_MIG_HAS_STATE_HASH=1
          DJ_MIG_STATE_HASH="$DJ_JSON_TOK_VAL"
        elif [[ "$DJ_JSON_TOK_TYPE" == "null" ]]; then
          DJ_MIG_HAS_STATE_HASH=1
          DJ_MIG_STATE_HASH=""
        else
          DJ_JSON_SCHEMA_INVALID=1
        fi
      fi
    elif [[ "$DJ_JSON_MODE" == "health" ]]; then
      case "$path" in
        '$')
          if [[ "$key" == "result" && "$DJ_JSON_TOK_TYPE" != "object" ]]; then
            DJ_JSON_SCHEMA_INVALID=1
          fi
          ;;
        '$.result')
          if [[ "$key" == "data" && "$DJ_JSON_TOK_TYPE" != "object" ]]; then
            DJ_JSON_SCHEMA_INVALID=1
          fi
          ;;
        '$.result.data')
          if [[ "$key" == "json" && "$DJ_JSON_TOK_TYPE" != "object" ]]; then
            DJ_JSON_SCHEMA_INVALID=1
          fi
          ;;
        '$.result.data.json')
          if [[ "$key" == "ok" ]]; then
            if [[ "$DJ_JSON_TOK_TYPE" != "boolean" ]]; then
              DJ_JSON_SCHEMA_INVALID=1
            else
              DJ_HEALTH_HAS_OK=1
              DJ_HEALTH_OK="$DJ_JSON_TOK_VAL"
            fi
          fi
          ;;
      esac
    fi

    dj_skip_ws
    if (( DJ_JSON_POS >= DJ_JSON_LEN )); then
      return 1
    fi
    ch="${DJ_JSON_SRC:DJ_JSON_POS:1}"
    if [[ "$ch" == "}" ]]; then
      DJ_JSON_POS=$(( DJ_JSON_POS + 1 ))
      DJ_JSON_TOK_TYPE="object"
      DJ_JSON_TOK_VAL=""
      return 0
    elif [[ "$ch" == "," ]]; then
      DJ_JSON_POS=$(( DJ_JSON_POS + 1 ))
    else
      return 1
    fi
  done
}

dj_parse_value() {
  local path="$1"
  local ch rc=0
  DJ_JSON_DEPTH=$(( DJ_JSON_DEPTH + 1 ))
  if (( DJ_JSON_DEPTH > DJ_JSON_MAX_DEPTH || DJ_JSON_POS >= DJ_JSON_LEN )); then
    DJ_JSON_DEPTH=$(( DJ_JSON_DEPTH - 1 ))
    return 1
  fi
  ch="${DJ_JSON_SRC:DJ_JSON_POS:1}"
  case "$ch" in
    "{") dj_parse_object "$path" || rc=1 ;;
    "[") dj_parse_array || rc=1 ;;
    '"') dj_parse_string || rc=1 ;;
    t|f|n) dj_parse_literal || rc=1 ;;
    -|0|1|2|3|4|5|6|7|8|9) dj_parse_number || rc=1 ;;
    *) rc=1 ;;
  esac
  DJ_JSON_DEPTH=$(( DJ_JSON_DEPTH - 1 ))
  return "$rc"
}

parse_strict_json_object() {
  local LC_ALL=C
  DJ_JSON_MODE="$1"
  DJ_JSON_SRC="$2"
  DJ_JSON_LEN=${#DJ_JSON_SRC}
  DJ_JSON_POS=0
  DJ_JSON_DEPTH=0
  DJ_JSON_TOK_TYPE=""
  DJ_JSON_TOK_VAL=""
  DJ_JSON_SCHEMA_INVALID=0
  DJ_MIG_HAS_STATUS=0
  DJ_MIG_STATUS=""
  DJ_MIG_HAS_STATE_HASH=0
  DJ_MIG_STATE_HASH=""
  DJ_HEALTH_HAS_OK=0
  DJ_HEALTH_OK=""

  if (( DJ_JSON_LEN == 0 || DJ_JSON_LEN > DJ_JSON_MAX_BYTES )); then
    return 1
  fi
  dj_skip_ws
  if (( DJ_JSON_POS >= DJ_JSON_LEN )) || [[ "${DJ_JSON_SRC:DJ_JSON_POS:1}" != "{" ]]; then
    return 1
  fi
  if ! dj_parse_object '$'; then
    return 1
  fi
  dj_skip_ws
  if (( DJ_JSON_POS != DJ_JSON_LEN )) || (( DJ_JSON_SCHEMA_INVALID != 0 )); then
    return 1
  fi
  return 0
}

# Helper: run zero-engine migration state checker (scripts/check-migration-state.mjs)
# inside the candidate image via stdin (no Prisma CLI / jiti / Rust schema-engine startup).
MIGRATION_STATE_STATUS=""
MIGRATION_STATE_HASH=""
MIGRATION_STATE_JSON=""

MIGRATE_DB_ENV_ARGS=()

run_migration_state_check() {
  local checker_file="$PROJECT_DIR/scripts/check-migration-state.mjs"
  local service_for_check="$TARGET_SLOT"
  local -a check_compose=("${COMPOSE_ARGS[@]}")
  if [[ "$TARGET_SLOT" == "app" ]]; then
    check_compose=(-f "$PROJECT_DIR/docker-compose.yml")
  fi
  MIGRATION_STATE_STATUS=""
  MIGRATION_STATE_HASH=""
  MIGRATION_STATE_JSON=""

  if [[ ! -f "$checker_file" ]]; then
    echo "[deploy] Missing required migration state checker at ${checker_file}." >&2
    return 1
  fi

  local out="" rc=0
  out="$(
    docker compose "${check_compose[@]}" run --rm -T --pull never --no-deps --entrypoint node \
      -e SKIP_MIGRATIONS=1 \
      "${MIGRATE_DB_ENV_ARGS[@]+"${MIGRATE_DB_ENV_ARGS[@]}"}" \
      "$service_for_check" --input-type=module - < "$checker_file"
  )" || rc=$?

  MIGRATION_STATE_JSON="$out"
  if ! parse_strict_json_object "migration" "$out" || (( DJ_MIG_HAS_STATUS == 0 )) || [[ -z "$DJ_MIG_STATUS" ]]; then
    echo "[deploy] Migration state checker returned malformed or incomplete JSON (exit ${rc}); aborting fail-closed." >&2
    return 1
  fi

  MIGRATION_STATE_STATUS="$DJ_MIG_STATUS"
  MIGRATION_STATE_HASH="$DJ_MIG_STATE_HASH"

  # Strictly enforce exact (status, exit_code) and 64-hex stateHash contracts.
  case "$MIGRATION_STATE_STATUS" in
    UP_TO_DATE)
      if (( rc != 0 )); then
        echo "[deploy] Migration state checker returned UP_TO_DATE with contradictory exit code ${rc}; aborting fail-closed." >&2
        return 1
      fi
      if [[ ! "$MIGRATION_STATE_HASH" =~ ^[0-9a-f]{64}$ ]]; then
        echo "[deploy] Migration state checker omitted valid 64-hex stateHash for UP_TO_DATE; aborting fail-closed." >&2
        return 1
      fi
      ;;
    PENDING|BOOTSTRAP)
      if (( rc != 10 )); then
        echo "[deploy] Migration state checker returned ${MIGRATION_STATE_STATUS} with contradictory exit code ${rc} (expected 10); aborting fail-closed." >&2
        return 1
      fi
      if [[ ! "$MIGRATION_STATE_HASH" =~ ^[0-9a-f]{64}$ ]]; then
        echo "[deploy] Migration state checker omitted valid 64-hex stateHash for ${MIGRATION_STATE_STATUS}; aborting fail-closed." >&2
        return 1
      fi
      ;;
    SCHEMA_AHEAD)
      if (( rc != 20 )); then
        echo "[deploy] Migration state checker returned SCHEMA_AHEAD with contradictory exit code ${rc} (expected 20); aborting fail-closed." >&2
        return 1
      fi
      if [[ ! "$MIGRATION_STATE_HASH" =~ ^[0-9a-f]{64}$ ]]; then
        echo "[deploy] Migration state checker omitted valid 64-hex stateHash for SCHEMA_AHEAD; aborting fail-closed." >&2
        return 1
      fi
      ;;
    BLOCKED_INVALID_MIGRATION_DIR|BLOCKED_UNTRACKED_SCHEMA|BLOCKED_FAILED|BLOCKED_ANOMALOUS|BLOCKED_CHECKSUM|BLOCKED_DIVERGED|BLOCKED_ERROR)
      if (( rc != 1 )); then
        echo "[deploy] Migration state checker returned ${MIGRATION_STATE_STATUS} with contradictory exit code ${rc} (expected 1); aborting fail-closed." >&2
        return 1
      fi
      ;;
    *)
      echo "[deploy] Migration state checker returned unrecognized status '${MIGRATION_STATE_STATUS}' (exit ${rc}); aborting fail-closed." >&2
      return 1
      ;;
  esac
  return 0
}

collect_sanitized_ddl_diagnostics() {
  echo "[deploy] Collecting sanitized post-failure DB lock & invalid-index diagnostics..." >&2
  docker compose "${COMPOSE_ARGS[@]}" exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -At -F "|" -c "
    SELECT '\''invalid_index'\'', n.nspname, c.relname, i.indisunique
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT i.indisvalid
    ORDER BY 2, 3
    LIMIT 20;
    SELECT '\''lock_wait'\'', a.pid, COALESCE(a.state, '\''unknown'\''), COALESCE(a.wait_event_type, '\''none'\''), COALESCE(a.wait_event, '\''none'\''),
           EXTRACT(EPOCH FROM (now() - COALESCE(a.xact_start, a.query_start, now())))::int,
           array_to_string(pg_blocking_pids(a.pid), '\'','\'')
    FROM pg_stat_activity a
    WHERE a.datname = current_database() AND cardinality(pg_blocking_pids(a.pid)) > 0
    ORDER BY 6 DESC
    LIMIT 10;
  "' >&2 2>/dev/null || true
}

APPLIED_MIGRATIONS_THIS_DEPLOY=0
DEPLOY_BACKUP_HOLD_PATH=""

# 5a. Ensure existing running `db` and `caddy` containers are attached to Compose's
# segmented `backend` and `edge` networks before running `--no-deps` migrations or
# starting the new slot (preserves legacy `default` attachment for zero-downtime upgrade).
LEGACY_NETWORK_BRIDGED=0

validate_compose_network() {
  local expected_net="$1"
  local project="$2"
  local net_key="$3"
  local is_internal="$4"

  local net_meta=""
  if ! net_meta="$(docker network inspect --format '{{.Internal}}|{{index .Labels "com.docker.compose.project"}}|{{index .Labels "com.docker.compose.network"}}' "$expected_net" 2>/dev/null)"; then
    return 1
  fi
  net_meta="${net_meta%$'\r'}"

  local actual_internal="${net_meta%%|*}"
  local rest="${net_meta#*|}"
  local actual_project="${rest%%|*}"
  local actual_net_key="${rest#*|}"
  if [[ "$actual_project" == "<no value>" ]]; then actual_project=""; fi
  if [[ "$actual_net_key" == "<no value>" ]]; then actual_net_key=""; fi

  if [[ "$is_internal" == "1" && "$actual_internal" != "true" ]]; then
    echo "[deploy] Compose network '${expected_net}' is not marked internal (Internal=${actual_internal:-<empty>}); refusing to use it for '${net_key}'." >&2
    return 2
  fi
  if [[ -n "$project" && "$actual_project" != "$project" ]]; then
    echo "[deploy] Compose network '${expected_net}' label com.docker.compose.project='${actual_project:-<missing>}' does not match expected project '${project}'." >&2
    return 2
  fi
  if [[ -n "$project" && "$actual_net_key" != "$net_key" ]]; then
    echo "[deploy] Compose network '${expected_net}' label com.docker.compose.network='${actual_net_key:-<missing>}' does not match expected network '${net_key}'." >&2
    return 2
  fi
  return 0
}

ensure_service_on_compose_network() {
  local service="$1"
  local net_key="$2"
  local is_internal="$3"

  local cid_raw="" cid=""
  cid_raw="$(docker compose "${COMPOSE_ARGS[@]}" ps --status running -q "$service" 2>/dev/null || true)"
  IFS= read -r cid <<< "$cid_raw" || true
  cid="${cid%$'\r'}"
  if [[ -z "$cid" ]]; then
    echo "[deploy] Running '${service}' container not found; ensure the stack is up (e.g. 'docker compose up -d ${service}') before deploying." >&2
    return 1
  fi

  local net_info=""
  if ! net_info="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}|{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$cid" 2>/dev/null)"; then
    echo "[deploy] Failed to inspect networks on running '${service}' container (${cid})." >&2
    return 1
  fi
  net_info="${net_info%$'\r'}"

  local project="${net_info%%|*}"
  if [[ "$project" == "<no value>" ]]; then
    project=""
  fi
  if [[ -z "$project" ]]; then
    echo "[deploy] Running '${service}' container (${cid}) is missing label com.docker.compose.project; refusing to reconcile ambiguous bare '${net_key}' network." >&2
    return 1
  fi
  local attached=" ${net_info#*|} "
  local expected_net="${project}_${net_key}"

  local validate_rc=0
  validate_compose_network "$expected_net" "$project" "$net_key" "$is_internal" || validate_rc=$?
  if (( validate_rc == 2 )); then
    return 1
  fi

  if [[ "$attached" == *" ${expected_net} "* ]]; then
    if (( validate_rc != 0 )); then
      echo "[deploy] Failed to inspect existing Compose network '${expected_net}' for '${service}' (${cid})." >&2
      return 1
    fi
    return 0
  fi

  echo "[deploy] Bridging legacy container networking: attaching '${service}' (${cid}) to Compose network '${expected_net}'..."
  if (( validate_rc != 0 )); then
    local -a create_args=(network create)
    if [[ "$is_internal" == "1" ]]; then
      create_args+=(--internal)
    fi
    create_args+=(--label "com.docker.compose.project=${project}" --label "com.docker.compose.network=${net_key}")
    create_args+=("$expected_net")
    if ! docker "${create_args[@]}" >/dev/null; then
      echo "[deploy] Failed to create Compose network '${expected_net}'. Reconcile stack networks with 'docker compose up -d db' before deploying." >&2
      return 1
    fi
  fi

  if ! docker network connect --alias "$service" "$expected_net" "$cid"; then
    echo "[deploy] Failed to attach '${service}' (${cid}) to '${expected_net}'. Reconcile stack networks with 'docker compose up -d db' before deploying." >&2
    return 1
  fi
  LEGACY_NETWORK_BRIDGED=1
  return 0
}

reconcile_compose_networks() {
  ensure_service_on_compose_network db backend 1 || return 1
  ensure_service_on_compose_network caddy edge 0 || return 1
}

reconcile_compose_networks

# 5b. Reconcile opt-in least-privilege non-superuser PostgreSQL runtime role (POSTGRES_APP_USER).
# Migrations continue using POSTGRES_USER while the app container connects as POSTGRES_APP_USER.
reconcile_app_role() {
  if [[ -n "${POSTGRES_APP_USER:-}" && -z "${POSTGRES_APP_PASSWORD:-}" ]]; then
    echo "[deploy] Incomplete least-privilege DB role config: POSTGRES_APP_USER is set without POSTGRES_APP_PASSWORD." >&2
    return 1
  fi
  if [[ -z "${POSTGRES_APP_USER:-}" && -n "${POSTGRES_APP_PASSWORD:-}" ]]; then
    echo "[deploy] Incomplete least-privilege DB role config: POSTGRES_APP_PASSWORD is set without POSTGRES_APP_USER." >&2
    return 1
  fi
  if [[ -z "${POSTGRES_APP_USER:-}" || "${POSTGRES_APP_USER}" == "${POSTGRES_USER:-}" ]]; then
    return 0
  fi
  if [[ -z "${POSTGRES_USER:-}" || -z "${POSTGRES_DB:-}" ]]; then
    echo "[deploy] POSTGRES_APP_USER requires POSTGRES_USER and POSTGRES_DB in .env." >&2
    return 1
  fi
  if [[ ! "$POSTGRES_APP_USER" =~ ^[a-z_][a-z0-9_]{0,62}$ ]]; then
    echo "[deploy] POSTGRES_APP_USER must be a valid lowercase PostgreSQL identifier." >&2
    return 1
  fi
  if [[ "$POSTGRES_DB" == *\"* || "$POSTGRES_DB" =~ [[:cntrl:]] ]]; then
    echo "[deploy] POSTGRES_DB contains invalid identifier characters." >&2
    return 1
  fi
  if [[ "$POSTGRES_APP_PASSWORD" =~ [[:cntrl:]] || "$POSTGRES_APP_PASSWORD" == *'$role_reconcile$'* ]]; then
    echo "[deploy] POSTGRES_APP_PASSWORD contains disallowed characters." >&2
    return 1
  fi
  local escaped_pw="${POSTGRES_APP_PASSWORD//\'/\'\'}"
  echo "[deploy] Reconciling least-privilege PostgreSQL runtime role '${POSTGRES_APP_USER}'..."
  # Pipe SQL over stdin so POSTGRES_APP_PASSWORD never appears on host docker/psql argv.
  docker compose "${COMPOSE_ARGS[@]}" exec -T db \
    psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null <<EOF
DO \$role_reconcile\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${POSTGRES_APP_USER}') THEN
    EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD %L', '${POSTGRES_APP_USER}', '${escaped_pw}');
  ELSE
    EXECUTE format('ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD %L', '${POSTGRES_APP_USER}', '${escaped_pw}');
  END IF;
END
\$role_reconcile\$;
GRANT CONNECT ON DATABASE "${POSTGRES_DB}" TO "${POSTGRES_APP_USER}";
GRANT USAGE ON SCHEMA public TO "${POSTGRES_APP_USER}";
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${POSTGRES_APP_USER}";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${POSTGRES_APP_USER}";
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "${POSTGRES_APP_USER}";
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO "${POSTGRES_APP_USER}";
DO \$audit_grants\$
BEGIN
  IF to_regclass('public."AuditLog"') IS NOT NULL THEN
    REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public."AuditLog" FROM "${POSTGRES_APP_USER}";
    GRANT SELECT, INSERT ON TABLE public."AuditLog" TO "${POSTGRES_APP_USER}";
    GRANT UPDATE (undone, "undoneAt") ON TABLE public."AuditLog" TO "${POSTGRES_APP_USER}";
  END IF;
  IF to_regclass('public."_prisma_migrations"') IS NOT NULL THEN
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public."_prisma_migrations" FROM "${POSTGRES_APP_USER}";
    GRANT SELECT ON TABLE public."_prisma_migrations" TO "${POSTGRES_APP_USER}";
  END IF;
  IF to_regprocedure('public.lock_audit_log_for_account_deletion()') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.lock_audit_log_for_account_deletion() TO "${POSTGRES_APP_USER}";
  END IF;
END
\$audit_grants\$;
EOF
}

reconcile_app_role

MIGRATE_DB_ENV_ARGS=()
if [[ -n "${POSTGRES_APP_USER:-}" && "${POSTGRES_APP_USER}" != "${POSTGRES_USER:-}" && -n "${POSTGRES_USER:-}" && -n "${POSTGRES_PASSWORD:-}" && -n "${POSTGRES_DB:-}" ]]; then
  export DATABASE_URL="postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@db:5432/${POSTGRES_DB}"
  MIGRATE_DB_ENV_ARGS=(-e DATABASE_URL)
fi

# 6. Pre-cutover migration check, pre-deploy backup + .hold, and bounded-lock migrate deploy.
write_deploy_lock_owner "migration-check"
if ! check_host_memory_headroom "migration check"; then
  exit 1
fi

echo "[deploy] Checking database migration state against ${RESOLVED_IMAGE_REF}..."
if ! run_migration_state_check; then
  exit 1
fi

case "$MIGRATION_STATE_STATUS" in
  UP_TO_DATE)
    echo "[deploy] Database schema is up to date; no pending migrations."
    ;;
  SCHEMA_AHEAD)
    if (( ROLLBACK_MODE == 1 && FORCE_ACROSS_MIGRATIONS == 1 )) || (( ROLLBACK_MODE == 0 && ALLOW_SCHEMA_AHEAD == 1 )); then
      echo "[deploy] Database schema is ahead of ${RESOLVED_IMAGE_REF}; continuing per explicit override (skipping DDL)."
    else
      echo "[deploy] Database schema is ahead of ${RESOLVED_IMAGE_REF} (SCHEMA_AHEAD); refusing deploy without --allow-schema-ahead (or --force-across-migrations for --rollback)." >&2
      printf '%s\n' "$MIGRATION_STATE_JSON" >&2
      exit 1
    fi
    ;;
  PENDING|BOOTSTRAP)
    if (( ROLLBACK_MODE == 1 )); then
      echo "[deploy] Refusing --rollback: candidate image has unapplied migrations (${MIGRATION_STATE_STATUS}); rollbacks never run DDL." >&2
      exit 1
    fi
    echo "[deploy] Pending Prisma migrations detected (${MIGRATION_STATE_STATUS})."
    PRE_BACKUP_STATE_HASH="$MIGRATION_STATE_HASH"

    if [[ -e "$LOCK_DIR" || -L "$LOCK_DIR" ]]; then
      echo "[deploy] Backup lock appeared at ${LOCK_DIR} before pre-deploy migration; aborting." >&2
      exit 1
    fi

    PUBLISHED_ARCHIVE=""
    PUBLISHED_SHA256=""
    if (( SKIP_BACKUP == 0 )); then
      write_deploy_lock_owner "backup"
      echo "[deploy] Taking pre-deploy backup before applying migrations..."
      BACKUP_OUT="$(bash "$PROJECT_DIR/scripts/backup.sh")"
      printf '%s\n' "$BACKUP_OUT"

      while IFS= read -r line; do
        line="${line%$'\r'}"
        if [[ "$line" == "[backup] Published validated local backup: "* ]]; then
          candidate_archive="${line#"[backup] Published validated local backup: "}"
          if [[ "$candidate_archive" =~ ^(.+)[[:space:]]\(sha256:([0-9a-f]{64})\)$ ]]; then
            PUBLISHED_ARCHIVE="${BASH_REMATCH[1]}"
            PUBLISHED_SHA256="${BASH_REMATCH[2]}"
          else
            PUBLISHED_ARCHIVE=""
            PUBLISHED_SHA256=""
          fi
        fi
      done <<< "$BACKUP_OUT"

      # Fail closed: require exact published archive path and 64-hex SHA-256 digest.
      if [[ -n "$PUBLISHED_ARCHIVE" && -n "$PUBLISHED_SHA256" && -f "$PUBLISHED_ARCHIVE" && ! -L "$PUBLISHED_ARCHIVE" ]]; then
        if ! printf 'Pre-deploy migration hold for %s\n' "$RESOLVED_IMAGE_REF" > "${PUBLISHED_ARCHIVE}.hold"; then
          echo "[deploy] Failed to write recovery hold marker ${PUBLISHED_ARCHIVE}.hold; aborting before DDL." >&2
          exit 1
        fi
        if ! fsync_paths "${PUBLISHED_ARCHIVE}.hold" "$(dirname -- "$PUBLISHED_ARCHIVE")"; then
          echo "[deploy] Failed to fsync recovery hold marker ${PUBLISHED_ARCHIVE}.hold; aborting before DDL." >&2
          exit 1
        fi
        DEPLOY_BACKUP_HOLD_PATH="${PUBLISHED_ARCHIVE}.hold"
        echo "[deploy] Placed recovery hold marker: ${DEPLOY_BACKUP_HOLD_PATH}"
      else
        echo "[deploy] Pre-deploy backup did not emit a verifiable published archive path and sha256 digest; aborting before DDL." >&2
        exit 1
      fi
    else
      echo "[deploy] Skipping pre-deploy backup (--skip-backup)."
    fi

    # Interlock with scripts/backup.sh so cron pg_dump cannot start during DDL migration.
    (umask 077 && mkdir -p -m 700 -- "$BACKUP_DIR")
    if ! (umask 077 && mkdir -m 700 -- "$LOCK_DIR") 2>/dev/null; then
      echo "[deploy] Backup lock appeared at ${LOCK_DIR} before pre-deploy migration; aborting." >&2
      exit 1
    fi
    BACKUP_LOCK_HELD=1
    printf 'owner=deploy pid=%s boot_id=%s started_epoch=%s image=%s\n' "$$" "$BOOT_ID" "$START_EPOCH" "$RESOLVED_IMAGE_REF" > "$LOCK_DIR/owner"

    # Re-verify published backup archive, hold marker, and SHA-256 digest under .backup.lock before DDL.
    if (( SKIP_BACKUP == 0 )); then
      if [[ ! -f "$PUBLISHED_ARCHIVE" || -L "$PUBLISHED_ARCHIVE" || ! -f "$DEPLOY_BACKUP_HOLD_PATH" || -L "$DEPLOY_BACKUP_HOLD_PATH" ]]; then
        echo "[deploy] Pre-deploy backup archive or hold marker disappeared before DDL; aborting." >&2
        exit 1
      fi
      actual_backup_sha="$(compute_file_sha256 "$PUBLISHED_ARCHIVE" || true)"
      if [[ -z "$actual_backup_sha" || "$actual_backup_sha" != "$PUBLISHED_SHA256" ]]; then
        echo "[deploy] Pre-deploy backup archive SHA-256 mismatch under .backup.lock (expected=${PUBLISHED_SHA256}, actual=${actual_backup_sha:-<unavailable>}); aborting before DDL." >&2
        exit 1
      fi
    fi

    # Re-verify migration state under .backup.lock to catch out-of-band migrations during backup.
    if ! run_migration_state_check; then
      exit 1
    fi
    if [[ "$MIGRATION_STATE_STATUS" != "PENDING" && "$MIGRATION_STATE_STATUS" != "BOOTSTRAP" ]]; then
      echo "[deploy] Migration state changed unexpectedly during backup (${MIGRATION_STATE_STATUS}); aborting before DDL." >&2
      exit 1
    fi
    if [[ "$MIGRATION_STATE_HASH" != "$PRE_BACKUP_STATE_HASH" ]]; then
      echo "[deploy] _prisma_migrations changed during pre-deploy backup; aborting before DDL." >&2
      exit 1
    fi

    if ! check_host_memory_headroom "prisma migrate deploy"; then
      exit 1
    fi

    write_deploy_lock_owner "migrate-deploy"
    MIGRATE_PGOPTIONS="-c lock_timeout=${DEPLOY_MIGRATE_LOCK_TIMEOUT_MS} -c statement_timeout=${DEPLOY_MIGRATE_STATEMENT_TIMEOUT_MS} -c idle_in_transaction_session_timeout=${DEPLOY_MIGRATE_IDLE_TX_TIMEOUT_MS}"
    echo "[deploy] Applying Prisma migrations in one-shot container (${MIGRATE_PGOPTIONS})..."

    MIGRATE_OK=0
    PRE_DDL_HASH="$MIGRATION_STATE_HASH"
    for (( attempt = 1; attempt <= DEPLOY_MIGRATE_ADVISORY_RETRIES; attempt++ )); do
      MIGRATE_OUT=""
      MIGRATE_RC=0
      MIGRATE_OUT="$(
        docker compose "${COMPOSE_ARGS[@]}" run --rm --pull never --no-deps --entrypoint "" \
          -e SKIP_MIGRATIONS=1 \
          "${MIGRATE_DB_ENV_ARGS[@]+"${MIGRATE_DB_ENV_ARGS[@]}"}" \
          -e "PRISMA_MIGRATE_PGOPTIONS=${MIGRATE_PGOPTIONS}" \
          -e "PRISMA_MIGRATE_APPLICATION_NAME=shbs-deploy-migrate" \
          "$TARGET_SLOT" node node_modules/prisma/build/index.js migrate deploy 2>&1
      )" || MIGRATE_RC=$?
      printf '%s\n' "$MIGRATE_OUT"

      if (( MIGRATE_RC == 0 )); then
        MIGRATE_OK=1
        break
      fi

      # Retry strictly on explicit Prisma pre-migration advisory lock contention (never bare P1002).
      is_advisory_lock_err=0
      if [[ "$MIGRATE_OUT" == *"pg_advisory_lock"* || "$MIGRATE_OUT" == *"advisory lock"* ]]; then
        is_advisory_lock_err=1
      fi

      if (( is_advisory_lock_err == 1 && attempt < DEPLOY_MIGRATE_ADVISORY_RETRIES )); then
        retry_wait=$(( DEPLOY_MIGRATE_RETRY_DELAY * attempt ))
        echo "[deploy] Advisory lock contention on attempt ${attempt}/${DEPLOY_MIGRATE_ADVISORY_RETRIES}; waiting ${retry_wait}s before verifying _prisma_migrations and retrying..." >&2
        if (( retry_wait > 0 )); then
          sleep "$retry_wait"
        fi
        # Verify _prisma_migrations immediately BEFORE the next retry attempt (post-backoff).
        if run_migration_state_check && \
           [[ "$MIGRATION_STATE_STATUS" == "PENDING" || "$MIGRATION_STATE_STATUS" == "BOOTSTRAP" ]] && \
           [[ "$MIGRATION_STATE_HASH" =~ ^[0-9a-f]{64}$ && "$MIGRATION_STATE_HASH" == "$PRE_DDL_HASH" ]]; then
          continue
        fi
        echo "[deploy] _prisma_migrations changed or became non-retryable during advisory-lock backoff (status=${MIGRATION_STATE_STATUS:-<empty>}); aborting retry fail-closed." >&2
      fi
      break
    done

    if (( MIGRATE_OK == 0 )); then
      echo "[deploy] Migration failed before cutover; active slot (${PREVIOUS_SLOT:-none}) was not switched." >&2
      if [[ -n "$DEPLOY_BACKUP_HOLD_PATH" ]]; then
        echo "[deploy] Pre-deploy backup hold preserved at: ${DEPLOY_BACKUP_HOLD_PATH}" >&2
      fi
      collect_sanitized_ddl_diagnostics
      echo "[deploy] Inspect _prisma_migrations and catalog state before running prisma migrate resolve (--rolled-back or --applied)." >&2
      exit 1
    fi

    # Verify post-DDL convergence before releasing backup lock or starting new slot.
    if ! run_migration_state_check || [[ "$MIGRATION_STATE_STATUS" != "UP_TO_DATE" ]]; then
      echo "[deploy] Post-DDL migration verification did not confirm UP_TO_DATE (got ${MIGRATION_STATE_STATUS:-<empty>}); aborting before cutover." >&2
      exit 1
    fi
    reconcile_app_role
    APPLIED_MIGRATIONS_THIS_DEPLOY=1
    release_backup_lock
    ;;
  BLOCKED_FAILED|BLOCKED_DIVERGED|BLOCKED_CHECKSUM|BLOCKED_ANOMALOUS|BLOCKED_UNTRACKED_SCHEMA|BLOCKED_INVALID_MIGRATION_DIR|BLOCKED_ERROR|*)
    printf '%s\n' "$MIGRATION_STATE_JSON" >&2
    echo "[deploy] Failed, checksum-mismatched, or diverged Prisma migration history detected (${MIGRATION_STATE_STATUS}); resolve manually before deploying." >&2
    exit 1
    ;;
esac

# 7. Start inactive target slot (SKIP_MIGRATIONS=1, --pull never) and poll readiness.
if [[ -n "$PREVIOUS_SLOT" && "$TARGET_SLOT" == "$PREVIOUS_SLOT" ]]; then
  echo "[deploy] Refusing to start target slot ${TARGET_SLOT}: matches active previous slot ${PREVIOUS_SLOT}." >&2
  exit 1
fi

if ! check_host_memory_headroom "starting ${TARGET_SLOT}"; then
  exit 1
fi

write_deploy_lock_owner "start-slot"
if (( HAS_OPS_METRICS_TOKEN == 0 )); then
  echo "[deploy] Warning: OPS_METRICS_TOKEN is unset in .env; Next.js 16 production populates x-forwarded-for on loopback requests and fails closed (404) on unauthenticated /api/internal/status probes. Configure a 32+ char OPS_METRICS_TOKEN in .env." >&2
fi
echo "[deploy] Starting target slot ${TARGET_SLOT} (SKIP_MIGRATIONS=1)..."
if [[ "$TARGET_SLOT" == "app" ]]; then
  SKIP_MIGRATIONS=1 docker compose -f "$PROJECT_DIR/docker-compose.yml" up -d --pull never --no-deps --no-build --force-recreate app
else
  SKIP_MIGRATIONS=1 docker compose "${COMPOSE_ARGS[@]}" up -d --pull never --no-deps --no-build --force-recreate "$TARGET_SLOT"
fi

stop_slot() {
  local slot="$1"
  if [[ "$slot" == "app" ]]; then
    docker compose -f "$PROJECT_DIR/docker-compose.yml" stop --timeout 20 app
  else
    docker compose "${COMPOSE_ARGS[@]}" stop --timeout 20 "$slot"
  fi
}

check_slot_container_alive() {
  local slot="$1" cid_raw="" cid="" extra_cid="" state_line=""
  local -a c_args=("${COMPOSE_ARGS[@]}")
  if [[ "$slot" == "app" ]]; then
    c_args=(-f "$PROJECT_DIR/docker-compose.yml")
  fi
  cid_raw="$(docker compose "${c_args[@]}" ps --all -q "$slot" 2>/dev/null || true)"
  cid_raw="${cid_raw//$'\r'/}"
  {
    IFS= read -r cid || true
    IFS= read -r extra_cid || true
  } <<< "$cid_raw"
  if [[ -z "$cid" ]]; then
    echo "[deploy] Target slot ${slot} container is missing (docker compose ps --all -q returned empty); aborting immediately." >&2
    return 1
  fi
  if [[ -n "$extra_cid" ]]; then
    echo "[deploy] Target slot ${slot} matched multiple containers; aborting immediately." >&2
    return 1
  fi
  if ! state_line="$(docker inspect --format '{{.State.Running}} {{.State.Restarting}} {{.State.OOMKilled}} {{.State.ExitCode}} {{.RestartCount}}' "$cid" 2>/dev/null)"; then
    echo "[deploy] Failed to inspect target slot ${slot} container (${cid}); aborting immediately." >&2
    return 1
  fi
  state_line="${state_line%$'\r'}"
  if [[ -z "$state_line" ]]; then
    echo "[deploy] Empty container state returned for target slot ${slot} (${cid}); aborting immediately." >&2
    return 1
  fi
  local is_running is_restarting is_oom exit_code restart_count
  read -r is_running is_restarting is_oom exit_code restart_count <<< "$state_line"
  if [[ "$is_oom" == "true" ]]; then
    echo "[deploy] Target slot ${slot} was OOM-killed (exit=${exit_code}, restarts=${restart_count}); aborting immediately." >&2
    return 1
  fi
  if [[ "$is_restarting" == "true" ]] || [[ "$is_running" == "false" ]] || [[ "$restart_count" =~ ^[1-9][0-9]*$ ]]; then
    echo "[deploy] Target slot ${slot} exited or is crash-looping (running=${is_running}, restarting=${is_restarting}, exit=${exit_code}, restarts=${restart_count}); aborting immediately." >&2
    return 1
  fi
  return 0
}

check_slot_health() {
  local slot="$1"
  local -a c_args=("${COMPOSE_ARGS[@]}")
  if [[ "$slot" == "app" ]]; then
    c_args=(-f "$PROJECT_DIR/docker-compose.yml")
  fi
  # Phase A: lightweight proxy-safe BusyBox wget liveness check (0 V8 spawns during cold boot).
  if ! docker compose "${c_args[@]}" exec -T "$slot" \
    env -u http_proxy -u HTTP_PROXY -u all_proxy -u ALL_PROXY \
    wget -q -T 4 -O /dev/null http://127.0.0.1:3000/api/trpc/health >/dev/null 2>&1
  then
    return 1
  fi
  # Phase B: single capped Node process validates /api/internal/status readiness (reading
  # OPS_METRICS_TOKEN strictly inside container env — never on host argv) and warms /signin SSR
  # by consuming its full response body.
  docker compose "${c_args[@]}" exec -T "$slot" \
    env NODE_OPTIONS=--max-old-space-size=64 \
    node -e "const t = (process.env.OPS_METRICS_TOKEN || '').trim(); const h = t ? { Authorization: 'Bearer ' + t } : {}; (async () => { const r = await fetch('http://127.0.0.1:3000/api/internal/status', { headers: h, signal: AbortSignal.timeout(10000) }); if (r.status !== 200) process.exit(1); const d = await r.json(); const ready = d && (typeof d.ready === 'boolean' ? d.ready === true : (d.ok === true && d.degraded !== true)); if (!(ready && d.shuttingDown !== true)) process.exit(1); const w = await fetch('http://127.0.0.1:3000/signin', { redirect: 'manual', signal: AbortSignal.timeout(10000) }); await w.text(); if (w.status >= 500) process.exit(1); process.exit(0); })().catch(() => process.exit(1))" >/dev/null 2>&1
}

echo "[deploy] Polling ${TARGET_SLOT} health (timeout: ${DEPLOY_HEALTH_TIMEOUT}s)..."
DEADLINE=$(( $(date +%s) + DEPLOY_HEALTH_TIMEOUT ))
SLOT_READY=0
while true; do
  if ! check_slot_container_alive "$TARGET_SLOT"; then
    break
  fi
  if check_slot_health "$TARGET_SLOT"; then
    SLOT_READY=1
    break
  fi
  if (( $(date +%s) >= DEADLINE )); then
    break
  fi
  if [[ "$DEPLOY_HEALTH_INTERVAL" != "0" ]]; then
    sleep "$DEPLOY_HEALTH_INTERVAL"
  fi
done

if (( SLOT_READY == 0 )); then
  echo "[deploy] Target slot ${TARGET_SLOT} did not become healthy within ${DEPLOY_HEALTH_TIMEOUT}s; stopping ${TARGET_SLOT} (active slot ${PREVIOUS_SLOT:-none} untouched)." >&2
  stop_slot "$TARGET_SLOT" >/dev/null 2>&1 || true
  exit 1
fi

# 8. Atomically persist ./.caddy-state/upstream.caddy (with fsync), reload Caddy, verify
# Caddy's live upstream and strict public health envelope, and roll back safely on error.
write_upstream_caddy() {
  local slot="$1"
  if ! validate_state_file_path "$UPSTREAM_CADDY"; then
    return 1
  fi
  (umask 022 && mkdir -p -m 755 -- "$CADDY_STATE_DIR") || return 1
  chmod 755 -- "$CADDY_STATE_DIR" 2>/dev/null || true
  local tmp="${UPSTREAM_CADDY}.tmp.$$"
  if ! printf 'reverse_proxy %s:3000 {\n\timport proxy_common\n}\n' "$slot" > "$tmp"; then
    rm -f -- "$tmp" 2>/dev/null || true
    return 1
  fi
  if ! chmod 644 -- "$tmp"; then
    rm -f -- "$tmp" 2>/dev/null || true
    return 1
  fi
  if ! fsync_paths "$tmp"; then
    rm -f -- "$tmp" 2>/dev/null || true
    return 1
  fi
  if ! mv -fT -- "$tmp" "$UPSTREAM_CADDY"; then
    rm -f -- "$tmp" 2>/dev/null || true
    return 1
  fi
  if ! fsync_paths "$CADDY_STATE_DIR"; then
    return 1
  fi
  return 0
}

reload_caddy() {
  docker compose "${COMPOSE_ARGS[@]}" exec -T caddy \
    caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
}

verify_caddy_upstream() {
  local expected_slot="$1"
  local live_slots=""
  if ! live_slots="$(query_caddy_live_upstreams)"; then
    echo "[deploy] Unable to query Caddy live HTTP config from admin API (http://127.0.0.1:2019/config/apps/http)." >&2
    return 1
  fi

  if [[ "$live_slots" != "$expected_slot" ]]; then
    if [[ "$live_slots" == *,* ]]; then
      echo "[deploy] Caddy live config references competing upstreams (${live_slots}) instead of only ${expected_slot}:3000." >&2
    else
      echo "[deploy] Caddy live config does not route to expected upstream ${expected_slot}:3000 (active: ${live_slots:-none})." >&2
    fi
    return 1
  fi
  return 0
}

verify_live_health() {
  local attempt raw http_code body
  for (( attempt = 1; attempt <= DEPLOY_VERIFY_RETRIES; attempt++ )); do
    raw=""
    if raw="$(curl -sS --max-time 10 -w '\n%{http_code}' -- "$VERIFY_URL" 2>/dev/null)"; then
      http_code="${raw##*$'\n'}"
      http_code="${http_code%$'\r'}"
      if [[ "$raw" == *$'\n'* ]]; then
        body="${raw%$'\n'*}"
      else
        body=""
      fi
      # Require exact HTTP 200 (rejecting 3xx redirects) and strict RFC 8259 JSON
      # validation matching result.data.json.ok === true (no truncated or nested false positives).
      if [[ "$http_code" == "200" ]] && parse_strict_json_object "health" "$body" && \
         (( DJ_HEALTH_HAS_OK == 1 )) && [[ "$DJ_HEALTH_OK" == "true" ]]; then
        return 0
      fi
    fi
    if (( attempt < DEPLOY_VERIFY_RETRIES )) && [[ "$DEPLOY_VERIFY_INTERVAL" != "0" ]]; then
      sleep "$DEPLOY_VERIFY_INTERVAL"
    fi
  done
  return 1
}

wait_drain_settle() {
  local label="$1"
  if (( 10#$DEPLOY_DRAIN_DELAY > 0 )); then
    echo "[deploy] Waiting ${DEPLOY_DRAIN_DELAY}s drain settle before stopping ${label}..."
    sleep "$DEPLOY_DRAIN_DELAY"
  fi
}

report_uncertain_routing_state() {
  local reason="$1"
  printf '%s\n' >&2 \
    "[deploy] UNCERTAIN ROUTING STATE: ${reason}." \
    "[deploy] Keeping both ${PREVIOUS_SLOT} and ${TARGET_SLOT} running so live traffic is not dropped." \
    "[deploy] Recovery steps:" \
    "[deploy]   1. Inspect on-disk upstream state:" \
    "[deploy]        cat \"${UPSTREAM_CADDY}\"" \
    "[deploy]   2. Inspect Caddy's live in-memory HTTP config:" \
    "[deploy]        docker compose -f docker-compose.yml -f docker-compose.bluegreen.yml exec -T caddy wget -qO- http://127.0.0.1:2019/config/apps/http" \
    "[deploy]   3. Restore \"${UPSTREAM_CADDY}\" to ${PREVIOUS_SLOT}:3000 and reload Caddy:" \
    "[deploy]        printf 'reverse_proxy ${PREVIOUS_SLOT}:3000 {\n\timport proxy_common\n}\n' > \"${UPSTREAM_CADDY}\"" \
    "[deploy]        docker compose -f docker-compose.yml -f docker-compose.bluegreen.yml exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile" \
    "[deploy]   4. Confirm ${VERIFY_URL} succeeds and Caddy dials ${PREVIOUS_SLOT}:3000 before stopping ${TARGET_SLOT}."
}

rollback_cutover() {
  local failure_context="$1"
  write_deploy_lock_owner "rollback"
  echo "[deploy] ${failure_context} Rolling back Caddy to ${PREVIOUS_SLOT:-none}." >&2
  if [[ -z "$PREVIOUS_SLOT" ]]; then
    stop_slot "$TARGET_SLOT" >/dev/null 2>&1 || true
    exit 1
  fi

  if ! write_upstream_caddy "$PREVIOUS_SLOT"; then
    report_uncertain_routing_state "failed to write ${UPSTREAM_CADDY} for rollback to ${PREVIOUS_SLOT}:3000"
    exit 1
  fi

  if ! reload_caddy; then
    report_uncertain_routing_state "rollback Caddy reload to ${PREVIOUS_SLOT}:3000 failed"
    exit 1
  fi

  if ! verify_caddy_upstream "$PREVIOUS_SLOT"; then
    report_uncertain_routing_state "Caddy live config did not confirm ${PREVIOUS_SLOT}:3000 after rollback reload"
    exit 1
  fi

  if ! verify_live_health; then
    report_uncertain_routing_state "live health verification at ${VERIFY_URL} failed after rollback to ${PREVIOUS_SLOT}:3000"
    exit 1
  fi

  echo "[deploy] Rollback to ${PREVIOUS_SLOT}:3000 confirmed; settling before stopping ${TARGET_SLOT} (--timeout 20)." >&2
  wait_drain_settle "$TARGET_SLOT" >&2
  stop_slot "$TARGET_SLOT" >/dev/null 2>&1 || true
  exit 1
}

write_deploy_lock_owner "cutover"
echo "[deploy] Cutting Caddy upstream over to ${TARGET_SLOT}:3000..."
if ! write_upstream_caddy "$TARGET_SLOT"; then
  echo "[deploy] Failed to durably write ${UPSTREAM_CADDY} for ${TARGET_SLOT}:3000!" >&2
  if [[ -n "$PREVIOUS_SLOT" ]]; then
    file_after_write_fail="$(read_upstream_caddy_slot)"
    if [[ "$file_after_write_fail" == "$PREVIOUS_SLOT" ]] && verify_caddy_upstream "$PREVIOUS_SLOT"; then
      stop_slot "$TARGET_SLOT" >/dev/null 2>&1 || true
    else
      report_uncertain_routing_state "failed to durably persist ${UPSTREAM_CADDY} (on-disk slot=${file_after_write_fail:-<empty>})"
    fi
  else
    stop_slot "$TARGET_SLOT" >/dev/null 2>&1 || true
  fi
  exit 1
fi

if ! reload_caddy; then
  rollback_cutover "Caddy reload failed for ${TARGET_SLOT}:3000!"
fi

echo "[deploy] Verifying Caddy live upstream routes to ${TARGET_SLOT}:3000..."
if ! verify_caddy_upstream "$TARGET_SLOT"; then
  rollback_cutover "Caddy live upstream did not switch to ${TARGET_SLOT}:3000!"
fi

echo "[deploy] Verifying live health post-cutover at ${VERIFY_URL}..."
if ! verify_live_health; then
  rollback_cutover "Post-cutover health verification failed!"
fi

# Persist release ledger for future --rollback before stopping previous slot.
if ! write_release_ledger \
  "$TARGET_SLOT" \
  "$RESOLVED_IMAGE_REF" \
  "$TARGET_IMAGE_PIN" \
  "$PREVIOUS_SLOT" \
  "$PREVIOUS_IMAGE_REF" \
  "$PREVIOUS_IMAGE_ID" \
  "$APPLIED_MIGRATIONS_THIS_DEPLOY" \
  "$DEPLOY_BACKUP_HOLD_PATH"
then
  printf '%s\n' >&2 \
    "[deploy] ERROR: Cutover to ${TARGET_SLOT} succeeded and passed live health verification, but persisting release ledger ${RELEASE_STATE_FILE} failed." \
    "[deploy] Keeping both ${PREVIOUS_SLOT:-none} and ${TARGET_SLOT} running so live traffic and manual rollback state remain safe." \
    "[deploy] Reconciliation steps:" \
    "[deploy]   1. Check filesystem health and free space for ${CADDY_STATE_DIR}." \
    "[deploy]   2. Confirm Caddy is serving ${TARGET_SLOT}:3000 (cat \"${UPSTREAM_CADDY}\")." \
    "[deploy]   3. Re-create ${RELEASE_STATE_FILE} with CURRENT_SLOT=${TARGET_SLOT}, CURRENT_IMAGE=${RESOLVED_IMAGE_REF}, CURRENT_IMAGE_ID=${TARGET_IMAGE_PIN}, PREVIOUS_SLOT=${PREVIOUS_SLOT}, PREVIOUS_IMAGE=${PREVIOUS_IMAGE_REF}, PREVIOUS_IMAGE_ID=${PREVIOUS_IMAGE_ID}." \
    "[deploy]   4. After reconciling the ledger, stop ${PREVIOUS_SLOT:-none} manually or run a subsequent deploy."
  exit 1
fi

# 9. Settle in-flight SSR/keep-alive responses, then gracefully stop the previous slot.
if [[ -n "$PREVIOUS_SLOT" && "$PREVIOUS_SLOT" != "$TARGET_SLOT" ]]; then
  wait_drain_settle "$PREVIOUS_SLOT"
  echo "[deploy] Gracefully stopping previous slot ${PREVIOUS_SLOT} (--timeout 20)..."
  stop_slot "$PREVIOUS_SLOT"
fi

# 10. Safe post-cutover old image cleanup (repo-scoped, under deploy mutex).
# Only runs after confirmed live cutover and never fails the deploy on cleanup errors.
# Reuses extract_image_repo() defined in the digest-resolution helper above.
normalize_utc_rfc3339() {
  local raw="$1"
  raw="${raw%$'\r'}"
  if [[ "$raw" =~ ^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(\.([0-9]{1,9}))?Z$ ]]; then
    local base="${BASH_REMATCH[1]}"
    local frac="${BASH_REMATCH[3]}"
    # Reject Go/Docker zero timestamp as uncertain creation metadata.
    if [[ "$base" == 0001-01-01T* ]]; then
      return 1
    fi
    while (( ${#frac} < 9 )); do
      frac="${frac}0"
    done
    printf '%s.%sZ' "$base" "$frac"
    return 0
  fi
  return 1
}

prune_old_repo_images() {
  local repo current_id current_created_raw current_created cids_raw cid img_id candidates_raw candidate_id candidate_created_raw candidate_created
  if (( ROLLBACK_MODE == 1 )); then
    return 0
  fi
  if (( ROLLBACK_INSPECT_OK != 1 )); then
    echo "[deploy] Warning: pre-cutover rollback image inspection was incomplete or ambiguous; skipping old image cleanup." >&2
    return 0
  fi

  repo="$(extract_image_repo "$IMAGE_REF")"
  if [[ -z "$repo" ]]; then
    echo "[deploy] Warning: could not derive image repository from '${IMAGE_REF}'; skipping old image cleanup." >&2
    return 0
  fi

  if ! current_id="$(docker image inspect --format '{{.Id}}' -- "$TARGET_IMAGE_PIN" 2>/dev/null)"; then
    echo "[deploy] Warning: unable to inspect deployed image ID for '${RESOLVED_IMAGE_REF}'; skipping old image cleanup." >&2
    return 0
  fi
  current_id="${current_id%$'\r'}"
  if [[ ! "$current_id" =~ ^sha256:[0-9a-fA-F]{64}$ ]]; then
    echo "[deploy] Warning: unexpected image ID format for '${RESOLVED_IMAGE_REF}'; skipping old image cleanup." >&2
    return 0
  fi

  if ! current_created_raw="$(docker image inspect --format '{{.Created}}' -- "$current_id" 2>/dev/null)" ||
     ! current_created="$(normalize_utc_rfc3339 "$current_created_raw")"; then
    echo "[deploy] Warning: unable to determine valid UTC creation timestamp for deployed image ${current_id}; skipping old image cleanup." >&2
    return 0
  fi

  # Same-image redeployment (e.g. .env/config refresh): keep the prior distinct
  # tested release intact instead of pruning when active and incoming IDs match.
  if [[ -n "$PREVIOUS_ROLLBACK_IMAGE_ID" && "$current_id" == "$PREVIOUS_ROLLBACK_IMAGE_ID" ]] || \
     [[ -n "$PREVIOUS_IMAGE_ID" && "$current_id" == "$PREVIOUS_IMAGE_ID" ]]; then
    echo "[deploy] Redeployed identical image ID; skipping old image cleanup to preserve previous distinct release."
    return 0
  fi

  # Preserve current release, pre-cutover slot/legacy rollback image IDs, and
  # every image referenced by any running or stopped container on this host.
  local preserved=" ${current_id} "
  if [[ -n "$TARGET_IMAGE_PIN" && "$preserved" != *" ${TARGET_IMAGE_PIN} "* ]]; then
    preserved="${preserved}${TARGET_IMAGE_PIN} "
  fi
  if [[ -n "$PREVIOUS_IMAGE_ID" && "$preserved" != *" ${PREVIOUS_IMAGE_ID} "* ]]; then
    preserved="${preserved}${PREVIOUS_IMAGE_ID} "
  fi
  if [[ -n "$PREVIOUS_ROLLBACK_IMAGE_ID" && "$preserved" != *" ${PREVIOUS_ROLLBACK_IMAGE_ID} "* ]]; then
    preserved="${preserved}${PREVIOUS_ROLLBACK_IMAGE_ID} "
  fi
  if [[ -n "$TARGET_PRE_DEPLOY_IMAGE_ID" && "$preserved" != *" ${TARGET_PRE_DEPLOY_IMAGE_ID} "* ]]; then
    preserved="${preserved}${TARGET_PRE_DEPLOY_IMAGE_ID} "
  fi
  if [[ -n "$LEGACY_APP_IMAGE_ID" && "$preserved" != *" ${LEGACY_APP_IMAGE_ID} "* ]]; then
    preserved="${preserved}${LEGACY_APP_IMAGE_ID} "
  fi

  if ! cids_raw="$(docker ps -aq 2>/dev/null)"; then
    echo "[deploy] Warning: unable to list containers; skipping old image cleanup." >&2
    return 0
  fi
  while IFS= read -r cid || [[ -n "$cid" ]]; do
    cid="${cid%$'\r'}"
    [[ -n "$cid" ]] || continue
    if ! img_id="$(docker inspect --format '{{.Image}}' -- "$cid" 2>/dev/null)"; then
      echo "[deploy] Warning: unable to inspect container '${cid}'; skipping old image cleanup." >&2
      return 0
    fi
    img_id="${img_id%$'\r'}"
    if [[ ! "$img_id" =~ ^sha256:[0-9a-fA-F]{64}$ ]]; then
      echo "[deploy] Warning: unexpected image ID for container '${cid}'; skipping old image cleanup." >&2
      return 0
    fi
    if [[ "$preserved" != *" ${img_id} "* ]]; then
      preserved="${preserved}${img_id} "
    fi
  done <<< "$cids_raw"

  if ! candidates_raw="$(docker images --no-trunc --format '{{.ID}}' -- "$repo" 2>/dev/null)"; then
    echo "[deploy] Warning: unable to list images for repository '${repo}'; skipping old image cleanup." >&2
    return 0
  fi

  local seen=" " removed=0
  while IFS= read -r candidate_id || [[ -n "$candidate_id" ]]; do
    candidate_id="${candidate_id%$'\r'}"
    [[ "$candidate_id" =~ ^sha256:[0-9a-fA-F]{64}$ ]] || continue
    if [[ "$seen" == *" ${candidate_id} "* ]]; then
      continue
    fi
    seen="${seen}${candidate_id} "
    if [[ "$preserved" == *" ${candidate_id} "* ]]; then
      continue
    fi
    # Only prune images strictly older than the deployed release; skip any
    # candidate that is newer (e.g. staged upcoming release) or has uncertain metadata.
    if ! candidate_created_raw="$(docker image inspect --format '{{.Created}}' -- "$candidate_id" 2>/dev/null)" ||
       ! candidate_created="$(normalize_utc_rfc3339 "$candidate_created_raw")"; then
      echo "[deploy] Warning: skipping image ${candidate_id} with uncertain creation metadata." >&2
      continue
    fi
    if [[ ! "$candidate_created" < "$current_created" ]]; then
      continue
    fi
    if docker image rm -- "$candidate_id" >/dev/null 2>&1; then
      removed=$(( removed + 1 ))
    else
      echo "[deploy] Warning: failed to prune old image ${candidate_id} (continuing)." >&2
    fi
  done <<< "$candidates_raw"

  if (( removed > 0 )); then
    echo "[deploy] Pruned ${removed} unused old image(s) from ${repo}."
  fi
  return 0
}

prune_old_repo_images

echo "[deploy] Cutover complete: ${TARGET_SLOT} is now serving ${RESOLVED_IMAGE_REF}."
if (( LEGACY_NETWORK_BRIDGED == 1 )); then
  echo "[deploy] Note: legacy db/caddy network bridging ran for this deploy. After your rollback window passes, clean up obsolete legacy 'default' network attachments by reconciling db/caddy (e.g., 'docker compose -f docker-compose.yml -f docker-compose.bluegreen.yml up -d db caddy' or 'docker network disconnect') and verify connectivity."
fi
