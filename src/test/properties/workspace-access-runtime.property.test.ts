import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import * as fc from "fast-check";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { Prisma } from "../../../generated/prisma";
import type { Quarter } from "~/lib/period";
import { portalAccess } from "~/lib/portal-access";
import {
  resolveLandingHeroCtas,
  resolveSignedInLink,
  resolveSignedInLandingLinks,
  type SignedInLandingAccount,
  type SignedInLandingLinkLabels,
} from "~/lib/signed-in-landing-links";
import { translationAccess } from "~/lib/translation-access";
import {
  resolveWorkspaceNavigation,
  type WorkspaceArea,
  type WorkspaceNavAccount,
  type WorkspaceNavLabels,
} from "~/lib/workspace-navigation";
import {
  getDashboardTriage,
  getNavQueueCounts,
} from "~/server/admin/queue-counts";
import { releasePairingsInOrder } from "~/server/ordered-pairing-release";
import {
  aggregateSessionBlocksSql,
  serviceHoursSummary,
  type ServiceHoursScope,
} from "~/server/service-hours-summary";
import {
  readSchedulePollFingerprint,
  type SchedulePollFingerprintInput,
} from "~/server/session-planning/poll-fingerprint";
import {
  isSerializationOrSnapshotConflict,
  safeErrorMeta,
} from "~/server/transactions";
import {
  boundedDateArb,
  ianaTimeZoneArb,
  PROP_RUNS,
  prototypeKeyArb,
  safeIdArb,
  schoolYearArb,
  yearMonthArb,
} from "./helpers";

const REPO_ROOT = resolve(process.cwd());
const SRC_ROOT = resolve(REPO_ROOT, "src");

const QUARTERS: readonly Quarter[] = ["Q1", "Q2", "Q3", "Q4"];
const ROLES = [
  "HEAD",
  "ADMIN",
  "COORDINATOR",
  "VIEWER",
  "TUTOR",
  "STUDENT",
  "CREW",
] as const;
const WORKSPACE_AREAS: readonly WorkspaceArea[] = [
  "management",
  "tutor",
  "tutee",
  "crew",
  "translations",
  "home",
  "help",
];

const NAV_LABELS: WorkspaceNavLabels = {
  management: "Management",
  viewer: "Program Overview",
  tutor: "Tutor Workspace",
  tutee: "Tutee Workspace",
  crew: "Patrol",
  translations: "Translations",
  programHome: "Program Home",
  helpCenter: "Help Center",
};

const LANDING_LABELS: SignedInLandingLinkLabels = {
  enterTutor: "Enter Tutor",
  enterTutee: "Enter Tutee",
  enterCrew: "Enter Crew",
  enterAdmin: "Enter Management",
  enterOverview: "Enter Program Overview",
  enterTranslations: "Enter Translations",
};

function listNonTestSourceFiles(rootDir: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else if (
        /\.(?:ts|tsx)$/.test(entry) &&
        !/\.test\.(?:ts|tsx)$/.test(entry)
      ) {
        files.push(full);
      }
    }
  };
  walk(rootDir);
  return files.sort();
}

type ParsedPrismaSchema = {
  /** Maps PostgreSQL table name -> set of real scalar/enum/FK PostgreSQL column names. */
  tables: Map<string, Set<string>>;
  /** Maps PostgreSQL enum type name -> set of enum members. */
  enums: Map<string, Set<string>>;
};

function parsePrismaSchema(schemaPath: string): ParsedPrismaSchema {
  const source = readFileSync(schemaPath, "utf8");
  const modelNames = new Set<string>();
  const rawModels: { name: string; body: string }[] = [];
  for (const match of source.matchAll(
    /^[ \t]*model\s+(\w+)\s*\{([\s\S]*?)^[ \t]*\}/gm,
  )) {
    modelNames.add(match[1]!);
    rawModels.push({ name: match[1]!, body: match[2]! });
  }

  const enums = new Map<string, Set<string>>();
  for (const match of source.matchAll(
    /^[ \t]*enum\s+(\w+)\s*\{([\s\S]*?)^[ \t]*\}/gm,
  )) {
    const rawName = match[1]!;
    const body = match[2]!;
    const mapped = /@@map\(\s*"([^"]+)"\s*\)/.exec(body)?.[1] ?? rawName;
    const values = new Set<string>();
    for (const line of body.split(/\r?\n/)) {
      const cleaned = line.replace(/\/\/.*$/, "").trim();
      if (!cleaned || cleaned.startsWith("@")) continue;
      const member = /^(\w+)/.exec(cleaned)?.[1];
      if (member) {
        const mappedMember = /@map\(\s*"([^"]+)"\s*\)/.exec(cleaned)?.[1];
        values.add(mappedMember ?? member);
      }
    }
    enums.set(mapped, values);
  }

  const tables = new Map<string, Set<string>>();
  for (const { name, body } of rawModels) {
    const tableName = /@@map\(\s*"([^"]+)"\s*\)/.exec(body)?.[1] ?? name;
    const columns = new Set<string>();
    for (const line of body.split(/\r?\n/)) {
      const cleaned = line.replace(/\/\/.*$/, "").trim();
      if (!cleaned || cleaned.startsWith("@")) continue;
      const fieldMatch = /^(\w+)\s+([^\s]+)/.exec(cleaned);
      if (!fieldMatch) continue;
      const fieldName = fieldMatch[1]!;
      const rawType = fieldMatch[2]!.replace(/[?[\]]+$/g, "");
      // Relation fields reference another Prisma model and are not SQL columns.
      if (modelNames.has(rawType)) continue;
      const colName = /@map\(\s*"([^"]+)"\s*\)/.exec(cleaned)?.[1] ?? fieldName;
      columns.add(colName);
    }
    tables.set(tableName, columns);
  }

  return { tables, enums };
}

const SQL_KEYWORDS = new Set([
  "ON",
  "WHERE",
  "SET",
  "LEFT",
  "RIGHT",
  "INNER",
  "OUTER",
  "CROSS",
  "FULL",
  "JOIN",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "SELECT",
  "FROM",
  "GROUP",
  "ORDER",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "FOR",
  "RETURNING",
  "USING",
  "VALUES",
  "AND",
  "OR",
  "AS",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "CASE",
  "IN",
  "IS",
  "NOT",
  "NULL",
  "TRUE",
  "FALSE",
  "DISTINCT",
  "LATERAL",
  "ONLY",
  "SHARE",
  "UPDATE",
  "NO",
  "KEY",
  "NOWAIT",
  "SKIP",
  "LOCKED",
  "NATURAL",
  "CONFLICT",
  "DO",
  "NOTHING",
]);

const PG_SYSTEM_COLUMNS = new Set([
  "ctid",
  "xmin",
  "xmax",
  "cmin",
  "cmax",
  "tableoid",
]);

function stripSqlCommentsAndStrings(sql: string): string {
  // Single-pass lexer so `--` or `/*` inside a single-quoted string literal
  // never eats the closing quote and masks subsequent SQL.
  return sql.replace(/'(?:''|[^'])*'|--[^\r\n]*|\/\*[\s\S]*?\*\//g, (match) =>
    match.startsWith("'") ? "''" : " ",
  );
}

/**
 * Neutralizes balanced `EXTRACT(... FROM ...)`, `TRIM(... FROM ...)`,
 * `SUBSTRING(... FROM ...)`, and `OVERLAY(...)` expressions (including nested
 * parentheses) so their internal `FROM` keyword is never misread as a table clause.
 */
function neutralizeSqlFromFunctions(sql: string): string {
  let out = sql.replace(/\bIS\s+(?:NOT\s+)?DISTINCT\s+FROM\b/gi, " __DIST__ ");
  const fnRe = /\b(?:EXTRACT|TRIM|SUBSTRING|OVERLAY)\s*\(/gi;
  for (;;) {
    fnRe.lastIndex = 0;
    const match = fnRe.exec(out);
    if (!match) break;
    const openIdx = match.index + match[0].length - 1;
    let depth = 1;
    let i = openIdx + 1;
    while (i < out.length && depth > 0) {
      if (out[i] === "(") depth += 1;
      else if (out[i] === ")") depth -= 1;
      i += 1;
    }
    if (depth !== 0) break;
    out = `${out.slice(0, match.index)} __FN_EXPR__ ${out.slice(i)}`;
  }
  return out;
}

/**
 * Splits a SQL string at parenthesis depth 0 on statement semicolons (`;`) and
 * set-operation boundaries (`UNION [ALL]`, `INTERSECT [ALL]`, `EXCEPT [ALL]`)
 * so each branch owns its own FROM scope and its own direct child subqueries.
 */
function splitSqlTopLevelBranches(sql: string): string[] {
  const branches: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "(") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      if (depth > 0) depth -= 1;
      i += 1;
      continue;
    }
    if (depth === 0) {
      if (ch === ";") {
        branches.push(sql.slice(start, i));
        start = i + 1;
        i += 1;
        continue;
      }
      if (i === 0 || !/\w/.test(sql[i - 1]!)) {
        const setOp = /^(?:UNION|INTERSECT|EXCEPT)(?:\s+ALL)?\b/i.exec(
          sql.slice(i),
        );
        if (setOp) {
          branches.push(sql.slice(start, i));
          i += setOp[0].length;
          start = i;
          continue;
        }
      }
    }
    i += 1;
  }
  branches.push(sql.slice(start));
  return branches.filter((b) => b.trim().length > 0);
}

type SqlBranchNode = {
  /** Text of this branch with direct child subqueries replaced by a placeholder comment. */
  sql: string;
  children: SqlBranchNode[][];
};

/**
 * Parses a SQL query into branch-scoped trees so each UNION/statement branch
 * validates its own FROM/JOIN aliases and passes ONLY its own aliases down to
 * its correlated child subqueries.
 */
function parseSqlBranches(sql: string): SqlBranchNode[] {
  return splitSqlTopLevelBranches(sql).map((branchSql) => {
    const children: SqlBranchNode[][] = [];
    let text = "";
    let i = 0;
    while (i < branchSql.length) {
      if (branchSql[i] === "(") {
        let depth = 1;
        let j = i + 1;
        while (j < branchSql.length && depth > 0) {
          if (branchSql[j] === "(") depth += 1;
          else if (branchSql[j] === ")") depth -= 1;
          j += 1;
        }
        if (depth === 0) {
          const inner = branchSql.slice(i + 1, j - 1);
          if (/^\s*(?:SELECT|WITH|UPDATE|INSERT|DELETE)\b/i.test(inner)) {
            children.push(parseSqlBranches(inner));
            text += "(/*validated*/)";
            i = j;
            continue;
          }
        }
      }
      text += branchSql[i];
      i += 1;
    }
    return { sql: text, children };
  });
}

/**
 * Validates all quoted table references, enum casts, aliased base-table column
 * references (including correlated outer aliases and PG unquoted lowercasing),
 * multi-table `LOCK TABLE` lists, and single-table unaliased columns in a
 * PostgreSQL query fragment against `prisma/schema.prisma`.
 */
