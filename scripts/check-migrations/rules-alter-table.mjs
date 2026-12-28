import {
  ADD_BLOCKING_UNIQUE_PK_EXCLUDE_RE,
  ADD_CONSTRAINT_RE,
  ADD_INLINE_COLUMN_CONSTRAINT_RE,
  ADD_NAMED_CONSTRAINT_RE,
  ADD_PK_USING_INDEX_RE,
  ADD_UNIQUE_USING_INDEX_RE,
  ALTER_COLUMN_SET_NOT_NULL_RE,
  ALTER_COLUMN_TYPE_RE,
  ALTER_TABLE_RE,
  DROP_COLUMN_RE,
  DROP_CONSTRAINT_RE,
  RENAME_COLUMN_OMITTED_KEYWORD_RE,
  RENAME_CONSTRAINT_RE,
  RENAME_TABLE_CLAUSE_RE,
  SERIAL_TYPE_RE,
  VALIDATE_CONSTRAINT_RE,
  VOLATILE_FUNC_RE,
  extractCreateTableReferencedTables,
  extractDefaultExpression,
  isShareUpdateExclusiveOnlyAlterClause,
  matchAddColumnClause,
  parseCheckNotNullClause,
} from "./ddl-patterns.mjs";
import { isRuleAllowed } from "./directives.mjs";
import { normalizeIdentPart, normalizeTableName } from "./identifiers.mjs";
import {
  isNullDefaultExpression,
  maskQuotedIdentifiers,
  splitTopLevelCommas,
  stripParenthesizedContent,
} from "./sql-syntax.mjs";

/**
 * @typedef {ReturnType<import("./lint-state.mjs").createLintState>} LintState
 * @typedef {ReturnType<import("./sql-lexer.mjs").parseStatements>["statements"][number]} ParsedStatement
 */

/**
 * Handle `ALTER TABLE` statements: constraint validation/rename/drop tracking,
 * `UNVALIDATED_CONSTRAINT`, `BLOCKING_UNIQUE_OR_PK_CONSTRAINT`,
 * `VOLATILE_COLUMN_DEFAULT`, `UNSAFE_ADD_COLUMN_NOT_NULL`,
 * `UNSAFE_SET_NOT_NULL`, and `DESTRUCTIVE_DDL`. Returns `true` if handled.
 *
 * @param {LintState} state
 * @param {ParsedStatement} stmt
 * @param {Array<{ rules: Set<string> | null, reason: string }>} allows
 * @param {boolean} inTxScope
 * @returns {boolean}
 */
