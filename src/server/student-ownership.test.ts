import { describe, expect, it, vi } from "vitest";
import type { DomainDb } from "./transactions";
import { ownedStudentIds } from "./student-ownership";

type MockUser = {
  id: string;
  studentId: string | null;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
};

type MockRetiredHistory = {
  sourceUserId: string;
  readerUserId: string | null;
  state: string;
};

function makeDb(
  userOrUsers:
    | Omit<MockUser, "id">
    | MockUser[]
    | null,
  records: Array<{ tuteeId: string; userId?: string }> = [],
  retiredHistory: MockRetiredHistory[] = [],
) {
  const users: MockUser[] = Array.isArray(userOrUsers)
    ? userOrUsers
    : userOrUsers
      ? [{ id: "single", ...userOrUsers }]
      : [];
  const isSingle = !Array.isArray(userOrUsers);
  return {
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        isSingle
          ? (users[0] ?? null)
          : (users.find((u) => u.id === where.id) ?? null),
      ),
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: {
            id?: { in: string[] };
            mergedIntoId?: { not: null } | null;
            recoveryVoidedAt?: null;
          };
        }) =>
          users.filter(
            (u) =>
              (!where.id || where.id.in.includes(u.id)) &&
              (where.mergedIntoId === undefined
                ? true
                : where.mergedIntoId === null
                  ? u.mergedIntoId === null
                  : u.mergedIntoId !== null) &&
              (where.recoveryVoidedAt !== null || u.recoveryVoidedAt === null),
          ),
      ),
    },
    retiredHistoryOwnership: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: { readerUserId: string; state: string };
        }) =>
          retiredHistory
            .filter(
              (row) =>
                row.readerUserId === where.readerUserId &&
                row.state === where.state,
            )
            .map((row) => ({ sourceUserId: row.sourceUserId })),
      ),
    },
    studentProfileOwnership: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: { userId?: string | { in: string[] } };
        }) => {
          const allowed =
            typeof where.userId === "string"
              ? [where.userId]
              : where.userId?.in;
          return records
            .filter(
              (r) =>
                !allowed || r.userId === undefined || allowed.includes(r.userId),
            )
            .map((r) => ({ tuteeId: r.tuteeId }));
        },
      ),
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

  it("includes retained student IDs across assigned 3-hop RetiredHistoryOwnership while respecting quarantine, reassignment, and voiding", async () => {
    const users: MockUser[] = [
      { id: "X", studentId: null, mergedIntoId: "Y", recoveryVoidedAt: null },
      { id: "Y", studentId: null, mergedIntoId: "Z", recoveryVoidedAt: null },
      { id: "Z", studentId: "tutee-z", mergedIntoId: null, recoveryVoidedAt: null },
      { id: "Q", studentId: null, mergedIntoId: "Z", recoveryVoidedAt: null },
      { id: "R", studentId: null, mergedIntoId: "Z", recoveryVoidedAt: null },
      {
        id: "V",
        studentId: null,
        mergedIntoId: "Z",
        recoveryVoidedAt: new Date("2026-10-01T00:00:00Z"),
      },
      { id: "D", studentId: null, mergedIntoId: null, recoveryVoidedAt: null },
    ];
    const records = [
      { userId: "X", tuteeId: "tutee-x" },
      { userId: "Y", tuteeId: "tutee-y" },
      { userId: "Q", tuteeId: "tutee-q" },
      { userId: "R", tuteeId: "tutee-r" },
      { userId: "V", tuteeId: "tutee-v" },
    ];
    const retiredHistory: MockRetiredHistory[] = [
      { sourceUserId: "X", readerUserId: "Z", state: "ASSIGNED" },
      { sourceUserId: "Y", readerUserId: "Z", state: "ASSIGNED" },
      { sourceUserId: "Q", readerUserId: null, state: "QUARANTINED" },
      { sourceUserId: "R", readerUserId: "D", state: "ASSIGNED" },
      { sourceUserId: "V", readerUserId: "Z", state: "ASSIGNED" },
    ];
    const db = makeDb(users, records, retiredHistory);

    await expect(ownedStudentIds(db, "Z")).resolves.toEqual([
      "tutee-x",
      "tutee-y",
      "tutee-z",
    ]);
    await expect(ownedStudentIds(db, "D")).resolves.toEqual(["tutee-r"]);
    await expect(ownedStudentIds(db, "X")).resolves.toEqual([]);
    await expect(ownedStudentIds(db, "Q")).resolves.toEqual([]);
  });
});