function validateRawSqlAgainstSchema(
  rawSql: string,
  schema: ParsedPrismaSchema,
  label: string,
): string[] {
  const errors: string[] = [];
  const cleaned = neutralizeSqlFromFunctions(
    stripSqlCommentsAndStrings(rawSql),
  );

  // 1. Validate every quoted PostgreSQL enum/type cast (`::"Enum"`, `::public."Enum"`, `CAST(... AS "Enum")`).
  for (const match of cleaned.matchAll(
    /(?:::\s*(?:(?:"?public"?\.)?)|\bCAST\s*\([^)]*\bAS\s+(?:(?:"?public"?\.)?))"([A-Za-z_][A-Za-z0-9_]*)"/gi,
  )) {
    const typeName = match[1]!;
    if (!schema.enums.has(typeName) && !schema.tables.has(typeName)) {
      errors.push(`${label}: unknown enum/type cast "${typeName}"`);
    }
  }

  // 2. Recursively validate each branch, propagating only that branch's aliases
  // into its own correlated child subqueries.
  const validateBranch = (
    node: SqlBranchNode,
    outerAliases: ReadonlyMap<string, Set<string>>,
  ) => {
    const branch = node.sql;

    // Handle `LOCK [TABLE] [ONLY] "A", "B", ...` statements anywhere in the query.
    if (/^\s*LOCK\s+(?:TABLE\s+)?(?:ONLY\s+)?"/i.test(branch)) {
      const lockBody = branch
        .replace(/^\s*LOCK\s+(?:TABLE\s+)?(?:ONLY\s+)?/i, "")
        .replace(/\bIN\s+[A-Z\s]+MODE\b[\s\S]*$/i, "");
      for (const m of lockBody.matchAll(/(?:"?public"?\.)?"([^"]+)"/gi)) {
        if (!schema.tables.has(m[1]!)) {
          errors.push(`${label}: unknown locked table "${m[1]}"`);
        }
      }
      return;
    }

    const localAliases = new Map<string, Set<string>>();
    const shadowedNonTableAliases = new Set<string>();
    const boundTables = new Set<string>();

    // Track CTE/derived-table aliases (`FROM cte_name c`) so they shadow any outer table alias.
    for (const match of branch.matchAll(
      /\b(?:FROM|JOIN)\s+(?:ONLY\s+)?([a-z_][a-z0-9_]*)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?/gi,
    )) {
      const sourceName = match[1]!;
      if (SQL_KEYWORDS.has(sourceName.toUpperCase())) continue;
      if (sourceName.toLowerCase() === "public") continue;
      const rawAlias = match[2];
      if (rawAlias && !SQL_KEYWORDS.has(rawAlias.toUpperCase())) {
        shadowedNonTableAliases.add(rawAlias);
      }
    }

    // Match FROM/JOIN/UPDATE/INTO/USING [ONLY] [public.]"Table" [AS] alias
    for (const match of branch.matchAll(
      /\b(?:FROM|JOIN|UPDATE|INTO|USING)\s+(?:ONLY\s+)?(?:"?public"?\.)?"([A-Za-z_][A-Za-z0-9_]*)"(?:\s+(?:AS\s+)?(?:"([A-Za-z_][A-Za-z0-9_]*)"|([A-Za-z_][A-Za-z0-9_]*)))?/gi,
    )) {
      const tableName = match[1]!;
      if (!schema.tables.has(tableName)) {
        errors.push(`${label}: unknown table "${tableName}"`);
        continue;
      }
      boundTables.add(tableName);
      const rawAlias = match[2] ?? match[3];
      if (rawAlias && !SQL_KEYWORDS.has(rawAlias.toUpperCase())) {
        let bound = localAliases.get(rawAlias);
        if (!bound) {
          bound = new Set<string>();
          localAliases.set(rawAlias, bound);
        }
        bound.add(tableName);
      }
    }

    // Inner aliases shadow outer aliases; outer aliases stay visible for correlated references.
    const effectiveAliases = new Map<string, Set<string>>(outerAliases);
    for (const alias of shadowedNonTableAliases) {
      effectiveAliases.delete(alias);
    }
    for (const [k, v] of localAliases) {
      effectiveAliases.set(k, v);
    }

    // Validate explicit quoted table-qualified `"Table"."Column"` or `"Table".col`.
    // PostgreSQL folds unquoted identifiers to lowercase!
    for (const match of branch.matchAll(
      /"([A-Za-z_][A-Za-z0-9_]*)"\.(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))(?!\s*\()/g,
    )) {
      const tableName = match[1]!;
      const col = match[2] ?? match[3]!.toLowerCase();
      if (PG_SYSTEM_COLUMNS.has(col)) continue;
      const tableCols = schema.tables.get(tableName);
      if (tableCols && !tableCols.has(col)) {
        errors.push(`${label}: column "${tableName}"."${col}" does not exist`);
      }
    }

    // Validate alias."Column" and alias.col against bound Prisma table columns.
    // Unquoted alias.col is lowercased per PostgreSQL identifier folding,
    // catching missing quotes around camelCase Prisma columns (e.g. `s.tutorId`).
    for (const match of branch.matchAll(
      /(?<![.\w"])([A-Za-z_][A-Za-z0-9_]*)\.(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))(?!\s*\()/g,
    )) {
      const alias = match[1]!;
      const col = match[2] ?? match[3]!.toLowerCase();
      if (PG_SYSTEM_COLUMNS.has(col)) continue;
      const tables = effectiveAliases.get(alias);
      if (!tables) continue;
      const valid = [...tables].some((table) =>
        schema.tables.get(table)?.has(col),
      );
      if (!valid) {
        errors.push(
          `${label}: column ${alias}.${col} does not exist on ${[...tables].join(", ")}`,
        );
      }
    }

    // For single-table scopes without JOINs or CTE/derived-table FROM sources
    // (such as the 11 unaliased management queue-count subqueries on /admin SSR),
    // validate unaliased quoted column identifiers against that table's columns.
    const hasJoin = /\bJOIN\b/i.test(branch);
    const hasUnquotedFrom = /\bFROM\s+(?:ONLY\s+)?(?!(?:"?public"?\.)?")/i.test(
      branch,
    );
    const hasWithClause = /\bWITH\b/i.test(branch);
    if (
      boundTables.size === 1 &&
      !hasJoin &&
      !hasUnquotedFrom &&
      !hasWithClause
    ) {
      const [singleTable] = boundTables;
      const declaredAliases = new Set<string>();
      for (const m of branch.matchAll(/\bAS\s+"([^"]+)"/gi)) {
        declaredAliases.add(m[1]!);
      }
      const stripped = branch
        .replace(/\bAS\s+"[^"]+"/gi, " ")
        .replace(/::\s*(?:"?public"?\.)?"[^"]+"/gi, " ")
        .replace(
          /\b(?:FROM|UPDATE|INTO|USING)\s+(?:ONLY\s+)?(?:"?public"?\.)?"[^"]+"/gi,
          " ",
        )
        .replace(
          /"[A-Za-z_][A-Za-z0-9_]*"\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)/g,
          " ",
        )
        .replace(/(?<![.\w])[A-Za-z_][A-Za-z0-9_]*\."[^"]+"/g, " ");
      for (const match of stripped.matchAll(/"([^"]+)"/g)) {
        const col = match[1]!;
        if (declaredAliases.has(col) || PG_SYSTEM_COLUMNS.has(col)) continue;
        if (!schema.tables.get(singleTable!)?.has(col)) {
          errors.push(
            `${label}: unaliased column "${col}" does not exist on "${singleTable}"`,
          );
        }
      }
    }

    for (const childBranches of node.children) {
      for (const childBranch of childBranches) {
        validateBranch(childBranch, effectiveAliases);
      }
    }
  };

  for (const topBranch of parseSqlBranches(cleaned)) {
    validateBranch(topBranch, new Map());
  }
  return errors;
}

function templateToSqlText(template: ts.TemplateLiteral): string {
  if (ts.isNoSubstitutionTemplateLiteral(template)) {
    return template.text;
  }
  let text = template.head.text;
  for (const span of template.templateSpans) {
    text += ` __PARAM__ ${span.literal.text}`;
  }
  return text;
}

const PRISMA_SCHEMA = parsePrismaSchema(
  resolve(REPO_ROOT, "prisma/schema.prisma"),
);

