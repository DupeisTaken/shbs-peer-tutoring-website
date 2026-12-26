import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EmailMessage } from "~/server/email/sender";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
const fixtures = vi.hoisted(() => ({
  send: vi.fn<(message: EmailMessage) => Promise<void>>(),
  verifyCaptcha: vi.fn<(proof: string, scene: string) => Promise<"accepted">>(),
}));
vi.mock("~/server/email/sender", () => ({
  emailSender: { send: fixtures.send },
  isEmailDeliveryAvailable: () => true,
  isEmailConfigured: () => true,
}));
// Keep the real durable CAPTCHA grants/admission path; replace only its paid provider.
vi.mock("~/server/captcha/aliyun", () => ({
  aliyunProvider: () => ({
    publicConfig: {
      provider: "aliyun-v2", region: "cn", prefix: "synthetic",
      scenes: { tutee: "tutee-scene", viewer: "viewer-scene" },
    },
    verify: fixtures.verifyCaptcha,
  }),
}));

import { db } from "~/server/db";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { createCaller } from "./api/root";
import { currentPolicy, requirePolicy } from "./policy-acceptance";
import { accountAcademics, confirmCurrentAccountAcademics } from "./academics";
import {
  CURRENT_SURVEY_EMAIL_CODE_VERSION,
  surveyInput,
  surveyEmailCode,
  verifySurveyEmail,
} from "./student-survey";
import {
  stageStudentSignupIntent,
  recoverStudentSignupIntent,
  resendStudentSignupIntent,
  validStudentSignupIntent,
  studentSignupAdmissionLane,
  verifyStudentSignupIntent,
} from "./student-signup-intents";
import { consumeInvitationLogin, redeemAccountInvitation } from "./auth/account-invitations";
import { verifyPassword } from "./auth/password";
import { hashPasswordForTest } from "~/test/password-fixture";
import { studentSignupLocalAnswers, STUDENT_SIGNUP_INTENT_TTL_MS } from "./student-signup-answers";
import { emailDeadline } from "./email/direct-email-copy";
import { getProgramTimeZone } from "./program/time-zone";
import { verifySignupCaptcha } from "./captcha";
import { withSignupLease } from "./signup-admission";
import { studentRequestRows } from "./student-workflow";
import { submitSignedInStudentSignup } from "./student-signup-signed-in";
import { participantIdentity } from "./recovery/adapters/shared";
import { recoveryHash, recoveryJson } from "./recovery/capture";
import { consumeRecoveryWorkflowDraft, readRecoveryWorkflowDraft } from "./recovery/workflow-draft";
import { resetTestDatabase } from "~/test/db-reset";

const email = "owner@example.test";
const password = "Existing-password-268!";
it("retains an accountless Chinese delivery choice through resend, invitation and new-account creation", async () => {
  const input = await answers();
  const receipt = await stageStudentSignupIntent(
    db,
    input,
    randomUUID(),
    undefined,
    undefined,
    "zh",
  );
  const first = fixtures.send.mock.calls.at(-1)![0];
  expect(first.presentation?.locale).toBe("zh");
  expect(first.subject).toBe("验证辅导报名邮箱");
  await resendStudentSignupIntent(db, receipt.intentId, email);
  expect(fixtures.send.mock.calls.at(-1)![0].presentation?.locale).toBe("zh");
  await complete(receipt.intentId, undefined, "New-password-268!");
  expect(
    (await db.user.findUniqueOrThrow({ where: { email } })).emailLocale,
  ).toBe("zh");
  expect((await db.accountInvitation.findFirstOrThrow()).emailLocale).toBe(
    "zh",
  );
});

it("uses the recipient's current preference on a resend without replacing it with the signup page language", async () => {
  const { user } = await owner();
  await db.user.update({ where: { id: user.id }, data: { emailLocale: "zh" } });
  const receipt = await stageStudentSignupIntent(
    db,
    await answers(),
    randomUUID(),
    undefined,
    undefined,
    "en",
  );
  expect(fixtures.send.mock.calls.at(-1)![0].presentation?.locale).toBe("zh");
  await db.user.update({ where: { id: user.id }, data: { emailLocale: "en" } });
  await resendStudentSignupIntent(db, receipt.intentId, email);
  expect(fixtures.send.mock.calls.at(-1)![0].presentation?.locale).toBe("en");
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailLocale,
  ).toBe("en");
});
const credential = hashPasswordForTest(password);
const termId = "signup-intents-term";
const profile = { firstName: "Posted", lastName: "Identity", reviewed: true as const };
let requestNumber = 0;
const headers = () => new Headers({ "x-signup-client-ip": `192.0.2.${++requestNumber}` });
const anonymous = () => createCaller({ db, headers: headers(), session: null });

beforeEach(async () => {
  // This suite owns synthetic data only in the serial shipping-test database.
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  await resetTestDatabase(db);
  fixtures.send.mockReset().mockResolvedValue(undefined);
  fixtures.verifyCaptcha.mockReset().mockResolvedValue("accepted");
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  await db.term.create({ data: {
    id: termId, name: "Synthetic intake", schoolYear: "26-27", quarter: "Q1", active: true,
  } });
  await db.subject.createMany({ data: [
    { id: "math", name: "Mathematics" },
    { id: "science", name: "Science" },
    { id: "writing", name: "Writing" },
  ] });
  await db.timeSlot.createMany({ data: [
    { id: "monday", label: "Monday", dayOfWeek: 1, startMin: 960, endMin: 1020 },
    { id: "tuesday", label: "Tuesday", dayOfWeek: 2, startMin: 960, endMin: 1020 },
    { id: "wednesday", label: "Wednesday", dayOfWeek: 3, startMin: 960, endMin: 1020 },
  ] });
  await db.policyDocument.create({ data: {
    slug: "tutee-policy", locale: "en", title: "Synthetic policy", body: "Original policy evidence.",
  } });
});
afterEach(() => vi.unstubAllEnvs());
afterAll(() => db.$disconnect());

async function answers(overrides: Record<string, unknown> = {}) {
  const policy = await currentPolicy(db, "tutee-policy");
  const parsed = surveyInput.parse({
    expectedTermId: termId,
    englishName: "Original Request Name", email, preferredContact: "Original contact",
    firstChoiceId: "math", secondChoiceId: "science", slotIds: ["monday", "tuesday"],
    signatureName: "Original Signature", agreed: true, policyRevision: policy.revision,
    ...overrides,
  });
  return { ...parsed, expectedTermId: termId };
}

async function owner(options: { unfinished?: boolean; mfa?: boolean } = {}) {
  const tutor = await db.tutor.create({ data: {
    id: "existing-tutor", englishName: "Canonical Owner", username: "canonicalowner", status: "ACTIVE",
  } });
  const user = await db.user.create({
    data: {
      id: "owner", email, name: "Canonical Owner", username: "canonicalowner",
      role: "TUTOR", tutorId: tutor.id, twoFactorEnabled: options.mfa ?? false,
      emailVerifiedAt: options.unfinished ? null : new Date(),
      passwordHash: options.unfinished ? null : credential,
      mustChangePassword: true,
    },
    omit: { passwordHash: false },
  });
  return { user, tutor };
}

async function existing(options: { confirmed?: boolean; mfa?: boolean } = {}) {
  const { user: initial, tutor } = await owner({ mfa: options.mfa });
  const payload = await answers();
  const tutee = await db.tutee.create({ data: {
    id: "existing-tutee", englishName: "Canonical Owner", email,
    preferredContact: payload.preferredContact, firstChoiceId: "math", secondChoiceId: "science",
    intakeTermId: termId, signupSource: "SELF_SERVICE",
    availabilities: { create: [{ slotId: "monday" }, { slotId: "tuesday" }] },
  } });
  const user = await db.user.update({
    where: { id: initial.id },
    data: {
      studentId: tutee.id, tuteeMember: true,
    },
    omit: { passwordHash: false },
  });
  await db.studentProfileOwnership.create({ data: { tuteeId: tutee.id, userId: user.id } });
  const policy = await currentPolicy(db, "tutee-policy");
  const acceptance = await db.policyAcceptance.create({ data: {
    userId: user.id, slug: "tutee-policy", revision: policy.revision,
    snapshot: policy.documents, signature: "Original Signature",
  } });
  const row = await db.studentSurvey.create({ data: {
    id: "original-request", email, intakeTermId: termId, payload,
    policyRevision: policy.revision, policySnapshot: policy.documents,
    tuteeId: tutee.id, confirmedAt: options.confirmed === false ? null : new Date(),
    tokenHash: "a".repeat(64), expiresAt: new Date(Date.now() + 86400000),
    submittedAt: new Date("2026-10-01T00:00:00Z"),
    verificationDueAt: new Date(Date.now() + 3 * 86400000),
  } });
  return { user, tutor, tutee, row, payload, acceptance };
}

