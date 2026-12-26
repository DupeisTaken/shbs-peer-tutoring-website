import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";
import {
  reconcileApplication,
  reconcileApplicationPrelocked,
} from "./application-status";
import { interviewManagementRouter } from "~/server/api/routers/interview-management";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  lockUsernameNamespace: vi.fn(async () => {
    mocks.events.push("username-namespace");
  }),
  lockAccountProfiles: vi.fn(async () => {
    mocks.events.push("account-profiles");
  }),
  lockCorrectionAssignments: vi.fn(async () => {
    mocks.events.push("correction-assignments");
  }),
  lockApplicationReview: vi.fn(async (_tx: unknown, id?: string) => {
    mocks.events.push(id ? `application-review:${id}` : "application-review");
  }),
  lockStudentRequestReview: vi.fn(
    async (_tx: unknown, survey: { id: string; email: string }) => {
      mocks.events.push(`student-survey:${survey.email}:${survey.id}`);
    },
  ),
  lockStudentRequestExecution: vi.fn(
    async (_tx: unknown, tuteeIds: readonly string[]) => {
      for (const id of [...new Set(tuteeIds)].sort()) {
        mocks.events.push(`student-request-execution:${id}`);
      }
    },
  ),
  invalidateSessionPlansForPairings: vi.fn(async () => undefined),
  resolvePromotionProfileLockIds: vi.fn(async () => []),
}));

vi.mock("~/server/auth/username", () => ({
  lockUsernameNamespace: mocks.lockUsernameNamespace,
}));
vi.mock("~/server/account-profile-lock", () => ({
  lockAccountProfiles: mocks.lockAccountProfiles,
}));
vi.mock("./promote", () => ({
  promoteApplicantToTutorPrelocked: vi.fn(async () => undefined),
  resolvePromotionProfileLockIds: mocks.resolvePromotionProfileLockIds,
}));
vi.mock("~/server/request-invalidity", () => ({
  lockApplicationReview: mocks.lockApplicationReview,
  lockStudentRequestReview: mocks.lockStudentRequestReview,
  assertRequestProcessable: vi.fn(() => undefined),
}));
vi.mock("~/server/request-review", () => ({
  lockApplicationReview: mocks.lockApplicationReview,
  lockStudentRequestReview: mocks.lockStudentRequestReview,
  assertRequestProcessable: vi.fn(() => undefined),
}));
vi.mock("~/server/student-request-execution", () => ({
  lockStudentRequestExecution: mocks.lockStudentRequestExecution,
}));
vi.mock("~/server/imported-records", () => ({
  assertMutableProgramRecords: vi.fn(async () => undefined),
}));
vi.mock("~/server/recovery/adapters/correction-state", () => ({
  lockCorrectionAssignments: mocks.lockCorrectionAssignments,
}));
vi.mock("~/server/session-planning", () => ({
  invalidateSessionPlansForPairings: mocks.invalidateSessionPlansForPairings,
}));
vi.mock("~/server/transactions", () => ({
  inTransaction: async <T>(db: unknown, fn: (tx: unknown) => Promise<T>) =>
    fn(db),
  lockEntity: vi.fn(async (_tx: unknown, key: string) => {
    mocks.events.push(`entity:${key}`);
  }),
}));

