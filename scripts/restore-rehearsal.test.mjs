import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

const root = path.resolve(import.meta.dirname, "..");
const bash = process.env.SHBS_TEST_BASH ?? "bash";
const validSql = "-- PostgreSQL database dump\nSELECT 1;\n-- PostgreSQL database dump complete\n";

function fixture(t, options = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "shbs-restore-rehearsal-"));
  const fixtureTmp = path.join(directory, "tmp");
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()));
    assert.ok(path.basename(directory).startsWith("shbs-restore-rehearsal-"));
    rmSync(directory, { recursive: true, force: true });
  });
  mkdirSync(path.join(directory, "scripts"));
  mkdirSync(path.join(directory, "bin"));
  mkdirSync(path.join(directory, "backups"));
  mkdirSync(fixtureTmp);
  copyFileSync(
    path.join(root, "scripts/restore-rehearsal.sh"),
    path.join(directory, "scripts/restore-rehearsal.sh"),
  );
  writeFileSync(
    path.join(directory, ".env"),
    "POSTGRES_DB='prod_db'\nPOSTGRES_USER='prod_user'\nBACKUP_MIN_FREE_MIB='512'\n",
  );
  const stubs = {};
  for (const command of [
    "bash",
    "dirname",
    "awk",
    "cat",
    "date",
    "sha256sum",
    "mktemp",
    "rm",
    "mkdir",
    "sleep",
  ]) {
    stubs[command] = `#!/bin/bash\nexec /usr/bin/${command} "$@"\n`;
  }
  stubs.mv = `#!/bin/bash
printf 'mv %s\\n' "$*" >> status-ops.log
exec /usr/bin/mv "$@"
`;
  if (options.stubSync) {
    stubs.sync = `#!/bin/bash
printf 'sync %s\\n' "$*" >> status-ops.log
if [[ "$SCENARIO" = sync-dir-fail && "$*" != *".tmp."* ]]; then
  exit 1
fi
exit 0
`;
  }
  stubs.find = `#!/bin/bash
if [[ "$SCENARIO" = find-partial-fail ]]; then
  printf '%s\\0' "$1/prod_db-daily-20261210-030000-AAAAAAAAAA.sql.gz"
  exit 1
fi
exec /usr/bin/find "$@"
`;
  if (options.stubFlock) {
    stubs.flock = `#!/bin/bash
printf '%s\\n' "$*" >> flock.log
if [[ "$1" = -n && "$2" = 8 ]]; then
  [[ "$SCENARIO" != target-lock-contended ]] || exit 1
  exit 0
fi
[[ "$1" = -w && "$2" = 5 && "$3" = 9 ]] || exit 92
if [[ "$SCENARIO" = status-lock-contended ]]; then
  exit 1
fi
exit 0
`;
  }
  stubs.gzip = `#!/bin/bash
printf '%s\\n' "$1" >> gzip-calls.log
exec /usr/bin/gzip "$@"
`;
  stubs.age = `#!/bin/bash
set -e
[[ $# = 7 && "$1" = -d && "$2" = -i && "$4" = -o && "$6" = -- ]] || exit 92
identity="$3"
out="$5"
src="$7"
[[ -f "$identity" && -f "$src" ]] || exit 92
printf 'age-decrypt %s %s\\n' "$identity" "$out" >> age.log
if [[ "$SCENARIO" = age-fail ]]; then
  echo "age: no identity matched" >&2
  exit 1
fi
# Strip the 1-line synthetic 'age-encrypted:' header written by test fixture.
/usr/bin/tail -n +2 "$src" > "$out"
`;
  stubs.df = `#!/bin/bash
# Host df must NOT be used for PostgreSQL restore-volume headroom checks.
printf 'host-df %s\\n' "$*" >> host-df.log
if [[ "$SCENARIO" = host-low-disk ]]; then
  printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/vda1 41943040 41900000 1000 99%% /\\n'
else
  printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/vda1 41943040 10000000 31943040 24%% /\\n'
fi
`;
  stubs.timeout = `#!/bin/bash
[[ $# -ge 5 && "$1" = -k && "$2" =~ ^[1-9][0-9]*$ && "$3" = -- && "$4" =~ ^[0-9]+$ ]] || exit 89
printf '%s %s %s %s %s %s %s %s %s\\n' "$2" "$4" "$5" "$6" "$7" "$8" "\${9:-}" "\${10:-}" "\${11:-}" >> timeouts.log
shift 4
exec "$@"
`;
  stubs.docker = `#!/bin/bash
printf '%s\\n' "$*" >> docker.log
[[ "$1" = compose && "$2" = exec && "$3" = -T ]] || exit 94
shift 3
has_pgoptions=0
if [[ "$1" = -e && "$2" = PGOPTIONS=* ]]; then
  has_pgoptions=1
  shift 2
fi
[[ "$1" = db ]] || exit 94
shift
cmd="$1"
shift
case "$cmd" in
  sh)
    [[ "$has_pgoptions" = 0 ]] || exit 97
    [[ "$1" = -c && "$2" == *'df -Pk'* && "$2" == *'/var/lib/postgresql/data'* ]] || exit 96
    if [[ -n "\${STUB_AVAIL_KIB:-}" ]]; then
      printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/vdb1 41943040 10000000 %s 50%% /var/lib/postgresql/data\\n' "$STUB_AVAIL_KIB"
    elif [[ "$SCENARIO" = low-disk ]]; then
      printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/vdb1 41943040 41700000 100000 99%% /var/lib/postgresql/data\\n'
    else
      printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/vdb1 41943040 10000000 31943040 24%% /var/lib/postgresql/data\\n'
    fi
    exit 0
    ;;
  createdb)
    [[ "$has_pgoptions" = 0 ]] || exit 97
    if [[ "$SCENARIO" = createdb-timeout ]]; then
      exit 124
    elif [[ "$SCENARIO" = createdb-sigkill ]]; then
      exit 137
    fi
    [[ "$SCENARIO" != createdb-fail ]] || exit 2
    exit 0
    ;;
  dropdb)
    [[ "$has_pgoptions" = 0 ]] || exit 97
    if [[ "$SCENARIO" = dropdb-flaky ]]; then
      count=0
      if [[ -f dropdb.attempts ]]; then
        read -r count < dropdb.attempts || count=0
      fi
      count=$((count + 1))
      printf '%s\\n' "$count" > dropdb.attempts
      if (( count < 3 )); then
        echo "temporary connection busy" >&2
        exit 1
      fi
      exit 0
    elif [[ "$SCENARIO" = dropdb-fail ]]; then
      echo "stub dropdb permanent failure" >&2
      exit 1
    elif [[ "$SCENARIO" = dropdb-replacement-oid || "$SCENARIO" = dropdb-already-gone || "$SCENARIO" = dropdb-oid-check-fail ]]; then
      echo "dropdb timed out after partial work" >&2
      exit 124
    fi
    exit 0
    ;;
  psql)
    if [[ "$*" == *"-d postgres"* && "$*" == *"-v db="* ]]; then
      [[ "$has_pgoptions" = 0 ]] || exit 97
      query_stdin="$(/usr/bin/cat)"
      [[ "$query_stdin" == *"SELECT oid FROM pg_database WHERE datname = :'db';"* ]] || exit 99
      oid_count=0
      if [[ -f oid.attempts ]]; then
        read -r oid_count < oid.attempts || oid_count=0
      fi
      oid_count=$((oid_count + 1))
      printf '%s\\n' "$oid_count" > oid.attempts
      if [[ "$SCENARIO" = oid-capture-fail ]]; then
        exit 1
      elif [[ "$SCENARIO" = dropdb-replacement-oid-before-first && "$oid_count" -ge 2 ]]; then
        printf '16385\\n'
        exit 0
      elif [[ "$SCENARIO" = dropdb-replacement-oid && "$oid_count" -ge 3 ]]; then
        printf '16385\\n'
        exit 0
      elif [[ "$SCENARIO" = dropdb-already-gone && "$oid_count" -ge 3 ]]; then
        exit 0
      elif [[ "$SCENARIO" = dropdb-oid-check-fail && "$oid_count" -ge 3 ]]; then
        exit 1
      fi
      printf '16384\\n'
      exit 0
    fi
    if [[ "$*" == *"information_schema.tables"* ]]; then
      [[ "$has_pgoptions" = 0 ]] || exit 97
      [[ "$*" != *"--no-psqlrc"* ]] || exit 98
      if [[ "$SCENARIO" = failed-migration ]]; then
        printf '10|1|3|50\\n'
      elif [[ "$SCENARIO" = missing-core-table ]]; then
        printf '10|0|2|50\\n'
      else
        printf '42|0|3|120\\n'
      fi
      exit 0
    fi
    [[ "$has_pgoptions" = 1 ]] || exit 97
    [[ "$*" == *"--no-psqlrc"* ]] || exit 98
    /usr/bin/cat >/dev/null
    [[ "$SCENARIO" != restore-fail ]] || exit 3
    exit 0
    ;;
  *)
    exit 95
    ;;
esac
`;
  for (const [command, source] of Object.entries(stubs)) {
    const file = path.join(directory, "bin", command);
    writeFileSync(file, source);
    chmodSync(file, 0o755);
  }
  function makeArchive(name = "prod_db-daily-20261211-030000-AAAAAAAAAA.sql.gz", content = gzipSync(validSql), shaOverride) {
    const file = path.join(directory, "backups", name);
    writeFileSync(file, content);
    if (shaOverride !== null) {
      const digest = shaOverride ?? createHash("sha256").update(content).digest("hex");
      writeFileSync(`${file}.sha256`, `${digest}  ${name}\n`);
    }
    return file;
  }
  function run(args, scenario = "normal", extraEnv = {}, runOptions = {}) {
    const quoted = args.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ");
    const cwd = runOptions.cwd ?? directory;
    const scriptPath = path.relative(cwd, path.join(directory, "scripts/restore-rehearsal.sh")).replaceAll("\\", "/");
    const binPath = path.join(directory, "bin");
    const result = spawnSync(
      bash,
      ["--noprofile", "--norc", "-c", `export PATH="$SHBS_STUB_BIN"; exec "$BASH" '${scriptPath}' ${quoted}`],
      {
        cwd,
        encoding: "utf8",
        timeout: 15_000,
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              ([name]) =>
                !name.startsWith("BASH_FUNC_") &&
                !name.startsWith("POSTGRES_") &&
                !name.startsWith("BACKUP_") &&
                !name.startsWith("RESTORE_"),
            ),
          ),
          SHBS_STUB_BIN: binPath,
          TMPDIR: fixtureTmp,
          BASH_ENV: "",
          ENV: "",
          SCENARIO: scenario,
          ...extraEnv,
        },
      },
    );
    assert.ifError(result.error);
    return result;
  }
  function dockerCalls() {
    const logFile = path.join(directory, "docker.log");
    return existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split(/\r?\n/) : [];
  }
  function hostDfCalls() {
    const logFile = path.join(directory, "host-df.log");
    return existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split(/\r?\n/) : [];
  }
  function gzipCalls() {
    const logFile = path.join(directory, "gzip-calls.log");
    return existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split(/\r?\n/) : [];
  }
  function timeoutCalls() {
    const logFile = path.join(directory, "timeouts.log");
    return existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split(/\r?\n/) : [];
  }
  function ageCalls() {
    const logFile = path.join(directory, "age.log");
    return existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split(/\r?\n/) : [];
  }
  function statusProm() {
    const statusPath = path.join(directory, "backups", ".restore-rehearsal-status.prom");
    assert.ok(existsSync(statusPath), "Expected .restore-rehearsal-status.prom to exist");
    const raw = readFileSync(statusPath, "utf8");
    const metrics = {};
    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.startsWith("#")) continue;
      const [name, value] = line.trim().split(/\s+/);
      metrics[name] = Number(value);
    }
    return { raw, metrics, path: statusPath };
  }
  return { directory, fixtureTmp, makeArchive, run, dockerCalls, hostDfCalls, gzipCalls, timeoutCalls, ageCalls, statusProm };
}

