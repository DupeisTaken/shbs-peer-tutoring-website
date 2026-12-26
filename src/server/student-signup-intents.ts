import { normalizeEmailCode } from "~/lib/registration-code";
import { normalizeEmailLocale, type EmailLocale } from "~/lib/email-locale";
import { accountEmailLocale } from "./email/recipient-locale";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import type { Prisma, StudentSignupIntent } from "../../generated/prisma";
import { surveyInput } from "~/lib/student-signup";
import type { z } from "zod";
import type { recoveryDraftReference } from "~/lib/recovery-workflow";
import {
  currentStudentSignupPayload,
  nextStudentSignupEditedAt,
  studentSignupIntentDigest,
  studentSignupIntentExpiresAt,
  studentSignupLocalAnswers,
} from "./student-signup-answers";
import {
  normalizeStudentSignupAnswers,
  assignedSignupSubjects,
  droppedSignupSubjects,
  assertSignupEditPeriod,
  assertSignupTuteeActive,
} from "./student-signup-editor";
import { ownedStudentIds } from "./student-ownership";
import { currentPolicy, lockPolicy } from "./policy-acceptance";
import { getSignupSettings } from "./program/signup-fields";
import { normalizeTuteeFields, missingTuteeFields } from "~/lib/signup-fields";
import { recruitmentStatus, recruitmentWindow } from "~/lib/recruitment";
import { lockCatalogue } from "./qualifications";
import { lockUsernameNamespace } from "./auth/username";
import { lockStudentRequestReview } from "./request-invalidity";
import { lockAccountProfile } from "./account-profile";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "./transactions";
import {
  confirmSurvey,
  assertIntakeEligibility,
  CURRENT_SURVEY_EMAIL_CODE_VERSION,
  surveyEmailCode,
  freshSurveyToken,
  recordPublicSignupEmailConfirmation,
} from "./student-survey";
import { emailSender, isEmailDeliveryAvailable } from "./email/sender";
import { tutoringSignupEmailCopy } from "./email/direct-email-copy";
import { emailOrigin } from "./email/urls";
import { requireSchoolParticipation } from "./school-departure";
import { signupRejected, tryWithSignupLease } from "./signup-admission";
import { getProgramTimeZone } from "./program/time-zone";
import { expireStudentRequests } from "./student-request-state";
import { remainingActiveSubjectCount } from "~/lib/subject-drop";

type Input = z.infer<typeof surveyInput>;
const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");
export const studentSignupAdmissionLane = (key: string) =>
  `tutee-intent:${hashKey(key)}`;
const inputDigest = (input: Input) =>
  studentSignupIntentDigest(JSON.parse(JSON.stringify(input)));
const invalid = () =>
  new TRPCError({ code: "BAD_REQUEST", message: "INVITATION_INVALID" });

async function emailOwner(db: DomainDb, email: string) {
  return db.user.findFirst({
    where: {
      OR: [
        { email },
        { emails: { some: { email, verifiedAt: { not: null } } } },
      ],
    },
  });
}
function receipt(row: StudentSignupIntent) {
  // A random accepted-intent key recovers only its own nonprivate acknowledgement.
  // It grants neither a mailbox proof nor account/record access.
  return { ok: true, emailSent: !!row.emailSentAt, intentId: row.id };
}
export async function recoverStudentSignupIntent(
  db: DomainDb,
  input: Input,
  clientKey: string,
  submittedByUserId?: string,
  ownAdmission = false,
) {
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, `student-signup-intent:${hashKey(clientKey)}`);
    const row = await tx.studentSignupIntent.findUnique({
      where: { keyHash: hashKey(clientKey) },
    });
    if (!row) {
      if (
        !ownAdmission &&
        (await tx.signupLease.findFirst({
          where: {
            slot: `${studentSignupAdmissionLane(clientKey)}:1`,
            expiresAt: { gt: new Date() },
          },
          select: { slot: true },
        }))
      )
        signupRejected(5);
      return null;
    }
    if (
      row.inputHash !== inputDigest(input) ||
      (row.submittedByUserId && row.submittedByUserId !== submittedByUserId)
    )
      throw new TRPCError({
        code: "CONFLICT",
        message: "SIGNUP_RETRY_CHANGED",
      });
    return receipt(row);
  });
}