function emptyDependentTableMocks() {
  return {
    studentRequestExecutionAssignment: {
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    studentContinuationAssignment: {
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    studentRequestReview: {
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    studentSurvey: {
      findMany: vi.fn(async () => []),
    },
    tutorStatusRequest: {
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
  };
}

describe("reconcileApplicationPrelocked reversal invariants (#1036)", () => {
  beforeEach(() => {
    mocks.events.length = 0;
    mocks.invalidateSessionPlansForPairings.mockClear();
    mocks.lockCorrectionAssignments.mockClear();
    mocks.lockApplicationReview.mockClear();
    mocks.lockStudentRequestReview.mockClear();
    mocks.lockStudentRequestExecution.mockClear();
  });
  it("releases disbanded pairing reservations and applies the canonical surviving-active-pairing predicate", async () => {
    const pairingTuteeDeleteMany = vi.fn(async () => ({ count: 2 }));
    const pairingUpdateMany = vi.fn(async () => ({ count: 1 }));
    const pairingGroupDeleteMany = vi.fn(async () => ({ count: 0 }));
    const tuteeUpdateMany = vi.fn(async () => ({ count: 1 }));
    const tx = {
      ...emptyDependentTableMocks(),
      tutorApplication: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "app-1",
          type: "INITIAL",
          status: "REJECTED",
          email: "tutor@example.test",
          promotedTutorId: "tutor-1",
          invalidatedAt: null,
        })),
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
        count: vi.fn(async () => 0),
      },
      registrationCode: {
        findMany: vi.fn(async () => [{ tutorId: "tutor-1" }]),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      importedRecordProvenance: {
        findMany: vi.fn(async () => []),
      },
      tutor: {
        update: vi.fn(async () => ({ id: "tutor-1", status: "ARCHIVED" })),
      },
      pairingTutee: {
        findMany: vi.fn(
          async (args?: {
            where?: { pairing?: { id?: { notIn?: string[] } } };
          }) => {
            const excluded = new Set(args?.where?.pairing?.id?.notIn ?? []);
            return [
              { pairingId: "pairing-1", tuteeId: "tutee-1" },
              { pairingId: "pairing-1", tuteeId: "tutee-2" },
              { pairingId: "superseded-pairing", tuteeId: "tutee-superseded" },
            ].filter((row) => !excluded.has(row.pairingId));
          },
        ),
        deleteMany: pairingTuteeDeleteMany,
      },
      pairingExecutionSuccessor: {
        findMany: vi.fn(
          async (args?: {
            where?: { targetPairingId?: { in?: string[] } };
          }) => {
            if (args?.where?.targetPairingId) return [];
            return [{ sourcePairingId: "superseded-pairing" }];
          },
        ),
      },
      pairing: {
        findMany: vi.fn(async () => [
          {
            id: "pairing-1",
            groupId: null,
            scheduleConfirmed: true,
            roomId: "room-1",
            roomNeedsAssignment: false,
            roomShortageKey: null,
            tutees: [],
          },
        ]),
        updateMany: pairingUpdateMany,
      },
      pairingGroup: {
        deleteMany: pairingGroupDeleteMany,
      },
      tutee: {
        updateMany: tuteeUpdateMany,
      },
    } as unknown as DomainDb;

    await reconcileApplicationPrelocked(tx, "app-1", []);

    // Superseded transferred pairings must be excluded from active-term detachment (#1325).
    expect(pairingTuteeDeleteMany).toHaveBeenCalledWith({
      where: { pairingId: { in: ["pairing-1"] } },
    });

    // Disbanded pairing reservations must be released and future session plans invalidated (#1384).
    expect(pairingUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ["pairing-1"] } },
      data: {
        groupId: null,
        scheduleConfirmed: false,
        roomId: null,
        roomNeedsAssignment: false,
        roomShortageKey: null,
        roomVersion: { increment: 1 },
      },
    });
    expect(mocks.invalidateSessionPlansForPairings).toHaveBeenCalledWith(
      tx,
      ["pairing-1"],
      expect.any(Date),
      { prelockedUsers: true },
    );

    // Survivor predicate must exclude superseded pairings, VIEWER users, and departed tutors.
    expect(tuteeUpdateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["tutee-1", "tutee-2"] },
        status: "ACTIVE",
        pairings: {
          none: {
            pairing: {
              id: { notIn: ["superseded-pairing"] },
              term: { active: true },
              tutor: {
                status: "ACTIVE",
                OR: [
                  { user: null },
                  {
                    user: {
                      role: { not: "VIEWER" },
                      tutorAccessRevoked: false,
                      suspendedAt: null,
                      mergedIntoId: null,
                      recoveryVoidedAt: null,
                      OR: [
                        { schoolDeparture: { is: null } },
                        { schoolDeparture: { is: { reason: null } } },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      },
      data: { status: "PENDING" },
    });
  });

  it("short-circuits reservation release and tutee requeue when the tutor has no non-superseded active-term links (#1325)", async () => {
    const pairingUpdateMany = vi.fn();
    const tuteeUpdateMany = vi.fn();
    const deleteMany = vi.fn();
    const tx = {
      ...emptyDependentTableMocks(),
      tutorApplication: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "app-2",
          type: "INITIAL",
          status: "REJECTED",
          email: "tutor@example.test",
          promotedTutorId: "tutor-2",
          invalidatedAt: null,
        })),
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
        count: vi.fn(async () => 0),
      },
      registrationCode: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      importedRecordProvenance: { findMany: vi.fn(async () => []) },
      tutor: { update: vi.fn(async () => ({ id: "tutor-2" })) },
      pairingExecutionSuccessor: {
        findMany: vi.fn(
          async (args?: {
            where?: { targetPairingId?: { in?: string[] } };
          }) => {
            if (args?.where?.targetPairingId) return [];
            return [{ sourcePairingId: "superseded-only" }];
          },
        ),
      },
      pairingTutee: {
        findMany: vi.fn(
          async (args?: {
            where?: { pairing?: { id?: { notIn?: string[] } } };
          }) => {
            const excluded = new Set(args?.where?.pairing?.id?.notIn ?? []);
            return [{ pairingId: "superseded-only", tuteeId: "tutee-old" }].filter(
              (row) => !excluded.has(row.pairingId),
            );
          },
        ),
        deleteMany,
      },
      pairing: { updateMany: pairingUpdateMany },
      tutee: { updateMany: tuteeUpdateMany },
    } as unknown as DomainDb;

    await reconcileApplicationPrelocked(tx, "app-2", []);

    expect(deleteMany).not.toHaveBeenCalled();
    expect(pairingUpdateMany).not.toHaveBeenCalled();
    expect(tuteeUpdateMany).not.toHaveBeenCalled();
    expect(mocks.invalidateSessionPlansForPairings).not.toHaveBeenCalled();
  });

  it("excludes invalidated ACCEPTED initial applications when deciding whether to archive the tutor (#1286)", async () => {
    const countMock = vi.fn(async () => 0);
    const tutorUpdate = vi.fn(async () => ({ id: "tutor-3", status: "ARCHIVED" }));
    const tutorStatusRequestUpdateMany = vi.fn(async () => ({ count: 0 }));
    const qualFindMany = vi.fn(async () => []);
    const tx = {
      ...emptyDependentTableMocks(),
      tutorStatusRequest: { updateMany: tutorStatusRequestUpdateMany },
      tutorApplication: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "app-3",
          type: "INITIAL",
          status: "REJECTED",
          email: "  tutor@example.test  ",
          promotedTutorId: "tutor-3",
          invalidatedAt: null,
        })),
        findMany: qualFindMany,
        updateMany: vi.fn(async () => ({ count: 0 })),
        count: countMock,
      },
      registrationCode: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      importedRecordProvenance: {
        findMany: vi.fn(async () => [{ recordId: "imported-app" }]),
      },
      tutor: { update: tutorUpdate },
      pairingExecutionSuccessor: { findMany: vi.fn(async () => []) },
      pairingTutee: {
        findMany: vi.fn(async () => []),
        deleteMany: vi.fn(async () => ({ count: 0 })),
      },
      pairing: { updateMany: vi.fn() },
      tutee: { updateMany: vi.fn() },
    } as unknown as DomainDb;

    await reconcileApplicationPrelocked(tx, "app-3", []);

    expect(countMock).toHaveBeenCalledWith({
      where: {
        email: { equals: "tutor@example.test", mode: "insensitive" },
        type: "INITIAL",
        status: "ACCEPTED",
        invalidatedAt: null,
        id: {
          not: "app-3",
          notIn: ["imported-app"],
        },
      },
    });
    expect(tutorUpdate).toHaveBeenCalledWith({
      where: { id: "tutor-3" },
      data: { status: "ARCHIVED" },
    });

    // When a valid (non-invalidated) independent ACCEPTED application exists, do not archive or close dependent records.
    tutorUpdate.mockClear();
    tutorStatusRequestUpdateMany.mockClear();
    qualFindMany.mockClear();
    countMock.mockResolvedValueOnce(1);
    await reconcileApplicationPrelocked(tx, "app-3", []);
    expect(tutorUpdate).not.toHaveBeenCalled();
    expect(tutorStatusRequestUpdateMany).not.toHaveBeenCalled();
    expect(qualFindMany).not.toHaveBeenCalled();
  });

  it("reconcileApplication acquires lockCorrectionAssignments strictly before lockApplicationReview (#1384)", async () => {
    const tx = {
      tutorApplication: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "app-lock",
          type: "ADDITIONAL_SUBJECT",
          status: "PENDING",
          email: "tutor@example.test",
          promotedTutorId: null,
          invalidatedAt: null,
        })),
      },
    } as unknown as DomainDb;

    await reconcileApplication(tx, "app-lock");

    expect(mocks.events.indexOf("account-profiles")).toBeLessThan(
      mocks.events.indexOf("correction-assignments"),
    );
    expect(mocks.events.indexOf("correction-assignments")).toBeLessThan(
      mocks.events.indexOf("application-review:app-lock"),
    );
    expect(mocks.events.indexOf("application-review:app-lock")).toBeLessThan(
      mocks.events.indexOf("entity:application:app-lock"),
    );
  });

  it("locks all affected tutors in sorted order before discovering and locking all affected tutees in sorted order (#1403)", async () => {
    const { lockEntity } = await import("~/server/transactions");
    const lockEntityMock = vi.mocked(lockEntity);
    lockEntityMock.mockClear();
    const events: string[] = [];
    lockEntityMock.mockImplementation(async (_tx, key) => {
      events.push(`lock:${key}`);
    });
    const tx = {
      ...emptyDependentTableMocks(),
      tutorApplication: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "app-4",
          type: "INITIAL",
          status: "REJECTED",
          email: "tutor@example.test",
          promotedTutorId: "tutor-z",
          invalidatedAt: null,
        })),
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
        count: vi.fn(async () => 0),
      },
      registrationCode: {
        findMany: vi.fn(async () => [{ tutorId: "tutor-a" }]),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      importedRecordProvenance: { findMany: vi.fn(async () => []) },
      tutor: {
        update: vi.fn(async ({ where }: { where: { id: string } }) => {
          events.push(`tutor.update:${where.id}`);
          return { id: where.id, status: "ARCHIVED" };
        }),
      },
      pairingExecutionSuccessor: { findMany: vi.fn(async () => []) },
      pairingTutee: {
        findMany: vi.fn(async ({ where }: { where: { pairing: { tutorId: string } } }) => {
          events.push(`pairingTutee.findMany:${where.pairing.tutorId}`);
          return where.pairing.tutorId === "tutor-a"
            ? [{ pairingId: "p-a", tuteeId: "tutee-z" }]
            : [{ pairingId: "p-z", tuteeId: "tutee-a" }];
        }),
        deleteMany: vi.fn(async ({ where }: { where: { pairingId: { in: string[] } } }) => {
          events.push(`pairingTutee.deleteMany:${where.pairingId.in.join(",")}`);
          return { count: 1 };
        }),
      },
      pairing: { findMany: vi.fn(async () => []), updateMany: vi.fn(async () => ({ count: 0 })) },
      pairingGroup: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      tutee: { updateMany: vi.fn(async () => ({ count: 1 })) },
    } as unknown as DomainDb;

    await reconcileApplicationPrelocked(tx, "app-4", []);

    expect(events.slice(0, 7)).toEqual([
      "lock:application:app-4",
      "lock:tutor:tutor-a",
      "lock:tutor:tutor-z",
      "pairingTutee.findMany:tutor-a",
      "pairingTutee.findMany:tutor-z",
      "lock:tutee:tutee-a",
      "lock:tutee:tutee-z",
    ]);
    expect(events.indexOf("lock:tutee:tutee-z")).toBeLessThan(
      events.indexOf("tutor.update:tutor-a"),
    );
  });

  it("reconciles all five dependent tables in canonical lock and mutation order when reversing an accepted initial application (#1444)", async () => {
    const { lockEntity } = await import("~/server/transactions");
    const lockEntityMock = vi.mocked(lockEntity);
    const events: string[] = [];
    lockEntityMock.mockImplementation(async (_tx, key) => {
      events.push(`lock:${key}`);
    });
    mocks.lockApplicationReview.mockImplementation(async (_tx, id?: string) => {
      events.push(`lock:application-review:${id}`);
    });
    mocks.lockStudentRequestReview.mockImplementation(
      async (_tx, survey: { id: string; email: string }) => {
        events.push(`lock:student-survey:${survey.email}:${survey.id}`);
      },
    );
    mocks.lockStudentRequestExecution.mockImplementation(
      async (_tx, tuteeIds: readonly string[]) => {
        for (const id of [...new Set(tuteeIds)].sort()) {
          events.push(`lock:student-request-execution:${id}`);
        }
      },
    );

    const execUpdateMany = vi.fn(async () => {
      events.push("write:studentRequestExecutionAssignment");
      return { count: 2 };
    });
    const contFindMany = vi.fn(async () => [
      { id: "cont-1", surveyId: "survey-z", tuteeId: "tutee-z" },
      { id: "cont-2", surveyId: "survey-cont", tuteeId: "tutee-a" },
    ]);
    const contUpdateMany = vi.fn(async () => {
      events.push("write:studentContinuationAssignment");
      return { count: 2 };
    });
    const reviewFindMany = vi.fn(async () => [
      { id: "rev-1", surveyId: "survey-a", legacyTuteeId: null },
      { id: "rev-2", surveyId: null, legacyTuteeId: "legacy-z" },
      { id: "rev-3", surveyId: null, legacyTuteeId: "legacy-a" },
    ]);
    const reviewUpdateMany = vi.fn(async () => {
      events.push("write:studentRequestReview");
      return { count: 3 };
    });
    const pairingTuteeDeleteMany = vi.fn(async () => {
      events.push("write:pairingTutee.deleteMany");
      return { count: 2 };
    });
    const statusReqUpdateMany = vi.fn(async () => {
      events.push("write:tutorStatusRequest");
      return { count: 1 };
    });
    const qualAppUpdateMany = vi.fn(async () => {
      events.push("write:tutorApplication.qual");
      return { count: 2 };
    });
    const interviewAssignmentDeleteMany = vi.fn();
    const interviewVoteDeleteMany = vi.fn();

    const tx = {
      tutorApplication: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "app-init-1",
          type: "INITIAL",
          status: "REJECTED",
          email: "tutor@example.test",
          promotedTutorId: "tutor-z",
          invalidatedAt: null,
        })),
        findMany: vi.fn(async () => [{ id: "qual-z" }, { id: "qual-a" }]),
        updateMany: qualAppUpdateMany,
        count: vi.fn(async () => 0),
      },
      interviewAssignment: { deleteMany: interviewAssignmentDeleteMany },
      interviewVote: { deleteMany: interviewVoteDeleteMany },
      registrationCode: {
        findMany: vi.fn(async () => [{ tutorId: "tutor-a" }]),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      importedRecordProvenance: { findMany: vi.fn(async () => []) },
      tutor: {
        update: vi.fn(async ({ where }: { where: { id: string } }) => {
          events.push(`write:tutor.update:${where.id}`);
          return { id: where.id, status: "ARCHIVED" };
        }),
      },
      pairingExecutionSuccessor: {
        findMany: vi.fn(
          async (args?: {
            where?: { targetPairingId?: { in?: string[] } };
          }) => {
            // pairing-pred transferred into p-a (owned by tutor-a);
            // pairing-superseded-other transferred to an unrelated surviving tutor.
            if (args?.where?.targetPairingId?.in) {
              return args.where.targetPairingId.in.includes("p-a")
                ? [{ sourcePairingId: "pairing-pred" }]
                : [];
            }
            return [
              { sourcePairingId: "pairing-pred" },
              { sourcePairingId: "pairing-superseded-other" },
            ];
          },
        ),
      },
      pairingTutee: {
        findMany: vi.fn(
          async ({
            where,
          }: {
            where: { pairing: { tutorId: string; id?: { notIn?: string[] } } };
          }) => {
            const excluded = new Set(where.pairing.id?.notIn ?? []);
            const rows =
              where.pairing.tutorId === "tutor-a"
                ? [
                    { pairingId: "p-a", tuteeId: "tutee-z" },
                    {
                      pairingId: "pairing-superseded-other",
                      tuteeId: "tutee-survivor",
                    },
                  ]
                : [{ pairingId: "p-z", tuteeId: "tutee-a" }];
            return rows.filter((row) => !excluded.has(row.pairingId));
          },
        ),
        deleteMany: pairingTuteeDeleteMany,
      },
      studentRequestExecutionAssignment: {
        findMany: vi.fn(async () => [
          {
            surveyId: "survey-z",
            pairingId: "p-a",
            tuteeId: "tutee-z",
            sourceTuteeId: "tutee-src-z",
          },
          {
            surveyId: "survey-a",
            pairingId: "p-z",
            tuteeId: "tutee-a",
            sourceTuteeId: "tutee-a",
          },
        ]),
        updateMany: execUpdateMany,
      },
      studentContinuationAssignment: {
        findMany: contFindMany,
        updateMany: contUpdateMany,
      },
      studentRequestReview: {
        findMany: reviewFindMany,
        updateMany: reviewUpdateMany,
      },
      studentSurvey: {
        findMany: vi.fn(async () => [
          { id: "survey-z", email: "z@example.test" },
          { id: "survey-a", email: "a@example.test" },
          { id: "survey-cont", email: "m@example.test" },
        ]),
      },
      tutorStatusRequest: {
        updateMany: statusReqUpdateMany,
      },
      pairing: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      pairingGroup: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      tutee: {
        updateMany: vi.fn(async () => {
          events.push("write:tutee.requeue");
          return { count: 2 };
        }),
      },
    } as unknown as DomainDb;

    await reconcileApplicationPrelocked(tx, "app-init-1", [], {
      id: "admin-1",
      name: "Admin User",
    });

    // 1. Verify exact canonical lock-DAG ordering before any row mutation.
    const expectedLocks = [
      "lock:application-review:app-init-1",
      "lock:application:app-init-1",
      "lock:application-review:qual-a",
      "lock:application-review:qual-z",
      "lock:tutor:tutor-a",
      "lock:tutor:tutor-z",
      "lock:student-survey:a@example.test:survey-a",
      "lock:student-survey:m@example.test:survey-cont",
      "lock:student-survey:z@example.test:survey-z",
      "lock:legacy-student:legacy-a",
      "lock:legacy-student:legacy-z",
      "lock:tutee:tutee-a",
      "lock:tutee:tutee-z",
      "lock:student-request-execution:tutee-a",
      "lock:student-request-execution:tutee-src-z",
      "lock:student-request-execution:tutee-z",
    ];
    expect(events.slice(0, expectedLocks.length)).toEqual(expectedLocks);

    // 2. Every mutation occurs strictly after all locks, and execution/continuation/review
    //    reconciliation precedes PairingTutee deletion.
    const firstWriteIdx = events.findIndex((e) => e.startsWith("write:"));
    expect(firstWriteIdx).toBe(expectedLocks.length);
    expect(events.indexOf("write:tutor.update:tutor-a")).toBeLessThan(
      events.indexOf("write:studentContinuationAssignment"),
    );
    expect(events.indexOf("write:studentContinuationAssignment")).toBeLessThan(
      events.indexOf("write:studentRequestExecutionAssignment"),
    );
    expect(
      events.indexOf("write:studentRequestExecutionAssignment"),
    ).toBeLessThan(events.indexOf("write:pairingTutee.deleteMany"));
    expect(events.indexOf("write:studentRequestReview")).toBeLessThan(
      events.indexOf("write:pairingTutee.deleteMany"),
    );

    // 3. Verify all 5 dependent table mutations and exact filter predicates.
    const anyDate: unknown = expect.any(Date);
    expect(contUpdateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["cont-1", "cont-2"] },
        status: "ASSIGNED",
      },
      data: {
        status: "RELEASED",
        reason: "TUTOR_UNAVAILABLE",
        releasedAt: anyDate,
      },
    });
    expect(execUpdateMany).toHaveBeenCalledWith({
      where: {
        pairingId: { in: ["p-a", "p-z"] },
        releasedAt: null,
      },
      data: {
        releasedAt: anyDate,
        revision: { increment: 1 },
      },
    });
    expect(reviewUpdateMany).toHaveBeenCalledWith({
      where: {
        pairingId: { in: ["p-a", "p-z", "pairing-pred"] },
        kind: { in: ["SCHEDULE_CONFLICT", "SUBJECT_DROP"] },
        state: "PENDING",
      },
      data: {
        state: "DENIED",
        resolvedAt: anyDate,
        resolvedByUserId: "admin-1",
      },
    });
    expect(statusReqUpdateMany).toHaveBeenCalledWith({
      where: {
        tutorId: { in: ["tutor-a", "tutor-z"] },
        state: "PENDING",
      },
      data: {
        state: "DENIED",
        resolvedAt: anyDate,
        resolvedById: "admin-1",
        resolvedByName: "Application reversal",
      },
    });
    expect(qualAppUpdateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["qual-a", "qual-z"] },
        status: { in: ["PENDING", "INTERVIEW"] },
      },
      data: {
        status: "REJECTED",
        decidedAt: anyDate,
        decisionComment: "Closed due to initial application reversal.",
        qualificationDecidedById: "admin-1",
        qualificationSnapshot: [],
      },
    });
    // Historical interview panel assignments and votes on closed qualification apps are preserved.
    expect(interviewAssignmentDeleteMany).not.toHaveBeenCalled();
    expect(interviewVoteDeleteMany).not.toHaveBeenCalled();

    // 4. Verify transfer-evidence pairing IDs include predecessor of reversed pairing
    //    but exclude superseded pairings transferred to unrelated surviving tutors.
    expect(contFindMany).toHaveBeenCalledWith({
      where: {
        status: "ASSIGNED",
        targetPairingId: { in: ["p-a", "p-z", "pairing-pred"] },
      },
      select: { id: true, surveyId: true, tuteeId: true },
      orderBy: { id: "asc" },
    });
    expect(reviewFindMany).toHaveBeenCalledWith({
      where: {
        pairingId: { in: ["p-a", "p-z", "pairing-pred"] },
        kind: { in: ["SCHEDULE_CONFLICT", "SUBJECT_DROP"] },
        state: "PENDING",
      },
      select: { id: true, surveyId: true, legacyTuteeId: true },
      orderBy: { id: "asc" },
    });
  });

  it("closes pending TutorStatusRequest and open qualification applications even when the archived tutor has no active-term pairings, using system fallback without issuer (#1444)", async () => {
    const statusReqUpdateMany = vi.fn(async () => ({ count: 1 }));
    const qualAppUpdateMany = vi.fn(async () => ({ count: 1 }));
    const execUpdateMany = vi.fn(async () => ({ count: 0 }));
    const contUpdateMany = vi.fn(async () => ({ count: 0 }));
    const reviewUpdateMany = vi.fn(async () => ({ count: 0 }));

    const tx = {
      ...emptyDependentTableMocks(),
      tutorApplication: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "app-no-pairings",
          type: "INITIAL",
          status: "PENDING",
          email: "tutor@example.test",
          promotedTutorId: "tutor-idle",
          invalidatedAt: null,
        })),
        findMany: vi.fn(async () => [{ id: "qual-pending" }]),
        updateMany: qualAppUpdateMany,
        count: vi.fn(async () => 0),
      },
      registrationCode: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      importedRecordProvenance: { findMany: vi.fn(async () => []) },
      tutor: {
        update: vi.fn(async () => ({ id: "tutor-idle", status: "ARCHIVED" })),
      },
      pairingExecutionSuccessor: { findMany: vi.fn(async () => []) },
      pairingTutee: {
        findMany: vi.fn(async () => []),
        deleteMany: vi.fn(async () => ({ count: 0 })),
      },
      studentRequestExecutionAssignment: {
        findMany: vi.fn(async () => []),
        updateMany: execUpdateMany,
      },
      studentContinuationAssignment: {
        findMany: vi.fn(async () => []),
        updateMany: contUpdateMany,
      },
      studentRequestReview: {
        findMany: vi.fn(async () => []),
        updateMany: reviewUpdateMany,
      },
      tutorStatusRequest: {
        updateMany: statusReqUpdateMany,
      },
      pairing: { findMany: vi.fn(async () => []), updateMany: vi.fn() },
      tutee: { updateMany: vi.fn() },
    } as unknown as DomainDb;

    await reconcileApplicationPrelocked(tx, "app-no-pairings", []);

    const anyDate: unknown = expect.any(Date);
    expect(execUpdateMany).not.toHaveBeenCalled();
    expect(contUpdateMany).not.toHaveBeenCalled();
    expect(reviewUpdateMany).not.toHaveBeenCalled();
    expect(statusReqUpdateMany).toHaveBeenCalledWith({
      where: { tutorId: { in: ["tutor-idle"] }, state: "PENDING" },
      data: {
        state: "DENIED",
        resolvedAt: anyDate,
        resolvedById: null,
        resolvedByName: "Application reversal",
      },
    });
    expect(qualAppUpdateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["qual-pending"] },
        status: { in: ["PENDING", "INTERVIEW"] },
      },
      data: {
        status: "REJECTED",
        decidedAt: anyDate,
        decisionComment: "Closed due to initial application reversal.",
        qualificationDecidedById: "system:application-reversal",
        qualificationSnapshot: [],
      },
    });

    // #1489: Feed the exact fields written by reversal into a real
    // interviewManagement.options queue read alongside a real rejected interview.
    type ReversedAppRow = {
      id: string;
      name: string;
      type: "INITIAL" | "ADDITIONAL_SUBJECT" | "HIGHER_LEVEL";
      status: "PENDING" | "INTERVIEW" | "ACCEPTED" | "REJECTED" | "RECALLED";
      updatedAt: Date;
      decisionComment: string | null;
      promotedTutorId: string | null;
      invalidatedAt: Date | null;
      interviewAt: Date | null;
      interviewCompletedAt: Date | null;
      interviewDurationMin: number | null;
      decidedByTutorId: string | null;
      subjectIntents: Array<{ subject: { name: string } }>;
      interviewers: Array<{
        tutorId: string;
        attended: boolean;
        isHead: boolean;
        tutor: { englishName: string };
      }>;
      votes: Array<{ tutorId: string }>;
    };
    const updateCall = (
      qualAppUpdateMany.mock.calls as unknown as Array<
        [{ data: { status: "REJECTED"; decisionComment: string } }]
      >
    )[0]?.[0];
    expect(updateCall).toBeDefined();
    const queueRows: ReversedAppRow[] = [
      {
        id: "qual-pending",
        name: "Idle Tutor",
        type: "ADDITIONAL_SUBJECT",
        status: updateCall!.data.status,
        updatedAt: new Date("2026-09-01T00:00:00Z"),
        decisionComment: updateCall!.data.decisionComment,
        promotedTutorId: null,
        invalidatedAt: null,
        interviewAt: null,
        interviewCompletedAt: null,
        interviewDurationMin: null,
        decidedByTutorId: null,
        subjectIntents: [{ subject: { name: "Physics" } }],
        interviewers: [],
        votes: [],
      },
      {
        id: "qual-real-rejected",
        name: "Interviewed Tutor",
        type: "ADDITIONAL_SUBJECT",
        status: "REJECTED",
        updatedAt: new Date("2026-09-01T00:00:00Z"),
        decisionComment: "Panel rejected after interview",
        promotedTutorId: null,
        invalidatedAt: null,
        interviewAt: new Date("2026-08-30T10:00:00Z"),
        interviewCompletedAt: null,
        interviewDurationMin: null,
        decidedByTutorId: "chair-1",
        subjectIntents: [{ subject: { name: "Chemistry" } }],
        interviewers: [
          {
            tutorId: "chair-1",
            attended: false,
            isHead: true,
            tutor: { englishName: "Chair" },
          },
        ],
        votes: [{ tutorId: "chair-1" }],
      },
    ];
    const matchesQueueWhere = (
      row: ReversedAppRow,
      where: Record<string, unknown>,
    ): boolean => {
      const andList = Array.isArray(where.AND)
        ? (where.AND as Record<string, unknown>[])
        : [];
      for (const clause of andList) {
        if (typeof clause.status === "string" && row.status !== clause.status) {
          return false;
        }
        if (Array.isArray(clause.OR)) {
          const matchedOr = (clause.OR as Record<string, unknown>[]).some(
            (branch) => {
              if ("interviewers" in branch) return row.interviewers.length > 0;
              if (
                "status" in branch &&
                typeof branch.status === "object" &&
                branch.status &&
                "in" in branch.status
              ) {
                return (
                  (branch.status as { in: string[] }).in.includes(row.status)
                );
              }
              if ("interviewCompletedAt" in branch)
                return row.interviewCompletedAt !== null;
              if ("interviewAt" in branch) return row.interviewAt !== null;
              if ("votes" in branch) return row.votes.length > 0;
              if ("decidedByTutorId" in branch)
                return row.decidedByTutorId !== null;
              if ("decisionComment" in branch)
                return row.decisionComment !== null;
              return false;
            },
          );
          if (!matchedOr) return false;
        }
      }
      if (where.interviewCompletedAt === null && row.interviewCompletedAt !== null)
        return false;
      if (where.invalidatedAt === null && row.invalidatedAt !== null)
        return false;
      if (
        typeof where.status === "object" &&
        where.status &&
        "not" in where.status &&
        row.status === (where.status as { not: string }).not
      )
        return false;
      if (where.NOT && typeof where.NOT === "object" && !Array.isArray(where.NOT)) {
        const notClause = where.NOT as {
          type?: { not?: string };
          status?: string | { in?: string[] };
          interviewers?: { none?: Record<string, never> };
          interviewAt?: null;
          votes?: { none?: Record<string, never> };
          decidedByTutorId?: null;
        };
        const excludedStatuses =
          typeof notClause.status === "string"
            ? [notClause.status]
            : (notClause.status?.in ?? []);
        if (
          row.type !== notClause.type?.not &&
          excludedStatuses.includes(row.status) &&
          row.interviewers.length === 0 &&
          row.interviewAt === null &&
          row.votes.length === 0 &&
          row.decidedByTutorId === null
        ) {
          return false;
        }
      }
      return true;
    };
    const adminUser = {
      id: "admin-1",
      name: "Admin",
      username: "admin",
      email: "admin@example.test",
      role: "ADMIN",
      tutorId: null,
      studentId: null,
      tuteeMember: false,
      crewStatus: null,
      canTranslate: false,
      tutorAccessRevoked: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      mustChangePassword: false,
      historyAccessRevision: 0,
      emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
      schoolDeparture: null,
      tutor: null,
    };
    const queueDb = {
      user: { findUnique: vi.fn(async () => adminUser) },
      tutorApplication: {
        findMany: vi.fn(
          async ({ where }: { where: Record<string, unknown> }) =>
            queueRows.filter((row) => matchesQueueWhere(row, where)),
        ),
        count: vi.fn(
          async ({ where }: { where: Record<string, unknown> }) =>
            queueRows.filter((row) => matchesQueueWhere(row, where)).length,
        ),
      },
      registrationCode: { findMany: vi.fn(async () => []) },
      tutor: { findMany: vi.fn(async () => []) },
      approvalRequest: { findMany: vi.fn(async () => []) },
      subject: { findMany: vi.fn(async () => []) },
      tutorQualification: { findMany: vi.fn(async () => []) },
    };
    const queueCaller = interviewManagementRouter.createCaller({
      db: queueDb as never,
      headers: new Headers(),
      session: {
        user: { id: "admin-1", name: "Admin", email: "admin@example.test" },
        role: "ADMIN",
        tutorId: null,
        expires: "2099-01-01",
      },
    });
    for (const status of ["", "REJECTED"] as const) {
      const open = await queueCaller.options({ completion: "OPEN", status });
      expect(open.applications.rows.map((r) => r.id)).toEqual([
        "qual-real-rejected",
      ]);
      expect(open.applications.total).toBe(1);
    }
    const all = await queueCaller.options({ completion: "ALL" });
    expect(all.applications.rows.map((r) => r.id)).toEqual([
      "qual-pending",
      "qual-real-rejected",
    ]);
    expect(all.applications.total).toBe(2);
  });

  it("reconciles empty non-superseded active-term pairings (0 PairingTutee rows) with residual execution, continuation, review, reservation, and stranded-tutee coverage (#1444)", async () => {
    const { lockEntity } = await import("~/server/transactions");
    const lockEntityMock = vi.mocked(lockEntity);
    const events: string[] = [];
    lockEntityMock.mockImplementation(async (_tx, key) => {
      events.push(`lock:${key}`);
    });
    mocks.lockApplicationReview.mockImplementation(async (_tx, id?: string) => {
      events.push(`lock:application-review:${id}`);
    });
    mocks.lockStudentRequestReview.mockImplementation(
      async (_tx, survey: { id: string; email: string }) => {
        events.push(`lock:student-survey:${survey.email}:${survey.id}`);
      },
    );
    mocks.lockStudentRequestExecution.mockImplementation(
      async (_tx, tuteeIds: readonly string[]) => {
        for (const id of [...new Set(tuteeIds)].sort()) {
          events.push(`lock:student-request-execution:${id}`);
        }
      },
    );

    const execUpdateMany = vi.fn(async () => {
      events.push("write:studentRequestExecutionAssignment");
      return { count: 1 };
    });
    const contUpdateMany = vi.fn(async () => {
      events.push("write:studentContinuationAssignment");
      return { count: 1 };
    });
    const reviewUpdateMany = vi.fn(async () => {
      events.push("write:studentRequestReview");
      return { count: 1 };
    });
    const pairingUpdateMany = vi.fn(async () => {
      events.push("write:pairing.release");
      return { count: 1 };
    });
    const tuteeUpdateMany = vi.fn(async () => {
      events.push("write:tutee.requeue");
      return { count: 2 };
    });

    const tx = {
      ...emptyDependentTableMocks(),
      tutorApplication: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "app-empty-pairing",
          type: "INITIAL",
          status: "REJECTED",
          email: "tutor@example.test",
          promotedTutorId: "tutor-empty",
          invalidatedAt: null,
        })),
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
        count: vi.fn(async () => 0),
      },
      registrationCode: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      importedRecordProvenance: { findMany: vi.fn(async () => []) },
      tutor: {
        update: vi.fn(async ({ where }: { where: { id: string } }) => {
          events.push(`write:tutor:${where.id}`);
          return { id: where.id, status: "ARCHIVED" };
        }),
      },
      pairingExecutionSuccessor: {
        findMany: vi.fn(
          async (args?: {
            where?: { targetPairingId?: { in?: string[] } };
          }) => {
            if (args?.where?.targetPairingId?.in?.includes("p-empty")) {
              return [{ sourcePairingId: "p-empty-pred" }];
            }
            return [{ sourcePairingId: "p-empty-pred" }];
          },
        ),
      },
      // 0 PairingTutee links remain on p-empty, yet p-empty is still a live active-term pairing.
      pairingTutee: {
        findMany: vi.fn(async () => []),
        deleteMany: vi.fn(async () => {
          events.push("write:pairingTutee.deleteMany");
          return { count: 0 };
        }),
      },
      pairing: {
        findMany: vi.fn(
          async (args?: { where?: { tutorId?: { in?: string[] } } }) => {
            if (args?.where?.tutorId?.in) {
              return [{ id: "p-empty" }];
            }
            return [
              {
                id: "p-empty",
                groupId: null,
                scheduleConfirmed: true,
                roomId: "room-empty",
                roomNeedsAssignment: false,
                roomShortageKey: null,
                tutees: [],
              },
            ];
          },
        ),
        updateMany: pairingUpdateMany,
      },
      pairingGroup: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      studentRequestExecutionAssignment: {
        findMany: vi.fn(async () => [
          {
            surveyId: "survey-exec",
            pairingId: "p-empty",
            tuteeId: "tutee-exec-only",
            sourceTuteeId: "tutee-src-only",
          },
        ]),
        updateMany: execUpdateMany,
      },
      studentContinuationAssignment: {
        findMany: vi.fn(async () => [
          {
            id: "cont-empty",
            surveyId: "survey-cont",
            tuteeId: "tutee-cont-only",
          },
        ]),
        updateMany: contUpdateMany,
      },
      studentRequestReview: {
        findMany: vi.fn(async () => [
          { id: "rev-empty", surveyId: "survey-exec", legacyTuteeId: null },
        ]),
        updateMany: reviewUpdateMany,
      },
      studentSurvey: {
        findMany: vi.fn(async () => [
          { id: "survey-cont", email: "a@example.test" },
          { id: "survey-exec", email: "b@example.test" },
        ]),
      },
      tutee: { updateMany: tuteeUpdateMany },
    } as unknown as DomainDb;

    await reconcileApplicationPrelocked(tx, "app-empty-pairing", [], {
      id: "admin-empty",
      name: "Admin",
    });

    // Both execution and continuation tutees are locked under tutee:* strictly after
    // student-survey:* and strictly before student-request-execution:* and writes.
    expect(events.slice(0, 9)).toEqual([
      "lock:application-review:app-empty-pairing",
      "lock:application:app-empty-pairing",
      "lock:tutor:tutor-empty",
      "lock:student-survey:a@example.test:survey-cont",
      "lock:student-survey:b@example.test:survey-exec",
      "lock:tutee:tutee-cont-only",
      "lock:tutee:tutee-exec-only",
      "lock:student-request-execution:tutee-exec-only",
      "lock:student-request-execution:tutee-src-only",
    ]);
    expect(events[9]).toBe("write:tutor:tutor-empty");

    // Residual dependent records, room reservation, session plans, and stranded tutees are all reconciled.
    const anyDate: unknown = expect.any(Date);
    expect(contUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ["cont-empty"] }, status: "ASSIGNED" },
      data: {
        status: "RELEASED",
        reason: "TUTOR_UNAVAILABLE",
        releasedAt: anyDate,
      },
    });
    expect(execUpdateMany).toHaveBeenCalledWith({
      where: { pairingId: { in: ["p-empty"] }, releasedAt: null },
      data: { releasedAt: anyDate, revision: { increment: 1 } },
    });
    expect(reviewUpdateMany).toHaveBeenCalledWith({
      where: {
        pairingId: { in: ["p-empty", "p-empty-pred"] },
        kind: { in: ["SCHEDULE_CONFLICT", "SUBJECT_DROP"] },
        state: "PENDING",
      },
      data: {
        state: "DENIED",
        resolvedAt: anyDate,
        resolvedByUserId: "admin-empty",
      },
    });
    expect(pairingUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateSessionPlansForPairings).toHaveBeenCalledWith(
      tx,
      ["p-empty"],
      anyDate,
      { prelockedUsers: true },
    );
    const requeueCall = (
      tuteeUpdateMany.mock.calls as unknown as Array<
        [{ where: { id: { in: string[] } } }]
      >
    )[0]?.[0];
    expect(requeueCall?.where.id.in).toEqual([
      "tutee-cont-only",
      "tutee-exec-only",
    ]);
  });
});
