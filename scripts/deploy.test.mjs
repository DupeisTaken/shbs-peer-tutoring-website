import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const bash = process.env.SHBS_TEST_BASH ?? "bash";
const immutableShaRef = "ghcr.io/owner/shbs-peer-tutoring-website:sha-1a2b3c4";
const immutableDigestRef =
  "ghcr.io/owner/shbs-peer-tutoring-website@sha256:" + "a".repeat(64);

function fixture(t, options = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "shbs-deploy-test-"));
  const backupDir = path.join(directory, "backups");
  const caddyStateDir = path.join(directory, ".caddy-state");
  t.after(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  mkdirSync(path.join(directory, "scripts"));
  mkdirSync(path.join(directory, "bin"));
  mkdirSync(backupDir);
  copyFileSync(
    path.join(root, "scripts/deploy.sh"),
    path.join(directory, "scripts/deploy.sh"),
  );
  writeFileSync(
    path.join(directory, "scripts/check-migration-state.mjs"),
    "// stubbed migration-state checker piped via stdin to stubbed docker\n",
  );
  writeFileSync(path.join(directory, "docker-compose.yml"), "services: {}\n");
  writeFileSync(path.join(directory, "docker-compose.bluegreen.yml"), "services: {}\n");
  writeFileSync(path.join(directory, "Caddyfile"), "reverse_proxy app:3000\n");
  writeFileSync(path.join(directory, "Caddyfile.bluegreen"), "import /etc/caddy/state/upstream.caddy\n");
  writeFileSync(
    path.join(directory, ".env"),
    [
      "DOMAIN='tutoring.invalid'",
      "POSTGRES_DB='fixture'",
      "POSTGRES_USER='fixture_user'",
      "POSTGRES_PASSWORD='fixture_strong_password'",
      "BACKUP_DIR='backups'",
      ...(options.omitMetricsToken
        ? []
        : ["OPS_METRICS_TOKEN='secret-token-must-not-leak-to-argv'"]),
      ...(options.extraEnvLines ?? []),
      "",
    ].join("\n"),
  );

  const storageScript = path.join(directory, "scripts/check-storage-capacity.sh");
  writeFileSync(
    storageScript,
    `#!/usr/bin/env bash
printf 'storage %s %s\\n' "$1" "$2" >> calls.log
if [[ "$SCENARIO" = storage-fail ]]; then
  echo "assessment=INSUFFICIENT"
  exit 1
fi
echo "assessment=HEADROOM_OK"
`,
  );
  chmodSync(storageScript, 0o755);

  const backupScript = path.join(directory, "scripts/backup.sh");
  writeFileSync(
    backupScript,
    `#!/usr/bin/env bash
printf 'backup\\n' >> calls.log
target_dir="\${BACKUP_DIR:-$PWD/backups}"
mkdir -p "$target_dir"
archive="$target_dir/fixture-daily-20261103-030000-AAAAAAAAAA.sql.gz"
printf 'fake-gzip-backup' > "$archive"
sha="$(/usr/bin/sha256sum "$archive" | awk '{print $1}')"
if [[ "$SCENARIO" = backup-missing-sha256 ]]; then
  printf '[backup] Published validated local backup: %s\\n' "$archive"
else
  printf '[backup] Published validated local backup: %s (sha256:%s)\\n' "$archive" "$sha"
fi
if [[ "$SCENARIO" = backup-corrupted-before-ddl ]]; then
  printf 'tampered-gzip-backup' > "$archive"
fi
if [[ "$SCENARIO" = lock-before-ddl ]]; then
  mkdir -p "$target_dir/.backup.lock"
fi
`,
  );
  chmodSync(backupScript, 0o755);

  if (options.activeUpstream) {
    mkdirSync(caddyStateDir, { recursive: true });
    writeFileSync(
      path.join(caddyStateDir, "upstream.caddy"),
      `reverse_proxy ${options.activeUpstream}:3000 {\n\timport proxy_common\n}\n`,
    );
  }
  writeFileSync(
    path.join(directory, "caddy-live-upstream.txt"),
    `${options.liveUpstream ?? options.activeUpstream ?? "app-blue"}\n`,
  );

  const stubs = {};
  for (const cmd of ["bash", "dirname", "mkdir", "rm", "rmdir", "chmod", "date", "sleep", "sha256sum", "awk"]) {
    stubs[cmd] = `#!/bin/bash\nexec /usr/bin/${cmd} "$@"\n`;
  }
  stubs.sync = `#!/bin/bash
printf 'sync %s\\n' "$*" >> calls.log
if [[ "$SCENARIO" = sync-ledger-fail && "$*" == *"release-state.env"* ]]; then
  echo "sync: ledger fsync I/O error" >&2
  exit 1
fi
if [[ "$SCENARIO" = sync-upstream-dir-fail && "$*" == *".caddy-state"* && "$*" != *"upstream.caddy.tmp."* ]]; then
  echo "sync: dir fsync I/O error" >&2
  exit 1
fi
if [[ "$SCENARIO" = sync-hold-fail && "$*" == *".hold"* ]]; then
  echo "sync: hold fsync I/O error" >&2
  exit 1
fi
exit 0
`;

  stubs.mv = `#!/bin/bash
if [[ "$SCENARIO" = ledger-rename-fail && "$*" == *"release-state.env"* ]]; then
  echo "mv: cannot move release-state.env: No space left on device" >&2
  exit 1
fi
if [[ "$SCENARIO" = rollback-write-fail && "$*" == *"upstream.caddy"* ]]; then
  live="$(/usr/bin/cat caddy-live-upstream.txt 2>/dev/null || true)"
  if [[ "$live" = "app-green" ]]; then
    echo "mv: cannot move upstream.caddy: Read-only file system" >&2
    exit 1
  fi
fi
exec /usr/bin/mv "$@"
`;

  stubs.docker = `#!/bin/bash
printf 'docker %s\\n' "$*" >> calls.log
# Secret hygiene: OPS_METRICS_TOKEN and POSTGRES_APP_PASSWORD must NEVER appear on docker CLI argv.
if [[ "$*" == *"secret-token-must-not-leak-to-argv"* || "$*" == *"OPS_METRICS_TOKEN="* || "$*" == *"app-role-secret-password"* ]]; then
  echo "Secret leaked on docker CLI argv!" >&2
  exit 99
fi
if [[ "$1" = pull ]]; then
  [[ "$2" = -- ]] || exit 91
  if [[ -n "\${STUB_PULL_OUTPUT:-}" ]]; then
    printf '%b' "$STUB_PULL_OUTPUT"
  fi
  exit 0
fi
if [[ "$1" = network ]]; then
  sub="$2"
  case "$sub" in
    inspect)
      net="\${@: -1}"
      existing=" \${STUB_EXISTING_NETWORKS:-shbs_backend shbs_edge} "
      if [[ "$existing" == *" \${net} "* ]]; then
        if [[ "$*" == *"--format"* ]]; then
          proj="\${STUB_COMPOSE_PROJECT:-shbs}"
          if [[ "$net" == *_backend || "$net" == "backend" ]]; then
            printf '%s\\n' "\${STUB_BACKEND_NETWORK_META:-true|\${proj}|backend}"
          elif [[ "$net" == *_edge || "$net" == "edge" ]]; then
            printf '%s\\n' "\${STUB_EDGE_NETWORK_META:-false|\${proj}|edge}"
          else
            printf 'false|%s|%s\\n' "$proj" "$net"
          fi
        else
          printf '[{"Name":"%s"}]\\n' "$net"
        fi
        exit 0
      fi
      echo "Error: No such network: $net" >&2
      exit 1
      ;;
    create)
      if [[ "$SCENARIO" = network-create-fail ]]; then
        echo "Error: failed to create network" >&2
        exit 1
      fi
      exit 0
      ;;
    connect)
      if [[ "$SCENARIO" = network-connect-fail ]]; then
        echo "Error: failed to connect container" >&2
        exit 1
      fi
      exit 0
      ;;
  esac
  exit 1
fi
if [[ "$1" = ps ]]; then
  if [[ "$SCENARIO" = prune-ps-fail ]]; then
    exit 1
  fi
  printf '%s' "\${STUB_ALL_CONTAINER_IDS:-}"
  exit 0
fi
if [[ "$1" = images ]]; then
  if [[ "$SCENARIO" = prune-images-fail ]]; then
    exit 1
  fi
  printf '%s' "\${STUB_REPO_IMAGE_IDS:-}"
  exit 0
fi
if [[ "$1" = image ]]; then
  sub="$2"
  shift 2
  case "$sub" in
    inspect)
      if [[ "$*" == *"RepoDigests"* ]]; then
        if [[ "$SCENARIO" = missing-digest ]]; then
          printf '\\n'
          exit 0
        fi
        if [[ -n "\${STUB_REPO_DIGESTS:-}" ]]; then
          printf '%b' "$STUB_REPO_DIGESTS"
          exit 0
        fi
        printf 'ghcr.io/owner/shbs-peer-tutoring-website@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n'
        exit 0
      fi
      if [[ "$SCENARIO" = rollback-missing-image || "$SCENARIO" = image-inspect-fail ]]; then
        exit 1
      fi
      if [[ "$SCENARIO" = prune-inspect-fail && -f caddy-reloaded.flag ]]; then
        exit 1
      fi
      if [[ "$SCENARIO" = image-inspect-empty ]]; then
        printf '\\n'
        exit 0
      fi
      if [[ "$*" == *"{{.Created}}"* ]]; then
        target_img="\${@: -1}"
        if [[ -n "\${STUB_NEWER_IMAGE_ID:-}" && "$target_img" = "$STUB_NEWER_IMAGE_ID" ]]; then
          printf '%s\\n' "\${STUB_NEWER_IMAGE_CREATED:-2026-12-26T12:00:00.000000000Z}"
        elif [[ -n "\${STUB_UNCERTAIN_IMAGE_ID:-}" && "$target_img" = "$STUB_UNCERTAIN_IMAGE_ID" ]]; then
          printf '%s\\n' "\${STUB_UNCERTAIN_IMAGE_CREATED:-0001-01-01T00:00:00Z}"
        elif [[ "$target_img" = "\${STUB_CURRENT_IMAGE_ID:-sha256:1111111111111111111111111111111111111111111111111111111111111111}" ]]; then
          printf '%s\\n' "\${STUB_CURRENT_IMAGE_CREATED:-2026-12-20T12:00:00.000000000Z}"
        else
          printf '%s\\n' "\${STUB_OLD_IMAGE_CREATED:-2026-12-10T12:00:00.000000000Z}"
        fi
        exit 0
      fi
      last_arg="\${!#}"
      if [[ "$last_arg" =~ ^sha256:[0-9a-f]{64}$ ]]; then
        printf '%s\\n' "$last_arg"
      elif [[ -n "\${STUB_CURRENT_IMAGE_ID:-}" ]]; then
        printf '%s\\n' "$STUB_CURRENT_IMAGE_ID"
      elif [[ -n "\${STUB_IMAGE_ID:-}" ]]; then
        printf 'sha256:%s\\n' "$STUB_IMAGE_ID"
      else
        printf '%s\\n' "sha256:1111111111111111111111111111111111111111111111111111111111111111"
      fi
      exit 0
      ;;
    rm)
      for arg in "$@"; do
        if [[ "$arg" = -f || "$arg" = --force ]]; then
          echo "docker image rm must NEVER use --force!" >&2
          exit 94
        fi
      done
      if [[ "$SCENARIO" = prune-rm-fail ]]; then
        echo "Error: image in use" >&2
        exit 1
      fi
      exit 0
      ;;
    *)
      exit 93
      ;;
  esac
fi
if [[ "$1" = inspect ]]; then
  if [[ "$*" == *"State.OOMKilled"* ]]; then
    case "$SCENARIO" in
      slot-oom-killed)
        printf 'false false true 137 0\\n'
        exit 0
        ;;
      slot-crash-loop)
        printf 'true true false 1 2\\n'
        exit 0
        ;;
      slot-exited)
        printf 'false false false 1 0\\n'
        exit 0
        ;;
      *)
        printf 'true false false 0 0\\n'
        exit 0
        ;;
    esac
  fi
  if [[ "$*" == *"{{.Config.Image}}"* ]]; then
    if [[ -n "\${STUB_PREVIOUS_IMAGE_REF:-}" ]]; then
      printf '%s\\n' "$STUB_PREVIOUS_IMAGE_REF"
    fi
    exit 0
  fi
  if [[ "$*" == *"{{.Image}}"* ]]; then
    target_cid="\${@: -1}"
    if [[ "$SCENARIO" = prune-container-inspect-fail && "$target_cid" = cid-current ]]; then
      exit 1
    fi
    case "$target_cid" in
      cid-prev) printf '%s\\n' "\${STUB_PREV_IMAGE_ID:-sha256:2222222222222222222222222222222222222222222222222222222222222222}" ;;
      cid-target-prev) printf '%s\\n' "\${STUB_TARGET_PREV_IMAGE_ID:-sha256:5555555555555555555555555555555555555555555555555555555555555555}" ;;
      cid-legacy) printf '%s\\n' "\${STUB_LEGACY_IMAGE_ID:-sha256:3333333333333333333333333333333333333333333333333333333333333333}" ;;
      cid-stopped) printf '%s\\n' "\${STUB_STOPPED_IMAGE_ID:-sha256:4444444444444444444444444444444444444444444444444444444444444444}" ;;
      cid-current) printf '%s\\n' "\${STUB_CURRENT_IMAGE_ID:-sha256:1111111111111111111111111111111111111111111111111111111111111111}" ;;
      cid-bad) exit 1 ;;
      slot-cid-*)
        if [[ "$SCENARIO" = active-inspect-fail ]]; then
          exit 1
        fi
        slot_from_cid="\${target_cid#slot-cid-}"
        if [[ -n "\${STUB_PREVIOUS_IMAGE_ID:-}" ]]; then
          printf 'sha256:%s\\n' "$STUB_PREVIOUS_IMAGE_ID"
        elif [[ -n "\${STUB_PREV_IMAGE_ID:-}" ]]; then
          printf '%s\\n' "$STUB_PREV_IMAGE_ID"
        elif [[ -f "slot-image-\${slot_from_cid}.txt" ]]; then
          /usr/bin/cat "slot-image-\${slot_from_cid}.txt"
        else
          printf 'sha256:2222222222222222222222222222222222222222222222222222222222222222\\n'
        fi
        ;;
      *) exit 1 ;;
    esac
    exit 0
  fi
  if [[ "$*" == *"NetworkSettings.Networks"* ]]; then
    cid="\${@: -1}"
    proj="\${STUB_COMPOSE_PROJECT-shbs}"
    if [[ "$cid" == "db-cid-123" ]]; then
      printf '%s|%s \\n' "$proj" "\${STUB_DB_NETWORKS:-shbs_backend}"
      exit 0
    fi
    if [[ "$cid" == "caddy-cid-123" ]]; then
      printf '%s|%s \\n' "$proj" "\${STUB_CADDY_NETWORKS:-shbs_edge}"
      exit 0
    fi
    exit 1
  fi
  if [[ "$*" == *"RepoDigests"* ]]; then
    if [[ "$SCENARIO" = missing-digest ]]; then
      printf '\\n'
      exit 0
    fi
    printf 'ghcr.io/owner/shbs-peer-tutoring-website@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n'
    exit 0
  fi
  case "\${STUB_CADDY_MOUNTS:-bluegreen}" in
    bluegreen)
      printf '/etc/caddy/Caddyfile=%s/Caddyfile.bluegreen\\n' "$PWD"
      printf '/etc/caddy/state=%s/.caddy-state\\n' "$PWD"
      printf '/data=/var/lib/docker/volumes/caddy-data/_data\\n'
      exit 0
      ;;
    single-slot)
      printf '/etc/caddy/Caddyfile=%s/Caddyfile\\n' "$PWD"
      printf '/data=/var/lib/docker/volumes/caddy-data/_data\\n'
      exit 0
      ;;
    wrong-dir)
      printf '/etc/caddy/Caddyfile=/other/Caddyfile.bluegreen\\n'
      printf '/etc/caddy/state=/other/.caddy-state\\n'
      exit 0
      ;;
    inspect-fail)
      echo "Error: No such object" >&2
      exit 1
      ;;
  esac
  exit 1
fi
if [[ "$1" = compose ]]; then
  shift
  has_bluegreen=0
  while [[ "$1" = -f ]]; do
    if [[ "$2" == *"docker-compose.bluegreen.yml" ]]; then
      has_bluegreen=1
    fi
    shift 2
  done
  sub="$1"
  shift
  case "$sub" in
    ps)
      if [[ "$*" == *"-q"* && "$*" == *"caddy"* ]]; then
        if [[ "\${STUB_CADDY_MOUNTS:-bluegreen}" = "missing-caddy" ]]; then
          exit 0
        fi
        printf 'caddy-cid-123\\n'
        exit 0
      fi
      if [[ "$*" == *"--all -q"* ]]; then
        if [[ "$SCENARIO" = slot-missing ]]; then
          exit 0
        fi
        printf 'slot-cid-456\\n'
        exit 0
      fi
      if [[ "$*" == *"-a -q"* ]]; then
        if [[ "$SCENARIO" = prune-slot-ps-fail ]]; then
          exit 1
        fi
        slot_arg="\${@: -1}"
        if [[ "$slot_arg" = "app" ]]; then
          printf '%s' "\${STUB_LEGACY_SLOT_CID:-}"
        elif [[ "$slot_arg" = "app-blue" ]]; then
          printf '%s' "\${STUB_BLUE_SLOT_CID:-}"
        elif [[ "$slot_arg" = "app-green" ]]; then
          printf '%s' "\${STUB_GREEN_SLOT_CID:-}"
        fi
        exit 0
      fi
      if [[ "$*" == *"-q"* && "$*" == *"db"* ]]; then
        if [[ "\${STUB_DB_MISSING:-0}" = "1" ]]; then
          exit 0
        fi
        printf 'db-cid-123\\n'
        exit 0
      fi
      if [[ "$*" == *"-q"* ]]; then
        if [[ "$SCENARIO" = active-inspect-multi-cid ]]; then
          printf 'slot-cid-1\\nslot-cid-2\\n'
          exit 0
        fi
        slot_arg="\${!#}"
        printf 'slot-cid-%s\\n' "$slot_arg"
        exit 0
      fi
      if (( has_bluegreen == 0 )); then
        printf '%s\\n' "\${STUB_LEGACY_RUNNING_SERVICES-}"
      else
        printf '%s\\n' "\${STUB_RUNNING_SERVICES-app-blue}"
      fi
      exit 0
      ;;
    run)
      if [[ "$*" == *"--input-type=module -"* ]]; then
        if [[ -f ddl-applied.flag ]]; then
          printf '{"status":"UP_TO_DATE","stateHash":"2222222222222222222222222222222222222222222222222222222222222222"}\\n'
          exit 0
        fi
        if [[ "$SCENARIO" = advisory-hash-mutated-during-backoff && -f advisory-mutated.flag ]]; then
          printf '{"status":"PENDING","stateHash":"9999999999999999999999999999999999999999999999999999999999999999","pendingMigrations":["20261103000000_add_ops"]}\\n'
          exit 10
        fi
        case "$SCENARIO" in
          pending-migrations|migrate-fail|post-cutover-fail|lock-before-ddl|advisory-lock-retry|generic-p1002-no-retry|advisory-hash-mutated-during-backoff|backup-missing-sha256|backup-corrupted-before-ddl|sync-hold-fail)
            printf '{"status":"PENDING","stateHash":"1111111111111111111111111111111111111111111111111111111111111111","pendingMigrations":["20261103000000_add_ops"]}\\n'
            exit 10
            ;;
          failed-migration)
            printf '{"status":"BLOCKED_FAILED","stateHash":"3333333333333333333333333333333333333333333333333333333333333333","failedMigrations":["20261102000000_broken"]}\\n'
            exit 1
            ;;
          diverged-migration)
            printf '{"status":"BLOCKED_DIVERGED","stateHash":"4444444444444444444444444444444444444444444444444444444444444444"}\\n'
            exit 1
            ;;
          schema-ahead)
            printf '{"status":"SCHEMA_AHEAD","stateHash":"5555555555555555555555555555555555555555555555555555555555555555","extraDbMigrations":["20261104000000_newer"]}\\n'
            exit 20
            ;;
          mig-mismatched-rc)
            printf '{"status":"UP_TO_DATE","stateHash":"1111111111111111111111111111111111111111111111111111111111111111"}\\n'
            exit 1
            ;;
          mig-truncated-json)
            printf '{"status":"UP_TO_DATE","stateHash":"1111111111111111111111111111111111111111111111111111111111111111"'
            exit 0
            ;;
          mig-missing-hash)
            printf '{"status":"PENDING"}\\n'
            exit 10
            ;;
          mig-nested-status)
            printf '{"nested":{"status":"UP_TO_DATE","stateHash":"1111111111111111111111111111111111111111111111111111111111111111"},"status":"BLOCKED_FAILED"}\\n'
            exit 0
            ;;
          status-error)
            echo "Error: P1001 Can't reach database server" >&2
            exit 1
            ;;
        esac
        printf '{"status":"UP_TO_DATE","stateHash":"0000000000000000000000000000000000000000000000000000000000000000"}\\n'
        exit 0
      fi
      if [[ "$*" == *"migrate deploy"* ]]; then
        if [[ "$*" != *"PRISMA_MIGRATE_PGOPTIONS=-c lock_timeout=2000 -c statement_timeout=60000 -c idle_in_transaction_session_timeout=30000"* ]]; then
          echo "Missing PRISMA_MIGRATE_PGOPTIONS lock_timeout/statement_timeout/idle_tx_timeout" >&2
          exit 92
        fi
        if [[ "$*" == *"PGOPTIONS=-c"* && "$*" != *"PRISMA_MIGRATE_PGOPTIONS="* ]]; then
          echo "Unexpected dead PGOPTIONS env passed" >&2
          exit 98
        fi
        # Verify both .deploy.lock and .backup.lock are held during DDL migration.
        if [[ ! -d "$PWD/.deploy.lock" ]]; then
          echo "Missing .deploy.lock during migrate deploy" >&2
          exit 96
        fi
        backup_lock="\${BACKUP_DIR:-$PWD/backups}/.backup.lock"
        if [[ ! -d "$backup_lock" ]]; then
          echo "Missing .backup.lock during migrate deploy" >&2
          exit 97
        fi
        printf 'ddl-locks-held\\n' >> calls.log
        if [[ "$SCENARIO" = generic-p1002-no-retry ]]; then
          echo "Error: P1002 The database server was reached but timed out." >&2
          exit 1
        fi
        if [[ "$SCENARIO" = advisory-hash-mutated-during-backoff ]]; then
          : > advisory-mutated.flag
          echo "Error: P1002 pg_advisory_lock(72707369) timed out" >&2
          exit 1
        fi
        if [[ "$SCENARIO" = advisory-lock-retry && ! -f advisory-retried.flag ]]; then
          : > advisory-retried.flag
          echo "Error: P1002 pg_advisory_lock(72707369) timed out" >&2
          exit 1
        fi
        if [[ "$SCENARIO" = migrate-fail ]]; then
          echo "Error: lock timeout exceeded" >&2
          exit 1
        fi
        : > ddl-applied.flag
        echo "All migrations have been successfully applied."
        exit 0
      fi
      exit 0
      ;;
    up)
      slot_arg="\${!#}"
      if [[ "$slot_arg" == "app-blue" && -n "\${APP_BLUE_IMAGE:-}" ]]; then
        printf '%s\\n' "$APP_BLUE_IMAGE" > "slot-image-app-blue.txt"
      elif [[ "$slot_arg" == "app-green" && -n "\${APP_GREEN_IMAGE:-}" ]]; then
        printf '%s\\n' "$APP_GREEN_IMAGE" > "slot-image-app-green.txt"
      elif [[ "$slot_arg" == "app" && -n "\${APP_IMAGE:-}" ]]; then
        printf '%s\\n' "$APP_IMAGE" > "slot-image-app.txt"
      fi
      exit 0
      ;;
    exec)
      if [[ "$*" == *"pg_stat_activity"* || "$*" == *"pg_index"* ]]; then
        printf 'invalid_index|public|idx_broken|false\\n'
        printf 'RAW_PSQL_STDERR_SHOULD_BE_SUPPRESSED\\n' >&2
        exit 0
      fi
      if [[ "$*" == *"db psql"* ]]; then
        /usr/bin/cat > role-reconcile.sql
        printf 'reconcile-role-sql\\n' >> calls.log
        exit 0
      fi
      if [[ "$*" == *"caddy reload"* ]]; then
        active="$(/usr/bin/cat .caddy-state/upstream.caddy 2>/dev/null || true)"
        live="$(/usr/bin/cat caddy-live-upstream.txt 2>/dev/null || true)"
        printf 'caddy-reload-target:%s\\n' "$(printf '%s' "$active" | /usr/bin/head -n 1)" >> calls.log
        if [[ "$SCENARIO" = caddy-reload-fail && "$active" == *"app-green:3000"* ]]; then
          echo "caddy reload error" >&2
          exit 1
        fi
        if [[ "$SCENARIO" = rollback-reload-fail && "$live" = "app-green" && "$active" == *"app-blue:3000"* ]]; then
          echo "rollback caddy reload error" >&2
          exit 1
        fi
        if [[ "$SCENARIO" = unchanged-mounts-stale-config ]]; then
          exit 0
        fi
        if [[ "$SCENARIO" = rollback-upstream-mismatch && "$live" = "app-green" && "$active" == *"app-blue:3000"* ]]; then
          exit 0
        fi
        if [[ "$active" == *"app-green:3000"* ]]; then
          printf 'app-green\\n' > caddy-live-upstream.txt
        elif [[ "$active" == *"app-blue:3000"* ]]; then
          printf 'app-blue\\n' > caddy-live-upstream.txt
        elif [[ "$active" == *"app:3000"* ]]; then
          printf 'app\\n' > caddy-live-upstream.txt
        fi
        : > caddy-reloaded.flag
        exit 0
      fi
      if [[ "$*" == *"127.0.0.1:2019/config/apps/http"* ]]; then
        live="$(/usr/bin/cat caddy-live-upstream.txt 2>/dev/null || true)"
        printf 'caddy-admin-check:%s\\n' "$live" >> calls.log
        if [[ "$SCENARIO" = preflight-admin-unreachable ]]; then
          exit 1
        fi
        if [[ "$SCENARIO" = rollback-admin-unreachable && "$live" = "app-blue" && -f caddy-reloaded.flag ]]; then
          exit 1
        fi
        if [[ "$SCENARIO" = caddy-live-static-route ]]; then
          printf '{"servers":{"srv0":{"routes":[{"handle":[{"handler":"static_response","body":"maintenance"}]}]}}}\\n'
          exit 0
        fi
        printf '{"servers":{"srv0":{"routes":[{"handle":[{"handler":"reverse_proxy","upstreams":[{"dial":"%s:3000"}]}]}]}}}\\n' "$live"
        exit 0
      fi
      if [[ "$*" == *"/api/trpc/health"* ]]; then
        if [[ "$*" != *"wget -q -T 4 -O /dev/null http://127.0.0.1:3000/api/trpc/health"* ]]; then
          echo "Public health probe must use lightweight BusyBox wget!" >&2
          exit 95
        fi
        if [[ "$SCENARIO" = slot-unhealthy ]]; then
          exit 1
        fi
        exit 0
      fi
      if [[ "$*" == *"/api/internal/status"* ]]; then
        # Verify the inline probe enforces HTTP 200, slot readiness (ready === true), and !shuttingDown.
        if [[ "$*" != *"r.status !== 200"* || "$*" != *"d.ready === true"* || "$*" != *"d.shuttingDown !== true"* ]]; then
          echo "Internal status probe is not strict enough!" >&2
          exit 95
        fi
        if [[ "$SCENARIO" = slot-status-degraded || "$SCENARIO" = slot-status-not-ready ]]; then
          exit 1
        fi
        exit 0
      fi
      exit 0
      ;;
    stop)
      exit 0
      ;;
    *)
      exit 0
      ;;
  esac
fi
exit 93
`;

  stubs.gh = `#!/bin/bash
printf 'gh %s\\n' "$*" >> calls.log
if [[ "$SCENARIO" = attestation-fail ]]; then
  echo "attestation verification failed" >&2
  exit 1
fi
exit 0
`;

  stubs.curl = `#!/bin/bash
live="$(/usr/bin/cat caddy-live-upstream.txt 2>/dev/null || true)"
printf 'curl %s [live=%s]\\n' "$*" "$live" >> calls.log
if [[ "$SCENARIO" = rollback-health-fail ]]; then
  exit 22
fi
if [[ "$SCENARIO" = post-cutover-redirect ]]; then
  printf '<html>Redirecting</html>\\n307'
  exit 0
fi
if [[ "$SCENARIO" = post-cutover-bad-body ]]; then
  printf '<html>200 Error Page</html>\\n200'
  exit 0
fi
if [[ "$SCENARIO" = post-cutover-truncated-json ]]; then
  printf '{"result":{"data":{"json":{"ok":true\\n200'
  exit 0
fi
if [[ "$SCENARIO" = post-cutover-nested-ok ]]; then
  printf '{"result":{"data":{"json":{"ok":false,"other":{"ok":true}}}}}\\n200'
  exit 0
fi
if [[ "$SCENARIO" = post-cutover-string-ok ]]; then
  printf '{"result":{"data":{"json":{"ok":"true"}}}}\\n200'
  exit 0
fi
if [[ "$SCENARIO" = post-cutover-false-ok ]]; then
  printf '{"result":{"data":{"json":{"ok":false}}}}\\n200'
  exit 0
fi
if [[ "$SCENARIO" = post-cutover-fail || "$SCENARIO" = rollback-reload-fail || "$SCENARIO" = rollback-write-fail || "$SCENARIO" = rollback-upstream-mismatch || "$SCENARIO" = rollback-admin-unreachable ]]; then
  if [[ "$live" = "\${STUB_FAIL_LIVE_SLOT:-app-green}" ]]; then
    exit 22
  fi
fi
printf '{"result":{"data":{"json":{"ok":true}}}}\\n200'
exit 0
`;

  for (const [command, source] of Object.entries(stubs)) {
    const file = path.join(directory, "bin", command);
    writeFileSync(file, source);
    chmodSync(file, 0o755);
  }

  function run(cliArgs, scenario = "normal", extraEnv = {}) {
    const quotedArgs = cliArgs.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ");
    const result = spawnSync(
      bash,
      [
        "--noprofile",
        "--norc",
        "-c",
        `export PATH="$PWD/bin"; exec "$BASH" ./scripts/deploy.sh ${quotedArgs}`,
      ],
      {
        cwd: directory,
        encoding: "utf8",
        timeout: 15_000,
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(([name]) => !name.startsWith("BASH_FUNC_")),
          ),
          BASH_ENV: "",
          ENV: "",
          SCENARIO: scenario,
          DEPLOY_HEALTH_TIMEOUT: "1",
          DEPLOY_HEALTH_INTERVAL: "0",
          DEPLOY_VERIFY_RETRIES: "2",
          DEPLOY_VERIFY_INTERVAL: "0",
          DEPLOY_DRAIN_DELAY: "0",
          DEPLOY_MIN_AVAIL_RAM_MIB: "0",
          DEPLOY_MIGRATE_RETRY_DELAY: "0",
          STUB_CADDY_MOUNTS: options.caddyMounts ?? "bluegreen",
          ...extraEnv,
        },
      },
    );
    assert.ifError(result.error);
    return result;
  }

  return {
    directory,
    backupDir,
    run,
    calls: () =>
      existsSync(path.join(directory, "calls.log"))
        ? readFileSync(path.join(directory, "calls.log"), "utf8")
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
        : [],
    upstreamCaddy: () => {
      const p = path.join(caddyStateDir, "upstream.caddy");
      return existsSync(p) ? readFileSync(p, "utf8") : null;
    },
  };
}

