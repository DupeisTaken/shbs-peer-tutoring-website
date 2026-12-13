#!/usr/bin/env node
/**
 * Migration safety linter for PostgreSQL / Prisma SQL migrations.
 *
 * Usage:
 *   node scripts/check-migrations.mjs --base-ref <git-sha>
 *   node scripts/check-migrations.mjs --files <path1> [path2 ...]
 *
 * Escape hatch (line immediately above a statement, or explicit file-top directive):
 *   -- shbs-migration-allow: <reason>
 *   -- shbs-migration-allow[RULE_NAME]: <reason>
 *   -- shbs-migration-allow-file: <reason>
 *   -- shbs-migration-allow-file[RULE_NAME]: <reason>
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ALLOW_COMMENT_RE =
  /^--\s*shbs-migration-allow(-file)?(?:\s*[\[(]([A-Za-z0-9_,\s]+)[\])])?\s*:\s*(\S.*)$/i;

const IDENT_PART = `(?:"(?:""|[^"])+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const TABLE_IDENT = `(?:${IDENT_PART}\\s*\\.\\s*)?${IDENT_PART}`;

/**
 * Normalize a PostgreSQL table identifier (strip optional public schema & quotes,
 * unescaping doubled double-quotes inside quoted identifiers).
 * @param {string} raw
 * @returns {string}
 */
function normalizeTableName(raw) {
  const cleaned = raw.trim().replace(/\s*\.\s*/g, ".");
  const parts = [];
  let i = 0;
  while (i < cleaned.length) {
    if (cleaned[i] === '"') {
      let ident = "";
      i += 1;
      while (i < cleaned.length) {
        if (cleaned[i] === '"' && cleaned[i + 1] === '"') {
          ident += '"';
          i += 2;
        } else if (cleaned[i] === '"') {
          i += 1;
          break;
        } else {
          ident += cleaned[i];
          i += 1;
        }
      }
      parts.push(ident);
      if (cleaned[i] === ".") i += 1;
    } else {
      const dot = cleaned.indexOf(".", i);
      if (dot === -1) {
        parts.push(cleaned.slice(i));
        break;
      }
      parts.push(cleaned.slice(i, dot));
      i = dot + 1;
    }
  }
  const withoutPublic =
    parts.length === 2 && parts[0].toLowerCase() === "public" ? [parts[1]] : parts;
  return withoutPublic.join(".").toLowerCase();
}

/**
 * Parse an allow comment into null (not an allow comment) or
 * { scope: "file" | "statement", rules: Set<string> | null, reason: string }.
 * @param {string} commentText
 */
function parseAllowComment(commentText) {
  const match = ALLOW_COMMENT_RE.exec(commentText.trim());
  if (!match) return null;
  const scope = match[1] ? "file" : "statement";
  const rulesRaw = match[2];
  const reason = match[3].trim();
  if (!reason) return null;
  const rules = rulesRaw
    ? new Set(
        rulesRaw
          .split(",")
          .map((r) => r.trim().toUpperCase())
          .filter(Boolean),
      )
    : null;
  return { scope, rules, reason };
}

/**
 * Check whether an array of allow directives suppresses a given rule.
 * @param {Array<{ rules: Set<string> | null, reason: string }>} allows
 * @param {string} rule
 */
function isRuleAllowed(allows, rule) {
  return allows.some((allow) => allow.rules === null || allow.rules.has(rule));
}

/**
 * Lex PostgreSQL SQL into statements with sanitized SQL text (comments & string
 * literals masked while preserving newlines), exact start line numbers, and
 * attached file-top / statement-leading escape-hatch comments.
 *
 * @param {string} sql
 */
