import { describe, expect, it, vi } from "vitest";
import {
  confirmAccountAcademics,
  confirmCurrentAccountAcademics,
} from "./academics";
import type { DomainDb } from "./transactions";

function makeAcademicsFixture(options: {
  schoolDeparture: { reason: string | null } | null;
  suspendedAt?: Date | null;
}) {
  const userRow = {
    id: "user-acad-1",
    profileVersion: 2,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    suspendedAt: options.suspendedAt ?? null,
    tutorId: null,
    studentId: null,
    schoolDeparture: options.schoolDeparture,
  };

  const upsertAcademicProfile = vi.fn(async () => ({}));
  const createAcademicConfirmation = vi.fn(async () => ({}));
  const updateUser = vi.fn(async () => ({ profileVersion: 3 }));

  const tx = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => []),
    term: {
      findFirst: vi.fn(async () => ({ schoolYear: "26-27" })),
    },
    programSettings: {
      findUnique: vi.fn(async () => ({ offeredGrades: [9, 10, 11, 12] })),
    },
    user: {
      findUniqueOrThrow: vi.fn(async () => userRow),
      update: updateUser,
    },
    academicProfile: {
      upsert: upsertAcademicProfile,
    },
    academicConfirmation: {
      create: createAcademicConfirmation,
    },
  };

  const db = {
    ...tx,
    $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) =>
      fn(tx),
    ),
  } as unknown as DomainDb;

  return {
    db,
    upsertAcademicProfile,
    createAcademicConfirmation,
    updateUser,
  };
}

describe("academics confirmed SchoolDeparture self-service restriction", () => {
  it("rejects SELF_SERVICE confirmCurrentAccountAcademics when schoolDeparture.reason is confirmed", async () => {
    const f = makeAcademicsFixture({
      schoolDeparture: { reason: "GRADUATED" },
    });

    await expect(
      confirmCurrentAccountAcademics(
        f.db,
        "user-acad-1",
        {
          status: "REPORTED",
          gradeLevel: 11,
          expectedProfileVersion: 2,
          reason: "Self-service update",
        },
        { actorId: "user-acad-1", source: "SELF_SERVICE" },
      ),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message:
        "School departure is confirmed. Ask Head to review your return before participating.",
    });

    expect(f.upsertAcademicProfile).not.toHaveBeenCalled();
    expect(f.createAcademicConfirmation).not.toHaveBeenCalled();
    expect(f.updateUser).not.toHaveBeenCalled();
  });

  it("allows SELF_SERVICE academic updates for returned accounts (reason: null) and non-departed accounts", async () => {
    for (const schoolDeparture of [null, { reason: null }]) {
      const f = makeAcademicsFixture({ schoolDeparture });
      const res = await confirmCurrentAccountAcademics(
        f.db,
        "user-acad-1",
        {
          status: "REPORTED",
          gradeLevel: 11,
          expectedProfileVersion: 2,
          reason: "Self-service update",
        },
        { actorId: "user-acad-1", source: "SELF_SERVICE" },
      );
      expect(res).toEqual({ profileVersion: 3 });
      expect(f.upsertAcademicProfile).toHaveBeenCalledTimes(1);
      expect(f.updateUser).toHaveBeenCalledTimes(1);
    }
  });

  it("still allows staff academic corrections for accounts with confirmed schoolDeparture", async () => {
    const f = makeAcademicsFixture({
      schoolDeparture: { reason: "TRANSFERRED" },
    });

    const res = await confirmAccountAcademics(
      f.db,
      "user-acad-1",
      {
        status: "GRADUATED",
        gradeLevel: null,
        schoolYear: null,
        expectedProfileVersion: 2,
        reason: "Staff academic correction",
      },
      { actorId: "admin-1", source: "ADMIN_CORRECTION" },
    );

    expect(res).toEqual({ profileVersion: 3 });
    expect(f.upsertAcademicProfile).toHaveBeenCalledTimes(1);
    expect(f.updateUser).toHaveBeenCalledTimes(1);
  });
});
