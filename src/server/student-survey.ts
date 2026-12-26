import {
  emailText,
  normalizeEmailLocale,
  type EmailLocale,
} from "~/lib/email-locale";
import { fullPersonName } from "~/lib/person-name";
import {
  configuredNewNames,
  configuredLegacyIntakeName,
  ensureNameFallbackForRole,
} from "~/server/program/name-fields";
import { requestInvalidity } from "~/server/request-invalidity-core";
import {
  currentStudentSignupPayload,
  STUDENT_SIGNUP_INTENT_TTL_MS,
  studentSignupIntentExpiresAt,
} from "./student-signup-answers";
import { isOverdueUnconfirmedSurvey } from "./live-unconfirmed-survey";
import { requireSchoolParticipation } from "~/server/school-departure";
import { emailOrigin as publicEmailOrigin } from "~/server/email/urls";
import { signupMetric, tryWithSignupLease } from "~/server/signup-admission";
import {
  linkedEmailCopy,
  tutoringSignupEmailCopy,
} from "./email/direct-email-copy";
import { getProgramTimeZone } from "./program/time-zone-reader";
import {
  INSUFFICIENT_AVAILABILITY_SLOTS_ERROR,
  hasEnoughTuteeAvailabilitySlots,
  surveyInput,
} from "~/lib/student-signup";
export { surveyInput, surveyToken } from "~/lib/student-signup";
import { normalizeGrade } from "~/lib/academics";
import {
  assertPrimaryName,
  assertOfferedGrade,
} from "~/server/program/profile-policy";
import {
  ensureUserUsername,
  lockUsernameNamespace,
} from "~/server/auth/username";
import { applyAcademicIntake, accountAcademics } from "~/server/academics";
import { validateChoices } from "./student-signup-validation";
import { assertSignupTuteeActive } from "./student-signup-state";
import { lockCatalogue } from "./qualifications";
import { getSignupSettings } from "~/server/program/signup-fields";
import { normalizeTuteeFields, missingTuteeFields } from "~/lib/signup-fields";
import {
  lockAccountProfile,
  updateAccountProfile,
} from "~/server/account-profile";
import { createHash, randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { findStudentQuarterBlock } from "./student-intake-restriction";
import { z } from "zod";
import type { Prisma } from "../../generated/prisma";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { currentPolicy, lockPolicy } from "~/server/policy-acceptance";
import { retainStudentOwnership, ownedStudentIds } from "./student-ownership";
import { recruitmentStatus, recruitmentWindow } from "~/lib/recruitment";
import { emailSender, isEmailDeliveryAvailable } from "~/server/email/sender";
import { normalizeEmailCode } from "~/lib/registration-code";
import { hashPasswordAsync, newPasswordPolicyError } from "~/server/auth/password";
import { registrationCompletionProof } from "~/server/auth/registration";
import { expireStudentRequests } from "./student-request-state";
import { rateLimit } from "~/server/rate-limit";
import { getFeatures } from "~/server/program/features";
import { getPeriodDisplay } from "~/lib/period";
import { afterCommitDatabase, deferUntilCommit } from "~/server/db-scope";

const digest = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export const CURRENT_SURVEY_EMAIL_CODE_VERSION = 2;

/** The mailbox challenge rotates with the secret link, preserving intake priority. */
export function surveyEmailCode(
  tokenHash: string,
  version = CURRENT_SURVEY_EMAIL_CODE_VERSION,
) {
  const proof = registrationCompletionProof(
    "invitation",
    "survey-email",
    tokenHash,
    new Date(0),
  );
  // Persist the format with the rotating secret: old delivered challenges remain exact.
  if (version === 0) return proof.slice(0, 6).toUpperCase();
  if (version === 1)
    return (BigInt(`0x${proof}`) % 10000n).toString().padStart(4, "0");
  return (BigInt(`0x${proof}`) % 1_000_000n).toString().padStart(6, "0");
}

/** Rotate both the secret link and its short derived OTP. A new random token alone
 * can repeat a four-digit value; do not revive the previous delivered challenge. */
export function freshSurveyToken(
  previousHash: string,
  previousVersion: number,
) {
  const previousCode = surveyEmailCode(previousHash, previousVersion);
  for (let attempt = 0; attempt < 20; attempt++) {
    const token = randomBytes(32).toString("hex");
    if (surveyEmailCode(digest(token)) !== previousCode) return token;
  }
  throw new Error("Could not generate a fresh email verification code.");
}

export async function verifySurveyEmail(
  db: DomainDb,
  email: string,
  code: string,
) {
  const row = await inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockEntity(tx, `student-survey:${email}`);
    const current = await tx.studentSurvey.findFirst({
      where: { email, state: "OPEN", confirmedAt: null },
      orderBy: { submittedAt: "desc" },
    });
    if (
      !current ||
      current.invalidatedAt ||
      current.expiresAt <= new Date() ||
      current.verificationAttempts >= 6 ||
      (current.verificationDueAt && current.verificationDueAt <= new Date())
    )
      return null;
    if (
      surveyEmailCode(current.tokenHash, current.emailCodeVersion) !==
      normalizeEmailCode(code)
    ) {
      await tx.studentSurvey.update({
        where: { id: current.id },
        data: { verificationAttempts: { increment: 1 } },
      });
      return null;
    }
    await recordPublicSignupEmailConfirmation(tx, current.id);
    return current;
  });
  if (!row)
    throw new TRPCError({ code: "BAD_REQUEST", message: "INVITATION_INVALID" });
  return row;
}

