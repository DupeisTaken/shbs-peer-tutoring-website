import { beforeEach, expect, it, vi } from "vitest";
import type { TransactionDb } from "./transactions";
import {
  editStudentSignupAnswers,
  lockedOwnedSignup,
  normalizeStudentSignupAnswers,
  restoreStudentSignupAnswers,
  studentSignupAnswersInput,
} from "./student-signup-state";
import {
  lockCheckpointActorAndProfiles,
  resolveCheckpointProfileLockIds,
  withAutomaticRecoveryCheckpoint,
} from "./recovery/checkpoint-context";

const lockMocks = vi.hoisted(() => ({
  lockAccountProfile: vi.fn(),
  lockStudentRequestReview: vi.fn(),
  lockCatalogue: vi.fn(),
  lockPolicy: vi.fn(),
}));
vi.mock("./recovery/checkpoint-context", () => ({
  withAutomaticRecoveryCheckpoint: vi.fn(
    async (_tx: unknown, _source: unknown, _actor: unknown, work: () => Promise<unknown>) => work(),
  ),
  resolveCheckpointProfileLockIds: vi.fn(async () => ["synthetic-owner"]),
  lockCheckpointActorAndProfiles: vi.fn(async () => undefined),
}));
vi.mock("./account-profile-lock", () => ({
  lockAccountProfile: lockMocks.lockAccountProfile,
}));
vi.mock("./request-review", () => ({
  lockStudentRequestReview: lockMocks.lockStudentRequestReview,
}));
vi.mock("./qualifications", () => ({
  lockCatalogue: lockMocks.lockCatalogue,
}));
vi.mock("./policy-acceptance", () => ({
  lockPolicy: lockMocks.lockPolicy,
  requirePolicy: vi.fn(),
}));
vi.mock("./student-workflow", () => { throw new Error("Signup state must not import web action-proof workflows"); });
vi.mock("~/server/db", () => { throw new Error("Signup state requires an injected database"); });
vi.mock("~/env", () => { throw new Error("Signup state must not initialize application environment"); });

beforeEach(() => vi.clearAllMocks());

function answers() {
  return studentSignupAnswersInput.parse({
    firstName: "Synthetic", lastName: "Learner", englishName: "Synthetic Learner",
    preferredContact: "Synthetic contact", firstChoiceId: "synthetic-subject", slotIds: ["synthetic-slot"],
  });
}

function fixture(reviewed: boolean) {
  const row = { id: "synthetic-survey", tuteeId: "synthetic-learner", state: "OPEN",
    intakeTermId: "synthetic-ended-term", confirmedAt: new Date("2026-10-01T00:00:00Z"),
    verificationDueAt: null, currentVersion: 0 };
  const revision = vi.fn(async () => null);
  const write = vi.fn();
  const query = vi.fn(async (_parts: TemplateStringsArray) => reviewed ? [{ id: "reviewed-action" }] : []);
  const tx = {
    $executeRaw: vi.fn(async () => 1), $queryRaw: query,
    studentSurvey: { findUnique: vi.fn(async () => row), findUniqueOrThrow: vi.fn(async () => row), update: write },
    user: { findUniqueOrThrow: vi.fn(async () => ({ id: "synthetic-reviewer", name: "Synthetic reviewer",
      suspendedAt: null, mergedIntoId: null, role: "ADMIN" })) },
    studentSignupRevision: { findUnique: revision, create: write },
    term: { findUnique: vi.fn(async () => ({ active: false })) },
  } as unknown as TransactionDb;
  return { tx, query, revision, write };
}

it("rejects ordinary management edits without an injected action-proof consumer before any domain work", async () => {
  await expect(editStudentSignupAnswers({} as TransactionDb, "synthetic-reviewer", {
    id: "synthetic-survey", expectedVersion: 0, clientKey: "00000000-0000-4000-8000-000000000001", answers: answers(),
  }, { signedTicket: "synthetic-proof", releaseChangedAssignments: true }))
    .rejects.toMatchObject({ code: "FORBIDDEN", message: "Ordinary signup management edits require the action proof consumer." });
  expect(withAutomaticRecoveryCheckpoint).not.toHaveBeenCalled();
});

