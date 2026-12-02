import type { NavQueueCounts } from "~/lib/admin-nav-counts";
import { getFeatures } from "~/server/program/features";
import { studentRequestRows } from "~/server/student-workflow";
import type { DomainDb } from "~/server/transactions";

/**
 * Shared pending-signup summary matching Activity's exact intake and review rules.
 * Excludes flagged-invalid records and survey-linked legacy tutees so every management
 * surface agrees on the pending-signup backlog.
 */
export async function getPendingSignupSummary(db: DomainDb) {
  const [activeTerm, requests, invalidLegacy] = await Promise.all([
    db.term.findFirst({
      where: { active: true },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    }),
    studentRequestRows(db, undefined, undefined, true),
    db.tuteeRequestInvalidity.findMany({
      where: { invalidatedAt: { not: null } },
      select: { tuteeId: true },
    }),
  ]);
  const linkedTuteeIds = requests.flatMap((row) =>
    row.tuteeId ? [row.tuteeId] : [],
  );
  const unverified = requests.filter(
    (row) => !row.isInvalid && row.state === "OPEN" && row.confirmedAt == null,
  );
  const matching = requests.filter(
    (row) =>
      !row.isInvalid &&
      row.state === "OPEN" &&
      row.confirmedAt != null &&
      row.subjects.some(
        (subject) =>
          !row.pairings.some((pairing) => pairing.subject === subject.name),
      ),
  );
  const [legacyPending, legacyReviews] = await Promise.all([
    db.tutee.count({
      where: {
        status: "PENDING",
        ...(linkedTuteeIds.length > 0 || invalidLegacy.length > 0
          ? {
              id: {
                notIn: [
                  ...linkedTuteeIds,
                  ...invalidLegacy.map((row) => row.tuteeId),
                ],
              },
            }
          : {}),
      },
    }),
    activeTerm
      ? db.studentRequestReview.count({
          where: {
            surveyId: null,
            legacyIntakeTermId: activeTerm.id,
            state: "PENDING",
          },
        })
      : Promise.resolve(0),
  ]);

  const studentReviews =
    legacyReviews +
    requests.reduce(
      (count, row) =>
        count +
        row.reviews.filter((review) => review.state === "PENDING").length,
      0,
    );

  return {
    activeTerm,
    linkedTuteeIds,
    unverified,
    matching,
    unverifiedCount: unverified.length,
    matchingCount: matching.length + legacyPending,
    studentReviewsCount: studentReviews,
    /** Total pending tutee signups awaiting verification or matching (excluding review items). */
    pendingSignupsCount: unverified.length + matching.length + legacyPending,
  };
}

/**
 * Role- and feature-scoped pending counts for the management sidebar "To Do" group.
 * Reuses Activity's counting rules and omits any queue the caller's role cannot open
 * or whose module is switched off.
 */
export async function getNavQueueCounts(
  db: DomainDb,
  role: string,
): Promise<NavQueueCounts> {
  const isAdminTier = role === "HEAD" || role === "ADMIN";
  const isElevated = isAdminTier || role === "COORDINATOR";
  if (!isElevated) return {};

  const [features, signup] = await Promise.all([
    getFeatures(db),
    getPendingSignupSummary(db),
  ]);

  const [
    tutorApplications,
    tutorRequests,
    tuteeRequests,
    accountAppeals,
    translationDrafts,
    studentSupport,
    pendingCards,
    sessionFlags,
    crewApplications,
    crewRequests,
    approvals,
  ] = await Promise.all([
    db.tutorApplication.count({
      where: {
        invalidatedAt: null,
        status: { in: ["PENDING", "INTERVIEW"] },
      },
    }),
    db.tutorStatusRequest.count({ where: { state: "PENDING" } }),
    db.tuteeRemovalRequest.count({
      where: { kind: "VOLUNTARY", state: "PENDING" },
    }),
    db.accountAppeal.count({ where: { state: "PENDING" } }),
    db.translationDraft.count({ where: { state: "PENDING" } }),
    features.DISCIPLINE
      ? db.studentAppeal.count({ where: { state: "PENDING" } })
      : Promise.resolve(undefined),
    features.DISCIPLINE
      ? db.disciplinaryCard.count({ where: { reviewStatus: "PENDING" } })
      : Promise.resolve(0),
    features.CREW
      ? db.sessionFlag.count({ where: { state: "PENDING" } })
      : Promise.resolve(undefined),
    features.CREW
      ? db.crewApplication.count({ where: { status: "PENDING" } })
      : Promise.resolve(0),
    features.CREW
      ? db.crewStatusRequest.count({ where: { state: "PENDING" } })
      : Promise.resolve(0),
    // Coordinators track only their own proposals and cannot review the collective queue.
    isAdminTier
      ? db.approvalRequest.count({ where: { state: "PENDING" } })
      : Promise.resolve(undefined),
  ]);

  const signupRequests =
    signup.unverifiedCount + signup.matchingCount + signup.studentReviewsCount;

  const activity =
    signupRequests +
    tutorApplications +
    tutorRequests +
    tuteeRequests +
    accountAppeals +
    translationDrafts +
    (studentSupport ?? 0) +
    pendingCards +
    (sessionFlags ?? 0) +
    crewApplications +
    crewRequests +
    (approvals ?? 0);

  const counts: NavQueueCounts = {
    activity,
    signupRequests,
    tutorApplications,
    tutorRequests,
    tuteeRequests,
  };
  if (studentSupport !== undefined) counts.studentSupport = studentSupport;
  if (sessionFlags !== undefined) counts.sessionFlags = sessionFlags;
  if (approvals !== undefined) counts.approvals = approvals;
  return counts;
}
