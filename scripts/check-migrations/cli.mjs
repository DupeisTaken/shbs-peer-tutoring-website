import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  parseGitLsTreeModes,
  parseMigrationDiffNameStatus,
} from "./git-diff.mjs";
import { lintMigrationSql } from "./linter.mjs";

/**
 * Parse CLI arguments.
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let baseRef = null;
  let hasBaseRefFlag = false;
  let allowHistoryRewrite = false;
  /** @type {string[]} */
  const files = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base-ref") {
      hasBaseRefFlag = true;
      baseRef =
        i + 1 < argv.length && !argv[i + 1].startsWith("--") ? argv[++i] : "";
    } else if (arg.startsWith("--base-ref=")) {
      hasBaseRefFlag = true;
      baseRef = arg.slice("--base-ref=".length);
    } else if (arg === "--allow-history-rewrite") {
      allowHistoryRewrite = true;
    } else if (arg === "--files") {
      while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        files.push(argv[++i]);
      }
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: node scripts/check-migrations.mjs [--base-ref <sha>] [--allow-history-rewrite] [--files <path1> <path2> ...]",
      );
      process.exit(0);
    } else {
      console.error(`[check-migrations] Unknown argument: ${arg}`);
      process.exit(64);
    }
  }

  return { hasBaseRefFlag, baseRef, allowHistoryRewrite, files };
}

export function main() {
  const { hasBaseRefFlag, baseRef, allowHistoryRewrite, files } = parseArgs(
    process.argv.slice(2),
  );
  /** @type {Array<{ file: string, source: "git" | "fs" }>} */
  const targets = [];
  const seenTargets = new Set();
  /** @type {Array<{ status: string, path: string, oldPath?: string, message: string }>} */
  let historyViolations = [];

  const addTarget = (file, source) => {
    const key = `${source}\0${file}`;
    if (!seenTargets.has(key)) {
      seenTargets.add(key);
      targets.push({ file, source });
    }
  };

  for (const file of files) {
    addTarget(file, "fs");
  }

  if (hasBaseRefFlag) {
    const trimmedBaseRef = baseRef?.trim() ?? "";
    if (!trimmedBaseRef || /^0+$/.test(trimmedBaseRef)) {
      console.log(
        "[check-migrations] Empty or null --base-ref; skipping diff inspection.",
      );
    } else {
      const diffOut = execFileSync(
        "git",
        [
          "diff",
          "--name-status",
          "-z",
          "-M",
          "--diff-filter=ADMRT",
          trimmedBaseRef,
          "HEAD",
          "--",
          "prisma/migrations/",
        ],
        { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 },
      );
      const parsed = parseMigrationDiffNameStatus(diffOut);
      historyViolations = parsed.historyViolations;
      for (const rel of parsed.lintFiles) {
        addTarget(rel, "git");
      }
    }
  }

  let totalViolations = 0;

  if (historyViolations.length > 0) {
    if (allowHistoryRewrite) {
      console.error(
        `[check-migrations] WARNING: --allow-history-rewrite enabled; bypassing IMMUTABLE_MIGRATION_HISTORY for ${historyViolations.length} file(s):`,
      );
      for (const hv of historyViolations) {
        console.error(
          `[check-migrations] WARNING [${hv.status}] ${hv.oldPath ? `${hv.oldPath} -> ${hv.path}` : hv.path}`,
        );
      }
    } else {
      for (const hv of historyViolations) {
        totalViolations += 1;
        console.error(
          `${hv.path}:1 [IMMUTABLE_MIGRATION_HISTORY] ${hv.message}`,
        );
      }
    }
  }

  if (targets.length === 0 && totalViolations === 0) {
    console.log("[check-migrations] No migration SQL files to inspect.");
    process.exit(0);
  }

  const gitFiles = targets
    .filter((t) => t.source === "git")
    .map((t) => t.file);
  /** @type {Map<string, string>} */
  let gitTreeModes = new Map();
  if (gitFiles.length > 0) {
    const lsTreeOut = execFileSync(
      "git",
      ["ls-tree", "-z", "HEAD", "--", ...gitFiles],
      { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 },
    );
    gitTreeModes = parseGitLsTreeModes(lsTreeOut);
  }

  for (const { file, source } of targets) {
    let sql;
    if (source === "git") {
      const mode = gitTreeModes.get(file);
      if (mode !== "100644" && mode !== "100755") {
        totalViolations += 1;
        console.error(
          `${file}:1 [INVALID_MIGRATION_FILE] Migration file "${file}" at HEAD has non-regular git tree mode "${mode ?? "missing"}" (expected regular file 100644/100755; symlinks and special entries are forbidden in prisma/migrations/).`,
        );
        continue;
      }
      try {
        sql = execFileSync("git", ["show", `HEAD:${file}`], {
          encoding: "utf8",
          maxBuffer: 50 * 1024 * 1024,
        });
      } catch (err) {
        console.error(
          `[check-migrations] ERROR: Failed to read committed blob HEAD:${file}: ${err instanceof Error ? err.message : String(err)}`,
        );
        process.exit(1);
      }
    } else {
      sql = readFileSync(file, "utf8");
    }

    const violations = lintMigrationSql(sql, file);
    for (const v of violations) {
      totalViolations += 1;
      console.error(`${v.filename}:${v.line} [${v.rule}] ${v.message}`);
    }
  }

  if (totalViolations > 0) {
    console.error(
      `[check-migrations] Found ${totalViolations} migration safety violation(s). Use \`-- shbs-migration-allow: <reason>\` above a statement (or \`-- shbs-migration-allow-file: <reason>\` at the top of the file) only after reviewing lock/downtime impact.`,
    );
    process.exit(1);
  }

  console.log(`[check-migrations] OK (${targets.length} file(s) checked).`);
}
