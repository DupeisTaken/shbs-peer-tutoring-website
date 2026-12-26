import "dotenv/config";
import { defineConfig } from "prisma/config";
import { utcDatabaseUrl } from "./src/server/database-url";

const ALLOWED_MIGRATION_TIMEOUT_KEYS = new Set([
  "lock_timeout",
  "statement_timeout",
  "idle_in_transaction_session_timeout",
]);

const TIMEOUT_UNIT_MS: Record<string, number> = {
  "": 1,
  ms: 1,
  s: 1_000,
  min: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** Maximum allowed migration timeout (1 hour in milliseconds). */
export const MAX_MIGRATION_TIMEOUT_MS = 3_600_000;

const POSITIVE_TIMEOUT_LITERAL_RE = /^([0-9]+)(ms|s|min|h|d)?$/i;
const APPLICATION_NAME_RE = /^[A-Za-z0-9_.-]{1,63}$/;

/**
 * Validate a PostgreSQL duration/integer timeout literal as strictly positive
 * and bounded within `(0, MAX_MIGRATION_TIMEOUT_MS]`.
 */
function parsePositiveBoundedTimeout(rawValue: string): string | undefined {
  const match = POSITIVE_TIMEOUT_LITERAL_RE.exec(rawValue);
  if (!match?.[1]) return undefined;
  const amount = Number(match[1]);
  const unit = (match[2] ?? "").toLowerCase();
  const multiplier = TIMEOUT_UNIT_MS[unit];
  if (!multiplier || !Number.isSafeInteger(amount) || amount <= 0) {
    return undefined;
  }
  const ms = amount * multiplier;
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > MAX_MIGRATION_TIMEOUT_MS) {
    return undefined;
  }
  return `${amount}${unit}`;
}

/**
 * Iterate over `-c key=val`, `-ckey=val`, and `--key=val` assignments in a
 * PGOPTIONS string.
 */
function parsePgOptionAssignments(
  rawOptions: string | null | undefined,
): Array<{ key: string; value: string }> {
  if (!rawOptions?.trim()) return [];
  const tokens = rawOptions.trim().split(/\s+/);
  const assignments: Array<{ key: string; value: string }> = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    let assignment: string | undefined;
    if (token === "-c" && i + 1 < tokens.length) {
      assignment = tokens[++i];
    } else if (token?.startsWith("-c") && token.length > 2) {
      assignment = token.slice(2);
    } else if (token?.startsWith("--") && token.length > 2) {
      assignment = token.slice(2);
    }
    if (!assignment) continue;
    const eqIdx = assignment.indexOf("=");
    if (eqIdx <= 0) continue;
    assignments.push({
      key: assignment.slice(0, eqIdx).toLowerCase(),
      value: assignment.slice(eqIdx + 1),
    });
  }
  return assignments;
}

/**
 * Extract allow-listed, strictly positive bounded timeout options
 * (`lock_timeout`, `statement_timeout`, `idle_in_transaction_session_timeout`)
 * from a PGOPTIONS string so Prisma 7's Rust schema-engine (tokio-postgres,
 * which ignores the PGOPTIONS env var) enforces bounded DDL timeouts via the
 * connection URL. Duplicate keys keep the last valid value.
 */
export function extractSafeMigrationPgOptions(
  rawOptions: string | undefined,
): string[] {
  const deduped = new Map<string, string>();
  for (const { key, value } of parsePgOptionAssignments(rawOptions)) {
    if (!ALLOWED_MIGRATION_TIMEOUT_KEYS.has(key)) continue;
    const validated = parsePositiveBoundedTimeout(value);
    if (!validated) continue;
    deduped.set(key, validated);
  }
  return [...deduped.entries()].map(([key, value]) => `-c ${key}=${value}`);
}

/**
 * Validate an optional `PRISMA_MIGRATE_APPLICATION_NAME` identifier.
 */
export function sanitizeMigrationApplicationName(
  rawName: string | undefined,
): string | undefined {
  const trimmed = rawName?.trim();
  if (!trimmed || !APPLICATION_NAME_RE.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Build the Prisma CLI datasource URL by merging allow-listed timeout options
 * and an optional `application_name` (when not already configured in the URL
 * or its existing `options`) before `utcDatabaseUrl()` appends
 * `-c timezone=UTC` last.
 */
export function prismaMigrationDatabaseUrl(
  connectionString: string,
  rawPgOptions: string | undefined = process.env.PRISMA_MIGRATE_PGOPTIONS ??
    process.env.PGOPTIONS,
  rawApplicationName: string | undefined = process.env
    .PRISMA_MIGRATE_APPLICATION_NAME,
): string {
  const safeOptions = extractSafeMigrationPgOptions(rawPgOptions);
  const appName = sanitizeMigrationApplicationName(rawApplicationName);
  const url = new URL(connectionString);
  const existingOptions = url.searchParams.get("options");

  if (safeOptions.length > 0) {
    url.searchParams.set(
      "options",
      [existingOptions, ...safeOptions].filter(Boolean).join(" "),
    );
  }

  const hasExistingAppNameParam = Boolean(
    url.searchParams.get("application_name")?.trim(),
  );
  const hasExistingAppNameOption = parsePgOptionAssignments(
    existingOptions,
  ).some(({ key }) => key === "application_name");

  if (appName && !hasExistingAppNameParam && !hasExistingAppNameOption) {
    url.searchParams.set("application_name", appName);
  }

  return utcDatabaseUrl(url.toString());
}

// Prisma 7 reads CLI config from here (the package.json `prisma` block is no longer supported) and
// no longer auto-loads `.env`, so we load it for migrate/generate/seed/studio.
export default defineConfig({
  schema: "prisma/schema.prisma",
  // Required for migrate/studio/introspection now that the URL isn't in the schema.
  datasource: {
    // Migration defaults/backfills must agree with the application's UTC writes,
    // and bounded lock/statement timeouts propagate to Prisma's schema-engine.
    url: process.env.DATABASE_URL
      ? prismaMigrationDatabaseUrl(process.env.DATABASE_URL)
      : undefined,
  },
  migrations: {
    seed: "tsx --conditions=react-server prisma/seed.ts",
  },
});
