import { beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import type { TransactionDb } from "./transactions";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  resolveCheckpointProfileLockIds: vi.fn(),
  lockCheckpointActorAndProfiles: vi.fn(),
  withAutomaticRecoveryCheckpoint: vi.fn(),
  lockStudentRequestReview: vi.fn(),
  lockCatalogue: vi.fn(),
  lockUsernameNamespace: vi.fn(),
  lockPolicy: vi.fn(),
  requirePolicy: vi.fn(),
  requireSchoolParticipation: vi.fn(),
  ownedStudentIds: vi.fn(),
  preserveHistoricalAcademics: vi.fn(),
  enforceAssignmentQualification: vi.fn(),
  expireStudentRequests: vi.fn(),
  lockSessionPlanning: vi.fn(),
  releaseSessionLegacyParticipation: vi.fn(),
  releaseDisbandedPairingReservations: vi.fn(),
  supersededPairingIds: vi.fn(),
  managementNotificationRecipients: vi.fn(),
  lockEntity: vi.fn(),
}));

vi.mock("./transactions", () => ({
  inTransaction: vi.fn(
    async (db: unknown, work: (tx: TransactionDb) => Promise<unknown>) =>
      work(db as TransactionDb),
  ),
  lockEntity: mocks.lockEntity,
}));

vi.mock("./recovery/checkpoint", () => ({
  resolveCheckpointProfileLockIds: mocks.resolveCheckpointProfileLockIds,
  lockCheckpointActorAndProfiles: mocks.lockCheckpointActorAndProfiles,
  withAutomaticRecoveryCheckpoint: mocks.withAutomaticRecoveryCheckpoint,
}));

vi.mock("./recovery/delivery-effects", () => ({
  withRecoveryDeliverySource: vi.fn(
    async (_tx: unknown, _source: unknown, work: () => Promise<unknown>) =>
      work(),
  ),
}));

vi.mock("./request-invalidity", () => ({
  assertRequestProcessable: vi.fn((row: { invalidatedAt: Date | null }) => {
    if (row.invalidatedAt) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "This request is flagged as invalid. Clear its flag before processing it.",
      });
    }
  }),
  lockStudentRequestReview: mocks.lockStudentRequestReview,
  requestInvalidity: vi.fn(() => ({ isInvalid: false })),
}));
vi.mock("./request-invalidity-core", () => ({
  assertRequestProcessable: vi.fn((row: { invalidatedAt: Date | null }) => {
    if (row.invalidatedAt) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "This request is flagged as invalid. Clear its flag before processing it.",
      });
    }
  }),
  requestInvalidity: vi.fn(() => ({ isInvalid: false })),
}));
vi.mock("./request-review", () => ({
  lockStudentRequestReview: mocks.lockStudentRequestReview,
}));

vi.mock("./qualifications", () => ({
  lockCatalogue: mocks.lockCatalogue,
}));

vi.mock("./auth/username-namespace", () => ({
  lockUsernameNamespace: mocks.lockUsernameNamespace,
}));

vi.mock("./policy-acceptance", () => ({
  currentPolicy: vi.fn(),
  lockPolicy: mocks.lockPolicy,
  publishedPolicy: vi.fn(),
  findAccountPolicy: vi.fn(),
  requirePolicy: mocks.requirePolicy,
}));

vi.mock("./school-departure", () => ({
  requireSchoolParticipation: mocks.requireSchoolParticipation,
  requireStudentSchoolParticipation: vi.fn(),
}));

vi.mock("./student-ownership", () => ({
  ownedStudentIds: mocks.ownedStudentIds,
}));

vi.mock("~/server/historical-academics", () => ({
  preserveHistoricalAcademics: mocks.preserveHistoricalAcademics,
}));

vi.mock("./assignment-qualification", () => ({
  enforceAssignmentQualification: mocks.enforceAssignmentQualification,
}));

vi.mock("./student-request-state", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    expireStudentRequests: mocks.expireStudentRequests,
  };
});

