#!/usr/bin/env bash
# Single-VPS operations watchdog designed for a 1-minute systemd timer or cron job.
# Checks internal app status (/api/internal/status) and backup Prometheus telemetry
# ($BACKUP_DIR/.backup-status.prom), deduplicates alerts, emits sanitized JSON
# webhooks (zero secrets/PII), and exits non-zero whenever any alert condition is active.
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_DIR"
umask 077

# Safely load selected keys from .env without shell execution.
parse_env_file() {
  local file="$1" line key raw value loaded_keys=" "
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*($|#) ]] && continue
    if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?(BACKUP_DIR|DEPLOY_LOCK_DIR|OPS_[A-Z0-9_]+)=(.*)$ ]]; then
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
      echo "[ops-watchdog] Warning: .env permissions are ${env_mode}; tighten with 'chmod 600 .env'." >&2
    fi
  fi
  parse_env_file .env
fi

BACKUP_DIR="${BACKUP_DIR:-$PROJECT_DIR/backups}"
OPS_STATUS_URL="${OPS_STATUS_URL:-}"
OPS_METRICS_TOKEN="${OPS_METRICS_TOKEN:-}"
OPS_ALERT_WEBHOOK_URL="${OPS_ALERT_WEBHOOK_URL:-}"
OPS_BACKUP_MAX_AGE_SECONDS="${OPS_BACKUP_MAX_AGE_SECONDS:-93600}" # 26 hours
OPS_BACKUP_HOLD_MAX_COUNT="${OPS_BACKUP_HOLD_MAX_COUNT:-3}"
OPS_BACKUP_HOLD_MAX_AGE_SECONDS="${OPS_BACKUP_HOLD_MAX_AGE_SECONDS:-604800}" # 7 days
OPS_BACKUP_HOLD_SCAN_LIMIT="${OPS_BACKUP_HOLD_SCAN_LIMIT:-100}"
OPS_ALERT_COOLDOWN_SECONDS="${OPS_ALERT_COOLDOWN_SECONDS:-1800}"  # 30 minutes
OPS_STATUS_TIMEOUT_SECONDS="${OPS_STATUS_TIMEOUT_SECONDS:-10}"
OPS_COMPOSE_EXEC_TIMEOUT_SECONDS="${OPS_COMPOSE_EXEC_TIMEOUT_SECONDS:-15}"
OPS_CHECK_BACKUP="${OPS_CHECK_BACKUP:-1}"
OPS_CHECK_DISK="${OPS_CHECK_DISK:-1}"
OPS_CHECK_LOCKS="${OPS_CHECK_LOCKS:-1}"
OPS_CHECK_CADDY_SPLIT_BRAIN="${OPS_CHECK_CADDY_SPLIT_BRAIN:-0}"
OPS_CHECK_CONTAINERS="${OPS_CHECK_CONTAINERS:-0}"
OPS_CHECK_RESTORE_REHEARSAL="${OPS_CHECK_RESTORE_REHEARSAL:-auto}"
OPS_DISK_WARN_PCT="${OPS_DISK_WARN_PCT:-85}"
OPS_INODE_WARN_PCT="${OPS_INODE_WARN_PCT:-85}"
OPS_DEPLOY_LOCK_MAX_AGE_SECONDS="${OPS_DEPLOY_LOCK_MAX_AGE_SECONDS:-1800}"
OPS_BACKUP_LOCK_MAX_AGE_SECONDS="${OPS_BACKUP_LOCK_MAX_AGE_SECONDS:-7200}"
OPS_RESTORE_REHEARSAL_MAX_AGE_SECONDS="${OPS_RESTORE_REHEARSAL_MAX_AGE_SECONDS:-691200}"
OPS_WEBHOOK_RETRIES="${OPS_WEBHOOK_RETRIES:-2}"
OPS_WEBHOOK_RETRY_DELAY_SECONDS="${OPS_WEBHOOK_RETRY_DELAY_SECONDS:-2}"
OPS_WATCHDOG_STATE_FILE="${OPS_WATCHDOG_STATE_FILE:-$BACKUP_DIR/.ops-watchdog-state}"
OPS_WATCHDOG_LOCK_FILE="${OPS_WATCHDOG_LOCK_FILE:-$BACKUP_DIR/.ops-watchdog.lock}"
UPSTREAM_CADDY="$PROJECT_DIR/.caddy-state/upstream.caddy"
DEPLOY_LOCK_DIR="${DEPLOY_LOCK_DIR:-$PROJECT_DIR/.deploy.lock}"
BACKUP_LOCK_DIR="$BACKUP_DIR/.backup.lock"

