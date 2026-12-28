import {
  IDENT_CONT_CHARS,
  IDENT_CONT_RE,
  IDENT_PART,
  TABLE_IDENT,
  normalizeIdentPart,
} from "./identifiers.mjs";
import { parseStatements } from "./sql-lexer.mjs";
import { findTopLevelPlpgsqlKeyword } from "./sql-syntax.mjs";

const PLPGSQL_DECLARE_VAR_RE = new RegExp(
  `^(${IDENT_PART})\\s+(?:CONSTANT\\s+)?(${TABLE_IDENT})(\\s*(?:\\[\\s*\\d*\\s*\\])+|\\s+ARRAY\\b)?([\\s\\S]*)$`,
  "i",
);

export const PLPGSQL_ASSIGN_RE = new RegExp(
  `^(${IDENT_PART})\\s*(?::=|=)\\s*([\\s\\S]+)$`,
);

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
 *   | { kind: "begin_block" }
 *   | { kind: "enter_conditional", blockType: string }
 *   | { kind: "next_branch", blockType: string }
 *   | { kind: "exit_conditional", blockType: string }
 * >}
 */
export function extractDoBlockEvents(bodySql, baseLine) {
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

/**
 * Extract the initializer expression after `:=`, `=`, or `DEFAULT` from the
 * tail of a PL/pgSQL `DECLARE` variable declaration.
 *
 * @param {string} tail
 * @returns {string | null}
 */
export function extractPlpgsqlDeclareInitializer(tail) {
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
export function parsePlpgsqlDeclareVar(indexedText) {
  const declMatch = PLPGSQL_DECLARE_VAR_RE.exec(indexedText.trim());
  if (!declMatch?.[1] || !declMatch?.[2]) return null;
  return {
    varName: normalizeIdentPart(declMatch[1]),
    typeRaw: declMatch[2],
    isArraySuffix: Boolean(declMatch[3]),
    tail: declMatch[4] ?? "",
  };
}
