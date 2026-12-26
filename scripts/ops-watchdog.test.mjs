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
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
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
    ...(options.extraEnvLines ?? []),
    "",
  ];
  writeFileSync(path.join(directory, ".env"), envLines.join("\n"));

  const stubs = {};
  for (const cmd of ["bash", "dirname", "mkdir", "rm", "mv", "stat", "find"]) {
    stubs[cmd] = `#!/bin/bash\nexec /usr/bin/${cmd} "$@"\n`;
  }

  stubs.date = `#!/bin/bash
[[ $# = 1 && "$1" = +%s ]] || exit 90
printf '%s\\n' "\${STUB_NOW:-1793700000}"
`;

  stubs.curl = `#!/bin/bash
# Secret hygiene: bearer tokens and webhook URLs must NEVER appear in curl CLI argv (must use -K - stdin).
for arg in "$@"; do
  if [[ "$arg" == *"Authorization:"* || "$arg" == *"super-secret-metrics-token"* || "$arg" == *"top-secret-bearer-token-123"* ]]; then
    echo "Bearer token leaked in curl CLI argv!" >&2
    exit 98
  fi
  if [[ "$arg" == *"alerts.invalid"* ]]; then
    echo "Webhook URL leaked in curl CLI argv!" >&2
    exit 97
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
    -H|-w|-o|--max-time)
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
  url_re='url[[:space:]]*=[[:space:]]*"([^"]+)"'
  if [[ -z "$url" && "$config_stdin" =~ $url_re ]]; then
    url="\${BASH_REMATCH[1]}"
  fi
  printf '%s\\n' "$payload" >> webhooks.log
  printf '%s\\n' "$url" >> webhook_urls.log
  if [[ "\${STUB_WEBHOOK_FAIL:-0}" = 1 ]]; then
    exit 22
  fi
  printf '%s' "\${STUB_WEBHOOK_STATUS:-200}"
  exit 0
fi

printf '%s|%s\\n' "$url" "$config_stdin" >> status_calls.log
if [[ "$STUB_STATUS_UNREACHABLE" = 1 ]]; then
  exit 7
fi
default_body='{"ok":true,"degraded":false,"shuttingDown":false,"reasons":[]}'
printf '%s\\n%s' "\${STUB_STATUS_BODY:-$default_body}" "\${STUB_STATUS_CODE:-200}"
`;

  stubs.docker = `#!/bin/bash
# Secret hygiene: OPS_METRICS_TOKEN must NEVER appear on docker CLI argv.
if [[ "$*" == *"OPS_METRICS_TOKEN="* || "$*" == *"super-secret-metrics-token"* ]]; then
  echo "OPS_METRICS_TOKEN leaked on docker CLI argv!" >&2
  exit 99
fi
printf 'docker %s\\n' "$*" >> docker_calls.log
if [[ "$*" == *"127.0.0.1:2019/config/apps/http"* ]]; then
  printf '%s\\n' "\${STUB_CADDY_ADMIN_BODY:-{\"servers\":{\"srv0\":{\"routes\":[{\"handle\":[{\"handler\":\"reverse_proxy\",\"upstreams\":[{\"dial\":\"app-blue:3000\"}]}]}]}}}}"
  exit 0
fi
if [[ "$*" == *" ps --status running --services"* ]]; then
  if [[ -n "\${STUB_DOCKER_PS_EXIT:-}" && "\${STUB_DOCKER_PS_EXIT}" != 0 ]]; then
    exit "$STUB_DOCKER_PS_EXIT"
  fi
  printf '%s\\n' "\${STUB_DOCKER_PS_SERVICES:-app-blue}"
  exit 0
fi
if [[ "$STUB_STATUS_UNREACHABLE" = 1 ]]; then
  exit 1
fi
default_body='{"ok":true,"degraded":false,"shuttingDown":false,"reasons":[]}'
printf '%s\\n%s' "\${STUB_STATUS_BODY:-$default_body}" "\${STUB_STATUS_CODE:-200}"
`;

  if (options.withTimeoutStub) {
    stubs.timeout = `#!/bin/bash
printf 'timeout %s\\n' "$*" >> timeout_calls.log
if [[ "\${STUB_TIMEOUT_EXPIRE:-0}" = 1 ]]; then
  exit 124
fi
shift
exec "$@"
`;
  }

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
    timeoutCalls: () =>
      existsSync(path.join(directory, "timeout_calls.log"))
        ? readFileSync(path.join(directory, "timeout_calls.log"), "utf8")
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
  assert.ok(calls[0].includes("signal: AbortSignal.timeout(10000)"));
});

test("ignores dead legacy .caddy-upstream.conf and falls back to default app service when .caddy-state/upstream.caddy is absent", (t) => {
  const f = fixture(t);
  f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });
  writeFileSync(
    path.join(f.directory, ".caddy-upstream.conf"),
    "reverse_proxy app-green:3000\n",
  );
  const res = f.run({ STUB_STATUS_BODY: JSON.stringify(makeHealthyStatusPayload()) });
  assert.equal(res.status, 0, res.stderr);
  const calls = f.dockerCalls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].includes("docker-compose.bluegreen.yml"), false);
  assert.ok(calls[0].includes("exec -T app "));
});

test("bounds Compose-exec status probe with AbortSignal.timeout and host timeout, reporting app_unreachable on stall", async (t) => {
  const f = fixture(t, {
    webhookUrl: "https://alerts.invalid/hook",
    withTimeoutStub: true,
  });
  f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });

  // 1) Normal run wraps `docker compose ... exec` with host `timeout 15` and passes AbortSignal.timeout(10000)
  const okRes = f.run({ STUB_STATUS_BODY: JSON.stringify(makeHealthyStatusPayload()) });
  assert.equal(okRes.status, 0, okRes.stderr);
  const timeoutCalls = f.timeoutCalls();
  assert.equal(timeoutCalls.length, 1);
  assert.match(timeoutCalls[0], /^timeout 15 docker compose /);
  assert.ok(timeoutCalls[0].includes("signal: AbortSignal.timeout(10000)"));

  // 2) Simulated host timeout expiry (exit 124) reports app_unreachable cleanly
  const stalledRes = f.run({ STUB_TIMEOUT_EXPIRE: "1" });
  assert.notEqual(stalledRes.status, 0);
  const hooks = f.webhooks();
  assert.equal(hooks.length, 1);
  assert.deepEqual(hooks[0].alerts, ["app_unreachable"]);

  // 3) Prove the actual inline Node probe aborts against a hung HTTP server
  const scriptSrc = readFileSync(path.join(root, "scripts/ops-watchdog.sh"), "utf8");
  const nodeMatch = /node -e "([^"]+)"/.exec(scriptSrc);
  assert.ok(nodeMatch, "Expected inline node -e probe in ops-watchdog.sh");
  const server = http.createServer(() => {
    // Intentionally never respond to simulate a stalled app server.
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const probeCode = nodeMatch[1]
    .replace("127.0.0.1:3000", `127.0.0.1:${port}`)
    .replace("${fetch_timeout_ms}", "150");
  const probeRes = spawnSync(process.execPath, ["-e", probeCode], {
    encoding: "utf8",
    timeout: 5_000,
  });
  assert.equal(probeRes.status, 1, "Hung fetch must abort via AbortSignal.timeout and exit 1");
});

