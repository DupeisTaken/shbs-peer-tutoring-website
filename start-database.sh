#!/usr/bin/env bash
# Use this script to start a docker container for a local development database
set -euo pipefail

# TO RUN ON WINDOWS:
# 1. Install WSL (Windows Subsystem for Linux) - https://learn.microsoft.com/en-us/windows/wsl/install
# 2. Install Docker Desktop or Podman Deskop
# - Docker Desktop for Windows - https://docs.docker.com/docker-for-windows/install/
# - Podman Desktop - https://podman.io/getting-started/installation
# 3. Open WSL - `wsl`
# 4. Run this script - `bash start-database.sh`

# On Linux and macOS you can run this script with `bash start-database.sh`

# Safely load DATABASE_URL (and optional DB_BIND_ADDRESS) from .env without shell execution.
parse_env_file() {
  local file="$1" line key raw value
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*($|#) ]] && continue
    if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?(DATABASE_URL|DB_BIND_ADDRESS)=(.*)$ ]]; then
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
        value="${raw%%[[:space:]]#*}"
        value="${value%"${value##*[![:space:]]}"}"
      fi
      if [[ "$key" == "DB_BIND_ADDRESS" && -n "${DB_BIND_ADDRESS:-}" ]]; then
        continue
      fi
      printf -v "$key" '%s' "$value"
    fi
  done < "$file"
}

if [[ ! -f .env ]]; then
  echo ".env file not found." >&2
  exit 1
fi
parse_env_file .env

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "DATABASE_URL is not set in .env." >&2
  exit 1
fi

