import {
  BEGIN_TX_RE,
  COMMIT_TX_RE,
  DISCARD_STMT_RE,
  RELEASE_SAVEPOINT_RE,
  ROLLBACK_TO_SAVEPOINT_RE,
  ROLLBACK_TX_RE,
  SAVEPOINT_RE,
} from "./ddl-patterns.mjs";
import { isRuleAllowed } from "./directives.mjs";
import {
  RESET_STMT_RE,
  TIMEOUT_SETTINGS,
  classifyTimeoutValue,
  extractSetConfigCalls,
  isUnconditionalSingleRowSetConfigStmt,
  parseSearchPathSetStatement,
  parseSearchPathString,
  parseTimeoutSetStatement,
} from "./guc-parsers.mjs";
import { normalizeGucName, normalizeIdentPart } from "./identifiers.mjs";
import { maskQuotedIdentifiers } from "./sql-syntax.mjs";

/**
 * @typedef {ReturnType<import("./lint-state.mjs").createLintState>} LintState
 * @typedef {ReturnType<import("./sql-lexer.mjs").parseStatements>["statements"][number]} ParsedStatement
 */

/**
 * Apply a parsed timeout update (from `SET` or `set_config`).
 * @param {LintState} state
 * @param {{ setting: string, scope: "SESSION" | "LOCAL" | "UNKNOWN", kind: "positive" | "zero" | "default" | "invalid", rawValue: string }} update
 * @param {{ startLine: number }} stmt
 * @param {Array<{ rules: Set<string> | null, reason: string }>} allows
 * @param {boolean} inTxScope
 */
