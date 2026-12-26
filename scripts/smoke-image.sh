#!/usr/bin/env bash
# CI acceptance gate: exercise the shipped image against an empty, disposable PostgreSQL DB.
set -euo pipefail
image="${1:?Pass the built image tag}"
: "${DATABASE_URL:?Set DATABASE_URL to an empty test database}"
case "$DATABASE_URL" in */shbs_boot_test) ;; *) echo 'Use the isolated shbs_boot_test database.' >&2; exit 1;; esac
name="shbs-smoke-${RANDOM}-$$"
health_file="$(mktemp)"
status_file="$(mktemp)"
reconciliation_file="$(mktemp)"
recovery_file="$(mktemp)"
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  rm -f "$health_file" "$status_file" "$reconciliation_file" "$recovery_file"
}
trap cleanup EXIT
# Synthetic server-only sentinels must never appear in HTML, React payloads or client JS.
export SMTP_PASSWORD='smoke-private-smtp-sentinel'
export EMAIL_FROM='smoke-private-sender@example.test'
export EMAIL_FROM_NAME='Smoke Private Mail Sender'
export OPS_METRICS_TOKEN='smoke-internal-ops-metrics-token-32chars'
export TEST_BASE_URL='http://127.0.0.1:3100'
# Public exports must encode the configured HTTPS origin, never the test host.
export AUTH_URL='https://tutoring.example.test'
# The first boot has no branding overrides, including no build-time public env values.
unset APP_TITLE TEAM_TITLE ORG_NAME SUPPORT_EMAIL PROGRAM_TERM_LABEL
start_app() {
  docker run --detach --network host --name "$name" \
    --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m \
    -e DATABASE_URL -e AUTH_SECRET -e AUTH_TRUST_HOST=true \
    -e SMTP_PASSWORD -e EMAIL_FROM -e EMAIL_FROM_NAME -e OPS_METRICS_TOKEN \
    -e APP_TITLE -e TEAM_TITLE -e ORG_NAME -e SUPPORT_EMAIL -e PROGRAM_TERM_LABEL \
    -e AUTH_URL -e PORT=3100 "$image" >/dev/null
  local ready=false
  local deadline=$((SECONDS + 120))
  while true; do
    if curl --fail --silent --max-time 5 "$TEST_BASE_URL/api/trpc/health" > "$health_file"; then ready=true; break; fi
    if [ "$SECONDS" -ge "$deadline" ]; then break; fi
    sleep 0.5
  done
  if [ "$ready" != true ]; then docker logs "$name"; exit 1; fi
  node -e 'const fs=require("fs"); const r=JSON.parse(fs.readFileSync(process.argv[1]));if(r.result?.data?.json?.ok!==true)process.exit(1)' "$health_file"
  # Verify live Next.js 16 /api/internal/status enforces OPS_METRICS_TOKEN (401 unauthenticated, 200 ready:true with Bearer).
  local unauth_code
  unauth_code="$(curl --silent --max-time 10 --output /dev/null --write-out '%{http_code}' "$TEST_BASE_URL/api/internal/status" || true)"
  if [ "$unauth_code" != "401" ]; then
    echo "Expected unauthenticated /api/internal/status to return 401, got ${unauth_code}" >&2
    docker logs "$name" >&2 || true
    exit 1
  fi
  local status_ready=false
  local auth_code=""
  for attempt in $(seq 1 30); do
    auth_code="$(
      printf 'header = "Authorization: Bearer %s"\n' "$OPS_METRICS_TOKEN" | \
        curl --silent --max-time 10 --output "$status_file" --write-out '%{http_code}' -K - "$TEST_BASE_URL/api/internal/status" || true
    )"
    if [ "$auth_code" = "200" ]; then
      if node -e 'const fs=require("fs"); const d=JSON.parse(fs.readFileSync(process.argv[1])); process.exit(d && d.ready === true && d.shuttingDown !== true ? 0 : 1)' "$status_file"; then
        status_ready=true
        break
      fi
    fi
    sleep 1
  done
  if [ "$status_ready" != true ]; then
    echo "Authenticated /api/internal/status did not return HTTP 200 with ready=true (last status: ${auth_code:-<none>})" >&2
    cat "$status_file" >&2 || true
    docker logs "$name" >&2 || true
    exit 1
  fi
}
verify_internal_health_and_status() {
  # Verify BusyBox proxy-stripped wget healthcheck works inside the Alpine runtime image.
  docker exec "$name" env \
    http_proxy=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 \
    all_proxy=http://127.0.0.1:9 ALL_PROXY=http://127.0.0.1:9 \
    env -u http_proxy -u HTTP_PROXY -u all_proxy -u ALL_PROXY \
    wget -q -T 4 -O /dev/null http://127.0.0.1:3100/api/trpc/health
}
start_app
verify_internal_health_and_status
node --test scripts/test-runtime-branding.mjs scripts/test-tab-icon.mjs scripts/test-public-qr.mjs scripts/test-public-signup-urls.mjs
# Running twice is deliberate: recovery must preserve the singleton HEAD and initial period.
for attempt in 1 2; do
  # A bootstrap CLI must not import the application's AUTH_SECRET/config contract.
  docker exec "$name" env -i PATH=/usr/local/bin:/usr/bin:/bin NODE_ENV=production \
    DATABASE_URL="$DATABASE_URL" BOOTSTRAP_ADMIN_EMAIL=smoke@example.test \
    BOOTSTRAP_ADMIN_PASSWORD=DisposableSmokePassword123! \
    BOOTSTRAP_SCHOOL_YEAR=26-27 BOOTSTRAP_QUARTER=Q1 \
    node node_modules/tsx/dist/cli.mjs scripts/create-admin.ts