it("does not treat a caller-supplied recovery action ID as authority", async () => {
  const f = fixture(false);
  await expect(restoreStudentSignupAnswers(f.tx, "synthetic-reviewer", {
    id: "synthetic-survey", expectedVersion: 0, answers: answers(),
  }, "unreviewed-action")).rejects.toMatchObject({ code: "FORBIDDEN", message: "Reviewed recovery transaction required." });
  expect(f.query).toHaveBeenCalledOnce();
  expect(f.revision).not.toHaveBeenCalled();
  expect(f.write).not.toHaveBeenCalled();
});

it("rechecks exact recovery transaction binding and current edit-period validation before any revision", async () => {
  const f = fixture(true);
  await expect(restoreStudentSignupAnswers(f.tx, "synthetic-reviewer", {
    id: "synthetic-survey", expectedVersion: 0, answers: answers(),
  }, "reviewed-action")).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "SIGNUP_EDIT_CLOSED" });
  const sql = (f.query.mock.calls[0]?.[0] as unknown as TemplateStringsArray).join("?");
  expect(sql).toContain("RecoveryCheckpoint");
  expect(sql).toContain("shbs.recovery_compensating");
  expect(sql).toContain("adapter='STUDENT_WORKFLOW'");
  expect(f.revision).toHaveBeenCalledOnce();
  expect(f.write).not.toHaveBeenCalled();
});