vi.mock("./session-planning", () => ({
  lockSessionPlanning: mocks.lockSessionPlanning,
  releaseSessionLegacyParticipation: mocks.releaseSessionLegacyParticipation,
}));

vi.mock("./participant-execution", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    executionParticipantId: vi.fn(async (_tx, _kind, id: string) => id),
    executionPairingId: vi.fn(async (_tx, id: string) => id),
    pairingEvidenceIds: vi.fn(async (_tx, ids: readonly string[]) => [...ids]),
    supersededPairingIds: mocks.supersededPairingIds,
    releaseDisbandedPairingReservations:
      mocks.releaseDisbandedPairingReservations,
  };
});

vi.mock("./notifications/core", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    managementNotificationRecipients: mocks.managementNotificationRecipients,
  };
});

vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/env", () => ({ env: {} }));

import {
  applyStudentAbort,
  applySubjectDrop,
  assignStudentRequest,
  editStudentAvailability,
  recallStudentRequest,
  reopenDroppedSubject,
  resolveStudentReview,
} from "./student-workflow";

type MockUser = {
  id: string;
  role: "STUDENT" | "VIEWER" | "TUTOR" | "ADMIN" | "HEAD";
  tutorId?: string | null;
  studentId?: string | null;
  suspendedAt?: Date | null;
  mergedIntoId?: string | null;
  recoveryVoidedAt?: Date | null;
  tuteeMember: boolean;
};

type MockSurvey = {
  id: string;
  email: string;
  intakeTermId: string;
  tuteeId: string | null;
  state: "OPEN" | "RECALLED" | "ABORTED" | "EXPIRED";
  confirmedAt: Date | null;
  verificationDueAt: Date | null;
  currentVersion: number;
  firstAssignedAt: Date | null;
  invalidatedAt: Date | null;
  submittedAt: Date;
  priorityAt: Date | null;
  payload: Record<string, unknown>;
  currentPayload: Record<string, unknown>;
};

const samplePayload = {
  englishName: "Victim Tutee",
  email: "victim@example.test",
  gradeLevel: "10",
  preferredContact: "Email",
  firstChoiceId: "subj-math",
  secondChoiceId: "subj-econ",
  slotIds: ["slot-1", "slot-2"],
};

