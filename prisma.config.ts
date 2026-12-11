import "dotenv/config";
import { defineConfig } from "prisma/config";
import { utcDatabaseUrl } from "./src/server/database-url";

const SAFE_TIMEOUT_SETTING_RE =
  /^(lock_timeout|statement_timeout)=([0-9]+(?:ms|s|min|h|d)?)$/i;

/**
 * Extract allow-listed lock_timeout / statement_timeout options from a PGOPTIONS
 * string so Prisma 7's Rust schema-engine (tokio-postgres, which ignores the
 * PGOPTIONS env var) enforces bounded DDL timeouts via the connection URL.
 */
export function extractSafeMigrationPgOptions(
  rawOptions: string | undefined,
): string[] {
  if (!rawOptions?.trim()) return [];
  const tokens = rawOptions.trim().split(/\s+/);
  const safe: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    let assignment: string | undefined;
    if (token === "-c" && i + 1 < tokens.length) {
      assignment = tokens[++i];
    } else if (token?.startsWith("-c") && token.length > 2) {
      assignment = token.slice(2);
    } else if (token?.startsWith("--")) {
      assignment = token.slice(2);
    }
    if (!assignment) continue;
    const match = SAFE_TIMEOUT_SETTING_RE.exec(assignment);
    if (match?.[1] && match[2]) {
      safe.push(`-c ${match[1].toLowerCase()}=${match[2]}`);
    }
  }
  return safe;
}

/**
 * Build the Prisma CLI datasource URL by merging allow-listed timeout options
 * before `utcDatabaseUrl()` appends `-c timezone=UTC` last.
 */
export function prismaMigrationDatabaseUrl(
  connectionString: string,
  rawPgOptions: string | undefined = process.env.PRISMA_MIGRATE_PGOPTIONS ??
    process.env.PGOPTIONS,
): string {
  const safeOptions = extractSafeMigrationPgOptions(rawPgOptions);
  if (safeOptions.length === 0) {
    return utcDatabaseUrl(connectionString);
  }
  const url = new URL(connectionString);
  const existing = url.searchParams.get("options");
  url.searchParams.set(
    "options",
    [existing, ...safeOptions].filter(Boolean).join(" "),
  );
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
