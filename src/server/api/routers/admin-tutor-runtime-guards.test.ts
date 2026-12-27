import type { Session } from "next-auth";
import * as fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../../../generated/prisma";
import type * as AssignmentQualificationModule from "~/server/assignment-qualification";
import type * as StudentSignupManagementModule from "~/server/student-signup-management";
import type * as PolicyAcceptanceModule from "~/server/policy-acceptance";
import type * as CalendarPolicyHistoryModule from "~/server/program/calendar-policy-history";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/assignment-qualification", async (importOriginal) => {
  const actual =
    await importOriginal<typeof AssignmentQualificationModule>();
  return {
    ...actual,
    enforceAssignmentQualification: vi.fn(async () => undefined),
  };
});
vi.mock("~/server/student-signup-management", async (importOriginal) => {
  const actual =
    await importOriginal<typeof StudentSignupManagementModule>();
  return {
    ...actual,
    assertHeadDiscretionarySignupChange: vi.fn(async () => undefined),
  };
});
vi.mock("~/server/policy-acceptance", async (importOriginal) => {
  const actual = await importOriginal<typeof PolicyAcceptanceModule>();
  return {
    ...actual,
    requirePolicy: vi.fn(async () => undefined),
  };
});
vi.mock("~/server/program/calendar-policy-history", async (importOriginal) => {
  const actual =
    await importOriginal<typeof CalendarPolicyHistoryModule>();
  return {
    ...actual,
    readRegularTutoringPausedAt: vi.fn(async () => false),
  };
});

import { createCaller } from "~/server/api/root";
import { adminRouter } from "~/server/api/routers/admin";
import { shouldTriggerAttendanceReview } from "~/server/api/routers/tutor";
import { autoAbsenceCardTuteeIds } from "~/lib/attendance-submission";
import { approvalScope } from "~/server/db-scope";
import { hashPasswordForTest } from "~/test/password-fixture";
import type { AttendanceSubmissionWarning } from "~/server/session-planning";

const HEAD_ID = "clhead0000000000000000900";
const TUTOR_USER_ID = "cltutuser0000000000000900";
const TUTOR_ID = "cltutor000000000000000900";
const TUTEE_ID = "cltutee000000000000000900";
const TARGET_USER_ID = "cltarget00000000000000900";
const ROOM_ID = "clroom0000000000000000900";
const SLOT_ACTIVE_ID = "clslotact0000000000000900";
const SLOT_RETIRED_ID = "clslotret0000000000000900";
const PAIRING_ID = "clpair0000000000000000900";
const HEAD_PASSWORD = "Synthetic-Head-Password-900!";

function makeHeadSession(): Session {
  return {
    user: {
      id: HEAD_ID,
      name: "Synthetic Head",
      email: "head@example.test",
    },
    role: "HEAD",
    tutorId: null,
    historyAccessRevision: 1,
    expires: "2099-01-01T00:00:00.000Z",
  };
}

function makeTutorSession(): Session {
  return {
    user: {
      id: TUTOR_USER_ID,
      name: "Synthetic Tutor",
      email: "tutor@example.test",
    },
    role: "TUTOR",
    tutorId: TUTOR_ID,
    historyAccessRevision: 1,
    expires: "2099-01-01T00:00:00.000Z",
  };
}

