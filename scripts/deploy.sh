#!/usr/bin/env bash
# Zero-downtime blue/green deployment helper for single-VPS Docker Compose.
# Usage:
#   bash scripts/deploy.sh <image-ref> [--allow-mutable] [--skip-backup] [--skip-storage-check]
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_DIR"

usage() {
  cat >&2 <<'EOF'
Usage: bash scripts/deploy.sh <image-ref> [--allow-mutable] [--skip-backup] [--skip-storage-check] [--storage-peak-gib <N>]

Options:
  --allow-mutable        Allow mutable image tags such as :latest (default: require @sha256:... or :sha-<hex>)
  --skip-backup          Skip the pre-deploy backup when pending Prisma migrations are detected
  --skip-storage-check   Skip scripts/check-storage-capacity.sh preflight
  --storage-peak-gib <N> Peak GiB headroom budget passed to check-storage-capacity.sh (default: 4)
EOF
}

# Safely load selected non-secret keys from .env without executing shell code.
parse_env_file() {
  local file="$1" line key raw value loaded_keys=" "
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*($|#) ]] && continue
    if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?(BACKUP_DIR|DOMAIN|POSTGRES_DB|DEPLOY_[A-Z0-9_]+)=(.*)$ ]]; then
      key="${BASH_REMATCH[2]}"
      raw="${BASH_REMATCH[3]}"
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
  parse_env_file .env
fi

IMAGE_REF=""
ALLOW_MUTABLE=0
SKIP_BACKUP=0
SKIP_STORAGE_CHECK=0
STORAGE_PEAK_GIB="${DEPLOY_STORAGE_PEAK_GIB:-4}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --allow-mutable)
      ALLOW_MUTABLE=1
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

if [[ -z "$IMAGE_REF" ]]; then
  echo "[deploy] Missing required <image-ref> argument." >&2
  usage
  exit 64
fi

if [[ "$IMAGE_REF" =~ [[:space:][:cntrl:]] ]]; then
  echo "[deploy] Image reference cannot contain whitespace or control characters." >&2
  exit 64
fi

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

if (( ALLOW_MUTABLE == 0 )); then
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
COMPOSE_ARGS=(-f "$PROJECT_DIR/docker-compose.yml" -f "$PROJECT_DIR/docker-compose.bluegreen.yml")
DEPLOY_HEALTH_TIMEOUT="${DEPLOY_HEALTH_TIMEOUT:-60}"
DEPLOY_HEALTH_INTERVAL="${DEPLOY_HEALTH_INTERVAL:-2}"
DEPLOY_VERIFY_RETRIES="${DEPLOY_VERIFY_RETRIES:-3}"
DEPLOY_VERIFY_INTERVAL="${DEPLOY_VERIFY_INTERVAL:-1}"
DEPLOY_STORAGE_CHECK_DIR="${DEPLOY_STORAGE_CHECK_DIR:-$PROJECT_DIR}"

release_backup_lock() {
  if (( BACKUP_LOCK_HELD == 1 )); then
    rm -f -- "$LOCK_DIR/owner" || true
    rmdir -- "$LOCK_DIR" || true
    BACKUP_LOCK_HELD=0
  fi
}

