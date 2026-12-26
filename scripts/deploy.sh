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
    "[deploy]   1. Confirm legacy 'app' is serving traffic (docker compose ps), then seed .caddy-state/upstream.caddy:" \
    "[deploy]        mkdir -p -m 755 .caddy-state" \
    "[deploy]        printf 'reverse_proxy app:3000 {\n\timport proxy_common\n}\n' > .caddy-state/upstream.caddy" \
    "[deploy]        chmod 644 .caddy-state/upstream.caddy" \
    "[deploy]   2. Recreate Caddy with docker-compose.bluegreen.yml (brief one-time proxy restart):" \
    "[deploy]        docker compose -f docker-compose.yml -f docker-compose.bluegreen.yml up -d --no-deps --force-recreate caddy" \
    "[deploy]   3. Re-run:" \
    "[deploy]        bash scripts/deploy.sh ${IMAGE_REF}"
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

read_upstream_caddy_slot() {
  local line
  if [[ -f "$UPSTREAM_CADDY" && -r "$UPSTREAM_CADDY" ]]; then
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
      "[deploy]   3. Align ${UPSTREAM_CADDY} with the intended live slot and run caddy reload, then re-run bash scripts/deploy.sh ${IMAGE_REF}."
    return 1
  fi
  return 0
}

# 2c. Fail closed before pull/migrations if Caddy lacks blue/green mounts, has an unreachable admin API, or is in split-brain routing state.
if ! verify_caddy_bluegreen_mounts; then
  exit 1
fi
if ! verify_caddy_live_alignment; then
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

# 5. Inspect active slot (app-blue, app-green, or legacy single-slot app) and choose inactive target slot.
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
    # docker-compose.bluegreen.yml places legacy `app` under profiles: [legacy-single-slot],
    # so query docker-compose.yml directly to detect a running single-slot `app` container.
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

export APP_IMAGE="$IMAGE_REF"
if [[ "$TARGET_SLOT" == "app-blue" ]]; then
  export APP_BLUE_IMAGE="$IMAGE_REF"
else
  export APP_GREEN_IMAGE="$IMAGE_REF"
fi

