import {
  IDENT_CONT_CHARS,
  IDENT_CONT_RE,
  IDENT_PART,
  TABLE_IDENT,
  normalizeIdentPart,
  normalizeTableName,
} from "./identifiers.mjs";
import {
  findMatchingParen,
  maskQuotedIdentifiers,
  unwrapOuterParens,
} from "./sql-syntax.mjs";

export const CREATE_TABLE_RE = new RegExp(
  `^CREATE\\s+(?:(?:GLOBAL|LOCAL)\\s+)?(?:(TEMP|TEMPORARY)\\s+|UNLOGGED\\s+)?TABLE\\s+(IF\\s+NOT\\s+EXISTS\\s+)?(${TABLE_IDENT})(?=[\\s(;,]|$)`,
  "i",
);

export const BEGIN_TX_RE =
  /^(?:BEGIN(?:\s+(?:WORK|TRANSACTION))?|START\s+TRANSACTION)(?:\s+[\s\S]*)?$/i;

export const COMMIT_TX_RE =
  /^(?:COMMIT|END)(?:\s+(?:WORK|TRANSACTION))?(?:\s+AND\s+(NO\s+)?CHAIN)?$/i;

export const ROLLBACK_TO_SAVEPOINT_RE = new RegExp(
  `^ROLLBACK(?:\\s+(?:WORK|TRANSACTION))?\\s+TO(?:\\s+SAVEPOINT)?\\s+(${IDENT_PART})$`,
  "i",
);

export const ROLLBACK_TX_RE =
  /^(?:ROLLBACK|ABORT)(?:\s+(?:WORK|TRANSACTION))?(?:\s+AND\s+(NO\s+)?CHAIN)?$/i;

export const SAVEPOINT_RE = new RegExp(`^SAVEPOINT\\s+(${IDENT_PART})$`, "i");

export const RELEASE_SAVEPOINT_RE = new RegExp(
  `^RELEASE(?:\\s+SAVEPOINT)?\\s+(${IDENT_PART})$`,
  "i",
);

export const CREATE_INDEX_RE = new RegExp(
  `^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(CONCURRENTLY\\s+)?(IF\\s+NOT\\s+EXISTS\\s+)?(?:(${IDENT_PART})\\s+)?ON\\s+(?:ONLY\\s+)?(${TABLE_IDENT})(?=[\\s(;,]|$)`,
  "i",
);

export const DROP_INDEX_RE =
  /^DROP\s+INDEX\s+(CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?([\s\S]+)$/i;

export const ALTER_TABLE_RE = new RegExp(
  `^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${TABLE_IDENT})(?:\\s*\\*\\s*|\\s+)([\\s\\S]+)$`,
  "i",
);

export const ALTER_TYPE_ADD_VALUE_RE = new RegExp(
  `^ALTER\\s+TYPE\\s+(${TABLE_IDENT})\\s+ADD\\s+VALUE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?'\\0(\\d+)\\0'`,
  "i",
);

export const DROP_TABLE_RE = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]+)$/i;

export const TRUNCATE_RE = /^TRUNCATE\s+(?:TABLE\s+)?([\s\S]+)$/i;

export const CLUSTER_RE = new RegExp(
  `^CLUSTER\\b(?:\\s+(?:VERBOSE\\s+)?(?:\\([^)]*\\)\\s+)?(${TABLE_IDENT}))?`,
  "i",
);

export const LOCK_TABLE_RE = /^LOCK\s+(?:TABLE\s+)?([\s\S]+)$/i;

export const LOCK_TIMEOUT_DDL_START_RE =
  /^(?:ALTER\s+(?:TABLE|TYPE|INDEX|POLICY|MATERIALIZED\s+VIEW)|DROP\s+(?:TABLE|TRIGGER|POLICY|MATERIALIZED\s+VIEW)|CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER|CREATE\s+POLICY|CREATE\s+MATERIALIZED\s+VIEW|REFRESH\s+MATERIALIZED\s+VIEW(?!\s+CONCURRENTLY\b))\b/i;

export const ADD_CONSTRAINT_RE = new RegExp(
  `^ADD\\s+(?:CONSTRAINT\\s+${IDENT_PART}\\s+)?(?:FOREIGN\\s+KEY|CHECK)\\b`,
  "i",
);

