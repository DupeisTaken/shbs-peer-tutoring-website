/** Offline unit tests for scripts/backfill-school-departures.ts; no DB needed. */
import assert from "node:assert/strict";
import test from "node:test";
import {
  BACKFILL_EXPLANATION,
  BACKFILL_PAGE_SIZE,
  buildGraduatedWithoutDepartureQuery,
  parseBackfillArgs,
  runBackfillSchoolDepartures,
  shouldSkipBackfillAccount,
  type BackfillAccount,
  type BackfillDepartureInput,
} from "./backfill-school-departures";

function account(overrides: Partial<BackfillAccount> = {}): BackfillAccount {
  return {
    id: "user-1",
    studentId: null,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutorAccessRevoked: false,
    role: "TUTOR",
    ...overrides,
  };
}

void test("parseBackfillArgs defaults to dry-run and enables apply only with --apply", () => {
  assert.deepEqual(parseBackfillArgs(["node", "script.ts"]), { apply: false });
  assert.deepEqual(parseBackfillArgs(["node", "script.ts", "--dry-run"]), {
    apply: false,
  });
  assert.deepEqual(parseBackfillArgs(["node", "script.ts", "--apply"]), {
    apply: true,
  });
});

void test("shouldSkipBackfillAccount flags merged, recovery-voided, suspended, revoked, VIEWER, and active-student accounts", () => {
  assert.equal(shouldSkipBackfillAccount(account(), 0), false);
  assert.equal(
    shouldSkipBackfillAccount(account({ mergedIntoId: "survivor-1" }), 0),
    true,
  );
  assert.equal(
    shouldSkipBackfillAccount(
      account({ recoveryVoidedAt: new Date("2026-01-01") }),
      0,
    ),
    true,
  );
  assert.equal(
    shouldSkipBackfillAccount(account({ suspendedAt: new Date("2026-01-01") }), 0),
    true,
  );
  assert.equal(
    shouldSkipBackfillAccount(account({ tutorAccessRevoked: true }), 0),
    true,
  );
  assert.equal(
    shouldSkipBackfillAccount(account({ role: "VIEWER" }), 0),
    true,
  );
  assert.equal(shouldSkipBackfillAccount(account(), 1), true);
});

void test("buildGraduatedWithoutDepartureQuery excludes merged/recovery-voided rows and uses keyset id > cursor pagination", () => {
  const firstPage = buildGraduatedWithoutDepartureQuery();
  assert.deepEqual(firstPage, {
    where: {
      tutor: { status: "GRADUATED" },
      schoolDeparture: { is: null },
      mergedIntoId: null,
      recoveryVoidedAt: null,
    },
    include: { tutor: true },
    orderBy: { id: "asc" },
    take: BACKFILL_PAGE_SIZE,
  });
  assert.equal("cursor" in firstPage, false);
  assert.equal("skip" in firstPage, false);

  const nextPage = buildGraduatedWithoutDepartureQuery("user-100");
  assert.deepEqual(nextPage.where, {
    tutor: { status: "GRADUATED" },
    schoolDeparture: { is: null },
    mergedIntoId: null,
    recoveryVoidedAt: null,
    id: { gt: "user-100" },
  });
  assert.equal("cursor" in nextPage, false);
  assert.equal("skip" in nextPage, false);
});

void test("dry-run paginates via cursor, classifies manual-review vs eligible accounts, and performs zero writes", async () => {
  const pages: BackfillAccount[][] = [
    [
      account({ id: "u-1" }),
      account({ id: "u-2", suspendedAt: new Date("2026-05-01") }),
    ],
    [
      account({ id: "u-3", studentId: "stu-3" }),
      account({ id: "u-4", role: "VIEWER" }),
      account({ id: "u-5", tutorAccessRevoked: true }),
      account({ id: "u-6" }),
    ],
    [],
  ];
  const cursors: (string | undefined)[] = [];
  const applied: BackfillDepartureInput[] = [];
  const logs: Record<string, unknown>[] = [];

  const summary = await runBackfillSchoolDepartures(
    {
      findGraduatedWithoutDeparture: async (cursor) => {
        cursors.push(cursor);
        return pages.shift() ?? [];
      },
      findOwnedStudentIds: async (userId) =>
        userId === "u-3" ? ["stu-3", "stu-owned"] : [],
      countActiveStudents: async ({ studentId, ownedIds }) =>
        studentId === "stu-3" && ownedIds.includes("stu-owned") ? 1 : 0,
      applyDeparture: async (input) => {
        applied.push(input);
      },
      log: (line) => {
        logs.push(JSON.parse(line) as Record<string, unknown>);
      },
    },
    { apply: false },
  );

  assert.deepEqual(cursors, [undefined, "u-2", "u-6"]);
  assert.deepEqual(applied, []);
  assert.deepEqual(summary, {
    mode: "dry-run",
    eligible: 2,
    skipped: 4,
    confirmed: 0,
  });
  assert.equal(logs.length, 7);
  assert.deepEqual(logs[0], { userId: "u-1", result: "eligible" });
  assert.equal(logs[1]?.result, "manual-review");
  assert.equal(logs[2]?.userId, "u-3");
  assert.equal(logs[2]?.result, "manual-review");
  assert.deepEqual(logs.at(-1), summary);
});

