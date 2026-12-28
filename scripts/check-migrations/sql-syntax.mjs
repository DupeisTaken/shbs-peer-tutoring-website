import { DOLLAR_TAG_RE, IDENT_CONT_RE, IDENT_PART } from "./identifiers.mjs";
import { consumeOptionalUescape } from "./sql-literals.mjs";

const PG_TYPE_TAIL_RE = new RegExp(
  `^(?:(?:${IDENT_PART}\\s*\\.\\s*)?${IDENT_PART}|(?:character\\s+varying|double\\s+precision|bit\\s+varying|(?:timestamp|time)(?:\\s*\\(\\s*\\d+\\s*\\))?\\s+(?:with|without)\\s+time\\s+zone))(?:\\s*\\(\\s*\\d+(?:\\s*,\\s*\\d+)?\\s*\\))?(?:\\s*(?:\\[\\s*\\d*\\s*\\])+|\\s+ARRAY)?$`,
  "i",
);

/**
 * Split comma-separated clauses at parenthesis depth 0 and square-bracket
 * depth 0 (outside double quotes).
 * @param {string} body
 * @returns {string[]}
 */
export function splitTopLevelCommas(body) {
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
export function maskQuotedIdentifiers(text) {
  return text.replace(/"(?:""|[^"])*"/g, '"_"');
}

/**
 * Return a copy of `text` with parenthesized groups at depth > 0 replaced by
 * spaces, preserving top-level (depth 0) keywords and identifiers.
 * @param {string} text
 * @returns {string}
 */
export function stripParenthesizedContent(text) {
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

/**
 * Unwrap outer matching parentheses from a SQL expression.
 * @param {string} expr
 * @returns {string}
 */
export function unwrapOuterParens(expr) {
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
export function findTopLevelAsKeyword(body) {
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
 * Find the matching closing parenthesis index for `text[openIdx] === "("`.
 * @param {string} text
 * @param {number} openIdx
 * @returns {number}
 */
export function findMatchingParen(text, openIdx) {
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
 * Unwrap outer parentheses, whole-expression `CAST(<expr> AS <type>)`, and
 * trailing `::<type>` casts ONLY when the suffix after `::` is strictly a valid
 * PostgreSQL type name (never stripping binary operators such as `'1'::text || 'us'`).
 *
 * @param {string} expr
 * @returns {string}
 */
export function unwrapParensAndCasts(expr) {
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
 * Determine whether a `DEFAULT` expression evaluates unconditionally to `NULL`,
 * recursively unwrapping parentheses, `::type` casts, and `CAST(<expr> AS <type>)`.
 *
 * @param {string} expr
 * @returns {boolean}
 */
export function isNullDefaultExpression(expr) {
  return /^NULL$/i.test(unwrapParensAndCasts(expr));
}

/**
 * Extract decoded string literal values referenced via `'\0<idx>\0'` tokens in `fragment`.
 * @param {string} fragment
 * @param {Array<{ value: string }>} literals
 * @returns {string[]}
 */
export function extractIndexedLiteralValues(fragment, literals) {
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
export function extractCheckExpressions(indexedFragment) {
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
export function findTopLevelPlpgsqlKeyword(str, startIdx, keywordRe) {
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
