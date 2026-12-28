#!/usr/bin/env node
/**
 * Migration safety linter for PostgreSQL 16 / Prisma SQL migrations.
 *
 * Usage:
 *   node scripts/check-migrations.mjs --base-ref <git-sha> [--allow-history-rewrite]
 *   node scripts/check-migrations.mjs --files <path1> [path2 ...]
 *
 * Escape hatch (line immediately above a statement, or explicit file-top directive):
 *   -- shbs-migration-allow: <reason>
 *   -- shbs-migration-allow[RULE_NAME]: <reason>
 *   -- shbs-migration-allow-file: <reason>
 *   -- shbs-migration-allow-file[RULE_NAME]: <reason>
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "./check-migrations/cli.mjs";

export { parseMigrationDiffNameStatus } from "./check-migrations/git-diff.mjs";
export {
  normalizeIdentPart,
  normalizeTableName,
} from "./check-migrations/identifiers.mjs";
export { lintMigrationSql } from "./check-migrations/linter.mjs";

const isMain =
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isMain) {
  main();
}