test("validates numeric env vars strictly before arithmetic evaluation and supports base-10 leading zeros", (t) => {
  const f = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    webhookUrl: "https://alerts.invalid/hook",
  });
  f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });
  const marker = path.join(f.directory, "arithmetic-pwned");

  const badNumericCases = [
    ["OPS_BACKUP_MAX_AGE_SECONDS", `a[$(touch "${marker}")]`],
    ["OPS_BACKUP_MAX_AGE_SECONDS", `1+$(touch "${marker}")`],
    ["OPS_BACKUP_MAX_AGE_SECONDS", "-10"],
    ["OPS_BACKUP_MAX_AGE_SECONDS", "abc"],
    ["OPS_ALERT_COOLDOWN_SECONDS", `a[$(touch "${marker}")]`],
    ["OPS_ALERT_COOLDOWN_SECONDS", "10 20"],
    ["OPS_STATUS_TIMEOUT_SECONDS", "0"],
    ["OPS_STATUS_TIMEOUT_SECONDS", `$(touch "${marker}")`],
    ["OPS_COMPOSE_EXEC_TIMEOUT_SECONDS", "0"],
  ];

  for (const [key, value] of badNumericCases) {
    const res = f.run({
      [key]: value,
      STUB_STATUS_BODY: JSON.stringify(makeHealthyStatusPayload()),
    });
    assert.notEqual(res.status, 0, `Expected rejection for ${key}=${value}`);
    assert.match(res.stderr, new RegExp(`\\[ops-watchdog\\] ${key} must be`));
    assert.equal(existsSync(marker), false, `Arithmetic injection executed for ${key}=${value}`);
  }
  assert.deepEqual(f.statusCalls(), []);

  // Leading-zero decimal values (e.g. 08 / 09) must not fail as invalid Bash octal literals.
  const octalSafe = f.run({
    OPS_BACKUP_MAX_AGE_SECONDS: "093600",
    OPS_ALERT_COOLDOWN_SECONDS: "08",
    STUB_STATUS_BODY: JSON.stringify(makeHealthyStatusPayload()),
  });
  assert.equal(octalSafe.status, 0, octalSafe.stderr);
});

test("rejects CR, LF, and control characters in OPS_METRICS_TOKEN before invoking curl -K -", (t) => {
  const f = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
  });
  f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });

  for (const [label, badToken] of [
    ["LF curl config injection", 'tok"\nurl = "https://evil.invalid'],
    ["CR header injection", "tok\rX-Evil: 1"],
    ["CRLF injection", "tok\r\nX-Evil: 1"],
    ["TAB control char", "tok\ten"],
    ["US control char", "tok\x1fen"],
    ["DEL control char", "tok\x7fen"],
  ]) {
    const res = f.run({
      OPS_METRICS_TOKEN: badToken,
      STUB_STATUS_BODY: JSON.stringify(makeHealthyStatusPayload()),
    });
    assert.notEqual(res.status, 0, `Expected rejection for ${label}`);
    assert.match(res.stderr, /OPS_METRICS_TOKEN must not contain CR, LF, or other control characters/);
  }
  assert.deepEqual(f.statusCalls(), []);

  // Also reject CR/LF injected via ANSI-C $'...' quoting inside .env.
  const fDotEnv = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    extraEnvLines: [`OPS_METRICS_TOKEN=$'tok\\nurl = "https://evil.invalid"'`],
  });
  fDotEnv.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });
  const dotEnvRes = fDotEnv.run({
    STUB_STATUS_BODY: JSON.stringify(makeHealthyStatusPayload()),
  });
  assert.notEqual(dotEnvRes.status, 0);
  assert.match(dotEnvRes.stderr, /OPS_METRICS_TOKEN must not contain CR, LF, or other control characters/);
  assert.deepEqual(fDotEnv.statusCalls(), []);

  // Printable tokens with quotes and backslashes remain accepted and properly escaped for curl -K -.
  const printableRes = f.run({
    OPS_METRICS_TOKEN: 'tok"en\\123',
    STUB_STATUS_BODY: JSON.stringify(makeHealthyStatusPayload()),
  });
  assert.equal(printableRes.status, 0, printableRes.stderr);
  assert.deepEqual(f.statusCalls(), [
    'http://127.0.0.1:3000/api/internal/status|header = "Authorization: Bearer tok\\"en\\\\123"',
  ]);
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