function parseStatements(sql) {
  const len = sql.length;
  let i = 0;
  let line = 1;

  /** @type {Array<{ rules: Set<string> | null, reason: string }>} */
  const fileAllows = [];
  let seenAnySqlToken = false;

  /** @type {Array<{ text: string, startLine: number, allows: Array<{ rules: Set<string> | null, reason: string }> }>} */
  const statements = [];

  let currentText = "";
  let currentStartLine = 0;
  /** @type {Array<{ rules: Set<string> | null, reason: string }>} */
  let pendingAllows = [];

  function flushStatement() {
    const trimmed = currentText.trim();
    if (trimmed) {
      statements.push({
        text: trimmed,
        startLine: currentStartLine || 1,
        allows: pendingAllows,
      });
    }
    currentText = "";
    currentStartLine = 0;
    pendingAllows = [];
  }

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : "";

    // Line comment: -- ...
    if (ch === "-" && next === "-") {
      const start = i;
      while (i < len && sql[i] !== "\n") i += 1;
      const comment = sql.slice(start, i).replace(/\r$/, "");
      const allow = parseAllowComment(comment);
      if (allow) {
        if (allow.scope === "file") {
          if (!seenAnySqlToken && !currentText.trim()) {
            fileAllows.push(allow);
          }
        } else if (!currentText.trim()) {
          pendingAllows.push(allow);
        }
      }
      if (i < len && sql[i] === "\n") {
        if (currentText) currentText += "\n";
        line += 1;
        i += 1;
      }
      continue;
    }

    // Block comment: /* ... */ (supports PostgreSQL nesting)
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          if (sql[i] === "\n") {
            if (currentText) currentText += "\n";
            line += 1;
          }
          i += 1;
        }
      }
      if (currentText) currentText += " ";
      continue;
    }

    // PostgreSQL escape string literal: E'...' or e'...'
    // Must not be preceded by an identifier character (e.g. `where'x'`, `table'x'`).
    if (
      (ch === "E" || ch === "e") &&
      next === "'" &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]))
    ) {
      if (!currentStartLine) currentStartLine = line;
      seenAnySqlToken = true;
      currentText += "''";
      i += 2;
      while (i < len) {
        if (sql[i] === "\\") {
          if (i + 1 < len) {
            if (sql[i + 1] === "\n") {
              currentText += "\n";
              line += 1;
            }
            i += 2;
          } else {
            i += 1;
          }
        } else if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (sql[i] === "'") {
          i += 1;
          break;
        } else {
          if (sql[i] === "\n") {
            currentText += "\n";
            line += 1;
          }
          i += 1;
        }
      }
      continue;
    }

    // Single-quoted string literal: '...' (standard_conforming_strings)
    if (ch === "'") {
      if (!currentStartLine) currentStartLine = line;
      seenAnySqlToken = true;
      currentText += "''";
      i += 1;
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (sql[i] === "'") {
          i += 1;
          break;
        } else {
          if (sql[i] === "\n") {
            currentText += "\n";
            line += 1;
          }
          i += 1;
        }
      }
      continue;
    }

    // Dollar-quoted string literal: $$...$$ or $tag$...$tag$
    // Must not be preceded by an identifier character (e.g. `a$$b`, `foo$bar$baz`).
    if (ch === "$" && (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]))) {
      const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        if (!currentStartLine) currentStartLine = line;
        seenAnySqlToken = true;
        currentText += "''";
        i += tag.length;
        const closeIdx = sql.indexOf(tag, i);
        const endIdx = closeIdx === -1 ? len : closeIdx + tag.length;
        while (i < endIdx) {
          if (sql[i] === "\n") {
            currentText += "\n";
            line += 1;
          }
          i += 1;
        }
        continue;
      }
    }

    // Double-quoted identifier: "..."
    if (ch === '"') {
      if (!currentStartLine) currentStartLine = line;
      seenAnySqlToken = true;
      let ident = '"';
      i += 1;
      while (i < len) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          ident += '""';
          i += 2;
        } else if (sql[i] === '"') {
          ident += '"';
          i += 1;
          break;
        } else {
          if (sql[i] === "\n") line += 1;
          ident += sql[i];
          i += 1;
        }
      }
      currentText += ident;
      continue;
    }

    // Statement terminator
    if (ch === ";") {
      flushStatement();
      i += 1;
      continue;
    }

    if (ch === "\n") {
      if (currentText) currentText += "\n";
      line += 1;
      i += 1;
      continue;
    }

    if (!/\s/.test(ch)) {
      if (!currentStartLine) currentStartLine = line;
      seenAnySqlToken = true;
    }
    if (currentText || !/\s/.test(ch)) {
      currentText += ch;
    }
    i += 1;
  }

  flushStatement();
  return { fileAllows, statements };
}

/**
 * Split comma-separated clauses at parenthesis depth 0.
 * @param {string} body
 * @returns {string[]}
 */
