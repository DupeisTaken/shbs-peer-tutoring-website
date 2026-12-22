/** Shared DB-injected signup state and validation. The editor supplies ordinary
 * action-proof consumption; recovery validates its exact transaction binding. */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import {
  INSUFFICIENT_AVAILABILITY_SLOTS_ERROR,
  hasEnoughTuteeAvailabilitySlots,
  surveyInput,
} from "~/lib/student-signup";
import { validateChoices, type ChoiceValidationMode } from "./student-signup-validation";
import {
  currentStudentSignupPayload,
  nextStudentSignupEditedAt,
  studentSignupIntentDigest,
} from "./student-signup-answers";
import { ownedStudentIds } from "./student-ownership";
import { lockStudentRequestReview } from "./request-review";
import { lockAccountProfile } from "./account-profile-lock";
import { lockUsernameNamespace } from "./auth/username-namespace";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "./transactions";
import { getSignupSettings } from "./program/signup-fields";
import { normalizeTuteeFields, missingTuteeFields } from "~/lib/signup-fields";
import {
  configuredNewNames,
  configuredLegacyIntakeName,
  configuredProfileNames,
} from "./program/name-fields";
import {
  assertOfferedGrade,
  assertPrimaryName,
} from "./program/profile-policy";
import { fullPersonName } from "~/lib/person-name";
import { normalizeGrade } from "~/lib/academics";
import { requireSchoolParticipation } from "./school-departure";
import { lockPolicy, requirePolicy } from "./policy-acceptance";
import { recordDomainAudit } from "./audit/evidence";
import { staleConflict } from "./concurrency";
import { lockCatalogue } from "./qualifications";
import type { Prisma } from "../../generated/prisma";
import {
  executionParticipantId,
  pairingEvidenceIds,
} from "./participant-execution";
import { releaseStudentRequestExecution, studentRequestExecutionAssignments, type RequestExecutionSource } from "./student-request-execution";
import {
  activeDroppedSubjectIds,
  canReopenSubjectDrop,
  cooldownLockedDroppedSubjectIds,
  remainingActiveSubjectCount,
} from "~/lib/subject-drop";

// Identity email, original signature and policy evidence are deliberately absent from edits.
export const studentSignupAnswersInput = surveyInput.omit({
  email: true,
  preferredLatinName: true,
  signatureName: true,
  agreed: true,
  policyRevision: true,
});
export const studentSignupEditInput = z
  .object({
    id: z.string().min(1).max(128),
    expectedVersion: z.number().int().nonnegative(),
    clientKey: z.string().uuid(),
    answers: studentSignupAnswersInput,
  })
  .strict();

async function readSignupActor(tx: TransactionDb, userId: string) {
  return typeof tx.user?.findUnique === "function"
    ? tx.user.findUnique({
        where: { id: userId },
        include: { schoolDeparture: { select: { reason: true } } },
      })
    : tx.user.findUniqueOrThrow({
        where: { id: userId },
        include: { schoolDeparture: { select: { reason: true } } },
      });
}

function assertSignupActorEligible(
  user: Awaited<ReturnType<typeof readSignupActor>>,
  management: boolean,
) {
  if (
    !user ||
    user.suspendedAt ||
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    user.schoolDeparture?.reason
  )
    throw new TRPCError({ code: "FORBIDDEN" });
  if (management) {
    if (!["HEAD", "ADMIN"].includes(user.role))
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only Admin or Head can change assigned signup subjects.",
      });
  } else if (user.role === "VIEWER" || !user.tuteeMember) {
    throw new TRPCError({ code: "FORBIDDEN" });
  }
  return user;
}

async function assertOwnedSignupActor(
  tx: TransactionDb,
  userId: string,
  id: string,
) {
  const user = assertSignupActorEligible(
    await readSignupActor(tx, userId),
    false,
  );
  const initial = await tx.studentSurvey.findUnique({ where: { id } });
  if (
    !initial?.tuteeId ||
    !(await ownedStudentIds(tx, userId)).includes(initial.tuteeId)
  )
    throw new TRPCError({ code: "FORBIDDEN" });
  return { user, initial };
}