async function staged(input: Awaited<ReturnType<typeof answers>>, clientKey = randomUUID(), userId?: string, locale: "en" | "zh" = "en") {
  const receipt = await stageStudentSignupIntent(db, input, clientKey, userId, undefined, locale);
  const intent = await db.studentSignupIntent.findUniqueOrThrow({ where: { id: receipt.intentId } });
  return { receipt, intent, clientKey, input };
}

async function recoveryDraftFixture(closed = true) {
  const source = await existing();
  if (closed) {
    await db.tutee.update({
      where: { id: source.tutee.id },
      data: { status: "INACTIVE" },
    });
    await db.studentSurvey.update({
      where: { id: source.row.id },
      data: { state: "RECALLED", resolvedAt: new Date() },
    });
  }
  const identity = await participantIdentity(db, "TUTEE", source.tutee.id);
  const draft = await db.recoveryWorkflowDraft.create({
    data: {
      actionId: "synthetic-reviewed-recovery",
      sourceSurveyId: source.row.id,
      sourceTuteeId: source.tutee.id,
      ownerUserId: source.user.id,
      ownerBindingHash: recoveryHash(identity.binding),
      answers: recoveryJson(studentSignupLocalAnswers(source.payload)),
      createdAt: new Date(Date.now() - 1000),
    },
  });
  return {
    ...source,
    draft,
    reference: { draftId: draft.id, expectedVersion: draft.version },
  };
}

it.each(["version", "mailbox", "ownership", "existing-open"])(
  "draft adoption failure (%s) commits no signup intent and sends no mail",
  async (failure) => {
    const source = await recoveryDraftFixture(failure !== "existing-open");
    const payload = await answers(
      failure === "mailbox" ? { email: "unowned@example.test" } : {},
    );
    if (failure === "ownership")
      await db.studentProfileOwnership.delete({
        where: { tuteeId: source.tutee.id },
      });
    const reference = {
      ...source.reference,
      expectedVersion:
        failure === "version" ? 999 : source.reference.expectedVersion,
    };
    const before = await db.studentSurvey.count();
    await expect(
      stageStudentSignupIntent(
        db,
        payload,
        randomUUID(),
        source.user.id,
        reference,
      ),
    ).rejects.toThrow();
    expect(await db.studentSignupIntent.count()).toBe(0);
    expect(await db.studentSurvey.count()).toBe(before);
    expect(fixtures.send).not.toHaveBeenCalled();
    expect(
      (
        await db.recoveryWorkflowDraft.findUniqueOrThrow({
          where: { id: source.draft.id },
        })
      ).state,
    ).toBe("PENDING_OWNER_REVIEW");
  },
);

it("signup and draft adoption commit together while mailbox verification remains fresh", async () => {
  const source = await recoveryDraftFixture();
  const payload = await answers();
  const clientKey = randomUUID();
  const receipt = await stageStudentSignupIntent(
    db,
    payload,
    clientKey,
    source.user.id,
    source.reference,
  );
  const intent = await db.studentSignupIntent.findUniqueOrThrow({
    where: { id: receipt.intentId },
  });
  const survey = await db.studentSurvey.findUniqueOrThrow({
    where: { id: intent.surveyId },
  });
  expect(survey.id).not.toBe(source.row.id);
  expect(survey.confirmedAt).toBeNull();
  expect(intent.verifiedAt).toBeNull();
  expect(
    await db.recoveryWorkflowDraft.findUniqueOrThrow({
      where: { id: source.draft.id },
    }),
  ).toMatchObject({
    state: "CONSUMED",
    submittedSurveyId: survey.id,
    version: source.draft.version + 1,
  });
  const messages = fixtures.send.mock.calls.length;
  // Losing access to the draft after acceptance cannot hide or duplicate its
  // already accepted exact signup receipt.
  await db.studentProfileOwnership.delete({
    where: { tuteeId: source.tutee.id },
  });
  await expect(readRecoveryWorkflowDraft(db, { draftId: source.draft.id }, { id: source.user.id })).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(consumeRecoveryWorkflowDraft(db, { ...source.reference, surveyId: survey.id }, { id: source.user.id })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(
    await stageStudentSignupIntent(
      db,
      payload,
      clientKey,
      source.user.id,
      source.reference,
    ),
  ).toMatchObject({ intentId: intent.id });
  expect(fixtures.send).toHaveBeenCalledTimes(messages);
  expect(await db.studentSignupIntent.count()).toBe(1);
});

async function invitation(intentId: string) {
  const intent = await db.studentSignupIntent.findUniqueOrThrow({ where: { id: intentId } });
  // This is the real public exact-submission proof path, not a fixture verifiedAt write.
  const issued = await anonymous().accountInvitation.verifySurvey({
    email: intent.email,
    intentId,
    code: surveyEmailCode(intent.tokenHash, intent.emailCodeVersion),
  });
  if (!issued.proof) throw new Error("Expected verified displayed invitation proof");
  return { invitationId: issued.invitationId, proof: issued.proof };
}

async function complete(intentId: string, userId?: string, setupPassword?: string) {
  const invite = await invitation(intentId);
  const receipt = await redeemAccountInvitation(db, {
    ...profile, ...invite, ...(setupPassword ? { password: setupPassword } : {}),
  }, userId);
  return { invite, receipt };
}

/** Mailbox proof changes only its sticky evidence; later rejected review must
 * preserve that exact post-proof source, including the first timestamp. */
async function mailboxConfirmedSource(before: Awaited<ReturnType<typeof existing>>["row"]) {
  const current = await db.studentSurvey.findUniqueOrThrow({ where: { id: before.id } });
  expect(current).toEqual({
    ...before,
    publicSignupEmailConfirmedAt: before.publicSignupEmailConfirmedAt ?? (expect.any(Date) as Date),
  });
  expect(await db.studentSignupRevision.count()).toBe(0);
  return current;
}

async function unchangedSource(id: string, before: unknown) {
  expect(await db.studentSurvey.findUniqueOrThrow({ where: { id } })).toEqual(before);
  expect(await db.studentSignupRevision.count()).toBe(0);
}

it("requires a reviewed period for a fresh public submission", async () => {
  const input = { ...await answers(), expectedTermId: undefined };
  type Submission = Parameters<ReturnType<typeof anonymous>["tutee"]["submitSurvey"]>[0];
  await expect(anonymous().tutee.submitSurvey({ ...input, clientKey: randomUUID() } as unknown as Submission))
    .rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await db.studentSignupIntent.count()).toBe(0);
});

it("rejects an old-period draft after activation without reserving new demand", async () => {
  const input = await answers();
  await db.term.update({ where: { id: termId }, data: { active: false } });
  await db.term.create({ data: { id: "next-signup-term", name: "Next quarter", schoolYear: "26-27", quarter: "Q2", active: true } });
  await expect(stageStudentSignupIntent(db, input, randomUUID()))
    .rejects.toThrow("SIGNUP_PERIOD_CHANGED");
  expect(await db.studentSurvey.count()).toBe(0);
  expect(fixtures.send).not.toHaveBeenCalled();
});

it("recovers the exact accepted receipt after rollover without creating next-period demand", async () => {
  const input = await answers();
  const key = randomUUID();
  const receipt = await stageStudentSignupIntent(db, input, key);
  await db.term.update({ where: { id: termId }, data: { active: false } });
  await db.term.create({ data: { id: "next-signup-term", name: "Next quarter", schoolYear: "26-27", quarter: "Q2", active: true } });
  expect(await stageStudentSignupIntent(db, input, key)).toEqual(receipt);
  expect(await db.studentSurvey.count()).toBe(1);
  expect(fixtures.send).toHaveBeenCalledTimes(1);
});

it("keeps the management completion signal pending through mailbox verification and resend until account review", async () => {
  const accepted = await staged(await answers());
  const managed = async () => (await studentRequestRows(db)).find(row => row.id === accepted.intent.surveyId)!;
  expect((await managed()).confirmedAt).toBeNull();
  await invitation(accepted.intent.id);
  expect((await db.studentSignupIntent.findUniqueOrThrow({ where: { id: accepted.intent.id } })).verifiedAt).toBeInstanceOf(Date);
  expect((await managed()).confirmedAt).toBeNull();
  await resendStudentSignupIntent(db, accepted.intent.id, email);
  expect((await managed()).confirmedAt).toBeNull();
  await complete(accepted.intent.id, undefined, "New-password-533!");
  expect((await managed()).confirmedAt).toBeInstanceOf(Date);
  expect((await managed()).editedAt).toBeNull();
  expect(
    (
      await db.studentSurvey.findUniqueOrThrow({
        where: { id: accepted.intent.surveyId },
      })
    ).editedAt,
  ).toBeNull();
  expect((await managed()).submittedAt).toEqual(accepted.intent.receivedAt);
  // An unfinished replacement cannot remove an already confirmed request's status.
  const replacement = await staged(await answers());
  await db.studentSignupIntent.update({where:{id:replacement.intent.id},data:{expiresAt:new Date(0)}});
  const sent = fixtures.send.mock.calls.length;
  await expect(resendStudentSignupIntent(db, replacement.intent.id, email)).rejects.toMatchObject({ message: "INVITATION_INVALID" });
  expect(fixtures.send).toHaveBeenCalledTimes(sent);
  expect((await managed()).confirmedAt).toBeInstanceOf(Date);
});