test("restore-rehearsal.sh keeps LF endings", () => {
  const source = readFileSync(path.join(root, "scripts/restore-rehearsal.sh"), "utf8");
  assert.equal(source.includes("\r"), false);
});

test("rehearses a verified backup into a disposable DB with session-scoped PGOPTIONS and always drops it on exit", (t) => {
  const f = fixture(t);
  const archive = f.makeArchive();
  const result = f.run([archive, "shbs_restore_test_ci_1"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /status=RESTORE_OK applied_migrations=42 failed_migrations=0 core_tables=3 total_tables=120/);
  const calls = f.dockerCalls();
  assert.ok(calls.some((line) => line.includes("createdb -U prod_user -E UTF8 -T template0 shbs_restore_test_ci_1")));
  assert.ok(
    calls.some((line) =>
      line.includes("-e PGOPTIONS=-c synchronous_commit=off -c timezone=UTC db psql --no-psqlrc -v ON_ERROR_STOP=1 -U prod_user -d shbs_restore_test_ci_1"),
    ),
  );
  assert.ok(calls.at(-1)?.includes("dropdb --if-exists --force -U prod_user shbs_restore_test_ci_1"));
  // No redundant gzip -t integrity check: only two gzip -cd reads (framing/size + restore).
  assert.deepEqual(f.gzipCalls(), ["-cd", "-cd"]);
  // Control operations use RESTORE_CONTROL_TIMEOUT (60s, -k 5), restore uses RESTORE_TIMEOUT (3600s, -k 10).
  const timeouts = f.timeoutCalls();
  assert.equal(timeouts.length, 7);
  assert.ok(timeouts[0].startsWith("5 60 docker compose exec -T db sh"));
  assert.ok(timeouts[1].startsWith("5 60 docker compose exec -T db createdb"));
  assert.ok(timeouts[2].startsWith("5 60 docker compose exec -T db psql --no-psqlrc"));
  assert.ok(timeouts[3].startsWith("10 3600 docker compose exec -T -e PGOPTIONS="));
  assert.ok(timeouts[4].startsWith("5 60 docker compose exec -T db psql -At"));
  assert.ok(timeouts[5].startsWith("5 60 docker compose exec -T db psql --no-psqlrc"));
  assert.ok(timeouts[6].startsWith("5 60 docker compose exec -T db dropdb"));
  // Status file is opt-in unless --write-status or --latest is supplied.
  assert.equal(existsSync(path.join(f.directory, "backups", ".restore-rehearsal-status.prom")), false);
});

test("refuses production or non-disposable target DB names before touching Docker", (t) => {
  const f = fixture(t);
  const archive = f.makeArchive();
  for (const badTarget of ["prod_db", "postgres", "shbs_restore_test_bad-dash", "shbs_test"]) {
    const result = f.run([archive, badTarget]);
    assert.equal(result.status, 64, badTarget);
    assert.match(result.stderr, /Refusing unsafe target DB/);
    assert.deepEqual(f.dockerCalls(), []);
  }
});

test("fails closed on SHA-256 mismatch, malformed sidecar, bad gzip before Docker, and on low Postgres volume space before createdb", (t) => {
  const f = fixture(t);
  const tampered = f.makeArchive("tampered.sql.gz", gzipSync(validSql), "0".repeat(64));
  const r1 = f.run([tampered, "shbs_restore_test_1"]);
  assert.notEqual(r1.status, 0);
  assert.match(r1.stderr, /SHA-256 mismatch/);
  assert.deepEqual(f.dockerCalls(), []);

  const badGzip = f.makeArchive("bad.sql.gz", Buffer.from("not gzip"), null);
  const r2 = f.run([badGzip, "shbs_restore_test_2"]);
  assert.notEqual(r2.status, 0);
  assert.deepEqual(f.dockerCalls(), []);

  const good = f.makeArchive("good.sql.gz");
  const r3 = f.run([good, "shbs_restore_test_3"], "low-disk");
  assert.notEqual(r3.status, 0);
  assert.match(r3.stderr, /Insufficient free disk space on PostgreSQL data volume/);
  // Checked free space inside the db container and aborted before createdb/psql/dropdb.
  const calls = f.dockerCalls();
  assert.equal(calls.length, 1);
  assert.match(calls[0], /compose exec -T db sh -c .*df -Pk/);
  assert.deepEqual(f.hostDfCalls(), []);
});

test("resolves caller-supplied relative backup paths before cd PROJECT_DIR and ignores low host space when Postgres volume has headroom", (t) => {
  const f = fixture(t);
  const archiveName = "prod_db-daily-20261211-030000-RELATIVE01.sql.gz";
  f.makeArchive(archiveName);
  const callerDir = path.join(f.directory, "backups");
  // Caller invokes from inside backups/ with a bare relative filename while host df would report low disk.
  const r1 = f.run([archiveName, "shbs_restore_test_rel_1"], "host-low-disk", {}, { cwd: callerDir });
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /status=RESTORE_OK/);
  assert.deepEqual(f.hostDfCalls(), []);

  // Also works from a sibling directory with ../backups/<file>.
  const siblingDir = path.join(f.directory, "caller-subdir");
  mkdirSync(siblingDir);
  const r2 = f.run([`../backups/${archiveName}`, "shbs_restore_test_rel_2"], "normal", {}, { cwd: siblingDir });
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /status=RESTORE_OK/);
});

