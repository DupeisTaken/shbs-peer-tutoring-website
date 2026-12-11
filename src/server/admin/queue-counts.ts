import type { NavQueueCounts } from "~/lib/admin-nav-counts";
import { requestEmailStatus } from "~/lib/request-email-status";
import { getFeatures } from "~/server/program/features";
import { studentRequestRows } from "~/server/student-workflow";
import type { DomainDb } from "~/server/transactions";
import { historicalOwners } from "~/server/tutee-history";

export type DashboardTriageTone = "red" | "amber" | "teal" | "accent";

export type DashboardTriageItem = {
  key: string;
  labelKey: string;
  count: number;
  href: string;
  tone: DashboardTriageTone;
};

export type DashboardTriageSummary = {
  totalOpen: number;
  activeQueues: number;
  items: DashboardTriageItem[];
};

/**
 * Shared pending-signup summary matching Activity's exact intake and review rules.
 * Excludes unverified signups, flagged-invalid records, and survey-linked legacy
 * tutees from actionable counts so badges, Dashboard triage, and Activity match
 * the default Open queue on /admin/requests.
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
          !row.pairings.some((pairing) => pairing.subject === subject.name) &&
          !(row.droppedSubjects ?? []).some(
            (drop) =>
              drop.subjectId === subject.id ||
              drop.subjectName === subject.name,
          ),
      ),
  );
  const [legacyPendingRows, legacyReviews] = await Promise.all([
    db.tutee.findMany({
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
      select: {
        id: true,
        email: true,
        user: { select: { email: true, emailVerifiedAt: true } },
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

  const unlinkedLegacyIds = legacyPendingRows
    .filter((row) => !row.user)
    .map((row) => row.id);
  const retainedOwners = unlinkedLegacyIds.length
    ? await historicalOwners(db, unlinkedLegacyIds)
    : new Map<string, null>();
  let legacyPending = 0;
  let unverifiedLegacyCount = 0;
  for (const row of legacyPendingRows) {
    const owner = row.user ?? retainedOwners.get(row.id) ?? null;
    if (requestEmailStatus(row.email, owner) === "unverified") {
      unverifiedLegacyCount += 1;
    } else {
      legacyPending += 1;
    }
  }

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
    unverifiedCount: unverified.length + unverifiedLegacyCount,
    matchingCount: matching.length + legacyPending,
    studentReviewsCount: studentReviews,
    /** Total verified pending tutee signups awaiting matching (excluding unverified and review items). */
    pendingSignupsCount: matching.length + legacyPending,
  };
}

/**
 * Computes every actionable management queue count once for an elevated caller,
 * strictly scoped by role and enabled feature flags. Shared by sidebar badges
 * and the Dashboard "Needs attention" summary so both match Activity.
 */
async function getStaffQueueBreakdown(db: DomainDb, role: string) {
  const isAdminTier = role === "HEAD" || role === "ADMIN";
  const isElevated = isAdminTier || role === "COORDINATOR";
  if (!isElevated) return null;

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
      : Promise.resolve(undefined),
    features.CREW
      ? db.sessionFlag.count({ where: { state: "PENDING" } })
      : Promise.resolve(undefined),
    features.CREW
      ? db.crewApplication.count({ where: { status: "PENDING" } })
      : Promise.resolve(undefined),
    features.CREW
      ? db.crewStatusRequest.count({ where: { state: "PENDING" } })
      : Promise.resolve(undefined),
    // Coordinators track only their own proposals and cannot review the collective queue.
    isAdminTier
      ? db.approvalRequest.count({ where: { state: "PENDING" } })
      : Promise.resolve(undefined),
  ]);

  // Unverified signups stay hidden by default on /admin/requests and must not
  // appear as notification badges or inflate Action Queue / Activity totals.
  const signupRequests = signup.matchingCount + signup.studentReviewsCount;

  const activity =
    signupRequests +
    tutorApplications +
    tutorRequests +
    tuteeRequests +
    accountAppeals +
    translationDrafts +
    (studentSupport ?? 0) +
    (pendingCards ?? 0) +
    (sessionFlags ?? 0) +
    (crewApplications ?? 0) +
    (crewRequests ?? 0) +
    (approvals ?? 0);

  return {
    features,
    signup,
    signupRequests,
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
    activity,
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
  const breakdown = await getStaffQueueBreakdown(db, role);
  if (!breakdown) return {};

  const counts: NavQueueCounts = {
    activity: breakdown.activity,
    signupRequests: breakdown.signupRequests,
    tutorApplications: breakdown.tutorApplications,
    tutorRequests: breakdown.tutorRequests,
    tuteeRequests: breakdown.tuteeRequests,
  };
  if (breakdown.studentSupport !== undefined)
    counts.studentSupport = breakdown.studentSupport;
  if (breakdown.sessionFlags !== undefined)
    counts.sessionFlags = breakdown.sessionFlags;
  if (
    breakdown.crewApplications !== undefined ||
    breakdown.crewRequests !== undefined
  )
    counts.crewReview =
      (breakdown.crewApplications ?? 0) + (breakdown.crewRequests ?? 0);
  if (breakdown.approvals !== undefined) counts.approvals = breakdown.approvals;
  return counts;
}

