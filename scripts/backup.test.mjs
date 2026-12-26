import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";

const root = path.resolve(import.meta.dirname, "..");
const bash = process.env.SHBS_TEST_BASH ?? "bash";
const timestamp = "20261103-030000";
const sql = "-- PostgreSQL database dump\nSELECT 1;\n-- PostgreSQL database dump complete\n";
const day = 24 * 60 * 60 * 1000;
const oldName = "fixture-daily-20260101-030000-AAAAAAAAAA.sql.gz";

// The real entrypoint runs in its own synthetic project. Only these wrappers
// are on PATH: a missed stub cannot reach Docker, SSH, AWS or a real remote.
function fixture(t, options = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "shbs-backup-test-"));
  const backup = path.join(directory, "backups with spaces");
  const children = new Set();
  t.after(async () => {
    // Release only this fixture's bounded barriers before removing owned files.
    writeFileSync(path.join(directory, "release"), "release\n");
    await Promise.all([...children].map((child) => child.done));
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()));
    assert.ok(path.basename(directory).startsWith("shbs-backup-test-"));
    rmSync(directory, { recursive: true, force: true });
  });
  mkdirSync(path.join(directory, "scripts"));
  mkdirSync(path.join(directory, "bin"));
  if (options.createBackup !== false) mkdirSync(backup);
  copyFileSync(path.join(root, "scripts/backup.sh"), path.join(directory, "scripts/backup.sh"));
  const hasUploads = Boolean(options.uploads && options.uploads.length > 0);
  const ageRecipient =
    options.ageRecipient !== undefined
      ? options.ageRecipient
      : hasUploads
        ? "age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p"
        : "";
  writeFileSync(path.join(directory, ".env"), [
    "POSTGRES_DB='fixture'",
    "POSTGRES_USER='fixture_user'",
    "BACKUP_DIR='backups with spaces'",
    `BACKUP_RCLONE_REMOTE='${options.uploads?.includes("rclone") ? "fixture:daily" : ""}'`,
    `BACKUP_S3_URI='${options.uploads?.includes("aws") ? "s3://fixture/daily/" : ""}'`,
    `BACKUP_SCP_DEST='${options.uploads?.includes("scp") ? "fixture@invalid.example:/daily/" : ""}'`,
    ...(ageRecipient ? [`BACKUP_AGE_RECIPIENT='${ageRecipient}'`] : []),
    ...(options.allowUnencryptedRemote ? ["BACKUP_ALLOW_UNENCRYPTED_REMOTE='1'"] : []),
    ...(options.heartbeatUrl !== undefined ? [`BACKUP_HEARTBEAT_URL='${options.heartbeatUrl}'`] : []),
    "",
  ].join("\n"));
  const stubs = {};
  for (const command of ["bash", "dirname", "mkdir", "rm", "rmdir", "awk", "find", "mv", "sha256sum", "wc", "sort", "sleep"]) {
    stubs[command] = `#!/bin/bash\nexec /usr/bin/${command} "$@"\n`;
  }
  if (options.recordSyncInCalls) {
    stubs.mv = `#!/bin/bash
if [[ "$*" == *".backup-status.prom"* ]]; then
  printf 'mv-status\\n' >> calls.log
fi
exec /usr/bin/mv "$@"
`;
  }
  if (options.missingTool !== "sync") {
    stubs.sync = `#!/bin/bash
[[ "$1" = -- ]] || exit 91
shift
for p in "$@"; do
  printf '%s\\n' "$p" >> fsync.log
done
case "$1" in
  */.backup.lock/dump.partial.*)
    ${options.recordSyncInCalls ? "printf 'fsync-staging\\n' >> calls.log" : ":"}
    [[ "$SCENARIO" != fsync-staging-fail ]] || exit 1
    ;;
  */.backup-status.prom.tmp.*)
    ${options.recordSyncInCalls ? "printf 'fsync-status\\n' >> calls.log" : ":"}
    ;;
  *)
    ${options.recordSyncInCalls ? "printf 'fsync-dir\\n' >> calls.log" : ":"}
    [[ "$SCENARIO" != fsync-dir-fail ]] || exit 1
    ;;
esac
`;
  }
  if (options.stubFlock) {
    stubs.flock = `#!/bin/bash
printf '%s\\n' "$*" >> flock.log
[[ "$1" = -w && "$2" = 5 && "$3" = 9 ]] || exit 92
if [[ "$SCENARIO" = status-lock-contended ]]; then
  exit 1
fi
exit 0
`;
  }
  stubs.df = `#!/bin/bash
[[ "$1" = -Pk && "$2" = -- ]] || exit 88
if [[ -n "\${STUB_AVAIL_KIB:-}" ]]; then
  printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/vda1 41943040 10000000 %s 50%% /\\n' "$STUB_AVAIL_KIB"
elif [[ "$SCENARIO" = low-disk ]]; then
  printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/vda1 41943040 41700000 100000 99%% /\\n'
else
  printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/vda1 41943040 10000000 31943040 24%% /\\n'
fi
`;
  stubs.timeout = `#!/bin/bash
[[ $# -ge 5 && "$1" = -k && "$2" =~ ^[1-9][0-9]*$ && "$3" = -- && "$4" =~ ^[0-9]+$ ]] || exit 89
printf '%s %s %s\\n' "$2" "$4" "$5" >> timeouts.log
shift 4
exec "$@"
`;
  stubs.date = `#!/bin/bash
if [[ $# = 1 && "$1" = +%Y%m%d-%H%M%S ]]; then
  printf '${timestamp}\\n'
elif [[ $# = 1 && "$1" = +%s ]]; then
  base="\${STUB_EPOCH:-1793674800}"
  tick=0
  if [[ -f date.tick ]]; then
    read -r tick < date.tick || tick=0
  fi
  printf '%s\\n' "$(( base + tick * 5 ))"
  printf '%s\\n' "$(( tick + 1 ))" > date.tick
else
  exit 90
fi
`;
  if (options.missingTool !== "curl") {
    stubs.curl = `#!/bin/bash
# Heartbeat URL must arrive via -K - stdin and never appear on curl CLI argv.
for arg in "$@"; do
  if [[ "$arg" == *"hc-ping.invalid"* ]]; then
    echo "Heartbeat URL leaked on curl CLI argv!" >&2
    exit 93
  fi
done
[[ $# = 5 && "$1" = -fsS && "$2" = --max-time && "$3" = 10 && "$4" = -K && "$5" = - ]] || exit 93
cfg="$(/usr/bin/cat)"
url_re='url[[:space:]]*=[[:space:]]*"([^"]+)"'
if [[ "$cfg" =~ $url_re ]]; then
  printf '%s\\n' "\${BASH_REMATCH[1]}" >> heartbeat.log
else
  exit 93
fi
if [[ "$SCENARIO" = heartbeat-fail ]]; then
  exit 28
fi
`;
  }
  if (options.missingTool !== "age") {
    stubs.age = `#!/bin/bash
set -e
[[ $# = 6 && "$1" = -r && "$3" = -o && "$5" = -- ]] || exit 93
recipient="$2"
out="$4"
src="$6"
[[ -f "$src" ]] || exit 93
/usr/bin/gzip -t -- "$src"
printf 'age-encrypted:%s\\n' "$recipient" > "$out"
/usr/bin/cat "$src" >> "$out"
printf 'age\\n' >> calls.log
`;
  }
  stubs.mktemp = `#!/bin/bash
[[ $# = 1 && "$1" = */.backup.lock/dump.partial.XXXXXXXXXX ]] || exit 91
if [[ "$SCENARIO" = collision ]]; then
  target="\${1%XXXXXXXXXX}AAAAAAAAAA"
  (set -C; : > "$target") || exit 92
  printf '%s\\n' "$target"
else
  exec /usr/bin/mktemp "$@"
fi
`;
  stubs.docker = `#!/bin/bash
printf 'docker\\n' >> calls.log
[[ "$1" = compose && "$2" = exec && "$3" = -T && "$4" = db && "$5" = pg_dump ]] || exit 94
args="$*"
[[ "$args" == *"--encoding=UTF8"* ]] || exit 94
[[ "$args" == *"--no-owner"* ]] || exit 94
[[ "$args" == *"--no-privileges"* ]] || exit 94
[[ "$args" == *"--lock-wait-timeout="* ]] || exit 94
[[ "$args" == *'--exclude-table-data=public."SignupLease"'* ]] || exit 94
[[ "$args" == *'--exclude-table-data=public."CaptchaGrant"'* ]] || exit 94
[[ "$args" == *'--exclude-table-data=public."CaptchaProof"'* ]] || exit 94
[[ "$args" == *'--exclude-table-data=public."SignupQuota"'* ]] || exit 94
[[ "$args" == *'--exclude-table-data=public."PublicApplicationRateLimit"'* ]] || exit 94
[[ "$args" == *"-U fixture_user fixture" ]] || exit 94
if [[ "$SCENARIO" = barrier ]]; then
  : > ready
  for ((attempt=0; attempt<500; attempt++)); do
    [[ ! -e release ]] || break
    /usr/bin/sleep 0.02
  done
  [[ -e release ]] || exit 95
fi
case "$SCENARIO" in
  dump-fail) printf '%s\\n' '-- PostgreSQL database dump' 'partial'; exit 4 ;;
  empty) exit 0 ;;
  incomplete) printf '%s\\n' '-- PostgreSQL database dump' 'SELECT 1;'; exit 0 ;;
  reversed) printf '%s\\n' '-- PostgreSQL database dump complete' '-- PostgreSQL database dump'; exit 0 ;;
  term) kill -TERM "$PPID" ;;
  killed) printf '%s\\n' '-- PostgreSQL database dump'; kill -KILL "$PPID"; exit 0 ;;
esac
printf '%s\\n' '-- PostgreSQL database dump' 'SELECT 1;' '-- PostgreSQL database dump complete'
`;
  stubs.gzip = `#!/bin/bash
if [[ $# = 0 || ( $# = 1 && "$1" =~ ^-[1-9]$ ) ]]; then
  printf 'compress\\n' >> calls.log
  printf '%s\\n' "\${1:-default}" >> gzip-level.log
  case "$SCENARIO" in
    compress-fail) /usr/bin/cat >/dev/null; printf 'partial'; exit 5 ;;
    invalid-gzip) /usr/bin/cat >/dev/null; printf 'not a gzip stream'; exit 0 ;;
    truncated-gzip) /usr/bin/gzip | /usr/bin/head -c 12; exit 0 ;;
    trailing-garbage) /usr/bin/gzip "$@"; printf 'trailing-garbage'; exit 0 ;;
  esac
elif [[ $# = 3 && "$2" = -- && "$3" = */.backup.lock/dump.partial.* ]]; then
  case "$1" in
    -t) printf 'integrity\\n' >> calls.log ;;
    -cd) printf 'framing\\n' >> calls.log ;;
    *) exit 96 ;;
  esac
else
  exit 97
fi
exec /usr/bin/gzip "$@"
`;
  stubs.ln = `#!/bin/bash
if [[ $# = 4 && "$1" = -T && "$2" = -- && "$3" = */.backup.lock/dump.partial.*.sha256 && "$4" = */fixture-daily-${timestamp}-*.sql.gz.sha256 ]]; then
  printf 'publish-sha\\n' >> calls.log
  /usr/bin/ln "$@" || exit $?
  exit 0
fi
[[ $# = 4 && "$1" = -T && "$2" = -- && "$3" = */.backup.lock/dump.partial.* && "$4" = */fixture-daily-${timestamp}-*.sql.gz ]] || exit 98
/usr/bin/gzip -t -- "$3" || exit 99
printf 'publish\\n' >> calls.log
/usr/bin/ln "$@" || exit $?
if [[ "$SCENARIO" = current-old ]]; then /usr/bin/touch -t 200001010000 "$4"; fi
`;
  for (const tool of ["rclone", "aws", "scp"]) {
    if (options.missingTool === tool) continue;
    const contract = tool === "rclone"
      ? '[[ $# = 4 && "$1" = copy && "$2" = -- && "$4" = fixture:daily ]]; file="$3"'
      : tool === "aws"
        ? '[[ $# = 4 && "$1" = s3 && "$2" = cp && "$4" = "s3://fixture/daily/${3##*/}" ]]; file="$3"'
        : '[[ $# = 11 && "$1" = -o && "$2" = BatchMode=yes && "$3" = -o && "$4" = ConnectTimeout=30 && "$5" = -o && "$6" = ServerAliveInterval=30 && "$7" = -o && "$8" = ServerAliveCountMax=3 && "$9" = -- && "${11}" = fixture@invalid.example:/daily/ ]]; file="${10}"';
    stubs[tool] = `#!/bin/bash
set -e
${contract}
if [[ "$file" = */fixture-daily-${timestamp}-*.sql.gz.age ]]; then
  [[ -f "$file" ]]
  /usr/bin/head -n 1 "$file" | /usr/bin/grep -q '^age-encrypted:'
  printf '${tool}\\n' >> calls.log
  printf '%s\\n' "\${file##*/}" >> uploaded_files.log
elif [[ "$file" = */fixture-daily-${timestamp}-*.sql.gz.age.sha256 ]]; then
  [[ -f "$file" ]]
  printf '${tool}-sha\\n' >> calls.log
  printf '%s\\n' "\${file##*/}" >> uploaded_files.log
elif [[ "$file" = */fixture-daily-${timestamp}-*.sql.gz ]]; then
  [[ -f "$file" ]]
  /usr/bin/gzip -t -- "$file"
  printf '${tool}\\n' >> calls.log
  printf '%s\\n' "\${file##*/}" >> uploaded_files.log
elif [[ "$file" = */fixture-daily-${timestamp}-*.sql.gz.sha256 ]]; then
  [[ -f "$file" ]]
  printf '${tool}-sha\\n' >> calls.log
  printf '%s\\n' "\${file##*/}" >> uploaded_files.log
else
  exit 93
fi
# Each configured transfer must precede deletion of the expired owned fixture.
[[ ! -e require-old || -f "$BACKUP_DIR/${oldName}" ]]
if [[ "$SCENARIO" = ${tool}-flaky ]]; then
  count=0
  if [[ -f "${tool}.attempts" ]]; then
    read -r count < "${tool}.attempts" || count=0
  fi
  count=$((count + 1))
  printf '%s\\n' "$count" > "${tool}.attempts"
  if (( count == 1 )); then
    exit 7
  fi
fi
[[ "$SCENARIO" != ${tool}-fail ]]
`;
  }
  for (const [command, source] of Object.entries(stubs)) {
    const file = path.join(directory, "bin", command);
    writeFileSync(file, source);
    chmodSync(file, 0o755);
  }
  const args = ["--noprofile", "--norc", "-c", 'export PATH="$PWD/bin"; exec "$BASH" ./scripts/backup.sh'];
  function settings(scenario, extraEnv = {}) {
    return {
      cwd: directory,
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([name]) =>
              !name.startsWith("BASH_FUNC_") &&
              !name.startsWith("POSTGRES_") &&
              !name.startsWith("BACKUP_"),
          ),
        ),
        BASH_ENV: "",
        ENV: "",
        SCENARIO: scenario,
        DOCKER_HOST: "ssh://never-contact.invalid.example",
        DOCKER_CONTEXT: "never-contact",
        ...extraEnv,
      },
      timeout: 15_000,
    };
  }
  function run(scenario = "normal", extraEnv = {}) {
    const result = spawnSync(bash, args, { ...settings(scenario, extraEnv), encoding: "utf8" });
    assert.ifError(result.error);
    return result;
  }
  function start(scenario) {
    const child = spawn(bash, args, settings(scenario));
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const tracked = { done: new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
    }) };
    children.add(tracked);
    return tracked.done;
  }
  function seed(name = oldName, age = 20 * day, contents = gzipSync(sql)) {
    const file = path.join(backup, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, contents);
    const date = new Date(Date.now() - age);
    utimesSync(file, date, date);
    return file;
  }
  return {
    directory, backup, run, start, seed,
    files: () => readdirSync(backup).filter((name) => name.endsWith(".sql.gz")),
    uploadedFiles: () => existsSync(path.join(directory, "uploaded_files.log"))
      ? readFileSync(path.join(directory, "uploaded_files.log"), "utf8").trim().split(/\r?\n/).filter(Boolean)
      : [],
    calls: () => existsSync(path.join(directory, "calls.log"))
      ? readFileSync(path.join(directory, "calls.log"), "utf8").trim().split(/\r?\n/)
      : [],
    heartbeats: () => existsSync(path.join(directory, "heartbeat.log"))
      ? readFileSync(path.join(directory, "heartbeat.log"), "utf8").trim().split(/\r?\n/).filter(Boolean)
      : [],
    statusProm: () => {
      const statusPath = path.join(backup, ".backup-status.prom");
      assert.ok(existsSync(statusPath), "Expected .backup-status.prom to exist");
      const raw = readFileSync(statusPath, "utf8");
      const metrics = {};
      for (const line of raw.split(/\r?\n/)) {
        if (!line || line.startsWith("#")) continue;
        const [name, value] = line.trim().split(/\s+/);
        metrics[name] = Number(value);
      }
      return { raw, metrics, path: statusPath };
    },
  };
}