test("always drops the disposable database when restore or schema integrity fails", (t) => {
  for (const scenario of ["restore-fail", "failed-migration", "missing-core-table"]) {
    const f = fixture(t);
    const archive = f.makeArchive();
    const result = f.run([archive, "shbs_restore_test_fail"], scenario);
    assert.notEqual(result.status, 0, scenario);
    const calls = f.dockerCalls();
    assert.ok(
      calls.at(-1)?.includes("dropdb --if-exists --force -U prod_user shbs_restore_test_fail"),
      `${scenario}: expected cleanup dropdb`,
    );
  }
});

test("preserves caller-supplied POSTGRES_USER and BACKUP_MIN_FREE_MIB overrides over .env", (t) => {
  const f = fixture(t);
  const archive = f.makeArchive();
  // Caller overrides POSTGRES_USER and lowers BACKUP_MIN_FREE_MIB below low-disk threshold (100000 KiB = 97 MiB).
  const result = f.run([archive, "shbs_restore_test_override"], "low-disk", {
    POSTGRES_USER: "override_user",
    BACKUP_MIN_FREE_MIB: "64",
  });
  assert.equal(result.status, 0, result.stderr);
  const calls = f.dockerCalls();
  assert.ok(
    calls.some((line) =>
      line.includes("createdb -U override_user -E UTF8 -T template0 shbs_restore_test_override"),
    ),
  );
  assert.ok(
    calls.at(-1)?.includes("dropdb --if-exists --force -U override_user shbs_restore_test_override"),
  );
});