/** Save new demand immediately, but stage a replacement independently. The live request's
 * verification token, first priority and answers remain usable until an authorized review. */
export async function stageStudentSignupIntent(
  db: DomainDb,
  posted: Input,
  clientKey: string,
  submittedByUserId?: string,
  recoveryDraft?: z.infer<typeof recoveryDraftReference>,
  pageLocale: EmailLocale = "en",
) {
  if (!isEmailDeliveryAvailable("PROGRAM"))
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Email delivery is unavailable. Contact the team.",
    });
  await expireStudentRequests(db);
  const result = await inTransaction(db, async (tx) => {
    // Canonical order: program:period -> username-namespace -> account-profile + User FOR UPDATE
    // -> policy:tutee-policy -> course-catalogue -> student-signup-intent / student-survey.
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    const existingIntent = await tx.studentSignupIntent.findUnique({
      where: { keyHash: hashKey(clientKey) },
      select: { id: true },
    });
    let term: Awaited<ReturnType<typeof tx.term.findFirst>> = null;
    if (!existingIntent) {
      term = await tx.term.findFirst({
        where: { active: true },
        orderBy: { createdAt: "desc" },
      });
      // Recover an accepted intent above first. A new draft must never be silently
      // enrolled into a different quarter after a manual or scheduled refresh.
      if (term && posted.expectedTermId && term.id !== posted.expectedTermId)
        throw new TRPCError({
          code: "CONFLICT",
          message: "SIGNUP_PERIOD_CHANGED",
        });
      if (!term || recruitmentStatus(recruitmentWindow(term, "tutee")) !== "open")
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "Tutee recruitment is currently closed. You can still preview the form.",
        });
    }
    let account = await emailOwner(tx, posted.email);
    if (account) {
      await lockAccountProfile(tx, account.id);
      account = await tx.user.findUniqueOrThrow({ where: { id: account.id } });
    }
    await lockPolicy(tx, "tutee-policy");
    await lockCatalogue(tx);
    await lockEntity(tx, `student-signup-intent:${hashKey(clientKey)}`);
    const prior = await recoverStudentSignupIntent(
      tx,
      posted,
      clientKey,
      submittedByUserId,
      true,
    );
    if (prior) return { prior, intent: null };
    if (!term) {
      term = await tx.term.findFirst({
        where: { active: true },
        orderBy: { createdAt: "desc" },
      });
      if (term && posted.expectedTermId && term.id !== posted.expectedTermId)
        throw new TRPCError({
          code: "CONFLICT",
          message: "SIGNUP_PERIOD_CHANGED",
        });
      if (!term || recruitmentStatus(recruitmentWindow(term, "tutee")) !== "open")
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "Tutee recruitment is currently closed. You can still preview the form.",
        });
    }
    if (account) {
      await requireSchoolParticipation(tx, account.id);
      if (account.mergedIntoId || account.suspendedAt || account.recoveryVoidedAt)
        throw new TRPCError({ code: "FORBIDDEN" });
    }
    await lockEntity(tx, `student-survey:${posted.email}`);
    const owned = account ? await ownedStudentIds(tx, account.id) : [];
    const addresses = account
      ? [
          account.email,
          ...(
            await tx.accountEmail.findMany({
              where: { userId: account.id, verifiedAt: { not: null } },
              select: { email: true },
            })
          ).map((a) => a.email),
        ]
      : [posted.email];
    const candidates = await tx.studentSurvey.findMany({
      where: {
        intakeTermId: term.id,
        state: "OPEN",
        OR: [
          { email: { in: [...new Set([posted.email, ...addresses])] } },
          ...(owned.length ? [{ tuteeId: { in: owned } }] : []),
        ],
      },
      orderBy: { submittedAt: "asc" },
      take: 2,
    });
    if (candidates.length > 1)
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Multiple current requests need staff review before replacement.",
      });
    let row = candidates[0] ?? null;
    if (row) {
      await lockStudentRequestReview(tx, row);
      row = await tx.studentSurvey.findUniqueOrThrow({ where: { id: row.id } });
    }
    await assertIntakeEligibility(tx, term.id, posted.email, account, row?.id);
    const locked = row?.tuteeId
      ? await assignedSignupSubjects(tx, row)
      : { subjectIds: [], unresolved: false };
    const previousStagePayload = row ? currentStudentSignupPayload(row) : null;
    const stagedDropped = row
      ? await droppedSignupSubjects(tx, row.id, [
          typeof previousStagePayload?.firstChoiceId === "string"
            ? previousStagePayload.firstChoiceId
            : null,
          typeof previousStagePayload?.secondChoiceId === "string"
            ? previousStagePayload.secondChoiceId
            : null,
        ])
      : { subjectIds: [], lockedSubjectIds: [], entries: [] };
    const stageRetainedSubjectIds = [
      ...new Set([...locked.subjectIds, ...stagedDropped.subjectIds]),
    ];
    const answers = await normalizeStudentSignupAnswers(
      tx,
      posted,
      stageRetainedSubjectIds,
      undefined,
      "WRITE",
      stagedDropped.subjectIds,
    );
    const fields = (await getSignupSettings(tx)).tutee;
    const input = { ...normalizeTuteeFields(posted, fields), ...answers };
    if (missingTuteeFields(input, fields).length)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Complete the required signup fields.",
      });
    const policy = await currentPolicy(tx, "tutee-policy");
    if (policy.revision !== input.policyRevision)
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "The policy changed. Read the current policy before submitting.",
      });
    const receivedAt = new Date();
    const emailLocale = normalizeEmailLocale(
      account?.emailLocale ?? pageLocale,
    );
    row ??= await tx.studentSurvey.create({
      data: {
        email: input.email,
        emailLocale,
        intakeTermId: term.id,
        payload: {
          ...input,
          academicAccountId: account?.id ?? null,
          academicProfileVersion: account?.profileVersion ?? null,
        },
        policyRevision: policy.revision,
        policySnapshot: policy.documents,
        submittedAt: receivedAt,
        tokenHash: hashKey(randomBytes(32).toString("hex")),
        emailCodeVersion: CURRENT_SURVEY_EMAIL_CODE_VERSION,
        expiresAt: new Date(+receivedAt + 86400000),
      },
    });
    await assertSignupEditPeriod(tx, row);
    await assertSignupTuteeActive(tx, row.tuteeId);
    const expiresAt = studentSignupIntentExpiresAt(receivedAt, row);
    const intent = await tx.studentSignupIntent.create({
      data: {
        keyHash: hashKey(clientKey),
        inputHash: inputDigest(posted),
        email: input.email,
        emailLocale,
        submittedByUserId: submittedByUserId ?? null,
        accountId: account?.id ?? null,
        sessionVersion: account?.sessionVersion ?? null,
        surveyId: row.id,
        expectedVersion: row.currentVersion,
        payload: input,
        policySnapshot: policy.documents,
        tokenHash: hashKey(randomBytes(32).toString("hex")),
        emailCodeVersion: CURRENT_SURVEY_EMAIL_CODE_VERSION,
        expiresAt,
        receivedAt,
      },
    });
    // Draft adoption is part of the newly admitted signup transaction. A failed
    // owner/source/version check cannot leave a committed request or sent mail.
    if (recoveryDraft) {
      if (!submittedByUserId) throw new TRPCError({ code: "UNAUTHORIZED" });
      const { consumeRecoveryWorkflowDraft } =
        await import("./recovery/workflow-draft");
      await consumeRecoveryWorkflowDraft(
        tx,
        { ...recoveryDraft, surveyId: row.id },
        { id: submittedByUserId },
        { prelockedProfile: true },
      );
    }
    return { intent, prior: null };
  }, recoveryDraft ? { isolationLevel: "Serializable" } : undefined);
  if (result.prior) return result.prior;
  const intent = result.intent;
  const sent = await sendStudentSignupIntent(db, intent);
  if (sent)
    await db.studentSignupIntent.updateMany({
      where: { id: intent.id, completedAt: null, tokenHash: intent.tokenHash },
      data: { emailSentAt: new Date() },
    });
  return receipt(
    await db.studentSignupIntent.findUniqueOrThrow({
      where: { id: intent.id },
    }),
  );
}

