import {
  DOLLAR_TAG_RE,
  IDENT_CONT_RE,
  IDENT_PART,
  UNQUOTED_IDENT,
  foldPgUnquotedIdent,
  normalizeGucName,
  normalizeIdentPart,
} from "./identifiers.mjs";
import {
  consumeOptionalUescape,
  decodeSqlStringLiteral,
} from "./sql-literals.mjs";
import {
  findMatchingParen,
  findTopLevelPlpgsqlKeyword,
  splitTopLevelCommas,
  unwrapParensAndCasts,
} from "./sql-syntax.mjs";

export const TIMEOUT_SETTINGS = new Set([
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

export const RESET_STMT_RE = new RegExp(
  `^RESET\\s+(ALL|${IDENT_PART})\\s*$`,
  "i",
);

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
export function classifyTimeoutValue(unquoted) {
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
export function parseTimeoutSetStatement(rawText) {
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
export function parseSearchPathString(searchPathStr) {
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
export function parseSearchPathSetStatement(rawText) {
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
export function extractSetConfigCalls(indexedText, literals) {
  const calls = [];
  const len = indexedText.length;
  const callRe =
    /^(?:(?:pg_catalog|"pg_catalog")\s*\.\s*)?(?:set_config|"set_config")\s*\(/i;
  let i = 0;
  let inDoubleQuote = false;

  while (i < len) {
    const ch = indexedText[i];
    if (ch === '"') {
      if (
        !inDoubleQuote &&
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
export function isUnconditionalSingleRowSetConfigStmt(indexedText, literals) {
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