export async function isSignupTuteeInactive(
  tx: DomainDb,
  tuteeId: string | null | undefined,
): Promise<boolean> {
  if (!tuteeId || typeof tx.tutee?.findUnique !== "function") return false;
  const liveTuteeId =
    typeof tx.participantConsolidation?.findUnique === "function"
      ? await executionParticipantId(tx, "TUTEE", tuteeId)
      : tuteeId;
  const tutee = await tx.tutee.findUnique({
    where: { id: liveTuteeId },
    select: { status: true },
  });
  return tutee?.status === "INACTIVE";
}

export async function assertSignupTuteeActive(
  tx: DomainDb,
  tuteeId: string | null | undefined,
  message = "SIGNUP_EDIT_CLOSED",
): Promise<void> {
  if (await isSignupTuteeInactive(tx, tuteeId))
    throw new TRPCError({ code: "PRECONDITION_FAILED", message });
}

export async function lockedOwnedSignup(
  tx: TransactionDb,
  userId: string,
  id: string,
  management = false,
  options?: { prelockedActor?: boolean; prelockedPolicy?: boolean },
) {
  // Canonical order: program:period -> username-namespace -> account-profile + User
  // -> actor & ownership guards (before touching studentSurvey locks, avoiding
  //    survey-ID existence leakage or foreign student-survey:* locks)
  // -> policy:tutee-policy (when !management) -> course-catalogue -> student-survey.
  if (!options?.prelockedActor) {
    await lockEntity(tx, "program:period");
    await lockAccountProfile(tx, userId);
  }
  const user = assertSignupActorEligible(
    await readSignupActor(tx, userId),
    management,
  );
  const initial = await tx.studentSurvey.findUnique({ where: { id } });
  if (!management) {
    if (
      !initial?.tuteeId ||
      !(await ownedStudentIds(tx, userId)).includes(initial.tuteeId)
    )
      throw new TRPCError({ code: "FORBIDDEN" });
  } else if (!initial) {
    throw new TRPCError({ code: "NOT_FOUND" });
  }
  if (!management && !options?.prelockedPolicy)
    await lockPolicy(tx, "tutee-policy");
  await lockCatalogue(tx);
  await lockStudentRequestReview(tx, initial);
  const row = await tx.studentSurvey.findUnique({ where: { id } });
  if (!management) {
    if (
      !row?.tuteeId ||
      !(await ownedStudentIds(tx, userId)).includes(row.tuteeId)
    )
      throw new TRPCError({ code: "FORBIDDEN" });
  } else if (!row) {
    throw new TRPCError({ code: "NOT_FOUND" });
  }
  return { row, user };
}

/** Intake closing stops new submissions; only the explicit active-period rollover closes edits. */
export async function assertSignupEditPeriod(
  tx: TransactionDb,
  row: {
    state: string;
    intakeTermId: string;
    confirmedAt: Date | null;
    verificationDueAt: Date | null;
  },
) {
  const term = await tx.term.findUnique({
    where: { id: row.intakeTermId },
    select: { active: true },
  });
  if (
    row.state !== "OPEN" ||
    !term?.active ||
    (!row.confirmedAt &&
      row.verificationDueAt &&
      row.verificationDueAt <= new Date())
  )
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "SIGNUP_EDIT_CLOSED",
    });
}

export async function assignedSignupSubjects(
  tx: TransactionDb,
  row: RequestExecutionSource,
) {
  // Original request identity owns the answers; its exact current execution owns
  // assignment locks, including transfers, without absorbing a sibling's work.
  const assignments = await studentRequestExecutionAssignments(tx, row);
  const pairings = await tx.pairing.findMany({
    where: { id: { in: assignments.map(({ pairingId }) => pairingId) } },
    select: { subject: true },
  });
  // Pairing preserves a catalogue label rather than an ID. Include inactive catalogue rows;
  // an unresolved assignment label requires Head resolution instead of silently losing its lock.
  const subjects = await tx.subject.findMany({
    select: { id: true, name: true },
  });
  return {
    subjectIds: [
      ...new Set(
        pairings.flatMap((pairing) => {
          const subject = subjects.find(
            (candidate) => candidate.name === pairing.subject,
          );
          return subject ? [subject.id] : [];
        }),
      ),
    ],
    unresolved: pairings.some(
      (pairing) =>
        !subjects.some((subject) => subject.name === pairing.subject),
    ),
  };
}

