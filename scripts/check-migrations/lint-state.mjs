import { isRuleAllowed } from "./directives.mjs";
import { canonicalObjectKey, parseTableRef } from "./identifiers.mjs";

/**
 * Deep-clone per-table CHECK NOT NULL constraint map for savepoint/rollback snapshots.
 * @param {Map<string, Map<string, { columnName: string, validated: boolean, addedInCurrentTx: boolean }>>} map
 */
function cloneCheckConstraintsMap(map) {
  const copy = new Map();
  for (const [table, inner] of map.entries()) {
    const innerCopy = new Map();
    for (const [cname, info] of inner.entries()) {
      innerCopy.set(cname, { ...info });
    }
    copy.set(table, innerCopy);
  }
  return copy;
}

/**
 * Deep-clone per-table added-in-tx constraint name sets for savepoint snapshots.
 * @param {Map<string, Set<string>>} map
 */
function cloneStringSetMap(map) {
  const copy = new Map();
  for (const [k, v] of map.entries()) {
    copy.set(k, new Set(v));
  }
  return copy;
}

/**
 * Deep-clone enum-values-added-in-tx map for savepoint snapshots.
 * @param {Map<string, { displayName: string, values: Set<string> }>} map
 */
function cloneEnumMap(map) {
  const copy = new Map();
  for (const [k, v] of map.entries()) {
    copy.set(k, { displayName: v.displayName, values: new Set(v.values) });
  }
  return copy;
}

/**
 * @typedef {{
 *   sessionHasLockTimeout: boolean,
 *   localHasLockTimeout: boolean | null,
 *   sessionDefaultSchema: string | null,
 *   localDefaultSchema: string | null | undefined,
 *   sessionPgTempFirst: boolean,
 *   localPgTempFirst: boolean | null,
 *   committedCreatedTables: Set<string>,
 *   txCreatedTables: Set<string>,
 *   committedCreatedTempTables: Set<string>,
 *   txCreatedTempTables: Set<string>,
 *   txOnCommitDropTempTables: Set<string>,
 *   committedCreatedIndexes: Map<string, string>,
 *   txCreatedIndexes: Map<string, string>,
 *   checkConstraintsByTable: Map<string, Map<string, { columnName: string, validated: boolean, addedInCurrentTx: boolean }>>,
 *   txAddedConstraintsByTable: Map<string, Set<string>>,
 *   txStrongLockedTables: Set<string>,
 *   txAddedEnums: Map<string, { displayName: string, values: Set<string> }>,
 * }} LintStateSnapshot
 */

/**
 * Create the mutable per-file migration lint state with snapshot/branch
 * merge helpers, transaction/savepoint helpers, and schema-aware object tracking.
 *
 * @param {string} filename
 * @param {number} statementCount
 */