test("never resolves an active incident on empty {}, malformed {bad}, partial, or wrong-type HTTP 200 status payloads and recovers only on a valid healthy payload (#1490)", (t) => {
  const f = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    webhookUrl: "https://alerts.invalid/hook",
  });
  f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });

  // 1. Trigger an active app incident.
  const incident = f.run({ STUB_NOW: "1793700000", STUB_STATUS_UNREACHABLE: "1" });
  assert.notEqual(incident.status, 0);
  assert.equal(f.webhooks().length, 1);
  assert.equal(f.webhooks()[0].status, "alert");
  assert.deepEqual(f.webhooks()[0].alerts, ["app_unreachable"]);

  // 2. HTTP 200 with {} must NOT resolve the incident; emits sanitized app_invalid_status_payload alert.
  const emptyObj = f.run({
    STUB_NOW: "1793700060",
    STUB_STATUS_CODE: "200",
    STUB_STATUS_BODY: "{}",
  });
  assert.notEqual(emptyObj.status, 0);
  assert.equal(f.webhooks().length, 2);
  assert.equal(f.webhooks()[1].status, "alert");
  assert.deepEqual(f.webhooks()[1].alerts, ["app_invalid_status_payload"]);

  // 3. HTTP 200 with {bad} must NOT resolve the incident (stays active & deduplicated within cooldown).
  const malformedObj = f.run({
    STUB_NOW: "1793700120",
    STUB_STATUS_CODE: "200",
    STUB_STATUS_BODY: "{bad}",
  });
  assert.notEqual(malformedObj.status, 0);
  assert.equal(f.webhooks().length, 2);
  assert.equal(f.webhooks().some((h) => h.status === "resolved"), false);

  // 4. Genuine recovery with a complete, validly typed healthy status payload emits resolved once.
  const healthyBody = JSON.stringify(makeHealthyStatusPayload({ ready: true }));
  const recovered = f.run({
    STUB_NOW: "1793700180",
    STUB_STATUS_CODE: "200",
    STUB_STATUS_BODY: healthyBody,
  });
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(f.webhooks().length, 3);
  assert.equal(f.webhooks()[2].status, "resolved");
  assert.deepEqual(f.webhooks()[2].alerts, []);

  // 5. Subsequent healthy probe stays quiet.
  const steady = f.run({
    STUB_NOW: "1793700240",
    STUB_STATUS_CODE: "200",
    STUB_STATUS_BODY: healthyBody,
  });
  assert.equal(steady.status, 0, steady.stderr);
  assert.equal(f.webhooks().length, 3);
});

test("rejects malformed, partial, wrong-type, duplicate-key, and contradictory status payloads with sanitized app_invalid_status_payload (#1490)", (t) => {
  const cases = [
    ["empty object", "{}"],
    ["malformed bareword object", "{bad}"],
    ["trailing comma", '{"ok":true,"degraded":false,"shuttingDown":false,"reasons":[],}'],
    ["trailing garbage after object", '{"ok":true,"degraded":false,"shuttingDown":false,"reasons":[]} {"extra":1}'],
    ["non-object array", "[]"],
    ["HTML error page", "<html><body>secret user@example.com</body></html>"],
    ["partial missing degraded/shuttingDown/reasons", '{"ok":true}'],
    ["partial missing reasons", '{"ok":true,"degraded":false,"shuttingDown":false}'],
    ["partial missing ok", '{"degraded":false,"shuttingDown":false,"reasons":[]}'],
    ["partial queues missing available", '{"ok":true,"degraded":false,"shuttingDown":false,"reasons":[],"queues":{}}'],
    ["partial pgListener missing connected", '{"ok":true,"degraded":false,"shuttingDown":false,"reasons":[],"pgListener":{"started":true}}'],
    ["partial dbPool empty object", '{"ok":true,"degraded":false,"shuttingDown":false,"reasons":[],"dbPool":{}}'],
    ["partial workers empty object", '{"ok":true,"degraded":false,"shuttingDown":false,"reasons":[],"workers":{}}'],
    ["partial worker entry empty object", '{"ok":true,"degraded":false,"shuttingDown":false,"reasons":[],"workers":{"degraded":false,"degradedWorkers":[],"workers":[{}]}}'],
    ["wrong type ok string", '{"ok":"true","degraded":false,"shuttingDown":false,"reasons":[]}'],
    ["wrong type ok number", '{"ok":1,"degraded":false,"shuttingDown":false,"reasons":[]}'],
    ["wrong type degraded string", '{"ok":true,"degraded":"false","shuttingDown":false,"reasons":[]}'],
    ["wrong type shuttingDown number", '{"ok":true,"degraded":false,"shuttingDown":0,"reasons":[]}'],
    ["wrong type reasons string", '{"ok":true,"degraded":false,"shuttingDown":false,"reasons":"none"}'],
    ["wrong type reasons element", '{"ok":true,"degraded":false,"shuttingDown":false,"reasons":[123]}'],
    ["wrong type ready string", '{"ok":true,"ready":"true","degraded":false,"shuttingDown":false,"reasons":[]}'],
    ["wrong type dbPool.waiting string", '{"ok":true,"degraded":false,"shuttingDown":false,"reasons":[],"dbPool":{"configured":true,"waiting":"0"}}'],
    ["wrong type queues.available string", '{"ok":true,"degraded":false,"shuttingDown":false,"reasons":[],"queues":{"available":"true"}}'],
    ["wrong type workers.degraded string", '{"ok":true,"degraded":false,"shuttingDown":false,"reasons":[],"workers":{"degraded":"false","degradedWorkers":[],"workers":[]}}'],
    ["duplicate ok key", '{"ok":false,"ok":true,"degraded":false,"shuttingDown":false,"reasons":[]}'],
    ["contradictory ok=true with non-empty reasons", '{"ok":true,"degraded":false,"shuttingDown":false,"reasons":["secret user@example.com leak"]}'],
    ["contradictory ok=true with non-empty readinessReasons", '{"ok":true,"ready":true,"degraded":false,"shuttingDown":false,"reasons":[],"readinessReasons":["db_pool_waiting"]}'],
    ["contradictory ok=true with non-empty queueReasons", '{"ok":true,"ready":true,"degraded":false,"shuttingDown":false,"reasons":[],"queueReasons":["queue_backlog:email_delivery"]}'],
    ["contradictory ok=true with non-empty degradedWorkers", '{"ok":true,"ready":true,"degraded":false,"shuttingDown":false,"reasons":[],"workers":{"degraded":false,"degradedWorkers":["notifications"],"workers":[]}}'],
    ["contradictory ok=true with degraded worker entry", '{"ok":true,"ready":true,"degraded":false,"shuttingDown":false,"reasons":[],"workers":{"degraded":false,"degradedWorkers":[],"workers":[{"name":"notifications","started":true,"consecutiveFailures":0,"degraded":true,"degradedReasons":[]}]}}'],
  ];

  for (const [label, body] of cases) {
    const f = fixture(t, {
      statusUrl: "http://127.0.0.1:3000/api/internal/status",
      webhookUrl: "https://alerts.invalid/hook",
    });
    f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });
    const res = f.run({ STUB_STATUS_CODE: "200", STUB_STATUS_BODY: body });
    assert.notEqual(res.status, 0, `expected non-zero exit for ${label}: ${body}`);
    const hooks = f.webhooks();
    assert.equal(hooks.length, 1, `expected alert webhook for ${label}`);
    assert.equal(hooks[0].status, "alert", label);
    assert.deepEqual(hooks[0].alerts, ["app_invalid_status_payload"], label);
    const rawWebhook = JSON.stringify(hooks[0]);
    assert.equal(rawWebhook.includes("user@example.com"), false, `${label}: must not leak PII`);
    assert.equal(res.stderr.includes("user@example.com"), false, `${label}: must not leak PII to stderr`);
  }
});