/**
 * Role- and feature-scoped triage summary for the staff Dashboard "Needs attention" card.
 * Lists every non-zero actionable queue in Activity's triage order (sorted descending),
 * returning an empty summary for non-elevated roles.
 */
export async function getDashboardTriage(
  db: DomainDb,
  role: string,
): Promise<DashboardTriageSummary> {
  const breakdown = await getStaffQueueBreakdown(db, role);
  if (!breakdown) return { totalOpen: 0, activeQueues: 0, items: [] };

  const allItems: DashboardTriageItem[] = [
    {
      key: "matching",
      labelKey: "admin.activity.counters.unmatchedSignups",
      count: breakdown.signup.matchingCount,
      href: "/admin/requests",
      tone: "teal",
    },
    {
      key: "studentReviews",
      labelKey: "admin.activity.counters.signupReviews",
      count: breakdown.signup.studentReviewsCount,
      href: "/admin/requests",
      tone: "amber",
    },
    ...(breakdown.studentSupport !== undefined
      ? [
          {
            key: "studentAppeals",
            labelKey: "admin.activity.counters.studentAppeals",
            count: breakdown.studentSupport,
            href: "/admin/student-support",
            tone: "red" as const,
          },
        ]
      : []),
    {
      key: "accountAppeals",
      labelKey: "admin.activity.counters.accountAppeals",
      count: breakdown.accountAppeals,
      href: "/admin/users",
      tone: "red",
    },
    {
      key: "translationDrafts",
      labelKey: "admin.activity.counters.translationDrafts",
      count: breakdown.translationDrafts,
      href: "/localization?view=review",
      tone: "amber",
    },
    ...(breakdown.approvals !== undefined
      ? [
          {
            key: "approvals",
            labelKey: "admin.activity.counters.approvals",
            count: breakdown.approvals,
            href: "/admin/approvals",
            tone: "amber" as const,
          },
        ]
      : []),
    {
      key: "apps",
      labelKey: "admin.activity.counters.openApplications",
      count: breakdown.tutorApplications,
      href: "/admin/applications",
      tone: "teal",
    },
    ...(breakdown.pendingCards !== undefined
      ? [
          {
            key: "cards",
            labelKey: "admin.activity.counters.cardsToReview",
            count: breakdown.pendingCards,
            href: "/admin/discipline",
            tone: "red" as const,
          },
        ]
      : []),
    {
      key: "tutorReq",
      labelKey: "admin.activity.counters.tutorRequests",
      count: breakdown.tutorRequests,
      href: "/admin/tutor-requests",
      tone: "amber",
    },
    {
      key: "tuteeReq",
      labelKey: "admin.activity.counters.tuteeRequests",
      count: breakdown.tuteeRequests,
      href: "/admin/tutee-requests",
      tone: "amber",
    },
    ...(breakdown.sessionFlags !== undefined
      ? [
          {
            key: "flags",
            labelKey: "admin.activity.counters.sessionFlags",
            count: breakdown.sessionFlags,
            href: "/admin/session-flags",
            tone: "red" as const,
          },
        ]
      : []),
    ...(breakdown.crewApplications !== undefined
      ? [
          {
            key: "crewApps",
            labelKey: "admin.activity.counters.crewApplications",
            count: breakdown.crewApplications,
            href: "/admin/crew-review",
            tone: "accent" as const,
          },
        ]
      : []),
    ...(breakdown.crewRequests !== undefined
      ? [
          {
            key: "crewReq",
            labelKey: "admin.activity.counters.crewRequests",
            count: breakdown.crewRequests,
            href: "/admin/crew-review",
            tone: "amber" as const,
          },
        ]
      : []),
  ];

  const items = allItems
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count);

  return {
    totalOpen: breakdown.activity,
    activeQueues: items.length,
    items,
  };
}
