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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const bash = process.env.SHBS_TEST_BASH ?? "bash";

function makeHealthyStatusPayload(overrides = {}) {
  return {
    ok: true,
    degraded: false,
    shuttingDown: false,
    reasons: [],
    ts: "2026-11-03T10:00:00.000Z",
    uptimeSeconds: 3600,
    dbPool: {
      configured: true,
      total: 4,
      idle: 3,
      waiting: 0,
      active: 1,
      max: 20,
      utilization: 0.05,
      errorsTotal: 0,
    },
    pgListener: {
      started: true,
      connected: true,
      reconnects: 0,
    },
    workers: {
      degraded: false,
      degradedWorkers: [],
      workers: [
        {
          name: "notifications",
          started: true,
          consecutiveFailures: 0,
          degraded: false,
          degradedReasons: [],
        },
      ],
    },
    sse: { activeConnections: 2 },
    ingress: { active: 0 },
    queues: {
      available: true,
      fetchedAt: 1793700000000,
      emailDelivery: { pending: 0, failed: 0, uncertain: 0, oldestPendingSeconds: 0 },
      sessionNotice: { pending: 0, failed: 0, blocked: 0, oldestPendingSeconds: 0 },
      studentSignupNotice: { pending: 0, failed: 0, oldestPendingSeconds: 0 },
      scheduledProgramRefresh: { due: 0, blocked: 0, failed: 0, oldestDueSeconds: 0 },
    },
    runtime: {
      memoryBytes: { rss: 100000000, heapTotal: 50000000, heapUsed: 30000000, external: 1000000 },
      eventLoopLagMs: { p99: 5 },
    },
    ...overrides,
  };
}