/** Mailbox proof is a durable intake event, independent of later account review.
 * Call under the period barrier so continuation admission cannot race the event. */
export async function recordPublicSignupEmailConfirmation(
  tx: TransactionDb,
  surveyId: string,
  now = new Date(),
) {
  await tx.studentSurvey.updateMany({
    where: { id: surveyId, publicSignupEmailConfirmedAt: null },
    data: { publicSignupEmailConfirmedAt: now },
  });
}

export function surveyLimit(key: string, max = 6) {
  if (!rateLimit(`survey:${key}`, { max, windowMs: 15 * 60_000 }).ok)
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Please wait before trying again.",
    });
}

/** Use the configured origin, never a caller-controlled Host header, for account links. */
function emailOrigin() {
  try {
    return publicEmailOrigin();
  } catch {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Signup links are temporarily unavailable. Contact the program team.",
    });
  }
}

/** Row locks also coordinate with existing management updates that do not use advisory locks. */
async function activeIntake(tx: TransactionDb) {
  await tx.$queryRaw`SELECT id FROM "Term" WHERE active = true FOR SHARE`;
  return tx.term.findFirst({
    where: { active: true },
    orderBy: { createdAt: "desc" },
  });
}

/** Mail failures must not erase a successfully reserved place. Resending only rotates the token. */
export async function surveyDeliveryLocale(
  db: Pick<DomainDb, "user" | "studentProfileOwnership">,
  row: {
    tuteeId: string | null;
    emailLocale: string;
    email: string;
    payload?: Prisma.JsonValue;
  },
) {
  const owner = row.tuteeId
    ? await db.studentProfileOwnership.findUnique({
        where: { tuteeId: row.tuteeId },
        select: { userId: true },
      })
    : null;
  const payload =
    row.payload &&
    typeof row.payload === "object" &&
    !Array.isArray(row.payload)
      ? row.payload
      : null;
  // Unconfirmed requests have no roster yet. Use only their captured account ID,
  // and recheck the destination so an address transfer cannot pick another person's preference.
  const userId =
    owner?.userId ??
    (typeof payload?.academicAccountId === "string"
      ? payload.academicAccountId
      : null);
  const fallback = normalizeEmailLocale(row.emailLocale);
  if (!userId) return fallback;
  const destination = row.email.trim().toLowerCase();
  const account = await db.user.findUnique({
    where: { id: userId },
    select: {
      email: true,
      emailLocale: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
      emails: {
        where: { email: destination, verifiedAt: { not: null } },
        select: { email: true },
      },
    },
  });
  if (
    !account ||
    account.mergedIntoId ||
    account.recoveryVoidedAt ||
    (account.email.toLowerCase() !== destination && !account.emails.length)
  )
    return fallback;
  return normalizeEmailLocale(account.emailLocale);
}

async function deliver(
  db: DomainDb,
  to: string,
  token: string,
  origin: string,
  deadline?: Date | null,
  locale: EmailLocale = "en",
  codeExpiresAt?: Date,
) {
  try {
    const timeZone = await getProgramTimeZone(db);
    await emailSender.send({
      category: "PROGRAM",
      signup: true,
      to,
      ...tutoringSignupEmailCopy({
        locale,
        code: surveyEmailCode(digest(token)),
        url: `${origin}/tutee/account?token=${token}`,
        legacy: true,
        ...(codeExpiresAt ? { deadline: { at: codeExpiresAt, timeZone } } : {}),
        ...(deadline ? { verificationDue: { at: deadline, timeZone } } : {}),
      }),
    });
    return true;
  } catch {
    signupMetric("delivery-failed");
    return false;
  }
}