it.each(["en", "zh"] as const)("emails both remaining signup steps in %s with a program-zone deadline and exact-intent recovery link", async (locale) => {
  await db.programSettings.upsert({where:{id:"program"},create:{id:"program",timeZone:"Asia/Shanghai"},update:{timeZone:"Asia/Shanghai"}});
  const accepted = await staged(await answers(), randomUUID(), undefined, locale);
  const message = fixtures.send.mock.lastCall![0];
  expect(message.presentation?.locale).toBe(locale);
  expect(message.subject).toBe(locale === "zh" ? "验证辅导报名邮箱" : "Verify Tutoring Signup");
  expect(message.text).toContain(locale === "zh" ? "报名尚未完成" : "signup is not complete");
  expect(message.text).toContain(locale === "zh" ? "登录或设置账号并确认申请" : "sign in or set up your account to confirm");
  expect(message.text).toContain(locale === "zh" ? "原本的排队顺序也会保留" : "original place in line is kept");
  expect(message.text).not.toContain(locale === "zh" ? "signup is not complete" : "报名尚未完成");
  expect(message.text).toContain("Asia/Shanghai");
  expect(message.text).not.toContain(accepted.intent.expiresAt.toISOString());
  expect(message.text).not.toContain("Your previous request");
  expect(message.presentation?.action?.url).toContain(`?intent=${accepted.intent.id}`);
  expect(message.presentation?.code).toBe(surveyEmailCode(accepted.intent.tokenHash, accepted.intent.emailCodeVersion));
});

it("preserves legacy intent codes and their remaining attempt until a delivered resend upgrades them", async () => {
  const accepted = await staged(await answers());
  expect(accepted.intent.emailCodeVersion).toBe(CURRENT_SURVEY_EMAIL_CODE_VERSION);
  expect(
    surveyEmailCode(accepted.intent.tokenHash, CURRENT_SURVEY_EMAIL_CODE_VERSION),
  ).toMatch(/^[0-9]{6}$/);
  // Outstanding v1 (4-digit) and v0 (legacy) codes remain accepted until upgraded by resend.
  await db.studentSignupIntent.update({
    where: { id: accepted.intent.id },
    data: { emailCodeVersion: 1, attempts: 4 },
  });
  const legacyV1 = surveyEmailCode(accepted.intent.tokenHash, 1);
  expect(legacyV1).toMatch(/^[0-9]{4}$/);
  expect(
    (await verifyStudentSignupIntent(db, accepted.intent.id, email, legacyV1))
      .intent.id,
  ).toBe(accepted.intent.id);
  await db.studentSignupIntent.update({
    where: { id: accepted.intent.id },
    data: { emailCodeVersion: 0, attempts: 5 },
  });
  const legacy = surveyEmailCode(accepted.intent.tokenHash, 0);
  expect(
    (await verifyStudentSignupIntent(db, accepted.intent.id, email, legacy))
      .intent.id,
  ).toBe(accepted.intent.id);
  fixtures.send.mockRejectedValueOnce(new Error("Synthetic resend failure"));
  expect(
    await resendStudentSignupIntent(db, accepted.intent.id, email),
  ).toEqual({ emailSent: false });
  expect(
    (await verifyStudentSignupIntent(db, accepted.intent.id, email, legacy))
      .intent.id,
  ).toBe(accepted.intent.id);
  expect(
    await resendStudentSignupIntent(db, accepted.intent.id, email),
  ).toEqual({ emailSent: true });
  const updated = await db.studentSignupIntent.findUniqueOrThrow({
    where: { id: accepted.intent.id },
  });
  expect(updated.emailCodeVersion).toBe(CURRENT_SURVEY_EMAIL_CODE_VERSION);
  await expect(
    verifyStudentSignupIntent(db, updated.id, email, legacy),
  ).rejects.toThrow();
  expect(
    (
      await verifyStudentSignupIntent(
        db,
        updated.id,
        email,
        surveyEmailCode(updated.tokenHash, CURRENT_SURVEY_EMAIL_CODE_VERSION),
      )
    ).intent.id,
  ).toBe(updated.id);
});

it("rejects public submissions without an explicit retry key before reserving demand or sending mail", async () => {
  const payload = await answers();
  // Deliberately malformed wire data reaches the real Zod boundary despite static API types.
  type Submission = Parameters<ReturnType<typeof anonymous>["tutee"]["submitSurvey"]>[0];
  await expect(anonymous().tutee.submitSurvey(payload as Submission)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(anonymous().tutee.requestSignup(payload as Submission)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await db.studentSurvey.count()).toBe(0);
  expect(await db.studentSignupIntent.count()).toBe(0);
  expect(fixtures.send).not.toHaveBeenCalled();
});

it("refuses a definitive missing receipt while that key's real pre-stage admission is in flight", async () => {
  const input = await answers();
  const key = randomUUID();
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const enteredSignal = new Promise<void>((resolve) => { entered = resolve; });
  const holding = withSignupLease(db, studentSignupAdmissionLane(key), async () => {
    entered();
    await gate;
  }, 1);
  await Promise.race([enteredSignal, holding]);
  try {
    await expect(recoverStudentSignupIntent(db, input, key)).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS", message: "SIGNUP_RETRY",
    });
    expect(await db.studentSignupIntent.count()).toBe(0);
    expect(fixtures.send).not.toHaveBeenCalled();
  } finally {
    release();
    await holding;
  }
  expect(await recoverStudentSignupIntent(db, input, key)).toBeNull();
});

it("stages anonymously without exposing or changing the live answers, priority, deadline or original mailbox challenge", async () => {
  const { row, payload } = await existing({ confirmed: false });
  const originalCode = surveyEmailCode(row.tokenHash, row.emailCodeVersion);
  const first = await staged({
    ...payload,
    preferredContact: "Untrusted replacement",
  });
  const second = await staged({
    ...payload,
    preferredContact: "Independent replacement",
  });
  expect(first.intent.id).not.toBe(second.intent.id);
  expect(first.intent.tokenHash).not.toBe(second.intent.tokenHash);
  expect(first.receipt).toEqual({ ok: true, emailSent: true, intentId: first.intent.id });
  await unchangedSource(row.id, row);
  await expect(verifySurveyEmail(db, email, originalCode)).resolves.toMatchObject({ id: row.id });
  expect(await db.studentSurvey.count()).toBe(1);
  expect(await db.user.count()).toBe(1);
  expect(fixtures.send).toHaveBeenCalledTimes(2);
});