test("evaluates typed JSON paths without false positives from unrelated nested strings", (t) => {
  const f = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    webhookUrl: "https://alerts.invalid/hook",
  });
  f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });
  const payload = makeHealthyStatusPayload({
    ready: true,
    note: '"ready":false "degraded":true "tick_stuck" "tick_overdue" "consecutiveFailures":9',
    nestedMeta: { ready: false, degraded: true, waiting: 5, available: false },
  });
  const res = f.run({ STUB_STATUS_CODE: "200", STUB_STATUS_BODY: JSON.stringify(payload) });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(f.webhooks(), []);
});

test("ignores comment lines in .caddy-state/upstream.caddy when selecting Compose target", (t) => {
  const f = fixture(t);
  f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });
  mkdirSync(path.join(f.directory, ".caddy-state"), { recursive: true });
  writeFileSync(
    path.join(f.directory, ".caddy-state/upstream.caddy"),
    "# previously app-blue\nreverse_proxy app-green:3000 {\n\timport proxy_common\n}\n",
  );
  const res = f.run({ STUB_STATUS_BODY: JSON.stringify(makeHealthyStatusPayload()) });
  assert.equal(res.status, 0, res.stderr);
  const calls = f.dockerCalls();
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes("exec -T app-green"));
});

test("warns on excessive or stale .hold backup markers without exposing filenames/contents, preserves deduplication, and never deletes holds", (t) => {
  const f = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    webhookUrl: "https://alerts.invalid/hook",
  });
  const nowEpoch = 1793700000;
  f.writeBackupProm({ lastSuccess: nowEpoch - 600, exitCode: 0, lockBlocked: 0 });
  const healthyBody = JSON.stringify(makeHealthyStatusPayload({ ready: true }));

  const writeHold = (name, content, ageSeconds) => {
    const filePath = path.join(f.backupDir, name);
    writeFileSync(filePath, content);
    const mtime = new Date((nowEpoch - ageSeconds) * 1000);
    utimesSync(filePath, mtime, mtime);
    return filePath;
  };

  // Up to 3 recent holds (<= 7 days) remain healthy with zero alerts.
  const hold1 = writeHold("secret-student-backup-1.sql.gz.hold", "PRIVATE_HOLD_CONTENT_1", 3600);
  const hold2 = writeHold("secret-student-backup-2.sql.gz.hold", "PRIVATE_HOLD_CONTENT_2", 7200);
  const okRes = f.run({ STUB_NOW: String(nowEpoch), STUB_STATUS_BODY: healthyBody });
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.deepEqual(f.webhooks(), []);

  // Adding a 4th hold AND an >7d stale hold emits sanitized backup_hold_count_high + backup_hold_stale.
  const hold3 = writeHold("secret-student-backup-3.sql.gz.hold", "PRIVATE_HOLD_CONTENT_3", 10800);
  const hold4 = writeHold("secret-student-backup-4.sql.gz.hold", "PRIVATE_HOLD_CONTENT_4", 700000);
  const alertRes = f.run({ STUB_NOW: String(nowEpoch), STUB_STATUS_BODY: healthyBody });
  assert.notEqual(alertRes.status, 0);
  const hooks = f.webhooks();
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].status, "alert");
  assert.deepEqual(hooks[0].alerts, ["backup_hold_count_high", "backup_hold_stale"]);
  assert.equal(hooks[0].backup_hold_count, 4);
  assert.ok(hooks[0].backup_hold_oldest_age_seconds >= 699998);

  // Never leak hold filenames or contents into webhook payload or stdout/stderr.
  const rawWebhook = JSON.stringify(hooks[0]);
  for (const secret of ["secret-student-backup", "PRIVATE_HOLD_CONTENT"]) {
    assert.equal(rawWebhook.includes(secret), false, `webhook must not expose ${secret}`);
    assert.equal(alertRes.stdout.includes(secret), false, `stdout must not expose ${secret}`);
    assert.equal(alertRes.stderr.includes(secret), false, `stderr must not expose ${secret}`);
  }
  // Never auto-delete any .hold files!
  for (const filePath of [hold1, hold2, hold3, hold4]) {
    assert.equal(existsSync(filePath), true, `watchdog must never delete ${filePath}`);
  }

  // Deduplication suppresses duplicate webhook within cooldown.
  const dedupRes = f.run({ STUB_NOW: String(nowEpoch + 60), STUB_STATUS_BODY: healthyBody });
  assert.notEqual(dedupRes.status, 0);
  assert.equal(f.webhooks().length, 1);

  // Bounded scan cap still triggers explicit truncation + high-count alerts without unbounded work.
  const cappedRes = f.run({
    STUB_NOW: String(nowEpoch + 120),
    STUB_STATUS_BODY: healthyBody,
    OPS_BACKUP_HOLD_SCAN_LIMIT: "2",
    OPS_BACKUP_HOLD_MAX_COUNT: "10",
    OPS_BACKUP_HOLD_MAX_AGE_SECONDS: "9999999",
  });
  assert.notEqual(cappedRes.status, 0);
  const cappedHook = f.webhooks().at(-1);
  assert.deepEqual(cappedHook.alerts, ["backup_hold_count_high", "backup_hold_scan_truncated"]);
  assert.equal(cappedHook.backup_hold_count, 2);

  // Operator manually clearing excess/stale holds resolves the incident cleanly.
  rmSync(hold3);
  rmSync(hold4);
  const resolvedRes = f.run({ STUB_NOW: String(nowEpoch + 180), STUB_STATUS_BODY: healthyBody });
  assert.equal(resolvedRes.status, 0, resolvedRes.stderr);
  assert.equal(f.webhooks().at(-1).status, "resolved");
  assert.deepEqual(f.webhooks().at(-1).alerts, []);
});