test("rejects mutable image tags unless --allow-mutable is explicitly passed", (t) => {
  const f = fixture(t);
  for (const mutable of [
    "ghcr.io/owner/shbs-peer-tutoring-website:latest",
    "ghcr.io/owner/shbs-peer-tutoring-website:main",
    "ghcr.io/owner/shbs-peer-tutoring-website",
  ]) {
    const res = f.run([mutable]);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Refusing mutable image reference/);
    assert.deepEqual(f.calls(), []);
  }

  const allowed = f.run([
    "ghcr.io/owner/shbs-peer-tutoring-website:latest",
    "--allow-mutable",
  ]);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.ok(f.calls().some((c) => c.startsWith("docker pull -- ")));
});

test("refuses to deploy when .backup.lock exists", (t) => {
  const f = fixture(t);
  mkdirSync(path.join(f.backupDir, ".backup.lock"));
  const res = f.run([immutableShaRef]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /backup lock found/i);
  assert.deepEqual(f.calls(), []);
});

for (const scenario of ["failed-migration", "diverged-migration"]) {
  test(`aborts immediately on ${scenario} without running a pointless backup or touching active slot`, (t) => {
    const f = fixture(t, { activeUpstream: "app-blue" });
    const res = f.run([immutableShaRef], scenario);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Failed, checksum-mismatched, or diverged Prisma migration history/);
    const calls = f.calls();
    assert.equal(calls.includes("backup"), false);
    assert.equal(calls.some((c) => c.includes("migrate deploy")), false);
    assert.equal(calls.some((c) => c.includes(" up -d ")), false);
    assert.match(f.upstreamCaddy(), /reverse_proxy app-blue:3000/);
  });
}