it("reuses a normalized existing tutor mailbox only after existing sign-in/MFA and preserves credentials and tutor membership", async () => {
  const { user, tutor } = await owner({ mfa: true });
  // Account creation has already advanced the tutor's current-owner fence.
  const tutorBeforeConfirmation = await db.tutor.findUniqueOrThrow({ where: { id: tutor.id } });
  const input = await answers({ email: "  OWNER@EXAMPLE.TEST  ", englishName: "Posted different name" });
  const accepted = await anonymous().tutee.submitSurvey({ ...input, clientKey: randomUUID() });
  const invite = await invitation(accepted.intentId);
  expect(await anonymous().accountInvitation.review(invite)).toMatchObject({
    existing: true, requiresSignIn: true, mfaRequired: true,
  });
  expect(await consumeInvitationLogin(invite.invitationId, invite.proof)).toBeNull();
  await expect(redeemAccountInvitation(db, { ...profile, ...invite })).rejects.toMatchObject({
    code: "UNAUTHORIZED", message: "INVITATION_SIGN_IN_REQUIRED",
  });
  expect(await db.tutee.count()).toBe(0);
  await redeemAccountInvitation(db, { ...profile, ...invite, password: "Posted-password-999!" }, user.id);
  expect(await db.user.count()).toBe(1);
  const confirmedUser = await db.user.findUniqueOrThrow({ where: { id: user.id }, omit: { passwordHash: false } });
  expect(confirmedUser).toMatchObject({
    email, name: user.name, username: user.username, passwordHash: user.passwordHash,
    mustChangePassword: true, twoFactorEnabled: true, role: user.role,
    sessionVersion: user.sessionVersion,
    tutorId: tutor.id, tuteeMember: true,
  });
  const person = await db.person.findUniqueOrThrow({ where: { primaryUserId: user.id } });
  const tutee = await db.tutee.findFirstOrThrow({ where: { user: { id: user.id } } });
  expect(person).toMatchObject({ primaryUserId: user.id, resolutionState: "GROUPED", mergedIntoId: null });
  expect(confirmedUser).toMatchObject({ personId: person.id, studentId: tutee.id });
  expect(tutee.personId).toBe(person.id);
  expect(await db.person.findMany({ where: { mergedIntoId: null } })).toEqual([person]);
  // Materialization first creates an accountless source. Ownership then retains
  // that directory row as an empty redirect to the account's canonical group.
  expect(await db.person.findMany({
    where: { mergedIntoId: { not: null } },
    include: { _count: { select: { users: true, tutors: true, tutees: true } } },
  })).toEqual([expect.objectContaining({
    primaryUserId: null, mergedIntoId: person.id, resolutionState: "GROUPED",
    _count: { users: 0, tutors: 0, tutees: 0 },
  })]);
  expect(await db.studentProfileOwnership.findUniqueOrThrow({ where: { tuteeId: tutee.id } }))
    .toMatchObject({ userId: user.id, revision: 1 });
  // First tutee confirmation creates canonical directory metadata and runs the
  // profile mirror. Assert both separately so no original tutor business field
  // is excluded from the unchanged-record comparison.
  const { updatedAt: originalTimestamp, personId: originalPersonId, historyIdentityRevision: originalIdentityRevision, ...originalTutor } = tutorBeforeConfirmation;
  const { updatedAt: mirroredTimestamp, personId: mirroredPersonId, historyIdentityRevision: mirroredIdentityRevision, ...mirroredTutor } = await db.tutor.findUniqueOrThrow({ where: { id: tutor.id } });
  expect(originalPersonId).toBeNull();
  expect(mirroredPersonId).toBe(person.id);
  expect(mirroredIdentityRevision).toBe(originalIdentityRevision + 1);
  expect(mirroredTutor).toEqual(originalTutor);
  expect(mirroredTimestamp.getTime()).toBeGreaterThanOrEqual(originalTimestamp.getTime());
});

it("requires the exact source mailbox code and explicit owner authentication before overwriting a known request", async () => {
  const { row, payload } = await existing();
  const { intent } = await staged({
    ...payload,
    preferredContact: "Replacement",
  });
  await expect(
    anonymous().accountInvitation.verifySurvey({
      intentId: intent.id,
      email,
      code: surveyEmailCode(row.tokenHash, row.emailCodeVersion),
    }),
  ).rejects.toMatchObject({ message: "INVITATION_INVALID" });
  await unchangedSource(row.id, row);
  const invite = await invitation(intent.id);
  const confirmedSource = await mailboxConfirmedSource(row);
  await db.user.create({ data: { id: "other", email: "other@example.test", name: "Other" } });
  await expect(redeemAccountInvitation(db, { ...profile, ...invite }, "other")).rejects.toMatchObject({
    code: "UNAUTHORIZED",
  });
  await unchangedSource(row.id, confirmedSource);
});

it("rejects a mailbox proof in the read-query input and accepts verified review through the POST mutation", async () => {
  const { payload } = await existing();
  const accepted = await staged(payload);
  const invite = await invitation(accepted.intent.id);
  // A malformed legacy GET payload must not put the browser's private proof in a URL.
  await expect(anonymous().accountInvitation.inspect(invite)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(anonymous().accountInvitation.review(invite)).resolves.toMatchObject({ existing: true, email });
});

it("records deliberate identical submissions as new consent revisions while exact completion retry is one write", async () => {
  const { user, row, payload, acceptance } = await existing();
  const first = await staged({ ...payload, preferredContact: "New contact", signatureName: "First New Signature" });
  const completed = await complete(first.intent.id, user.id);
  const beforeRetry = await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } });
  expect(beforeRetry.editedAt).toBeInstanceOf(Date);
  const notificationCount = await db.notification.count();
  await expect(redeemAccountInvitation(db, { ...profile, ...completed.invite }, user.id)).resolves.toEqual(completed.receipt);
  expect(await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } })).toEqual(beforeRetry);
  expect(await db.studentSignupRevision.count()).toBe(1);
  const second = await staged(first.input);
  await complete(second.intent.id, user.id);
  const revisions = await db.studentSignupRevision.findMany({ where: { surveyId: row.id }, orderBy: { version: "asc" } });
  expect(revisions.map(({ version, expectedVersion }) => ({ version, expectedVersion }))).toEqual([
    { version: 1, expectedVersion: 0 }, { version: 2, expectedVersion: 1 },
  ]);
  expect(revisions.map(({ answers: snapshot }) => snapshot)).toEqual([
    studentSignupLocalAnswers(first.input), studentSignupLocalAnswers(first.input),
  ]);
  expect(revisions[0]).toMatchObject({
    signatureName: "First New Signature",
    policyAcceptedAt: first.intent.receivedAt,
  });
  expect(revisions[1]).toMatchObject({
    signatureName: "First New Signature",
    policyAcceptedAt: second.intent.receivedAt,
  });
  expect(
    await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } }),
  ).toMatchObject({
    payload: row.payload,
    submittedAt: row.submittedAt,
    tokenHash: row.tokenHash,
    policyRevision: row.policyRevision,
    policySnapshot: row.policySnapshot,
    verificationDueAt: row.verificationDueAt,
    editedAt: beforeRetry.editedAt,
    currentVersion: 2,
  });
  expect(
    await db.policyAcceptance.findUniqueOrThrow({
      where: { id: acceptance.id },
    }),
  ).toEqual(acceptance);
  expect(await db.notification.count()).toBe(notificationCount);
});

it("archives each changed answer snapshot exactly and retains assignment and session evidence", async () => {
  const { user, tutor, tutee, row, payload } = await existing();
  const pairing = await db.pairing.create({ data: {
    id: "existing-pairing", tutorId: tutor.id, termId, subject: "Mathematics",
    dayOfWeek: 1, startMin: 960, endMin: 1020,
    tutees: { create: { tuteeId: tutee.id } },
  } });
  const session = await db.session.create({ data: {
    id: "existing-session", pairingId: pairing.id, tutorId: tutor.id, date: new Date("2026-10-02T00:00:00Z"),
    startMin: 960, endMin: 1020, month: "2026-10", schoolYear: "26-27", quarter: "Q1",
    durationMin: 60, shFactor: 1, shCount: 1, tutees: { create: { tuteeId: tutee.id } },
  } });
  const join = await db.pairingTutee.findMany();
  const attendance = await db.sessionTutee.findMany();
  const first = await staged({ ...payload, phone: "first", preferredContact: "First", slotIds: ["tuesday", "wednesday"] });
  await complete(first.intent.id, user.id);
  const second = await staged({ ...payload, phone: "second", preferredContact: "Second", secondChoiceId: "writing" });
  await complete(second.intent.id, user.id);
  const revisions = await db.studentSignupRevision.findMany({ where: { surveyId: row.id }, orderBy: { version: "asc" } });
  expect(revisions.map((revision) => revision.answers)).toEqual([
    studentSignupLocalAnswers(first.input), studentSignupLocalAnswers(second.input),
  ]);
  expect(await db.user.findUniqueOrThrow({ where: { id: user.id }, omit: { passwordHash: false } })).toEqual(user);
  expect(await db.pairing.findUniqueOrThrow({ where: { id: pairing.id } })).toEqual(pairing);
  expect(await db.session.findUniqueOrThrow({ where: { id: session.id } })).toEqual(session);
  expect(await db.pairingTutee.findMany()).toEqual(join);
  expect(await db.sessionTutee.findMany()).toEqual(attendance);
});

it("records newly explicit policy consent separately from the original request and its original signature", async () => {
  const { user, row, acceptance } = await existing();
  await db.policyDocument.update({
    where: { slug_locale: { slug: "tutee-policy", locale: "en" } },
    data: { body: "A newly published policy, explicitly read for this submission.", version: "2" },
  });
  const input = await answers({ signatureName: "New Policy Signature", preferredContact: "New policy submission" });
  const accepted = await staged(input);
  await complete(accepted.intent.id, user.id);
  const policy = await currentPolicy(db, "tutee-policy");
  expect(input.policyRevision).not.toBe(row.policyRevision);
  expect(await db.policyAcceptance.findUniqueOrThrow({ where: {
    userId_slug_revision: { userId: user.id, slug: "tutee-policy", revision: input.policyRevision },
  } })).toMatchObject({
    snapshot: policy.documents, signature: input.signatureName, acceptedAt: accepted.intent.receivedAt,
  });
  expect(await db.policyAcceptance.findUniqueOrThrow({ where: { id: acceptance.id } })).toEqual(acceptance);
  expect(await db.studentSignupRevision.findFirstOrThrow()).toMatchObject({
    policyRevision: policy.revision, policySnapshot: policy.documents,
    signatureName: input.signatureName, policyAcceptedAt: accepted.intent.receivedAt,
  });
  expect(await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
    payload: row.payload, policyRevision: row.policyRevision, policySnapshot: row.policySnapshot,
    submittedAt: row.submittedAt,
  });
});