function splitTopLevelCommas(body) {
  const parts = [];
  let depth = 0;
  let start = 0;
  let inDoubleQuote = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '"') {
      inDoubleQuote = !inDoubleQuote;
    } else if (!inDoubleQuote) {
      if (ch === "(") depth += 1;
      else if (ch === ")" && depth > 0) depth -= 1;
      else if (ch === "," && depth === 0) {
        parts.push(body.slice(start, i));
        start = i + 1;
      }
    }
  }
  parts.push(body.slice(start));
  return parts;
}

const CREATE_TABLE_RE = new RegExp(
  `^CREATE\\s+(?:(?:GLOBAL|LOCAL)\\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED)\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${TABLE_IDENT})(?=[\\s(;,]|$)`,
  "i",
);

const SET_LOCK_TIMEOUT_RE =
  /^SET\s+(?:LOCAL\s+)?lock_timeout\s*(?:=|TO)\s*/i;

const LOCK_TIMEOUT_DDL_RE =
  /\b(?:ALTER\s+TABLE|DROP\s+TRIGGER|CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER|DROP\s+INDEX|DROP\s+TABLE)\b/i;

const CREATE_INDEX_RE = new RegExp(
  `^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:${IDENT_PART}\\s+)?ON\\s+(?:ONLY\\s+)?(${TABLE_IDENT})(?=[\\s(;,]|$)`,
  "i",
);

const ALTER_TABLE_RE = new RegExp(
  `^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${TABLE_IDENT})\\s+([\\s\\S]+)$`,
  "i",
);

const DROP_TABLE_RE =
  /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]+)$/i;

/**
 * Replace double-quoted identifiers with `"_"` so keyword regexes never match
 * quoted column/constraint names such as `"check"`, `"references"`, or `"not valid"`.
 * @param {string} text
 * @returns {string}
 */
function maskQuotedIdentifiers(text) {
  return text.replace(/"(?:""|[^"])*"/g, '"_"');
}

const ADD_CONSTRAINT_RE = new RegExp(
  `^ADD\\s+(?:CONSTRAINT\\s+${IDENT_PART}\\s+)?(?:FOREIGN\\s+KEY|CHECK)\\b`,
  "i",
);

const ADD_INLINE_COLUMN_CONSTRAINT_RE = new RegExp(
  `^ADD\\s+(?:COLUMN\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?${IDENT_PART}\\s+[\\s\\S]*\\b(?:REFERENCES\\b|CHECK\\s*\\()`,
  "i",
);

const DROP_COLUMN_RE = new RegExp(
  `^DROP\\s+(?:COLUMN\\b|(?:IF\\s+EXISTS\\s+)?${IDENT_PART}(?:\\s|$))`,
  "i",
);

const RENAME_COLUMN_OMITTED_KEYWORD_RE = new RegExp(
  `^RENAME\\s+${IDENT_PART}\\s+TO\\b`,
  "i",
);

const ALTER_COLUMN_TYPE_RE = new RegExp(
  `^ALTER\\s+(?:COLUMN\\s+)?${IDENT_PART}\\s+(?:SET\\s+DATA\\s+)?TYPE\\b`,
  "i",
);

/**
 * Lint a single PostgreSQL migration SQL string.
 *
 * @param {string} sql
 * @param {string} [filename="<memory>"]
 * @returns {Array<{ rule: string, line: number, filename: string, message: string }>}
 */