describe("Cluster 1: Cross-chunk Prisma runtime & flat Prisma.Sql composition invariants (#1241)", () => {
  const scopeArb: fc.Arbitrary<ServiceHoursScope> = fc.oneof(
    yearMonthArb.map((month) => ({ month })),
    fc
      .tuple(schoolYearArb, fc.subarray([...QUARTERS]))
      .map(([schoolYear, quarters]) => ({
        schoolYear,
        quarter: { in: quarters },
      })),
  );

  it("aggregateSessionBlocksSql always passes pre-composed flat, schema-valid Prisma.Sql queries with zero nested Sql values across arbitrary scopes", async () => {
    const SqlCtor = Prisma.empty.constructor;
    await fc.assert(
      fc.asyncProperty(scopeArb, async (scope) => {
        const captured: Prisma.Sql[] = [];
        const fakeDb = {
          $queryRaw: vi.fn(async (query: unknown) => {
            // Must never use tagged-template invocation when composing dynamic fragments.
            expect(Array.isArray(query)).toBe(false);
            expect(query).toBeInstanceOf(SqlCtor);
            const sql = query as Prisma.Sql;
            expect(sql.strings.length).toBe(sql.values.length + 1);
            for (const value of sql.values) {
              expect(value).not.toBeInstanceOf(SqlCtor);
              if (
                value !== null &&
                typeof value === "object" &&
                !Array.isArray(value)
              ) {
                expect("strings" in value && "values" in value).toBe(false);
              }
            }
            captured.push(sql);
            return [];
          }),
        };

        await aggregateSessionBlocksSql(fakeDb as never, scope);
        expect(captured).toHaveLength(2);
        for (const q of captured) {
          // Validate the composed SQL string itself against prisma/schema.prisma.
          expect(
            validateRawSqlAgainstSchema(
              q.sql,
              PRISMA_SCHEMA,
              "aggregateSessionBlocksSql",
            ),
          ).toEqual([]);
          if ("month" in scope) {
            expect(q.sql).toContain("s.month = ?");
            expect(q.values).toEqual([scope.month]);
          } else if (scope.quarter.in.length > 0) {
            expect(q.sql).toContain('s."schoolYear" = ?');
            expect(q.sql).toContain('s.quarter = ANY(?::"Quarter"[])');
            expect(q.values).toEqual([scope.schoolYear, scope.quarter.in]);
          } else {
            expect(q.sql).toContain("WHERE FALSE");
            expect(q.values).toEqual([]);
          }
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("Prisma.sql / Prisma.join always flatten same-realm fragments to depth 0 while foreign-realm Sql objects remain unflattened (proving externalization necessity)", () => {
    const SqlCtor = Prisma.empty.constructor;
    class ForeignSql {
      readonly strings: readonly string[];
      readonly values: readonly unknown[];
      constructor(strings: readonly string[], values: readonly unknown[]) {
        this.strings = strings;
        this.values = values;
      }
    }

    const scalarArb = fc.oneof(
      safeIdArb(1, 16),
      fc.integer({ min: -1000, max: 1000 }),
      fc.boolean(),
    );

    fc.assert(
      fc.property(
        fc.array(scalarArb, { minLength: 1, maxLength: 8 }),
        scalarArb,
        (clauseVals, tailVal) => {
          const conditions = clauseVals.map((v, idx) =>
            idx % 2 === 0
              ? Prisma.sql`c."id" = ${v}`
              : Prisma.sql`c."email" <> ${v}`,
          );
          const composed = Prisma.sql`SELECT 1 FROM "User" c WHERE ${Prisma.join(conditions, " AND ")} LIMIT ${tailVal}`;

          expect(composed).toBeInstanceOf(SqlCtor);
          expect(composed.strings.length).toBe(composed.values.length + 1);
          expect(composed.values).toEqual([...clauseVals, tailVal]);
          for (const val of composed.values) {
            expect(val).not.toBeInstanceOf(SqlCtor);
            if (
              val !== null &&
              typeof val === "object" &&
              !Array.isArray(val)
            ) {
              expect("strings" in val && "values" in val).toBe(false);
            }
          }

          // Contrast: a Sql object constructed in a duplicate bundle/realm fails
          // `instanceof Sql` and leaks unflattened into `values` (causing PG 22P02).
          const foreign = new ForeignSql(["s.month = ", ""], [clauseVals[0]]);
          const broken = Prisma.sql`SELECT 1 WHERE ${foreign}`;
          expect(broken.values).toHaveLength(1);
          expect(broken.values[0]).toBe(foreign);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("serviceHoursSummary SQL aggregation path matches ORM fallback across arbitrary tutors, merged session blocks, attendance rows, and adjustments", async () => {
    const tutorArb = fc.record({
      id: safeIdArb(2, 12),
      englishName: fc.constantFrom("Alice", "Bob", "Carol", "David", "Eve"),
      status: fc.constantFrom("ACTIVE", "GRADUATED", "ARCHIVED"),
    });
    const attendanceStatusArb = fc.constantFrom(
      "PRESENT",
      "EXCUSED_ABSENT",
      "UNEXCUSED_ABSENT",
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(tutorArb, { minLength: 1, maxLength: 6 }),
        fc.array(
          fc.record({
            id: safeIdArb(3, 12),
            tutorIdx: fc.integer({ min: 0, max: 5 }),
            mergeRootOffset: fc.option(fc.integer({ min: 0, max: 3 }), {
              nil: null,
            }),
            shCount: fc.integer({ min: 0, max: 8 }).map((n) => n * 0.5),
            tutees: fc.array(
              fc.record({
                tuteeId: fc.constantFrom("st-1", "st-2", "st-3", "st-4"),
                status: attendanceStatusArb,
              }),
              { minLength: 0, maxLength: 4 },
            ),
          }),
          { minLength: 0, maxLength: 12 },
        ),
        fc.array(
          fc.record({
            tutorIdx: fc.integer({ min: 0, max: 5 }),
            type: fc.constantFrom("EXTRA", "PUNISHMENT"),
            amount: fc.integer({ min: 0, max: 6 }).map((n) => n * 0.5),
          }),
          { minLength: 0, maxLength: 8 },
        ),
        scopeArb,
        async (rawTutors, rawSessions, rawAdjustments, scope) => {
          // Deduplicate tutor IDs and sort deterministically as Prisma orderBy does.
          const tutors = [
            ...new Map(rawTutors.map((t) => [t.id, t])).values(),
          ].sort(
            (a, b) =>
              a.englishName.localeCompare(b.englishName) ||
              a.id.localeCompare(b.id),
          );

          // Construct flat merge-group roots (no 2-hop chains; zero-padded IDs keep
          // codepoint tie-break deterministic across siblings).
          const resolvedSessions: {
            id: string;
            tutorId: string;
            mergeGroupId: string | null;
            shCount: number;
            tutees: { tuteeId: string; status: string }[];
          }[] = [];
          for (let idx = 0; idx < rawSessions.length; idx++) {
            const s = rawSessions[idx]!;
            const id = `sess-${String(idx).padStart(2, "0")}-${s.id}`;
            const tutorId = tutors[s.tutorIdx % tutors.length]!.id;
            const targetIdx =
              s.mergeRootOffset !== null && idx > 0
                ? s.mergeRootOffset % idx
                : null;
            const candidate =
              targetIdx !== null &&
              resolvedSessions[targetIdx]!.tutorId === tutorId
                ? resolvedSessions[targetIdx]!
                : null;
            const rootId = candidate
              ? (candidate.mergeGroupId ?? candidate.id)
              : null;
            resolvedSessions.push({
              id,
              tutorId,
              mergeGroupId: rootId,
              shCount: s.shCount,
              tutees: s.tutees,
            });
          }

          // Deduplicate (sessionId, tuteeId) as PostgreSQL unique constraint enforces.
          const attendanceRows = resolvedSessions.flatMap((s) => {
            const seen = new Set<string>();
            return s.tutees
              .filter((t) => {
                if (seen.has(t.tuteeId)) return false;
                seen.add(t.tuteeId);
                return true;
              })
              .map((t) => ({
                tuteeId: t.tuteeId,
                status: t.status,
                session: { id: s.id, mergeGroupId: s.mergeGroupId },
              }));
          });

          // Group adjustments by (tutorId, type) as Prisma groupBy does.
          const adjMap = new Map<
            string,
            {
              tutorId: string;
              type: string;
              _sum: { amount: number };
              _count: { _all: number };
            }
          >();
          for (const adj of rawAdjustments) {
            const tutorId = tutors[adj.tutorIdx % tutors.length]!.id;
            const key = `${tutorId}:${adj.type}`;
            const cur = adjMap.get(key) ?? {
              tutorId,
              type: adj.type,
              _sum: { amount: 0 },
              _count: { _all: 0 },
            };
            cur._sum.amount += adj.amount;
            cur._count._all += 1;
            adjMap.set(key, cur);
          }
          const adjRows = [...adjMap.values()];

          const isEmptyScope =
            "quarter" in scope && scope.quarter.in.length === 0;
          const activeSessions = isEmptyScope ? [] : resolvedSessions;
          const activeAttendance = isEmptyScope ? [] : attendanceRows;

          const sqlSessionAgg = (() => {
            const byTutor = new Map<
              string,
              { blocks: Set<string>; earned: number }
            >();
            for (const s of activeSessions) {
              const cur = byTutor.get(s.tutorId) ?? {
                blocks: new Set<string>(),
                earned: 0,
              };
              cur.blocks.add(s.mergeGroupId ?? s.id);
              cur.earned += s.shCount;
              byTutor.set(s.tutorId, cur);
            }
            return [...byTutor.entries()].map(([tutorId, v]) => ({
              tutorId,
              sessions: v.blocks.size,
              earned: v.earned,
            }));
          })();

          const sqlAttendanceAgg = (() => {
            const sorted = [...activeAttendance].sort((a, b) => {
              const bkA = a.session.mergeGroupId ?? a.session.id;
              const bkB = b.session.mergeGroupId ?? b.session.id;
              if (bkA !== bkB) return bkA < bkB ? -1 : 1;
              if (a.tuteeId !== b.tuteeId)
                return a.tuteeId < b.tuteeId ? -1 : 1;
              const primaryA =
                a.session.mergeGroupId === null ||
                a.session.mergeGroupId === a.session.id
                  ? 1
                  : 0;
              const primaryB =
                b.session.mergeGroupId === null ||
                b.session.mergeGroupId === b.session.id
                  ? 1
                  : 0;
              if (primaryB !== primaryA) return primaryB - primaryA;
              return a.session.id < b.session.id
                ? -1
                : a.session.id > b.session.id
                  ? 1
                  : 0;
            });
            const dedup: { tuteeId: string; status: string }[] = [];
            const seen = new Set<string>();
            for (const row of sorted) {
              const key = `${row.session.mergeGroupId ?? row.session.id}:${row.tuteeId}`;
              if (seen.has(key)) continue;
              seen.add(key);
              dedup.push({ tuteeId: row.tuteeId, status: row.status });
            }
            const distinctTutees = new Set(dedup.map((d) => d.tuteeId)).size;
            const byStatus = new Map<string, number>();
            for (const d of dedup) {
              byStatus.set(d.status, (byStatus.get(d.status) ?? 0) + 1);
            }
            return [...byStatus.entries()].map(([status, count]) => ({
              status,
              count,
              distinctTutees,
            }));
          })();

          const sqlDb = {
            tutor: { findMany: vi.fn(async () => tutors) },
            session: { findMany: vi.fn(async () => activeSessions) },
            sessionTutee: { findMany: vi.fn(async () => activeAttendance) },
            serviceHourAdjustment: { groupBy: vi.fn(async () => adjRows) },
            $queryRaw: vi
              .fn()
              .mockResolvedValueOnce(sqlSessionAgg)
              .mockResolvedValueOnce(sqlAttendanceAgg),
          };
          const fallbackDb = {
            tutor: { findMany: vi.fn(async () => tutors) },
            session: { findMany: vi.fn(async () => activeSessions) },
            sessionTutee: { findMany: vi.fn(async () => activeAttendance) },
            serviceHourAdjustment: { groupBy: vi.fn(async () => adjRows) },
          };

          const [sqlResult, fallbackResult] = await Promise.all([
            serviceHoursSummary(sqlDb as never, scope),
            serviceHoursSummary(fallbackDb as never, scope),
          ]);

          // Prove the SQL path actually executed and never silently fell back to ORM scans.
          expect(sqlDb.$queryRaw).toHaveBeenCalledTimes(2);
          expect(sqlDb.session.findMany).not.toHaveBeenCalled();
          expect(sqlDb.sessionTutee.findMany).not.toHaveBeenCalled();

          expect(sqlResult).toEqual(fallbackResult);
          expect(sqlResult.rows.map((r) => r.tutorId)).toEqual(
            tutors.map((t) => t.id),
          );
          for (const row of sqlResult.rows) {
            expect(row.total).toBeCloseTo(
              row.earned - row.punishments + row.extras,
              9,
            );
          }
          expect(sqlResult.totals.total).toBeCloseTo(
            sqlResult.totals.earned -
              sqlResult.totals.punishments +
              sqlResult.totals.extras,
            9,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("enforces repo-wide cross-chunk Prisma safety: zero tagged-template Prisma.Sql interpolations (including helpers/aliases/reassignments), zero instanceof Prisma.*, and externalized runtime utils", () => {
    const files = listNonTestSourceFiles(SRC_ROOT);
    const taggedSqlViolations: string[] = [];
    const instanceofPrismaViolations: string[] = [];

    for (const file of files) {
      const content = readFileSync(file, "utf8");
      const hasRaw =
        content.includes("$queryRaw") || content.includes("$executeRaw");
      const hasInstanceof = content.includes("instanceof");
      if (!hasRaw && !hasInstanceof) continue;

      const sf = ts.createSourceFile(
        file,
        content,
        ts.ScriptTarget.Latest,
        true,
        file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      const rel = relative(REPO_ROOT, file).replace(/\\/g, "/");

      // Track imported Prisma namespace aliases and imported PrismaClient*Error aliases.
      const prismaNamespaces = new Set<string>(["Prisma"]);
      const directSqlHelpers = new Set<string>();
      const prismaErrorAliases = new Set<string>();

      const collectImports = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && node.importClause?.namedBindings) {
          const bindings = node.importClause.namedBindings;
          if (ts.isNamedImports(bindings)) {
            for (const spec of bindings.elements) {
              const orig = spec.propertyName?.text ?? spec.name.text;
              const local = spec.name.text;
              if (orig === "Prisma") prismaNamespaces.add(local);
              if (/^PrismaClient\w*Error$/.test(orig) || orig === "Sql") {
                prismaErrorAliases.add(local);
              }
            }
          }
        } else if (
          ts.isVariableDeclaration(node) &&
          ts.isObjectBindingPattern(node.name) &&
          node.initializer &&
          ts.isIdentifier(node.initializer) &&
          prismaNamespaces.has(node.initializer.text)
        ) {
          for (const el of node.name.elements) {
            const orig =
              el.propertyName && ts.isIdentifier(el.propertyName)
                ? el.propertyName.text
                : ts.isIdentifier(el.name)
                  ? el.name.text
                  : null;
            if (
              orig &&
              ["sql", "join", "raw", "empty"].includes(orig) &&
              ts.isIdentifier(el.name)
            ) {
              directSqlHelpers.add(el.name.text);
            }
          }
        }
        ts.forEachChild(node, collectImports);
      };
      collectImports(sf);

      const isDirectPrismaSqlExpr = (node: ts.Node): boolean => {
        if (ts.isTaggedTemplateExpression(node)) {
          if (
            ts.isPropertyAccessExpression(node.tag) &&
            ts.isIdentifier(node.tag.expression) &&
            prismaNamespaces.has(node.tag.expression.text) &&
            node.tag.name.text === "sql"
          ) {
            return true;
          }
          if (
            ts.isIdentifier(node.tag) &&
            directSqlHelpers.has(node.tag.text)
          ) {
            return true;
          }
        }
        if (ts.isCallExpression(node)) {
          if (
            ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            prismaNamespaces.has(node.expression.expression.text) &&
            ["sql", "join", "raw", "empty"].includes(node.expression.name.text)
          ) {
            return true;
          }
          if (
            ts.isIdentifier(node.expression) &&
            directSqlHelpers.has(node.expression.text)
          ) {
            return true;
          }
        }
        if (
          ts.isPropertyAccessExpression(node) &&
          ts.isIdentifier(node.expression) &&
          prismaNamespaces.has(node.expression.text) &&
          node.name.text === "empty"
        ) {
          return true;
        }
        if (ts.isIdentifier(node) && directSqlHelpers.has(node.text)) {
          return true;
        }
        return false;
      };

      const isRawQueryExecution = (node: ts.Node): boolean => {
        if (ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node)) {
          const target = ts.isCallExpression(node)
            ? node.expression
            : ts.isExpressionWithTypeArguments(node.tag)
              ? node.tag.expression
              : node.tag;
          return (
            ts.isPropertyAccessExpression(target) &&
            (target.name.text === "$queryRaw" ||
              target.name.text === "$executeRaw")
          );
        }
        return false;
      };

      // Check whether an expression directly produces a Prisma.Sql value (ignoring
      // `$queryRaw(Prisma.sql`...`)` calls, which execute SQL and return rows).
      const exprProducesSql = (
        expr: ts.Expression,
        knownSqlSymbols: ReadonlySet<string>,
      ): boolean => {
        if (isRawQueryExecution(expr)) return false;
        if (ts.isAwaitExpression(expr)) return false;
        if (isDirectPrismaSqlExpr(expr)) return true;
        if (ts.isParenthesizedExpression(expr))
          return exprProducesSql(expr.expression, knownSqlSymbols);
        if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr))
          return exprProducesSql(expr.expression, knownSqlSymbols);
        if (ts.isConditionalExpression(expr)) {
          return (
            exprProducesSql(expr.whenTrue, knownSqlSymbols) ||
            exprProducesSql(expr.whenFalse, knownSqlSymbols)
          );
        }
        if (ts.isIdentifier(expr) && knownSqlSymbols.has(expr.text)) {
          return true;
        }
        if (ts.isCallExpression(expr)) {
          if (
            ts.isIdentifier(expr.expression) &&
            knownSqlSymbols.has(expr.expression.text)
          ) {
            return true;
          }
        }
        if (ts.isArrayLiteralExpression(expr)) {
          return expr.elements.some(
            (el) =>
              !ts.isSpreadElement(el) && exprProducesSql(el, knownSqlSymbols),
          );
        }
        return false;
      };

      const fnBodyReturnsSql = (
        body: ts.ConciseBody,
        knownSqlSymbols: ReadonlySet<string>,
      ): boolean => {
        if (!ts.isBlock(body)) {
          return exprProducesSql(body, knownSqlSymbols);
        }
        let found = false;
        const scan = (n: ts.Node) => {
          if (found) return;
          // Do not descend into nested functions' return statements.
          if (
            n !== body &&
            (ts.isFunctionDeclaration(n) ||
              ts.isFunctionExpression(n) ||
              ts.isArrowFunction(n))
          ) {
            return;
          }
          if (
            ts.isReturnStatement(n) &&
            n.expression &&
            exprProducesSql(n.expression, knownSqlSymbols)
          ) {
            found = true;
            return;
          }
          ts.forEachChild(n, scan);
        };
        scan(body);
        return found;
      };

      const hasPrismaSqlTypeAnnotation = (typeNode?: ts.TypeNode): boolean => {
        if (!typeNode) return false;
        const text = typeNode.getText(sf);
        for (const ns of prismaNamespaces) {
          if (new RegExp(`\\b${ns}\\.Sql\\b`).test(text)) return true;
        }
        return false;
      };

      // Fixed-point symbol collection: handles typed params/vars, initializers,
      // helper functions/arrow functions returning Prisma.Sql, reassigned `let` vars,
      // and transitive `const w = buildWhere()`.
      const sqlSymbols = new Set<string>();
      if (hasRaw) {
        for (let pass = 0; pass < 4; pass++) {
          const prevSize = sqlSymbols.size;
          const collect = (node: ts.Node) => {
            if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
              if (hasPrismaSqlTypeAnnotation(node.type)) {
                sqlSymbols.add(node.name.text);
              } else if (node.initializer) {
                if (
                  ts.isArrowFunction(node.initializer) ||
                  ts.isFunctionExpression(node.initializer)
                ) {
                  if (
                    hasPrismaSqlTypeAnnotation(node.initializer.type) ||
                    fnBodyReturnsSql(node.initializer.body, sqlSymbols)
                  ) {
                    sqlSymbols.add(node.name.text);
                  }
                } else if (exprProducesSql(node.initializer, sqlSymbols)) {
                  sqlSymbols.add(node.name.text);
                }
              }
            } else if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
              if (hasPrismaSqlTypeAnnotation(node.type)) {
                sqlSymbols.add(node.name.text);
              }
            } else if (ts.isFunctionDeclaration(node) && node.name) {
              if (
                hasPrismaSqlTypeAnnotation(node.type) ||
                (node.body && fnBodyReturnsSql(node.body, sqlSymbols))
              ) {
                sqlSymbols.add(node.name.text);
              }
            } else if (
              ts.isBinaryExpression(node) &&
              node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              ts.isIdentifier(node.left) &&
              exprProducesSql(node.right, sqlSymbols)
            ) {
              sqlSymbols.add(node.left.text);
            }
            ts.forEachChild(node, collect);
          };
          collect(sf);
          if (sqlSymbols.size === prevSize) break;
        }
      }

      const referencesSqlSymbol = (node: ts.Node): boolean => {
        let found = false;
        const scan = (n: ts.Node) => {
          if (found) return;
          if (isDirectPrismaSqlExpr(n)) {
            found = true;
            return;
          }
          if (
            ts.isIdentifier(n) &&
            sqlSymbols.has(n.text) &&
            !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)
          ) {
            found = true;
            return;
          }
          ts.forEachChild(n, scan);
        };
        scan(node);
        return found;
      };

      const visit = (node: ts.Node) => {
        // (a) Tagged-template $queryRaw/$executeRaw interpolating Prisma.Sql fragment or helper
        if (hasRaw && ts.isTaggedTemplateExpression(node)) {
          const tag = ts.isExpressionWithTypeArguments(node.tag)
            ? node.tag.expression
            : node.tag;
          const isRawMethod =
            ts.isPropertyAccessExpression(tag) &&
            (tag.name.text === "$queryRaw" || tag.name.text === "$executeRaw");
          if (isRawMethod && ts.isTemplateExpression(node.template)) {
            for (const span of node.template.templateSpans) {
              if (referencesSqlSymbol(span.expression)) {
                const { line } = sf.getLineAndCharacterOfPosition(
                  span.expression.getStart(sf),
                );
                taggedSqlViolations.push(`${rel}:${line + 1}`);
              }
            }
          }
        }

        // (b) Cross-chunk fragile `instanceof Prisma.*` / `instanceof Sql` / aliased Prisma error classes
        if (
          hasInstanceof &&
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword
        ) {
          const rhs = node.right.getText(sf).trim();
          const isPrismaNamespaceMember = [...prismaNamespaces].some((ns) =>
            rhs.startsWith(`${ns}.`),
          );
          if (
            isPrismaNamespaceMember ||
            /^PrismaClient\w*Error$/.test(rhs) ||
            rhs === "Sql" ||
            prismaErrorAliases.has(rhs)
          ) {
            const { line } = sf.getLineAndCharacterOfPosition(
              node.getStart(sf),
            );
            instanceofPrismaViolations.push(`${rel}:${line + 1} (${rhs})`);
          }
        }

        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    expect(taggedSqlViolations).toEqual([]);
    expect(instanceofPrismaViolations).toEqual([]);

    // (c) Verify next.config.js externalizes @prisma/client-runtime-utils,
    // scripts/assemble-runtime.mjs retains @prisma/client-runtime-utils (plus
    // prisma migrations) and never excludes it, and Node resolves it cleanly.
    const nextConfigSource = readFileSync(
      resolve(REPO_ROOT, "next.config.js"),
      "utf8",
    );
    expect(nextConfigSource).toMatch(
      /serverExternalPackages\s*:\s*\[[^\]]*["']@prisma\/client-runtime-utils["']/,
    );
    const assembleSource = readFileSync(
      resolve(REPO_ROOT, "scripts/assemble-runtime.mjs"),
      "utf8",
    );
    expect(assembleSource).toMatch(
      /MIGRATION_AND_RUNTIME_ROOT_PACKAGES[\s\S]*?"@prisma\/client-runtime-utils"/,
    );
    expect(assembleSource).toMatch(
      /MIGRATION_AND_RUNTIME_ROOT_PACKAGES[\s\S]*?"prisma"/,
    );
    const excludedBlock =
      /EXCLUDED_RUNTIME_PACKAGES\s*=\s*new Set\(\[([\s\S]*?)\]\)/.exec(
        assembleSource,
      )?.[1] ?? "";
    expect(excludedBlock).not.toContain("@prisma/client-runtime-utils");
    const req = createRequire(resolve(REPO_ROOT, "package.json"));
    expect(req.resolve("@prisma/client-runtime-utils")).toBeTruthy();
  }, 15_000);

  it("releasePairingsInOrder emits flat, schema-valid Prisma.Sql batches preserving unit boundaries and rejecting duplicate or missing rows", async () => {
    const SqlCtor = Prisma.empty.constructor;
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(safeIdArb(3, 12), { minLength: 0, maxLength: 6 }), {
          minLength: 1,
          maxLength: 14,
        }),
        fc.constantFrom<"rooms" | "group">("rooms", "group"),
        async (rawUnits, kind) => {
          let seq = 0;
          const units = rawUnits.map((u) => u.map((id) => `${id}_${seq++}`));
          const nonEmptyUnits = units.filter((u) => u.length > 0);
          const allIds = nonEmptyUnits.flat();
          const captured: Prisma.Sql[] = [];
          const updateMany = vi.fn(async () => ({ count: allIds.length }));
          const queryRaw = vi.fn(async (query: unknown) => {
            expect(Array.isArray(query)).toBe(false);
            expect(query).toBeInstanceOf(SqlCtor);
            const sql = query as Prisma.Sql;
            expect(sql.strings.length).toBe(sql.values.length + 1);
            for (const value of sql.values) {
              expect(value).not.toBeInstanceOf(SqlCtor);
              if (
                value !== null &&
                typeof value === "object" &&
                !Array.isArray(value)
              ) {
                expect("strings" in value && "values" in value).toBe(false);
              }
            }
            // Validate every generated batch SQL against prisma/schema.prisma.
            expect(
              validateRawSqlAgainstSchema(
                sql.sql,
                PRISMA_SCHEMA,
                "releasePairingsInOrder",
              ),
            ).toEqual([]);
            captured.push(sql);
            const lastId = sql.values.at(-1);
            return [{ id: String(lastId) }];
          });

          await releasePairingsInOrder(
            { pairing: { updateMany }, $queryRaw: queryRaw } as never,
            units,
            kind,
          );

          if (allIds.length === 0) {
            expect(updateMany).not.toHaveBeenCalled();
            expect(queryRaw).not.toHaveBeenCalled();
          } else if (allIds.length === 1) {
            expect(updateMany).toHaveBeenCalledTimes(1);
            expect(queryRaw).not.toHaveBeenCalled();
          } else {
            expect(updateMany).not.toHaveBeenCalled();
            expect(captured.flatMap((q) => q.values)).toEqual(allIds);
            // Every batch stays <= 32 (unless a single unit itself exceeds 32) and
            // never splits a single unit across two SQL statements.
            let unitCursor = 0;
            for (const q of captured) {
              expect(q.values.length).toBeLessThanOrEqual(32);
              const expectedBatch: string[] = [];
              while (
                unitCursor < nonEmptyUnits.length &&
                expectedBatch.length < q.values.length
              ) {
                expectedBatch.push(...nonEmptyUnits[unitCursor]!);
                unitCursor += 1;
              }
              expect(q.values).toEqual(expectedBatch);
            }
            expect(unitCursor).toBe(nonEmptyUnits.length);

            // Duplicate IDs reject with CONFLICT before touching the DB.
            const dupQuery = vi.fn();
            await expect(
              releasePairingsInOrder(
                {
                  pairing: { updateMany: vi.fn() },
                  $queryRaw: dupQuery,
                } as never,
                [[allIds[0]!, allIds[0]!]],
                kind,
              ),
            ).rejects.toMatchObject({ code: "CONFLICT" });
            expect(dupQuery).not.toHaveBeenCalled();

            // Missing RETURNING row from DB rejects with CONFLICT.
            await expect(
              releasePairingsInOrder(
                {
                  pairing: { updateMany: vi.fn() },
                  $queryRaw: vi.fn(async () => []),
                } as never,
                [allIds.slice(0, 2)],
                kind,
              ),
            ).rejects.toMatchObject({ code: "CONFLICT" });
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

describe("Cluster 2: Repo-wide raw SQL schema alignment against prisma/schema.prisma (#1241 42703 class)", () => {
  it("every raw SQL query in src/ references only real Prisma tables, enum casts, and base-table columns", () => {
    const files = listNonTestSourceFiles(SRC_ROOT);
    const schemaErrors: string[] = [];
    let inspectedQueries = 0;

    for (const file of files) {
      const content = readFileSync(file, "utf8");
      if (
        !content.includes("$queryRaw") &&
        !content.includes("$executeRaw") &&
        !content.includes("Prisma.sql")
      ) {
        continue;
      }

      const sf = ts.createSourceFile(
        file,
        content,
        ts.ScriptTarget.Latest,
        true,
        file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      const rel = relative(REPO_ROOT, file).replace(/\\/g, "/");

      const visit = (node: ts.Node) => {
        if (ts.isTaggedTemplateExpression(node)) {
          const tag = ts.isExpressionWithTypeArguments(node.tag)
            ? node.tag.expression
            : node.tag;
          const isSqlTag =
            ts.isPropertyAccessExpression(tag) &&
            (tag.name.text === "$queryRaw" ||
              tag.name.text === "$executeRaw" ||
              (ts.isIdentifier(tag.expression) &&
                tag.expression.text === "Prisma" &&
                tag.name.text === "sql"));
          if (isSqlTag) {
            inspectedQueries += 1;
            const { line } = sf.getLineAndCharacterOfPosition(
              node.getStart(sf),
            );
            schemaErrors.push(
              ...validateRawSqlAgainstSchema(
                templateToSqlText(node.template),
                PRISMA_SCHEMA,
                `${rel}:${line + 1}`,
              ),
            );
          }
        } else if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          (node.expression.name.text === "$queryRawUnsafe" ||
            node.expression.name.text === "$executeRawUnsafe") &&
          node.arguments.length > 0
        ) {
          const firstArg = node.arguments[0]!;
          if (ts.isStringLiteral(firstArg)) {
            inspectedQueries += 1;
            const { line } = sf.getLineAndCharacterOfPosition(
              node.getStart(sf),
            );
            schemaErrors.push(
              ...validateRawSqlAgainstSchema(
                firstArg.text,
                PRISMA_SCHEMA,
                `${rel}:${line + 1}`,
              ),
            );
          } else if (ts.isTemplateLiteral(firstArg)) {
            inspectedQueries += 1;
            const { line } = sf.getLineAndCharacterOfPosition(
              node.getStart(sf),
            );
            schemaErrors.push(
              ...validateRawSqlAgainstSchema(
                templateToSqlText(firstArg),
                PRISMA_SCHEMA,
                `${rel}:${line + 1}`,
              ),
            );
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    expect(inspectedQueries).toBeGreaterThan(50);
    expect(schemaErrors).toEqual([]);
  }, 15_000);

  it("raw SQL schema validator rejects arbitrary bogus columns, unquoted camelCase columns, correlated subquery typos, tables, and enum casts while accepting valid SQL", () => {
    const modelEntries = [...PRISMA_SCHEMA.tables.entries()].filter(
      ([, cols]) => cols.size > 0,
    );
    const camelModels = modelEntries
      .map(([table, cols]) => ({
        table,
        camelCols: [...cols].filter((c) => /[A-Z]/.test(c)),
      }))
      .filter((entry) => entry.camelCols.length > 0);
    const enumNames = [...PRISMA_SCHEMA.enums.keys()];
    expect(modelEntries.length).toBeGreaterThan(50);
    expect(camelModels.length).toBeGreaterThan(20);
    expect(enumNames.length).toBeGreaterThan(10);

    fc.assert(
      fc.property(
        fc.constantFrom(...modelEntries),
        fc.integer({ min: 0, max: 100 }),
        fc.constantFrom(...camelModels),
        fc.constantFrom(...enumNames),
        fc.stringMatching(/^[A-Za-z0-9_]{4,16}$/),
        fc.constantFrom("a", "r", "src", "tbl"),
        ([tableName, cols], colIdx, camelModel, enumName, bogusStem, alias) => {
          const colList = [...cols];
          const validCol = colList[colIdx % colList.length]!;
          const camelCol =
            camelModel.camelCols[colIdx % camelModel.camelCols.length]!;
          const bogusCol = `nonexistent_${bogusStem}`;
          const bogusTable = `NonexistentTable_${bogusStem}`;
          const bogusEnum = `NonexistentEnum_${bogusStem}`;

          // Valid query (including string literal containing `--` and IS DISTINCT FROM) passes cleanly
          expect(
            validateRawSqlAgainstSchema(
              `SELECT ${alias}."${validCol}", 'a--b', __PARAM__ ::"${enumName}" FROM "${tableName}" ${alias} WHERE ${alias}."${validCol}" IS NOT DISTINCT FROM __PARAM__`,
              PRISMA_SCHEMA,
              "valid",
            ),
          ).toEqual([]);

          // Bogus column on real table alias fails (exact PR #1241 `r."retiredUserId"` bug class)
          expect(
            validateRawSqlAgainstSchema(
              `SELECT ${alias}."${bogusCol}" FROM "${tableName}" ${alias}`,
              PRISMA_SCHEMA,
              "bad-col",
            ).length,
          ).toBeGreaterThan(0);

          // Unquoted camelCase column folds to lowercase in PostgreSQL -> fails
          expect(
            validateRawSqlAgainstSchema(
              `SELECT ${alias}.${camelCol} FROM "${camelModel.table}" ${alias}`,
              PRISMA_SCHEMA,
              "bad-unquoted-camel",
            ).length,
          ).toBeGreaterThan(0);

          // Correlated subquery referencing bogus outer column fails
          expect(
            validateRawSqlAgainstSchema(
              `SELECT ${alias}."${validCol}" FROM "${tableName}" ${alias} WHERE EXISTS (SELECT 1 FROM "User" u WHERE u.id = ${alias}."${bogusCol}")`,
              PRISMA_SCHEMA,
              "bad-correlated-col",
            ).length,
          ).toBeGreaterThan(0);

          // Bogus unaliased column on single-table query fails (e.g. /admin queue-counts subqueries)
          expect(
            validateRawSqlAgainstSchema(
              `SELECT COUNT(*)::int FROM "${tableName}" WHERE "${bogusCol}" IS NULL`,
              PRISMA_SCHEMA,
              "bad-unaliased-col",
            ).length,
          ).toBeGreaterThan(0);

          // Valid unaliased single-table query passes cleanly
          expect(
            validateRawSqlAgainstSchema(
              `SELECT COUNT(*)::int FROM "${tableName}" WHERE "${validCol}" IS NOT NULL`,
              PRISMA_SCHEMA,
              "valid-unaliased-col",
            ),
          ).toEqual([]);

          // Bogus table fails
          expect(
            validateRawSqlAgainstSchema(
              `SELECT ${alias}."${validCol}" FROM "${bogusTable}" ${alias}`,
              PRISMA_SCHEMA,
              "bad-tbl",
            ).length,
          ).toBeGreaterThan(0);

          // Bogus enum cast fails
          expect(
            validateRawSqlAgainstSchema(
              `SELECT __PARAM__ ::"${bogusEnum}"[] FROM "${tableName}" ${alias}`,
              PRISMA_SCHEMA,
              "bad-enum",
            ).length,
          ).toBeGreaterThan(0);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

describe("Cluster 3: Workspace schedule polling, staff queue scoping, and cross-workspace access invariants", () => {
  function makeFingerprintRow(overrides: Record<string, unknown> = {}) {
    return {
      accountAlive: true,
      accountVerified: true,
      accountOk: true,
      tutorExists: true,
      tutorRevoked: false,
      tutorStatus: "ACTIVE" as string | null,
      tuteeMember: true,
      hasTutorId: true,
      hasTuteePolicy: true,
      timeZone: "Asia/Shanghai",
      cohortCount: 2n,
      cohortMaxUpdatedAt: new Date("2026-10-26T00:00:00.000Z"),
      cohortVersionSum: 2n,
      cohortEndedScheduledCount: 0n,
      cohortStartedScheduledCount: 1n,
      participantCount: 2n,
      participantMaxUpdatedAt: new Date("2026-10-26T00:00:00.000Z"),
      participantVersionSum: 2n,
      sessionCount: 1n,
      sessionMaxUpdatedAt: new Date("2026-10-25T00:00:00.000Z"),
      requestCount: 1n,
      requestOpenCount: 0n,
      requestMaxUpdatedAt: null as Date | null,
      requestVersionSum: 1n,
      responseCount: 1n,
      responsePendingCount: 0n,
      responseMaxDeliveredAt: null as Date | null,
      responseMaxRespondedAt: null as Date | null,
      responseMaxDeadline: null as Date | null,
      suggestionCount: 0n,
      suggestionUnusedCount: 0n,
      suggestionMaxCreatedAt: null as Date | null,
      suggestionMaxUsedAt: null as Date | null,
      suggestionVersionSum: 0n,
      noticeCount: 3n,
      noticeActionableCount: 1n,
      noticeMaxUpdatedAt: new Date("2026-10-25T01:00:00.000Z"),
      executionCount: 0n,
      executionRevisionSum: 0n,
      schoolCalCount: 4n,
      schoolCalMaxUpdatedAt: new Date("2026-10-20T00:00:00.000Z"),
      schoolCalVersionSum: 4n,
      schoolCalRevSum: 4n,
      programCalCount: 1n,
      programCalMaxUpdatedAt: new Date("2026-10-20T00:00:00.000Z"),
      programCalVersionSum: 1n,
      refreshCount: 0n,
      refreshMaxUpdatedAt: null as Date | null,
      refreshVersionSum: 0n,
      roomCount: 8n,
      roomHashSum: 100n,
      pairingCount: 2n,
      pairingRoomVersionSum: 2n,
      pairingHashSum: 200n,
      interviewFeatureEnabled: true,
      serviceHoursFeatureEnabled: true,
      interviewAssignmentCount: 1n,
      interviewHeadCount: 0n,
      interviewAppMaxUpdatedAt: null as Date | null,
      interviewCompletedMaxAt: null as Date | null,
      interviewValidCount: 1n,
      interviewPastOpenCount: 0n,
      interviewUnscheduledCount: 0n,
      interviewVoteCount: 0n,
      interviewVoteHashSum: 0n,
      interviewPendingApprovalCount: 0n,
      interviewPendingApprovalMaxAt: null as Date | null,
      meetingsFeatureEnabled: true,
      meetingCount: 1n,
      meetingMaxDate: new Date("2026-10-30T07:00:00.000Z"),
      meetingUpcomingCount: 1n,
      meetingExcusableCount: 1n,
      meetingHashSum: 300n,
      meetingAttendanceCount: 1n,
      meetingAttendanceMaxExcusedAt: null as Date | null,
      meetingAttendanceHashSum: 400n,
      ...overrides,
    };
  }

  it("readSchedulePollFingerprint fails closed on invalid sessionVersion/empty rows/revoked access and strictly isolates buckets", async () => {
    const badSessionVerArb = fc.oneof(
      fc.constantFrom<unknown>(null, NaN, Infinity, -Infinity, 1.5, -0.1),
      fc
        .double({ noNaN: true, noDefaultInfinity: true })
        .filter((n) => !Number.isSafeInteger(n)),
    );

    // Non-safe-integer sessionVersion rejects with UNAUTHORIZED before querying DB.
    await fc.assert(
      fc.asyncProperty(
        safeIdArb(2, 12),
        badSessionVerArb,
        fc.constantFrom<"tutor" | "tutee">("tutor", "tutee"),
        async (userId, badVer, role) => {
          const queryRaw = vi.fn();
          await expect(
            readSchedulePollFingerprint(
              { $queryRaw: queryRaw } as never,
              { id: userId, sessionVersion: badVer as number },
              { role },
            ),
          ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
          expect(queryRaw).not.toHaveBeenCalled();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Empty SQL result row fails closed with UNAUTHORIZED.
    await expect(
      readSchedulePollFingerprint(
        { $queryRaw: vi.fn().mockResolvedValue([]) } as never,
        { id: "missing-user", sessionVersion: 0 },
        { role: "tutor" },
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    const inputArb: fc.Arbitrary<SchedulePollFingerprintInput> = fc.record({
      role: fc.constantFrom("tutor", "tutee"),
      includeRecurringSchedule: fc.boolean(),
      includeInterviews: fc.boolean(),
      includeMeetings: fc.boolean(),
    });

    await fc.assert(
      fc.asyncProperty(
        inputArb,
        fc.record({
          accountAlive: fc.boolean(),
          accountVerified: fc.boolean(),
          accountOk: fc.boolean(),
          tutorExists: fc.boolean(),
          tutorRevoked: fc.boolean(),
          tutorStatus: fc.constantFrom("ACTIVE", "ARCHIVED", "GRADUATED", null),
          tuteeMember: fc.boolean(),
          hasTutorId: fc.boolean(),
          hasTuteePolicy: fc.boolean(),
          timeZone: ianaTimeZoneArb,
        }),
        boundedDateArb,
        async (input, flags, now) => {
          const row = makeFingerprintRow(flags);
          const db = { $queryRaw: vi.fn().mockResolvedValue([row]) };

          const call = readSchedulePollFingerprint(
            db as never,
            { id: "user-1", tutorId: "tutor-1", sessionVersion: 1 },
            input,
            now,
          );

          if (!flags.accountAlive) {
            await expect(call).rejects.toMatchObject({ code: "UNAUTHORIZED" });
            return;
          }
          if (!flags.accountVerified || !flags.accountOk) {
            await expect(call).rejects.toMatchObject({ code: "FORBIDDEN" });
            return;
          }
          if (
            input.role === "tutor" &&
            (!flags.tutorExists || flags.tutorRevoked)
          ) {
            await expect(call).rejects.toMatchObject({ code: "FORBIDDEN" });
            return;
          }
          if (
            input.role === "tutee" &&
            (!flags.tuteeMember || (flags.hasTutorId && !flags.hasTuteePolicy))
          ) {
            await expect(call).rejects.toMatchObject({ code: "FORBIDDEN" });
            return;
          }

          const fp = await call;
          expect(fp.agenda).toMatch(/^[0-9a-f]{12}$/);
          expect(fp.calendar).toMatch(/^[0-9a-f]{12}$/);

          const activeTutor =
            input.role === "tutor" && flags.tutorStatus === "ACTIVE";
          if (activeTutor && input.includeInterviews) {
            expect(fp.interviews).toMatch(/^[0-9a-f]{12}$/);
          } else {
            expect(fp.interviews).toBeUndefined();
          }
          if (activeTutor && input.includeMeetings) {
            expect(fp.meetings).toMatch(/^[0-9a-f]{12}$/);
          } else {
            expect(fp.meetings).toBeUndefined();
          }

          const evalWith = (delta: Record<string, unknown>) =>
            readSchedulePollFingerprint(
              {
                $queryRaw: vi
                  .fn()
                  .mockResolvedValue([
                    makeFingerprintRow({ ...flags, ...delta }),
                  ]),
              } as never,
              { id: "user-1", tutorId: "tutor-1", sessionVersion: 1 },
              input,
              now,
            );

          // Meeting perturbation only changes `meetings` when activeTutor && includeMeetings.
          const fpMeeting = await evalWith({ meetingHashSum: 99999n });
          expect(fpMeeting.agenda).toBe(fp.agenda);
          expect(fpMeeting.calendar).toBe(fp.calendar);
          expect(fpMeeting.interviews).toBe(fp.interviews);
          if (activeTutor && input.includeMeetings) {
            expect(fpMeeting.meetings).not.toBe(fp.meetings);
          }

          // Interview perturbation only changes `interviews` when activeTutor && includeInterviews.
          const fpInterview = await evalWith({ interviewVoteHashSum: 88888n });
          expect(fpInterview.agenda).toBe(fp.agenda);
          expect(fpInterview.calendar).toBe(fp.calendar);
          expect(fpInterview.meetings).toBe(fp.meetings);
          if (activeTutor && input.includeInterviews) {
            expect(fpInterview.interviews).not.toBe(fp.interviews);
          }

          // Recurring-schedule perturbation only changes `agenda` when role === "tutor" && includeRecurringSchedule.
          const fpPairing = await evalWith({ pairingHashSum: 77777n });
          expect(fpPairing.calendar).toBe(fp.calendar);
          expect(fpPairing.interviews).toBe(fp.interviews);
          expect(fpPairing.meetings).toBe(fp.meetings);
          if (input.role === "tutor" && input.includeRecurringSchedule) {
            expect(fpPairing.agenda).not.toBe(fp.agenda);
          } else {
            expect(fpPairing.agenda).toBe(fp.agenda);
          }

          // Calendar perturbation changes both `calendar` and `agenda`, never `interviews`/`meetings`.
          const fpCal = await evalWith({ schoolCalRevSum: 66666n });
          expect(fpCal.calendar).not.toBe(fp.calendar);
          expect(fpCal.agenda).not.toBe(fp.agenda);
          expect(fpCal.interviews).toBe(fp.interviews);
          expect(fpCal.meetings).toBe(fp.meetings);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("getNavQueueCounts and getDashboardTriage fail closed for non-elevated roles and suppress disabled/non-admin queues at both SQL and TS layers", async () => {
    const countArb = fc.integer({ min: 0, max: 20 });
    const rawCountsArb = fc.record({
      tutorApplications: countArb,
      tutorRequests: countArb,
      tuteeRequests: countArb,
      accountAppeals: countArb,
      translationDrafts: countArb,
      studentSupport: countArb,
      pendingCards: countArb,
      sessionFlags: countArb,
      crewApplications: countArb,
      crewRequests: countArb,
      approvals: countArb,
    });

    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.constantFrom(...ROLES), safeIdArb(2, 12)),
        fc.boolean(),
        fc.boolean(),
        rawCountsArb,
        async (role, disciplineEnabled, crewEnabled, rawCounts) => {
          const capturedSqlParams: unknown[][] = [];
          // Return UN-ZEROED rawCounts from the mock to prove TypeScript-layer
          // suppression never leaks disabled/admin-only counts even if SQL returned non-zero.
          const queryRaw = vi.fn(
            async (_strings: TemplateStringsArray, ...params: unknown[]) => {
              capturedSqlParams.push(params);
              return [rawCounts];
            },
          );
          const fakeDb = {
            programFeature: {
              findMany: vi.fn(async () => [
                { key: "DISCIPLINE", enabled: disciplineEnabled },
                { key: "CREW", enabled: crewEnabled },
              ]),
            },
            term: { findFirst: vi.fn(async () => null) },
            tuteeRequestInvalidity: { findMany: vi.fn(async () => []) },
            subject: { findMany: vi.fn(async () => []) },
            tutee: { findMany: vi.fn(async () => []) },
            $queryRaw: queryRaw,
          };

          const isAdminTier = role === "HEAD" || role === "ADMIN";
          const isElevated = isAdminTier || role === "COORDINATOR";

          const [navCounts, triage] = await Promise.all([
            getNavQueueCounts(fakeDb as never, role),
            getDashboardTriage(fakeDb as never, role),
          ]);

          if (!isElevated) {
            expect(navCounts).toEqual({});
            expect(triage).toEqual({
              totalOpen: 0,
              activeQueues: 0,
              items: [],
            });
            expect(queryRaw).not.toHaveBeenCalled();
            return;
          }

          // Verify exact feature/role guard booleans bound into the SQL CASE expressions.
          expect(capturedSqlParams).toHaveLength(2);
          for (const params of capturedSqlParams) {
            expect(params).toEqual([
              disciplineEnabled,
              disciplineEnabled,
              crewEnabled,
              crewEnabled,
              isAdminTier,
            ]);
          }

          // Feature/role scoping on nav counts
          if (isAdminTier) {
            expect(navCounts.approvals).toBe(rawCounts.approvals);
          } else {
            expect(navCounts.approvals).toBeUndefined();
          }
          if (disciplineEnabled) {
            expect(navCounts.studentSupport).toBe(rawCounts.studentSupport);
          } else {
            expect(navCounts.studentSupport).toBeUndefined();
          }
          if (crewEnabled) {
            expect(navCounts.crewReview).toBe(
              rawCounts.crewApplications + rawCounts.crewRequests,
            );
          } else {
            expect(navCounts.crewReview).toBeUndefined();
          }

          // Triage item invariants: strictly positive, descending order, sum equals totalOpen/activity
          expect(triage.activeQueues).toBe(triage.items.length);
          expect(triage.totalOpen).toBe(navCounts.activity);
          for (let i = 0; i < triage.items.length; i++) {
            expect(triage.items[i]!.count).toBeGreaterThan(0);
            if (i > 0) {
              expect(triage.items[i - 1]!.count).toBeGreaterThanOrEqual(
                triage.items[i]!.count,
              );
            }
          }
          const itemSum = triage.items.reduce((acc, it) => acc + it.count, 0);
          expect(itemSum).toBe(triage.totalOpen);

          const triageKeys = new Set(triage.items.map((it) => it.key));
          if (!isAdminTier) expect(triageKeys.has("approvals")).toBe(false);
          if (!disciplineEnabled) {
            expect(triageKeys.has("studentAppeals")).toBe(false);
            expect(triageKeys.has("cards")).toBe(false);
          }
          if (!crewEnabled) {
            expect(triageKeys.has("crewApps")).toBe(false);
            expect(triageKeys.has("crewReq")).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("portalAccess, translationAccess, resolveWorkspaceNavigation, and resolveSignedInLandingLinks stay mutually consistent across all account states", () => {
    const accountArb: fc.Arbitrary<
      WorkspaceNavAccount & SignedInLandingAccount
    > = fc.record({
      role: fc.constantFrom(...ROLES),
      suspendedAt: fc.option(boundedDateArb, { nil: null }),
      mergedIntoId: fc.option(safeIdArb(2, 12), { nil: null }),
      recoveryVoidedAt: fc.option(boundedDateArb, { nil: null }),
      studentId: fc.option(safeIdArb(2, 12), { nil: null }),
      tuteeMember: fc.boolean(),
      crewStatus: fc.option(
        fc.constantFrom(
          "ACTIVE",
          "OPTED_OUT",
          "PENDING",
          "INACTIVE",
          "SUSPENDED",
        ),
        { nil: null },
      ),
      tutorId: fc.option(safeIdArb(2, 12), { nil: null }),
      tutorAccessRevoked: fc.boolean(),
      canTranslate: fc.boolean(),
      schoolDeparture: fc.option(
        fc.record({
          reason: fc.option(fc.constantFrom("GRADUATED", "TRANSFERRED"), {
            nil: null,
          }),
          observerRevoked: fc.boolean(),
          tutorDerived: fc.boolean(),
        }),
        { nil: null },
      ),
      tutor: fc.option(
        fc.record({
          status: fc.constantFrom("ACTIVE", "PENDING", "ARCHIVED", "GRADUATED"),
        }),
        { nil: null },
      ),
    });

    fc.assert(
      fc.property(
        accountArb,
        fc.boolean(),
        fc.option(fc.constantFrom(...WORKSPACE_AREAS), { nil: null }),
        (account, crewEnabled, currentArea) => {
          const access = portalAccess(account);
          const trans = translationAccess(account);
          const nav = resolveWorkspaceNavigation({
            account,
            crewEnabled,
            currentArea,
            labels: NAV_LABELS,
          });
          const landing = resolveSignedInLandingLinks({
            account,
            crewEnabled,
            labels: LANDING_LABELS,
          });

          const inactive = Boolean(
            account.suspendedAt ??
            account.mergedIntoId ??
            account.recoveryVoidedAt,
          );

          if (inactive) {
            expect(access.canReadManagement).toBe(false);
            expect(access.canParticipate).toBe(false);
            expect(nav.items).toEqual([]);
            expect(landing.byPath).toEqual({});
            return;
          }

          // Universal currentArea exclusion
          if (currentArea !== null) {
            expect(nav.items.some((i) => i.id === currentArea)).toBe(false);
          }

          // Departure invariants: departed accounts never participate; revoked departure
          // observers (or tutor-derived observers with tutorAccessRevoked) lose management
          // read access unless they hold an independent elevated/VIEWER role.
          if (access.departed) {
            expect(access.canParticipate).toBe(false);
            const independentMgmt = [
              "HEAD",
              "ADMIN",
              "COORDINATOR",
              "VIEWER",
            ].includes(account.role);
            const departureBlocked =
              Boolean(account.schoolDeparture?.observerRevoked) ||
              (Boolean(account.schoolDeparture?.tutorDerived) &&
                Boolean(account.tutorAccessRevoked));
            if (!independentMgmt) {
              expect(access.canReadManagement).toBe(!departureBlocked);
            }
          }

          // Management agreement between portalAccess, switcher, and landing links
          const hasMgmtSwitcher = nav.items.some((i) => i.id === "management");
          if (currentArea !== "management") {
            expect(hasMgmtSwitcher).toBe(access.canReadManagement);
          }
          expect(landing.byPath["/viewer"] !== undefined).toBe(
            access.canReadManagement,
          );
          if (access.canReadManagement) {
            expect(landing.byPath["/viewer"]?.href).toBe("/admin");
            expect(landing.byPath["/signin"]?.href).toBe("/admin");
            const expectedLandingLabel = access.managementReadOnly
              ? LANDING_LABELS.enterOverview
              : LANDING_LABELS.enterAdmin;
            expect(landing.byPath["/viewer"]?.label).toBe(expectedLandingLabel);
            expect(nav.managementLabel).toBe(
              access.managementReadOnly
                ? NAV_LABELS.viewer
                : NAV_LABELS.management,
            );
          }

          // Tutor agreement across switcher and landing links
          const elevatedOrViewer = [
            "HEAD",
            "ADMIN",
            "COORDINATOR",
            "VIEWER",
          ].includes(account.role);
          const expectedTutor =
            !account.tutorAccessRevoked &&
            Boolean(account.tutor ?? account.tutorId) &&
            (!elevatedOrViewer || account.tutor?.status !== "ARCHIVED");
          if (currentArea !== "tutor") {
            expect(nav.items.some((i) => i.id === "tutor")).toBe(expectedTutor);
          }
          expect(landing.byPath["/tutor"] !== undefined).toBe(expectedTutor);
          if (account.tutorAccessRevoked) {
            expect(nav.items.some((i) => i.id === "tutor")).toBe(false);
            expect(landing.byPath["/tutor"]).toBeUndefined();
          }

          // Tutee agreement: VIEWER never enters /student; accounts without tutee
          // membership, student linkage, or departure keep the /tutee signup link.
          const expectedLandingTutee =
            account.role !== "VIEWER" &&
            (Boolean(account.tuteeMember) ||
              Boolean(account.studentId) ||
              access.departed);
          expect(landing.byPath["/tutee"] !== undefined).toBe(
            expectedLandingTutee,
          );
          if (currentArea !== "tutee") {
            expect(nav.items.some((i) => i.id === "tutee")).toBe(
              account.role !== "VIEWER",
            );
          }

          // Crew agreement (#1301): active and opted-out non-departed, non-VIEWER members
          // reach /patrol (for active patrolling or Crew reentry). Departed accounts
          // (including departed role=CREW), INACTIVE accounts, and VIEWERs never receive /patrol links.
          const expectedCrew =
            crewEnabled &&
            access.canParticipate &&
            (account.crewStatus === "ACTIVE" ||
              account.crewStatus === "OPTED_OUT");
          if (currentArea !== "crew") {
            expect(nav.items.some((i) => i.id === "crew")).toBe(expectedCrew);
          }
          expect(landing.byPath["/crew"] !== undefined).toBe(expectedCrew);
          if (access.departed || account.role === "VIEWER") {
            expect(nav.items.some((i) => i.id === "crew")).toBe(false);
            expect(landing.byPath["/crew"]).toBeUndefined();
          }

          // Translations agreement & VIEWER write-isolation
          if (currentArea !== "translations") {
            expect(nav.items.some((i) => i.id === "translations")).toBe(
              trans.enter,
            );
          }
          if (account.role === "VIEWER") {
            expect(access.managementReadOnly).toBe(true);
            expect(access.maskManagementData).toBe(true);
            expect(access.canParticipate).toBe(false);
            expect(trans.edit).toBe(false);
            expect(trans.publish).toBe(false);
            expect(trans.request).toBe(false);
            expect(landing.byPath["/tutee"]).toBeUndefined();
          }

          // resolveSignedInLink rejects external / protocol-relative URLs.
          expect(
            resolveSignedInLink("https://evil.example/viewer", landing),
          ).toBeNull();
          expect(
            resolveSignedInLink("//evil.example/viewer", landing),
          ).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("resolveSignedInLink ignores prototype keys and normalizes legacy signup aliases with query/hash stripped", () => {
    const landing = resolveSignedInLandingLinks({
      account: {
        role: "HEAD",
        tuteeMember: true,
        tutorId: "tutor-1",
        tutor: { status: "ACTIVE" },
        crewStatus: "ACTIVE",
      },
      crewEnabled: true,
      labels: LANDING_LABELS,
    });

    fc.assert(
      fc.property(prototypeKeyArb, safeIdArb(1, 12), (protoKey, queryVal) => {
        expect(resolveSignedInLink(protoKey, landing)).toBeNull();
        expect(resolveSignedInLink(`/${protoKey}`, landing)).toBeNull();
        expect(
          resolveSignedInLink(`/viewer?next=${queryVal}#top`, landing),
        ).toEqual({
          href: "/admin",
          label: LANDING_LABELS.enterAdmin,
        });
        expect(
          resolveSignedInLink(`/viewer-signup?ref=${queryVal}`, landing),
        ).toEqual({
          href: "/admin",
          label: LANDING_LABELS.enterAdmin,
        });
        expect(resolveSignedInLink(`/signup?ref=${queryVal}`, landing)).toEqual(
          {
            href: "/student",
            label: LANDING_LABELS.enterTutee,
          },
        );
        expect(
          resolveSignedInLink(`/tutor-signup?ref=${queryVal}`, landing),
        ).toEqual({
          href: "/dashboard",
          label: LANDING_LABELS.enterTutor,
        });
        expect(
          resolveSignedInLink(`/crew-signup?ref=${queryVal}`, landing),
        ).toEqual({
          href: "/patrol",
          label: LANDING_LABELS.enterCrew,
        });
        expect(
          resolveSignedInLink(`/signin?callbackUrl=${queryVal}`, landing),
        ).toEqual({
          href: "/admin",
          label: LANDING_LABELS.enterAdmin,
        });
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("resolveLandingHeroCtas preserves href uniqueness, Crew/Viewer gating, and signed-in invariants across all accounts", () => {
    const heroLabels = {
      requestTutor: "Request a Tutor",
      becomeTutor: "Become a Tutor",
      becomeCrew: "Join the Crew",
      viewerSignup: "Follow the Program",
      viewerSignupHelp: "Faculty, parents & college staff",
      signIn: "Sign In",
    };

    const accountArb: fc.Arbitrary<SignedInLandingAccount> = fc.record({
      role: fc.constantFrom(...ROLES),
      suspendedAt: fc.option(boundedDateArb, { nil: null }),
      mergedIntoId: fc.option(safeIdArb(2, 12), { nil: null }),
      recoveryVoidedAt: fc.option(boundedDateArb, { nil: null }),
      studentId: fc.option(safeIdArb(2, 12), { nil: null }),
      tuteeMember: fc.boolean(),
      crewStatus: fc.option(
        fc.constantFrom(
          "ACTIVE",
          "PENDING",
          "SUSPENDED",
          "OPTED_OUT",
          "INACTIVE",
        ),
        { nil: null },
      ),
      tutorId: fc.option(safeIdArb(2, 12), { nil: null }),
      tutorAccessRevoked: fc.boolean(),
      canTranslate: fc.boolean(),
      schoolDeparture: fc.option(
        fc.record({
          reason: fc.option(fc.constantFrom("GRADUATED", "TRANSFERRED"), {
            nil: null,
          }),
          observerRevoked: fc.boolean(),
          tutorDerived: fc.boolean(),
        }),
        { nil: null },
      ),
      tutor: fc.option(
        fc.record({
          status: fc.constantFrom(
            "ACTIVE",
            "PENDING",
            "PAUSED",
            "GRADUATED",
            "ARCHIVED",
          ),
        }),
        { nil: null },
      ),
    });

    fc.assert(
      fc.property(
        fc.option(accountArb, { nil: null }),
        fc.boolean(),
        fc.boolean(),
        (account, crewEnabled, viewerSignupEnabled) => {
          const inactive = Boolean(
            account?.suspendedAt ??
            account?.mergedIntoId ??
            account?.recoveryVoidedAt,
          );
          const signedInLinks =
            account && !inactive
              ? resolveSignedInLandingLinks({
                  account,
                  crewEnabled,
                  labels: LANDING_LABELS,
                })
              : undefined;

          const hero = resolveLandingHeroCtas({
            signedInLinks,
            crewEnabled,
            viewerSignupEnabled,
            labels: heroLabels,
          });

          const allActions = [
            hero.primary,
            ...hero.secondary,
            ...(hero.signInAction ? [hero.signInAction] : []),
            ...(hero.viewerAction ? [hero.viewerAction] : []),
          ];
          const hrefs = allActions.map((a) => a.href);
          expect(new Set(hrefs).size).toBe(hrefs.length);
          expect(hero.primary.tone).toBe("primary");

          if (!crewEnabled) {
            expect(hrefs).not.toContain("/crew");
            expect(hrefs).not.toContain("/patrol");
          }

          if (signedInLinks) {
            expect(hero.isSignedIn).toBe(true);
            expect(hero.signInAction).toBeNull();
            expect(hero.viewerAction).toBeNull();
            expect(hrefs).not.toContain("/signin");
            expect(hrefs).not.toContain("/viewer");

            const access = portalAccess(account!);
            if (access.canReadManagement) {
              expect(hero.primary.href).toBe("/admin");
            }
            if (!access.canParticipate) {
              expect(hrefs).not.toContain("/tutee");
              expect(hrefs).not.toContain("/tutor");
              expect(hrefs).not.toContain("/crew");
              expect(hrefs).not.toContain("/patrol");
            }
            if (
              crewEnabled &&
              access.canParticipate &&
              (account!.crewStatus === "ACTIVE" ||
                account!.crewStatus === "OPTED_OUT")
            ) {
              expect(hrefs).toContain("/patrol");
              expect(hrefs).not.toContain("/crew");
            }
          } else {
            expect(hero.isSignedIn).toBe(false);
            expect(hero.signInAction?.href).toBe("/signin");
            expect(hero.viewerAction?.href ?? null).toBe(
              viewerSignupEnabled ? "/viewer" : null,
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("isSerializationOrSnapshotConflict and safeErrorMeta are realm/chunk-independent and never leak arbitrary messages, oversized strings, or PII", () => {
    class ForeignRealmError extends Error {
      code: string;
      email: string;
      statusCode: number;
      constructor(
        code: string,
        message: string,
        email: string,
        statusCode: number,
        cause?: unknown,
      ) {
        super(message, cause !== undefined ? { cause } : undefined);
        this.name = "ForeignPrismaError";
        this.code = code;
        this.email = email;
        this.statusCode = statusCode;
      }
    }

    const codeArb = fc.oneof(
      fc.constantFrom("P2034", "40001", "P2002", "P2025", "22P02", "42703"),
      safeIdArb(2, 10),
    );
    const wrapModeArb = fc.constantFrom(
      "direct",
      "cause",
      "driverAdapterOriginalCode",
      "metaOriginalCode",
    );

    fc.assert(
      fc.property(
        codeArb,
        wrapModeArb,
        fc.string({ minLength: 10, maxLength: 120 }),
        safeIdArb(3, 12).map((u) => `${u}@school.example.edu`),
        fc.constantFrom(200, 500, NaN, Infinity, -Infinity),
        (code, wrapMode, secretMsg, email, statusCode) => {
          let foreign: unknown;
          let plain: unknown;
          if (wrapMode === "direct") {
            foreign = new ForeignRealmError(code, secretMsg, email, statusCode);
            plain = {
              name: "ForeignPrismaError",
              code,
              message: secretMsg,
              email,
            };
          } else if (wrapMode === "cause") {
            foreign = new Error(secretMsg, {
              cause: new ForeignRealmError(code, secretMsg, email, statusCode),
            });
            plain = {
              name: "Error",
              message: secretMsg,
              cause: { code, email },
            };
          } else if (wrapMode === "driverAdapterOriginalCode") {
            foreign = Object.assign(new Error(secretMsg), {
              code: "P2010",
              meta: {
                driverAdapterError: {
                  cause: { originalCode: code, email },
                },
              },
            });
            plain = {
              code: "P2010",
              meta: { driverAdapterError: { cause: { originalCode: code } } },
            };
          } else {
            foreign = Object.assign(new Error(secretMsg), {
              meta: { code, email },
            });
            plain = { meta: { code } };
          }

          // Classification must be identical across foreign Error subclasses and plain objects.
          // Note: `originalCode` carries a PostgreSQL SQLSTATE (40001), whereas `code`
          // carries either Prisma's P2034 or PostgreSQL's 40001.
          const expected =
            wrapMode === "driverAdapterOriginalCode"
              ? code === "40001"
              : code === "P2034" || code === "40001";
          expect(isSerializationOrSnapshotConflict(foreign)).toBe(
            isSerializationOrSnapshotConflict(plain),
          );
          expect(isSerializationOrSnapshotConflict(foreign)).toBe(expected);

          // safeErrorMeta must never include message/email/stack, non-finite numbers, or strings > 64 chars.
          const meta = safeErrorMeta(foreign);
          expect(meta).not.toHaveProperty("message");
          expect(meta).not.toHaveProperty("email");
          expect(meta).not.toHaveProperty("stack");
          for (const val of Object.values(meta)) {
            if (typeof val === "string") {
              expect(val.length).toBeLessThanOrEqual(64);
            } else {
              expect(Number.isFinite(val)).toBe(true);
            }
          }

          // Oversized (>64 char) fields and primitive errors are safely dropped/redacted.
          const oversized = safeErrorMeta({
            name: `N${"x".repeat(80)}`,
            code: `C${"y".repeat(80)}`,
            statusCode: NaN,
            cause: { code: `Z${"z".repeat(80)}` },
          });
          expect(oversized).toEqual({ name: "UnknownError" });
          expect(safeErrorMeta(`secret:${email}`)).toEqual({ type: "string" });
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});