test("aborts before cutover if target slot /api/internal/status reports degraded/unhealthy", (t) => {
  const f = fixture(t, { activeUpstream: "app-blue" });
  const res = f.run([immutableShaRef], "slot-status-degraded");
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /did not become healthy/);
  const calls = f.calls();
  assert.equal(calls.some((c) => c.includes("caddy reload")), false);
  assert.ok(calls.some((c) => c.includes(" stop --timeout 20 app-green")));
  assert.equal(calls.some((c) => c.includes(" stop --timeout 20 app-blue")), false);
  assert.match(f.upstreamCaddy(), /reverse_proxy app-blue:3000/);
});

test("migration failure aborts before cutover with zero downtime (active blue slot untouched)", (t) => {
  const f = fixture(t, { activeUpstream: "app-blue" });
  const res = f.run([immutableShaRef], "migrate-fail");
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Migration failed before cutover/);
  const calls = f.calls();
  assert.ok(calls.includes("backup"), "must take pre-deploy backup before DDL");
  assert.match(res.stderr, /invalid_index\|public\|idx_broken\|false/);
  assert.equal(
    res.stderr.includes("RAW_PSQL_STDERR_SHOULD_BE_SUPPRESSED"),
    false,
    "must keep raw psql stderr suppressed while forwarding sanitized stdout rows to stderr (M5)",
  );
  assert.ok(
    existsSync(
      path.join(
        f.backupDir,
        "fixture-daily-20261103-030000-AAAAAAAAAA.sql.gz.hold",
      ),
    ),
    "must place .hold marker on pre-deploy backup archive",
  );
  assert.ok(
    calls.some(
      (c) =>
        c.includes("migrate deploy") &&
        c.includes("PRISMA_MIGRATE_PGOPTIONS=-c lock_timeout=2000 -c statement_timeout=60000 -c idle_in_transaction_session_timeout=30000"),
    ),
  );
  assert.equal(calls.some((c) => c.includes(" up -d ")), false);
  assert.equal(calls.some((c) => c.includes("caddy reload")), false);
  assert.equal(calls.some((c) => c.includes(" stop ")), false);
  assert.match(f.upstreamCaddy(), /reverse_proxy app-blue:3000/);
});

test("performs full blue->green cutover with persisted .caddy-state/upstream.caddy, backup + .hold, PRISMA_MIGRATE_PGOPTIONS, and graceful stop", (t) => {
  const f = fixture(t, { activeUpstream: "app-blue" });
  const res = f.run([immutableDigestRef], "pending-migrations");
  assert.equal(res.status, 0, res.stderr);

  const calls = f.calls();
  const storageIdx = calls.findIndex((c) => c.startsWith("storage "));
  const pullIdx = calls.findIndex((c) => c === `docker pull -- ${immutableDigestRef}`);
  const statusIdx = calls.findIndex((c) => c.includes("run --rm -T --pull never") && c.includes("--input-type=module -"));
  const backupIdx = calls.findIndex((c) => c === "backup");
  const migrateIdx = calls.findIndex(
    (c) =>
      c.includes("run --rm --pull never") &&
      c.includes("migrate deploy") &&
      c.includes("PRISMA_MIGRATE_PGOPTIONS=-c lock_timeout=2000 -c statement_timeout=60000 -c idle_in_transaction_session_timeout=30000"),
  );
  const upIdx = calls.findIndex(
    (c) => c.includes(" up -d --pull never --no-deps --no-build --force-recreate app-green"),
  );
  const healthIdx = calls.findIndex(
    (c) => c.includes("exec -T app-green") && c.includes("/api/trpc/health"),
  );
  const internalIdx = calls.findIndex(
    (c) => c.includes("exec -T app-green") && c.includes("/api/internal/status"),
  );
  const reloadIdx = calls.findIndex(
    (c) => c === "caddy-reload-target:reverse_proxy app-green:3000 {",
  );
  const verifyIdx = calls.findIndex(
    (c) => c.startsWith("curl -sS --max-time 10 -w") && c.includes("https://tutoring.invalid/api/trpc/health"),
  );
  const stopIdx = calls.findIndex((c) => c.includes(" stop --timeout 20 app-blue"));

  for (const [name, idx] of [
    ["storage", storageIdx],
    ["pull", pullIdx],
    ["migrate status", statusIdx],
    ["backup", backupIdx],
    ["migrate deploy", migrateIdx],
    ["up app-green", upIdx],
    ["health probe", healthIdx],
    ["internal status probe", internalIdx],
    ["caddy reload", reloadIdx],
    ["live verify", verifyIdx],
    ["stop app-blue", stopIdx],
  ]) {
    assert.ok(idx >= 0, `Expected step '${name}' in calls:\n${calls.join("\n")}`);
  }
  assert.ok(storageIdx < pullIdx);
  assert.ok(pullIdx < statusIdx);
  assert.ok(statusIdx < backupIdx);
  assert.ok(backupIdx < migrateIdx);
  assert.ok(migrateIdx < upIdx);
  assert.ok(upIdx < healthIdx);
  assert.ok(healthIdx < internalIdx);
  assert.ok(internalIdx < reloadIdx);
  assert.ok(reloadIdx < verifyIdx);
  assert.ok(verifyIdx < stopIdx);

  assert.equal(
    f.upstreamCaddy(),
    "reverse_proxy app-green:3000 {\n\timport proxy_common\n}\n",
  );
  const holdPath = path.join(
    f.backupDir,
    "fixture-daily-20261103-030000-AAAAAAAAAA.sql.gz.hold",
  );
  assert.ok(existsSync(holdPath), "expected .hold marker on pre-deploy backup");
});

test("post-cutover verification failure automatically rolls back .caddy-state/upstream.caddy, verifies Caddy live upstream + health on app-blue, then stops app-green", (t) => {
  const f = fixture(t, { activeUpstream: "app-blue" });
  const res = f.run([immutableShaRef], "post-cutover-fail");
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Rolling back Caddy to app-blue/);
  assert.match(res.stderr, /Rollback to app-blue:3000 confirmed/);

  const calls = f.calls();
  const forwardReload = calls.findIndex(
    (c) => c === "caddy-reload-target:reverse_proxy app-green:3000 {",
  );
  const rollbackReload = calls.findIndex(
    (c) => c === "caddy-reload-target:reverse_proxy app-blue:3000 {",
  );
  const rollbackAdminVerify = calls.findIndex(
    (c, idx) => idx > rollbackReload && c === "caddy-admin-check:app-blue",
  );
  const rollbackHealthVerify = calls.findIndex(
    (c, idx) =>
      idx > rollbackAdminVerify &&
      c.startsWith("curl -sS --max-time 10 -w") &&
      c.includes("https://tutoring.invalid/api/trpc/health") &&
      c.includes("[live=app-blue]"),
  );
  const stopGreen = calls.findIndex((c) => c.includes(" stop --timeout 20 app-green"));

  assert.ok(forwardReload >= 0, "expected initial cutover reload to app-green");
  assert.ok(
    rollbackReload > forwardReload,
    "expected automatic rollback reload back to app-blue after verification failure",
  );
  assert.ok(
    rollbackAdminVerify > rollbackReload,
    "expected Caddy live upstream verification on app-blue after rollback reload",
  );
  assert.ok(
    rollbackHealthVerify > rollbackAdminVerify,
    "expected live health verification on app-blue before stopping app-green",
  );
  assert.ok(
    stopGreen > rollbackHealthVerify,
    "expected app-green to be stopped only after rollback verification succeeded",
  );
  assert.equal(
    f.upstreamCaddy(),
    "reverse_proxy app-blue:3000 {\n\timport proxy_common\n}\n",
  );
  assert.equal(calls.some((c) => c.includes(" stop --timeout 20 app-blue")), false);
});

test("aborts before pull and migrations when Caddy has incompatible single-slot or missing mounts (#1477)", (t) => {
  for (const [label, caddyMounts] of [
    ["single-slot Caddyfile mount", "single-slot"],
    ["missing running Caddy container", "missing-caddy"],
    ["mounts from another directory", "wrong-dir"],
  ]) {
    const f = fixture(t, { caddyMounts, liveUpstream: "app" });
    const res = f.run([immutableShaRef], "pending-migrations", {
      STUB_RUNNING_SERVICES: "",
      STUB_LEGACY_RUNNING_SERVICES: "app",
    });
    assert.notEqual(res.status, 0, `expected failure for ${label}`);
    assert.match(res.stderr, /One-time transition from single-slot Compose to blue\/green/);
    assert.match(res.stderr, /docker-compose\.bluegreen\.yml up -d --no-deps --force-recreate caddy/);
    const calls = f.calls();
    assert.equal(calls.some((c) => c.startsWith("storage ")), false, `${label}: must abort before storage check`);
    assert.equal(calls.some((c) => c.startsWith("docker pull")), false, `${label}: must abort before docker pull`);
    assert.equal(calls.some((c) => c.includes("migrate status")), false, `${label}: must abort before migrate status`);
    assert.equal(calls.includes("backup"), false, `${label}: must abort before pre-deploy backup`);
    assert.equal(calls.some((c) => c.includes("migrate deploy")), false, `${label}: must abort before DDL`);
    assert.equal(calls.some((c) => c.includes(" up -d ")), false, `${label}: must not start extra worker`);
    assert.equal(calls.some((c) => c.includes(" stop ")), false, `${label}: must not stop existing app`);
  }
});

