import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TransactionDb } from "./transactions";
import { SUBJECT_DROP_COOLDOWN_MS } from "~/lib/subject-drop";

const mocks = vi.hoisted(() => ({
  assignments: vi.fn(),
  releaseExecution: vi.fn(),
  ownedStudentIds: vi.fn(),
  requirePolicy: vi.fn(),
  requireSchoolParticipation: vi.fn(),
  preserveHistoricalAcademics: vi.fn(),
  enforceAssignmentQualification: vi.fn(),
  recordDomainAudit: vi.fn(),
  managementNotificationRecipients: vi.fn(),
  notifyRequest: vi.fn(),
  expireStudentRequests: vi.fn(),
}));

vi.mock("./recovery/checkpoint", () => ({
  withAutomaticRecoveryCheckpoint: vi.fn(
    async (
      _tx: unknown,
      _source: unknown,
      _actor: unknown,
      work: () => Promise<unknown>,
    ) => work(),
  ),
  resolveCheckpointProfileLockIds: vi.fn(async () => []),
  lockCheckpointActorAndProfiles: vi.fn(async () => undefined),
}));
vi.mock("./recovery/checkpoint-context", () => ({
  withAutomaticRecoveryCheckpoint: vi.fn(
    async (
      _tx: unknown,
      _source: unknown,
      _actor: unknown,
      work: () => Promise<unknown>,
    ) => work(),
  ),
  resolveCheckpointProfileLockIds: vi.fn(async () => []),
  lockCheckpointActorAndProfiles: vi.fn(async () => undefined),
}));
vi.mock("./recovery/delivery-effects", () => ({
  withRecoveryDeliverySource: vi.fn(
    async (_tx: unknown, _source: unknown, work: () => Promise<unknown>) =>
      work(),
  ),
}));
vi.mock("./student-request-execution", () => ({
  admitStudentRequestExecution: vi.fn(),
  releaseStudentRequestExecution: mocks.releaseExecution,
  studentRequestExecutionAssignments: mocks.assignments,
}));
vi.mock("./student-ownership", () => ({
  ownedStudentIds: mocks.ownedStudentIds,
}));
vi.mock("./policy-acceptance", () => ({
  currentPolicy: vi.fn(),
  lockPolicy: vi.fn(),
  publishedPolicy: vi.fn(),
  findAccountPolicy: vi.fn(),
  requirePolicy: mocks.requirePolicy,
}));
vi.mock("./school-departure", () => ({
  requireSchoolParticipation: mocks.requireSchoolParticipation,
  requireStudentSchoolParticipation: vi.fn(),
}));
vi.mock("./school-departure-guards", () => ({
  requireSchoolParticipation: mocks.requireSchoolParticipation,
  requireStudentSchoolParticipation: vi.fn(),
}));
vi.mock("~/server/historical-academics", () => ({
  preserveHistoricalAcademics: mocks.preserveHistoricalAcademics,
}));
vi.mock("./assignment-qualification", () => ({
  enforceAssignmentQualification: mocks.enforceAssignmentQualification,
}));
vi.mock("./audit/evidence", () => ({
  recordDomainAudit: mocks.recordDomainAudit,
}));
vi.mock("./notifications/core", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    managementNotificationRecipients: mocks.managementNotificationRecipients,
  };
});
vi.mock("./student-request-state", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    expireStudentRequests: mocks.expireStudentRequests,
  };
});
vi.mock("./participant-execution", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    executionParticipantId: vi.fn(async (_tx, _kind, id: string) => id),
    executionPairingId: vi.fn(async (_tx, id: string) => id),
    pairingEvidenceIds: vi.fn(async (_tx, ids: readonly string[]) => [...ids]),
    supersededPairingIds: vi.fn(async () => []),
  };
});
vi.mock("./request-invalidity", () => ({
  assertRequestProcessable: vi.fn(),
  lockStudentRequestReview: vi.fn(),
  requestInvalidity: vi.fn(() => ({ isInvalid: false })),
}));
vi.mock("./request-invalidity-core", () => ({
  assertRequestProcessable: vi.fn(),
  requestInvalidity: vi.fn(() => ({ isInvalid: false })),
}));
vi.mock("./request-review", () => ({
  lockStudentRequestReview: vi.fn(),
}));
vi.mock("./qualifications", () => ({
  lockCatalogue: vi.fn(),
}));
vi.mock("./auth/username-namespace", () => ({
  lockUsernameNamespace: vi.fn(),
}));
vi.mock("./account-profile-lock", () => ({
  applyAccountProfileLockPlan: vi.fn(),
  lockAccountProfile: vi.fn(),
  planAccountProfileLocks: vi.fn(() => []),
}));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/env", () => ({ env: {} }));

