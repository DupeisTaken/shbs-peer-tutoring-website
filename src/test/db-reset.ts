import { db } from "~/server/db";
import { assertIsolatedTestDatabase } from "~/test/database-guard";

type RawSqlClient = Pick<typeof db, "$queryRaw" | "$executeRawUnsafe">;

let cachedPublicTables: Promise<readonly string[]> | null = null;

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

async function getPublicTables(client: RawSqlClient): Promise<readonly string[]> {
  cachedPublicTables ??= client
    .$queryRaw<{ tablename: string }[]>`
      SELECT tablename
      FROM pg_tables
      WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
      ORDER BY tablename
    `
    .then((rows) => rows.map((row) => row.tablename))
    .catch((error) => {
      cachedPublicTables = null;
      throw error;
    });
  return cachedPublicTables;
}

/**
 * Clears only non-empty `public` tables in the isolated test database using a
 * single server-side PL/pgSQL block, avoiding relfilenode churn across all ~166
 * empty Prisma tables on every `beforeEach`.
 *
 * Preserves exact trigger semantics: when `ProgramCalendarDay` is truncated,
 * `ProgramCalendarPolicyRevision` is included in the same `TRUNCATE` statement
 * so rows captured by its `BEFORE TRUNCATE` trigger are wiped atomically.
 */
export async function resetTestDatabase(
  client: RawSqlClient = db,
): Promise<void> {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  const tables = await getPublicTables(client);
  if (tables.length === 0) return;

  const hasCalendarPolicyRevision = tables.includes(
    "ProgramCalendarPolicyRevision",
  );
  const arrayLiteral = tables.map(sqlStringLiteral).join(",");

  // One PL/pgSQL round-trip: check EXISTS per table (0-block heap scan on empty
  // tables) and TRUNCATE ... CASCADE only the tables that actually hold rows.
  const block = `DO $reset$
DECLARE
  tbl text;
  has_row boolean;
  dirty text[] := ARRAY[]::text[];
  has_calendar_day boolean := false;
  has_policy_rev boolean := false;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[${arrayLiteral}] LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I)', tbl) INTO has_row;
    IF has_row THEN
      dirty := array_append(dirty, format('public.%I', tbl));
      IF tbl = 'ProgramCalendarDay' THEN has_calendar_day := true; END IF;
      IF tbl = 'ProgramCalendarPolicyRevision' THEN has_policy_rev := true; END IF;
    END IF;
  END LOOP;
  ${
    hasCalendarPolicyRevision
      ? `IF has_calendar_day AND NOT has_policy_rev THEN
    dirty := array_append(dirty, 'public.${quoteIdent("ProgramCalendarPolicyRevision").replaceAll("'", "''")}');
  END IF;`
      : ""
  }
  IF array_length(dirty, 1) > 0 THEN
    EXECUTE 'TRUNCATE TABLE ' || array_to_string(dirty, ', ') || ' CASCADE';
  END IF;
END
$reset$;`;

  await client.$executeRawUnsafe(block);
}

/** Test-only hook to clear the cached table list between unit tests. */
export function resetPublicTablesCacheForTest(): void {
  cachedPublicTables = null;
}
