/**
 * Parse `git diff --name-status -z -M --diff-filter=ADMRT` output (or legacy
 * newline/tab-delimited output when no NUL bytes are present) for
 * `prisma/migrations/` into files to lint and immutable-history violations.
 * Never trims pathname fields so paths with leading/trailing spaces or
 * non-ASCII Unicode characters remain intact.
 *
 * @param {string} diffOutput
 * @returns {{
 *   lintFiles: string[],
 *   historyViolations: Array<{ status: string, path: string, oldPath?: string, message: string }>,
 * }}
 */
export function parseMigrationDiffNameStatus(diffOutput) {
  /** @type {string[]} */
  const lintFiles = [];
  /** @type {Array<{ status: string, path: string, oldPath?: string, message: string }>} */
  const historyViolations = [];

  /**
   * @param {string} status
   * @param {string} statusCode
   * @param {string} filePath
   */
  function recordSingle(status, statusCode, filePath) {
    if (!filePath || !filePath.endsWith(".sql")) return;
    if (statusCode === "A") {
      lintFiles.push(filePath);
    } else if (statusCode === "M" || statusCode === "T") {
      lintFiles.push(filePath);
      historyViolations.push({
        status,
        path: filePath,
        message: `Previously merged migration file "${filePath}" was modified; Prisma migration history is immutable once merged. Create a new forward migration instead (or pass --allow-history-rewrite if intentionally rewriting unapplied history).`,
      });
    } else if (statusCode === "D") {
      historyViolations.push({
        status,
        path: filePath,
        message: `Previously merged migration file "${filePath}" was deleted; Prisma migration history is immutable once merged.`,
      });
    }
  }

  /**
   * @param {string} status
   * @param {string} statusCode
   * @param {string} oldPath
   * @param {string} newPath
   */
  function recordPair(status, statusCode, oldPath, newPath) {
    if (newPath && newPath.endsWith(".sql")) {
      lintFiles.push(newPath);
    }
    // Only flag IMMUTABLE_MIGRATION_HISTORY on rename when an existing `.sql`
    // migration file itself was renamed (not when e.g. `note.txt` -> `migration.sql`).
    if (statusCode === "R" && oldPath && oldPath.endsWith(".sql")) {
      historyViolations.push({
        status,
        path: newPath || oldPath,
        oldPath,
        message: `Previously merged migration file "${oldPath}" was renamed to "${newPath}"; Prisma migration history is immutable once merged.`,
      });
    }
  }

  if (diffOutput.includes("\0")) {
    const tokens = diffOutput.split("\0");
    let cursor = 0;
    while (cursor < tokens.length) {
      const status = tokens[cursor];
      cursor += 1;
      if (!status) continue;
      const statusCode = status[0];
      if (statusCode === "R" || statusCode === "C") {
        const oldPath = tokens[cursor] ?? "";
        const newPath = tokens[cursor + 1] ?? "";
        cursor += 2;
        recordPair(status, statusCode, oldPath, newPath);
      } else {
        const filePath = tokens[cursor] ?? "";
        cursor += 1;
        recordSingle(status, statusCode, filePath);
      }
    }
  } else {
    for (const rawLine of diffOutput.split(/\r?\n/)) {
      if (!rawLine) continue;
      const fields = rawLine.split("\t");
      const status = fields[0] ?? "";
      const statusCode = status[0];
      if (statusCode === "R" || statusCode === "C") {
        recordPair(status, statusCode, fields[1] ?? "", fields[2] ?? "");
      } else {
        recordSingle(status, statusCode, fields[1] ?? "");
      }
    }
  }

  return { lintFiles, historyViolations };
}

/**
 * Parse `git ls-tree -z HEAD -- ...` output into a map from repo-relative path
 * to octal tree entry mode (e.g. `"100644"`, `"100755"`, `"120000"`).
 *
 * @param {string} lsTreeOutput
 * @returns {Map<string, string>}
 */
export function parseGitLsTreeModes(lsTreeOutput) {
  /** @type {Map<string, string>} */
  const modes = new Map();
  for (const entry of lsTreeOutput.split("\0")) {
    if (!entry) continue;
    const tabIdx = entry.indexOf("\t");
    if (tabIdx === -1) continue;
    const header = entry.slice(0, tabIdx);
    const filePath = entry.slice(tabIdx + 1);
    const mode = header.split(" ")[0] ?? "";
    if (filePath) {
      modes.set(filePath, mode);
    }
  }
  return modes;
}
