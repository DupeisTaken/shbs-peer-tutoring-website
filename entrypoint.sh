#!/bin/sh
set -e

echo "[entrypoint] Applying database migrations…"
node node_modules/prisma/build/index.js migrate deploy

echo "[entrypoint] Starting Next.js server…"
export NEXT_MANUAL_SIG_HANDLE="${NEXT_MANUAL_SIG_HANDLE-1}"
exec node server.js
