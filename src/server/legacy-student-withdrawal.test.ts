import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TransactionDb } from "./transactions";
import {
  applyLegacyStudentWithdrawal,
  ownedLegacyParticipation,
} from "./legacy-student-withdrawal";
const controls = vi.hoisted(() => ({
  consume: vi.fn(),
  policy: vi.fn(),
  lockPolicy: vi.fn(),
}));
vi.mock("./student-workflow", () => ({
  consumeStudentAction: controls.consume,
}));
vi.mock("./policy-acceptance", () => ({
  requirePolicy: controls.policy,
  lockPolicy: controls.lockPolicy,
}));

function fixture() {
  const lockLog: string[] = [];
  const db = {
    $executeRaw: vi.fn(async (parts: TemplateStringsArray, ...values: unknown[]) => {
      if (parts.join("?").includes("pg_advisory_xact_lock")) {
        const key = typeof values[0] === "string" ? values[0] : "";
        lockLog.push(`lock:${key}`);
      }
      return 1;
    }),
    $queryRaw: vi.fn(async (parts: TemplateStringsArray, ...values: unknown[]) => {
      const sql = parts.join("?");
      if (sql.includes('FROM "User"') && sql.includes("FOR SHARE")) {
        const userId = typeof values[0] === "string" ? values[0] : "";
        lockLog.push(`user-share:${userId}`);
      }
      return [{ id: values[0] ?? "owner" }];
    }),
    user: {
      findUnique: vi.fn().mockResolvedValue({
        id: "owner",
        role: "STUDENT",
        studentId: "student",
        tuteeMember: true,
        email: "owner@example.test",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      }),
      findMany: vi.fn().mockResolvedValue([{ id: "admin", role: "ADMIN" }]),
    },
    schoolDeparture: { findUnique: vi.fn().mockResolvedValue(null) },
    studentProfileOwnership: { findMany: vi.fn().mockResolvedValue([]) },
    term: { findFirst: vi.fn().mockResolvedValue({ id: "current", name: "Autumn 2026" }) },
    tutee: {
      findUnique: vi.fn().mockResolvedValue({
        id: "student",
        englishName: "Morgan Student",
        status: "ACTIVE",
        intakeTermId: "current",
        pairings: [],
      }),
      update: vi.fn(),
    },
    studentSurvey: { findUnique: vi.fn().mockResolvedValue(null) },
    studentRequestReview: {
      count: vi.fn().mockResolvedValue(0),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    notification: { createMany: vi.fn() },
    studentQuarterBlock: { upsert: vi.fn() },
    pairingTutee: { deleteMany: vi.fn() },
  };
  controls.lockPolicy.mockImplementation(async (_tx: unknown, slug: string) => {
    lockLog.push(`policy:${slug}`);
  });
  return { mock: db, db: db as unknown as TransactionDb, lockLog };
}
beforeEach(() => vi.clearAllMocks());
describe("manual student withdrawal ownership and policy", () => {
  it("rejects another student's ID even when contact details could match", async () => {
    const { db, mock } = fixture();
    await expect(
      applyLegacyStudentWithdrawal(
        db,
        "owner",
        "somebody-else",
        "Leaving",
        "ticket",
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mock.studentRequestReview.create).not.toHaveBeenCalled();
    expect(controls.consume).not.toHaveBeenCalled();
  });
  it("accepts retained explicit ownership and rejects suspended, merged, voided, viewer, non-member, and departed accounts", async () => {
    const { db, mock } = fixture();
    const baseUser = {
      id: "owner",
      role: "STUDENT",
      studentId: "student",
      tuteeMember: true,
      email: "owner@example.test",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
    };
    mock.user.findUnique.mockResolvedValue({
      ...baseUser,
      studentId: "new-profile",
    });
    mock.studentProfileOwnership.findMany.mockResolvedValue([
      { tuteeId: "student" },
    ]);
    await expect(
      ownedLegacyParticipation(db, "owner", "student"),
    ).resolves.toHaveProperty("student.id", "student");
    for (const bad of [
      { ...baseUser, suspendedAt: new Date() },
      { ...baseUser, mergedIntoId: "canonical-user" },
      { ...baseUser, recoveryVoidedAt: new Date() },
      { ...baseUser, role: "VIEWER" },
      { ...baseUser, tuteeMember: false },
    ]) {
      mock.user.findUnique.mockResolvedValue(bad);
      await expect(
        ownedLegacyParticipation(db, "owner", "student"),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    mock.user.findUnique.mockResolvedValue(baseUser);
    mock.schoolDeparture.findUnique.mockResolvedValue({
      userId: "owner",
      reason: "GRADUATED",
    });
    await expect(
      ownedLegacyParticipation(db, "owner", "student"),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
  it("acquires program:period -> username-namespace -> User FOR SHARE -> policy:tutee-policy -> legacy-student in canonical order", async () => {
    const { db, lockLog } = fixture();
    await applyLegacyStudentWithdrawal(
      db,
      "owner",
      "student",
      "Leaving",
      "ticket",
    );
    expect(lockLog).toEqual([
      "lock:program:period",
      "lock:identity:username-namespace",
      "user-share:owner",
      "policy:tutee-policy",
      "lock:legacy-student:student",
    ]);
  });
  it("requires policy and an account-bound timed confirmation without ending participation", async () => {
    const { db, mock } = fixture();
    await applyLegacyStudentWithdrawal(
      db,
      "owner",
      "student",
      "Leaving",
      "ticket",
    );
    expect(controls.lockPolicy).toHaveBeenCalledWith(db, "tutee-policy");
    expect(controls.policy).toHaveBeenCalledWith(db, "owner", "tutee-policy");
    expect(controls.consume).toHaveBeenCalledWith(
      db,
      "ticket",
      "owner",
      "ABORT",
      "legacy:student",
    );
    expect(mock.studentRequestReview.create).toHaveBeenCalledWith({
      data: {
        legacyTuteeId: "student",
        legacyIntakeTermId: "current",
        kind: "STUDENT_ABORT",
        requestedByUserId: "owner",
        reason: "Leaving",
      },
    });
    expect(mock.pairingTutee.deleteMany).not.toHaveBeenCalled();
    expect(mock.notification.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          userId: "admin",
          context: {
            inAppDetail: {
              en: "Morgan Student requested to withdraw for Autumn 2026. Tutoring continues until approved.",
              zh: "Morgan Student 申请退出 Autumn 2026 的辅导，批准前继续进行。",
            },
          },
        }),
      ],
    });
    expect(
      JSON.stringify(mock.notification.createMany.mock.calls),
    ).not.toContain("Leaving");
  });
  it("supports the active primary manual profile before its first pairing and rejects inactive profiles", async () => {
    const { db, mock } = fixture();
    mock.tutee.findUnique.mockResolvedValue({
      id: "student",
      englishName: "Morgan Student",
      status: "ACTIVE",
      intakeTermId: null,
      pairings: [],
    });
    await expect(
      ownedLegacyParticipation(db, "owner", "student"),
    ).resolves.toHaveProperty("student.id", "student");
    mock.tutee.findUnique.mockResolvedValue({
      id: "student",
      englishName: "Morgan Student",
      status: "INACTIVE",
      intakeTermId: null,
      pairings: [],
    });
    await expect(
      ownedLegacyParticipation(db, "owner", "student"),
    ).rejects.toThrow("no current");
  });
  it("blocks duplicate submissions and stale or survey-backed enrollments", async () => {
    const { db, mock } = fixture();
    mock.studentRequestReview.count.mockResolvedValue(1);
    await expect(
      applyLegacyStudentWithdrawal(db, "owner", "student", "Leaving", "ticket"),
    ).rejects.toThrow("already awaiting review");
    mock.studentSurvey.findUnique.mockResolvedValue({ id: "survey" });
    await expect(
      ownedLegacyParticipation(db, "owner", "student"),
    ).rejects.toThrow("no current");
  });
});