function fixture(t, options = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "shbs-watchdog-test-"));
  const backupDir = path.join(directory, "backups");
  t.after(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  mkdirSync(path.join(directory, "scripts"));
  mkdirSync(path.join(directory, "bin"));
  mkdirSync(backupDir);
  copyFileSync(
    path.join(root, "scripts/ops-watchdog.sh"),
    path.join(directory, "scripts/ops-watchdog.sh"),
  );

  const envLines = [
    "BACKUP_DIR='backups'",
    ...(options.statusUrl !== undefined ? [`OPS_STATUS_URL='${options.statusUrl}'`] : []),
    ...(options.metricsToken !== undefined ? [`OPS_METRICS_TOKEN='${options.metricsToken}'`] : []),
    ...(options.webhookUrl !== undefined ? [`OPS_ALERT_WEBHOOK_URL='${options.webhookUrl}'`] : []),
    "",
  ];
  writeFileSync(path.join(directory, ".env"), envLines.join("\n"));

  const stubs = {};
  for (const cmd of ["bash", "dirname", "mkdir", "rm", "mv"]) {
    stubs[cmd] = `#!/bin/bash\nexec /usr/bin/${cmd} "$@"\n`;
  }

  stubs.date = `#!/bin/bash
[[ $# = 1 && "$1" = +%s ]] || exit 90
printf '%s\\n' "\${STUB_NOW:-1793700000}"
`;

  stubs.curl = `#!/bin/bash
# Secret hygiene: bearer tokens must NEVER appear in curl CLI argv (must use -K - stdin).
for arg in "$@"; do
  if [[ "$arg" == *"Authorization:"* || "$arg" == *"super-secret-metrics-token"* || "$arg" == *"top-secret-bearer-token-123"* ]]; then
    echo "Bearer token leaked in curl CLI argv!" >&2
    exit 98
  fi
done

is_post=0
read_config=0
payload=""
config_stdin=""
url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -X)
      if [[ "$2" = POST ]]; then is_post=1; fi
      shift 2
      ;;
    -K)
      if [[ "$2" = - ]]; then read_config=1; fi
      shift 2
      ;;
    -H|-w|--max-time)
      shift 2
      ;;
    -d)
      payload="$2"
      shift 2
      ;;
    --)
      url="$2"
      shift 2
      ;;
    -*)
      shift
      ;;
    *)
      url="$1"
      shift
      ;;
  esac
done

if (( read_config == 1 )); then
  config_stdin="$(/usr/bin/cat)"
fi

if (( is_post == 1 )); then
  printf '%s\\n' "$payload" >> webhooks.log
  printf '%s\\n' "$url" >> webhook_urls.log
  exit 0
fi

printf '%s|%s\\n' "$url" "$config_stdin" >> status_calls.log
if [[ "$STUB_STATUS_UNREACHABLE" = 1 ]]; then
  exit 7
fi
printf '%s\\n%s' "\${STUB_STATUS_BODY:-{"ok":true,"degraded":false,"shuttingDown":false,"reasons":[]}}" "\${STUB_STATUS_CODE:-200}"
`;

  stubs.docker = `#!/bin/bash
# Secret hygiene: OPS_METRICS_TOKEN must NEVER appear on docker CLI argv.
if [[ "$*" == *"OPS_METRICS_TOKEN="* || "$*" == *"super-secret-metrics-token"* ]]; then
  echo "OPS_METRICS_TOKEN leaked on docker CLI argv!" >&2
  exit 99
fi
printf 'docker %s\\n' "$*" >> docker_calls.log
if [[ "$STUB_STATUS_UNREACHABLE" = 1 ]]; then
  exit 1
fi
printf '%s\\n%s' "\${STUB_STATUS_BODY:-{"ok":true,"degraded":false,"shuttingDown":false,"reasons":[]}}" "\${STUB_STATUS_CODE:-200}"
`;

  for (const [command, source] of Object.entries(stubs)) {
    const file = path.join(directory, "bin", command);
    writeFileSync(file, source);
    chmodSync(file, 0o755);
  }

  function writeBackupProm({ lastSuccess = 1793690000, exitCode = 0, lockBlocked = 0 } = {}) {
    writeFileSync(
      path.join(backupDir, ".backup-status.prom"),
      [
        `shbs_backup_last_attempt_timestamp_seconds ${lastSuccess}`,
        `shbs_backup_last_success_timestamp_seconds ${lastSuccess}`,
        `shbs_backup_last_exit_code ${exitCode}`,
        `shbs_backup_lock_blocked ${lockBlocked}`,
        "shbs_backup_size_bytes 1024",
        "shbs_backup_duration_seconds 4",
        "",
      ].join("\n"),
    );
  }

  function run(extraEnv = {}) {
    const result = spawnSync(
      bash,
      ["--noprofile", "--norc", "-c", 'export PATH="$PWD/bin"; exec "$BASH" ./scripts/ops-watchdog.sh'],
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
          STUB_NOW: "1793700000",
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
    writeBackupProm,
    run,
    webhooks: () =>
      existsSync(path.join(directory, "webhooks.log"))
        ? readFileSync(path.join(directory, "webhooks.log"), "utf8")
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [],
    statusCalls: () =>
      existsSync(path.join(directory, "status_calls.log"))
        ? readFileSync(path.join(directory, "status_calls.log"), "utf8")
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
        : [],
    dockerCalls: () =>
      existsSync(path.join(directory, "docker_calls.log"))
        ? readFileSync(path.join(directory, "docker_calls.log"), "utf8")
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
        : [],
  };
}

test("exits 0 with no webhook on realistic healthy /api/internal/status payload (even with consecutiveFailures=2) and passes bearer token via curl -K - stdin", (t) => {
  const f = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    metricsToken: "super-secret-metrics-token",
    webhookUrl: "https://alerts.invalid/hook/secret",
  });
  f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });
  const healthy = makeHealthyStatusPayload({
    workers: {
      degraded: false,
      degradedWorkers: [],
      workers: [
        {
          name: "notifications",
          started: true,
          consecutiveFailures: 2, // below DEGRADED_CONSECUTIVE_FAILURES = 3
          degraded: false,
          degradedReasons: [],
        },
      ],
    },
  });
  const res = f.run({ STUB_STATUS_BODY: JSON.stringify(healthy) });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(f.webhooks(), []);
  assert.deepEqual(f.statusCalls(), [
    'http://127.0.0.1:3000/api/internal/status|header = "Authorization: Bearer super-secret-metrics-token"',
  ]);
});

