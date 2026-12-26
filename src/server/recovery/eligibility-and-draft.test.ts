import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TransactionDb } from "~/server/transactions";

const {
  mockLockEntity,
  mockLockUsernameNamespace,
  mockLockAccountProfile,
  mockParticipantIdentity,
  mockRecoverySourceRestrictionBlockers,
  mockExecutionParticipantId,
  mockExecutionSourceIds,
  mockSupersededPairingIds,
  mockRequireSchoolParticipation,
  mockRequireAcademicConfirmation,
  mockRequirePolicy,
  mockPublishedPolicy,
  mockFindAccountPolicy,
  mockAssertTutorScheduleAvailable,
  mockAssertPlannedRoomAvailable,
  mockAssertSessionPlanningWeeklyAvailable,
} = vi.hoisted(() => ({
  mockLockEntity: vi.fn(),
  mockLockUsernameNamespace: vi.fn(),
  mockLockAccountProfile: vi.fn(),
  mockParticipantIdentity: vi.fn(),
  mockRecoverySourceRestrictionBlockers: vi.fn(() => []),
  mockExecutionParticipantId: vi.fn(async (_tx: unknown, _kind: unknown, id: string) => id),
  mockExecutionSourceIds: vi.fn(async (_tx: unknown, _kind: unknown, id: string) => [id]),
  mockSupersededPairingIds: vi.fn(async () => [] as string[]),
  mockRequireSchoolParticipation: vi.fn(async () => undefined),
  mockRequireAcademicConfirmation: vi.fn(async () => undefined),
  mockRequirePolicy: vi.fn(async () => undefined),
  mockPublishedPolicy: vi.fn(async () => null),
  mockFindAccountPolicy: vi.fn(async () => null),
  mockAssertTutorScheduleAvailable: vi.fn(async () => undefined),
  mockAssertPlannedRoomAvailable: vi.fn(async () => undefined),
  mockAssertSessionPlanningWeeklyAvailable: vi.fn(async () => undefined),
}));

vi.mock("~/server/transactions", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    lockEntity: mockLockEntity,
  };
});

vi.mock("~/server/auth/username-namespace", () => ({
  lockUsernameNamespace: mockLockUsernameNamespace,
}));

vi.mock("~/server/account-profile-lock", () => ({
  lockAccountProfile: mockLockAccountProfile,
}));

vi.mock("~/server/recovery/adapters/shared", () => ({
  participantIdentity: mockParticipantIdentity,
  recoverySourceRestrictionBlockers: mockRecoverySourceRestrictionBlockers,
}));

vi.mock("~/server/participant-execution", () => ({
  executionParticipantId: mockExecutionParticipantId,
  executionSourceIds: mockExecutionSourceIds,
  supersededPairingIds: mockSupersededPairingIds,
}));

vi.mock("~/server/school-departure", () => ({
  requireSchoolParticipation: mockRequireSchoolParticipation,
}));

vi.mock("~/server/school-departure-guards", () => ({
  requireSchoolParticipation: mockRequireSchoolParticipation,
}));

vi.mock("~/server/academics", () => ({
  requireAcademicConfirmation: mockRequireAcademicConfirmation,
}));

vi.mock("~/server/policy-acceptance", () => ({
  requirePolicy: mockRequirePolicy,
  publishedPolicy: mockPublishedPolicy,
  findAccountPolicy: mockFindAccountPolicy,
}));

vi.mock("~/server/tutor-scheduling", () => ({
  assertTutorScheduleAvailable: mockAssertTutorScheduleAvailable,
}));

vi.mock("~/server/room-bookings", () => ({
  assertPlannedRoomAvailable: mockAssertPlannedRoomAvailable,
}));

vi.mock("~/server/session-planning", () => ({
  assertSessionPlanningWeeklyAvailable: mockAssertSessionPlanningWeeklyAvailable,
}));

import { recoveryHash } from "./capture";
import { inspectRecoveryAssignmentEligibility } from "./adapters/assignment-eligibility";
import {
  consumeRecoveryWorkflowDraft,
  readRecoveryWorkflowDraft,
} from "./workflow-draft";