function makeBaseAdminTx(overrides: Record<string, unknown> = {}) {
  const headPasswordHash = hashPasswordForTest(HEAD_PASSWORD);
  const actorRow = {
    id: HEAD_ID,
    role: "HEAD",
    name: "Synthetic Head",
    email: "head@example.test",
    passwordHash: headPasswordHash,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    historyAccessRevision: 1,
    emailVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
    mustChangePassword: false,
    tutorId: null,
    tutorAccessRevoked: false,
    studentId: null,
    tuteeMember: false,
    canTranslate: false,
    crewStatus: null,
    schoolDeparture: null,
    schoolDeparturePending: null,
  };
  const tx: Record<string, unknown> = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async (parts: TemplateStringsArray, ...values: unknown[]) => {
      const sql = parts.join("?");
      if (sql.includes('FROM "User"')) return [{ id: values[0] ?? HEAD_ID }];
      if (sql.includes('FROM "Room"')) return [{ id: values[0] ?? ROOM_ID }];
      return [];
    }),
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string } }) =>
        where.id === HEAD_ID ? actorRow : null,
      ),
      findUniqueOrThrow: vi.fn(async () => actorRow),
      update: vi.fn(async () => actorRow),
    },
    programFeature: {
      findMany: vi.fn(async () => [
        { key: "SERVICE_HOURS", enabled: true },
        { key: "DISCIPLINE", enabled: true },
        { key: "AUTO_ASSIGN_ROOMS", enabled: false },
      ]),
    },
    term: {
      findFirst: vi.fn(async () => ({
        id: "term-active",
        schoolYear: "26-27",
        quarter: "Q2",
        name: "26-27 Q2",
        active: true,
      })),
    },
    tutor: {
      findUnique: vi.fn(async () => ({ id: TUTOR_ID, status: "ACTIVE" })),
    },
    room: {
      aggregate: vi.fn(async () => ({ _max: { programOrder: 0 } })),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: ROOM_ID,
        ...data,
      })),
      findUnique: vi.fn(async () => ({ id: ROOM_ID, name: "Room 101" })),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: ROOM_ID,
        ...data,
      })),
      delete: vi.fn(async () => ({ id: ROOM_ID, name: "Room 101" })),
    },
    pairing: {
      count: vi.fn(async () => 0),
    },
    session: {
      count: vi.fn(async () => 0),
    },
    patrolObservation: {
      count: vi.fn(async () => 0),
    },
    sessionPlanCohort: {
      count: vi.fn(async () => 0),
    },
    sessionPlanningOffer: {
      count: vi.fn(async () => 0),
    },
    sessionPlanningSuggestion: {
      count: vi.fn(async () => 0),
    },
    serviceHourAdjustment: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "adj-1",
        ...data,
      })),
    },
    auditLog: {
      create: vi.fn(async () => ({ id: "audit-1" })),
    },
    ...overrides,
  };
  const db = {
    ...tx,
    $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) =>
      work(tx),
    ),
  } as unknown as PrismaClient;
  return { db, tx };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Bug 1: overlapping <5-minute attendance always triggers review and holds auto absence cards", () => {
  const allWarnings: AttendanceSubmissionWarning[] = [
    "overlapping_attendance",
    "unusual_duration",
    "roster_mismatch",
    "stale_cohort_version",
    "room_missing",
  ];

  it("property: overlapping_attendance ALWAYS sets triggerReview=true and overlappingReviewHold=true regardless of duration, preventing auto-issued RED cards", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 180 }),
        fc.boolean(),
        fc.subarray(allWarnings),
        fc.constantFrom(
          "PRESENT" as const,
          "RESCHEDULED" as const,
          "EXTRA" as const,
          "TUTOR_ABSENT" as const,
        ),
        (durationMin, noActualSession, subset, tutorStatus) => {
          const warnings = new Set<AttendanceSubmissionWarning>(subset);
          const result = shouldTriggerAttendanceReview({
            warnings,
            noActualSession,
            durationMin,
          });
          if (warnings.has("overlapping_attendance")) {
            expect(result.overlappingReviewHold).toBe(true);
            expect(result.triggerReview).toBe(true);
            const autoCards = autoAbsenceCardTuteeIds({
              tutorStatus,
              tutees: [{ tuteeId: TUTEE_ID, status: "UNEXCUSED_ABSENT" }],
              overlappingReviewHold: result.overlappingReviewHold,
            });
            expect(autoCards).toEqual([]);
          } else {
            expect(result.overlappingReviewHold).toBe(false);
            expect(result.triggerReview).toBe(
              warnings.size > 0 && (noActualSession || durationMin >= 5),
            );
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it("held 3-minute overlapping submission raises SessionFlag, holds shCount at 0, and emits zero auto-issued RED cards", async () => {
    const sessionFlagCreate = vi.fn(async () => ({ id: "flag-overlap-1" }));
    const disciplinaryCardCreateMany = vi.fn(async () => ({ count: 0 }));
    const sessionCreate = vi.fn(async () => ({ id: "sess-overlap-1" }));

    const tutorUser = {
      id: TUTOR_USER_ID,
      role: "TUTOR",
      name: "Synthetic Tutor",
      email: "tutor@example.test",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      historyAccessRevision: 1,
      emailVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
      mustChangePassword: false,
      tutorId: TUTOR_ID,
      tutorAccessRevoked: false,
      tutor: { status: "ACTIVE" },
      studentId: null,
      tuteeMember: false,
      canTranslate: false,
      crewStatus: null,
      schoolDeparture: null,
      schoolDeparturePending: null,
    };

    const pairingRow = {
      id: PAIRING_ID,
      tutorId: TUTOR_ID,
      subject: "Mathematics",
      dayOfWeek: 2,
      startMin: 900,
      endMin: 945,
      roomId: ROOM_ID,
      timeSlotId: SLOT_ACTIVE_ID,
      termId: "term-active",
      scheduleConfirmed: true,
      term: { schoolYear: "26-27", quarter: "Q2", active: true },
      tutees: [{ tuteeId: TUTEE_ID, tutee: { id: TUTEE_ID, status: "ACTIVE" } }],
      timeSlot: { startMin: 900, endMin: 945 },
    };

    const tx: Record<string, unknown> = {
      $executeRaw: vi.fn(async () => 1),
      $queryRaw: vi.fn(async (parts: TemplateStringsArray, ...values: unknown[]) => {
        const sql = parts.join("?");
        if (sql.includes('FROM "Room"')) return [{ id: ROOM_ID }];
        if (sql.includes('FROM "User"')) return [{ id: values[0] ?? TUTOR_USER_ID }];
        if (sql.includes('FROM "Tutee"')) return [{ id: TUTEE_ID }];
        return [];
      }),
      user: {
        findUnique: vi.fn(async ({ where }: { where: { id?: string; studentId?: string } }) =>
          where.id === TUTOR_USER_ID ? tutorUser : null,
        ),
        findMany: vi.fn(async () => []),
      },
      tutor: {
        findUnique: vi.fn(async () => ({
          id: TUTOR_ID,
          status: "ACTIVE",
          englishName: "Synthetic Tutor",
          personId: "person-tutor",
        })),
      },
      tutee: {
        findMany: vi.fn(async () => [
          {
            id: TUTEE_ID,
            englishName: "Synthetic Tutee",
            status: "ACTIVE",
            personId: "person-tutee",
          },
        ]),
        findUnique: vi.fn(async () => ({
          id: TUTEE_ID,
          status: "ACTIVE",
          personId: "person-tutee",
        })),
      },
      policyDocument: {
        findMany: vi.fn(async () => []),
      },
      policyAcceptance: {
        findFirst: vi.fn(async () => null),
      },
      programSettings: {
        findUnique: vi.fn(async () => ({
          id: "program",
          timeZone: "Asia/Shanghai",
        })),
      },
      programFeature: {
        findMany: vi.fn(async () => [
          { key: "DISCIPLINE", enabled: true },
          { key: "CREW", enabled: false },
          { key: "SERVICE_HOURS", enabled: true },
        ]),
      },
      participantConsolidation: {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => null),
      },
      pairingExecutionSuccessor: {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => null),
      },
      pairing: {
        findMany: vi.fn(async () => [pairingRow]),
        findFirst: vi.fn(async () => pairingRow),
      },
      room: {
        findUnique: vi.fn(async () => ({ id: ROOM_ID, name: "Room 101" })),
      },
      schoolCalendarDay: {
        findMany: vi.fn(async () => []),
      },
      sessionPlan: {
        findMany: vi.fn(async () => []),
      },
      patrolObservation: {
        findMany: vi.fn(async () => []),
      },
      auditLog: {
        create: vi.fn(async () => ({ id: "audit-1" })),
      },
      studentProfileOwnership: {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => null),
      },
      historyRowOwnership: {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => null),
      },
      studentSurvey: {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => null),
      },
      sessionPlanCohort: {
        findFirst: vi.fn(async () => null),
      },
      sessionPlanExecution: {
        findMany: vi.fn(async () => []),
      },
      session: {
        findUnique: vi.fn(async () => null),
        // Existing overlapping saved attendance block on the same day!
        findFirst: vi.fn(async () => ({
          id: "sess-existing",
          startMin: 900,
          endMin: 945,
          pairing: { subject: "Physics" },
        })),
        create: sessionCreate,
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      disciplinaryCard: {
        createMany: disciplinaryCardCreateMany,
      },
      sessionFlag: {
        create: sessionFlagCreate,
      },
      notification: {
        createMany: vi.fn(async () => ({ count: 0 })),
      },
      notificationPreference: {
        findMany: vi.fn(async () => []),
      },
      notificationOutbox: {
        createMany: vi.fn(async () => ({ count: 0 })),
      },
    };

    const db = {
      ...tx,
      $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) =>
        work(tx),
      ),
    } as unknown as PrismaClient;

    const caller = createCaller({
      db,
      headers: new Headers(),
      session: makeTutorSession(),
    });

    const result = await caller.tutor.submitAttendance({
      pairingId: PAIRING_ID,
      date: new Date("2026-10-13T00:00:00.000Z"),
      startMin: 900,
      endMin: 903, // 3-minute held session overlapping 900..945!
      tutorStatus: "PRESENT",
      actualRoomId: ROOM_ID,
      online: false,
      tutees: [{ tuteeId: TUTEE_ID, status: "UNEXCUSED_ABSENT" }],
      comments: "Short overlapping entry",
    });

    expect(result.shCount).toBe(0);
    expect(sessionCreate).toHaveBeenCalledTimes(1);
    expect(sessionFlagCreate).toHaveBeenCalledTimes(1);
    const flagCalls = sessionFlagCreate.mock.calls as unknown[][];
    const flagCall = flagCalls[0]?.[0] as
      | { data?: { sessionId?: string; expected?: number; observed?: number } }
      | undefined;
    expect(flagCall?.data).toMatchObject({
      sessionId: "sess-overlap-1",
      expected: -1,
      observed: -2,
    });
    expect(disciplinaryCardCreateMany).not.toHaveBeenCalled();
  });
});