async function sendStudentSignupIntent(
  db: DomainDb,
  intent: StudentSignupIntent,
) {
  try {
    const timeZone = await getProgramTimeZone(db);
    const url = `${emailOrigin()}/tutee-signup/account?intent=${intent.id}`;
    await emailSender.send({
      category: "PROGRAM",
      signup: true,
      to: intent.email,
      ...tutoringSignupEmailCopy({
        locale: await accountEmailLocale(
          db,
          intent.accountId,
          normalizeEmailLocale(intent.emailLocale),
        ),
        code: surveyEmailCode(intent.tokenHash, intent.emailCodeVersion),
        url,
        deadline: { at: intent.expiresAt, timeZone },
      }),
    });
    return true;
  } catch {
    return false;
  }
}

/** Source validation is request-specific and does not require the live survey token to rotate. */
export async function validStudentSignupIntent(db: DomainDb, id: string) {
  const intent = await db.studentSignupIntent.findUnique({ where: { id } });
  if (
    !intent ||
    intent.completedAt ||
    intent.expiresAt <= new Date() ||
    intent.attempts >= 6
  )
    throw invalid();
  const row = await db.studentSurvey.findUniqueOrThrow({
    where: { id: intent.surveyId },
  });
  await assertSignupEditPeriod(db, row);
  if (row.invalidatedAt && !row.confirmedAt) throw invalid();
  if (row.currentVersion !== intent.expectedVersion)
    throw new TRPCError({ code: "CONFLICT", message: "SIGNUP_INTENT_STALE" });
  const owner = await emailOwner(db, intent.email);
  if (
    intent.accountId &&
    (owner?.id !== intent.accountId ||
      owner.sessionVersion !== intent.sessionVersion)
  )
    throw invalid();
  return { intent, row };
}

