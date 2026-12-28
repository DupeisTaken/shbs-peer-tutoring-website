// PostgreSQL unquoted identifiers permit ASCII letters/underscore plus any
// non-ASCII byte (>= 0x80) at start, and additionally digits/`$` thereafter.
const IDENT_START_CHARS = "A-Za-z_\\u0080-\\uFFFF";
export const IDENT_CONT_CHARS = "A-Za-z0-9_$\\u0080-\\uFFFF";
export const IDENT_CONT_RE = new RegExp(`[${IDENT_CONT_CHARS}]`);
export const DOLLAR_TAG_RE = new RegExp(
  `^\\$(?:[${IDENT_START_CHARS}][A-Za-z0-9_\\u0080-\\uFFFF]*)?\\$`,
);

const QUOTED_IDENT = `"(?:""|[^"])+"`;
export const UNQUOTED_IDENT = `[${IDENT_START_CHARS}][${IDENT_CONT_CHARS}]*`;
export const IDENT_PART = `(?:${QUOTED_IDENT}|${UNQUOTED_IDENT})`;
export const TABLE_IDENT = `(?:${IDENT_PART}\\s*\\.\\s*)?${IDENT_PART}`;

/**
 * Fold an unquoted PostgreSQL identifier following PostgreSQL's
 * `downcase_identifier` semantics (ASCII `A-Z` -> `a-z`; non-ASCII preserved).
 *
 * @param {string} raw
 * @returns {string}
 */
export function foldPgUnquotedIdent(raw) {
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
export function normalizeGucName(raw) {
  return foldPgUnquotedIdent(normalizeIdentPart(raw));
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
 * Parse a PostgreSQL table/index/type reference into explicit schema (if any),
 * normalized object name, and qualification flag.
 *
 * @param {string} raw
 * @returns {{ explicitSchema: string | null, name: string, isQualified: boolean }}
 */
export function parseTableRef(raw) {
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
export function canonicalObjectKey(raw, defaultSchema = "public") {
  const { schema, name } = parseSchemaAndName(raw, defaultSchema);
  return `${schema}\0${name}`;
}