test("detects real /api/internal/status degraded fields (pgListener, dbPool.waiting, worker tick_stuck/tick_overdue/consecutiveFailures>=3, queues, shuttingDown) and strips secrets/PII", (t) => {
  const f = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    metricsToken: "top-secret-bearer-token-123",
    webhookUrl: "https://alerts.invalid/hook/secret",
  });
  f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });
  const body = JSON.stringify(
    makeHealthyStatusPayload({
      ok: false,
      degraded: true,
      shuttingDown: true,
      reasons: [
        "shutting_down",
        "pg_listener_disconnected",
        "db_pool_waiting",
        "db_pool_high_utilization",
        "worker:notifications:tick_stuck",
        "queue_backlog:emailDelivery",
        "secret email user@example.com should be ignored",
      ],
      dbPool: {
        configured: true,
        total: 20,
        idle: 0,
        waiting: 3,
        active: 20,
        max: 20,
        utilization: 1,
        errorsTotal: 1,
      },
      pgListener: { started: true, connected: false, reconnects: 5 },
      workers: {
        degraded: true,
        degradedWorkers: ["notifications", "school-hours"],
        workers: [
          {
            name: "notifications",
            started: true,
            consecutiveFailures: 3,
            degraded: true,
            degradedReasons: ["consecutive_failures", "tick_stuck"],
          },
          {
            name: "school-hours",
            started: true,
            consecutiveFailures: 0,
            degraded: true,
            degradedReasons: ["tick_overdue"],
          },
        ],
      },
      queues: { available: false, fetchedAt: 1793700000000 },
    }),
  );
  const res = f.run({ STUB_STATUS_CODE: "503", STUB_STATUS_BODY: body });
  assert.notEqual(res.status, 0);

  const hooks = f.webhooks();
  assert.equal(hooks.length, 1);
  const rawPayload = JSON.stringify(hooks[0]);
  assert.equal(rawPayload.includes("top-secret-bearer-token-123"), false);
  assert.equal(rawPayload.includes("user@example.com"), false);
  assert.equal(hooks[0].status, "alert");
  for (const expected of [
    "app_http_503",
    "app_degraded",
    "app_shutting_down",
    "pg_listener_disconnected",
    "db_pool_waiting",
    "worker_tick_stuck",
    "worker_tick_overdue",
    "worker_consecutive_failures",
    "queues_unavailable",
    "queue_backlog",
    "reason:db_pool_high_utilization",
    "reason:worker:notifications:tick_stuck",
    "reason:queue_backlog:emailDelivery",
  ]) {
    assert.ok(
      hooks[0].alerts.includes(expected),
      `Expected alert '${expected}' in ${JSON.stringify(hooks[0].alerts)}`,
    );
  }
});

test("detects stale backup (>26h), lock_blocked=1, and non-zero backup exit code", (t) => {
  const f = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    webhookUrl: "https://alerts.invalid/hook",
  });
  f.writeBackupProm({ lastSuccess: 1793700000 - 97200, exitCode: 1, lockBlocked: 1 });
  const res = f.run({ STUB_STATUS_BODY: JSON.stringify(makeHealthyStatusPayload()) });
  assert.notEqual(res.status, 0);
  const hooks = f.webhooks();
  assert.equal(hooks.length, 1);
  assert.deepEqual(hooks[0].alerts, [
    "backup_last_run_failed",
    "backup_lock_blocked",
    "backup_stale",
  ]);
  assert.equal(hooks[0].backup_age_seconds, 97200);
  assert.equal(hooks[0].backup_exit_code, 1);
  assert.equal(hooks[0].backup_lock_blocked, 1);
});

test("deduplicates repeated alerts within cooldown, re-alerts after cooldown, and emits resolved on recovery", (t) => {
  const f = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    webhookUrl: "https://alerts.invalid/hook",
  });
  f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });
  const healthyBody = JSON.stringify(makeHealthyStatusPayload());

  const first = f.run({ STUB_NOW: "1793700000", STUB_STATUS_UNREACHABLE: "1" });
  assert.notEqual(first.status, 0);
  assert.equal(f.webhooks().length, 1);
  assert.equal(f.webhooks()[0].status, "alert");
  assert.deepEqual(f.webhooks()[0].alerts, ["app_unreachable"]);

  const second = f.run({ STUB_NOW: "1793700060", STUB_STATUS_UNREACHABLE: "1" });
  assert.notEqual(second.status, 0);
  assert.equal(f.webhooks().length, 1);

  const third = f.run({ STUB_NOW: "1793702000", STUB_STATUS_UNREACHABLE: "1" });
  assert.notEqual(third.status, 0);
  assert.equal(f.webhooks().length, 2);

  const fourth = f.run({ STUB_NOW: "1793702060", STUB_STATUS_UNREACHABLE: "0", STUB_STATUS_BODY: healthyBody });
  assert.equal(fourth.status, 0, fourth.stderr);
  assert.equal(f.webhooks().length, 3);
  assert.equal(f.webhooks()[2].status, "resolved");
  assert.deepEqual(f.webhooks()[2].alerts, []);

  const fifth = f.run({ STUB_NOW: "1793702120", STUB_STATUS_UNREACHABLE: "0", STUB_STATUS_BODY: healthyBody });
  assert.equal(fifth.status, 0, fifth.stderr);
  assert.equal(f.webhooks().length, 3);
});

