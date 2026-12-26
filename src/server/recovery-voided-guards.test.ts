import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb, TransactionDb } from "./transactions";

vi.mock("~/server/auth/username", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    lockUsernameNamespace: vi.fn(async () => undefined),
  };
});
vi.mock("~/server/auth/username-namespace", () => ({
  lockUsernameNamespace: vi.fn(async () => undefined),
}));
vi.mock("~/server/request-invalidity", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    lockApplicationReview: vi.fn(async () => undefined),
    lockStudentRequestReview: vi.fn(async () => undefined),
    assertRequestProcessable: vi.fn(),
  };
});
vi.mock("~/server/request-review", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    lockApplicationReview: vi.fn(async () => undefined),
    lockStudentRequestReview: vi.fn(async () => undefined),
    assertRequestProcessable: vi.fn(),
  };
});
vi.mock("~/server/qualifications", () => ({
  lockCatalogue: vi.fn(async () => undefined),
}));
vi.mock("~/server/school-departure", () => ({
  requireSchoolParticipation: vi.fn(async () => undefined),
}));
vi.mock("~/server/account-profile", () => ({
  lockAccountProfile: vi.fn(async () => undefined),
}));
vi.mock("~/server/account-profile-lock", () => ({
  lockAccountProfile: vi.fn(async () => undefined),
  lockAccountProfiles: vi.fn(async () => undefined),
  lockAccountProfilesWithActors: vi.fn(async () => undefined),
}));
vi.mock("~/server/program/features", () => ({
  assertFeatureEnabled: vi.fn(async () => undefined),
  getFeatures: vi.fn(async () => ({
    INTERVIEWS: true,
    CREW: true,
    QUARTER_SYSTEM: true,
    EMAIL_2FA: false,
    VIEWER_SIGNUP: true,
  })),
}));
vi.mock("~/server/transactions", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    inTransaction: async <T>(db: unknown, fn: (tx: unknown) => Promise<T>) =>
      fn(db),
    lockEntity: vi.fn(async () => undefined),
    isTopLevelClient: () => false,
  };
});
vi.mock("~/server/recovery/checkpoint", () => ({
  withAutomaticRecoveryCheckpoint: async (
    _tx: unknown,
    _meta: unknown,
    _actor: unknown,
    fn: () => Promise<unknown>,
  ) => fn(),
}));

import { previewCombine } from "./combine-accounts";
import { decideQualificationApplication } from "./qualification-applications";
import { decideCrewApplication } from "./crew/signup";
import {
  assertHeadDiscretionarySignupChange,
  unassignStudentSignup,
} from "./student-signup-management";
import {
  getContinuationAssignmentReason,
  reconcileStudentContinuations,
} from "./student-continuation-assignment";
import { inspectSurvey, confirmSurvey } from "./student-survey";
import { stageStudentSignupIntent } from "./student-signup-intents";
import {
  deliverAccountInvitation,
  redeemAccountInvitation,
} from "./auth/account-invitations";
import { registrationCompletionProof } from "./auth/registration";
import { createHash } from "node:crypto";

const VOIDED_AT = new Date("2026-05-01T00:00:00Z");