function applyTimeoutSetting(state, update, stmt, allows, inTxScope) {
  if (update.scope === "LOCAL" && !inTxScope) {
    if (!isRuleAllowed(allows, "SET_LOCAL_OUTSIDE_TX")) {
      state.violations.push({
        rule: "SET_LOCAL_OUTSIDE_TX",
        line: stmt.startLine,
        filename: state.filename,
        message: `SET LOCAL ${update.setting} outside an explicit BEGIN transaction is silently ineffective under Prisma 7.10 statement splitting. Use session-level \`SET ${update.setting} = ...\` or wrap the block in explicit \`BEGIN; ... COMMIT;\`.`,
      });
    }
    if (
      update.kind === "zero" &&
      !isRuleAllowed(allows, "UNSAFE_TIMEOUT_OVERRIDE")
    ) {
      state.violations.push({
        rule: "UNSAFE_TIMEOUT_OVERRIDE",
        line: stmt.startLine,
        filename: state.filename,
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
      state.violations.push({
        rule: "UNSAFE_TIMEOUT_OVERRIDE",
        line: stmt.startLine,
        filename: state.filename,
        message: `Setting ${update.setting} to ${update.rawValue} disables timeout protection; use a positive bounded duration or add an explicit allow comment.`,
      });
    }
    if (update.setting === "lock_timeout") {
      state.sessionHasLockTimeout = false;
      state.localHasLockTimeout = false;
    }
    return;
  }

  if (update.kind === "zero") {
    if (!isRuleAllowed(allows, "UNSAFE_TIMEOUT_OVERRIDE")) {
      state.violations.push({
        rule: "UNSAFE_TIMEOUT_OVERRIDE",
        line: stmt.startLine,
        filename: state.filename,
        message: `Setting ${update.setting} to ${update.rawValue} disables timeout protection; use a positive bounded duration or add an explicit allow comment.`,
      });
    }
    if (update.setting === "lock_timeout") {
      if (update.scope === "LOCAL") {
        state.localHasLockTimeout = false;
      } else {
        state.sessionHasLockTimeout = false;
        state.localHasLockTimeout = null;
      }
    }
    return;
  }

  if (update.kind === "default" || update.kind === "invalid") {
    if (update.setting === "lock_timeout") {
      if (update.scope === "LOCAL") {
        state.localHasLockTimeout = false;
      } else {
        state.sessionHasLockTimeout = false;
        state.localHasLockTimeout = null;
      }
    }
    return;
  }

  if (update.kind === "positive") {
    if (update.setting === "lock_timeout") {
      if (update.scope === "LOCAL") {
        state.localHasLockTimeout = true;
      } else {
        state.sessionHasLockTimeout = true;
        state.localHasLockTimeout = null;
      }
      state.reportedMissingLockTimeout = false;
    }
  }
}

/**
 * Apply a `search_path` update (from `SET search_path` or `set_config`).
 * @param {LintState} state
 * @param {{ scope: "SESSION" | "LOCAL" | "UNKNOWN", defaultSchema: string | null, pgTempFirst: boolean }} update
 * @param {boolean} inTxScope
 */
function applySearchPathSetting(state, update, inTxScope) {
  if (update.scope === "LOCAL") {
    if (inTxScope) {
      state.localDefaultSchema = update.defaultSchema;
      state.localPgTempFirst = update.pgTempFirst;
    }
    return;
  }
  if (update.scope === "UNKNOWN") {
    state.sessionDefaultSchema = null;
    state.localDefaultSchema = null;
    state.sessionPgTempFirst = false;
    state.localPgTempFirst = false;
    return;
  }
  state.sessionDefaultSchema = update.defaultSchema;
  state.sessionPgTempFirst = update.pgTempFirst;
  state.localDefaultSchema = undefined;
  state.localPgTempFirst = null;
}

/**
 * Extract and apply any `[pg_catalog.]set_config(...)` calls in a statement
 * or expression. Positive `lock_timeout` protection is granted ONLY when
 * `canGrantPositive` is true; negative/invalidating effects always apply.
 *
 * @param {LintState} state
 * @param {ParsedStatement} stmt
 * @param {Array<{ rules: Set<string> | null, reason: string }>} allows
 * @param {boolean} inTxScope
 * @param {boolean} canGrantPositive
 */
export function applySetConfigCallsFromStmt(
  state,
  stmt,
  allows,
  inTxScope,
  canGrantPositive,
) {
  const maskedText = maskQuotedIdentifiers(stmt.text);
  const isDeferredRoutine =
    /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\b/i.test(maskedText);
  const source = isDeferredRoutine ? stmt.indexedNoDollarText : stmt.indexedText;
  const setConfigCalls = extractSetConfigCalls(source, stmt.literals);
  for (const call of setConfigCalls) {
    if (call.setting === null) {
      // Unknown dynamic GUC name: conservatively invalidate lock_timeout & search_path.
      state.sessionHasLockTimeout = false;
      state.localHasLockTimeout = false;
      state.sessionDefaultSchema = null;
      state.localDefaultSchema = null;
      state.sessionPgTempFirst = false;
      state.localPgTempFirst = false;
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
            state,
            { setting: call.setting, scope: call.scope, kind, rawValue },
            stmt,
            allows,
            inTxScope,
          );
        }
        continue;
      }
      applyTimeoutSetting(
        state,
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
          state,
          { scope: call.scope, defaultSchema: null, pgTempFirst: false },
          inTxScope,
        );
      } else if (call.valueArg.kind === "null") {
        applySearchPathSetting(
          state,
          {
            scope: call.scope,
            defaultSchema: "public",
            pgTempFirst: true,
          },
          inTxScope,
        );
      } else if (call.valueArg.kind === "literal") {
        const parsedSp = parseSearchPathString(call.valueArg.value);
        applySearchPathSetting(
          state,
          { scope: call.scope, ...parsedSp },
          inTxScope,
        );
      } else {
        applySearchPathSetting(
          state,
          { scope: call.scope, defaultSchema: null, pgTempFirst: false },
          inTxScope,
        );
      }
    }
  }
}

/**
 * Handle transaction control statements (`BEGIN`, `SAVEPOINT`, `RELEASE`,
 * `ROLLBACK TO`, `COMMIT`, `ROLLBACK`). Returns `true` if the statement was
 * a transaction control statement and fully handled.
 *
 * @param {LintState} state
 * @param {ParsedStatement} stmt
 * @param {string} maskedText
 * @param {boolean} inDoBlock
 * @returns {boolean}
 */