it("recovers only the exact bound key/answers before fresh CAPTCHA/mail admission, even after completion", async () => {
  const { user, payload } = await existing();
  await db.programSettings.create({ data: { id: "program", captchaEnabled: true } });
  const network = headers();
  const grant = await verifySignupCaptcha(db, network, {
    action: "tutee.submit", email,
    proof: JSON.stringify({ sceneId: "tutee-scene", certifyId: randomUUID(), deviceToken: "fixture", data: "fixture" }),
  });
  const caller = createCaller({ db, headers: network, session: null });
  const input = { ...payload, clientKey: randomUUID(), captchaGrant: grant.grant! };
  const receipt = await caller.tutee.submitSurvey(input);
  expect(await db.captchaGrant.count()).toBe(0);
  expect(await caller.tutee.submitSurvey({ ...input, captchaGrant: undefined })).toEqual(receipt);
  await expect(caller.tutee.submitSurvey({ ...input, preferredContact: "Changed retry", captchaGrant: undefined })).rejects.toMatchObject({
    code: "CONFLICT", message: "SIGNUP_RETRY_CHANGED",
  });
  await expect(caller.tutee.submitSurvey({ ...input, clientKey: randomUUID(), captchaGrant: undefined })).rejects.toMatchObject({
    message: "CAPTCHA_REQUIRED",
  });
  await complete(receipt.intentId, user.id);
  expect(await caller.tutee.signupReceipt({ clientKey: input.clientKey, answers: payload })).toEqual(receipt);
  expect(await caller.tutee.submitSurvey({ ...input, captchaGrant: undefined })).toEqual(receipt);
  expect(await db.studentSignupIntent.count()).toBe(1);
  expect(await db.studentSignupRevision.count()).toBe(1);
  expect(fixtures.verifyCaptcha).toHaveBeenCalledTimes(1);
  expect(fixtures.send).toHaveBeenCalledTimes(1);
});

it("binds a signed-in acknowledgement to its submitting account without granting record access", async () => {
  const { payload } = await existing();
  const accepted = await staged(payload, randomUUID(), "owner");
  await expect(recoverStudentSignupIntent(db, payload, accepted.clientKey)).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(recoverStudentSignupIntent(db, payload, accepted.clientKey, "other")).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await recoverStudentSignupIntent(db, payload, accepted.clientKey, "owner")).toEqual(accepted.receipt);
});

it("serializes concurrent independent submissions to one source and rejects the losing stale completion", async () => {
  const { user, payload } = await existing();
  const [first, second] = await Promise.all([
    staged({ ...payload, preferredContact: "Concurrent first" }),
    staged({ ...payload, preferredContact: "Concurrent second" }),
  ]);
  expect(first.intent.surveyId).toBe(second.intent.surveyId);
  expect(first.intent.expectedVersion).toBe(second.intent.expectedVersion);
  const invitations = await Promise.all([invitation(first.intent.id), invitation(second.intent.id)]);
  const result = await Promise.allSettled(invitations.map((invite) => redeemAccountInvitation(db, { ...profile, ...invite }, user.id)));
  expect(result.filter((value) => value.status === "fulfilled")).toHaveLength(1);
  const failure = result.find((value) => value.status === "rejected");
  expect(failure?.status === "rejected" ? failure.reason : null).toMatchObject({ code: "CONFLICT", message: "SIGNUP_INTENT_STALE" });
  expect(await db.studentSurvey.count()).toBe(1);
  expect(await db.studentSignupRevision.count()).toBe(1);
  expect(await db.studentSignupIntent.count({ where: { completedAt: { not: null } } })).toBe(1);
});

it("deduplicates concurrent exact transport retries to one intent and one challenge delivery", async () => {
  const payload = await answers();
  const key = randomUUID();
  const receipts = await Promise.all([
    stageStudentSignupIntent(db, payload, key), stageStudentSignupIntent(db, payload, key),
  ]);
  expect(receipts[0]?.intentId).toBe(receipts[1]?.intentId);
  expect(await db.studentSurvey.count()).toBe(1);
  expect(await db.studentSignupIntent.count()).toBe(1);
  expect(fixtures.send).toHaveBeenCalledTimes(1);
});

it.each(["session", "alias", "ownership"] as const)("refuses completion after %s binding changes", async (change) => {
  const { user, row, payload, tutee } = await existing();
  const alias = "verified-alias@example.test";
  if (change === "alias") await db.accountEmail.create({ data: { email: alias, userId: user.id, verifiedAt: new Date() } });
  const accepted = await staged({ ...payload, email: change === "alias" ? alias : email });
  const invite = await invitation(accepted.intent.id);
  const confirmedSource = await mailboxConfirmedSource(row);
  if (change === "session") {
    // PostgreSQL owns credential generations and discards manual version changes.
    // Rotate the actual password so the previously issued mailbox proof is stale.
    const rotated = await db.user.update({ where: { id: user.id }, data: { passwordHash: hashPasswordForTest("Rotated-password-999!") } });
    expect(rotated.sessionVersion).toBe(user.sessionVersion + 1);
  }
  if (change === "alias") await db.accountEmail.delete({ where: { email: alias } });
  if (change === "ownership") {
    await db.user.create({ data: { id: "new-owner", email: "new-owner@example.test", name: "New Owner" } });
    await db.user.update({ where: { id: user.id }, data: { studentId: null } });
    await db.studentProfileOwnership.update({ where: { tuteeId: tutee.id }, data: { userId: "new-owner" } });
  }
  await expect(redeemAccountInvitation(db, { ...profile, ...invite }, user.id)).rejects.toBeDefined();
  await unchangedSource(row.id, confirmedSource);
  expect((await db.accountInvitation.findUniqueOrThrow({ where: { id: invite.invitationId } })).completedAt).toBeNull();
});

it("uses a verified alias to replace its owner's current request without proving or changing the primary mailbox", async () => {
  const { user, row, payload } = await existing();
  await db.user.update({ where: { id: user.id }, data: { emailVerifiedAt: null } });
  const alias = "secondary@example.test";
  await db.accountEmail.create({ data: { email: alias, userId: user.id, verifiedAt: new Date() } });
  const accepted = await staged({ ...payload, email: alias, preferredContact: "Alias replacement" });
  expect(accepted.intent.surveyId).toBe(row.id);
  await complete(accepted.intent.id, user.id);
  expect(await db.user.count()).toBe(1);
  expect(await db.user.findUniqueOrThrow({ where: { id: user.id }, omit: { passwordHash: false } })).toMatchObject({
    email, emailVerifiedAt: null, passwordHash: user.passwordHash,
  });
  expect(await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
    email, submittedAt: row.submittedAt, currentPayload: { preferredContact: "Alias replacement" },
  });
});

it("stages pending primary and verified-alias submissions on one account's single source before any tutee ownership exists", async () => {
  const { user } = await owner();
  await db.user.update({ where: { id: user.id }, data: { emailVerifiedAt: null } });
  const alias = "pending-secondary@example.test";
  await db.accountEmail.create({ data: { email: alias, userId: user.id, verifiedAt: new Date() } });
  const primary = await staged(await answers());
  const firstSource = await db.studentSurvey.findUniqueOrThrow({ where: { id: primary.intent.surveyId } });
  const secondary = await staged(await answers({ email: alias, preferredContact: "Alias request answers" }));
  expect(primary.intent.id).not.toBe(secondary.intent.id);
  expect(secondary.intent.surveyId).toBe(primary.intent.surveyId);
  expect(await db.studentSurvey.count()).toBe(1);
  expect(await db.tutee.count()).toBe(0);
  expect(await db.studentProfileOwnership.count()).toBe(0);
  expect(await db.user.findUniqueOrThrow({ where: { id: user.id } })).toMatchObject({ studentId: null, emailVerifiedAt: null });
  expect(await db.studentSurvey.findUniqueOrThrow({ where: { id: firstSource.id } })).toEqual(firstSource);
  await complete(secondary.intent.id, user.id);
  expect(await db.user.count()).toBe(1);
  expect(await db.user.findUniqueOrThrow({ where: { id: user.id } })).toMatchObject({ email, emailVerifiedAt: null, tuteeMember: true });
  expect(await db.studentProfileOwnership.count({ where: { userId: user.id } })).toBe(1);
  expect(await db.studentSurvey.findUniqueOrThrow({ where: { id: firstSource.id } })).toMatchObject({
    email, submittedAt: firstSource.submittedAt, payload: firstSource.payload,
    currentPayload: { preferredContact: "Alias request answers" }, currentVersion: 1,
  });
});

