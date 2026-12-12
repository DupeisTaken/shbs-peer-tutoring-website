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

  const stubs = {};
  for (const cmd of ["bash", "dirname", "mkdir", "rm", "rmdir", "mv", "chmod", "date", "sleep"]) {
    stubs[cmd] = `#!/bin/bash\nexec /usr/bin/${cmd} "$@"\n`;
  }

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
if [[ "$1" = compose ]]; then
  shift
  while [[ "$1" = -f ]]; do shift 2; done
  sub="$1"
  shift
  case "$sub" in
    ps)
      printf '%s\\n' "\${STUB_RUNNING_SERVICES:-app-blue}"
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
        printf 'caddy-reload-target:%s\\n' "$(printf '%s' "$active" | /usr/bin/head -n 1)" >> calls.log
        if [[ "$SCENARIO" = caddy-reload-fail && "$active" == *"app-green:3000"* ]]; then
          echo "caddy reload error" >&2
          exit 1
        fi
        exit 0
      fi
      if [[ "$*" == *"/api/trpc/health"* ]]; then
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
printf 'curl %s\\n' "$*" >> calls.log
if [[ "$SCENARIO" = post-cutover-fail ]]; then
  exit 22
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

test("post-cutover verification failure automatically rolls back .caddy-state/upstream.caddy and Caddy to app-blue", (t) => {
  const f = fixture(t, { activeUpstream: "app-blue" });
  const res = f.run([immutableShaRef], "post-cutover-fail");
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Rolling back Caddy to app-blue/);

  const calls = f.calls();
  const forwardReload = calls.findIndex(
    (c) => c === "caddy-reload-target:reverse_proxy app-green:3000 {",
  );
  const rollbackReload = calls.findIndex(
    (c) => c === "caddy-reload-target:reverse_proxy app-blue:3000 {",
  );
  assert.ok(forwardReload >= 0, "expected initial cutover reload to app-green");
  assert.ok(
    rollbackReload > forwardReload,
    "expected automatic rollback reload back to app-blue after verification failure",
  );
  assert.equal(
    f.upstreamCaddy(),
    "reverse_proxy app-blue:3000 {\n\timport proxy_common\n}\n",
  );
  assert.ok(calls.some((c) => c.includes(" stop --timeout 20 app-green")));
  assert.equal(calls.some((c) => c.includes(" stop --timeout 20 app-blue")), false);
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