function makeEligibilityTx(overrides?: {
  tuteeEmail?: string | null;
  surveyEmail?: string | null;
  ownerEmails?: string[];
  aliasEmails?: string[];
  quarterBlock?: { id: string } | null;
  overlappingPairings?: Array<{ id: string }>;
  groupPairings?: Array<{
    id: string;
    tutorId: string;
    termId: string;
    dayOfWeek: number;
    startMin: number;
    endMin: number;
    roomId: string | null;
  }>;
  groupId?: string | null;
}) {
  const studentQuarterBlockFindFirst = vi.fn(
    async () => overrides?.quarterBlock ?? null,
  );
  const pairingFindMany = vi.fn(async (args: { where?: { groupId?: string } }) => {
    if (args.where?.groupId) return overrides?.groupPairings ?? [];
    return overrides?.overlappingPairings ?? [];
  });
  const tx = {
    pairing: {
      findUniqueOrThrow: vi.fn(async () => ({
        id: "pairing-1",
        tutorId: "tutor-1",
        termId: "term-1",
        subject: "Algebra",
        dayOfWeek: 2,
        startMin: 900,
        endMin: 945,
        groupId: overrides?.groupId ?? null,
        timeSlotId: "slot-1",
        roomId: "room-1",
        roomMode: "FIXED",
        scheduleConfirmed: true,
        term: { id: "term-1", active: true, schoolYear: "2026-2027" },
        tutor: { id: "tutor-1", status: "ACTIVE" },
      })),
      findMany: pairingFindMany,
    },
    tutee: {
      findUniqueOrThrow: vi.fn(async () => ({
        id: "tutee-1",
        email: overrides?.tuteeEmail ?? "Tutee.Legacy@Example.EDU ",
        status: "ACTIVE",
        signedRulebook: true,
        signedAt: new Date("2026-09-01T00:00:00Z"),
        signatureName: "Student One",
      })),
    },
    studentSurvey: {
      findUnique: vi.fn(async () =>
        overrides?.surveyEmail === null
          ? null
          : {
              id: "survey-1",
              email: overrides?.surveyEmail ?? " Survey.Mail@Example.EDU",
              intakeTermId: "term-1",
              state: "OPEN",
              invalidatedAt: null,
              confirmedAt: new Date("2026-09-01T00:00:00Z"),
              verificationDueAt: null,
              policyRevision: 1,
              policySnapshot: {},
              payload: {},
              invalidityVersion: 0,
            },
      ),
    },
    tuteeRequestInvalidity: { findUnique: vi.fn(async () => null) },
    studentRequestReview: { findFirst: vi.fn(async () => null) },
    user: {
      findMany: vi.fn(async () =>
        (overrides?.ownerEmails ?? ["Owner.Primary@Example.EDU"]).map(
          (email) => ({ email }),
        ),
      ),
    },
    accountEmail: {
      findMany: vi.fn(async () =>
        (overrides?.aliasEmails ?? ["Alias.Box@Example.EDU"]).map((email) => ({
          email,
        })),
      ),
    },
    studentQuarterBlock: { findFirst: studentQuarterBlockFindFirst },
    subject: {
      findUnique: vi.fn(async () => ({
        id: "subj-1",
        active: true,
        level: { active: true },
      })),
    },
    qualificationGrant: {
      findMany: vi.fn(async () => [
        { tutorId: "tutor-1", sourceSubjectId: "subj-1", subjectId: "subj-1" },
      ]),
    },
    legacySignupDecline: { findUnique: vi.fn(async () => null) },
    disciplinaryCard: { groupBy: vi.fn(async () => []) },
  };
  return {
    tx: tx as unknown as TransactionDb,
    studentQuarterBlockFindFirst,
    pairingFindMany,
  };
}

