#!/bin/sh
set -e

if [ "${SKIP_MIGRATIONS:-0}" != "1" ]; then
  echo "[entrypoint] Applying database migrations…"
  _migrate_rc=0
  (
    _defaults="-c lock_timeout=5000 -c statement_timeout=60000 -c idle_in_transaction_session_timeout=30000"
    export PRISMA_MIGRATE_PGOPTIONS="${_defaults}${PRISMA_MIGRATE_PGOPTIONS:+ ${PRISMA_MIGRATE_PGOPTIONS}}"
    export PRISMA_MIGRATE_APPLICATION_NAME="${PRISMA_MIGRATE_APPLICATION_NAME:-shbs-prisma-migrate}"
    node node_modules/prisma/build/index.js migrate deploy
  ) || _migrate_rc=$?
  if [ "$_migrate_rc" -ne 0 ]; then
    echo "[entrypoint] ERROR: Prisma database migration failed (exit code ${_migrate_rc})." >&2
    echo "[entrypoint] Operator recovery steps:" >&2
    echo "[entrypoint]   1. Inspect the migration error above (lock/statement timeout vs SQL error)." >&2
    echo "[entrypoint]   2. Check migration state from host checkout: docker compose run --rm -T --no-deps --entrypoint node -e SKIP_MIGRATIONS=1 app --input-type=module - < scripts/check-migration-state.mjs" >&2
    echo "[entrypoint]   3. If a migration failed mid-way, inspect public.\"_prisma_migrations\" and resolve with \`prisma migrate resolve --rolled-back <name>\` or \`--applied <name>\` after verifying database state." >&2
    echo "[entrypoint]   4. If a lock timeout occurred under load, retry once traffic subsides or temporarily override PRISMA_MIGRATE_PGOPTIONS (e.g. -c lock_timeout=15000)." >&2
    exit "$_migrate_rc"
  fi
else
  echo "[entrypoint] Skipping database migrations (SKIP_MIGRATIONS=1)."
fi

echo "[entrypoint] Starting Next.js server…"
export NODE_OPTIONS="${NODE_OPTIONS---max-old-space-size=640}"
export NEXT_MANUAL_SIG_HANDLE="${NEXT_MANUAL_SIG_HANDLE-1}"
exec node server.js