test("fails cutover and rolls back when Caddy live config still serves healthy old app instead of target slot (#1477)", (t) => {
  const f = fixture(t, { activeUpstream: "app", liveUpstream: "app" });
  const res = f.run([immutableShaRef], "unchanged-mounts-stale-config", {
    STUB_RUNNING_SERVICES: "",
    STUB_LEGACY_RUNNING_SERVICES: "app",
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Caddy live config does not route to expected upstream app-blue:3000/);
  assert.match(res.stderr, /Rolling back Caddy to app/);
  assert.match(res.stderr, /Rollback to app:3000 confirmed/);

  const calls = f.calls();
  assert.equal(
    f.upstreamCaddy(),
    "reverse_proxy app:3000 {\n\timport proxy_common\n}\n",
  );
  assert.ok(calls.some((c) => c.includes(" stop --timeout 20 app-blue")));
  assert.equal(
    calls.some((c) => c.includes(" stop --timeout 20 app") && !c.includes("app-blue")),
    false,
    "must keep healthy legacy app running when cutover did not reach app-blue",
  );
});

test("performs first blue/green cutover from legacy app to app-blue and stops legacy app via base compose (#1477)", (t) => {
  const f = fixture(t, { activeUpstream: "app", liveUpstream: "app" });
  const res = f.run([immutableShaRef], "normal", {
    STUB_RUNNING_SERVICES: "",
    STUB_LEGACY_RUNNING_SERVICES: "app",
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Active slot: app; target slot: app-blue/);
  assert.match(res.stdout, /Cutover complete: app-blue is now serving/);
  assert.equal(
    f.upstreamCaddy(),
    "reverse_proxy app-blue:3000 {\n\timport proxy_common\n}\n",
  );
  const calls = f.calls();
  assert.ok(calls.includes("caddy-admin-check:app-blue"));
  assert.ok(
    calls.some(
      (c) =>
        c.includes("docker compose -f ") &&
        !c.includes("docker-compose.bluegreen.yml") &&
        c.endsWith(" stop --timeout 20 app"),
    ),
    `must stop legacy app using base docker-compose.yml (outside legacy-single-slot profile):\n${calls.join("\n")}`,
  );
});

test("rolls back first blue/green cutover to legacy app when app-blue fails post-cutover health (#1477)", (t) => {
  const f = fixture(t, { activeUpstream: "app", liveUpstream: "app" });
  const res = f.run([immutableShaRef], "post-cutover-fail", {
    STUB_RUNNING_SERVICES: "",
    STUB_LEGACY_RUNNING_SERVICES: "app",
    STUB_FAIL_LIVE_SLOT: "app-blue",
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Rolling back Caddy to app/);
  assert.match(res.stderr, /Rollback to app:3000 confirmed/);
  assert.equal(
    f.upstreamCaddy(),
    "reverse_proxy app:3000 {\n\timport proxy_common\n}\n",
  );
  const calls = f.calls();
  assert.ok(calls.some((c) => c.includes(" stop --timeout 20 app-blue")));
  assert.equal(
    calls.some((c) => c.endsWith(" stop --timeout 20 app")),
    false,
    "must not stop legacy app on rollback",
  );
});

test("keeps both app-blue and app-green running and reports recovery steps when rollback state write fails (#1478)", (t) => {
  const f = fixture(t, { activeUpstream: "app-blue" });
  const res = f.run([immutableShaRef], "rollback-write-fail");
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /UNCERTAIN ROUTING STATE/);
  assert.match(res.stderr, /Keeping both app-blue and app-green running/);
  assert.match(res.stderr, /Recovery steps:/);

  const calls = f.calls();
  const reloadCalls = calls.filter((c) => c.startsWith("caddy-reload-target:"));
  assert.equal(
    reloadCalls.length,
    1,
    "must not reload Caddy again when restoring upstream.caddy failed",
  );
  assert.equal(
    calls.some((c) => c.includes(" stop --timeout 20 app-green")),
    false,
    "must keep app-green running when rollback write failed",
  );
  assert.equal(
    calls.some((c) => c.includes(" stop --timeout 20 app-blue")),
    false,
    "must keep app-blue running when rollback write failed",
  );
});

test("keeps both app-blue and app-green running and reports recovery steps when rollback Caddy reload fails (#1478)", (t) => {
  const f = fixture(t, { activeUpstream: "app-blue" });
  const res = f.run([immutableShaRef], "rollback-reload-fail");
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /UNCERTAIN ROUTING STATE: rollback Caddy reload to app-blue:3000 failed/);
  assert.match(res.stderr, /Keeping both app-blue and app-green running/);
  assert.match(res.stderr, /127\.0\.0\.1:2019\/config\/apps\/http/);

  const calls = f.calls();
  assert.equal(
    calls.some((c) => c.includes(" stop --timeout 20 app-green")),
    false,
    "must NOT stop app-green while Caddy may still serve live traffic from app-green",
  );
  assert.equal(
    calls.some((c) => c.includes(" stop --timeout 20 app-blue")),
    false,
    "must keep app-blue running as well",
  );
});

test("aborts before pull, migrations, and recreate when upstream.caddy and Caddy live config disagree (split-brain) or Caddy admin API is unreachable (#1477, #1478)", (t) => {
  // Split-brain: upstream.caddy says app-blue, but Caddy live config is still serving app-green.
  const splitBrain = fixture(t, {
    activeUpstream: "app-blue",
    liveUpstream: "app-green",
  });
  const splitRes = splitBrain.run([immutableShaRef], "pending-migrations");
  assert.notEqual(splitRes.status, 0);
  assert.match(splitRes.stderr, /Split-brain Caddy routing detected before migrations/);
  assert.match(splitRes.stderr, /app-blue:3000.*app-green:3000/);
  const splitCalls = splitBrain.calls();
  assert.equal(splitCalls.some((c) => c.startsWith("storage ")), false);
  assert.equal(splitCalls.some((c) => c.startsWith("docker pull")), false);
  assert.equal(splitCalls.some((c) => c.includes("migrate status")), false);
  assert.equal(splitCalls.some((c) => c.includes(" up -d ")), false, "must NOT recreate live app-green slot");

  // Unreachable Caddy admin API aborts before pull and migrations.
  const adminDown = fixture(t, { activeUpstream: "app-blue" });
  const adminRes = adminDown.run([immutableShaRef], "preflight-admin-unreachable");
  assert.notEqual(adminRes.status, 0);
  assert.match(adminRes.stderr, /Unable to query Caddy live HTTP config from admin API.*aborting before migrations/);
  const adminCalls = adminDown.calls();
  assert.equal(adminCalls.some((c) => c.startsWith("docker pull")), false);
  assert.equal(adminCalls.some((c) => c.includes("migrate status")), false);
  assert.equal(adminCalls.some((c) => c.includes(" up -d ")), false);
});

test("forward Caddy reload failure rolls back upstream.caddy, verifies app-blue, and stops app-green (#1478)", (t) => {
  const f = fixture(t, { activeUpstream: "app-blue" });
  const res = f.run([immutableShaRef], "caddy-reload-fail");
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Caddy reload failed for app-green:3000! Rolling back Caddy to app-blue/);
  assert.match(res.stderr, /Rollback to app-blue:3000 confirmed/);
  assert.equal(
    f.upstreamCaddy(),
    "reverse_proxy app-blue:3000 {\n\timport proxy_common\n}\n",
  );
  const calls = f.calls();
  assert.ok(calls.some((c) => c.includes(" stop --timeout 20 app-green")));
  assert.equal(calls.some((c) => c.includes(" stop --timeout 20 app-blue")), false);
});

test("ignores comment lines in .caddy-state/upstream.caddy when checking slot alignment", (t) => {
  const f = fixture(t, { activeUpstream: "app-blue", liveUpstream: "app-blue" });
  writeFileSync(
    path.join(f.directory, ".caddy-state", "upstream.caddy"),
    "# rolled back from app-green to app-blue\nreverse_proxy app-blue:3000 {\n\timport proxy_common\n}\n",
  );
  const res = f.run([immutableShaRef, "--skip-storage-check"], "normal");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Active slot: app-blue; target slot: app-green/);
  assert.equal(
    f.upstreamCaddy(),
    "reverse_proxy app-green:3000 {\n\timport proxy_common\n}\n",
  );
});

test("keeps both slots running if rollback upstream or post-rollback health cannot be confirmed (#1478)", (t) => {
  for (const [label, scenario, expectedErr] of [
    [
      "Caddy live config stays on app-green after rollback reload",
      "rollback-upstream-mismatch",
      /Caddy live config did not confirm app-blue:3000 after rollback reload/,
    ],
    [
      "Caddy admin API unreachable during rollback verification",
      "rollback-admin-unreachable",
      /Caddy live config did not confirm app-blue:3000 after rollback reload/,
    ],
    [
      "live health verification still fails after rollback reload",
      "rollback-health-fail",
      /live health verification at .* failed after rollback to app-blue:3000/,
    ],
  ]) {
    const f = fixture(t, { activeUpstream: "app-blue" });
    const res = f.run([immutableShaRef], scenario);
    assert.notEqual(res.status, 0, label);
    assert.match(res.stderr, /UNCERTAIN ROUTING STATE/, label);
    assert.match(res.stderr, expectedErr, label);
    assert.match(res.stderr, /Keeping both app-blue and app-green running/, label);
    const calls = f.calls();
    assert.equal(
      calls.some((c) => c.includes(" stop --timeout 20 app-green")),
      false,
      `${label}: must not stop app-green without confirmed rollback`,
    );
    assert.equal(
      calls.some((c) => c.includes(" stop --timeout 20 app-blue")),
      false,
      `${label}: must keep app-blue running`,
    );
  }
});

test("skips backup and migrate deploy when no pending migrations exist, and respects --skip-storage-check", (t) => {
  const f = fixture(t, { activeUpstream: "app-green" });
  const res = f.run([immutableShaRef, "--skip-storage-check"], "normal");
  assert.equal(res.status, 0, res.stderr);
  const calls = f.calls();
  assert.equal(calls.some((c) => c.startsWith("storage ")), false);
  assert.equal(calls.includes("backup"), false);
  assert.equal(calls.some((c) => c.includes("migrate deploy")), false);
  assert.equal(
    f.upstreamCaddy(),
    "reverse_proxy app-blue:3000 {\n\timport proxy_common\n}\n",
  );
  assert.ok(calls.some((c) => c.includes(" stop --timeout 20 app-green")));
});

test("strips (sha256:...) suffix from backup.sh output so .hold targets the exact published archive even when a newer .sql.gz exists", (t) => {
  const f = fixture(t, { activeUpstream: "app-blue" });
  const decoyArchive = path.join(f.backupDir, "newer-unrelated.sql.gz");
  writeFileSync(decoyArchive, "decoy");
  // Set decoy mtime far into the future so fallback newest-file scan would wrongly pick it.
  const future = new Date(Date.now() + 3_600_000);
  utimesSync(decoyArchive, future, future);
  const res = f.run([immutableShaRef], "pending-migrations");
  assert.equal(res.status, 0, res.stderr);
  assert.ok(
    existsSync(
      path.join(
        f.backupDir,
        "fixture-daily-20261103-030000-AAAAAAAAAA.sql.gz.hold",
      ),
    ),
    "must attach .hold to the exact archive path parsed after stripping (sha256:...)",
  );
  assert.equal(
    existsSync(`${decoyArchive}.hold`),
    false,
    "must not fall back to directory scan when real backup.sh output includes (sha256:...)",
  );
});

test("acquires atomic .deploy.lock, blocks concurrent deploys without touching existing lock, and cleans up locks on success and failure", (t) => {
  // Pre-existing .deploy.lock fails closed and is left untouched.
  const f1 = fixture(t);
  const deployLock = path.join(f1.directory, ".deploy.lock");
  mkdirSync(deployLock);
  writeFileSync(path.join(deployLock, "owner"), "pid=99999\n");
  const blocked = f1.run([immutableShaRef]);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /deploy lock found/i);
  assert.deepEqual(f1.calls(), []);
  assert.ok(existsSync(path.join(deployLock, "owner")));

  // Successful migration deploy holds both locks during DDL and cleans both up on exit.
  const f2 = fixture(t, { activeUpstream: "app-blue" });
  const ok = f2.run([immutableShaRef], "pending-migrations");
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(f2.calls().includes("ddl-locks-held"));
  assert.equal(existsSync(path.join(f2.directory, ".deploy.lock")), false);
  assert.equal(existsSync(path.join(f2.backupDir, ".backup.lock")), false);

  // Failed migration releases both locks via EXIT trap.
  const f3 = fixture(t, { activeUpstream: "app-blue" });
  const failed = f3.run([immutableShaRef], "migrate-fail");
  assert.notEqual(failed.status, 0);
  assert.ok(f3.calls().includes("ddl-locks-held"));
  assert.equal(existsSync(path.join(f3.directory, ".deploy.lock")), false);
  assert.equal(existsSync(path.join(f3.backupDir, ".backup.lock")), false);

  // If .backup.lock appears right before migrate deploy, DDL aborts and leaves .backup.lock intact while releasing .deploy.lock.
  const f4 = fixture(t, { activeUpstream: "app-blue" });
  const raced = f4.run([immutableShaRef], "lock-before-ddl");
  assert.notEqual(raced.status, 0);
  assert.match(raced.stderr, /Backup lock appeared/i);
  assert.equal(f4.calls().some((c) => c.includes("migrate deploy")), false);
  assert.equal(existsSync(path.join(f4.directory, ".deploy.lock")), false);
  assert.equal(existsSync(path.join(f4.backupDir, ".backup.lock")), true);
});

test("inline status probe accepts ready:true even when degraded:true (business queue alerts) and rejects ready:false", () => {
  const deploySource = readFileSync(path.join(root, "scripts/deploy.sh"), "utf8");
  const probeMatch = /node -e "(const t = .*?)"/.exec(deploySource);
  assert.ok(probeMatch, "expected inline /api/internal/status node probe in deploy.sh");
  assert.match(probeMatch[1], /AbortSignal\.timeout\(10000\)/);

  const evaluatePayload = (status, payload, signinStatus = 200) => {
    const script = probeMatch[1]
      .replace(
        "fetch('http://127.0.0.1:3000/api/internal/status', { headers: h, signal: AbortSignal.timeout(10000) })",
        `Promise.resolve({ status: ${status}, json: async () => (${JSON.stringify(payload)}) })`,
      )
      .replace(
        "fetch('http://127.0.0.1:3000/signin', { redirect: 'manual', signal: AbortSignal.timeout(10000) })",
        `Promise.resolve({ status: ${signinStatus}, text: async () => '<html>ok</html>' })`,
      );
    return spawnSync(process.execPath, ["-e", script], { encoding: "utf8" }).status;
  };

  assert.equal(evaluatePayload(200, { ok: true, ready: true, degraded: false, shuttingDown: false }), 0);
  // Business-queue alert (ready: true, degraded: true) must NOT block blue/green cutover.
  assert.equal(evaluatePayload(200, { ok: false, ready: true, degraded: true, shuttingDown: false }), 0);
  // 500 on /signin SSR warm-up MUST block cutover; 307 redirect passes.
  assert.equal(evaluatePayload(200, { ok: true, ready: true, degraded: false, shuttingDown: false }, 500), 1);
  assert.equal(evaluatePayload(200, { ok: true, ready: true, degraded: false, shuttingDown: false }, 307), 0);
  // Process/DB/worker readiness fault (ready: false) MUST block cutover.
  assert.equal(evaluatePayload(200, { ok: false, ready: false, degraded: true, shuttingDown: false }), 1);
  // Shutting down MUST block cutover even if HTTP 200.
  assert.equal(evaluatePayload(200, { ok: false, ready: true, degraded: false, shuttingDown: true }), 1);
  assert.equal(evaluatePayload(503, { ok: false, ready: false, degraded: true, shuttingDown: true }), 1);
  // Backwards compatibility with older payloads lacking `ready`.
  assert.equal(evaluatePayload(200, { ok: true, degraded: false, shuttingDown: false }), 0);
  assert.equal(evaluatePayload(200, { ok: false, degraded: true, shuttingDown: false }), 1);
});