# Parse postgresql://user:password@host:port/dbname[?query] safely without splitting
# on query parameters or special characters (such as ':' or '@') in the password.
DB_URL_NO_SCHEME="${DATABASE_URL#*://}"
if [[ "$DB_URL_NO_SCHEME" == "$DATABASE_URL" || "$DB_URL_NO_SCHEME" != */* ]]; then
  echo "DATABASE_URL must be a valid PostgreSQL connection URL." >&2
  exit 1
fi
DB_AUTHORITY="${DB_URL_NO_SCHEME%%/*}"
DB_PATH_AND_QUERY="${DB_URL_NO_SCHEME#*/}"
DB_NAME="${DB_PATH_AND_QUERY%%\?*}"
DB_NAME="${DB_NAME%%#*}"
if [[ "$DB_AUTHORITY" != *@* ]]; then
  echo "DATABASE_URL must include credentials and host." >&2
  exit 1
fi
DB_USERINFO="${DB_AUTHORITY%@*}"
DB_HOSTPORT="${DB_AUTHORITY##*@}"
if [[ "$DB_USERINFO" == *:* ]]; then
  DB_USER="${DB_USERINFO%%:*}"
  DB_PASSWORD="${DB_USERINFO#*:}"
else
  DB_USER="$DB_USERINFO"
  DB_PASSWORD=""
fi
DB_USER="${DB_USER:-postgres}"
if [[ "$DB_HOSTPORT" == *:* ]]; then
  DB_PORT="${DB_HOSTPORT##*:}"
else
  DB_PORT="5432"
fi
if [[ -z "$DB_NAME" || ! "$DB_PORT" =~ ^[1-9][0-9]*$ ]] || (( DB_PORT > 65535 )); then
  echo "DATABASE_URL must include a valid database name and numeric port." >&2
  exit 1
fi
DB_CONTAINER_NAME="$DB_NAME-postgres"

# Publishing without a host IP exposes PostgreSQL on every host interface.
# Remote access must be an explicit, reviewed choice, independent of DATABASE_URL.
DB_BIND_ADDRESS="${DB_BIND_ADDRESS:-127.0.0.1}"
if ! [[ "$DB_BIND_ADDRESS" =~ ^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$ ]] ||
  (( BASH_REMATCH[1] > 255 || BASH_REMATCH[2] > 255 || BASH_REMATCH[3] > 255 || BASH_REMATCH[4] > 255 )); then
  echo "DB_BIND_ADDRESS must be a literal IPv4 address (default: 127.0.0.1)." >&2
  exit 1
fi
if [[ "$DB_BIND_ADDRESS" != 127.* ]]; then
  echo "Warning: PostgreSQL will be published on $DB_BIND_ADDRESS; review network access and authentication."
fi

# determine which container engine to use
DOCKER_CMD=""
if command -v docker >/dev/null 2>&1; then
  DOCKER_CMD="docker"
elif command -v podman >/dev/null 2>&1; then
  DOCKER_CMD="podman"
else
  echo -e "Docker or Podman is not installed. Please install docker or podman and try again.\nDocker install guide: https://docs.docker.com/engine/install/\nPodman install guide: https://podman.io/getting-started/installation" >&2
  exit 1
fi

if ! "$DOCKER_CMD" info > /dev/null 2>&1; then
  echo "$DOCKER_CMD daemon is not running. Please start $DOCKER_CMD and try again." >&2
  exit 1
fi

# A restart cannot change a container's publishing configuration. Refuse old broad
# bindings rather than silently reusing them or deleting a developer's database.
EXISTING_CONTAINER=$("$DOCKER_CMD" ps -a -q -f "name=^/?${DB_CONTAINER_NAME}$") || exit 1
if [[ -n "$EXISTING_CONTAINER" ]]; then
  EXISTING_BINDINGS=$("$DOCKER_CMD" inspect --format '{{range (index .HostConfig.PortBindings "5432/tcp")}}{{.HostIp}}:{{.HostPort}}{{"\n"}}{{end}}' "$DB_CONTAINER_NAME") || exit 1
  EXISTING_NETWORK=$("$DOCKER_CMD" inspect --format '{{.HostConfig.NetworkMode}}' "$DB_CONTAINER_NAME") || exit 1
  if [[ "$EXISTING_BINDINGS" != "$DB_BIND_ADDRESS:$DB_PORT" || "$EXISTING_NETWORK" = "host" ]]; then
    echo "Existing container '$DB_CONTAINER_NAME' does not match the requested PostgreSQL binding." >&2
    echo "Back up its data and review its mounts before recreating it; see docs/contributing/local-development.md." >&2
    exit 1
  fi
  EXISTING_RUNNING=$("$DOCKER_CMD" inspect --format '{{.State.Running}}' "$DB_CONTAINER_NAME") || exit 1
  if [[ "$EXISTING_RUNNING" = "true" ]]; then
    echo "Database container '$DB_CONTAINER_NAME' already running with the requested binding"
    exit 0
  fi
fi

if command -v nc >/dev/null 2>&1; then
  if nc -z localhost "$DB_PORT" 2>/dev/null; then
    echo "Port $DB_PORT is already in use." >&2
    exit 1
  fi
else
  echo "Warning: Unable to check if port $DB_PORT is already in use (netcat not installed)"
  read -p "Do you want to continue anyway? [y/N]: " -r REPLY
  if ! [[ $REPLY =~ ^[Yy]$ ]]; then
    echo "Aborting."
    exit 1
  fi
fi

if [[ -n "$EXISTING_CONTAINER" ]]; then
  "$DOCKER_CMD" start "$DB_CONTAINER_NAME" || exit 1
  echo "Existing database container '$DB_CONTAINER_NAME' started"
  exit 0
fi

if [[ "$DB_PASSWORD" = "password" ]]; then
  echo "You are using the default database password"
  read -p "Should we generate a random password for you? [y/N]: " -r REPLY
  if ! [[ $REPLY =~ ^[Yy]$ ]]; then
    echo "Please change the default password in the .env file and try again"
    exit 1
  fi
  # Generate a random URL-safe password
  DB_PASSWORD=$(openssl rand -base64 12 | tr '+/' '-_')
  if [[ "$(uname)" == "Darwin" ]]; then
    # macOS requires an empty string to be passed with the `i` flag
    sed -i '' "s#:password@#:$DB_PASSWORD@#" .env
  else
    sed -i "s#:password@#:$DB_PASSWORD@#" .env
  fi
fi

POSTGRES_USER="$DB_USER" \
POSTGRES_PASSWORD="$DB_PASSWORD" \
POSTGRES_DB="$DB_NAME" \
"$DOCKER_CMD" run -d \
  --name "$DB_CONTAINER_NAME" \
  -e POSTGRES_USER \
  -e POSTGRES_PASSWORD \
  -e POSTGRES_DB \
  -p "$DB_BIND_ADDRESS:$DB_PORT:5432" \
  docker.io/postgres:16-alpine && echo "Database container '$DB_CONTAINER_NAME' was successfully created"