test("enforces dynamic 2.5x decompressed SQL + 64 MiB PGDATA headroom check and preserves BACKUP_MIN_FREE_MIB=0 bypass", (t) => {
  const f = fixture(t);
  // 20 MiB of highly compressible SQL (~30 KiB gzipped) -> 2.5 * 20 MiB + 64 MiB = 114 MiB (116736 KiB).
  const padLine = "-- " + "x".repeat(1020) + "\n";
  const largeSql = `-- PostgreSQL database dump\n${padLine.repeat(20 * 1024)}-- PostgreSQL database dump complete\n`;
  const archive = f.makeArchive("prod_db-daily-20261211-030000-LARGE00001.sql.gz", gzipSync(largeSql));

  // 100000 KiB available > BACKUP_MIN_FREE_MIB=64 (65536 KiB), but < dynamic 116736 KiB -> fails before createdb.
  const denied = f.run([archive, "shbs_restore_test_dyn_1"], "normal", {
    BACKUP_MIN_FREE_MIB: "64",
    STUB_AVAIL_KIB: "100000",
  });
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /Insufficient free disk space on PostgreSQL data volume/);
  assert.equal(f.dockerCalls().length, 1);

  // Explicit BACKUP_MIN_FREE_MIB=0 bypasses headroom check.
  const bypassed = f.run([archive, "shbs_restore_test_dyn_2"], "normal", {
    BACKUP_MIN_FREE_MIB: "0",
    STUB_AVAIL_KIB: "1000",
  });
  assert.equal(bypassed.status, 0, bypassed.stderr);
});

