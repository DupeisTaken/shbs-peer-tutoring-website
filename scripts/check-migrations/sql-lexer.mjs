import { parseAllowComment } from "./directives.mjs";
import { DOLLAR_TAG_RE, IDENT_CONT_RE } from "./identifiers.mjs";
import {
  consumeOptionalUescape,
  consumeSqlStringContinuations,
  decodeEscapeStringBody,
  decodePgUnicodeBody,
} from "./sql-literals.mjs";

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
export function parseStatements(sql) {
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