function makeOracleFixture() {
  const users = new Map<string, MockUser>([
    [
      "attacker",
      {
        id: "attacker",
        role: "STUDENT",
        studentId: "tutee-attacker",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        tuteeMember: true,
      },
    ],
    [
      "viewer-user",
      {
        id: "viewer-user",
        role: "VIEWER",
        studentId: "tutee-victim",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        tuteeMember: false,
      },
    ],
    [
      "non-member",
      {
        id: "non-member",
        role: "STUDENT",
        studentId: "tutee-victim",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        tuteeMember: false,
      },
    ],
    [
      "suspended-user",
      {
        id: "suspended-user",
        role: "STUDENT",
        studentId: "tutee-victim",
        suspendedAt: new Date("2026-09-01T00:00:00Z"),
        mergedIntoId: null,
        recoveryVoidedAt: null,
        tuteeMember: true,
      },
    ],
    [
      "victim",
      {
        id: "victim",
        role: "STUDENT",
        studentId: "tutee-victim",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        tuteeMember: true,
      },
    ],
    [
      "admin-1",
      {
        id: "admin-1",
        role: "ADMIN",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        tuteeMember: false,
      },
    ],
  ]);

  const terms = new Map<string, { id: string; active: boolean; name: string }>([
    ["term-active", { id: "term-active", active: true, name: "Active Q1" }],
    ["term-ended", { id: "term-ended", active: false, name: "Ended Q0" }],
  ]);

  const pastDeadline = new Date("2020-01-01T00:00:00Z");
  const surveys = new Map<string, MockSurvey>([
    [
      "survey-foreign-open",
      {
        id: "survey-foreign-open",
        email: "victim-open@example.test",
        intakeTermId: "term-active",
        tuteeId: "tutee-victim",
        state: "OPEN",
        confirmedAt: new Date("2026-09-01T00:00:00Z"),
        verificationDueAt: null,
        currentVersion: 1,
        firstAssignedAt: null,
        invalidatedAt: null,
        submittedAt: new Date("2026-09-01T00:00:00Z"),
        priorityAt: null,
        payload: samplePayload,
        currentPayload: samplePayload,
      },
    ],
    [
      "survey-foreign-closed",
      {
        id: "survey-foreign-closed",
        email: "victim-closed@example.test",
        intakeTermId: "term-active",
        tuteeId: "tutee-victim",
        state: "RECALLED",
        confirmedAt: new Date("2026-09-01T00:00:00Z"),
        verificationDueAt: null,
        currentVersion: 1,
        firstAssignedAt: null,
        invalidatedAt: null,
        submittedAt: new Date("2026-09-01T00:00:00Z"),
        priorityAt: null,
        payload: samplePayload,
        currentPayload: samplePayload,
      },
    ],
    [
      "survey-foreign-ended-quarter",
      {
        id: "survey-foreign-ended-quarter",
        email: "victim-ended@example.test",
        intakeTermId: "term-ended",
        tuteeId: "tutee-victim",
        state: "OPEN",
        confirmedAt: new Date("2026-09-01T00:00:00Z"),
        verificationDueAt: null,
        currentVersion: 1,
        firstAssignedAt: null,
        invalidatedAt: null,
        submittedAt: new Date("2026-09-01T00:00:00Z"),
        priorityAt: null,
        payload: samplePayload,
        currentPayload: samplePayload,
      },
    ],
    [
      "survey-foreign-expired-unverified",
      {
        id: "survey-foreign-expired-unverified",
        email: "victim-expired@example.test",
        intakeTermId: "term-active",
        tuteeId: "tutee-victim",
        state: "OPEN",
        confirmedAt: null,
        verificationDueAt: pastDeadline,
        currentVersion: 1,
        firstAssignedAt: null,
        invalidatedAt: null,
        submittedAt: new Date("2026-09-01T00:00:00Z"),
        priorityAt: null,
        payload: samplePayload,
        currentPayload: samplePayload,
      },
    ],
  ]);

  const tutees = new Map<string, { id: string; status: "PENDING" | "ACTIVE" | "INACTIVE" }>([
    ["tutee-victim", { id: "tutee-victim", status: "ACTIVE" }],
    ["tutee-attacker", { id: "tutee-attacker", status: "ACTIVE" }],
  ]);

  const confirmUpdateMany = vi.fn(async () => ({ count: 1 }));
  const rawQueries: string[] = [];
  const tx = {
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...vals: unknown[]) => {
      const sql = strings.join("?").replace(/\s+/g, " ").trim();
      rawQueries.push(`${sql} :: ${JSON.stringify(vals)}`);
      mocks.events.push(`queryRaw:${sql}`);
      return [];
    }),
    $executeRaw: vi.fn(async () => 1),
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        users.get(where.id) ?? null,
      ),
    },
    tutee: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        tutees.get(where.id) ?? null,
      ),
    },
    participantConsolidation: {
      findUnique: vi.fn(async () => null),
    },
    studentSurvey: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        surveys.get(where.id) ?? null,
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = surveys.get(where.id);
        if (!row) throw new Error("P2025: Record not found");
        return row;
      }),
    },
    term: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        terms.get(where.id) ?? null,
      ),
    },
    studentRequestReview: {
      findUnique: vi.fn(async () => null),
    },
    studentActionConfirmation: {
      findUnique: vi.fn(async () => null),
      updateMany: confirmUpdateMany,
    },
  } as unknown as TransactionDb;

  mocks.ownedStudentIds.mockImplementation(async (_tx: unknown, uid: string) => {
    if (uid === "attacker") return ["tutee-attacker"];
    if (uid === "victim") return ["tutee-victim"];
    return ["tutee-victim"];
  });

  return { tx, rawQueries, surveys, tutees, confirmUpdateMany };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.events.length = 0;
  mocks.expireStudentRequests.mockResolvedValue(0);
  mocks.requirePolicy.mockResolvedValue(undefined);
  mocks.requireSchoolParticipation.mockResolvedValue(undefined);
  mocks.preserveHistoricalAcademics.mockResolvedValue(undefined);
  mocks.enforceAssignmentQualification.mockResolvedValue(undefined);
  mocks.supersededPairingIds.mockResolvedValue([]);
  mocks.managementNotificationRecipients.mockResolvedValue([
    { id: "admin-1", role: "ADMIN" },
  ]);
  mocks.lockEntity.mockImplementation(async (_tx: unknown, key: string) => {
    mocks.events.push(`lockEntity:${key}`);
  });
  mocks.lockUsernameNamespace.mockImplementation(async () => {
    mocks.events.push("lockUsernameNamespace");
  });
  mocks.lockPolicy.mockImplementation(async (_tx: unknown, slug: string) => {
    mocks.events.push(`lockPolicy:${slug}`);
  });
  mocks.lockCatalogue.mockImplementation(async () => {
    mocks.events.push("lockCatalogue");
  });
  mocks.lockStudentRequestReview.mockImplementation(
    async (_tx: unknown, row: { id: string; email: string }) => {
      mocks.events.push(`lockStudentRequestReview:${row.id}`);
    },
  );
  mocks.lockSessionPlanning.mockImplementation(async () => {
    mocks.events.push("lockSessionPlanning");
  });
  mocks.releaseSessionLegacyParticipation.mockImplementation(async () => {
    mocks.events.push("releaseSessionLegacyParticipation");
  });
  mocks.releaseDisbandedPairingReservations.mockImplementation(
    async (_tx: unknown, ids: readonly string[]) => {
      mocks.events.push(`releaseDisbandedPairingReservations:${ids.join(",")}`);
      return [...ids];
    },
  );
  mocks.resolveCheckpointProfileLockIds.mockImplementation(
    async (_tx: unknown, _adapter: string, sourceId: string) => {
      mocks.events.push(`resolveCheckpointProfileLockIds:${sourceId}`);
      return ["victim"];
    },
  );
  mocks.lockCheckpointActorAndProfiles.mockImplementation(
    async (_tx: unknown, actorId: string | null, targets: readonly string[]) => {
      mocks.events.push(
        `lockCheckpointActorAndProfiles:${actorId}:${targets.join(",")}`,
      );
    },
  );
  mocks.withAutomaticRecoveryCheckpoint.mockImplementation(
    async (
      _tx: unknown,
      _source: unknown,
      _actor: unknown,
      work: () => Promise<unknown>,
    ) => {
      mocks.events.push("withAutomaticRecoveryCheckpoint");
      return work();
    },
  );
});