describe("inspectRecoveryAssignmentEligibility (#1140)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockParticipantIdentity.mockImplementation(
      async (_tx: unknown, kind: "TUTOR" | "TUTEE", sourceId: string) => ({
        binding: { source: { id: sourceId } },
        owners:
          kind === "TUTOR"
            ? [
                {
                  id: "tutor-user-1",
                  role: "TUTOR",
                  tutorId: sourceId,
                  studentId: null,
                  tuteeMember: false,
                  mergedIntoId: null,
                  suspendedAt: null,
                  tutorAccessRevoked: false,
                  recoveryVoidedAt: null,
                  academicProfile: null,
                  schoolDeparture: null,
                },
              ]
            : [
                {
                  id: "student-user-1",
                  role: "STUDENT",
                  tutorId: null,
                  studentId: sourceId,
                  tuteeMember: true,
                  mergedIntoId: null,
                  suspendedAt: null,
                  tutorAccessRevoked: false,
                  recoveryVoidedAt: null,
                  academicProfile: null,
                  schoolDeparture: null,
                },
              ],
        ownerIds: [kind === "TUTOR" ? "tutor-user-1" : "student-user-1"],
        sourceRestrictions: { blockers: [], accounts: [] },
      }),
    );
  });

  it("includes normalized survey, tutee, owner primary, and alias emails in StudentQuarterBlock lookup", async () => {
    const { tx, studentQuarterBlockFindFirst } = makeEligibilityTx({
      quarterBlock: { id: "block-email-only" },
    });

    const result = await inspectRecoveryAssignmentEligibility(tx, {
      pairingId: "pairing-1",
      tuteeId: "tutee-1",
    });

    expect(studentQuarterBlockFindFirst).toHaveBeenCalledWith({
      where: {
        intakeTermId: "term-1",
        OR: [
          { legacyTuteeId: "tutee-1" },
          { surveyId: "survey-1" },
          { userId: { in: ["student-user-1"] } },
          {
            email: {
              in: [
                "alias.box@example.edu",
                "owner.primary@example.edu",
                "survey.mail@example.edu",
                "tutee.legacy@example.edu",
              ],
            },
          },
        ],
      },
      select: { id: true },
    });
    expect(result.blockers).toContain(
      "Current-quarter withdrawal restrictions require their owning restoration workflow.",
    );
  });

  it("blocks double-booked tutee recurring weekly overlaps while ignoring superseded pairings", async () => {
    const { tx } = makeEligibilityTx({
      overlappingPairings: [{ id: "pairing-conflict" }],
    });

    const result = await inspectRecoveryAssignmentEligibility(tx, {
      pairingId: "pairing-1",
      tuteeId: "tutee-1",
    });

    expect(result.blockers).toContain(
      "Learner already has a conflicting confirmed weekly schedule.",
    );

    mockSupersededPairingIds.mockResolvedValueOnce(["pairing-conflict"]);
    const cleared = await inspectRecoveryAssignmentEligibility(tx, {
      pairingId: "pairing-1",
      tuteeId: "tutee-1",
    });
    expect(cleared.blockers).toEqual([]);
  });

  it("checks assertSessionPlanningWeeklyAvailable and reports dated-session collisions as blockers", async () => {
    const { tx, pairingFindMany } = makeEligibilityTx({
      groupId: "group-1",
      groupPairings: [
        {
          id: "pairing-1",
          tutorId: "tutor-1",
          termId: "term-1",
          dayOfWeek: 2,
          startMin: 900,
          endMin: 945,
          roomId: "room-1",
        },
        {
          id: "pairing-2",
          tutorId: "tutor-1",
          termId: "term-1",
          dayOfWeek: 2,
          startMin: 900,
          endMin: 945,
          roomId: "room-1",
        },
      ],
    });
    mockAssertSessionPlanningWeeklyAvailable.mockRejectedValueOnce(
      new TRPCError({
        code: "CONFLICT",
        message: "Student already has a scheduled dated session at this time.",
      }),
    );

    const result = await inspectRecoveryAssignmentEligibility(tx, {
      pairingId: "pairing-1",
      tuteeId: "tutee-1",
    });

    expect(pairingFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { notIn: ["pairing-1", "pairing-2"] },
        }) as unknown,
      }),
    );
    expect(mockAssertSessionPlanningWeeklyAvailable).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        id: "pairing-1",
        excludePairingIds: ["pairing-1", "pairing-2"],
        tuteeIds: ["tutee-1"],
      }),
    );
    expect(result.blockers).toContain(
      "Student already has a scheduled dated session at this time.",
    );
  });

  it("resolves canonical execution target before querying tutee overlap sources", async () => {
    mockExecutionParticipantId.mockImplementation(async () => "tutee-canonical");
    mockExecutionSourceIds.mockImplementation(async () => [
      "tutee-canonical",
      "tutee-1",
    ]);
    const { tx, pairingFindMany } = makeEligibilityTx({
      overlappingPairings: [{ id: "pairing-sibling-conflict" }],
    });

    const result = await inspectRecoveryAssignmentEligibility(tx, {
      pairingId: "pairing-1",
      tuteeId: "tutee-1",
    });

    expect(mockExecutionSourceIds).toHaveBeenCalledWith(
      tx,
      "TUTEE",
      "tutee-canonical",
    );
    expect(pairingFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tutees: { some: { tuteeId: { in: ["tutee-canonical", "tutee-1"] } } },
        }) as unknown,
      }),
    );
    expect(result.blockers).toContain(
      "Learner already has a conflicting confirmed weekly schedule.",
    );
    mockExecutionParticipantId.mockImplementation(
      async (_tx: unknown, _kind: unknown, id: string) => id,
    );
    mockExecutionSourceIds.mockImplementation(
      async (_tx: unknown, _kind: unknown, id: string) => [id],
    );
  });
});