it("lockedOwnedSignup follows canonical lock order (period -> account-profile -> policy -> catalogue -> survey) and enforces live actor guards", async () => {
  const order: string[] = [];
  const row = { id: "synthetic-survey", email: "owner@example.test", tuteeId: "tutee-1" };
  let actor: Record<string, unknown> = {
    id: "synthetic-owner",
    name: "Owner",
    role: "STUDENT",
    studentId: "tutee-1",
    tuteeMember: true,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    schoolDeparture: null,
  };
  const findSurveyUnique = vi.fn(async () => row);
  const tx = {
    $executeRaw: vi.fn(async (_parts: TemplateStringsArray, ...values: unknown[]) => {
      const key = typeof values[0] === "string" ? values[0] : "";
      order.push(`entity:${key}`);
      return 1;
    }),
    studentSurvey: {
      findUnique: findSurveyUnique,
      findUniqueOrThrow: vi.fn(async () => row),
    },
    user: {
      findUnique: vi.fn(async () => actor),
      findUniqueOrThrow: vi.fn(async () => actor),
    },
    retiredHistoryOwnership: { findMany: vi.fn(async () => []) },
    studentProfileOwnership: { findMany: vi.fn(async () => [{ tuteeId: "tutee-1" }]) },
  } as unknown as TransactionDb;
  lockMocks.lockAccountProfile.mockImplementation(async (_t: unknown, uid: string) => {
    order.push(`account-profile:${uid}`);
  });
  lockMocks.lockPolicy.mockImplementation(async (_t: unknown, slug: string) => {
    order.push(`policy:${slug}`);
  });
  lockMocks.lockCatalogue.mockImplementation(async () => {
    order.push("catalogue");
  });
  lockMocks.lockStudentRequestReview.mockImplementation(async (_t: unknown, s: { email: string }) => {
    order.push(`survey:${s.email}`);
  });

  await expect(lockedOwnedSignup(tx, "synthetic-owner", "synthetic-survey", false)).resolves.toMatchObject({ row });
  expect(order).toEqual([
    "entity:program:period",
    "account-profile:synthetic-owner",
    "policy:tutee-policy",
    "catalogue",
    "survey:owner@example.test",
  ]);

  for (const bad of [
    { ...actor, recoveryVoidedAt: new Date() },
    { ...actor, role: "VIEWER" },
    { ...actor, tuteeMember: false },
    { ...actor, suspendedAt: new Date() },
    { ...actor, mergedIntoId: "merged-target" },
    { ...actor, schoolDeparture: { reason: "GRADUATED" } },
  ]) {
    actor = bad;
    findSurveyUnique.mockClear();
    findSurveyUnique.mockResolvedValueOnce(null as unknown as typeof row);
    await expect(
      lockedOwnedSignup(tx, "synthetic-owner", "nonexistent-survey", false),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(findSurveyUnique).not.toHaveBeenCalled();
  }
});

it("stamps reopenedAt without resetting priorityAt when headEditSignup replaces a dropped subject (#1013)", async () => {
  const initialPayload = {
    firstName: "Synthetic",
    lastName: "Learner",
    englishName: "Synthetic Learner",
    preferredContact: "Synthetic contact",
    gradeLevel: "10",
    firstChoiceId: "subj-math",
    secondChoiceId: "subj-econ",
    slotIds: ["slot-mon", "slot-tue"],
  };
  const row = {
    id: "synthetic-survey",
    email: "learner@example.test",
    tuteeId: "synthetic-learner",
    state: "OPEN",
    intakeTermId: "term-active",
    confirmedAt: new Date("2026-10-01T00:00:00Z"),
    verificationDueAt: null,
    currentVersion: 1,
    payload: initialPayload,
    currentPayload: initialPayload,
    editedAt: null,
    priorityAt: null,
  };
  const reviewUpdateMany = vi.fn<
    (args: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }) => Promise<{ count: number }>
  >(async () => ({ count: 1 }));
  const surveyUpdate = vi.fn<
    (args: { data: Record<string, unknown> }) => Promise<typeof row>
  >(async () => row);
  const auditCreate = vi.fn<
    (args: {
      data: { details?: { effects?: Record<string, unknown> } };
    }) => Promise<{ id: string }>
  >(async () => ({ id: "audit-1" }));
  const consumeAction = vi.fn(async () => undefined);
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => []),
    studentSurvey: {
      findUnique: vi.fn(async () => row),
      findUniqueOrThrow: vi.fn(async () => row),
      update: surveyUpdate,
    },
    user: {
      findUniqueOrThrow: vi.fn(async () => ({
        id: "head-actor",
        name: "Head Admin",
        role: "HEAD",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        schoolDeparture: null,
      })),
    },
    studentSignupRevision: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async () => ({ id: "rev-2" })),
    },
    term: { findUnique: vi.fn(async () => ({ active: true })) },
    programSettings: { findUnique: vi.fn(async () => null) },
    subject: {
      findMany: vi.fn(async () => [
        { id: "subj-math", name: "Math", active: true },
        { id: "subj-econ", name: "Econ", active: true },
        { id: "subj-phys", name: "Physics", active: true },
      ]),
      count: vi.fn(async () => 2),
    },
    timeSlot: {
      findMany: vi.fn(async () => [
        { id: "slot-mon", active: true },
        { id: "slot-tue", active: true },
      ]),
      count: vi.fn(async ({ where }: { where?: { id?: { in: string[] } } }) =>
        where?.id?.in ? where.id.in.length : 2,
      ),
    },
    studentRequestExecutionAssignment: { findMany: vi.fn(async () => []) },
    pairingExecutionSuccessor: { findMany: vi.fn(async () => []) },
    participantConsolidation: { findMany: vi.fn(async () => []) },
    pairingTutee: { findMany: vi.fn(async () => []) },
    pairing: { findMany: vi.fn(async () => []) },
    studentRequestReview: {
      findMany: vi.fn(async () => [
        {
          id: "drop-review-math",
          subjectId: "subj-math",
          reopenEligibleAt: new Date(Date.now() + 7 * 86_400_000),
        },
      ]),
      updateMany: reviewUpdateMany,
    },
    tutee: { update: vi.fn(async () => ({})) },
    tuteeAvailability: {
      deleteMany: vi.fn(async () => ({ count: 1 })),
      createMany: vi.fn(async () => ({ count: 1 })),
    },
    auditLog: { create: auditCreate },
  } as unknown as TransactionDb;

  const result = await editStudentSignupAnswers(
    tx,
    "head-actor",
    {
      id: row.id,
      expectedVersion: 1,
      clientKey: "00000000-0000-4000-8000-000000000002",
      answers: {
        ...initialPayload,
        firstChoiceId: "subj-phys",
      },
    },
    {
      signedTicket: "head-ticket",
      releaseChangedAssignments: true,
      reason: "Replace dropped Math with Physics",
    },
    consumeAction,
  );

  expect(result).toEqual({ ok: true, version: 2 });
  expect(consumeAction).toHaveBeenCalledOnce();
  const reopenCall = reviewUpdateMany.mock.calls.find(
    ([args]) => args.where.state === "APPROVED",
  )?.[0];
  expect(reopenCall?.where).toMatchObject({
    id: { in: ["drop-review-math"] },
    surveyId: row.id,
    kind: "SUBJECT_DROP",
    state: "APPROVED",
    reopenedAt: null,
  });
  expect(reopenCall?.data.reopenedAt).toBeInstanceOf(Date);
  const surveyUpdateArg = surveyUpdate.mock.calls[0]?.[0];
  expect(surveyUpdateArg?.data.priorityAt).toBeUndefined();
  const auditCreateArg = auditCreate.mock.calls[0]?.[0];
  expect(auditCreateArg?.data.details?.effects?.reopenedDroppedSubjectIds).toEqual([
    "subj-math",
  ]);
  expect(auditCreateArg?.data.details?.effects?.priorityReset).toBeUndefined();
});

