import {
  ALTER_COLUMN_SET_DEFAULT_RE,
  ALTER_TABLE_RE,
  ARRAY_SUFFIX_PREFIX_RE,
  CREATE_TABLE_COL_DEF_RE,
  CREATE_TABLE_RE,
  LEADING_TYPE_RE,
  TABLE_CONSTRAINT_START_RE,
  extractDefaultExpression,
  extractGeneratedAlwaysAsExpr,
  matchAddColumnClause,
} from "./ddl-patterns.mjs";
import {
  IDENT_CONT_CHARS,
  IDENT_CONT_RE,
  TABLE_IDENT,
  normalizeIdentPart,
  parseTableRef,
} from "./identifiers.mjs";
import {
  PLPGSQL_ASSIGN_RE,
  extractPlpgsqlDeclareInitializer,
  parsePlpgsqlDeclareVar,
} from "./plpgsql-do.mjs";
import { parsePgArrayLiteralElements } from "./sql-literals.mjs";
import {
  extractCheckExpressions,
  extractIndexedLiteralValues,
  findMatchingParen,
  findTopLevelAsKeyword,
  maskQuotedIdentifiers,
  splitTopLevelCommas,
  unwrapOuterParens,
  unwrapParensAndCasts,
} from "./sql-syntax.mjs";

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
export function findUnsafeEnumUsageInTx(
  stmt,
  txAddedEnums,
  defaultSchema = "public",
) {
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
        const tableItems = splitTopLevelCommas(
          source.slice(openIdx + 1, closeIdx),
        );
        for (const rawItem of tableItems) {
          const item = rawItem.trim();
          const maskedItem = maskQuotedIdentifiers(item);
          for (const checkExpr of extractCheckExpressions(item)) {
            for (const litVal of extractIndexedLiteralValues(
              checkExpr,
              literals,
            )) {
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

/** @typedef {ReturnType<import("./sql-lexer.mjs").parseStatements>["statements"][number]} ParsedStatement */

/**
 * Check a PL/pgSQL `DECLARE` variable declaration for unsafe usage of a newly
 * added enum value (either via explicit cast or via variable type + initializer).
 *
 * @param {ParsedStatement} stmt
 * @param {Map<string, { displayName: string, values: Set<string> }>} txAddedEnums
 * @param {string | null} defaultSchema
 * @returns {string | null}
 */
export function findUnsafeEnumInPlpgsqlDeclare(
  stmt,
  txAddedEnums,
  defaultSchema,
) {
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

/**
 * Check a PL/pgSQL variable assignment (`v := 'new'` / `v = 'new'`) against
 * declared enum variables in the current `DO` block.
 *
 * @param {ParsedStatement} stmt
 * @param {Map<string, { typeRaw: string, isArraySuffix: boolean }>} doEnumVars
 * @param {Map<string, { displayName: string, values: Set<string> }>} txAddedEnums
 * @param {string | null} defaultSchema
 * @returns {string | null}
 */
export function findUnsafeEnumInPlpgsqlAssign(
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
