import {
  ALTER_INDEX_RENAME_RE,
  ALTER_TYPE_ADD_VALUE_RE,
  CLUSTER_RE,
  CREATE_INDEX_RE,
  CREATE_TABLE_RE,
  DROP_INDEX_RE,
  DROP_TABLE_RE,
  LOCK_TABLE_RE,
  PARTITION_OF_RE,
  TRUNCATE_RE,
  extractCreateTableReferencedTables,
  isReindexConcurrently,
  parseParenBooleanOption,
} from "./ddl-patterns.mjs";
import { isRuleAllowed } from "./directives.mjs";
import {
  canonicalObjectKey,
  normalizeIdentPart,
  normalizeTableName,
  parseTableRef,
} from "./identifiers.mjs";
import {
  maskQuotedIdentifiers,
  splitTopLevelCommas,
  stripParenthesizedContent,
} from "./sql-syntax.mjs";

/**
 * @typedef {ReturnType<import("./lint-state.mjs").createLintState>} LintState
 * @typedef {ReturnType<import("./sql-lexer.mjs").parseStatements>["statements"][number]} ParsedStatement
 */

/**
 * Handle non-`ALTER TABLE` DDL and maintenance/locking statements:
 * `CREATE TABLE`, `ALTER TYPE ... ADD VALUE`, `CREATE INDEX`, `DROP INDEX`,
 * `ALTER INDEX ... RENAME TO`, `REINDEX`, `VACUUM`, `CLUSTER`, `TRUNCATE`,
 * and `LOCK [TABLE]`. Returns `true` if handled.
 *
 * @param {LintState} state
 * @param {ParsedStatement} stmt
 * @param {string} maskedText
 * @param {Array<{ rules: Set<string> | null, reason: string }>} allows
 * @param {boolean} inTxScope
 * @returns {boolean}
 */
