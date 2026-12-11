import { describe, expect, it, vi } from "vitest";
import type { StudentSurvey } from "../../generated/prisma";
import type { TransactionDb } from "./transactions";
import { synchronizeStudentSignupAnswers } from "./student-signup-revisions";

type RevisionCreateArg = {
  data: {
    surveyId: string;
    expectedVersion: number;
    version: number;
    actorUserId: string;
    clientKey: string;
    inputHash: string;
    answers: Record<string, unknown>;
  };
};

type SurveyUpdateArg = {
  where: { id: string };
  data: {
    currentPayload: Record<string, unknown>;
    currentVersion: number;
    editedAt: Date | null;
  };
};

function basePayload(overrides: Record<string, unknown> = {}) {
  return {
    englishName: "Alex Rivera",
    email: "alex@example.test",
    phone: "555-0100",
    preferredContact: "Email",
    gradeLevel: "10",
    firstChoiceId: "subj-math",
    secondChoiceId: "subj-phys",
    slotIds: ["slot-b", "slot-a"],
    signatureName: "Alex Rivera",
    agreed: true,
    policyRevision: "rev-1",
    ...overrides,
  };
}

function makeSurvey(overrides: Partial<StudentSurvey> = {}): StudentSurvey {
  return {
    id: "survey-1",
    email: "alex@example.test",
    emailLocale: "en",
    intakeTermId: "term-1",
    payload: basePayload(),
    currentPayload: null,
    currentVersion: 1,
    policyRevision: "rev-1",
    policySnapshot: [],
    submittedAt: new Date("2026-03-01T00:00:00.000Z"),
    priorityAt: null,
    tokenHash: "a".repeat(64),
    verificationAttempts: 0,
    emailCodeVersion: 1,
    expiresAt: new Date("2026-03-02T00:00:00.000Z"),
    confirmedAt: new Date("2026-03-01T01:00:00.000Z"),
    publicSignupEmailConfirmedAt: new Date("2026-03-01T01:00:00.000Z"),
    state: "OPEN",
    tuteeId: "tutee-1",
    firstAssignedAt: null,
    verificationDueAt: null,
    editedAt: null,
    resolvedAt: null,
    lastLinkSentAt: null,
    invalidReason: null,
    invalidatedAt: null,
    invalidatedById: null,
    invalidatedByName: null,
    invalidityVersion: 0,
    ...overrides,
  };
}

function makeTx() {
  const revisionCalls: RevisionCreateArg[] = [];
  const surveyUpdateCalls: SurveyUpdateArg[] = [];
  const createRevision = vi.fn(async (arg: RevisionCreateArg) => {
    revisionCalls.push(arg);
    return { id: "rev-row-1" };
  });
  const updateSurvey = vi.fn(async (arg: SurveyUpdateArg) => {
    surveyUpdateCalls.push(arg);
    return { id: "survey-1" };
  });
  const tx = {
    studentSignupRevision: { create: createRevision },
    studentSurvey: { update: updateSurvey },
  } as unknown as TransactionDb;
  return {
    tx,
    createRevision,
    updateSurvey,
    revisionCalls,
    surveyUpdateCalls,
  };
}

describe("synchronizeStudentSignupAnswers", () => {
  it("is a no-op when the survey is not OPEN", async () => {
    const { tx, createRevision, updateSurvey } = makeTx();
    await synchronizeStudentSignupAnswers(
      tx,
      makeSurvey({ state: "RECALLED" }),
      "admin-1",
      { firstChoiceId: "subj-chem" },
    );
    expect(createRevision).not.toHaveBeenCalled();
    expect(updateSurvey).not.toHaveBeenCalled();
  });

  it("throws BAD_REQUEST when proposed answers fail validation or duplicate first/second subjects", async () => {
    const { tx, createRevision, updateSurvey } = makeTx();
    await expect(
      synchronizeStudentSignupAnswers(tx, makeSurvey(), "admin-1", {
        firstChoiceId: "",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      synchronizeStudentSignupAnswers(tx, makeSurvey(), "admin-1", {
        secondChoiceId: "subj-math",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    expect(createRevision).not.toHaveBeenCalled();
    expect(updateSurvey).not.toHaveBeenCalled();
  });

  it("skips revision creation when changes are semantically identical", async () => {
    const { tx, createRevision, updateSurvey } = makeTx();
    await synchronizeStudentSignupAnswers(tx, makeSurvey(), "admin-1", {
      // Reordered + duplicated slotIds are semantically equal.
      slotIds: ["slot-a", "slot-b", "slot-a"],
    });
    expect(createRevision).not.toHaveBeenCalled();
    expect(updateSurvey).not.toHaveBeenCalled();
  });

  it("records a versioned revision and updates currentPayload and editedAt on real changes", async () => {
    const { tx, createRevision, updateSurvey, revisionCalls, surveyUpdateCalls } =
      makeTx();
    await synchronizeStudentSignupAnswers(tx, makeSurvey(), "admin-1", {
      firstChoiceId: "subj-chem",
      phone: "555-9999",
    });

    expect(createRevision).toHaveBeenCalledOnce();
    const revisionCall = revisionCalls[0];
    expect(revisionCall).toBeDefined();
    expect(revisionCall?.data.surveyId).toBe("survey-1");
    expect(revisionCall?.data.expectedVersion).toBe(1);
    expect(revisionCall?.data.version).toBe(2);
    expect(revisionCall?.data.actorUserId).toBe("admin-1");
    expect(revisionCall?.data.clientKey).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(revisionCall?.data.inputHash).toMatch(/^[a-f0-9]{64}$/);
    expect(revisionCall?.data.answers).toMatchObject({
      englishName: "Alex Rivera",
      firstChoiceId: "subj-chem",
      secondChoiceId: "subj-phys",
      phone: "555-9999",
    });
    // Source-owned fields must not leak into local answers snapshot.
    expect(revisionCall?.data.answers).not.toHaveProperty("email");
    expect(revisionCall?.data.answers).not.toHaveProperty("agreed");
    expect(revisionCall?.data.answers).not.toHaveProperty("policyRevision");

    expect(updateSurvey).toHaveBeenCalledOnce();
    const updateCall = surveyUpdateCalls[0];
    expect(updateCall?.where).toEqual({ id: "survey-1" });
    expect(updateCall?.data.currentVersion).toBe(2);
    expect(updateCall?.data.currentPayload).toEqual(revisionCall?.data.answers);
    expect(updateCall?.data.editedAt).toBeInstanceOf(Date);
  });

  it("merges atop currentPayload and clears editedAt when reverting back to original answers", async () => {
    const { tx, createRevision, surveyUpdateCalls } = makeTx();
    const editedSurvey = makeSurvey({
      currentVersion: 3,
      editedAt: new Date("2026-03-02T00:00:00.000Z"),
      currentPayload: {
        englishName: "Alex Rivera",
        phone: "555-9999",
        preferredContact: "Email",
        gradeLevel: "10",
        firstChoiceId: "subj-math",
        secondChoiceId: "subj-phys",
        slotIds: ["slot-a", "slot-b"],
      },
    });

    await synchronizeStudentSignupAnswers(tx, editedSurvey, "admin-1", {
      phone: "555-0100",
    });

    expect(createRevision).toHaveBeenCalledOnce();
    expect(surveyUpdateCalls[0]).toMatchObject({
      where: { id: "survey-1" },
      data: {
        currentVersion: 4,
        editedAt: null,
      },
    });
  });
});