it("rejects headEditSignup when replacing a dropped subject restores 2 active subjects with only 1 availability slot", async () => {
  const initialPayload = {
    firstName: "Sam",
    lastName: "Tutee",
    englishName: "Sam Tutee",
    email: "sam@example.test",
    preferredContact: "WeChat: sam",
    gradeLevel: "10",
    firstChoiceId: "subj-math",
    secondChoiceId: "subj-econ",
    slotIds: ["slot-1"],
    signatureName: "Sam Tutee",
    agreed: true,
    policyRevision: "rev-1",
  };
  const row = {
    id: "survey-head-1slot",
    email: "sam@example.test",
    intakeTermId: "term-1",
    state: "OPEN",
    confirmedAt: new Date("2026-09-01T10:05:00.000Z"),
    verificationDueAt: null,
    tuteeId: "tutee-1",
    submittedAt: new Date("2026-09-01T10:00:00.000Z"),
    priorityAt: null,
    payload: initialPayload,
    currentPayload: initialPayload,
    currentVersion: 1,
    invalidatedAt: null,
    tutee: null,
  };
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => []),
    studentSurvey: {
      findUnique: vi.fn(async () => row),
      findUniqueOrThrow: vi.fn(async () => row),
    },
    user: {
      findUniqueOrThrow: vi.fn(async () => ({
        id: "head-actor",
        name: "Head Admin",
        role: "HEAD",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        schoolDeparture: null,
      })),
    },
    studentSignupRevision: {
      findUnique: vi.fn(async () => null),
    },
    term: {
      findUnique: vi.fn(async () => ({ id: "term-1", active: true })),
    },
    programSettings: { findUnique: vi.fn(async () => null) },
    subject: {
      findMany: vi.fn(async () => [
        { id: "subj-math", name: "Math", active: true },
        { id: "subj-econ", name: "Econ", active: true },
        { id: "subj-phys", name: "Physics", active: true },
      ]),
      count: vi.fn(async () => 2),
    },
    timeSlot: {
      findMany: vi.fn(async () => [{ id: "slot-1", active: true }]),
      count: vi.fn(async () => 1),
    },
    studentRequestExecutionAssignment: { findMany: vi.fn(async () => []) },
    pairingExecutionSuccessor: { findMany: vi.fn(async () => []) },
    participantConsolidation: { findMany: vi.fn(async () => []) },
    pairingTutee: { findMany: vi.fn(async () => []) },
    pairing: {
      findMany: vi.fn(async () => []),
    },
    studentRequestReview: {
      findMany: vi.fn(async () => [
        {
          id: "drop-review-math",
          subjectId: "subj-math",
          reopenEligibleAt: new Date(Date.now() + 7 * 86_400_000),
        },
      ]),
    },
  } as unknown as TransactionDb;

  await expect(
    editStudentSignupAnswers(
      tx,
      "head-actor",
      {
        id: row.id,
        expectedVersion: 1,
        clientKey: "00000000-0000-4000-8000-000000000003",
        answers: {
          ...initialPayload,
          firstChoiceId: "subj-phys",
          slotIds: ["slot-1"],
        },
      },
      {
        signedTicket: "head-ticket",
        releaseChangedAssignments: true,
        reason: "Replace dropped Math with Physics",
      },
      vi.fn(async () => undefined),
    ),
  ).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message:
      "Choose at least as many available time slots as requested subjects.",
  });
});