/** Active approved single-subject drops lock their subject choice during the cooldown window.
 * Once cooldown ends, the tutee may reopen or edit/replace the dropped subject (resetting priority). */
export async function droppedSignupSubjects(
  tx: TransactionDb,
  surveyId: string,
  currentChoiceIds?: readonly (string | null | undefined)[],
  now: Date = new Date(),
) {
  if (typeof tx.studentRequestReview?.findMany !== "function") {
    return {
      subjectIds: [] as string[],
      lockedSubjectIds: [] as string[],
      entries: [] as Array<{
        reviewId: string;
        subjectId: string;
        reopenEligibleAt: Date | null;
        canEditOrReopen: boolean;
      }>,
    };
  }
  const reviews = await tx.studentRequestReview.findMany({
    where: {
      surveyId,
      kind: "SUBJECT_DROP",
      state: "APPROVED",
      reopenedAt: null,
      subjectId: { not: null },
    },
    select: { id: true, subjectId: true, reopenEligibleAt: true },
    orderBy: { resolvedAt: "desc" },
  });
  const allowedChoices = currentChoiceIds
    ? new Set(
        currentChoiceIds.filter(
          (value): value is string => typeof value === "string" && value.length > 0,
        ),
      )
    : null;
  const seen = new Set<string>();
  const entries: Array<{
    reviewId: string;
    subjectId: string;
    reopenEligibleAt: Date | null;
    canEditOrReopen: boolean;
  }> = [];
  for (const review of reviews) {
    if (!review.subjectId || seen.has(review.subjectId)) continue;
    if (allowedChoices && !allowedChoices.has(review.subjectId)) continue;
    seen.add(review.subjectId);
    entries.push({
      reviewId: review.id,
      subjectId: review.subjectId,
      reopenEligibleAt: review.reopenEligibleAt,
      canEditOrReopen: canReopenSubjectDrop(
        {
          kind: "SUBJECT_DROP",
          state: "APPROVED",
          subjectId: review.subjectId,
          reopenEligibleAt: review.reopenEligibleAt,
          reopenedAt: null,
        },
        now,
      ),
    });
  }
  const reviewLikes = entries.map((entry) => ({
    kind: "SUBJECT_DROP",
    state: "APPROVED",
    subjectId: entry.subjectId,
    reopenEligibleAt: entry.reopenEligibleAt,
    reopenedAt: null,
  }));
  return {
    subjectIds: activeDroppedSubjectIds(reviewLikes),
    lockedSubjectIds: cooldownLockedDroppedSubjectIds(reviewLikes, now),
    entries,
  };
}

/** Validate the complete current snapshot under today's field/catalog policy. Original
 * consent stays read-only, so a tightened signature requirement cannot rewrite its evidence. */