it.each([false, true])("safely completes %s unfinished-account setup without an email-driven duplicate identity", async (unfinished) => {
  const existingOwner = unfinished ? await owner({ unfinished: true }) : null;
  const accepted = await staged(await answers());
  expect(await db.user.count()).toBe(unfinished ? 1 : 0);
  const invite = await invitation(accepted.intent.id);
  await expect(redeemAccountInvitation(db, { ...profile, ...invite })).rejects.toMatchObject({
    code: "BAD_REQUEST", message: "INVITATION_PASSWORD_REQUIRED",
  });
  await redeemAccountInvitation(db, { ...profile, ...invite, password: "New-password-268!" });
  const user = await db.user.findFirstOrThrow({ where: { email }, omit: { passwordHash: false } });
  expect(await db.user.count()).toBe(1);
  expect(user.tuteeMember).toBe(true);
  expect(verifyPassword("New-password-268!", user.passwordHash!)).toBe(true);
  if (existingOwner) expect(user).toMatchObject({ id: existingOwner.user.id, tutorId: existingOwner.tutor.id, name: existingOwner.user.name });
  const confirmed = await db.studentSurvey.findUniqueOrThrow({ where: { id: accepted.intent.surveyId } });
  expect(confirmed).toMatchObject({ submittedAt: accepted.intent.receivedAt, currentVersion: 1 });
  expect(confirmed.confirmedAt).toBeInstanceOf(Date);
  expect(await db.studentSignupRevision.count()).toBe(1);
});

it("refuses an established account that appears after invitation issuance instead of combining or replacing its credentials", async () => {
  const accepted = await staged(await answers());
  const invite = await invitation(accepted.intent.id);
  const { user } = await owner();
  await expect(redeemAccountInvitation(db, { ...profile, ...invite, password: "Posted-password-999!" }, user.id)).rejects.toBeDefined();
  expect(await db.user.findUniqueOrThrow({ where: { id: user.id }, omit: { passwordHash: false } })).toEqual(user);
  expect(await db.studentSignupRevision.count()).toBe(0);
  expect(await db.tutee.count()).toBe(0);
});

it("accepts fresh exact-intent proof after the original link expires without extending its assignment verification deadline", async () => {
  const { user, row, payload } = await existing({ confirmed: false });
  await db.studentSurvey.update({ where: { id: row.id }, data: { expiresAt: new Date(0) } });
  const accepted = await staged({ ...payload, preferredContact: "Fresh proven contact" });
  expect(accepted.intent.expiresAt.getTime()).toBeLessThanOrEqual(row.verificationDueAt!.getTime());
  await complete(accepted.intent.id, user.id);
  const confirmed = await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } });
  expect(confirmed).toMatchObject({
    tokenHash: row.tokenHash, expiresAt: new Date(0), submittedAt: row.submittedAt,
    verificationDueAt: row.verificationDueAt,
  });
  expect(confirmed.confirmedAt).toBeInstanceOf(Date);
});

it("gives a confirmed request with a past verificationDueAt a fresh 24-hour code expiry instead of emitting an already-expired code", async () => {
  const { user, row, payload } = await existing({ confirmed: true });
  const pastVerificationDueAt = new Date(Date.now() - 86400000 - 20 * 60_000);
  await db.studentSurvey.update({
    where: { id: row.id },
    data: { verificationDueAt: pastVerificationDueAt },
  });

  const accepted = await staged({
    ...payload,
    preferredContact: "Updated contact after past verificationDueAt",
  });
  expect(+accepted.intent.expiresAt).toBe(
    +accepted.intent.receivedAt + STUDENT_SIGNUP_INTENT_TTL_MS,
  );
  expect(+accepted.intent.expiresAt).toBeGreaterThan(Date.now());

  const message = fixtures.send.mock.calls.at(-1)![0];
  const timeZone = await getProgramTimeZone(db);
  expect(message.text).toContain(
    emailDeadline(
      { at: accepted.intent.expiresAt, timeZone },
      { en: "Code expires", zh: "验证码有效期至" },
      "en",
    ),
  );
  expect(message.text).not.toContain(
    emailDeadline(
      { at: pastVerificationDueAt, timeZone },
      { en: "Code expires", zh: "验证码有效期至" },
      "en",
    ),
  );

  await complete(accepted.intent.id, user.id);
  const updated = await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } });
  expect(updated.confirmedAt).toEqual(row.confirmedAt);
  expect(updated.verificationDueAt).toEqual(pastVerificationDueAt);
  expect((updated.currentPayload as Record<string, unknown>).preferredContact).toBe(
    "Updated contact after past verificationDueAt",
  );
});

it("preserves accepted demand on delivery failure; exact response recovery never resends and send-only retry creates no revision", async () => {
  const { row, payload } = await existing({ confirmed: false });
  fixtures.send.mockRejectedValueOnce(new Error("Synthetic delivery failure"));
  const accepted = await staged(payload);
  expect(accepted.receipt.emailSent).toBe(false);
  const intentBefore = accepted.intent;
  expect(await recoverStudentSignupIntent(db, payload, accepted.clientKey)).toEqual(accepted.receipt);
  expect(fixtures.send).toHaveBeenCalledTimes(1);
  fixtures.send.mockRejectedValueOnce(new Error("Synthetic resend failure"));
  expect(await resendStudentSignupIntent(db, accepted.intent.id, email)).toEqual({ emailSent: false });
  expect(await db.studentSignupIntent.findUniqueOrThrow({ where: { id: accepted.intent.id } })).toEqual(intentBefore);
  expect(await resendStudentSignupIntent(db, accepted.intent.id, email)).toEqual({ emailSent: true });
  const after = await db.studentSignupIntent.findUniqueOrThrow({ where: { id: accepted.intent.id } });
  expect(after.tokenHash).not.toBe(intentBefore.tokenHash);
  expect(after.expiresAt).toEqual(intentBefore.expiresAt);
  expect(await recoverStudentSignupIntent(db, payload, accepted.clientKey)).toEqual({ ...accepted.receipt, emailSent: true });
  await unchangedSource(row.id, row);
});

it("successful send-only retry invalidates only that intent's older review proof; a failed send keeps it usable", async () => {
  const { user, row, payload } = await existing();
  const accepted = await staged(payload);
  const invite = await invitation(accepted.intent.id);
  const confirmedSource = await mailboxConfirmedSource(row);
  fixtures.send.mockRejectedValueOnce(new Error("Synthetic resend failure"));
  await resendStudentSignupIntent(db, accepted.intent.id, email);
  expect(await anonymous().accountInvitation.review(invite)).toMatchObject({ existing: true });
  await resendStudentSignupIntent(db, accepted.intent.id, email);
  await expect(redeemAccountInvitation(db, { ...profile, ...invite }, user.id)).rejects.toMatchObject({
    message: "INVITATION_INVALID",
  });
  await unchangedSource(row.id, confirmedSource);
  await complete(accepted.intent.id, user.id);
  expect(await db.studentSignupRevision.count()).toBe(1);
});

it("retains already explicit stage-time policy consent and requires separate acceptance of a policy published afterward", async () => {
  const { user, row, payload, acceptance } = await existing();
  const accepted = await staged({ ...payload, signatureName: "Stage-time Signature" });
  const invite = await invitation(accepted.intent.id);
  await db.policyDocument.update({
    where: { slug_locale: { slug: "tutee-policy", locale: "en" } },
    data: { body: "Published after this person's signed submission.", version: "2" },
  });
  const latest = await currentPolicy(db, "tutee-policy");
  await redeemAccountInvitation(db, { ...profile, ...invite }, user.id);
  expect(await db.studentSignupRevision.findFirstOrThrow()).toMatchObject({
    policyRevision: accepted.input.policyRevision, policySnapshot: accepted.intent.policySnapshot,
    signatureName: "Stage-time Signature", policyAcceptedAt: accepted.intent.receivedAt,
  });
  expect(await db.policyAcceptance.count({ where: { userId: user.id, revision: latest.revision } })).toBe(0);
  await expect(requirePolicy(db, user.id, "tutee-policy")).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(await db.policyAcceptance.findUniqueOrThrow({ where: { id: acceptance.id } })).toEqual(acceptance);
  expect(await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
    payload: row.payload, policyRevision: row.policyRevision, policySnapshot: row.policySnapshot,
    submittedAt: row.submittedAt, currentVersion: 1,
  });
});

