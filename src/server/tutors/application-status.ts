import { lockAccountProfiles } from "~/server/account-profile-lock";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import {
  promoteApplicantToTutorPrelocked,
  resolvePromotionProfileLockIds,
  type PromotionIssuer,
} from "./promote";
import {
  assertRequestProcessable,
  lockApplicationReview,
  lockStudentRequestReview,
} from "~/server/request-invalidity";
import { lockUsernameNamespace } from "~/server/auth/username";
import { assertMutableProgramRecords } from "~/server/imported-records";
import {
  pairingEvidenceIds,
  releaseDisbandedPairingReservations,
  requeueStrandedActiveTermTutees,
  supersededPairingIds,
} from "~/server/participant-execution";
import { invalidateSessionPlansForPairings } from "~/server/session-planning";
import { lockStudentRequestExecution } from "~/server/student-request-execution";
import { lockCorrectionAssignments } from "~/server/recovery/adapters/correction-state";
import { participantOwnerIds } from "~/server/recovery/adapters/participant";

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export type ApplicationReversalLockPlan = {
  qualificationApplicationIds: string[];
  tutorIds: string[];
  surveys: Array<{ id: string; email: string }>;
  legacyReviewTuteeIds: string[];
  tuteeIds: string[];
  executionTuteeIds: string[];
};

/** Canonical, deterministic lock plan for reversing an accepted initial tutor application.
 * Lock acquisition follows: INITIAL application-review -> sorted non-INITIAL qualification
 * application-reviews -> sorted tutor:* -> sorted student-survey:* -> sorted legacy-student:*
 * -> sorted tutee:* -> sorted student-request-execution:*, strictly ahead of all row mutations. */
export function planApplicationReversalLocks(input: {
  initialApplicationId: string;
  qualificationApplicationIds: readonly string[];
  tutorIds: readonly string[];
  surveys: ReadonlyArray<{ id: string; email: string }>;
  legacyReviewTuteeIds: readonly string[];
  tuteeIds: readonly string[];
  executionTuteeIds: readonly string[];
}): ApplicationReversalLockPlan {
  const uniqueSurveys = new Map<string, { id: string; email: string }>();
  for (const survey of input.surveys) {
    if (!uniqueSurveys.has(survey.id)) {
      uniqueSurveys.set(survey.id, { id: survey.id, email: survey.email });
    }
  }
  return {
    qualificationApplicationIds: [
      ...new Set(
        input.qualificationApplicationIds.filter(
          (id) => id !== input.initialApplicationId,
        ),
      ),
    ].sort(compareLex),
    tutorIds: [...new Set(input.tutorIds)].sort(compareLex),
    surveys: [...uniqueSurveys.values()].sort(
      (a, b) => compareLex(a.email, b.email) || compareLex(a.id, b.id),
    ),
    legacyReviewTuteeIds: [...new Set(input.legacyReviewTuteeIds)].sort(
      compareLex,
    ),
    tuteeIds: [...new Set(input.tuteeIds)].sort(compareLex),
    executionTuteeIds: [...new Set(input.executionTuteeIds)].sort(compareLex),
  };
}

/** Resolve every account-profile lock ID needed before reconciling an application
 * (both admission promotion candidates AND promoted/grant tutor owners on revocation). */
export async function resolveApplicationReconcileProfileLockIds(
  tx: TransactionDb,
  applicationId: string,
): Promise<string[]> {
  const ids = new Set<string>(
    await resolvePromotionProfileLockIds(tx, applicationId),
  );
  if (typeof tx.tutorApplication?.findUnique === "function") {
    const appSummary = await tx.tutorApplication.findUnique({
      where: { id: applicationId },
      select: { promotedTutorId: true },
    });
    const grants =
      typeof tx.registrationCode?.findMany === "function"
        ? await tx.registrationCode.findMany({
            where: { applicationId },
            select: { tutorId: true },
          })
        : [];
    const tutorIds = [
      ...new Set([
        ...grants.flatMap((g) => (g.tutorId ? [g.tutorId] : [])),
        ...(appSummary?.promotedTutorId ? [appSummary.promotedTutorId] : []),
      ]),
    ].sort();
    for (const tutorId of tutorIds) {
      if (typeof tx.term?.findFirst === "function") {
        for (const ownerId of await participantOwnerIds(tx, "TUTOR", tutorId)) {
          ids.add(ownerId);
        }
      } else if (typeof tx.user?.findMany === "function") {
        const owners = await tx.user.findMany({
          where: {
            OR: [
              { tutorId },
              { retainedTutorProfiles: { some: { tutorId } } },
            ],
          },
          select: { id: true },
        });
        for (const owner of owners) ids.add(owner.id);
      } else if (typeof tx.user?.findUnique === "function") {
        const owner = await tx.user.findUnique({
          where: { tutorId },
          select: { id: true },
        });
        if (owner?.id) ids.add(owner.id);
      }
    }
  }
  return [...ids].sort();
}