void test("--apply commits explicit GRADUATED departure only for eligible accounts and records counts", async () => {
  const pages: BackfillAccount[][] = [
    [
      account({ id: "u-10" }),
      account({ id: "u-11", tutorAccessRevoked: true }),
      account({ id: "u-12" }),
    ],
    [],
  ];
  const applied: BackfillDepartureInput[] = [];
  const logs: Record<string, unknown>[] = [];

  const summary = await runBackfillSchoolDepartures(
    {
      findGraduatedWithoutDeparture: async () => pages.shift() ?? [],
      findOwnedStudentIds: async () => [],
      countActiveStudents: async () => 0,
      applyDeparture: async (input) => {
        applied.push(input);
      },
      log: (line) => {
        logs.push(JSON.parse(line) as Record<string, unknown>);
      },
    },
    { apply: true },
  );

  assert.deepEqual(summary, {
    mode: "apply",
    eligible: 2,
    skipped: 1,
    confirmed: 2,
  });
  assert.deepEqual(applied, [
    {
      userId: "u-10",
      action: "GRADUATED",
      expectedRevision: 0,
      explanation: BACKFILL_EXPLANATION,
    },
    {
      userId: "u-12",
      action: "GRADUATED",
      expectedRevision: 0,
      explanation: BACKFILL_EXPLANATION,
    },
  ]);
  assert.deepEqual(logs[0], { userId: "u-10", result: "applying" });
  assert.equal(logs[1]?.result, "manual-review");
  assert.deepEqual(logs[2], { userId: "u-12", result: "applying" });
  assert.deepEqual(logs[3], summary);
});

void test("--apply processes >100 rows across multiple pages without skipping rows when departures mutate the filter", async () => {
  type Row = BackfillAccount & { hasDeparture: boolean };
  const rows: Row[] = [];
  for (let i = 1; i <= 250; i++) {
    const id = `u-${String(i).padStart(3, "0")}`;
    rows.push({
      ...account({
        id,
        // Sprinkle merged, recovery-voided, and suspended rows including right on page boundaries (100, 200).
        mergedIntoId: i === 50 || i === 100 ? "u-survivor" : null,
        recoveryVoidedAt: i === 101 || i === 200 ? new Date("2026-01-01") : null,
        suspendedAt: i === 150 ? new Date("2026-02-01") : null,
      }),
      hasDeparture: false,
    });
  }

  const appliedIds: string[] = [];
  const summary = await runBackfillSchoolDepartures(
    {
      findGraduatedWithoutDeparture: async (cursor) => {
        const query = buildGraduatedWithoutDepartureQuery(cursor);
        const gt =
          "id" in query.where && query.where.id && "gt" in query.where.id
            ? query.where.id.gt
            : undefined;
        return rows
          .filter(
            (r) =>
              !r.hasDeparture &&
              r.mergedIntoId === null &&
              r.recoveryVoidedAt === null &&
              (gt === undefined || r.id > gt),
          )
          .sort((a, b) => a.id.localeCompare(b.id))
          .slice(0, query.take);
      },
      findOwnedStudentIds: async () => [],
      countActiveStudents: async () => 0,
      applyDeparture: async (input) => {
        const target = rows.find((r) => r.id === input.userId);
        assert.ok(target, `Expected row ${input.userId}`);
        assert.equal(target.mergedIntoId, null);
        assert.equal(target.recoveryVoidedAt, null);
        assert.equal(target.hasDeparture, false);
        // Mutate the filter predicate mid-iteration, just like inserting SchoolDeparture in PostgreSQL.
        target.hasDeparture = true;
        appliedIds.push(input.userId);
      },
      log: () => undefined,
    },
    { apply: true },
  );

  // 250 total: 4 excluded by query (50, 100, 101, 200), 1 skipped by shouldSkip (150), 245 confirmed.
  assert.equal(summary.eligible, 245);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.confirmed, 245);
  assert.equal(appliedIds.length, 245);
  assert.equal(new Set(appliedIds).size, 245);
  assert.ok(appliedIds.includes("u-099"));
  assert.ok(appliedIds.includes("u-102"));
  assert.ok(appliedIds.includes("u-199"));
  assert.ok(appliedIds.includes("u-201"));
  assert.ok(appliedIds.includes("u-250"));
  assert.ok(!appliedIds.includes("u-050"));
  assert.ok(!appliedIds.includes("u-100"));
  assert.ok(!appliedIds.includes("u-101"));
  assert.ok(!appliedIds.includes("u-150"));
  assert.ok(!appliedIds.includes("u-200"));
});

void test("--apply never invokes applyDeparture on merged or recovery-voided accounts returned directly", async () => {
  const pages: BackfillAccount[][] = [
    [
      account({ id: "u-merged", mergedIntoId: "u-live" }),
      account({ id: "u-voided", recoveryVoidedAt: new Date("2026-03-01") }),
      account({ id: "u-ok" }),
    ],
    [],
  ];
  const appliedIds: string[] = [];
  const summary = await runBackfillSchoolDepartures(
    {
      findGraduatedWithoutDeparture: async () => pages.shift() ?? [],
      findOwnedStudentIds: async () => [],
      countActiveStudents: async () => 0,
      applyDeparture: async (input) => {
        appliedIds.push(input.userId);
      },
      log: () => undefined,
    },
    { apply: true },
  );
  assert.deepEqual(appliedIds, ["u-ok"]);
  assert.deepEqual(summary, {
    mode: "apply",
    eligible: 1,
    skipped: 2,
    confirmed: 1,
  });
});