it.each(["required-field", "subject", "slot", "grade"] as const)("rechecks changed %s requirements at final review and rolls back both receipts", async (change) => {
  const { user, row, payload } = await existing();
  const accepted = await staged(change === "grade" ? { ...payload, gradeLevel: "11" } : payload);
  const invite = await invitation(accepted.intent.id);
  const confirmedSource = await mailboxConfirmedSource(row);
  if (change === "required-field") await db.programSettings.create({ data: { id: "program", signupFields: { tutee: { phone: "required" } } } });
  if (change === "subject") await db.subject.update({ where: { id: "science" }, data: { active: false } });
  if (change === "slot") await db.timeSlot.update({ where: { id: "monday" }, data: { active: false } });
  if (change === "grade") {
    await db.programSettings.create({ data: { id: "program", offeredGrades: [10] } });
  }
  await expect(redeemAccountInvitation(db, { ...profile, ...invite }, user.id)).rejects.toBeDefined();
  await unchangedSource(row.id, confirmedSource);
  expect((await db.studentSignupIntent.findUniqueOrThrow({ where: { id: accepted.intent.id } })).completedAt).toBeNull();
  expect((await db.accountInvitation.findUniqueOrThrow({ where: { id: invite.invitationId } })).completedAt).toBeNull();
});

it.each(["suspension", "departure", "quarter-block", "rollover", "terminal", "deadline"] as const)("rechecks %s at completion rather than relying on staging", async (change) => {
  const { user, row, payload } = await existing({ confirmed: change !== "deadline" });
  const accepted = await staged(payload);
  const invite = await invitation(accepted.intent.id);
  if (change === "suspension") await db.user.update({ where: { id: user.id }, data: { suspendedAt: new Date() } });
  if (change === "departure") await db.schoolDeparture.create({ data: { userId: user.id, reason: "GRADUATED", source: "HEAD" } });
  if (change === "quarter-block") await db.studentQuarterBlock.create({ data: { email, userId: user.id, surveyId: row.id, intakeTermId: termId } });
  if (change === "rollover") await db.term.update({ where: { id: termId }, data: { active: false } });
  if (change === "terminal") await db.studentSurvey.update({ where: { id: row.id }, data: { state: "ABORTED" } });
  if (change === "deadline") await db.studentSurvey.update({ where: { id: row.id }, data: { verificationDueAt: new Date(0) } });
  const current = await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } });
  await expect(redeemAccountInvitation(db, { ...profile, ...invite }, user.id)).rejects.toBeDefined();
  await unchangedSource(row.id, current);
});

it("preserves a hidden inactive assigned second choice in accepted intent answers and the current projection", async () => {
  const { user, tutor, tutee, payload, row } = await existing();
  await db.pairing.create({ data: {
    tutorId: tutor.id, termId, subject: "Science", tutees: { create: { tuteeId: tutee.id } },
    dayOfWeek: 1, startMin: 960, endMin: 1020,
  } });
  await db.subject.update({ where: { id: "science" }, data: { active: false } });
  await db.programSettings.create({ data: { id: "program", signupFields: { tutee: { secondSubject: "hidden" } } } });
  const accepted = await staged({ ...payload, preferredContact: "Edited other answer" }, randomUUID(), user.id);
  expect(accepted.intent.payload).toMatchObject({ secondChoiceId: "science" });
  await complete(accepted.intent.id, user.id);
  expect((await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } })).currentPayload).toMatchObject({ secondChoiceId: "science" });
  expect(await db.tutee.findUniqueOrThrow({ where: { id: tutee.id } })).toMatchObject({ secondChoiceId: "science" });
  expect((await db.studentSignupRevision.findFirstOrThrow()).answers).toMatchObject({ secondChoiceId: "science" });
});

it("rechecks a newly assigned subject and fails closed on an unresolved legacy assignment", async () => {
  const { user, tutor, tutee, row, payload } = await existing();
  const accepted = await staged({ ...payload, secondChoiceId: "writing" });
  const invite = await invitation(accepted.intent.id);
  const confirmedSource = await mailboxConfirmedSource(row);
  const pairing = await db.pairing.create({
    data: {
      tutorId: tutor.id,
      termId,
      subject: "Science",
      tutees: { create: { tuteeId: tutee.id } },
      dayOfWeek: 1,
      startMin: 960,
      endMin: 1020,
    },
  });
  await expect(
    redeemAccountInvitation(db, { ...profile, ...invite }, user.id),
  ).rejects.toMatchObject({
    code: "FORBIDDEN",
    message: "SIGNUP_ASSIGNED_SUBJECT_LOCKED",
  });
  await db.pairing.update({
    where: { id: pairing.id },
    data: { subject: "Unresolved historical label" },
  });
  await expect(
    redeemAccountInvitation(db, { ...profile, ...invite }, user.id),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    message: "SIGNUP_ASSIGNMENT_UNKNOWN",
  });
  await unchangedSource(row.id, confirmedSource);
});

it("allows issued OPEN-request review after intake closes while refusing new public demand", async () => {
  const { user, row, payload } = await existing();
  const accepted = await staged(payload);
  await db.term.update({ where: { id: termId }, data: { signupClosesAt: new Date(0) } });
  await expect(validStudentSignupIntent(db, accepted.intent.id)).resolves.toMatchObject({ row: { id: row.id } });
  await complete(accepted.intent.id, user.id);
  await expect(stageStudentSignupIntent(db, await answers({ email: "new-demand@example.test" }), randomUUID())).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
});

it("enforces single-subject drop cooldown, stamps reopenedAt, and resets priorityAt on /tutee-signup intent completion (#1108)", async () => {
  const { user, row, payload } = await existing();
  const originalPriorityAt = new Date("2026-09-01T00:00:00.000Z");
  await db.studentSurvey.update({
    where: { id: row.id },
    data: { priorityAt: originalPriorityAt },
  });
  const activeCooldownDrop = await db.studentRequestReview.create({
    data: {
      surveyId: row.id,
      kind: "SUBJECT_DROP",
      requestedByUserId: user.id,
      state: "APPROVED",
      subjectId: "science",
      reason: "Dropped science",
      resolvedAt: new Date(),
      reopenEligibleAt: new Date(Date.now() + 7 * 24 * 60 * 60_000),
    },
  });
  // Attempting to swap the cooldown-locked dropped subject must fail closed.
  const blocked = await staged({ ...payload, secondChoiceId: "writing" });
  const blockedInvite = await invitation(blocked.intent.id);
  await expect(
    redeemAccountInvitation(db, { ...profile, ...blockedInvite }, user.id),
  ).rejects.toMatchObject({
    code: "FORBIDDEN",
    message: "SIGNUP_ASSIGNED_SUBJECT_LOCKED",
  });
  expect(
    await db.studentRequestReview.findUniqueOrThrow({
      where: { id: activeCooldownDrop.id },
    }),
  ).toMatchObject({ reopenedAt: null });

  // Keeping the dropped subject unchanged succeeds without reopening or resetting priorityAt.
  const keepSame = await staged({ ...payload, phone: "555-9999" });
  await complete(keepSame.intent.id, user.id);
  expect(
    (await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } })).priorityAt,
  ).toEqual(originalPriorityAt);
  expect(
    (
      await db.studentRequestReview.findUniqueOrThrow({
        where: { id: activeCooldownDrop.id },
      })
    ).reopenedAt,
  ).toBeNull();

  // After cooldown expires, replacing the dropped subject stamps reopenedAt and resets priorityAt.
  await db.studentRequestReview.update({
    where: { id: activeCooldownDrop.id },
    data: { reopenEligibleAt: new Date(Date.now() - 1000) },
  });
  const afterCooldown = await staged({ ...payload, secondChoiceId: "writing" });
  await complete(afterCooldown.intent.id, user.id);
  const updatedReview = await db.studentRequestReview.findUniqueOrThrow({
    where: { id: activeCooldownDrop.id },
  });
  expect(updatedReview.reopenedAt).not.toBeNull();
  const updatedSurvey = await db.studentSurvey.findUniqueOrThrow({
    where: { id: row.id },
  });
  expect(updatedSurvey.priorityAt).not.toBeNull();
  expect(updatedSurvey.priorityAt!.getTime()).toBeGreaterThan(
    originalPriorityAt.getTime(),
  );
});

it("eagerly expires an overdue unconfirmed survey in stageStudentSignupIntent and accepts a fresh signup (#1013)", async () => {
  const { row, payload } = await existing({ confirmed: false });
  await db.studentSurvey.update({
    where: { id: row.id },
    data: { verificationDueAt: new Date(Date.now() - 60_000) },
  });
  const fresh = await staged({
    ...payload,
    preferredContact: "Fresh request after overdue expiry",
  });
  expect(fresh.intent.surveyId).not.toBe(row.id);
  expect(
    await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } }),
  ).toMatchObject({ state: "DISQUALIFIED" });
  expect(
    await db.studentSurvey.findUniqueOrThrow({
      where: { id: fresh.intent.surveyId },
    }),
  ).toMatchObject({ state: "OPEN" });
});

