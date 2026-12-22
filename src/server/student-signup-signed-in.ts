import { createHash, randomBytes, randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import type { z } from "zod";
import type { Prisma } from "../../generated/prisma";
import { normalizeGrade } from "~/lib/academics";
import { normalizeEmailLocale } from "~/lib/email-locale";
import type { recoveryDraftReference } from "~/lib/recovery-workflow";
import { missingTuteeFields, normalizeTuteeFields } from "~/lib/signup-fields";
import { recruitmentStatus, recruitmentWindow } from "~/lib/recruitment";
import {
  signedInSurveyAnswersInput,
  surveyInput,
} from "~/lib/student-signup";
import { accountAcademics, applyAcademicIntake } from "./academics";
import { lockAccountProfile, updateAccountProfile } from "./account-profile";
import { recordAudit } from "./audit/log";
import {
  canonicalAccountDisplayName,
  resolveSignedInSignupAccount,
} from "./auth/signed-in-signup";
import { ensureUserUsername } from "./auth/username";
import { currentPolicy, lockPolicy } from "./policy-acceptance";
import { ensureNameFallbackForRole } from "./program/name-fields";
import {
  assertOfferedGrade,
  assertPrimaryName,
} from "./program/profile-policy";
import { getSignupSettings } from "./program/signup-fields";
import { lockCatalogue } from "./qualifications";
import {
  assertRequestProcessable,
  lockStudentRequestReview,
} from "./request-invalidity";
import { requireSchoolParticipation } from "./school-departure";
import { ownedStudentIds, retainStudentOwnership } from "./student-ownership";
import {
  nextStudentSignupEditedAt,
  studentSignupIntentDigest,
  studentSignupLocalAnswers,
} from "./student-signup-answers";
import {
  assertSignupEditPeriod,
  assertSignupTuteeActive,
  assignedSignupSubjects,
  normalizeStudentSignupAnswers,
} from "./student-signup-editor";
import {
  assertIntakeEligibility,
  materializeStudent,
} from "./student-survey";
import { expireStudentRequests } from "./student-request-state";
import { inTransaction, lockEntity, type DomainDb } from "./transactions";

type SignedInAnswers = z.infer<typeof signedInSurveyAnswersInput>;

const hashKey = (key: string) =>
  createHash("sha256").update(key).digest("hex");

function signedInDigest(answers: SignedInAnswers) {
  return studentSignupIntentDigest(
    JSON.parse(JSON.stringify(answers)) as Record<string, unknown>,
  );
}

/**
 * Recover an already-committed signed-in tutoring signup by its client UUID so
 * lost-response retries never duplicate demand or fail after period rollover.
 */
export async function recoverSignedInStudentSignup(
  db: DomainDb,
  userId: string,
  answers: SignedInAnswers,
  clientKey: string,
) {
  const keyHash = hashKey(clientKey);
  const digest = signedInDigest(answers);
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, `student-signup-intent:${keyHash}`);
    const row = await tx.studentSignupIntent.findUnique({
      where: { keyHash },
    });
    if (!row) return null;
    if (
      row.submittedByUserId !== userId ||
      row.inputHash !== digest ||
      !row.completedAt
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "SIGNUP_RETRY_CHANGED",
      });
    }
    return {
      ok: true as const,
      confirmed: true as const,
      intentId: row.id,
      surveyId: row.surveyId,
    };
  });
}

/**
 * Directly create and confirm a tutoring request for a signed-in verified account
 * without asking for an email address, sending a verification code, or requiring SMTP.
 */
