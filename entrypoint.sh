#!/bin/sh
set -e

if [ "${SKIP_MIGRATIONS:-0}" != "1" ]; then
  echo "[entrypoint] Applying database migrations…"
  node node_modules/prisma/build/index.js migrate deploy
else
  echo "[entrypoint] Skipping database migrations (SKIP_MIGRATIONS=1)."
fi

echo "[entrypoint] Starting Next.js server…"
export NODE_OPTIONS="${NODE_OPTIONS---max-old-space-size=640}"
export MALLOC_ARENA_MAX="${MALLOC_ARENA_MAX-2}"
export NEXT_MANUAL_SIG_HANDLE="${NEXT_MANUAL_SIG_HANDLE-1}"
exec node server.js