done
# Verify the recovery entry point from this exact image, with no web credentials.
# Help needs no database; the table catalog uses its trusted read-only operator path.
timeout --kill-after=1s 30s docker exec "$name" env -i PATH=/usr/local/bin:/usr/bin:/bin NODE_ENV=production \
  npm run --silent recovery -- --help > "$recovery_file"
node --input-type=module - "$recovery_file" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
assert.match(readFileSync(process.argv[2], 'utf8'), /records tables/);
JS
timeout --kill-after=1s 30s docker exec "$name" env -i PATH=/usr/local/bin:/usr/bin:/bin NODE_ENV=production \
  DATABASE_URL="$DATABASE_URL" npm run --silent recovery -- records tables > "$recovery_file"
node --input-type=module - "$recovery_file" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const text = readFileSync(process.argv[2], 'utf8');
const result = JSON.parse(text);
assert.equal(result.version, 1);
assert.equal(result.kind, 'records.tables');
assert.ok(Number.isFinite(Date.parse(result.generatedAt)));
assert.ok(Array.isArray(result.report));
const tables = result.report.map(({ name }) => name);
for (const expected of ['User', 'RecoveryAction', 'RecoveryReceipt']) assert.ok(tables.includes(expected), expected);
assert.doesNotMatch(text, /smoke@example\.test|DisposableSmokePassword|smoke-private/);
JS
reconcile_identity() {
  docker exec "$name" env -i PATH=/usr/local/bin:/usr/bin:/bin NODE_ENV=production \
    DATABASE_URL="$DATABASE_URL" npm run --silent identity:reconcile > "$reconciliation_file"
}
# Exercise the shipped entry point, its production dependencies and machine-readable stdout.
reconcile_identity
node --input-type=module - "$reconciliation_file" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const text = readFileSync(process.argv[2], 'utf8');
const report = JSON.parse(text);
assert.equal(report.schemaVersion, 2);
assert.deepEqual(report.counts, { persons: 1, users: 1, tutors: 0, tutees: 0, tutorOwners: 0, studentOwners: 0, retiredHistoryOwnership: 0, findings: 0 });
assert.deepEqual(report.findings, []);
assert.doesNotMatch(text, /smoke@example\.test|DisposableSmokePassword/);
JS
docker exec -i "$name" node --input-type=module <<'JS'
import pg from 'pg';
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const { rows: [r] } = await c.query(`SELECT
  (SELECT count(*) FROM "User" WHERE role='HEAD') AS heads,
  (SELECT count(*) FROM "Term" WHERE active=true) AS periods,
  (SELECT count(*) FROM "Tutor") AS tutors,
  (SELECT count(*) FROM "Tutee") AS tutees`);