export async function normalizeStudentSignupAnswers(
  tx: TransactionDb,
  posted: z.infer<typeof studentSignupAnswersInput>,
  retainedSubjectIds: string[] = [],
  previous?: z.infer<typeof studentSignupAnswersInput>,
  mode: ChoiceValidationMode = "WRITE",
  droppedSubjectIds: string[] = [],
  options?: { preserveVerifiedAccountName?: boolean },
) {
  if (mode === "WRITE") await lockEntity(tx, "signup-fields");
  const fields = (await getSignupSettings(tx)).tutee;
  // The shared normalizer needs a signature shape, then the editor schema strips it
  // before any current-answer/revision write. This placeholder is never consent.
  let answers = studentSignupAnswersInput.parse(
    normalizeTuteeFields({ ...posted, signatureName: "" }, fields),
  );
  if (
    posted.secondChoiceId &&
    retainedSubjectIds.includes(posted.secondChoiceId)
  )
    answers.secondChoiceId = posted.secondChoiceId;
  // Signed-in intake populates name fields directly from the verified User account
  // (no editable name inputs), so legacy unsplit or grandfathered non-Latin names
  // bypass new-intake name re-validation.
  if (!options?.preserveVerifiedAccountName) {
    const unchangedName =
      !!previous &&
      (posted.firstName ?? "") === (previous.firstName ?? "") &&
      (posted.lastName ?? "") === (previous.lastName ?? "") &&
      (posted.preferredName ?? "") === (previous.preferredName ?? "") &&
      posted.englishName === previous.englishName;
    if (unchangedName) {
      const previousNames = { ...previous, legacyName: previous.englishName };
      const names = await configuredProfileNames(
        tx,
        posted,
        previousNames,
        "STUDENT",
      );
      answers = {
        ...answers,
        ...names,
        preferredName: names.preferredName ?? undefined,
        alternativeNames: names.alternativeNames ?? undefined,
        englishName: fullPersonName(names) || previous.englishName,
      };
      // Keep the absence of structured parts on an unchanged historical unsplit name.
      // Writing empty strings here would remove its grandfather marker on the next save.
      if (
        previous.firstName == null &&
        previous.lastName == null &&
        previous.preferredName == null &&
        previous.englishName.trim()
      ) {
        delete answers.firstName;
        delete answers.lastName;
        delete answers.preferredName;
        answers.englishName = previous.englishName;
      }
    } else if (
      answers.firstName !== undefined ||
      answers.lastName !== undefined ||
      answers.preferredName !== undefined
    ) {
      const names = await configuredNewNames(tx, answers, "STUDENT");
      answers = {
        ...answers,
        ...names,
        preferredName: names.preferredName ?? undefined,
        alternativeNames: names.alternativeNames ?? undefined,
        englishName: fullPersonName(names),
      };
    } else {
      answers = {
        ...answers,
        englishName: await configuredLegacyIntakeName(
          tx,
          answers.englishName,
          "STUDENT",
        ),
      };
    }
    await assertPrimaryName(tx, answers.englishName, previous?.englishName);
  }
  await assertOfferedGrade(tx, normalizeGrade(answers.gradeLevel).gradeLevel);
  const missing = missingTuteeFields(
    { ...answers, signatureName: "" },
    fields,
  ).filter((key) => key !== "signatureName");
  if (missing.length)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Complete required fields: ${missing.join(", ")}.`,
    });
  const choices = {
    ...answers,
    email: "validation@example.test",
    signatureName: "",
    agreed: true as const,
    policyRevision: "validation",
  };
  if (!(await validateChoices(tx, choices, retainedSubjectIds, mode)))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Choose distinct active subjects and available time slots.",
    });
  const activeDroppedIds = droppedSubjectIds.filter((subjectId) =>
    [answers.firstChoiceId, answers.secondChoiceId].includes(subjectId),
  );
  if (
    !hasEnoughTuteeAvailabilitySlots(
      answers.slotIds,
      [answers.firstChoiceId, answers.secondChoiceId],
      {
        availabilityRequired: fields.availability === "required",
        droppedSubjectIds: activeDroppedIds,
      },
    )
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: INSUFFICIENT_AVAILABILITY_SLOTS_ERROR,
    });
  // JSON removes undefined optional answers; current projection treats omission as clearing.
  return JSON.parse(
    JSON.stringify({ ...answers, slotIds: [...new Set(answers.slotIds)] }),
  ) as z.infer<typeof studentSignupAnswersInput>;
}

type SignupActionConsumer = (
  tx: TransactionDb,
  ticket: string,
  actorId: string,
  action: "SIGNUP_EDIT",
  surveyId: string,
) => Promise<unknown>;

function requireSignupActionConsumer(consumer: SignupActionConsumer | undefined) {
  if (!consumer)
    throw new TRPCError({ code: "FORBIDDEN", message: "Ordinary signup management edits require the action proof consumer." });
  return consumer;
}

/** Accepted write and immutable receipt commit together. Retry rechecks explicit ownership,
 * but returns its original receipt even after a later edit/rollover; it never applies twice. */
export async function editStudentSignupAnswers(
  db: DomainDb,
  userId: string,
  input: z.infer<typeof studentSignupEditInput>,
  management?: {
    signedTicket: string;
    releaseChangedAssignments: true;
    recoveryActionId?: string;
    reason?: string;
  },
  consumeManagementAction?: SignupActionConsumer,
) {
  // Ordinary management edits must consume the same authenticated action proof.
  // Only an exact reviewed recovery transaction may take the existing internal path.
  if (management && !management.recoveryActionId)
    requireSignupActionConsumer(consumeManagementAction);
  return inTransaction(db, async (tx) => {
    // Verify live caller eligibility (and survey ownership for non-management edits)
    // BEFORE acquiring any foreign account-profile:* / User FOR UPDATE / student-survey:*
    // locks or entering recovery checkpoint capture.
    if (!management) {
      await assertOwnedSignupActor(tx, userId, input.id);
    } else {
      assertSignupActorEligible(await readSignupActor(tx, userId), true);
    }
    const {
      withAutomaticRecoveryCheckpoint,
      resolveCheckpointProfileLockIds,
      lockCheckpointActorAndProfiles,
    } = await import("~/server/recovery/checkpoint");
    // Pre-lock through Tier 4 (or Tier 5 policy:tutee-policy when !management)
    // before checkpoint capture acquires Tier 6-8 locks.
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    const targetOwnerIds = await resolveCheckpointProfileLockIds(
      tx,
      "STUDENT_WORKFLOW",
      input.id,
      undefined,
      userId,
    );
    await lockCheckpointActorAndProfiles(tx, userId, targetOwnerIds);
    if (!management) {
      await lockPolicy(tx, "tutee-policy");
      // Re-verify live eligibility and ownership under locks before checkpoint
      // capture so concurrent changes fail with uniform FORBIDDEN instead of P2025.
      await assertOwnedSignupActor(tx, userId, input.id);
    } else {
      // Re-verify live ADMIN/HEAD authority under actor lock before checking
      // survey existence so concurrently revoked staff cannot probe IDs and
      // missing surveys return clean NOT_FOUND instead of raw P2025.
      assertSignupActorEligible(await readSignupActor(tx, userId), true);
      const exists = await tx.studentSurvey.findUnique({
        where: { id: input.id },
        select: { id: true },
      });
      if (!exists) throw new TRPCError({ code: "NOT_FOUND" });
    }
    return withAutomaticRecoveryCheckpoint(tx, { adapter: "STUDENT_WORKFLOW", sourceId: input.id }, { id: userId }, async () => {
    const { row, user } = await lockedOwnedSignup(
      tx,
      userId,
      input.id,
      !!management,
      // Both paths hold Tier 1-4 locks (and Tier 5 policy:tutee-policy when !management)
      // via pre-lock above; skipping lockAccountProfile / lockPolicy here preserves
      // strict canonical lock ordering after checkpoint capture.
      { prelockedActor: true, prelockedPolicy: !management },
    );
    if (management && !["ADMIN", "HEAD"].includes(user.role))
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only Admin or Head can change assigned signup subjects.",
      });
    if (management?.recoveryActionId) {
      // Only the reviewed checkpoint transaction may substitute its management
      // authorization for a participant action ticket. HTTP callers never select
      // this internal option, and a bare checkpoint ID provides no authority.
      const trusted = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "RecoveryCheckpoint" WHERE "actionId"=${management.recoveryActionId}
        AND adapter='STUDENT_WORKFLOW' AND "sourceId"=${input.id}
        AND "actionId"=NULLIF(current_setting('shbs.recovery_compensating',true),'')`;
      if (trusted.length !== 1) throw new TRPCError({ code: "FORBIDDEN", message: "Reviewed recovery transaction required." });
    }
    const inputHash = studentSignupIntentDigest(
      JSON.parse(
        JSON.stringify({
          id: input.id,
          expectedVersion: input.expectedVersion,
          answers: input.answers,
          operation: management ? "headEditSignup" : "editSignup",
        }),
      ),
    );
    const receipt = await tx.studentSignupRevision.findUnique({
      where: {
        surveyId_actorUserId_clientKey: {
          surveyId: row.id,
          actorUserId: userId,
          clientKey: input.clientKey,
        },
      },
    });
    if (receipt) {
      if (receipt.inputHash !== inputHash)
        throw new TRPCError({
          code: "CONFLICT",
          message: "SIGNUP_RETRY_CHANGED",
        });
      return { ok: true, version: receipt.version };
    }
    await assertSignupEditPeriod(tx, row);
    if (!management) {
      await assertSignupTuteeActive(tx, row.tuteeId);
      await requireSchoolParticipation(tx, userId);
      await requirePolicy(tx, userId, "tutee-policy");
    }
    if (row.currentVersion !== input.expectedVersion) staleConflict();
    const assigned = row.tuteeId
      ? await assignedSignupSubjects(tx, row)
      : { subjectIds: [], unresolved: false };
    const previous = studentSignupAnswersInput.parse(
      currentStudentSignupPayload(row),
    );
    const now = new Date();
    const dropped = await droppedSignupSubjects(
      tx,
      row.id,
      [previous.firstChoiceId, previous.secondChoiceId],
      now,
    );
    const retainedSubjectIds = [
      ...new Set([...assigned.subjectIds, ...dropped.subjectIds]),
    ];
    const lockedSubjectIds = [
      ...new Set([...assigned.subjectIds, ...dropped.lockedSubjectIds]),
    ];
    if (
      assigned.unresolved &&
      (input.answers.firstChoiceId !== previous.firstChoiceId ||
        input.answers.secondChoiceId !== previous.secondChoiceId)
    )
      throw new TRPCError({
        code: "CONFLICT",
        message: "SIGNUP_ASSIGNMENT_UNKNOWN",
      });
    const postedSelected = [
      input.answers.firstChoiceId,
      input.answers.secondChoiceId,
    ].filter(Boolean);
    if (
      !management &&
      lockedSubjectIds.some((subjectId) => !postedSelected.includes(subjectId))
    )
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "SIGNUP_ASSIGNED_SUBJECT_LOCKED",
      });
    const answers = await normalizeStudentSignupAnswers(
      tx,
      input.answers,
      assigned.unresolved
        ? [
            previous.firstChoiceId,
            ...(previous.secondChoiceId ? [previous.secondChoiceId] : []),
          ]
        : retainedSubjectIds,
      previous,
      "WRITE",
      dropped.subjectIds,
    );
    const selected = [answers.firstChoiceId, answers.secondChoiceId].filter(
      Boolean,
    );
    if (
      !management &&
      lockedSubjectIds.some((subjectId) => !selected.includes(subjectId))
    )
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "SIGNUP_ASSIGNED_SUBJECT_LOCKED",
      });
    const remainingDroppedIds = dropped.subjectIds.filter((subjectId) =>
      selected.includes(subjectId),
    );
    if (
      !management?.recoveryActionId &&
      remainingActiveSubjectCount(selected, remainingDroppedIds) < 1
    )
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Keep at least one active subject on your request, or apply to leave this quarter.",
      });
    // Replacing a dropped subject always closes its APPROVED SUBJECT_DROP review
    // (including management edits) so switching back later cannot silently re-lock
    // it. Priority reset remains student-only.
    const changedDroppedEntries = !management?.recoveryActionId
      ? dropped.entries.filter((entry) => !selected.includes(entry.subjectId))
      : [];
    const shouldResetPriority = !management && changedDroppedEntries.length > 0;
    const removedPairingIds: string[] = [];
    if (management) {
      if (!management.recoveryActionId) await requireSignupActionConsumer(consumeManagementAction)(
        tx,
        management.signedTicket,
        userId,
        "SIGNUP_EDIT",
        row.id,
      );
      if (row.tuteeId) {
        const discarded = assigned.subjectIds.filter(
          (subjectId) => !selected.includes(subjectId),
        );
        const subjects = await tx.subject.findMany({
          where: { id: { in: discarded } },
          select: { name: true },
        });
        const assignments = await studentRequestExecutionAssignments(tx, row);
        const pairings = await tx.pairing.findMany({
          where: {
            id: { in: assignments.map(({ pairingId }) => pairingId) },
            subject: { in: subjects.map(({ name }) => name) },
          },
          select: { id: true },
        });
        removedPairingIds.push(...pairings.map(({ id }) => id));
        for (const pairingId of removedPairingIds)
          await releaseStudentRequestExecution(tx, row, { pairingId, unassignedStatus: "PENDING" });
      }
      const removedSubjectIds = [
        previous.firstChoiceId,
        previous.secondChoiceId,
      ].filter(
        (subjectId): subjectId is string =>
          typeof subjectId === "string" &&
          subjectId.length > 0 &&
          !selected.includes(subjectId),
      );
      const relatedRemovedPairingIds = removedPairingIds.length
        ? await pairingEvidenceIds(tx, removedPairingIds)
        : [];
      if (relatedRemovedPairingIds.length || removedSubjectIds.length) {
        const orClauses: Prisma.StudentRequestReviewWhereInput[] = [];
        if (relatedRemovedPairingIds.length) {
          orClauses.push({
            kind: { in: ["SCHEDULE_CONFLICT", "SUBJECT_DROP"] },
            pairingId: { in: relatedRemovedPairingIds },
          });
        }
        if (removedSubjectIds.length) {
          orClauses.push({
            kind: "SUBJECT_DROP",
            subjectId: { in: removedSubjectIds },
          });
        }
        await tx.studentRequestReview.updateMany({
          where: {
            surveyId: row.id,
            state: "PENDING",
            OR: orClauses,
          },
          data: {
            state: "DENIED",
            resolvedAt: now,
            resolvedByUserId: userId,
          },
        });
      }
    }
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
    const version = row.currentVersion + 1;
    await tx.studentSignupRevision.create({
      data: {
        surveyId: row.id,
        expectedVersion: row.currentVersion,
        version,
        actorUserId: userId,
        actorUserName: user.name,
        clientKey: input.clientKey,
        inputHash,
        answers,
      },
    });
    await tx.studentSurvey.update({
      where: { id: row.id },
      data: {
        currentPayload: answers,
        currentVersion: version,
        editedAt: nextStudentSignupEditedAt(row, answers),
        ...(shouldResetPriority ? { priorityAt: now } : {}),
      },
    });
    if (row.tuteeId)
      await tx.tutee.update({
        where: { id: row.tuteeId },
        data: {
          // Request-local answers never mirror over canonical account names or academics.
          phone: answers.phone ?? null,
          preferredContact: answers.preferredContact,
          firstChoiceId: answers.firstChoiceId,
          secondChoiceId: answers.secondChoiceId ?? null,
        },
      });
    if (row.tuteeId)
      await tx.tuteeAvailability.deleteMany({
        where: { tuteeId: row.tuteeId },
      });
    if (row.tuteeId)
      await tx.tuteeAvailability.createMany({
        data: answers.slotIds.map((slotId) => ({
          tuteeId: row.tuteeId!,
          slotId,
        })),
      });
    await recordDomainAudit(tx, {
      operation: management
        ? "studentWorkflow.headEditSignup"
        : "studentWorkflow.editSignup",
      entity: "StudentSurvey",
      entityId: row.id,
      action: management
        ? "Management edited student signup answers"
        : "Edited own signup answers",
      before: { currentVersion: row.currentVersion },
      after: { currentVersion: version },
      reason: management?.reason,
      effects: {
        originalEvidencePreserved: true,
        assignmentsPreserved: !removedPairingIds.length,
        removedPairingIds,
        ...(changedDroppedEntries.length > 0
          ? {
              reopenedDroppedSubjectIds: changedDroppedEntries.map(
                (entry) => entry.subjectId,
              ),
              ...(shouldResetPriority ? { priorityReset: true } : {}),
            }
          : {}),
      },
    });
    return { ok: true, version };
    }, management ? { allowedRoles: ["ADMIN", "HEAD"], prelockedProfiles: true } : { prelockedProfiles: true });
  });
}

/** A compensation appends an ordinary answer revision; original signatures,
 * priority, proof/deadline state and previous decisions remain immutable. */
export function restoreStudentSignupAnswers(db: DomainDb, userId: string,
  input: Omit<z.infer<typeof studentSignupEditInput>, "clientKey">, recoveryActionId: string) {
  return editStudentSignupAnswers(db, userId, { ...input, clientKey: randomUUID() }, {
    signedTicket: "", releaseChangedAssignments: true, recoveryActionId,
  });
}