export const ADD_NAMED_CONSTRAINT_RE = new RegExp(
  `^ADD\\s+CONSTRAINT\\s+(${IDENT_PART})\\s+`,
  "i",
);

export const ADD_BLOCKING_UNIQUE_PK_EXCLUDE_RE = new RegExp(
  `^ADD\\s+(?:CONSTRAINT\\s+${IDENT_PART}\\s+)?(?:UNIQUE(?:\\s+NULLS\\s+(?:NOT\\s+)?DISTINCT)?|PRIMARY\\s+KEY|EXCLUDE)\\b`,
  "i",
);

export const ADD_UNIQUE_USING_INDEX_RE = new RegExp(
  `^ADD\\s+(?:CONSTRAINT\\s+${IDENT_PART}\\s+)?UNIQUE\\s+USING\\s+INDEX\\s+${IDENT_PART}(?:\\s+(?:DEFERRABLE|NOT\\s+DEFERRABLE|INITIALLY\\s+(?:DEFERRED|IMMEDIATE)))*\\s*$`,
  "i",
);

export const ADD_PK_USING_INDEX_RE = new RegExp(
  `^ADD\\s+(?:CONSTRAINT\\s+${IDENT_PART}\\s+)?PRIMARY\\s+KEY\\s+USING\\s+INDEX\\s+${IDENT_PART}(?:\\s+(?:DEFERRABLE|NOT\\s+DEFERRABLE|INITIALLY\\s+(?:DEFERRED|IMMEDIATE)))*\\s*$`,
  "i",
);

const ADD_COLUMN_PREFIX_RE = new RegExp(
  `^ADD\\s+(?:(COLUMN)\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT_PART})\\s+([\\s\\S]+)$`,
  "i",
);

export const TABLE_CONSTRAINT_START_RE =
  /^(?:CONSTRAINT|FOREIGN\s+KEY|CHECK|UNIQUE|PRIMARY\s+KEY|EXCLUDE|LIKE)\b/i;

export const ADD_INLINE_COLUMN_CONSTRAINT_RE = new RegExp(
  `^ADD\\s+(?:COLUMN\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?${IDENT_PART}\\s+[\\s\\S]*\\b(?:REFERENCES\\b|CHECK\\s*\\()`,
  "i",
);

export const SERIAL_TYPE_RE =
  /^(?:(?:"?pg_catalog"?\s*\.\s*)?(?:SMALLSERIAL|BIGSERIAL|SERIAL|SERIAL2|SERIAL4|SERIAL8))\b/i;

export const VOLATILE_FUNC_RE = new RegExp(
  `(?:^|[^${IDENT_CONT_CHARS}])(?:"?gen_random_uuid"?|"?uuid_generate_v1(?:mc)?"?|"?uuid_generate_v4"?|"?random"?|"?random_normal"?|"?clock_timestamp"?|"?timeofday"?|"?txid_current"?|"?pg_current_xact_id"?|"?nextval"?)\\s*\\(`,
  "i",
);

export const DROP_COLUMN_RE = new RegExp(
  `^DROP\\s+(?:COLUMN\\b|(?:IF\\s+EXISTS\\s+)?${IDENT_PART}(?:\\s|$))`,
  "i",
);

export const RENAME_COLUMN_OMITTED_KEYWORD_RE = new RegExp(
  `^RENAME\\s+${IDENT_PART}\\s+TO\\b`,
  "i",
);

export const ALTER_COLUMN_TYPE_RE = new RegExp(
  `^ALTER\\s+(?:COLUMN\\s+)?${IDENT_PART}\\s+(?:SET\\s+DATA\\s+)?TYPE\\b`,
  "i",
);

export const ALTER_COLUMN_SET_NOT_NULL_RE = new RegExp(
  `^ALTER\\s+(?:COLUMN\\s+)?(${IDENT_PART})\\s+SET\\s+NOT\\s+NULL\\b`,
  "i",
);

export const ALTER_COLUMN_SET_DEFAULT_RE = new RegExp(
  `^ALTER\\s+(?:COLUMN\\s+)?${IDENT_PART}\\s+SET\\s+DEFAULT\\s+([\\s\\S]+)$`,
  "i",
);