export function handleAlterTableStatement(state, stmt, allows, inTxScope) {
  const alterMatch = ALTER_TABLE_RE.exec(stmt.text);
  if (!alterMatch) return false;

  const rawTargetTable = alterMatch[1];
  const targetTableKey = state.resolveTableKey(rawTargetTable, inTxScope);
  const targetTableDisplay = normalizeTableName(rawTargetTable);
  const isNewTable = state.isCreatedTableRef(rawTargetTable, inTxScope);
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
    if (!isShareUpdateExclusiveOnlyAlterClause(maskQuotedIdentifiers(clause))) {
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
        state.checkConstraintsByTable.get(targetTableKey)?.get(validatedName) ??
        null;
      const addedInTx =
        inTxScope &&
        (existingCheck?.addedInCurrentTx === true ||
          state.txAddedConstraintsByTable
            .get(targetTableKey)
            ?.has(validatedName) === true);
      const heldStrongLockInTx =
        inTxScope && state.txStrongLockedTables.has(targetTableKey);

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
          state.violations.push({
            rule: "UNVALIDATED_CONSTRAINT",
            line: stmt.startLine,
            filename: state.filename,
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
      pendingAddedNamedConstraints.push(normalizeIdentPart(namedAddMatch[1]));
    }

    // Adding a FOREIGN KEY / inline REFERENCES acquires SHARE ROW EXCLUSIVE
    // on the referenced parent table, even when the child table is new.
    if (inTxScope && /^ADD\b/i.test(maskedClause)) {
      for (const parent of extractCreateTableReferencedTables(clause)) {
        if (!state.isCreatedTableRef(parent.raw, inTxScope)) {
          state.txStrongLockedTables.add(
            state.resolveTableKey(parent.raw, inTxScope),
          );
        }
      }
    }

    if (isNewTable) {
      const renameTblMatch = RENAME_TABLE_CLAUSE_RE.exec(clause);
      if (renameTblMatch?.[1]) {
        state.renameCreatedTableRef(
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
      state.violations.push({
        rule: "UNVALIDATED_CONSTRAINT",
        line: stmt.startLine,
        filename: state.filename,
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
      state.violations.push({
        rule: "BLOCKING_UNIQUE_OR_PK_CONSTRAINT",
        line: stmt.startLine,
        filename: state.filename,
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
        state.violations.push({
          rule: "BLOCKING_UNIQUE_OR_PK_CONSTRAINT",
          line: stmt.startLine,
          filename: state.filename,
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
        state.violations.push({
          rule: "VOLATILE_COLUMN_DEFAULT",
          line: stmt.startLine,
          filename: state.filename,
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
        state.violations.push({
          rule: "UNSAFE_ADD_COLUMN_NOT_NULL",
          line: stmt.startLine,
          filename: state.filename,
          message: `ALTER TABLE "${targetTableDisplay}" adds NOT NULL column "${addCol.colName}" without a non-null DEFAULT (fails on non-empty tables or forces a rewrite). Add nullable, backfill, validate a CHECK (col IS NOT NULL) NOT VALID constraint, then SET NOT NULL.`,
        });
      }
    }

    // 14d. UNSAFE_SET_NOT_NULL
    const setNotNullMatch = ALTER_COLUMN_SET_NOT_NULL_RE.exec(clause);
    if (setNotNullMatch && !isRuleAllowed(allows, "UNSAFE_SET_NOT_NULL")) {
      const colName = normalizeIdentPart(setNotNullMatch[1]);
      const tableChecks = state.checkConstraintsByTable.get(targetTableKey);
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
        state.violations.push({
          rule: "UNSAFE_SET_NOT_NULL",
          line: stmt.startLine,
          filename: state.filename,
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
        state.violations.push({
          rule: "DESTRUCTIVE_DDL",
          line: stmt.startLine,
          filename: state.filename,
          message: `ALTER TABLE "${targetTableDisplay}" uses DROP COLUMN; follow expand-and-contract or add an explicit allow comment.`,
        });
      } else if (/^RENAME\s+TO\b/i.test(maskedClause)) {
        state.violations.push({
          rule: "DESTRUCTIVE_DDL",
          line: stmt.startLine,
          filename: state.filename,
          message: `ALTER TABLE "${targetTableDisplay}" uses RENAME TO; follow expand-and-contract or add an explicit allow comment.`,
        });
      } else if (
        /^RENAME\s+COLUMN\b/i.test(maskedClause) ||
        (RENAME_COLUMN_OMITTED_KEYWORD_RE.test(maskedClause) &&
          !/^RENAME\s+CONSTRAINT\b/i.test(maskedClause))
      ) {
        state.violations.push({
          rule: "DESTRUCTIVE_DDL",
          line: stmt.startLine,
          filename: state.filename,
          message: `ALTER TABLE "${targetTableDisplay}" uses RENAME COLUMN; follow expand-and-contract or add an explicit allow comment.`,
        });
      } else if (ALTER_COLUMN_TYPE_RE.test(maskedClause)) {
        state.violations.push({
          rule: "DESTRUCTIVE_DDL",
          line: stmt.startLine,
          filename: state.filename,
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
    let tableMap = state.checkConstraintsByTable.get(targetTableKey);
    if (!tableMap) {
      tableMap = new Map();
      state.checkConstraintsByTable.set(targetTableKey, tableMap);
    }
    for (const added of pendingAddedChecks) {
      const key =
        added.constraintName ?? `__unnamed_check_${++state.unnamedCheckCounter}`;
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
      const txSet = state.txAddedConstraintsByTable.get(targetTableKey);
      if (txSet?.has(oldName)) {
        txSet.delete(oldName);
        txSet.add(newName);
      }
    }
    for (const droppedName of droppedInThisStmt) {
      tableMap.delete(droppedName);
      state.txAddedConstraintsByTable.get(targetTableKey)?.delete(droppedName);
    }
  }

  if (pendingAddedNamedConstraints.length > 0) {
    let txSet = state.txAddedConstraintsByTable.get(targetTableKey);
    if (!txSet) {
      txSet = new Set();
      state.txAddedConstraintsByTable.set(targetTableKey, txSet);
    }
    for (const name of pendingAddedNamedConstraints) {
      if (!droppedInThisStmt.has(name)) {
        txSet.add(name);
      }
    }
  }

  if (!isNewTable && inTxScope && hasStrongerLockClauseInStmt) {
    state.txStrongLockedTables.add(targetTableKey);
  }
  return true;
}
