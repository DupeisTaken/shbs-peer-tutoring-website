#!/usr/bin/env node
/**
 * Migration safety linter for PostgreSQL 16 / Prisma SQL migrations.
 *
 * Usage:
 *   node scripts/check-migrations.mjs --base-ref <git-sha> [--allow-history-rewrite]
 *   node scripts/check-migrations.mjs --files <path1> [path2 ...]
 *
 * Escape hatch (line immediately above a statement, or explicit file-top directive):
 *   -- shbs-migration-allow: <reason>
 *   -- shbs-migration-allow[RULE_NAME]: <reason>
 *   -- shbs-migration-allow-file: <reason>
 *   -- shbs-migration-allow-file[RULE_NAME]: <reason>
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ALLOW_COMMENT_RE =
  /^--\s*shbs-migration-allow(-file)?(?:\s*[\[(]([A-Za-z0-9_,\s]+)[\])])?\s*:\s*(\S.*)$/i;

// PostgreSQL unquoted identifiers permit ASCII letters/underscore plus any
// non-ASCII byte (>= 0x80) at start, and additionally digits/`$` thereafter.
const IDENT_START_CHARS = "A-Za-z_\\u0080-\\uFFFF";
const IDENT_CONT_CHARS = "A-Za-z0-9_$\\u0080-\\uFFFF";
const IDENT_CONT_RE = new RegExp(`[${IDENT_CONT_CHARS}]`);
const DOLLAR_TAG_RE = new RegExp(
  `^\\$(?:[${IDENT_START_CHARS}][A-Za-z0-9_\\u0080-\\uFFFF]*)?\\$`,
);

const QUOTED_IDENT = `"(?:""|[^"])+"`;
const UNQUOTED_IDENT = `[${IDENT_START_CHARS}][${IDENT_CONT_CHARS}]*`;
const IDENT_PART = `(?:${QUOTED_IDENT}|${UNQUOTED_IDENT})`;
const TABLE_IDENT = `(?:${IDENT_PART}\\s*\\.\\s*)?${IDENT_PART}`;

/**
 * Backwards-compatible suppression aliases so existing migration comments
 * continue to work after rule generalizations.
 */
const RULE_SUPPRESSION_ALIASES = new Map([
  ["CONCURRENT_DDL_IN_MULTI_STATEMENT", ["CONCURRENT_INDEX_IN_MULTI_STATEMENT"]],
  ["INVALID_CONCURRENT_DROP_INDEX", ["NON_CONCURRENT_DROP_INDEX"]],
]);

/**
 * Fold an unquoted PostgreSQL identifier following PostgreSQL's
 * `downcase_identifier` semantics (ASCII `A-Z` -> `a-z`; non-ASCII preserved).
 *
 * @param {string} raw
 * @returns {string}
 */
function foldPgUnquotedIdent(raw) {
  return raw.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

/**
 * Normalize a single PostgreSQL identifier part preserving PostgreSQL case
 * semantics: unquoted identifiers fold ASCII to lowercase, while double-quoted
 * identifiers preserve exact case (unescaping doubled `""`).
 *
 * @param {string} raw
 * @returns {string}
 */
export function normalizeIdentPart(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  return foldPgUnquotedIdent(trimmed);
}

/**
 * Normalize a PostgreSQL GUC configuration parameter name. In PostgreSQL,
 * configuration parameter names are always ASCII case-insensitive even when
 * double-quoted (e.g. `"LOCK_TIMEOUT"` === `lock_timeout`).
 *
 * @param {string} raw
 * @returns {string}
 */
function normalizeGucName(raw) {
  return foldPgUnquotedIdent(normalizeIdentPart(raw));
}

/**
 * Parse a PostgreSQL table/index/type reference into explicit schema (if any),
 * normalized object name, and qualification flag.
 *
 * @param {string} raw
 * @returns {{ explicitSchema: string | null, name: string, isQualified: boolean }}
 */
function parseTableRef(raw) {
  const parts = parseQualifiedIdent(raw);
  if (parts.length >= 2) {
    return {
      explicitSchema: parts[parts.length - 2],
      name: parts[parts.length - 1],
      isQualified: true,
    };
  }
  return {
    explicitSchema: null,
    name: parts[0] ?? "",
    isQualified: false,
  };
}

/**
 * Split a schema-qualified PostgreSQL identifier into normalized parts.
 * @param {string} raw
 * @returns {string[]}
 */
function parseQualifiedIdent(raw) {
  const cleaned = raw.trim();
  const parts = [];
  let i = 0;
  while (i < cleaned.length) {
    while (i < cleaned.length && /\s/.test(cleaned[i])) i += 1;
    if (i >= cleaned.length) break;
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
      while (i < cleaned.length && /\s/.test(cleaned[i])) i += 1;
      if (cleaned[i] === ".") i += 1;
    } else {
      const start = i;
      while (i < cleaned.length && cleaned[i] !== "." && !/\s/.test(cleaned[i])) {
        i += 1;
      }
      parts.push(foldPgUnquotedIdent(cleaned.slice(start, i)));
      while (i < cleaned.length && /\s/.test(cleaned[i])) i += 1;
      if (cleaned[i] === ".") i += 1;
    }
  }
  return parts;
}

/**
 * Normalize a PostgreSQL schema-qualified table/type/index identifier for
 * display while preserving PostgreSQL case semantics (`"A"` !== `a`,
 * `A` === `a`, `"a"` === `a`). Strips default `public` schema only when the
 * normalized schema name is `"public"` (unquoted `public`/`PUBLIC` or quoted
 * `"public"`, NOT `"PUBLIC"`).
 *
 * @param {string} raw
 * @returns {string}
 */
export function normalizeTableName(raw) {
  const parts = parseQualifiedIdent(raw);
  const withoutPublic =
    parts.length === 2 && parts[0] === "public" ? [parts[1]] : parts;
  return withoutPublic.join(".");
}

/**
 * Parse a PostgreSQL object identifier into `{ schema, name }`.
 * Unqualified names inherit `defaultSchema` (default `"public"`).
 *
 * @param {string} raw
 * @param {string} [defaultSchema="public"]
 * @returns {{ schema: string, name: string }}
 */
function parseSchemaAndName(raw, defaultSchema = "public") {
  const parts = parseQualifiedIdent(raw);
  if (parts.length >= 2) {
    return { schema: parts[parts.length - 2], name: parts[parts.length - 1] };
  }
  return { schema: defaultSchema, name: parts[0] ?? "" };
}

/**
 * Collision-free canonical key for schema-qualified PostgreSQL objects so
 * `"s.t"` (`public\0s.t`) never collides with `s.t` (`s\0t`).
 *
 * @param {string} raw
 * @param {string} [defaultSchema="public"]
 * @returns {string}
 */
function canonicalObjectKey(raw, defaultSchema = "public") {
  const { schema, name } = parseSchemaAndName(raw, defaultSchema);
  return `${schema}\0${name}`;
}

/**
 * Decode a PostgreSQL `E'...'` escape string body (between opening `E'` and closing `'`).
 * @param {string} body
 * @returns {string}
 */
function decodeEscapeStringBody(body) {
  let out = "";
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === "'" && body[i + 1] === "'") {
      out += "'";
      i += 2;
      continue;
    }
    if (ch === "\\" && i + 1 < body.length) {
      const next = body[i + 1];
      if (next === "b") {
        out += "\b";
        i += 2;
      } else if (next === "f") {
        out += "\f";
        i += 2;
      } else if (next === "n") {
        out += "\n";
        i += 2;
      } else if (next === "r") {
        out += "\r";
        i += 2;
      } else if (next === "t") {
        out += "\t";
        i += 2;
      } else if (next === "x") {
        const hex = /^[0-9A-Fa-f]{1,2}/.exec(body.slice(i + 2));
        if (hex) {
          out += String.fromCharCode(parseInt(hex[0], 16));
          i += 2 + hex[0].length;
        } else {
          out += next;
          i += 2;
        }
      } else if (next === "u") {
        const hex = /^[0-9A-Fa-f]{4}/.exec(body.slice(i + 2));
        if (hex) {
          out += String.fromCharCode(parseInt(hex[0], 16));
          i += 6;
        } else {
          out += next;
          i += 2;
        }
      } else if (next === "U") {
        const hex = /^[0-9A-Fa-f]{8}/.exec(body.slice(i + 2));
        if (hex) {
          const cp = parseInt(hex[0], 16);
          out += cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
          i += 10;
        } else {
          out += next;
          i += 2;
        }
      } else if (next >= "0" && next <= "7") {
        const oct = /^[0-7]{1,3}/.exec(body.slice(i + 1));
        if (oct) {
          out += String.fromCharCode(parseInt(oct[0], 8) & 0xff);
          i += 1 + oct[0].length;
        } else {
          out += next;
          i += 2;
        }
      } else {
        out += next;
        i += 2;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Decode a PostgreSQL Unicode escape body (`U&"..."` or `U&'...'`) using the
 * given delimiter quote char (`"` or `'`) and escape character (default `\`).
 * Malformed escapes fail closed by preserving the escape char verbatim.
 *
 * @param {string} body
 * @param {'"' | "'"} quoteChar
 * @param {string} escapeChar
 * @returns {string}
 */
function decodePgUnicodeBody(body, quoteChar, escapeChar) {
  let out = "";
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === quoteChar && body[i + 1] === quoteChar) {
      out += quoteChar;
      i += 2;
      continue;
    }
    if (ch === escapeChar) {
      if (i + 1 < body.length && body[i + 1] === escapeChar) {
        out += escapeChar;
        i += 2;
        continue;
      }
      if (i + 1 < body.length && body[i + 1] === "+") {
        const hex6 = /^[0-9A-Fa-f]{6}/.exec(body.slice(i + 2));
        if (hex6) {
          const cp = parseInt(hex6[0], 16);
          if (cp <= 0x10ffff) {
            out += String.fromCodePoint(cp);
          }
          i += 8;
          continue;
        }
      } else {
        const hex4 = /^[0-9A-Fa-f]{4}/.exec(body.slice(i + 1));
        if (hex4) {
          out += String.fromCharCode(parseInt(hex4[0], 16));
          i += 5;
          continue;
        }
      }
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Consume an optional trailing `UESCAPE '<char>'` clause starting at `pos`.
 * Only advances `pos` / updates `lineDelta` / `newlines` when a `UESCAPE '...'`
 * clause is actually present.
 *
 * @param {string} sql
 * @param {number} pos
 * @returns {{ escapeChar: string, endPos: number, lineDelta: number, newlines: string }}
 */
function consumeOptionalUescape(sql, pos) {
  const len = sql.length;
  let k = pos;
  let lineDelta = 0;
  let newlines = "";
  while (k < len && /\s/.test(sql[k])) {
    if (sql[k] === "\n") {
      lineDelta += 1;
      newlines += "\n";
    }
    k += 1;
  }
  if (
    !/^UESCAPE\b/i.test(sql.slice(k)) ||
    (k + 7 < len && IDENT_CONT_RE.test(sql[k + 7]))
  ) {
    return { escapeChar: "\\", endPos: pos, lineDelta: 0, newlines: "" };
  }
  k += 7;
  while (k < len && /\s/.test(sql[k])) {
    if (sql[k] === "\n") {
      lineDelta += 1;
      newlines += "\n";
    }
    k += 1;
  }
  if (k >= len || sql[k] !== "'") {
    return { escapeChar: "\\", endPos: pos, lineDelta: 0, newlines: "" };
  }
  k += 1;
  let escRaw = "";
  while (k < len) {
    if (sql[k] === "'" && sql[k + 1] === "'") {
      escRaw += "'";
      k += 2;
    } else if (sql[k] === "'") {
      k += 1;
      break;
    } else {
      if (sql[k] === "\n") {
        lineDelta += 1;
        newlines += "\n";
      }
      escRaw += sql[k];
      k += 1;
    }
  }
  const escapeChar = escRaw.length === 1 ? escRaw : "\\";
  return { escapeChar, endPos: k, lineDelta, newlines };
}

/**
 * Decode a single-quoted (`'...'`), escape (`E'...'`/`e'...'`), Unicode
 * (`U&'...' [UESCAPE '...']`), or dollar-quoted (`$$...$$` / `$tag$...$tag$`)
 * SQL string literal. Returns `null` if `raw` is not a string literal.
 *
 * @param {string} raw
 * @returns {string | null}
 */
function decodeSqlStringLiteral(raw) {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (
    s.length >= 3 &&
    (s[0] === "E" || s[0] === "e") &&
    s[1] === "'" &&
    s.endsWith("'")
  ) {
    return decodeEscapeStringBody(s.slice(2, -1));
  }
  if (
    s.length >= 4 &&
    (s[0] === "U" || s[0] === "u") &&
    s[1] === "&" &&
    s[2] === "'"
  ) {
    let k = 3;
    while (k < s.length) {
      if (s[k] === "'" && s[k + 1] === "'") {
        k += 2;
      } else if (s[k] === "'") {
        const body = s.slice(3, k);
        k += 1;
        const uesc = consumeOptionalUescape(s, k);
        if (uesc.endPos === s.length) {
          return decodePgUnicodeBody(body, "'", uesc.escapeChar);
        }
        return null;
      } else {
        k += 1;
      }
    }
    return null;
  }
  if (s.startsWith("$")) {
    const tagMatch = DOLLAR_TAG_RE.exec(s);
    if (tagMatch) {
      const tag = tagMatch[0];
      if (s.length >= tag.length * 2 && s.endsWith(tag)) {
        return s.slice(tag.length, s.length - tag.length);
      }
    }
  }
  return null;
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
 * Check whether an array of allow directives suppresses a given rule (or any of
 * its backwards-compatible aliases).
 * @param {Array<{ rules: Set<string> | null, reason: string }>} allows
 * @param {string} rule
 */
function isRuleAllowed(allows, rule) {
  const aliases = RULE_SUPPRESSION_ALIASES.get(rule) ?? [];
  return allows.some(
    (allow) =>
      allow.rules === null ||
      allow.rules.has(rule) ||
      aliases.some((alias) => allow.rules.has(alias)),
  );
}

/**
 * Consume PostgreSQL SQL-standard newline-separated string literal
 * continuations (`'a'\n'b'`, `E'a'\n'b'`, `U&'a'\n'b'`).
 * Per PostgreSQL's lexer (`scan.l`), adjacent quoted string chunks are
 * concatenated ONLY when separated by whitespace/comments containing at
 * least one newline (`\n`).
 *
 * @param {string} sql
 * @param {number} pos
 * @param {"single" | "escape" | "unicode"} kind
 * @returns {{ endPos: number, lineDelta: number, newlines: string, extraBodies: string[], chunkCount: number }}
 */
function consumeSqlStringContinuations(sql, pos, kind) {
  const len = sql.length;
  let cur = pos;
  let totalLineDelta = 0;
  let totalNewlines = "";
  /** @type {string[]} */
  const extraBodies = [];

  while (cur < len) {
    let probe = cur;
    let sawNewline = false;
    let sepLineDelta = 0;
    let sepNewlines = "";

    while (probe < len) {
      const c = sql[probe];
      if (c === "\n") {
        sawNewline = true;
        sepLineDelta += 1;
        sepNewlines += "\n";
        probe += 1;
      } else if (/\s/.test(c)) {
        probe += 1;
      } else if (c === "-" && sql[probe + 1] === "-") {
        probe += 2;
        while (probe < len && sql[probe] !== "\n") probe += 1;
        if (probe < len && sql[probe] === "\n") {
          sawNewline = true;
          sepLineDelta += 1;
          sepNewlines += "\n";
          probe += 1;
        }
      } else if (c === "/" && sql[probe + 1] === "*") {
        let depth = 1;
        probe += 2;
        while (probe < len && depth > 0) {
          if (sql[probe] === "/" && sql[probe + 1] === "*") {
            depth += 1;
            probe += 2;
          } else if (sql[probe] === "*" && sql[probe + 1] === "/") {
            depth -= 1;
            probe += 2;
          } else {
            if (sql[probe] === "\n") {
              sawNewline = true;
              sepLineDelta += 1;
              sepNewlines += "\n";
            }
            probe += 1;
          }
        }
      } else {
        break;
      }
    }

    if (!sawNewline || probe >= len || sql[probe] !== "'") {
      break;
    }

    const bodyStart = probe + 1;
    let chunkLineDelta = 0;
    let chunkNewlines = "";
    probe += 1;
    while (probe < len) {
      if (kind === "escape" && sql[probe] === "\\") {
        if (probe + 1 < len) {
          if (sql[probe + 1] === "\n") {
            chunkLineDelta += 1;
            chunkNewlines += "\n";
          }
          probe += 2;
        } else {
          probe += 1;
        }
      } else if (sql[probe] === "'" && sql[probe + 1] === "'") {
        probe += 2;
      } else if (sql[probe] === "'") {
        probe += 1;
        break;
      } else {
        if (sql[probe] === "\n") {
          chunkLineDelta += 1;
          chunkNewlines += "\n";
        }
        probe += 1;
      }
    }
    const bodyEnd =
      probe > bodyStart && sql[probe - 1] === "'" ? probe - 1 : probe;
    extraBodies.push(sql.slice(bodyStart, bodyEnd));
    totalLineDelta += sepLineDelta + chunkLineDelta;
    totalNewlines += sepNewlines + chunkNewlines;
    cur = probe;
  }

  return {
    endPos: cur,
    lineDelta: totalLineDelta,
    newlines: totalNewlines,
    extraBodies,
    chunkCount: extraBodies.length,
  };
}

/**
 * Lex PostgreSQL SQL into statements with:
 * - `text`: comments removed and all string literals masked as `''`, with token
 *   boundary spaces normalized around double-quoted identifiers and string literals
 * - `rawText`: comments removed, all string literals preserved verbatim
 * - `rawNoDollarText`: comments removed, single/escape strings preserved,
 *   dollar-quoted strings masked as `''`
 * - `indexedText`: comments removed, every string literal replaced by `'\0<idx>\0'`
 *   pointing into `literals`
 * - `indexedNoDollarText`: like `indexedText`, except dollar-quoted bodies are
 *   masked as `''` (used for deferred `CREATE FUNCTION`/`PROCEDURE` bodies)
 * - `literals`: decoded string literals (`{ kind, value, raw }`)
 * - `startLine`: exact 1-based start line number
 * - `allows`: attached statement-level allow directives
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

  /** @type {Array<{ text: string, rawText: string, rawNoDollarText: string, indexedText: string, indexedNoDollarText: string, literals: Array<{ kind: "single" | "escape" | "unicode" | "dollar", value: string, raw: string }>, startLine: number, allows: Array<{ rules: Set<string> | null, reason: string }> }>} */
  const statements = [];

  let currentText = "";
  let currentRawText = "";
  let currentRawNoDollarText = "";
  let currentIndexedText = "";
  let currentIndexedNoDollarText = "";
  /** @type {Array<{ kind: "single" | "escape" | "unicode" | "dollar", value: string, raw: string }>} */
  let currentLiterals = [];
  let currentStartLine = 0;
  /** @type {Array<{ rules: Set<string> | null, reason: string }>} */
  let pendingAllows = [];

  function appendAll(str) {
    currentText += str;
    currentRawText += str;
    currentRawNoDollarText += str;
    currentIndexedText += str;
    currentIndexedNoDollarText += str;
  }

  function flushStatement() {
    const trimmed = currentText.trim();
    if (trimmed) {
      statements.push({
        text: trimmed,
        rawText: currentRawText.trim(),
        rawNoDollarText: currentRawNoDollarText.trim(),
        indexedText: currentIndexedText.trim(),
        indexedNoDollarText: currentIndexedNoDollarText.trim(),
        literals: currentLiterals,
        startLine: currentStartLine || 1,
        allows: pendingAllows,
      });
    }
    currentText = "";
    currentRawText = "";
    currentRawNoDollarText = "";
    currentIndexedText = "";
    currentIndexedNoDollarText = "";
    currentLiterals = [];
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
        if (currentText) {
          appendAll("\n");
        }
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
            if (currentText) {
              appendAll("\n");
            }
            line += 1;
          }
          i += 1;
        }
      }
      if (currentText) {
        appendAll(" ");
      }
      continue;
    }

    // PostgreSQL Unicode-delimited identifier: U&"..." [UESCAPE '<char>']
    if (
      (ch === "U" || ch === "u") &&
      next === "&" &&
      sql[i + 2] === '"' &&
      (i === 0 || !IDENT_CONT_RE.test(sql[i - 1]))
    ) {
      if (!currentStartLine) currentStartLine = line;
      seenAnySqlToken = true;
      if (
        currentText.length > 0 &&
        IDENT_CONT_RE.test(currentText[currentText.length - 1])
      ) {
        appendAll(" ");
      }
      const bodyStart = i + 3;
      let newlines = "";
      i += 3;
      while (i < len) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          i += 2;
        } else if (sql[i] === '"') {
          i += 1;
          break;
        } else {
          if (sql[i] === "\n") {
            newlines += "\n";
            line += 1;
          }
          i += 1;
        }
      }
      const bodyEnd = i > bodyStart && sql[i - 1] === '"' ? i - 1 : i;
      const uesc = consumeOptionalUescape(sql, i);
      i = uesc.endPos;
      line += uesc.lineDelta;
      newlines += uesc.newlines;
      const decoded = decodePgUnicodeBody(
        sql.slice(bodyStart, bodyEnd),
        '"',
        uesc.escapeChar,
      );
      const canonicalIdent =
        decoded.length > 0 ? `"${decoded.replace(/"/g, '""')}"` : '"_"';
      appendAll(`${canonicalIdent}${newlines}`);
      if (i < len && IDENT_CONT_RE.test(sql[i])) {
        appendAll(" ");
      }
      continue;
    }

    // PostgreSQL Unicode string literal: U&'...' [UESCAPE '<char>']
    if (
      (ch === "U" || ch === "u") &&
      next === "&" &&
      sql[i + 2] === "'" &&
      (i === 0 || !IDENT_CONT_RE.test(sql[i - 1]))
    ) {
      if (!currentStartLine) currentStartLine = line;
      seenAnySqlToken = true;
      if (
        currentText.length > 0 &&
        IDENT_CONT_RE.test(currentText[currentText.length - 1])
      ) {
        appendAll(" ");
      }
      const litStart = i;
      const bodyStart = i + 3;
      let newlines = "";
      i += 3;
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (sql[i] === "'") {
          i += 1;
          break;
        } else {
          if (sql[i] === "\n") {
            newlines += "\n";
            line += 1;
          }
          i += 1;
        }
      }
      const bodyEnd = i > bodyStart && sql[i - 1] === "'" ? i - 1 : i;
      const cont = consumeSqlStringContinuations(sql, i, "unicode");
      i = cont.endPos;
      line += cont.lineDelta;
      newlines += cont.newlines;
      const uesc = consumeOptionalUescape(sql, i);
      i = uesc.endPos;
      line += uesc.lineDelta;
      newlines += uesc.newlines;
      const lit = sql.slice(litStart, i);
      const combinedBody =
        sql.slice(bodyStart, bodyEnd) + cont.extraBodies.join("");
      const decoded = decodePgUnicodeBody(combinedBody, "'", uesc.escapeChar);
      const litIdx = currentLiterals.length;
      currentLiterals.push({
        kind: "unicode",
        value: decoded,
        raw: lit,
      });
      const token = `'\0${litIdx}\0'`;
      const rawOut =
        cont.chunkCount > 0
          ? `'${decoded.replace(/'/g, "''")}'${newlines}`
          : lit;
      currentText += `''${newlines}`;
      currentRawText += rawOut;
      currentRawNoDollarText += rawOut;
      currentIndexedText += `${token}${newlines}`;
      currentIndexedNoDollarText += `${token}${newlines}`;
      if (i < len && IDENT_CONT_RE.test(sql[i])) {
        appendAll(" ");
      }
      continue;
    }

    // PostgreSQL escape string literal: E'...' or e'...'
    // Must not be preceded by an identifier character (including Unicode).
    if (
      (ch === "E" || ch === "e") &&
      next === "'" &&
      (i === 0 || !IDENT_CONT_RE.test(sql[i - 1]))
    ) {
      if (!currentStartLine) currentStartLine = line;
      seenAnySqlToken = true;
      const litStart = i;
      const bodyStart = i + 2;
      let newlines = "";
      i += 2;
      while (i < len) {
        if (sql[i] === "\\") {
          if (i + 1 < len) {
            if (sql[i + 1] === "\n") {
              newlines += "\n";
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
            newlines += "\n";
            line += 1;
          }
          i += 1;
        }
      }
      const bodyEnd = i > bodyStart && sql[i - 1] === "'" ? i - 1 : i;
      const cont = consumeSqlStringContinuations(sql, i, "escape");
      i = cont.endPos;
      line += cont.lineDelta;
      newlines += cont.newlines;
      const lit = sql.slice(litStart, i);
      const decoded = [sql.slice(bodyStart, bodyEnd), ...cont.extraBodies]
        .map((chunkBody) => decodeEscapeStringBody(chunkBody))
        .join("");
      const litIdx = currentLiterals.length;
      currentLiterals.push({
        kind: "escape",
        value: decoded,
        raw: lit,
      });
      const token = `'\0${litIdx}\0'`;
      const rawOut =
        cont.chunkCount > 0
          ? `'${decoded.replace(/'/g, "''")}'${newlines}`
          : lit;
      currentText += `''${newlines}`;
      currentRawText += rawOut;
      currentRawNoDollarText += rawOut;
      currentIndexedText += `${token}${newlines}`;
      currentIndexedNoDollarText += `${token}${newlines}`;
      if (i < len && IDENT_CONT_RE.test(sql[i])) {
        appendAll(" ");
      }
      continue;
    }

    // Single-quoted string literal: '...' (standard_conforming_strings)
    if (ch === "'") {
      if (!currentStartLine) currentStartLine = line;
      seenAnySqlToken = true;
      // Separate keyword immediately preceding `'...'` (e.g. `VALUE'new'`,
      // `DEFAULT'x'`, `WHERE'a\'`) while leaving `B'101'`, `X'ff'`, `N'str'` intact.
      if (
        currentText.length > 0 &&
        IDENT_CONT_RE.test(currentText[currentText.length - 1])
      ) {
        const prevChar = currentText[currentText.length - 1];
        const prevPrevChar =
          currentText.length >= 2 ? currentText[currentText.length - 2] : "";
        const isTypedStrPrefix =
          /^[BbXxNn]$/.test(prevChar) &&
          (!prevPrevChar || !IDENT_CONT_RE.test(prevPrevChar));
        if (!isTypedStrPrefix) {
          appendAll(" ");
        }
      }
      const litStart = i;
      const bodyStart = i + 1;
      let newlines = "";
      i += 1;
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (sql[i] === "'") {
          i += 1;
          break;
        } else {
          if (sql[i] === "\n") {
            newlines += "\n";
            line += 1;
          }
          i += 1;
        }
      }
      const bodyEnd = i > bodyStart && sql[i - 1] === "'" ? i - 1 : i;
      const cont = consumeSqlStringContinuations(sql, i, "single");
      i = cont.endPos;
      line += cont.lineDelta;
      newlines += cont.newlines;
      const lit = sql.slice(litStart, i);
      const decoded = [sql.slice(bodyStart, bodyEnd), ...cont.extraBodies]
        .map((chunkBody) => chunkBody.replace(/''/g, "'"))
        .join("");
      const litIdx = currentLiterals.length;
      currentLiterals.push({
        kind: "single",
        value: decoded,
        raw: lit,
      });
      const token = `'\0${litIdx}\0'`;
      const rawOut =
        cont.chunkCount > 0
          ? `'${decoded.replace(/'/g, "''")}'${newlines}`
          : lit;
      currentText += `''${newlines}`;
      currentRawText += rawOut;
      currentRawNoDollarText += rawOut;
      currentIndexedText += `${token}${newlines}`;
      currentIndexedNoDollarText += `${token}${newlines}`;
      if (i < len && IDENT_CONT_RE.test(sql[i])) {
        appendAll(" ");
      }
      continue;
    }

    // Dollar-quoted string literal: $$...$$ or $tag$...$tag$
    // Must not be preceded by an identifier character (including non-ASCII Unicode,
    // e.g. `SELECT 1 AS 列$$; DROP TABLE t;`).
    if (ch === "$" && (i === 0 || !IDENT_CONT_RE.test(sql[i - 1]))) {
      const tagMatch = DOLLAR_TAG_RE.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        if (!currentStartLine) currentStartLine = line;
        seenAnySqlToken = true;
        const litStart = i;
        const bodyStart = i + tag.length;
        i += tag.length;
        const closeIdx = sql.indexOf(tag, i);
        const bodyEnd = closeIdx === -1 ? len : closeIdx;
        const endIdx = closeIdx === -1 ? len : closeIdx + tag.length;
        let newlines = "";
        while (i < endIdx) {
          if (sql[i] === "\n") {
            newlines += "\n";
            line += 1;
          }
          i += 1;
        }
        const lit = sql.slice(litStart, i);
        const litIdx = currentLiterals.length;
        currentLiterals.push({
          kind: "dollar",
          value: sql.slice(bodyStart, bodyEnd),
          raw: lit,
        });
        const token = `'\0${litIdx}\0'`;
        currentText += `''${newlines}`;
        currentRawText += lit;
        currentRawNoDollarText += `''${newlines}`;
        currentIndexedText += `${token}${newlines}`;
        currentIndexedNoDollarText += `''${newlines}`;
        if (i < len && IDENT_CONT_RE.test(sql[i])) {
          appendAll(" ");
        }
        continue;
      }
    }

    // Double-quoted identifier: "..."
    if (ch === '"') {
      if (!currentStartLine) currentStartLine = line;
      seenAnySqlToken = true;
      // Insert a token-boundary space when a keyword/identifier directly abuts
      // a double-quoted identifier (e.g. `ALTER TABLE"t"DROP COLUMN"x"`).
      if (
        currentText.length > 0 &&
        IDENT_CONT_RE.test(currentText[currentText.length - 1])
      ) {
        appendAll(" ");
      }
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
      appendAll(ident);
      if (i < len && IDENT_CONT_RE.test(sql[i])) {
        appendAll(" ");
      }
      continue;
    }

    // Statement terminator
    if (ch === ";") {
      flushStatement();
      i += 1;
      continue;
    }

    if (ch === "\n") {
      if (currentText) {
        appendAll("\n");
      }
      line += 1;
      i += 1;
      continue;
    }

    if (!/\s/.test(ch)) {
      if (!currentStartLine) currentStartLine = line;
      seenAnySqlToken = true;
    }
    if (currentText || !/\s/.test(ch)) {
      appendAll(ch);
    }
    i += 1;
  }

  flushStatement();
  return { fileAllows, statements };
}