validate_http_url() {
  local LC_ALL=C
  local name="$1" url="$2"
  if [[ -n "$url" && ! "$url" =~ ^https?://[^[:space:][:cntrl:]]+$ ]]; then
    echo "[ops-watchdog] ${name} must start with http:// or https:// and contain no whitespace or control characters." >&2
    exit 1
  fi
}

validate_header_token() {
  local LC_ALL=C
  local name="$1" value="$2"
  if [[ -n "$value" ]] && { [[ "$value" == *$'\r'* || "$value" == *$'\n'* || "$value" =~ [[:cntrl:]] ]]; }; then
    echo "[ops-watchdog] ${name} must not contain CR, LF, or other control characters." >&2
    exit 1
  fi
}

validate_non_negative_int() {
  local name="$1" value="$2"
  if [[ ! "$value" =~ ^[0-9]+$ ]]; then
    echo "[ops-watchdog] ${name} must be a non-negative integer." >&2
    exit 1
  fi
}

validate_positive_int() {
  local name="$1" value="$2"
  if [[ ! "$value" =~ ^[1-9][0-9]*$ ]]; then
    echo "[ops-watchdog] ${name} must be a positive integer." >&2
    exit 1
  fi
}

validate_http_url "OPS_STATUS_URL" "$OPS_STATUS_URL"
validate_http_url "OPS_ALERT_WEBHOOK_URL" "$OPS_ALERT_WEBHOOK_URL"
validate_header_token "OPS_METRICS_TOKEN" "$OPS_METRICS_TOKEN"
validate_non_negative_int "OPS_BACKUP_MAX_AGE_SECONDS" "$OPS_BACKUP_MAX_AGE_SECONDS"
validate_non_negative_int "OPS_BACKUP_HOLD_MAX_COUNT" "$OPS_BACKUP_HOLD_MAX_COUNT"
validate_non_negative_int "OPS_BACKUP_HOLD_MAX_AGE_SECONDS" "$OPS_BACKUP_HOLD_MAX_AGE_SECONDS"
validate_positive_int "OPS_BACKUP_HOLD_SCAN_LIMIT" "$OPS_BACKUP_HOLD_SCAN_LIMIT"
validate_non_negative_int "OPS_ALERT_COOLDOWN_SECONDS" "$OPS_ALERT_COOLDOWN_SECONDS"
validate_positive_int "OPS_STATUS_TIMEOUT_SECONDS" "$OPS_STATUS_TIMEOUT_SECONDS"
validate_positive_int "OPS_COMPOSE_EXEC_TIMEOUT_SECONDS" "$OPS_COMPOSE_EXEC_TIMEOUT_SECONDS"
validate_non_negative_int "OPS_DISK_WARN_PCT" "$OPS_DISK_WARN_PCT"
validate_non_negative_int "OPS_INODE_WARN_PCT" "$OPS_INODE_WARN_PCT"
validate_non_negative_int "OPS_DEPLOY_LOCK_MAX_AGE_SECONDS" "$OPS_DEPLOY_LOCK_MAX_AGE_SECONDS"
validate_non_negative_int "OPS_BACKUP_LOCK_MAX_AGE_SECONDS" "$OPS_BACKUP_LOCK_MAX_AGE_SECONDS"
validate_non_negative_int "OPS_RESTORE_REHEARSAL_MAX_AGE_SECONDS" "$OPS_RESTORE_REHEARSAL_MAX_AGE_SECONDS"
validate_positive_int "OPS_WEBHOOK_RETRIES" "$OPS_WEBHOOK_RETRIES"
validate_non_negative_int "OPS_WEBHOOK_RETRY_DELAY_SECONDS" "$OPS_WEBHOOK_RETRY_DELAY_SECONDS"

# Serialize overlapping cron/timer invocations when flock is available on the host.
if command -v flock >/dev/null 2>&1; then
  watchdog_lock_dir="$(dirname -- "$OPS_WATCHDOG_LOCK_FILE")"
  mkdir -p -m 700 -- "$watchdog_lock_dir" 2>/dev/null || true
  if { exec 9>"$OPS_WATCHDOG_LOCK_FILE"; } 2>/dev/null; then
    if ! flock -n 9; then
      echo "[ops-watchdog] Previous watchdog invocation is still running; skipping overlapping tick." >&2
      exit 0
    fi
  fi
fi

NOW_EPOCH="$(date +%s)"
if [[ ! "$NOW_EPOCH" =~ ^[0-9]+$ ]]; then
  echo "[ops-watchdog] Failed to obtain Unix timestamp." >&2
  exit 1
fi

declare -a ALERTS=()

add_alert() {
  local raw="$1" code existing
  # Strictly sanitize alert codes to safe identifier characters only.
  code="${raw//[^a-zA-Z0-9_.:-]/}"
  code="${code:0:64}"
  [[ -n "$code" ]] || return 0
  for existing in "${ALERTS[@]+"${ALERTS[@]}"}"; do
    if [[ "$existing" == "$code" ]]; then
      return 0
    fi
  done
  ALERTS+=("$code")
}

# 1. Probe /api/internal/status (either via OPS_STATUS_URL or via active Compose app container).
STATUS_HTTP_CODE=""
STATUS_BODY=""

detect_compose_target() {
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
  printf 'app'
}

fetch_internal_status() {
  local raw="" rc=0
  if [[ -n "$OPS_STATUS_URL" ]]; then
    if [[ -n "$OPS_METRICS_TOKEN" ]]; then
      # Pass Authorization header via curl stdin (-K -) so OPS_METRICS_TOKEN never
      # appears in host process listings (/proc/<pid>/cmdline).
      local escaped_token="${OPS_METRICS_TOKEN//\\/\\\\}"
      escaped_token="${escaped_token//\"/\\\"}"
      raw="$(
        printf 'header = "Authorization: Bearer %s"\n' "$escaped_token" |
          curl -sS --max-time "$OPS_STATUS_TIMEOUT_SECONDS" -w $'\n%{http_code}' -K - -- "$OPS_STATUS_URL" 2>/dev/null
      )" || rc=$?
    else
      raw="$(curl -sS --max-time "$OPS_STATUS_TIMEOUT_SECONDS" -w $'\n%{http_code}' -- "$OPS_STATUS_URL" 2>/dev/null)" || rc=$?
    fi
  else
    local service
    service="$(detect_compose_target)"
    local -a compose_args=(-f "$PROJECT_DIR/docker-compose.yml")
    if [[ "$service" == "app-blue" || "$service" == "app-green" ]]; then
      compose_args+=(-f "$PROJECT_DIR/docker-compose.bluegreen.yml")
    fi
    local fetch_timeout_ms=$(( 10#$OPS_STATUS_TIMEOUT_SECONDS * 1000 ))
    # Read OPS_METRICS_TOKEN from inside the container environment (loaded via env_file)
    # rather than passing secrets on host docker CLI argv. Bound both in-container fetch
    # (AbortSignal.timeout) and host docker compose exec (timeout when available).
    local -a exec_cmd=(
      docker compose "${compose_args[@]}" exec -T "$service"
      node -e "const t = (process.env.OPS_METRICS_TOKEN || '').trim(); const h = t ? { Authorization: 'Bearer ' + t } : {}; fetch('http://127.0.0.1:3000/api/internal/status', { headers: h, signal: AbortSignal.timeout(${fetch_timeout_ms}) }).then(async (r) => { const body = await r.text(); process.stdout.write(body + '\n' + r.status); }).catch(() => process.exit(1));"
    )
    if command -v timeout >/dev/null 2>&1; then
      exec_cmd=(timeout "$OPS_COMPOSE_EXEC_TIMEOUT_SECONDS" "${exec_cmd[@]}")
    fi
    raw="$("${exec_cmd[@]}" 2>/dev/null)" || rc=$?
  fi

  if (( rc != 0 )) || [[ -z "$raw" ]]; then
    STATUS_HTTP_CODE=""
    STATUS_BODY=""
    return 1
  fi

  STATUS_HTTP_CODE="${raw##*$'\n'}"
  STATUS_HTTP_CODE="${STATUS_HTTP_CODE%$'\r'}"
  if [[ "$raw" == *$'\n'* ]]; then
    STATUS_BODY="${raw%$'\n'*}"
  else
    STATUS_BODY=""
  fi
  if [[ ! "$STATUS_HTTP_CODE" =~ ^[0-9]{3}$ ]]; then
    STATUS_HTTP_CODE=""
    return 1
  fi
  return 0
}

# Pure-Bash strict RFC 8259 JSON parser and /api/internal/status schema validator.
# Avoids jq/node/python3 host dependencies while rejecting malformed, empty, partial,
# duplicate-key, or wrong-type payloads so incidents are never cleared without a valid
# health signal.
JSON_SRC=""
JSON_LEN=0
JSON_POS=0
JSON_DEPTH=0
JSON_MAX_DEPTH=16
JSON_MAX_BYTES=65536
JSON_TOK_TYPE=""
JSON_TOK_VAL=""

ST_SCHEMA_INVALID=0
ST_HAS_OK=0
ST_OK=""
ST_HAS_READY=0
ST_READY=""
ST_HAS_DEGRADED=0
ST_DEGRADED=""
ST_HAS_SHUTTING_DOWN=0
ST_SHUTTING_DOWN=""
ST_HAS_REASONS=0
ST_REASONS_COUNT=0
declare -a ST_REASONS=()
ST_READINESS_REASONS_COUNT=0
ST_QUEUE_REASONS_COUNT=0
ST_HAS_DB_POOL=0
ST_DB_POOL_HAS_CONFIGURED=0
ST_DB_POOL_HAS_WAITING=0
ST_DB_POOL_WAITING=0
ST_HAS_PG_LISTENER=0
ST_PG_HAS_STARTED=0
ST_PG_STARTED=""
ST_PG_HAS_CONNECTED=0
ST_PG_CONNECTED=""
ST_HAS_WORKERS=0
ST_WORKERS_HAS_DEGRADED=0
ST_WORKERS_HAS_DEGRADED_WORKERS=0
ST_WORKERS_HAS_WORKERS=0
ST_WORKERS_DEGRADED=""
ST_WORKERS_DEGRADED_WORKERS_COUNT=0
ST_ANY_WORKER_DEGRADED=0
ST_WORKERS_TICK_STUCK=0
ST_WORKERS_TICK_OVERDUE=0
ST_WORKERS_CONSEC_FAIL=0
ST_HAS_QUEUES=0
ST_QUEUES_HAS_AVAILABLE=0
ST_QUEUES_AVAILABLE=""

json_skip_ws() {
  local ch
  while (( JSON_POS < JSON_LEN )); do
    ch="${JSON_SRC:JSON_POS:1}"
    if [[ "$ch" == " " || "$ch" == $'\t' || "$ch" == $'\r' || "$ch" == $'\n' ]]; then
      JSON_POS=$(( JSON_POS + 1 ))
    else
      break
    fi
  done
}

json_is_delim() {
  local ch="$1"
  [[ -z "$ch" || "$ch" == " " || "$ch" == $'\t' || "$ch" == $'\r' || "$ch" == $'\n' || "$ch" == "," || "$ch" == "]" || "$ch" == "}" ]]
}

json_parse_string() {
  local out="" ch esc hex code oct dec chunk
  local chunk_re='^([^[:cntrl:]\\"]+)'
  if (( JSON_POS >= JSON_LEN )) || [[ "${JSON_SRC:JSON_POS:1}" != '"' ]]; then
    return 1
  fi
  JSON_POS=$(( JSON_POS + 1 ))

  while (( JSON_POS < JSON_LEN )); do
    if [[ "${JSON_SRC:JSON_POS}" =~ $chunk_re ]]; then
      chunk="${BASH_REMATCH[1]}"
      out="${out}${chunk}"
      JSON_POS=$(( JSON_POS + ${#chunk} ))
      if (( JSON_POS >= JSON_LEN )); then
        return 1
      fi
    fi

    ch="${JSON_SRC:JSON_POS:1}"
    if [[ "$ch" == '"' ]]; then
      JSON_POS=$(( JSON_POS + 1 ))
      JSON_TOK_TYPE="string"
      JSON_TOK_VAL="$out"
      return 0
    elif [[ "$ch" == '\' ]]; then
      JSON_POS=$(( JSON_POS + 1 ))
      if (( JSON_POS >= JSON_LEN )); then
        return 1
      fi
      esc="${JSON_SRC:JSON_POS:1}"
      JSON_POS=$(( JSON_POS + 1 ))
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
          if (( JSON_POS + 4 > JSON_LEN )); then
            return 1
          fi
          hex="${JSON_SRC:JSON_POS:4}"
          if [[ ! "$hex" =~ ^[0-9a-fA-F]{4}$ ]]; then
            return 1
          fi
          JSON_POS=$(( JSON_POS + 4 ))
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
      # Unescaped control character inside string is illegal in RFC 8259.
      return 1
    fi
  done
  return 1
}

json_parse_number() {
  local num next_ch
  if [[ "${JSON_SRC:JSON_POS}" =~ ^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)? ]]; then
    num="${BASH_REMATCH[0]}"
    JSON_POS=$(( JSON_POS + ${#num} ))
    if (( JSON_POS < JSON_LEN )); then
      next_ch="${JSON_SRC:JSON_POS:1}"
      if ! json_is_delim "$next_ch"; then
        return 1
      fi
    fi
    JSON_TOK_TYPE="number"
    JSON_TOK_VAL="$num"
    return 0
  fi
  return 1
}

json_parse_literal() {
  local next_ch
  if [[ "${JSON_SRC:JSON_POS:4}" == "true" ]]; then
    JSON_POS=$(( JSON_POS + 4 ))
    if (( JSON_POS < JSON_LEN )); then
      next_ch="${JSON_SRC:JSON_POS:1}"
      json_is_delim "$next_ch" || return 1
    fi
    JSON_TOK_TYPE="boolean"
    JSON_TOK_VAL="true"
    return 0
  elif [[ "${JSON_SRC:JSON_POS:5}" == "false" ]]; then
    JSON_POS=$(( JSON_POS + 5 ))
    if (( JSON_POS < JSON_LEN )); then
      next_ch="${JSON_SRC:JSON_POS:1}"
      json_is_delim "$next_ch" || return 1
    fi
    JSON_TOK_TYPE="boolean"
    JSON_TOK_VAL="false"
    return 0
  elif [[ "${JSON_SRC:JSON_POS:4}" == "null" ]]; then
    JSON_POS=$(( JSON_POS + 4 ))
    if (( JSON_POS < JSON_LEN )); then
      next_ch="${JSON_SRC:JSON_POS:1}"
      json_is_delim "$next_ch" || return 1
    fi
    JSON_TOK_TYPE="null"
    JSON_TOK_VAL="null"
    return 0
  fi
  return 1
}

json_parse_array() {
  local path="$1"
  local ch child_path=""
  if (( JSON_POS >= JSON_LEN )) || [[ "${JSON_SRC:JSON_POS:1}" != "[" ]]; then
    return 1
  fi
  JSON_POS=$(( JSON_POS + 1 ))
  json_skip_ws
  if (( JSON_POS < JSON_LEN )) && [[ "${JSON_SRC:JSON_POS:1}" == "]" ]]; then
    JSON_POS=$(( JSON_POS + 1 ))
    JSON_TOK_TYPE="array"
    JSON_TOK_VAL=""
    return 0
  fi

  if [[ "$path" == '$.workers.workers' ]]; then
    child_path='$.workers.workers[]'
  fi

  while true; do
    json_skip_ws
    json_parse_value "$child_path" || return 1

    case "$path" in
      '$.reasons')
        if [[ "$JSON_TOK_TYPE" != "string" ]]; then
          ST_SCHEMA_INVALID=1
        else
          ST_REASONS+=("$JSON_TOK_VAL")
          ST_REASONS_COUNT=$(( ST_REASONS_COUNT + 1 ))
        fi
        ;;
      '$.readinessReasons')
        if [[ "$JSON_TOK_TYPE" != "string" ]]; then
          ST_SCHEMA_INVALID=1
        else
          ST_READINESS_REASONS_COUNT=$(( ST_READINESS_REASONS_COUNT + 1 ))
        fi
        ;;
      '$.queueReasons')
        if [[ "$JSON_TOK_TYPE" != "string" ]]; then
          ST_SCHEMA_INVALID=1
        else
          ST_QUEUE_REASONS_COUNT=$(( ST_QUEUE_REASONS_COUNT + 1 ))
        fi
        ;;
      '$.workers.degradedWorkers')
        if [[ "$JSON_TOK_TYPE" != "string" ]]; then
          ST_SCHEMA_INVALID=1
        else
          ST_WORKERS_DEGRADED_WORKERS_COUNT=$(( ST_WORKERS_DEGRADED_WORKERS_COUNT + 1 ))
        fi
        ;;
      '$.workers.workers')
        if [[ "$JSON_TOK_TYPE" != "object" ]]; then
          ST_SCHEMA_INVALID=1
        fi
        ;;
      '$.workers.workers[].degradedReasons')
        if [[ "$JSON_TOK_TYPE" != "string" ]]; then
          ST_SCHEMA_INVALID=1
        elif [[ "$JSON_TOK_VAL" == "tick_stuck" ]]; then
          ST_WORKERS_TICK_STUCK=1
        elif [[ "$JSON_TOK_VAL" == "tick_overdue" ]]; then
          ST_WORKERS_TICK_OVERDUE=1
        fi
        ;;
    esac

    json_skip_ws
    if (( JSON_POS >= JSON_LEN )); then
      return 1
    fi
    ch="${JSON_SRC:JSON_POS:1}"
    if [[ "$ch" == "]" ]]; then
      JSON_POS=$(( JSON_POS + 1 ))
      JSON_TOK_TYPE="array"
      JSON_TOK_VAL=""
      return 0
    elif [[ "$ch" == "," ]]; then
      JSON_POS=$(( JSON_POS + 1 ))
    else
      return 1
    fi
  done
}

json_parse_object() {
  local path="$1"
  local ch key child_path seen_keys=" "
  if (( JSON_POS >= JSON_LEN )) || [[ "${JSON_SRC:JSON_POS:1}" != "{" ]]; then
    return 1
  fi
  JSON_POS=$(( JSON_POS + 1 ))
  json_skip_ws
  if (( JSON_POS < JSON_LEN )) && [[ "${JSON_SRC:JSON_POS:1}" == "}" ]]; then
    JSON_POS=$(( JSON_POS + 1 ))
    if [[ "$path" == '$.workers.workers[]' ]]; then
      ST_SCHEMA_INVALID=1
    fi
    JSON_TOK_TYPE="object"
    JSON_TOK_VAL=""
    return 0
  fi

  while true; do
    json_skip_ws
    json_parse_string || return 1
    key="$JSON_TOK_VAL"
    json_skip_ws
    if (( JSON_POS >= JSON_LEN )) || [[ "${JSON_SRC:JSON_POS:1}" != ":" ]]; then
      return 1
    fi
    JSON_POS=$(( JSON_POS + 1 ))
    json_skip_ws

    child_path=""
    case "$path" in
      '$')
        case "$key" in
          ok|ready|degraded|shuttingDown|reasons|readinessReasons|queueReasons|dbPool|pgListener|workers|queues)
            if [[ "$seen_keys" == *" ${key} "* ]]; then
              ST_SCHEMA_INVALID=1
            else
              seen_keys="${seen_keys}${key} "
            fi
            child_path="\$.${key}"
            ;;
        esac
        ;;
      '$.dbPool')
        case "$key" in
          configured|waiting)
            if [[ "$seen_keys" == *" ${key} "* ]]; then
              ST_SCHEMA_INVALID=1
            else
              seen_keys="${seen_keys}${key} "
            fi
            ;;
        esac
        ;;
      '$.pgListener')
        case "$key" in
          started|connected)
            if [[ "$seen_keys" == *" ${key} "* ]]; then
              ST_SCHEMA_INVALID=1
            else
              seen_keys="${seen_keys}${key} "
            fi
            ;;
        esac
        ;;
      '$.workers')
        case "$key" in
          degraded|degradedWorkers|workers)
            if [[ "$seen_keys" == *" ${key} "* ]]; then
              ST_SCHEMA_INVALID=1
            else
              seen_keys="${seen_keys}${key} "
            fi
            child_path="\$.workers.${key}"
            ;;
        esac
        ;;
      '$.workers.workers[]')
        case "$key" in
          consecutiveFailures|degraded|degradedReasons)
            if [[ "$seen_keys" == *" ${key} "* ]]; then
              ST_SCHEMA_INVALID=1
            else
              seen_keys="${seen_keys}${key} "
            fi
            if [[ "$key" == "degradedReasons" ]]; then
              child_path='$.workers.workers[].degradedReasons'
            fi
            ;;
        esac
        ;;
      '$.queues')
        if [[ "$key" == "available" ]]; then
          if [[ "$seen_keys" == *" available "* ]]; then
            ST_SCHEMA_INVALID=1
          else
            seen_keys="${seen_keys}available "
          fi
        fi
        ;;
    esac

    json_parse_value "$child_path" || return 1

    case "$path" in
      '$')
        case "$key" in
          ok)
            if [[ "$JSON_TOK_TYPE" != "boolean" ]]; then
              ST_SCHEMA_INVALID=1
            else
              ST_HAS_OK=1
              ST_OK="$JSON_TOK_VAL"
            fi
            ;;
          ready)
            if [[ "$JSON_TOK_TYPE" != "boolean" ]]; then
              ST_SCHEMA_INVALID=1
            else
              ST_HAS_READY=1
              ST_READY="$JSON_TOK_VAL"
            fi
            ;;
          degraded)
            if [[ "$JSON_TOK_TYPE" != "boolean" ]]; then
              ST_SCHEMA_INVALID=1
            else
              ST_HAS_DEGRADED=1
              ST_DEGRADED="$JSON_TOK_VAL"
            fi
            ;;
          shuttingDown)
            if [[ "$JSON_TOK_TYPE" != "boolean" ]]; then
              ST_SCHEMA_INVALID=1
            else
              ST_HAS_SHUTTING_DOWN=1
              ST_SHUTTING_DOWN="$JSON_TOK_VAL"
            fi
            ;;
          reasons)
            if [[ "$JSON_TOK_TYPE" != "array" ]]; then
              ST_SCHEMA_INVALID=1
            else
              ST_HAS_REASONS=1
            fi
            ;;
          readinessReasons|queueReasons)
            if [[ "$JSON_TOK_TYPE" != "array" ]]; then
              ST_SCHEMA_INVALID=1
            fi
            ;;
          dbPool)
            if [[ "$JSON_TOK_TYPE" != "object" && "$JSON_TOK_TYPE" != "null" ]]; then
              ST_SCHEMA_INVALID=1
            elif [[ "$JSON_TOK_TYPE" == "object" ]]; then
              ST_HAS_DB_POOL=1
            fi
            ;;
          pgListener)
            if [[ "$JSON_TOK_TYPE" != "object" ]]; then
              ST_SCHEMA_INVALID=1
            else
              ST_HAS_PG_LISTENER=1
            fi
            ;;
          workers)
            if [[ "$JSON_TOK_TYPE" != "object" ]]; then
              ST_SCHEMA_INVALID=1
            else
              ST_HAS_WORKERS=1
            fi
            ;;
          queues)
            if [[ "$JSON_TOK_TYPE" != "object" ]]; then
              ST_SCHEMA_INVALID=1
            else
              ST_HAS_QUEUES=1
            fi
            ;;
        esac
        ;;
      '$.dbPool')
        case "$key" in
          configured)
            if [[ "$JSON_TOK_TYPE" != "boolean" ]]; then
              ST_SCHEMA_INVALID=1
            else
              ST_DB_POOL_HAS_CONFIGURED=1
            fi
            ;;
          waiting)
            if [[ "$JSON_TOK_TYPE" != "number" || ! "$JSON_TOK_VAL" =~ ^(0|[1-9][0-9]*)$ ]]; then
              ST_SCHEMA_INVALID=1
            else
              ST_DB_POOL_HAS_WAITING=1
              if [[ "$JSON_TOK_VAL" != "0" ]]; then
                ST_DB_POOL_WAITING=1
              fi
            fi
            ;;
        esac
        ;;
      '$.pgListener')
        case "$key" in
          started)
            if [[ "$JSON_TOK_TYPE" != "boolean" ]]; then
              ST_SCHEMA_INVALID=1
            else
              ST_PG_HAS_STARTED=1
              ST_PG_STARTED="$JSON_TOK_VAL"
            fi
            ;;
          connected)
            if [[ "$JSON_TOK_TYPE" != "boolean" ]]; then
              ST_SCHEMA_INVALID=1
            else
              ST_PG_HAS_CONNECTED=1
              ST_PG_CONNECTED="$JSON_TOK_VAL"
            fi
            ;;
        esac
        ;;
      '$.workers')
        case "$key" in
          degraded)
            if [[ "$JSON_TOK_TYPE" != "boolean" ]]; then
              ST_SCHEMA_INVALID=1
            else
              ST_WORKERS_HAS_DEGRADED=1
              ST_WORKERS_DEGRADED="$JSON_TOK_VAL"
            fi
            ;;
          degradedWorkers)
            if [[ "$JSON_TOK_TYPE" != "array" ]]; then
              ST_SCHEMA_INVALID=1
            else
              ST_WORKERS_HAS_DEGRADED_WORKERS=1
            fi
            ;;
          workers)
            if [[ "$JSON_TOK_TYPE" != "array" ]]; then
              ST_SCHEMA_INVALID=1
            else
              ST_WORKERS_HAS_WORKERS=1
            fi
            ;;
        esac
        ;;
      '$.workers.workers[]')
        case "$key" in
          consecutiveFailures)
            if [[ "$JSON_TOK_TYPE" != "number" || ! "$JSON_TOK_VAL" =~ ^(0|[1-9][0-9]*)$ ]]; then
              ST_SCHEMA_INVALID=1
            elif [[ "$JSON_TOK_VAL" =~ ^([3-9]|[1-9][0-9]+)$ ]]; then
              # Match DEGRADED_CONSECUTIVE_FAILURES = 3 from src/server/observability/worker-monitor.ts.
              ST_WORKERS_CONSEC_FAIL=1
            fi
            ;;
          degraded)
            if [[ "$JSON_TOK_TYPE" != "boolean" ]]; then
              ST_SCHEMA_INVALID=1
            elif [[ "$JSON_TOK_VAL" == "true" ]]; then
              ST_ANY_WORKER_DEGRADED=1
            fi
            ;;
          degradedReasons)
            if [[ "$JSON_TOK_TYPE" != "array" ]]; then
              ST_SCHEMA_INVALID=1
            fi
            ;;
        esac
        ;;
      '$.queues')
        if [[ "$key" == "available" ]]; then
          if [[ "$JSON_TOK_TYPE" != "boolean" ]]; then
            ST_SCHEMA_INVALID=1
          else
            ST_QUEUES_HAS_AVAILABLE=1
            ST_QUEUES_AVAILABLE="$JSON_TOK_VAL"
          fi
        fi
        ;;
    esac

    json_skip_ws
    if (( JSON_POS >= JSON_LEN )); then
      return 1
    fi
    ch="${JSON_SRC:JSON_POS:1}"
    if [[ "$ch" == "}" ]]; then
      JSON_POS=$(( JSON_POS + 1 ))
      if [[ "$path" == '$.workers.workers[]' ]]; then
        if [[ "$seen_keys" != *" consecutiveFailures "* || "$seen_keys" != *" degraded "* || "$seen_keys" != *" degradedReasons "* ]]; then
          ST_SCHEMA_INVALID=1
        fi
      fi
      JSON_TOK_TYPE="object"
      JSON_TOK_VAL=""
      return 0
    elif [[ "$ch" == "," ]]; then
      JSON_POS=$(( JSON_POS + 1 ))
    else
      return 1
    fi
  done
}