export async function verifyStudentSignupIntent(
  db: DomainDb,
  id: string,
  email: string,
  code: string,
) {
  const verified = await inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await lockEntity(tx, `student-signup-intent-id:${id}`);
    const { intent } = await validStudentSignupIntent(tx, id);
    if (intent.email !== email) return false;
    if (
      surveyEmailCode(intent.tokenHash, intent.emailCodeVersion) !==
      normalizeEmailCode(code)
    ) {
      await tx.studentSignupIntent.update({
        where: { id },
        data: { attempts: { increment: 1 } },
      });
      return false;
    }
    if (!intent.verifiedAt)
      await tx.studentSignupIntent.update({
        where: { id },
        data: { verifiedAt: new Date() },
      });
    await recordPublicSignupEmailConfirmation(tx, intent.surveyId);
    return true;
  });
  if (!verified) throw invalid();
  return validStudentSignupIntent(db, id);
}

export async function resendStudentSignupIntent(
  db: DomainDb,
  id: string,
  email: string,
) {
  // Serialize resends per intent across SMTP without holding a DB transaction so
  // concurrent retries cannot deliver two codes where the newer inbox email loses CAS.
  const lease = await tryWithSignupLease(
    db,
    `signup-intent-resend:${hashKey(id)}`,
    async () => {
      const intent = await inTransaction(db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await lockCatalogue(tx);
        await lockEntity(tx, `student-signup-intent-id:${id}`);
        const source = await validStudentSignupIntent(tx, id);
        await lockStudentRequestReview(tx, source.row);
        const fresh = await validStudentSignupIntent(tx, id);
        if (fresh.intent.email !== email) throw invalid();
        return fresh.intent;
      });
      // Rotate only this staged challenge after delivery succeeds; original request proof is untouched.
      const replacement = {
        ...intent,
        tokenHash: hashKey(
          freshSurveyToken(intent.tokenHash, intent.emailCodeVersion),
        ),
        emailCodeVersion: CURRENT_SURVEY_EMAIL_CODE_VERSION,
      };
      const sent = await sendStudentSignupIntent(db, replacement);
      if (sent)
        await inTransaction(db, async (tx) => {
          await lockEntity(tx, "program:period");
          await lockUsernameNamespace(tx);
          await lockCatalogue(tx);
          await lockEntity(tx, `student-signup-intent-id:${id}`);
          const source = await validStudentSignupIntent(tx, id);
          await lockStudentRequestReview(tx, source.row);
          const fresh = await validStudentSignupIntent(tx, id);
          if (fresh.intent.tokenHash !== intent.tokenHash)
            throw new TRPCError({
              code: "CONFLICT",
              message: "SIGNUP_INTENT_STALE",
            });
          await tx.studentSignupIntent.update({
            where: { id },
            data: {
              tokenHash: replacement.tokenHash,
              emailCodeVersion: replacement.emailCodeVersion,
              attempts: 0,
              verifiedAt: null,
              emailSentAt: new Date(),
            },
          });
        });
      return { emailSent: sent };
    },
    1,
  );
  if (!lease.acquired) {
    const { intent } = await validStudentSignupIntent(db, id);
    if (intent.email !== email) throw invalid();
    return { emailSent: false };
  }
  return lease.value;
}

