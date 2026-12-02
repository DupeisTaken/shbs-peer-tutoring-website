import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");

/** Exact files and patterns whose modification requires the isolated PostgreSQL
 * recovery rehearsal under the required `verify` CI gate. */
export const RECOVERY_REHEARSAL_PATHS = Object.freeze([
  ".github/workflows/recovery-rehearsal.yml",
  ".github/workflows/docker-build.yml",
  "scripts/ci-rehearsal-scope.mjs",
  "scripts/recovery-postgres.test.ts",
  "scripts/recovery-transfer-journal-postgres.test.ts",
  "scripts/recovery.ts",
  "src/server/recovery/admission.ts",
  "src/server/recovery/capture.ts",
  "src/server/person-participation.ts",
  "src/server/recovery/checkpoint.ts",
  "src/server/recovery/adapters/participant.ts",
  "src/server/recovery/operator-*.ts",
  "prisma/migrations/**",
  "prisma/schema.prisma",
]);

/** @param {string} file @param {string} pattern */
function matchesRehearsalPattern(file, pattern) {
  if (pattern.endsWith("/**")) {
    const prefix = pattern.slice(0, -3);
    return file === prefix || file.startsWith(`${prefix}/`);
  }
  if (pattern === "src/server/recovery/operator-*.ts") {
    return /^src\/server\/recovery\/operator-[^/]+\.ts$/.test(file);
  }
  return file === pattern;
}

/** Return matched files that require running the isolated PostgreSQL recovery rehearsal.
 * @param {readonly string[]} files */
export function matchedRecoveryRehearsalFiles(files) {
  return files
    .filter(Boolean)
    .filter((file) =>
      RECOVERY_REHEARSAL_PATHS.some((pattern) =>
        matchesRehearsalPattern(file, pattern),
      ),
    )
    .sort();
}

/** @param {readonly string[]} files */
export function needsRecoveryRehearsal(files) {
  return matchedRecoveryRehearsalFiles(files).length > 0;
}

/** @param {string[]} args */
const defaultGit = (args) =>
  execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });

/** Evaluate whether the current CI event requires the recovery rehearsal.
 * Fails closed (throws) on pull_request when the base revision is missing,
 * invalid, or cannot be diffed.
 * @param {{ eventName?: string, baseRef?: string, git?: (args: string[]) => string }} [options] */
export function evaluateRehearsalScope(options = {}) {
  const eventName = options.eventName ?? process.env.GITHUB_EVENT_NAME ?? "";
  if (eventName !== "pull_request") {
    return {
      rehearse: false,
      baseRef: null,
      matchedFiles: /** @type {string[]} */ ([]),
      reason: "non-pull-request",
    };
  }
  const baseRef = (options.baseRef ?? process.env.REHEARSAL_BASE_REF ?? "").trim();
  assert.match(
    baseRef,
    /^[a-f0-9]{40}$/,
    "REHEARSAL_BASE_REF must be a lowercase 40-character commit SHA on pull_request",
  );
  assert.notEqual(
    baseRef,
    "0".repeat(40),
    "REHEARSAL_BASE_REF must reference a real baseline commit",
  );
  const git = options.git ?? defaultGit;
  git(["cat-file", "-e", `${baseRef}^{commit}`]);
  const diffOutput = git(["diff", "--name-only", baseRef, "HEAD", "--"]).trim();
  const changedFiles = diffOutput ? diffOutput.split(/\r?\n/).filter(Boolean) : [];
  const matchedFiles = matchedRecoveryRehearsalFiles(changedFiles);
  return {
    rehearse: matchedFiles.length > 0,
    baseRef,
    matchedFiles,
    reason: matchedFiles.length > 0 ? "matched-recovery-or-schema-paths" : "no-matching-paths",
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  try {
    const result = evaluateRehearsalScope();
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `rehearse=${result.rehearse}\n`);
    }
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