json_parse_value() {
  local path="$1"
  local ch
  JSON_DEPTH=$(( JSON_DEPTH + 1 ))
  if (( JSON_DEPTH > JSON_MAX_DEPTH )); then
    JSON_DEPTH=$(( JSON_DEPTH - 1 ))
    return 1
  fi
  if (( JSON_POS >= JSON_LEN )); then
    JSON_DEPTH=$(( JSON_DEPTH - 1 ))
    return 1
  fi

  local rc=0
  ch="${JSON_SRC:JSON_POS:1}"
  case "$ch" in
    "{") json_parse_object "$path" || rc=1 ;;
    "[") json_parse_array "$path" || rc=1 ;;
    '"') json_parse_string || rc=1 ;;
    t|f|n) json_parse_literal || rc=1 ;;
    -|0|1|2|3|4|5|6|7|8|9) json_parse_number || rc=1 ;;
    *) rc=1 ;;
  esac
  JSON_DEPTH=$(( JSON_DEPTH - 1 ))
  return "$rc"
}

parse_and_validate_status_json() {
  local LC_ALL=C
  JSON_SRC="$1"
  JSON_LEN=${#JSON_SRC}
  JSON_POS=0
  JSON_DEPTH=0
  JSON_TOK_TYPE=""
  JSON_TOK_VAL=""

  ST_SCHEMA_INVALID=0
  ST_HAS_OK=0
  ST_OK=""
  ST_HAS_READY=0
  ST_READY=""
  ST_HAS_DEGRADED=0
  ST_DEGRADED=""
  ST_HAS_SHUTTING_DOWN=0
  ST_SHUTTING_DOWN=""
  ST_HAS_REASONS=0
  ST_REASONS_COUNT=0
  ST_REASONS=()
  ST_READINESS_REASONS_COUNT=0
  ST_QUEUE_REASONS_COUNT=0
  ST_HAS_DB_POOL=0
  ST_DB_POOL_HAS_CONFIGURED=0
  ST_DB_POOL_HAS_WAITING=0
  ST_DB_POOL_WAITING=0
  ST_HAS_PG_LISTENER=0
  ST_PG_HAS_STARTED=0
  ST_PG_STARTED=""
  ST_PG_HAS_CONNECTED=0
  ST_PG_CONNECTED=""
  ST_HAS_WORKERS=0
  ST_WORKERS_HAS_DEGRADED=0
  ST_WORKERS_HAS_DEGRADED_WORKERS=0
  ST_WORKERS_HAS_WORKERS=0
  ST_WORKERS_DEGRADED=""
  ST_WORKERS_DEGRADED_WORKERS_COUNT=0
  ST_ANY_WORKER_DEGRADED=0
  ST_WORKERS_TICK_STUCK=0
  ST_WORKERS_TICK_OVERDUE=0
  ST_WORKERS_CONSEC_FAIL=0
  ST_HAS_QUEUES=0
  ST_QUEUES_HAS_AVAILABLE=0
  ST_QUEUES_AVAILABLE=""

  if (( JSON_LEN == 0 || JSON_LEN > JSON_MAX_BYTES )); then
    return 1
  fi

  json_skip_ws
  if (( JSON_POS >= JSON_LEN )) || [[ "${JSON_SRC:JSON_POS:1}" != "{" ]]; then
    return 1
  fi
  if ! json_parse_object '$'; then
    return 1
  fi
  json_skip_ws
  if (( JSON_POS != JSON_LEN )); then
    return 1
  fi

  # Enforce required core /api/internal/status health fields and nested object contracts.
  if (( ST_SCHEMA_INVALID != 0 || ST_HAS_OK == 0 || ST_HAS_DEGRADED == 0 || ST_HAS_SHUTTING_DOWN == 0 || ST_HAS_REASONS == 0 )); then
    return 1
  fi
  if (( ST_HAS_DB_POOL == 1 )) && (( ST_DB_POOL_HAS_CONFIGURED == 0 || ST_DB_POOL_HAS_WAITING == 0 )); then
    return 1
  fi
  if (( ST_HAS_PG_LISTENER == 1 )) && (( ST_PG_HAS_STARTED == 0 || ST_PG_HAS_CONNECTED == 0 )); then
    return 1
  fi
  if (( ST_HAS_WORKERS == 1 )) && (( ST_WORKERS_HAS_DEGRADED == 0 || ST_WORKERS_HAS_DEGRADED_WORKERS == 0 || ST_WORKERS_HAS_WORKERS == 0 )); then
    return 1
  fi
  if (( ST_HAS_QUEUES == 1 )) && (( ST_QUEUES_HAS_AVAILABLE == 0 )); then
    return 1
  fi
  # A response claiming ok=true & degraded=false while reporting non-empty failure reasons
  # or degraded workers is contradictory and must never clear an active incident.
  if [[ "$ST_OK" == "true" && "$ST_DEGRADED" == "false" && "$ST_SHUTTING_DOWN" == "false" ]] && \
     (( ST_REASONS_COUNT > 0 || ST_READINESS_REASONS_COUNT > 0 || ST_QUEUE_REASONS_COUNT > 0 || ST_WORKERS_DEGRADED_WORKERS_COUNT > 0 || ST_ANY_WORKER_DEGRADED == 1 )); then
    return 1
  fi
  return 0
}

if ! fetch_internal_status; then
  add_alert "app_unreachable"
else
  if [[ "$STATUS_HTTP_CODE" == "503" ]]; then
    add_alert "app_http_503"
  elif [[ "$STATUS_HTTP_CODE" != "200" ]]; then
    add_alert "app_http_${STATUS_HTTP_CODE}"
  fi
  if [[ ( "$STATUS_HTTP_CODE" == "404" || "$STATUS_HTTP_CODE" == "401" ) && -z "$OPS_METRICS_TOKEN" ]]; then
    echo "[ops-watchdog] Hint: /api/internal/status returned HTTP ${STATUS_HTTP_CODE} with OPS_METRICS_TOKEN unset. Configure a 32+ char OPS_METRICS_TOKEN in .env (required in Next.js 16 production)." >&2
  fi

  if ! parse_and_validate_status_json "$STATUS_BODY"; then
    add_alert "app_invalid_status_payload"
  else
    # Evaluate real src/app/api/internal/status/route.ts typed JSON fields.
    if (( ST_HAS_READY == 1 )) && [[ "$ST_READY" == "false" ]]; then
      add_alert "app_not_ready"
    fi
    if [[ "$ST_DEGRADED" == "true" || "$ST_OK" == "false" || "$ST_WORKERS_DEGRADED" == "true" ]] || (( ST_ANY_WORKER_DEGRADED == 1 || ST_WORKERS_DEGRADED_WORKERS_COUNT > 0 )); then
      add_alert "app_degraded"
    fi
    if [[ "$ST_SHUTTING_DOWN" == "true" ]]; then
      add_alert "app_shutting_down"
    fi
    if (( ST_HAS_PG_LISTENER == 1 )) && [[ "$ST_PG_STARTED" == "true" && "$ST_PG_CONNECTED" == "false" ]]; then
      add_alert "pg_listener_disconnected"
    fi
    if (( ST_DB_POOL_WAITING == 1 )); then
      add_alert "db_pool_waiting"
    fi
    if (( ST_WORKERS_TICK_STUCK == 1 )); then
      add_alert "worker_tick_stuck"
    fi
    if (( ST_WORKERS_TICK_OVERDUE == 1 )); then
      add_alert "worker_tick_overdue"
    fi
    if (( ST_WORKERS_CONSEC_FAIL == 1 )); then
      add_alert "worker_consecutive_failures"
    fi
    if (( ST_HAS_QUEUES == 1 )) && [[ "$ST_QUEUES_AVAILABLE" == "false" ]]; then
      add_alert "queues_unavailable"
    fi
    for token in "${ST_REASONS[@]+"${ST_REASONS[@]}"}"; do
      if [[ "$token" =~ ^[a-zA-Z0-9_.:-]{1,64}$ ]]; then
        add_alert "reason:${token}"
        if [[ "$token" == queue_backlog:* ]]; then
          add_alert "queue_backlog"
        elif [[ "$token" == "queues_unavailable" ]]; then
          add_alert "queues_unavailable"
        elif [[ "$token" == "tick_stuck" || "$token" == *:tick_stuck ]]; then
          add_alert "worker_tick_stuck"
        elif [[ "$token" == "tick_overdue" || "$token" == *:tick_overdue ]]; then
          add_alert "worker_tick_overdue"
        fi
      fi
    done
  fi
fi

# 2. Evaluate backup Prometheus textfile telemetry ($BACKUP_DIR/.backup-status.prom)
# and bounded, read-only .hold backup count/age warnings (never exposing filenames/contents
# and never auto-deleting .hold markers).
BACKUP_AGE_SECONDS=-1
BACKUP_EXIT_CODE=-1
BACKUP_LOCK_BLOCKED=0
BACKUP_HOLD_COUNT=0
BACKUP_HOLD_OLDEST_AGE_SECONDS=-1
BACKUP_HOLD_SCAN_CAPPED=0
BACKUP_HOLD_STAT_FAILED=0

get_file_mtime_epoch() {
  local target="$1" out=""
  if command -v stat >/dev/null 2>&1; then
    if out="$(stat -c %Y -- "$target" 2>/dev/null)" && [[ "$out" =~ ^[0-9]+$ ]]; then
      printf '%s' "$out"
      return 0
    fi
    if out="$(stat -f %m -- "$target" 2>/dev/null)" && [[ "$out" =~ ^[0-9]+$ ]]; then
      printf '%s' "$out"
      return 0
    fi
  fi
  return 1
}

if [[ "$OPS_CHECK_BACKUP" != "0" ]]; then
  STATUS_PROM="$BACKUP_DIR/.backup-status.prom"
  if [[ ! -f "$STATUS_PROM" || ! -r "$STATUS_PROM" ]]; then
    add_alert "backup_status_missing"
  else
    last_success=0
    found_exit=0
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      if [[ "$line" =~ ^shbs_backup_last_success_timestamp_seconds[[:space:]]+([0-9]+)$ ]]; then
        last_success="${BASH_REMATCH[1]}"
      elif [[ "$line" =~ ^shbs_backup_last_exit_code[[:space:]]+([0-9]+)$ ]]; then
        BACKUP_EXIT_CODE="${BASH_REMATCH[1]}"
        found_exit=1
      elif [[ "$line" =~ ^shbs_backup_lock_blocked[[:space:]]+([0-9]+)$ ]]; then
        BACKUP_LOCK_BLOCKED="${BASH_REMATCH[1]}"
      fi
    done < "$STATUS_PROM"

    BACKUP_LOCK_BLOCKED=$(( 10#$BACKUP_LOCK_BLOCKED ))
    if (( BACKUP_LOCK_BLOCKED == 1 )); then
      add_alert "backup_lock_blocked"
    fi
    if (( found_exit == 1 )); then
      BACKUP_EXIT_CODE=$(( 10#$BACKUP_EXIT_CODE ))
      if (( BACKUP_EXIT_CODE != 0 )); then
        add_alert "backup_last_run_failed"
      fi
    fi
    if (( 10#$last_success <= 0 )); then
      BACKUP_AGE_SECONDS=-1
      add_alert "backup_stale"
    else
      BACKUP_AGE_SECONDS=$(( 10#$NOW_EPOCH - 10#$last_success ))
      if (( BACKUP_AGE_SECONDS < 0 )); then
        BACKUP_AGE_SECONDS=0
      fi
      if (( BACKUP_AGE_SECONDS > 10#$OPS_BACKUP_MAX_AGE_SECONDS )); then
        add_alert "backup_stale"
      fi
    fi
  fi

  if [[ ! -d "$BACKUP_DIR" || ! -r "$BACKUP_DIR" ]]; then
    add_alert "backup_hold_scan_failed"
  elif ! command -v find >/dev/null 2>&1; then
    add_alert "backup_hold_scan_unavailable"
  else
    resolved_backup_dir=""
    if resolved_backup_dir="$(cd -- "$BACKUP_DIR" 2>/dev/null && pwd -P)" && [[ -n "$resolved_backup_dir" ]]; then
      find_dir="$resolved_backup_dir"
    else
      find_dir="$BACKUP_DIR"
    fi
    if [[ "$find_dir" == -* ]]; then
      find_dir="./${find_dir}"
    fi

    hold_scanned=0
    hold_limit=$(( 10#$OPS_BACKUP_HOLD_SCAN_LIMIT ))
    scan_hold_entry() {
      local entry="$1" hold_mtime="" hold_age=0
      if (( hold_scanned >= hold_limit )); then
        BACKUP_HOLD_SCAN_CAPPED=1
        return 1
      fi
      hold_scanned=$(( hold_scanned + 1 ))
      # Skip symlinks (including dangling symlinks) and disappeared/non-regular entries
      # without aborting the rest of the scan.
      if [[ -L "$entry" || ! -f "$entry" ]]; then
        return 0
      fi
      BACKUP_HOLD_COUNT=$(( BACKUP_HOLD_COUNT + 1 ))
      if hold_mtime="$(get_file_mtime_epoch "$entry")"; then
        hold_age=$(( 10#$NOW_EPOCH - 10#$hold_mtime ))
        if (( hold_age < 0 )); then
          hold_age=0
        fi
        if (( BACKUP_HOLD_OLDEST_AGE_SECONDS < 0 || hold_age > BACKUP_HOLD_OLDEST_AGE_SECONDS )); then
          BACKUP_HOLD_OLDEST_AGE_SECONDS="$hold_age"
        fi
      elif [[ -f "$entry" && ! -L "$entry" ]]; then
        # Regular hold is still present, but its timestamp could not be read;
        # fail closed so an active stale-hold alert is never silently cleared.
        BACKUP_HOLD_STAT_FAILED=1
      fi
      return 0
    }

    # Stream NUL-delimited matches directly with `find -H` (following a symlinked
    # BACKUP_DIR starting directory while never following individual symlink entries)
    # and capture find's exit code so enumeration failures never silently clear alerts.
    find_rc=0
    exec {hold_fd}< <(find -H "$find_dir" -maxdepth 1 -mindepth 1 -name '*.hold' -print0 2>/dev/null)
    find_pid=$!
    while IFS= read -r -d '' -u "$hold_fd" hold_file; do
      if ! scan_hold_entry "$hold_file"; then
        break
      fi
    done
    exec {hold_fd}<&-
    wait "$find_pid" 2>/dev/null || find_rc=$?

    if (( BACKUP_HOLD_SCAN_CAPPED == 1 )); then
      add_alert "backup_hold_scan_truncated"
      add_alert "backup_hold_count_high"
    else
      if (( find_rc != 0 )); then
        add_alert "backup_hold_scan_failed"
      fi
      if (( BACKUP_HOLD_COUNT > 10#$OPS_BACKUP_HOLD_MAX_COUNT )); then
        add_alert "backup_hold_count_high"
      fi
    fi
    if (( BACKUP_HOLD_STAT_FAILED == 1 )); then
      add_alert "backup_hold_scan_failed"
    fi
    if (( BACKUP_HOLD_OLDEST_AGE_SECONDS >= 0 && BACKUP_HOLD_OLDEST_AGE_SECONDS > 10#$OPS_BACKUP_HOLD_MAX_AGE_SECONDS )); then
      add_alert "backup_hold_stale"
    fi
  fi
fi

# 2b. Evaluate optional restore-rehearsal Prometheus telemetry (.restore-rehearsal-status.prom).
RESTORE_PROM="$BACKUP_DIR/.restore-rehearsal-status.prom"
if [[ "$OPS_CHECK_RESTORE_REHEARSAL" == "1" ]] || [[ "$OPS_CHECK_RESTORE_REHEARSAL" == "auto" && -f "$RESTORE_PROM" ]]; then
  if [[ ! -f "$RESTORE_PROM" || ! -r "$RESTORE_PROM" ]]; then
    add_alert "restore_rehearsal_status_missing"
  else
    rr_last_success=0
    rr_exit_code=-1
    found_rr_exit=0
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      if [[ "$line" =~ ^shbs_restore_rehearsal_last_success_timestamp_seconds[[:space:]]+([0-9]+)$ ]]; then
        rr_last_success="${BASH_REMATCH[1]}"
      elif [[ "$line" =~ ^shbs_restore_rehearsal_last_exit_code[[:space:]]+([0-9]+)$ ]]; then
        rr_exit_code="${BASH_REMATCH[1]}"
        found_rr_exit=1
      fi
    done < "$RESTORE_PROM"
    if (( found_rr_exit == 1 && 10#$rr_exit_code > 0 )); then
      add_alert "restore_rehearsal_failed"
    fi
    if (( 10#$rr_last_success <= 0 )) || (( 10#$NOW_EPOCH - 10#$rr_last_success > 10#$OPS_RESTORE_REHEARSAL_MAX_AGE_SECONDS )); then
      add_alert "restore_rehearsal_stale"
    fi
  fi
fi

# 2c. Monitor disk & inode headroom continuously (when df is available).
if [[ "$OPS_CHECK_DISK" != "0" ]] && command -v df >/dev/null 2>&1; then
  check_fs_usage() {
    local dir="$1" df_out pct
    [[ -d "$dir" ]] || return 0
    if (( 10#$OPS_DISK_WARN_PCT > 0 )); then
      df_out="$(df -Pk -- "$dir" 2>/dev/null | awk 'NR==2 { gsub(/%/, "", $5); print $5 }')" || df_out=""
      if [[ "$df_out" =~ ^[0-9]+$ ]] && (( 10#$df_out >= 10#$OPS_DISK_WARN_PCT )); then
        add_alert "disk_space_low"
      fi
    fi
    if (( 10#$OPS_INODE_WARN_PCT > 0 )); then
      df_out="$(df -Pi -- "$dir" 2>/dev/null | awk 'NR==2 { gsub(/%/, "", $5); print $5 }')" || df_out=""
      if [[ "$df_out" =~ ^[0-9]+$ ]] && (( 10#$df_out >= 10#$OPS_INODE_WARN_PCT )); then
        add_alert "disk_inodes_low"
      fi
    fi
  }
  check_fs_usage "$PROJECT_DIR"
  if [[ "$BACKUP_DIR" != "$PROJECT_DIR" && -d "$BACKUP_DIR" ]]; then
    check_fs_usage "$BACKUP_DIR"
  fi
fi

# 2d. Detect stale fail-closed deploy/backup locks (alert-only; never auto-removes locks).
if [[ "$OPS_CHECK_LOCKS" != "0" ]]; then
  if [[ -e "$DEPLOY_LOCK_DIR" || -L "$DEPLOY_LOCK_DIR" ]] && (( 10#$OPS_DEPLOY_LOCK_MAX_AGE_SECONDS > 0 )); then
    lock_mtime="$(get_file_mtime_epoch "$DEPLOY_LOCK_DIR" || true)"
    if [[ -n "$lock_mtime" ]] && (( 10#$NOW_EPOCH - 10#$lock_mtime >= 10#$OPS_DEPLOY_LOCK_MAX_AGE_SECONDS )); then
      add_alert "deploy_lock_stale"
    fi
  fi
  if [[ -e "$BACKUP_LOCK_DIR" || -L "$BACKUP_LOCK_DIR" ]] && (( 10#$OPS_BACKUP_LOCK_MAX_AGE_SECONDS > 0 )); then
    lock_mtime="$(get_file_mtime_epoch "$BACKUP_LOCK_DIR" || true)"
    if [[ -n "$lock_mtime" ]] && (( 10#$NOW_EPOCH - 10#$lock_mtime >= 10#$OPS_BACKUP_LOCK_MAX_AGE_SECONDS )); then
      add_alert "backup_lock_stale"
    fi
  fi
fi

# 2e. Optional blue/green Caddy split-brain & dual-slot container checks (skip during active deploy).
if [[ "$OPS_CHECK_CADDY_SPLIT_BRAIN" == "1" && -f "$UPSTREAM_CADDY" && ! -e "$DEPLOY_LOCK_DIR" ]]; then
  file_slot="$(detect_compose_target)"
  caddy_json=""
  caddy_rc=0
  local_caddy_cmd=(docker compose -f "$PROJECT_DIR/docker-compose.yml" -f "$PROJECT_DIR/docker-compose.bluegreen.yml" exec -T caddy wget -qO- -T 5 http://127.0.0.1:2019/config/apps/http)
  if command -v timeout >/dev/null 2>&1; then
    local_caddy_cmd=(timeout "$OPS_COMPOSE_EXEC_TIMEOUT_SECONDS" "${local_caddy_cmd[@]}")
  fi
  caddy_json="$("${local_caddy_cmd[@]}" 2>/dev/null)" || caddy_rc=$?
  if (( caddy_rc != 0 )) || [[ -z "$caddy_json" ]]; then
    add_alert "caddy_admin_unreachable"
  else
    flat_caddy="${caddy_json//$'\r'/ }"
    flat_caddy="${flat_caddy//$'\n'/ }"
    live_match=""
    for c_slot in app app-blue app-green; do
      c_re="\"dial\"[[:space:]]*:[[:space:]]*\"${c_slot}:3000\""
      if [[ "$flat_caddy" =~ $c_re ]]; then
        live_match="${live_match:+${live_match},}${c_slot}"
      fi
    done
    if [[ -z "$live_match" || "$live_match" != "$file_slot" ]]; then
      add_alert "caddy_split_brain"
    fi
  fi
fi

if [[ "$OPS_CHECK_CONTAINERS" == "1" && ! -e "$DEPLOY_LOCK_DIR" ]]; then
  bg_running=""
  if [[ -f "$UPSTREAM_CADDY" ]]; then
    ps_rc=0
    local_ps_cmd=(docker compose -f "$PROJECT_DIR/docker-compose.yml" -f "$PROJECT_DIR/docker-compose.bluegreen.yml" ps --status running --services)
    if command -v timeout >/dev/null 2>&1; then
      local_ps_cmd=(timeout "$OPS_COMPOSE_EXEC_TIMEOUT_SECONDS" "${local_ps_cmd[@]}")
    fi
    bg_running="$("${local_ps_cmd[@]}" 2>/dev/null)" || ps_rc=$?
    if (( ps_rc != 0 )); then
      add_alert "container_check_failed"
    else
      has_bg_blue=0
      has_bg_green=0
      while IFS= read -r svc; do
        svc="${svc%$'\r'}"
        [[ "$svc" == "app-blue" ]] && has_bg_blue=1
        [[ "$svc" == "app-green" ]] && has_bg_green=1
      done <<< "$bg_running"
      if (( has_bg_blue == 1 && has_bg_green == 1 )); then
        add_alert "dual_app_slots_running"
      fi
    fi
  fi
fi

# 3. Deterministically sort active alerts (pure Bash insertion sort) and build signature + JSON array.
n="${#ALERTS[@]}"
for (( i = 1; i < n; i++ )); do
  key="${ALERTS[i]}"
  j=$(( i - 1 ))
  while (( j >= 0 )) && [[ "${ALERTS[j]}" > "$key" ]]; do
    ALERTS[j + 1]="${ALERTS[j]}"
    j=$(( j - 1 ))
  done
  ALERTS[j + 1]="$key"
done

SIGNATURE=""
ALERTS_JSON=""
for alert in "${ALERTS[@]+"${ALERTS[@]}"}"; do
  if [[ -n "$SIGNATURE" ]]; then
    SIGNATURE="${SIGNATURE},${alert}"
    ALERTS_JSON="${ALERTS_JSON},\"${alert}\""
  else
    SIGNATURE="$alert"
    ALERTS_JSON="\"${alert}\""
  fi
done

# 4. Read deduplication state.
PREV_SIGNATURE=""
PREV_SENT_EPOCH=0
if [[ -f "$OPS_WATCHDOG_STATE_FILE" && -r "$OPS_WATCHDOG_STATE_FILE" ]]; then
  {
    IFS= read -r PREV_SIGNATURE || true
    IFS= read -r PREV_SENT_EPOCH || true
  } < "$OPS_WATCHDOG_STATE_FILE"
  PREV_SIGNATURE="${PREV_SIGNATURE%$'\r'}"
  PREV_SENT_EPOCH="${PREV_SENT_EPOCH%$'\r'}"
  if [[ ! "$PREV_SENT_EPOCH" =~ ^[0-9]+$ ]]; then
    PREV_SENT_EPOCH=0
  fi
fi

write_state() {
  local sig="$1" sent_epoch="$2"
  local state_dir tmp
  state_dir="$(dirname -- "$OPS_WATCHDOG_STATE_FILE")"
  mkdir -p -m 700 -- "$state_dir"
  tmp="${OPS_WATCHDOG_STATE_FILE}.tmp.$$"
  printf '%s\n%s\n' "$sig" "$sent_epoch" > "$tmp"
  mv -f -- "$tmp" "$OPS_WATCHDOG_STATE_FILE"
}

emit_webhook() {
  local status_label="$1"
  local payload attempt http_code curl_rc
  payload="{\"service\":\"shbs-peer-tutoring\",\"status\":\"${status_label}\",\"timestamp\":${NOW_EPOCH},\"alerts\":[${ALERTS_JSON}],\"backup_age_seconds\":${BACKUP_AGE_SECONDS},\"backup_exit_code\":${BACKUP_EXIT_CODE},\"backup_lock_blocked\":${BACKUP_LOCK_BLOCKED},\"backup_hold_count\":${BACKUP_HOLD_COUNT},\"backup_hold_oldest_age_seconds\":${BACKUP_HOLD_OLDEST_AGE_SECONDS}}"
  if [[ -z "$OPS_ALERT_WEBHOOK_URL" ]]; then
    return 0
  fi
  if ! command -v curl >/dev/null 2>&1; then
    echo "[ops-watchdog] Warning: OPS_ALERT_WEBHOOK_URL is set but curl is not installed." >&2
    return 1
  fi
  local escaped_url="${OPS_ALERT_WEBHOOK_URL//\\/\\\\}"
  escaped_url="${escaped_url//\"/\\\"}"
  for (( attempt = 1; attempt <= OPS_WEBHOOK_RETRIES; attempt++ )); do
    http_code=""
    curl_rc=0
    # Pass webhook URL via curl stdin (-K -) so secret webhook tokens never appear on argv.
    http_code="$(
      printf 'url = "%s"\n' "$escaped_url" |
        curl -sS --max-time 10 -o /dev/null -w '%{http_code}' -X POST -H "Content-Type: application/json" -d "$payload" -K - 2>/dev/null
    )" || curl_rc=$?
    http_code="${http_code%$'\r'}"
    if (( curl_rc == 0 )) && [[ "$http_code" =~ ^2[0-9][0-9]$ ]]; then
      return 0
    fi
    if (( attempt < OPS_WEBHOOK_RETRIES && 10#$OPS_WEBHOOK_RETRY_DELAY_SECONDS > 0 )); then
      sleep "$OPS_WEBHOOK_RETRY_DELAY_SECONDS" 2>/dev/null || true
    fi
  done
  echo "[ops-watchdog] Warning: failed to deliver ${status_label} webhook." >&2
  return 1
}

if (( n > 0 )); then
  echo "[ops-watchdog] UNHEALTHY alerts=${SIGNATURE}" >&2
  should_notify=0
  if [[ "$SIGNATURE" != "$PREV_SIGNATURE" ]]; then
    should_notify=1
  elif (( 10#$NOW_EPOCH - 10#$PREV_SENT_EPOCH >= 10#$OPS_ALERT_COOLDOWN_SECONDS )); then
    should_notify=1
  fi

  if (( should_notify == 1 )); then
    if emit_webhook "alert"; then
      write_state "$SIGNATURE" "$NOW_EPOCH" || true
    fi
  else
    echo "[ops-watchdog] Alert signature unchanged within cooldown (${OPS_ALERT_COOLDOWN_SECONDS}s); webhook suppressed." >&2
  fi
  exit 1
fi

if [[ -n "$PREV_SIGNATURE" ]]; then
  echo "[ops-watchdog] RECOVERED (previously: ${PREV_SIGNATURE})"
  if emit_webhook "resolved"; then
    write_state "" "$NOW_EPOCH" || true
  fi
else
  echo "[ops-watchdog] OK"
fi
exit 0
