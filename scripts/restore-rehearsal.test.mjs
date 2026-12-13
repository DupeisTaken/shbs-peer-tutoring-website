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
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

const root = path.resolve(import.meta.dirname, "..");
const bash = process.env.SHBS_TEST_BASH ?? "bash";
const validSql = "-- PostgreSQL database dump\nSELECT 1;\n-- PostgreSQL database dump complete\n";

function fixture(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "shbs-restore-rehearsal-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()));
    assert.ok(path.basename(directory).startsWith("shbs-restore-rehearsal-"));
    rmSync(directory, { recursive: true, force: true });
  });
  mkdirSync(path.join(directory, "scripts"));
  mkdirSync(path.join(directory, "bin"));
  mkdirSync(path.join(directory, "backups"));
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
    "gzip",
    "sha256sum",
  ]) {
    stubs[command] = `#!/bin/bash\nexec /usr/bin/${command} "$@"\n`;
  }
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
[[ $# -ge 3 && "$1" = -- && "$2" =~ ^[0-9]+$ ]] || exit 89
shift 2
exec "$@"
`;
  stubs.docker = `#!/bin/bash
printf '%s\\n' "$*" >> docker.log
[[ "$1" = compose && "$2" = exec && "$3" = -T && "$4" = db ]] || exit 94
cmd="$5"
case "$cmd" in
  sh)
    [[ "$6" = -c && "$7" == *'df -Pk'* && "$7" == *'/var/lib/postgresql/data'* ]] || exit 96
    if [[ "$SCENARIO" = low-disk ]]; then
      printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/vdb1 41943040 41700000 100000 99%% /var/lib/postgresql/data\\n'
    else
      printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/vdb1 41943040 10000000 31943040 24%% /var/lib/postgresql/data\\n'
    fi
    exit 0
    ;;
  createdb)
    [[ "$SCENARIO" != createdb-fail ]] || exit 2
    exit 0
    ;;
  dropdb)
    exit 0
    ;;
  psql)
    if [[ "$*" == *"information_schema.tables"* ]]; then
      if [[ "$SCENARIO" = failed-migration ]]; then
        printf '10|1|3|50\\n'
      elif [[ "$SCENARIO" = missing-core-table ]]; then
        printf '10|0|2|50\\n'
      else
        printf '42|0|3|120\\n'
      fi
      exit 0
    fi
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
  return { directory, makeArchive, run, dockerCalls, hostDfCalls };
}

test("restore-rehearsal.sh keeps LF endings", () => {
  const source = readFileSync(path.join(root, "scripts/restore-rehearsal.sh"), "utf8");
  assert.equal(source.includes("\r"), false);
});

test("rehearses a verified backup into a disposable DB and always drops it on exit", (t) => {
  const f = fixture(t);
  const archive = f.makeArchive();
  const result = f.run([archive, "shbs_restore_test_ci_1"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /status=RESTORE_OK applied_migrations=42 failed_migrations=0 core_tables=3 total_tables=120/);
  const calls = f.dockerCalls();
  assert.ok(calls.some((line) => line.includes("createdb -U prod_user -E UTF8 -T template0 shbs_restore_test_ci_1")));
  assert.ok(calls.some((line) => line.includes("psql -v ON_ERROR_STOP=1 -U prod_user -d shbs_restore_test_ci_1")));
  assert.ok(calls.at(-1)?.includes("dropdb --if-exists --force -U prod_user shbs_restore_test_ci_1"));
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
