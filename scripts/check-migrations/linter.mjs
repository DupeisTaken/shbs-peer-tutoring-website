import { LOCK_TIMEOUT_DDL_START_RE } from "./ddl-patterns.mjs";
import { isRuleAllowed } from "./directives.mjs";
import {
  findUnsafeEnumInPlpgsqlAssign,
  findUnsafeEnumInPlpgsqlDeclare,
  findUnsafeEnumUsageInTx,
} from "./enum-analysis.mjs";
import { createLintState } from "./lint-state.mjs";
import { extractDoBlockEvents, parsePlpgsqlDeclareVar } from "./plpgsql-do.mjs";
import { handleAlterTableStatement } from "./rules-alter-table.mjs";
import {
  handleDropTableStatement,
  handleNonAlterDdlStatement,
} from "./rules-ddl.mjs";
import {
  applySetConfigCallsFromStmt,
  handleSessionGucStatement,
  handleTransactionControl,
} from "./rules-session.mjs";
import { parseStatements } from "./sql-lexer.mjs";
import {
  findTopLevelPlpgsqlKeyword,
  maskQuotedIdentifiers,
  unwrapOuterParens,
} from "./sql-syntax.mjs";

/**
 * Lint a single PostgreSQL 16 migration SQL string.
 *
 * @param {string} sql
 * @param {string} [filename="<memory>"]
 * @returns {Array<{ rule: string, line: number, filename: string, message: string }>}
 */
