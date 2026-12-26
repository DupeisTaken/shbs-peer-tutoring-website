import { vi } from "vitest";
import "dotenv/config";
import {
  SUPPORTED_ACCOUNT_ERROR_LOCALES,
  getAccountErrorsForLocale,
} from "~/server/i18n/account-error-catalog";
import { getAccountErrorRegistry } from "~/lib/account-error-message";
import {
  assertIsolatedTestDatabase,
  bindWorkerLeasedSlot,
  isRunScopedWorkerDatabasePathname,
  MISSING_POOL_CONTEXT_ERROR,
  parsePoolId,
  resolveAssignedWorkerTarget,
  type ProvidedTestDbPoolResult,
} from "./database-guard";
import { readProvidedTestDbPool } from "./db-pool-context";
import { acquireDbSlotLease } from "./db-pool-lease";

// Register all bundled locale error tables for synchronous unit/property tests.
// In production, only the active visitor locale is served via `/api/i18n/bundle/...`.
{
  const registry = getAccountErrorRegistry();
  for (const locale of SUPPORTED_ACCOUNT_ERROR_LOCALES) {
    const table = getAccountErrorsForLocale(locale);
    if (table) registry[locale] = table;
  }
}

const REJECTED_NON_TEST_DATABASE_URL =
  "postgresql://postgres:password@localhost:5432/shbs-peer-tutoring-website";

export function resolveIntegrationDbUrl(
  context: ProvidedTestDbPoolResult,
  rawPoolId: string | undefined,
  currentDatabaseUrl: string | undefined,
): string {
  if (context === "missing" || context === "outside-vitest") {
    throw new Error(MISSING_POOL_CONTEXT_ERROR);
  }
  if (context.mode === "pooled") {
    const { workerUrl } = resolveAssignedWorkerTarget(context, rawPoolId);
    assertIsolatedTestDatabase(workerUrl);
    return workerUrl;
  }
  const poolId = parsePoolId(rawPoolId);
  if (poolId !== null && poolId > 1) {
    throw new Error(
      `Refusing to run integration-db worker ${poolId} against a shared database without provisioned worker clones.`,
    );
  }
  if (currentDatabaseUrl) {
    try {
      const parsed = new URL(currentDatabaseUrl);
      if (isRunScopedWorkerDatabasePathname(parsed.pathname)) {
        throw new Error(
          `Refusing run-scoped worker clone database (${parsed.pathname}) in serial integration-db mode.`,
        );
      }
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("run-scoped worker clone")
      ) {
        throw error;
      }
    }
  }
  return currentDatabaseUrl ?? REJECTED_NON_TEST_DATABASE_URL;
}

// Provides env defaults before any module (env.js / db.ts) is imported by tests.
// Real values can be provided by the environment or local .env (e.g. DATABASE_URL in CI).
// The real client refuses operations on non-*_test targets without connecting, while
// unit tests that mock or never query the database still run without PostgreSQL.
process.env.SKIP_ENV_VALIDATION ??= "1";
process.env.AUTH_SECRET ??= "test-secret";

if (process.env.SHBS_VITEST_NO_DB === "1") {
  // Non-DB projects must fail closed even when CI exports a valid *_test DATABASE_URL.
  process.env.DATABASE_URL = REJECTED_NON_TEST_DATABASE_URL;
} else {
  const poolContext = readProvidedTestDbPool();
  if (
    poolContext !== "missing" &&
    poolContext !== "outside-vitest" &&
    poolContext.mode === "pooled" &&
    poolContext.leasePort !== undefined &&
    poolContext.leaseToken
  ) {
    const lease = await acquireDbSlotLease(
      poolContext.leasePort,
      poolContext.leaseToken,
    );
    const { workerUrl } = bindWorkerLeasedSlot(poolContext, lease.slotId);
    assertIsolatedTestDatabase(workerUrl);
    process.env.DATABASE_URL = workerUrl;
  } else {
    process.env.DATABASE_URL = resolveIntegrationDbUrl(
      poolContext,
      process.env.VITEST_POOL_ID,
      process.env.DATABASE_URL,
    );
  }
}

// Next enforces this boundary during builds; unit tests execute server modules outside RSC.
vi.mock("server-only", () => ({}));

// jsdom has no native top layer. Model only the open attribute for component
// tests; focused tests can override these methods and browser checks verify
// modality, inertness and native Escape behavior on the running application.
if (typeof HTMLDialogElement !== "undefined") {
  if (typeof HTMLDialogElement.prototype.showModal !== "function") {
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
      configurable: true,
      writable: true,
      value: function (this: HTMLDialogElement) {
        this.setAttribute("open", "");
      },
    });
  }
  if (typeof HTMLDialogElement.prototype.close !== "function") {
    Object.defineProperty(HTMLDialogElement.prototype, "close", {
      configurable: true,
      writable: true,
      value: function (this: HTMLDialogElement) {
        this.removeAttribute("open");
      },
    });
  }
}