export function handleNonAlterDdlStatement(
  state,
  stmt,
  maskedText,
  allows,
  inTxScope,
) {
  const text = stmt.text;

  // 4. CREATE TABLE: evaluate REFERENCES <existing_parent> and PARTITION OF <existing_parent>
  const createTableMatch = CREATE_TABLE_RE.exec(text);
  if (createTableMatch) {
    const isTempKeyword = Boolean(createTableMatch[1]);
    const hasIfNotExists = Boolean(createTableMatch[2]);
    const rawTableIdent = createTableMatch[3];
    const tableRef = parseTableRef(rawTableIdent);
    const defSchema = state.getCurrentDefaultSchema(inTxScope);
    const isPgTempSchema = (s) => s === "pg_temp" || /^pg_temp_\d+$/.test(s);
    const isTempTable =
      isTempKeyword ||
      (tableRef.isQualified
        ? isPgTempSchema(tableRef.explicitSchema)
        : defSchema !== null && isPgTempSchema(defSchema));
    const hasOnCommitDrop =
      isTempTable &&
      /\bON\s+COMMIT\s+DROP\b/i.test(stripParenthesizedContent(maskedText));
    const createdTableKey = isTempTable
      ? `pg_temp\0${tableRef.name}`
      : tableRef.isQualified
        ? `${tableRef.explicitSchema}\0${tableRef.name}`
        : defSchema !== null
          ? `${defSchema}\0${tableRef.name}`
          : null;
    const tableDisplay = normalizeTableName(rawTableIdent);

    const referencedParents = extractCreateTableReferencedTables(text).filter(
      (parent) => {
        const parentKey = state.resolveTableKey(parent.raw, inTxScope);
        if (createdTableKey && parentKey === createdTableKey) return false;
        return !state.isCreatedTableRef(parent.raw, inTxScope);
      },
    );
    if (referencedParents.length > 0) {
      state.maybeReportMissingLockTimeout(
        stmt,
        allows,
        inTxScope,
        `CREATE TABLE "${tableDisplay}" references existing parent table(s) (${referencedParents.map((p) => p.display).join(", ")}) without an active positive \`SET lock_timeout\` (acquires SHARE ROW EXCLUSIVE lock on parent table).`,
      );
      if (inTxScope) {
        for (const parent of referencedParents) {
          state.txStrongLockedTables.add(
            state.resolveTableKey(parent.raw, inTxScope),
          );
        }
      }
    }

    const partitionOfMatch = PARTITION_OF_RE.exec(
      stripParenthesizedContent(text),
    );
    if (partitionOfMatch?.[1]) {
      const partParentRaw = partitionOfMatch[1];
      if (!state.isCreatedTableRef(partParentRaw, inTxScope)) {
        state.maybeReportMissingLockTimeout(
          stmt,
          allows,
          inTxScope,
          `CREATE TABLE "${tableDisplay}" PARTITION OF existing parent table "${normalizeTableName(partParentRaw)}" without an active positive \`SET lock_timeout\` (acquires ACCESS EXCLUSIVE lock on parent table).`,
        );
        if (inTxScope) {
          state.txStrongLockedTables.add(
            state.resolveTableKey(partParentRaw, inTxScope),
          );
        }
      }
    }

    // Do NOT grant createdTables exemption to `CREATE TABLE IF NOT EXISTS`.
    if (!hasIfNotExists) {
      if (isTempTable) {
        if (inTxScope) {
          state.txCreatedTempTables.add(tableRef.name);
          if (hasOnCommitDrop) {
            state.txOnCommitDropTempTables.add(tableRef.name);
          } else {
            state.txOnCommitDropTempTables.delete(tableRef.name);
          }
        } else if (!hasOnCommitDrop) {
          state.committedCreatedTempTables.add(tableRef.name);
        }
      } else if (createdTableKey !== null) {
        if (inTxScope) {
          state.txCreatedTables.add(createdTableKey);
        } else {
          state.committedCreatedTables.add(createdTableKey);
        }
      }
    }
    return true;
  }

  // 5. ALTER TYPE ... ADD VALUE tracking (and lock_timeout check)
  const alterTypeAddValMatch = ALTER_TYPE_ADD_VALUE_RE.exec(stmt.indexedText);
  if (alterTypeAddValMatch) {
    state.maybeReportMissingLockTimeout(stmt, allows, inTxScope);
    if (inTxScope) {
      const defSchema = state.getCurrentDefaultSchema(inTxScope);
      const enumKey = canonicalObjectKey(
        alterTypeAddValMatch[1],
        defSchema ?? "\0unqualified",
      );
      const enumDisplay = normalizeTableName(alterTypeAddValMatch[1]);
      const newVal =
        stmt.literals[Number(alterTypeAddValMatch[2])]?.value ?? "";
      const entry = state.txAddedEnums.get(enumKey) ?? {
        displayName: enumDisplay,
        values: new Set(),
      };
      entry.values.add(newVal);
      state.txAddedEnums.set(enumKey, entry);
    }
    return true;
  }

  // 6. CREATE [UNIQUE] INDEX
  const createIndexMatch = CREATE_INDEX_RE.exec(text);
  if (createIndexMatch) {
    const hasConcurrently = Boolean(createIndexMatch[1]);
    const hasIfNotExists = Boolean(createIndexMatch[2]);
    const rawIndexName = createIndexMatch[3] ?? null;
    const rawTargetTable = createIndexMatch[4];
    const tableSchema = state.resolveTableSchema(rawTargetTable, inTxScope);
    const targetTableKey = state.resolveTableKey(rawTargetTable, inTxScope);
    const targetTableDisplay = normalizeTableName(rawTargetTable);
    const isNewTable = state.isCreatedTableRef(rawTargetTable, inTxScope);

    if (hasConcurrently) {
      if (
        (state.statementCount > 1 || inTxScope) &&
        !isRuleAllowed(allows, "CONCURRENT_DDL_IN_MULTI_STATEMENT")
      ) {
        state.violations.push({
          rule: "CONCURRENT_DDL_IN_MULTI_STATEMENT",
          line: stmt.startLine,
          filename: state.filename,
          message: `CREATE INDEX CONCURRENTLY on "${targetTableDisplay}" cannot share a migration file with other statements or run inside an explicit transaction or DO block (CONCURRENTLY cannot run inside a transaction and multi-statement concurrent migrations are non-transactional). Place it in a standalone single-statement migration file.`,
        });
      }
    } else {
      if (!isNewTable) {
        state.maybeReportMissingLockTimeout(stmt, allows, inTxScope);
        if (!isRuleAllowed(allows, "NON_CONCURRENT_INDEX")) {
          state.violations.push({
            rule: "NON_CONCURRENT_INDEX",
            line: stmt.startLine,
            filename: state.filename,
            message: `CREATE INDEX on existing table "${targetTableDisplay}" must use CONCURRENTLY in a standalone single-statement migration file to avoid blocking writes.`,
          });
        }
      } else if (rawIndexName && !hasIfNotExists && tableSchema !== null) {
        // PostgreSQL always creates an index in the same schema as its target table.
        const indexKey = `${tableSchema}\0${normalizeIdentPart(rawIndexName)}`;
        if (inTxScope) {
          state.txCreatedIndexes.set(indexKey, targetTableKey);
        } else {
          state.committedCreatedIndexes.set(indexKey, targetTableKey);
        }
      }
    }
    return true;
  }

  // 7. DROP INDEX
  const dropIndexMatch = DROP_INDEX_RE.exec(text);
  if (dropIndexMatch) {
    const hasConcurrently = Boolean(dropIndexMatch[1]);
    const rawBody = dropIndexMatch[2];
    const maskedBody = maskQuotedIdentifiers(rawBody);
    const hasCascade = /\bCASCADE\s*$/i.test(maskedBody);
    const bodyWithoutTrailing = rawBody
      .replace(/\s+(?:CASCADE|RESTRICT)\s*$/i, "")
      .trim();
    const droppedIndexes = splitTopLevelCommas(bodyWithoutTrailing)
      .map((idx) => ({
        raw: idx,
        display: normalizeTableName(idx),
      }))
      .filter((idx) => Boolean(idx.display));

    if (hasConcurrently) {
      if (
        (droppedIndexes.length > 1 || hasCascade) &&
        !isRuleAllowed(allows, "INVALID_CONCURRENT_DROP_INDEX")
      ) {
        const reason =
          droppedIndexes.length > 1 && hasCascade
            ? "multiple indexes and CASCADE"
            : droppedIndexes.length > 1
              ? "multiple indexes"
              : "CASCADE";
        state.violations.push({
          rule: "INVALID_CONCURRENT_DROP_INDEX",
          line: stmt.startLine,
          filename: state.filename,
          message: `DROP INDEX CONCURRENTLY does not support ${reason} in PostgreSQL; drop one index per standalone migration without CASCADE.`,
        });
      }
      if (
        (state.statementCount > 1 || inTxScope) &&
        !isRuleAllowed(allows, "CONCURRENT_DDL_IN_MULTI_STATEMENT")
      ) {
        state.violations.push({
          rule: "CONCURRENT_DDL_IN_MULTI_STATEMENT",
          line: stmt.startLine,
          filename: state.filename,
          message: `DROP INDEX CONCURRENTLY cannot share a migration file with other statements or run inside an explicit transaction or DO block. Place it in a standalone single-statement migration file.`,
        });
      }
      for (const idx of droppedIndexes) {
        state.retireCreatedIndexRef(idx.raw, inTxScope);
      }
    } else {
      state.maybeReportMissingLockTimeout(stmt, allows, inTxScope);
      const existingDropped = [];
      for (const idx of droppedIndexes) {
        if (state.isCreatedIndexRef(idx.raw, inTxScope)) {
          state.retireCreatedIndexRef(idx.raw, inTxScope);
        } else {
          existingDropped.push(idx);
        }
      }
      if (
        existingDropped.length > 0 &&
        !isRuleAllowed(allows, "NON_CONCURRENT_DROP_INDEX")
      ) {
        state.violations.push({
          rule: "NON_CONCURRENT_DROP_INDEX",
          line: stmt.startLine,
          filename: state.filename,
          message: `DROP INDEX on existing index(es) (${existingDropped.map((i) => i.display).join(", ")}) acquires ACCESS EXCLUSIVE lock; use DROP INDEX CONCURRENTLY in a standalone single-statement migration file or add an explicit allow comment.`,
        });
      }
    }
    return true;
  }

  // 7b. ALTER INDEX ... RENAME TO (keep created index tracking accurate)
  const alterIndexRenameMatch = ALTER_INDEX_RENAME_RE.exec(text);
  if (alterIndexRenameMatch) {
    state.maybeReportMissingLockTimeout(stmt, allows, inTxScope);
    if (state.isCreatedIndexRef(alterIndexRenameMatch[1], inTxScope)) {
      state.renameCreatedIndexRef(
        alterIndexRenameMatch[1],
        normalizeIdentPart(alterIndexRenameMatch[2]),
        inTxScope,
      );
    }
    return true;
  }

  // 8. REINDEX
  if (/^REINDEX\b/i.test(maskedText)) {
    if (isReindexConcurrently(maskedText, stmt.indexedText, stmt.literals)) {
      if (
        (state.statementCount > 1 || inTxScope) &&
        !isRuleAllowed(allows, "CONCURRENT_DDL_IN_MULTI_STATEMENT")
      ) {
        state.violations.push({
          rule: "CONCURRENT_DDL_IN_MULTI_STATEMENT",
          line: stmt.startLine,
          filename: state.filename,
          message: `REINDEX ... CONCURRENTLY cannot share a migration file with other statements or run inside an explicit transaction or DO block. Place it in a standalone single-statement migration file.`,
        });
      }
    } else {
      state.maybeReportMissingLockTimeout(stmt, allows, inTxScope);
      if (!isRuleAllowed(allows, "BLOCKING_MAINTENANCE_OR_LOCK")) {
        state.violations.push({
          rule: "BLOCKING_MAINTENANCE_OR_LOCK",
          line: stmt.startLine,
          filename: state.filename,
          message: `Non-concurrent REINDEX acquires blocking locks on the target index/table; use REINDEX ... CONCURRENTLY in a standalone single-statement migration file or add an explicit allow comment.`,
        });
      }
    }
    return true;
  }

  // 9. VACUUM FULL / VACUUM (FULL, ...)
  if (/^VACUUM\b/i.test(maskedText)) {
    const isVacuumFullKeyword = /^VACUUM\s+FULL\b/i.test(maskedText);
    const fullOpt = parseParenBooleanOption(
      stmt.indexedText,
      stmt.literals,
      "VACUUM",
      "FULL",
    );
    const isVacuumFullOption =
      fullOpt.present &&
      fullOpt.value !== "false" &&
      fullOpt.value !== "off" &&
      fullOpt.value !== "0";
    if (
      (isVacuumFullKeyword || isVacuumFullOption) &&
      !isRuleAllowed(allows, "BLOCKING_MAINTENANCE_OR_LOCK")
    ) {
      state.violations.push({
        rule: "BLOCKING_MAINTENANCE_OR_LOCK",
        line: stmt.startLine,
        filename: state.filename,
        message: `VACUUM FULL rewrites the entire table under an ACCESS EXCLUSIVE lock; avoid in online migrations or add an explicit allow comment.`,
      });
    }
    return true;
  }

  // 10. CLUSTER
  const clusterMatch = CLUSTER_RE.exec(text);
  if (clusterMatch) {
    const targetRaw = clusterMatch[1] ?? null;
    if (
      (!targetRaw || !state.isCreatedTableRef(targetRaw, inTxScope)) &&
      !isRuleAllowed(allows, "BLOCKING_MAINTENANCE_OR_LOCK")
    ) {
      state.violations.push({
        rule: "BLOCKING_MAINTENANCE_OR_LOCK",
        line: stmt.startLine,
        filename: state.filename,
        message: `CLUSTER rewrites table data under an ACCESS EXCLUSIVE lock; avoid in online migrations or add an explicit allow comment.`,
      });
    }
    return true;
  }

  // 11. TRUNCATE
  const truncateMatch = TRUNCATE_RE.exec(text);
  if (truncateMatch) {
    const tablePart = truncateMatch[1]
      .replace(
        /\s+(?:(?:RESTART|CONTINUE)\s+IDENTITY|CASCADE|RESTRICT)\b[\s\S]*$/i,
        "",
      )
      .trim();
    const targets = splitTopLevelCommas(tablePart)
      .map((t) => {
        const cleaned = t
          .replace(/^\s*ONLY\s+/i, "")
          .replace(/\s*\*\s*$/, "")
          .trim();
        return {
          raw: cleaned,
          display: normalizeTableName(cleaned),
        };
      })
      .filter((t) => Boolean(t.display));
    const existingTargets = targets.filter(
      (t) => !state.isCreatedTableRef(t.raw, inTxScope),
    );
    if (
      existingTargets.length > 0 &&
      !isRuleAllowed(allows, "BLOCKING_MAINTENANCE_OR_LOCK")
    ) {
      state.violations.push({
        rule: "BLOCKING_MAINTENANCE_OR_LOCK",
        line: stmt.startLine,
        filename: state.filename,
        message: `TRUNCATE on existing table(s) (${existingTargets.map((t) => t.display).join(", ")}) acquires ACCESS EXCLUSIVE lock and deletes all rows; add an explicit allow comment only after reviewing downtime impact.`,
      });
    }
    return true;
  }

  // 12. LOCK [TABLE]
  const lockMatch = LOCK_TABLE_RE.exec(text);
  if (lockMatch) {
    const rawBody = lockMatch[1];
    const maskedBody = maskQuotedIdentifiers(rawBody);
    const hasNowait = /\bNOWAIT\s*$/i.test(maskedBody);
    const modeMatch =
      /\bIN\s+(ACCESS\s+SHARE|ROW\s+SHARE|ROW\s+EXCLUSIVE|SHARE\s+UPDATE\s+EXCLUSIVE|SHARE\s+ROW\s+EXCLUSIVE|SHARE|EXCLUSIVE|ACCESS\s+EXCLUSIVE)\s+MODE\b/i.exec(
        maskedBody,
      );
    const lockMode = modeMatch
      ? modeMatch[1].replace(/\s+/g, " ").toUpperCase()
      : "ACCESS EXCLUSIVE";

    const tableSection = rawBody
      .replace(
        /\s+IN\s+(?:ACCESS\s+SHARE|ROW\s+SHARE|ROW\s+EXCLUSIVE|SHARE\s+UPDATE\s+EXCLUSIVE|SHARE\s+ROW\s+EXCLUSIVE|SHARE|EXCLUSIVE|ACCESS\s+EXCLUSIVE)\s+MODE\b[\s\S]*$/i,
        "",
      )
      .replace(/\s+NOWAIT\s*$/i, "")
      .trim();
    const lockTargets = splitTopLevelCommas(tableSection)
      .map((t) => {
        const cleaned = t
          .replace(/^\s*ONLY\s+/i, "")
          .replace(/\s*\*\s*$/, "")
          .trim();
        return {
          raw: cleaned,
          key: state.resolveTableKey(cleaned, inTxScope),
          display: normalizeTableName(cleaned),
        };
      })
      .filter((t) => Boolean(t.display));
    const existingLockTargets = lockTargets.filter(
      (t) => !state.isCreatedTableRef(t.raw, inTxScope),
    );
    const hasExistingTarget =
      lockTargets.length === 0 || existingLockTargets.length > 0;

    if (!inTxScope) {
      if (!isRuleAllowed(allows, "BLOCKING_MAINTENANCE_OR_LOCK")) {
        state.violations.push({
          rule: "BLOCKING_MAINTENANCE_OR_LOCK",
          line: stmt.startLine,
          filename: state.filename,
          message: `LOCK TABLE outside an explicit BEGIN transaction block fails in PostgreSQL (and would not hold a bounded lock cleanly).`,
        });
      }
    } else if (hasExistingTarget) {
      const writeBlockingModes = new Set([
        "SHARE",
        "SHARE ROW EXCLUSIVE",
        "EXCLUSIVE",
        "ACCESS EXCLUSIVE",
      ]);
      if (writeBlockingModes.has(lockMode)) {
        for (const t of existingLockTargets) {
          state.txStrongLockedTables.add(t.key);
        }
        if (!isRuleAllowed(allows, "BLOCKING_MAINTENANCE_OR_LOCK")) {
          state.violations.push({
            rule: "BLOCKING_MAINTENANCE_OR_LOCK",
            line: stmt.startLine,
            filename: state.filename,
            message: hasNowait
              ? `LOCK TABLE in ${lockMode} MODE NOWAIT still blocks concurrent traffic for the duration of the transaction once acquired; avoid or add an explicit allow comment.`
              : `LOCK TABLE in ${lockMode} MODE blocks concurrent traffic on existing table(s); avoid or add an explicit allow comment.`,
          });
        }
      } else if (lockMode !== "ACCESS SHARE" && !hasNowait) {
        state.maybeReportMissingLockTimeout(stmt, allows, inTxScope);
      }
    }
    return true;
  }

  return false;
}