/** Submission and final redemption share account-aware intake restrictions. Recheck after
 * mailbox proof because an address can become a verified alias after the original request. */
export async function assertIntakeEligibility(
  tx: TransactionDb,
  intakeTermId: string,
  email: string,
  account: { id: string; email: string } | null,
  excludeSurveyId?: string,
) {
  const block = await findStudentQuarterBlock(tx, intakeTermId, account, email);
  if (block)
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "You left the program for the current period and cannot submit another request until a new period.",
    });
  if (account) {
    const owned = await ownedStudentIds(tx, account.id);
    if (
      await tx.studentSurvey.count({
        where: {
          intakeTermId,
          state: "OPEN",
          confirmedAt: { not: null },
          tuteeId: { in: owned },
          ...(excludeSurveyId ? { id: { not: excludeSurveyId } } : {}),
        },
      })
    )
      throw new TRPCError({
        code: "CONFLICT",
        message: "You already have a current request. Sign in to manage it.",
      });
  }
}

export async function submitSurvey(
  db: DomainDb,
  input: z.infer<typeof surveyInput>,
  pageLocale: EmailLocale = "en",
) {
  surveyLimit(input.email);
  await expireStudentRequests(db);
  if (!isEmailDeliveryAvailable("PROGRAM"))
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Email delivery is unavailable. Contact the team.",
    });
  const origin = emailOrigin();
  const token = randomBytes(32).toString("hex");
  const result = await inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await lockPolicy(tx, "tutee-policy");
    await lockCatalogue(tx);
    await lockEntity(tx, `student-survey:${input.email}`);
    const term = await activeIntake(tx);
    if (!term || recruitmentStatus(recruitmentWindow(term, "tutee")) !== "open")
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Tutee recruitment is currently closed. You can still preview the form.",
      });
    const account = await tx.user.findFirst({
      where: {
        OR: [
          { email: input.email },
          {
            emails: { some: { email: input.email, verifiedAt: { not: null } } },
          },
        ],
      },
      select: {
        id: true,
        profileVersion: true,
        email: true,
        emailLocale: true,
        name: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
      },
    });
    if (account) await requireSchoolParticipation(tx, account.id);
    if (account?.mergedIntoId || account?.recoveryVoidedAt)
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Contact the team about your account.",
      });
    const previous = await tx.studentSurvey.findFirst({
      where: { email: input.email, intakeTermId: term.id, state: "OPEN" },
      orderBy: { submittedAt: "desc" },
    });
    await assertIntakeEligibility(
      tx,
      term.id,
      input.email,
      account,
      previous?.id,
    );
    // Duplicate submissions keep the first payload and timestamp; the email owner can review it.
    if (previous) return { row: previous, duplicate: true };
    // Validate new submissions only; later configuration never revalidates historical payloads.
    await lockEntity(tx, "signup-fields");
    const fields = (await getSignupSettings(tx)).tutee;
    input = normalizeTuteeFields(input, fields);
    if (
      input.firstName !== undefined ||
      input.lastName !== undefined ||
      input.preferredName !== undefined
    ) {
      const names = await configuredNewNames(tx, input, "STUDENT");
      input = {
        ...input,
        ...names,
        preferredName: names.preferredName ?? undefined,
        alternativeNames: names.alternativeNames ?? undefined,
        englishName: fullPersonName(names),
      };
    } else
      input = {
        ...input,
        englishName: await configuredLegacyIntakeName(
          tx,
          input.englishName,
          "STUDENT",
        ),
      };
    await assertPrimaryName(
      tx,
      account?.name ?? input.englishName,
      account?.name,
    );
    await assertOfferedGrade(tx, normalizeGrade(input.gradeLevel).gradeLevel);
    const missing = missingTuteeFields(input, fields);
    if (missing.length)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Complete required fields: ${missing.join(", ")}. Reload the form if settings changed.`,
      });
    const policy = await currentPolicy(tx, "tutee-policy");
    if (policy.revision !== input.policyRevision)
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "The policy changed. Refresh and read the current policy before submitting.",
      });
    const slots = [...new Set(input.slotIds)];
    if (!(await validateChoices(tx, input)))
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Choose distinct active subjects and available time slots.",
      });
    if (
      !hasEnoughTuteeAvailabilitySlots(
        slots,
        [input.firstChoiceId, input.secondChoiceId],
        { availabilityRequired: fields.availability === "required" },
      )
    )
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: INSUFFICIENT_AVAILABILITY_SLOTS_ERROR,
      });
    const row = await tx.studentSurvey.create({
      data: {
        email: input.email,
        intakeTermId: term.id,
        emailLocale: normalizeEmailLocale(account?.emailLocale ?? pageLocale),
        submittedAt: new Date(),
        payload: {
          ...input,
          slotIds: slots,
          // Server-captured concurrency evidence; clients cannot choose these values.
          academicAccountId: account?.id ?? null,
          academicProfileVersion: account?.profileVersion ?? null,
        },
        policyRevision: policy.revision,
        policySnapshot: policy.documents,
        tokenHash: digest(token),
        emailCodeVersion: CURRENT_SURVEY_EMAIL_CODE_VERSION,
        expiresAt: new Date(Date.now() + 24 * 3600000),
      },
    });
    return { row, duplicate: false };
  });
  const emailSent = result.duplicate
    ? await resendSurvey(db, input.email, false)
    : await deliver(
        db,
        input.email,
        token,
        origin,
        undefined,
        normalizeEmailLocale(result.row.emailLocale),
      );
  if (emailSent && !result.duplicate)
    await db.studentSurvey.updateMany({
      where: { id: result.row.id },
      data: { lastLinkSentAt: new Date() },
    });
  return { ok: true, emailSent };
}

/** Return this exact receipt from audited resolvers: the transaction owner settles it
 * before serialization. Queue the whole workflow, since transport acceptance alone
 * must never publish a replacement challenge inside an uncommitted transaction. */
export async function resendSurveyResult(
  db: DomainDb,
  email: string,
  enforceLimit = true,
) {
  if (enforceLimit) surveyLimit(email);
  const result: { emailSent: boolean | null } = { emailSent: null };
  const deliveryDb = afterCommitDatabase(db);
  const send = async () => {
    // A post-commit exception must leave an explicit retryable delivery outcome.
    result.emailSent = false;
    result.emailSent = await sendSurveyReplacement(
      deliveryDb,
      email,
      false,
      false,
    );
    if (!result.emailSent)
      throw new Error("Signup link delivery failed or was superseded.");
  };
  if (!deferUntilCommit(send)) {
    try {
      await send();
    } catch {
      // The write/decision is already durable; never ask callers to replay it.
    }
  }
  return result;
}

export async function resendSurvey(
  db: DomainDb,
  email: string,
  enforceLimit = true,
) {
  return sendSurveyReplacement(db, email, enforceLimit, true);
}

/** Public unknown-address success prevents enumeration; authenticated management
 * receipts instead report whether a message was actually accepted and published. */
async function sendSurveyReplacement(
  db: DomainDb,
  email: string,
  enforceLimit: boolean,
  missingIsSuccess: boolean,
) {
  if (enforceLimit) surveyLimit(email);
  await expireStudentRequests(db);
  const origin = emailOrigin();
  if (!isEmailDeliveryAvailable("PROGRAM")) return false;
  // Serialize resends per survey email across SMTP without holding a DB transaction
  // so concurrent resends cannot deliver a competing code that loses CAS and arrives dead-on-arrival.
  const lease = await tryWithSignupLease(
    db,
    `survey-resend:${digest(email.trim().toLowerCase())}`,
    async () => {
      const updated = await inTransaction(db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockEntity(tx, `student-survey:${email}`);
        const term = await activeIntake(tx);
        if (!term) return { kind: "missing" as const };
        const now = new Date();
        const existing = await tx.studentSurvey.findFirst({
          where: { email, intakeTermId: term.id, state: "OPEN" },
          orderBy: { submittedAt: "desc" },
        });
        if (existing?.invalidatedAt) return { kind: "missing" as const };
        if (existing?.confirmedAt)
          return { kind: "confirmed" as const, confirmed: existing };
        if (!existing || isOverdueUnconfirmedSurvey(existing, now))
          return { kind: "missing" as const };
        return { kind: "open" as const, survey: existing, now };
      });
      if (updated.kind === "confirmed") {
        const locale = await surveyDeliveryLocale(db, updated.confirmed);
        try {
          await emailSender.send({
            category: "PROGRAM",
            signup: true,
            to: email,
            ...linkedEmailCopy({
              locale,
              preview: emailText(locale, {
                en: "No extra verification needed—sign in to view your tutoring request.",
                zh: "无需重复验证，登录后即可查看你的辅导申请。",
              }),
              subject: emailText(locale, {
                en: "Request Already Confirmed",
                zh: "辅导申请已确认",
              }),
              eyebrow: emailText(locale, {
                en: "TUTORING SIGNUP",
                zh: "辅导报名",
              }),
              body: emailText(locale, {
                en: "Your tutoring request is already confirmed, and your original place in line hasn't changed.\n\nSign in to check your request or reach out to the program team if you need help.",
                zh: "你的辅导申请此前已确认，原本的排队顺序没有变化。\n\n你可以登录查看申请，或联系项目团队获取帮助。",
              }),
              action: {
                label: emailText(locale, { en: "Sign in", zh: "登录" }),
                url: `${origin}/signin`,
              },
            }),
          });
          return true;
        } catch {
          return false;
        }
      }
      // Give the same public response for unknown/expired addresses to avoid exposing accounts.
      if (updated.kind === "missing") return missingIsSuccess;
      const { survey, now } = updated;
      const token = freshSurveyToken(survey.tokenHash, survey.emailCodeVersion);
      const expiresAt = studentSignupIntentExpiresAt(now, survey);
      const clamped =
        Boolean(survey.verificationDueAt) &&
        +expiresAt < +now + STUDENT_SIGNUP_INTENT_TTL_MS;
      const sent = await deliver(
        db,
        email,
        token,
        origin,
        survey.verificationDueAt,
        await surveyDeliveryLocale(db, survey),
        clamped ? expiresAt : undefined,
      );
      if (sent) {
        const publishNow = new Date();
        // Publish only successfully delivered replacements. Failed/concurrent retries cannot
        // invalidate the previous link, and confirmation during delivery cannot resurrect it.
        const published = await db.studentSurvey.updateMany({
          where: {
            id: survey.id,
            tokenHash: survey.tokenHash,
            confirmedAt: null,
            state: "OPEN",
            invalidatedAt: null,
            OR: [
              { verificationDueAt: null },
              { verificationDueAt: { gt: publishNow } },
            ],
          },
          data: {
            lastLinkSentAt: publishNow,
            tokenHash: digest(token),
            emailCodeVersion: CURRENT_SURVEY_EMAIL_CODE_VERSION,
            verificationAttempts: 0,
            expiresAt,
          },
        });
        // An accepted but superseded link is unusable. Never overwrite the winning
        // challenge or claim that this request delivered a usable replacement.
        return published.count === 1;
      }
      return sent;
    },
    1,
  );
  return lease.acquired ? lease.value : false;
}

export async function validSurvey(
  db: DomainDb,
  token: string,
  tokenIsDigest = false,
  verifiedSignupIntentId?: string,
) {
  const row = await db.studentSurvey.findUnique({
    where: { tokenHash: tokenIsDigest ? token : digest(token) },
  });
  // Only the trusted shared invitation completion supplies this source. A fresh exact
  // mailbox proof can outlive the old link, but never its assignment/period deadline.
  const intentProof = verifiedSignupIntentId
    ? await db.studentSignupIntent.findUnique({
        where: { id: verifiedSignupIntentId },
      })
    : null;
  const hasIntentProof =
    !!intentProof &&
    !!intentProof.verifiedAt &&
    !intentProof.completedAt &&
    intentProof.surveyId === row?.id &&
    intentProof.expiresAt > new Date();
  if (verifiedSignupIntentId && !hasIntentProof)
    throw new TRPCError({ code: "BAD_REQUEST", message: "INVITATION_INVALID" });
  if (
    row?.state !== "OPEN" ||
    row.invalidatedAt ||
    row.confirmedAt ||
    (!hasIntentProof && row.expiresAt <= new Date()) ||
    (row.verificationDueAt && row.verificationDueAt <= new Date())
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "This link has expired or was already used. Request another link, or sign in if you already confirmed.",
    });
  return row;
}

export async function inspectSurvey(db: DomainDb, token: string) {
  await expireStudentRequests(db);
  const row = await validSurvey(db, token);
  const user = await db.user.findFirst({
    where: {
      OR: [
        { email: row.email },
        { emails: { some: { email: row.email, verifiedAt: { not: null } } } },
      ],
    },
    omit: { passwordHash: false },
  });
  if (user?.mergedIntoId || user?.recoveryVoidedAt)
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Contact the team about your account.",
    });
  const input = surveyInput.parse(currentStudentSignupPayload(row));
  // Confirmation describes the intake actually submitted, even after the active period changes.
  const [intake, features] = await Promise.all([
    db.term.findUnique({ where: { id: row.intakeTermId } }),
    getFeatures(db),
  ]);
  const subjects = await db.subject.findMany({
    where: {
      id: {
        in: [
          input.firstChoiceId,
          ...(input.secondChoiceId ? [input.secondChoiceId] : []),
        ],
      },
    },
    select: { id: true, name: true },
  });
  const slots = await db.timeSlot.findMany({
    where: { id: { in: input.slotIds } },
    orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
    select: {
      id: true,
      label: true,
      dayOfWeek: true,
      startMin: true,
      endMin: true,
    },
  });
  return {
    email: row.email,
    period: intake ? getPeriodDisplay(intake, features.QUARTER_SYSTEM) : null,
    name: input.englishName,
    submittedAt: row.submittedAt,
    verificationDueAt: row.verificationDueAt,
    needsAccount: !user?.passwordHash,
    subjects: [
      input.firstChoiceId,
      ...(input.secondChoiceId ? [input.secondChoiceId] : []),
    ].map(
      (id) => subjects.find((s) => s.id === id)?.name ?? "Unavailable subject",
    ),
    phone: input.phone?.trim() ? input.phone.trim() : null,
    preferredContact: input.preferredContact,
    slots,
  };
}

const surveyAcademicSnapshotSchema = z.object({
  academicAccountId: z.string().nullable().optional(),
  academicProfileVersion: z.number().int().nullable().optional(),
});

/** Resolve academic intake inputs for initial survey confirmation: use the
 * current projected grade (including any pre-confirmation replacement intent)
 * while keeping source-owned server-captured concurrency evidence and original
 * submission timestamp from `row.payload` / `row.submittedAt`. */
export function resolveSurveyAcademicIntake(
  row: {
    payload: unknown;
    currentPayload?: unknown;
    submittedAt: Date;
  },
  userId: string,
) {
  const input = surveyInput.parse(currentStudentSignupPayload(row));
  const academicSnapshot = surveyAcademicSnapshotSchema.parse(row.payload);
  return {
    gradeLevel: input.gradeLevel,
    submittedAt: row.submittedAt,
    expectedProfileVersion:
      academicSnapshot.academicAccountId === userId
        ? (academicSnapshot.academicProfileVersion ?? undefined)
        : undefined,
  };
}

/** Confirmation atomically claims the survey and links identity; GET/email scanners never consume it. */
export async function confirmSurvey(
  db: DomainDb,
  token: string,
  password?: string,
  identity?: {
    tokenIsDigest: true;
    authenticatedUserId?: string;
    verifiedSignupIntentId?: string;
  },
) {
  await expireStudentRequests(db);
  const initial = await validSurvey(
    db,
    token,
    identity?.tokenIsDigest,
    identity?.verifiedSignupIntentId,
  );
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    // Resolve and lock any existing account BEFORE catalogue and survey locks
    // to follow canonical order: period -> username-namespace -> account-profile + User -> catalogue -> survey.
    const preflightRow = await tx.studentSurvey.findUnique({
      where: { tokenHash: identity?.tokenIsDigest ? token : digest(token) },
      select: { email: true },
    });
    const lookupEmail = preflightRow?.email ?? initial.email;
    let user = await tx.user.findFirst({
      where: {
        OR: [
          { email: lookupEmail },
          {
            emails: { some: { email: lookupEmail, verifiedAt: { not: null } } },
          },
        ],
      },
      omit: { passwordHash: false },
    });
    if (user) {
      await lockAccountProfile(tx, user.id);
      user = await tx.user.findUnique({
        where: { id: user.id },
        omit: { passwordHash: false },
      });
    }
    await lockCatalogue(tx);
    await lockEntity(tx, `student-survey:${lookupEmail}`);
    const row = await validSurvey(
      tx,
      token,
      identity?.tokenIsDigest,
      identity?.verifiedSignupIntentId,
    );
    const term = await activeIntake(tx);
    if (term?.id !== row.intakeTermId)
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "This intake has ended. Submit a new survey for the current intake.",
      });
    const input = surveyInput.parse(currentStudentSignupPayload(row));
    const proofEmail = identity?.verifiedSignupIntentId
      ? (
          await tx.studentSignupIntent.findUniqueOrThrow({
            where: { id: identity.verifiedSignupIntentId },
            select: { email: true },
          })
        ).email
      : row.email;
    if (!row.tuteeId && !(await validateChoices(tx, input)))
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "A selected subject or time slot is no longer available. Contact the team; your original submission time is saved.",
      });
    if (identity && user && user.id !== identity.authenticatedUserId)
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "Sign in to the invited account before reviewing access.",
      });
    // Accepted identity remains grandfathered through redemption; existing
    // verified accounts remain canonical. Later profile edits use current requirements.
    await assertPrimaryName(
      tx,
      user?.name ?? input.englishName,
      user?.name ?? input.englishName,
    );
    await assertOfferedGrade(tx, normalizeGrade(input.gradeLevel).gradeLevel);
    if (user) {
      await requireSchoolParticipation(tx, user.id);
    }
    await assertIntakeEligibility(
      tx,
      row.intakeTermId,
      row.email,
      user,
      row.id,
    );
    // A retired or recovery-voided login also has no password. Do not mistake it for an unfinished invitation.
    // The namespace lock above serializes this decision with account combination and admission recovery.
    if (user?.mergedIntoId || user?.suspendedAt || user?.recoveryVoidedAt)
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Contact the team about your account.",
      });
    await assertSignupTuteeActive(tx, row.tuteeId);
    if (!user) {
      if (!password)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Choose a password to create your account.",
        });
      const policyError = newPasswordPolicyError(password, {
        email: row.email,
      });
      if (policyError)
        throw new TRPCError({ code: "BAD_REQUEST", message: policyError });
      user = await tx.user.create({
        data: {
          email: row.email,
          emailLocale: normalizeEmailLocale(row.emailLocale),
          firstName: input.firstName,
          lastName: input.lastName,
          preferredName: input.preferredName,
          alternativeNames: input.alternativeNames,
          name: input.englishName,
          passwordHash: await hashPasswordAsync(password),
          ...(proofEmail === row.email ? { emailVerifiedAt: new Date() } : {}),
          role: "STUDENT",
        },
        omit: { passwordHash: false },
      });
    } else if (!user.passwordHash) {
      // Invited/pre-created accounts still need a password; preserve their existing role.
      if (!password)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Choose a password to finish setting up your account.",
        });
      const policyError = newPasswordPolicyError(password, {
        email: user.email,
        username: user.username,
      });
      if (policyError)
        throw new TRPCError({ code: "BAD_REQUEST", message: policyError });
      user = await tx.user.update({
        where: { id: user.id },
        data: {
          passwordHash: await hashPasswordAsync(password),
          ...(proofEmail === user.email ? { emailVerifiedAt: new Date() } : {}),
          mustChangePassword: false,
        },
        omit: { passwordHash: false },
      });
    }
    const student = await materializeStudent(tx, row);
    if (user.studentId)
      await retainStudentOwnership(tx, user.id, user.studentId);
    await retainStudentOwnership(tx, user.id, student.id);
    if (user.role === "VIEWER")
      await ensureNameFallbackForRole(tx, user.id, "STUDENT");
    await tx.user.update({
      where: { id: user.id },
      data: {
        studentId: student.id,
        tuteeMember: true,
        ...(user.role === "VIEWER" ? { role: "STUDENT" as const } : {}),
        // Proof of a verified secondary address must not mark the primary address verified.
        emailVerifiedAt:
          user.emailVerifiedAt ??
          (proofEmail === user.email ? new Date() : null),
      },
    });
    // Verification establishes the explicit link; the existing account remains the identity source.
    // A verified, explicitly linked owner may confirm this intake's academic report only
    // while its server-captured profile version still matches. Old email links cannot undo edits.
    const academicIntake = resolveSurveyAcademicIntake(row, user.id);
    await applyAcademicIntake(
      tx,
      user.id,
      academicIntake.gradeLevel,
      term?.schoolYear ?? null,
      academicIntake.submittedAt,
      "VERIFIED_SURVEY",
      academicIntake.expectedProfileVersion,
    );
    await updateAccountProfile(tx, user.id);
    const academic = (await accountAcademics(tx, user.id)).academic;
    await ensureUserUsername(user.id, tx, {
      verifiedStudent: true,
      preferredLatinName: input.preferredLatinName,
      graduationYear: academic.confirmedAt
        ? academic.expectedGraduationYear
        : null,
    });
    await tx.policyAcceptance.upsert({
      where: {
        userId_slug_revision: {
          userId: user.id,
          slug: "tutee-policy",
          revision: row.policyRevision,
        },
      },
      update: {},
      create: {
        userId: user.id,
        slug: "tutee-policy",
        revision: row.policyRevision,
        snapshot: row.policySnapshot as Prisma.InputJsonValue,
        signature: input.signatureName,
        acceptedAt: row.submittedAt,
      },
    });
    await tx.studentSurvey.update({
      where: { id: row.id },
      data: { confirmedAt: new Date() },
    });
    await recordPublicSignupEmailConfirmation(tx, row.id);
    return { ok: true };
  });
}

/** Compatibility list for unmaterialized surveys; the workflow board also includes assigned ones. */
export async function pendingSurveys(db: DomainDb) {
  const term = await db.term.findFirst({
    where: { active: true },
    orderBy: { createdAt: "desc" },
  });
  if (!term) return [];
  const [rows, subjects, slots] = await Promise.all([
    db.studentSurvey.findMany({
      where: {
        intakeTermId: term.id,
        confirmedAt: null,
        state: "OPEN",
        tuteeId: null,
      },
      orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
    }),
    db.subject.findMany({ select: { id: true, name: true } }),
    db.timeSlot.findMany({
      select: {
        id: true,
        label: true,
        dayOfWeek: true,
        startMin: true,
        endMin: true,
      },
    }),
  ]);
  return rows.map((row) => {
    const input = surveyInput.parse(currentStudentSignupPayload(row));
    return {
      id: `survey:${row.id}`,
      ...requestInvalidity(row),
      englishName: input.englishName,
      email: row.email,
      gradeLevel: input.gradeLevel ?? null,
      phone: input.phone ?? null,
      preferredContact: input.preferredContact,
      createdAt: row.submittedAt,
      signupSubmittedAt: row.submittedAt,
      signupSource: "SELF_SERVICE",
      updatedAt: row.submittedAt,
      status: "PENDING" as const,
      unverified: true,
      firstChoice: subjects.find((s) => s.id === input.firstChoiceId) ?? null,
      secondChoice: subjects.find((s) => s.id === input.secondChoiceId) ?? null,
      availabilities: slots
        .filter((s) => input.slotIds.includes(s.id))
        .map((slot) => ({ slot })),
      signedRulebook: true,
      signatureName: input.signatureName,
      bannedMatch: null,
    };
  });
}

/** Create an assignable profile without granting login access; token confirmation claims this exact profile. */
export async function materializeStudent(
  tx: TransactionDb,
  row: {
    id: string;
    tuteeId: string | null;
    payload: Prisma.JsonValue;
    currentPayload?: Prisma.JsonValue | null;
    email: string;
    submittedAt: Date;
    intakeTermId: string;
  },
) {
  if (row.tuteeId)
    return tx.tutee.findUniqueOrThrow({ where: { id: row.tuteeId } });
  const input = surveyInput.parse(currentStudentSignupPayload(row));
  if (!(await validateChoices(tx, input)))
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "The requested subjects or time slots are no longer available. Contact the team.",
    });
  const student = await tx.tutee.create({
    data: {
      // Materializing demand creates a directory source, never a login. The
      // later mailbox-confirmed ownership transaction attaches its exact owner.
      personId: (await tx.person.create({ data: {} })).id,
      // Staff may materialize a verified intake before the account-link step.
      // Preserve every explicit field here; the canonical account can mirror over it later.
      firstName: input.firstName,
      lastName: input.lastName,
      preferredName: input.preferredName,
      alternativeNames: input.alternativeNames,
      englishName: input.englishName,
      email: row.email,
      phone: input.phone ?? null,
      preferredContact: input.preferredContact,
      gradeLevel: input.gradeLevel ?? null,
      firstChoiceId: input.firstChoiceId,
      secondChoiceId: input.secondChoiceId ?? null,
      status: "PENDING",
      signedRulebook: true,
      signatureName: input.signatureName,
      signedAt: row.submittedAt,
      signupSubmittedAt: row.submittedAt,
      signupSource: "SELF_SERVICE",
      intakeTermId: row.intakeTermId,
      availabilities: { create: input.slotIds.map((slotId) => ({ slotId })) },
    },
  });
  await tx.studentSurvey.update({
    where: { id: row.id },
    data: { tuteeId: student.id },
  });
  return student;
}