describe("consumeRecoveryWorkflowDraft (#1143)", () => {
  const binding = { source: { id: "tutee-1" } };
  const ownerBindingHash = recoveryHash(binding);

  beforeEach(() => {
    vi.clearAllMocks();
    mockParticipantIdentity.mockResolvedValue({
      binding,
      ownerIds: ["user-1"],
      owners: [],
      sourceRestrictions: { blockers: [], accounts: [] },
    });
  });

  function makeDraftDb(overrides?: {
    draftState?: "PENDING_OWNER_REVIEW" | "CONSUMED";
    draftVersion?: number;
    draftSubmittedSurveyId?: string | null;
    survey?: {
      id: string;
      email: string;
      intakeTermId: string;
      submittedAt: Date;
      state: string;
      confirmedAt: Date | null;
    } | null;
    existingAdoption?: { id: string } | null;
    updateManyImpl?: () => Promise<{ count: number }>;
  }) {
    const draftCreatedAt = new Date("2026-09-01T00:00:00Z");
    const tx = {
      user: {
        findUnique: vi.fn(async () => ({
          id: "user-1",
          email: "student@example.edu",
          emailVerifiedAt: new Date("2026-08-01T00:00:00Z"),
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        })),
      },
      recoveryWorkflowDraft: {
        findUnique: vi.fn(
          async (args: {
            where: { id?: string; submittedSurveyId?: string };
          }) => {
            if (args.where.submittedSurveyId !== undefined) {
              return overrides?.existingAdoption ?? null;
            }
            return {
              id: "draft-1",
              ownerUserId: "user-1",
              sourceTuteeId: "tutee-1",
              sourceSurveyId: "source-survey-1",
              ownerBindingHash,
              state: overrides?.draftState ?? "PENDING_OWNER_REVIEW",
              version: overrides?.draftVersion ?? 1,
              submittedSurveyId: overrides?.draftSubmittedSurveyId ?? null,
              createdAt: draftCreatedAt,
            };
          },
        ),
        updateMany: vi.fn(
          overrides?.updateManyImpl ?? (async () => ({ count: 1 })),
        ),
      },
      studentSurvey: {
        findUnique: vi.fn(async () =>
          overrides?.survey === undefined
            ? {
                id: "new-survey-1",
                email: "student@example.edu",
                intakeTermId: "term-1",
                submittedAt: new Date("2026-09-02T00:00:00Z"),
                state: "OPEN",
                confirmedAt: new Date("2026-09-02T01:00:00Z"),
              }
            : overrides.survey,
        ),
      },
      accountEmail: { findUnique: vi.fn(async () => null) },
      term: { findUnique: vi.fn(async () => ({ active: true })) },
    };
    return tx as unknown as TransactionDb;
  }

  it("acquires program:period -> username-namespace -> account-profile -> draft lock in canonical order", async () => {
    const order: string[] = [];
    mockLockEntity.mockImplementation(async (_tx: unknown, key: string) => {
      order.push(`entity:${key}`);
    });
    mockLockUsernameNamespace.mockImplementation(async () => {
      order.push("username-namespace");
    });
    mockLockAccountProfile.mockImplementation(
      async (_tx: unknown, userId: string) => {
        order.push(`account-profile:${userId}`);
      },
    );

    const tx = makeDraftDb();
    const res = await consumeRecoveryWorkflowDraft(
      tx,
      { draftId: "draft-1", expectedVersion: 1, surveyId: "new-survey-1" },
      { id: "user-1" },
    );

    expect(res).toEqual({
      draftId: "draft-1",
      surveyId: "new-survey-1",
      version: 2,
      replayed: false,
      verificationRequired: false,
    });
    expect(order).toEqual([
      "entity:program:period",
      "username-namespace",
      "account-profile:user-1",
      "entity:recovery-workflow-draft:draft-1",
    ]);
  });

  it("skips outer period/namespace/profile locks when prelockedProfile is true", async () => {
    const tx = makeDraftDb();
    await consumeRecoveryWorkflowDraft(
      tx,
      { draftId: "draft-1", expectedVersion: 1, surveyId: "new-survey-1" },
      { id: "user-1" },
      { prelockedProfile: true },
    );

    expect(mockLockUsernameNamespace).not.toHaveBeenCalled();
    expect(mockLockAccountProfile).not.toHaveBeenCalled();
    expect(mockLockEntity).toHaveBeenCalledTimes(1);
    expect(mockLockEntity).toHaveBeenCalledWith(
      tx,
      "recovery-workflow-draft:draft-1",
    );
  });

  it("throws TRPCError NOT_FOUND instead of raw P2025 when surveyId does not exist", async () => {
    const tx = makeDraftDb({ survey: null });

    await expect(
      consumeRecoveryWorkflowDraft(
        tx,
        { draftId: "draft-1", expectedVersion: 1, surveyId: "missing-survey" },
        { id: "user-1" },
      ),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    const replayTx = makeDraftDb({
      draftState: "CONSUMED",
      draftVersion: 2,
      draftSubmittedSurveyId: "deleted-survey",
      survey: null,
    });
    await expect(
      consumeRecoveryWorkflowDraft(
        replayTx,
        { draftId: "draft-1", expectedVersion: 1, surveyId: "deleted-survey" },
        { id: "user-1" },
      ),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("throws TRPCError CONFLICT when submittedSurveyId is already adopted by another draft (pre-check and P2002 fallback)", async () => {
    const precheckTx = makeDraftDb({
      existingAdoption: { id: "draft-other" },
    });
    await expect(
      consumeRecoveryWorkflowDraft(
        precheckTx,
        { draftId: "draft-1", expectedVersion: 1, surveyId: "new-survey-1" },
        { id: "user-1" },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
    });

    const raceTx = makeDraftDb({
      existingAdoption: null,
      updateManyImpl: async () => {
        const err = new Error("Unique constraint failed") as Error & {
          code: string;
        };
        err.code = "P2002";
        throw err;
      },
    });
    await expect(
      consumeRecoveryWorkflowDraft(
        raceTx,
        { draftId: "draft-1", expectedVersion: 1, surveyId: "new-survey-1" },
        { id: "user-1" },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("allows readRecoveryWorkflowDraft on CONSUMED drafts after confirmed adoption advances User.studentId while failing closed on revoked retained ownership, unhealthy/split Person groups, same-tutee adoption, or pending drafts (#1284)", async () => {
    const healthyPerson = {
      id: "person-1",
      revision: 2,
      mergedIntoId: null,
      primaryUserId: "user-1",
      resolutionState: "CLEAN",
    };
    const postAdoptionBinding = {
      source: { id: "tutee-1", personId: "person-1", historyIdentityRevision: 0 },
      direct: [],
      retained: { userId: "user-1" },
      person: healthyPerson,
    };
    const adoptedBinding = {
      source: { id: "tutee-new", personId: "person-1", historyIdentityRevision: 0 },
      direct: [{ id: "user-1" }],
      retained: { userId: "user-1" },
      person: healthyPerson,
    };
    mockParticipantIdentity.mockImplementation(
      async (_tx: unknown, _kind: unknown, sourceId: string) => ({
        binding: sourceId === "tutee-1" ? postAdoptionBinding : adoptedBinding,
        ownerIds: ["user-1"],
        owners: [],
        sourceRestrictions: { blockers: [], accounts: [] },
      }),
    );

    const consumedTx = makeDraftDb({
      draftState: "CONSUMED",
      draftVersion: 2,
      draftSubmittedSurveyId: "new-survey-1",
      survey: {
        id: "new-survey-1",
        email: "student@example.edu",
        intakeTermId: "term-1",
        submittedAt: new Date("2026-09-02T00:00:00Z"),
        state: "OPEN",
        confirmedAt: new Date("2026-09-02T01:00:00Z"),
        tuteeId: "tutee-new",
      } as never,
    });
    await expect(
      readRecoveryWorkflowDraft(
        consumedTx,
        { draftId: "draft-1" },
        { id: "user-1" },
      ),
    ).resolves.toMatchObject({
      draftId: "draft-1",
      state: "CONSUMED",
      version: 2,
      submittedSurveyId: "new-survey-1",
      answers: null,
    });

    // Pending draft with changed binding STILL fails closed with CONFLICT.
    const pendingTx = makeDraftDb({
      draftState: "PENDING_OWNER_REVIEW",
      draftVersion: 1,
    });
    await expect(
      readRecoveryWorkflowDraft(
        pendingTx,
        { draftId: "draft-1" },
        { id: "user-1" },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Consumed draft whose retained ownership was deleted STILL fails closed with CONFLICT.
    mockParticipantIdentity.mockResolvedValueOnce({
      binding: { ...postAdoptionBinding, retained: null },
      ownerIds: ["user-1"],
      owners: [],
      sourceRestrictions: { blockers: [], accounts: [] },
    });
    await expect(
      readRecoveryWorkflowDraft(
        consumedTx,
        { draftId: "draft-1" },
        { id: "user-1" },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Source Person primaryUserId reassigned to another user fails closed with CONFLICT.
    mockParticipantIdentity.mockResolvedValueOnce({
      binding: {
        ...postAdoptionBinding,
        person: { ...healthyPerson, primaryUserId: "other-user" },
      },
      ownerIds: ["user-1"],
      owners: [],
      sourceRestrictions: { blockers: [], accounts: [] },
    });
    await expect(
      readRecoveryWorkflowDraft(
        consumedTx,
        { draftId: "draft-1" },
        { id: "user-1" },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Adopted Tutee with REVIEW_REQUIRED or merged/reassigned Person fails closed with CONFLICT.
    mockParticipantIdentity
      .mockResolvedValueOnce({
        binding: postAdoptionBinding,
        ownerIds: ["user-1"],
        owners: [],
        sourceRestrictions: { blockers: [], accounts: [] },
      })
      .mockResolvedValueOnce({
        binding: {
          ...adoptedBinding,
          person: { ...healthyPerson, resolutionState: "REVIEW_REQUIRED" },
        },
        ownerIds: ["user-1"],
        owners: [],
        sourceRestrictions: { blockers: [], accounts: [] },
      });
    await expect(
      readRecoveryWorkflowDraft(
        consumedTx,
        { draftId: "draft-1" },
        { id: "user-1" },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Cross-group Person split between sourceTutee and adopted Tutee fails closed with CONFLICT.
    mockParticipantIdentity
      .mockResolvedValueOnce({
        binding: postAdoptionBinding,
        ownerIds: ["user-1"],
        owners: [],
        sourceRestrictions: { blockers: [], accounts: [] },
      })
      .mockResolvedValueOnce({
        binding: {
          ...adoptedBinding,
          source: {
            id: "tutee-new",
            personId: "person-other",
            historyIdentityRevision: 0,
          },
          person: { ...healthyPerson, id: "person-other" },
        },
        ownerIds: ["user-1"],
        owners: [],
        sourceRestrictions: { blockers: [], accounts: [] },
      });
    await expect(
      readRecoveryWorkflowDraft(
        consumedTx,
        { draftId: "draft-1" },
        { id: "user-1" },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Submitted survey pointing back to sourceTuteeId (did not advance to a distinct Tutee) fails closed.
    const sameTuteeTx = makeDraftDb({
      draftState: "CONSUMED",
      draftVersion: 2,
      draftSubmittedSurveyId: "new-survey-1",
      survey: {
        id: "new-survey-1",
        email: "student@example.edu",
        intakeTermId: "term-1",
        submittedAt: new Date("2026-09-02T00:00:00Z"),
        state: "OPEN",
        confirmedAt: new Date("2026-09-02T01:00:00Z"),
        tuteeId: "tutee-1",
      } as never,
    });
    await expect(
      readRecoveryWorkflowDraft(
        sameTuteeTx,
        { draftId: "draft-1" },
        { id: "user-1" },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});