/** Reconcile an application's grant and its inverse in the same transaction as its status. */
export async function reconcileApplication(
  db: DomainDb,
  applicationId: string,
  issuer?: PromotionIssuer,
): Promise<void> {
  await inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    const prelockedProfileIds = await resolveApplicationReconcileProfileLockIds(
      tx,
      applicationId,
    );
    await lockAccountProfiles(tx, prelockedProfileIds);
    await lockCorrectionAssignments(tx);
    await reconcileApplicationPrelocked(
      tx,
      applicationId,
      prelockedProfileIds,
      issuer,
    );
  });
}

/** Reconcile an application when the caller ALREADY holds canonical global fences
 * (`program:period` -> `username-namespace` -> sorted `account-profile:*` + `User` locks
 * covering `prelockedProfileIds` -> `course-catalogue` -> `planned-room-schedule` ->
 * `session-planning`) before `lockApplicationReview`.
 * On reversal, locks follow: `application-review(INITIAL)` -> `application:*` ->
 * sorted non-INITIAL qualification `application-review`s -> sorted `tutor:*` ->
 * sorted `student-survey:*` -> sorted `legacy-student:*` -> sorted `tutee:*` ->
 * sorted `student-request-execution:*` ahead of all row mutations. */
export async function reconcileApplicationPrelocked(
  db: DomainDb,
  applicationId: string,
  prelockedProfileIds: readonly string[],
  issuer?: PromotionIssuer,
): Promise<void> {
  await inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockApplicationReview(tx, applicationId);
    await lockEntity(tx, `application:${applicationId}`);
    const app = await tx.tutorApplication.findUniqueOrThrow({
      where: { id: applicationId },
    });
    // Additional qualifications never create/revoke membership, registration codes or pairings.
    // Their approval transaction owns concrete grants and immutable decision evidence.
    if (app.type !== "INITIAL") return;
    // A terminal archive decision is historical evidence, never a fresh native
    // admission or revocation receipt when its status is saved again.
    await assertMutableProgramRecords(tx, [
      { entity: "TutorApplication", recordId: applicationId },
    ]);
    assertRequestProcessable(app);
    if (app.status === "ACCEPTED") {
      await promoteApplicantToTutorPrelocked(
        applicationId,
        tx,
        prelockedProfileIds,
        issuer,
      );
      return;
    }
    const grants = await tx.registrationCode.findMany({
      where: { applicationId },
      select: { tutorId: true },
    });
    await tx.registrationCode.updateMany({
      where: { applicationId, usedAt: null },
      data: {
        expiresAt: new Date(0),
        emailVerifiedAt: null,
        emailCodeHash: null,
        emailCodeExpiresAt: null,
      },
    });
    // Only reverse tutors associated with this application's grant. An independently accepted
    // application is a separate authorization and must not be withdrawn by this reversal.
    const importedApplications = await tx.importedRecordProvenance.findMany({
      where: { entity: "TutorApplication" },
      select: { recordId: true },
    });
    if (
      await tx.tutorApplication.count({
        where: {
          email: { equals: app.email.trim(), mode: "insensitive" },
          type: "INITIAL",
          status: "ACCEPTED",
          invalidatedAt: null,
          id: {
            not: applicationId,
            notIn: importedApplications.map((row) => row.recordId),
          },
        },
      })
    )
      return;
    const tutorIds = [
      ...new Set([
        ...grants.flatMap((g) => (g.tutorId ? [g.tutorId] : [])),
        ...(app.promotedTutorId ? [app.promotedTutorId] : []),
      ]),
    ].sort(compareLex);
    if (tutorIds.length === 0) return;

    const now = new Date();
    const actorId = issuer?.id?.trim() ? issuer.id.trim() : null;

    // 1. Lock open non-INITIAL qualification applications before tutor:* / Tutor writes
    //    (matching decideQualificationApplication and record-transfer canonical DAG order).
    const openQualificationApps = await tx.tutorApplication.findMany({
      where: {
        requestedTutorId: { in: tutorIds },
        type: { not: "INITIAL" },
        status: { in: ["PENDING", "INTERVIEW"] },
      },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    const qualificationApplicationIds = [
      ...new Set(
        openQualificationApps
          .map((row) => row.id)
          .filter((id) => id !== applicationId),
      ),
    ].sort(compareLex);
    for (const qualAppId of qualificationApplicationIds) {
      await lockApplicationReview(tx, qualAppId);
    }

    // 2. Canonical participant order: lock all affected tutors in sorted order
    //    before discovering active-term pairings and dependent records.
    for (const tutorId of tutorIds) {
      await lockEntity(tx, `tutor:${tutorId}`);
    }
    const superseded = await supersededPairingIds(tx);
    const allTuteeIds = new Set<string>();
    const allAffectedPairingIdSet = new Set<string>();
    for (const tutorId of tutorIds) {
      const links = await tx.pairingTutee.findMany({
        where: {
          pairing: {
            tutorId,
            ...(superseded.length ? { id: { notIn: superseded } } : {}),
            term: { active: true },
          },
        },
        select: { pairingId: true, tuteeId: true },
      });
      for (const link of links) {
        allTuteeIds.add(link.tuteeId);
        allAffectedPairingIdSet.add(link.pairingId);
      }
    }
    // Also include non-superseded active-term pairings with 0 PairingTutee rows so
    // residual execution assignments, continuations, pending reviews, reservations,
    // and future session plans are still reconciled (matching school-departure.ts).
    const activeTutorPairings =
      typeof tx.pairing?.findMany === "function"
        ? await tx.pairing.findMany({
            where: {
              tutorId: { in: tutorIds },
              ...(superseded.length ? { id: { notIn: superseded } } : {}),
              term: { active: true },
            },
            select: { id: true },
            orderBy: { id: "asc" },
          })
        : [];
    for (const pairing of activeTutorPairings) {
      allAffectedPairingIdSet.add(pairing.id);
    }
    const allAffectedPairingIds = [...allAffectedPairingIdSet].sort(compareLex);
    const affectedEvidencePairingIds =
      allAffectedPairingIds.length > 0
        ? (await pairingEvidenceIds(tx, allAffectedPairingIds)).sort(compareLex)
        : [];

    // 3. Discover pairing-scoped dependent records (execution assignments, continuations,
    //    and pending SCHEDULE_CONFLICT / SUBJECT_DROP reviews) before acquiring survey,
    //    legacy-student, tutee, and execution locks in canonical DAG order.
    const unreleasedExecs =
      allAffectedPairingIds.length > 0
        ? await tx.studentRequestExecutionAssignment.findMany({
            where: {
              pairingId: { in: allAffectedPairingIds },
              releasedAt: null,
            },
            select: {
              surveyId: true,
              pairingId: true,
              tuteeId: true,
              sourceTuteeId: true,
            },
            orderBy: [{ surveyId: "asc" }, { pairingId: "asc" }],
          })
        : [];
    const activeContinuations =
      affectedEvidencePairingIds.length > 0
        ? await tx.studentContinuationAssignment.findMany({
            where: {
              status: "ASSIGNED",
              targetPairingId: { in: affectedEvidencePairingIds },
            },
            select: { id: true, surveyId: true, tuteeId: true },
            orderBy: { id: "asc" },
          })
        : [];
    const pendingPairingReviews =
      affectedEvidencePairingIds.length > 0
        ? await tx.studentRequestReview.findMany({
            where: {
              pairingId: { in: affectedEvidencePairingIds },
              kind: { in: ["SCHEDULE_CONFLICT", "SUBJECT_DROP"] },
              state: "PENDING",
            },
            select: { id: true, surveyId: true, legacyTuteeId: true },
            orderBy: { id: "asc" },
          })
        : [];

    const affectedSurveyIds = [
      ...new Set([
        ...unreleasedExecs.map((row) => row.surveyId),
        ...activeContinuations.map((row) => row.surveyId),
        ...pendingPairingReviews.flatMap((row) =>
          row.surveyId ? [row.surveyId] : [],
        ),
      ]),
    ].sort(compareLex);
    const affectedSurveys =
      affectedSurveyIds.length > 0
        ? await tx.studentSurvey.findMany({
            where: { id: { in: affectedSurveyIds } },
            select: { id: true, email: true },
            orderBy: [{ email: "asc" }, { id: "asc" }],
          })
        : [];

    const lockPlan = planApplicationReversalLocks({
      initialApplicationId: applicationId,
      qualificationApplicationIds,
      tutorIds,
      surveys: affectedSurveys,
      legacyReviewTuteeIds: pendingPairingReviews.flatMap((row) =>
        !row.surveyId && row.legacyTuteeId ? [row.legacyTuteeId] : [],
      ),
      tuteeIds: [
        ...allTuteeIds,
        ...unreleasedExecs.map((row) => row.tuteeId),
        ...activeContinuations.map((row) => row.tuteeId),
      ],
      executionTuteeIds: unreleasedExecs.flatMap((row) => [
        row.sourceTuteeId,
        row.tuteeId,
      ]),
    });

    for (const survey of lockPlan.surveys) {
      await lockStudentRequestReview(tx, survey);
    }
    for (const legacyTuteeId of lockPlan.legacyReviewTuteeIds) {
      await lockEntity(tx, `legacy-student:${legacyTuteeId}`);
    }
    for (const tuteeId of lockPlan.tuteeIds) {
      await lockEntity(tx, `tutee:${tuteeId}`);
    }
    if (lockPlan.executionTuteeIds.length > 0) {
      await lockStudentRequestExecution(tx, lockPlan.executionTuteeIds);
    }

    // 4. Archive every affected tutor before survivor checks and session invalidation
    //    so multi-tutor reversals observe all reversed tutors as ARCHIVED.
    for (const tutorId of lockPlan.tutorIds) {
      await tx.tutor.update({
        where: { id: tutorId },
        data: { status: "ARCHIVED" },
      });
    }

    // 5. Reconcile active-term pairings and their dependent records in order:
    //    continuations -> execution assignments -> pending reviews ->
    //    pairing links -> disbanded reservations -> future session plans -> stranded tutees.
    if (allAffectedPairingIds.length > 0) {
      if (activeContinuations.length > 0) {
        await tx.studentContinuationAssignment.updateMany({
          where: {
            id: { in: activeContinuations.map((row) => row.id) },
            status: "ASSIGNED",
          },
          data: {
            status: "RELEASED",
            reason: "TUTOR_UNAVAILABLE",
            releasedAt: now,
          },
        });
      }
      if (unreleasedExecs.length > 0) {
        await tx.studentRequestExecutionAssignment.updateMany({
          where: {
            pairingId: { in: allAffectedPairingIds },
            releasedAt: null,
          },
          data: {
            releasedAt: now,
            revision: { increment: 1 },
          },
        });
      }
      if (pendingPairingReviews.length > 0) {
        await tx.studentRequestReview.updateMany({
          where: {
            pairingId: { in: affectedEvidencePairingIds },
            kind: { in: ["SCHEDULE_CONFLICT", "SUBJECT_DROP"] },
            state: "PENDING",
          },
          data: {
            state: "DENIED",
            resolvedAt: now,
            resolvedByUserId: actorId,
          },
        });
      }
      await tx.pairingTutee.deleteMany({
        where: { pairingId: { in: allAffectedPairingIds } },
      });
      await releaseDisbandedPairingReservations(tx, allAffectedPairingIds);
      await invalidateSessionPlansForPairings(tx, allAffectedPairingIds, now, {
        prelockedUsers: true,
      });
    }
    // Releasing one tutor is not evidence that an independently assigned
    // student stopped participating. Only requeue requests with no eligible survivor.
    await requeueStrandedActiveTermTutees(tx, lockPlan.tuteeIds);

    // 6. Close open tutor-scoped requests (TutorStatusRequest and non-INITIAL
    //    qualification TutorApplication rows) for every archived tutor even when
    //    the tutor has no active-term pairings.
    await tx.tutorStatusRequest.updateMany({
      where: {
        tutorId: { in: lockPlan.tutorIds },
        state: "PENDING",
      },
      data: {
        state: "DENIED",
        resolvedAt: now,
        resolvedById: actorId,
        resolvedByName: "Application reversal",
      },
    });
    if (lockPlan.qualificationApplicationIds.length > 0) {
      await tx.tutorApplication.updateMany({
        where: {
          id: { in: lockPlan.qualificationApplicationIds },
          status: { in: ["PENDING", "INTERVIEW"] },
        },
        data: {
          status: "REJECTED",
          decidedAt: now,
          decisionComment: "Closed due to initial application reversal.",
          qualificationDecidedById: actorId ?? "system:application-reversal",
          qualificationSnapshot: [],
        },
      });
    }
  });
}