describe("Issue #1289: reopenDroppedSubject & recallStudentRequest refuse ineligible/foreign callers before locking foreign profiles", () => {
  it.each([
    { label: "VIEWER", userId: "viewer-user", surveyId: "survey-foreign-open" },
    { label: "non-tuteeMember", userId: "non-member", surveyId: "survey-foreign-open" },
    { label: "suspended user", userId: "suspended-user", surveyId: "survey-foreign-open" },
    { label: "foreign owner", userId: "attacker", surveyId: "survey-foreign-open" },
    { label: "nonexistent survey", userId: "attacker", surveyId: "survey-does-not-exist" },
  ])(
    "reopenDroppedSubject and recallStudentRequest reject $label with FORBIDDEN before acquiring any locks",
    async ({ userId, surveyId }) => {
      const f = makeOracleFixture();

      await expect(
        reopenDroppedSubject(f.tx, userId, surveyId, "rev-1", "ticket-1"),
      ).rejects.toMatchObject({ code: "FORBIDDEN", message: "FORBIDDEN" });
      expect(mocks.resolveCheckpointProfileLockIds).not.toHaveBeenCalled();
      expect(mocks.lockCheckpointActorAndProfiles).not.toHaveBeenCalled();
      expect(mocks.lockEntity).not.toHaveBeenCalled();
      expect(mocks.withAutomaticRecoveryCheckpoint).not.toHaveBeenCalled();
      expect(f.rawQueries).toHaveLength(0);

      await expect(
        recallStudentRequest(f.tx, userId, surveyId, "ticket-1"),
      ).rejects.toMatchObject({ code: "FORBIDDEN", message: "FORBIDDEN" });
      expect(mocks.resolveCheckpointProfileLockIds).not.toHaveBeenCalled();
      expect(mocks.lockCheckpointActorAndProfiles).not.toHaveBeenCalled();
      expect(mocks.lockEntity).not.toHaveBeenCalled();
      expect(mocks.withAutomaticRecoveryCheckpoint).not.toHaveBeenCalled();
      expect(f.rawQueries).toHaveLength(0);
    },
  );

  it("preserves canonical lock order on valid owned reopenDroppedSubject calls", async () => {
    const f = makeOracleFixture();
    await expect(
      reopenDroppedSubject(f.tx, "victim", "survey-foreign-open", "missing-rev", "ticket-1"),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "No dropped subject record was found to reopen.",
    });
    const idxPeriod = mocks.events.indexOf("lockEntity:program:period");
    const idxNs = mocks.events.indexOf("lockUsernameNamespace");
    const idxProfile = mocks.events.indexOf(
      "lockCheckpointActorAndProfiles:victim:victim",
    );
    const idxPolicy = mocks.events.indexOf("lockPolicy:tutee-policy");
    const idxCheckpoint = mocks.events.indexOf("withAutomaticRecoveryCheckpoint");
    expect(idxPeriod).toBeGreaterThanOrEqual(0);
    expect(idxNs).toBeGreaterThan(idxPeriod);
    expect(idxProfile).toBeGreaterThan(idxNs);
    expect(idxPolicy).toBeGreaterThan(idxProfile);
    expect(idxCheckpoint).toBeGreaterThan(idxPolicy);
  });
});

