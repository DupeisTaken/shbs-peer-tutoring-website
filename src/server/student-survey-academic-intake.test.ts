import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";

const mocks = vi.hoisted(() => ({
  applyAcademicIntake: vi.fn(),
  accountAcademics: vi.fn(),
  ensureUserUsername: vi.fn(),
  updateAccountProfile: vi.fn(),
  assertOfferedGrade: vi.fn(),
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/transactions", () => ({
  inTransaction: async <T>(db: unknown, work: (tx: unknown) => Promise<T>) =>
    work(db),
  lockEntity: vi.fn(async () => undefined),
}));
vi.mock("~/server/student-request-state", () => ({
  expireStudentRequests: vi.fn(async () => undefined),
}));
vi.mock("~/server/auth/username", () => ({
  lockUsernameNamespace: vi.fn(async () => undefined),
  ensureUserUsername: mocks.ensureUserUsername,
}));
vi.mock("~/server/account-profile", () => ({
  lockAccountProfile: vi.fn(async () => undefined),
  updateAccountProfile: mocks.updateAccountProfile,
}));
vi.mock("~/server/qualifications", () => ({
  lockCatalogue: vi.fn(async () => undefined),
}));
vi.mock("~/server/student-signup-validation", () => ({
  validateChoices: vi.fn(async () => true),
}));
vi.mock("~/server/program/profile-policy", () => ({
  assertPrimaryName: vi.fn(async () => undefined),
  assertOfferedGrade: mocks.assertOfferedGrade,
}));
vi.mock("~/server/school-departure", () => ({
  requireSchoolParticipation: vi.fn(async () => undefined),
}));
vi.mock("~/server/student-intake-restriction", () => ({
  findStudentQuarterBlock: vi.fn(async () => null),
}));
vi.mock("~/server/student-ownership", () => ({
  ownedStudentIds: vi.fn(async () => []),
  retainStudentOwnership: vi.fn(async () => undefined),
}));
vi.mock("~/server/program/name-fields", () => ({
  configuredNewNames: vi.fn(),
  configuredLegacyIntakeName: vi.fn(),
  ensureNameFallbackForRole: vi.fn(async () => undefined),
}));
vi.mock("~/server/auth/password", () => ({
  hashPasswordAsync: vi.fn(async () => "hashed-password"),
  newPasswordPolicyError: vi.fn(() => null),
}));
vi.mock("~/server/academics", () => ({
  applyAcademicIntake: mocks.applyAcademicIntake,
  accountAcademics: mocks.accountAcademics,
}));

import { confirmSurvey, resolveSurveyAcademicIntake } from "./student-survey";