/**
 * Split comma-separated clauses at parenthesis depth 0 and square-bracket
 * depth 0 (outside double quotes).
 * @param {string} body
 * @returns {string[]}
 */
function splitTopLevelCommas(body) {
  const parts = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let start = 0;
  let inDoubleQuote = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '"') {
      if (inDoubleQuote && body[i + 1] === '"') {
        i += 1;
      } else {
        inDoubleQuote = !inDoubleQuote;
      }
    } else if (!inDoubleQuote) {
      if (ch === "(") parenDepth += 1;
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      else if (ch === "[") bracketDepth += 1;
      else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
      else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
        parts.push(body.slice(start, i));
        start = i + 1;
      }
    }
  }
  parts.push(body.slice(start));
  return parts;
}

/**
 * Replace double-quoted identifiers with `"_"` so keyword regexes never match
 * quoted column/constraint names such as `"check"`, `"references"`, `"ALTER TABLE"`,
 * or `"not valid"`.
 * @param {string} text
 * @returns {string}
 */
function maskQuotedIdentifiers(text) {
  return text.replace(/"(?:""|[^"])*"/g, '"_"');
}

/**
 * Return a copy of `text` with parenthesized groups at depth > 0 replaced by
 * spaces, preserving top-level (depth 0) keywords and identifiers.
 * @param {string} text
 * @returns {string}
 */
function stripParenthesizedContent(text) {
  let out = "";
  let depth = 0;
  let inDoubleQuote = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      if (depth === 0) out += ch;
      if (inDoubleQuote && text[i + 1] === '"') {
        if (depth === 0) out += '"';
        i += 1;
      } else {
        inDoubleQuote = !inDoubleQuote;
      }
    } else if (!inDoubleQuote) {
      if (ch === "(") {
        if (depth === 0) out += " ";
        depth += 1;
      } else if (ch === ")") {
        if (depth > 0) depth -= 1;
      } else if (depth === 0) {
        out += ch;
      }
    } else if (depth === 0) {
      out += ch;
    }
  }
  return out;
}

const TIMEOUT_SETTINGS = new Set([
  "lock_timeout",
  "statement_timeout",
  "idle_in_transaction_session_timeout",
]);

const TIMEOUT_NEXT_SMALLER_UNIT = {
  d: { factor: 24, nextUnitMs: 60 * 60 * 1000 },
  h: { factor: 60, nextUnitMs: 60 * 1000 },
  min: { factor: 60, nextUnitMs: 1000 },
  s: { factor: 1000, nextUnitMs: 1 },
};

const SET_TIMEOUT_STMT_RE = new RegExp(
  `^SET\\s+(?:(SESSION|LOCAL)\\s+)?(${IDENT_PART})\\s*(?:=|TO)\\s*([\\s\\S]+?)\\s*$`,
  "i",
);

const SET_SCHEMA_STMT_RE =
  /^SET\s+(?:(SESSION|LOCAL)\s+)?SCHEMA\s+([\s\S]+?)\s*$/i;

const RESET_STMT_RE = new RegExp(`^RESET\\s+(ALL|${IDENT_PART})\\s*$`, "i");

/**
 * IEEE-754 round-half-to-even (`rint()` under default `FE_TONEAREST`).
 * @param {number} n
 * @returns {number}
 */
function rintEven(n) {
  const fl = Math.floor(n);
  const diff = n - fl;
  if (diff > 0.5) return fl + 1;
  if (diff < 0.5) return fl;
  return fl % 2 === 0 ? fl : fl + 1;
}

/**
 * Classify a decoded PostgreSQL timeout duration string (e.g. `"0"`, `"500us"`,
 * `"999us"`, `"0.5001ms"`, `"0.001min"`, `"5s"`).
 * Matches PostgreSQL 16 `parse_int` / `convert_to_base_unit` (`guc.c`):
 * - Unitless fractional/exponent values are rejected (`"invalid"`).
 * - Values with a unit larger than `us` are first rounded via `rint()` to the
 *   nearest integer in the next smaller unit (`d->h`, `h->min`, `min->s`,
 *   `s->ms`, `ms->us`), then converted to base unit `ms` and rounded via
 *   `rint()` (round-half-to-even).
 * - `us` rounds to integer microseconds, then `rint(us / 1000)` ms.
 *
 * @param {string} unquoted
 * @returns {"positive" | "zero" | "invalid"}
 */
