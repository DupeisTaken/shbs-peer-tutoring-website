import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { Prisma } from "../../generated/prisma";
import {
  aggregateSessionBlocksSql,
  serviceHoursSummary,
} from "./service-hours-summary";

describe("aggregateSessionBlocksSql", () => {
  it("passes pre-composed flat Prisma.Sql queries (never nested Sql objects as bound values) for quarter, month, and empty scopes", async () => {
    const SqlCtor = Prisma.empty.constructor;
    const queries: Prisma.Sql[] = [];
    const fakeDb = {
      $queryRaw: vi.fn(async (query: unknown) => {
        expect(Array.isArray(query)).toBe(false);
        expect(query).toBeInstanceOf(SqlCtor);
        const sql = query as Prisma.Sql;
        // Every interpolated fragment must already be flattened into strings/values;
        // a nested Sql in `values` would be bound as JSON (`22P02` in PostgreSQL).
        for (const value of sql.values) {
          expect(value).not.toBeInstanceOf(SqlCtor);
          if (value && typeof value === "object" && !Array.isArray(value)) {
            expect("strings" in value && "values" in value).toBe(false);
          }
        }
        queries.push(sql);
        return [];
      }),
    };

    await aggregateSessionBlocksSql(fakeDb as never, {
      schoolYear: "26-27",
      quarter: { in: ["Q1", "Q2"] },
    });
    expect(queries).toHaveLength(2);
    for (const q of queries) {
      expect(q.sql).toContain('s."schoolYear" = ?');
      expect(q.sql).toContain('s.quarter = ANY(?::"Quarter"[])');
      expect(q.values).toEqual(["26-27", ["Q1", "Q2"]]);
    }

    queries.length = 0;
    await aggregateSessionBlocksSql(fakeDb as never, { month: "2026-09" });
    expect(queries).toHaveLength(2);
    for (const q of queries) {
      expect(q.sql).toContain("s.month = ?");
      expect(q.values).toEqual(["2026-09"]);
    }

    queries.length = 0;
    await aggregateSessionBlocksSql(fakeDb as never, {
      schoolYear: "26-27",
      quarter: { in: [] },
    });
    expect(queries).toHaveLength(2);
    for (const q of queries) {
      expect(q.sql).toContain("WHERE FALSE");
      expect(q.values).toEqual([]);
    }
  });

  it("merges SQL session/attendance aggregates with tutor rows and adjustments", async () => {
    const fakeDb = {
      tutor: {
        findMany: vi.fn(async () => [
          { id: "t-1", englishName: "Alice", status: "ACTIVE" },
          { id: "t-2", englishName: "Bob", status: "GRADUATED" },
        ]),
      },
      session: { findMany: vi.fn() },
      sessionTutee: { findMany: vi.fn() },
      serviceHourAdjustment: {
        groupBy: vi.fn(async () => [
          {
            tutorId: "t-1",
            type: "EXTRA",
            _sum: { amount: 1.5 },
            _count: { _all: 1 },
          },
          {
            tutorId: "t-2",
            type: "PUNISHMENT",
            _sum: { amount: 0.5 },
            _count: { _all: 1 },
          },
        ]),
      },
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ tutorId: "t-1", sessions: 2, earned: 3 }])
        .mockResolvedValueOnce([
          { status: "PRESENT", count: 2, distinctTutees: 2 },
          { status: "EXCUSED_ABSENT", count: 1, distinctTutees: 2 },
        ]),
    };

    const result = await serviceHoursSummary(fakeDb as never, {
      schoolYear: "26-27",
      quarter: { in: ["Q1", "Q2"] },
    });

    expect(fakeDb.session.findMany).not.toHaveBeenCalled();
    expect(fakeDb.sessionTutee.findMany).not.toHaveBeenCalled();
    expect(result).toEqual({
      rows: [
        {
          tutorId: "t-1",
          englishName: "Alice",
          active: true,
          earned: 3,
          extras: 1.5,
          punishments: 0,
          total: 4.5,
          sessions: 2,
          adjustmentCount: 1,
        },
        {
          tutorId: "t-2",
          englishName: "Bob",
          active: false,
          earned: 0,
          extras: 0,
          punishments: 0.5,
          total: -0.5,
          sessions: 0,
          adjustmentCount: 1,
        },
      ],
      totals: {
        earned: 3,
        extras: 1.5,
        punishments: 0.5,
        total: 4,
        sessions: 2,
        present: 2,
        excused: 1,
        unexcused: 0,
      },
    });
  });

  it("never interpolates Prisma.sql/join/raw/empty (inline or via variables) inside a tagged-template $queryRaw/$executeRaw across src/", () => {
    const srcRoot = resolve(process.cwd(), "src");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (
          /\.(?:ts|tsx)$/.test(entry) &&
          !/\.test\.(?:ts|tsx)$/.test(entry)
        ) {
          files.push(full);
        }
      }
    };
    walk(srcRoot);

    const isPrismaSqlCall = (node: ts.Node): boolean => {
      if (
        ts.isTaggedTemplateExpression(node) &&
        ts.isPropertyAccessExpression(node.tag) &&
        ts.isIdentifier(node.tag.expression) &&
        node.tag.expression.text === "Prisma" &&
        node.tag.name.text === "sql"
      ) {
        return true;
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "Prisma" &&
        ["sql", "join", "raw", "empty"].includes(node.expression.name.text)
      ) {
        return true;
      }
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "Prisma" &&
        node.name.text === "empty"
      ) {
        return true;
      }
      return false;
    };

    const containsPrismaSqlNode = (node: ts.Node): boolean => {
      let found = false;
      const scan = (n: ts.Node) => {
        if (found) return;
        if (isPrismaSqlCall(n)) {
          found = true;
          return;
        }
        ts.forEachChild(n, scan);
      };
      scan(node);
      return found;
    };

    const violations: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      if (!content.includes("$queryRaw") && !content.includes("$executeRaw")) {
        continue;
      }
      const sf = ts.createSourceFile(
        file,
        content,
        ts.ScriptTarget.Latest,
        false,
        file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );

      // Collect identifiers typed as Prisma.Sql or initialized with Prisma.sql/join/raw/empty.
      const sqlVars = new Set<string>();
      const collectDecls = (node: ts.Node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
          const typeText = node.type?.getText(sf) ?? "";
          if (
            /\bPrisma\.Sql\b/.test(typeText) ||
            (node.initializer && containsPrismaSqlNode(node.initializer))
          ) {
            sqlVars.add(node.name.text);
          }
        } else if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
          const typeText = node.type?.getText(sf) ?? "";
          if (/\bPrisma\.Sql\b/.test(typeText)) {
            sqlVars.add(node.name.text);
          }
        }
        ts.forEachChild(node, collectDecls);
      };
      collectDecls(sf);

      const referencesSqlVar = (node: ts.Node): boolean => {
        let found = false;
        const scan = (n: ts.Node) => {
          if (found) return;
          if (isPrismaSqlCall(n)) {
            found = true;
            return;
          }
          if (ts.isIdentifier(n) && sqlVars.has(n.text)) {
            found = true;
            return;
          }
          ts.forEachChild(n, scan);
        };
        scan(node);
        return found;
      };

      const check = (node: ts.Node) => {
        if (ts.isTaggedTemplateExpression(node)) {
          const tag = ts.isExpressionWithTypeArguments(node.tag)
            ? node.tag.expression
            : node.tag;
          const isRawMethod =
            ts.isPropertyAccessExpression(tag) &&
            (tag.name.text === "$queryRaw" || tag.name.text === "$executeRaw");
          if (isRawMethod && ts.isTemplateExpression(node.template)) {
            for (const span of node.template.templateSpans) {
              if (referencesSqlVar(span.expression)) {
                const { line } = sf.getLineAndCharacterOfPosition(
                  span.expression.getStart(sf),
                );
                violations.push(`${file}:${line + 1}`);
              }
            }
          }
        }
        ts.forEachChild(node, check);
      };
      check(sf);
    }
    expect(violations).toEqual([]);
  }, 15_000);
});