describe("recoveryVoidedAt guards (#1046, #1047)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("previewCombine flags a recovery-voided survivor or duplicate as already retired (#1046)", async () => {
    const baseUser = {
      id: "u-active",
      email: "active@example.test",
      role: "TUTOR",
      mergedIntoId: null,
      recoveryVoidedAt: null as Date | null,
      suspendedAt: null,
      schoolDeparture: null,
      passwordHash: "scrypt$hash",
      emailVerifiedAt: new Date(),
      mustChangePassword: false,
      tutorId: null,
      studentId: null,
      tutor: null,
      student: null,
      academicProfile: null,
      emails: [{ email: "active@example.test", verifiedAt: new Date() }],
    };
    const voidedUser = {
      ...baseUser,
      id: "u-voided",
      email: "voided@example.test",
      passwordHash: null,
      recoveryVoidedAt: VOIDED_AT,
      emails: [{ email: "voided@example.test", verifiedAt: new Date() }],
    };
    const db = {
      user: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === "u-voided" ? voidedUser : baseUser,
        ),
        count: vi.fn(async () => 0),
      },
      studentSurvey: { count: vi.fn(async () => 0) },
      term: { findFirst: vi.fn(async () => ({ id: "term-active" })) },
      approvalRequest: { findMany: vi.fn(async () => []) },
      crewStatusRequest: { count: vi.fn(async () => 0) },
      studentRequestReview: { count: vi.fn(async () => 0) },
      tutorStatusRequest: { count: vi.fn(async () => 0) },
      tuteeRemovalRequest: { count: vi.fn(async () => 0) },
      accountAppeal: { count: vi.fn(async () => 0) },
      studentAppeal: { count: vi.fn(async () => 0) },
      studentSignupAppeal: { count: vi.fn(async () => 0) },
      tutorApplication: { count: vi.fn(async () => 0) },
      crewApplication: { count: vi.fn(async () => 0) },
      studentProfileOwnership: { findMany: vi.fn(async () => []) },
      tutorProfileOwnership: { findMany: vi.fn(async () => []) },
      messagePermission: { findUnique: vi.fn(async () => null) },
      messageRestriction: { findUnique: vi.fn(async () => null) },
      directMessage: { count: vi.fn(async () => 0) },
      policyAcceptance: { count: vi.fn(async () => 0) },
      notification: { count: vi.fn(async () => 0) },
      patrol: { count: vi.fn(async () => 0) },
      academicConfirmation: { count: vi.fn(async () => 0) },
      tutor: {
        findUnique: vi.fn(async () => null),
        count: vi.fn(async () => 0),
      },
    } as unknown as DomainDb;

    const preview = await previewCombine(db, {
      survivorId: "u-active",
      duplicateId: "u-voided",
    });
    expect(preview.conflicts).toContain("A selected login is already retired.");
  });

  it("inspectSurvey and confirmSurvey reject a recovery-voided account with passwordHash: null without resurrecting it (#1046)", async () => {
    const token = "a".repeat(64);
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const surveyRow = {
      id: "survey-1",
      email: "voided@example.test",
      intakeTermId: "term-1",
      state: "OPEN",
      tokenHash,
      confirmedAt: null,
      invalidatedAt: null,
      submittedAt: new Date("2026-05-01T00:00:00Z"),
      verificationDueAt: new Date("2099-05-01T00:00:00Z"),
      tuteeId: null,
      emailLocale: "en",
      payload: {
        englishName: "Alex Student",
        firstName: "Alex",
        lastName: "Student",
        email: "voided@example.test",
        gradeLevel: "10",
        firstChoiceId: "sub-1",
        slotIds: ["slot-1"],
        preferredContact: "Email",
        signatureName: "Alex Student",
        agreed: true,
        policyRevision: "rev-1",
      },
      latestRevisionPayload: null,
    };
    const voidedUser = {
      id: "u-voided",
      email: "voided@example.test",
      name: "Alex Student",
      role: "TUTOR",
      passwordHash: null,
      mergedIntoId: null,
      suspendedAt: null,
      recoveryVoidedAt: VOIDED_AT,
    };
    const userUpdate = vi.fn();
    const db = {
      $queryRaw: vi.fn(async () => []),
      term: {
        findFirst: vi.fn(async () => ({ id: "term-1", active: true })),
        findUnique: vi.fn(async () => ({ id: "term-1", active: true })),
      },
      studentSurvey: {
        findMany: vi.fn(async () => []),
        findFirst: vi.fn(async () => surveyRow),
        findUnique: vi.fn(async () => surveyRow),
        updateMany: vi.fn(async () => ({ count: 0 })),
        count: vi.fn(async () => 0),
      },
      user: {
        findFirst: vi.fn(async () => voidedUser),
        findUnique: vi.fn(async () => voidedUser),
        update: userUpdate,
      },
      accountEmail: {
        findMany: vi.fn(async () => []),
      },
      retiredHistoryOwnership: {
        findMany: vi.fn(async () => []),
      },
      historyRowOwnership: {
        findMany: vi.fn(async () => []),
      },
      subject: {
        count: vi.fn(async () => 1),
        findMany: vi.fn(async () => [{ id: "sub-1", name: "Math" }]),
      },
      timeSlot: {
        count: vi.fn(async () => 1),
        findMany: vi.fn(async () => []),
      },
      programSettings: {
        findUnique: vi.fn(async () => ({
          offeredGrades: [9, 10, 11, 12],
          primaryNamePolicy: "OPTIONAL",
        })),
      },
      studentQuarterBlock: {
        findFirst: vi.fn(async () => null),
      },
      studentProfileOwnership: {
        findMany: vi.fn(async () => []),
      },
      tutee: {
        findMany: vi.fn(async () => []),
      },
    } as unknown as DomainDb;

    await expect(inspectSurvey(db, token)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      confirmSurvey(db, token, "NewPassword123!"),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it("decideQualificationApplication rejects a recovery-voided actor and a departed panel chair (#1047)", async () => {
    const queries: string[] = [];
    const makeQualTx = (actorOverrides: Record<string, unknown>, hasPanel: boolean) =>
      ({
        $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
          queries.push(strings.join("?"));
          return [];
        }),
        tutorApplication: {
          findUnique: vi.fn(async () => ({
            requestedTutorId: "tutor-applicant",
          })),
          findUniqueOrThrow: vi.fn(async () => ({
            id: "qual-1",
            type: "ADDITIONAL_SUBJECT",
            status: hasPanel ? "INTERVIEW" : "PENDING",
            requestedTutorId: "tutor-applicant",
            requestedSubjectId: "sub-1",
            invalidatedAt: null,
            interviewers: hasPanel
              ? [{ tutorId: "tutor-chair", isHead: true }]
              : [],
          })),
        },
        user: {
          findUnique: vi.fn(
            async ({ where }: { where: { id?: string; tutorId?: string } }) =>
              where.tutorId === "tutor-applicant"
                ? { id: "applicant-user-1" }
                : {
                    id: "actor-1",
                    role: "ADMIN",
                    tutorId: "tutor-chair",
                    suspendedAt: null,
                    mergedIntoId: null,
                    recoveryVoidedAt: null,
                    tutorAccessRevoked: false,
                    schoolDeparture: null,
                    ...actorOverrides,
                  },
          ),
          count: vi.fn(async () => 0),
        },
      }) as unknown as TransactionDb;

    await expect(
      decideQualificationApplication(
        makeQualTx({ recoveryVoidedAt: VOIDED_AT }, false),
        { id: "actor-1", role: "ADMIN", tutorId: "tutor-chair" },
        {
          id: "qual-1",
          accept: true,
          comment: "Reviewed",
          expectedUpdatedAt: new Date(),
        },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(queries.some((q) => q.includes('FROM "User"') && q.includes("FOR SHARE"))).toBe(true);

    await expect(
      decideQualificationApplication(
        makeQualTx({ schoolDeparture: { reason: "GRADUATED" } }, true),
        { id: "actor-1", role: "ADMIN", tutorId: "tutor-chair" },
        {
          id: "qual-1",
          accept: true,
          comment: "Reviewed",
          expectedUpdatedAt: new Date(),
        },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("decideCrewApplication rejects a recovery-voided actor (#1047)", async () => {
    const tx = {
      $queryRaw: vi.fn(async () => []),
      user: {
        findUnique: vi.fn(async () => ({
          id: "actor-1",
          role: "ADMIN",
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: VOIDED_AT,
        })),
      },
    } as unknown as DomainDb;

    await expect(
      decideCrewApplication(
        tx,
        { applicationId: "crew-app-1", action: "ACCEPT" },
        { id: "actor-1", name: "Admin" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("student-signup-management rejects a recovery-voided actor in assertHeadDiscretionarySignupChange and unassignStudentSignup (#1047)", async () => {
    const tx = {
      studentSurvey: {
        findFirst: vi.fn(async () => ({ id: "survey-1" })),
        findUnique: vi.fn(async () => ({ id: "survey-1", state: "OPEN" })),
        findUniqueOrThrow: vi.fn(async () => ({
          id: "survey-1",
          email: "s@example.test",
          tuteeId: "tutee-1",
        })),
      },
      tutee: {
        findUnique: vi.fn(async () => ({
          id: "tutee-1",
          intakeTermId: "term-1",
          signupSurvey: { id: "survey-1", state: "OPEN", confirmedAt: new Date() },
        })),
      },
      term: {
        findUnique: vi.fn(async () => ({ active: true })),
      },
      pairing: {
        findUnique: vi.fn(async () => ({
          subject: "Math",
          term: { active: true },
          tutees: [{ tuteeId: "tutee-1" }],
        })),
      },
      user: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "actor-1",
          role: "HEAD",
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: VOIDED_AT,
        })),
      },
    } as unknown as TransactionDb;

    await expect(
      assertHeadDiscretionarySignupChange(tx, "actor-1", "admin.deletePairing", {
        id: "pairing-1",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      unassignStudentSignup(tx, "actor-1", {
        id: "survey-1",
        pairingId: "pairing-1",
        expectedVersion: 1,
        clientKey: "client-key-1",
        signedTicket: "ticket-1",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("student-continuation-assignment treats a recovery-voided tutor as TUTOR_UNAVAILABLE and does not short-circuit pre-check (#1047)", async () => {
    const tx = {
      pairing: {
        findUnique: vi.fn(async () => ({
          id: "source-pairing",
          tutorId: "tutor-1",
          subject: "Math",
          dayOfWeek: 1,
          startMin: 600,
          endMin: 660,
          scheduleConfirmed: true,
          tutees: [{ tuteeId: "tutee-1" }],
        })),
        findMany: vi.fn(async () => [
          {
            id: "target-pairing",
            tutorId: "tutor-1",
            subject: "Math",
            dayOfWeek: 1,
            startMin: 600,
            endMin: 660,
            scheduleConfirmed: true,
            tutees: [{ tuteeId: "tutee-1" }],
          },
        ]),
      },
      participantConsolidation: {
        findFirst: vi.fn(async () => null),
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
      },
      pairingExecutionSuccessor: {
        findFirst: vi.fn(async () => null),
      },
      tutor: {
        findUnique: vi.fn(async () => ({
          id: "tutor-1",
          status: "ACTIVE",
          user: {
            role: "TUTOR",
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: VOIDED_AT,
            tutorAccessRevoked: false,
            schoolDeparture: null,
          },
        })),
        findMany: vi.fn(async () => [
          {
            id: "tutor-1",
            status: "ACTIVE",
            user: {
              role: "TUTOR",
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: VOIDED_AT,
              tutorAccessRevoked: false,
              schoolDeparture: null,
            },
          },
        ]),
      },
      term: {
        findFirst: vi.fn(async () => ({ id: "term-1", active: true })),
      },
      subject: {
        findUnique: vi.fn(async () => ({
          id: "sub-1",
          name: "Math",
          active: true,
          level: { id: "lvl-1", rank: 1, groupId: "grp-1", active: true },
        })),
      },
      timeSlot: {
        findFirst: vi.fn(async () => ({ id: "slot-1", active: true })),
      },
      studentContinuationAssignment: {
        findMany: vi.fn(async () => [
          {
            id: "cont-1",
            status: "ASSIGNED",
            tuteeId: "tutee-1",
            targetPairingId: "target-pairing",
            snapshot: {
              tutorId: "tutor-1",
              subject: "Math",
              dayOfWeek: 1,
              startMin: 600,
              endMin: 660,
            },
          },
        ]),
      },
      tutorAvailability: {
        findMany: vi.fn(async () => [
          {
            tutorId: "tutor-1",
            slot: { dayOfWeek: 1, startMin: 540, endMin: 720 },
          },
        ]),
      },
    } as unknown as TransactionDb;

    const reason = await getContinuationAssignmentReason(
      tx,
      { id: "source-pairing" },
      "tutee-1",
    );
    expect(reason).toBe("TUTOR_UNAVAILABLE");

    // In reconcileStudentContinuations, when the lock-free pre-check sees recoveryVoidedAt,
    // allIntact must be false so it enters the transaction path (verified by term.findFirst called twice).
    const termMock = (
      tx as unknown as { term: { findFirst: ReturnType<typeof vi.fn> } }
    ).term.findFirst;
    termMock.mockResolvedValueOnce({ id: "term-1" }).mockResolvedValueOnce(null);
    await reconcileStudentContinuations(tx);
    expect(termMock).toHaveBeenCalledTimes(2);
  });

  it("stageStudentSignupIntent rejects a recovery-voided account (#1046)", async () => {
    const intentCreate = vi.fn();
    const db = {
      studentSignupIntent: {
        findUnique: vi.fn(async () => null),
        create: intentCreate,
      },
      studentSurvey: {
        findMany: vi.fn(async () => []),
      },
      signupLease: {
        findFirst: vi.fn(async () => null),
      },
      term: {
        findFirst: vi.fn(async () => ({
          id: "term-1",
          active: true,
          tuteeSignupStart: new Date("2020-01-01T00:00:00Z"),
          tuteeSignupEnd: new Date("2099-01-01T00:00:00Z"),
        })),
      },
      user: {
        findFirst: vi.fn(async () => ({
          id: "u-voided",
          email: "voided@example.test",
          mergedIntoId: null,
          suspendedAt: null,
          recoveryVoidedAt: VOIDED_AT,
        })),
        findUniqueOrThrow: vi.fn(async () => ({
          id: "u-voided",
          email: "voided@example.test",
          mergedIntoId: null,
          suspendedAt: null,
          recoveryVoidedAt: VOIDED_AT,
        })),
      },
    } as unknown as DomainDb;

    await expect(
      stageStudentSignupIntent(
        db,
        {
          englishName: "Alex Student",
          firstName: "Alex",
          lastName: "Student",
          email: "voided@example.test",
          gradeLevel: "10",
          firstChoiceId: "sub-1",
          secondChoiceId: undefined,
          slotIds: ["slot-1"],
          preferredContact: "Email",
          signatureName: "Alex Student",
          agreed: true,
          policyRevision: "rev-1",
        },
        "client-key-voided",
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(intentCreate).not.toHaveBeenCalled();
  });

  it("redeemAccountInvitation and deliverAccountInvitation reject a recovery-voided account with passwordHash: null (#1046)", async () => {
    const verifiedAt = new Date("2026-05-01T00:00:00Z");
    const codeHash = createHash("sha256").update("AB12C").digest("hex");
    const proof = registrationCompletionProof(
      "invitation",
      "account:inv-1",
      codeHash,
      verifiedAt,
    );
    const invitationRow = {
      id: "inv-1",
      kind: "VIEWER",
      sourceKey: "viewer:vr-1",
      source: {
        type: "viewer",
        id: "vr-1",
        challenge: codeHash,
        verifiedAt: verifiedAt.toISOString(),
      },
      email: "voided@example.test",
      accountId: "u-voided",
      sessionVersion: 0,
      codeHash,
      verifiedAt,
      completedAt: null,
      loginUsedAt: null,
      expiresAt: new Date("2099-05-01T00:00:00Z"),
      attempts: 0,
      receipt: null,
    };
    const voidedUser = {
      id: "u-voided",
      email: "voided@example.test",
      name: "Voided User",
      sessionVersion: 0,
      passwordHash: null,
      mergedIntoId: null,
      suspendedAt: null,
      recoveryVoidedAt: VOIDED_AT,
      twoFactorEnabled: false,
    };
    const userUpdate = vi.fn();
    const db = {
      $queryRaw: vi.fn(async () => []),
      accountInvitation: {
        findUnique: vi.fn(async () => invitationRow),
      },
      viewerSignup: {
        findUnique: vi.fn(async () => ({
          id: "vr-1",
          email: "voided@example.test",
          codeHash,
          verifiedAt,
          usedAt: null,
          codeExpiresAt: new Date("2099-05-01T00:00:00Z"),
        })),
      },
      user: {
        findFirst: vi.fn(async () => voidedUser),
        update: userUpdate,
      },
    } as unknown as DomainDb;

    await expect(
      redeemAccountInvitation(db, {
        invitationId: "inv-1",
        proof,
        firstName: "Alex",
        lastName: "Voided",
        password: "NewPassword123!",
        reviewed: true,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(userUpdate).not.toHaveBeenCalled();

    await expect(
      deliverAccountInvitation(
        {
          ...db,
          accountInvitation: { findUnique: vi.fn(async () => null) },
        } as unknown as DomainDb,
        {
          display: true,
          kind: "VIEWER",
          email: "voided@example.test",
          sourceKey: "viewer:vr-1:fresh",
          source: {
            type: "viewer",
            id: "vr-1",
            challenge: codeHash,
            verifiedAt: verifiedAt.toISOString(),
          },
        },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});