export async function submitSignedInStudentSignup(
  db: DomainDb,
  userId: string,
  rawAnswers: SignedInAnswers,
  clientKey: string,
  recoveryDraft?: z.infer<typeof recoveryDraftReference>,
) {
  const answersInput = signedInSurveyAnswersInput.parse(rawAnswers);
  const keyHash = hashKey(clientKey);
  const digest = signedInDigest(answersInput);
  await expireStudentRequests(db);

  return inTransaction(
    db,
    async (tx) => {
    // Canonical order: program:period -> username-namespace -> account-profile + User FOR UPDATE
    // -> policy:tutee-policy -> course-catalogue -> student-signup-intent / student-survey.
    await lockEntity(tx, "program:period");
    await lockAccountProfile(tx, userId);
    await lockPolicy(tx, "tutee-policy");
    await lockCatalogue(tx);
    await lockEntity(tx, `student-signup-intent:${keyHash}`);

    const priorIntent = await tx.studentSignupIntent.findUnique({
      where: { keyHash },
    });
    if (priorIntent) {
      if (
        priorIntent.submittedByUserId !== userId ||
        priorIntent.inputHash !== digest ||
        !priorIntent.completedAt
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "SIGNUP_RETRY_CHANGED",
        });
      }
      return {
        ok: true as const,
        confirmed: true as const,
        intentId: priorIntent.id,
        surveyId: priorIntent.surveyId,
      };
    }

    const resolved = await resolveSignedInSignupAccount(tx, userId);
    if (!resolved) throw new TRPCError({ code: "FORBIDDEN" });
    if (!resolved.ready) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "EMAIL_VERIFICATION_REQUIRED",
      });
    }
    const { user, verifiedEmails } = resolved;
    await requireSchoolParticipation(tx, user.id);

    const canonicalEmail = user.email.trim().toLowerCase();
    await lockEntity(tx, `student-survey:${canonicalEmail}`);

    const term = await tx.term.findFirst({
      where: { active: true },
      orderBy: { createdAt: "desc" },
    });
    if (term && term.id !== answersInput.expectedTermId) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "SIGNUP_PERIOD_CHANGED",
      });
    }
    if (!term || recruitmentStatus(recruitmentWindow(term, "tutee")) !== "open") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Tutee recruitment is currently closed. You can still preview the form.",
      });
    }

    const owned = await ownedStudentIds(tx, user.id);
    const candidates = await tx.studentSurvey.findMany({
      where: {
        intakeTermId: term.id,
        state: "OPEN",
        OR: [
          { email: { in: verifiedEmails } },
          ...(owned.length ? [{ tuteeId: { in: owned } }] : []),
        ],
      },
      orderBy: { submittedAt: "asc" },
      take: 2,
    });
    if (candidates.length > 1) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Multiple current requests need staff review before replacement.",
      });
    }
    let row = candidates[0] ?? null;
    if (row) {
      await lockStudentRequestReview(tx, row);
      row = await tx.studentSurvey.findUniqueOrThrow({ where: { id: row.id } });
      if (row.confirmedAt) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "You already have a current request. Sign in to manage it.",
        });
      }
      assertRequestProcessable(row);
      if (row.verificationDueAt && row.verificationDueAt <= new Date()) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "INVITATION_INVALID",
        });
      }
      await assertSignupEditPeriod(tx, row);
      await assertSignupTuteeActive(tx, row.tuteeId);
    }

    await assertIntakeEligibility(tx, term.id, canonicalEmail, user, row?.id);

    const locked = row?.tuteeId
      ? await assignedSignupSubjects(tx, row)
      : { subjectIds: [], unresolved: false };
    if (locked.unresolved) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "SIGNUP_ASSIGNMENT_UNKNOWN",
      });
    }

    const displayName = canonicalAccountDisplayName(user);
    const fullPosted = surveyInput.parse({
      ...answersInput,
      email: canonicalEmail,
      englishName: displayName,
      firstName: user.firstName ?? undefined,
      lastName: user.lastName ?? undefined,
      preferredName: user.preferredName ?? undefined,
      alternativeNames: user.alternativeNames ?? undefined,
    });
    const normalizedChoices = await normalizeStudentSignupAnswers(
      tx,
      fullPosted,
      locked.subjectIds,
      undefined,
      "WRITE",
      [],
      { preserveVerifiedAccountName: true },
    );
    const fields = (await getSignupSettings(tx)).tutee;
    const accepted = {
      ...normalizeTuteeFields(fullPosted, fields),
      ...normalizedChoices,
    };
    if (missingTuteeFields(accepted, fields).length) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Complete the required signup fields.",
      });
    }
    const selected = [accepted.firstChoiceId, accepted.secondChoiceId];
    if (locked.subjectIds.some((subjectId) => !selected.includes(subjectId))) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "SIGNUP_ASSIGNED_SUBJECT_LOCKED",
      });
    }

    const policy = await currentPolicy(tx, "tutee-policy");
    if (policy.revision !== answersInput.policyRevision) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "The policy changed. Read the current policy before submitting.",
      });
    }

    // Verified existing accounts keep their canonical name (grandfathered through intake).
    await assertPrimaryName(
      tx,
      user.name ?? displayName,
      user.name ?? displayName,
    );
    await assertOfferedGrade(tx, normalizeGrade(accepted.gradeLevel).gradeLevel);

    const now = new Date();
    const emailLocale = normalizeEmailLocale(user.emailLocale);
    const localAnswers = studentSignupLocalAnswers(
      accepted,
    ) as Prisma.InputJsonObject;
    const priorVersion = row?.currentVersion ?? 0;
    const nextVersion = priorVersion + 1;

    if (!row) {
      row = await tx.studentSurvey.create({
        data: {
          email: canonicalEmail,
          emailLocale,
          intakeTermId: term.id,
          payload: {
            ...accepted,
            academicAccountId: user.id,
            academicProfileVersion: user.profileVersion,
          },
          currentPayload: localAnswers,
          currentVersion: nextVersion,
          policyRevision: policy.revision,
          policySnapshot: policy.documents,
          submittedAt: now,
          confirmedAt: now,
          publicSignupEmailConfirmedAt: now,
          tokenHash: hashKey(randomBytes(32).toString("hex")),
          emailCodeVersion: 1,
          expiresAt: new Date(+now + 86400000),
        },
      });
    } else {
      row = await tx.studentSurvey.update({
        where: { id: row.id },
        data: {
          currentPayload: localAnswers,
          emailLocale,
          currentVersion: nextVersion,
          editedAt: nextStudentSignupEditedAt(row, localAnswers, now),
          confirmedAt: now,
          publicSignupEmailConfirmedAt: row.publicSignupEmailConfirmedAt ?? now,
        },
      });
    }

    if (recoveryDraft) {
      // Adopt the recovery draft BEFORE materializeStudent / User.studentId update /
      // updateAccountProfile mutates the owner's active tutee pointer or shared Person
      // revision, so exactOwner verifies the untouched pre-submission source binding.
      // Any later failure in this Serializable transaction rolls back the adoption too.
      const { consumeRecoveryWorkflowDraft } =
        await import("./recovery/workflow-draft");
      await consumeRecoveryWorkflowDraft(
        tx,
        { ...recoveryDraft, surveyId: row.id },
        { id: user.id },
        { prelockedProfile: true },
      );
    }

    const wasAlreadyMaterialized = Boolean(row.tuteeId);
    const student = await materializeStudent(tx, row);
    if (wasAlreadyMaterialized) {
      await tx.tutee.update({
        where: { id: student.id },
        data: {
          phone: accepted.phone ?? null,
          preferredContact: accepted.preferredContact,
          gradeLevel: accepted.gradeLevel ?? null,
          firstChoiceId: accepted.firstChoiceId,
          secondChoiceId: accepted.secondChoiceId ?? null,
        },
      });
      await tx.tuteeAvailability.deleteMany({
        where: { tuteeId: student.id },
      });
      await tx.tuteeAvailability.createMany({
        data: accepted.slotIds.map((slotId) => ({
          tuteeId: student.id,
          slotId,
        })),
      });
    }

    if (user.studentId) {
      await retainStudentOwnership(tx, user.id, user.studentId);
    }
    await retainStudentOwnership(tx, user.id, student.id);

    if (user.role === "VIEWER") {
      await ensureNameFallbackForRole(tx, user.id, "STUDENT");
    }
    await tx.user.update({
      where: { id: user.id },
      data: {
        studentId: student.id,
        tuteeMember: true,
        ...(user.role === "VIEWER" ? { role: "STUDENT" as const } : {}),
      },
    });

    await applyAcademicIntake(
      tx,
      user.id,
      accepted.gradeLevel,
      term.schoolYear ?? null,
      row.submittedAt,
      "VERIFIED_SURVEY",
      user.profileVersion,
    );
    await updateAccountProfile(tx, user.id);
    const academic = (await accountAcademics(tx, user.id)).academic;
    await ensureUserUsername(user.id, tx, {
      verifiedStudent: true,
      graduationYear: academic.confirmedAt
        ? academic.expectedGraduationYear
        : null,
    });

    await tx.policyAcceptance.upsert({
      where: {
        userId_slug_revision: {
          userId: user.id,
          slug: "tutee-policy",
          revision: policy.revision,
        },
      },
      update: {},
      create: {
        userId: user.id,
        slug: "tutee-policy",
        revision: policy.revision,
        snapshot: policy.documents,
        signature: accepted.signatureName,
        acceptedAt: now,
      },
    });

    await tx.studentSignupRevision.create({
      data: {
        surveyId: row.id,
        expectedVersion: priorVersion,
        version: nextVersion,
        actorUserId: user.id,
        actorUserName: user.name,
        clientKey: randomUUID(),
        inputHash: digest,
        answers: localAnswers,
        policyRevision: policy.revision,
        policySnapshot: policy.documents,
        signatureName: accepted.signatureName,
        policyAcceptedAt: now,
      },
    });

    const intent = await tx.studentSignupIntent.create({
      data: {
        keyHash,
        inputHash: digest,
        email: canonicalEmail,
        emailLocale,
        submittedByUserId: user.id,
        accountId: user.id,
        sessionVersion: user.sessionVersion,
        surveyId: row.id,
        expectedVersion: priorVersion,
        payload: accepted,
        policySnapshot: policy.documents,
        tokenHash: hashKey(randomBytes(32).toString("hex")),
        emailCodeVersion: 1,
        expiresAt: new Date(+now + 86400000),
        receivedAt: now,
        verifiedAt: now,
        completedAt: now,
        completedUserId: user.id,
        resultVersion: nextVersion,
      },
    });

    await recordAudit(
      {
        userId: user.id,
        userName: user.name ?? displayName,
        role: user.role === "VIEWER" ? "STUDENT" : user.role,
        action: "Submitted signed-in tutoring request",
        entity: "StudentSurvey",
        entityId: row.id,
        operation: "tutee.submitSignedInSurvey",
        before: { confirmed: false, currentVersion: priorVersion },
        after: { confirmed: true, currentVersion: nextVersion },
        ...(recoveryDraft
          ? { effects: { recoveryDraftId: recoveryDraft.draftId } }
          : {}),
      },
      tx,
    );

    return {
      ok: true as const,
      confirmed: true as const,
      intentId: intent.id,
      surveyId: row.id,
    };
    },
    recoveryDraft
      ? { isolationLevel: "Serializable", retrySerialization: true }
      : undefined,
  );
}