/** Shared invitation redemption calls this only after exact mailbox proof and established
 * account authentication/MFA. Its source write commits with the existing envelope receipt. */
export async function completeStudentSignupIntent(
  tx: TransactionDb,
  id: string,
  authenticatedUserId?: string,
  password?: string,
) {
  await lockEntity(tx, "program:period");
  await lockUsernameNamespace(tx);
  const preflight = await tx.studentSignupIntent.findUnique({
    where: { id },
    select: { email: true },
  });
  let owner = preflight ? await emailOwner(tx, preflight.email) : null;
  if (owner) {
    await lockAccountProfile(tx, owner.id);
    owner = await tx.user.findUnique({ where: { id: owner.id } });
  }
  await lockCatalogue(tx);
  const initial = await validStudentSignupIntent(tx, id);
  await lockStudentRequestReview(tx, initial.row);
  const { intent, row } = await validStudentSignupIntent(tx, id);
  if (!intent.verifiedAt) throw invalid();
  if (owner) {
    if (owner.id !== authenticatedUserId)
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "INVITATION_SIGN_IN_REQUIRED",
      });
    await requireSchoolParticipation(tx, owner.id);
    if (
      row.confirmedAt &&
      (!row.tuteeId ||
        !(await ownedStudentIds(tx, owner.id)).includes(row.tuteeId))
    )
      throw new TRPCError({ code: "FORBIDDEN" });
  } else if (row.confirmedAt) throw invalid();
  await assertIntakeEligibility(
    tx,
    row.intakeTermId,
    intent.email,
    owner,
    row.id,
  );
  await assertSignupTuteeActive(tx, row.tuteeId);
  const posted = surveyInput.parse(intent.payload);
  const assigned = row.tuteeId
    ? await assignedSignupSubjects(tx, row)
    : { subjectIds: [], unresolved: false };
  if (assigned.unresolved)
    throw new TRPCError({
      code: "CONFLICT",
      message: "SIGNUP_ASSIGNMENT_UNKNOWN",
    });
  if (owner?.suspendedAt || owner?.mergedIntoId || owner?.recoveryVoidedAt)
    throw new TRPCError({ code: "FORBIDDEN" });
  const now = new Date();
  const previousPayload = currentStudentSignupPayload(row);
  const dropped = await droppedSignupSubjects(
    tx,
    row.id,
    [
      typeof previousPayload.firstChoiceId === "string"
        ? previousPayload.firstChoiceId
        : null,
      typeof previousPayload.secondChoiceId === "string"
        ? previousPayload.secondChoiceId
        : null,
    ],
    now,
  );
  const retainedSubjectIds = [
    ...new Set([...assigned.subjectIds, ...dropped.subjectIds]),
  ];
  const lockedSubjectIds = [
    ...new Set([...assigned.subjectIds, ...dropped.lockedSubjectIds]),
  ];
  // Stage-time checks do not authorize stale catalog/configuration at final review.
  const normalized = await normalizeStudentSignupAnswers(
    tx,
    posted,
    retainedSubjectIds,
    undefined,
    "WRITE",
    dropped.subjectIds,
  );
  const fields = (await getSignupSettings(tx)).tutee;
  // Normalize once for current answers, retaining locked hidden second choices. Staged
  // explicit consent stays exact evidence even if signature visibility changes meanwhile.
  const accepted = {
    ...normalizeTuteeFields(posted, fields),
    ...normalized,
    signatureName: posted.signatureName,
  };
  if (missingTuteeFields(accepted, fields).length)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Complete the current required signup fields.",
    });
  const answers = studentSignupLocalAnswers(accepted) as Prisma.InputJsonObject;
  const selected = [accepted.firstChoiceId, accepted.secondChoiceId].filter(
    (subjectId): subjectId is string =>
      typeof subjectId === "string" && subjectId.length > 0,
  );
  if (lockedSubjectIds.some((subjectId) => !selected.includes(subjectId)))
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "SIGNUP_ASSIGNED_SUBJECT_LOCKED",
    });
  const remainingDroppedIds = dropped.subjectIds.filter((subjectId) =>
    selected.includes(subjectId),
  );
  if (remainingActiveSubjectCount(selected, remainingDroppedIds) < 1)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Keep at least one active subject on your request, or apply to leave the current period.",
    });
  const changedDroppedEntries = dropped.entries.filter(
    (entry) => !selected.includes(entry.subjectId),
  );
  if (changedDroppedEntries.length > 0) {
    await tx.studentRequestReview.updateMany({
      where: {
        id: { in: changedDroppedEntries.map((entry) => entry.reviewId) },
        surveyId: row.id,
        kind: "SUBJECT_DROP",
        state: "APPROVED",
        reopenedAt: null,
      },
      data: { reopenedAt: now },
    });
  }
  // Each deliberate new intent records explicit consent, even when answers match.
  // Only the same accepted intent's response recovery is deduplicated.
  const version = row.currentVersion + 1;
  {
    await tx.studentSurvey.update({
      where: { id: row.id },
      data: {
        currentPayload: answers,
        emailLocale: intent.emailLocale,
        currentVersion: version,
        editedAt: nextStudentSignupEditedAt(row, answers, now),
        ...(changedDroppedEntries.length > 0 ? { priorityAt: now } : {}),
      },
    });
  }
  if (!row.confirmedAt)
    await confirmSurvey(tx, row.tokenHash, password, {
      tokenIsDigest: true,
      authenticatedUserId: owner?.id,
      verifiedSignupIntentId: intent.id,
    });
  const account = await emailOwner(tx, intent.email);
  if (!account) throw invalid();
  await tx.studentSignupRevision.create({
    data: {
      surveyId: row.id,
      expectedVersion: row.currentVersion,
      version,
      actorUserId: account.id,
      actorUserName: account.name,
      clientKey: randomUUID(),
      inputHash: intent.inputHash,
      answers,
      policyRevision: posted.policyRevision,
      policySnapshot: intent.policySnapshot as Prisma.InputJsonValue,
      signatureName: posted.signatureName,
      policyAcceptedAt: intent.receivedAt,
    },
  });
  const updated = await tx.studentSurvey.findUniqueOrThrow({
    where: { id: row.id },
  });
  if (updated.tuteeId) {
    await tx.tutee.update({
      where: { id: updated.tuteeId },
      data: {
        phone: accepted.phone ?? null,
        preferredContact: accepted.preferredContact,
        firstChoiceId: accepted.firstChoiceId,
        secondChoiceId: accepted.secondChoiceId ?? null,
      },
    });
    await tx.tuteeAvailability.deleteMany({
      where: { tuteeId: updated.tuteeId },
    });
    await tx.tuteeAvailability.createMany({
      data: accepted.slotIds.map((slotId) => ({
        tuteeId: updated.tuteeId!,
        slotId,
      })),
    });
  }
  await tx.policyAcceptance.upsert({
    where: {
      userId_slug_revision: {
        userId: account.id,
        slug: "tutee-policy",
        revision: posted.policyRevision,
      },
    },
    update: {},
    create: {
      userId: account.id,
      slug: "tutee-policy",
      revision: posted.policyRevision,
      snapshot: intent.policySnapshot as Prisma.InputJsonValue,
      signature: posted.signatureName,
      acceptedAt: intent.receivedAt,
    },
  });
  await tx.studentSignupIntent.update({
    where: { id },
    data: {
      completedAt: new Date(),
      completedUserId: account.id,
      resultVersion: version,
    },
  });
}
