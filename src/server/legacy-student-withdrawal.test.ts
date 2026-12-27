import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TransactionDb } from "./transactions";
import {
  applyLegacyStudentWithdrawal,
  ownedLegacyParticipation,
} from "./legacy-student-withdrawal";
import {
  applyQuarterWithdrawal,
  lockQuarterWithdrawalScope,
} from "./student-quarter-withdrawal";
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
    retiredHistoryOwnership: { findMany: vi.fn().mockResolvedValue([]) },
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

describe("manual quarter withdrawal disbanded pairing reservation release (#1295)", () => {
  type PairingRow = {
    id: string;
    termId: string;
    tutorId: string;
    subject: string;
    groupId: string | null;
    scheduleConfirmed: boolean;
    dayOfWeek: number;
    startMin: number;
    endMin: number;
    roomId: string | null;
    roomNeedsAssignment: boolean;
    roomShortageKey: string | null;
    roomVersion: number;
  };

  function quarterWithdrawalFixture() {
    const now = new Date("2026-10-30T12:00:00Z");
    const createdAt = new Date("2026-10-01T00:00:00Z");
    const lockLog: string[] = [];
    const pairings = new Map<string, PairingRow>([
      [
        "disbanded-pairing",
        {
          id: "disbanded-pairing",
          termId: "current",
          tutorId: "tutor-1",
          subject: "Mathematics",
          groupId: null,
          scheduleConfirmed: true,
          dayOfWeek: 1,
          startMin: 900,
          endMin: 960,
          roomId: "room-a",
          roomNeedsAssignment: false,
          roomShortageKey: null,
          roomVersion: 2,
        },
      ],
      [
        "shared-pairing",
        {
          id: "shared-pairing",
          termId: "current",
          tutorId: "tutor-2",
          subject: "Physics",
          groupId: null,
          scheduleConfirmed: true,
          dayOfWeek: 2,
          startMin: 900,
          endMin: 960,
          roomId: "room-b",
          roomNeedsAssignment: false,
          roomShortageKey: null,
          roomVersion: 4,
        },
      ],
    ]);
    const tuteeStatus = new Map<string, "ACTIVE" | "PENDING" | "INACTIVE">([
      ["student", "ACTIVE"],
      ["peer-student", "ACTIVE"],
    ]);
    let pairingTutees: { pairingId: string; tuteeId: string }[] = [
      { pairingId: "disbanded-pairing", tuteeId: "student" },
      { pairingId: "shared-pairing", tuteeId: "student" },
      { pairingId: "shared-pairing", tuteeId: "peer-student" },
    ];
    const review = {
      id: "review-manual-1",
      surveyId: null,
      legacyTuteeId: "student",
      legacyIntakeTermId: "current",
      kind: "STUDENT_ABORT",
      state: "PENDING",
      requestedByUserId: "owner",
      pairingId: null,
      createdAt,
      resolvedAt: null,
      resolvedByUserId: null,
    };
    const owner = {
      id: "owner",
      studentId: "student",
      email: "owner@example.test",
      sessionVersion: 1,
      historyAccessRevision: 0,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
    };
    const txMock = {
      $executeRaw: vi.fn(
        async (parts: TemplateStringsArray, ...values: unknown[]) => {
          const sql = parts.join("?");
          if (sql.includes("pg_advisory_xact_lock")) {
            const key = typeof values[0] === "string" ? values[0] : "";
            lockLog.push(`lock:${key}`);
          }
          return 1;
        },
      ),
      $queryRaw: vi.fn(
        async (
          parts: TemplateStringsArray | { strings?: readonly string[]; values?: readonly unknown[] },
          ...values: unknown[]
        ) => {
          const sql = Array.isArray(parts)
            ? parts.join("?")
            : Array.isArray((parts as { strings?: readonly string[] })?.strings)
              ? (parts as { strings: readonly string[] }).strings.join("?")
              : "";
          const params = Array.isArray(parts)
            ? values
            : ((parts as { values?: readonly unknown[] })?.values ?? []);
          if (sql.includes('FROM "SessionParticipantExecution"')) return [];
          if (sql.includes('FROM "User"') && sql.includes("FOR UPDATE")) {
            const userId = typeof params[0] === "string" ? params[0] : "";
            lockLog.push(`user-update:${userId}`);
          }
          return [];
        },
      ),
      studentRequestReview: {
        findUnique: vi.fn(async () => review),
        findUniqueOrThrow: vi.fn(async () => review),
        findMany: vi.fn(async () => [review]),
        update: vi.fn(async () => ({ ...review, state: "APPROVED" })),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      studentSurvey: {
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
        count: vi.fn(async () => 0),
      },
      user: {
        findUnique: vi.fn(async () => owner),
        findMany: vi.fn(async ({ where }: { where?: { studentId?: { in?: string[] }; mergedIntoId?: string } }) => {
          if (where?.mergedIntoId) return [];
          if (where?.studentId?.in?.includes("student")) {
            return [{ id: "owner", studentId: "student" }];
          }
          return [];
        }),
      },
      studentProfileOwnership: {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => null),
      },
      term: {
        findUnique: vi.fn(async () => ({
          id: "current",
          active: true,
          createdAt,
        })),
        findFirst: vi.fn(async () => ({ id: "current" })),
      },
      participantConsolidation: {
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
      },
      pairingExecutionSuccessor: {
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
      },
      tutee: {
        findMany: vi.fn(async () => [
          {
            id: "student",
            status: tuteeStatus.get("student")!,
            intakeTermId: "current",
          },
        ]),
        findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          status: tuteeStatus.get(where.id) ?? "ACTIVE",
          intakeTermId: "current",
          createdAt,
        })),
        update: vi.fn(
          async ({
            where,
            data,
          }: {
            where: { id: string };
            data: { status: "ACTIVE" | "PENDING" | "INACTIVE" };
          }) => {
            tuteeStatus.set(where.id, data.status);
            return { id: where.id, status: data.status };
          },
        ),
      },
      pairingTutee: {
        findMany: vi.fn(
          async ({
            where,
          }: {
            where?: { tuteeId?: { in?: string[]; notIn?: string[] } };
          }) => {
            if (where?.tuteeId?.notIn) return [];
            const allowed = where?.tuteeId?.in;
            return pairingTutees.filter(
              (link) => !allowed || allowed.includes(link.tuteeId),
            );
          },
        ),
        count: vi.fn(
          async ({
            where,
          }: {
            where?: { pairingId?: string; tuteeId?: string };
          }) =>
            pairingTutees.filter(
              (link) =>
                (!where?.pairingId || link.pairingId === where.pairingId) &&
                (!where?.tuteeId || link.tuteeId === where.tuteeId),
            ).length,
        ),
        deleteMany: vi.fn(
          async ({
            where,
          }: {
            where: { pairingId: string; tuteeId: string };
          }) => {
            const before = pairingTutees.length;
            pairingTutees = pairingTutees.filter(
              (link) =>
                !(
                  link.pairingId === where.pairingId &&
                  link.tuteeId === where.tuteeId
                ),
            );
            return { count: before - pairingTutees.length };
          },
        ),
      },
      pairing: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
          const row = pairings.get(where.id);
          return row ? { id: row.id } : null;
        }),
        findMany: vi.fn(
          async ({
            where,
            select,
          }: {
            where?: { id?: { in?: string[] }; groupId?: { in?: string[] } };
            select?: Record<string, unknown>;
          }) => {
            const ids = where?.id?.in;
            const groupIds = where?.groupId?.in;
            return [...pairings.values()]
              .filter(
                (row) =>
                  (!ids || ids.includes(row.id)) &&
                  (!groupIds || (row.groupId !== null && groupIds.includes(row.groupId))),
              )
              .map((row) => {
                const full: Record<string, unknown> = {
                  ...row,
                  tutees: pairingTutees
                    .filter(
                      (link) =>
                        link.pairingId === row.id &&
                        tuteeStatus.get(link.tuteeId) !== "INACTIVE",
                    )
                    .map((link) => ({ tuteeId: link.tuteeId })),
                };
                if (!select) return full;
                const picked: Record<string, unknown> = {};
                for (const key of Object.keys(select)) {
                  if (select[key]) picked[key] = full[key];
                }
                return picked;
              });
          },
        ),
        updateMany: vi.fn(
          async ({
            where,
            data,
          }: {
            where: { id: { in: string[] } };
            data: {
              groupId?: string | null;
              scheduleConfirmed?: boolean;
              roomId?: string | null;
              roomNeedsAssignment?: boolean;
              roomShortageKey?: string | null;
              roomVersion?: { increment: number };
            };
          }) => {
            let count = 0;
            for (const id of where.id.in) {
              const row = pairings.get(id);
              if (!row) continue;
              if (data.groupId !== undefined) row.groupId = data.groupId;
              if (data.scheduleConfirmed !== undefined)
                row.scheduleConfirmed = data.scheduleConfirmed;
              if (data.roomId !== undefined) row.roomId = data.roomId;
              if (data.roomNeedsAssignment !== undefined)
                row.roomNeedsAssignment = data.roomNeedsAssignment;
              if (data.roomShortageKey !== undefined)
                row.roomShortageKey = data.roomShortageKey;
              if (data.roomVersion?.increment)
                row.roomVersion += data.roomVersion.increment;
              count++;
            }
            return { count };
          },
        ),
      },
      pairingGroup: {
        deleteMany: vi.fn(async () => ({ count: 0 })),
      },
      studentRequestExecutionAssignment: {
        findMany: vi.fn(async () => []),
        count: vi.fn(async () => 0),
      },
      studentQuarterBlock: {
        findMany: vi.fn(async () => []),
        count: vi.fn(async () => 0),
        create: vi.fn(async () => ({ id: "block-1" })),
      },
      historyRowOwnership: {
        findMany: vi.fn(async () => []),
      },
      retiredHistoryOwnership: {
        findMany: vi.fn(async () => []),
      },
      sessionPlan: { findMany: vi.fn(async () => []) },
      sessionPlanParticipant: { findMany: vi.fn(async () => []) },
      sessionPlanContinuationMember: { findMany: vi.fn(async () => []) },
      sessionPlanCohort: { findMany: vi.fn(async () => []) },
      sessionPlanningRequest: { findMany: vi.fn(async () => []) },
      sessionParticipantExecution: { findMany: vi.fn(async () => []) },
      sessionPlanningResponse: { findMany: vi.fn(async () => []) },
      sessionPlanExecution: { findMany: vi.fn(async () => []) },
      sessionResponseExecution: { findMany: vi.fn(async () => []) },
    };

    return {
      tx: txMock as unknown as TransactionDb,
      mock: txMock,
      pairings,
      tuteeStatus,
      getPairingTutees: () => pairingTutees,
      lockLog,
      now,
    };
  }

  it("releases disbanded pairing room reservations and scheduleConfirmed while leaving intact pairings untouched", async () => {
    const { tx, mock, pairings, tuteeStatus, getPairingTutees, lockLog, now } =
      quarterWithdrawalFixture();

    const scope = await lockQuarterWithdrawalScope(tx, {
      reviewId: "review-manual-1",
    });
    const result = await applyQuarterWithdrawal(tx, scope, {
      actorId: "admin",
      now,
    });

    expect(result).toEqual({
      surveyIds: [],
      legacyTuteeIds: ["student"],
      termId: "current",
      ownerId: "owner",
    });
    expect(tuteeStatus.get("student")).toBe("INACTIVE");
    expect(getPairingTutees()).toEqual([
      { pairingId: "shared-pairing", tuteeId: "peer-student" },
    ]);

    // Disbanded standalone pairing releases its room reservation and confirmation.
    expect(pairings.get("disbanded-pairing")).toMatchObject({
      scheduleConfirmed: false,
      roomId: null,
      roomNeedsAssignment: false,
      roomShortageKey: null,
      roomVersion: 3,
    });
    // Intact pairing with remaining active peer keeps its room and confirmation.
    expect(pairings.get("shared-pairing")).toMatchObject({
      scheduleConfirmed: true,
      roomId: "room-b",
      roomNeedsAssignment: false,
      roomShortageKey: null,
      roomVersion: 4,
    });
    expect(mock.pairing.updateMany).toHaveBeenCalledTimes(1);
    expect(mock.pairing.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["disbanded-pairing"] } },
      data: {
        groupId: null,
        scheduleConfirmed: false,
        roomId: null,
        roomNeedsAssignment: false,
        roomShortageKey: null,
        roomVersion: { increment: 1 },
      },
    });
    // Canonical lock order preserved before reservation release.
    expect(lockLog.slice(0, 8)).toEqual([
      "lock:program:period",
      "lock:identity:username-namespace",
      "lock:account-profile:owner",
      "user-update:owner",
      "lock:course-catalogue",
      "lock:planned-room-schedule",
      "lock:session-planning",
      "lock:legacy-student:student",
    ]);
  });
});