test("rejects gzip archives with trailing garbage before touching Docker", (t) => {
  const f = fixture(t);
  const corrupt = Buffer.concat([gzipSync(validSql), Buffer.from("trailing-garbage")]);
  const archive = f.makeArchive("trailing.sql.gz", corrupt, null);
  const result = f.run([archive, "shbs_restore_test_garbage"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not a complete plain PostgreSQL dump/);
  assert.deepEqual(f.dockerCalls(), []);
});

test("does not issue dropdb when createdb times out ambiguously (exit 124 or 137)", (t) => {
  for (const [scenario, expectedCode] of [
    ["createdb-timeout", 124],
    ["createdb-sigkill", 137],
  ]) {
    const f = fixture(t);
    const archive = f.makeArchive();
    const result = f.run([archive, "shbs_restore_test_ambiguous"], scenario);
    assert.equal(result.status, expectedCode, scenario);
    assert.match(result.stderr, /createdb timed out.*not issuing dropdb/);
    assert.equal(
      f.dockerCalls().some((line) => line.includes("dropdb")),
      false,
      `${scenario}: must not drop an unproven database after createdb timeout`,
    );
  }
});

test("retries dropdb cleanup up to 3 times and only records success in status file after confirmed cleanup", (t) => {
  const f = fixture(t);
  const archive = f.makeArchive();

  // Succeeds on 3rd dropdb attempt -> status file records success.
  const ok = f.run(["--write-status", archive, "shbs_restore_test_flaky"], "dropdb-flaky", {
    RESTORE_CLEANUP_RETRY_DELAY: "0",
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(f.dockerCalls().filter((line) => line.includes("dropdb")).length, 3);
  const firstMetrics = f.statusProm().metrics;
  assert.equal(firstMetrics.shbs_restore_rehearsal_last_exit_code, 0);
  assert.ok(firstMetrics.shbs_restore_rehearsal_last_success_timestamp_seconds > 0);
  assert.equal(firstMetrics.shbs_restore_rehearsal_applied_migrations, 42);
  assert.equal(firstMetrics.shbs_restore_rehearsal_total_tables, 120);

  // Fails all 3 dropdb attempts -> exits 1, logs stderr, never prints RESTORE_OK, never records success, preserves prior last_success.
  const fail = f.run(["--write-status", archive, "shbs_restore_test_dropfail"], "dropdb-fail", {
    RESTORE_CLEANUP_RETRY_DELAY: "0",
  });
  assert.equal(fail.status, 1);
  assert.equal(
    fail.stdout.includes("status=RESTORE_OK"),
    false,
    "Must never emit status=RESTORE_OK when disposable database cleanup fails",
  );
  assert.match(fail.stderr, /failed to drop disposable database.*stub dropdb permanent failure/);
  const failMetrics = f.statusProm().metrics;
  assert.equal(failMetrics.shbs_restore_rehearsal_last_exit_code, 1);
  assert.equal(
    failMetrics.shbs_restore_rehearsal_last_success_timestamp_seconds,
    firstMetrics.shbs_restore_rehearsal_last_success_timestamp_seconds,
  );
  assert.equal(failMetrics.shbs_restore_rehearsal_applied_migrations, 0);
  assert.equal(failMetrics.shbs_restore_rehearsal_total_tables, 0);
});

test("--latest selects newest owned archive, auto-writes status file, and fails closed when missing", (t) => {
  const f = fixture(t);
  // Empty backup dir -> fails closed and writes non-zero status.
  const empty = f.run(["--latest", "shbs_restore_test_empty"]);
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /No owned daily backup archive found/);
  assert.equal(f.statusProm().metrics.shbs_restore_rehearsal_last_exit_code, 1);
  assert.equal(f.statusProm().metrics.shbs_restore_rehearsal_last_success_timestamp_seconds, 0);

  // Seed older owned archive, newer owned archive, and unrelated/other-db archives.
  f.makeArchive("prod_db-daily-20261210-030000-AAAAAAAAAA.sql.gz");
  f.makeArchive("prod_db-daily-20261212-030000-BBBBBBBBBB.sql.gz");
  f.makeArchive("other_db-daily-20261231-030000-CCCCCCCCCC.sql.gz");
  f.makeArchive("prod_db-before-release.sql.gz");

  const ok = f.run(["--latest", "shbs_restore_test_latest"]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Selected latest owned backup: .*prod_db-daily-20261212-030000-BBBBBBBBBB\.sql\.gz/);
  assert.match(ok.stdout, /status=RESTORE_OK/);
  const metrics = f.statusProm().metrics;
  assert.equal(metrics.shbs_restore_rehearsal_last_exit_code, 0);
  assert.ok(metrics.shbs_restore_rehearsal_last_success_timestamp_seconds > 0);
  assert.equal(metrics.shbs_restore_rehearsal_applied_migrations, 42);
  assert.equal(metrics.shbs_restore_rehearsal_total_tables, 120);
});

test("refuses to retry dropdb if database OID changed to a replacement DB or identity check fails, and treats absent DB as cleaned", (t) => {
  // (a) Replacement DB OID detected before attempt 2 -> dropdb is NOT retried and script exits 1 without RESTORE_OK.
  const fReplace = fixture(t);
  const archiveReplace = fReplace.makeArchive();
  const resReplace = fReplace.run([archiveReplace, "shbs_restore_test_replace"], "dropdb-replacement-oid", {
    RESTORE_CLEANUP_RETRY_DELAY: "0",
  });
  assert.equal(resReplace.status, 1);
  assert.equal(resReplace.stdout.includes("status=RESTORE_OK"), false);
  assert.match(resReplace.stderr, /database OID changed from 16384 to 16385; refusing to drop replacement database/);
  assert.equal(
    fReplace.dockerCalls().filter((line) => line.includes("dropdb")).length,
    1,
    "dropdb must NEVER be retried once replacement OID is observed",
  );

  // (b) Maintenance OID query fails before attempt 2 -> identity ambiguous -> dropdb is NOT retried and script exits 1.
  const fOidFail = fixture(t);
  const archiveOidFail = fOidFail.makeArchive();
  const resOidFail = fOidFail.run([archiveOidFail, "shbs_restore_test_oidfail"], "dropdb-oid-check-fail", {
    RESTORE_CLEANUP_RETRY_DELAY: "0",
  });
  assert.equal(resOidFail.status, 1);
  assert.equal(resOidFail.stdout.includes("status=RESTORE_OK"), false);
  assert.match(resOidFail.stderr, /could not verify database OID before drop attempt 2/);
  assert.equal(fOidFail.dockerCalls().filter((line) => line.includes("dropdb")).length, 1);

  // (c) Attempt 1 dropdb timed out after dropping DB; OID query returns empty -> confirmed gone -> exits 0 with RESTORE_OK.
  const fGone = fixture(t);
  const archiveGone = fGone.makeArchive();
  const resGone = fGone.run([archiveGone, "shbs_restore_test_gone"], "dropdb-already-gone", {
    RESTORE_CLEANUP_RETRY_DELAY: "0",
  });
  assert.equal(resGone.status, 0, resGone.stderr);
  assert.match(resGone.stdout, /status=RESTORE_OK/);
  assert.equal(fGone.dockerCalls().filter((line) => line.includes("dropdb")).length, 1);
});

test("--latest fails closed on an interrupted publication missing its .sha256 sidecar before Docker and preserves prior last_success", (t) => {
  const f = fixture(t);
  f.makeArchive("prod_db-daily-20261210-030000-AAAAAAAAAA.sql.gz");
  const baseline = f.run(["--latest", "shbs_restore_test_baseline"]);
  assert.equal(baseline.status, 0, baseline.stderr);
  const priorSuccess = f.statusProm().metrics.shbs_restore_rehearsal_last_success_timestamp_seconds;
  assert.ok(priorSuccess > 0);
  const baselineDockerCount = f.dockerCalls().length;

  // Newer archive published without its paired .sha256 sidecar (interrupted publication).
  f.makeArchive("prod_db-daily-20261213-030000-BBBBBBBBBB.sql.gz", gzipSync(validSql), null);
  const failed = f.run(["--latest", "shbs_restore_test_incomplete"]);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /missing a readable regular SHA-256 sidecar/);
  assert.equal(f.dockerCalls().length, baselineDockerCount, "Must fail before touching Docker");
  const metrics = f.statusProm().metrics;
  assert.equal(metrics.shbs_restore_rehearsal_last_exit_code, 1);
  assert.equal(metrics.shbs_restore_rehearsal_last_success_timestamp_seconds, priorSuccess);
});

test("--latest fails closed when archive enumeration (find) exits non-zero after partial output", (t) => {
  const f = fixture(t);
  f.makeArchive("prod_db-daily-20261210-030000-AAAAAAAAAA.sql.gz");
  const failed = f.run(["--latest", "shbs_restore_test_findfail"], "find-partial-fail");
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Failed to enumerate backup archives/);
  assert.deepEqual(f.dockerCalls(), []);
  assert.equal(
    readdirSync(f.fixtureTmp).some((name) => name.startsWith("shbs-restore-latest.")),
    false,
    "Temporary enumeration list must be cleaned up on exit",
  );
});