function classifyTimeoutValue(unquoted) {
  const trimmed = unquoted.trim();
  const numMatch =
    /^([+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)\s*(us|ms|s|min|h|d)?$/i.exec(
      trimmed,
    );
  if (!numMatch) return "invalid";
  const rawNum = numMatch[1];
  const rawUnit = numMatch[2];
  if (!rawUnit && /[.eE]/.test(rawNum)) return "invalid";

  const value = Number(rawNum);
  if (!Number.isFinite(value) || value < 0) return "invalid";

  let ms;
  if (!rawUnit) {
    ms = value;
  } else {
    const unit = rawUnit.toLowerCase();
    if (unit === "us") {
      ms = rintEven(value) / 1000;
    } else if (unit === "ms") {
      ms = rintEven(value * 1000) / 1000;
    } else {
      const next = TIMEOUT_NEXT_SMALLER_UNIT[unit];
      if (!next) return "invalid";
      ms = rintEven(value * next.factor) * next.nextUnitMs;
    }
  }
  const roundedMs = rintEven(ms);
  if (!Number.isFinite(roundedMs) || roundedMs > 2147483647) return "invalid";
  if (roundedMs < 1) return "zero";
  return "positive";
}

/**
 * Parse a `SET [SESSION|LOCAL] (lock_timeout|statement_timeout|idle_in_transaction_session_timeout)`
 * statement BEFORE string literals are masked.
 * Supports quoted/uppercase GUC names (`SET "LOCK_TIMEOUT" = ...`), single-quoted,
 * escape (`E'...'`), Unicode (`U&'...'`), and dollar-quoted (`$$...$$`) values.
 *
 * @param {string} rawText
 * @returns {null | { scope: "SESSION" | "LOCAL", setting: string, kind: "positive" | "zero" | "default" | "invalid", rawValue: string }}
 */
function parseTimeoutSetStatement(rawText) {
  const match = SET_TIMEOUT_STMT_RE.exec(rawText);
  if (!match) return null;
  const scope = match[1] ? match[1].toUpperCase() : "SESSION";
  const setting = normalizeGucName(match[2]);
  if (!TIMEOUT_SETTINGS.has(setting)) return null;
  const rawValue = match[3].trim();

  if (/^DEFAULT$/i.test(rawValue)) {
    return { scope, setting, kind: "default", rawValue };
  }

  const decoded = decodeSqlStringLiteral(rawValue);
  const unquoted = (decoded !== null ? decoded : rawValue).trim();
  const kind = classifyTimeoutValue(unquoted);
  return { scope, setting, kind, rawValue };
}

/**
 * Split a `SET search_path` raw value list on top-level commas outside quotes
 * and dollar-quoted strings.
 * @param {string} raw
 * @returns {string[]}
 */
function splitRawSetValueList(raw) {
  const parts = [];
  let start = 0;
  let i = 0;
  const len = raw.length;
  while (i < len) {
    const ch = raw[i];
    if (ch === '"') {
      i += 1;
      while (i < len) {
        if (raw[i] === '"' && raw[i + 1] === '"') i += 2;
        else if (raw[i] === '"') {
          i += 1;
          break;
        } else i += 1;
      }
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < len) {
        if (raw[i] === "'" && raw[i + 1] === "'") i += 2;
        else if (raw[i] === "'") {
          i += 1;
          break;
        } else i += 1;
      }
      continue;
    }
    if ((ch === "E" || ch === "e") && raw[i + 1] === "'") {
      i += 2;
      while (i < len) {
        if (raw[i] === "\\" && i + 1 < len) i += 2;
        else if (raw[i] === "'" && raw[i + 1] === "'") i += 2;
        else if (raw[i] === "'") {
          i += 1;
          break;
        } else i += 1;
      }
      continue;
    }
    if ((ch === "U" || ch === "u") && raw[i + 1] === "&" && raw[i + 2] === "'") {
      i += 3;
      while (i < len) {
        if (raw[i] === "'" && raw[i + 1] === "'") i += 2;
        else if (raw[i] === "'") {
          i += 1;
          break;
        } else i += 1;
      }
      const uesc = consumeOptionalUescape(raw, i);
      i = uesc.endPos;
      continue;
    }
    if (ch === "$") {
      const tagMatch = DOLLAR_TAG_RE.exec(raw.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const closeIdx = raw.indexOf(tag, i + tag.length);
        i = closeIdx === -1 ? len : closeIdx + tag.length;
        continue;
      }
    }
    if (ch === ",") {
      parts.push(raw.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  parts.push(raw.slice(start));
  return parts;
}

/**
 * Parse a PostgreSQL `search_path` GUC string (e.g. `"staging, public"`,
 * `'"$user", public'`, `""`) into `{ defaultSchema, pgTempFirst }`.
 * Returns `defaultSchema = null` when the first schema is empty, dynamic
 * (`$user`), or cannot be parsed unambiguously. Conservatively sets
 * `pgTempFirst = false` whenever `search_path` is empty or unparseable.
 *
 * @param {string} searchPathStr
 * @returns {{ defaultSchema: string | null, pgTempFirst: boolean }}
 */
function parseSearchPathString(searchPathStr) {
  const trimmed = searchPathStr.trim();
  if (!trimmed) {
    return { defaultSchema: null, pgTempFirst: false };
  }
  const rawItems = splitTopLevelCommas(trimmed);
  /** @type {string[]} */
  const schemas = [];
  for (const rawItem of rawItems) {
    const item = rawItem.trim();
    if (!item) continue;
    if (item.startsWith('"') && item.endsWith('"') && item.length >= 2) {
      schemas.push(normalizeIdentPart(item));
    } else if (new RegExp(`^${UNQUOTED_IDENT}$`).test(item)) {
      schemas.push(foldPgUnquotedIdent(item));
    } else {
      return { defaultSchema: null, pgTempFirst: false };
    }
  }
  if (schemas.length === 0) {
    return { defaultSchema: null, pgTempFirst: false };
  }
  const pgTempIdx = schemas.findIndex(
    (s) => s === "pg_temp" || /^pg_temp_\d+$/.test(s),
  );
  const pgTempFirst = pgTempIdx === -1 || pgTempIdx === 0;
  const first = schemas[0];
  if (!first || first === "$user") {
    return { defaultSchema: null, pgTempFirst };
  }
  return { defaultSchema: first, pgTempFirst };
}

/**
 * Parse a `SET [SESSION|LOCAL] search_path (=|TO) ...` or
 * `SET [SESSION|LOCAL] SCHEMA '<schema>'` statement.
 *
 * @param {string} rawText
 * @returns {null | { scope: "SESSION" | "LOCAL", defaultSchema: string | null, pgTempFirst: boolean }}
 */
function parseSearchPathSetStatement(rawText) {
  const schemaMatch = SET_SCHEMA_STMT_RE.exec(rawText);
  if (schemaMatch) {
    const rawSchemaVal = schemaMatch[2].trim();
    if (!/^(?:=|TO\b)/i.test(rawSchemaVal)) {
      const scope = schemaMatch[1] ? schemaMatch[1].toUpperCase() : "SESSION";
      const decoded = decodeSqlStringLiteral(rawSchemaVal);
      if (decoded !== null) {
        const parsed = parseSearchPathString(decoded);
        return { scope, ...parsed };
      }
      return { scope, defaultSchema: null, pgTempFirst: false };
    }
  }

  const match = SET_TIMEOUT_STMT_RE.exec(rawText);
  if (!match) return null;
  const setting = normalizeGucName(match[2]);
  if (setting !== "search_path") return null;
  const scope = match[1] ? match[1].toUpperCase() : "SESSION";
  const rawValue = match[3].trim();

  if (/^DEFAULT$/i.test(rawValue)) {
    return { scope, defaultSchema: "public", pgTempFirst: true };
  }

  const items = splitRawSetValueList(rawValue);
  if (items.length === 1) {
    const decoded = decodeSqlStringLiteral(items[0]);
    if (decoded !== null) {
      const parsed = parseSearchPathString(decoded);
      return { scope, ...parsed };
    }
  }

  // Multi-item `SET search_path = item1, item2, ...`: per PostgreSQL
  // `flatten_set_variable_args` (`GUC_LIST_INPUT | GUC_LIST_QUOTE`), each
  // string literal is a single exact-case schema name (not comma-split or
  // case-folded), while unquoted identifiers are ASCII-folded.
  /** @type {string[]} */
  const schemas = [];
  for (const rawItem of items) {
    const t = rawItem.trim();
    if (!t) continue;
    const decoded = decodeSqlStringLiteral(t);
    if (decoded !== null) {
      schemas.push(decoded);
    } else if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
      schemas.push(normalizeIdentPart(t));
    } else if (new RegExp(`^${UNQUOTED_IDENT}$`).test(t)) {
      schemas.push(foldPgUnquotedIdent(t));
    } else {
      return { scope, defaultSchema: null, pgTempFirst: false };
    }
  }
  if (schemas.length === 0) {
    return { scope, defaultSchema: null, pgTempFirst: false };
  }
  const pgTempIdx = schemas.findIndex(
    (s) => s === "pg_temp" || /^pg_temp_\d+$/.test(s),
  );
  const pgTempFirst = pgTempIdx === -1 || pgTempIdx === 0;
  const first = schemas[0];
  if (!first || first === "$user") {
    return { scope, defaultSchema: null, pgTempFirst };
  }
  return { scope, defaultSchema: first, pgTempFirst };
}

const PG_TYPE_TAIL_RE = new RegExp(
  `^(?:(?:${IDENT_PART}\\s*\\.\\s*)?${IDENT_PART}|(?:character\\s+varying|double\\s+precision|bit\\s+varying|(?:timestamp|time)(?:\\s*\\(\\s*\\d+\\s*\\))?\\s+(?:with|without)\\s+time\\s+zone))(?:\\s*\\(\\s*\\d+(?:\\s*,\\s*\\d+)?\\s*\\))?(?:\\s*(?:\\[\\s*\\d*\\s*\\])+|\\s+ARRAY)?$`,
  "i",
);

/**
 * Unwrap outer parentheses, whole-expression `CAST(<expr> AS <type>)`, and
 * trailing `::<type>` casts ONLY when the suffix after `::` is strictly a valid
 * PostgreSQL type name (never stripping binary operators such as `'1'::text || 'us'`).
 *
 * @param {string} expr
 * @returns {string}
 */
function unwrapParensAndCasts(expr) {
  let current = unwrapOuterParens(expr);
  while (current) {
    const castStart = /^CAST\s*\(/i.exec(current);
    if (castStart) {
      const openIdx = castStart[0].length - 1;
      if (findMatchingParen(current, openIdx) === current.length - 1) {
        const innerBody = current.slice(openIdx + 1, -1);
        const asIdx = findTopLevelAsKeyword(innerBody);
        if (asIdx !== -1) {
          current = unwrapOuterParens(innerBody.slice(0, asIdx));
          continue;
        }
      }
    }
    const castOpIdx = findLastTopLevelDoubleColon(current);
    if (castOpIdx !== -1) {
      const typeTail = current.slice(castOpIdx + 2).trim();
      if (PG_TYPE_TAIL_RE.test(typeTail)) {
        current = unwrapOuterParens(current.slice(0, castOpIdx));
        continue;
      }
    }
    break;
  }
  return current;
}

/**
 * Unwrap outer parentheses and trailing `::type` / `CAST(... AS ...)` casts
 * from an indexed SQL argument expression and classify it as a decoded string
 * literal, `NULL`, boolean constant, or unknown dynamic expression.
 *
 * @param {string} expr
 * @param {Array<{ value: string }>} literals
 * @returns {{ kind: "literal", value: string } | { kind: "null" } | { kind: "bool", value: boolean } | { kind: "unknown", raw: string }}
 */
function parseIndexedArgValue(expr, literals) {
  const current = unwrapParensAndCasts(expr);

  const litMatch = /^'\0(\d+)\0'$/.exec(current);
  if (litMatch) {
    return { kind: "literal", value: literals[Number(litMatch[1])]?.value ?? "" };
  }
  if (/^NULL$/i.test(current)) {
    return { kind: "null" };
  }
  if (/^(?:TRUE|FALSE)$/i.test(current)) {
    return { kind: "bool", value: current.toLowerCase() === "true" };
  }
  return { kind: "unknown", raw: current };
}

/**
 * Parse a single matched `set_config(setting, value, is_local)` argument list.
 * @param {string} argSlice
 * @param {Array<{ value: string }>} literals
 */
function parseSetConfigArgs(argSlice, literals) {
  const args = splitTopLevelCommas(argSlice);
  if (args.length !== 3) return null;
  const settingArg = parseIndexedArgValue(args[0], literals);
  const valueArg = parseIndexedArgValue(args[1], literals);
  const isLocalArg = parseIndexedArgValue(args[2], literals);
  const setting =
    settingArg.kind === "literal"
      ? foldPgUnquotedIdent(settingArg.value.trim())
      : null;
  /** @type {"SESSION" | "LOCAL" | "UNKNOWN"} */
  let scope = "UNKNOWN";
  if (isLocalArg.kind === "bool") {
    scope = isLocalArg.value ? "LOCAL" : "SESSION";
  } else if (isLocalArg.kind === "literal") {
    const v = isLocalArg.value.trim().toLowerCase();
    if (
      v === "true" ||
      v === "t" ||
      v === "on" ||
      v === "1" ||
      v === "yes" ||
      v === "y"
    ) {
      scope = "LOCAL";
    } else if (
      v === "false" ||
      v === "f" ||
      v === "off" ||
      v === "0" ||
      v === "no" ||
      v === "n"
    ) {
      scope = "SESSION";
    }
  }
  return { setting, valueArg, scope };
}

/**
 * Extract `[pg_catalog.]set_config(setting, value, is_local)` calls recursively
 * in inner-to-outer evaluation order (matching PostgreSQL's argument evaluation
 * order), scanning strictly outside double-quoted identifiers.
 *
 * @param {string} indexedText
 * @param {Array<{ value: string }>} literals
 * @returns {Array<{ setting: string | null, valueArg: ReturnType<typeof parseIndexedArgValue>, scope: "SESSION" | "LOCAL" | "UNKNOWN" }>}
 */
function extractSetConfigCalls(indexedText, literals) {
  const calls = [];
  const len = indexedText.length;
  const callRe =
    /^(?:(?:pg_catalog|"pg_catalog")\s*\.\s*)?(?:set_config|"set_config")\s*\(/i;
  let i = 0;
  let inDoubleQuote = false;

  while (i < len) {
    const ch = indexedText[i];
    if (ch === '"') {
      if (!inDoubleQuote && (i === 0 || !IDENT_CONT_RE.test(indexedText[i - 1]))) {
        const m = callRe.exec(indexedText.slice(i));
        if (m) {
          const openIdx = i + m[0].length - 1;
          const closeIdx = findMatchingParen(indexedText, openIdx);
          if (closeIdx !== -1) {
            const innerSlice = indexedText.slice(openIdx + 1, closeIdx);
            calls.push(...extractSetConfigCalls(innerSlice, literals));
            const parsed = parseSetConfigArgs(innerSlice, literals);
            if (parsed) calls.push(parsed);
            i = closeIdx + 1;
            continue;
          }
        }
      }
      if (inDoubleQuote && indexedText[i + 1] === '"') {
        i += 2;
        continue;
      }
      inDoubleQuote = !inDoubleQuote;
      i += 1;
      continue;
    }

    if (
      !inDoubleQuote &&
      (ch === "P" || ch === "p" || ch === "S" || ch === "s") &&
      (i === 0 || !IDENT_CONT_RE.test(indexedText[i - 1]))
    ) {
      const m = callRe.exec(indexedText.slice(i));
      if (m) {
        const openIdx = i + m[0].length - 1;
        const closeIdx = findMatchingParen(indexedText, openIdx);
        if (closeIdx !== -1) {
          const innerSlice = indexedText.slice(openIdx + 1, closeIdx);
          calls.push(...extractSetConfigCalls(innerSlice, literals));
          const parsed = parseSetConfigArgs(innerSlice, literals);
          if (parsed) calls.push(parsed);
          i = closeIdx + 1;
          continue;
        }
      }
    }
    i += 1;
  }
  return calls;
}

const SET_CONFIG_CALL_PREFIX_RE =
  /^(?:(?:pg_catalog|"pg_catalog")\s*\.\s*)?(?:set_config|"set_config")\s*\(/i;

const SET_CONFIG_CLAUSE_KEYWORDS = new Set([
  "FROM",
  "WHERE",
  "HAVING",
  "JOIN",
  "LIMIT",
  "OFFSET",
  "GROUP",
  "ORDER",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "FETCH",
  "FILTER",
  "WINDOW",
  "FOR",
  "INTO",
]);

const SET_CONFIG_ALIAS_RE = new RegExp(`^(?:(AS)\\s+)?(${IDENT_PART})$`, "i");
const SET_CONFIG_INTO_TAIL_RE = new RegExp(
  `^(?:STRICT\\s+)?${IDENT_PART}(?:\\s*,\\s*${IDENT_PART})*$`,
  "i",
);

/**
 * Determine whether a statement is strictly a bare unconditional single-row
 * `SELECT`/`PERFORM` target list consisting solely of direct constant-argument
 * `[pg_catalog.]set_config(...)` calls (with optional column aliases and
 * optional PL/pgSQL `INTO [STRICT] var`). Rejects SRFs (`unnest`,
 * `generate_series`), `FROM`/`WHERE`/`LIMIT`, `CASE`/`COALESCE`, and any
 * enclosing expressions so only guaranteed single-row calls grant positive
 * `lock_timeout` protection.
 *
 * @param {string} indexedText
 * @param {Array<{ value: string }>} literals
 * @returns {boolean}
 */
function isUnconditionalSingleRowSetConfigStmt(indexedText, literals) {
  const headerMatch = /^(?:SELECT|PERFORM)\s+([\s\S]+)$/i.exec(
    indexedText.trim(),
  );
  if (!headerMatch) return false;
  let targetList = headerMatch[1].trim();
  const intoPos = findTopLevelPlpgsqlKeyword(targetList, 0, /^INTO\b/i);
  if (intoPos) {
    const intoTail = targetList.slice(intoPos.endIndex).trim();
    if (!SET_CONFIG_INTO_TAIL_RE.test(intoTail)) return false;
    targetList = targetList.slice(0, intoPos.index).trim();
  }
  if (!targetList) return false;

  const items = splitTopLevelCommas(targetList);
  if (items.length === 0) return false;

  for (const rawItem of items) {
    const item = rawItem.trim();
    const callMatch = SET_CONFIG_CALL_PREFIX_RE.exec(item);
    if (!callMatch) return false;
    const openIdx = callMatch[0].length - 1;
    const closeIdx = findMatchingParen(item, openIdx);
    if (closeIdx === -1) return false;

    const tail = item.slice(closeIdx + 1).trim();
    if (tail) {
      const aliasMatch = SET_CONFIG_ALIAS_RE.exec(tail);
      if (!aliasMatch) return false;
      if (
        !aliasMatch[1] &&
        !aliasMatch[2].startsWith('"') &&
        SET_CONFIG_CLAUSE_KEYWORDS.has(aliasMatch[2].toUpperCase())
      ) {
        return false;
      }
    }

    const args = splitTopLevelCommas(item.slice(openIdx + 1, closeIdx));
    if (args.length !== 3) return false;
    for (const arg of args) {
      if (parseIndexedArgValue(arg, literals).kind === "unknown") return false;
    }
  }

  return true;
}

/**
 * Find all referenced table identifiers in `CREATE TABLE ... REFERENCES <parent>`
 * outside double-quoted identifiers.
 * @param {string} text
 * @returns {Array<{ raw: string, display: string }>}
 */
function extractCreateTableReferencedTables(text) {
  const refs = [];
  const len = text.length;
  let i = 0;
  let inDoubleQuote = false;
  const refPrefixRe = new RegExp(`^REFERENCES\\b\\s+(${TABLE_IDENT})`, "i");

  while (i < len) {
    const ch = text[i];
    if (ch === '"') {
      if (inDoubleQuote && text[i + 1] === '"') {
        i += 2;
        continue;
      }
      inDoubleQuote = !inDoubleQuote;
      i += 1;
      continue;
    }
    if (
      !inDoubleQuote &&
      (ch === "R" || ch === "r") &&
      (i === 0 || !IDENT_CONT_RE.test(text[i - 1]))
    ) {
      const m = refPrefixRe.exec(text.slice(i));
      if (m?.[1]) {
        refs.push({
          raw: m[1],
          display: normalizeTableName(m[1]),
        });
        i += m[0].length;
        continue;
      }
    }
    i += 1;
  }
  return refs;
}

/**
 * Extract the `DEFAULT <expr>` expression from an `ADD [COLUMN]` or column
 * definition clause (string literals masked as `''` or `'\0<idx>\0'`).
 * Tracks parenthesis `()`, square-bracket `[]`, and `CASE ... END` nesting so
 * `ARRAY[1, random()]` and `CASE WHEN ... THEN NULL ELSE random() END` are
 * captured in full without prematurely stopping at inner keywords.
 *
 * @param {string} clause
 * @returns {string | null}
 */
function extractDefaultExpression(clause) {
  const len = clause.length;
  let i = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let inDoubleQuote = false;
  let defaultStart = -1;

  while (i < len) {
    const ch = clause[i];
    if (ch === '"') {
      if (inDoubleQuote && clause[i + 1] === '"') {
        i += 2;
        continue;
      }
      inDoubleQuote = !inDoubleQuote;
      i += 1;
      continue;
    }
    if (!inDoubleQuote) {
      if (ch === "(") parenDepth += 1;
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      else if (ch === "[") bracketDepth += 1;
      else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
      else if (
        parenDepth === 0 &&
        bracketDepth === 0 &&
        (ch === "D" || ch === "d") &&
        (i === 0 || !IDENT_CONT_RE.test(clause[i - 1])) &&
        /^DEFAULT\b/i.test(clause.slice(i))
      ) {
        // Ignore `GENERATED BY DEFAULT AS IDENTITY`
        const before = maskQuotedIdentifiers(clause.slice(0, i));
        if (!/\bBY\s*$/i.test(before)) {
          defaultStart = i + "DEFAULT".length;
          break;
        }
      }
    }
    i += 1;
  }

  if (defaultStart === -1) return null;

  const stopRe =
    /^(?:NOT\s+NULL|NULL|CONSTRAINT|CHECK|UNIQUE|PRIMARY\s+KEY|REFERENCES|DEFERRABLE|NOT\s+DEFERRABLE|INITIALLY|GENERATED|COLLATE)\b/i;

  let j = defaultStart;
  parenDepth = 0;
  bracketDepth = 0;
  let caseDepth = 0;
  inDoubleQuote = false;
  while (j < len && /\s/.test(clause[j])) j += 1;
  const exprStart = j;

  // If the default expression itself begins with `NULL`, consume `NULL` before
  // entering the stop-keyword scan so `DEFAULT NULL::text NOT NULL` captures
  // `NULL::text` instead of stopping immediately at `NULL`.
  if (
    /^NULL\b/i.test(clause.slice(j)) &&
    (j + 4 >= len || !IDENT_CONT_RE.test(clause[j + 4]))
  ) {
    j += 4;
  }

  while (j < len) {
    const ch = clause[j];
    if (ch === '"') {
      if (inDoubleQuote && clause[j + 1] === '"') {
        j += 2;
        continue;
      }
      inDoubleQuote = !inDoubleQuote;
      j += 1;
      continue;
    }
    if (!inDoubleQuote) {
      if (ch === "(") {
        parenDepth += 1;
        j += 1;
        continue;
      }
      if (ch === ")" && parenDepth > 0) {
        parenDepth -= 1;
        j += 1;
        continue;
      }
      if (ch === "[") {
        bracketDepth += 1;
        j += 1;
        continue;
      }
      if (ch === "]" && bracketDepth > 0) {
        bracketDepth -= 1;
        j += 1;
        continue;
      }

      const atWordStart = j === 0 || !IDENT_CONT_RE.test(clause[j - 1]);
      if (atWordStart) {
        if (
          (ch === "C" || ch === "c") &&
          /^CASE\b/i.test(clause.slice(j)) &&
          (j + 4 >= len || !IDENT_CONT_RE.test(clause[j + 4]))
        ) {
          caseDepth += 1;
          j += 4;
          continue;
        }
        if (
          (ch === "E" || ch === "e") &&
          caseDepth > 0 &&
          /^END\b/i.test(clause.slice(j)) &&
          (j + 3 >= len || !IDENT_CONT_RE.test(clause[j + 3]))
        ) {
          caseDepth -= 1;
          j += 3;
          continue;
        }
        if (
          parenDepth === 0 &&
          bracketDepth === 0 &&
          caseDepth === 0 &&
          j > exprStart &&
          stopRe.test(clause.slice(j))
        ) {
          break;
        }
      }
    }
    j += 1;
  }

  return clause.slice(exprStart, j).trim();
}

/**
 * Unwrap outer matching parentheses from a SQL expression.
 * @param {string} expr
 * @returns {string}
 */
function unwrapOuterParens(expr) {
  let current = expr.trim();
  while (current.startsWith("(") && current.endsWith(")")) {
    let depth = 0;
    let inDoubleQuote = false;
    let wrapsWhole = true;
    for (let i = 0; i < current.length; i += 1) {
      const ch = current[i];
      if (ch === '"') {
        if (inDoubleQuote && current[i + 1] === '"') {
          i += 1;
        } else {
          inDoubleQuote = !inDoubleQuote;
        }
      } else if (!inDoubleQuote) {
        if (ch === "(") depth += 1;
        else if (ch === ")") {
          depth -= 1;
          if (depth === 0 && i < current.length - 1) {
            wrapsWhole = false;
            break;
          }
        }
      }
    }
    if (!wrapsWhole || depth !== 0) break;
    current = current.slice(1, -1).trim();
  }
  return current;
}

/**
 * Find the index of a top-level `AS` keyword inside a `CAST(...)` body.
 * @param {string} body
 * @returns {number}
 */
function findTopLevelAsKeyword(body) {
  let parenDepth = 0;
  let bracketDepth = 0;
  let inDoubleQuote = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '"') {
      if (inDoubleQuote && body[i + 1] === '"') {
        i += 1;
      } else {
        inDoubleQuote = !inDoubleQuote;
      }
    } else if (!inDoubleQuote) {
      if (ch === "(") parenDepth += 1;
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      else if (ch === "[") bracketDepth += 1;
      else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
      else if (
        parenDepth === 0 &&
        bracketDepth === 0 &&
        (ch === "A" || ch === "a") &&
        (i === 0 || !IDENT_CONT_RE.test(body[i - 1])) &&
        /^AS\b/i.test(body.slice(i)) &&
        (i + 2 >= body.length || !IDENT_CONT_RE.test(body[i + 2]))
      ) {
        return i;
      }
    }
  }
  return -1;
}

/**
 * Find the last top-level `::` cast operator in `expr` (outside quotes and parens).
 * @param {string} expr
 * @returns {number}
 */
function findLastTopLevelDoubleColon(expr) {
  let parenDepth = 0;
  let bracketDepth = 0;
  let inDoubleQuote = false;
  let lastIdx = -1;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === '"') {
      if (inDoubleQuote && expr[i + 1] === '"') {
        i += 1;
      } else {
        inDoubleQuote = !inDoubleQuote;
      }
    } else if (!inDoubleQuote) {
      if (ch === "(") parenDepth += 1;
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      else if (ch === "[") bracketDepth += 1;
      else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
      else if (
        parenDepth === 0 &&
        bracketDepth === 0 &&
        ch === ":" &&
        expr[i + 1] === ":"
      ) {
        lastIdx = i;
        i += 1;
      }
    }
  }
  return lastIdx;
}

/**
 * Determine whether a `DEFAULT` expression evaluates unconditionally to `NULL`,
 * recursively unwrapping parentheses, `::type` casts, and `CAST(<expr> AS <type>)`.
 *
 * @param {string} expr
 * @returns {boolean}
 */
function isNullDefaultExpression(expr) {
  return /^NULL$/i.test(unwrapParensAndCasts(expr));
}

/**
 * Find the matching closing parenthesis index for `text[openIdx] === "("`.
 * @param {string} text
 * @param {number} openIdx
 * @returns {number}
 */
function findMatchingParen(text, openIdx) {
  let depth = 0;
  let inDoubleQuote = false;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      if (inDoubleQuote && text[i + 1] === '"') {
        i += 1;
      } else {
        inDoubleQuote = !inDoubleQuote;
      }
    } else if (!inDoubleQuote) {
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

/**
 * Parse a `CHECK (<col> IS NOT NULL)` constraint from an `ALTER TABLE` `ADD`
 * clause. Returns null if the clause is not a single-column IS NOT NULL check.
 *
 * @param {string} clause
 * @returns {null | { constraintName: string | null, columnName: string, validated: boolean }}
 */
function parseCheckNotNullClause(clause) {
  const headerRe = new RegExp(
    `^ADD\\s+(?:CONSTRAINT\\s+(${IDENT_PART})\\s+)?CHECK\\s*\\(`,
    "i",
  );
  const headerMatch = headerRe.exec(clause);
  if (!headerMatch) return null;

  const openIdx = headerMatch[0].length - 1;
  const closeIdx = findMatchingParen(clause, openIdx);
  if (closeIdx === -1) return null;

  const inner = unwrapOuterParens(clause.slice(openIdx + 1, closeIdx));
  const isNotNullRe = new RegExp(`^(${IDENT_PART})\\s+IS\\s+NOT\\s+NULL$`, "i");
  const colMatch = isNotNullRe.exec(inner);
  if (!colMatch?.[1]) return null;

  const tail = maskQuotedIdentifiers(clause.slice(closeIdx + 1));
  const validated = !/\bNOT\s+VALID\b/i.test(tail);
  return {
    constraintName: headerMatch[1] ? normalizeIdentPart(headerMatch[1]) : null,
    columnName: normalizeIdentPart(colMatch[1]),
    validated,
  };
}

/**
 * Parse a parenthesized boolean option from `REINDEX (...)` or `VACUUM (...)`
 * using `indexedText` + `literals` so quoted boolean values like `'false'` or
 * `'true'` are decoded accurately.
 *
 * @param {string} indexedText
 * @param {Array<{ value: string }>} literals
 * @param {string} keyword
 * @param {string} optionName
 * @returns {{ present: boolean, value: string | null }}
 */
function parseParenBooleanOption(indexedText, literals, keyword, optionName) {
  const masked = maskQuotedIdentifiers(indexedText);
  const optRe = new RegExp(`^${keyword}\\s*\\(([^)]*)\\)`, "i");
  const optMatch = optRe.exec(masked);
  if (!optMatch) return { present: false, value: null };

  const entryRe = new RegExp(`^${optionName}(?:\\s+([\\s\\S]+))?$`, "i");
  for (const part of optMatch[1].split(",")) {
    const m = entryRe.exec(part.trim());
    if (!m) continue;
    if (!m[1]) return { present: true, value: "true" };
    const rawVal = m[1].trim();
    const litMatch = /^'\0(\d+)\0'$/.exec(rawVal);
    const decoded = litMatch
      ? literals[Number(litMatch[1])].value.trim().toLowerCase()
      : rawVal.toLowerCase();
    return { present: true, value: decoded };
  }
  return { present: false, value: null };
}

/**
 * Determine whether a `REINDEX` statement uses `CONCURRENTLY` (either keyword
 * form `REINDEX INDEX CONCURRENTLY ...` or PG 12+ option form
 * `REINDEX (CONCURRENTLY [true|on|1|'true'|'on'|'1']) ...`).
 * @param {string} maskedText
 * @param {string} indexedText
 * @param {Array<{ value: string }>} literals
 * @returns {boolean}
 */
function isReindexConcurrently(maskedText, indexedText, literals) {
  const opt = parseParenBooleanOption(
    indexedText,
    literals,
    "REINDEX",
    "CONCURRENTLY",
  );
  if (opt.present) {
    return opt.value === "true" || opt.value === "on" || opt.value === "1";
  }
  return /^REINDEX\s+(?:\([^)]*\)\s+)?(?:INDEX|TABLE|SCHEMA|DATABASE|SYSTEM)\s+CONCURRENTLY\b/i.test(
    maskedText,
  );
}

/**
 * Deep-clone per-table CHECK NOT NULL constraint map for savepoint/rollback snapshots.
 * @param {Map<string, Map<string, { columnName: string, validated: boolean, addedInCurrentTx: boolean }>>} map
 */
function cloneCheckConstraintsMap(map) {
  const copy = new Map();
  for (const [table, inner] of map.entries()) {
    const innerCopy = new Map();
    for (const [cname, info] of inner.entries()) {
      innerCopy.set(cname, { ...info });
    }
    copy.set(table, innerCopy);
  }
  return copy;
}

/**
 * Deep-clone per-table added-in-tx constraint name sets for savepoint snapshots.
 * @param {Map<string, Set<string>>} map
 */
function cloneStringSetMap(map) {
  const copy = new Map();
  for (const [k, v] of map.entries()) {
    copy.set(k, new Set(v));
  }
  return copy;
}

/**
 * Deep-clone enum-values-added-in-tx map for savepoint snapshots.
 * @param {Map<string, { displayName: string, values: Set<string> }>} map
 */
function cloneEnumMap(map) {
  const copy = new Map();
  for (const [k, v] of map.entries()) {
    copy.set(k, { displayName: v.displayName, values: new Set(v.values) });
  }
  return copy;
}

/**
 * Extract decoded string literal values referenced via `'\0<idx>\0'` tokens in `fragment`.
 * @param {string} fragment
 * @param {Array<{ value: string }>} literals
 * @returns {string[]}
 */
function extractIndexedLiteralValues(fragment, literals) {
  const values = [];
  for (const m of fragment.matchAll(/'\0(\d+)\0'/g)) {
    const lit = literals[Number(m[1])];
    if (lit) values.push(lit.value);
  }
  return values;
}

/**
 * Extract all `CHECK (...)` inner expressions from an indexed SQL fragment,
 * ignoring anything inside double-quoted identifiers.
 * @param {string} indexedFragment
 * @returns {string[]}
 */
function extractCheckExpressions(indexedFragment) {
  const exprs = [];
  const len = indexedFragment.length;
  let i = 0;
  let inDoubleQuote = false;
  while (i < len) {
    const ch = indexedFragment[i];
    if (ch === '"') {
      if (inDoubleQuote && indexedFragment[i + 1] === '"') {
        i += 2;
        continue;
      }
      inDoubleQuote = !inDoubleQuote;
      i += 1;
      continue;
    }
    if (
      !inDoubleQuote &&
      (ch === "C" || ch === "c") &&
      (i === 0 || !IDENT_CONT_RE.test(indexedFragment[i - 1]))
    ) {
      const m = /^CHECK\s*\(/i.exec(indexedFragment.slice(i));
      if (m) {
        const openIdx = i + m[0].length - 1;
        const closeIdx = findMatchingParen(indexedFragment, openIdx);
        if (closeIdx !== -1) {
          exprs.push(indexedFragment.slice(openIdx + 1, closeIdx));
          i = closeIdx + 1;
          continue;
        }
      }
    }
    i += 1;
  }
  return exprs;
}

const CREATE_TABLE_RE = new RegExp(
  `^CREATE\\s+(?:(?:GLOBAL|LOCAL)\\s+)?(?:(TEMP|TEMPORARY)\\s+|UNLOGGED\\s+)?TABLE\\s+(IF\\s+NOT\\s+EXISTS\\s+)?(${TABLE_IDENT})(?=[\\s(;,]|$)`,
  "i",
);

const BEGIN_TX_RE =
  /^(?:BEGIN(?:\s+(?:WORK|TRANSACTION))?|START\s+TRANSACTION)(?:\s+[\s\S]*)?$/i;

const COMMIT_TX_RE =
  /^(?:COMMIT|END)(?:\s+(?:WORK|TRANSACTION))?(?:\s+AND\s+(NO\s+)?CHAIN)?$/i;

const ROLLBACK_TO_SAVEPOINT_RE = new RegExp(
  `^ROLLBACK(?:\\s+(?:WORK|TRANSACTION))?\\s+TO(?:\\s+SAVEPOINT)?\\s+(${IDENT_PART})$`,
  "i",
);

const ROLLBACK_TX_RE =
  /^(?:ROLLBACK|ABORT)(?:\s+(?:WORK|TRANSACTION))?(?:\s+AND\s+(NO\s+)?CHAIN)?$/i;

const SAVEPOINT_RE = new RegExp(`^SAVEPOINT\\s+(${IDENT_PART})$`, "i");

const RELEASE_SAVEPOINT_RE = new RegExp(
  `^RELEASE(?:\\s+SAVEPOINT)?\\s+(${IDENT_PART})$`,
  "i",
);

const CREATE_INDEX_RE = new RegExp(
  `^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(CONCURRENTLY\\s+)?(IF\\s+NOT\\s+EXISTS\\s+)?(?:(${IDENT_PART})\\s+)?ON\\s+(?:ONLY\\s+)?(${TABLE_IDENT})(?=[\\s(;,]|$)`,
  "i",
);

const DROP_INDEX_RE =
  /^DROP\s+INDEX\s+(CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?([\s\S]+)$/i;

const ALTER_TABLE_RE = new RegExp(
  `^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${TABLE_IDENT})(?:\\s*\\*\\s*|\\s+)([\\s\\S]+)$`,
  "i",
);

const ALTER_TYPE_ADD_VALUE_RE = new RegExp(
  `^ALTER\\s+TYPE\\s+(${TABLE_IDENT})\\s+ADD\\s+VALUE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?'\\0(\\d+)\\0'`,
  "i",
);

const DROP_TABLE_RE = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]+)$/i;

const TRUNCATE_RE = /^TRUNCATE\s+(?:TABLE\s+)?([\s\S]+)$/i;

const CLUSTER_RE = new RegExp(
  `^CLUSTER\\b(?:\\s+(?:VERBOSE\\s+)?(?:\\([^)]*\\)\\s+)?(${TABLE_IDENT}))?`,
  "i",
);

const LOCK_TABLE_RE = /^LOCK\s+(?:TABLE\s+)?([\s\S]+)$/i;

const LOCK_TIMEOUT_DDL_START_RE =
  /^(?:ALTER\s+(?:TABLE|TYPE|INDEX|POLICY|MATERIALIZED\s+VIEW)|DROP\s+(?:TABLE|TRIGGER|POLICY|MATERIALIZED\s+VIEW)|CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER|CREATE\s+POLICY|CREATE\s+MATERIALIZED\s+VIEW|REFRESH\s+MATERIALIZED\s+VIEW(?!\s+CONCURRENTLY\b))\b/i;

const ADD_CONSTRAINT_RE = new RegExp(
  `^ADD\\s+(?:CONSTRAINT\\s+${IDENT_PART}\\s+)?(?:FOREIGN\\s+KEY|CHECK)\\b`,
  "i",
);

const ADD_NAMED_CONSTRAINT_RE = new RegExp(
  `^ADD\\s+CONSTRAINT\\s+(${IDENT_PART})\\s+`,
  "i",
);

const ADD_BLOCKING_UNIQUE_PK_EXCLUDE_RE = new RegExp(
  `^ADD\\s+(?:CONSTRAINT\\s+${IDENT_PART}\\s+)?(?:UNIQUE(?:\\s+NULLS\\s+(?:NOT\\s+)?DISTINCT)?|PRIMARY\\s+KEY|EXCLUDE)\\b`,
  "i",
);

const ADD_UNIQUE_USING_INDEX_RE = new RegExp(
  `^ADD\\s+(?:CONSTRAINT\\s+${IDENT_PART}\\s+)?UNIQUE\\s+USING\\s+INDEX\\s+${IDENT_PART}(?:\\s+(?:DEFERRABLE|NOT\\s+DEFERRABLE|INITIALLY\\s+(?:DEFERRED|IMMEDIATE)))*\\s*$`,
  "i",
);

const ADD_PK_USING_INDEX_RE = new RegExp(
  `^ADD\\s+(?:CONSTRAINT\\s+${IDENT_PART}\\s+)?PRIMARY\\s+KEY\\s+USING\\s+INDEX\\s+${IDENT_PART}(?:\\s+(?:DEFERRABLE|NOT\\s+DEFERRABLE|INITIALLY\\s+(?:DEFERRED|IMMEDIATE)))*\\s*$`,
  "i",
);

const ADD_COLUMN_PREFIX_RE = new RegExp(
  `^ADD\\s+(?:(COLUMN)\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT_PART})\\s+([\\s\\S]+)$`,
  "i",
);

const TABLE_CONSTRAINT_START_RE =
  /^(?:CONSTRAINT|FOREIGN\s+KEY|CHECK|UNIQUE|PRIMARY\s+KEY|EXCLUDE|LIKE)\b/i;

const ADD_INLINE_COLUMN_CONSTRAINT_RE = new RegExp(
  `^ADD\\s+(?:COLUMN\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?${IDENT_PART}\\s+[\\s\\S]*\\b(?:REFERENCES\\b|CHECK\\s*\\()`,
  "i",
);

const SERIAL_TYPE_RE =
  /^(?:(?:"?pg_catalog"?\s*\.\s*)?(?:SMALLSERIAL|BIGSERIAL|SERIAL|SERIAL2|SERIAL4|SERIAL8))\b/i;

const VOLATILE_FUNC_RE = new RegExp(
  `(?:^|[^${IDENT_CONT_CHARS}])(?:"?gen_random_uuid"?|"?uuid_generate_v1(?:mc)?"?|"?uuid_generate_v4"?|"?random"?|"?random_normal"?|"?clock_timestamp"?|"?timeofday"?|"?txid_current"?|"?pg_current_xact_id"?|"?nextval"?)\\s*\\(`,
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

const ALTER_COLUMN_SET_NOT_NULL_RE = new RegExp(
  `^ALTER\\s+(?:COLUMN\\s+)?(${IDENT_PART})\\s+SET\\s+NOT\\s+NULL\\b`,
  "i",
);

const ALTER_COLUMN_SET_DEFAULT_RE = new RegExp(
  `^ALTER\\s+(?:COLUMN\\s+)?${IDENT_PART}\\s+SET\\s+DEFAULT\\s+([\\s\\S]+)$`,
  "i",
);

const VALIDATE_CONSTRAINT_RE = new RegExp(
  `^VALIDATE\\s+CONSTRAINT\\s+(${IDENT_PART})(?=[\\s;,]|$)`,
  "i",
);

const DROP_CONSTRAINT_RE = new RegExp(
  `^DROP\\s+CONSTRAINT\\s+(?:IF\\s+EXISTS\\s+)?(${IDENT_PART})(?=[\\s;,]|$)`,
  "i",
);

const RENAME_CONSTRAINT_RE = new RegExp(
  `^RENAME\\s+CONSTRAINT\\s+(${IDENT_PART})\\s+TO\\s+(${IDENT_PART})(?=[\\s;,]|$)`,
  "i",
);

const LEADING_TYPE_RE = new RegExp(`^(${TABLE_IDENT})`, "i");

const CREATE_TABLE_COL_DEF_RE = new RegExp(
  `^(${IDENT_PART})\\s+(${TABLE_IDENT})(?=[\\s(\\[,;]|$)([\\s\\S]*)$`,
  "i",
);

/**
 * Determine whether an `ALTER TABLE` clause is an `ADD [COLUMN]` clause
 * (as opposed to a table-level `ADD [CONSTRAINT ...] ...` clause).
 * @param {string} clause
 * @param {string} maskedClause
 * @returns {null | { colName: string, rest: string, maskedRest: string }}
 */
function matchAddColumnClause(clause, maskedClause) {
  const m = ADD_COLUMN_PREFIX_RE.exec(clause);
  if (!m) return null;
  const hasColumnKeyword = Boolean(m[1]);
  if (!hasColumnKeyword) {
    const afterAdd = maskedClause.replace(/^ADD\s+/i, "");
    if (TABLE_CONSTRAINT_START_RE.test(afterAdd)) return null;
  }
  const maskedMatch = ADD_COLUMN_PREFIX_RE.exec(maskedClause);
  return {
    colName: normalizeIdentPart(m[2]),
    rest: m[3],
    maskedRest: maskedMatch ? maskedMatch[3] : maskQuotedIdentifiers(m[3]),
  };
}

/**
 * Parse a PostgreSQL array literal string (e.g. `'{a, "b", new}'`, `'{{a,b}}'`,
 * `'[1:2]={a,b}'`) into its decoded element strings. Returns `null` if `str`
 * is not a syntactically recognizable `{...}` array literal.
 *
 * @param {string} str
 * @returns {string[] | null}
 */
function parsePgArrayLiteralElements(str) {
  let s = str.trim();
  // Strip optional PG explicit array dimension prefix (e.g. `[1:2][1:3]=`)
  s = s.replace(/^(?:\[\s*-?\d+\s*:\s*-?\d+\s*\])+\s*=\s*/, "");
  if (!s.startsWith("{") || !s.endsWith("}")) return null;

  /** @type {string[]} */
  const elements = [];
  let i = 0;
  const len = s.length;
  let braceDepth = 0;

  while (i < len) {
    const ch = s[i];
    if (ch === "{") {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth -= 1;
      if (braceDepth < 0) return null;
      i += 1;
      continue;
    }
    if (ch === "," || /\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      let val = "";
      let closed = false;
      while (i < len) {
        if (s[i] === "\\" && i + 1 < len) {
          val += s[i + 1];
          i += 2;
        } else if (s[i] === '"') {
          i += 1;
          closed = true;
          break;
        } else {
          val += s[i];
          i += 1;
        }
      }
      if (!closed) return null;
      elements.push(val);
      continue;
    }
    let rawElem = "";
    let sawBackslash = false;
    while (i < len && s[i] !== "," && s[i] !== "}" && s[i] !== "{") {
      if (s[i] === "\\" && i + 1 < len) {
        sawBackslash = true;
        rawElem += s[i + 1];
        i += 2;
      } else {
        rawElem += s[i];
        i += 1;
      }
    }
    const trimmedElem = rawElem.trim();
    if (trimmedElem && (sawBackslash || !/^NULL$/i.test(trimmedElem))) {
      elements.push(trimmedElem);
    }
  }

  return braceDepth === 0 ? elements : null;
}

/**
 * Extract the immediate operand expression preceding a `::` cast operator at
 * `colonIdx` (unwrapping outer parentheses for `('old')::mood`, `ARRAY[...]::mood[]`,
 * `NULL::mood`, etc.). Returns `null` for non-literal / complex expressions.
 *
 * @param {string} source
 * @param {number} colonIdx
 * @returns {string | null}
 */
function extractOperandBeforeDoubleColon(source, colonIdx) {
  let end = colonIdx - 1;
  while (end >= 0 && /\s/.test(source[end])) end -= 1;
  if (end < 0) return null;

  if (source[end] === "'") {
    const litMatch = /'\0(\d+)\0'$/.exec(source.slice(0, end + 1));
    return litMatch ? litMatch[0] : null;
  }

  if (source[end] === ")") {
    let depth = 0;
    let inDoubleQuote = false;
    let openIdx = -1;
    for (let j = end; j >= 0; j -= 1) {
      const c = source[j];
      if (c === '"') {
        if (inDoubleQuote && j > 0 && source[j - 1] === '"') {
          j -= 1;
        } else {
          inDoubleQuote = !inDoubleQuote;
        }
      } else if (!inDoubleQuote) {
        if (c === ")") depth += 1;
        else if (c === "(") {
          depth -= 1;
          if (depth === 0) {
            openIdx = j;
            break;
          }
        }
      }
    }
    if (openIdx === -1) return null;
    // Reject function calls such as `coalesce('old')::mood`, while permitting
    // SQL clause/operator keywords immediately before `(` (e.g. `SELECT ('old')::mood`).
    let beforeParen = openIdx - 1;
    while (beforeParen >= 0 && /\s/.test(source[beforeParen])) {
      beforeParen -= 1;
    }
    if (beforeParen >= 0 && IDENT_CONT_RE.test(source[beforeParen])) {
      let wordStart = beforeParen;
      while (wordStart > 0 && IDENT_CONT_RE.test(source[wordStart - 1])) {
        wordStart -= 1;
      }
      const prevWord = source.slice(wordStart, beforeParen + 1).toUpperCase();
      const nonFuncKeywords = new Set([
        "SELECT",
        "PERFORM",
        "RETURN",
        "VALUES",
        "WHERE",
        "AND",
        "OR",
        "NOT",
        "THEN",
        "ELSE",
        "WHEN",
        "CASE",
        "SET",
        "DEFAULT",
        "IN",
        "IS",
        "LIKE",
        "ILIKE",
        "USING",
        "HAVING",
        "BETWEEN",
        "DISTINCT",
        "ALL",
        "ANY",
        "SOME",
        "UNION",
        "EXCEPT",
        "INTERSECT",
        "FROM",
        "ON",
        "AS",
        "INTO",
      ]);
      if (!nonFuncKeywords.has(prevWord)) {
        return null;
      }
    }
    return unwrapOuterParens(source.slice(openIdx, end + 1));
  }

  if (source[end] === "]") {
    let depth = 0;
    let inDoubleQuote = false;
    let openIdx = -1;
    for (let j = end; j >= 0; j -= 1) {
      const c = source[j];
      if (c === '"') {
        if (inDoubleQuote && j > 0 && source[j - 1] === '"') {
          j -= 1;
        } else {
          inDoubleQuote = !inDoubleQuote;
        }
      } else if (!inDoubleQuote) {
        if (c === "]") depth += 1;
        else if (c === "[") {
          depth -= 1;
          if (depth === 0) {
            openIdx = j;
            break;
          }
        }
      }
    }
    if (openIdx === -1) return null;
    const prefix = source.slice(0, openIdx);
    const arrayKwMatch = /(?:^|[^A-Za-z0-9_$\u0080-\uFFFF])(ARRAY)\s*$/i.exec(
      prefix,
    );
    if (!arrayKwMatch) return null;
    return `ARRAY${source.slice(openIdx, end + 1)}`;
  }

  if (/(?:^|[^A-Za-z0-9_$\u0080-\uFFFF])NULL$/i.test(source.slice(0, end + 1))) {
    return "NULL";
  }

  return null;
}

/**
 * Look up an enum type name in `txAddedEnums`, handling both base type names
 * (`mood`, `public.mood`) and PostgreSQL internal array type names (`_mood`).
 *
 * @param {string} rawType
 * @param {Map<string, { displayName: string, values: Set<string> }>} txAddedEnums
 * @param {string | null} defaultSchema
 * @returns {null | { entry: { displayName: string, values: Set<string> }, isInternalArrayType: boolean }}
 */
function lookupTxAddedEnum(rawType, txAddedEnums, defaultSchema) {
  const ref = parseTableRef(rawType);
  const schema = ref.isQualified
    ? ref.explicitSchema
    : (defaultSchema ?? "\0unqualified");
  const direct = txAddedEnums.get(`${schema}\0${ref.name}`);
  if (direct) return { entry: direct, isInternalArrayType: false };
  if (ref.name.startsWith("_") && ref.name.length > 1) {
    const arrBase = txAddedEnums.get(`${schema}\0${ref.name.slice(1)}`);
    if (arrBase) return { entry: arrBase, isInternalArrayType: true };
  }
  return null;
}

/**
 * Evaluate whether an operand expression cast to an added enum (scalar or array)
 * can reference any newly added enum label.
 *
 * @param {string | null} operandExpr
 * @param {{ displayName: string, values: Set<string> }} entry
 * @param {boolean} isArrayCast
 * @param {Array<{ value: string }>} literals
 * @returns {boolean}
 */
function enumCastUsesAddedValue(operandExpr, entry, isArrayCast, literals) {
  if (operandExpr === null) return true;
  const unwrapped = unwrapParensAndCasts(operandExpr);
  if (/^NULL$/i.test(unwrapped)) return false;

  if (isArrayCast) {
    const litMatch = /^'\0(\d+)\0'$/.exec(unwrapped);
    if (litMatch) {
      const litVal = literals[Number(litMatch[1])]?.value ?? "";
      const elements = parsePgArrayLiteralElements(litVal);
      if (elements === null) return true;
      return elements.some((el) => entry.values.has(el));
    }
    const arrayCtorMatch = /^ARRAY\s*\[([\s\S]*)\]$/i.exec(unwrapped);
    if (arrayCtorMatch) {
      const items = splitTopLevelCommas(arrayCtorMatch[1]);
      for (const rawItem of items) {
        const item = unwrapParensAndCasts(rawItem);
        if (!item || /^NULL$/i.test(item)) continue;
        const itemLit = /^'\0(\d+)\0'$/.exec(item);
        if (itemLit) {
          const val = literals[Number(itemLit[1])]?.value ?? "";
          if (entry.values.has(val)) return true;
        } else {
          return true;
        }
      }
      return false;
    }
    return true;
  }

  const litMatch = /^'\0(\d+)\0'$/.exec(unwrapped);
  if (litMatch) {
    const litVal = literals[Number(litMatch[1])]?.value ?? "";
    return entry.values.size === 0 || entry.values.has(litVal);
  }
  return true;
}

/**
 * Determine whether an `ALTER TABLE` clause acquires ONLY a
 * `SHARE UPDATE EXCLUSIVE` lock (and therefore does not upgrade a co-located
 * or subsequent `VALIDATE CONSTRAINT` to `SHARE ROW EXCLUSIVE`/`ACCESS EXCLUSIVE`).
 * Note: `SET STORAGE` and `SET COMPRESSION` acquire `ACCESS EXCLUSIVE` in PG 16.
 *
 * @param {string} maskedClause
 * @returns {boolean}
 */
function isShareUpdateExclusiveOnlyAlterClause(maskedClause) {
  if (/^VALIDATE\s+CONSTRAINT\b/i.test(maskedClause)) return true;
  if (
    /^(?:SET|RESET)\s*\(/i.test(maskedClause) &&
    !/\buser_catalog_table\b/i.test(maskedClause)
  ) {
    return true;
  }
  if (/^(?:CLUSTER\s+ON|SET\s+WITHOUT\s+CLUSTER)\b/i.test(maskedClause)) {
    return true;
  }
  if (
    new RegExp(
      `^ALTER\\s+(?:COLUMN\\s+)?${IDENT_PART}\\s+(?:SET\\s+STATISTICS\\b|(?:SET|RESET)\\s*\\()`,
      "i",
    ).test(maskedClause)
  ) {
    return true;
  }
  return false;
}

/**
 * Find the first occurrence of a top-level PL/pgSQL keyword (matching
 * `keywordRe` at `parenDepth === 0 && caseDepth === 0`, outside string literals
 * and double-quoted identifiers) starting at `startIdx`.
 *
 * @param {string} str
 * @param {number} startIdx
 * @param {RegExp} keywordRe
 * @returns {null | { index: number, endIndex: number }}
 */
function findTopLevelPlpgsqlKeyword(str, startIdx, keywordRe) {
  const len = str.length;
  let i = startIdx;
  let parenDepth = 0;
  let caseDepth = 0;

  while (i < len) {
    const ch = str[i];
    const next = i + 1 < len ? str[i + 1] : "";

    if (ch === '"') {
      i += 1;
      while (i < len) {
        if (str[i] === '"' && str[i + 1] === '"') i += 2;
        else if (str[i] === '"') {
          i += 1;
          break;
        } else i += 1;
      }
      continue;
    }

    if (
      (ch === "E" || ch === "e") &&
      next === "'" &&
      (i === 0 || !IDENT_CONT_RE.test(str[i - 1]))
    ) {
      i += 2;
      while (i < len) {
        if (str[i] === "\\" && i + 1 < len) i += 2;
        else if (str[i] === "'" && str[i + 1] === "'") i += 2;
        else if (str[i] === "'") {
          i += 1;
          break;
        } else i += 1;
      }
      continue;
    }

    if (
      (ch === "U" || ch === "u") &&
      next === "&" &&
      (str[i + 2] === "'" || str[i + 2] === '"') &&
      (i === 0 || !IDENT_CONT_RE.test(str[i - 1]))
    ) {
      const q = str[i + 2];
      i += 3;
      while (i < len) {
        if (str[i] === q && str[i + 1] === q) i += 2;
        else if (str[i] === q) {
          i += 1;
          break;
        } else i += 1;
      }
      const uesc = consumeOptionalUescape(str, i);
      i = uesc.endPos;
      continue;
    }

    if (ch === "'") {
      i += 1;
      while (i < len) {
        if (str[i] === "'" && str[i + 1] === "'") i += 2;
        else if (str[i] === "'") {
          i += 1;
          break;
        } else i += 1;
      }
      continue;
    }

    if (ch === "$" && (i === 0 || !IDENT_CONT_RE.test(str[i - 1]))) {
      const tagMatch = DOLLAR_TAG_RE.exec(str.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const closeIdx = str.indexOf(tag, i + tag.length);
        i = closeIdx === -1 ? len : closeIdx + tag.length;
        continue;
      }
    }

    if (ch === "(") {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      i += 1;
      continue;
    }

    const atWordStart = i === 0 || !IDENT_CONT_RE.test(str[i - 1]);
    if (atWordStart) {
      if (
        parenDepth === 0 &&
        caseDepth === 0 &&
        keywordRe.test(str.slice(i))
      ) {
        const m = keywordRe.exec(str.slice(i));
        if (
          m &&
          (i + m[0].length >= len || !IDENT_CONT_RE.test(str[i + m[0].length]))
        ) {
          return { index: i, endIndex: i + m[0].length };
        }
      }
      if (
        (ch === "C" || ch === "c") &&
        /^CASE\b/i.test(str.slice(i)) &&
        (i + 4 >= len || !IDENT_CONT_RE.test(str[i + 4]))
      ) {
        caseDepth += 1;
        i += 4;
        continue;
      }
      if (
        (ch === "E" || ch === "e") &&
        caseDepth > 0 &&
        /^END\b/i.test(str.slice(i)) &&
        (i + 3 >= len || !IDENT_CONT_RE.test(str[i + 3]))
      ) {
        caseDepth -= 1;
        i += 3;
        continue;
      }
    }

    i += 1;
  }

  return null;
}

/**
 * Extract structured PL/pgSQL control-flow events, `DECLARE` variable
 * declarations, condition expressions, and lintable inner SQL statements from
 * an immediately-executed `DO` block body.
 *
 * @param {string} bodySql
 * @param {number} baseLine
 * @returns {Array<
 *   | { kind: "stmt", stmt: ReturnType<typeof parseStatements>["statements"][number] }
 *   | { kind: "declare", stmt: ReturnType<typeof parseStatements>["statements"][number] }
 *   | { kind: "expr", stmt: ReturnType<typeof parseStatements>["statements"][number] }
 *   | { kind: "enter_conditional", blockType: string }
 *   | { kind: "next_branch", blockType: string }
 *   | { kind: "exit_conditional", blockType: string }
 * >}
 */
function extractDoBlockEvents(bodySql, baseLine) {
  const parsed = parseStatements(bodySql);
  /** @type {Array<any>} */
  const events = [];
  const state = {
    inDeclare: false,
    pendingFirstExceptionWhen: false,
    /** @type {Array<{ inException: boolean, beginEventIdx: number }>} */
    blockStack: [],
  };

  /**
   * @param {"stmt" | "declare" | "expr"} kind
   * @param {string} rawFragment
   * @param {number} lineNum
   * @param {Array<{ rules: Set<string> | null, reason: string }>} chunkAllows
   */
  const emitParsedFragment = (kind, rawFragment, lineNum, chunkAllows) => {
    const trimmed = rawFragment.trim();
    if (!trimmed) return;
    const reparsed = parseStatements(trimmed);
    for (const innerStmt of reparsed.statements) {
      events.push({
        kind,
        stmt: {
          ...innerStmt,
          startLine: lineNum,
          allows: [...chunkAllows, ...innerStmt.allows],
        },
      });
    }
  };

  for (const chunk of parsed.statements) {
    const chunkLine = baseLine + chunk.startLine - 1;
    const chunkAllows = [...parsed.fileAllows, ...chunk.allows];
    let cur = chunk.rawText;
    let consumed = false;

    while (true) {
      cur = cur.trimStart();
      if (!cur) {
        consumed = true;
        break;
      }

      // Strip optional PL/pgSQL block label `<<label>>`
      const labelMatch = /^<<[^>]+>>/.exec(cur);
      if (labelMatch) {
        cur = cur.slice(labelMatch[0].length);
        continue;
      }

      const beginsWithKw = (kw) =>
        new RegExp(`^${kw}(?![${IDENT_CONT_CHARS}])`, "i").exec(cur);

      if (state.inDeclare) {
        const beginKw = beginsWithKw("BEGIN");
        if (beginKw) {
          state.inDeclare = false;
          const beginEventIdx = events.length;
          events.push({ kind: "begin_block" });
          state.blockStack.push({ inException: false, beginEventIdx });
          cur = cur.slice(beginKw[0].length);
          continue;
        }
        emitParsedFragment("declare", cur, chunkLine, chunkAllows);
        consumed = true;
        break;
      }

      // PL/pgSQL block terminators: END IF / END CASE / END LOOP / END [label]
      if (
        new RegExp(`^END\\s+IF(?![${IDENT_CONT_CHARS}])`, "i").test(cur)
      ) {
        events.push({ kind: "exit_conditional", blockType: "IF" });
        consumed = true;
        break;
      }
      if (
        new RegExp(`^END\\s+CASE(?![${IDENT_CONT_CHARS}])`, "i").test(cur)
      ) {
        events.push({ kind: "exit_conditional", blockType: "CASE" });
        consumed = true;
        break;
      }
      if (
        new RegExp(`^END\\s+LOOP(?![${IDENT_CONT_CHARS}])`, "i").test(cur)
      ) {
        events.push({ kind: "exit_conditional", blockType: "LOOP" });
        consumed = true;
        break;
      }
      if (beginsWithKw("END")) {
        const popped = state.blockStack.pop();
        if (popped?.inException) {
          events.push({ kind: "exit_conditional", blockType: "EXCEPTION" });
        }
        state.pendingFirstExceptionWhen = false;
        consumed = true;
        break;
      }

      const declareKw = beginsWithKw("DECLARE");
      if (declareKw) {
        state.inDeclare = true;
        cur = cur.slice(declareKw[0].length);
        continue;
      }

      const beginKw = beginsWithKw("BEGIN");
      if (beginKw) {
        const beginEventIdx = events.length;
        events.push({ kind: "begin_block" });
        state.blockStack.push({ inException: false, beginEventIdx });
        cur = cur.slice(beginKw[0].length);
        continue;
      }

      const ifKw = beginsWithKw("IF");
      if (ifKw) {
        const thenPos = findTopLevelPlpgsqlKeyword(
          cur,
          ifKw[0].length,
          /^THEN\b/i,
        );
        if (thenPos) {
          emitParsedFragment(
            "expr",
            cur.slice(ifKw[0].length, thenPos.index),
            chunkLine,
            chunkAllows,
          );
          events.push({ kind: "enter_conditional", blockType: "IF" });
          cur = cur.slice(thenPos.endIndex);
          continue;
        }
        break;
      }

      const elsifKw = beginsWithKw("ELSIF") || beginsWithKw("ELSEIF");
      if (elsifKw) {
        const thenPos = findTopLevelPlpgsqlKeyword(
          cur,
          elsifKw[0].length,
          /^THEN\b/i,
        );
        if (thenPos) {
          events.push({ kind: "next_branch", blockType: "IF" });
          emitParsedFragment(
            "expr",
            cur.slice(elsifKw[0].length, thenPos.index),
            chunkLine,
            chunkAllows,
          );
          cur = cur.slice(thenPos.endIndex);
          continue;
        }
        break;
      }

      const elseKw = beginsWithKw("ELSE");
      if (elseKw) {
        events.push({ kind: "next_branch", blockType: "ELSE" });
        cur = cur.slice(elseKw[0].length);
        continue;
      }

      const exceptionKw = beginsWithKw("EXCEPTION");
      if (exceptionKw) {
        // In PL/pgSQL, `BEGIN <try_body> EXCEPTION WHEN ... END;` runs
        // `<try_body>` in a subtransaction that rolls back before entering
        // `EXCEPTION`. Retroactively upgrade the matching `BEGIN` placeholder
        // into `enter_conditional("TRY_BLOCK")` and transition at `EXCEPTION`
        // via `next_branch` so the handler starts from the pre-`BEGIN` baseline.
        if (state.blockStack.length > 0) {
          const topBlock = state.blockStack[state.blockStack.length - 1];
          if (!topBlock.inException) {
            topBlock.inException = true;
            if (
              topBlock.beginEventIdx >= 0 &&
              topBlock.beginEventIdx < events.length
            ) {
              events[topBlock.beginEventIdx] = {
                kind: "enter_conditional",
                blockType: "TRY_BLOCK",
              };
            }
            events.push({ kind: "next_branch", blockType: "EXCEPTION" });
          }
        } else {
          state.blockStack.push({ inException: true, beginEventIdx: -1 });
          events.push({ kind: "enter_conditional", blockType: "EXCEPTION" });
        }
        state.pendingFirstExceptionWhen = true;
        cur = cur.slice(exceptionKw[0].length);
        continue;
      }

      const whenKw = beginsWithKw("WHEN");
      if (whenKw) {
        const thenPos = findTopLevelPlpgsqlKeyword(
          cur,
          whenKw[0].length,
          /^THEN\b/i,
        );
        if (thenPos) {
          if (state.pendingFirstExceptionWhen) {
            state.pendingFirstExceptionWhen = false;
          } else {
            events.push({ kind: "next_branch", blockType: "WHEN" });
          }
          emitParsedFragment(
            "expr",
            cur.slice(whenKw[0].length, thenPos.index),
            chunkLine,
            chunkAllows,
          );
          cur = cur.slice(thenPos.endIndex);
          continue;
        }
        break;
      }

      const caseKw = beginsWithKw("CASE");
      if (caseKw) {
        const whenPos = findTopLevelPlpgsqlKeyword(
          cur,
          caseKw[0].length,
          /^WHEN\b/i,
        );
        if (whenPos) {
          const thenPos = findTopLevelPlpgsqlKeyword(
            cur,
            whenPos.endIndex,
            /^THEN\b/i,
          );
          if (thenPos) {
            emitParsedFragment(
              "expr",
              cur.slice(caseKw[0].length, whenPos.index),
              chunkLine,
              chunkAllows,
            );
            emitParsedFragment(
              "expr",
              cur.slice(whenPos.endIndex, thenPos.index),
              chunkLine,
              chunkAllows,
            );
            events.push({ kind: "enter_conditional", blockType: "CASE" });
            cur = cur.slice(thenPos.endIndex);
            continue;
          }
        }
        break;
      }

      const loopHeaderKw =
        beginsWithKw("WHILE") || beginsWithKw("FOR") || beginsWithKw("FOREACH");
      if (loopHeaderKw) {
        const loopPos = findTopLevelPlpgsqlKeyword(
          cur,
          loopHeaderKw[0].length,
          /^LOOP\b/i,
        );
        if (loopPos) {
          emitParsedFragment(
            "expr",
            cur.slice(loopHeaderKw[0].length, loopPos.index),
            chunkLine,
            chunkAllows,
          );
          events.push({ kind: "enter_conditional", blockType: "LOOP" });
          cur = cur.slice(loopPos.endIndex);
          continue;
        }
        break;
      }

      const loopKw = beginsWithKw("LOOP");
      if (loopKw) {
        events.push({ kind: "enter_conditional", blockType: "LOOP" });
        cur = cur.slice(loopKw[0].length);
        continue;
      }

      break;
    }

    if (!consumed && cur.trim()) {
      emitParsedFragment("stmt", cur, chunkLine, chunkAllows);
    }
  }
  return events;
}

const ARRAY_SUFFIX_PREFIX_RE = /^\s*(?:(?:\[\s*\d*\s*\])+|ARRAY\b)/i;

const PLPGSQL_DECLARE_VAR_RE = new RegExp(
  `^(${IDENT_PART})\\s+(?:CONSTANT\\s+)?(${TABLE_IDENT})(\\s*(?:\\[\\s*\\d*\\s*\\])+|\\s+ARRAY\\b)?([\\s\\S]*)$`,
  "i",
);

/**
 * Extract the initializer expression after `:=`, `=`, or `DEFAULT` from the
 * tail of a PL/pgSQL `DECLARE` variable declaration.
 *
 * @param {string} tail
 * @returns {string | null}
 */
function extractPlpgsqlDeclareInitializer(tail) {
  const len = tail.length;
  let parenDepth = 0;
  let bracketDepth = 0;
  let inDoubleQuote = false;
  for (let i = 0; i < len; i += 1) {
    const ch = tail[i];
    if (ch === '"') {
      if (inDoubleQuote && tail[i + 1] === '"') {
        i += 1;
      } else {
        inDoubleQuote = !inDoubleQuote;
      }
      continue;
    }
    if (inDoubleQuote) continue;
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    else if (parenDepth === 0 && bracketDepth === 0) {
      if (ch === ":" && tail[i + 1] === "=") {
        return tail.slice(i + 2).trim();
      }
      if (ch === "=") {
        return tail.slice(i + 1).trim();
      }
      if (
        (ch === "D" || ch === "d") &&
        (i === 0 || !IDENT_CONT_RE.test(tail[i - 1])) &&
        /^DEFAULT\b/i.test(tail.slice(i)) &&
        (i + 7 >= len || !IDENT_CONT_RE.test(tail[i + 7]))
      ) {
        return tail.slice(i + 7).trim();
      }
    }
  }
  return null;
}

/**
 * Parse a PL/pgSQL `DECLARE` variable declaration into `{ varName, typeRaw, isArraySuffix, tail }`.
 * @param {string} indexedText
 */
function parsePlpgsqlDeclareVar(indexedText) {
  const declMatch = PLPGSQL_DECLARE_VAR_RE.exec(indexedText.trim());
  if (!declMatch?.[1] || !declMatch?.[2]) return null;
  return {
    varName: normalizeIdentPart(declMatch[1]),
    typeRaw: declMatch[2],
    isArraySuffix: Boolean(declMatch[3]),
    tail: declMatch[4] ?? "",
  };
}

/**
 * Extract the expression inside `GENERATED ALWAYS AS (<expr>) STORED` from a
 * column definition fragment, or `null` if absent.
 *
 * @param {string} fragment
 * @returns {string | null}
 */
function extractGeneratedAlwaysAsExpr(fragment) {
  const len = fragment.length;
  let inDoubleQuote = false;
  for (let i = 0; i < len; i += 1) {
    const ch = fragment[i];
    if (ch === '"') {
      if (inDoubleQuote && fragment[i + 1] === '"') {
        i += 1;
      } else {
        inDoubleQuote = !inDoubleQuote;
      }
      continue;
    }
    if (
      !inDoubleQuote &&
      (ch === "G" || ch === "g") &&
      (i === 0 || !IDENT_CONT_RE.test(fragment[i - 1]))
    ) {
      const m = /^GENERATED\s+ALWAYS\s+AS\s*\(/i.exec(fragment.slice(i));
      if (m) {
        const openIdx = i + m[0].length - 1;
        const closeIdx = findMatchingParen(fragment, openIdx);
        if (closeIdx !== -1) {
          return fragment.slice(openIdx + 1, closeIdx).trim();
        }
      }
    }
  }
  return null;
}

/**
 * Check a PL/pgSQL `DECLARE` variable declaration for unsafe usage of a newly
 * added enum value (either via explicit cast or via variable type + initializer).
 *
 * @param {ReturnType<typeof parseStatements>["statements"][number]} stmt
 * @param {Map<string, { displayName: string, values: Set<string> }>} txAddedEnums
 * @param {string | null} defaultSchema
 * @returns {string | null}
 */
function findUnsafeEnumInPlpgsqlDeclare(stmt, txAddedEnums, defaultSchema) {
  if (txAddedEnums.size === 0) return null;
  const direct = findUnsafeEnumUsageInTx(stmt, txAddedEnums, defaultSchema);
  if (direct) return direct;

  const parsedDecl = parsePlpgsqlDeclareVar(stmt.indexedText);
  if (!parsedDecl) return null;
  const found = lookupTxAddedEnum(
    parsedDecl.typeRaw,
    txAddedEnums,
    defaultSchema,
  );
  if (!found) return null;
  const initExpr = extractPlpgsqlDeclareInitializer(parsedDecl.tail);
  if (!initExpr) return null;
  const isArrayType = parsedDecl.isArraySuffix || found.isInternalArrayType;
  if (enumCastUsesAddedValue(initExpr, found.entry, isArrayType, stmt.literals)) {
    return found.entry.displayName;
  }
  return null;
}

const PLPGSQL_ASSIGN_RE = new RegExp(
  `^(${IDENT_PART})\\s*(?::=|=)\\s*([\\s\\S]+)$`,
);

/**
 * Check a PL/pgSQL variable assignment (`v := 'new'` / `v = 'new'`) against
 * declared enum variables in the current `DO` block.
 *
 * @param {ReturnType<typeof parseStatements>["statements"][number]} stmt
 * @param {Map<string, { typeRaw: string, isArraySuffix: boolean }>} doEnumVars
 * @param {Map<string, { displayName: string, values: Set<string> }>} txAddedEnums
 * @param {string | null} defaultSchema
 * @returns {string | null}
 */
function findUnsafeEnumInPlpgsqlAssign(
  stmt,
  doEnumVars,
  txAddedEnums,
  defaultSchema,
) {
  if (txAddedEnums.size === 0 || doEnumVars.size === 0) return null;
  const assignMatch = PLPGSQL_ASSIGN_RE.exec(stmt.indexedText.trim());
  if (!assignMatch?.[1] || !assignMatch?.[2]) return null;
  const varInfo = doEnumVars.get(normalizeIdentPart(assignMatch[1]));
  if (!varInfo) return null;
  const found = lookupTxAddedEnum(varInfo.typeRaw, txAddedEnums, defaultSchema);
  if (!found) return null;
  const isArrayType = varInfo.isArraySuffix || found.isInternalArrayType;
  if (
    enumCastUsesAddedValue(
      assignMatch[2].trim(),
      found.entry,
      isArrayType,
      stmt.literals,
    )
  ) {
    return found.entry.displayName;
  }
  return null;
}

/**
 * Check whether a decoded string literal matches any newly added enum label
 * directly or as an element of a PostgreSQL `{...}` array literal.
 *
 * @param {string} litVal
 * @param {Map<string, { displayName: string, values: Set<string> }>} txAddedEnums
 * @returns {string | null}
 */
function literalMatchesAddedEnumOrArray(litVal, txAddedEnums) {
  for (const entry of txAddedEnums.values()) {
    if (entry.values.has(litVal)) return entry.displayName;
  }
  const arrElements = parsePgArrayLiteralElements(litVal);
  if (arrElements) {
    for (const entry of txAddedEnums.values()) {
      if (arrElements.some((el) => entry.values.has(el))) {
        return entry.displayName;
      }
    }
  }
  return null;
}

/**
 * Check whether a statement inside an explicit transaction directly uses a
 * newly added enum value via direct cast, array cast, typed constant,
 * `CAST(...)`, `CREATE TABLE` DEFAULT, or `ALTER TABLE` ADD COLUMN / SET DEFAULT / CHECK.
 * Deferred `CREATE [OR REPLACE] FUNCTION/PROCEDURE` dollar-quoted bodies are
 * ignored, enum labels are compared case-sensitively, and string literals /
 * quoted identifiers never trigger false positives.
 *
 * @param {{ text: string, indexedText: string, indexedNoDollarText: string, literals: Array<{ kind: "single" | "escape" | "unicode" | "dollar", value: string, raw: string }> }} stmt
 * @param {Map<string, { displayName: string, values: Set<string> }>} txAddedEnums
 * @param {string | null} [defaultSchema="public"]
 * @returns {string | null}
 */
function findUnsafeEnumUsageInTx(stmt, txAddedEnums, defaultSchema = "public") {
  if (txAddedEnums.size === 0) return null;

  const maskedText = maskQuotedIdentifiers(stmt.text);
  const isDeferredRoutine =
    /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\b/i.test(maskedText);

  const source = isDeferredRoutine ? stmt.indexedNoDollarText : stmt.indexedText;
  const literals = stmt.literals;
  const len = source.length;
  const castTypeAfterColonRe = new RegExp(
    `^\\s*(${TABLE_IDENT})(\\s*(?:\\[\\s*\\d*\\s*\\])+|\\s+ARRAY\\b)?`,
    "i",
  );
  const exactTypeRe = new RegExp(
    `^(${TABLE_IDENT})(\\s*(?:\\[\\s*\\d*\\s*\\])+|\\s+ARRAY)?$`,
    "i",
  );
  const trailingTypedConstRe = new RegExp(
    `(?:^|[^${IDENT_CONT_CHARS}."])(${TABLE_IDENT})\\s*$`,
  );

  // 1. Direct casts (`<expr>::<type>[[]]`), SQL `CAST(<expr> AS <type>[[]])`,
  //    and typed constants (`<type> '<lit>'`), scanning strictly outside
  //    double-quoted identifiers. String literals are already tokenized as
  //    `'\0<idx>\0'` so `'::mood'` can never match `::`.
  let inDoubleQuote = false;
  for (let i = 0; i < len; i += 1) {
    const ch = source[i];
    if (ch === '"') {
      if (inDoubleQuote && source[i + 1] === '"') {
        i += 1;
      } else {
        inDoubleQuote = !inDoubleQuote;
      }
      continue;
    }
    if (inDoubleQuote) continue;

    // 1a. Typed constant: `<enum_type> '\0<idx>\0'` (e.g. `mood 'new'`, `public.mood 'new'`)
    if (ch === "'" && source[i + 1] === "\0") {
      const tokMatch = /^'\0(\d+)\0'/.exec(source.slice(i));
      if (tokMatch) {
        const beforeLit = source.slice(0, i);
        const typeMatch = trailingTypedConstRe.exec(beforeLit);
        if (typeMatch?.[1]) {
          const found = lookupTxAddedEnum(
            typeMatch[1],
            txAddedEnums,
            defaultSchema,
          );
          if (
            found &&
            enumCastUsesAddedValue(
              tokMatch[0],
              found.entry,
              found.isInternalArrayType,
              literals,
            )
          ) {
            return found.entry.displayName;
          }
        }
        i += tokMatch[0].length - 1;
        continue;
      }
    }

    // 1b. PostgreSQL `::` cast operator (scalar & array)
    if (ch === ":" && source[i + 1] === ":") {
      const typeMatch = castTypeAfterColonRe.exec(source.slice(i + 2));
      if (typeMatch?.[1]) {
        const found = lookupTxAddedEnum(
          typeMatch[1],
          txAddedEnums,
          defaultSchema,
        );
        if (found) {
          const isArrayCast =
            Boolean(typeMatch[2]) || found.isInternalArrayType;
          const operandExpr = extractOperandBeforeDoubleColon(source, i);
          if (
            enumCastUsesAddedValue(
              operandExpr,
              found.entry,
              isArrayCast,
              literals,
            )
          ) {
            return found.entry.displayName;
          }
        }
      }
      i += 1;
      continue;
    }

    // 1c. SQL `CAST(<expr> AS <type>[[]])`
    if (
      (ch === "C" || ch === "c") &&
      (i === 0 || !IDENT_CONT_RE.test(source[i - 1]))
    ) {
      const castStart = /^CAST\s*\(/i.exec(source.slice(i));
      if (castStart) {
        const openIdx = i + castStart[0].length - 1;
        const closeIdx = findMatchingParen(source, openIdx);
        if (closeIdx !== -1) {
          const innerBody = source.slice(openIdx + 1, closeIdx);
          const asIdx = findTopLevelAsKeyword(innerBody);
          if (asIdx !== -1) {
            const expr = unwrapOuterParens(innerBody.slice(0, asIdx));
            const typeRaw = innerBody.slice(asIdx + 2).trim();
            const typeMatch = exactTypeRe.exec(typeRaw);
            if (typeMatch?.[1]) {
              const found = lookupTxAddedEnum(
                typeMatch[1],
                txAddedEnums,
                defaultSchema,
              );
              if (found) {
                const isArrayCast =
                  Boolean(typeMatch[2]) || found.isInternalArrayType;
                if (
                  enumCastUsesAddedValue(
                    expr,
                    found.entry,
                    isArrayCast,
                    literals,
                  )
                ) {
                  return found.entry.displayName;
                }
              }
            }
          }
        }
      }
    }
  }

  // 2. CREATE TABLE column DEFAULT and CHECK constraints (scalar & array enum)
  const createMatch = CREATE_TABLE_RE.exec(source);
  if (createMatch) {
    const openIdx = source.indexOf("(", createMatch[0].length);
    if (openIdx !== -1) {
      const closeIdx = findMatchingParen(source, openIdx);
      if (closeIdx !== -1) {
        const tableItems = splitTopLevelCommas(source.slice(openIdx + 1, closeIdx));
        for (const rawItem of tableItems) {
          const item = rawItem.trim();
          const maskedItem = maskQuotedIdentifiers(item);
          for (const checkExpr of extractCheckExpressions(item)) {
            for (const litVal of extractIndexedLiteralValues(checkExpr, literals)) {
              const matched = literalMatchesAddedEnumOrArray(
                litVal,
                txAddedEnums,
              );
              if (matched) return matched;
            }
          }
          if (!TABLE_CONSTRAINT_START_RE.test(maskedItem)) {
            const colMatch = CREATE_TABLE_COL_DEF_RE.exec(item);
            if (colMatch?.[2]) {
              const found = lookupTxAddedEnum(
                colMatch[2],
                txAddedEnums,
                defaultSchema,
              );
              if (found) {
                const isArrayType =
                  ARRAY_SUFFIX_PREFIX_RE.test(colMatch[3]) ||
                  found.isInternalArrayType;
                const defaultExpr = extractDefaultExpression(colMatch[3]);
                if (
                  defaultExpr &&
                  enumCastUsesAddedValue(
                    defaultExpr,
                    found.entry,
                    isArrayType,
                    literals,
                  )
                ) {
                  return found.entry.displayName;
                }
                const genExpr = extractGeneratedAlwaysAsExpr(colMatch[3]);
                if (
                  genExpr &&
                  enumCastUsesAddedValue(
                    genExpr,
                    found.entry,
                    isArrayType,
                    literals,
                  )
                ) {
                  return found.entry.displayName;
                }
              }
            }
          }
        }
      }
    }
  }

  // 3. ALTER TABLE clauses inspected independently (multi-clause ADD COLUMN,
  //    ALTER COLUMN SET DEFAULT, and CHECK constraints, scalar & array enum)
  const alterMatch = ALTER_TABLE_RE.exec(source);
  if (alterMatch) {
    for (const rawClause of splitTopLevelCommas(alterMatch[2])) {
      const clause = rawClause.trim();
      const maskedClause = maskQuotedIdentifiers(clause);

      const addCol = matchAddColumnClause(clause, maskedClause);
      if (addCol) {
        const trimmedRest = addCol.rest.trim();
        const typeMatch = LEADING_TYPE_RE.exec(trimmedRest);
        if (typeMatch?.[1]) {
          const found = lookupTxAddedEnum(
            typeMatch[1],
            txAddedEnums,
            defaultSchema,
          );
          if (found) {
            const afterType = trimmedRest.slice(typeMatch[0].length);
            const isArrayType =
              ARRAY_SUFFIX_PREFIX_RE.test(afterType) ||
              found.isInternalArrayType;
            const defaultExpr = extractDefaultExpression(addCol.rest);
            if (
              defaultExpr &&
              enumCastUsesAddedValue(
                defaultExpr,
                found.entry,
                isArrayType,
                literals,
              )
            ) {
              return found.entry.displayName;
            }
            const genExpr = extractGeneratedAlwaysAsExpr(addCol.rest);
            if (
              genExpr &&
              enumCastUsesAddedValue(
                genExpr,
                found.entry,
                isArrayType,
                literals,
              )
            ) {
              return found.entry.displayName;
            }
          }
        }
      }

      const setDefaultMatch = ALTER_COLUMN_SET_DEFAULT_RE.exec(clause);
      if (setDefaultMatch?.[1]) {
        for (const litVal of extractIndexedLiteralValues(
          setDefaultMatch[1],
          literals,
        )) {
          const matched = literalMatchesAddedEnumOrArray(litVal, txAddedEnums);
          if (matched) return matched;
        }
      }

      for (const checkExpr of extractCheckExpressions(clause)) {
        for (const litVal of extractIndexedLiteralValues(checkExpr, literals)) {
          const matched = literalMatchesAddedEnumOrArray(litVal, txAddedEnums);
          if (matched) return matched;
        }
      }
    }
  }

  return null;
}

/**
 * Lint a single PostgreSQL 16 migration SQL string.
 *
 * @param {string} sql
 * @param {string} [filename="<memory>"]
 * @returns {Array<{ rule: string, line: number, filename: string, message: string }>}
 */
export function lintMigrationSql(sql, filename = "<memory>") {
  const { fileAllows, statements } = parseStatements(sql);
  /** @type {Array<{ rule: string, line: number, filename: string, message: string }>} */
  const violations = [];

  let inExplicitTx = false;
  let sessionHasLockTimeout = false;
  /** @type {boolean | null} */
  let localHasLockTimeout = null;
  let reportedMissingLockTimeout = false;

  /** @type {string | null} */
  let sessionDefaultSchema = "public";
  /** @type {string | null | undefined} */
  let localDefaultSchema = undefined;
  let sessionPgTempFirst = true;
  /** @type {boolean | null} */
  let localPgTempFirst = null;

  let committedCreatedTables = new Set();
  let txCreatedTables = new Set();

  let committedCreatedTempTables = new Set();
  let txCreatedTempTables = new Set();
  let txOnCommitDropTempTables = new Set();

  /** @type {Map<string, string>} indexKey -> owner tableKey */
  let committedCreatedIndexes = new Map();
  /** @type {Map<string, string>} indexKey -> owner tableKey */
  let txCreatedIndexes = new Map();

  /** @type {Map<string, Map<string, { columnName: string, validated: boolean, addedInCurrentTx: boolean }>>} */
  let checkConstraintsByTable = new Map();
  let unnamedCheckCounter = 0;

  /** @type {Map<string, Set<string>>} */
  let txAddedConstraintsByTable = new Map();

  /** @type {Set<string>} */
  let txStrongLockedTables = new Set();

  /** @type {Map<string, { displayName: string, values: Set<string> }>} */
  let txAddedEnums = new Map();

  const captureStateSnapshot = () => ({
    sessionHasLockTimeout,
    localHasLockTimeout,
    sessionDefaultSchema,
    localDefaultSchema,
    sessionPgTempFirst,
    localPgTempFirst,
    committedCreatedTables: new Set(committedCreatedTables),
    txCreatedTables: new Set(txCreatedTables),
    committedCreatedTempTables: new Set(committedCreatedTempTables),
    txCreatedTempTables: new Set(txCreatedTempTables),
    txOnCommitDropTempTables: new Set(txOnCommitDropTempTables),
    committedCreatedIndexes: new Map(committedCreatedIndexes),
    txCreatedIndexes: new Map(txCreatedIndexes),
    checkConstraintsByTable: cloneCheckConstraintsMap(checkConstraintsByTable),
    txAddedConstraintsByTable: cloneStringSetMap(txAddedConstraintsByTable),
    txStrongLockedTables: new Set(txStrongLockedTables),
    txAddedEnums: cloneEnumMap(txAddedEnums),
  });

  /**
   * @param {ReturnType<typeof captureStateSnapshot>} snap
   */
  const restoreStateSnapshot = (snap) => {
    sessionHasLockTimeout = snap.sessionHasLockTimeout;
    localHasLockTimeout = snap.localHasLockTimeout;
    sessionDefaultSchema = snap.sessionDefaultSchema;
    localDefaultSchema = snap.localDefaultSchema;
    sessionPgTempFirst = snap.sessionPgTempFirst;
    localPgTempFirst = snap.localPgTempFirst;
    committedCreatedTables = new Set(snap.committedCreatedTables);
    txCreatedTables = new Set(snap.txCreatedTables);
    committedCreatedTempTables = new Set(snap.committedCreatedTempTables);
    txCreatedTempTables = new Set(snap.txCreatedTempTables);
    txOnCommitDropTempTables = new Set(snap.txOnCommitDropTempTables);
    committedCreatedIndexes = new Map(snap.committedCreatedIndexes);
    txCreatedIndexes = new Map(snap.txCreatedIndexes);
    checkConstraintsByTable = cloneCheckConstraintsMap(
      snap.checkConstraintsByTable,
    );
    txAddedConstraintsByTable = cloneStringSetMap(
      snap.txAddedConstraintsByTable,
    );
    txStrongLockedTables = new Set(snap.txStrongLockedTables);
    txAddedEnums = cloneEnumMap(snap.txAddedEnums);
  };

  /**
   * Conservatively merge the current branch state into `merged` (initialized to
   * the pre-conditional baseline):
   * - Positive guarantees (lock_timeout, created tables/temp tables/indexes,
   *   validated CHECK constraints, known schema/pg_temp precedence) are
   *   INTERSECTED so a conditional branch can never establish an unconditional
   *   exemption for code after the branch.
   * - Negative hazards (cleared lock_timeout, unknown schema, dropped tables/
   *   indexes, ON COMMIT DROP, strong locks, added constraints, added enum
   *   values) are UNIONED / propagated conservatively.
   *
   * @param {ReturnType<typeof captureStateSnapshot>} merged
   */
  const mergeCurrentIntoBranchSummary = (merged) => {
    const branchEffectiveLock =
      localHasLockTimeout !== null
        ? localHasLockTimeout
        : sessionHasLockTimeout;
    merged.sessionHasLockTimeout =
      merged.sessionHasLockTimeout && sessionHasLockTimeout;
    if (localHasLockTimeout === false) {
      merged.localHasLockTimeout = false;
    } else if (!branchEffectiveLock && merged.localHasLockTimeout === true) {
      merged.localHasLockTimeout = false;
    } else if (
      merged.localHasLockTimeout === null ||
      localHasLockTimeout === null
    ) {
      merged.localHasLockTimeout =
        merged.localHasLockTimeout === false ? false : null;
    }

    if (sessionDefaultSchema !== merged.sessionDefaultSchema) {
      merged.sessionDefaultSchema = null;
    }
    if (localDefaultSchema !== merged.localDefaultSchema) {
      merged.localDefaultSchema = null;
    }
    const branchEffectivePgTempFirst =
      localPgTempFirst !== null ? localPgTempFirst : sessionPgTempFirst;
    merged.sessionPgTempFirst = merged.sessionPgTempFirst && sessionPgTempFirst;
    if (localPgTempFirst === false) {
      merged.localPgTempFirst = false;
    } else if (!branchEffectivePgTempFirst && merged.localPgTempFirst === true) {
      merged.localPgTempFirst = false;
    } else if (merged.localPgTempFirst === null || localPgTempFirst === null) {
      merged.localPgTempFirst =
        merged.localPgTempFirst === false ? false : null;
    }

    for (const key of [...merged.committedCreatedTables]) {
      if (!committedCreatedTables.has(key)) {
        merged.committedCreatedTables.delete(key);
      }
    }
    for (const key of [...merged.txCreatedTables]) {
      if (!txCreatedTables.has(key)) {
        merged.txCreatedTables.delete(key);
      }
    }
    for (const name of [...merged.committedCreatedTempTables]) {
      if (!committedCreatedTempTables.has(name)) {
        merged.committedCreatedTempTables.delete(name);
      }
    }
    for (const name of [...merged.txCreatedTempTables]) {
      if (!txCreatedTempTables.has(name)) {
        merged.txCreatedTempTables.delete(name);
      }
    }
    for (const name of txOnCommitDropTempTables) {
      merged.txOnCommitDropTempTables.add(name);
    }
    for (const idxKey of [...merged.committedCreatedIndexes.keys()]) {
      if (!committedCreatedIndexes.has(idxKey)) {
        merged.committedCreatedIndexes.delete(idxKey);
      }
    }
    for (const idxKey of [...merged.txCreatedIndexes.keys()]) {
      if (!txCreatedIndexes.has(idxKey)) {
        merged.txCreatedIndexes.delete(idxKey);
      }
    }

    for (const [tblKey, mergedChecks] of merged.checkConstraintsByTable) {
      const curChecks = checkConstraintsByTable.get(tblKey);
      if (!curChecks) {
        merged.checkConstraintsByTable.delete(tblKey);
        continue;
      }
      for (const [cname, minfo] of [...mergedChecks.entries()]) {
        const cinfo = curChecks.get(cname);
        if (!cinfo) {
          mergedChecks.delete(cname);
        } else {
          minfo.validated = minfo.validated && cinfo.validated;
          minfo.addedInCurrentTx =
            minfo.addedInCurrentTx || cinfo.addedInCurrentTx;
        }
      }
    }

    for (const [tblKey, cset] of txAddedConstraintsByTable) {
      let target = merged.txAddedConstraintsByTable.get(tblKey);
      if (!target) {
        target = new Set();
        merged.txAddedConstraintsByTable.set(tblKey, target);
      }
      for (const cname of cset) target.add(cname);
    }
    for (const tblKey of txStrongLockedTables) {
      merged.txStrongLockedTables.add(tblKey);
    }
    for (const [ekey, eentry] of txAddedEnums) {
      let target = merged.txAddedEnums.get(ekey);
      if (!target) {
        target = { displayName: eentry.displayName, values: new Set() };
        merged.txAddedEnums.set(ekey, target);
      }
      for (const val of eentry.values) target.values.add(val);
    }
  };

  /** @type {null | ReturnType<typeof captureStateSnapshot>} */
  let txStartSnapshot = null;

  /** @type {Array<{ name: string, snap: ReturnType<typeof captureStateSnapshot> }>} */
  let savepointStack = [];

  /**
   * Retire all created indexes owned by `tableKey` from both tx and committed maps.
   * @param {string} tableKey
   */
  const retireIndexesForTable = (tableKey) => {
    for (const [idxKey, ownerTableKey] of [...txCreatedIndexes.entries()]) {
      if (ownerTableKey === tableKey) txCreatedIndexes.delete(idxKey);
    }
    for (const [idxKey, ownerTableKey] of [
      ...committedCreatedIndexes.entries(),
    ]) {
      if (ownerTableKey === tableKey) committedCreatedIndexes.delete(idxKey);
    }
  };

  /**
   * Commit transaction-scoped created tables/temp tables/indexes, dropping any
   * `ON COMMIT DROP` temp tables and their dependent indexes.
   */
  const promoteTxObjectsOnCommit = () => {
    for (const t of txCreatedTables) committedCreatedTables.add(t);
    for (const t of txCreatedTempTables) {
      if (txOnCommitDropTempTables.has(t)) {
        committedCreatedTempTables.delete(t);
        retireIndexesForTable(`pg_temp\0${t}`);
      } else {
        committedCreatedTempTables.add(t);
      }
    }
    for (const t of txOnCommitDropTempTables) {
      committedCreatedTempTables.delete(t);
      retireIndexesForTable(`pg_temp\0${t}`);
    }
    for (const [idxKey, ownerTableKey] of txCreatedIndexes.entries()) {
      const isDroppedOnCommit =
        ownerTableKey.startsWith("pg_temp\0") &&
        txOnCommitDropTempTables.has(ownerTableKey.slice("pg_temp\0".length));
      if (!isDroppedOnCommit) {
        committedCreatedIndexes.set(idxKey, ownerTableKey);
      }
    }
    for (const tableMap of checkConstraintsByTable.values()) {
      for (const info of tableMap.values()) {
        info.addedInCurrentTx = false;
      }
    }
    txCreatedTables = new Set();
    txCreatedTempTables = new Set();
    txOnCommitDropTempTables = new Set();
    txCreatedIndexes = new Map();
    txAddedConstraintsByTable = new Map();
    txStrongLockedTables = new Set();
    txAddedEnums = new Map();
  };

  /**
   * Retire a dropped created table (and its dependent indexes and check metadata)
   * following PostgreSQL schema/pg_temp resolution order.
   * @param {string} rawIdent
   * @param {boolean} inTxScope
   */
  const retireCreatedTableRef = (rawIdent, inTxScope = inExplicitTx) => {
    const ref = parseTableRef(rawIdent);
    if (!ref.name) return;
    if (ref.isQualified) {
      if (ref.explicitSchema === "pg_temp") {
        txCreatedTempTables.delete(ref.name);
        committedCreatedTempTables.delete(ref.name);
        txOnCommitDropTempTables.delete(ref.name);
        const key = `pg_temp\0${ref.name}`;
        retireIndexesForTable(key);
        checkConstraintsByTable.delete(key);
        txAddedConstraintsByTable.delete(key);
      } else {
        const key = `${ref.explicitSchema}\0${ref.name}`;
        txCreatedTables.delete(key);
        committedCreatedTables.delete(key);
        retireIndexesForTable(key);
        checkConstraintsByTable.delete(key);
        txAddedConstraintsByTable.delete(key);
      }
      return;
    }
    if (isPgTempFirst(inTxScope) && hasCreatedTempTable(ref.name)) {
      txCreatedTempTables.delete(ref.name);
      committedCreatedTempTables.delete(ref.name);
      txOnCommitDropTempTables.delete(ref.name);
      const key = `pg_temp\0${ref.name}`;
      retireIndexesForTable(key);
      checkConstraintsByTable.delete(key);
      txAddedConstraintsByTable.delete(key);
      return;
    }
    const defSchema = getCurrentDefaultSchema(inTxScope);
    if (defSchema !== null) {
      const key = `${defSchema}\0${ref.name}`;
      txCreatedTables.delete(key);
      committedCreatedTables.delete(key);
      retireIndexesForTable(key);
      checkConstraintsByTable.delete(key);
      txAddedConstraintsByTable.delete(key);
    }
  };

  /**
   * Retire a dropped created index following PostgreSQL resolution order.
   * @param {string} rawIdent
   * @param {boolean} inTxScope
   */
  const retireCreatedIndexRef = (rawIdent, inTxScope = inExplicitTx) => {
    const ref = parseTableRef(rawIdent);
    if (!ref.name) return;
    if (ref.isQualified) {
      const key = `${ref.explicitSchema}\0${ref.name}`;
      txCreatedIndexes.delete(key);
      committedCreatedIndexes.delete(key);
      return;
    }
    if (isPgTempFirst(inTxScope)) {
      const tempKey = `pg_temp\0${ref.name}`;
      if (txCreatedIndexes.has(tempKey) || committedCreatedIndexes.has(tempKey)) {
        txCreatedIndexes.delete(tempKey);
        committedCreatedIndexes.delete(tempKey);
        return;
      }
    }
    const defSchema = getCurrentDefaultSchema(inTxScope);
    if (defSchema !== null) {
      const key = `${defSchema}\0${ref.name}`;
      txCreatedIndexes.delete(key);
      committedCreatedIndexes.delete(key);
    }
  };

  /**
   * Rename a tracked created table (and update dependent index ownership and
   * check constraint metadata) so the old name is no longer exempted.
   * @param {string} rawOldIdent
   * @param {string} newName
   * @param {boolean} inTxScope
   */
  const renameCreatedTableRef = (rawOldIdent, newName, inTxScope) => {
    const ref = parseTableRef(rawOldIdent);
    if (!ref.name || !newName) return;
    const isTempTarget =
      (ref.isQualified &&
        (ref.explicitSchema === "pg_temp" ||
          /^pg_temp_\d+$/.test(ref.explicitSchema))) ||
      (!ref.isQualified &&
        isPgTempFirst(inTxScope) &&
        hasCreatedTempTable(ref.name));
    if (isTempTarget) {
      const oldKey = `pg_temp\0${ref.name}`;
      const newKey = `pg_temp\0${newName}`;
      if (txCreatedTempTables.delete(ref.name)) {
        txCreatedTempTables.add(newName);
      }
      if (committedCreatedTempTables.delete(ref.name)) {
        committedCreatedTempTables.add(newName);
      }
      if (txOnCommitDropTempTables.delete(ref.name)) {
        txOnCommitDropTempTables.add(newName);
      }
      for (const [idxKey, owner] of txCreatedIndexes.entries()) {
        if (owner === oldKey) txCreatedIndexes.set(idxKey, newKey);
      }
      for (const [idxKey, owner] of committedCreatedIndexes.entries()) {
        if (owner === oldKey) committedCreatedIndexes.set(idxKey, newKey);
      }
      if (checkConstraintsByTable.has(oldKey)) {
        checkConstraintsByTable.set(newKey, checkConstraintsByTable.get(oldKey));
        checkConstraintsByTable.delete(oldKey);
      }
      if (txAddedConstraintsByTable.has(oldKey)) {
        txAddedConstraintsByTable.set(
          newKey,
          txAddedConstraintsByTable.get(oldKey),
        );
        txAddedConstraintsByTable.delete(oldKey);
      }
      return;
    }
    const schema = ref.isQualified
      ? ref.explicitSchema
      : getCurrentDefaultSchema(inTxScope);
    if (schema === null) return;
    const oldKey = `${schema}\0${ref.name}`;
    const newKey = `${schema}\0${newName}`;
    if (txCreatedTables.delete(oldKey)) txCreatedTables.add(newKey);
    if (committedCreatedTables.delete(oldKey)) {
      committedCreatedTables.add(newKey);
    }
    for (const [idxKey, owner] of txCreatedIndexes.entries()) {
      if (owner === oldKey) txCreatedIndexes.set(idxKey, newKey);
    }
    for (const [idxKey, owner] of committedCreatedIndexes.entries()) {
      if (owner === oldKey) committedCreatedIndexes.set(idxKey, newKey);
    }
    if (checkConstraintsByTable.has(oldKey)) {
      checkConstraintsByTable.set(newKey, checkConstraintsByTable.get(oldKey));
      checkConstraintsByTable.delete(oldKey);
    }
    if (txAddedConstraintsByTable.has(oldKey)) {
      txAddedConstraintsByTable.set(
        newKey,
        txAddedConstraintsByTable.get(oldKey),
      );
      txAddedConstraintsByTable.delete(oldKey);
    }
  };

  /**
   * Rename a tracked created index so the old name is no longer exempted.
   * @param {string} rawOldIdent
   * @param {string} newName
   * @param {boolean} inTxScope
   */
  const renameCreatedIndexRef = (rawOldIdent, newName, inTxScope) => {
    const ref = parseTableRef(rawOldIdent);
    if (!ref.name || !newName) return;
    const moveKey = (oldKey, newKey) => {
      if (txCreatedIndexes.has(oldKey)) {
        txCreatedIndexes.set(newKey, txCreatedIndexes.get(oldKey));
        txCreatedIndexes.delete(oldKey);
      }
      if (committedCreatedIndexes.has(oldKey)) {
        committedCreatedIndexes.set(newKey, committedCreatedIndexes.get(oldKey));
        committedCreatedIndexes.delete(oldKey);
      }
    };
    if (ref.isQualified) {
      moveKey(`${ref.explicitSchema}\0${ref.name}`, `${ref.explicitSchema}\0${newName}`);
      return;
    }
    if (isPgTempFirst(inTxScope)) {
      const tempOld = `pg_temp\0${ref.name}`;
      if (txCreatedIndexes.has(tempOld) || committedCreatedIndexes.has(tempOld)) {
        moveKey(tempOld, `pg_temp\0${newName}`);
        return;
      }
    }
    const defSchema = getCurrentDefaultSchema(inTxScope);
    if (defSchema !== null) {
      moveKey(`${defSchema}\0${ref.name}`, `${defSchema}\0${newName}`);
    }
  };

  const getCurrentDefaultSchema = (inTxScope = inExplicitTx) =>
    inTxScope && localDefaultSchema !== undefined
      ? localDefaultSchema
      : sessionDefaultSchema;

  const isPgTempFirst = (inTxScope = inExplicitTx) =>
    inTxScope && localPgTempFirst !== null
      ? localPgTempFirst
      : sessionPgTempFirst;

  const hasCreatedTempTable = (tempName) =>
    committedCreatedTempTables.has(tempName) ||
    txCreatedTempTables.has(tempName);

  const hasCreatedPermanentTable = (tableKey) =>
    committedCreatedTables.has(tableKey) || txCreatedTables.has(tableKey);

  const isCreatedTableRef = (rawIdent, inTxScope = inExplicitTx) => {
    const ref = parseTableRef(rawIdent);
    if (!ref.name) return false;
    if (ref.isQualified) {
      if (ref.explicitSchema === "pg_temp") {
        return hasCreatedTempTable(ref.name);
      }
      return hasCreatedPermanentTable(`${ref.explicitSchema}\0${ref.name}`);
    }
    if (isPgTempFirst(inTxScope) && hasCreatedTempTable(ref.name)) {
      return true;
    }
    const defSchema = getCurrentDefaultSchema(inTxScope);
    if (defSchema === null) return false;
    return hasCreatedPermanentTable(`${defSchema}\0${ref.name}`);
  };

  const resolveTableKey = (rawIdent, inTxScope = inExplicitTx) => {
    const ref = parseTableRef(rawIdent);
    if (ref.isQualified) {
      return `${ref.explicitSchema}\0${ref.name}`;
    }
    if (isPgTempFirst(inTxScope) && hasCreatedTempTable(ref.name)) {
      return `pg_temp\0${ref.name}`;
    }
    const defSchema = getCurrentDefaultSchema(inTxScope);
    return canonicalObjectKey(rawIdent, defSchema ?? "\0unqualified");
  };

  const resolveTableSchema = (rawIdent, inTxScope = inExplicitTx) => {
    const ref = parseTableRef(rawIdent);
    if (ref.isQualified) return ref.explicitSchema;
    if (isPgTempFirst(inTxScope) && hasCreatedTempTable(ref.name)) {
      return "pg_temp";
    }
    return getCurrentDefaultSchema(inTxScope);
  };

  const isCreatedIndexRef = (rawIdent, inTxScope = inExplicitTx) => {
    const ref = parseTableRef(rawIdent);
    if (!ref.name) return false;
    if (ref.isQualified) {
      const key = `${ref.explicitSchema}\0${ref.name}`;
      return committedCreatedIndexes.has(key) || txCreatedIndexes.has(key);
    }
    if (isPgTempFirst(inTxScope)) {
      const tempKey = `pg_temp\0${ref.name}`;
      if (
        committedCreatedIndexes.has(tempKey) ||
        txCreatedIndexes.has(tempKey)
      ) {
        return true;
      }
    }
    const defSchema = getCurrentDefaultSchema(inTxScope);
    if (defSchema === null) return false;
    const key = `${defSchema}\0${ref.name}`;
    return committedCreatedIndexes.has(key) || txCreatedIndexes.has(key);
  };

  const hasEffectiveLockTimeout = (inTxScope = inExplicitTx) =>
    inTxScope && localHasLockTimeout !== null
      ? localHasLockTimeout
      : sessionHasLockTimeout;

  const maybeReportMissingLockTimeout = (
    stmt,
    allows,
    inTxScope,
    detail = null,
  ) => {
    if (
      !hasEffectiveLockTimeout(inTxScope) &&
      !reportedMissingLockTimeout &&
      !isRuleAllowed(allows, "MISSING_LOCK_TIMEOUT")
    ) {
      reportedMissingLockTimeout = true;
      violations.push({
        rule: "MISSING_LOCK_TIMEOUT",
        line: stmt.startLine,
        filename,
        message:
          detail ??
          "DDL statement appears without an active positive `SET lock_timeout` (or `SET LOCAL lock_timeout` inside an explicit `BEGIN` transaction) in this migration.",
      });
    }
  };

  /**
   * Apply a parsed timeout update (from `SET` or `set_config`).
   * @param {{ setting: string, scope: "SESSION" | "LOCAL" | "UNKNOWN", kind: "positive" | "zero" | "default" | "invalid", rawValue: string }} update
   * @param {{ startLine: number }} stmt
   * @param {Array<{ rules: Set<string> | null, reason: string }>} allows
   * @param {boolean} inTxScope
   */
  const applyTimeoutSetting = (update, stmt, allows, inTxScope) => {
    if (update.scope === "LOCAL" && !inTxScope) {
      if (!isRuleAllowed(allows, "SET_LOCAL_OUTSIDE_TX")) {
        violations.push({
          rule: "SET_LOCAL_OUTSIDE_TX",
          line: stmt.startLine,
          filename,
          message: `SET LOCAL ${update.setting} outside an explicit BEGIN transaction is silently ineffective under Prisma 7.10 statement splitting. Use session-level \`SET ${update.setting} = ...\` or wrap the block in explicit \`BEGIN; ... COMMIT;\`.`,
        });
      }
      if (
        update.kind === "zero" &&
        !isRuleAllowed(allows, "UNSAFE_TIMEOUT_OVERRIDE")
      ) {
        violations.push({
          rule: "UNSAFE_TIMEOUT_OVERRIDE",
          line: stmt.startLine,
          filename,
          message: `Setting ${update.setting} to ${update.rawValue} disables timeout protection.`,
        });
      }
      return;
    }

    if (update.scope === "UNKNOWN") {
      if (
        update.kind === "zero" &&
        !isRuleAllowed(allows, "UNSAFE_TIMEOUT_OVERRIDE")
      ) {
        violations.push({
          rule: "UNSAFE_TIMEOUT_OVERRIDE",
          line: stmt.startLine,
          filename,
          message: `Setting ${update.setting} to ${update.rawValue} disables timeout protection; use a positive bounded duration or add an explicit allow comment.`,
        });
      }
      if (update.setting === "lock_timeout") {
        sessionHasLockTimeout = false;
        localHasLockTimeout = false;
      }
      return;
    }

    if (update.kind === "zero") {
      if (!isRuleAllowed(allows, "UNSAFE_TIMEOUT_OVERRIDE")) {
        violations.push({
          rule: "UNSAFE_TIMEOUT_OVERRIDE",
          line: stmt.startLine,
          filename,
          message: `Setting ${update.setting} to ${update.rawValue} disables timeout protection; use a positive bounded duration or add an explicit allow comment.`,
        });
      }
      if (update.setting === "lock_timeout") {
        if (update.scope === "LOCAL") {
          localHasLockTimeout = false;
        } else {
          sessionHasLockTimeout = false;
          localHasLockTimeout = null;
        }
      }
      return;
    }

    if (update.kind === "default" || update.kind === "invalid") {
      if (update.setting === "lock_timeout") {
        if (update.scope === "LOCAL") {
          localHasLockTimeout = false;
        } else {
          sessionHasLockTimeout = false;
          localHasLockTimeout = null;
        }
      }
      return;
    }

    if (update.kind === "positive") {
      if (update.setting === "lock_timeout") {
        if (update.scope === "LOCAL") {
          localHasLockTimeout = true;
        } else {
          sessionHasLockTimeout = true;
          localHasLockTimeout = null;
        }
        reportedMissingLockTimeout = false;
      }
    }
  };

  /**
   * Apply a `search_path` update (from `SET search_path` or `set_config`).
   * @param {{ scope: "SESSION" | "LOCAL" | "UNKNOWN", defaultSchema: string | null, pgTempFirst: boolean }} update
   * @param {boolean} inTxScope
   */
  const applySearchPathSetting = (update, inTxScope) => {
    if (update.scope === "LOCAL") {
      if (inTxScope) {
        localDefaultSchema = update.defaultSchema;
        localPgTempFirst = update.pgTempFirst;
      }
      return;
    }
    if (update.scope === "UNKNOWN") {
      sessionDefaultSchema = null;
      localDefaultSchema = null;
      sessionPgTempFirst = false;
      localPgTempFirst = false;
      return;
    }
    sessionDefaultSchema = update.defaultSchema;
    sessionPgTempFirst = update.pgTempFirst;
    localDefaultSchema = undefined;
    localPgTempFirst = null;
  };

  /**
   * Extract and apply any `[pg_catalog.]set_config(...)` calls in a statement
   * or expression. Positive `lock_timeout` protection is granted ONLY when
   * `canGrantPositive` is true; negative/invalidating effects always apply.
   *
   * @param {ReturnType<typeof parseStatements>["statements"][number]} stmt
   * @param {Array<{ rules: Set<string> | null, reason: string }>} allows
   * @param {boolean} inTxScope
   * @param {boolean} canGrantPositive
   */
  const applySetConfigCallsFromStmt = (
    stmt,
    allows,
    inTxScope,
    canGrantPositive,
  ) => {
    const maskedText = maskQuotedIdentifiers(stmt.text);
    const isDeferredRoutine =
      /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\b/i.test(
        maskedText,
      );
    const source = isDeferredRoutine
      ? stmt.indexedNoDollarText
      : stmt.indexedText;
    const setConfigCalls = extractSetConfigCalls(source, stmt.literals);
    for (const call of setConfigCalls) {
      if (call.setting === null) {
        // Unknown dynamic GUC name: conservatively invalidate lock_timeout & search_path.
        sessionHasLockTimeout = false;
        localHasLockTimeout = false;
        sessionDefaultSchema = null;
        localDefaultSchema = null;
        sessionPgTempFirst = false;
        localPgTempFirst = false;
        continue;
      }
      if (TIMEOUT_SETTINGS.has(call.setting)) {
        /** @type {"positive" | "zero" | "default" | "invalid"} */
        let kind = "invalid";
        let rawValue = "dynamic value";
        if (call.valueArg.kind === "null") {
          kind = "default";
          rawValue = "NULL";
        } else if (call.valueArg.kind === "literal") {
          rawValue = `'${call.valueArg.value}'`;
          kind =
            call.valueArg.value.trim() === ""
              ? "zero"
              : classifyTimeoutValue(call.valueArg.value);
        } else {
          rawValue = call.valueArg.raw || "dynamic value";
          kind = "invalid";
        }
        if (kind === "positive" && !canGrantPositive) {
          if (call.scope === "LOCAL" && !inTxScope) {
            applyTimeoutSetting(
              { setting: call.setting, scope: call.scope, kind, rawValue },
              stmt,
              allows,
              inTxScope,
            );
          }
          continue;
        }
        applyTimeoutSetting(
          {
            setting: call.setting,
            scope: call.scope,
            kind,
            rawValue,
          },
          stmt,
          allows,
          inTxScope,
        );
      } else if (call.setting === "search_path") {
        if (!canGrantPositive) {
          applySearchPathSetting(
            { scope: call.scope, defaultSchema: null, pgTempFirst: false },
            inTxScope,
          );
        } else if (call.valueArg.kind === "null") {
          applySearchPathSetting(
            {
              scope: call.scope,
              defaultSchema: "public",
              pgTempFirst: true,
            },
            inTxScope,
          );
        } else if (call.valueArg.kind === "literal") {
          const parsedSp = parseSearchPathString(call.valueArg.value);
          applySearchPathSetting({ scope: call.scope, ...parsedSp }, inTxScope);
        } else {
          applySearchPathSetting(
            { scope: call.scope, defaultSchema: null, pgTempFirst: false },
            inTxScope,
          );
        }
      }
    }
  };

  const ALTER_INDEX_RENAME_RE = new RegExp(
    `^ALTER\\s+INDEX\\s+(?:IF\\s+EXISTS\\s+)?(${TABLE_IDENT})\\s+RENAME\\s+TO\\s+(${IDENT_PART})\\s*$`,
    "i",
  );
  const RENAME_TABLE_CLAUSE_RE = new RegExp(
    `^RENAME\\s+TO\\s+(${IDENT_PART})(?=[\\s;,]|$)`,
    "i",
  );
  const DISCARD_STMT_RE = /^DISCARD\s+(ALL|TEMP|TEMPORARY)\b/i;
  const PARTITION_OF_RE = new RegExp(
    `\\bPARTITION\\s+OF\\s+(${TABLE_IDENT})(?=[\\s(;,]|$)`,
    "i",
  );

  /**
   * Lint a single parsed SQL statement (either top-level or extracted from an
   * immediately-executed `DO` block).
   *
   * @param {ReturnType<typeof parseStatements>["statements"][number]} stmt
   * @param {{ inDoBlock: boolean, outerAllows: Array<{ rules: Set<string> | null, reason: string }>, doEnumVars?: Map<string, { typeRaw: string, isArraySuffix: boolean }> }} opts
   */
  function lintStatement(stmt, opts) {
    const { inDoBlock, outerAllows, doEnumVars = null } = opts;
    const inTxScope = inExplicitTx || inDoBlock;
    const text = stmt.text;
    const maskedText = maskQuotedIdentifiers(text);
    const allows = [...fileAllows, ...outerAllows, ...stmt.allows];

    // 0. Immediately-executed DO blocks: extract and lint inner SQL statements,
    //    declarations, and condition expressions with conservative branch isolation.
    if (/^DO\b/i.test(maskedText)) {
      const savedLocalLock = localHasLockTimeout;
      const savedLocalSchema = localDefaultSchema;
      const savedLocalPgTempFirst = localPgTempFirst;
      const savedTxStartSnapshot = txStartSnapshot;
      if (!inExplicitTx) {
        txStartSnapshot = captureStateSnapshot();
      }
      const doOuterAllows = [...outerAllows, ...stmt.allows];

      for (const lit of stmt.literals) {
        const events = extractDoBlockEvents(lit.value, stmt.startLine);
        /** @type {Array<{ base: ReturnType<typeof captureStateSnapshot>, merged: ReturnType<typeof captureStateSnapshot>, isEarlyReturnGuard?: boolean }>} */
        const conditionalStack = [];
        /** @type {Map<string, { typeRaw: string, isArraySuffix: boolean }>} */
        const blockEnumVars = new Map();
        let sawPossibleEarlyReturn = false;

        for (const ev of events) {
          if (ev.kind === "begin_block") {
            continue;
          }
          if (ev.kind === "enter_conditional") {
            conditionalStack.push({
              base: captureStateSnapshot(),
              merged: captureStateSnapshot(),
            });
            continue;
          }
          if (ev.kind === "next_branch") {
            const top = conditionalStack[conditionalStack.length - 1];
            if (top && !top.isEarlyReturnGuard) {
              mergeCurrentIntoBranchSummary(top.merged);
              restoreStateSnapshot(top.base);
            }
            continue;
          }
          if (ev.kind === "exit_conditional") {
            const top = conditionalStack[conditionalStack.length - 1];
            if (top && !top.isEarlyReturnGuard) {
              conditionalStack.pop();
              mergeCurrentIntoBranchSummary(top.merged);
              restoreStateSnapshot(top.merged);
              // If an earlier branch executed `RETURN;`, all subsequent
              // statements in this DO block are now conditional on not having
              // returned early.
              if (sawPossibleEarlyReturn && conditionalStack.length === 0) {
                conditionalStack.push({
                  base: captureStateSnapshot(),
                  merged: captureStateSnapshot(),
                  isEarlyReturnGuard: true,
                });
              }
            }
            continue;
          }
          if (ev.kind === "declare") {
            const declAllows = [...fileAllows, ...doOuterAllows, ...ev.stmt.allows];
            applySetConfigCallsFromStmt(ev.stmt, declAllows, true, false);
            const parsedDecl = parsePlpgsqlDeclareVar(ev.stmt.indexedText);
            if (parsedDecl) {
              blockEnumVars.set(parsedDecl.varName, {
                typeRaw: parsedDecl.typeRaw,
                isArraySuffix: parsedDecl.isArraySuffix,
              });
            }
            if (txAddedEnums.size > 0) {
              const usedEnum = findUnsafeEnumInPlpgsqlDeclare(
                ev.stmt,
                txAddedEnums,
                getCurrentDefaultSchema(true),
              );
              if (
                usedEnum &&
                !isRuleAllowed(declAllows, "ENUM_ADD_VALUE_IN_EXPLICIT_TX")
              ) {
                violations.push({
                  rule: "ENUM_ADD_VALUE_IN_EXPLICIT_TX",
                  line: ev.stmt.startLine,
                  filename,
                  message: `Enum "${usedEnum}" had a value added via ALTER TYPE ... ADD VALUE earlier in the same transaction; using it in a DO block DECLARE initializer before COMMIT fails in PostgreSQL. Commit first or place ALTER TYPE ... ADD VALUE in its own transaction.`,
                });
              }
            }
            continue;
          }
          if (ev.kind === "expr") {
            const exprAllows = [...fileAllows, ...doOuterAllows, ...ev.stmt.allows];
            applySetConfigCallsFromStmt(ev.stmt, exprAllows, true, false);
            if (txAddedEnums.size > 0) {
              const usedEnum = findUnsafeEnumUsageInTx(
                ev.stmt,
                txAddedEnums,
                getCurrentDefaultSchema(true),
              );
              if (
                usedEnum &&
                !isRuleAllowed(exprAllows, "ENUM_ADD_VALUE_IN_EXPLICIT_TX")
              ) {
                violations.push({
                  rule: "ENUM_ADD_VALUE_IN_EXPLICIT_TX",
                  line: ev.stmt.startLine,
                  filename,
                  message: `Enum "${usedEnum}" had a value added via ALTER TYPE ... ADD VALUE earlier in the same transaction; using it in a DO block control-flow condition before COMMIT fails in PostgreSQL. Commit first or place ALTER TYPE ... ADD VALUE in its own transaction.`,
                });
              }
            }
            continue;
          }
          if (ev.kind === "stmt") {
            if (/^RETURN(?![A-Za-z0-9_$\u0080-\uFFFF])/i.test(maskQuotedIdentifiers(ev.stmt.text))) {
              sawPossibleEarlyReturn = true;
              if (conditionalStack.length === 0) {
                conditionalStack.push({
                  base: captureStateSnapshot(),
                  merged: captureStateSnapshot(),
                  isEarlyReturnGuard: true,
                });
              }
              continue;
            }
            lintStatement(ev.stmt, {
              inDoBlock: true,
              outerAllows: doOuterAllows,
              doEnumVars: blockEnumVars,
            });
          }
        }

        // Conservatively close any unbalanced conditional or early-return guard
        // frames so partial branches can never leak positive exemptions out of the DO block.
        while (conditionalStack.length > 0) {
          const top = conditionalStack.pop();
          mergeCurrentIntoBranchSummary(top.merged);
          restoreStateSnapshot(top.merged);
        }
      }

      if (!inExplicitTx) {
        promoteTxObjectsOnCommit();
        localHasLockTimeout = savedLocalLock;
        localDefaultSchema = savedLocalSchema;
        localPgTempFirst = savedLocalPgTempFirst;
        txStartSnapshot = savedTxStartSnapshot;
      }
      return;
    }

    // 0b. PL/pgSQL EXECUTE inside a DO block
    if (inDoBlock && /^EXECUTE\b/i.test(maskedText)) {
      const execBody = stmt.indexedText.replace(/^EXECUTE\b/i, "").trim();
      const intoPos = findTopLevelPlpgsqlKeyword(execBody, 0, /^INTO\b/i);
      const usingPos = findTopLevelPlpgsqlKeyword(execBody, 0, /^USING\b/i);
      const cutIdx = Math.min(
        intoPos ? intoPos.index : execBody.length,
        usingPos ? usingPos.index : execBody.length,
      );
      const sqlExpr = unwrapOuterParens(execBody.slice(0, cutIdx));
      const litMatch = /^'\0(\d+)\0'$/.exec(sqlExpr);
      if (litMatch) {
        const dynSql = stmt.literals[Number(litMatch[1])]?.value ?? "";
        const dynParsed = parseStatements(dynSql);
        for (const dynStmt of dynParsed.statements) {
          lintStatement(
            {
              ...dynStmt,
              startLine: stmt.startLine,
              allows: [...dynParsed.fileAllows, ...dynStmt.allows],
            },
            {
              inDoBlock: true,
              outerAllows: [...outerAllows, ...stmt.allows],
            },
          );
        }
      } else {
        maybeReportMissingLockTimeout(stmt, allows, inTxScope);
        if (!isRuleAllowed(allows, "DESTRUCTIVE_DDL")) {
          violations.push({
            rule: "DESTRUCTIVE_DDL",
            line: stmt.startLine,
            filename,
            message: `Dynamic EXECUTE inside a DO block cannot be statically verified for lock/DDL safety; use static SQL or add an explicit allow comment after reviewing lock/downtime impact.`,
          });
        }
      }
      return;
    }

    // 1. Transaction control statements (top-level only)
    if (!inDoBlock && BEGIN_TX_RE.test(maskedText)) {
      if (!inExplicitTx) {
        inExplicitTx = true;
        localHasLockTimeout = null;
        localDefaultSchema = undefined;
        localPgTempFirst = null;
        txCreatedTables = new Set();
        txCreatedTempTables = new Set();
        txOnCommitDropTempTables = new Set();
        txCreatedIndexes = new Map();
        txAddedConstraintsByTable = new Map();
        txStrongLockedTables = new Set();
        txAddedEnums = new Map();
        savepointStack = [];
        txStartSnapshot = captureStateSnapshot();
      }
      return;
    }

    if (!inDoBlock) {
      const savepointMatch = SAVEPOINT_RE.exec(text);
      if (savepointMatch) {
        if (inExplicitTx) {
          savepointStack.push({
            name: normalizeIdentPart(savepointMatch[1]),
            snap: captureStateSnapshot(),
          });
        }
        return;
      }

      const releaseMatch = RELEASE_SAVEPOINT_RE.exec(text);
      if (releaseMatch) {
        if (inExplicitTx) {
          const target = normalizeIdentPart(releaseMatch[1]);
          for (let idx = savepointStack.length - 1; idx >= 0; idx -= 1) {
            if (savepointStack[idx].name === target) {
              savepointStack.splice(idx);
              break;
            }
          }
        }
        return;
      }

      const rollbackToMatch = ROLLBACK_TO_SAVEPOINT_RE.exec(text);
      if (rollbackToMatch) {
        if (inExplicitTx) {
          const target = normalizeIdentPart(rollbackToMatch[1]);
          for (let idx = savepointStack.length - 1; idx >= 0; idx -= 1) {
            if (savepointStack[idx].name === target) {
              restoreStateSnapshot(savepointStack[idx].snap);
              savepointStack.splice(idx + 1);
              break;
            }
          }
        }
        return;
      }

      const commitMatch = COMMIT_TX_RE.exec(maskedText);
      if (commitMatch) {
        if (inExplicitTx) {
          promoteTxObjectsOnCommit();
          savepointStack = [];
          localHasLockTimeout = null;
          localDefaultSchema = undefined;
          localPgTempFirst = null;
          const chained = /\bAND\s+CHAIN$/i.test(maskedText);
          if (chained) {
            inExplicitTx = true;
            txStartSnapshot = captureStateSnapshot();
          } else {
            inExplicitTx = false;
            txStartSnapshot = null;
          }
        }
        return;
      }

      const rollbackMatch = ROLLBACK_TX_RE.exec(maskedText);
      if (rollbackMatch) {
        if (inExplicitTx) {
          if (txStartSnapshot) {
            restoreStateSnapshot(txStartSnapshot);
          }
          txCreatedTables = new Set();
          txCreatedTempTables = new Set();
          txOnCommitDropTempTables = new Set();
          txCreatedIndexes = new Map();
          txAddedConstraintsByTable = new Map();
          txStrongLockedTables = new Set();
          txAddedEnums = new Map();
          savepointStack = [];
          localHasLockTimeout = null;
          localDefaultSchema = undefined;
          localPgTempFirst = null;
          const chained = /\bAND\s+CHAIN$/i.test(maskedText);
          if (chained) {
            inExplicitTx = true;
            txStartSnapshot = captureStateSnapshot();
          } else {
            inExplicitTx = false;
            txStartSnapshot = null;
          }
        }
        return;
      }
    } else {
      // PostgreSQL 11+ supports `COMMIT [AND [NO] CHAIN]` and
      // `ROLLBACK [AND [NO] CHAIN]` inside standalone `DO` blocks, immediately
      // starting a new implicit transaction afterward.
      if (COMMIT_TX_RE.test(maskedText)) {
        promoteTxObjectsOnCommit();
        localHasLockTimeout = null;
        localDefaultSchema = undefined;
        localPgTempFirst = null;
        txStartSnapshot = captureStateSnapshot();
        return;
      }
      if (ROLLBACK_TX_RE.test(maskedText)) {
        if (txStartSnapshot) {
          restoreStateSnapshot(txStartSnapshot);
        }
        txCreatedTables = new Set();
        txCreatedTempTables = new Set();
        txOnCommitDropTempTables = new Set();
        txCreatedIndexes = new Map();
        txAddedConstraintsByTable = new Map();
        txStrongLockedTables = new Set();
        txAddedEnums = new Map();
        localHasLockTimeout = null;
        localDefaultSchema = undefined;
        localPgTempFirst = null;
        txStartSnapshot = captureStateSnapshot();
        return;
      }
    }

    // 2. Timeout / search_path SET, RESET, DISCARD, and set_config(...) statements
    const timeoutSet = parseTimeoutSetStatement(stmt.rawText);
    if (timeoutSet) {
      applyTimeoutSetting(timeoutSet, stmt, allows, inTxScope);
      return;
    }

    const searchPathSet = parseSearchPathSetStatement(stmt.rawText);
    if (searchPathSet) {
      applySearchPathSetting(searchPathSet, inTxScope);
      return;
    }

    const resetMatch = RESET_STMT_RE.exec(text);
    if (resetMatch) {
      const rawTarget = resetMatch[1];
      const isAll = /^ALL$/i.test(rawTarget);
      const target = isAll ? "all" : normalizeGucName(rawTarget);
      if (target === "lock_timeout" || target === "all") {
        sessionHasLockTimeout = false;
        localHasLockTimeout = null;
      }
      if (target === "search_path" || target === "all") {
        sessionDefaultSchema = "public";
        sessionPgTempFirst = true;
        localDefaultSchema = undefined;
        localPgTempFirst = null;
      }
      if (isAll || TIMEOUT_SETTINGS.has(target) || target === "search_path") {
        return;
      }
    }

    const discardMatch = DISCARD_STMT_RE.exec(maskedText);
    if (discardMatch) {
      const target = discardMatch[1].toUpperCase();
      committedCreatedTempTables.clear();
      txCreatedTempTables.clear();
      txOnCommitDropTempTables.clear();
      for (const [idxKey, owner] of [...committedCreatedIndexes.entries()]) {
        if (owner.startsWith("pg_temp\0")) {
          committedCreatedIndexes.delete(idxKey);
        }
      }
      for (const [idxKey, owner] of [...txCreatedIndexes.entries()]) {
        if (owner.startsWith("pg_temp\0")) {
          txCreatedIndexes.delete(idxKey);
        }
      }
      if (target === "ALL") {
        sessionHasLockTimeout = false;
        localHasLockTimeout = null;
        sessionDefaultSchema = "public";
        sessionPgTempFirst = true;
        localDefaultSchema = undefined;
        localPgTempFirst = null;
      }
      return;
    }

    applySetConfigCallsFromStmt(
      stmt,
      allows,
      inTxScope,
      isUnconditionalSingleRowSetConfigStmt(stmt.indexedText, stmt.literals),
    );

    // 3. Check unsafe enum usage in current transaction scope (explicit tx OR DO block)
    if (inTxScope && txAddedEnums.size > 0) {
      const defSchema = getCurrentDefaultSchema(inTxScope);
      const usedEnum =
        findUnsafeEnumUsageInTx(stmt, txAddedEnums, defSchema) ??
        (inDoBlock && doEnumVars
          ? findUnsafeEnumInPlpgsqlAssign(
              stmt,
              doEnumVars,
              txAddedEnums,
              defSchema,
            )
          : null);
      if (usedEnum && !isRuleAllowed(allows, "ENUM_ADD_VALUE_IN_EXPLICIT_TX")) {
        violations.push({
          rule: "ENUM_ADD_VALUE_IN_EXPLICIT_TX",
          line: stmt.startLine,
          filename,
          message: `Enum "${usedEnum}" had a value added via ALTER TYPE ... ADD VALUE earlier in the same explicit transaction; using it in a direct cast, array cast, typed constant, DEFAULT, CHECK constraint, or DO block before COMMIT fails in PostgreSQL. Commit first or place ALTER TYPE ... ADD VALUE in its own transaction.`,
        });
      }
    }

    // 4. CREATE TABLE: evaluate REFERENCES <existing_parent> and PARTITION OF <existing_parent>
    const createTableMatch = CREATE_TABLE_RE.exec(text);
    if (createTableMatch) {
      const isTempKeyword = Boolean(createTableMatch[1]);
      const hasIfNotExists = Boolean(createTableMatch[2]);
      const rawTableIdent = createTableMatch[3];
      const tableRef = parseTableRef(rawTableIdent);
      const defSchema = getCurrentDefaultSchema(inTxScope);
      const isPgTempSchema = (s) => s === "pg_temp" || /^pg_temp_\d+$/.test(s);
      const isTempTable =
        isTempKeyword ||
        (tableRef.isQualified
          ? isPgTempSchema(tableRef.explicitSchema)
          : defSchema !== null && isPgTempSchema(defSchema));
      const hasOnCommitDrop =
        isTempTable &&
        /\bON\s+COMMIT\s+DROP\b/i.test(stripParenthesizedContent(maskedText));
      const createdTableKey = isTempTable
        ? `pg_temp\0${tableRef.name}`
        : tableRef.isQualified
          ? `${tableRef.explicitSchema}\0${tableRef.name}`
          : defSchema !== null
            ? `${defSchema}\0${tableRef.name}`
            : null;
      const tableDisplay = normalizeTableName(rawTableIdent);

      const referencedParents = extractCreateTableReferencedTables(text).filter(
        (parent) => {
          const parentKey = resolveTableKey(parent.raw, inTxScope);
          if (createdTableKey && parentKey === createdTableKey) return false;
          return !isCreatedTableRef(parent.raw, inTxScope);
        },
      );
      if (referencedParents.length > 0) {
        maybeReportMissingLockTimeout(
          stmt,
          allows,
          inTxScope,
          `CREATE TABLE "${tableDisplay}" references existing parent table(s) (${referencedParents.map((p) => p.display).join(", ")}) without an active positive \`SET lock_timeout\` (acquires SHARE ROW EXCLUSIVE lock on parent table).`,
        );
        if (inTxScope) {
          for (const parent of referencedParents) {
            txStrongLockedTables.add(resolveTableKey(parent.raw, inTxScope));
          }
        }
      }

      const partitionOfMatch = PARTITION_OF_RE.exec(
        stripParenthesizedContent(text),
      );
      if (partitionOfMatch?.[1]) {
        const partParentRaw = partitionOfMatch[1];
        if (!isCreatedTableRef(partParentRaw, inTxScope)) {
          maybeReportMissingLockTimeout(
            stmt,
            allows,
            inTxScope,
            `CREATE TABLE "${tableDisplay}" PARTITION OF existing parent table "${normalizeTableName(partParentRaw)}" without an active positive \`SET lock_timeout\` (acquires ACCESS EXCLUSIVE lock on parent table).`,
          );
          if (inTxScope) {
            txStrongLockedTables.add(resolveTableKey(partParentRaw, inTxScope));
          }
        }
      }

      // Do NOT grant createdTables exemption to `CREATE TABLE IF NOT EXISTS`.
      if (!hasIfNotExists) {
        if (isTempTable) {
          if (inTxScope) {
            txCreatedTempTables.add(tableRef.name);
            if (hasOnCommitDrop) {
              txOnCommitDropTempTables.add(tableRef.name);
            } else {
              txOnCommitDropTempTables.delete(tableRef.name);
            }
          } else if (!hasOnCommitDrop) {
            committedCreatedTempTables.add(tableRef.name);
          }
        } else if (createdTableKey !== null) {
          if (inTxScope) {
            txCreatedTables.add(createdTableKey);
          } else {
            committedCreatedTables.add(createdTableKey);
          }
        }
      }
      return;
    }

    // 5. ALTER TYPE ... ADD VALUE tracking (and lock_timeout check)
    const alterTypeAddValMatch = ALTER_TYPE_ADD_VALUE_RE.exec(stmt.indexedText);
    if (alterTypeAddValMatch) {
      maybeReportMissingLockTimeout(stmt, allows, inTxScope);
      if (inTxScope) {
        const defSchema = getCurrentDefaultSchema(inTxScope);
        const enumKey = canonicalObjectKey(
          alterTypeAddValMatch[1],
          defSchema ?? "\0unqualified",
        );
        const enumDisplay = normalizeTableName(alterTypeAddValMatch[1]);
        const newVal =
          stmt.literals[Number(alterTypeAddValMatch[2])]?.value ?? "";
        const entry = txAddedEnums.get(enumKey) ?? {
          displayName: enumDisplay,
          values: new Set(),
        };
        entry.values.add(newVal);
        txAddedEnums.set(enumKey, entry);
      }
      return;
    }

    // 6. CREATE [UNIQUE] INDEX
    const createIndexMatch = CREATE_INDEX_RE.exec(text);
    if (createIndexMatch) {
      const hasConcurrently = Boolean(createIndexMatch[1]);
      const hasIfNotExists = Boolean(createIndexMatch[2]);
      const rawIndexName = createIndexMatch[3] ?? null;
      const rawTargetTable = createIndexMatch[4];
      const tableSchema = resolveTableSchema(rawTargetTable, inTxScope);
      const targetTableKey = resolveTableKey(rawTargetTable, inTxScope);
      const targetTableDisplay = normalizeTableName(rawTargetTable);
      const isNewTable = isCreatedTableRef(rawTargetTable, inTxScope);

      if (hasConcurrently) {
        if (
          (statements.length > 1 || inTxScope) &&
          !isRuleAllowed(allows, "CONCURRENT_DDL_IN_MULTI_STATEMENT")
        ) {
          violations.push({
            rule: "CONCURRENT_DDL_IN_MULTI_STATEMENT",
            line: stmt.startLine,
            filename,
            message: `CREATE INDEX CONCURRENTLY on "${targetTableDisplay}" cannot share a migration file with other statements or run inside an explicit transaction or DO block (CONCURRENTLY cannot run inside a transaction and multi-statement concurrent migrations are non-transactional). Place it in a standalone single-statement migration file.`,
          });
        }
      } else {
        if (!isNewTable) {
          maybeReportMissingLockTimeout(stmt, allows, inTxScope);
          if (!isRuleAllowed(allows, "NON_CONCURRENT_INDEX")) {
            violations.push({
              rule: "NON_CONCURRENT_INDEX",
              line: stmt.startLine,
              filename,
              message: `CREATE INDEX on existing table "${targetTableDisplay}" must use CONCURRENTLY in a standalone single-statement migration file to avoid blocking writes.`,
            });
          }
        } else if (rawIndexName && !hasIfNotExists && tableSchema !== null) {
          // PostgreSQL always creates an index in the same schema as its target table.
          const indexKey = `${tableSchema}\0${normalizeIdentPart(rawIndexName)}`;
          if (inTxScope) {
            txCreatedIndexes.set(indexKey, targetTableKey);
          } else {
            committedCreatedIndexes.set(indexKey, targetTableKey);
          }
        }
      }
      return;
    }

    // 7. DROP INDEX
    const dropIndexMatch = DROP_INDEX_RE.exec(text);
    if (dropIndexMatch) {
      const hasConcurrently = Boolean(dropIndexMatch[1]);
      const rawBody = dropIndexMatch[2];
      const maskedBody = maskQuotedIdentifiers(rawBody);
      const hasCascade = /\bCASCADE\s*$/i.test(maskedBody);
      const bodyWithoutTrailing = rawBody
        .replace(/\s+(?:CASCADE|RESTRICT)\s*$/i, "")
        .trim();
      const droppedIndexes = splitTopLevelCommas(bodyWithoutTrailing)
        .map((idx) => ({
          raw: idx,
          display: normalizeTableName(idx),
        }))
        .filter((idx) => Boolean(idx.display));

      if (hasConcurrently) {
        if (
          (droppedIndexes.length > 1 || hasCascade) &&
          !isRuleAllowed(allows, "INVALID_CONCURRENT_DROP_INDEX")
        ) {
          const reason =
            droppedIndexes.length > 1 && hasCascade
              ? "multiple indexes and CASCADE"
              : droppedIndexes.length > 1
                ? "multiple indexes"
                : "CASCADE";
          violations.push({
            rule: "INVALID_CONCURRENT_DROP_INDEX",
            line: stmt.startLine,
            filename,
            message: `DROP INDEX CONCURRENTLY does not support ${reason} in PostgreSQL; drop one index per standalone migration without CASCADE.`,
          });
        }
        if (
          (statements.length > 1 || inTxScope) &&
          !isRuleAllowed(allows, "CONCURRENT_DDL_IN_MULTI_STATEMENT")
        ) {
          violations.push({
            rule: "CONCURRENT_DDL_IN_MULTI_STATEMENT",
            line: stmt.startLine,
            filename,
            message: `DROP INDEX CONCURRENTLY cannot share a migration file with other statements or run inside an explicit transaction or DO block. Place it in a standalone single-statement migration file.`,
          });
        }
        for (const idx of droppedIndexes) {
          retireCreatedIndexRef(idx.raw, inTxScope);
        }
      } else {
        maybeReportMissingLockTimeout(stmt, allows, inTxScope);
        const existingDropped = [];
        for (const idx of droppedIndexes) {
          if (isCreatedIndexRef(idx.raw, inTxScope)) {
            retireCreatedIndexRef(idx.raw, inTxScope);
          } else {
            existingDropped.push(idx);
          }
        }
        if (
          existingDropped.length > 0 &&
          !isRuleAllowed(allows, "NON_CONCURRENT_DROP_INDEX")
        ) {
          violations.push({
            rule: "NON_CONCURRENT_DROP_INDEX",
            line: stmt.startLine,
            filename,
            message: `DROP INDEX on existing index(es) (${existingDropped.map((i) => i.display).join(", ")}) acquires ACCESS EXCLUSIVE lock; use DROP INDEX CONCURRENTLY in a standalone single-statement migration file or add an explicit allow comment.`,
          });
        }
      }
      return;
    }

    // 7b. ALTER INDEX ... RENAME TO (keep created index tracking accurate)
    const alterIndexRenameMatch = ALTER_INDEX_RENAME_RE.exec(text);
    if (alterIndexRenameMatch) {
      maybeReportMissingLockTimeout(stmt, allows, inTxScope);
      if (isCreatedIndexRef(alterIndexRenameMatch[1], inTxScope)) {
        renameCreatedIndexRef(
          alterIndexRenameMatch[1],
          normalizeIdentPart(alterIndexRenameMatch[2]),
          inTxScope,
        );
      }
      return;
    }

    // 8. REINDEX
    if (/^REINDEX\b/i.test(maskedText)) {
      if (isReindexConcurrently(maskedText, stmt.indexedText, stmt.literals)) {
        if (
          (statements.length > 1 || inTxScope) &&
          !isRuleAllowed(allows, "CONCURRENT_DDL_IN_MULTI_STATEMENT")
        ) {
          violations.push({
            rule: "CONCURRENT_DDL_IN_MULTI_STATEMENT",
            line: stmt.startLine,
            filename,
            message: `REINDEX ... CONCURRENTLY cannot share a migration file with other statements or run inside an explicit transaction or DO block. Place it in a standalone single-statement migration file.`,
          });
        }
      } else {
        maybeReportMissingLockTimeout(stmt, allows, inTxScope);
        if (!isRuleAllowed(allows, "BLOCKING_MAINTENANCE_OR_LOCK")) {
          violations.push({
            rule: "BLOCKING_MAINTENANCE_OR_LOCK",
            line: stmt.startLine,
            filename,
            message: `Non-concurrent REINDEX acquires blocking locks on the target index/table; use REINDEX ... CONCURRENTLY in a standalone single-statement migration file or add an explicit allow comment.`,
          });
        }
      }
      return;
    }

    // 9. VACUUM FULL / VACUUM (FULL, ...)
    if (/^VACUUM\b/i.test(maskedText)) {
      const isVacuumFullKeyword = /^VACUUM\s+FULL\b/i.test(maskedText);
      const fullOpt = parseParenBooleanOption(
        stmt.indexedText,
        stmt.literals,
        "VACUUM",
        "FULL",
      );
      const isVacuumFullOption =
        fullOpt.present &&
        fullOpt.value !== "false" &&
        fullOpt.value !== "off" &&
        fullOpt.value !== "0";
      if (
        (isVacuumFullKeyword || isVacuumFullOption) &&
        !isRuleAllowed(allows, "BLOCKING_MAINTENANCE_OR_LOCK")
      ) {
        violations.push({
          rule: "BLOCKING_MAINTENANCE_OR_LOCK",
          line: stmt.startLine,
          filename,
          message: `VACUUM FULL rewrites the entire table under an ACCESS EXCLUSIVE lock; avoid in online migrations or add an explicit allow comment.`,
        });
      }
      return;
    }

    // 10. CLUSTER
    const clusterMatch = CLUSTER_RE.exec(text);
    if (clusterMatch) {
      const targetRaw = clusterMatch[1] ?? null;
      if (
        (!targetRaw || !isCreatedTableRef(targetRaw, inTxScope)) &&
        !isRuleAllowed(allows, "BLOCKING_MAINTENANCE_OR_LOCK")
      ) {
        violations.push({
          rule: "BLOCKING_MAINTENANCE_OR_LOCK",
          line: stmt.startLine,
          filename,
          message: `CLUSTER rewrites table data under an ACCESS EXCLUSIVE lock; avoid in online migrations or add an explicit allow comment.`,
        });
      }
      return;
    }

    // 11. TRUNCATE
    const truncateMatch = TRUNCATE_RE.exec(text);
    if (truncateMatch) {
      const tablePart = truncateMatch[1]
        .replace(
          /\s+(?:(?:RESTART|CONTINUE)\s+IDENTITY|CASCADE|RESTRICT)\b[\s\S]*$/i,
          "",
        )
        .trim();
      const targets = splitTopLevelCommas(tablePart)
        .map((t) => {
          const cleaned = t
            .replace(/^\s*ONLY\s+/i, "")
            .replace(/\s*\*\s*$/, "")
            .trim();
          return {
            raw: cleaned,
            display: normalizeTableName(cleaned),
          };
        })
        .filter((t) => Boolean(t.display));
      const existingTargets = targets.filter(
        (t) => !isCreatedTableRef(t.raw, inTxScope),
      );
      if (
        existingTargets.length > 0 &&
        !isRuleAllowed(allows, "BLOCKING_MAINTENANCE_OR_LOCK")
      ) {
        violations.push({
          rule: "BLOCKING_MAINTENANCE_OR_LOCK",
          line: stmt.startLine,
          filename,
          message: `TRUNCATE on existing table(s) (${existingTargets.map((t) => t.display).join(", ")}) acquires ACCESS EXCLUSIVE lock and deletes all rows; add an explicit allow comment only after reviewing downtime impact.`,
        });
      }
      return;
    }

    // 12. LOCK [TABLE]
    const lockMatch = LOCK_TABLE_RE.exec(text);
    if (lockMatch) {
      const rawBody = lockMatch[1];
      const maskedBody = maskQuotedIdentifiers(rawBody);
      const hasNowait = /\bNOWAIT\s*$/i.test(maskedBody);
      const modeMatch =
        /\bIN\s+(ACCESS\s+SHARE|ROW\s+SHARE|ROW\s+EXCLUSIVE|SHARE\s+UPDATE\s+EXCLUSIVE|SHARE\s+ROW\s+EXCLUSIVE|SHARE|EXCLUSIVE|ACCESS\s+EXCLUSIVE)\s+MODE\b/i.exec(
          maskedBody,
        );
      const lockMode = modeMatch
        ? modeMatch[1].replace(/\s+/g, " ").toUpperCase()
        : "ACCESS EXCLUSIVE";

      const tableSection = rawBody
        .replace(
          /\s+IN\s+(?:ACCESS\s+SHARE|ROW\s+SHARE|ROW\s+EXCLUSIVE|SHARE\s+UPDATE\s+EXCLUSIVE|SHARE\s+ROW\s+EXCLUSIVE|SHARE|EXCLUSIVE|ACCESS\s+EXCLUSIVE)\s+MODE\b[\s\S]*$/i,
          "",
        )
        .replace(/\s+NOWAIT\s*$/i, "")
        .trim();
      const lockTargets = splitTopLevelCommas(tableSection)
        .map((t) => {
          const cleaned = t
            .replace(/^\s*ONLY\s+/i, "")
            .replace(/\s*\*\s*$/, "")
            .trim();
          return {
            raw: cleaned,
            key: resolveTableKey(cleaned, inTxScope),
            display: normalizeTableName(cleaned),
          };
        })
        .filter((t) => Boolean(t.display));
      const existingLockTargets = lockTargets.filter(
        (t) => !isCreatedTableRef(t.raw, inTxScope),
      );
      const hasExistingTarget =
        lockTargets.length === 0 || existingLockTargets.length > 0;

      if (!inTxScope) {
        if (!isRuleAllowed(allows, "BLOCKING_MAINTENANCE_OR_LOCK")) {
          violations.push({
            rule: "BLOCKING_MAINTENANCE_OR_LOCK",
            line: stmt.startLine,
            filename,
            message: `LOCK TABLE outside an explicit BEGIN transaction block fails in PostgreSQL (and would not hold a bounded lock cleanly).`,
          });
        }
      } else if (hasExistingTarget) {
        const writeBlockingModes = new Set([
          "SHARE",
          "SHARE ROW EXCLUSIVE",
          "EXCLUSIVE",
          "ACCESS EXCLUSIVE",
        ]);
        if (writeBlockingModes.has(lockMode)) {
          for (const t of existingLockTargets) {
            txStrongLockedTables.add(t.key);
          }
          if (!isRuleAllowed(allows, "BLOCKING_MAINTENANCE_OR_LOCK")) {
            violations.push({
              rule: "BLOCKING_MAINTENANCE_OR_LOCK",
              line: stmt.startLine,
              filename,
              message: hasNowait
                ? `LOCK TABLE in ${lockMode} MODE NOWAIT still blocks concurrent traffic for the duration of the transaction once acquired; avoid or add an explicit allow comment.`
                : `LOCK TABLE in ${lockMode} MODE blocks concurrent traffic on existing table(s); avoid or add an explicit allow comment.`,
            });
          }
        } else if (lockMode !== "ACCESS SHARE" && !hasNowait) {
          maybeReportMissingLockTimeout(stmt, allows, inTxScope);
        }
      }
      return;
    }

    // 13. Anchored lock_timeout check on remaining DDL statements
    if (LOCK_TIMEOUT_DDL_START_RE.test(maskedText)) {
      maybeReportMissingLockTimeout(stmt, allows, inTxScope);
    }

    // 14. ALTER TABLE rules
    const alterMatch = ALTER_TABLE_RE.exec(text);
    if (alterMatch) {
      const rawTargetTable = alterMatch[1];
      const targetTableKey = resolveTableKey(rawTargetTable, inTxScope);
      const targetTableDisplay = normalizeTableName(rawTargetTable);
      const isNewTable = isCreatedTableRef(rawTargetTable, inTxScope);
      const clauses = splitTopLevelCommas(alterMatch[2]).map((c) => c.trim());

      // Precollect all DROP CONSTRAINT names and whether any clause in this
      // ALTER TABLE requires a lock stronger than SHARE UPDATE EXCLUSIVE.
      const droppedInThisStmt = new Set();
      let hasStrongerLockClauseInStmt = false;
      for (const clause of clauses) {
        const dropConstraintMatch = DROP_CONSTRAINT_RE.exec(clause);
        if (dropConstraintMatch) {
          droppedInThisStmt.add(normalizeIdentPart(dropConstraintMatch[1]));
        }
        if (
          !isShareUpdateExclusiveOnlyAlterClause(maskQuotedIdentifiers(clause))
        ) {
          hasStrongerLockClauseInStmt = true;
        }
      }

      /** @type {string[]} */
      const pendingValidatedConstraints = [];
      /** @type {Array<{ constraintName: string | null, columnName: string, validated: boolean }>} */
      const pendingAddedChecks = [];
      /** @type {string[]} */
      const pendingAddedNamedConstraints = [];
      /** @type {Array<{ oldName: string, newName: string }>} */
      const pendingRenamedConstraints = [];

      for (const clause of clauses) {
        const maskedClause = maskQuotedIdentifiers(clause);

        const renameConstraintMatch = RENAME_CONSTRAINT_RE.exec(clause);
        if (renameConstraintMatch) {
          pendingRenamedConstraints.push({
            oldName: normalizeIdentPart(renameConstraintMatch[1]),
            newName: normalizeIdentPart(renameConstraintMatch[2]),
          });
        }

        const validateConstraintMatch = VALIDATE_CONSTRAINT_RE.exec(clause);
        if (validateConstraintMatch) {
          const validatedName = normalizeIdentPart(validateConstraintMatch[1]);
          const existingCheck =
            checkConstraintsByTable.get(targetTableKey)?.get(validatedName) ??
            null;
          const addedInTx =
            inTxScope &&
            (existingCheck?.addedInCurrentTx === true ||
              txAddedConstraintsByTable
                .get(targetTableKey)
                ?.has(validatedName) === true);
          const heldStrongLockInTx =
            inTxScope && txStrongLockedTables.has(targetTableKey);

          if (
            !isNewTable &&
            (hasStrongerLockClauseInStmt || addedInTx || heldStrongLockInTx)
          ) {
            if (isRuleAllowed(allows, "UNVALIDATED_CONSTRAINT")) {
              pendingValidatedConstraints.push(validatedName);
            } else {
              const reason = hasStrongerLockClauseInStmt
                ? `combines VALIDATE CONSTRAINT "${validatedName}" with a stronger-lock clause in the same ALTER TABLE statement, holding the stronger lock across the full-table scan. Run VALIDATE CONSTRAINT in its own standalone ALTER TABLE statement.`
                : `runs VALIDATE CONSTRAINT "${validatedName}" in the same transaction after a stronger lock was already acquired on "${targetTableDisplay}", retaining that stronger lock across the full-table scan. Commit before running VALIDATE CONSTRAINT.`;
              violations.push({
                rule: "UNVALIDATED_CONSTRAINT",
                line: stmt.startLine,
                filename,
                message: `ALTER TABLE "${targetTableDisplay}" ${reason}`,
              });
            }
          } else {
            pendingValidatedConstraints.push(validatedName);
          }
        }

        const checkNotNull = parseCheckNotNullClause(clause);
        if (checkNotNull) {
          pendingAddedChecks.push(checkNotNull);
        }

        const namedAddMatch = ADD_NAMED_CONSTRAINT_RE.exec(clause);
        if (namedAddMatch && inTxScope) {
          pendingAddedNamedConstraints.push(
            normalizeIdentPart(namedAddMatch[1]),
          );
        }

        // Adding a FOREIGN KEY / inline REFERENCES acquires SHARE ROW EXCLUSIVE
        // on the referenced parent table, even when the child table is new.
        if (inTxScope && /^ADD\b/i.test(maskedClause)) {
          for (const parent of extractCreateTableReferencedTables(clause)) {
            if (!isCreatedTableRef(parent.raw, inTxScope)) {
              txStrongLockedTables.add(resolveTableKey(parent.raw, inTxScope));
            }
          }
        }

        if (isNewTable) {
          const renameTblMatch = RENAME_TABLE_CLAUSE_RE.exec(clause);
          if (renameTblMatch?.[1]) {
            renameCreatedTableRef(
              rawTargetTable,
              normalizeIdentPart(renameTblMatch[1]),
              inTxScope,
            );
          }
          continue;
        }

        // 14a. UNVALIDATED_CONSTRAINT (table-level or inline FK/CHECK without top-level NOT VALID)
        if (
          (ADD_CONSTRAINT_RE.test(maskedClause) ||
            ADD_INLINE_COLUMN_CONSTRAINT_RE.test(maskedClause)) &&
          !/\bNOT\s+VALID\b/i.test(stripParenthesizedContent(maskedClause)) &&
          !isRuleAllowed(allows, "UNVALIDATED_CONSTRAINT")
        ) {
          violations.push({
            rule: "UNVALIDATED_CONSTRAINT",
            line: stmt.startLine,
            filename,
            message: `ALTER TABLE "${targetTableDisplay}" adds a FOREIGN KEY/REFERENCES or CHECK constraint without NOT VALID (validate separately to avoid full-table lock).`,
          });
        }

        // 14b. BLOCKING_UNIQUE_OR_PK_CONSTRAINT (table-level)
        if (
          ADD_BLOCKING_UNIQUE_PK_EXCLUDE_RE.test(maskedClause) &&
          !ADD_UNIQUE_USING_INDEX_RE.test(maskedClause) &&
          !isRuleAllowed(allows, "BLOCKING_UNIQUE_OR_PK_CONSTRAINT")
        ) {
          const isPkUsingIndex = ADD_PK_USING_INDEX_RE.test(maskedClause);
          violations.push({
            rule: "BLOCKING_UNIQUE_OR_PK_CONSTRAINT",
            line: stmt.startLine,
            filename,
            message: isPkUsingIndex
              ? `ALTER TABLE "${targetTableDisplay}" attaches a PRIMARY KEY USING INDEX, which implicitly marks indexed columns NOT NULL and scans the table under ACCESS EXCLUSIVE lock in PostgreSQL 16 unless every indexed column is already NOT NULL. Verify column nullability and add an explicit allow comment.`
              : `ALTER TABLE "${targetTableDisplay}" adds a UNIQUE, PRIMARY KEY, or EXCLUDE constraint without USING INDEX (builds index under ACCESS EXCLUSIVE lock); build a UNIQUE INDEX CONCURRENTLY first and attach via USING INDEX.`,
          });
        }

        // 14c. ADD [COLUMN] rules: VOLATILE_COLUMN_DEFAULT, UNSAFE_ADD_COLUMN_NOT_NULL, inline UNIQUE/PK
        const addCol = matchAddColumnClause(clause, maskedClause);
        if (addCol) {
          const topLevelMaskedRest = stripParenthesizedContent(addCol.maskedRest);

          // Inline UNIQUE / PRIMARY KEY on ADD [COLUMN]
          if (
            /\b(?:UNIQUE(?:\s+NULLS\s+(?:NOT\s+)?DISTINCT)?|PRIMARY\s+KEY)\b/i.test(
              topLevelMaskedRest,
            ) &&
            !isRuleAllowed(allows, "BLOCKING_UNIQUE_OR_PK_CONSTRAINT")
          ) {
            violations.push({
              rule: "BLOCKING_UNIQUE_OR_PK_CONSTRAINT",
              line: stmt.startLine,
              filename,
              message: `ALTER TABLE "${targetTableDisplay}" adds column "${addCol.colName}" with inline UNIQUE or PRIMARY KEY (builds index under ACCESS EXCLUSIVE lock); add the column first, create a UNIQUE INDEX CONCURRENTLY, and attach via USING INDEX.`,
            });
          }

          const isSerialType = SERIAL_TYPE_RE.test(addCol.rest.trim());
          const isGeneratedStored =
            /\bGENERATED\s+ALWAYS\s+AS\s*\([\s\S]*\)\s*STORED\b/i.test(
              addCol.maskedRest,
            );
          const isIdentity =
            /\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY\b/i.test(
              addCol.maskedRest,
            );
          const defaultExpr = extractDefaultExpression(addCol.rest);
          const hasVolatileDefault =
            defaultExpr !== null && VOLATILE_FUNC_RE.test(defaultExpr);

          if (
            (isSerialType || isGeneratedStored || isIdentity || hasVolatileDefault) &&
            !isRuleAllowed(allows, "VOLATILE_COLUMN_DEFAULT")
          ) {
            violations.push({
              rule: "VOLATILE_COLUMN_DEFAULT",
              line: stmt.startLine,
              filename,
              message: `ALTER TABLE "${targetTableDisplay}" adds column "${addCol.colName}" with a volatile DEFAULT, SERIAL, IDENTITY, or GENERATED STORED expression, forcing a full-table rewrite under ACCESS EXCLUSIVE lock in PostgreSQL 16.`,
            });
          }

          const hasNotNull = /\bNOT\s+NULL\b/i.test(topLevelMaskedRest);
          const isNullDefault =
            defaultExpr !== null && isNullDefaultExpression(defaultExpr);
          if (
            hasNotNull &&
            !isSerialType &&
            !isGeneratedStored &&
            !isIdentity &&
            (defaultExpr === null || isNullDefault) &&
            !isRuleAllowed(allows, "UNSAFE_ADD_COLUMN_NOT_NULL")
          ) {
            violations.push({
              rule: "UNSAFE_ADD_COLUMN_NOT_NULL",
              line: stmt.startLine,
              filename,
              message: `ALTER TABLE "${targetTableDisplay}" adds NOT NULL column "${addCol.colName}" without a non-null DEFAULT (fails on non-empty tables or forces a rewrite). Add nullable, backfill, validate a CHECK (col IS NOT NULL) NOT VALID constraint, then SET NOT NULL.`,
            });
          }
        }

        // 14d. UNSAFE_SET_NOT_NULL
        const setNotNullMatch = ALTER_COLUMN_SET_NOT_NULL_RE.exec(clause);
        if (setNotNullMatch && !isRuleAllowed(allows, "UNSAFE_SET_NOT_NULL")) {
          const colName = normalizeIdentPart(setNotNullMatch[1]);
          const tableChecks = checkConstraintsByTable.get(targetTableKey);
          const hasValidatedCheck =
            tableChecks != null &&
            [...tableChecks.entries()].some(
              ([cname, entry]) =>
                !droppedInThisStmt.has(cname) &&
                entry.columnName === colName &&
                entry.validated &&
                !entry.addedInCurrentTx,
            );
          if (!hasValidatedCheck) {
            violations.push({
              rule: "UNSAFE_SET_NOT_NULL",
              line: stmt.startLine,
              filename,
              message: `ALTER TABLE "${targetTableDisplay}" runs ALTER COLUMN "${colName}" SET NOT NULL without a previously validated CHECK ("${colName}" IS NOT NULL) constraint remaining present (acquires ACCESS EXCLUSIVE lock for full table scan). Add CHECK ... NOT VALID, run VALIDATE CONSTRAINT in a separate transaction/statement, then SET NOT NULL.`,
            });
          }
        }

        // 14e. DESTRUCTIVE_DDL
        if (!isRuleAllowed(allows, "DESTRUCTIVE_DDL")) {
          if (
            DROP_COLUMN_RE.test(maskedClause) &&
            !/^DROP\s+CONSTRAINT\b/i.test(maskedClause)
          ) {
            violations.push({
              rule: "DESTRUCTIVE_DDL",
              line: stmt.startLine,
              filename,
              message: `ALTER TABLE "${targetTableDisplay}" uses DROP COLUMN; follow expand-and-contract or add an explicit allow comment.`,
            });
          } else if (/^RENAME\s+TO\b/i.test(maskedClause)) {
            violations.push({
              rule: "DESTRUCTIVE_DDL",
              line: stmt.startLine,
              filename,
              message: `ALTER TABLE "${targetTableDisplay}" uses RENAME TO; follow expand-and-contract or add an explicit allow comment.`,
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
              message: `ALTER TABLE "${targetTableDisplay}" uses RENAME COLUMN; follow expand-and-contract or add an explicit allow comment.`,
            });
          } else if (ALTER_COLUMN_TYPE_RE.test(maskedClause)) {
            violations.push({
              rule: "DESTRUCTIVE_DDL",
              line: stmt.startLine,
              filename,
              message: `ALTER TABLE "${targetTableDisplay}" rewrites a column with ALTER COLUMN ... TYPE; verify lock/rewrite impact or add an explicit allow comment.`,
            });
          }
        }
      }

      // Apply constraint metadata updates AFTER evaluating all clauses of this
      // ALTER TABLE statement so same-statement VALIDATE + SET NOT NULL or
      // SET NOT NULL + DROP CONSTRAINT cannot bypass checks.
      if (
        pendingAddedChecks.length > 0 ||
        pendingValidatedConstraints.length > 0 ||
        pendingRenamedConstraints.length > 0 ||
        droppedInThisStmt.size > 0
      ) {
        let tableMap = checkConstraintsByTable.get(targetTableKey);
        if (!tableMap) {
          tableMap = new Map();
          checkConstraintsByTable.set(targetTableKey, tableMap);
        }
        for (const added of pendingAddedChecks) {
          const key =
            added.constraintName ?? `__unnamed_check_${++unnamedCheckCounter}`;
          tableMap.set(key, {
            columnName: added.columnName,
            validated: added.validated,
            addedInCurrentTx: inTxScope,
          });
        }
        for (const validatedName of pendingValidatedConstraints) {
          const existing = tableMap.get(validatedName);
          if (existing) {
            existing.validated = true;
          }
        }
        for (const { oldName, newName } of pendingRenamedConstraints) {
          if (tableMap.has(oldName)) {
            tableMap.set(newName, tableMap.get(oldName));
            tableMap.delete(oldName);
          }
          const txSet = txAddedConstraintsByTable.get(targetTableKey);
          if (txSet?.has(oldName)) {
            txSet.delete(oldName);
            txSet.add(newName);
          }
        }
        for (const droppedName of droppedInThisStmt) {
          tableMap.delete(droppedName);
          txAddedConstraintsByTable.get(targetTableKey)?.delete(droppedName);
        }
      }

      if (pendingAddedNamedConstraints.length > 0) {
        let txSet = txAddedConstraintsByTable.get(targetTableKey);
        if (!txSet) {
          txSet = new Set();
          txAddedConstraintsByTable.set(targetTableKey, txSet);
        }
        for (const name of pendingAddedNamedConstraints) {
          if (!droppedInThisStmt.has(name)) {
            txSet.add(name);
          }
        }
      }

      if (!isNewTable && inTxScope && hasStrongerLockClauseInStmt) {
        txStrongLockedTables.add(targetTableKey);
      }
      return;
    }

    // 15. DROP TABLE: DESTRUCTIVE_DDL (retire created tables & dependent indexes)
    const dropTableMatch = DROP_TABLE_RE.exec(text);
    if (dropTableMatch) {
      const bodyWithoutTrailing = dropTableMatch[1]
        .replace(/\s+(?:CASCADE|RESTRICT)\s*$/i, "")
        .trim();
      const droppedTables = splitTopLevelCommas(bodyWithoutTrailing)
        .map((t) => ({
          raw: t,
          display: normalizeTableName(t),
        }))
        .filter((t) => Boolean(t.display));
      const nonLocalDropped = [];
      for (const t of droppedTables) {
        if (isCreatedTableRef(t.raw, inTxScope)) {
          retireCreatedTableRef(t.raw, inTxScope);
        } else {
          nonLocalDropped.push(t);
        }
      }
      if (
        nonLocalDropped.length > 0 &&
        !isRuleAllowed(allows, "DESTRUCTIVE_DDL")
      ) {
        violations.push({
          rule: "DESTRUCTIVE_DDL",
          line: stmt.startLine,
          filename,
          message: `DROP TABLE on existing table(s) (${nonLocalDropped.map((t) => t.display).join(", ")}) is destructive; confirm expand-and-contract safety or add an explicit allow comment.`,
        });
      }
    }
  }

  for (const stmt of statements) {
    lintStatement(stmt, { inDoBlock: false, outerAllows: [] });
  }

  return violations;
}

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

/**
 * Parse `git ls-tree -z HEAD -- ...` output into a map from repo-relative path
 * to octal tree entry mode (e.g. `"100644"`, `"100755"`, `"120000"`).
 *
 * @param {string} lsTreeOutput
 * @returns {Map<string, string>}
 */
function parseGitLsTreeModes(lsTreeOutput) {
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

function main() {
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

const isMain =
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isMain) {
  main();
}
