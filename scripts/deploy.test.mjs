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
  writeFileSync(path.join(directory, "docker-compose.yml"), "services: {}\n");
  writeFileSync(path.join(directory, "docker-compose.bluegreen.yml"), "services: {}\n");
  writeFileSync(path.join(directory, "Caddyfile"), "reverse_proxy app:3000\n");
  writeFileSync(path.join(directory, "Caddyfile.bluegreen"), "import /etc/caddy/state/upstream.caddy\n");
  writeFileSync(
    path.join(directory, ".env"),
    [
      "DOMAIN='tutoring.invalid'",
      "POSTGRES_DB='fixture'",
      "BACKUP_DIR='backups'",
      "OPS_METRICS_TOKEN='secret-token-must-not-leak-to-argv'",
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
sha="0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
printf '[backup] Published validated local backup: %s (sha256:%s)\\n' "$archive" "$sha"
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
  for (const cmd of ["bash", "dirname", "mkdir", "rm", "rmdir", "chmod", "date", "sleep"]) {
    stubs[cmd] = `#!/bin/bash\nexec /usr/bin/${cmd} "$@"\n`;
  }

  stubs.mv = `#!/bin/bash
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
# Secret hygiene: OPS_METRICS_TOKEN must NEVER appear on docker CLI argv.
if [[ "$*" == *"secret-token-must-not-leak-to-argv"* || "$*" == *"OPS_METRICS_TOKEN="* ]]; then
  echo "OPS_METRICS_TOKEN leaked on docker CLI argv!" >&2
  exit 99
fi
if [[ "$1" = pull ]]; then
  [[ "$2" = -- ]] || exit 91
  exit 0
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
      if [[ "$SCENARIO" = prune-inspect-fail ]]; then
        exit 1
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
      printf '%s\\n' "\${STUB_CURRENT_IMAGE_ID:-sha256:1111111111111111111111111111111111111111111111111111111111111111}"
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
      *) exit 1 ;;
    esac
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
      if [[ "$*" == *"-a"* && "$*" == *"-q"* ]]; then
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
      if (( has_bluegreen == 0 )); then
        printf '%s\\n' "\${STUB_LEGACY_RUNNING_SERVICES-}"
      else
        printf '%s\\n' "\${STUB_RUNNING_SERVICES-app-blue}"
      fi
      exit 0
      ;;
    run)
      if [[ "$*" == *"migrate status"* ]]; then
        case "$SCENARIO" in
          pending-migrations|migrate-fail|post-cutover-fail|lock-before-ddl)
            echo "Following migration have not yet been applied:"
            echo "20261103000000_add_ops"
            exit 1
            ;;
          failed-migration)
            echo "Following migration have failed:"
            echo "20261102000000_broken"
            exit 1
            ;;
          diverged-migration)
            echo "Your local migration history and the migrations table from your database are different:"
            echo "The migrations from the database are not found locally in prisma/migrations:"
            exit 1
            ;;
          status-error)
            echo "Error: P1001 Can't reach database server"
            exit 1
            ;;
        esac
        echo "Database schema is up to date!"
        exit 0
      fi
      if [[ "$*" == *"migrate deploy"* ]]; then
        if [[ "$*" != *"PRISMA_MIGRATE_PGOPTIONS=-c lock_timeout=5000 -c statement_timeout=60000"* ]]; then
          echo "Missing PRISMA_MIGRATE_PGOPTIONS lock_timeout/statement_timeout" >&2
          exit 92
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
        if [[ "$SCENARIO" = migrate-fail ]]; then
          echo "Error: lock timeout exceeded" >&2
          exit 1
        fi
        echo "All migrations have been successfully applied."
        exit 0
      fi
      exit 0
      ;;
    up)
      exit 0
      ;;
    exec)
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

  stubs.curl = `#!/bin/bash
live="$(/usr/bin/cat caddy-live-upstream.txt 2>/dev/null || true)"
printf 'curl %s [live=%s]\\n' "$*" "$live" >> calls.log
if [[ "$SCENARIO" = rollback-health-fail ]]; then
  exit 22
fi
if [[ "$SCENARIO" = post-cutover-fail || "$SCENARIO" = rollback-reload-fail || "$SCENARIO" = rollback-write-fail || "$SCENARIO" = rollback-upstream-mismatch || "$SCENARIO" = rollback-admin-unreachable ]]; then
  if [[ "$live" = "\${STUB_FAIL_LIVE_SLOT:-app-green}" ]]; then
    exit 22
  fi
fi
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
    assert.match(res.stderr, /Failed or diverged Prisma migration history/);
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
        c.includes("PRISMA_MIGRATE_PGOPTIONS=-c lock_timeout=5000 -c statement_timeout=60000"),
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
  const statusIdx = calls.findIndex((c) => c.includes("migrate status"));
  const backupIdx = calls.findIndex((c) => c === "backup");
  const migrateIdx = calls.findIndex(
    (c) =>
      c.includes("migrate deploy") &&
      c.includes("PRISMA_MIGRATE_PGOPTIONS=-c lock_timeout=5000 -c statement_timeout=60000"),
  );
  const upIdx = calls.findIndex(
    (c) => c.includes(" up -d --no-deps --force-recreate app-green"),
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
    (c) => c.startsWith("curl -fsS --max-time 10 -- https://tutoring.invalid/api/trpc/health"),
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
      c.startsWith("curl -fsS --max-time 10 -- https://tutoring.invalid/api/trpc/health") &&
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

  const evaluatePayload = (status, payload) => {
    const script = probeMatch[1].replace(
      "fetch('http://127.0.0.1:3000/api/internal/status', { headers: h, signal: AbortSignal.timeout(10000) })",
      `Promise.resolve({ status: ${status}, json: async () => (${JSON.stringify(payload)}) })`,
    );
    return spawnSync(process.execPath, ["-e", script], { encoding: "utf8" }).status;
  };

  assert.equal(evaluatePayload(200, { ok: true, ready: true, degraded: false, shuttingDown: false }), 0);
  // Business-queue alert (ready: true, degraded: true) must NOT block blue/green cutover.
  assert.equal(evaluatePayload(200, { ok: false, ready: true, degraded: true, shuttingDown: false }), 0);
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