import {
  applySubjectDrop,
  assignStudentRequest,
  editStudentAvailability,
  reopenDroppedSubject,
  resolveStudentReview,
} from "./student-workflow";
import { editStudentSignupAnswers } from "./student-signup-state";

const basePayload = {
  englishName: "Sam Tutee",
  email: "sam@example.test",
  preferredContact: "WeChat: sam",
  gradeLevel: "10",
  firstChoiceId: "subj-math",
  secondChoiceId: "subj-econ",
  slotIds: ["slot-1", "slot-2"],
  signatureName: "Sam Tutee",
  agreed: true,
  policyRevision: "rev-1",
};

function createFixture(overrides?: {
  payload?: Partial<typeof basePayload>;
  reviews?: Array<Record<string, unknown>>;
  subjects?: Array<{
    id: string;
    name: string;
    active: boolean;
    level: { active: boolean } | null;
  }>;
  assignments?: Array<{
    surveyId: string;
    pairingId: string;
    tuteeId: string;
    sourceTuteeId: string;
  }>;
}) {
  const submittedAt = new Date("2026-09-01T10:00:00.000Z");
  const survey = {
    id: "survey-1",
    email: "sam@example.test",
    intakeTermId: "term-1",
    state: "OPEN",
    confirmedAt: new Date("2026-09-01T10:05:00.000Z"),
    verificationDueAt: null,
    tuteeId: "tutee-1",
    submittedAt,
    priorityAt: null as Date | null,
    payload: { ...basePayload, ...overrides?.payload },
    currentPayload: { ...basePayload, ...overrides?.payload },
    currentVersion: 1,
    invalidatedAt: null,
  };
  const reviews = [...(overrides?.reviews ?? [])];
  const notifications: Array<Record<string, unknown>> = [];

  const pairings: Record<
    string,
    {
      id: string;
      subject: string;
      tutorId: string;
      tutor: { englishName: string };
    }
  > = {
    "pair-math": {
      id: "pair-math",
      subject: "Math",
      tutorId: "tutor-math",
      tutor: { englishName: "Alice Math" },
    },
    "pair-econ": {
      id: "pair-econ",
      subject: "Econ",
      tutorId: "tutor-econ",
      tutor: { englishName: "Bob Econ" },
    },
  };

  const subjects = overrides?.subjects ?? [
    { id: "subj-math", name: "Math", active: true, level: null },
    { id: "subj-econ", name: "Econ", active: true, level: null },
    { id: "subj-phys", name: "Physics", active: true, level: null },
  ];

  const users = [
    {
      id: "student-user",
      role: "STUDENT",
      email: "sam@example.test",
      tuteeMember: true,
      tutorId: null,
      studentId: "tutee-1",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorAccessRevoked: false,
    },
    {
      id: "admin-user",
      role: "ADMIN",
      email: "admin@example.test",
      tuteeMember: false,
      tutorId: null,
      studentId: null,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorAccessRevoked: false,
    },
    {
      id: "tutor-math-user",
      role: "TUTOR",
      email: "alice@example.test",
      tuteeMember: false,
      tutorId: "tutor-math",
      studentId: null,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorAccessRevoked: false,
    },
    {
      id: "tutor-econ-user",
      role: "TUTOR",
      email: "bob@example.test",
      tuteeMember: false,
      tutorId: "tutor-econ",
      studentId: null,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorAccessRevoked: false,
    },
  ];

  mocks.assignments.mockResolvedValue(
    overrides?.assignments ?? [
      {
        surveyId: "survey-1",
        pairingId: "pair-math",
        tuteeId: "tutee-1",
        sourceTuteeId: "tutee-1",
      },
      {
        surveyId: "survey-1",
        pairingId: "pair-econ",
        tuteeId: "tutee-1",
        sourceTuteeId: "tutee-1",
      },
    ],
  );
  mocks.ownedStudentIds.mockResolvedValue(["tutee-1"]);
  mocks.requirePolicy.mockResolvedValue(undefined);
  mocks.requireSchoolParticipation.mockResolvedValue(undefined);
  mocks.managementNotificationRecipients.mockResolvedValue([
    { id: "admin-user", role: "ADMIN" },
  ]);

  const subjectFindUnique = vi.fn(
    async ({ where }: { where: { id: string } }) =>
      subjects.find((s) => s.id === where.id) ?? null,
  );

  const tx = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => []),
    studentActionConfirmation: {
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    studentSurvey: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === survey.id ? survey : null,
      ),
      findUniqueOrThrow: vi.fn(async () => survey),
      update: vi.fn(
        async ({ data }: { data: { priorityAt?: Date | null } }) => {
          Object.assign(survey, data);
          return survey;
        },
      ),
    },
    term: {
      findUnique: vi.fn(async () => ({
        id: "term-1",
        name: "2026-27 Q1",
        active: true,
      })),
    },
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        users.find((u) => u.id === where.id) ?? null,
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const found = users.find((u) => u.id === where.id);
        if (!found) throw new Error("NOT_FOUND");
        return { name: "Sam Tutee", ...found };
      }),
      findMany: vi.fn(async ({ where }: { where: { OR?: Array<Record<string, unknown>> } }) => {
        const clauses = where.OR ?? [];
        return users.filter((u) =>
          clauses.some((clause) => {
            if (clause.id && typeof clause.id === "object" && "in" in clause.id) {
              return (clause.id as { in: string[] }).in.includes(u.id);
            }
            if (typeof clause.id === "string") return u.id === clause.id;
            if (typeof clause.studentId === "string")
              return u.studentId === clause.studentId;
            if (
              clause.tutorId &&
              typeof clause.tutorId === "object" &&
              "in" in clause.tutorId
            ) {
              return (
                !!u.tutorId &&
                (clause.tutorId as { in: string[] }).in.includes(u.tutorId)
              );
            }
            return false;
          }),
        );
      }),
    },
    studentProfileOwnership: {
      findUnique: vi.fn(async () => ({
        tuteeId: "tutee-1",
        userId: "student-user",
      })),
    },
    pairing: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        pairings[where.id] ?? null,
      ),
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in
          .map((id) => pairings[id])
          .filter((p): p is NonNullable<typeof p> => Boolean(p)),
      ),
    },
    pairingTutee: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: { OR?: Array<{ pairingId: string; tuteeId: string }> };
        }) =>
          (where.OR ?? [])
            .map((entry) => pairings[entry.pairingId])
            .filter((p): p is NonNullable<typeof p> => Boolean(p))
            .map((p) => ({ pairing: { tutorId: p.tutorId } })),
      ),
    },
    subject: {
      findUnique: subjectFindUnique,
      findMany: vi.fn(async ({ where }: { where?: { id?: { in: string[] } } }) =>
        where?.id?.in
          ? subjects.filter((s) => where.id!.in.includes(s.id))
          : subjects,
      ),
      count: vi.fn(async ({ where }: { where?: { id?: { in: string[] } } }) =>
        where?.id?.in
          ? subjects.filter((s) => where.id!.in.includes(s.id)).length
          : subjects.length,
      ),
    },
    tutor: {
      findUnique: vi.fn(async () => ({ id: "tutor-math", status: "ACTIVE" })),
    },
    studentRequestReview: {
      count: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        return reviews.filter((r) => {
          if (where.surveyId && r.surveyId !== where.surveyId) return false;
          if (where.kind && r.kind !== where.kind) return false;
          if (where.state && r.state !== where.state) return false;
          if (Array.isArray(where.OR)) {
            const matched = (where.OR as Array<Record<string, unknown>>).some(
              (sub) =>
                Boolean(sub.pairingId && r.pairingId === sub.pairingId) ||
                Boolean(sub.subjectId && r.subjectId === sub.subjectId),
            );
            if (!matched) return false;
          }
          return true;
        }).length;
      }),
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        return reviews.filter((r) => {
          if (where.surveyId && r.surveyId !== where.surveyId) return false;
          if (where.kind && r.kind !== where.kind) return false;
          if (where.state && r.state !== where.state) return false;
          if (where.reopenedAt === null && r.reopenedAt != null) return false;
          if (
            where.subjectId &&
            typeof where.subjectId === "object" &&
            "not" in where.subjectId &&
            where.subjectId.not === null &&
            !r.subjectId
          )
            return false;
          return true;
        });
      }),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        reviews.find((r) => r.id === where.id) ?? null,
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const found = reviews.find((r) => r.id === where.id);
        if (!found) throw new Error("NOT_FOUND");
        return found;
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `rev-${reviews.length + 1}`,
          state: "PENDING",
          createdAt: new Date(),
          resolvedAt: null,
          resolvedByUserId: null,
          reopenEligibleAt: null,
          reopenedAt: null,
          ...data,
        };
        reviews.push(created);
        return created;
      }),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Record<string, unknown>;
        }) => {
          const found = reviews.find((r) => r.id === where.id);
          if (!found) throw new Error("NOT_FOUND");
          Object.assign(found, data);
          return found;
        },
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          let count = 0;
          for (const r of reviews) {
            if (where.id) {
              if (
                typeof where.id === "object" &&
                where.id !== null &&
                "in" in where.id
              ) {
                if (!(where.id as { in: string[] }).in.includes(r.id as string))
                  continue;
              } else if (r.id !== where.id) {
                continue;
              }
            }
            if (where.surveyId && r.surveyId !== where.surveyId) continue;
            if (where.pairingId) {
              if (
                typeof where.pairingId === "object" &&
                where.pairingId !== null &&
                "in" in where.pairingId
              ) {
                if (
                  !(where.pairingId as { in: string[] }).in.includes(
                    r.pairingId as string,
                  )
                )
                  continue;
              } else if (r.pairingId !== where.pairingId) {
                continue;
              }
            }
            if (where.kind) {
              if (
                typeof where.kind === "object" &&
                where.kind !== null &&
                "in" in where.kind
              ) {
                if (!(where.kind as { in: string[] }).in.includes(r.kind as string))
                  continue;
              } else if (r.kind !== where.kind) {
                continue;
              }
            }
            if (where.state && r.state !== where.state) continue;
            if (where.reopenedAt === null && r.reopenedAt != null) continue;
            Object.assign(r, data);
            count += 1;
          }
          return { count };
        },
      ),
    },
    notification: {
      createMany: vi.fn(
        async ({ data }: { data: Array<Record<string, unknown>> }) => {
          notifications.push(...data);
          return { count: data.length };
        },
      ),
    },
    studentSignupRevision: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
    },
    tutee: {
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
    },
    tuteeAvailability: {
      findMany: vi.fn(async () =>
        survey.currentPayload.slotIds.map((slotId: string) => ({ slotId })),
      ),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async () => ({ count: 1 })),
    },
    timeSlot: {
      findMany: vi.fn(async () => [
        { id: "slot-1", active: true },
        { id: "slot-2", active: true },
      ]),
      count: vi.fn(async ({ where }: { where?: { id?: { in: string[] } } }) =>
        where?.id?.in ? where.id.in.length : 2,
      ),
    },
    programSettings: {
      findUnique: vi.fn(async () => null),
    },
  } as unknown as TransactionDb;

  return { tx, survey, reviews, notifications, subjectFindUnique };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("single-subject drop, cooldown lock, reopen & privacy isolation", () => {
  it("submits a SUBJECT_DROP review notifying only managers, owner, and the dropped pairing's tutor without leaking free-text reason", async () => {
    const f = createFixture();
    const secretReason = "Private medical reason that must never leak";

    const result = await applySubjectDrop(
      f.tx,
      "student-user",
      "survey-1",
      "pair-math",
      secretReason,
      "ticket-1",
    );

    expect(result.ok).toBe(true);
    expect(f.reviews).toHaveLength(1);
    expect(f.reviews[0]).toMatchObject({
      surveyId: "survey-1",
      kind: "SUBJECT_DROP",
      pairingId: "pair-math",
      subjectId: "subj-math",
      state: "PENDING",
      reason: secretReason,
    });

    // Recipients: admin-user, student-user, tutor-math-user ONLY (NOT tutor-econ-user!)
    const recipientIds = f.notifications.map((n) => n.userId).sort();
    expect(recipientIds).toEqual([
      "admin-user",
      "student-user",
      "tutor-math-user",
    ]);
    expect(recipientIds).not.toContain("tutor-econ-user");

    // Free-text reason MUST NEVER appear anywhere in any notification payload
    const serialized = JSON.stringify(f.notifications);
    expect(serialized).not.toContain(secretReason);
  });

  it("refuses dropping the sole remaining subject", async () => {
    const f = createFixture({
      payload: { secondChoiceId: undefined },
      assignments: [
        {
          surveyId: "survey-1",
          pairingId: "pair-math",
          tuteeId: "tutee-1",
          sourceTuteeId: "tutee-1",
        },
      ],
    });

    await expect(
      applySubjectDrop(
        f.tx,
        "student-user",
        "survey-1",
        "pair-math",
        "Want to drop my only subject",
        "ticket-1",
      ),
    ).rejects.toThrow(/only remaining subject/i);
  });

  it("approves SUBJECT_DROP, releases only Math, sets 14-day cooldown, cancels stale schedule reviews, and blocks re-assignment while locked", async () => {
    const f = createFixture({
      reviews: [
        {
          id: "drop-rev-1",
          surveyId: "survey-1",
          legacyTuteeId: null,
          kind: "SUBJECT_DROP",
          pairingId: "pair-math",
          subjectId: "subj-math",
          requestedByUserId: "student-user",
          reason: "Sensitive reason",
          state: "PENDING",
          createdAt: new Date(),
          resolvedAt: null,
          resolvedByUserId: null,
          reopenEligibleAt: null,
          reopenedAt: null,
        },
        {
          id: "sched-rev-1",
          surveyId: "survey-1",
          legacyTuteeId: null,
          kind: "SCHEDULE_CONFLICT",
          pairingId: "pair-math",
          subjectId: null,
          requestedByUserId: "tutor-math-user",
          reason: "Old schedule conflict",
          state: "PENDING",
          createdAt: new Date(),
          resolvedAt: null,
          resolvedByUserId: null,
          reopenEligibleAt: null,
          reopenedAt: null,
        },
      ],
    });

    await resolveStudentReview(f.tx, "admin-user", "drop-rev-1", true, "t-ok");

    const approved = f.reviews.find((r) => r.id === "drop-rev-1")!;
    expect(approved.state).toBe("APPROVED");
    expect(approved.resolvedAt).toBeInstanceOf(Date);
    expect(approved.reopenEligibleAt).toBeInstanceOf(Date);
    expect(
      (approved.reopenEligibleAt as Date).getTime() -
        (approved.resolvedAt as Date).getTime(),
    ).toBe(SUBJECT_DROP_COOLDOWN_MS);

    // Stale schedule review on Math cancelled
    expect(f.reviews.find((r) => r.id === "sched-rev-1")!.state).toBe("DENIED");

    // Released ONLY Math pairing (Econ untouched)
    expect(mocks.releaseExecution).toHaveBeenCalledWith(
      f.tx,
      expect.objectContaining({ id: "survey-1" }),
      { pairingId: "pair-math", unassignedStatus: "PENDING" },
    );

    // Notifications scoped to Math tutor, student, and admin — NOT Econ tutor, NO free-text reason
    const recipientIds = f.notifications.map((n) => n.userId).sort();
    expect(recipientIds).toEqual([
      "admin-user",
      "student-user",
      "tutor-math-user",
    ]);
    expect(JSON.stringify(f.notifications)).not.toContain("Sensitive reason");

    // Defense-in-depth: staff cannot assign Math while it is locked as dropped
    await expect(
      assignStudentRequest(
        f.tx,
        "survey-1",
        "admin-user",
        "assign-ticket",
        "subj-math",
        "tutor-math",
      ),
    ).rejects.toThrow(/dropped/i);
  });

  it("blocks reopening during cooldown, then reopens after cooldown, resets priorityAt (preserving submittedAt), and notifies ZERO tutors", async () => {
    const futureEligible = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    const f = createFixture({
      assignments: [
        {
          surveyId: "survey-1",
          pairingId: "pair-econ",
          tuteeId: "tutee-1",
          sourceTuteeId: "tutee-1",
        },
      ],
      reviews: [
        {
          id: "drop-rev-1",
          surveyId: "survey-1",
          kind: "SUBJECT_DROP",
          pairingId: "pair-math",
          subjectId: "subj-math",
          requestedByUserId: "student-user",
          reason: "Too busy",
          state: "APPROVED",
          createdAt: new Date("2026-09-10T00:00:00.000Z"),
          resolvedAt: new Date("2026-09-11T00:00:00.000Z"),
          resolvedByUserId: "admin-user",
          reopenEligibleAt: futureEligible,
          reopenedAt: null,
        },
      ],
    });

    // Blocked while in cooldown
    await expect(
      reopenDroppedSubject(
        f.tx,
        "student-user",
        "survey-1",
        "drop-rev-1",
        "reopen-ticket-1",
      ),
    ).rejects.toThrow(/cooldown/i);

    // Advance past cooldown
    f.reviews[0]!.reopenEligibleAt = new Date(Date.now() - 60_000);
    const originalSubmittedAt = f.survey.submittedAt;

    const reopened = await reopenDroppedSubject(
      f.tx,
      "student-user",
      "survey-1",
      "drop-rev-1",
      "reopen-ticket-2",
    );

    expect(reopened.ok).toBe(true);
    expect(reopened.priorityAt).toBeInstanceOf(Date);
    expect(f.survey.priorityAt).toEqual(reopened.priorityAt);
    // Original submittedAt intake evidence MUST remain immutable
    expect(f.survey.submittedAt).toEqual(originalSubmittedAt);
    expect(f.reviews[0]!.reopenedAt).toEqual(reopened.priorityAt);

    // Reopen notification goes ONLY to admin + student (zero tutors notified!)
    const recipientIds = f.notifications.map((n) => n.userId).sort();
    expect(recipientIds).toEqual(["admin-user", "student-user"]);
    expect(recipientIds).not.toContain("tutor-econ-user");
    expect(recipientIds).not.toContain("tutor-math-user");

    // Audit recorded
    expect(mocks.recordDomainAudit).toHaveBeenCalledWith(
      f.tx,
      expect.objectContaining({
        operation: "studentWorkflow.reopenDroppedSubject",
        entity: "StudentSurvey",
        entityId: "survey-1",
      }),
    );

    // Cannot reopen twice
    await expect(
      reopenDroppedSubject(
        f.tx,
        "student-user",
        "survey-1",
        "drop-rev-1",
        "reopen-ticket-3",
      ),
    ).rejects.toThrow(/already been reopened/i);
  });

  it("locks dropped subject in editSignup during the 2-week cooldown, then allows editing/changing it after cooldown with priority reset", async () => {
    const futureEligible = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    const f = createFixture({
      assignments: [
        {
          surveyId: "survey-1",
          pairingId: "pair-econ",
          tuteeId: "tutee-1",
          sourceTuteeId: "tutee-1",
        },
      ],
      reviews: [
        {
          id: "drop-rev-1",
          surveyId: "survey-1",
          kind: "SUBJECT_DROP",
          pairingId: "pair-math",
          subjectId: "subj-math",
          requestedByUserId: "student-user",
          reason: "Too busy",
          state: "APPROVED",
          createdAt: new Date("2026-09-10T00:00:00.000Z"),
          resolvedAt: new Date("2026-09-11T00:00:00.000Z"),
          resolvedByUserId: "admin-user",
          reopenEligibleAt: futureEligible,
          reopenedAt: null,
        },
      ],
    });

    const baseEditAnswers = {
      englishName: "Sam Tutee",
      preferredContact: "WeChat: sam",
      gradeLevel: "10",
      firstChoiceId: "subj-math",
      secondChoiceId: "subj-econ",
      slotIds: ["slot-1"],
    };

    // During 2-week cooldown: cannot replace dropped Math with Physics
    await expect(
      editStudentSignupAnswers(f.tx, "student-user", {
        id: "survey-1",
        expectedVersion: 1,
        clientKey: "00000000-0000-4000-8000-000000000101",
        answers: { ...baseEditAnswers, firstChoiceId: "subj-phys" },
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "SIGNUP_ASSIGNED_SUBJECT_LOCKED",
    });

    // Advance past 2-week cooldown
    f.reviews[0]!.reopenEligibleAt = new Date(Date.now() - 60_000);
    const originalSubmittedAt = f.survey.submittedAt;

    // Editing only availability (keeping dropped Math unchanged) must NOT reopen Math or reset priority
    await editStudentSignupAnswers(f.tx, "student-user", {
      id: "survey-1",
      expectedVersion: 1,
      clientKey: "00000000-0000-4000-8000-000000000102",
      answers: { ...baseEditAnswers, slotIds: ["slot-1", "slot-2"] },
    });
    expect(f.reviews[0]!.reopenedAt).toBeNull();
    expect(f.survey.priorityAt).toBeNull();
    expect(f.survey.currentVersion).toBe(2);

    // Changing dropped Math to Physics after cooldown resolves the drop review and resets priorityAt
    // (requires at least 2 active slots now that 2 subjects are active again)
    await expect(
      editStudentSignupAnswers(f.tx, "student-user", {
        id: "survey-1",
        expectedVersion: 2,
        clientKey: "00000000-0000-4000-8000-000000000104",
        answers: { ...baseEditAnswers, firstChoiceId: "subj-phys", slotIds: ["slot-1"] },
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Choose at least as many available time slots as requested subjects.",
    });

    await editStudentSignupAnswers(f.tx, "student-user", {
      id: "survey-1",
      expectedVersion: 2,
      clientKey: "00000000-0000-4000-8000-000000000103",
      answers: {
        ...baseEditAnswers,
        firstChoiceId: "subj-phys",
        slotIds: ["slot-1", "slot-2"],
      },
    });
    expect(f.reviews[0]!.reopenedAt).toBeInstanceOf(Date);
    expect(f.survey.priorityAt).toEqual(f.reviews[0]!.reopenedAt);
    expect(f.survey.submittedAt).toEqual(originalSubmittedAt);
    expect(f.survey.currentVersion).toBe(3);
  });

  it("blocks reopening a dropped subject when fewer than 2 active availability slots are saved", async () => {
    const f = createFixture({
      payload: { slotIds: ["slot-1"] },
      assignments: [
        {
          surveyId: "survey-1",
          pairingId: "pair-econ",
          tuteeId: "tutee-1",
          sourceTuteeId: "tutee-1",
        },
      ],
      reviews: [
        {
          id: "drop-rev-1",
          surveyId: "survey-1",
          kind: "SUBJECT_DROP",
          pairingId: "pair-math",
          subjectId: "subj-math",
          requestedByUserId: "student-user",
          reason: "Too busy",
          state: "APPROVED",
          createdAt: new Date("2026-09-10T00:00:00.000Z"),
          resolvedAt: new Date("2026-09-11T00:00:00.000Z"),
          resolvedByUserId: "admin-user",
          reopenEligibleAt: new Date(Date.now() - 60_000),
          reopenedAt: null,
        },
      ],
    });

    await expect(
      reopenDroppedSubject(
        f.tx,
        "student-user",
        "survey-1",
        "drop-rev-1",
        "reopen-ticket-low-slots",
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message:
        "Add at least as many available time slots as requested subjects before reopening this subject.",
    });
  });

  it("enforces at least 2 distinct active slots in editStudentAvailability for 2 active subjects, and 1 slot once a subject is dropped", async () => {
    const f = createFixture();
    // 2 active subjects -> 1 slot or duplicate slot must be rejected
    await expect(
      editStudentAvailability(f.tx, "student-user", "survey-1", ["slot-1"], 1),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message:
        "Choose at least as many available time slots as requested subjects.",
    });
    await expect(
      editStudentAvailability(
        f.tx,
        "student-user",
        "survey-1",
        ["slot-1", "slot-1"],
        1,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message:
        "Choose at least as many available time slots as requested subjects.",
    });

    // 2 distinct active slots -> accepted (matches existing slots, returns ok)
    await expect(
      editStudentAvailability(
        f.tx,
        "student-user",
        "survey-1",
        ["slot-1", "slot-2"],
        1,
      ),
    ).resolves.toMatchObject({ ok: true });

    // Once Math is dropped (1 active subject remaining), 1 slot is allowed
    f.reviews.push({
      id: "drop-rev-avail",
      surveyId: "survey-1",
      kind: "SUBJECT_DROP",
      pairingId: "pair-math",
      subjectId: "subj-math",
      requestedByUserId: "student-user",
      reason: "Schedule change",
      state: "APPROVED",
      createdAt: new Date("2026-09-10T00:00:00.000Z"),
      resolvedAt: new Date("2026-09-11T00:00:00.000Z"),
      resolvedByUserId: "admin-user",
      reopenEligibleAt: new Date(Date.now() + 86_400_000),
      reopenedAt: null,
    });
    (f.tx as unknown as { tutee: Record<string, unknown> }).tutee.findUnique =
      vi.fn(async () => ({ englishName: "Sam Tutee" }));
    await expect(
      editStudentAvailability(f.tx, "student-user", "survey-1", ["slot-1"], 1),
    ).resolves.toMatchObject({ ok: true });
  });

  it("returns CONFLICT before multi-subject slot count check when expectedVersion is stale, and allows 1 slot when availability is optional", async () => {
    const f = createFixture();
    // Stale expectedVersion (0 vs 1) must report CONFLICT even when only 1 slot is posted for 2 subjects
    await expect(
      editStudentAvailability(f.tx, "student-user", "survey-1", ["slot-1"], 0),
    ).rejects.toMatchObject({
      code: "CONFLICT",
    });

    // When tutee availability is configured as optional, 1 active slot is allowed for 2 active subjects
    (
      f.tx as unknown as {
        programSettings: { findUnique: ReturnType<typeof vi.fn> };
        tutee: Record<string, unknown>;
      }
    ).programSettings.findUnique = vi.fn(async () => ({
      signupFields: { tutee: { availability: "optional" } },
    }));
    (f.tx as unknown as { tutee: Record<string, unknown> }).tutee.findUnique =
      vi.fn(async () => ({ englishName: "Sam Tutee" }));
    await expect(
      editStudentAvailability(f.tx, "student-user", "survey-1", ["slot-1"], 1),
    ).resolves.toMatchObject({ ok: true });
  });

  it("rejects assignStudentRequest when the requested subject belongs to a deactivated SubjectLevel (#1287)", async () => {
    const f = createFixture({
      assignments: [],
      subjects: [
        {
          id: "subj-math",
          name: "AP Math",
          active: true,
          level: { active: false },
        },
        {
          id: "subj-econ",
          name: "Econ",
          active: true,
          level: { active: true },
        },
      ],
    });

    await expect(
      assignStudentRequest(
        f.tx,
        "survey-1",
        "admin-user",
        "assign-ticket-deactivated-level",
        "subj-math",
        "tutor-math",
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "Choose an active subject and tutor.",
    });

    expect(f.subjectFindUnique).toHaveBeenCalledWith({
      where: { id: "subj-math" },
      include: { level: true },
    });
  });

  it("rejects reopenDroppedSubject when the dropped subject belongs to a deactivated SubjectLevel (#1287)", async () => {
    const f = createFixture({
      assignments: [
        {
          surveyId: "survey-1",
          pairingId: "pair-econ",
          tuteeId: "tutee-1",
          sourceTuteeId: "tutee-1",
        },
      ],
      subjects: [
        {
          id: "subj-math",
          name: "AP Math",
          active: true,
          level: { active: false },
        },
        {
          id: "subj-econ",
          name: "Econ",
          active: true,
          level: { active: true },
        },
      ],
      reviews: [
        {
          id: "drop-rev-deactivated-level",
          surveyId: "survey-1",
          kind: "SUBJECT_DROP",
          pairingId: "pair-math",
          subjectId: "subj-math",
          requestedByUserId: "student-user",
          reason: "Too busy",
          state: "APPROVED",
          createdAt: new Date("2026-09-10T00:00:00.000Z"),
          resolvedAt: new Date("2026-09-11T00:00:00.000Z"),
          resolvedByUserId: "admin-user",
          reopenEligibleAt: new Date(Date.now() - 60_000),
          reopenedAt: null,
        },
      ],
    });

    await expect(
      reopenDroppedSubject(
        f.tx,
        "student-user",
        "survey-1",
        "drop-rev-deactivated-level",
        "reopen-ticket-deactivated-level",
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "This subject is no longer active in the current program.",
    });

    expect(f.subjectFindUnique).toHaveBeenCalledWith({
      where: { id: "subj-math" },
      select: {
        id: true,
        name: true,
        active: true,
        level: { select: { active: true } },
      },
    });
    expect(f.reviews[0]!.reopenedAt).toBeNull();
    expect(f.survey.priorityAt).toBeNull();
  });
});
