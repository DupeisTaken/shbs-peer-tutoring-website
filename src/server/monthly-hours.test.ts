import { describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";
import { buildMonthlyHoursSnapshot, monthlyHoursCsv } from "./monthly-hours";

describe("monthly-hours IEEE-754 drift cleaning (#1446)", () => {
  it("cleans 0.1 + 0.2 and 50/60 + 45/60 + 70/60 totals in buildMonthlyHoursSnapshot and CSV export", async () => {
    const tutors = [
      { id: "t-1", englishName: "Alice", status: "ACTIVE" },
      { id: "t-2", englishName: "Bob", status: "ACTIVE" },
      { id: "t-3", englishName: "Carol", status: "ACTIVE" },
    ];
    const sessions = [
      { id: "s-1", tutorId: "t-1", mergeGroupId: null, shCount: 0.1 },
      { id: "s-2", tutorId: "t-2", mergeGroupId: null, shCount: 0.2 },
    ];
    const adjustments = [
      {
        tutorId: "t-1",
        type: "EXTRA",
        _sum: { amount: 50 / 60 },
        _count: { _all: 1 },
      },
      {
        tutorId: "t-2",
        type: "EXTRA",
        _sum: { amount: 45 / 60 },
        _count: { _all: 1 },
      },
      {
        tutorId: "t-3",
        type: "EXTRA",
        _sum: { amount: 70 / 60 },
        _count: { _all: 1 },
      },
      {
        tutorId: "t-1",
        type: "PUNISHMENT",
        _sum: { amount: 0.1 },
        _count: { _all: 1 },
      },
      {
        tutorId: "t-2",
        type: "PUNISHMENT",
        _sum: { amount: 0.2 },
        _count: { _all: 1 },
      },
    ];
    const mockDb = {
      tutor: { findMany: vi.fn(async () => tutors) },
      session: { findMany: vi.fn(async () => sessions) },
      serviceHourAdjustment: { groupBy: vi.fn(async () => adjustments) },
      sessionTutee: { findMany: vi.fn(async () => []) },
    } as unknown as DomainDb;

    const snapshot = await buildMonthlyHoursSnapshot(mockDb, "2025-10");
    expect(snapshot.totals).toEqual({
      tutors: 3,
      sessions: 2,
      earned: 0.3,
      extras: 2.75,
      punishments: 0.3,
      total: 2.75,
    });

    const csvDb = {
      monthlyHoursReport: {
        findUnique: vi.fn(async () => ({
          id: "rep-1",
          month: "2025-10",
          revision: 1,
          generatedAt: new Date("2025-11-03T01:00:00Z"),
          dueAt: null,
          timeZone: "Asia/Shanghai",
          configVersion: 1,
          reason: null,
          contentHash: "a".repeat(64),
          snapshot,
          intendedRecipients: [],
          deliveries: [],
        })),
      },
    } as unknown as DomainDb;

    const csv = await monthlyHoursCsv(csvDb, "rep-1");
    const lines = csv.content.replace(/^\uFEFF/, "").trimEnd().split("\r\n");
    expect(lines.at(-1)).toBe("2025-10,1,,TOTAL,,2,0.3,2.75,0.3,2.75");
    expect(csv.content).not.toContain("2.7500000000000004");
    expect(csv.content).not.toContain("0.30000000000000004");
  });

  it("cleans drifted totals when exporting a legacy persisted snapshot without altering repeating fractions", async () => {
    const csvDb = {
      monthlyHoursReport: {
        findUnique: vi.fn(async () => ({
          id: "rep-legacy",
          month: "2025-10",
          revision: 1,
          generatedAt: new Date("2025-11-03T01:00:00Z"),
          dueAt: null,
          timeZone: "Asia/Shanghai",
          configVersion: 1,
          reason: null,
          contentHash: "a".repeat(64),
          snapshot: {
            schemaVersion: 1,
            month: "2025-10",
            rows: [
              {
                tutorId: "t-1",
                englishName: "Alice",
                active: true,
                sessions: 1,
                adjustmentCount: 1,
                earned: 0.1 + 0.2,
                extras: 1 / 60,
                punishments: 0,
                total: 0.1 + 0.2 + 1 / 60,
              },
            ],
            totals: {
              tutors: 1,
              sessions: 1,
              earned: 0.1 + 0.2,
              extras: 50 / 60 + 45 / 60 + 70 / 60,
              punishments: -0,
              total: 50 / 60 + 45 / 60 + 70 / 60,
            },
          },
          intendedRecipients: [],
          deliveries: [],
        })),
      },
    } as unknown as DomainDb;

    const csv = await monthlyHoursCsv(csvDb, "rep-legacy");
    const lines = csv.content.replace(/^\uFEFF/, "").trimEnd().split("\r\n");
    expect(lines[1]).toBe(
      `2025-10,1,t-1,Alice,Active,1,0.3,${1 / 60},0,${0.1 + 0.2 + 1 / 60}`,
    );
    expect(lines[2]).toBe("2025-10,1,,TOTAL,,1,0.3,2.75,0,2.75");
  });

  it("emits canonical +0 totals for a zero-row snapshot and cleans negative net-total drift", async () => {
    const emptyDb = {
      tutor: { findMany: vi.fn(async () => []) },
      session: { findMany: vi.fn(async () => []) },
      serviceHourAdjustment: { groupBy: vi.fn(async () => []) },
      sessionTutee: { findMany: vi.fn(async () => []) },
    } as unknown as DomainDb;

    const emptySnapshot = await buildMonthlyHoursSnapshot(emptyDb, "2025-10");
    expect(emptySnapshot.rows).toEqual([]);
    expect(emptySnapshot.totals).toEqual({
      tutors: 0,
      sessions: 0,
      earned: 0,
      extras: 0,
      punishments: 0,
      total: 0,
    });
    for (const value of Object.values(emptySnapshot.totals)) {
      expect(Object.is(value, -0)).toBe(false);
    }

    const negDb = {
      tutor: {
        findMany: vi.fn(async () => [
          { id: "t-1", englishName: "Alice", status: "ACTIVE" },
          { id: "t-2", englishName: "Bob", status: "ACTIVE" },
        ]),
      },
      session: { findMany: vi.fn(async () => []) },
      serviceHourAdjustment: {
        groupBy: vi.fn(async () => [
          {
            tutorId: "t-1",
            type: "PUNISHMENT",
            _sum: { amount: 0.1 },
            _count: { _all: 1 },
          },
          {
            tutorId: "t-2",
            type: "PUNISHMENT",
            _sum: { amount: 0.2 },
            _count: { _all: 1 },
          },
        ]),
      },
      sessionTutee: { findMany: vi.fn(async () => []) },
    } as unknown as DomainDb;

    const negSnapshot = await buildMonthlyHoursSnapshot(negDb, "2025-10");
    expect(negSnapshot.totals).toEqual({
      tutors: 2,
      sessions: 0,
      earned: 0,
      extras: 0,
      punishments: 0.3,
      total: -0.3,
    });

    const csvDb = {
      monthlyHoursReport: {
        findUnique: vi.fn(async () => ({
          id: "rep-neg",
          month: "2025-10",
          revision: 1,
          generatedAt: new Date("2025-11-03T01:00:00Z"),
          dueAt: null,
          timeZone: "Asia/Shanghai",
          configVersion: 1,
          reason: null,
          contentHash: "b".repeat(64),
          snapshot: negSnapshot,
          intendedRecipients: [],
          deliveries: [],
        })),
      },
    } as unknown as DomainDb;

    const csv = await monthlyHoursCsv(csvDb, "rep-neg");
    const lines = csv.content.replace(/^\uFEFF/, "").trimEnd().split("\r\n");
    expect(lines.at(-1)).toBe("2025-10,1,,TOTAL,,0,0,0,0.3,-0.3");
    expect(csv.content).not.toContain("-0.30000000000000004");
  });
});