test("dangling symlinks and non-regular .hold entries do not hide subsequent stale holds and count toward bounded scan limit", (t) => {
  const f = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    webhookUrl: "https://alerts.invalid/hook",
  });
  const nowEpoch = 1793700000;
  f.writeBackupProm({ lastSuccess: nowEpoch - 600, exitCode: 0, lockBlocked: 0 });
  const healthyBody = JSON.stringify(makeHealthyStatusPayload({ ready: true }));

  // Create a non-regular directory and (when permitted) a dangling symlink sorting before the valid stale hold.
  mkdirSync(path.join(f.backupDir, "00-dir.hold"));
  let createdDanglingSymlink = false;
  try {
    symlinkSync(
      path.join(f.backupDir, "does-not-exist.sql.gz"),
      path.join(f.backupDir, "01-dangling.hold"),
    );
    createdDanglingSymlink = true;
  } catch (error) {
    if (!["EPERM", "EACCES"].includes(error.code)) throw error;
  }
  const staleHold = path.join(f.backupDir, "zz-valid-stale.sql.gz.hold");
  writeFileSync(staleHold, "PRIVATE_STALE_HOLD");
  const oldMtime = new Date((nowEpoch - 700000) * 1000);
  utimesSync(staleHold, oldMtime, oldMtime);

  // Dangling symlink / directory before valid hold must NOT terminate the scan early.
  const staleRes = f.run({ STUB_NOW: String(nowEpoch), STUB_STATUS_BODY: healthyBody });
  assert.notEqual(staleRes.status, 0);
  const hook = f.webhooks().at(-1);
  assert.deepEqual(hook.alerts, ["backup_hold_stale"]);
  assert.equal(hook.backup_hold_count, 1);
  assert.ok(hook.backup_hold_oldest_age_seconds >= 699998);
  assert.equal(JSON.stringify(hook).includes("PRIVATE_STALE_HOLD"), false);
  assert.equal(JSON.stringify(hook).includes("zz-valid-stale"), false);

  // Non-regular entries count toward OPS_BACKUP_HOLD_SCAN_LIMIT so an attacker cannot bypass the bound.
  mkdirSync(path.join(f.backupDir, "02-dir.hold"));
  const limitRes = f.run({
    STUB_NOW: String(nowEpoch + 60),
    STUB_STATUS_BODY: healthyBody,
    OPS_BACKUP_HOLD_SCAN_LIMIT: createdDanglingSymlink ? "2" : "1",
    OPS_BACKUP_HOLD_MAX_COUNT: "10",
    OPS_BACKUP_HOLD_MAX_AGE_SECONDS: "9999999",
  });
  assert.notEqual(limitRes.status, 0);
  assert.deepEqual(f.webhooks().at(-1).alerts, [
    "backup_hold_count_high",
    "backup_hold_scan_truncated",
  ]);
});

test("monitors holds through a symlinked BACKUP_DIR and alerts when find is missing or fails", (t) => {
  const nowEpoch = 1793700000;
  const healthyBody = JSON.stringify(makeHealthyStatusPayload({ ready: true }));

  // 1) Symlinked/junctioned BACKUP_DIR must still surface stale holds.
  const symFixture = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    webhookUrl: "https://alerts.invalid/hook",
  });
  symFixture.writeBackupProm({ lastSuccess: nowEpoch - 600, exitCode: 0, lockBlocked: 0 });
  const staleHold = path.join(symFixture.backupDir, "symlinked-dir-stale.sql.gz.hold");
  writeFileSync(staleHold, "PRIVATE_SYMLINK_DIR_HOLD");
  const oldMtime = new Date((nowEpoch - 700000) * 1000);
  utimesSync(staleHold, oldMtime, oldMtime);

  const linkedBackupDir = path.join(symFixture.directory, "backups-link");
  symlinkSync(
    symFixture.backupDir,
    linkedBackupDir,
    process.platform === "win32" ? "junction" : "dir",
  );
  const symRes = symFixture.run({
    BACKUP_DIR: linkedBackupDir,
    STUB_NOW: String(nowEpoch),
    STUB_STATUS_BODY: healthyBody,
  });
  assert.notEqual(symRes.status, 0);
  assert.deepEqual(symFixture.webhooks().at(-1).alerts, ["backup_hold_stale"]);
  assert.equal(symFixture.webhooks().at(-1).backup_hold_count, 1);

  // 2) Failing `find` emits sanitized backup_hold_scan_failed and never silently resolves an active incident.
  const failFindFixture = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    webhookUrl: "https://alerts.invalid/hook",
  });
  failFindFixture.writeBackupProm({ lastSuccess: nowEpoch - 600, exitCode: 0, lockBlocked: 0 });
  writeFileSync(
    path.join(failFindFixture.directory, "bin", "find"),
    "#!/bin/bash\necho 'find: permission denied secret-file.hold' >&2\nexit 1\n",
  );
  chmodSync(path.join(failFindFixture.directory, "bin", "find"), 0o755);
  const failRes = failFindFixture.run({
    STUB_NOW: String(nowEpoch),
    STUB_STATUS_BODY: healthyBody,
  });
  assert.notEqual(failRes.status, 0);
  assert.deepEqual(failFindFixture.webhooks().at(-1).alerts, ["backup_hold_scan_failed"]);
  assert.equal(JSON.stringify(failFindFixture.webhooks().at(-1)).includes("secret-file"), false);

  // 3) Missing `find` emits sanitized backup_hold_scan_unavailable instead of unbounded shell globbing.
  const missingFindFixture = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    webhookUrl: "https://alerts.invalid/hook",
  });
  missingFindFixture.writeBackupProm({ lastSuccess: nowEpoch - 600, exitCode: 0, lockBlocked: 0 });
  rmSync(path.join(missingFindFixture.directory, "bin", "find"));
  const missingRes = missingFindFixture.run({
    STUB_NOW: String(nowEpoch),
    STUB_STATUS_BODY: healthyBody,
  });
  assert.notEqual(missingRes.status, 0);
  assert.deepEqual(missingFindFixture.webhooks().at(-1).alerts, ["backup_hold_scan_unavailable"]);

  // 4) Transition from active backup_hold_stale alert to failing stat must emit
  // backup_hold_scan_failed instead of falsely resolving the active alert.
  const statFailFixture = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    webhookUrl: "https://alerts.invalid/hook",
  });
  statFailFixture.writeBackupProm({ lastSuccess: nowEpoch - 600, exitCode: 0, lockBlocked: 0 });
  const staleForStat = path.join(statFailFixture.backupDir, "active-stale.sql.gz.hold");
  writeFileSync(staleForStat, "PRIVATE_STAT_HOLD");
  utimesSync(staleForStat, oldMtime, oldMtime);

  const initialStale = statFailFixture.run({
    STUB_NOW: String(nowEpoch),
    STUB_STATUS_BODY: healthyBody,
  });
  assert.notEqual(initialStale.status, 0);
  assert.deepEqual(statFailFixture.webhooks().at(-1).alerts, ["backup_hold_stale"]);

  // Replace stat with a failing stub; must NOT resolve the active incident.
  writeFileSync(
    path.join(statFailFixture.directory, "bin", "stat"),
    "#!/bin/bash\nexit 1\n",
  );
  chmodSync(path.join(statFailFixture.directory, "bin", "stat"), 0o755);

  const afterStatFail = statFailFixture.run({
    STUB_NOW: String(nowEpoch + 60),
    STUB_STATUS_BODY: healthyBody,
  });
  assert.notEqual(afterStatFail.status, 0);
  assert.equal(statFailFixture.webhooks().some((h) => h.status === "resolved"), false);
  assert.deepEqual(statFailFixture.webhooks().at(-1).alerts, ["backup_hold_scan_failed"]);
  assert.equal(statFailFixture.webhooks().at(-1).backup_hold_count, 1);
  assert.equal(statFailFixture.webhooks().at(-1).backup_hold_oldest_age_seconds, -1);
});