it("preserveVerifiedAccountName allows legacy unsplit and grandfathered non-Latin names under strict name-field policies (#1293)", async () => {
  const strictNameFields = {
    STUDENT: {
      firstName: "required",
      lastName: "required",
      preferredName: "required",
      alternativeNames: "required",
    },
  };
  const makeTx = (nameFields: Record<string, unknown>) =>
    ({
      $executeRaw: vi.fn(async () => 1),
      $queryRaw: vi.fn(async () => []),
      programSettings: {
        findUnique: vi.fn(async () => ({
          nameFields,
          nameFieldsVersion: 1,
          offeredGrades: [9, 10, 11, 12],
          usePreferredNames: true,
          showAlternateNames: false,
          signupFields: null,
        })),
      },
      subject: {
        findMany: vi.fn(async () => [
          { id: "subj-math", active: true, level: { active: true } },
        ]),
        count: vi.fn(async () => 1),
      },
      timeSlot: {
        findMany: vi.fn(async () => [{ id: "slot-1", active: true }]),
        count: vi.fn(async () => 1),
      },
    }) as unknown as TransactionDb;

  const unsplitPosted = studentSignupAnswersInput.parse({
    englishName: "Jordan Lee",
    preferredContact: "Discord @jordan",
    gradeLevel: "10",
    firstChoiceId: "subj-math",
    slotIds: ["slot-1"],
  });

  // Without preserveVerifiedAccountName, new-intake validation rejects legacy unsplit names under strict rules.
  await expect(
    normalizeStudentSignupAnswers(makeTx(strictNameFields), unsplitPosted),
  ).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "PROFILE_NAME_FIELDS_REQUIRED",
  });

  // With preserveVerifiedAccountName, legacy unsplit names survive strict and hidden name-field rules.
  const preservedUnsplit = await normalizeStudentSignupAnswers(
    makeTx(strictNameFields),
    unsplitPosted,
    [],
    undefined,
    "WRITE",
    [],
    { preserveVerifiedAccountName: true },
  );
  expect(preservedUnsplit.englishName).toBe("Jordan Lee");
  expect(preservedUnsplit.firstName).toBeUndefined();
  expect(preservedUnsplit.lastName).toBeUndefined();

  const hiddenNameFields = {
    STUDENT: {
      firstName: "required",
      lastName: "hidden",
      preferredName: "hidden",
      alternativeNames: "hidden",
    },
  };
  const preservedUnderHidden = await normalizeStudentSignupAnswers(
    makeTx(hiddenNameFields),
    unsplitPosted,
    [],
    undefined,
    "WRITE",
    [],
    { preserveVerifiedAccountName: true },
  );
  expect(preservedUnderHidden.englishName).toBe("Jordan Lee");

  // Grandfathered non-Latin unsplit and split names are preserved without failing Latin script checks.
  const nonLatinUnsplit = studentSignupAnswersInput.parse({
    englishName: "王小明",
    preferredContact: "WeChat",
    gradeLevel: "10",
    firstChoiceId: "subj-math",
    slotIds: ["slot-1"],
  });
  await expect(
    normalizeStudentSignupAnswers(makeTx({}), nonLatinUnsplit),
  ).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "PROFILE_LATIN_NAME_REQUIRED",
  });
  await expect(
    normalizeStudentSignupAnswers(
      makeTx(strictNameFields),
      nonLatinUnsplit,
      [],
      undefined,
      "WRITE",
      [],
      { preserveVerifiedAccountName: true },
    ),
  ).resolves.toMatchObject({ englishName: "王小明" });

  const nonLatinSplit = studentSignupAnswersInput.parse({
    firstName: "小明",
    lastName: "王",
    preferredName: "明明",
    englishName: "小明 王",
    preferredContact: "WeChat",
    gradeLevel: "10",
    firstChoiceId: "subj-math",
    slotIds: ["slot-1"],
  });
  await expect(
    normalizeStudentSignupAnswers(makeTx({}), nonLatinSplit),
  ).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "PROFILE_LATIN_NAME_REQUIRED",
  });
  await expect(
    normalizeStudentSignupAnswers(
      makeTx(strictNameFields),
      nonLatinSplit,
      [],
      undefined,
      "WRITE",
      [],
      { preserveVerifiedAccountName: true },
    ),
  ).resolves.toMatchObject({
    firstName: "小明",
    lastName: "王",
    preferredName: "明明",
    englishName: "小明 王",
  });
});

