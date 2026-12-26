import { describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";
import { monthlyHoursCsv, type MonthlyHoursSnapshot } from "./monthly-hours";

function mockReportDb(id: string, snapshot: MonthlyHoursSnapshot): DomainDb {
  return {
    monthlyHoursReport: {
      findUnique: vi.fn(async () => ({
        id,
        month: snapshot.month,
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
}

describe("monthly-hours IEEE-754 drift cleaning (#1446)", () => {
  it("cleans 0.1 + 0.2 and 50/60 + 45/60 + 70/60 totals in CSV export", async () => {
    const csv = await monthlyHoursCsv(
      mockReportDb("rep-1", {
        schemaVersion: 1,
        month: "2025-10",
        rows: [
          {
            tutorId: "t-1",
            englishName: "Alice",
            active: true,
            sessions: 1,
            adjustmentCount: 2,
            earned: 0.1,
            extras: 50 / 60,
            punishments: 0.1,
            total: 50 / 60,
          },
          {
            tutorId: "t-2",
            englishName: "Bob",
            active: true,
            sessions: 1,
            adjustmentCount: 2,
            earned: 0.2,
            extras: 45 / 60,
            punishments: 0.2,
            total: 45 / 60,
          },
          {
            tutorId: "t-3",
            englishName: "Carol",
            active: true,
            sessions: 0,
            adjustmentCount: 1,
            earned: 0,
            extras: 70 / 60,
            punishments: 0,
            total: 70 / 60,
          },
        ],
        totals: {
          tutors: 3,
          sessions: 2,
          earned: 0.1 + 0.2,
          extras: 50 / 60 + 45 / 60 + 70 / 60,
          punishments: 0.1 + 0.2,
          total: 50 / 60 + 45 / 60 + 70 / 60,
        },
      }),
      "rep-1",
    );
    const lines = csv.content.replace(/^\uFEFF/, "").trimEnd().split("\r\n");
    expect(lines.at(-1)).toBe("2025-10,1,,TOTAL,,2,0.3,2.75,0.3,2.75");
    expect(csv.content).not.toContain("2.7500000000000004");
    expect(csv.content).not.toContain("0.30000000000000004");
  });

  it("cleans drifted totals when exporting a legacy persisted snapshot without altering repeating fractions", async () => {
    const csv = await monthlyHoursCsv(
      mockReportDb("rep-legacy", {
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
      }),
      "rep-legacy",
    );
    const lines = csv.content.replace(/^\uFEFF/, "").trimEnd().split("\r\n");
    expect(lines[1]).toBe(
      `2025-10,1,t-1,Alice,Active,1,0.3,${1 / 60},0,${0.1 + 0.2 + 1 / 60}`,
    );
    expect(lines[2]).toBe("2025-10,1,,TOTAL,,1,0.3,2.75,0,2.75");
  });

  it("emits canonical +0 totals for a zero-row snapshot and cleans negative net-total drift", async () => {
    const emptyCsv = await monthlyHoursCsv(
      mockReportDb("rep-empty", {
        schemaVersion: 1,
        month: "2025-10",
        rows: [],
        totals: {
          tutors: 0,
          sessions: 0,
          earned: -0,
          extras: -0,
          punishments: -0,
          total: -0,
        },
      }),
      "rep-empty",
    );
    const emptyLines = emptyCsv.content
      .replace(/^\uFEFF/, "")
      .trimEnd()
      .split("\r\n");
    expect(emptyLines.at(-1)).toBe("2025-10,1,,TOTAL,,0,0,0,0,0");

    const negCsv = await monthlyHoursCsv(
      mockReportDb("rep-neg", {
        schemaVersion: 1,
        month: "2025-10",
        rows: [
          {
            tutorId: "t-1",
            englishName: "Alice",
            active: true,
            sessions: 0,
            adjustmentCount: 1,
            earned: 0,
            extras: 0,
            punishments: 0.1,
            total: -0.1,
          },
          {
            tutorId: "t-2",
            englishName: "Bob",
            active: true,
            sessions: 0,
            adjustmentCount: 1,
            earned: 0,
            extras: 0,
            punishments: 0.2,
            total: -0.2,
          },
        ],
        totals: {
          tutors: 2,
          sessions: 0,
          earned: 0,
          extras: 0,
          punishments: 0.1 + 0.2,
          total: -(0.1 + 0.2),
        },
      }),
      "rep-neg",
    );
    const lines = negCsv.content.replace(/^\uFEFF/, "").trimEnd().split("\r\n");
    expect(lines.at(-1)).toBe("2025-10,1,,TOTAL,,0,0,0,0.3,-0.3");
    expect(negCsv.content).not.toContain("-0.30000000000000004");
  });
});