describe("Issue #1290: cross-user StudentSurvey existence/state oracle elimination", () => {
  const probeTargets = [
    { label: "nonexistent", id: "survey-does-not-exist" },
    { label: "foreign closed", id: "survey-foreign-closed" },
    { label: "foreign ended-quarter", id: "survey-foreign-ended-quarter" },
    { label: "foreign expired-unverified", id: "survey-foreign-expired-unverified" },
    { label: "foreign active open", id: "survey-foreign-open" },
  ] as const;

  const operations = [
    {
      name: "editAvailability",
      run: (tx: TransactionDb, surveyId: string) =>
        editStudentAvailability(tx, "attacker", surveyId, ["slot-1", "slot-2"], 1),
    },
    {
      name: "recall",
      run: (tx: TransactionDb, surveyId: string) =>
        recallStudentRequest(tx, "attacker", surveyId, "ticket-1"),
    },
    {
      name: "applyAbort",
      run: (tx: TransactionDb, surveyId: string) =>
        applyStudentAbort(tx, "attacker", surveyId, "Leaving quarter", "ticket-1"),
    },
    {
      name: "applySubjectDrop",
      run: (tx: TransactionDb, surveyId: string) =>
        applySubjectDrop(
          tx,
          "attacker",
          surveyId,
          "pairing-1",
          "Dropping subject",
          "ticket-1",
        ),
    },
    {
      name: "reopenDroppedSubject",
      run: (tx: TransactionDb, surveyId: string) =>
        reopenDroppedSubject(tx, "attacker", surveyId, "review-1", "ticket-1"),
    },
  ] as const;

  it.each(operations)(
    "$name yields identical FORBIDDEN error code & message across nonexistent, closed, ended-quarter, expired-unverified, and active open foreign IDs without locking foreign surveys/terms",
    async ({ run }) => {
      const results: Array<{ label: string; code: unknown; message: unknown }> = [];

      for (const probe of probeTargets) {
        vi.clearAllMocks();
        mocks.events.length = 0;
        const f = makeOracleFixture();

        let caught: { code?: unknown; message?: unknown } | null = null;
        try {
          await run(f.tx, probe.id);
        } catch (error) {
          caught = error as { code?: unknown; message?: unknown };
        }
        expect(caught, `expected rejection for ${probe.label}`).not.toBeNull();
        results.push({
          label: probe.label,
          code: caught?.code,
          message: caught?.message,
        });

        // Must never lock foreign survey rows, Term rows, or foreign account profiles.
        expect(mocks.lockStudentRequestReview).not.toHaveBeenCalled();
        expect(mocks.resolveCheckpointProfileLockIds).not.toHaveBeenCalled();
        expect(
          f.rawQueries.some((q) => q.includes('"Term"')),
          `must not lock Term FOR SHARE for ${probe.label}`,
        ).toBe(false);
      }

      for (const entry of results) {
        expect(entry.code).toBe("FORBIDDEN");
        expect(entry.message).toBe("FORBIDDEN");
      }
      expect(new Set(results.map((r) => `${String(r.code)}:${String(r.message)}`))).toEqual(
        new Set(["FORBIDDEN:FORBIDDEN"]),
      );
    },
  );

  it("preserves staff lockedRequest NOT_FOUND / PRECONDITION_FAILED semantics for assignStudentRequest", async () => {
    const f = makeOracleFixture();

    await expect(
      assignStudentRequest(
        f.tx,
        "survey-does-not-exist",
        "admin-1",
        "ticket-1",
        "subj-math",
        "tutor-1",
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      assignStudentRequest(
        f.tx,
        "survey-foreign-closed",
        "admin-1",
        "ticket-1",
        "subj-math",
        "tutor-1",
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message:
        "This request is processed or belongs to an ended quarter. It cannot be reactivated.",
    });

    await expect(
      assignStudentRequest(
        f.tx,
        "survey-foreign-expired-unverified",
        "admin-1",
        "ticket-1",
        "subj-math",
        "tutor-1",
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "The verification deadline passed. Submit a new request.",
    });
  });
});

describe("Issue #1295: resolveStudentReview legacy SCHEDULE_CONFLICT approval cleanup & lock order", () => {
  function makeLegacyScheduleConflictFixture(options?: {
    remainingTuteesOnPairing?: number;
  }) {
    const review = {
      id: "legacy-review-1",
      surveyId: null,
      legacyTuteeId: "legacy-tutee-1",
      legacyIntakeTermId: "term-active",
      kind: "SCHEDULE_CONFLICT",
      pairingId: "pairing-legacy-1",
      requestedByUserId: "tutor-user-1",
      reason: "Schedule conflict",
      state: "PENDING",
      resolvedAt: null as Date | null,
      resolvedByUserId: null as string | null,
    };

    let deletedMembershipCount = 0;
    const tuteeStatusUpdates: Array<Record<string, unknown>> = [];
    const notifications: Array<Record<string, unknown>> = [];

    const tx = {
      $queryRaw: vi.fn(async () => []),
      $executeRaw: vi.fn(async () => 1),
      user: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          if (where.id === "admin-1") {
            return {
              id: "admin-1",
              role: "ADMIN",
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
            };
          }
          if (where.id === "tutor-user-1") {
            return { id: "tutor-user-1", tutorId: "tutor-1" };
          }
          return null;
        }),
        findMany: vi.fn(async () => [
          { id: "admin-1", role: "ADMIN", tutorId: null },
          { id: "tutor-user-1", role: "TUTOR", tutorId: "tutor-1" },
        ]),
      },
      studentRequestReview: {
        findUnique: vi.fn(async () => review),
        findUniqueOrThrow: vi.fn(async () => review),
        update: vi.fn(
          async ({ data }: { data: Record<string, unknown> }) => {
            Object.assign(review, data);
            return review;
          },
        ),
      },
      studentActionConfirmation: {
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      studentRequestExecutionAssignment: {
        count: vi.fn(async () => 0),
      },
      pairingTutee: {
        deleteMany: vi.fn(async () => {
          mocks.events.push("pairingTutee.deleteMany");
          deletedMembershipCount = 1;
          return { count: 1 };
        }),
        count: vi.fn(
          async () => options?.remainingTuteesOnPairing ?? 0,
        ),
      },
      pairing: {
        findUnique: vi.fn(async () => ({
          subject: "Mathematics",
          dayOfWeek: 1,
          startMin: 930,
          endMin: 990,
          tutor: { englishName: "Tutor One" },
        })),
      },
      tutee: {
        findUnique: vi.fn(async () => ({ englishName: "Legacy Tutee" })),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          tuteeStatusUpdates.push(data);
          return data;
        }),
      },
      notification: {
        createMany: vi.fn(
          async ({ data }: { data: Array<Record<string, unknown>> }) => {
            notifications.push(...data);
            return { count: data.length };
          },
        ),
      },
    } as unknown as TransactionDb;

    return {
      tx,
      review,
      tuteeStatusUpdates,
      notifications,
      getDeletedMembershipCount: () => deletedMembershipCount,
    };
  }

  it("acquires lockSessionPlanning before legacy-student lock and releases session participation + disbanded pairing reservations on approval", async () => {
    const f = makeLegacyScheduleConflictFixture({ remainingTuteesOnPairing: 0 });

    const res = await resolveStudentReview(
      f.tx,
      "admin-1",
      "legacy-review-1",
      true,
      "approve-ticket-1",
    );

    expect(res).toEqual({ ok: true });
    expect(f.review.state).toBe("APPROVED");
    expect(f.getDeletedMembershipCount()).toBe(1);
    expect(f.tuteeStatusUpdates).toEqual([{ status: "PENDING" }]);

    // Canonical lock ordering: session-planning BEFORE legacy-student:<tuteeId>
    const idxPlanning = mocks.events.indexOf("lockSessionPlanning");
    const idxLegacy = mocks.events.indexOf("lockEntity:legacy-student:legacy-tutee-1");
    const idxDelete = mocks.events.indexOf("pairingTutee.deleteMany");
    const idxReleaseLegacy = mocks.events.indexOf("releaseSessionLegacyParticipation");
    const idxReleaseRooms = mocks.events.indexOf(
      "releaseDisbandedPairingReservations:pairing-legacy-1",
    );
    expect(idxPlanning).toBeGreaterThanOrEqual(0);
    expect(idxLegacy).toBeGreaterThan(idxPlanning);
    expect(idxDelete).toBeGreaterThan(idxLegacy);
    expect(idxReleaseLegacy).toBeGreaterThan(idxDelete);
    expect(idxReleaseRooms).toBeGreaterThan(idxDelete);

    expect(mocks.releaseSessionLegacyParticipation).toHaveBeenCalledTimes(1);
    expect(mocks.releaseSessionLegacyParticipation).toHaveBeenCalledWith(
      f.tx,
      {
        pairingId: "pairing-legacy-1",
        tuteeId: "legacy-tutee-1",
        sourceTuteeId: "legacy-tutee-1",
        termId: "term-active",
      },
      f.review.resolvedAt,
    );

    expect(mocks.releaseDisbandedPairingReservations).toHaveBeenCalledTimes(1);
    expect(mocks.releaseDisbandedPairingReservations).toHaveBeenCalledWith(
      f.tx,
      ["pairing-legacy-1"],
    );
  });

  it("does not release session participation or pairing reservations when legacy SCHEDULE_CONFLICT review is denied", async () => {
    const f = makeLegacyScheduleConflictFixture();

    const res = await resolveStudentReview(
      f.tx,
      "admin-1",
      "legacy-review-1",
      false,
      "deny-ticket-1",
    );

    expect(res).toEqual({ ok: true });
    expect(f.review.state).toBe("DENIED");
    expect(f.getDeletedMembershipCount()).toBe(0);
    expect(mocks.releaseSessionLegacyParticipation).not.toHaveBeenCalled();
    expect(mocks.releaseDisbandedPairingReservations).not.toHaveBeenCalled();
  });
});