describe("confirmSurvey academic intake with replacement intents (#1445)", () => {
  const submittedAt = new Date("2026-10-01T00:00:00.000Z");
  const basePayload = {
    englishName: "Student Example",
    email: "student@example.test",
    preferredContact: "student@example.test",
    firstChoiceId: "math",
    slotIds: ["slot-1"],
    signatureName: "Student Example",
    agreed: true,
    policyRevision: "rev-1",
  };

  beforeEach(() => {
    mocks.applyAcademicIntake.mockReset().mockResolvedValue(undefined);
    mocks.accountAcademics.mockReset().mockResolvedValue({
      academic: { confirmedAt: new Date(), expectedGraduationYear: 2028 },
    });
    mocks.ensureUserUsername.mockReset().mockResolvedValue("sexample");
    mocks.updateAccountProfile.mockReset().mockResolvedValue(undefined);
    mocks.assertOfferedGrade.mockReset().mockResolvedValue(undefined);
  });

  function buildConfirmDb(options: {
    originalGrade?: string;
    hasReplacement?: boolean;
    replacementGrade?: string;
    existingUser?: {
      id: string;
      email: string;
      name: string;
      role: string;
      passwordHash: string;
      emailVerifiedAt: Date | null;
      studentId: string | null;
      mergedIntoId: string | null;
      suspendedAt: Date | null;
      recoveryVoidedAt: Date | null;
      profileVersion: number;
    } | null;
    academicAccountId?: string | null;
    academicProfileVersion?: number | null;
    spoofedCurrentMetadata?: {
      academicAccountId?: string | null;
      academicProfileVersion?: number | null;
    };
  }) {
    const surveyRow = {
      id: "survey-1",
      email: "student@example.test",
      emailLocale: "en",
      intakeTermId: "term-1",
      state: "OPEN",
      invalidatedAt: null,
      confirmedAt: null,
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      verificationDueAt: null,
      tuteeId: null,
      submittedAt,
      tokenHash: "a".repeat(64),
      policyRevision: "rev-1",
      policySnapshot: [],
      payload: {
        ...basePayload,
        ...(options.originalGrade !== undefined
          ? { gradeLevel: options.originalGrade }
          : {}),
        academicAccountId: options.academicAccountId ?? null,
        academicProfileVersion: options.academicProfileVersion ?? null,
      },
      currentPayload:
        options.hasReplacement ||
        options.replacementGrade !== undefined ||
        options.spoofedCurrentMetadata
          ? {
              englishName: "Student Example",
              preferredContact: "student@example.test",
              firstChoiceId: "math",
              slotIds: ["slot-1"],
              ...(options.replacementGrade !== undefined
                ? { gradeLevel: options.replacementGrade }
                : {}),
              ...(options.spoofedCurrentMetadata ?? {}),
            }
          : null,
    };

    const intentRow = {
      id: "intent-1",
      surveyId: "survey-1",
      email: "student@example.test",
      verifiedAt: new Date("2026-10-01T01:00:00.000Z"),
      completedAt: null,
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    };

    const createdUser = {
      id: "new-user-1",
      email: "student@example.test",
      name: "Student Example",
      role: "STUDENT",
      passwordHash: "hashed-password",
      emailVerifiedAt: new Date(),
      studentId: null,
      mergedIntoId: null,
      suspendedAt: null,
      recoveryVoidedAt: null,
      profileVersion: 0,
    };

    const tuteeCreate = vi.fn<
      (args: { data: { gradeLevel: string | null } }) => Promise<{ id: string }>
    >(async () => ({ id: "tutee-1" }));

    const mockDb = {
      $queryRaw: vi.fn(async () => []),
      studentSurvey: {
        findUnique: vi.fn(async () => surveyRow),
        count: vi.fn(async () => 0),
        update: vi.fn(async () => surveyRow),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      studentSignupIntent: {
        findUnique: vi.fn(async () => intentRow),
        findUniqueOrThrow: vi.fn(async () => intentRow),
      },
      term: {
        findFirst: vi.fn(async () => ({ id: "term-1", schoolYear: "26-27" })),
      },
      user: {
        findFirst: vi.fn(async () => options.existingUser ?? null),
        findUnique: vi.fn(async () => options.existingUser ?? null),
        create: vi.fn(async () => createdUser),
        update: vi.fn(async () => options.existingUser ?? createdUser),
      },
      person: {
        create: vi.fn(async () => ({ id: "person-1" })),
      },
      tutee: {
        create: tuteeCreate,
      },
      policyAcceptance: {
        upsert: vi.fn(async () => ({})),
      },
    };

    return { mockDb: mockDb as unknown as DomainDb, tuteeCreate, surveyRow };
  }

  it.each([
    { label: "corrected grade", originalGrade: "10", replacementGrade: "11" },
    {
      label: "filled omitted grade",
      originalGrade: undefined,
      replacementGrade: "11",
    },
  ])(
    "passes updated currentPayload gradeLevel ($label) to applyAcademicIntake and materializes matching Tutee gradeLevel",
    async ({ originalGrade, replacementGrade }) => {
      const { mockDb, tuteeCreate } = buildConfirmDb({
        originalGrade,
        replacementGrade,
      });

      await confirmSurvey(mockDb, "a".repeat(64), "StudentPassword123!", {
        tokenIsDigest: true,
        verifiedSignupIntentId: "intent-1",
      });

      expect(mocks.assertOfferedGrade).toHaveBeenCalledWith(mockDb, 11);
      expect(tuteeCreate).toHaveBeenCalledOnce();
      expect(tuteeCreate.mock.calls[0]?.[0]).toMatchObject({
        data: { gradeLevel: "11" },
      });
      expect(mocks.applyAcademicIntake).toHaveBeenCalledWith(
        mockDb,
        "new-user-1",
        "11",
        "26-27",
        submittedAt,
        "VERIFIED_SURVEY",
        undefined,
      );
    },
  );

  it.each([
    {
      label: "omits gradeLevel",
      replacementGrade: undefined,
      expectedTuteeGrade: null,
      expectedIntakeGrade: undefined,
    },
    {
      label: "sets empty gradeLevel",
      replacementGrade: "",
      expectedTuteeGrade: "",
      expectedIntakeGrade: "",
    },
  ])(
    "clears superseded original gradeLevel in confirmSurvey when replacement intent $label",
    async ({ replacementGrade, expectedTuteeGrade, expectedIntakeGrade }) => {
      const { mockDb, tuteeCreate } = buildConfirmDb({
        originalGrade: "10",
        hasReplacement: true,
        replacementGrade,
      });

      await confirmSurvey(mockDb, "a".repeat(64), "StudentPassword123!", {
        tokenIsDigest: true,
        verifiedSignupIntentId: "intent-1",
      });

      expect(mocks.assertOfferedGrade).toHaveBeenCalledWith(mockDb, null);
      expect(tuteeCreate).toHaveBeenCalledOnce();
      expect(tuteeCreate.mock.calls[0]?.[0]).toMatchObject({
        data: { gradeLevel: expectedTuteeGrade },
      });
      expect(mocks.applyAcademicIntake).toHaveBeenCalledWith(
        mockDb,
        "new-user-1",
        expectedIntakeGrade,
        "26-27",
        submittedAt,
        "VERIFIED_SURVEY",
        undefined,
      );
    },
  );

  it("rejects a non-offered replacement gradeLevel in assertOfferedGrade before materializing or calling applyAcademicIntake", async () => {
    mocks.assertOfferedGrade.mockRejectedValueOnce(
      new Error("Grade not offered"),
    );
    const { mockDb, tuteeCreate } = buildConfirmDb({
      originalGrade: "10",
      replacementGrade: "12",
    });

    await expect(
      confirmSurvey(mockDb, "a".repeat(64), "StudentPassword123!", {
        tokenIsDigest: true,
        verifiedSignupIntentId: "intent-1",
      }),
    ).rejects.toThrow("Grade not offered");

    expect(mocks.assertOfferedGrade).toHaveBeenCalledWith(mockDb, 12);
    expect(tuteeCreate).not.toHaveBeenCalled();
    expect(mocks.applyAcademicIntake).not.toHaveBeenCalled();
  });

  it("keeps source-owned academicSnapshot version from row.payload even when replacement intent updates gradeLevel", async () => {
    const existingUser = {
      id: "user-existing",
      email: "student@example.test",
      name: "Canonical Name",
      role: "TUTOR",
      passwordHash: "existing-hash",
      emailVerifiedAt: new Date(),
      studentId: null,
      mergedIntoId: null,
      suspendedAt: null,
      recoveryVoidedAt: null,
      profileVersion: 4,
    };
    const { mockDb } = buildConfirmDb({
      originalGrade: "10",
      replacementGrade: "11",
      existingUser,
      academicAccountId: existingUser.id,
      academicProfileVersion: 4,
      spoofedCurrentMetadata: {
        academicAccountId: "other-user",
        academicProfileVersion: 99,
      },
    });

    await confirmSurvey(mockDb, "a".repeat(64), undefined, {
      tokenIsDigest: true,
      authenticatedUserId: existingUser.id,
      verifiedSignupIntentId: "intent-1",
    });

    expect(mocks.applyAcademicIntake).toHaveBeenCalledWith(
      mockDb,
      existingUser.id,
      "11",
      "26-27",
      submittedAt,
      "VERIFIED_SURVEY",
      4,
    );
  });

  it("resolveSurveyAcademicIntake clears superseded grade when replacement currentPayload omits gradeLevel", () => {
    const resolved = resolveSurveyAcademicIntake(
      {
        payload: {
          ...basePayload,
          gradeLevel: "10",
          academicAccountId: "u-1",
          academicProfileVersion: 2,
        },
        currentPayload: {
          englishName: "Student Example",
          preferredContact: "student@example.test",
          firstChoiceId: "math",
          slotIds: ["slot-1"],
        },
        submittedAt,
      },
      "u-1",
    );

    expect(resolved).toEqual({
      gradeLevel: undefined,
      submittedAt,
      expectedProfileVersion: 2,
    });
  });
});