export function handleTransactionControl(state, stmt, maskedText, inDoBlock) {
  const text = stmt.text;

  if (!inDoBlock && BEGIN_TX_RE.test(maskedText)) {
    if (!state.inExplicitTx) {
      state.inExplicitTx = true;
      state.localHasLockTimeout = null;
      state.localDefaultSchema = undefined;
      state.localPgTempFirst = null;
      state.txCreatedTables = new Set();
      state.txCreatedTempTables = new Set();
      state.txOnCommitDropTempTables = new Set();
      state.txCreatedIndexes = new Map();
      state.txAddedConstraintsByTable = new Map();
      state.txStrongLockedTables = new Set();
      state.txAddedEnums = new Map();
      state.savepointStack = [];
      state.txStartSnapshot = state.captureSnapshot();
    }
    return true;
  }

  if (!inDoBlock) {
    const savepointMatch = SAVEPOINT_RE.exec(text);
    if (savepointMatch) {
      if (state.inExplicitTx) {
        state.savepointStack.push({
          name: normalizeIdentPart(savepointMatch[1]),
          snap: state.captureSnapshot(),
        });
      }
      return true;
    }

    const releaseMatch = RELEASE_SAVEPOINT_RE.exec(text);
    if (releaseMatch) {
      if (state.inExplicitTx) {
        const target = normalizeIdentPart(releaseMatch[1]);
        for (let idx = state.savepointStack.length - 1; idx >= 0; idx -= 1) {
          if (state.savepointStack[idx].name === target) {
            state.savepointStack.splice(idx);
            break;
          }
        }
      }
      return true;
    }

    const rollbackToMatch = ROLLBACK_TO_SAVEPOINT_RE.exec(text);
    if (rollbackToMatch) {
      if (state.inExplicitTx) {
        const target = normalizeIdentPart(rollbackToMatch[1]);
        for (let idx = state.savepointStack.length - 1; idx >= 0; idx -= 1) {
          if (state.savepointStack[idx].name === target) {
            state.restoreSnapshot(state.savepointStack[idx].snap);
            state.savepointStack.splice(idx + 1);
            break;
          }
        }
      }
      return true;
    }

    const commitMatch = COMMIT_TX_RE.exec(maskedText);
    if (commitMatch) {
      if (state.inExplicitTx) {
        state.promoteTxObjectsOnCommit();
        state.savepointStack = [];
        state.localHasLockTimeout = null;
        state.localDefaultSchema = undefined;
        state.localPgTempFirst = null;
        const chained = /\bAND\s+CHAIN$/i.test(maskedText);
        if (chained) {
          state.inExplicitTx = true;
          state.txStartSnapshot = state.captureSnapshot();
        } else {
          state.inExplicitTx = false;
          state.txStartSnapshot = null;
        }
      }
      return true;
    }

    const rollbackMatch = ROLLBACK_TX_RE.exec(maskedText);
    if (rollbackMatch) {
      if (state.inExplicitTx) {
        if (state.txStartSnapshot) {
          state.restoreSnapshot(state.txStartSnapshot);
        }
        state.txCreatedTables = new Set();
        state.txCreatedTempTables = new Set();
        state.txOnCommitDropTempTables = new Set();
        state.txCreatedIndexes = new Map();
        state.txAddedConstraintsByTable = new Map();
        state.txStrongLockedTables = new Set();
        state.txAddedEnums = new Map();
        state.savepointStack = [];
        state.localHasLockTimeout = null;
        state.localDefaultSchema = undefined;
        state.localPgTempFirst = null;
        const chained = /\bAND\s+CHAIN$/i.test(maskedText);
        if (chained) {
          state.inExplicitTx = true;
          state.txStartSnapshot = state.captureSnapshot();
        } else {
          state.inExplicitTx = false;
          state.txStartSnapshot = null;
        }
      }
      return true;
    }
  } else {
    // PostgreSQL 11+ supports `COMMIT [AND [NO] CHAIN]` and
    // `ROLLBACK [AND [NO] CHAIN]` inside standalone `DO` blocks, immediately
    // starting a new implicit transaction afterward.
    if (COMMIT_TX_RE.test(maskedText)) {
      state.promoteTxObjectsOnCommit();
      state.localHasLockTimeout = null;
      state.localDefaultSchema = undefined;
      state.localPgTempFirst = null;
      state.txStartSnapshot = state.captureSnapshot();
      return true;
    }
    if (ROLLBACK_TX_RE.test(maskedText)) {
      if (state.txStartSnapshot) {
        state.restoreSnapshot(state.txStartSnapshot);
      }
      state.txCreatedTables = new Set();
      state.txCreatedTempTables = new Set();
      state.txOnCommitDropTempTables = new Set();
      state.txCreatedIndexes = new Map();
      state.txAddedConstraintsByTable = new Map();
      state.txStrongLockedTables = new Set();
      state.txAddedEnums = new Map();
      state.localHasLockTimeout = null;
      state.localDefaultSchema = undefined;
      state.localPgTempFirst = null;
      state.txStartSnapshot = state.captureSnapshot();
      return true;
    }
  }

  return false;
}