test("prunes only unreferenced old repo images by exact full ID without --force after confirmed cutover", (t) => {
  const currentId = "sha256:" + "1".repeat(64);
  const prevId = "sha256:" + "2".repeat(64);
  const legacyId = "sha256:" + "3".repeat(64);
  const stoppedId = "sha256:" + "4".repeat(64);
  const oldIdA = "sha256:" + "a".repeat(64);
  const oldIdB = "sha256:" + "b".repeat(64);

  const f = fixture(t, { activeUpstream: "app-blue" });
  const res = f.run([immutableShaRef, "--skip-storage-check"], "normal", {
    STUB_CURRENT_IMAGE_ID: currentId,
    STUB_PREV_IMAGE_ID: prevId,
    STUB_LEGACY_IMAGE_ID: legacyId,
    STUB_STOPPED_IMAGE_ID: stoppedId,
    STUB_BLUE_SLOT_CID: "cid-prev\n",
    STUB_LEGACY_SLOT_CID: "cid-legacy\n",
    STUB_ALL_CONTAINER_IDS: "cid-current\ncid-stopped\n",
    STUB_REPO_IMAGE_IDS: [
      currentId,
      prevId,
      legacyId,
      stoppedId,
      oldIdA,
      oldIdA, // duplicate tag pointing to same image ID must be deduplicated
      oldIdB,
      "",
    ].join("\n"),
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Pruned 2 unused old image\(s\) from ghcr\.io\/owner\/shbs-peer-tutoring-website/);

  const calls = f.calls();
  const stopIdx = calls.findIndex((c) => c.includes(" stop --timeout 20 app-blue"));
  const listIdx = calls.findIndex(
    (c) => c === "docker images --no-trunc --format {{.ID}} -- ghcr.io/owner/shbs-peer-tutoring-website",
  );
  assert.ok(stopIdx >= 0 && listIdx > stopIdx, "image pruning must run only after confirmed cutover and stop_slot");

  const rmCalls = calls.filter((c) => c.startsWith("docker image rm "));
  assert.deepEqual(rmCalls, [
    `docker image rm -- ${oldIdA}`,
    `docker image rm -- ${oldIdB}`,
  ]);
  assert.equal(calls.some((c) => c.includes("prune")), false, "must never run broad docker prune");
});

test("skips old image pruning on rollback or failed cutover, and warns without failing deploy when cleanup fails", (t) => {
  const oldId = "sha256:" + "e".repeat(64);
  const repoEnv = {
    STUB_BLUE_SLOT_CID: "cid-prev\n",
    STUB_REPO_IMAGE_IDS: `${oldId}\n`,
    STUB_ALL_CONTAINER_IDS: "cid-current\n",
  };

  // Post-cutover rollback must NEVER prune images.
  const rollbackFixture = fixture(t, { activeUpstream: "app-blue" });
  const rollbackRes = rollbackFixture.run([immutableShaRef, "--skip-storage-check"], "post-cutover-fail", repoEnv);
  assert.notEqual(rollbackRes.status, 0);
  assert.equal(
    rollbackFixture.calls().some((c) => c.startsWith("docker image rm ")),
    false,
    "must skip image pruning on rollback",
  );

  // Uncertain routing state must NEVER prune images.
  const uncertainFixture = fixture(t, { activeUpstream: "app-blue" });
  const uncertainRes = uncertainFixture.run([immutableShaRef, "--skip-storage-check"], "rollback-reload-fail", repoEnv);
  assert.notEqual(uncertainRes.status, 0);
  assert.equal(
    uncertainFixture.calls().some((c) => c.startsWith("docker image rm ")),
    false,
    "must skip image pruning on uncertain routing state",
  );

  // Failure in docker image rm or container inspection logs a warning but does NOT fail a confirmed deploy.
  for (const [scenario, expectedWarn] of [
    ["prune-rm-fail", /Warning: failed to prune old image/],
    ["prune-ps-fail", /Warning: unable to list containers; skipping old image cleanup/],
    ["prune-inspect-fail", /Warning: unable to inspect deployed image ID/],
    ["prune-container-inspect-fail", /Warning: unable to inspect container/],
  ]) {
    const f = fixture(t, { activeUpstream: "app-blue" });
    const res = f.run([immutableShaRef, "--skip-storage-check"], scenario, repoEnv);
    assert.equal(res.status, 0, `${scenario} must not fail deploy: ${res.stderr}`);
    assert.match(res.stderr, expectedWarn, scenario);
    if (scenario !== "prune-rm-fail") {
      assert.equal(
        f.calls().some((c) => c.startsWith("docker image rm ")),
        false,
        `${scenario} must not remove images when preservation set is incomplete`,
      );
    }
  }
});

test("derives repository accurately for registry-port and digest image references during post-cutover cleanup", (t) => {
  const oldId = "sha256:" + "d".repeat(64);
  const f = fixture(t, { activeUpstream: "app-blue" });
  const res = f.run(
    ["localhost:5000/owner/shbs-app:sha-1234567", "--skip-storage-check"],
    "normal",
    {
      STUB_BLUE_SLOT_CID: "cid-prev\n",
      STUB_REPO_DIGESTS: `localhost:5000/owner/shbs-app@sha256:${"a".repeat(64)}\\n`,
      STUB_REPO_IMAGE_IDS: `${oldId}\n`,
      STUB_ALL_CONTAINER_IDS: "cid-current\n",
    },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.ok(
    f.calls().includes(
      "docker images --no-trunc --format {{.ID}} -- localhost:5000/owner/shbs-app",
    ),
    "must preserve registry:port when stripping :tag",
  );
  assert.ok(f.calls().includes(`docker image rm -- ${oldId}`));
});

test("fails closed when previous-slot container lookup returns empty, while allowing pruning on genuine first deployment", (t) => {
  const currentId = "sha256:" + "1".repeat(64);
  const oldId = "sha256:" + "f".repeat(64);

  // PREVIOUS_SLOT=app-blue is active, yet `docker compose ps -a -q app-blue` succeeds with empty output.
  // Must fail closed and skip cleanup instead of risking deletion of the rollback image.
  const emptyPrevFixture = fixture(t, { activeUpstream: "app-blue" });
  const emptyPrevRes = emptyPrevFixture.run(
    [immutableShaRef, "--skip-storage-check"],
    "normal",
    {
      STUB_CURRENT_IMAGE_ID: currentId,
      STUB_BLUE_SLOT_CID: "",
      STUB_ALL_CONTAINER_IDS: "cid-current\n",
      STUB_REPO_IMAGE_IDS: `${currentId}\n${oldId}\n`,
    },
  );
  assert.equal(emptyPrevRes.status, 0, emptyPrevRes.stderr);
  assert.match(
    emptyPrevRes.stderr,
    /pre-cutover rollback image inspection was incomplete or ambiguous; skipping old image cleanup/,
  );
  assert.equal(
    emptyPrevFixture.calls().some((c) => c.startsWith("docker image rm ")),
    false,
    "must not prune when active PREVIOUS_SLOT returns empty container lookup",
  );

  // Genuine first deployment (no active/previous slot): pruning still runs safely and preserves current image.
  const firstDeployFixture = fixture(t, { liveUpstream: "" });
  const firstDeployRes = firstDeployFixture.run(
    [immutableShaRef, "--skip-storage-check"],
    "normal",
    {
      STUB_RUNNING_SERVICES: "",
      STUB_LEGACY_RUNNING_SERVICES: "",
      STUB_CURRENT_IMAGE_ID: currentId,
      STUB_ALL_CONTAINER_IDS: "cid-current\n",
      STUB_REPO_IMAGE_IDS: `${currentId}\n${oldId}\n`,
    },
  );
  assert.equal(firstDeployRes.status, 0, firstDeployRes.stderr);
  assert.match(firstDeployRes.stdout, /Active slot: none; target slot: app-blue/);
  assert.deepEqual(
    firstDeployFixture.calls().filter((c) => c.startsWith("docker image rm ")),
    [`docker image rm -- ${oldId}`],
  );
});

test("preserves newer staged images and images with uncertain creation metadata during post-cutover cleanup", (t) => {
  const currentId = "sha256:" + "1".repeat(64);
  const prevId = "sha256:" + "2".repeat(64);
  const oldId = "sha256:" + "a".repeat(64);
  const newerStagedId = "sha256:" + "9".repeat(64);
  const uncertainId = "sha256:" + "8".repeat(64);

  const f = fixture(t, { activeUpstream: "app-blue" });
  const res = f.run([immutableShaRef, "--skip-storage-check"], "normal", {
    STUB_CURRENT_IMAGE_ID: currentId,
    STUB_PREV_IMAGE_ID: prevId,
    STUB_BLUE_SLOT_CID: "cid-prev\n",
    STUB_ALL_CONTAINER_IDS: "cid-current\n",
    STUB_NEWER_IMAGE_ID: newerStagedId,
    STUB_NEWER_IMAGE_CREATED: "2026-12-26T15:00:00Z",
    STUB_UNCERTAIN_IMAGE_ID: uncertainId,
    STUB_UNCERTAIN_IMAGE_CREATED: "0001-01-01T00:00:00Z",
    STUB_CURRENT_IMAGE_CREATED: "2026-12-20T12:00:00.5Z",
    STUB_OLD_IMAGE_CREATED: "2026-12-20T12:00:00.4Z",
    STUB_REPO_IMAGE_IDS: [
      currentId,
      prevId,
      newerStagedId,
      uncertainId,
      oldId,
      "",
    ].join("\n"),
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /skipping image .* with uncertain creation metadata/);
  assert.deepEqual(
    f.calls().filter((c) => c.startsWith("docker image rm ")),
    [`docker image rm -- ${oldId}`],
    "must prune only strictly older unreferenced images, preserving newer staged and uncertain-metadata images",
  );
});

test("preserves prior distinct tested release on same-image redeployment and fails closed on ambiguous or failed rollback inspection", (t) => {
  const imageB = "sha256:" + "b".repeat(64);
  const imageA = "sha256:" + "a".repeat(64);
  const imageOld = "sha256:" + "c".repeat(64);

  // Active blue=B, stopped green=A, redeploying B: both containers now hold B,
  // so pruning must NOT delete prior distinct tested release A.
  const sameImageFixture = fixture(t, { activeUpstream: "app-blue" });
  const sameRes = sameImageFixture.run(
    [immutableShaRef, "--skip-storage-check"],
    "normal",
    {
      STUB_CURRENT_IMAGE_ID: imageB,
      STUB_PREV_IMAGE_ID: imageB,
      STUB_TARGET_PREV_IMAGE_ID: imageA,
      STUB_BLUE_SLOT_CID: "cid-prev\n",
      STUB_GREEN_SLOT_CID: "cid-target-prev\n",
      STUB_ALL_CONTAINER_IDS: "cid-current\ncid-prev\n",
      STUB_REPO_IMAGE_IDS: `${imageB}\n${imageA}\n${imageOld}\n`,
    },
  );
  assert.equal(sameRes.status, 0, sameRes.stderr);
  assert.match(sameRes.stdout, /Redeployed identical image ID; skipping old image cleanup/);
  assert.equal(
    sameImageFixture.calls().some((c) => c.startsWith("docker image rm ")),
    false,
    "must not remove prior distinct release A on same-image redeployment",
  );

  // Ambiguous (>1) container IDs returned for a slot must fail closed and skip pruning.
  const ambiguousFixture = fixture(t, { activeUpstream: "app-blue" });
  const ambiguousRes = ambiguousFixture.run(
    [immutableShaRef, "--skip-storage-check"],
    "normal",
    {
      STUB_CURRENT_IMAGE_ID: imageB,
      STUB_PREV_IMAGE_ID: imageA,
      STUB_BLUE_SLOT_CID: "cid-prev\ncid-stopped\n",
      STUB_ALL_CONTAINER_IDS: "cid-current\n",
      STUB_REPO_IMAGE_IDS: `${imageB}\n${imageOld}\n`,
    },
  );
  assert.equal(ambiguousRes.status, 0, ambiguousRes.stderr);
  assert.match(
    ambiguousRes.stderr,
    /pre-cutover rollback image inspection was incomplete or ambiguous; skipping old image cleanup/,
  );
  assert.equal(
    ambiguousFixture.calls().some((c) => c.startsWith("docker image rm ")),
    false,
    "must fail closed when slot container IDs are ambiguous",
  );

  // Failed pre-cutover slot inspection (ps or inspect error) must also fail closed without failing deploy.
  for (const [label, scenario, env] of [
    ["slot ps failure", "prune-slot-ps-fail", {}],
    ["slot inspect failure", "normal", { STUB_BLUE_SLOT_CID: "cid-bad\n" }],
  ]) {
    const f = fixture(t, { activeUpstream: "app-blue" });
    const res = f.run([immutableShaRef, "--skip-storage-check"], scenario, {
      STUB_CURRENT_IMAGE_ID: imageB,
      STUB_ALL_CONTAINER_IDS: "cid-current\n",
      STUB_REPO_IMAGE_IDS: `${imageB}\n${imageOld}\n`,
      ...env,
    });
    assert.equal(res.status, 0, `${label}: ${res.stderr}`);
    assert.match(
      res.stderr,
      /pre-cutover rollback image inspection was incomplete or ambiguous; skipping old image cleanup/,
      label,
    );
    assert.equal(
      f.calls().some((c) => c.startsWith("docker image rm ")),
      false,
      `${label}: must skip pruning`,
    );
  }
});

test("skips old image pruning on --rollback even when unreferenced older repo images exist", (t) => {
  const oldId = "sha256:" + "e".repeat(64);
  const f = fixture(t, { activeUpstream: "app-blue" });
  const deploy1 = f.run([immutableShaRef, "--skip-storage-check"], "normal");
  assert.equal(deploy1.status, 0, deploy1.stderr);

  const rb = f.run(["--rollback"], "normal", {
    STUB_ALL_CONTAINER_IDS: "cid-current\n",
    STUB_REPO_IMAGE_IDS: `${oldId}\n`,
  });
  assert.equal(rb.status, 0, rb.stderr);
  assert.equal(
    f.calls().some((c) => c.startsWith("docker image rm ")),
    false,
    "--rollback must never run post-cutover image pruning",
  );
});

test("rejects blank OPS_METRICS_TOKEN, low physical MemAvailable, 3xx/non-health public verify, and OOM-killed slots; supports advisory retry and --rollback", (t) => {
  // 1. Blank OPS_METRICS_TOKEN fails closed unless DEPLOY_ALLOW_BLANK_METRICS_TOKEN=1.
  const fBlank = fixture(t, { activeUpstream: "app-blue" });
  writeFileSync(path.join(fBlank.directory, ".env"), "DOMAIN='tutoring.invalid'\nPOSTGRES_DB='fixture'\nOPS_METRICS_TOKEN=''\n");
  const blankRes = fBlank.run([immutableShaRef]);
  assert.notEqual(blankRes.status, 0);
  assert.match(blankRes.stderr, /OPS_METRICS_TOKEN must be configured/);

  // 2. Low physical MemAvailable aborts fail-closed even when SwapFree is large.
  const fLowMem = fixture(t, { activeUpstream: "app-blue" });
  const meminfo = path.join(fLowMem.directory, "meminfo");
  writeFileSync(meminfo, "MemTotal: 2097152 kB\nMemAvailable: 65536 kB\nSwapFree: 2097152 kB\n");
  const lowMemRes = fLowMem.run([immutableShaRef], "normal", {
    DEPLOY_MIN_AVAIL_RAM_MIB: "256",
    DEPLOY_MEMINFO_FILE: meminfo,
  });
  assert.notEqual(lowMemRes.status, 0);
  assert.match(lowMemRes.stderr, /Insufficient physical RAM/);

  // 3. 3xx redirect and HTML 200 fail post-cutover verification and roll back.
  for (const scenario of ["post-cutover-redirect", "post-cutover-bad-body"]) {
    const fVerify = fixture(t, { activeUpstream: "app-blue" });
    const vRes = fVerify.run([immutableShaRef], scenario);
    assert.notEqual(vRes.status, 0, scenario);
    assert.match(vRes.stderr, /Post-cutover health verification failed/, scenario);
  }

  // 4. OOM-killed target slot aborts fast.
  const fOom = fixture(t, { activeUpstream: "app-blue" });
  const oomRes = fOom.run([immutableShaRef], "slot-oom-killed");
  assert.notEqual(oomRes.status, 0);
  assert.match(oomRes.stderr, /was OOM-killed/);

  // 5. Advisory lock timeout retries when _prisma_migrations hash is unchanged.
  const fAdv = fixture(t, { activeUpstream: "app-blue" });
  const advRes = fAdv.run([immutableShaRef], "advisory-lock-retry");
  assert.equal(advRes.status, 0, advRes.stderr);
  assert.match(advRes.stderr, /Advisory lock contention on attempt 1\/3/);

  // 6. SCHEMA_AHEAD blocks by default and succeeds with --allow-schema-ahead.
  const fAhead = fixture(t, { activeUpstream: "app-blue" });
  const aheadBlocked = fAhead.run([immutableShaRef], "schema-ahead");
  assert.notEqual(aheadBlocked.status, 0);
  assert.match(aheadBlocked.stderr, /SCHEMA_AHEAD/);
  const aheadAllowed = fAhead.run([immutableShaRef, "--allow-schema-ahead"], "schema-ahead");
  assert.equal(aheadAllowed.status, 0, aheadAllowed.stderr);

  // 7. --rollback uses local image ledger without pulling and refuses across migrations by default.
  const fRb = fixture(t, { activeUpstream: "app-blue" });
  const deploy1 = fRb.run([immutableShaRef], "normal");
  assert.equal(deploy1.status, 0, deploy1.stderr);
  const rbOk = fRb.run(["--rollback"], "normal");
  assert.equal(rbOk.status, 0, rbOk.stderr);
  assert.equal(fRb.upstreamCaddy(), "reverse_proxy app-blue:3000 {\n\timport proxy_common\n}\n");
  assert.equal(fRb.calls().filter((c) => c.startsWith("docker pull")).length, 1, "rollback must never run docker pull");
});

test("rejects malformed rollback ledger where PREVIOUS_SLOT == ACTIVE_SLOT with zero Compose mutations (H2)", (t) => {
  const f = fixture(t, { activeUpstream: "app-blue", liveUpstream: "app-blue" });
  writeFileSync(
    path.join(f.directory, ".caddy-state", "release-state.env"),
    [
      "CURRENT_SLOT=app-blue",
      `CURRENT_IMAGE=${immutableShaRef}`,
      `CURRENT_IMAGE_ID=sha256:${"b".repeat(64)}`,
      "PREVIOUS_SLOT=app-blue",
      `PREVIOUS_IMAGE=${immutableShaRef}`,
      `PREVIOUS_IMAGE_ID=sha256:${"c".repeat(64)}`,
      "LAST_DEPLOY_APPLIED_MIGRATIONS=0",
      "LAST_DEPLOY_BACKUP_HOLD=",
      "",
    ].join("\n"),
  );
  const res = f.run(["--rollback"], "normal", {
    STUB_PREVIOUS_IMAGE_ID: "b".repeat(64),
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /PREVIOUS_SLOT \(app-blue\) equals active slot \(app-blue\)/);
  const calls = f.calls();
  assert.equal(calls.some((c) => c.includes(" run ")), false);
  assert.equal(calls.some((c) => c.includes(" up -d ")), false);
  assert.equal(calls.some((c) => c.includes("caddy reload")), false);
  assert.equal(calls.some((c) => c.includes(" stop ")), false);
});

test("fails explicitly and keeps both slots running on ledger persistence failure, then next deploy inspects actual live container image ID (H3, M4)", (t) => {
  const f = fixture(t, { activeUpstream: "app-blue", liveUpstream: "app-blue" });
  // Seed an older ledger pointing at stale image dddd...
  const staleId = `sha256:${"d".repeat(64)}`;
  const deploy1Id = `sha256:${"1".repeat(64)}`;
  const deploy2Id = `sha256:${"2".repeat(64)}`;
  writeFileSync(
    path.join(f.directory, ".caddy-state", "release-state.env"),
    [
      "CURRENT_SLOT=app-blue",
      "CURRENT_IMAGE=ghcr.io/owner/shbs-peer-tutoring-website:sha-0000001",
      `CURRENT_IMAGE_ID=${staleId}`,
      "PREVIOUS_SLOT=app-green",
      "PREVIOUS_IMAGE=ghcr.io/owner/shbs-peer-tutoring-website:sha-0000000",
      `PREVIOUS_IMAGE_ID=sha256:${"e".repeat(64)}`,
      "LAST_DEPLOY_APPLIED_MIGRATIONS=0",
      "LAST_DEPLOY_BACKUP_HOLD=",
      "",
    ].join("\n"),
  );

  // Deploy 1 cuts over to app-green (deploy1Id) but ledger rename fails -> MUST fail non-zero and keep BOTH slots running!
  const res1 = f.run([immutableShaRef], "ledger-rename-fail", {
    STUB_IMAGE_ID: "1".repeat(64),
    STUB_PREVIOUS_IMAGE_ID: "d".repeat(64),
  });
  assert.notEqual(res1.status, 0);
  assert.match(res1.stderr, /persisting release ledger .* failed/i);
  assert.match(res1.stderr, /Keeping both app-blue and app-green running/);
  assert.equal(
    f.calls().some((c) => c.includes(" stop --timeout 20 ")),
    false,
    "must keep both slots running when ledger write fails",
  );

  // Deploy 2 runs against live app-green (whose real container image is deploy1Id, while stale ledger still says app-blue/staleId).
  const res2 = f.run([immutableDigestRef], "normal", {
    STUB_IMAGE_ID: "2".repeat(64),
    STUB_PREVIOUS_IMAGE_ID: "1".repeat(64),
  });
  assert.equal(res2.status, 0, res2.stderr);
  const ledgerAfter2 = readFileSync(
    path.join(f.directory, ".caddy-state", "release-state.env"),
    "utf8",
  );
  assert.match(ledgerAfter2, new RegExp(`CURRENT_SLOT=app-blue`));
  assert.match(ledgerAfter2, new RegExp(`CURRENT_IMAGE_ID=${deploy2Id}`));
  assert.match(ledgerAfter2, new RegExp(`PREVIOUS_SLOT=app-green`));
  assert.match(
    ledgerAfter2,
    new RegExp(`PREVIOUS_IMAGE_ID=${deploy1Id}`),
    "must record actual active container image ID rather than stale ledger value",
  );
  assert.equal(ledgerAfter2.includes(staleId), false);
});

test("fails closed on strict migration checker (status, rc) mismatch, truncated JSON, missing stateHash, and nested misleading status (H4)", (t) => {
  for (const [label, scenario] of [
    ["mismatched UP_TO_DATE + exit 1", "mig-mismatched-rc"],
    ["truncated JSON", "mig-truncated-json"],
    ["missing stateHash on PENDING", "mig-missing-hash"],
    ["nested misleading UP_TO_DATE status", "mig-nested-status"],
  ]) {
    const f = fixture(t, { activeUpstream: "app-blue" });
    const res = f.run([immutableShaRef], scenario);
    assert.notEqual(res.status, 0, `expected failure for ${label}`);
    const calls = f.calls();
    assert.equal(calls.includes("backup"), false, `${label}: must abort before backup`);
    assert.equal(calls.some((c) => c.includes("migrate deploy")), false, `${label}: must abort before DDL`);
    assert.equal(calls.some((c) => c.includes(" up -d ")), false, `${label}: must abort before starting slot`);
  }
});

test("strictly validates complete public health JSON result.data.json.ok === true and rolls back malformed/nested/false payloads (H5)", (t) => {
  for (const [label, scenario] of [
    ["truncated JSON", "post-cutover-truncated-json"],
    ["nested sibling ok:true with real ok:false", "post-cutover-nested-ok"],
    ["string ok:'true'", "post-cutover-string-ok"],
    ["boolean ok:false", "post-cutover-false-ok"],
  ]) {
    const f = fixture(t, { activeUpstream: "app-blue" });
    const res = f.run([immutableShaRef], scenario);
    assert.notEqual(res.status, 0, `expected rollback failure for ${label}`);
    assert.match(res.stderr, /Post-cutover health verification failed/, label);
  }
});

test("fails closed if local immutable image ID cannot be inspected after docker pull (M1)", (t) => {
  for (const scenario of ["image-inspect-empty", "image-inspect-fail"]) {
    const f = fixture(t, { activeUpstream: "app-blue" });
    const res = f.run([immutableShaRef], scenario);
    assert.notEqual(res.status, 0, scenario);
    assert.match(res.stderr, /Failed to resolve local immutable image ID/, scenario);
    const calls = f.calls();
    assert.equal(calls.some((c) => c.includes(" run ")), false);
    assert.equal(calls.some((c) => c.includes(" up -d ")), false);
  }
});

test("retries ONLY explicit advisory-lock contention and aborts retry if _prisma_migrations hash changes during backoff (M2)", (t) => {
  // (a) Generic P1002 without advisory-lock context must NOT retry.
  const fGeneric = fixture(t, { activeUpstream: "app-blue" });
  const genericRes = fGeneric.run([immutableShaRef], "generic-p1002-no-retry");
  assert.notEqual(genericRes.status, 0);
  assert.equal(
    fGeneric.calls().filter((c) => c.includes("migrate deploy")).length,
    1,
    "generic P1002 without advisory-lock context must not be retried",
  );

  // (b) Hash mutation detected immediately after backoff sleep aborts retry fail-closed.
  const fMutated = fixture(t, { activeUpstream: "app-blue" });
  const mutatedRes = fMutated.run([immutableShaRef], "advisory-hash-mutated-during-backoff");
  assert.notEqual(mutatedRes.status, 0);
  assert.match(mutatedRes.stderr, /_prisma_migrations changed or became non-retryable during advisory-lock backoff/);
  assert.equal(
    fMutated.calls().filter((c) => c.includes("migrate deploy")).length,
    1,
    "mutated hash during backoff must prevent second migrate deploy attempt",
  );
});

test("requires exact published backup (sha256:...) digest and re-verifies digest & fsync under .backup.lock before DDL (M3, M4)", (t) => {
  for (const [label, scenario, errPattern] of [
    ["missing (sha256:...) digest in backup output", "backup-missing-sha256", /did not emit a verifiable published archive path and sha256 digest/],
    ["tampered backup archive before DDL", "backup-corrupted-before-ddl", /SHA-256 mismatch under \.backup\.lock/],
    ["fsync failure on .hold marker", "sync-hold-fail", /Failed to fsync recovery hold marker/],
  ]) {
    const f = fixture(t, { activeUpstream: "app-blue" });
    const res = f.run([immutableShaRef], scenario);
    assert.notEqual(res.status, 0, label);
    assert.match(res.stderr, errPattern, label);
    assert.equal(
      f.calls().some((c) => c.includes("migrate deploy")),
      false,
      `${label}: must abort before DDL`,
    );
  }
});

test("propagates sync durability failures on upstream directory and ledger while preserving both slots (M4)", (t) => {
  const fDir = fixture(t, { activeUpstream: "app-blue" });
  const dirRes = fDir.run([immutableShaRef], "sync-upstream-dir-fail");
  assert.notEqual(dirRes.status, 0);
  assert.match(dirRes.stderr, /UNCERTAIN ROUTING STATE/);
  assert.equal(fDir.calls().some((c) => c.includes(" stop --timeout 20 ")), false);

  const fLedger = fixture(t, { activeUpstream: "app-blue" });
  const ledgerRes = fLedger.run([immutableShaRef], "sync-ledger-fail");
  assert.notEqual(ledgerRes.status, 0);
  assert.match(ledgerRes.stderr, /persisting release ledger .* failed/i);
  assert.equal(fLedger.calls().some((c) => c.includes(" stop --timeout 20 ")), false);
});

test("detects exited and missing candidate containers immediately via ps --all -q (M6)", (t) => {
  const fExited = fixture(t, { activeUpstream: "app-blue" });
  const exitedRes = fExited.run([immutableShaRef], "slot-exited");
  assert.notEqual(exitedRes.status, 0);
  assert.match(exitedRes.stderr, /exited or is crash-looping \(running=false/);
  assert.ok(fExited.calls().some((c) => c.includes(" ps --all -q app-green")));

  const fMissing = fixture(t, { activeUpstream: "app-blue" });
  const missingRes = fMissing.run([immutableShaRef], "slot-missing");
  assert.notEqual(missingRes.status, 0);
  assert.match(missingRes.stderr, /container is missing \(docker compose ps --all -q returned empty\)/);
});

test("rejects blank OPS_METRICS_TOKEN in .env even when host shell exports OPS_METRICS_TOKEN (M8)", (t) => {
  const f = fixture(t, { activeUpstream: "app-blue" });
  writeFileSync(
    path.join(f.directory, ".env"),
    "DOMAIN='tutoring.invalid'\nPOSTGRES_DB='fixture'\nBACKUP_DIR='backups'\nOPS_METRICS_TOKEN=''\n",
  );
  const res = f.run([immutableShaRef], "pending-migrations", {
    OPS_METRICS_TOKEN: "host-only-shell-token-not-in-dotenv",
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /OPS_METRICS_TOKEN must be configured in \.env/);
  assert.deepEqual(f.calls(), []);
});

test("fails closed on forward deploy when active-slot image inspection fails or returns multiple containers (never trusts stale ledger)", (t) => {
  for (const [label, scenario] of [
    ["docker inspect failure on active slot", "active-inspect-fail"],
    ["multiple running container IDs for active slot", "active-inspect-multi-cid"],
  ]) {
    const f = fixture(t, { activeUpstream: "app-blue", liveUpstream: "app-blue" });
    writeFileSync(
      path.join(f.directory, ".caddy-state", "release-state.env"),
      [
        "CURRENT_SLOT=app-blue",
        "CURRENT_IMAGE=ghcr.io/owner/shbs-peer-tutoring-website:sha-0000001",
        `CURRENT_IMAGE_ID=sha256:${"d".repeat(64)}`,
        "PREVIOUS_SLOT=app-green",
        "PREVIOUS_IMAGE=ghcr.io/owner/shbs-peer-tutoring-website:sha-0000000",
        `PREVIOUS_IMAGE_ID=sha256:${"e".repeat(64)}`,
        "LAST_DEPLOY_APPLIED_MIGRATIONS=0",
        "LAST_DEPLOY_BACKUP_HOLD=",
        "",
      ].join("\n"),
    );
    const res = f.run([immutableShaRef], scenario);
    assert.notEqual(res.status, 0, label);
    assert.match(res.stderr, /Failed to inspect unambiguous immutable image ID for active slot app-blue/, label);
    const calls = f.calls();
    assert.equal(calls.some((c) => c.startsWith("docker pull")), false, `${label}: must abort before pull`);
    assert.equal(calls.some((c) => c.includes(" up -d ")), false, `${label}: must abort before starting candidate`);
    assert.equal(calls.some((c) => c.includes("caddy reload")), false, `${label}: must abort before cutover`);
  }
});

test("fails closed on --rollback when live active slot image ID disagrees with ledger CURRENT_IMAGE_ID", (t) => {
  const f = fixture(t, { activeUpstream: "app-green", liveUpstream: "app-green" });
  writeFileSync(
    path.join(f.directory, ".caddy-state", "release-state.env"),
    [
      "CURRENT_SLOT=app-green",
      `CURRENT_IMAGE=${immutableShaRef}`,
      `CURRENT_IMAGE_ID=sha256:${"b".repeat(64)}`,
      "PREVIOUS_SLOT=app-blue",
      `PREVIOUS_IMAGE=${immutableDigestRef}`,
      `PREVIOUS_IMAGE_ID=sha256:${"c".repeat(64)}`,
      "LAST_DEPLOY_APPLIED_MIGRATIONS=0",
      "LAST_DEPLOY_BACKUP_HOLD=",
      "",
    ].join("\n"),
  );
  const res = f.run(["--rollback"], "normal", {
    STUB_PREVIOUS_IMAGE_ID: "f".repeat(64),
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /CURRENT_IMAGE_ID .* disagrees with live app-green image ID/);
  const calls = f.calls();
  assert.equal(calls.some((c) => c.includes(" run ")), false);
  assert.equal(calls.some((c) => c.includes(" up -d ")), false);
  assert.equal(calls.some((c) => c.includes("caddy reload")), false);
  assert.equal(calls.some((c) => c.includes(" stop ")), false);
});

test("fails closed before cutover when .caddy-state/release-state.env or upstream.caddy is a directory", (t) => {
  const fLedgerDir = fixture(t, { activeUpstream: "app-blue", liveUpstream: "app-blue" });
  mkdirSync(path.join(fLedgerDir.directory, ".caddy-state", "release-state.env"));
  const res1 = fLedgerDir.run([immutableShaRef], "normal");
  assert.notEqual(res1.status, 0);
  assert.match(res1.stderr, /Refusing directory or symlink state file destination .*release-state\.env/);
  assert.deepEqual(fLedgerDir.calls(), []);

  const fUpstreamDir = fixture(t, { liveUpstream: "app-blue" });
  mkdirSync(path.join(fUpstreamDir.directory, ".caddy-state", "upstream.caddy"), { recursive: true });
  const res2 = fUpstreamDir.run([immutableShaRef], "normal");
  assert.notEqual(res2.status, 0);
  assert.match(res2.stderr, /Refusing directory or symlink state file destination .*upstream\.caddy/);
  assert.deepEqual(fUpstreamDir.calls(), []);
});

test("parses Compose .env inline comments and quotes strictly for OPS_METRICS_TOKEN", (t) => {
  for (const [label, tokenLine] of [
    ["empty double-quoted with inline comment", 'OPS_METRICS_TOKEN="" # provision later'],
    ["empty single-quoted with inline comment", "OPS_METRICS_TOKEN='' # later"],
    ["empty unquoted with inline comment", "OPS_METRICS_TOKEN= # comment"],
    ["unclosed double quote with inline comment", 'OPS_METRICS_TOKEN="unclosed # comment'],
    ["unclosed single quote", "OPS_METRICS_TOKEN='unclosed"],
  ]) {
    const f = fixture(t, { activeUpstream: "app-blue" });
    writeFileSync(
      path.join(f.directory, ".env"),
      `DOMAIN='tutoring.invalid'\nPOSTGRES_DB='fixture'\nBACKUP_DIR='backups'\n${tokenLine}\n`,
    );
    const res = f.run([immutableShaRef], "normal");
    assert.notEqual(res.status, 0, `expected rejection for ${label}`);
    assert.match(res.stderr, /OPS_METRICS_TOKEN must be configured in \.env/, label);
    assert.deepEqual(f.calls(), []);
  }

  const fValid = fixture(t, { activeUpstream: "app-blue" });
  writeFileSync(
    path.join(fValid.directory, ".env"),
    `DOMAIN='tutoring.invalid'\nPOSTGRES_DB='fixture'\nBACKUP_DIR='backups'\nOPS_METRICS_TOKEN="valid-token" # ok\n`,
  );
  const okRes = fValid.run([immutableShaRef], "normal");
  assert.equal(okRes.status, 0, okRes.stderr);
});

test("fails closed on --rollback when ledger PREVIOUS_IMAGE_ID is missing even if PREVIOUS_IMAGE is set", (t) => {
  const f = fixture(t, { activeUpstream: "app-green", liveUpstream: "app-green" });
  writeFileSync(
    path.join(f.directory, ".caddy-state", "release-state.env"),
    [
      "CURRENT_SLOT=app-green",
      `CURRENT_IMAGE=${immutableShaRef}`,
      `CURRENT_IMAGE_ID=sha256:${"b".repeat(64)}`,
      "PREVIOUS_SLOT=app-blue",
      "PREVIOUS_IMAGE=ghcr.io/org/app:latest",
      "PREVIOUS_IMAGE_ID=",
      "LAST_DEPLOY_APPLIED_MIGRATIONS=0",
      "LAST_DEPLOY_BACKUP_HOLD=",
      "",
    ].join("\n"),
  );
  const res = f.run(["--rollback"], "normal", {
    STUB_PREVIOUS_IMAGE_ID: "b".repeat(64),
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /does not record a valid immutable PREVIOUS_IMAGE_ID/);
  const calls = f.calls();
  assert.equal(calls.some((c) => c.includes(" run ")), false);
  assert.equal(calls.some((c) => c.includes(" up -d ")), false);
  assert.equal(calls.some((c) => c.includes("caddy reload")), false);
  assert.equal(calls.some((c) => c.includes(" stop ")), false);
});

test("normalizes leading-zero decimal integer env vars (08/09) cleanly without Bash octal arithmetic errors", (t) => {
  const f = fixture(t, { activeUpstream: "app-blue" });
  const res = f.run([immutableShaRef], "normal", {
    DEPLOY_HEALTH_TIMEOUT: "08",
    DEPLOY_VERIFY_RETRIES: "02",
    DEPLOY_STORAGE_PEAK_GIB: "08",
  });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(
    f.calls().some((c) => c.startsWith("storage ") && c.endsWith(" 8")),
    `expected normalized base-10 storage peak GiB '8' in calls:\n${f.calls().join("\n")}`,
  );
});

test("rejects unescaped Compose variable interpolation in .env OPS_METRICS_TOKEN while allowing single-quoted and $$-escaped literals", (t) => {
  for (const [label, tokenLine] of [
    ["unquoted ${VAR:-} interpolation", "OPS_METRICS_TOKEN=${REVIEW_ABSENT_TOKEN:-}"],
    ["double-quoted ${VAR:-} interpolation", 'OPS_METRICS_TOKEN="${REVIEW_ABSENT_TOKEN:-}"'],
    ["unquoted $VAR interpolation", "OPS_METRICS_TOKEN=$MISSING_VAR"],
  ]) {
    const f = fixture(t, { activeUpstream: "app-blue" });
    writeFileSync(
      path.join(f.directory, ".env"),
      `DOMAIN='tutoring.invalid'\nPOSTGRES_DB='fixture'\nBACKUP_DIR='backups'\n${tokenLine}\n`,
    );
    const res = f.run([immutableShaRef], "pending-migrations");
    assert.notEqual(res.status, 0, `expected rejection for ${label}`);
    assert.match(res.stderr, /do not use \$VAR\/\$\{\.\.\.\} interpolation in \.env for OPS_METRICS_TOKEN/, label);
    assert.deepEqual(f.calls(), [], `${label}: must fail before pull or migrations`);
  }

  for (const [label, tokenLine] of [
    ["single-quoted literal with ${...}", "OPS_METRICS_TOKEN='${LITERAL_SINGLE_QUOTED}'"],
    ["double-quoted escaped $$ literal", 'OPS_METRICS_TOKEN="tok$$en"'],
  ]) {
    const f = fixture(t, { activeUpstream: "app-blue" });
    writeFileSync(
      path.join(f.directory, ".env"),
      `DOMAIN='tutoring.invalid'\nPOSTGRES_DB='fixture'\nBACKUP_DIR='backups'\n${tokenLine}\n`,
    );
    const res = f.run([immutableShaRef], "normal");
    assert.equal(res.status, 0, `${label}: ${res.stderr}`);
  }
});

test("fails closed on --rollback when Caddy live config has no recognized app upstream (static-response route) instead of inferring from upstream.caddy", (t) => {
  const f = fixture(t, { activeUpstream: "app-blue", liveUpstream: "app-blue" });
  writeFileSync(
    path.join(f.directory, ".caddy-state", "release-state.env"),
    [
      "CURRENT_SLOT=app-blue",
      `CURRENT_IMAGE=${immutableShaRef}`,
      `CURRENT_IMAGE_ID=sha256:${"b".repeat(64)}`,
      "PREVIOUS_SLOT=app-green",
      `PREVIOUS_IMAGE=${immutableDigestRef}`,
      `PREVIOUS_IMAGE_ID=sha256:${"c".repeat(64)}`,
      "LAST_DEPLOY_APPLIED_MIGRATIONS=0",
      "LAST_DEPLOY_BACKUP_HOLD=",
      "",
    ].join("\n"),
  );
  const res = f.run(["--rollback"], "caddy-live-static-route", {
    STUB_PREVIOUS_IMAGE_ID: "b".repeat(64),
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Caddy live config has no recognized active app upstream/);
  const calls = f.calls();
  assert.equal(calls.some((c) => c.includes(" run ")), false, "must not run docker compose run");
  assert.equal(calls.some((c) => c.includes(" up -d ")), false, "must not run docker compose up");
  assert.equal(calls.some((c) => c.includes("caddy reload")), false, "must not reload Caddy");
  assert.equal(calls.some((c) => c.includes(" stop ")), false, "must not stop any slot");
});

test("refuses default POSTGRES_PASSWORD=password and invalid VERIFY_URL before touching Docker", (t) => {
  const fDefaultPw = fixture(t, {
    extraEnvLines: ["POSTGRES_PASSWORD='password'"],
  });
  const pwRes = fDefaultPw.run([immutableShaRef]);
  assert.notEqual(pwRes.status, 0);
  assert.match(pwRes.stderr, /Refusing default POSTGRES_PASSWORD=password/);
  assert.deepEqual(fDefaultPw.calls(), []);

  const fBadUrl = fixture(t);
  const urlRes = fBadUrl.run([immutableShaRef], "normal", {
    DEPLOY_VERIFY_URL: "ftp://invalid.example/health",
  });
  assert.notEqual(urlRes.status, 0);
  assert.match(urlRes.stderr, /VERIFY_URL must start with http:\/\/ or https:\/\//);
  assert.deepEqual(fBadUrl.calls(), []);
});

test("resolves pulled image @sha256: digest and enforces optional gh attestation verify (P1-20)", (t) => {
  const fOk = fixture(t, { activeUpstream: "app-blue" });
  const ok = fOk.run([immutableShaRef, "--skip-storage-check"], "normal", {
    DEPLOY_VERIFY_ATTESTATION: "1",
    DEPLOY_GITHUB_REPO: "Owner/shbs-peer-tutoring-website",
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Resolved pulled image digest: ghcr\.io\/owner\/shbs-peer-tutoring-website@sha256:a{64}/);
  const ghCall = fOk.calls().find((c) => c.startsWith("gh "));
  assert.ok(ghCall, "expected gh attestation verify call");
  assert.match(ghCall, /gh attestation verify oci:\/\/ghcr\.io\/owner\/shbs-peer-tutoring-website@sha256:a{64}/);
  assert.match(ghCall, /--signer-workflow Owner\/shbs-peer-tutoring-website\/\.github\/workflows\/docker-build\.yml/);

  const fFail = fixture(t, { activeUpstream: "app-blue" });
  const failed = fFail.run([immutableShaRef, "--skip-storage-check"], "attestation-fail", {
    DEPLOY_VERIFY_ATTESTATION: "1",
  });
  assert.notEqual(failed.status, 0);
  assert.equal(fFail.calls().some((c) => c.includes("--input-type=module -")), false);

  const fSkip = fixture(t, { activeUpstream: "app-blue" });
  const skipped = fSkip.run(
    [immutableShaRef, "--skip-storage-check", "--skip-attestation-verify"],
    "attestation-fail",
    { DEPLOY_VERIFY_ATTESTATION: "1" },
  );
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(fSkip.calls().some((c) => c.startsWith("gh ")), false);
});

test("reconciles non-superuser POSTGRES_APP_USER role over psql stdin without password on argv (P1-15)", (t) => {
  const f = fixture(t, {
    activeUpstream: "app-blue",
    extraEnvLines: [
      "POSTGRES_APP_USER='shbs_app'",
      "POSTGRES_APP_PASSWORD='app-role-secret-password'",
    ],
  });
  const res = f.run([immutableShaRef, "--skip-storage-check"], "pending-migrations");
  assert.equal(res.status, 0, res.stderr);
  const reconcileCalls = f.calls().filter((c) => c === "reconcile-role-sql");
  assert.equal(reconcileCalls.length, 2, "expected role reconciliation before and after migrate deploy");
  const sql = readFileSync(path.join(f.directory, "role-reconcile.sql"), "utf8");
  assert.match(sql, /NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT/);
  assert.match(sql, /REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public\."AuditLog" FROM "shbs_app"/);
  assert.match(sql, /GRANT UPDATE \(undone, "undoneAt"\) ON TABLE public\."AuditLog" TO "shbs_app"/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.lock_audit_log_for_account_deletion\(\) TO "shbs_app"/);
});

test("bridges legacy default-network db and caddy containers onto Compose backend and edge networks before migrations (C1)", (t) => {
  const f = fixture(t, {
    activeUpstream: "app-blue",
    extraEnvLines: [
      "POSTGRES_APP_USER='shbs_app'",
      "POSTGRES_APP_PASSWORD='app-role-secret-password'",
    ],
  });
  const res = f.run([immutableShaRef, "--skip-storage-check"], "normal", {
    STUB_COMPOSE_PROJECT: "shbs",
    STUB_DB_NETWORKS: "shbs_default",
    STUB_CADDY_NETWORKS: "shbs_default",
    STUB_EXISTING_NETWORKS: "shbs_default",
  });
  assert.equal(res.status, 0, res.stderr);

  const calls = f.calls();
  const createBackendIdx = calls.findIndex(
    (c) =>
      c ===
      "docker network create --internal --label com.docker.compose.project=shbs --label com.docker.compose.network=backend shbs_backend",
  );
  const connectDbIdx = calls.findIndex(
    (c) => c === "docker network connect --alias db shbs_backend db-cid-123",
  );
  const createEdgeIdx = calls.findIndex(
    (c) =>
      c ===
      "docker network create --label com.docker.compose.project=shbs --label com.docker.compose.network=edge shbs_edge",
  );
  const connectCaddyIdx = calls.findIndex(
    (c) => c === "docker network connect --alias caddy shbs_edge caddy-cid-123",
  );
  const reconcileIdx = calls.findIndex((c) => c === "reconcile-role-sql");
  const migrateStatusIdx = calls.findIndex((c) => c.includes("--input-type=module -"));

  for (const [label, idx] of [
    ["create backend", createBackendIdx],
    ["connect db", connectDbIdx],
    ["create edge", createEdgeIdx],
    ["connect caddy", connectCaddyIdx],
    ["reconcile role", reconcileIdx],
    ["migrate status", migrateStatusIdx],
  ]) {
    assert.ok(idx >= 0, `Expected '${label}' in calls:\n${calls.join("\n")}`);
  }
  assert.ok(createBackendIdx < connectDbIdx);
  assert.ok(connectDbIdx < reconcileIdx);
  assert.ok(createEdgeIdx < connectCaddyIdx);
  assert.ok(connectCaddyIdx < reconcileIdx);
  assert.ok(reconcileIdx < migrateStatusIdx);
  assert.match(
    res.stdout,
    /Note: legacy db\/caddy network bridging ran/,
    "expected post-cutover legacy network cleanup note when bridging ran",
  );

  // Fails closed before migrations if db is not running or network connect fails.
  const fNoDb = fixture(t, { activeUpstream: "app-blue" });
  const noDbRes = fNoDb.run([immutableShaRef, "--skip-storage-check"], "normal", {
    STUB_DB_MISSING: "1",
  });
  assert.notEqual(noDbRes.status, 0);
  assert.match(noDbRes.stderr, /Running 'db' container not found/);
  assert.equal(fNoDb.calls().some((c) => c.includes("--input-type=module -")), false);

  const fConnectFail = fixture(t, { activeUpstream: "app-blue" });
  const connectFailRes = fConnectFail.run(
    [immutableShaRef, "--skip-storage-check"],
    "network-connect-fail",
    {
      STUB_DB_NETWORKS: "shbs_default",
      STUB_EXISTING_NETWORKS: "shbs_default shbs_backend shbs_edge",
    },
  );
  assert.notEqual(connectFailRes.status, 0);
  assert.match(connectFailRes.stderr, /Failed to attach 'db'/);
  assert.equal(fConnectFail.calls().some((c) => c.includes("--input-type=module -")), false);
});

test("requires exact project-prefixed Compose networks (rejecting bare backend/edge) and validates existing network labels and Internal flag (C1)", (t) => {
  // Bare 'backend' and 'edge' must NOT satisfy project-prefixed shbs_backend / shbs_edge.
  const fBare = fixture(t, { activeUpstream: "app-blue" });
  const bareRes = fBare.run([immutableShaRef, "--skip-storage-check"], "normal", {
    STUB_COMPOSE_PROJECT: "shbs",
    STUB_DB_NETWORKS: "backend",
    STUB_CADDY_NETWORKS: "edge",
    STUB_EXISTING_NETWORKS: "backend edge",
  });
  assert.equal(bareRes.status, 0, bareRes.stderr);
  const bareCalls = fBare.calls();
  assert.ok(
    bareCalls.includes(
      "docker network create --internal --label com.docker.compose.project=shbs --label com.docker.compose.network=backend shbs_backend",
    ),
    `must create project-prefixed shbs_backend rather than accepting bare 'backend':\n${bareCalls.join("\n")}`,
  );
  assert.ok(
    bareCalls.includes("docker network connect --alias db shbs_backend db-cid-123"),
    "must attach db to project-prefixed shbs_backend",
  );
  assert.ok(
    bareCalls.includes(
      "docker network create --label com.docker.compose.project=shbs --label com.docker.compose.network=edge shbs_edge",
    ),
    `must create project-prefixed shbs_edge rather than accepting bare 'edge':\n${bareCalls.join("\n")}`,
  );
  assert.ok(
    bareCalls.includes("docker network connect --alias caddy shbs_edge caddy-cid-123"),
    "must attach caddy to project-prefixed shbs_edge",
  );

  // Fails closed when existing shbs_backend is non-internal or has mismatched Compose labels.
  for (const [label, extraEnv, expectedErr] of [
    [
      "non-internal backend network",
      { STUB_BACKEND_NETWORK_META: "false|shbs|backend" },
      /Compose network 'shbs_backend' is not marked internal/,
    ],
    [
      "backend network wrong project label",
      { STUB_BACKEND_NETWORK_META: "true|otherproj|backend" },
      /com\.docker\.compose\.project='otherproj' does not match expected project 'shbs'/,
    ],
    [
      "backend network wrong network label",
      { STUB_BACKEND_NETWORK_META: "true|shbs|default" },
      /com\.docker\.compose\.network='default' does not match expected network 'backend'/,
    ],
    [
      "edge network wrong project label",
      { STUB_EDGE_NETWORK_META: "false|otherproj|edge" },
      /com\.docker\.compose\.project='otherproj' does not match expected project 'shbs'/,
    ],
    [
      "edge network missing network label",
      { STUB_EDGE_NETWORK_META: "false|shbs|<no value>" },
      /com\.docker\.compose\.network='<missing>' does not match expected network 'edge'/,
    ],
    [
      "container missing com.docker.compose.project label (empty)",
      { STUB_COMPOSE_PROJECT: "", STUB_DB_NETWORKS: "backend", STUB_EXISTING_NETWORKS: "backend edge" },
      /missing label com\.docker\.compose\.project; refusing to reconcile ambiguous bare 'backend'/,
    ],
    [
      "container missing com.docker.compose.project label (<no value>)",
      { STUB_COMPOSE_PROJECT: "<no value>", STUB_DB_NETWORKS: "backend", STUB_EXISTING_NETWORKS: "backend edge" },
      /missing label com\.docker\.compose\.project; refusing to reconcile ambiguous bare 'backend'/,
    ],
  ]) {
    const fBad = fixture(t, { activeUpstream: "app-blue" });
    const badRes = fBad.run([immutableShaRef, "--skip-storage-check"], "normal", extraEnv);
    assert.notEqual(badRes.status, 0, `expected failure for ${label}`);
    assert.match(badRes.stderr, expectedErr, label);
    assert.equal(
      fBad.calls().some((c) => c.includes("--input-type=module -")),
      false,
      `${label}: must abort before migrations`,
    );
  }
});

test("rejects incomplete POSTGRES_APP_USER / POSTGRES_APP_PASSWORD pairs before touching Docker or migrations (C2)", (t) => {
  const fUserOnly = fixture(t, {
    activeUpstream: "app-blue",
    extraEnvLines: ["POSTGRES_APP_USER='shbs_app'"],
  });
  const userOnlyRes = fUserOnly.run([immutableShaRef, "--skip-storage-check"]);
  assert.notEqual(userOnlyRes.status, 0);
  assert.match(userOnlyRes.stderr, /POSTGRES_APP_USER is set without POSTGRES_APP_PASSWORD/);
  assert.deepEqual(fUserOnly.calls(), []);

  const fPasswordOnly = fixture(t, {
    activeUpstream: "app-blue",
    extraEnvLines: ["POSTGRES_APP_PASSWORD='app-role-secret-password'"],
  });
  const passwordOnlyRes = fPasswordOnly.run([immutableShaRef, "--skip-storage-check"]);
  assert.notEqual(passwordOnlyRes.status, 0);
  assert.match(passwordOnlyRes.stderr, /POSTGRES_APP_PASSWORD is set without POSTGRES_APP_USER/);
  assert.deepEqual(fPasswordOnly.calls(), []);

  // Compose-valid whitespace around '=' must also be parsed and rejected when incomplete.
  const fSpacedUserOnly = fixture(t, {
    activeUpstream: "app-blue",
    extraEnvLines: ["POSTGRES_APP_USER = shbs_app # inline comment"],
  });
  const spacedUserRes = fSpacedUserOnly.run([immutableShaRef, "--skip-storage-check"]);
  assert.notEqual(spacedUserRes.status, 0);
  assert.match(spacedUserRes.stderr, /POSTGRES_APP_USER is set without POSTGRES_APP_PASSWORD/);
  assert.deepEqual(fSpacedUserOnly.calls(), []);

  const fSpacedPasswordOnly = fixture(t, {
    activeUpstream: "app-blue",
    extraEnvLines: ["POSTGRES_APP_PASSWORD = app-role-secret-password"],
  });
  const spacedPasswordRes = fSpacedPasswordOnly.run([immutableShaRef, "--skip-storage-check"]);
  assert.notEqual(spacedPasswordRes.status, 0);
  assert.match(spacedPasswordRes.stderr, /POSTGRES_APP_PASSWORD is set without POSTGRES_APP_USER/);
  assert.deepEqual(fSpacedPasswordOnly.calls(), []);
});

test("resolves RepoDigests by matching normalized requested repository and preserves explicit @sha256: refs (C4)", (t) => {
  const digestA = "a".repeat(64);
  const digestB = "b".repeat(64);
  const digestC = "c".repeat(64);

  // 1. Explicit @sha256: reference is preserved directly even if RepoDigests[0] is another repo.
  const fPinned = fixture(t, { activeUpstream: "app-blue" });
  const pinnedRef = `ghcr.io/owner/shbs-peer-tutoring-website@sha256:${digestC}`;
  const pinnedRes = fPinned.run([pinnedRef, "--skip-storage-check"], "normal", {
    STUB_REPO_DIGESTS: `mirror.example/other/repo@sha256:${digestA}\\n`,
  });
  assert.equal(pinnedRes.status, 0, pinnedRes.stderr);
  assert.match(pinnedRes.stdout, new RegExp(`Resolved pulled image digest: ${pinnedRef}`));

  // 2. Direct `Digest: sha256:...` reported by `docker pull` disambiguates even when RepoDigests has two same-repo digests.
  const fPullDigest = fixture(t, { activeUpstream: "app-blue" });
  const pullDigestRes = fPullDigest.run([immutableShaRef, "--skip-storage-check"], "normal", {
    STUB_PULL_OUTPUT: [
      "sha-1a2b3c4: Pulling from owner/shbs-peer-tutoring-website",
      `Digest: sha256:${digestB}`,
      "Status: Image is up to date for ghcr.io/owner/shbs-peer-tutoring-website:sha-1a2b3c4",
      "",
    ].join("\\n"),
    STUB_REPO_DIGESTS: [
      `ghcr.io/owner/shbs-peer-tutoring-website@sha256:${digestA}`,
      `ghcr.io/owner/shbs-peer-tutoring-website@sha256:${digestB}`,
      "",
    ].join("\\n"),
  });
  assert.equal(pullDigestRes.status, 0, pullDigestRes.stderr);
  assert.match(
    pullDigestRes.stdout,
    new RegExp(
      `Resolved pulled image digest: ghcr\\.io/owner/shbs-peer-tutoring-website@sha256:${digestB}`,
    ),
  );

  // 3. Multi-RepoDigests selects matching repository rather than blindly picking RepoDigests[0].
  const fMulti = fixture(t, { activeUpstream: "app-blue" });
  const multiRes = fMulti.run([immutableShaRef, "--skip-storage-check"], "normal", {
    STUB_REPO_DIGESTS: [
      `mirror.example/other/repo@sha256:${digestA}`,
      `ghcr.io/owner/shbs-peer-tutoring-website@sha256:${digestB}`,
      "",
    ].join("\\n"),
  });
  assert.equal(multiRes.status, 0, multiRes.stderr);
  assert.match(
    multiRes.stdout,
    new RegExp(
      `Resolved pulled image digest: ghcr\\.io/owner/shbs-peer-tutoring-website@sha256:${digestB}`,
    ),
  );

  // 4. Implicit docker.io/library/ normalization matches official/short Docker Hub refs.
  const fDockerHub = fixture(t, { activeUpstream: "app-blue" });
  const hubRes = fDockerHub.run(["shbs-app:sha-1a2b3c4", "--skip-storage-check"], "normal", {
    STUB_REPO_DIGESTS: [
      `ghcr.io/unrelated/repo@sha256:${digestA}`,
      `docker.io/library/shbs-app@sha256:${digestB}`,
      "",
    ].join("\\n"),
  });
  assert.equal(hubRes.status, 0, hubRes.stderr);
  assert.match(
    hubRes.stdout,
    new RegExp(`Resolved pulled image digest: docker\\.io/library/shbs-app@sha256:${digestB}`),
  );

  // 5. Fails closed when RepoDigests contains multiple distinct digests for the same normalized repository without pull Digest output.
  const fAmbiguous = fixture(t, { activeUpstream: "app-blue" });
  const ambiguousRes = fAmbiguous.run([immutableShaRef, "--skip-storage-check"], "normal", {
    STUB_REPO_DIGESTS: [
      `ghcr.io/owner/shbs-peer-tutoring-website@sha256:${digestA}`,
      `ghcr.io/owner/shbs-peer-tutoring-website@sha256:${digestB}`,
      "",
    ].join("\\n"),
  });
  assert.notEqual(ambiguousRes.status, 0);
  assert.match(ambiguousRes.stderr, /Ambiguous RepoDigests/);
  assert.match(ambiguousRes.stderr, /@sha256:/);
  assert.equal(fAmbiguous.calls().some((c) => c.includes("--input-type=module -")), false);

  // 6. Fails closed when RepoDigests contains only unrelated repositories.
  const fMismatch = fixture(t, { activeUpstream: "app-blue" });
  const mismatchRes = fMismatch.run([immutableShaRef, "--skip-storage-check"], "normal", {
    STUB_REPO_DIGESTS: `mirror.example/wrong/repo@sha256:${digestA}\\n`,
  });
  assert.notEqual(mismatchRes.status, 0);
  assert.match(mismatchRes.stderr, /Failed to resolve immutable @sha256: RepoDigest/);
  assert.equal(fMismatch.calls().some((c) => c.includes("--input-type=module -")), false);
});

test("derives OPS_METRICS_TOKEN presence and warning strictly from .env regardless of host shell env (C6)", (t) => {
  // Missing in .env fails closed by default even when exported in host shell, and warns when explicitly opted out via DEPLOY_ALLOW_BLANK_METRICS_TOKEN=1.
  const fUnsetInEnv = fixture(t, { activeUpstream: "app-blue", omitMetricsToken: true });
  const resBlocked = fUnsetInEnv.run([immutableShaRef, "--skip-storage-check"], "normal", {
    OPS_METRICS_TOKEN: "host-shell-only-token-not-in-dotenv-32chars",
  });
  assert.notEqual(resBlocked.status, 0);
  assert.match(resBlocked.stderr, /OPS_METRICS_TOKEN must be configured in \.env/);

  const resWarn = fUnsetInEnv.run([immutableShaRef, "--skip-storage-check"], "normal", {
    OPS_METRICS_TOKEN: "host-shell-only-token-not-in-dotenv-32chars",
    DEPLOY_ALLOW_BLANK_METRICS_TOKEN: "1",
  });
  assert.equal(resWarn.status, 0, resWarn.stderr);
  assert.match(resWarn.stderr, /Warning: OPS_METRICS_TOKEN is unset in \.env/);

  // Present in .env does NOT fail or warn even when host shell exports empty OPS_METRICS_TOKEN.
  const fSetInEnv = fixture(t, { activeUpstream: "app-blue" });
  const resNoWarn = fSetInEnv.run([immutableShaRef, "--skip-storage-check"], "normal", {
    OPS_METRICS_TOKEN: "",
  });
  assert.equal(resNoWarn.status, 0, resNoWarn.stderr);
  assert.doesNotMatch(resNoWarn.stderr, /Warning: OPS_METRICS_TOKEN is unset in \.env/);

  // Empty quoted value with trailing inline comment must be treated as unset, not configured.
  const fEmptyCommented = fixture(t, {
    activeUpstream: "app-blue",
    omitMetricsToken: true,
    extraEnvLines: ['OPS_METRICS_TOKEN="" # not configured'],
  });
  const resEmptyBlocked = fEmptyCommented.run([immutableShaRef, "--skip-storage-check"], "normal");
  assert.notEqual(resEmptyBlocked.status, 0);
  assert.match(resEmptyBlocked.stderr, /OPS_METRICS_TOKEN must be configured in \.env/);
  const resEmptyCommented = fEmptyCommented.run([immutableShaRef, "--skip-storage-check"], "normal", {
    DEPLOY_ALLOW_BLANK_METRICS_TOKEN: "1",
  });
  assert.equal(resEmptyCommented.status, 0, resEmptyCommented.stderr);
  assert.match(resEmptyCommented.stderr, /Warning: OPS_METRICS_TOKEN is unset in \.env/);

  // Unquoted empty value with spaced '=' and inline comment must also be treated as unset.
  const fBareCommented = fixture(t, {
    activeUpstream: "app-blue",
    omitMetricsToken: true,
    extraEnvLines: ["OPS_METRICS_TOKEN = # not configured"],
  });
  const resBareBlocked = fBareCommented.run([immutableShaRef, "--skip-storage-check"], "normal");
  assert.notEqual(resBareBlocked.status, 0);
  assert.match(resBareBlocked.stderr, /OPS_METRICS_TOKEN must be configured in \.env/);
  const resBareCommented = fBareCommented.run([immutableShaRef, "--skip-storage-check"], "normal", {
    DEPLOY_ALLOW_BLANK_METRICS_TOKEN: "1",
  });
  assert.equal(resBareCommented.status, 0, resBareCommented.stderr);
  assert.match(resBareCommented.stderr, /Warning: OPS_METRICS_TOKEN is unset in \.env/);
});