export function lintMigrationSql(sql, filename = "<memory>") {
  const { fileAllows, statements } = parseStatements(sql);
  /** @type {Array<{ rule: string, line: number, filename: string, message: string }>} */
  const violations = [];
  const createdTables = new Set();

  let hasLockTimeout = false;
  let reportedMissingLockTimeout = false;

  for (const stmt of statements) {
    const text = stmt.text;
    const allows = [...fileAllows, ...stmt.allows];

    if (SET_LOCK_TIMEOUT_RE.test(text)) {
      hasLockTimeout = true;
      continue;
    }

    // Track tables newly created in this migration file.
    const createTableMatch = CREATE_TABLE_RE.exec(text);
    if (createTableMatch) {
      createdTables.add(normalizeTableName(createTableMatch[1]));
      continue;
    }

    // Rule 1: MISSING_LOCK_TIMEOUT
    if (
      LOCK_TIMEOUT_DDL_RE.test(text) &&
      !hasLockTimeout &&
      !reportedMissingLockTimeout &&
      !isRuleAllowed(allows, "MISSING_LOCK_TIMEOUT")
    ) {
      reportedMissingLockTimeout = true;
      violations.push({
        rule: "MISSING_LOCK_TIMEOUT",
        line: stmt.startLine,
        filename,
        message:
          "DDL statement appears without a preceding `SET lock_timeout` (or `SET LOCAL lock_timeout`) in this migration.",
      });
    }

    // Rule 2 & 2b: NON_CONCURRENT_INDEX & CONCURRENT_INDEX_IN_MULTI_STATEMENT
    const createIndexMatch = CREATE_INDEX_RE.exec(text);
    if (createIndexMatch) {
      const hasConcurrently = Boolean(createIndexMatch[1]);
      const targetTable = normalizeTableName(createIndexMatch[2]);
      if (hasConcurrently) {
        if (
          statements.length > 1 &&
          !isRuleAllowed(allows, "CONCURRENT_INDEX_IN_MULTI_STATEMENT")
        ) {
          violations.push({
            rule: "CONCURRENT_INDEX_IN_MULTI_STATEMENT",
            line: stmt.startLine,
            filename,
            message: `CREATE INDEX CONCURRENTLY on "${targetTable}" cannot share a migration file with other statements (PostgreSQL rejects CONCURRENTLY inside Prisma's multi-statement transaction block). Place it in a standalone single-statement migration file.`,
          });
        }
      } else if (
        !createdTables.has(targetTable) &&
        !isRuleAllowed(allows, "NON_CONCURRENT_INDEX")
      ) {
        violations.push({
          rule: "NON_CONCURRENT_INDEX",
          line: stmt.startLine,
          filename,
          message: `CREATE INDEX on existing table "${targetTable}" must use CONCURRENTLY in a standalone single-statement migration file to avoid blocking writes.`,
        });
      }
      continue;
    }

    // Rule 3 & 4 on ALTER TABLE: UNVALIDATED_CONSTRAINT & DESTRUCTIVE_DDL
    const alterMatch = ALTER_TABLE_RE.exec(text);
    if (alterMatch) {
      const targetTable = normalizeTableName(alterMatch[1]);
      const isNewTable = createdTables.has(targetTable);
      const clauses = splitTopLevelCommas(alterMatch[2]).map((c) => c.trim());

      for (const clause of clauses) {
        const maskedClause = maskQuotedIdentifiers(clause);
        if (
          !isNewTable &&
          (ADD_CONSTRAINT_RE.test(maskedClause) ||
            ADD_INLINE_COLUMN_CONSTRAINT_RE.test(maskedClause)) &&
          !/\bNOT\s+VALID\b/i.test(maskedClause) &&
          !isRuleAllowed(allows, "UNVALIDATED_CONSTRAINT")
        ) {
          violations.push({
            rule: "UNVALIDATED_CONSTRAINT",
            line: stmt.startLine,
            filename,
            message: `ALTER TABLE "${targetTable}" adds a FOREIGN KEY/REFERENCES or CHECK constraint without NOT VALID (validate separately to avoid full-table lock).`,
          });
        }

        if (!isNewTable && !isRuleAllowed(allows, "DESTRUCTIVE_DDL")) {
          if (
            DROP_COLUMN_RE.test(maskedClause) &&
            !/^DROP\s+CONSTRAINT\b/i.test(maskedClause)
          ) {
            violations.push({
              rule: "DESTRUCTIVE_DDL",
              line: stmt.startLine,
              filename,
              message: `ALTER TABLE "${targetTable}" uses DROP COLUMN; follow expand-and-contract or add an explicit allow comment.`,
            });
          } else if (/^RENAME\s+TO\b/i.test(maskedClause)) {
            violations.push({
              rule: "DESTRUCTIVE_DDL",
              line: stmt.startLine,
              filename,
              message: `ALTER TABLE "${targetTable}" uses RENAME TO; follow expand-and-contract or add an explicit allow comment.`,
            });
          } else if (
            /^RENAME\s+COLUMN\b/i.test(maskedClause) ||
            (RENAME_COLUMN_OMITTED_KEYWORD_RE.test(maskedClause) &&
              !/^RENAME\s+CONSTRAINT\b/i.test(maskedClause))
          ) {
            violations.push({
              rule: "DESTRUCTIVE_DDL",
              line: stmt.startLine,
              filename,
              message: `ALTER TABLE "${targetTable}" uses RENAME COLUMN; follow expand-and-contract or add an explicit allow comment.`,
            });
          } else if (ALTER_COLUMN_TYPE_RE.test(maskedClause)) {
            violations.push({
              rule: "DESTRUCTIVE_DDL",
              line: stmt.startLine,
              filename,
              message: `ALTER TABLE "${targetTable}" rewrites a column with ALTER COLUMN ... TYPE; verify lock/rewrite impact or add an explicit allow comment.`,
            });
          }
        }
      }
      continue;
    }

    // Rule 4 on DROP TABLE: DESTRUCTIVE_DDL
    const dropTableMatch = DROP_TABLE_RE.exec(text);
    if (dropTableMatch) {
      const bodyWithoutTrailing = dropTableMatch[1]
        .replace(/\s+(?:CASCADE|RESTRICT)\s*$/i, "")
        .trim();
      const droppedTables = splitTopLevelCommas(bodyWithoutTrailing)
        .map((t) => normalizeTableName(t))
        .filter(Boolean);
      const nonLocalDropped = droppedTables.filter((t) => !createdTables.has(t));
      if (nonLocalDropped.length > 0 && !isRuleAllowed(allows, "DESTRUCTIVE_DDL")) {
        violations.push({
          rule: "DESTRUCTIVE_DDL",
          line: stmt.startLine,
          filename,
          message: `DROP TABLE on existing table(s) (${nonLocalDropped.join(", ")}) is destructive; confirm expand-and-contract safety or add an explicit allow comment.`,
        });
      }
    }
  }

  return violations;
}