/**
 * Handle `DROP TABLE` (`DESTRUCTIVE_DDL` + retiring created tables/indexes).
 *
 * @param {LintState} state
 * @param {ParsedStatement} stmt
 * @param {Array<{ rules: Set<string> | null, reason: string }>} allows
 * @param {boolean} inTxScope
 */
export function handleDropTableStatement(state, stmt, allows, inTxScope) {
  const dropTableMatch = DROP_TABLE_RE.exec(stmt.text);
  if (!dropTableMatch) return;
  const bodyWithoutTrailing = dropTableMatch[1]
    .replace(/\s+(?:CASCADE|RESTRICT)\s*$/i, "")
    .trim();
  const droppedTables = splitTopLevelCommas(bodyWithoutTrailing)
    .map((t) => ({
      raw: t,
      display: normalizeTableName(t),
    }))
    .filter((t) => Boolean(t.display));
  const nonLocalDropped = [];
  for (const t of droppedTables) {
    if (state.isCreatedTableRef(t.raw, inTxScope)) {
      state.retireCreatedTableRef(t.raw, inTxScope);
    } else {
      nonLocalDropped.push(t);
    }
  }
  if (nonLocalDropped.length > 0 && !isRuleAllowed(allows, "DESTRUCTIVE_DDL")) {
    state.violations.push({
      rule: "DESTRUCTIVE_DDL",
      line: stmt.startLine,
      filename: state.filename,
      message: `DROP TABLE on existing table(s) (${nonLocalDropped.map((t) => t.display).join(", ")}) is destructive; confirm expand-and-contract safety or add an explicit allow comment.`,
    });
  }
}
