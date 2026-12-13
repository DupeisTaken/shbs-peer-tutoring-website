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
    if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?(BACKUP_DIR|OPS_[A-Z0-9_]+)=(.*)$ ]]; then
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
  parse_env_file .env
fi

BACKUP_DIR="${BACKUP_DIR:-$PROJECT_DIR/backups}"
OPS_STATUS_URL="${OPS_STATUS_URL:-}"
OPS_METRICS_TOKEN="${OPS_METRICS_TOKEN:-}"
OPS_ALERT_WEBHOOK_URL="${OPS_ALERT_WEBHOOK_URL:-}"
OPS_BACKUP_MAX_AGE_SECONDS="${OPS_BACKUP_MAX_AGE_SECONDS:-93600}" # 26 hours
OPS_ALERT_COOLDOWN_SECONDS="${OPS_ALERT_COOLDOWN_SECONDS:-1800}"  # 30 minutes
OPS_STATUS_TIMEOUT_SECONDS="${OPS_STATUS_TIMEOUT_SECONDS:-10}"
OPS_COMPOSE_EXEC_TIMEOUT_SECONDS="${OPS_COMPOSE_EXEC_TIMEOUT_SECONDS:-15}"
OPS_CHECK_BACKUP="${OPS_CHECK_BACKUP:-1}"
OPS_WATCHDOG_STATE_FILE="${OPS_WATCHDOG_STATE_FILE:-$BACKUP_DIR/.ops-watchdog-state}"
UPSTREAM_CADDY="$PROJECT_DIR/.caddy-state/upstream.caddy"
LEGACY_UPSTREAM_CONF="$PROJECT_DIR/.caddy-upstream.conf"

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
validate_non_negative_int "OPS_ALERT_COOLDOWN_SECONDS" "$OPS_ALERT_COOLDOWN_SECONDS"
validate_positive_int "OPS_STATUS_TIMEOUT_SECONDS" "$OPS_STATUS_TIMEOUT_SECONDS"
validate_positive_int "OPS_COMPOSE_EXEC_TIMEOUT_SECONDS" "$OPS_COMPOSE_EXEC_TIMEOUT_SECONDS"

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
  local file line
  for file in "$UPSTREAM_CADDY" "$LEGACY_UPSTREAM_CONF"; do
    if [[ -f "$file" && -r "$file" ]]; then
      while IFS= read -r line || [[ -n "$line" ]]; do
        line="${line%$'\r'}"
        if [[ "$line" =~ (app-blue|app-green) ]]; then
          printf '%s' "${BASH_REMATCH[1]}"
          return 0
        fi
      done < "$file"
    fi
  done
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

if ! fetch_internal_status; then
  add_alert "app_unreachable"