describe("Bug 2: retired (active: false) time slots rejected on createPairing and new updatePairing assignments", () => {
  it("admin.createPairing rejects a retired time slot with BAD_REQUEST", async () => {
    const pairingCreate = vi.fn();
    const { db } = makeBaseAdminTx({
      pairingCreationRequest: { findUnique: vi.fn(async () => null) },
      subject: {
        findMany: vi.fn(async () => [{ id: "sub-1", name: "Math", active: true }]),
      },
      tutorQualification: {
        findMany: vi.fn(async () => [
          {
            tutorId: TUTOR_ID,
            subjectId: "sub-1",
            subject: { id: "sub-1", name: "Math", active: true },
            grants: [{ subjectId: "sub-1", subject: { id: "sub-1", name: "Math" } }],
          },
        ]),
      },
      qualificationOverride: { findUnique: vi.fn(async () => null) },
      timeSlot: {
        findUnique: vi.fn(async () => ({
          id: SLOT_RETIRED_ID,
          active: false,
          dayOfWeek: 1,
          startMin: 900,
          endMin: 945,
        })),
      },
      pairing: { create: pairingCreate, count: vi.fn(async () => 0) },
    });

    const caller = createCaller({
      db,
      headers: new Headers(),
      session: makeHeadSession(),
    });

    await expect(
      caller.admin.createPairing({
        tutorId: TUTOR_ID,
        timeSlotId: SLOT_RETIRED_ID,
        subject: "Math",
        subjectId: "sub-1",
        tuteeIds: [TUTEE_ID],
        roomMode: "NONE",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "That time slot is no longer active.",
    });
    expect(pairingCreate).not.toHaveBeenCalled();
  });

  it("admin.updatePairing rejects switching to a DIFFERENT retired slot, while allowing preservation of an already-assigned retired slot", async () => {
    const baseUpdateOverrides = (currentTimeSlotId: string) => ({
      pairingExecutionSuccessor: {
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
      },
      pairing: {
        findUnique: vi.fn(async () => ({
          id: PAIRING_ID,
          termId: "term-active",
          term: { active: true },
          tutorId: TUTOR_ID,
          subject: "Math",
          timeSlotId: currentTimeSlotId,
          roomId: null,
          roomMode: "NONE",
          roomVersion: 0,
          groupId: null,
          scheduleConfirmed: true,
          scheduleEffectiveFrom: null,
          dayOfWeek: 1,
          startMin: 900,
          endMin: 945,
          tutees: [],
        })),
        findUniqueOrThrow: vi.fn(async () => ({
          id: PAIRING_ID,
          termId: "term-active",
          term: { active: true },
          tutorId: TUTOR_ID,
          subject: "Math",
          timeSlotId: currentTimeSlotId,
          roomId: null,
          roomMode: "NONE",
          roomVersion: 0,
          groupId: null,
          scheduleConfirmed: true,
          scheduleEffectiveFrom: null,
          dayOfWeek: 1,
          startMin: 900,
          endMin: 945,
          tutees: [],
        })),
      },
      timeSlot: {
        findUnique: vi.fn(async () => ({
          id: SLOT_RETIRED_ID,
          active: false,
          dayOfWeek: 1,
          startMin: 900,
          endMin: 945,
        })),
      },
    });

    // 1. Moving from active slot -> retired slot is REJECTED
    const moveHarness = makeBaseAdminTx(baseUpdateOverrides(SLOT_ACTIVE_ID));
    const moveCaller = createCaller({
      db: moveHarness.db,
      headers: new Headers(),
      session: makeHeadSession(),
    });
    await expect(
      moveCaller.admin.updatePairing({
        id: PAIRING_ID,
        tutorId: TUTOR_ID,
        timeSlotId: SLOT_RETIRED_ID,
        subject: "Math",
        subjectId: "sub-1",
        tuteeIds: [],
        roomMode: "NONE",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "That time slot is no longer active.",
    });

    // 2. Preserving already-assigned retired slot passes resolveSlot (proceeds past slot validation)
    const preserveHarness = makeBaseAdminTx({
      ...baseUpdateOverrides(SLOT_RETIRED_ID),
      pairingGroup: { findUnique: vi.fn(async () => null) },
      tutee: { findMany: vi.fn(async () => []) },
      sessionPlan: { findMany: vi.fn(async () => []) },
      sessionPlanCohort: { findMany: vi.fn(async () => []) },
      pairingTutee: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    });
    // Force an error right after resolveSlot via expectedRoomVersion mismatch so we prove
    // resolveSlot succeeded and control moved past it!
    const preserveCaller = createCaller({
      db: preserveHarness.db,
      headers: new Headers(),
      session: makeHeadSession(),
    });
    await expect(
      preserveCaller.admin.updatePairing({
        id: PAIRING_ID,
        tutorId: TUTOR_ID,
        timeSlotId: SLOT_RETIRED_ID,
        subject: "Math",
        subjectId: "sub-1",
        tuteeIds: [],
        roomMode: "NONE",
        expectedRoomVersion: 99,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });
});

describe("Bug 3: admin.createAdjustment enforces finite/bounded amount and tutor existence", () => {
  it.each([0, -1, 1000.01, 1e308, Number.POSITIVE_INFINITY, Number.NaN])(
    "rejects out-of-range or non-finite amount (%s) at input validation",
    async (badAmount) => {
      const { db, tx } = makeBaseAdminTx();
      const caller = createCaller({
        db,
        headers: new Headers(),
        session: makeHeadSession(),
      });
      await expect(
        caller.admin.createAdjustment({
          tutorId: TUTOR_ID,
          month: "2026-10",
          type: "EXTRA",
          amount: badAmount,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect((tx.serviceHourAdjustment as { create: ReturnType<typeof vi.fn> }).create).not.toHaveBeenCalled();
    },
  );

  it("rejects missing tutorId with NOT_FOUND instead of throwing P2003", async () => {
    const { db, tx } = makeBaseAdminTx({
      tutor: { findUnique: vi.fn(async () => null) },
    });
    const caller = createCaller({
      db,
      headers: new Headers(),
      session: makeHeadSession(),
    });
    await expect(
      caller.admin.createAdjustment({
        tutorId: "clmissingtutor0000000000",
        month: "2026-10",
        type: "EXTRA",
        amount: 2.5,
      }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Tutor not found.",
    });
    expect((tx.serviceHourAdjustment as { create: ReturnType<typeof vi.fn> }).create).not.toHaveBeenCalled();
  });

  it("accepts boundary amount 200 when tutor exists", async () => {
    const { db, tx } = makeBaseAdminTx();
    const caller = createCaller({
      db,
      headers: new Headers(),
      session: makeHeadSession(),
    });
    await expect(
      caller.admin.createAdjustment({
        tutorId: TUTOR_ID,
        month: "2026-10",
        type: "EXTRA",
        amount: 200,
      }),
    ).resolves.toMatchObject({ amount: 200 });
    expect((tx.serviceHourAdjustment as { create: ReturnType<typeof vi.fn> }).create).toHaveBeenCalledTimes(1);
  });
});

describe("Bug 6: monthInput rejects impossible calendar months in admin and tutor routers", () => {
  it.each(["2026-00", "2026-13", "2026-99", "2026-1", "abcd-05"])(
    "rejects invalid month %s in admin.createAdjustment and tutor.mySessions",
    async (badMonth) => {
      const { db } = makeBaseAdminTx();
      const headCaller = createCaller({
        db,
        headers: new Headers(),
        session: makeHeadSession(),
      });
      await expect(
        headCaller.admin.createAdjustment({
          tutorId: TUTOR_ID,
          month: badMonth,
          type: "EXTRA",
          amount: 1,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      const tutorUser = {
        id: TUTOR_USER_ID,
        role: "TUTOR",
        name: "Synthetic Tutor",
        email: "tutor@example.test",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        historyAccessRevision: 1,
        emailVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
        mustChangePassword: false,
        tutorId: TUTOR_ID,
        tutorAccessRevoked: false,
        studentId: null,
        tuteeMember: false,
        canTranslate: false,
        crewStatus: null,
        schoolDeparture: null,
        schoolDeparturePending: null,
      };
      const tutorHarness = makeBaseAdminTx({
        user: {
          findUnique: vi.fn(async () => tutorUser),
        },
      });
      const tutorCaller = createCaller({
        db: tutorHarness.db,
        headers: new Headers(),
        session: makeTutorSession(),
      });
      await expect(
        tutorCaller.tutor.mySessions({ month: badMonth }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    },
  );
});

describe("Bug 7: admin.setMemberships enforces reviewer confirmPassword even during approvalScope replay", () => {
  it("rejects missing or incorrect confirmPassword inside approvalScope.run without updating user", async () => {
    const userUpdate = vi.fn();
    const { db } = makeBaseAdminTx({
      user: {
        findUnique: vi.fn(async ({ where }: { where: { id?: string } }) =>
          where.id === HEAD_ID
            ? {
                id: HEAD_ID,
                role: "HEAD",
                name: "Synthetic Head",
                email: "head@example.test",
                passwordHash: hashPasswordForTest(HEAD_PASSWORD),
                suspendedAt: null,
                mergedIntoId: null,
                recoveryVoidedAt: null,
                historyAccessRevision: 1,
                emailVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
                mustChangePassword: false,
                tutorId: null,
                tutorAccessRevoked: false,
                studentId: null,
                tuteeMember: false,
                canTranslate: false,
                crewStatus: null,
                schoolDeparture: null,
                schoolDeparturePending: null,
              }
            : null,
        ),
        update: userUpdate,
      },
    });
    const caller = createCaller({
      db,
      headers: new Headers(),
      session: makeHeadSession(),
    });

    const membership = {
      rank: "NONE" as const,
      viewer: false,
      tutor: false,
      tutee: true,
      translator: false,
      crew: false,
    };

    // Missing confirmPassword during approval replay
    await expect(
      approvalScope.run("approval-req-1", () =>
        caller.admin.setMemberships({
          userId: TARGET_USER_ID,
          membership,
        }),
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Wrong confirmPassword during approval replay
    await expect(
      approvalScope.run("approval-req-1", () =>
        caller.admin.setMemberships({
          userId: TARGET_USER_ID,
          membership,
          confirmPassword: "Wrong-Password!",
        }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    expect(userUpdate).not.toHaveBeenCalled();
  });
});

describe("Bug 8: room P2002/P2025 error mapping and Zod superRefine on createTimeSlot/updateTimeSlot/createTutor", () => {
  it("admin.createRoom maps P2002 (plain error code, not instanceof Prisma) to CONFLICT", async () => {
    const { db } = makeBaseAdminTx({
      room: {
        aggregate: vi.fn(async () => ({ _max: { programOrder: 2 } })),
        create: vi.fn(async () => {
          const err = Object.assign(new Error("Unique constraint failed"), {
            code: "P2002",
          });
          throw err;
        }),
      },
    });
    const caller = createCaller({
      db,
      headers: new Headers(),
      session: makeHeadSession(),
    });
    await expect(
      caller.admin.createRoom({ name: "Room 101" }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "A room with that name already exists.",
    });
  });

  it("admin.updateRoom returns NOT_FOUND for missing room (without expectedName), CONFLICT with expectedName, and CONFLICT on P2002", async () => {
    const roomUpdate = vi.fn();
    const missingHarness = makeBaseAdminTx({
      room: {
        findUnique: vi.fn(async () => null),
        update: roomUpdate,
      },
    });
    const missingCaller = createCaller({
      db: missingHarness.db,
      headers: new Headers(),
      session: makeHeadSession(),
    });

    await expect(
      missingCaller.admin.updateRoom({ id: "clmissingroom0000000000", name: "New" }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Room not found.",
    });
    await expect(
      missingCaller.admin.updateRoom({
        id: "clmissingroom0000000000",
        name: "New",
        expectedName: "Old",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(roomUpdate).not.toHaveBeenCalled();

    const dupHarness = makeBaseAdminTx({
      room: {
        findUnique: vi.fn(async () => ({ name: "Room 101" })),
        update: vi.fn(async () => {
          throw Object.assign(new Error("Unique constraint failed"), {
            code: "P2002",
          });
        }),
      },
    });
    const dupCaller = createCaller({
      db: dupHarness.db,
      headers: new Headers(),
      session: makeHeadSession(),
    });
    await expect(
      dupCaller.admin.updateRoom({ id: ROOM_ID, name: "Room 102" }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "A room with that name already exists.",
    });
  });

  it("admin.deleteRoom returns NOT_FOUND when Room FOR UPDATE locks zero rows", async () => {
    const roomDelete = vi.fn();
    const pairingCount = vi.fn(async () => 0);
    const { db } = makeBaseAdminTx({
      $queryRaw: vi.fn(async (parts: TemplateStringsArray, ...values: unknown[]) => {
        const sql = parts.join("?");
        if (sql.includes('FROM "User"')) return [{ id: values[0] ?? HEAD_ID }];
        if (sql.includes('FROM "Room"')) return [];
        return [];
      }),
      pairing: { count: pairingCount },
      room: { delete: roomDelete },
    });
    const caller = createCaller({
      db,
      headers: new Headers(),
      session: makeHeadSession(),
    });
    await expect(
      caller.admin.deleteRoom({ id: "clmissingroom0000000000" }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Room not found.",
    });
    expect(pairingCount).not.toHaveBeenCalled();
    expect(roomDelete).not.toHaveBeenCalled();
  });

  it("createTimeSlot, updateTimeSlot, and createTutor enforce invariants in their Zod input schemas (for Coordinator parseProposal parity)", () => {
    type InputParser = { safeParse: (v: unknown) => { success: boolean; error?: { issues: { message: string }[] } } };
    const getParser = (name: "createTimeSlot" | "updateTimeSlot" | "createTutor") => {
      const proc = adminRouter._def.procedures[name] as unknown as {
        _def: { inputs: InputParser[] };
      };
      return proc._def.inputs[0]!;
    };

    const createSlotBad = getParser("createTimeSlot").safeParse({
      label: "Invalid",
      dayOfWeek: 1,
      startMin: 960,
      endMin: 960,
    });
    expect(createSlotBad.success).toBe(false);
    expect(createSlotBad.error?.issues[0]?.message).toBe(
      "End must be after start.",
    );

    const updateSlotBad = getParser("updateTimeSlot").safeParse({
      id: SLOT_ACTIVE_ID,
      label: "Invalid",
      dayOfWeek: 1,
      startMin: 960,
      endMin: 900,
      active: true,
    });
    expect(updateSlotBad.success).toBe(false);
    expect(updateSlotBad.error?.issues[0]?.message).toBe(
      "End must be after start.",
    );

    const createTutorBad = getParser("createTutor").safeParse({
      firstName: "Alex",
      lastName: "Chen",
      gradeLevel: 11,
      academicallyGraduated: true,
    });
    expect(createTutorBad.success).toBe(false);
    expect(createTutorBad.error?.issues[0]?.message).toBe(
      "Graduated cannot have a current grade.",
    );
  });
});

describe("Bug 9: confirmed SchoolDeparture users are blocked from tutor.updateProfile", () => {
  it("rejects departed tutor with FORBIDDEN before touching tutor or account profile", async () => {
    const tutorUpdate = vi.fn();
    const departedUser = {
      id: TUTOR_USER_ID,
      role: "TUTOR",
      name: "Departed Tutor",
      email: "departed@example.test",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      historyAccessRevision: 1,
      emailVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
      mustChangePassword: false,
      tutorId: TUTOR_ID,
      tutorAccessRevoked: false,
      tutor: { status: "ACTIVE" },
      studentId: null,
      tuteeMember: false,
      canTranslate: false,
      crewStatus: null,
      schoolDeparture: { reason: "GRADUATED", confirmedAt: new Date("2026-06-01T00:00:00.000Z") },
      schoolDeparturePending: null,
    };
    const { db } = makeBaseAdminTx({
      user: {
        findUnique: vi.fn(async () => departedUser),
        findUniqueOrThrow: vi.fn(async () => departedUser),
      },
      tutor: {
        update: tutorUpdate,
      },
    });
    const caller = createCaller({
      db,
      headers: new Headers(),
      session: makeTutorSession(),
    });

    await expect(
      caller.tutor.updateProfile({ alternativeNames: "Should Not Save" }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message:
        "School departure is confirmed. Ask Head to review your return before participating.",
    });
    expect(tutorUpdate).not.toHaveBeenCalled();
  });
});