/**
 * Handle timeout / `search_path` `SET`, `RESET`, `DISCARD`, and embedded
 * `set_config(...)` calls. Returns `true` when the statement is completely
 * handled and should not proceed to DDL rules.
 *
 * @param {LintState} state
 * @param {ParsedStatement} stmt
 * @param {string} maskedText
 * @param {Array<{ rules: Set<string> | null, reason: string }>} allows
 * @param {boolean} inTxScope
 * @returns {boolean}
 */
export function handleSessionGucStatement(
  state,
  stmt,
  maskedText,
  allows,
  inTxScope,
) {
  const timeoutSet = parseTimeoutSetStatement(stmt.rawText);
  if (timeoutSet) {
    applyTimeoutSetting(state, timeoutSet, stmt, allows, inTxScope);
    return true;
  }

  const searchPathSet = parseSearchPathSetStatement(stmt.rawText);
  if (searchPathSet) {
    applySearchPathSetting(state, searchPathSet, inTxScope);
    return true;
  }

  const resetMatch = RESET_STMT_RE.exec(stmt.text);
  if (resetMatch) {
    const rawTarget = resetMatch[1];
    const isAll = /^ALL$/i.test(rawTarget);
    const target = isAll ? "all" : normalizeGucName(rawTarget);
    if (target === "lock_timeout" || target === "all") {
      state.sessionHasLockTimeout = false;
      state.localHasLockTimeout = null;
    }
    if (target === "search_path" || target === "all") {
      state.sessionDefaultSchema = "public";
      state.sessionPgTempFirst = true;
      state.localDefaultSchema = undefined;
      state.localPgTempFirst = null;
    }
    if (isAll || TIMEOUT_SETTINGS.has(target) || target === "search_path") {
      return true;
    }
  }

  const discardMatch = DISCARD_STMT_RE.exec(maskedText);
  if (discardMatch) {
    const target = discardMatch[1].toUpperCase();
    state.committedCreatedTempTables.clear();
    state.txCreatedTempTables.clear();
    state.txOnCommitDropTempTables.clear();
    for (const [idxKey, owner] of [...state.committedCreatedIndexes.entries()]) {
      if (owner.startsWith("pg_temp\0")) {
        state.committedCreatedIndexes.delete(idxKey);
      }
    }
    for (const [idxKey, owner] of [...state.txCreatedIndexes.entries()]) {
      if (owner.startsWith("pg_temp\0")) {
        state.txCreatedIndexes.delete(idxKey);
      }
    }
    if (target === "ALL") {
      state.sessionHasLockTimeout = false;
      state.localHasLockTimeout = null;
      state.sessionDefaultSchema = "public";
      state.sessionPgTempFirst = true;
      state.localDefaultSchema = undefined;
      state.localPgTempFirst = null;
    }
    return true;
  }

  applySetConfigCallsFromStmt(
    state,
    stmt,
    allows,
    inTxScope,
    isUnconditionalSingleRowSetConfigStmt(stmt.indexedText, stmt.literals),
  );
  return false;
}