else
  if [[ "$STATUS_HTTP_CODE" == "503" ]]; then
    add_alert "app_http_503"
  elif [[ "$STATUS_HTTP_CODE" != "200" ]]; then
    add_alert "app_http_${STATUS_HTTP_CODE}"
  fi

  # Collapse whitespace/newlines for reliable pattern evaluation without jq/host node.
  FLAT_BODY="${STATUS_BODY//$'\r'/ }"
  FLAT_BODY="${FLAT_BODY//$'\n'/ }"

  if [[ ! "$FLAT_BODY" =~ ^[[:space:]]*\{.*\}[[:space:]]*$ ]]; then
    add_alert "app_invalid_status_payload"
  else
    # Match real src/app/api/internal/status/route.ts JSON schema fields.
    if [[ "$FLAT_BODY" =~ \"ready\"[[:space:]]*:[[:space:]]*false ]]; then
      add_alert "app_not_ready"
    fi
    if [[ "$FLAT_BODY" =~ \"degraded\"[[:space:]]*:[[:space:]]*true ]] || [[ "$FLAT_BODY" =~ \"ok\"[[:space:]]*:[[:space:]]*false ]]; then
      add_alert "app_degraded"
    fi
    if [[ "$FLAT_BODY" =~ \"shuttingDown\"[[:space:]]*:[[:space:]]*true ]]; then
      add_alert "app_shutting_down"
    fi
    if [[ "$FLAT_BODY" =~ \"pgListener\"[[:space:]]*:[[:space:]]*\{[^}]*\"started\"[[:space:]]*:[[:space:]]*true[^}]*\"connected\"[[:space:]]*:[[:space:]]*false ]] || \
       [[ "$FLAT_BODY" =~ \"pgListener\"[[:space:]]*:[[:space:]]*\{[^}]*\"connected\"[[:space:]]*:[[:space:]]*false[^}]*\"started\"[[:space:]]*:[[:space:]]*true ]]; then
      add_alert "pg_listener_disconnected"
    fi
    if [[ "$FLAT_BODY" =~ \"dbPool\"[[:space:]]*:[[:space:]]*\{[^}]*\"waiting\"[[:space:]]*:[[:space:]]*[1-9][0-9]* ]]; then
      add_alert "db_pool_waiting"
    fi
    if [[ "$FLAT_BODY" =~ \"tick_stuck\" ]]; then
      add_alert "worker_tick_stuck"
    fi
    if [[ "$FLAT_BODY" =~ \"tick_overdue\" ]]; then
      add_alert "worker_tick_overdue"
    fi
    # Match DEGRADED_CONSECUTIVE_FAILURES = 3 from src/server/observability/worker-monitor.ts.
    if [[ "$FLAT_BODY" =~ \"consecutiveFailures\"[[:space:]]*:[[:space:]]*([3-9]|[1-9][0-9]+)([^0-9]|$) ]]; then
      add_alert "worker_consecutive_failures"
    fi
    if [[ "$FLAT_BODY" =~ \"queues\"[[:space:]]*:[[:space:]]*\{[^}]*\"available\"[[:space:]]*:[[:space:]]*false ]]; then
      add_alert "queues_unavailable"
    fi
    # Extract sanitized safe reason codes from "reasons": [...].
    if [[ "$FLAT_BODY" =~ \"reasons\"[[:space:]]*:[[:space:]]*\[([^]]*)\] ]]; then
      reasons_raw="${BASH_REMATCH[1]}"
      while [[ "$reasons_raw" =~ \"([^\"]*)\"(.*) ]]; do
        token="${BASH_REMATCH[1]}"
        reasons_raw="${BASH_REMATCH[2]}"
        if [[ "$token" =~ ^[a-zA-Z0-9_.:-]{1,64}$ ]]; then
          add_alert "reason:${token}"
          if [[ "$token" == queue_backlog:* ]]; then
            add_alert "queue_backlog"
          elif [[ "$token" == "queues_unavailable" ]]; then
            add_alert "queues_unavailable"
          fi
        fi
      done
    fi
  fi
fi

# 2. Evaluate backup Prometheus textfile telemetry ($BACKUP_DIR/.backup-status.prom).
BACKUP_AGE_SECONDS=-1
BACKUP_EXIT_CODE=-1
BACKUP_LOCK_BLOCKED=0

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
  local payload
  payload="{\"service\":\"shbs-peer-tutoring\",\"status\":\"${status_label}\",\"timestamp\":${NOW_EPOCH},\"alerts\":[${ALERTS_JSON}],\"backup_age_seconds\":${BACKUP_AGE_SECONDS},\"backup_exit_code\":${BACKUP_EXIT_CODE},\"backup_lock_blocked\":${BACKUP_LOCK_BLOCKED}}"
  if [[ -z "$OPS_ALERT_WEBHOOK_URL" ]]; then
    return 0
  fi
  if ! command -v curl >/dev/null 2>&1; then
    echo "[ops-watchdog] Warning: OPS_ALERT_WEBHOOK_URL is set but curl is not installed." >&2
    return 1
  fi
  if ! curl -fsS --max-time 10 -X POST -H "Content-Type: application/json" -d "$payload" -- "$OPS_ALERT_WEBHOOK_URL" >/dev/null 2>&1; then
    echo "[ops-watchdog] Warning: failed to deliver ${status_label} webhook." >&2
    return 1
  fi
  return 0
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