function assertClean(f) {
  assert.equal(existsSync(path.join(f.backup, ".backup.lock")), false);
  assert.equal(readdirSync(f.backup).some((name) => name.startsWith("dump.partial.")), false);
}

async function waitFor(file) {
  const deadline = Date.now() + 10_000;
  while (!existsSync(file)) {
    assert.ok(Date.now() < deadline, `Timed out waiting for fixture barrier ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

for (const scenario of ["dump-fail", "compress-fail", "invalid-gzip", "truncated-gzip", "trailing-garbage", "empty", "incomplete", "reversed"]) {
  test(`${scenario} preserves recovery points and publishes no final backup`, (t) => {
    const f = fixture(t, { uploads: ["rclone", "aws", "scp"] });
    const old = f.seed();
    const original = readFileSync(old);
    const result = f.run(scenario);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(f.files(), [oldName]);
    assert.deepEqual(readFileSync(old), original);
    assert.equal(f.calls().includes("publish"), false);
    assert.equal(f.calls().some((call) => ["rclone", "aws", "scp"].includes(call)), false);
    assertClean(f);
  });
}

test("publishes validated private output atomically with unique same-second names", (t) => {
  const f = fixture(t, { createBackup: false });
  const first = f.run();
  assert.equal(first.status, 0, first.stderr);
  const firstName = f.files()[0];
  assert.match(firstName, /^fixture-daily-20261103-030000-[A-Za-z0-9]{10}\.sql\.gz$/);
  const firstBytes = readFileSync(path.join(f.backup, firstName));
  assert.equal(gunzipSync(firstBytes).toString(), sql);
  if (process.platform !== "win32") assert.equal(statSync(f.backup).mode & 0o777, 0o700);
  // Single-read decompression + framing check; no redundant gzip -t integrity pass.
  assert.deepEqual(f.calls().filter((call) => call !== "docker" && call !== "compress"), ["framing", "publish", "publish-sha"]);
  assert.equal(readFileSync(path.join(f.directory, "gzip-level.log"), "utf8").trim(), "-6");
  const shaSidecar = readFileSync(path.join(f.backup, `${firstName}.sha256`), "utf8").trim();
  assert.match(shaSidecar, new RegExp(`^[0-9a-f]{64}  ${firstName.replaceAll(".", "\\.")}$`));
  const second = f.run();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(f.files().length, 2);
  assert.deepEqual(readFileSync(path.join(f.backup, firstName)), firstBytes);
  for (const name of f.files()) {
    assert.equal(gunzipSync(readFileSync(path.join(f.backup, name))).toString(), sql);
    if (process.platform !== "win32") assert.equal(statSync(path.join(f.backup, name)).mode & 0o777, 0o600);
  }
  assertClean(f);
});

test("a publication collision cannot overwrite an existing recovery point", (t) => {
  const f = fixture(t);
  const name = `fixture-daily-${timestamp}-AAAAAAAAAA.sql.gz`;
  const original = Buffer.from("existing recovery evidence");
  const existing = f.seed(name, 0, original);
  const result = f.run("collision");
  assert.notEqual(result.status, 0);
  assert.deepEqual(f.files(), [name]);
  assert.deepEqual(readFileSync(existing), original);
  assertClean(f);
});

test("a colliding directory cannot absorb publication or permit retention", (t) => {
  const f = fixture(t);
  const old = f.seed();
  const collision = path.join(f.backup, `fixture-daily-${timestamp}-AAAAAAAAAA.sql.gz`);
  mkdirSync(collision);
  const result = f.run("collision");
  assert.notEqual(result.status, 0);
  assert.deepEqual(readdirSync(collision), []);
  assert.ok(existsSync(old));
  assertClean(f);
});

test("a colliding directory symlink cannot redirect publication", { skip: process.platform === "win32" && "Windows symlinks require optional developer/admin privileges" }, (t) => {
  const f = fixture(t);
  const old = f.seed();
  const target = path.join(f.directory, "unowned-directory");
  mkdirSync(target);
  symlinkSync(target, path.join(f.backup, `fixture-daily-${timestamp}-AAAAAAAAAA.sql.gz`), "dir");
  const result = f.run("collision");
  assert.notEqual(result.status, 0);
  assert.deepEqual(readdirSync(target), []);
  assert.ok(existsSync(old));
  assertClean(f);
});

for (const database of ["../outside", "fixture/name", "fixture\nname", "fixture\rname"]) {
  test(`rejects database filename separators ${JSON.stringify(database)} before dumping`, (t) => {
    const f = fixture(t);
    const env = path.join(f.directory, ".env");
    // Construct control bytes after Bash parses the source line. Git Bash can
    // normalize physical CR bytes in script input before the guard sees them.
    const encodedDatabase = database.replaceAll("\\", "\\\\").replaceAll("'", "\\'")
      .replaceAll("\n", "\\n").replaceAll("\r", "\\r");
    writeFileSync(env, readFileSync(env, "utf8") + `POSTGRES_DB=$'${encodedDatabase}'\n`);
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /POSTGRES_DB cannot contain path separators or line breaks/);
    assert.deepEqual(f.calls(), []);
    assert.deepEqual(f.files(), []);
    assertClean(f);
  });
}

for (const tool of ["rclone", "aws", "scp"]) {
  test(`${tool} upload failure keeps validated local output and all prior backups`, (t) => {
    const f = fixture(t, { uploads: ["rclone", "aws", "scp"] });
    const old = f.seed();
    writeFileSync(path.join(f.directory, "require-old"), "required\n");
    const result = f.run(`${tool}-fail`, { BACKUP_UPLOAD_RETRIES: "1", BACKUP_UPLOAD_RETRY_DELAY: "0" });
    assert.notEqual(result.status, 0);
    assert.ok(existsSync(old));
    assert.equal(f.files().length, 2);
    for (const name of f.files()) assert.equal(gunzipSync(readFileSync(path.join(f.backup, name))).toString(), sql);
    const order = ["rclone", "aws", "scp"];
    assert.deepEqual(f.calls().filter((call) => order.includes(call)), order.slice(0, order.indexOf(tool) + 1));
    assertClean(f);
  });

  test(`missing configured ${tool} fails before dump or rotation`, (t) => {
    const f = fixture(t, { uploads: [tool], missingTool: tool });
    const old = f.seed();
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`${tool} is not installed`));
    assert.deepEqual(f.calls(), []);
    assert.deepEqual(f.files(), [oldName]);
    assert.ok(existsSync(old));
    assertClean(f);
  });
}

test("successful uploads precede narrowly owned rotation and preserve recovery holds", (t) => {
  const f = fixture(t, { uploads: ["rclone", "aws", "scp"] });
  const expired = f.seed();
  writeFileSync(path.join(f.directory, "require-old"), "required\n");
  const preserved = [
    f.seed("fixture-daily-20260102-030000-AAAAAAAAAA.sql.gz", 15 * day - 60_000),
    f.seed("fixture-daily-20260103-030000-AAAAAAAAAA.sql.gz", -day),
    f.seed("other-daily-20260101-030000-AAAAAAAAAA.sql.gz"),
    f.seed("fixture-20260101-030000.sql.gz"),
    f.seed("fixture-before-RELEASE.sql.gz"),
    f.seed("fixture-daily-not-owned.sql.gz"),
    f.seed("recovery-hold/fixture-daily-20260101-030000-AAAAAAAAAA.sql.gz"),
    f.seed("operator-evidence.txt", 20 * day, "private evidence\n"),
    f.seed(".env.backup", 20 * day, "synthetic configuration\n"),
    f.seed("unowned.partial", 20 * day, "partial evidence\n"),
  ];
  const held = f.seed("fixture-daily-20260104-030000-AAAAAAAAAA.sql.gz");
  writeFileSync(`${held}.hold`, "Release recovery point; retain until reviewed.\n");
  preserved.push(held, `${held}.hold`);
  const directoryHeld = f.seed("fixture-daily-20260105-030000-AAAAAAAAAA.sql.gz");
  mkdirSync(`${directoryHeld}.hold`);
  preserved.push(directoryHeld, `${directoryHeld}.hold`);
  const boundaryExpired = f.seed("fixture-daily-20260106-030000-AAAAAAAAAA.sql.gz", 15 * day + 60_000);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.calls().filter((call) => ["rclone", "aws", "scp"].includes(call)), ["rclone", "aws", "scp"]);
  assert.equal(existsSync(expired), false);
  assert.equal(existsSync(boundaryExpired), false);
  for (const file of preserved) assert.ok(existsSync(file), `Expected preservation of ${file}`);
  assertClean(f);
});

test("retention preserves the current publication even if its mtime appears expired", (t) => {
  const f = fixture(t);
  const expired = f.seed();
  const result = f.run("current-old");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(expired), false);
  const files = f.files();
  assert.equal(files.length, 1);
  assert.match(files[0], /^fixture-daily-20261103-030000-[A-Za-z0-9]{10}\.sql\.gz$/);
  const current = path.join(f.backup, files[0]);
  assert.ok(statSync(current).mtimeMs < Date.now() - 15 * day);
  assert.equal(gunzipSync(readFileSync(current)).toString(), sql);
  assertClean(f);
});

test("dangling holds and archive symlinks remain outside rotation", { skip: process.platform === "win32" && "Windows symlinks require optional developer/admin privileges" }, (t) => {
  const f = fixture(t);
  const held = f.seed();
  symlinkSync("missing-release-review", `${held}.hold`);
  const target = f.seed("recovery-hold/symlink-target.sql.gz");
  const archiveLink = path.join(f.backup, "fixture-daily-20260107-030000-AAAAAAAAAA.sql.gz");
  symlinkSync(target, archiveLink);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(held));
  assert.ok(readdirSync(f.backup).includes(`${oldName}.hold`));
  assert.ok(lstatSync(archiveLink).isSymbolicLink());
  assert.equal(gunzipSync(readFileSync(target)).toString(), sql);
  assertClean(f);
});

test("concurrent runs cannot publish or clean the active owner's private staging", async (t) => {
  const f = fixture(t);
  const first = f.start("barrier");
  await waitFor(path.join(f.directory, "ready"));
  const lock = path.join(f.backup, ".backup.lock");
  const lockEntries = readdirSync(lock).sort();
  assert.ok(lockEntries.includes("owner"), "Expected owner metadata inside .backup.lock");
  const ownerContent = readFileSync(path.join(lock, "owner"), "utf8").trim();
  assert.match(ownerContent, /^owner=backup pid=\d+ boot_id=\S+ started_epoch=\d+$/);
  const partials = lockEntries.filter((name) => name !== "owner");
  assert.equal(partials.length, 1);
  assert.match(partials[0], /^dump\.partial\.[A-Za-z0-9]{10}$/);
  assert.deepEqual(f.files(), []);
  if (process.platform !== "win32") {
    assert.equal(statSync(lock).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(lock, partials[0])).mode & 0o777, 0o600);
  }
  const second = f.run();
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /Backup lock exists or cannot be created/);
  assert.match(second.stderr, /owner=backup pid=\d+/);
  assert.deepEqual(readdirSync(lock).sort(), lockEntries);
  assert.equal(f.calls().filter((call) => call === "docker").length, 1);
  assert.deepEqual(f.files(), []);
  writeFileSync(path.join(f.directory, "release"), "release\n");
  const result = await first;
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.files().length, 1);
  assertClean(f);
});

test("TERM cleans owned staging, preserves unrelated evidence and permits retry", (t) => {
  const f = fixture(t);
  f.seed();
  const unowned = f.seed("another-run.partial", 0, "do not remove\n");
  const result = f.run("term");
  assert.notEqual(result.status, 0);
  assert.deepEqual(f.files(), [oldName]);
  assert.equal(readFileSync(unowned, "utf8"), "do not remove\n");
  assertClean(f);
  const retry = f.run();
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(f.files().length, 1);
  assert.equal(readFileSync(unowned, "utf8"), "do not remove\n");
  assertClean(f);
});

test("abrupt interruption leaves a fail-closed lock and retry never sweeps its artifacts", (t) => {
  const f = fixture(t);
  f.seed();
  const result = f.run("killed");
  assert.notEqual(result.status, 0);
  const lock = path.join(f.backup, ".backup.lock");
  assert.ok(existsSync(lock));
  const artifacts = readdirSync(lock).sort().map((name) => [name, readFileSync(path.join(lock, name))]);
  const names = artifacts.map(([name]) => name);
  assert.ok(names.includes("owner"));
  assert.ok(names.some((name) => /^dump\.partial\.[A-Za-z0-9]{10}$/.test(name)));
  assert.deepEqual(f.files(), [oldName]);
  const retry = f.run();
  assert.notEqual(retry.status, 0);
  assert.match(retry.stderr, /Inspect the owner before retrying/);
  assert.match(retry.stderr, /owner=backup pid=\d+/);
  assert.deepEqual(readdirSync(lock).sort().map((name) => [name, readFileSync(path.join(lock, name))]), artifacts);
  assert.deepEqual(f.files(), [oldName]);
});

test("parses .env without executing shell commands, normalizes S3 URI without trailing slash, and wraps dump/uploads in timeout", (t) => {
  const f = fixture(t, { uploads: ["rclone", "aws", "scp"] });
  const envFile = path.join(f.directory, ".env");
  const marker = path.join(f.directory, "injected-marker");
  writeFileSync(
    envFile,
    readFileSync(envFile, "utf8")
      .replace("s3://fixture/daily/", "s3://fixture/daily") +
      `UNRELATED=$(/usr/bin/touch "${marker}")\n` +
      `BACKUP_UNUSED='$(/usr/bin/touch "${marker}")'\n`,
  );
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(marker), false, ".env must never be executed as shell code");
  const timeouts = readFileSync(path.join(f.directory, "timeouts.log"), "utf8").trim().split(/\r?\n/);
  assert.deepEqual(timeouts, [
    "10 3600 docker",
    "5 1800 rclone",
    "5 1800 aws",
    "5 1800 scp",
    "5 1800 rclone",
    "5 1800 aws",
    "5 1800 scp",
  ]);
  assertClean(f);
});

test("sends heartbeat /start and success pings and writes atomic .backup-status.prom", (t) => {
  const f = fixture(t, { heartbeatUrl: "https://hc-ping.invalid/fixture-uuid/" });
  const result = f.run("normal", { STUB_EPOCH: "1793674800" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.heartbeats(), [
    "https://hc-ping.invalid/fixture-uuid/start",
    "https://hc-ping.invalid/fixture-uuid",
  ]);
  const { metrics, path: statusPath } = f.statusProm();
  const publishedSize = statSync(path.join(f.backup, f.files()[0])).size;
  assert.equal(metrics.shbs_backup_last_attempt_timestamp_seconds, 1793674805);
  assert.equal(metrics.shbs_backup_last_success_timestamp_seconds, 1793674805);
  assert.equal(metrics.shbs_backup_last_exit_code, 0);
  assert.equal(metrics.shbs_backup_lock_blocked, 0);
  assert.equal(metrics.shbs_backup_size_bytes, publishedSize);
  assert.equal(metrics.shbs_backup_duration_seconds, 5);
  if (process.platform !== "win32") {
    assert.equal(statSync(statusPath).mode & 0o777, 0o600);
  }
  assert.equal(
    readdirSync(f.backup).some((name) => name.startsWith(".backup-status.prom.tmp.")),
    false,
  );
  assertClean(f);
});

test("sends heartbeat /fail on dump failure and preserves prior last_success timestamp", (t) => {
  const f = fixture(t, { heartbeatUrl: "https://hc-ping.invalid/fixture-uuid" });
  const first = f.run("normal", { STUB_EPOCH: "1793670000" });
  assert.equal(first.status, 0, first.stderr);
  const priorSuccess = f.statusProm().metrics.shbs_backup_last_success_timestamp_seconds;
  assert.ok(priorSuccess > 0);

  const failed = f.run("dump-fail", { STUB_EPOCH: "1793680000" });
  assert.notEqual(failed.status, 0);
  assert.deepEqual(f.heartbeats(), [
    "https://hc-ping.invalid/fixture-uuid/start",
    "https://hc-ping.invalid/fixture-uuid",
    "https://hc-ping.invalid/fixture-uuid/start",
    "https://hc-ping.invalid/fixture-uuid/fail",
  ]);
  const { metrics } = f.statusProm();
  assert.equal(metrics.shbs_backup_last_success_timestamp_seconds, priorSuccess);
  assert.ok(metrics.shbs_backup_last_attempt_timestamp_seconds > priorSuccess);
  assert.notEqual(metrics.shbs_backup_last_exit_code, 0);
  assert.equal(metrics.shbs_backup_lock_blocked, 0);
  assert.equal(metrics.shbs_backup_size_bytes, 0);
  assertClean(f);
});

test("sends heartbeat /fail on upload failure while preserving prior last_success and recording local archive size", (t) => {
  const f = fixture(t, { uploads: ["aws"], heartbeatUrl: "https://hc-ping.invalid/fixture-uuid" });
  const first = f.run("normal", { STUB_EPOCH: "1793670000" });
  assert.equal(first.status, 0, first.stderr);
  const priorSuccess = f.statusProm().metrics.shbs_backup_last_success_timestamp_seconds;

  const failed = f.run("aws-fail", { STUB_EPOCH: "1793680000", BACKUP_UPLOAD_RETRIES: "1", BACKUP_UPLOAD_RETRY_DELAY: "0" });
  assert.notEqual(failed.status, 0);
  assert.deepEqual(f.heartbeats().slice(-2), [
    "https://hc-ping.invalid/fixture-uuid/start",
    "https://hc-ping.invalid/fixture-uuid/fail",
  ]);
  const { metrics } = f.statusProm();
  assert.equal(metrics.shbs_backup_last_success_timestamp_seconds, priorSuccess);
  assert.notEqual(metrics.shbs_backup_last_exit_code, 0);
  assert.equal(metrics.shbs_backup_lock_blocked, 0);
  assert.ok(metrics.shbs_backup_size_bytes > 0);
  assertClean(f);
});

test("sends heartbeat /fail and records lock_blocked=1 on stale .backup.lock without removing the lock", (t) => {
  const f = fixture(t, { heartbeatUrl: "https://hc-ping.invalid/fixture-uuid" });
  const first = f.run("normal", { STUB_EPOCH: "1793670000" });
  assert.equal(first.status, 0, first.stderr);
  const priorSuccess = f.statusProm().metrics.shbs_backup_last_success_timestamp_seconds;

  const lockDir = path.join(f.backup, ".backup.lock");
  mkdirSync(lockDir);
  const evidenceFile = path.join(lockDir, "dump.partial.STALE12345");
  writeFileSync(evidenceFile, "partial-evidence");

  const blocked = f.run("normal", { STUB_EPOCH: "1793680000" });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /Backup lock exists or cannot be created/);
  assert.ok(existsSync(lockDir), ".backup.lock must not be removed");
  assert.equal(readFileSync(evidenceFile, "utf8"), "partial-evidence");
  assert.deepEqual(f.heartbeats().slice(-1), [
    "https://hc-ping.invalid/fixture-uuid/fail",
  ]);
  const { metrics } = f.statusProm();
  assert.equal(metrics.shbs_backup_last_success_timestamp_seconds, priorSuccess);
  assert.equal(metrics.shbs_backup_last_exit_code, 1);
  assert.equal(metrics.shbs_backup_lock_blocked, 1);
  assert.equal(metrics.shbs_backup_size_bytes, 0);
});

test("heartbeat network failures and missing curl warn to stderr without failing a valid backup", (t) => {
  const fNet = fixture(t, { heartbeatUrl: "https://hc-ping.invalid/fixture-uuid" });
  const netRes = fNet.run("heartbeat-fail");
  assert.equal(netRes.status, 0, netRes.stderr);
  assert.match(netRes.stderr, /Warning: heartbeat ping/);
  assert.equal(fNet.files().length, 1);
  assert.equal(fNet.statusProm().metrics.shbs_backup_last_exit_code, 0);
  assertClean(fNet);

  const fNoCurl = fixture(t, { heartbeatUrl: "https://hc-ping.invalid/fixture-uuid", missingTool: "curl" });
  const noCurlRes = fNoCurl.run();
  assert.equal(noCurlRes.status, 0, noCurlRes.stderr);
  assert.match(noCurlRes.stderr, /curl is not installed; skipping heartbeat/);
  assert.equal(fNoCurl.files().length, 1);
  assert.equal(fNoCurl.statusProm().metrics.shbs_backup_last_exit_code, 0);
  assertClean(fNoCurl);
});

for (const badUrl of ["ftp://hc-ping.invalid/x", "https://hc-ping.invalid/a b", "not-a-url"]) {
  test(`rejects invalid BACKUP_HEARTBEAT_URL ${JSON.stringify(badUrl)} before dumping`, (t) => {
    const f = fixture(t, { heartbeatUrl: badUrl });
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /BACKUP_HEARTBEAT_URL must start with http:\/\/ or https:\/\//);
    assert.deepEqual(f.calls(), []);
    assert.deepEqual(f.files(), []);
    assertClean(f);
  });
}

test("preflight headroom check refuses to dump when free disk space is below BACKUP_MIN_FREE_MIB", (t) => {
  const f = fixture(t);
  const old = f.seed();
  const result = f.run("low-disk");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Insufficient free space/);
  assert.deepEqual(f.calls(), []);
  assert.deepEqual(f.files(), [oldName]);
  assert.ok(existsSync(old));
  assertClean(f);
});

test("rotates paired .sha256 sidecars with expired archives and enforces optional BACKUP_MAX_LOCAL_MIB budget after verified off-host upload", (t) => {
  const f = fixture(t, { uploads: ["aws"] });
  const envFile = path.join(f.directory, ".env");
  writeFileSync(envFile, readFileSync(envFile, "utf8") + "BACKUP_MAX_LOCAL_MIB=1\n");
  const bigPayload = Buffer.alloc(700_000, 0x61);
  const oldest = f.seed("fixture-daily-20261101-030000-AAAAAAAAAA.sql.gz", 2 * day, bigPayload);
  writeFileSync(`${oldest}.sha256`, `${"a".repeat(64)}  fixture-daily-20261101-030000-AAAAAAAAAA.sql.gz\n`);
  const newer = f.seed("fixture-daily-20261102-030000-BBBBBBBBBB.sql.gz", 1 * day, bigPayload);
  writeFileSync(`${newer}.sha256`, `${"b".repeat(64)}  fixture-daily-20261102-030000-BBBBBBBBBB.sql.gz\n`);
  const held = f.seed("fixture-daily-20261031-030000-CCCCCCCCCC.sql.gz", 3 * day, bigPayload);
  writeFileSync(`${held}.hold`, "retain\n");
  writeFileSync(`${held}.sha256`, `${"c".repeat(64)}  fixture-daily-20261031-030000-CCCCCCCCCC.sql.gz\n`);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(f.calls().includes("aws"), "Expected verified off-host upload before budget pruning");
  // Oldest unheld archive + sidecar pruned to fit 1 MiB budget; newer + current + held remain.
  assert.equal(existsSync(oldest), false);
  assert.equal(existsSync(`${oldest}.sha256`), false);
  assert.equal(existsSync(newer), true);
  assert.equal(existsSync(`${newer}.sha256`), true);
  assert.equal(existsSync(held), true);
  assert.equal(existsSync(`${held}.sha256`), true);
  assertClean(f);
});

test("refuses BACKUP_MAX_LOCAL_MIB local pruning when no off-host remote is configured", (t) => {
  const f = fixture(t);
  const envFile = path.join(f.directory, ".env");
  writeFileSync(envFile, readFileSync(envFile, "utf8") + "BACKUP_MAX_LOCAL_MIB=1\n");
  const bigPayload = Buffer.alloc(700_000, 0x61);
  const oldest = f.seed("fixture-daily-20261101-030000-AAAAAAAAAA.sql.gz", 2 * day, bigPayload);
  writeFileSync(`${oldest}.sha256`, `${"a".repeat(64)}  fixture-daily-20261101-030000-AAAAAAAAAA.sql.gz\n`);
  const newer = f.seed("fixture-daily-20261102-030000-BBBBBBBBBB.sql.gz", 1 * day, bigPayload);
  writeFileSync(`${newer}.sha256`, `${"b".repeat(64)}  fixture-daily-20261102-030000-BBBBBBBBBB.sql.gz\n`);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /no off-host remote .* skipping local byte-budget pruning/);
  assert.equal(existsSync(oldest), true);
  assert.equal(existsSync(`${oldest}.sha256`), true);
  assert.equal(existsSync(newer), true);
  assert.equal(existsSync(`${newer}.sha256`), true);
  assertClean(f);
});

test(
  "preserves NUL-safe BACKUP_MAX_LOCAL_MIB rotation when BACKUP_DIR contains tabs and newlines",
  { skip: process.platform === "win32" && "Windows paths forbid tab and newline characters" },
  (t) => {
    const f = fixture(t, { uploads: ["aws"] });
    const weirdDir = path.join(f.directory, "backups\twith\nnewline");
    mkdirSync(weirdDir);
    const bigPayload = Buffer.alloc(700_000, 0x61);
    const oldest = path.join(weirdDir, "fixture-daily-20261101-030000-AAAAAAAAAA.sql.gz");
    writeFileSync(oldest, bigPayload);
    writeFileSync(`${oldest}.sha256`, `${"a".repeat(64)}  fixture-daily-20261101-030000-AAAAAAAAAA.sql.gz\n`);
    const newer = path.join(weirdDir, "fixture-daily-20261102-030000-BBBBBBBBBB.sql.gz");
    writeFileSync(newer, bigPayload);
    writeFileSync(`${newer}.sha256`, `${"b".repeat(64)}  fixture-daily-20261102-030000-BBBBBBBBBB.sql.gz\n`);
    const result = f.run("normal", { BACKUP_DIR: weirdDir, BACKUP_MAX_LOCAL_MIB: "1" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(oldest), false);
    assert.equal(existsSync(`${oldest}.sha256`), false);
    assert.equal(existsSync(newer), true);
    assert.equal(existsSync(`${newer}.sha256`), true);
  },
);

test("preserves caller-supplied BACKUP_DIR override instead of letting .env clobber it", (t) => {
  const f = fixture(t);
  const customDir = path.join(f.directory, "caller-override-backups");
  mkdirSync(customDir);
  const result = f.run("normal", { BACKUP_DIR: customDir });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.files().length, 0, ".env BACKUP_DIR must not receive the archive");
  const customFiles = readdirSync(customDir).filter((name) =>
    name.endsWith(".sql.gz"),
  );
  assert.equal(customFiles.length, 1);
  assert.match(
    result.stdout,
    /\[backup\] Published validated local backup: .*caller-override-backups.* \(sha256:[0-9a-f]{64}\)/,
  );
  assert.equal(existsSync(path.join(customDir, ".backup.lock")), false);
});

test("retries transient upload failures within shared deadline and uploads archive before sidecar before rotating", (t) => {
  const f = fixture(t, { uploads: ["aws"] });
  const expired = f.seed();
  writeFileSync(path.join(f.directory, "require-old"), "required\n");
  const result = f.run("aws-flaky", {
    BACKUP_UPLOAD_RETRIES: "3",
    BACKUP_UPLOAD_RETRY_DELAY: "0",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Warning: S3 upload failed \(attempt 1\/3/);
  const uploadCalls = f.calls().filter((call) => call === "aws" || call === "aws-sha");
  assert.deepEqual(uploadCalls, ["aws", "aws", "aws-sha"]);
  assert.equal(existsSync(expired), false, "Expired backup rotates after retry succeeds");
  assertClean(f);
});

test("stops retrying when retry delay exceeds remaining BACKUP_UPLOAD_TIMEOUT and prohibits rotation", (t) => {
  const f = fixture(t, { uploads: ["aws"] });
  const expired = f.seed();
  const result = f.run("aws-fail", {
    BACKUP_UPLOAD_TIMEOUT: "3",
    BACKUP_UPLOAD_RETRIES: "3",
    BACKUP_UPLOAD_RETRY_DELAY: "5",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /insufficient remaining timeout/);
  assert.deepEqual(f.calls().filter((call) => call === "aws" || call === "aws-sha"), ["aws"]);
  assert.equal(existsSync(expired), true, "Rotation must not run after failed upload");
  assertClean(f);
});

test("sanitizes stale .backup.lock/owner metadata on stderr while staying fail-closed", (t) => {
  const f = fixture(t);
  const lockDir = path.join(f.backup, ".backup.lock");
  mkdirSync(lockDir);
  writeFileSync(path.join(lockDir, "owner"), "owner=backup\x1b[31m\tpid=99999   boot_id=abc\nsecond-line-ignored\n");
  const blocked = f.run();
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /owner=backup \[31m pid=99999 boot_id=abc/);
  assert.doesNotMatch(blocked.stderr, /\x1b/);
  assert.doesNotMatch(blocked.stderr, /second-line-ignored/);
  assert.ok(existsSync(lockDir), ".backup.lock must stay fail-closed");
});

test("syncs staged files before hard-link publication, backup dir after publication, and status temp before rename", (t) => {
  const f = fixture(t, { recordSyncInCalls: true });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    f.calls().filter((call) => call !== "docker" && call !== "compress"),
    ["framing", "fsync-staging", "publish", "publish-sha", "fsync-dir", "fsync-status", "mv-status"],
  );
  const synced = readFileSync(path.join(f.directory, "fsync.log"), "utf8").trim().split(/\r?\n/);
  assert.equal(synced.length, 4);
  assert.match(synced[0], /\/\.backup\.lock\/dump\.partial\.[A-Za-z0-9]{10}$/);
  assert.match(synced[1], /\/\.backup\.lock\/dump\.partial\.[A-Za-z0-9]{10}\.sha256$/);
  assert.equal(synced[2].endsWith("backups with spaces"), true);
  assert.match(synced[3], /\/\.backup-status\.prom\.tmp\./);
  assertClean(f);
});

test("enforces dynamic local headroom check based on newest owned archive without calling Docker", (t) => {
  const f = fixture(t);
  // Seed a 100 KiB owned daily archive; dynamic requirement is ceil(100 * 1.25) + 65536 = 65661 KiB.
  f.seed("fixture-daily-20261102-030000-BBBBBBBBBB.sql.gz", day, Buffer.alloc(100 * 1024, 0x61));
  // With BACKUP_MIN_FREE_MIB=1 (1024 KiB static floor) and 65600 KiB free, dynamic headroom must reject before Docker.
  const denied = f.run("normal", { BACKUP_MIN_FREE_MIB: "1", STUB_AVAIL_KIB: "65600" });
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /Insufficient free space.*65661 KiB required/);
  assert.deepEqual(f.calls(), []);
  assertClean(f);

  // With 65661 KiB free, dynamic headroom passes.
  const allowed = f.run("normal", { BACKUP_MIN_FREE_MIB: "1", STUB_AVAIL_KIB: "65661" });
  assert.equal(allowed.status, 0, allowed.stderr);
  assertClean(f);
});

test("fails closed before upload and rotation when staging fsync, directory fsync, or sync binary fails", (t) => {
  // (a) Staging fsync failure aborts before hard-link publication, upload, and rotation.
  const fStaging = fixture(t, { uploads: ["rclone", "aws", "scp"] });
  const oldStaging = fStaging.seed();
  const originalStaging = readFileSync(oldStaging);
  const resStaging = fStaging.run("fsync-staging-fail");
  assert.notEqual(resStaging.status, 0);
  assert.match(resStaging.stderr, /Failed to fsync backup publication path/);
  assert.deepEqual(fStaging.files(), [oldName]);
  assert.deepEqual(readFileSync(oldStaging), originalStaging);
  assert.equal(fStaging.calls().includes("publish"), false);
  assert.equal(fStaging.calls().some((call) => ["rclone", "aws", "scp"].includes(call)), false);
  assertClean(fStaging);

  // (b) Directory fsync failure after link aborts before upload and rotation, preserving prior backups.
  const fDir = fixture(t, { uploads: ["rclone", "aws", "scp"] });
  const oldDir = fDir.seed();
  const originalDir = readFileSync(oldDir);
  const resDir = fDir.run("fsync-dir-fail");
  assert.notEqual(resDir.status, 0);
  assert.match(resDir.stderr, /Failed to fsync backup publication path/);
  assert.ok(existsSync(oldDir), "Prior recovery point must stay intact when directory fsync fails");
  assert.deepEqual(readFileSync(oldDir), originalDir);
  assert.equal(fDir.calls().some((call) => ["rclone", "aws", "scp"].includes(call)), false);
  assertClean(fDir);

  // (c) Missing sync binary fails closed before publication, upload, and rotation.
  const fNoSync = fixture(t, { uploads: ["aws"], missingTool: "sync" });
  const oldNoSync = fNoSync.seed();
  const resNoSync = fNoSync.run();
  assert.notEqual(resNoSync.status, 0);
  assert.match(resNoSync.stderr, /sync is required to guarantee durable backup publication/);
  assert.deepEqual(fNoSync.files(), [oldName]);
  assert.ok(existsSync(oldNoSync));
  assert.equal(fNoSync.calls().includes("publish"), false);
  assert.equal(fNoSync.calls().includes("aws"), false);
  assertClean(fNoSync);
});

test("serializes status file updates with flock and skips writing on lock contention without an unlocked fallback", (t) => {
  const f = fixture(t, { stubFlock: true });
  const first = f.run("normal", { STUB_EPOCH: "1793670000" });
  assert.equal(first.status, 0, first.stderr);
  const firstRaw = f.statusProm().raw;
  const firstFlockCalls = readFileSync(path.join(f.directory, "flock.log"), "utf8").trim().split(/\r?\n/);
  assert.deepEqual(firstFlockCalls, ["-w 5 9"]);

  const contended = f.run("status-lock-contended", { STUB_EPOCH: "1793690000" });
  assert.equal(contended.status, 0, contended.stderr);
  assert.match(contended.stderr, /Warning: could not acquire status lock; skipping status file update to avoid race/);
  assert.equal(f.statusProm().raw, firstRaw, "Contended lock must leave existing .backup-status.prom untouched");
  assertClean(f);
});

test("fails closed before off-host upload when BACKUP_AGE_RECIPIENT is unset, preserves local backup, and skips retention", (t) => {
  const f = fixture(t, { uploads: ["aws"], ageRecipient: "" });
  const expired = f.seed();
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Refusing unencrypted off-host upload: set BACKUP_AGE_RECIPIENT/);
  // Local backup is preserved AND expired archive is NOT rotated after failed remote upload.
  assert.equal(f.files().length, 2);
  assert.ok(existsSync(expired));
  assert.deepEqual(f.uploadedFiles(), []);
  assertClean(f);
});

test("encrypts off-host staging copy with age, uploads *.sql.gz.age + .sha256, and keeps local *.sql.gz intact", (t) => {
  const f = fixture(t, { uploads: ["rclone", "aws", "scp"] });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.files().length, 1);
  assert.ok(f.calls().includes("age"));
  const uploaded = f.uploadedFiles();
  assert.equal(uploaded.length, 6);
  for (const name of uploaded) {
    assert.match(name, /\.sql\.gz\.age(?:\.sha256)?$/);
  }
  // No .age file should be left behind in local backups dir.
  assert.equal(
    readdirSync(f.backup).some((name) => name.endsWith(".age") || name.endsWith(".age.sha256")),
    false,
  );
  assertClean(f);
});

test("allows explicit temporary BACKUP_ALLOW_UNENCRYPTED_REMOTE=1 with warning and rejects option-injecting remote targets", (t) => {
  const fUnenc = fixture(t, {
    uploads: ["aws"],
    ageRecipient: "",
    allowUnencryptedRemote: true,
  });
  const ok = fUnenc.run();
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stderr, /BACKUP_ALLOW_UNENCRYPTED_REMOTE=1 is set; uploading unencrypted backup/);
  assert.equal(fUnenc.uploadedFiles().every((name) => !name.includes(".age")), true);
  assertClean(fUnenc);

  for (const [key, badVal] of [
    ["BACKUP_RCLONE_REMOTE", "--config=/tmp/evil"],
    ["BACKUP_S3_URI", "https://not-s3.example/bucket"],
    ["BACKUP_SCP_DEST", "-oProxyCommand=evil"],
    ["BACKUP_AGE_RECIPIENT", "-i"],
  ]) {
    const fBad = fixture(t);
    const res = fBad.run("normal", { [key]: badVal });
    assert.notEqual(res.status, 0, `Expected rejection for ${key}=${badVal}`);
    assert.deepEqual(fBad.calls(), []);
    assertClean(fBad);
  }
});