/**
 * Parse CLI arguments.
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let baseRef = null;
  let hasBaseRefFlag = false;
  /** @type {string[]} */
  const files = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base-ref") {
      hasBaseRefFlag = true;
      baseRef = i + 1 < argv.length && !argv[i + 1].startsWith("--") ? argv[++i] : "";
    } else if (arg.startsWith("--base-ref=")) {
      hasBaseRefFlag = true;
      baseRef = arg.slice("--base-ref=".length);
    } else if (arg === "--files") {
      while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        files.push(argv[++i]);
      }
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: node scripts/check-migrations.mjs [--base-ref <sha>] [--files <path1> <path2> ...]",
      );
      process.exit(0);
    } else {
      console.error(`[check-migrations] Unknown argument: ${arg}`);
      process.exit(64);
    }
  }

  return { hasBaseRefFlag, baseRef, files };
}

function main() {
  const { hasBaseRefFlag, baseRef, files } = parseArgs(process.argv.slice(2));
  /** @type {string[]} */
  const targetFiles = [...files];

  if (hasBaseRefFlag) {
    const trimmedBaseRef = baseRef?.trim() ?? "";
    if (!trimmedBaseRef || /^0+$/.test(trimmedBaseRef)) {
      console.log("[check-migrations] Empty or null --base-ref; skipping diff inspection.");
    } else {
      const diffOut = execFileSync(
        "git",
        ["diff", "--name-only", "--diff-filter=AMR", trimmedBaseRef, "HEAD", "--", "prisma/migrations/"],
        { encoding: "utf8" },
      );
      for (const rel of diffOut.split(/\r?\n/)) {
        const trimmed = rel.trim();
        if (trimmed && trimmed.endsWith(".sql") && existsSync(trimmed)) {
          targetFiles.push(trimmed);
        }
      }
    }
  }

  const uniqueFiles = [...new Set(targetFiles)];
  if (uniqueFiles.length === 0) {
    console.log("[check-migrations] No migration SQL files to inspect.");
    process.exit(0);
  }

  let totalViolations = 0;
  for (const file of uniqueFiles) {
    const sql = readFileSync(file, "utf8");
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

  console.log(`[check-migrations] OK (${uniqueFiles.length} file(s) checked).`);
}

const isMain =
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isMain) {
  main();
}