it("editStudentSignupAnswers and lockedOwnedSignup reject nonexistent, foreign, and unauthorized probes with uniform FORBIDDEN before acquiring foreign locks or checkpoints (#1465)", async () => {
  const foreignRow = {
    id: "victim-survey",
    email: "victim@example.test",
    tuteeId: "tutee-victim",
    state: "OPEN",
    intakeTermId: "term-1",
    confirmedAt: new Date("2026-10-01T00:00:00Z"),
    verificationDueAt: null,
    currentVersion: 0,
  };
  const users: Record<string, Record<string, unknown>> = {
    attacker: {
      id: "attacker",
      name: "Attacker",
      role: "STUDENT",
      studentId: "tutee-attacker",
      tuteeMember: true,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      schoolDeparture: null,
    },
    coordinator: {
      id: "coordinator",
      name: "Coordinator",
      role: "COORDINATOR",
      studentId: null,
      tuteeMember: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      schoolDeparture: null,
    },
    head: {
      id: "head",
      name: "Head",
      role: "HEAD",
      studentId: null,
      tuteeMember: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      schoolDeparture: null,
    },
  };
  const makeProbeTx = () => {
    const executeRaw = vi.fn(async () => 1);
    const queryRaw = vi.fn(async () => []);
    const tx = {
      $executeRaw: executeRaw,
      $queryRaw: queryRaw,
      user: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          users[where.id] ?? null,
        ),
        findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
          const u = users[where.id];
          if (!u) throw new Error("P2025");
          return u;
        }),
      },
      studentSurvey: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === foreignRow.id ? foreignRow : null,
        ),
        findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
          if (where.id !== foreignRow.id) throw new Error("P2025");
          return foreignRow;
        }),
      },
      retiredHistoryOwnership: { findMany: vi.fn(async () => []) },
      studentProfileOwnership: {
        findMany: vi.fn(
          async ({ where }: { where: { userId: string | { in: string[] } } }) => {
            const ids =
              typeof where.userId === "string" ? [where.userId] : where.userId.in;
            return ids.includes("attacker") ? [{ tuteeId: "tutee-attacker" }] : [];
          },
        ),
      },
    } as unknown as TransactionDb;
    return { tx, executeRaw, queryRaw };
  };

  const captureError = async (work: () => Promise<unknown>) => {
    try {
      await work();
      return null;
    } catch (error) {
      return error as { code?: unknown; message?: unknown };
    }
  };

  // 1. Non-management editStudentSignupAnswers: nonexistent vs foreign survey IDs
  const editErrors: Array<{ code?: unknown; message?: unknown }> = [];
  for (const surveyId of ["missing-survey", foreignRow.id]) {
    vi.clearAllMocks();
    const { tx, executeRaw, queryRaw } = makeProbeTx();
    const err = await captureError(() =>
      editStudentSignupAnswers(tx, "attacker", {
        id: surveyId,
        expectedVersion: 0,
        clientKey: "00000000-0000-4000-8000-000000000010",
        answers: answers(),
      }),
    );
    expect(err).toMatchObject({ code: "FORBIDDEN", message: "FORBIDDEN" });
    editErrors.push({ code: err?.code, message: err?.message });
    expect(executeRaw).not.toHaveBeenCalled();
    expect(queryRaw).not.toHaveBeenCalled();
    expect(resolveCheckpointProfileLockIds).not.toHaveBeenCalled();
    expect(lockCheckpointActorAndProfiles).not.toHaveBeenCalled();
    expect(withAutomaticRecoveryCheckpoint).not.toHaveBeenCalled();
    expect(lockMocks.lockAccountProfile).not.toHaveBeenCalled();
    expect(lockMocks.lockPolicy).not.toHaveBeenCalled();
    expect(lockMocks.lockCatalogue).not.toHaveBeenCalled();
    expect(lockMocks.lockStudentRequestReview).not.toHaveBeenCalled();
  }
  expect(editErrors[0]).toEqual(editErrors[1]);

  // 2. Direct lockedOwnedSignup (!management): nonexistent vs foreign survey IDs never acquire foreign survey/catalogue/policy locks
  const lockErrors: Array<{ code?: unknown; message?: unknown }> = [];
  for (const surveyId of ["missing-survey", foreignRow.id]) {
    vi.clearAllMocks();
    const { tx } = makeProbeTx();
    const err = await captureError(() =>
      lockedOwnedSignup(tx, "attacker", surveyId, false),
    );
    expect(err).toMatchObject({ code: "FORBIDDEN", message: "FORBIDDEN" });
    lockErrors.push({ code: err?.code, message: err?.message });
    expect(lockMocks.lockAccountProfile).toHaveBeenCalledWith(tx, "attacker");
    expect(lockMocks.lockPolicy).not.toHaveBeenCalled();
    expect(lockMocks.lockCatalogue).not.toHaveBeenCalled();
    expect(lockMocks.lockStudentRequestReview).not.toHaveBeenCalled();
  }
  expect(lockErrors[0]).toEqual(lockErrors[1]);

  // 3. Management editStudentSignupAnswers: unauthorized COORDINATOR gets uniform FORBIDDEN before any lock or checkpoint
  const mgmtErrors: Array<{ code?: unknown; message?: unknown }> = [];
  for (const surveyId of ["missing-survey", foreignRow.id]) {
    vi.clearAllMocks();
    const { tx, executeRaw, queryRaw } = makeProbeTx();
    const err = await captureError(() =>
      editStudentSignupAnswers(
        tx,
        "coordinator",
        {
          id: surveyId,
          expectedVersion: 0,
          clientKey: "00000000-0000-4000-8000-000000000011",
          answers: answers(),
        },
        { signedTicket: "ticket-1", releaseChangedAssignments: true },
        vi.fn(async () => undefined),
      ),
    );
    expect(err).toMatchObject({
      code: "FORBIDDEN",
      message: "Only Admin or Head can change assigned signup subjects.",
    });
    mgmtErrors.push({ code: err?.code, message: err?.message });
    expect(executeRaw).not.toHaveBeenCalled();
    expect(queryRaw).not.toHaveBeenCalled();
    expect(resolveCheckpointProfileLockIds).not.toHaveBeenCalled();
    expect(lockCheckpointActorAndProfiles).not.toHaveBeenCalled();
    expect(withAutomaticRecoveryCheckpoint).not.toHaveBeenCalled();
    expect(lockMocks.lockStudentRequestReview).not.toHaveBeenCalled();
  }
  expect(mgmtErrors[0]).toEqual(mgmtErrors[1]);

  // 4. Authorized HEAD calling management editStudentSignupAnswers on missing survey gets clean NOT_FOUND before checkpoint (no raw P2025)
  vi.clearAllMocks();
  const headProbe = makeProbeTx();
  await expect(
    editStudentSignupAnswers(
      headProbe.tx,
      "head",
      {
        id: "missing-survey",
        expectedVersion: 0,
        clientKey: "00000000-0000-4000-8000-000000000012",
        answers: answers(),
      },
      { signedTicket: "ticket-1", releaseChangedAssignments: true },
      vi.fn(async () => undefined),
    ),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(withAutomaticRecoveryCheckpoint).not.toHaveBeenCalled();
});