if (r.heads !== '1' || r.periods !== '1' || r.tutors !== '0' || r.tutees !== '0') throw Error('Clean bootstrap invariant failed');
await c.end();
JS
curl --fail --silent --max-time 5 http://127.0.0.1:3100/signin >/dev/null
# Persist an overdue unverified assignment, then restart the exact image. Its Node
# instrumentation must resume deadline enforcement without a browser or an API mutation.
docker exec -i "$name" node --input-type=module <<'JS'
import pg from 'pg';
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const { rows: [term] } = await c.query('SELECT id FROM "Term" WHERE active=true');
await c.query(`INSERT INTO "Tutor" (id, "englishName") VALUES ('smoke-tutor', 'Smoke Tutor')`);
await c.query(`INSERT INTO "Tutee" (id, "englishName", status, "updatedAt") VALUES ('smoke-tutee', 'Smoke Student', 'ACTIVE', NOW())`);
await c.query(`INSERT INTO "Pairing" (id, "tutorId", "termId", subject, "dayOfWeek", "startMin", "endMin") VALUES ('smoke-pairing', 'smoke-tutor', $1, 'Smoke Subject', 1, 930, 990)`, [term.id]);
await c.query(`INSERT INTO "PairingTutee" ("pairingId", "tuteeId") VALUES ('smoke-pairing', 'smoke-tutee')`);
await c.query(`INSERT INTO "StudentSurvey" (id, email, "intakeTermId", payload, "policyRevision", "policySnapshot", "tokenHash", "expiresAt", "tuteeId", "firstAssignedAt", "verificationDueAt", "submittedAt") VALUES ('smoke-overdue', 'smoke-student@example.test', $1, '{}', 'smoke', '[]', 'smoke-token-hash', NOW() - INTERVAL '1 day', 'smoke-tutee', NOW() - INTERVAL '8 days', NOW() - INTERVAL '1 day', '2026-01-01')`, [term.id]);
await c.end();
JS
# Raw legacy sources deliberately lack directory metadata. The read-only command
# must report findings with exit 2, preserve the rows, and never turn into a repair.
reconciliation_status=0
reconcile_identity || reconciliation_status=$?
if [ "$reconciliation_status" -ne 2 ]; then
  echo "Expected reconciliation findings exit 2, got $reconciliation_status" >&2
  exit 1
fi
node --input-type=module - "$reconciliation_file" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const report = JSON.parse(readFileSync(process.argv[2], 'utf8'));
assert.deepEqual(report.counts, { persons: 1, users: 1, tutors: 1, tutees: 1, tutorOwners: 0, studentOwners: 0, retiredHistoryOwnership: 0, findings: 2 });
assert.deepEqual(report.findings.map(({ code, source }) => [code, source.kind, source.id]).sort(), [
  ['MISSING_PERSON', 'TUTEE', 'smoke-tutee'],
  ['MISSING_PERSON', 'TUTOR', 'smoke-tutor'],
]);
JS
# Recreate the exact image with different runtime settings; keep the original database.
# Exercise graceful SIGTERM shutdown before recreating, assert clean exit code 143 (never
# 137 SIGKILL), and verify pending migrations/startup are safe when existing records exist.
docker stop --time=20 "$name" >/dev/null
stop_exit_code="$(docker inspect --format '{{.State.ExitCode}}' "$name")"
if [ "$stop_exit_code" != "143" ]; then
  echo "Expected graceful SIGTERM exit code 143, got ${stop_exit_code:-<empty>} (137 indicates SIGKILL timeout)" >&2
  docker logs "$name" >&2 || true
  exit 1
fi
docker rm -f "$name" >/dev/null 2>&1 || true
export APP_TITLE='Runtime Campus Help'
export TEAM_TITLE='Runtime Campus Team'
export ORG_NAME='Runtime School'
export SUPPORT_EMAIL='support@example.test'
export PROGRAM_TERM_LABEL='2026–27'
start_app
node --test scripts/test-runtime-branding.mjs scripts/test-tab-icon.mjs scripts/test-public-qr.mjs scripts/test-public-signup-urls.mjs
docker exec -i "$name" node --input-type=module <<'JS'
import pg from 'pg';
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
let passed = false;
const deadline = Date.now() + 90_000;
while (true) {
  const { rows: [r] } = await c.query(`SELECT s.state, s."submittedAt", t.status,
    t."personId" AS "tuteePersonId",
    (SELECT "personId" FROM "Tutor" WHERE id='smoke-tutor') AS "tutorPersonId",
    (SELECT count(*) FROM "Person") AS persons,
    (SELECT count(*) FROM "User" WHERE role='HEAD' AND email='smoke@example.test') AS heads,
    (SELECT count(*) FROM "Term" WHERE active=true) AS periods,
    (SELECT count(*) FROM "PairingTutee" WHERE "tuteeId"='smoke-tutee') AS memberships
    FROM "StudentSurvey" s JOIN "Tutee" t ON t.id=s."tuteeId" WHERE s.id='smoke-overdue'`);
  if (r.heads === '1' && r.periods === '1' && r.persons === '1' && r.tutorPersonId === null && r.tuteePersonId === null && r.state === 'DISQUALIFIED' && r.status === 'INACTIVE' && r.memberships === '0' && r.submittedAt.toISOString().startsWith('2026-01-01')) { passed = true; break; }
  if (Date.now() >= deadline) break;
  await new Promise(resolve => setTimeout(resolve, 500));
}
await c.end();
if (!passed) throw Error('Deadline worker did not resume safely after image restart');
JS
curl --fail --silent --max-time 5 http://127.0.0.1:3100/api/trpc/health >/dev/null
echo 'Image boot, runtime branding, metadata, icon, secret exclusion, migrations, repeat bootstrap, read-only reconciliation, recovery CLI metadata and record preservation after recreation passed.'
