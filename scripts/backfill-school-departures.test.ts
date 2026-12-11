/** Offline unit tests for scripts/backfill-school-departures.ts; no DB needed. */
import assert from "node:assert/strict";
import test from "node:test";
import {
  BACKFILL_EXPLANATION,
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

void test("shouldSkipBackfillAccount flags suspended, revoked, VIEWER, and active-student accounts", () => {
  assert.equal(shouldSkipBackfillAccount(account(), 0), false);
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