describe("Issue #1466: INACTIVE removed tutees & flagged-invalid surveys on owned student-workflow mutations", () => {
  it("rejects an INACTIVE tutee with PRECONDITION_FAILED on editStudentAvailability, applyStudentAbort, recallStudentRequest, applySubjectDrop, and reopenDroppedSubject while foreign callers still get uniform FORBIDDEN", async () => {
    const f = makeOracleFixture();
    f.tutees.set("tutee-victim", { id: "tutee-victim", status: "INACTIVE" });

    // Owner with INACTIVE tutee receives PRECONDITION_FAILED across all ownedRequest mutations.
    await expect(
      editStudentAvailability(f.tx, "victim", "survey-foreign-open", ["slot-1"], 1),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(
      applyStudentAbort(f.tx, "victim", "survey-foreign-open", "Leave", "ticket-1"),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(
      recallStudentRequest(f.tx, "victim", "survey-foreign-open", "ticket-1"),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(
      applySubjectDrop(f.tx, "victim", "survey-foreign-open", "pair-1", "Drop", "ticket-1"),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(
      reopenDroppedSubject(f.tx, "victim", "survey-foreign-open", "rev-1", "ticket-1"),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Foreign caller probing the same INACTIVE survey MUST still receive uniform FORBIDDEN (no PRECONDITION_FAILED oracle).
    vi.clearAllMocks();
    const f2 = makeOracleFixture();
    f2.tutees.set("tutee-victim", { id: "tutee-victim", status: "INACTIVE" });
    for (const run of [
      () => editStudentAvailability(f2.tx, "attacker", "survey-foreign-open", ["slot-1"], 1),
      () => applyStudentAbort(f2.tx, "attacker", "survey-foreign-open", "Leave", "ticket-1"),
      () => recallStudentRequest(f2.tx, "attacker", "survey-foreign-open", "ticket-1"),
      () => applySubjectDrop(f2.tx, "attacker", "survey-foreign-open", "pair-1", "Drop", "ticket-1"),
      () => reopenDroppedSubject(f2.tx, "attacker", "survey-foreign-open", "rev-1", "ticket-1"),
    ]) {
      await expect(run()).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: "FORBIDDEN",
      });
    }
    expect(mocks.lockStudentRequestReview).not.toHaveBeenCalled();
    expect(mocks.resolveCheckpointProfileLockIds).not.toHaveBeenCalled();
  });

  it("rejects flagged-invalid surveys (invalidatedAt != null) on reopenDroppedSubject before consuming ticket, while foreign callers still get uniform FORBIDDEN", async () => {
    const f = makeOracleFixture();
    f.surveys.get("survey-foreign-open")!.invalidatedAt = new Date("2026-10-01T00:00:00Z");

    await expect(
      reopenDroppedSubject(f.tx, "victim", "survey-foreign-open", "rev-1", "ticket-1"),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message:
        "This request is flagged as invalid. Clear its flag before processing it.",
    });
    expect(f.confirmUpdateMany).not.toHaveBeenCalled();

    // Foreign caller probing the flagged-invalid survey still gets uniform FORBIDDEN with zero foreign locks.
    vi.clearAllMocks();
    const f2 = makeOracleFixture();
    f2.surveys.get("survey-foreign-open")!.invalidatedAt = new Date("2026-10-01T00:00:00Z");
    await expect(
      reopenDroppedSubject(f2.tx, "attacker", "survey-foreign-open", "rev-1", "ticket-1"),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: "FORBIDDEN" });
    expect(mocks.lockStudentRequestReview).not.toHaveBeenCalled();
    expect(mocks.resolveCheckpointProfileLockIds).not.toHaveBeenCalled();
  });
});
