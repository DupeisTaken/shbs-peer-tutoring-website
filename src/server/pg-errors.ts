/** Zero-dependency PostgreSQL / Prisma error-chain walker and SQLSTATE predicates.
 * Keep this module free of imports so low-level transaction, auth, audit, scheduling,
 * and email-locking leaves can all depend on it without introducing import cycles. */

export type DatabaseErrorWalkerOptions = {
  /** Maximum error-chain nesting depth to inspect (default: 10). */
  maxDepth?: number;
};

const DEFAULT_MAX_DEPTH = 10;

const PRISMA_ERROR_CODE_RE = /^P\d{4}$/;

const UNIQUE_CONSTRAINT_CODES = new Set(["P2002", "23505"]);
const SERIALIZATION_ERROR_CODES = new Set(["P2034", "40001"]);
const DEADLOCK_ERROR_CODES = new Set(["40P01"]);
const LOCK_NOT_AVAILABLE_CODES = new Set(["55P03"]);
const STATEMENT_TIMEOUT_CODES = new Set(["57014"]);
const TRANSACTION_TIMEOUT_CODES = new Set(["P2028"]);

/**
 * Walk a bounded, cycle-safe Prisma / PostgreSQL / driver-adapter error chain
 * (`cause`, `meta`, `driverAdapterError`) and return `true` as soon as `visitor`
 * matches a visited error object.
 */
export function walkErrorChain(
  error: unknown,
  visitor: (node: object) => boolean,
  options?: DatabaseErrorWalkerOptions,
): boolean {
  const rawMaxDepth = options?.maxDepth;
  const maxDepth =
    typeof rawMaxDepth === "number" && Number.isFinite(rawMaxDepth)
      ? rawMaxDepth
      : DEFAULT_MAX_DEPTH;
  const minVisitedDepth = new Map<object, number>();

  function visit(value: unknown, depth: number): boolean {
    if (depth > maxDepth || !value || typeof value !== "object") {
      return false;
    }
    const prevDepth = minVisitedDepth.get(value);
    if (prevDepth !== undefined && prevDepth <= depth) {
      return false;
    }
    minVisitedDepth.set(value, depth);
    if (prevDepth === undefined && visitor(value)) return true;

    const record = value as {
      cause?: unknown;
      meta?: unknown;
      driverAdapterError?: unknown;
    };
    return (
      visit(record.cause, depth + 1) ||
      visit(record.meta, depth + 1) ||
      visit(record.driverAdapterError, depth + 1)
    );
  }

  return visit(error, 0);
}

/**
 * Walk a Prisma / PostgreSQL error chain and return the first matching database
 * error code (`code` or PG SQLSTATE `originalCode`).
 *
 * When `codes` is provided, walking continues past unrelated wrapper codes (such
 * as a generic Prisma adapter code) until one of `codes` is found or the bounded
 * chain ends. Prisma `Pxxxx` codes match only `code`, never `originalCode`.
 */
export function findDatabaseErrorCode(
  error: unknown,
  codes?: ReadonlySet<string> | readonly string[],
  options?: DatabaseErrorWalkerOptions,
): string | null {
  const allowed =
    codes === undefined
      ? null
      : codes instanceof Set
        ? codes
        : new Set(codes);

  let found: string | null = null;
  walkErrorChain(
    error,
    (node) => {
      const record = node as { code?: unknown; originalCode?: unknown };
      if (typeof record.code === "string" && record.code.length > 0) {
        if (!allowed || allowed.has(record.code)) {
          found = record.code;
          return true;
        }
      }
      if (
        typeof record.originalCode === "string" &&
        record.originalCode.length > 0 &&
        !PRISMA_ERROR_CODE_RE.test(record.originalCode)
      ) {
        if (!allowed || allowed.has(record.originalCode)) {
          found = record.originalCode;
          return true;
        }
      }
      return false;
    },
    options,
  );
  return found;
}

/** Detect unique-constraint violations (Prisma `P2002` or PostgreSQL `23505`). */
export function isUniqueConstraintError(error: unknown): boolean {
  return findDatabaseErrorCode(error, UNIQUE_CONSTRAINT_CODES) !== null;
}

/** Detect serialization failures (Prisma `P2034` or PostgreSQL `40001`). */
export function isSerializationError(error: unknown): boolean {
  return findDatabaseErrorCode(error, SERIALIZATION_ERROR_CODES) !== null;
}

/** Detect PostgreSQL deadlock aborts (`40P01`). */
export function isDeadlockError(error: unknown): boolean {
  return findDatabaseErrorCode(error, DEADLOCK_ERROR_CODES) !== null;
}

/** Detect PostgreSQL `NOWAIT` / lock-not-available errors (`55P03`). */
export function isLockNotAvailableError(error: unknown): boolean {
  return findDatabaseErrorCode(error, LOCK_NOT_AVAILABLE_CODES) !== null;
}

/** Detect PostgreSQL statement-timeout / query-cancelled aborts (`57014`). */
export function isStatementTimeoutError(error: unknown): boolean {
  return findDatabaseErrorCode(error, STATEMENT_TIMEOUT_CODES) !== null;
}

/** Detect Prisma interactive-transaction timeout / unable-to-start errors (`P2028`). */
export function isTransactionTimeoutError(error: unknown): boolean {
  return findDatabaseErrorCode(error, TRANSACTION_TIMEOUT_CODES) !== null;
}