export function createLintState(filename, statementCount) {
  const state = {
    filename,
    statementCount,
    /** @type {Array<{ rule: string, line: number, filename: string, message: string }>} */
    violations: [],

    inExplicitTx: false,
    sessionHasLockTimeout: false,
    /** @type {boolean | null} */
    localHasLockTimeout: null,
    reportedMissingLockTimeout: false,

    /** @type {string | null} */
    sessionDefaultSchema: "public",
    /** @type {string | null | undefined} */
    localDefaultSchema: undefined,
    sessionPgTempFirst: true,
    /** @type {boolean | null} */
    localPgTempFirst: null,

    /** @type {Set<string>} */
    committedCreatedTables: new Set(),
    /** @type {Set<string>} */
    txCreatedTables: new Set(),

    /** @type {Set<string>} */
    committedCreatedTempTables: new Set(),
    /** @type {Set<string>} */
    txCreatedTempTables: new Set(),
    /** @type {Set<string>} */
    txOnCommitDropTempTables: new Set(),

    /** @type {Map<string, string>} indexKey -> owner tableKey */
    committedCreatedIndexes: new Map(),
    /** @type {Map<string, string>} indexKey -> owner tableKey */
    txCreatedIndexes: new Map(),

    /** @type {Map<string, Map<string, { columnName: string, validated: boolean, addedInCurrentTx: boolean }>>} */
    checkConstraintsByTable: new Map(),
    unnamedCheckCounter: 0,

    /** @type {Map<string, Set<string>>} */
    txAddedConstraintsByTable: new Map(),

    /** @type {Set<string>} */
    txStrongLockedTables: new Set(),

    /** @type {Map<string, { displayName: string, values: Set<string> }>} */
    txAddedEnums: new Map(),

    /** @type {LintStateSnapshot | null} */
    txStartSnapshot: null,

    /** @type {Array<{ name: string, snap: LintStateSnapshot }>} */
    savepointStack: [],

    captureSnapshot,
    restoreSnapshot,
    mergeCurrentIntoBranchSummary,
    promoteTxObjectsOnCommit,
    retireCreatedTableRef,
    retireCreatedIndexRef,
    renameCreatedTableRef,
    renameCreatedIndexRef,
    getCurrentDefaultSchema,
    isCreatedTableRef,
    resolveTableKey,
    resolveTableSchema,
    isCreatedIndexRef,
    maybeReportMissingLockTimeout,
  };

  /** @returns {LintStateSnapshot} */
  function captureSnapshot() {
    return {
      sessionHasLockTimeout: state.sessionHasLockTimeout,
      localHasLockTimeout: state.localHasLockTimeout,
      sessionDefaultSchema: state.sessionDefaultSchema,
      localDefaultSchema: state.localDefaultSchema,
      sessionPgTempFirst: state.sessionPgTempFirst,
      localPgTempFirst: state.localPgTempFirst,
      committedCreatedTables: new Set(state.committedCreatedTables),
      txCreatedTables: new Set(state.txCreatedTables),
      committedCreatedTempTables: new Set(state.committedCreatedTempTables),
      txCreatedTempTables: new Set(state.txCreatedTempTables),
      txOnCommitDropTempTables: new Set(state.txOnCommitDropTempTables),
      committedCreatedIndexes: new Map(state.committedCreatedIndexes),
      txCreatedIndexes: new Map(state.txCreatedIndexes),
      checkConstraintsByTable: cloneCheckConstraintsMap(
        state.checkConstraintsByTable,
      ),
      txAddedConstraintsByTable: cloneStringSetMap(
        state.txAddedConstraintsByTable,
      ),
      txStrongLockedTables: new Set(state.txStrongLockedTables),
      txAddedEnums: cloneEnumMap(state.txAddedEnums),
    };
  }

  /**
   * @param {LintStateSnapshot} snap
   */
  function restoreSnapshot(snap) {
    state.sessionHasLockTimeout = snap.sessionHasLockTimeout;
    state.localHasLockTimeout = snap.localHasLockTimeout;
    state.sessionDefaultSchema = snap.sessionDefaultSchema;
    state.localDefaultSchema = snap.localDefaultSchema;
    state.sessionPgTempFirst = snap.sessionPgTempFirst;
    state.localPgTempFirst = snap.localPgTempFirst;
    state.committedCreatedTables = new Set(snap.committedCreatedTables);
    state.txCreatedTables = new Set(snap.txCreatedTables);
    state.committedCreatedTempTables = new Set(snap.committedCreatedTempTables);
    state.txCreatedTempTables = new Set(snap.txCreatedTempTables);
    state.txOnCommitDropTempTables = new Set(snap.txOnCommitDropTempTables);
    state.committedCreatedIndexes = new Map(snap.committedCreatedIndexes);
    state.txCreatedIndexes = new Map(snap.txCreatedIndexes);
    state.checkConstraintsByTable = cloneCheckConstraintsMap(
      snap.checkConstraintsByTable,
    );
    state.txAddedConstraintsByTable = cloneStringSetMap(
      snap.txAddedConstraintsByTable,
    );
    state.txStrongLockedTables = new Set(snap.txStrongLockedTables);
    state.txAddedEnums = cloneEnumMap(snap.txAddedEnums);
  }

  /**
   * Conservatively merge the current branch state into `merged` (initialized to
   * the pre-conditional baseline):
   * - Positive guarantees (lock_timeout, created tables/temp tables/indexes,
   *   validated CHECK constraints, known schema/pg_temp precedence) are
   *   INTERSECTED so a conditional branch can never establish an unconditional
   *   exemption for code after the branch.
   * - Negative hazards (cleared lock_timeout, unknown schema, dropped tables/
   *   indexes, ON COMMIT DROP, strong locks, added constraints, added enum
   *   values) are UNIONED / propagated conservatively.
   *
   * @param {ReturnType<typeof captureSnapshot>} merged
   */
  function mergeCurrentIntoBranchSummary(merged) {
    const branchEffectiveLock =
      state.localHasLockTimeout !== null
        ? state.localHasLockTimeout
        : state.sessionHasLockTimeout;
    merged.sessionHasLockTimeout =
      merged.sessionHasLockTimeout && state.sessionHasLockTimeout;
    if (state.localHasLockTimeout === false) {
      merged.localHasLockTimeout = false;
    } else if (!branchEffectiveLock && merged.localHasLockTimeout === true) {
      merged.localHasLockTimeout = false;
    } else if (
      merged.localHasLockTimeout === null ||
      state.localHasLockTimeout === null
    ) {
      merged.localHasLockTimeout =
        merged.localHasLockTimeout === false ? false : null;
    }

    if (state.sessionDefaultSchema !== merged.sessionDefaultSchema) {
      merged.sessionDefaultSchema = null;
    }
    if (state.localDefaultSchema !== merged.localDefaultSchema) {
      merged.localDefaultSchema = null;
    }
    const branchEffectivePgTempFirst =
      state.localPgTempFirst !== null
        ? state.localPgTempFirst
        : state.sessionPgTempFirst;
    merged.sessionPgTempFirst =
      merged.sessionPgTempFirst && state.sessionPgTempFirst;
    if (state.localPgTempFirst === false) {
      merged.localPgTempFirst = false;
    } else if (
      !branchEffectivePgTempFirst &&
      merged.localPgTempFirst === true
    ) {
      merged.localPgTempFirst = false;
    } else if (
      merged.localPgTempFirst === null ||
      state.localPgTempFirst === null
    ) {
      merged.localPgTempFirst =
        merged.localPgTempFirst === false ? false : null;
    }

    for (const key of [...merged.committedCreatedTables]) {
      if (!state.committedCreatedTables.has(key)) {
        merged.committedCreatedTables.delete(key);
      }
    }
    for (const key of [...merged.txCreatedTables]) {
      if (!state.txCreatedTables.has(key)) {
        merged.txCreatedTables.delete(key);
      }
    }
    for (const name of [...merged.committedCreatedTempTables]) {
      if (!state.committedCreatedTempTables.has(name)) {
        merged.committedCreatedTempTables.delete(name);
      }
    }
    for (const name of [...merged.txCreatedTempTables]) {
      if (!state.txCreatedTempTables.has(name)) {
        merged.txCreatedTempTables.delete(name);
      }
    }
    for (const name of state.txOnCommitDropTempTables) {
      merged.txOnCommitDropTempTables.add(name);
    }
    for (const idxKey of [...merged.committedCreatedIndexes.keys()]) {
      if (!state.committedCreatedIndexes.has(idxKey)) {
        merged.committedCreatedIndexes.delete(idxKey);
      }
    }
    for (const idxKey of [...merged.txCreatedIndexes.keys()]) {
      if (!state.txCreatedIndexes.has(idxKey)) {
        merged.txCreatedIndexes.delete(idxKey);
      }
    }

    for (const [tblKey, mergedChecks] of merged.checkConstraintsByTable) {
      const curChecks = state.checkConstraintsByTable.get(tblKey);
      if (!curChecks) {
        merged.checkConstraintsByTable.delete(tblKey);
        continue;
      }
      for (const [cname, minfo] of [...mergedChecks.entries()]) {
        const cinfo = curChecks.get(cname);
        if (!cinfo) {
          mergedChecks.delete(cname);
        } else {
          minfo.validated = minfo.validated && cinfo.validated;
          minfo.addedInCurrentTx =
            minfo.addedInCurrentTx || cinfo.addedInCurrentTx;
        }
      }
    }

    for (const [tblKey, cset] of state.txAddedConstraintsByTable) {
      let target = merged.txAddedConstraintsByTable.get(tblKey);
      if (!target) {
        target = new Set();
        merged.txAddedConstraintsByTable.set(tblKey, target);
      }
      for (const cname of cset) target.add(cname);
    }
    for (const tblKey of state.txStrongLockedTables) {
      merged.txStrongLockedTables.add(tblKey);
    }
    for (const [ekey, eentry] of state.txAddedEnums) {
      let target = merged.txAddedEnums.get(ekey);
      if (!target) {
        target = { displayName: eentry.displayName, values: new Set() };
        merged.txAddedEnums.set(ekey, target);
      }
      for (const val of eentry.values) target.values.add(val);
    }
  }

  /**
   * Retire all created indexes owned by `tableKey` from both tx and committed maps.
   * @param {string} tableKey
   */
  function retireIndexesForTable(tableKey) {
    for (const [idxKey, ownerTableKey] of [...state.txCreatedIndexes.entries()]) {
      if (ownerTableKey === tableKey) state.txCreatedIndexes.delete(idxKey);
    }
    for (const [idxKey, ownerTableKey] of [
      ...state.committedCreatedIndexes.entries(),
    ]) {
      if (ownerTableKey === tableKey) {
        state.committedCreatedIndexes.delete(idxKey);
      }
    }
  }

  /**
   * Commit transaction-scoped created tables/temp tables/indexes, dropping any
   * `ON COMMIT DROP` temp tables and their dependent indexes.
   */
  function promoteTxObjectsOnCommit() {
    for (const t of state.txCreatedTables) state.committedCreatedTables.add(t);
    for (const t of state.txCreatedTempTables) {
      if (state.txOnCommitDropTempTables.has(t)) {
        state.committedCreatedTempTables.delete(t);
        retireIndexesForTable(`pg_temp\0${t}`);
      } else {
        state.committedCreatedTempTables.add(t);
      }
    }
    for (const t of state.txOnCommitDropTempTables) {
      state.committedCreatedTempTables.delete(t);
      retireIndexesForTable(`pg_temp\0${t}`);
    }
    for (const [idxKey, ownerTableKey] of state.txCreatedIndexes.entries()) {
      const isDroppedOnCommit =
        ownerTableKey.startsWith("pg_temp\0") &&
        state.txOnCommitDropTempTables.has(
          ownerTableKey.slice("pg_temp\0".length),
        );
      if (!isDroppedOnCommit) {
        state.committedCreatedIndexes.set(idxKey, ownerTableKey);
      }
    }
    for (const tableMap of state.checkConstraintsByTable.values()) {
      for (const info of tableMap.values()) {
        info.addedInCurrentTx = false;
      }
    }
    state.txCreatedTables = new Set();
    state.txCreatedTempTables = new Set();
    state.txOnCommitDropTempTables = new Set();
    state.txCreatedIndexes = new Map();
    state.txAddedConstraintsByTable = new Map();
    state.txStrongLockedTables = new Set();
    state.txAddedEnums = new Map();
  }

  /**
   * Retire a dropped created table (and its dependent indexes and check metadata)
   * following PostgreSQL schema/pg_temp resolution order.
   * @param {string} rawIdent
   * @param {boolean} [inTxScope]
   */
  function retireCreatedTableRef(rawIdent, inTxScope = state.inExplicitTx) {
    const ref = parseTableRef(rawIdent);
    if (!ref.name) return;
    if (ref.isQualified) {
      if (ref.explicitSchema === "pg_temp") {
        state.txCreatedTempTables.delete(ref.name);
        state.committedCreatedTempTables.delete(ref.name);
        state.txOnCommitDropTempTables.delete(ref.name);
        const key = `pg_temp\0${ref.name}`;
        retireIndexesForTable(key);
        state.checkConstraintsByTable.delete(key);
        state.txAddedConstraintsByTable.delete(key);
      } else {
        const key = `${ref.explicitSchema}\0${ref.name}`;
        state.txCreatedTables.delete(key);
        state.committedCreatedTables.delete(key);
        retireIndexesForTable(key);
        state.checkConstraintsByTable.delete(key);
        state.txAddedConstraintsByTable.delete(key);
      }
      return;
    }
    if (isPgTempFirst(inTxScope) && hasCreatedTempTable(ref.name)) {
      state.txCreatedTempTables.delete(ref.name);
      state.committedCreatedTempTables.delete(ref.name);
      state.txOnCommitDropTempTables.delete(ref.name);
      const key = `pg_temp\0${ref.name}`;
      retireIndexesForTable(key);
      state.checkConstraintsByTable.delete(key);
      state.txAddedConstraintsByTable.delete(key);
      return;
    }
    const defSchema = getCurrentDefaultSchema(inTxScope);
    if (defSchema !== null) {
      const key = `${defSchema}\0${ref.name}`;
      state.txCreatedTables.delete(key);
      state.committedCreatedTables.delete(key);
      retireIndexesForTable(key);
      state.checkConstraintsByTable.delete(key);
      state.txAddedConstraintsByTable.delete(key);
    }
  }

  /**
   * Retire a dropped created index following PostgreSQL resolution order.
   * @param {string} rawIdent
   * @param {boolean} [inTxScope]
   */
  function retireCreatedIndexRef(rawIdent, inTxScope = state.inExplicitTx) {
    const ref = parseTableRef(rawIdent);
    if (!ref.name) return;
    if (ref.isQualified) {
      const key = `${ref.explicitSchema}\0${ref.name}`;
      state.txCreatedIndexes.delete(key);
      state.committedCreatedIndexes.delete(key);
      return;
    }
    if (isPgTempFirst(inTxScope)) {
      const tempKey = `pg_temp\0${ref.name}`;
      if (
        state.txCreatedIndexes.has(tempKey) ||
        state.committedCreatedIndexes.has(tempKey)
      ) {
        state.txCreatedIndexes.delete(tempKey);
        state.committedCreatedIndexes.delete(tempKey);
        return;
      }
    }
    const defSchema = getCurrentDefaultSchema(inTxScope);
    if (defSchema !== null) {
      const key = `${defSchema}\0${ref.name}`;
      state.txCreatedIndexes.delete(key);
      state.committedCreatedIndexes.delete(key);
    }
  }

  /**
   * Rename a tracked created table (and update dependent index ownership and
   * check constraint metadata) so the old name is no longer exempted.
   * @param {string} rawOldIdent
   * @param {string} newName
   * @param {boolean} inTxScope
   */
  function renameCreatedTableRef(rawOldIdent, newName, inTxScope) {
    const ref = parseTableRef(rawOldIdent);
    if (!ref.name || !newName) return;
    const isTempTarget =
      (ref.isQualified &&
        (ref.explicitSchema === "pg_temp" ||
          /^pg_temp_\d+$/.test(ref.explicitSchema))) ||
      (!ref.isQualified &&
        isPgTempFirst(inTxScope) &&
        hasCreatedTempTable(ref.name));
    if (isTempTarget) {
      const oldKey = `pg_temp\0${ref.name}`;
      const newKey = `pg_temp\0${newName}`;
      if (state.txCreatedTempTables.delete(ref.name)) {
        state.txCreatedTempTables.add(newName);
      }
      if (state.committedCreatedTempTables.delete(ref.name)) {
        state.committedCreatedTempTables.add(newName);
      }
      if (state.txOnCommitDropTempTables.delete(ref.name)) {
        state.txOnCommitDropTempTables.add(newName);
      }
      for (const [idxKey, owner] of state.txCreatedIndexes.entries()) {
        if (owner === oldKey) state.txCreatedIndexes.set(idxKey, newKey);
      }
      for (const [idxKey, owner] of state.committedCreatedIndexes.entries()) {
        if (owner === oldKey) state.committedCreatedIndexes.set(idxKey, newKey);
      }
      if (state.checkConstraintsByTable.has(oldKey)) {
        state.checkConstraintsByTable.set(
          newKey,
          state.checkConstraintsByTable.get(oldKey),
        );
        state.checkConstraintsByTable.delete(oldKey);
      }
      if (state.txAddedConstraintsByTable.has(oldKey)) {
        state.txAddedConstraintsByTable.set(
          newKey,
          state.txAddedConstraintsByTable.get(oldKey),
        );
        state.txAddedConstraintsByTable.delete(oldKey);
      }
      return;
    }
    const schema = ref.isQualified
      ? ref.explicitSchema
      : getCurrentDefaultSchema(inTxScope);
    if (schema === null) return;
    const oldKey = `${schema}\0${ref.name}`;
    const newKey = `${schema}\0${newName}`;
    if (state.txCreatedTables.delete(oldKey)) state.txCreatedTables.add(newKey);
    if (state.committedCreatedTables.delete(oldKey)) {
      state.committedCreatedTables.add(newKey);
    }
    for (const [idxKey, owner] of state.txCreatedIndexes.entries()) {
      if (owner === oldKey) state.txCreatedIndexes.set(idxKey, newKey);
    }
    for (const [idxKey, owner] of state.committedCreatedIndexes.entries()) {
      if (owner === oldKey) state.committedCreatedIndexes.set(idxKey, newKey);
    }
    if (state.checkConstraintsByTable.has(oldKey)) {
      state.checkConstraintsByTable.set(
        newKey,
        state.checkConstraintsByTable.get(oldKey),
      );
      state.checkConstraintsByTable.delete(oldKey);
    }
    if (state.txAddedConstraintsByTable.has(oldKey)) {
      state.txAddedConstraintsByTable.set(
        newKey,
        state.txAddedConstraintsByTable.get(oldKey),
      );
      state.txAddedConstraintsByTable.delete(oldKey);
    }
  }

  /**
   * Rename a tracked created index so the old name is no longer exempted.
   * @param {string} rawOldIdent
   * @param {string} newName
   * @param {boolean} inTxScope
   */
  function renameCreatedIndexRef(rawOldIdent, newName, inTxScope) {
    const ref = parseTableRef(rawOldIdent);
    if (!ref.name || !newName) return;
    const moveKey = (oldKey, newKey) => {
      if (state.txCreatedIndexes.has(oldKey)) {
        state.txCreatedIndexes.set(newKey, state.txCreatedIndexes.get(oldKey));
        state.txCreatedIndexes.delete(oldKey);
      }
      if (state.committedCreatedIndexes.has(oldKey)) {
        state.committedCreatedIndexes.set(
          newKey,
          state.committedCreatedIndexes.get(oldKey),
        );
        state.committedCreatedIndexes.delete(oldKey);
      }
    };
    if (ref.isQualified) {
      moveKey(
        `${ref.explicitSchema}\0${ref.name}`,
        `${ref.explicitSchema}\0${newName}`,
      );
      return;
    }
    if (isPgTempFirst(inTxScope)) {
      const tempOld = `pg_temp\0${ref.name}`;
      if (
        state.txCreatedIndexes.has(tempOld) ||
        state.committedCreatedIndexes.has(tempOld)
      ) {
        moveKey(tempOld, `pg_temp\0${newName}`);
        return;
      }
    }
    const defSchema = getCurrentDefaultSchema(inTxScope);
    if (defSchema !== null) {
      moveKey(`${defSchema}\0${ref.name}`, `${defSchema}\0${newName}`);
    }
  }

  function getCurrentDefaultSchema(inTxScope = state.inExplicitTx) {
    return inTxScope && state.localDefaultSchema !== undefined
      ? state.localDefaultSchema
      : state.sessionDefaultSchema;
  }

  function isPgTempFirst(inTxScope = state.inExplicitTx) {
    return inTxScope && state.localPgTempFirst !== null
      ? state.localPgTempFirst
      : state.sessionPgTempFirst;
  }

  function hasCreatedTempTable(tempName) {
    return (
      state.committedCreatedTempTables.has(tempName) ||
      state.txCreatedTempTables.has(tempName)
    );
  }

  function hasCreatedPermanentTable(tableKey) {
    return (
      state.committedCreatedTables.has(tableKey) ||
      state.txCreatedTables.has(tableKey)
    );
  }

  function isCreatedTableRef(rawIdent, inTxScope = state.inExplicitTx) {
    const ref = parseTableRef(rawIdent);
    if (!ref.name) return false;
    if (ref.isQualified) {
      if (ref.explicitSchema === "pg_temp") {
        return hasCreatedTempTable(ref.name);
      }
      return hasCreatedPermanentTable(`${ref.explicitSchema}\0${ref.name}`);
    }
    if (isPgTempFirst(inTxScope) && hasCreatedTempTable(ref.name)) {
      return true;
    }
    const defSchema = getCurrentDefaultSchema(inTxScope);
    if (defSchema === null) return false;
    return hasCreatedPermanentTable(`${defSchema}\0${ref.name}`);
  }

  function resolveTableKey(rawIdent, inTxScope = state.inExplicitTx) {
    const ref = parseTableRef(rawIdent);
    if (ref.isQualified) {
      return `${ref.explicitSchema}\0${ref.name}`;
    }
    if (isPgTempFirst(inTxScope) && hasCreatedTempTable(ref.name)) {
      return `pg_temp\0${ref.name}`;
    }
    const defSchema = getCurrentDefaultSchema(inTxScope);
    return canonicalObjectKey(rawIdent, defSchema ?? "\0unqualified");
  }

  function resolveTableSchema(rawIdent, inTxScope = state.inExplicitTx) {
    const ref = parseTableRef(rawIdent);
    if (ref.isQualified) return ref.explicitSchema;
    if (isPgTempFirst(inTxScope) && hasCreatedTempTable(ref.name)) {
      return "pg_temp";
    }
    return getCurrentDefaultSchema(inTxScope);
  }

  function isCreatedIndexRef(rawIdent, inTxScope = state.inExplicitTx) {
    const ref = parseTableRef(rawIdent);
    if (!ref.name) return false;
    if (ref.isQualified) {
      const key = `${ref.explicitSchema}\0${ref.name}`;
      return (
        state.committedCreatedIndexes.has(key) ||
        state.txCreatedIndexes.has(key)
      );
    }
    if (isPgTempFirst(inTxScope)) {
      const tempKey = `pg_temp\0${ref.name}`;
      if (
        state.committedCreatedIndexes.has(tempKey) ||
        state.txCreatedIndexes.has(tempKey)
      ) {
        return true;
      }
    }
    const defSchema = getCurrentDefaultSchema(inTxScope);
    if (defSchema === null) return false;
    const key = `${defSchema}\0${ref.name}`;
    return (
      state.committedCreatedIndexes.has(key) || state.txCreatedIndexes.has(key)
    );
  }

  function hasEffectiveLockTimeout(inTxScope = state.inExplicitTx) {
    return inTxScope && state.localHasLockTimeout !== null
      ? state.localHasLockTimeout
      : state.sessionHasLockTimeout;
  }

  /**
   * @param {{ startLine: number }} stmt
   * @param {Array<{ rules: Set<string> | null, reason: string }>} allows
   * @param {boolean} inTxScope
   * @param {string | null} [detail]
   */
  function maybeReportMissingLockTimeout(
    stmt,
    allows,
    inTxScope,
    detail = null,
  ) {
    if (
      !hasEffectiveLockTimeout(inTxScope) &&
      !state.reportedMissingLockTimeout &&
      !isRuleAllowed(allows, "MISSING_LOCK_TIMEOUT")
    ) {
      state.reportedMissingLockTimeout = true;
      state.violations.push({
        rule: "MISSING_LOCK_TIMEOUT",
        line: stmt.startLine,
        filename: state.filename,
        message:
          detail ??
          "DDL statement appears without an active positive `SET lock_timeout` (or `SET LOCAL lock_timeout` inside an explicit `BEGIN` transaction) in this migration.",
      });
    }
  }

  return state;
}
