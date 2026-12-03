import { describe, expect, it, vi } from "vitest";
import type { DomainDb } from "./transactions";
import { ownedStudentIds } from "./student-ownership";

function makeDb(
  user: {
    studentId: string | null;
    mergedIntoId: string | null;
    recoveryVoidedAt: Date | null;
  } | null,
  records: Array<{ tuteeId: string }> = [],
) {
  return {
    user: {
      findUnique: vi.fn(async () => user),
    },
    studentProfileOwnership: {
      findMany: vi.fn(async () => records),
    },
  } as unknown as DomainDb;
}

describe("ownedStudentIds", () => {
  it("returns deduplicated owned student IDs for an active account", async () => {
    const db = makeDb(
      {
        studentId: "tutee-current",
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
      [{ tuteeId: "tutee-history-1" }, { tuteeId: "tutee-current" }],
    );

    await expect(ownedStudentIds(db, "user-active")).resolves.toEqual([
      "tutee-history-1",
      "tutee-current",
    ]);
  });

  it("returns only retained ownership records when active user has no current studentId", async () => {
    const db = makeDb(
      {
        studentId: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
      [{ tuteeId: "tutee-history-1" }, { tuteeId: "tutee-history-2" }],
    );

    await expect(ownedStudentIds(db, "user-alumni")).resolves.toEqual([
      "tutee-history-1",
      "tutee-history-2",
    ]);
  });

  it("returns [] when the account is missing", async () => {
    const db = makeDb(null, [{ tuteeId: "tutee-orphan" }]);

    await expect(ownedStudentIds(db, "user-missing")).resolves.toEqual([]);
  });

  it("returns [] when mergedIntoId is set on a retired account", async () => {
    const db = makeDb(
      {
        studentId: "tutee-current",
        mergedIntoId: "user-survivor",
        recoveryVoidedAt: null,
      },
      [{ tuteeId: "tutee-history-1" }],
    );

    await expect(ownedStudentIds(db, "user-merged")).resolves.toEqual([]);
  });

  it("returns [] when recoveryVoidedAt is set on a voided account", async () => {
    const db = makeDb(
      {
        studentId: "tutee-current",
        mergedIntoId: null,
        recoveryVoidedAt: new Date("2026-10-01T00:00:00Z"),
      },
      [{ tuteeId: "tutee-history-1" }],
    );

    await expect(ownedStudentIds(db, "user-voided")).resolves.toEqual([]);
  });
});