export function lintMigrationSql(sql, filename = "<memory>") {
  const { fileAllows, statements } = parseStatements(sql);
  const state = createLintState(filename, statements.length);

  /**
   * Lint a single parsed SQL statement (either top-level or extracted from an
   * immediately-executed `DO` block).
   *
   * @param {ReturnType<typeof parseStatements>["statements"][number]} stmt
   * @param {{ inDoBlock: boolean, outerAllows: Array<{ rules: Set<string> | null, reason: string }>, doEnumVars?: Map<string, { typeRaw: string, isArraySuffix: boolean }> | null }} opts
   */
  function lintStatement(stmt, opts) {
    const { inDoBlock, outerAllows, doEnumVars = null } = opts;
    const inTxScope = state.inExplicitTx || inDoBlock;
    const maskedText = maskQuotedIdentifiers(stmt.text);
    const allows = [...fileAllows, ...outerAllows, ...stmt.allows];

    // 0. Immediately-executed DO blocks: extract and lint inner SQL statements,
    //    declarations, and condition expressions with conservative branch isolation.
    if (/^DO\b/i.test(maskedText)) {
      const savedLocalLock = state.localHasLockTimeout;
      const savedLocalSchema = state.localDefaultSchema;
      const savedLocalPgTempFirst = state.localPgTempFirst;
      const savedTxStartSnapshot = state.txStartSnapshot;
      if (!state.inExplicitTx) {
        state.txStartSnapshot = state.captureSnapshot();
      }
      const doOuterAllows = [...outerAllows, ...stmt.allows];

      for (const lit of stmt.literals) {
        const events = extractDoBlockEvents(lit.value, stmt.startLine);
        /** @type {Array<{ base: ReturnType<typeof state.captureSnapshot>, merged: ReturnType<typeof state.captureSnapshot>, isEarlyReturnGuard?: boolean }>} */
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
              base: state.captureSnapshot(),
              merged: state.captureSnapshot(),
            });
            continue;
          }
          if (ev.kind === "next_branch") {
            const top = conditionalStack[conditionalStack.length - 1];
            if (top && !top.isEarlyReturnGuard) {
              state.mergeCurrentIntoBranchSummary(top.merged);
              state.restoreSnapshot(top.base);
            }
            continue;
          }
          if (ev.kind === "exit_conditional") {
            const top = conditionalStack[conditionalStack.length - 1];
            if (top && !top.isEarlyReturnGuard) {
              conditionalStack.pop();
              state.mergeCurrentIntoBranchSummary(top.merged);
              state.restoreSnapshot(top.merged);
              // If an earlier branch executed `RETURN;`, all subsequent
              // statements in this DO block are now conditional on not having
              // returned early.
              if (sawPossibleEarlyReturn && conditionalStack.length === 0) {
                conditionalStack.push({
                  base: state.captureSnapshot(),
                  merged: state.captureSnapshot(),
                  isEarlyReturnGuard: true,
                });
              }
            }
            continue;
          }
          if (ev.kind === "declare") {
            const declAllows = [
              ...fileAllows,
              ...doOuterAllows,
              ...ev.stmt.allows,
            ];
            applySetConfigCallsFromStmt(state, ev.stmt, declAllows, true, false);
            const parsedDecl = parsePlpgsqlDeclareVar(ev.stmt.indexedText);
            if (parsedDecl) {
              blockEnumVars.set(parsedDecl.varName, {
                typeRaw: parsedDecl.typeRaw,
                isArraySuffix: parsedDecl.isArraySuffix,
              });
            }
            if (state.txAddedEnums.size > 0) {
              const usedEnum = findUnsafeEnumInPlpgsqlDeclare(
                ev.stmt,
                state.txAddedEnums,
                state.getCurrentDefaultSchema(true),
              );
              if (
                usedEnum &&
                !isRuleAllowed(declAllows, "ENUM_ADD_VALUE_IN_EXPLICIT_TX")
              ) {
                state.violations.push({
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
            const exprAllows = [
              ...fileAllows,
              ...doOuterAllows,
              ...ev.stmt.allows,
            ];
            applySetConfigCallsFromStmt(state, ev.stmt, exprAllows, true, false);
            if (state.txAddedEnums.size > 0) {
              const usedEnum = findUnsafeEnumUsageInTx(
                ev.stmt,
                state.txAddedEnums,
                state.getCurrentDefaultSchema(true),
              );
              if (
                usedEnum &&
                !isRuleAllowed(exprAllows, "ENUM_ADD_VALUE_IN_EXPLICIT_TX")
              ) {
                state.violations.push({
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
            if (
              /^RETURN(?![A-Za-z0-9_$\u0080-\uFFFF])/i.test(
                maskQuotedIdentifiers(ev.stmt.text),
              )
            ) {
              sawPossibleEarlyReturn = true;
              if (conditionalStack.length === 0) {
                conditionalStack.push({
                  base: state.captureSnapshot(),
                  merged: state.captureSnapshot(),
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
          state.mergeCurrentIntoBranchSummary(top.merged);
          state.restoreSnapshot(top.merged);
        }
      }

      if (!state.inExplicitTx) {
        state.promoteTxObjectsOnCommit();
        state.localHasLockTimeout = savedLocalLock;
        state.localDefaultSchema = savedLocalSchema;
        state.localPgTempFirst = savedLocalPgTempFirst;
        state.txStartSnapshot = savedTxStartSnapshot;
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
        state.maybeReportMissingLockTimeout(stmt, allows, inTxScope);
        if (!isRuleAllowed(allows, "DESTRUCTIVE_DDL")) {
          state.violations.push({
            rule: "DESTRUCTIVE_DDL",
            line: stmt.startLine,
            filename,
            message: `Dynamic EXECUTE inside a DO block cannot be statically verified for lock/DDL safety; use static SQL or add an explicit allow comment after reviewing lock/downtime impact.`,
          });
        }
      }
      return;
    }

    // 1. Transaction control statements
    if (handleTransactionControl(state, stmt, maskedText, inDoBlock)) {
      return;
    }

    // 2. Timeout / search_path SET, RESET, DISCARD, and set_config(...) statements
    if (handleSessionGucStatement(state, stmt, maskedText, allows, inTxScope)) {
      return;
    }

    // 3. Check unsafe enum usage in current transaction scope (explicit tx OR DO block)
    if (inTxScope && state.txAddedEnums.size > 0) {
      const defSchema = state.getCurrentDefaultSchema(inTxScope);
      const usedEnum =
        findUnsafeEnumUsageInTx(stmt, state.txAddedEnums, defSchema) ??
        (inDoBlock && doEnumVars
          ? findUnsafeEnumInPlpgsqlAssign(
              stmt,
              doEnumVars,
              state.txAddedEnums,
              defSchema,
            )
          : null);
      if (usedEnum && !isRuleAllowed(allows, "ENUM_ADD_VALUE_IN_EXPLICIT_TX")) {
        state.violations.push({
          rule: "ENUM_ADD_VALUE_IN_EXPLICIT_TX",
          line: stmt.startLine,
          filename,
          message: `Enum "${usedEnum}" had a value added via ALTER TYPE ... ADD VALUE earlier in the same explicit transaction; using it in a direct cast, array cast, typed constant, DEFAULT, CHECK constraint, or DO block before COMMIT fails in PostgreSQL. Commit first or place ALTER TYPE ... ADD VALUE in its own transaction.`,
        });
      }
    }

    // 4-12. CREATE TABLE, ALTER TYPE, CREATE/DROP/ALTER INDEX, REINDEX, VACUUM, CLUSTER, TRUNCATE, LOCK
    if (handleNonAlterDdlStatement(state, stmt, maskedText, allows, inTxScope)) {
      return;
    }

    // 13. Anchored lock_timeout check on remaining DDL statements
    if (LOCK_TIMEOUT_DDL_START_RE.test(maskedText)) {
      state.maybeReportMissingLockTimeout(stmt, allows, inTxScope);
    }

    // 14. ALTER TABLE rules
    if (handleAlterTableStatement(state, stmt, allows, inTxScope)) {
      return;
    }

    // 15. DROP TABLE: DESTRUCTIVE_DDL (retire created tables & dependent indexes)
    handleDropTableStatement(state, stmt, allows, inTxScope);
  }

  for (const stmt of statements) {
    lintStatement(stmt, { inDoBlock: false, outerAllows: [] });
  }

  return state.violations;
}