export const VALIDATE_CONSTRAINT_RE = new RegExp(
  `^VALIDATE\\s+CONSTRAINT\\s+(${IDENT_PART})(?=[\\s;,]|$)`,
  "i",
);

export const DROP_CONSTRAINT_RE = new RegExp(
  `^DROP\\s+CONSTRAINT\\s+(?:IF\\s+EXISTS\\s+)?(${IDENT_PART})(?=[\\s;,]|$)`,
  "i",
);

export const RENAME_CONSTRAINT_RE = new RegExp(
  `^RENAME\\s+CONSTRAINT\\s+(${IDENT_PART})\\s+TO\\s+(${IDENT_PART})(?=[\\s;,]|$)`,
  "i",
);

export const LEADING_TYPE_RE = new RegExp(`^(${TABLE_IDENT})`, "i");

export const CREATE_TABLE_COL_DEF_RE = new RegExp(
  `^(${IDENT_PART})\\s+(${TABLE_IDENT})(?=[\\s(\\[,;]|$)([\\s\\S]*)$`,
  "i",
);

export const ARRAY_SUFFIX_PREFIX_RE = /^\s*(?:(?:\[\s*\d*\s*\])+|ARRAY\b)/i;

export const ALTER_INDEX_RENAME_RE = new RegExp(
  `^ALTER\\s+INDEX\\s+(?:IF\\s+EXISTS\\s+)?(${TABLE_IDENT})\\s+RENAME\\s+TO\\s+(${IDENT_PART})\\s*$`,
  "i",
);

export const RENAME_TABLE_CLAUSE_RE = new RegExp(
  `^RENAME\\s+TO\\s+(${IDENT_PART})(?=[\\s;,]|$)`,
  "i",
);

export const DISCARD_STMT_RE = /^DISCARD\s+(ALL|TEMP|TEMPORARY)\b/i;

export const PARTITION_OF_RE = new RegExp(
  `\\bPARTITION\\s+OF\\s+(${TABLE_IDENT})(?=[\\s(;,]|$)`,
  "i",
);

/**
 * Find all referenced table identifiers in `CREATE TABLE ... REFERENCES <parent>`
 * outside double-quoted identifiers.
 * @param {string} text
 * @returns {Array<{ raw: string, display: string }>}
 */
export function extractCreateTableReferencedTables(text) {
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
export function extractDefaultExpression(clause) {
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
 * Parse a `CHECK (<col> IS NOT NULL)` constraint from an `ALTER TABLE` `ADD`
 * clause. Returns null if the clause is not a single-column IS NOT NULL check.
 *
 * @param {string} clause
 * @returns {null | { constraintName: string | null, columnName: string, validated: boolean }}
 */
export function parseCheckNotNullClause(clause) {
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
export function parseParenBooleanOption(
  indexedText,
  literals,
  keyword,
  optionName,
) {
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
export function isReindexConcurrently(maskedText, indexedText, literals) {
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
 * Determine whether an `ALTER TABLE` clause is an `ADD [COLUMN]` clause
 * (as opposed to a table-level `ADD [CONSTRAINT ...] ...` clause).
 * @param {string} clause
 * @param {string} maskedClause
 * @returns {null | { colName: string, rest: string, maskedRest: string }}
 */
export function matchAddColumnClause(clause, maskedClause) {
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
 * Determine whether an `ALTER TABLE` clause acquires ONLY a
 * `SHARE UPDATE EXCLUSIVE` lock (and therefore does not upgrade a co-located
 * or subsequent `VALIDATE CONSTRAINT` to `SHARE ROW EXCLUSIVE`/`ACCESS EXCLUSIVE`).
 * Note: `SET STORAGE` and `SET COMPRESSION` acquire `ACCESS EXCLUSIVE` in PG 16.
 *
 * @param {string} maskedClause
 * @returns {boolean}
 */
export function isShareUpdateExclusiveOnlyAlterClause(maskedClause) {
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
 * Extract the expression inside `GENERATED ALWAYS AS (<expr>) STORED` from a
 * column definition fragment, or `null` if absent.
 *
 * @param {string} fragment
 * @returns {string | null}
 */
export function extractGeneratedAlwaysAsExpr(fragment) {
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