release_deploy_lock() {
  if (( DEPLOY_LOCK_HELD == 1 )); then
    rm -f -- "$DEPLOY_LOCK_DIR/owner" || true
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

# 2. Acquire atomic deploy mutex across slot selection, DDL migration, and cutover.
if ! (umask 077 && mkdir -m 700 -- "$DEPLOY_LOCK_DIR") 2>/dev/null; then
  echo "[deploy] Active or uninspected deploy lock found at ${DEPLOY_LOCK_DIR}; refusing concurrent deploy." >&2
  exit 1
fi
DEPLOY_LOCK_HELD=1
printf 'pid=%s image=%s\n' "$$" "$IMAGE_REF" > "$DEPLOY_LOCK_DIR/owner"

# 2b. Check $BACKUP_DIR/.backup.lock mutex — never run DDL while a backup dump is in flight.
if [[ -e "$LOCK_DIR" || -L "$LOCK_DIR" ]]; then
  echo "[deploy] Active or uninspected backup lock found at ${LOCK_DIR}; refusing to deploy while backup is in flight." >&2
  exit 1
fi

# 3. Storage capacity preflight.
if (( SKIP_STORAGE_CHECK == 0 )); then
  echo "[deploy] Checking storage capacity (${STORAGE_PEAK_GIB} GiB peak budget)..."
  bash "$PROJECT_DIR/scripts/check-storage-capacity.sh" "$DEPLOY_STORAGE_CHECK_DIR" "$STORAGE_PEAK_GIB"
fi

# 4. Pull target image.
echo "[deploy] Pulling image ${IMAGE_REF}..."
docker pull -- "$IMAGE_REF"

# 5. Inspect active slot (app-blue vs app-green) and choose inactive target slot.
detect_active_slot() {
  local line
  if [[ -f "$UPSTREAM_CADDY" && -r "$UPSTREAM_CADDY" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      if [[ "$line" =~ (app-blue|app-green) ]]; then
        printf '%s' "${BASH_REMATCH[1]}"
        return 0
      fi
    done < "$UPSTREAM_CADDY"
  fi

  local running
  running="$(docker compose "${COMPOSE_ARGS[@]}" ps --status running --services 2>/dev/null || true)"
  local has_blue=0 has_green=0
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" == "app-blue" ]]; then has_blue=1; fi
    if [[ "$line" == "app-green" ]]; then has_green=1; fi
  done <<< "$running"

  if (( has_green == 1 && has_blue == 0 )); then
    printf 'app-green'
  elif (( has_blue == 1 )); then
    printf 'app-blue'
  else
    printf ''
  fi
}

ACTIVE_SLOT="$(detect_active_slot)"
if [[ "$ACTIVE_SLOT" == "app-blue" ]]; then
  TARGET_SLOT="app-green"
  PREVIOUS_SLOT="app-blue"
elif [[ "$ACTIVE_SLOT" == "app-green" ]]; then
  TARGET_SLOT="app-blue"
  PREVIOUS_SLOT="app-green"
else
  TARGET_SLOT="app-blue"
  PREVIOUS_SLOT=""
fi

export APP_IMAGE="$IMAGE_REF"
if [[ "$TARGET_SLOT" == "app-blue" ]]; then
  export APP_BLUE_IMAGE="$IMAGE_REF"
else
  export APP_GREEN_IMAGE="$IMAGE_REF"
fi

echo "[deploy] Active slot: ${ACTIVE_SLOT:-none}; target slot: ${TARGET_SLOT}."

# 6. Pre-cutover migration check, pre-deploy backup + .hold, and bounded-lock migrate deploy.
echo "[deploy] Checking Prisma migration status against ${IMAGE_REF}..."
MIGRATE_STATUS_RC=0
MIGRATE_STATUS_OUT="$(
  docker compose "${COMPOSE_ARGS[@]}" run --rm --no-deps --entrypoint "" \
    -e SKIP_MIGRATIONS=1 \
    "$TARGET_SLOT" node node_modules/prisma/build/index.js migrate status 2>&1
)" || MIGRATE_STATUS_RC=$?

if (( MIGRATE_STATUS_RC != 0 )); then
  if [[ "$MIGRATE_STATUS_OUT" == *"have failed:"* || "$MIGRATE_STATUS_OUT" == *"not found locally"* ]]; then
    printf '%s\n' "$MIGRATE_STATUS_OUT" >&2
    echo "[deploy] Failed or diverged Prisma migration history detected; resolve manually before deploying." >&2
    exit 1
  fi
  if [[ "$MIGRATE_STATUS_OUT" == *"have not yet been applied"* ]]; then
    echo "[deploy] Pending Prisma migrations detected."
    if [[ -e "$LOCK_DIR" || -L "$LOCK_DIR" ]]; then
      echo "[deploy] Backup lock appeared at ${LOCK_DIR} before pre-deploy migration; aborting." >&2
      exit 1
    fi

    if (( SKIP_BACKUP == 0 )); then
      echo "[deploy] Taking pre-deploy backup before applying migrations..."
      BACKUP_OUT="$(bash "$PROJECT_DIR/scripts/backup.sh")"
      printf '%s\n' "$BACKUP_OUT"

      PUBLISHED_ARCHIVE=""
      while IFS= read -r line; do
        line="${line%$'\r'}"
        if [[ "$line" == "[backup] Published validated local backup: "* ]]; then
          candidate_archive="${line#"[backup] Published validated local backup: "}"
          if [[ "$candidate_archive" =~ ^(.*)[[:space:]]\(sha256:[0-9a-f]{64}\)$ ]]; then
            PUBLISHED_ARCHIVE="${BASH_REMATCH[1]}"
          else
            PUBLISHED_ARCHIVE="$candidate_archive"
          fi
        fi
      done <<< "$BACKUP_OUT"

      if [[ -z "$PUBLISHED_ARCHIVE" || ! -f "$PUBLISHED_ARCHIVE" ]]; then
        newest=""
        for candidate in "$BACKUP_DIR"/*.sql.gz; do
          [[ -f "$candidate" ]] || continue
          if [[ -z "$newest" || "$candidate" -nt "$newest" ]]; then
            newest="$candidate"
          fi
        done
        PUBLISHED_ARCHIVE="$newest"
      fi

      if [[ -n "$PUBLISHED_ARCHIVE" && -f "$PUBLISHED_ARCHIVE" ]]; then
        printf 'Pre-deploy migration hold for %s\n' "$IMAGE_REF" > "${PUBLISHED_ARCHIVE}.hold"
        echo "[deploy] Placed recovery hold marker: ${PUBLISHED_ARCHIVE}.hold"
      else
        echo "[deploy] Pre-deploy backup did not produce a verifiable .sql.gz archive; aborting before DDL." >&2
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
    printf 'owner=deploy pid=%s image=%s\n' "$$" "$IMAGE_REF" > "$LOCK_DIR/owner"

    echo "[deploy] Applying Prisma migrations in one-shot container (lock_timeout=5s, statement_timeout=60s)..."
    if ! docker compose "${COMPOSE_ARGS[@]}" run --rm --no-deps --entrypoint "" \
      -e SKIP_MIGRATIONS=1 \
      -e "PRISMA_MIGRATE_PGOPTIONS=-c lock_timeout=5000 -c statement_timeout=60000" \
      -e "PGOPTIONS=-c lock_timeout=5000 -c statement_timeout=60000" \
      "$TARGET_SLOT" node node_modules/prisma/build/index.js migrate deploy
    then
      echo "[deploy] Migration failed before cutover; active slot (${PREVIOUS_SLOT:-none}) was not touched (0s downtime)." >&2
      exit 1
    fi
    release_backup_lock
  else
    printf '%s\n' "$MIGRATE_STATUS_OUT" >&2
    echo "[deploy] prisma migrate status failed without reporting pending migrations; aborting before cutover." >&2
    exit 1
  fi
else
  echo "[deploy] Database schema is up to date; no pending migrations."
fi

# 7. Start inactive target slot (SKIP_MIGRATIONS=1) and poll readiness.
echo "[deploy] Starting target slot ${TARGET_SLOT} (SKIP_MIGRATIONS=1)..."
SKIP_MIGRATIONS=1 docker compose "${COMPOSE_ARGS[@]}" up -d --no-deps --force-recreate "$TARGET_SLOT"

check_slot_health() {
  local slot="$1"
  if ! docker compose "${COMPOSE_ARGS[@]}" exec -T "$slot" \
    node -e "fetch('http://127.0.0.1:3000/api/trpc/health', { signal: AbortSignal.timeout(10000) }).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" >/dev/null 2>&1
  then
    return 1
  fi
  # Read OPS_METRICS_TOKEN from inside the container environment (loaded via env_file)
  # rather than passing secrets on host docker CLI argv. Gate cutover on slot readiness
  # (ready === true and not shutting down), falling back to ok && !degraded for older payloads.
  docker compose "${COMPOSE_ARGS[@]}" exec -T "$slot" \
    node -e "const t = (process.env.OPS_METRICS_TOKEN || '').trim(); const h = t ? { Authorization: 'Bearer ' + t } : {}; fetch('http://127.0.0.1:3000/api/internal/status', { headers: h, signal: AbortSignal.timeout(10000) }).then(async (r) => { if (r.status !== 200) process.exit(1); const d = await r.json(); const ready = d && (typeof d.ready === 'boolean' ? d.ready === true : (d.ok === true && d.degraded !== true)); process.exit(ready && d.shuttingDown !== true ? 0 : 1); }).catch(() => process.exit(1))" >/dev/null 2>&1
}

echo "[deploy] Polling ${TARGET_SLOT} health (timeout: ${DEPLOY_HEALTH_TIMEOUT}s)..."
DEADLINE=$(( $(date +%s) + DEPLOY_HEALTH_TIMEOUT ))
SLOT_READY=0
while true; do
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
  docker compose "${COMPOSE_ARGS[@]}" stop --timeout 20 "$TARGET_SLOT" >/dev/null 2>&1 || true
  exit 1
fi

# 8. Atomically persist ./.caddy-state/upstream.caddy, reload Caddy, verify post-cutover, and auto-rollback on failure.
write_upstream_caddy() {
  local slot="$1"
  mkdir -p -m 755 -- "$CADDY_STATE_DIR"
  local tmp="${UPSTREAM_CADDY}.tmp.$$"
  printf 'reverse_proxy %s:3000 {\n\timport proxy_common\n}\n' "$slot" > "$tmp"
  chmod 644 -- "$tmp"
  mv -f -- "$tmp" "$UPSTREAM_CADDY"
}

reload_caddy() {
  docker compose "${COMPOSE_ARGS[@]}" exec -T caddy \
    caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
}

verify_live_health() {
  local attempt
  for (( attempt = 1; attempt <= DEPLOY_VERIFY_RETRIES; attempt++ )); do
    if curl -fsS --max-time 10 -- "$VERIFY_URL" >/dev/null 2>&1; then
      return 0
    fi
    if (( attempt < DEPLOY_VERIFY_RETRIES )) && [[ "$DEPLOY_VERIFY_INTERVAL" != "0" ]]; then
      sleep "$DEPLOY_VERIFY_INTERVAL"
    fi
  done
  return 1
}

echo "[deploy] Cutting Caddy upstream over to ${TARGET_SLOT}:3000..."
write_upstream_caddy "$TARGET_SLOT"
if ! reload_caddy; then
  echo "[deploy] Caddy reload failed for ${TARGET_SLOT}:3000!" >&2
  if [[ -n "$PREVIOUS_SLOT" ]]; then
    echo "[deploy] Restoring upstream configuration to ${PREVIOUS_SLOT}:3000." >&2
    write_upstream_caddy "$PREVIOUS_SLOT" || true
    reload_caddy >/dev/null 2>&1 || true
  fi
  docker compose "${COMPOSE_ARGS[@]}" stop --timeout 20 "$TARGET_SLOT" >/dev/null 2>&1 || true
  exit 1
fi

echo "[deploy] Verifying live health post-cutover at ${VERIFY_URL}..."
if ! verify_live_health; then
  echo "[deploy] Post-cutover health verification failed! Rolling back Caddy to ${PREVIOUS_SLOT:-none}." >&2
  if [[ -n "$PREVIOUS_SLOT" ]]; then
    write_upstream_caddy "$PREVIOUS_SLOT" || true
    reload_caddy || echo "[deploy] Warning: rollback Caddy reload failed; inspect Caddy immediately." >&2
  fi
  docker compose "${COMPOSE_ARGS[@]}" stop --timeout 20 "$TARGET_SLOT" >/dev/null 2>&1 || true
  exit 1
fi

# 9. Gracefully stop the previous slot.
if [[ -n "$PREVIOUS_SLOT" ]]; then
  echo "[deploy] Gracefully stopping previous slot ${PREVIOUS_SLOT} (--timeout 20)..."
  docker compose "${COMPOSE_ARGS[@]}" stop --timeout 20 "$PREVIOUS_SLOT"
fi

echo "[deploy] Cutover complete: ${TARGET_SLOT} is now serving ${IMAGE_REF}."