inspect_slot_image_id() {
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

ROLLBACK_INSPECT_OK=1
PREVIOUS_ROLLBACK_IMAGE_ID=""
TARGET_PRE_DEPLOY_IMAGE_ID=""
LEGACY_APP_IMAGE_ID=""
if [[ -n "$PREVIOUS_SLOT" ]]; then
  # When PREVIOUS_SLOT identifies an active upstream, require a non-empty,
  # validated image ID so an empty/unexpected lookup can never allow pruning
  # the rollback image or bypassing the same-image redeployment guard.
  if ! PREVIOUS_ROLLBACK_IMAGE_ID="$(inspect_slot_image_id "$PREVIOUS_SLOT")" || [[ -z "$PREVIOUS_ROLLBACK_IMAGE_ID" ]]; then
    ROLLBACK_INSPECT_OK=0
    PREVIOUS_ROLLBACK_IMAGE_ID=""
  fi
fi
if ! TARGET_PRE_DEPLOY_IMAGE_ID="$(inspect_slot_image_id "$TARGET_SLOT")"; then
  ROLLBACK_INSPECT_OK=0
  TARGET_PRE_DEPLOY_IMAGE_ID=""
fi
if ! LEGACY_APP_IMAGE_ID="$(inspect_slot_image_id "app")"; then
  ROLLBACK_INSPECT_OK=0
  LEGACY_APP_IMAGE_ID=""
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
    wget -q -T 4 -O /dev/null http://127.0.0.1:3000/api/trpc/health >/dev/null 2>&1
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

stop_slot() {
  local slot="$1"
  if [[ "$slot" == "app" ]]; then
    docker compose -f "$PROJECT_DIR/docker-compose.yml" stop --timeout 20 app
  else
    docker compose "${COMPOSE_ARGS[@]}" stop --timeout 20 "$slot"
  fi
}

if (( SLOT_READY == 0 )); then
  echo "[deploy] Target slot ${TARGET_SLOT} did not become healthy within ${DEPLOY_HEALTH_TIMEOUT}s; stopping ${TARGET_SLOT} (active slot ${PREVIOUS_SLOT:-none} untouched)." >&2
  stop_slot "$TARGET_SLOT" >/dev/null 2>&1 || true
  exit 1
fi

# 8. Atomically persist ./.caddy-state/upstream.caddy, reload Caddy, verify Caddy's live
# upstream and public health, and roll back safely without stopping a live backend on error.
write_upstream_caddy() {
  local slot="$1"
  mkdir -p -m 755 -- "$CADDY_STATE_DIR" || return 1
  local tmp="${UPSTREAM_CADDY}.tmp.$$"
  if ! printf 'reverse_proxy %s:3000 {\n\timport proxy_common\n}\n' "$slot" > "$tmp"; then
    rm -f -- "$tmp" 2>/dev/null || true
    return 1
  fi
  if ! chmod 644 -- "$tmp"; then
    rm -f -- "$tmp" 2>/dev/null || true
    return 1
  fi
  if ! mv -f -- "$tmp" "$UPSTREAM_CADDY"; then
    rm -f -- "$tmp" 2>/dev/null || true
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

  echo "[deploy] Rollback to ${PREVIOUS_SLOT}:3000 confirmed; stopping ${TARGET_SLOT} (--timeout 20)." >&2
  stop_slot "$TARGET_SLOT" >/dev/null 2>&1 || true
  exit 1
}

echo "[deploy] Cutting Caddy upstream over to ${TARGET_SLOT}:3000..."
if ! write_upstream_caddy "$TARGET_SLOT"; then
  echo "[deploy] Failed to write ${UPSTREAM_CADDY} for ${TARGET_SLOT}:3000!" >&2
  if [[ -n "$PREVIOUS_SLOT" ]]; then
    if verify_caddy_upstream "$PREVIOUS_SLOT"; then
      stop_slot "$TARGET_SLOT" >/dev/null 2>&1 || true
    else
      report_uncertain_routing_state "failed to write ${UPSTREAM_CADDY} and could not confirm Caddy remains on ${PREVIOUS_SLOT}:3000"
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

# 9. Gracefully stop the previous slot.
if [[ -n "$PREVIOUS_SLOT" ]]; then
  echo "[deploy] Gracefully stopping previous slot ${PREVIOUS_SLOT} (--timeout 20)..."
  stop_slot "$PREVIOUS_SLOT"
fi

# 10. Safe post-cutover old image cleanup (repo-scoped, under deploy mutex).
# Only runs after confirmed live cutover and never fails the deploy on cleanup errors.
extract_image_repo() {
  local ref="$1"
  local no_digest="${ref%%@*}"
  local last_segment="${no_digest##*/}"
  if [[ "$last_segment" == *:* ]]; then
    printf '%s' "${no_digest%:*}"
  else
    printf '%s' "$no_digest"
  fi
}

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
  if (( ROLLBACK_INSPECT_OK != 1 )); then
    echo "[deploy] Warning: pre-cutover rollback image inspection was incomplete or ambiguous; skipping old image cleanup." >&2
    return 0
  fi

  repo="$(extract_image_repo "$IMAGE_REF")"
  if [[ -z "$repo" ]]; then
    echo "[deploy] Warning: could not derive image repository from '${IMAGE_REF}'; skipping old image cleanup." >&2
    return 0
  fi

  if ! current_id="$(docker image inspect --format '{{.Id}}' -- "$IMAGE_REF" 2>/dev/null)"; then
    echo "[deploy] Warning: unable to inspect deployed image ID for '${IMAGE_REF}'; skipping old image cleanup." >&2
    return 0
  fi
  current_id="${current_id%$'\r'}"
  if [[ ! "$current_id" =~ ^sha256:[0-9a-fA-F]{64}$ ]]; then
    echo "[deploy] Warning: unexpected image ID format for '${IMAGE_REF}'; skipping old image cleanup." >&2
    return 0
  fi

  if ! current_created_raw="$(docker image inspect --format '{{.Created}}' -- "$current_id" 2>/dev/null)" ||
     ! current_created="$(normalize_utc_rfc3339 "$current_created_raw")"; then
    echo "[deploy] Warning: unable to determine valid UTC creation timestamp for deployed image ${current_id}; skipping old image cleanup." >&2
    return 0
  fi

  # Same-image redeployment (e.g. .env/config refresh): keep the prior distinct
  # tested release intact instead of pruning when active and incoming IDs match.
  if [[ -n "$PREVIOUS_ROLLBACK_IMAGE_ID" && "$current_id" == "$PREVIOUS_ROLLBACK_IMAGE_ID" ]]; then
    echo "[deploy] Redeployed identical image ID; skipping old image cleanup to preserve previous distinct release."
    return 0
  fi

  # Preserve current release, pre-cutover slot/legacy rollback image IDs, and
  # every image referenced by any running or stopped container on this host.
  local preserved=" ${current_id} "
  if [[ -n "$PREVIOUS_ROLLBACK_IMAGE_ID" ]]; then
    preserved="${preserved}${PREVIOUS_ROLLBACK_IMAGE_ID} "
  fi
  if [[ -n "$TARGET_PRE_DEPLOY_IMAGE_ID" ]]; then
    preserved="${preserved}${TARGET_PRE_DEPLOY_IMAGE_ID} "
  fi
  if [[ -n "$LEGACY_APP_IMAGE_ID" ]]; then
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

echo "[deploy] Cutover complete: ${TARGET_SLOT} is now serving ${IMAGE_REF}."