test("rejects invalid numeric values for OPS_BACKUP_HOLD_* env vars", (t) => {
  const f = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
  });
  f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });
  for (const [key, value] of [
    ["OPS_BACKUP_HOLD_MAX_COUNT", "-1"],
    ["OPS_BACKUP_HOLD_MAX_AGE_SECONDS", "abc"],
    ["OPS_BACKUP_HOLD_SCAN_LIMIT", "0"],
  ]) {
    const res = f.run({
      [key]: value,
      STUB_STATUS_BODY: JSON.stringify(makeHealthyStatusPayload()),
    });
    assert.notEqual(res.status, 0, `expected rejection for ${key}=${value}`);
    assert.match(res.stderr, new RegExp(`\\[ops-watchdog\\] ${key} must be`));
  }
});

test("alerts on stale .deploy.lock, stale .backup.lock, restore rehearsal failure/staleness, and low disk/inodes without removing locks", (t) => {
  const f = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    webhookUrl: "https://alerts.invalid/hook",
  });
  f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });

  // Stub stat to report old lock mtimes and df to report 92% disk & 88% inodes.
  writeFileSync(
    path.join(f.directory, "bin", "stat"),
    "#!/bin/bash\nprintf '%s\\n' '1793600000'\n",
  );
  chmodSync(path.join(f.directory, "bin", "stat"), 0o755);
  writeFileSync(
    path.join(f.directory, "bin", "df"),
    "#!/bin/bash\nif [[ \"$1\" == \"-Pi\" ]]; then\n  printf 'Filesystem Inodes IUsed IFree IUse%% Mounted\\n/dev/vda1 1000 880 120 88%% /\\n'\nelse\n  printf 'Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/vda1 1000 920 80 92%% /\\n'\nfi\n",
  );
  chmodSync(path.join(f.directory, "bin", "df"), 0o755);
  writeFileSync(path.join(f.directory, "bin", "awk"), "#!/bin/bash\nexec /usr/bin/awk \"$@\"\n");
  chmodSync(path.join(f.directory, "bin", "awk"), 0o755);

  mkdirSync(path.join(f.directory, ".deploy.lock"));
  mkdirSync(path.join(f.backupDir, ".backup.lock"));
  writeFileSync(
    path.join(f.backupDir, ".restore-rehearsal-status.prom"),
    [
      "shbs_restore_rehearsal_last_attempt_timestamp_seconds 1793000000",
      "shbs_restore_rehearsal_last_success_timestamp_seconds 1792000000",
      "shbs_restore_rehearsal_last_exit_code 1",
      "",
    ].join("\n"),
  );

  const res = f.run({
    OPS_WEBHOOK_RETRY_DELAY_SECONDS: "0",
    STUB_STATUS_BODY: JSON.stringify(makeHealthyStatusPayload()),
  });
  assert.notEqual(res.status, 0);
  const hooks = f.webhooks();
  assert.equal(hooks.length, 1);
  for (const expected of [
    "backup_lock_stale",
    "deploy_lock_stale",
    "disk_inodes_low",
    "disk_space_low",
    "restore_rehearsal_failed",
    "restore_rehearsal_stale",
  ]) {
    assert.ok(
      hooks[0].alerts.includes(expected),
      `Expected alert '${expected}' in ${JSON.stringify(hooks[0].alerts)}`,
    );
  }
  // Fail-closed: watchdog must never delete locks.
  assert.equal(existsSync(path.join(f.directory, ".deploy.lock")), true);
  assert.equal(existsSync(path.join(f.backupDir, ".backup.lock")), true);
});

test("preserves stderr diagnostics and failed-webhook warnings after acquiring flock lock (H6)", (t) => {
  const f = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    webhookUrl: "https://alerts.invalid/hook",
  });
  f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });
  const flockStub = path.join(f.directory, "bin", "flock");
  writeFileSync(
    flockStub,
    "#!/bin/bash\nprintf 'flock %s\\n' \"$*\" >> flock_calls.log\nexit 0\n",
  );
  chmodSync(flockStub, 0o755);

  const res = f.run({
    OPS_WEBHOOK_RETRIES: "1",
    OPS_WEBHOOK_RETRY_DELAY_SECONDS: "0",
    STUB_STATUS_UNREACHABLE: "1",
    STUB_WEBHOOK_FAIL: "1",
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /\[ops-watchdog\] UNHEALTHY alerts=app_unreachable/);
  assert.match(res.stderr, /\[ops-watchdog\] Warning: failed to deliver alert webhook\./);
  assert.equal(existsSync(path.join(f.directory, "flock_calls.log")), true);
});