it("serializes concurrent resendStudentSignupIntent calls so the newest delivered code is never dead-on-arrival (#1013)", async () => {
  const payload = await answers();
  const accepted = await staged(payload);
  fixtures.send.mockClear();
  let releaseFirstSend!: () => void;
  const firstSendStarted = new Promise<void>((resolve) => {
    fixtures.send.mockImplementationOnce(async () => {
      resolve();
      await new Promise<void>((done) => {
        releaseFirstSend = done;
      });
    });
  });
  const firstPromise = resendStudentSignupIntent(db, accepted.intent.id, email);
  await firstSendStarted;
  const secondResult = await resendStudentSignupIntent(
    db,
    accepted.intent.id,
    email,
  );
  releaseFirstSend();
  const firstResult = await firstPromise;

  expect(firstResult).toEqual({ emailSent: true });
  expect(secondResult).toEqual({ emailSent: false });
  expect(fixtures.send).toHaveBeenCalledTimes(1);
  const deliveredCode = fixtures.send.mock.lastCall![0].presentation!.code!;
  const verified = await verifyStudentSignupIntent(
    db,
    accepted.intent.id,
    email,
    deliveredCode,
  );
  expect(verified.intent.id).toBe(accepted.intent.id);
});

it("rejects completing a public signup intent that drops the only remaining active subject (#1013)", async () => {
  const { user, row, payload } = await existing();
  await db.studentRequestReview.create({
    data: {
      surveyId: row.id,
      kind: "SUBJECT_DROP",
      requestedByUserId: user.id,
      state: "APPROVED",
      subjectId: "math",
      reason: "Dropped math",
      resolvedAt: new Date(),
      reopenEligibleAt: new Date(Date.now() + 7 * 24 * 60 * 60_000),
    },
  });
  const zeroActive = await staged({
    ...payload,
    firstChoiceId: "math",
    secondChoiceId: undefined,
  });
  const invite = await invitation(zeroActive.intent.id);
  await expect(
    redeemAccountInvitation(db, { ...profile, ...invite }, user.id),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
});

it("rejects staging a public signup intent with 2 active subjects and only 1 slot, while allowing 1 slot when one subject is dropped", async () => {
  const input = await answers();
  await expect(
    stageStudentSignupIntent(
      db,
      { ...input, slotIds: [input.slotIds[0]!] },
      randomUUID(),
    ),
  ).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message:
      "Choose at least as many available time slots as requested subjects.",
  });

  const { user, row, payload } = await existing();
  await db.studentRequestReview.create({
    data: {
      surveyId: row.id,
      kind: "SUBJECT_DROP",
      requestedByUserId: user.id,
      state: "APPROVED",
      subjectId: payload.secondChoiceId!,
      reason: "Dropped second subject",
      resolvedAt: new Date(),
      reopenEligibleAt: new Date(Date.now() + 7 * 24 * 60 * 60_000),
    },
  });
  const stagedOneActive = await staged({
    ...payload,
    slotIds: [payload.slotIds[0]!],
  });
  const invite = await invitation(stagedOneActive.intent.id);
  await expect(
    redeemAccountInvitation(db, { ...profile, ...invite }, user.id),
  ).resolves.toMatchObject({ ok: true, completed: true, kind: "TUTEE" });
});

it.each([
  { label: "replaces a wrong grade", initialGrade: "10", updatedGrade: "11" },
  { label: "fills an omitted grade", initialGrade: undefined, updatedGrade: "11" },
])(
  "populates AcademicProfile and User.gradeLevel from replacement intent gradeLevel before initial confirmation ($label) (#1445)",
  async ({ initialGrade, updatedGrade }) => {
    const initial = await staged(
      await answers({
        ...(initialGrade !== undefined ? { gradeLevel: initialGrade } : {}),
      }),
    );
    const initialSurvey = await db.studentSurvey.findUniqueOrThrow({
      where: { id: initial.intent.surveyId },
    });
    expect(initialSurvey.confirmedAt).toBeNull();

    const replacement = await staged(
      await answers({ gradeLevel: updatedGrade }),
    );
    expect(replacement.intent.surveyId).toBe(initialSurvey.id);

    await complete(replacement.intent.id, undefined, "New-password-1445!");

    const user = await db.user.findUniqueOrThrow({
      where: { email },
      include: { academicProfile: true, student: true },
    });
    expect(user.gradeLevel).toBe(11);
    expect(user.student?.gradeLevel).toBe(updatedGrade);
    expect(user.academicProfile).toMatchObject({
      status: "REPORTED",
      gradeLevel: 11,
      schoolYear: "26-27",
      reconfirmRequired: false,
    });
    expect((await accountAcademics(db, user.id)).academic).toMatchObject({
      gradeLevel: 11,
      schoolYear: "26-27",
      expectedGraduationYear: 2028,
    });

    // Original immutable payload and priority timestamp remain intact.
    const confirmedSurvey = await db.studentSurvey.findUniqueOrThrow({
      where: { id: initialSurvey.id },
    });
    expect(confirmedSurvey.submittedAt).toEqual(initialSurvey.submittedAt);
    expect(
      (confirmedSurvey.payload as Record<string, unknown>).gradeLevel,
    ).toBe(initialGrade);
    expect(
      (confirmedSurvey.currentPayload as Record<string, unknown>).gradeLevel,
    ).toBe(updatedGrade);
  },
);

it.each([false, true])(
  "applies replacement intent gradeLevel for an existing account only while academicSnapshot profileVersion still matches (concurrentEdit=%s) (#1445)",
  async (concurrentEdit) => {
    const { user } = await owner();
    const initial = await staged(await answers({ gradeLevel: "10" }));
    const replacement = await staged(await answers({ gradeLevel: "11" }));
    expect(replacement.intent.surveyId).toBe(initial.intent.surveyId);

    if (concurrentEdit) {
      await confirmCurrentAccountAcademics(
        db,
        user.id,
        {
          status: "REPORTED",
          gradeLevel: 12,
          expectedProfileVersion: user.profileVersion,
        },
        { actorId: user.id, source: "SELF_SERVICE" },
      );
    }

    await complete(replacement.intent.id, user.id);

    const updated = await db.user.findUniqueOrThrow({
      where: { id: user.id },
      include: { academicProfile: true },
    });
    expect(updated.gradeLevel).toBe(concurrentEdit ? 12 : 11);
    expect(updated.academicProfile).toMatchObject({
      status: "REPORTED",
      gradeLevel: concurrentEdit ? 12 : 11,
      schoolYear: "26-27",
      reconfirmRequired: false,
    });
  },
);

it("rejects INACTIVE removed tutees in stageStudentSignupIntent, completeStudentSignupIntent, and submitSignedInStudentSignup (#1466)", async () => {
  const { user, tutee, row, payload } = await existing();
  // Stage and verify an intent while the tutee is still ACTIVE, then mark Tutee INACTIVE before completion.
  const preRemoval = await staged({
    ...payload,
    preferredContact: "Attempted update after removal",
  });
  const preRemovalInvite = await invitation(preRemoval.intent.id);
  await db.tutee.update({
    where: { id: tutee.id },
    data: { status: "INACTIVE" },
  });

  // 1. completeStudentSignupIntent rejects completion once tutee is INACTIVE.
  await expect(
    redeemAccountInvitation(db, { ...profile, ...preRemovalInvite }, user.id),
  ).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
    message: "SIGNUP_EDIT_CLOSED",
  });
  expect(await db.studentSignupRevision.count()).toBe(0);
  expect(
    (await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } }))
      .currentVersion,
  ).toBe(0);

  // 2. stageStudentSignupIntent rejects staging a new replacement intent for an INACTIVE tutee.
  await expect(
    stageStudentSignupIntent(
      db,
      { ...payload, preferredContact: "Second attempt while inactive" },
      randomUUID(),
    ),
  ).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
    message: "SIGNUP_EDIT_CLOSED",
  });

  // 3. submitSignedInStudentSignup rejects confirming/mutating an unconfirmed materialized survey whose tutee is INACTIVE.
  await db.user.update({
    where: { id: user.id },
    data: { mustChangePassword: false },
  });
  await db.studentSurvey.update({
    where: { id: row.id },
    data: { confirmedAt: null },
  });
  await expect(
    submitSignedInStudentSignup(
      db,
      user.id,
      {
        expectedTermId: termId,
        preferredContact: "Signed-in attempt while inactive",
        firstChoiceId: payload.firstChoiceId,
        secondChoiceId: payload.secondChoiceId,
        slotIds: payload.slotIds,
        signatureName: payload.signatureName,
        agreed: true,
        policyRevision: payload.policyRevision,
      },
      randomUUID(),
    ),
  ).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
    message: "SIGNUP_EDIT_CLOSED",
  });
  expect(
    (await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } }))
      .confirmedAt,
  ).toBeNull();
  expect(await db.studentSignupRevision.count()).toBe(0);
});