test("serializes status file updates with flock and skips writing on lock contention without an unlocked fallback", (t) => {
  const f = fixture(t, { stubFlock: true });
  const archive = f.makeArchive();
  const first = f.run(["--write-status", archive, "shbs_restore_test_flock_1"]);
  assert.equal(first.status, 0, first.stderr);
  const firstRaw = f.statusProm().raw;
  const flockCalls = readFileSync(path.join(f.directory, "flock.log"), "utf8").trim().split(/\r?\n/);
  assert.deepEqual(flockCalls, ["-n 8", "-w 5 9"]);

  const contended = f.run(["--write-status", archive, "shbs_restore_test_flock_2"], "status-lock-contended");
  assert.equal(contended.status, 0, contended.stderr);
  assert.match(contended.stderr, /Warning: could not acquire status lock; skipping status file update to avoid race/);
  assert.equal(
    f.statusProm().raw,
    firstRaw,
    "Contended status lock must leave existing .restore-rehearsal-status.prom untouched",
  );
});

test("refuses even the first dropdb when a replacement database OID appears before cleanup", (t) => {
  const f = fixture(t);
  const archive = f.makeArchive();
  const result = f.run([archive, "shbs_restore_test_replace_first"], "dropdb-replacement-oid-before-first", {
    RESTORE_CLEANUP_RETRY_DELAY: "0",
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout.includes("status=RESTORE_OK"), false);
  assert.match(result.stderr, /database OID changed from 16384 to 16385; refusing to drop replacement database/);
  assert.equal(
    f.dockerCalls().filter((line) => line.includes("dropdb")).length,
    0,
    "dropdb must NEVER be invoked when replacement OID is observed before the first drop attempt",
  );
});

test("--latest selects newer-mtime same-second archive over lexicographically larger suffix and fails closed on missing sidecar", (t) => {
  const f = fixture(t);
  const olderComplete = f.makeArchive("prod_db-daily-20261212-030000-ZZZZZZZZZZ.sql.gz");
  const newerInterrupted = f.makeArchive(
    "prod_db-daily-20261212-030000-AAAAAAAAAA.sql.gz",
    gzipSync(validSql),
    null,
  );
  const olderTime = new Date("2026-12-12T03:00:00.000Z");
  const newerTime = new Date("2026-12-12T03:00:02.000Z");
  utimesSync(olderComplete, olderTime, olderTime);
  utimesSync(`${olderComplete}.sha256`, olderTime, olderTime);
  utimesSync(newerInterrupted, newerTime, newerTime);

  const failed = f.run(["--latest", "shbs_restore_test_same_second"]);
  assert.equal(failed.status, 1);
  assert.match(
    failed.stderr,
    /missing a readable regular SHA-256 sidecar.*prod_db-daily-20261212-030000-AAAAAAAAAA\.sql\.gz\.sha256/,
  );
  assert.deepEqual(f.dockerCalls(), []);
});

test("status publication syncs temp file, renames atomically, then syncs parent directory and warns on sync failure", (t) => {
  const f = fixture(t, { stubSync: true });
  const archive = f.makeArchive();
  const ok = f.run(["--write-status", archive, "shbs_restore_test_sync_order"]);
  assert.equal(ok.status, 0, ok.stderr);
  const ops = readFileSync(path.join(f.directory, "status-ops.log"), "utf8")
    .trim()
    .split(/\r?\n/);
  assert.equal(ops.length, 3, `Expected sync(tmp) -> mv -> sync(dir), got:\n${ops.join("\n")}`);
  assert.match(ops[0], /^sync -- .*\.restore-rehearsal-status\.prom\.tmp\./);
  assert.match(ops[1], /^mv -f -- .*\.restore-rehearsal-status\.prom\.tmp\..*\.restore-rehearsal-status\.prom$/);
  assert.match(ops[2], /^sync -- .*backups$/);

  const warned = f.run(["--write-status", archive, "shbs_restore_test_sync_warn"], "sync-dir-fail");
  assert.equal(warned.status, 0, warned.stderr);
  assert.match(warned.stderr, /Warning: failed to sync status path\(s\):/);
  assert.equal(f.statusProm().metrics.shbs_restore_rehearsal_last_exit_code, 0);
});

test("supports decrypting .sql.gz.age archives via --identity or RESTORE_AGE_IDENTITY_FILE and cleans up temporary plaintext", (t) => {
  const f = fixture(t);
  const identityFile = path.join(f.directory, "age-identity.txt");
  writeFileSync(identityFile, "AGE-SECRET-KEY-1SYNTHETIC\n");
  const encryptedBytes = Buffer.concat([
    Buffer.from("age-encrypted:age1test\n"),
    gzipSync(validSql),
  ]);
  const encArchive = f.makeArchive(
    "prod_db-daily-20261211-030000-ENCRYPTED1.sql.gz.age",
    encryptedBytes,
  );

  // Missing identity fails closed before Docker.
  const noId = f.run([encArchive, "shbs_restore_test_enc_0"]);
  assert.equal(noId.status, 64);
  assert.match(noId.stderr, /requires --identity KEY_FILE or RESTORE_AGE_IDENTITY_FILE/);
  assert.deepEqual(f.dockerCalls(), []);

  // Works with --identity CLI option and deletes temporary decrypted file on exit.
  const viaCli = f.run(["--identity", identityFile, encArchive, "shbs_restore_test_enc_1"]);
  assert.equal(viaCli.status, 0, viaCli.stderr);
  assert.match(viaCli.stdout, /status=RESTORE_OK/);
  const ageCalls = f.ageCalls();
  assert.equal(ageCalls.length, 1);
  const tempDecryptedPath = ageCalls[0].split(" ").at(-1);
  assert.ok(tempDecryptedPath);
  assert.equal(existsSync(tempDecryptedPath), false, "temporary decrypted file must be deleted on exit");

  // Works with RESTORE_AGE_IDENTITY_FILE env var.
  const viaEnv = f.run([encArchive, "shbs_restore_test_enc_2"], "normal", {
    RESTORE_AGE_IDENTITY_FILE: identityFile,
  });
  assert.equal(viaEnv.status, 0, viaEnv.stderr);
  assert.match(viaEnv.stdout, /status=RESTORE_OK/);

  // Tampered .sql.gz.age fails SHA-256 verification before invoking age -d.
  const tamperedEnc = f.makeArchive(
    "prod_db-daily-20261211-030000-TAMPERED01.sql.gz.age",
    encryptedBytes,
    "0".repeat(64),
  );
  const badSha = f.run(["--identity", identityFile, tamperedEnc, "shbs_restore_test_enc_3"]);
  assert.notEqual(badSha.status, 0);
  assert.match(badSha.stderr, /SHA-256 mismatch/);
  assert.equal(f.ageCalls().length, 2, "age -d must not run after SHA-256 failure");
});