test("uncommenting OPS_* tuning examples in .env.example passes ops-watchdog.sh validation cleanly (L1)", (t) => {
  const envExample = readFileSync(path.join(root, ".env.example"), "utf8");
  const opsExampleLines = envExample
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^#\s*OPS_[A-Z0-9_]+=/.test(line))
    .map((line) => line.replace(/^#\s*/, ""));
  assert.ok(opsExampleLines.length >= 4, "expected documented commented OPS_* tuning examples in .env.example");
  for (const line of opsExampleLines) {
    assert.equal(
      line.includes("#"),
      false,
      `commented .env.example tuning line must not contain inline '#' comments: ${line}`,
    );
  }
  const f = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    extraEnvLines: opsExampleLines,
  });
  f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });
  const res = f.run({
    STUB_STATUS_BODY: JSON.stringify(makeHealthyStatusPayload()),
  });
  assert.equal(res.status, 0, res.stderr);
});

test("wraps OPS_CHECK_CONTAINERS docker compose ps in timeout and alerts container_check_failed on non-zero or timed-out exit", (t) => {
  const f = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    webhookUrl: "https://alerts.invalid/hook",
    withTimeoutStub: true,
  });
  f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });
  mkdirSync(path.join(f.directory, ".caddy-state"), { recursive: true });
  writeFileSync(
    path.join(f.directory, ".caddy-state", "upstream.caddy"),
    "reverse_proxy app-blue:3000 {\n\timport proxy_common\n}\n",
  );
  const healthyBody = JSON.stringify(makeHealthyStatusPayload());

  // 1) Normal run wraps docker compose ps in host timeout and succeeds cleanly.
  const okRes = f.run({
    OPS_CHECK_CONTAINERS: "1",
    OPS_COMPOSE_EXEC_TIMEOUT_SECONDS: "12",
    STUB_STATUS_BODY: healthyBody,
    STUB_DOCKER_PS_SERVICES: "app-blue",
  });
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.ok(
    f.timeoutCalls().some((c) => /^timeout 12 docker compose .* ps --status running --services$/.test(c)),
    `expected timeout-wrapped docker compose ps call:\n${f.timeoutCalls().join("\n")}`,
  );

  // 2) Non-zero docker compose ps exit raises container_check_failed.
  const failRes = f.run({
    OPS_CHECK_CONTAINERS: "1",
    OPS_WEBHOOK_RETRY_DELAY_SECONDS: "0",
    STUB_STATUS_BODY: healthyBody,
    STUB_DOCKER_PS_EXIT: "1",
  });
  assert.notEqual(failRes.status, 0);
  assert.deepEqual(f.webhooks().at(-1).alerts, ["container_check_failed"]);

  // 3) Timeout expiry (exit 124) also raises container_check_failed.
  const fTimeout = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    webhookUrl: "https://alerts.invalid/hook",
    withTimeoutStub: true,
  });
  fTimeout.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });
  mkdirSync(path.join(fTimeout.directory, ".caddy-state"), { recursive: true });
  writeFileSync(
    path.join(fTimeout.directory, ".caddy-state", "upstream.caddy"),
    "reverse_proxy app-blue:3000 {\n\timport proxy_common\n}\n",
  );
  const timeoutRes = fTimeout.run({
    OPS_CHECK_CONTAINERS: "1",
    OPS_WEBHOOK_RETRY_DELAY_SECONDS: "0",
    STUB_STATUS_BODY: healthyBody,
    STUB_TIMEOUT_EXPIRE: "1",
  });
  assert.notEqual(timeoutRes.status, 0);
  assert.deepEqual(fTimeout.webhooks().at(-1).alerts, ["container_check_failed"]);
});

test("rejects HTTP 307 webhook redirect, retries all attempts, fails delivery, and does not commit dedupe state", (t) => {
  const f = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    webhookUrl: "https://alerts.invalid/hook",
  });
  f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });

  const stateFile = path.join(f.backupDir, ".ops-watchdog-state");
  const res = f.run({
    OPS_WEBHOOK_RETRIES: "3",
    OPS_WEBHOOK_RETRY_DELAY_SECONDS: "0",
    STUB_STATUS_UNREACHABLE: "1",
    STUB_WEBHOOK_STATUS: "307",
  });
  assert.notEqual(res.status, 0);
  assert.equal(f.webhooks().length, 3, "must retry all 3 webhook attempts on HTTP 307");
  assert.match(res.stderr, /\[ops-watchdog\] Warning: failed to deliver alert webhook\./);
  assert.equal(
    existsSync(stateFile),
    false,
    "must NOT commit dedupe state when webhook returned HTTP 307",
  );

  // Once webhook returns 2xx (e.g., 204), delivery succeeds and commits dedupe state.
  const okRes = f.run({
    OPS_WEBHOOK_RETRIES: "3",
    OPS_WEBHOOK_RETRY_DELAY_SECONDS: "0",
    STUB_STATUS_UNREACHABLE: "1",
    STUB_WEBHOOK_STATUS: "204",
  });
  assert.notEqual(okRes.status, 0);
  assert.equal(f.webhooks().length, 4);
  assert.equal(existsSync(stateFile), true, "expected dedupe state after 2xx webhook delivery");
});