test("probes active blue/green Compose service from .caddy-state/upstream.caddy without passing OPS_METRICS_TOKEN on CLI argv", (t) => {
  const f = fixture(t, { metricsToken: "super-secret-metrics-token" });
  f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });
  mkdirSync(path.join(f.directory, ".caddy-state"), { recursive: true });
  writeFileSync(
    path.join(f.directory, ".caddy-state/upstream.caddy"),
    "reverse_proxy app-green:3000 {\n\timport proxy_common\n}\n",
  );
  const res = f.run({ STUB_STATUS_BODY: JSON.stringify(makeHealthyStatusPayload()) });
  assert.equal(res.status, 0, res.stderr);
  const calls = f.dockerCalls();
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes("docker-compose.bluegreen.yml"));
  assert.ok(calls[0].includes("exec -T app-green"));
});

test("separates historical-only backlog (OK), recent queue backlog (degraded but ready), and readiness failure (app_not_ready)", (t) => {
  const f = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    webhookUrl: "https://alerts.invalid/hook",
  });
  f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });

  // Historical-only terminal rows -> ok: true, ready: true, degraded: false -> exit 0.
  const historicalOnly = makeHealthyStatusPayload({
    ok: true,
    ready: true,
    degraded: false,
    reasons: [],
    readinessReasons: [],
    queueReasons: [],
    queues: {
      available: true,
      windowSeconds: 86400,
      fetchedAt: 1793700000000,
      emailDelivery: { pending: 0, failed: 0, uncertain: 0, oldestPendingSeconds: 0 },
      sessionNotice: { pending: 0, failed: 0, blocked: 0, oldestPendingSeconds: 0 },
      studentSignupNotice: { pending: 0, failed: 0, oldestPendingSeconds: 0 },
      scheduledProgramRefresh: { due: 0, blocked: 0, failed: 0, oldestDueSeconds: 0 },
      historical: {
        emailDelivery: { failed: 12, uncertain: 2 },
        sessionNotice: { failed: 3, blocked: 1 },
        studentSignupNotice: { failed: 5 },
        scheduledProgramRefresh: { blocked: 1, failed: 2 },
      },
    },
  });
  const okRes = f.run({ STUB_STATUS_BODY: JSON.stringify(historicalOnly) });
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.deepEqual(f.webhooks(), []);

  // Recent queue backlog -> ready: true, degraded: true -> alerts app_degraded + queue_backlog without app_not_ready.
  const queueAlert = makeHealthyStatusPayload({
    ok: false,
    ready: true,
    degraded: true,
    reasons: ["queue_backlog:email_delivery"],
    readinessReasons: [],
    queueReasons: ["queue_backlog:email_delivery"],
  });
  const degradedRes = f.run({
    STUB_NOW: "1793700100",
    STUB_STATUS_BODY: JSON.stringify(queueAlert),
  });
  assert.notEqual(degradedRes.status, 0);
  const hook1 = f.webhooks().at(-1);
  assert.ok(hook1.alerts.includes("app_degraded"));
  assert.ok(hook1.alerts.includes("queue_backlog"));
  assert.equal(hook1.alerts.includes("app_not_ready"), false);

  // Readiness failure -> ready: false -> alerts app_not_ready.
  const notReady = makeHealthyStatusPayload({
    ok: false,
    ready: false,
    degraded: true,
    reasons: ["db_pool_waiting"],
    readinessReasons: ["db_pool_waiting"],
    queueReasons: [],
  });
  const notReadyRes = f.run({
    STUB_NOW: "1793700200",
    STUB_STATUS_BODY: JSON.stringify(notReady),
  });
  assert.notEqual(notReadyRes.status, 0);
  const hook2 = f.webhooks().at(-1);
  assert.ok(hook2.alerts.includes("app_not_ready"));
  assert.ok(hook2.alerts.includes("app_degraded"));
});
