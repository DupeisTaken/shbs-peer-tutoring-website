import { randomUUID } from "node:crypto";
import type { Session } from "next-auth";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import { participantIdentity } from "~/server/recovery/adapters/shared";
import { recoveryHash, recoveryJson } from "~/server/recovery/capture";
import { studentSignupLocalAnswers } from "~/server/student-signup-answers";
import { resetTestDatabase } from "~/test/db-reset";
import { hashPasswordForTest } from "~/test/password-fixture";

function makeSession(
  id: string,
  role: Session["role"],
  name: string,
  email: string,
  tutorId: string | null = null,
  historyAccessRevision?: number,
): Session {
  return {
    user: { id, name, email },
    role,
    tutorId,
    ...(historyAccessRevision !== undefined ? { historyAccessRevision } : {}),
    expires: "2099-01-01T00:00:00.000Z",
  };
}

const callerFor = (session: Session | null) =>
  createCaller({ db, session, headers: new Headers() });

beforeEach(async () => {
  await resetTestDatabase(db);
});

afterAll(async () => {
  await db.$disconnect();
});

describe("signed-in tutee intake (tutee.submitSignedInSurvey & tutee.signedInSignupReceipt)", () => {
  async function seedTuteeIntakeFixture() {
    const [term, math, physics, slot, slot2, user] = await Promise.all([
      db.term.create({
        data: {
          schoolYear: "25-26",
          quarter: "Q3",
          name: "25-26 Q3",
          active: true,
          signupEnabled: true,
        },
      }),
      db.subject.create({ data: { name: "Algebra II", active: true } }),
      db.subject.create({ data: { name: "Physics", active: true } }),
      db.timeSlot.create({
        data: {
          label: "Mon 3:30-4:30",
          dayOfWeek: 1,
          startMin: 930,
          endMin: 990,
          active: true,
        },
      }),
      db.timeSlot.create({
        data: {
          label: "Wed 3:30-4:30",
          dayOfWeek: 3,
          startMin: 930,
          endMin: 990,
          active: true,
        },
      }),
      db.user.create({
        data: {
          id: "signed-in-viewer",
          name: "Jordan Lee",
          email: "jordan.lee@example.test",
          role: "VIEWER",
          passwordHash: hashPasswordForTest("ReadyPass123!"),
          emailVerifiedAt: new Date(),
          mustChangePassword: false,
        },
      }),
    ]);

    await db.policyDocument.create({
      data: {
        slug: "tutee-policy",
        locale: "en",
        title: "Tutee Handbook",
        body: "Attend sessions on time and respect your tutor.",
        version: "2026.1",
      },
    });

    const policy = await callerFor(null).tutee.surveyPolicy({ locale: "en" });
    if (!policy) throw new Error("Expected published tutee policy.");

    const session = makeSession(user.id, "VIEWER", user.name!, user.email);
    return { term, math, physics, slot, slot2, user, policy, session };
  }

  it("submits a confirmed signed-in survey, promotes VIEWER to STUDENT, supports idempotent retries and receipt recovery", async () => {
    const { term, math, physics, slot, slot2, user, policy, session } =
      await seedTuteeIntakeFixture();
    const client = callerFor(session);
    const clientKey = randomUUID();
    const answers = {
      expectedTermId: term.id,
      preferredContact: "Discord @jordan",
      gradeLevel: "10",
      firstChoiceId: math.id,
      secondChoiceId: physics.id,
      slotIds: [slot.id, slot2.id],
      signatureName: "Jordan Lee",
      agreed: true as const,
      policyRevision: policy.revision,
    };

    // Demanding 2 subjects with only 1 availability slot must be rejected.
    await expect(
      client.tutee.submitSignedInSurvey({
        ...answers,
        slotIds: [slot.id],
        clientKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message:
        "Choose at least as many available time slots as requested subjects.",
    });

    const receipt = await client.tutee.submitSignedInSurvey({
      ...answers,
      clientKey,
    });
    expect(receipt).toMatchObject({
      ok: true,
      confirmed: true,
    });

    const updatedUser = await db.user.findUniqueOrThrow({
      where: { id: user.id },
    });
    expect(updatedUser.role).toBe("STUDENT");
    expect(updatedUser.tuteeMember).toBe(true);
    expect(updatedUser.studentId).toBeTruthy();

    const survey = await db.studentSurvey.findUniqueOrThrow({
      where: { id: receipt.surveyId },
    });
    expect(survey.confirmedAt).toBeInstanceOf(Date);
    expect(survey.currentVersion).toBe(1);
    expect(survey.tuteeId).toBe(updatedUser.studentId);

    expect(
      await db.policyAcceptance.count({
        where: { userId: user.id, slug: "tutee-policy", revision: policy.revision },
      }),
    ).toBe(1);

    // Exact retry with the same clientKey returns the identical receipt without duplicating rows.
    const retried = await client.tutee.submitSignedInSurvey({
      ...answers,
      clientKey,
    });
    expect(retried).toEqual(receipt);
    expect(await db.studentSurvey.count()).toBe(1);

    // signedInSignupReceipt recovers the committed receipt, returns null for unknown keys,
    // and rejects mutated answers under the same clientKey.
    await expect(
      client.tutee.signedInSignupReceipt({ clientKey, answers }),
    ).resolves.toEqual(receipt);
    await expect(
      client.tutee.signedInSignupReceipt({ clientKey: randomUUID(), answers }),
    ).resolves.toBeNull();
    await expect(
      client.tutee.signedInSignupReceipt({
        clientKey,
        answers: { ...answers, preferredContact: "Changed contact" },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", message: "SIGNUP_RETRY_CHANGED" });

    // A second distinct submission in the same term is rejected with CONFLICT.
    await expect(
      client.tutee.submitSignedInSurvey({
        ...answers,
        clientKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("enforces period fence, policy revision, recruitment window, and authentication", async () => {
    const { term, math, slot, policy, session } = await seedTuteeIntakeFixture();
    const answers = {
      expectedTermId: term.id,
      preferredContact: "Email",
      gradeLevel: "10",
      firstChoiceId: math.id,
      slotIds: [slot.id],
      signatureName: "Jordan Lee",
      agreed: true as const,
      policyRevision: policy.revision,
    };

    await expect(
      callerFor(null).tutee.submitSignedInSurvey({
        ...answers,
        clientKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    const client = callerFor(session);
    await expect(
      client.tutee.submitSignedInSurvey({
        ...answers,
        expectedTermId: "wrong-term",
        clientKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "SIGNUP_PERIOD_CHANGED",
    });

    await expect(
      client.tutee.submitSignedInSurvey({
        ...answers,
        policyRevision: "stale-revision",
        clientKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await db.term.update({
      where: { id: term.id },
      data: { signupEnabled: false },
    });
    await expect(
      client.tutee.submitSignedInSurvey({
        ...answers,
        clientKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("eagerly expires an overdue unconfirmed survey via trpc.ts allowlist before accepting a fresh signed-in signup (#1013)", async () => {
    const { term, math, physics, slot, slot2, user, policy, session } =
      await seedTuteeIntakeFixture();
    const overdue = await db.studentSurvey.create({
      data: {
        email: user.email,
        intakeTermId: term.id,
        payload: {
          englishName: user.name!,
          email: user.email,
          preferredContact: "Old contact",
          gradeLevel: "10",
          firstChoiceId: math.id,
          slotIds: [slot.id],
          signatureName: user.name!,
          agreed: true,
          policyRevision: policy.revision,
        },
        policyRevision: policy.revision,
        policySnapshot: [],
        tokenHash: "overdue-signed-in-token-1013",
        expiresAt: new Date(Date.now() - 60_000),
        verificationDueAt: new Date(Date.now() - 60_000),
      },
    });
    const receipt = await callerFor(session).tutee.submitSignedInSurvey({
      expectedTermId: term.id,
      preferredContact: "Discord @jordan-fresh",
      gradeLevel: "10",
      firstChoiceId: math.id,
      secondChoiceId: physics.id,
      slotIds: [slot.id, slot2.id],
      signatureName: "Jordan Lee",
      agreed: true,
      policyRevision: policy.revision,
      clientKey: randomUUID(),
    });
    expect(receipt.ok).toBe(true);
    expect(receipt.surveyId).not.toBe(overdue.id);
    expect(
      await db.studentSurvey.findUniqueOrThrow({ where: { id: overdue.id } }),
    ).toMatchObject({ state: "DISQUALIFIED", confirmedAt: null });
    expect(
      await db.studentSurvey.findUniqueOrThrow({
        where: { id: receipt.surveyId },
      }),
    ).toMatchObject({ state: "OPEN" });
  });

  it("fails closed to null signupRestriction in tutee.signupOptions for ineligible, stale, or missing sessions (#1264)", async () => {
    const { term } = await seedTuteeIntakeFixture();
    const eligible = await db.user.create({
      data: {
        id: "eligible-blocked-student",
        name: "Eligible Blocked",
        email: "eligible-blocked@example.test",
        role: "STUDENT",
        passwordHash: hashPasswordForTest("Pass1234!"),
        emailVerifiedAt: new Date(),
        mustChangePassword: false,
        historyAccessRevision: 2,
      },
    });
    const mergeTarget = await db.user.create({
      data: {
        id: "merge-target-1264",
        name: "Merge Target",
        email: "merge-target-1264@example.test",
        role: "STUDENT",
        passwordHash: hashPasswordForTest("Pass1234!"),
        emailVerifiedAt: new Date(),
      },
    });
    const ineligibleCases = [
      {
        label: "unverified",
        id: "ineligible-unverified",
        data: { emailVerifiedAt: null },
        sessionRev: 0,
      },
      {
        label: "mustChangePassword",
        id: "ineligible-must-change",
        data: { mustChangePassword: true },
        sessionRev: 0,
      },
      {
        label: "suspended",
        id: "ineligible-suspended",
        data: { suspendedAt: new Date() },
        sessionRev: 0,
      },
      {
        label: "merged",
        id: "ineligible-merged",
        data: { mergedIntoId: mergeTarget.id },
        sessionRev: 0,
      },
      {
        label: "recoveryVoided",
        id: "ineligible-voided",
        data: { recoveryVoidedAt: new Date() },
        sessionRev: 0,
      },
      {
        label: "staleHistoryRevision",
        id: "ineligible-stale-rev",
        data: { historyAccessRevision: 3 },
        sessionRev: 2,
      },
    ] as const;

    await db.studentQuarterBlock.create({
      data: {
        intakeTermId: term.id,
        userId: eligible.id,
        email: eligible.email,
        legacyTuteeId: "legacy-block-eligible",
      },
    });

    // Eligible user with matching historyAccessRevision receives the restriction.
    const allowed = await callerFor(
      makeSession(
        eligible.id,
        "STUDENT",
        eligible.name!,
        eligible.email,
        null,
        2,
      ),
    ).tutee.signupOptions();
    expect(allowed.signupRestriction).toEqual({
      blocked: true,
      canOpenWorkspace: true,
    });

    // Stale revision on the same eligible user degrades to null.
    const staleEligible = await callerFor(
      makeSession(
        eligible.id,
        "STUDENT",
        eligible.name!,
        eligible.email,
        null,
        1,
      ),
    ).tutee.signupOptions();
    expect(staleEligible.signupRestriction).toBeNull();

    // Missing/deleted user session degrades cleanly to null without throwing UNAUTHORIZED.
    const missing = await callerFor(
      makeSession(
        "deleted-user-1264",
        "STUDENT",
        "Ghost",
        "ghost@example.test",
        null,
        0,
      ),
    ).tutee.signupOptions();
    expect(missing.signupRestriction).toBeNull();

    for (const c of ineligibleCases) {
      const email = `${c.id}@example.test`;
      await db.user.create({
        data: {
          id: c.id,
          name: c.label,
          email,
          role: "STUDENT",
          passwordHash: hashPasswordForTest("Pass1234!"),
          emailVerifiedAt: new Date(),
          mustChangePassword: false,
          ...c.data,
        },
      });
      await db.studentQuarterBlock.create({
        data: {
          intakeTermId: term.id,
          userId: c.id,
          email,
          legacyTuteeId: `legacy-block-${c.id}`,
        },
      });
      const res = await callerFor(
        makeSession(c.id, "STUDENT", c.label, email, null, c.sessionRev),
      ).tutee.signupOptions();
      expect(res.signupRestriction, c.label).toBeNull();
    }
  });

  it("allows verified accounts with legacy unsplit names (under strict/hidden settings) and grandfathered non-Latin names to submit tutee.submitSignedInSurvey (#1293)", async () => {
    const { term, math, slot, policy } = await seedTuteeIntakeFixture();

    await db.programSettings.upsert({
      where: { id: "program" },
      create: {
        id: "program",
        nameFields: {
          STUDENT: {
            firstName: "required",
            lastName: "required",
            preferredName: "required",
            alternativeNames: "required",
          },
        },
      },
      update: {
        nameFields: {
          STUDENT: {
            firstName: "required",
            lastName: "required",
            preferredName: "required",
            alternativeNames: "required",
          },
        },
      },
    });

    const cases = [
      {
        id: "legacy-unsplit-1293",
        email: "legacy-unsplit@example.test",
        name: "Jordan Legacy",
        expectedDisplayName: "Jordan Legacy",
        firstName: null,
        lastName: null,
        preferredName: null,
        alternativeNames: null,
        legacyName: "Jordan Legacy",
      },
      {
        id: "nonlatin-unsplit-1293",
        email: "nonlatin-unsplit@example.test",
        name: "王小明",
        expectedDisplayName: "王小明",
        firstName: null,
        lastName: null,
        preferredName: null,
        alternativeNames: null,
        legacyName: "王小明",
      },
      {
        id: "nonlatin-split-1293",
        email: "nonlatin-split@example.test",
        name: "小明 王",
        expectedDisplayName: "明明 王",
        firstName: "小明",
        lastName: "王",
        preferredName: "明明",
        alternativeNames: null,
        legacyName: null,
      },
    ] as const;

    for (const c of cases) {
      await db.user.create({
        data: {
          id: c.id,
          email: c.email,
          name: c.name,
          firstName: c.firstName,
          lastName: c.lastName,
          preferredName: c.preferredName,
          alternativeNames: c.alternativeNames,
          legacyName: c.legacyName,
          role: "VIEWER",
          passwordHash: hashPasswordForTest("ReadyPass123!"),
          emailVerifiedAt: new Date(),
          mustChangePassword: false,
        },
      });
      const res = await callerFor(
        makeSession(c.id, "VIEWER", c.name, c.email),
      ).tutee.submitSignedInSurvey({
        expectedTermId: term.id,
        preferredContact: "Discord",
        gradeLevel: "10",
        firstChoiceId: math.id,
        slotIds: [slot.id],
        signatureName: c.name,
        agreed: true,
        policyRevision: policy.revision,
        clientKey: randomUUID(),
      });
      expect(res.ok).toBe(true);
      const updated = await db.user.findUniqueOrThrow({ where: { id: c.id } });
      expect(updated.role).toBe("STUDENT");
      expect(updated.studentId).toBeTruthy();
      const tutee = await db.tutee.findUniqueOrThrow({
        where: { id: updated.studentId! },
      });
      expect(tutee.englishName).toBe(c.expectedDisplayName);
      expect(tutee.firstName).toBe(c.firstName);
      expect(tutee.lastName).toBe(c.lastName);
      expect(tutee.preferredName).toBe(c.preferredName);
    }
  });

  async function seedRecoveryDraftFixture() {
    const base = await seedTuteeIntakeFixture();
    const { term, math, physics, slot, slot2, user, policy } = base;
    const person = await db.person.create({
      data: { primaryUserId: user.id },
    });
    const sourceTutee = await db.tutee.create({
      data: {
        englishName: user.name!,
        email: user.email,
        preferredContact: "Discord @jordan-old",
        gradeLevel: "10",
        firstChoiceId: math.id,
        secondChoiceId: physics.id,
        intakeTermId: term.id,
        signupSource: "SELF_SERVICE",
        status: "INACTIVE",
        personId: person.id,
        availabilities: { create: [{ slotId: slot.id }, { slotId: slot2.id }] },
      },
    });
    await db.user.update({
      where: { id: user.id },
      data: {
        role: "STUDENT",
        studentId: sourceTutee.id,
        tuteeMember: true,
        personId: person.id,
      },
    });
    await db.studentProfileOwnership.create({
      data: { tuteeId: sourceTutee.id, userId: user.id },
    });
    const priorPayload = {
      englishName: user.name!,
      email: user.email,
      preferredContact: "Discord @jordan-old",
      gradeLevel: "10",
      firstChoiceId: math.id,
      secondChoiceId: physics.id,
      slotIds: [slot.id, slot2.id],
      signatureName: user.name!,
      agreed: true,
      policyRevision: policy.revision,
    };
    const sourceSurvey = await db.studentSurvey.create({
      data: {
        email: user.email,
        intakeTermId: term.id,
        tuteeId: sourceTutee.id,
        payload: priorPayload,
        policyRevision: policy.revision,
        policySnapshot: [],
        state: "RECALLED",
        resolvedAt: new Date(Date.now() - 5_000),
        confirmedAt: new Date(Date.now() - 10_000),
        tokenHash: `recalled-${randomUUID()}`,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const identity = await participantIdentity(db, "TUTEE", sourceTutee.id);
    const draft = await db.recoveryWorkflowDraft.create({
      data: {
        actionId: `recovery-action-${randomUUID()}`,
        sourceSurveyId: sourceSurvey.id,
        sourceTuteeId: sourceTutee.id,
        ownerUserId: user.id,
        ownerBindingHash: recoveryHash(identity.binding),
        answers: recoveryJson(studentSignupLocalAnswers(priorPayload)),
        createdAt: new Date(Date.now() - 2_000),
      },
    });
    const session = makeSession(user.id, "STUDENT", user.name!, user.email);
    const answers = {
      expectedTermId: term.id,
      preferredContact: "Discord @jordan-recovered",
      gradeLevel: "10",
      firstChoiceId: math.id,
      secondChoiceId: physics.id,
      slotIds: [slot.id, slot2.id],
      signatureName: user.name!,
      agreed: true as const,
      policyRevision: policy.revision,
    };
    return {
      ...base,
      session,
      sourceTutee,
      sourceSurvey,
      draft,
      reference: { draftId: draft.id, expectedVersion: draft.version },
      answers,
    };
  }

  it("consumes a recoveryDraft atomically in tutee.submitSignedInSurvey and acknowledges it in retries and tutee.signedInSignupReceipt without isolation errors (#1284)", async () => {
    const {
      user,
      sourceTutee,
      sourceSurvey,
      draft,
      reference,
      answers,
      session,
    } = await seedRecoveryDraftFixture();
    const client = callerFor(session);
    const clientKey = randomUUID();

    // First submission with recoveryDraft runs through protectedProcedure -> runAuditedMutation
    // -> Serializable submitSignedInStudentSignup -> post-commit RepeatableRead acknowledgement.
    const receipt = await client.tutee.submitSignedInSurvey({
      ...answers,
      clientKey,
      recoveryDraft: reference,
    });
    expect(receipt).toMatchObject({
      ok: true,
      confirmed: true,
      recoveryDraftState: "CONSUMED",
    });
    expect(receipt.surveyId).not.toBe(sourceSurvey.id);

    const updatedDraft = await db.recoveryWorkflowDraft.findUniqueOrThrow({
      where: { id: draft.id },
    });
    expect(updatedDraft).toMatchObject({
      state: "CONSUMED",
      version: reference.expectedVersion + 1,
      submittedSurveyId: receipt.surveyId,
    });
    expect(updatedDraft.consumedAt).toBeInstanceOf(Date);

    // Atomic domain audit entry is recorded inside the write transaction.
    const audit = await db.auditLog.findFirst({
      where: {
        userId: user.id,
        operation: "tutee.submitSignedInSurvey",
        entity: "StudentSurvey",
        entityId: receipt.surveyId,
      },
    });
    expect(audit).not.toBeNull();
    expect(audit?.details).toMatchObject({
      outcome: "APPLIED",
      effects: { recoveryDraftId: draft.id },
    });

    // Idempotent retry with the same clientKey and recoveryDraft succeeds cleanly.
    const retried = await client.tutee.submitSignedInSurvey({
      ...answers,
      clientKey,
      recoveryDraft: reference,
    });
    expect(retried).toEqual(receipt);
    expect(await db.studentSurvey.count()).toBe(2);

    // signedInSignupReceipt with recoveryDraft returns the receipt with recoveryDraftState: "CONSUMED".
    await expect(
      client.tutee.signedInSignupReceipt({
        clientKey,
        answers: { ...answers, recoveryDraft: reference },
      }),
    ).resolves.toEqual(receipt);

    // signedInSignupReceipt returns null for an unknown clientKey even when recoveryDraft is provided.
    await expect(
      client.tutee.signedInSignupReceipt({
        clientKey: randomUUID(),
        answers: { ...answers, recoveryDraft: reference },
      }),
    ).resolves.toBeNull();

    // signedInSignupReceipt with a different unconsumed draft reports PENDING_REVIEW.
    const currentIdentity = await participantIdentity(
      db,
      "TUTEE",
      sourceTutee.id,
    );
    const otherDraft = await db.recoveryWorkflowDraft.create({
      data: {
        actionId: `recovery-other-${randomUUID()}`,
        sourceSurveyId: sourceSurvey.id,
        sourceTuteeId: sourceTutee.id,
        ownerUserId: user.id,
        ownerBindingHash: recoveryHash(currentIdentity.binding),
        answers: recoveryJson(draft.answers),
        createdAt: new Date(Date.now() - 1_000),
      },
    });
    await expect(
      client.tutee.signedInSignupReceipt({
        clientKey,
        answers: {
          ...answers,
          recoveryDraft: {
            draftId: otherDraft.id,
            expectedVersion: otherDraft.version,
          },
        },
      }),
    ).resolves.toMatchObject({
      intentId: receipt.intentId,
      surveyId: receipt.surveyId,
      recoveryDraftState: "PENDING_REVIEW",
    });

    // If source ownership is later revoked, both retry and signedInSignupReceipt still disclose
    // the committed signup receipt while downgrading recoveryDraftState to UNAVAILABLE.
    await db.studentProfileOwnership.delete({
      where: { tuteeId: sourceTutee.id },
    });
    await expect(
      client.tutee.signedInSignupReceipt({
        clientKey,
        answers: { ...answers, recoveryDraft: reference },
      }),
    ).resolves.toMatchObject({
      intentId: receipt.intentId,
      surveyId: receipt.surveyId,
      recoveryDraftState: "UNAVAILABLE",
    });
    await expect(
      client.tutee.submitSignedInSurvey({
        ...answers,
        clientKey,
        recoveryDraft: reference,
      }),
    ).resolves.toMatchObject({
      intentId: receipt.intentId,
      surveyId: receipt.surveyId,
      recoveryDraftState: "UNAVAILABLE",
    });
  });

  it("rolls back tutee.submitSignedInSurvey atomically on stale, missing, foreign, consumed, or tampered recoveryDraft references (#1284)", async () => {
    const { user, sourceTutee, draft, reference, answers, session } =
      await seedRecoveryDraftFixture();
    const client = callerFor(session);
    const surveysBefore = await db.studentSurvey.count();

    // Stale expectedVersion -> CONFLICT, full rollback, ATTEMPT logged.
    await expect(
      client.tutee.submitSignedInSurvey({
        ...answers,
        clientKey: randomUUID(),
        recoveryDraft: { ...reference, expectedVersion: 999 },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await db.studentSurvey.count()).toBe(surveysBefore);
    expect(await db.studentSignupIntent.count()).toBe(0);
    expect(
      (await db.recoveryWorkflowDraft.findUniqueOrThrow({ where: { id: draft.id } }))
        .state,
    ).toBe("PENDING_OWNER_REVIEW");
    expect(
      await db.auditLog.count({
        where: {
          userId: user.id,
          operation: "tutee.submitSignedInSurvey",
          kind: "ATTEMPT",
        },
      }),
    ).toBeGreaterThanOrEqual(1);

    // Nonexistent draftId -> NOT_FOUND, full rollback.
    await expect(
      client.tutee.submitSignedInSurvey({
        ...answers,
        clientKey: randomUUID(),
        recoveryDraft: { draftId: "missing-draft-id", expectedVersion: 1 },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await db.studentSurvey.count()).toBe(surveysBefore);
    expect(await db.studentSignupIntent.count()).toBe(0);

    // Another user's draftId -> NOT_FOUND, full rollback.
    const otherUser = await db.user.create({
      data: {
        id: "other-draft-owner",
        name: "Other Owner",
        email: "other.owner@example.test",
        role: "STUDENT",
        passwordHash: hashPasswordForTest("OtherPass123!"),
        emailVerifiedAt: new Date(),
        mustChangePassword: false,
      },
    });
    const otherSession = makeSession(
      otherUser.id,
      "STUDENT",
      otherUser.name!,
      otherUser.email,
    );
    await expect(
      callerFor(otherSession).tutee.submitSignedInSurvey({
        ...answers,
        clientKey: randomUUID(),
        recoveryDraft: reference,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await db.studentSurvey.count()).toBe(surveysBefore);
    expect(await db.studentSignupIntent.count()).toBe(0);

    // Already-CONSUMED draft submitted under a new clientKey -> CONFLICT, full rollback.
    const consumedDraft = await db.recoveryWorkflowDraft.create({
      data: {
        actionId: `recovery-consumed-${randomUUID()}`,
        sourceSurveyId: draft.sourceSurveyId,
        sourceTuteeId: sourceTutee.id,
        ownerUserId: user.id,
        ownerBindingHash: draft.ownerBindingHash,
        answers: recoveryJson(draft.answers),
        state: "CONSUMED",
        version: 2,
        submittedSurveyId: `prior-adopted-survey-${randomUUID()}`,
        consumedAt: new Date(Date.now() - 1_000),
        createdAt: new Date(Date.now() - 2_000),
      },
    });
    await expect(
      client.tutee.submitSignedInSurvey({
        ...answers,
        clientKey: randomUUID(),
        recoveryDraft: { draftId: consumedDraft.id, expectedVersion: 1 },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await db.studentSurvey.count()).toBe(surveysBefore);
    expect(await db.studentSignupIntent.count()).toBe(0);

    // Tampered source ownership before submission -> CONFLICT, full rollback.
    await db.studentProfileOwnership.delete({
      where: { tuteeId: sourceTutee.id },
    });
    await expect(
      client.tutee.submitSignedInSurvey({
        ...answers,
        clientKey: randomUUID(),
        recoveryDraft: reference,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await db.studentSurvey.count()).toBe(surveysBefore);
    expect(await db.studentSignupIntent.count()).toBe(0);
    expect(
      (await db.recoveryWorkflowDraft.findUniqueOrThrow({ where: { id: draft.id } }))
        .state,
    ).toBe("PENDING_OWNER_REVIEW");
  });

  it("reads tutee.signupOptions cleanly in RepeatableRead READ ONLY for anonymous and signed-in callers (#1321)", async () => {
    const { session, user } = await seedTuteeIntakeFixture();
    const anonOptions = await callerFor(null).tutee.signupOptions();
    expect(anonOptions.signedInAccount).toBeNull();
    expect(anonOptions.recruitment.enabled).toBe(true);

    const signedInOptions = await callerFor(session).tutee.signupOptions();
    expect(signedInOptions.signedInAccount).toMatchObject({
      ready: true,
      needsOnboarding: false,
      email: user.email,
      hasOpenConfirmedRequest: false,
    });
  });
});

describe("signed-in crew intake (crew.myApplication, crew.submitSignedInApplication, crew.claimMyInvitation)", () => {
  async function createVerifiedUser(overrides: {
    id?: string;
    email?: string;
    name?: string;
    passwordHash?: string | null;
    crewStatus?: "ACTIVE" | "OPTED_OUT" | "INACTIVE" | null;
  } = {}) {
    const id = overrides.id ?? "crew-applicant-1";
    const email = overrides.email ?? "sam.chen@example.test";
    const name = overrides.name ?? "Sam Chen";
    const user = await db.user.create({
      data: {
        id,
        name,
        email,
        role: "STUDENT",
        passwordHash:
          overrides.passwordHash === undefined
            ? hashPasswordForTest("CrewPass123!")
            : overrides.passwordHash,
        emailVerifiedAt: new Date(),
        mustChangePassword: false,
        crewStatus: overrides.crewStatus ?? null,
      },
    });
    return {
      user,
      session: makeSession(user.id, "STUDENT", name, email),
    };
  }

  it("tracks status via myApplication, submits idempotently, and claims a displayed invitation once accepted", async () => {
    const { user, session } = await createVerifiedUser();
    const client = callerFor(session);

    const initial = await client.crew.myApplication();
    expect(initial).toMatchObject({
      ready: true,
      needsOnboarding: false,
      name: "Sam Chen",
      email: "sam.chen@example.test",
      crewStatus: null,
      application: null,
    });

    // Claiming before acceptance fails cleanly.
    await expect(client.crew.claimMyInvitation()).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "SIGNUP_CREW_INVALID",
    });

    const submitted = await client.crew.submitSignedInApplication({
      gradeLevel: 11,
      preferredContact: "WeChat",
      message: "Available Tue/Thu afternoons",
    });
    expect(submitted).toMatchObject({
      ok: true,
      status: "PENDING",
      alreadyPending: false,
    });

    // Second submission while PENDING is idempotent and returns the same applicationId.
    const duplicate = await client.crew.submitSignedInApplication({
      gradeLevel: 11,
      preferredContact: "WeChat",
    });
    expect(duplicate).toEqual({
      ok: true,
      status: "PENDING",
      applicationId: submitted.applicationId,
      alreadyPending: true,
    });
    expect(await db.crewApplication.count()).toBe(1);

    const pendingStatus = await client.crew.myApplication();
    expect(pendingStatus).toMatchObject({
      ready: true,
      application: {
        id: submitted.applicationId,
        status: "PENDING",
        invitationState: null,
      },
    });

    // Accept the application and issue an active CREW registration grant.
    await db.crewApplication.update({
      where: { id: submitted.applicationId },
      data: { status: "ACCEPTED", decidedAt: new Date() },
    });
    const code = await db.registrationCode.create({
      data: {
        code: "CR7K9",
        kind: "CREW",
        email: user.email,
        crewApplicationId: submitted.applicationId,
        expiresAt: new Date(Date.now() + 7 * 86_400_000),
      },
    });

    const acceptedStatus = await client.crew.myApplication();
    expect(acceptedStatus).toMatchObject({
      ready: true,
      application: {
        id: submitted.applicationId,
        status: "ACCEPTED",
        invitationState: "AVAILABLE",
      },
    });

    const receipt = await client.crew.claimMyInvitation();
    expect(receipt).toMatchObject({
      email: user.email,
    });
    expect(receipt.invitationId).toBeTruthy();
    expect("code" in receipt && typeof receipt.code === "string").toBe(true);
    expect("proof" in receipt && typeof receipt.proof === "string").toBe(true);

    // Expire the registration grant and verify EXPIRED state + rejection.
    await db.registrationCode.update({
      where: { id: code.id },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const expiredStatus = await client.crew.myApplication();
    expect(expiredStatus).toMatchObject({
      ready: true,
      application: {
        id: submitted.applicationId,
        status: "ACCEPTED",
        invitationState: "EXPIRED",
      },
    });
    await expect(client.crew.claimMyInvitation()).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "SIGNUP_CREW_INVALID",
    });
  });

  it("blocks unready accounts, existing crew statuses, and disabled CREW module", async () => {
    // Missing passwordHash -> not ready for signed-in bypass.
    const unready = await createVerifiedUser({
      id: "crew-unready",
      email: "unready@example.test",
      passwordHash: null,
    });
    await expect(
      callerFor(unready.session).crew.myApplication(),
    ).resolves.toEqual({ ready: false, needsOnboarding: true });
    await expect(
      callerFor(unready.session).crew.submitSignedInApplication({
        gradeLevel: 10,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "EMAIL_VERIFICATION_REQUIRED",
    });

    // Existing crew lifecycle statuses are blocked appropriately.
    const activeCrew = await createVerifiedUser({
      id: "crew-active",
      email: "active-crew@example.test",
      crewStatus: "ACTIVE",
    });
    await expect(
      callerFor(activeCrew.session).crew.submitSignedInApplication({
        gradeLevel: 11,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const optedOutCrew = await createVerifiedUser({
      id: "crew-opted-out",
      email: "opted-out-crew@example.test",
      crewStatus: "OPTED_OUT",
    });
    await expect(
      callerFor(optedOutCrew.session).crew.submitSignedInApplication({
        gradeLevel: 11,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const inactiveCrew = await createVerifiedUser({
      id: "crew-inactive",
      email: "inactive-crew@example.test",
      crewStatus: "INACTIVE",
    });
    await expect(
      callerFor(inactiveCrew.session).crew.submitSignedInApplication({
        gradeLevel: 11,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Disabled CREW feature blocks signed-in Crew endpoints.
    await db.programFeature.create({
      data: { key: "CREW", enabled: false },
    });
    const fresh = await createVerifiedUser({
      id: "crew-fresh",
      email: "fresh@example.test",
    });
    await expect(
      callerFor(fresh.session).crew.myApplication(),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: "CREW_DISABLED" });
  });
});

describe("signed-in tutor application (application.submitSignedIn)", () => {
  async function seedTutorAppFixture() {
    const [term, apLevel, stdLevel] = await Promise.all([
      db.term.create({
        data: {
          schoolYear: "25-26",
          quarter: "Q3",
          name: "25-26 Q3",
          active: true,
          tutorSignupEnabled: true,
        },
      }),
      db.subjectLevel.create({
        data: { name: "AP", prefix: "AP", rank: 1, apScored: true },
      }),
      db.subjectLevel.create({
        data: { name: "Standard", prefix: "", rank: 2, apScored: false },
      }),
    ]);

    const [apCalc, geometry, adminUser, applicantUser] = await Promise.all([
      db.subject.create({
        data: { name: "AP Calculus BC", levelId: apLevel.id, active: true },
      }),
      db.subject.create({
        data: { name: "Geometry", levelId: stdLevel.id, active: true },
      }),
      db.user.create({
        data: {
          id: "app-admin-1",
          name: "App Admin",
          email: "app-admin@example.test",
          role: "ADMIN",
          emailVerifiedAt: new Date(),
        },
      }),
      db.user.create({
        data: {
          id: "app-student-1",
          name: "Taylor Brooks",
          email: "taylor.brooks@example.test",
          role: "STUDENT",
          passwordHash: hashPasswordForTest("TutorAppPass123!"),
          emailVerifiedAt: new Date(),
          mustChangePassword: false,
        },
      }),
    ]);

    await db.policyDocument.create({
      data: {
        slug: "tutor-policy",
        locale: "en",
        title: "Tutor Handbook",
        body: "Prepare lessons and log attendance honestly.",
        version: "2026.1",
      },
    });

    const policy = await callerFor(null).application.policy({ locale: "en" });
    if (!policy) throw new Error("Expected published tutor policy.");

    return {
      term,
      apCalc,
      geometry,
      adminUser,
      applicantUser,
      policy,
      session: makeSession(
        applicantUser.id,
        "STUDENT",
        applicantUser.name!,
        applicantUser.email,
      ),
    };
  }

  it("creates a PENDING tutor application with canonical identity, strips AP scores on non-AP subjects, and is idempotent", async () => {
    const { apCalc, geometry, adminUser, applicantUser, policy, session } =
      await seedTutorAppFixture();
    const client = callerFor(session);

    const payload = {
      agreed: true as const,
      policyRevision: policy.revision,
      preferredContact: "Email or Discord",
      subjects: [
        {
          subjectId: apCalc.id,
          taken: true,
          grade: "A",
          hasApScore: true,
          apScore: "5",
        },
        {
          subjectId: geometry.id,
          taken: true,
          grade: "A+",
          hasApScore: true,
          apScore: "5",
        },
      ],
    };

    await expect(client.application.submitSignedIn(payload)).resolves.toEqual({
      ok: true,
    });

    const apps = await db.tutorApplication.findMany({
      include: { subjectIntents: true },
    });
    expect(apps).toHaveLength(1);
    expect(apps[0]).toMatchObject({
      name: "Taylor Brooks",
      email: applicantUser.email,
      status: "PENDING",
      preferredContact: "Email or Discord",
      policyRevision: policy.revision,
    });

    const apIntent = apps[0]?.subjectIntents.find(
      (i) => i.subjectId === apCalc.id,
    );
    const geoIntent = apps[0]?.subjectIntents.find(
      (i) => i.subjectId === geometry.id,
    );
    expect(apIntent).toMatchObject({
      taken: true,
      grade: "A",
      hasApScore: true,
      apScore: "5",
    });
    expect(geoIntent).toMatchObject({
      taken: true,
      grade: "A+",
      hasApScore: false,
      apScore: null,
    });

    expect(
      await db.notification.count({ where: { userId: adminUser.id } }),
    ).toBe(1);

    // Resubmitting while a PENDING initial application exists is idempotent.
    await expect(client.application.submitSignedIn(payload)).resolves.toEqual({
      ok: true,
    });
    expect(await db.tutorApplication.count()).toBe(1);
  });

  it("rejects active tutors, revoked tutors, stale policies, duplicate subjects, and closed recruitment", async () => {
    const { term, apCalc, policy, session } = await seedTutorAppFixture();
    const client = callerFor(session);

    // Duplicate subject
    await expect(
      client.application.submitSignedIn({
        agreed: true,
        policyRevision: policy.revision,
        preferredContact: "Email",
        subjects: [{ subjectId: apCalc.id }, { subjectId: apCalc.id }],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Stale policy revision
    await expect(
      client.application.submitSignedIn({
        agreed: true,
        policyRevision: "outdated-policy",
        preferredContact: "Email",
        subjects: [{ subjectId: apCalc.id }],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Already-active linked tutor
    const activeTutor = await db.tutor.create({
      data: { englishName: "Active Tutor", status: "ACTIVE" },
    });
    const activeTutorUser = await db.user.create({
      data: {
        id: "active-tutor-user",
        name: "Active Tutor",
        email: "active.tutor@example.test",
        role: "TUTOR",
        tutorId: activeTutor.id,
        passwordHash: hashPasswordForTest("ActiveTutor123!"),
        emailVerifiedAt: new Date(),
      },
    });
    await expect(
      callerFor(
        makeSession(
          activeTutorUser.id,
          "TUTOR",
          "Active Tutor",
          activeTutorUser.email,
          activeTutor.id,
        ),
      ).application.submitSignedIn({
        agreed: true,
        policyRevision: policy.revision,
        preferredContact: "Email",
        subjects: [{ subjectId: apCalc.id }],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Revoked tutor access (linked tutor profile with tutorAccessRevoked: true;
    // neutral /history/claim accounts with tutorId: null remain eligible per #1045).
    const revokedTutor = await db.tutor.create({
      data: {
        englishName: "Revoked Tutor",
        email: "revoked.tutor@example.test",
        status: "ARCHIVED",
      },
    });
    const revokedUser = await db.user.create({
      data: {
        id: "revoked-tutor-user",
        name: "Revoked Tutor",
        email: "revoked.tutor@example.test",
        role: "STUDENT",
        tutorId: revokedTutor.id,
        tutorAccessRevoked: true,
        passwordHash: hashPasswordForTest("Revoked123!"),
        emailVerifiedAt: new Date(),
      },
    });
    await expect(
      callerFor(
        makeSession(
          revokedUser.id,
          "STUDENT",
          "Revoked Tutor",
          revokedUser.email,
          revokedTutor.id,
        ),
      ).application.submitSignedIn({
        agreed: true,
        policyRevision: policy.revision,
        preferredContact: "Email",
        subjects: [{ subjectId: apCalc.id }],
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Closed tutor recruitment window
    await db.term.update({
      where: { id: term.id },
      data: { tutorSignupEnabled: false },
    });
    await expect(
      client.application.submitSignedIn({
        agreed: true,
        policyRevision: policy.revision,
        preferredContact: "Email",
        subjects: [{ subjectId: apCalc.id }],
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("does not populate preferredContact from unauthenticated public TutorApplication rows matched only by email (#1265)", async () => {
    const { applicantUser, apCalc, policy, session } =
      await seedTutorAppFixture();

    // Unauthenticated third party submits a public tutor application with applicantUser's email.
    await callerFor(null).application.submit({
      name: "Spoofer",
      email: applicantUser.email,
      preferredContact: "ATTACKER_CONTACT_INJECTION",
      agreed: true,
      policyRevision: policy.revision,
      subjects: [{ subjectId: apCalc.id }],
    });

    const client = callerFor(session);
    const [tuteeOpts, appOpts] = await Promise.all([
      client.tutee.signupOptions(),
      client.application.options(),
    ]);
    expect(tuteeOpts.signedInAccount).toMatchObject({
      ready: true,
      preferredContact: null,
    });
    expect(appOpts.signedInAccount).toMatchObject({
      ready: true,
      preferredContact: null,
    });

    // Even for a linked tutor, invalidated or email-only rows do not prefill, while a valid promoted/requested row does.
    const tutor = await db.tutor.create({
      data: {
        englishName: "Linked Tutor",
        email: "linked-prefill@example.test",
        status: "ACTIVE",
      },
    });
    const tutorUser = await db.user.create({
      data: {
        id: "linked-prefill-user",
        name: "Linked Tutor",
        email: "linked-prefill@example.test",
        role: "TUTOR",
        tutorId: tutor.id,
        passwordHash: hashPasswordForTest("Pass1234!"),
        emailVerifiedAt: new Date(),
      },
    });
    await db.tutorApplication.createMany({
      data: [
        {
          name: "Accepted Owned App",
          email: tutorUser.email,
          type: "INITIAL",
          status: "ACCEPTED",
          promotedTutorId: tutor.id,
          preferredContact: "Legit Tutor Contact",
          createdAt: new Date("2026-01-01T00:00:00Z"),
        },
        {
          name: "Invalidated Newer App",
          email: tutorUser.email,
          type: "INITIAL",
          status: "ACCEPTED",
          promotedTutorId: tutor.id,
          invalidatedAt: new Date(),
          preferredContact: "Invalidated Contact",
          createdAt: new Date("2026-02-01T00:00:00Z"),
        },
        {
          name: "Unverified Public Spoof",
          email: tutorUser.email,
          type: "INITIAL",
          status: "PENDING",
          preferredContact: "Spoofed Public Contact",
          createdAt: new Date("2026-03-01T00:00:00Z"),
        },
      ],
    });
    const tutorClient = callerFor(
      makeSession(
        tutorUser.id,
        "TUTOR",
        tutorUser.name!,
        tutorUser.email,
        tutor.id,
      ),
    );
    expect((await tutorClient.tutee.signupOptions()).signedInAccount).toMatchObject({
      ready: true,
      preferredContact: "Legit Tutor Contact",
    });
    expect((await tutorClient.application.options()).signedInAccount).toMatchObject({
      ready: true,
      preferredContact: "Legit Tutor Contact",
    });
  });

  it("hides subjects whose SubjectLevel is inactive from pickers and rejects them in application.submit and application.submitSignedIn (#1287)", async () => {
    const { apCalc, geometry, policy, session } = await seedTutorAppFixture();
    const retiredLevel = await db.subjectLevel.create({
      data: { name: "Honors Retired", prefix: "Honors", rank: 3, active: false },
    });
    const [retiredVariant, unlevelled] = await Promise.all([
      db.subject.create({
        data: {
          name: "Honors Biology",
          levelId: retiredLevel.id,
          active: true,
        },
      }),
      db.subject.create({
        data: {
          name: "Study Skills",
          levelId: null,
          active: true,
        },
      }),
    ]);

    const [tuteeOpts, appOpts] = await Promise.all([
      callerFor(null).tutee.signupOptions(),
      callerFor(null).application.options(),
    ]);
    const tuteeSubjectIds = tuteeOpts.subjects.map((s) => s.id);
    const appSubjectIds = appOpts.subjects.map((s) => s.id);

    expect(tuteeSubjectIds).toContain(apCalc.id);
    expect(tuteeSubjectIds).toContain(geometry.id);
    expect(tuteeSubjectIds).toContain(unlevelled.id);
    expect(tuteeSubjectIds).not.toContain(retiredVariant.id);

    expect(appSubjectIds).toContain(apCalc.id);
    expect(appSubjectIds).toContain(geometry.id);
    expect(appSubjectIds).toContain(unlevelled.id);
    expect(appSubjectIds).not.toContain(retiredVariant.id);

    await expect(
      callerFor(null).application.submit({
        name: "Public Applicant",
        email: "retired-level-public@example.test",
        preferredContact: "Email",
        agreed: true,
        policyRevision: policy.revision,
        subjects: [{ subjectId: retiredVariant.id }],
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Invalid subject selection.",
    });

    await expect(
      callerFor(session).application.submitSignedIn({
        agreed: true,
        policyRevision: policy.revision,
        preferredContact: "Email",
        subjects: [{ subjectId: retiredVariant.id }],
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Invalid subject selection.",
    });
  });
});