test("honors custom DEPLOY_LOCK_DIR from .env and caller env for stale-lock alerting and split-brain/dual-slot suppression", (t) => {
  const healthyBody = JSON.stringify(makeHealthyStatusPayload());
  const mismatchedCaddyAdmin = JSON.stringify({
    servers: {
      srv0: {
        routes: [
          {
            handle: [
              {
                handler: "reverse_proxy",
                upstreams: [{ dial: "app-green:3000" }],
              },
            ],
          },
        ],
      },
    },
  });

  // (a) Custom DEPLOY_LOCK_DIR configured in .env suppresses caddy_split_brain & dual_app_slots_running
  // while active (fresh mtime), and alerts deploy_lock_stale when old without deleting the lock.
  const fDotEnv = fixture(t, {
    statusUrl: "http://127.0.0.1:3000/api/internal/status",
    webhookUrl: "https://alerts.invalid/hook",
    extraEnvLines: ["DEPLOY_LOCK_DIR='custom-locks/active.lock'"],
  });
  fDotEnv.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });
  mkdirSync(path.join(fDotEnv.directory, ".caddy-state"), { recursive: true });
  writeFileSync(
    path.join(fDotEnv.directory, ".caddy-state", "upstream.caddy"),
    "reverse_proxy app-blue:3000 {\n\timport proxy_common\n}\n",
  );
  writeFileSync(
    path.join(fDotEnv.directory, "bin", "stat"),
    "#!/bin/bash\nprintf '%s\\n' \"${STUB_STAT_MTIME:-1793699990}\"\n",
  );
  chmodSync(path.join(fDotEnv.directory, "bin", "stat"), 0o755);

  const customLockDotEnv = path.join(fDotEnv.directory, "custom-locks", "active.lock");

  // Without custom lock held, split-brain and dual-slot alerts fire.
  const unlockedRes = fDotEnv.run({
    OPS_CHECK_CADDY_SPLIT_BRAIN: "1",
    OPS_CHECK_CONTAINERS: "1",
    OPS_WEBHOOK_RETRY_DELAY_SECONDS: "0",
    STUB_STATUS_BODY: healthyBody,
    STUB_CADDY_ADMIN_BODY: mismatchedCaddyAdmin,
    STUB_DOCKER_PS_SERVICES: "app-blue\napp-green",
  });
  assert.notEqual(unlockedRes.status, 0);
  assert.deepEqual(fDotEnv.webhooks().at(-1).alerts, [
    "caddy_split_brain",
    "dual_app_slots_running",
  ]);

  // With fresh custom lock held, both caddy_split_brain and dual_app_slots_running are suppressed.
  mkdirSync(customLockDotEnv, { recursive: true });
  const activeRes = fDotEnv.run({
    STUB_NOW: "1793700060",
    STUB_STAT_MTIME: "1793700050",
    OPS_CHECK_CADDY_SPLIT_BRAIN: "1",
    OPS_CHECK_CONTAINERS: "1",
    OPS_WEBHOOK_RETRY_DELAY_SECONDS: "0",
    STUB_STATUS_BODY: healthyBody,
    STUB_CADDY_ADMIN_BODY: mismatchedCaddyAdmin,
    STUB_DOCKER_PS_SERVICES: "app-blue\napp-green",
  });
  assert.equal(activeRes.status, 0, activeRes.stderr);
  assert.equal(fDotEnv.webhooks().at(-1).status, "resolved");

  // When custom lock ages beyond OPS_DEPLOY_LOCK_MAX_AGE_SECONDS, deploy_lock_stale fires (and lock is preserved).
  const staleRes = fDotEnv.run({
    STUB_NOW: "1793700120",
    STUB_STAT_MTIME: "1793600000",
    OPS_CHECK_CADDY_SPLIT_BRAIN: "1",
    OPS_CHECK_CONTAINERS: "1",
    OPS_WEBHOOK_RETRY_DELAY_SECONDS: "0",
    STUB_STATUS_BODY: healthyBody,
    STUB_CADDY_ADMIN_BODY: mismatchedCaddyAdmin,
    STUB_DOCKER_PS_SERVICES: "app-blue\napp-green",
  });
  assert.notEqual(staleRes.status, 0);
  assert.deepEqual(fDotEnv.webhooks().at(-1).alerts, ["deploy_lock_stale"]);
  assert.equal(existsSync(customLockDotEnv), true, "watchdog must never remove custom deploy lock");

  // (b) Caller env DEPLOY_LOCK_DIR takes precedence over .env DEPLOY_LOCK_DIR.
  const callerLock = path.join(fDotEnv.directory, "caller-override.lock");
  mkdirSync(callerLock, { recursive: true });
  rmSync(customLockDotEnv, { recursive: true, force: true });
  const callerActiveRes = fDotEnv.run({
    STUB_NOW: "1793700180",
    STUB_STAT_MTIME: "1793700170",
    DEPLOY_LOCK_DIR: callerLock,
    OPS_CHECK_CADDY_SPLIT_BRAIN: "1",
    OPS_CHECK_CONTAINERS: "1",
    OPS_WEBHOOK_RETRY_DELAY_SECONDS: "0",
    STUB_STATUS_BODY: healthyBody,
    STUB_CADDY_ADMIN_BODY: mismatchedCaddyAdmin,
    STUB_DOCKER_PS_SERVICES: "app-blue\napp-green",
  });
  assert.equal(callerActiveRes.status, 0, callerActiveRes.stderr);
  assert.equal(fDotEnv.webhooks().at(-1).status, "resolved");

  const callerStaleRes = fDotEnv.run({
    STUB_NOW: "1793700240",
    STUB_STAT_MTIME: "1793600000",
    DEPLOY_LOCK_DIR: callerLock,
    OPS_CHECK_CADDY_SPLIT_BRAIN: "1",
    OPS_CHECK_CONTAINERS: "1",
    OPS_WEBHOOK_RETRY_DELAY_SECONDS: "0",
    STUB_STATUS_BODY: healthyBody,
    STUB_CADDY_ADMIN_BODY: mismatchedCaddyAdmin,
    STUB_DOCKER_PS_SERVICES: "app-blue\napp-green",
  });
  assert.notEqual(callerStaleRes.status, 0);
  assert.deepEqual(fDotEnv.webhooks().at(-1).alerts, ["deploy_lock_stale"]);
});

test("emits actionable OPS_METRICS_TOKEN hint when /api/internal/status returns 404 or 401 with token unset (C6)", (t) => {
  for (const statusCode of ["404", "401"]) {
    const f = fixture(t, {
      statusUrl: "http://127.0.0.1:3000/api/internal/status",
    });
    f.writeBackupProm({ lastSuccess: 1793690000, exitCode: 0, lockBlocked: 0 });
    const res = f.run({
      OPS_METRICS_TOKEN: "",
      STUB_STATUS_CODE: statusCode,
      STUB_STATUS_BODY: '{"error":"Not Found"}',
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, new RegExp(`app_http_${statusCode}`));
    assert.match(res.stderr, /Configure a 32\+ char OPS_METRICS_TOKEN in \.env/);
  }
});