it("editStudentSignupAnswers rejects non-management edits when the linked tutee is INACTIVE (#1466)", async () => {
  const row = {
    id: "inactive-survey",
    email: "inactive@example.test",
    tuteeId: "tutee-inactive",
    state: "OPEN",
    intakeTermId: "term-active",
    confirmedAt: new Date("2026-10-01T00:00:00Z"),
    verificationDueAt: null,
    currentVersion: 0,
  };
  const revisionCreate = vi.fn();
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => []),
    user: {
      findUnique: vi.fn(async () => ({
        id: "owner-inactive",
        name: "Removed Student",
        role: "STUDENT",
        studentId: "tutee-inactive",
        tuteeMember: true,
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        schoolDeparture: null,
      })),
    },
    studentSurvey: {
      findUnique: vi.fn(async () => row),
    },
    retiredHistoryOwnership: { findMany: vi.fn(async () => []) },
    studentProfileOwnership: {
      findMany: vi.fn(async () => [{ tuteeId: "tutee-inactive" }]),
    },
    studentSignupRevision: {
      findUnique: vi.fn(async () => null),
      create: revisionCreate,
    },
    term: {
      findUnique: vi.fn(async () => ({ active: true })),
    },
    tutee: {
      findUnique: vi.fn(async () => ({ status: "INACTIVE" })),
    },
    participantConsolidation: {
      findUnique: vi.fn(async () => null),
    },
  } as unknown as TransactionDb;

  await expect(
    editStudentSignupAnswers(tx, "owner-inactive", {
      id: row.id,
      expectedVersion: 0,
      clientKey: "00000000-0000-4000-8000-000000000013",
      answers: answers(),
    }),
  ).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
    message: "SIGNUP_EDIT_CLOSED",
  });
  expect(revisionCreate).not.toHaveBeenCalled();
});
