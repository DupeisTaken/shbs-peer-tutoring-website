import type { NavQueueCounts } from "~/lib/admin-nav-counts";
import { requestEmailStatus } from "~/lib/request-email-status";
import { activeDroppedSubjectIds } from "~/lib/subject-drop";
import { getFeatures } from "~/server/program/features";
import { currentStudentSignupPayload } from "~/server/student-signup-answers";
import { studentRequestExecutionAssignmentsBatch } from "~/server/student-request-execution";
import { surveyInput } from "~/server/student-survey";
import { inTransaction, type DomainDb } from "~/server/transactions";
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

export type PendingSignupIntakeRow = {
  id: string;
  name: string;
  username: string | null;
  submittedAt: Date;
  subjects: { id: string; name: string }[];
};

/**
 * Shared pending-signup summary matching Activity's exact intake and review rules.
 * Excludes unverified signups, flagged-invalid records, and survey-linked legacy
 * tutees from actionable counts so badges, Dashboard triage, and Activity match
 * the default Open queue on /admin/requests.
 *
 * Uses a lightweight active-term projection + batched execution resolution instead of
 * loading full request-board availability/appeal/tutor joins.
 */
export async function getPendingSignupSummary(
  db: DomainDb,
  options?: { includeIntakeRows?: boolean },
) {
  const compute = async (tx: DomainDb) => {
    const [activeTerm, invalidLegacy, subjects] = await Promise.all([
      tx.term.findFirst({
        where: { active: true },
        orderBy: { createdAt: "desc" },
        select: { id: true },
      }),
      tx.tuteeRequestInvalidity.findMany({
        where: { invalidatedAt: { not: null } },
        select: { tuteeId: true },
      }),
      tx.subject.findMany({ select: { id: true, name: true } }),
    ]);

    const subjectById = new Map(subjects.map((subject) => [subject.id, subject]));

    const surveys = activeTerm
      ? await tx.studentSurvey.findMany({
          where: { intakeTermId: activeTerm.id },
          orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
          select: {
            id: true,
            tuteeId: true,
            intakeTermId: true,
            state: true,
            confirmedAt: true,
            invalidatedAt: true,
            submittedAt: true,
            payload: true,
            currentPayload: true,
            reviews: {
              where: {
                kind: "SUBJECT_DROP",
                state: "APPROVED",
                reopenedAt: null,
              },
              select: {
                kind: true,
                state: true,
                subjectId: true,
                reopenedAt: true,
              },
            },
          },
        })
      : [];

    const linkedTuteeIds = surveys.flatMap((row) =>
      row.tuteeId ? [row.tuteeId] : [],
    );
    const unverifiedSurveys = surveys.filter(
      (row) => !row.invalidatedAt && row.state === "OPEN" && row.confirmedAt == null,
    );
    const openConfirmedSurveys = surveys.filter(
      (row) => !row.invalidatedAt && row.state === "OPEN" && row.confirmedAt != null,
    );

    const excludedLegacyIds = [
      ...new Set([
        ...linkedTuteeIds,
        ...invalidLegacy.map((row) => row.tuteeId),
      ]),
    ];

    const [executionBySurveyId, legacyPendingRows, studentReviews] =
      await Promise.all([
        studentRequestExecutionAssignmentsBatch(tx, openConfirmedSurveys),
        tx.tutee.findMany({
          where: {
            status: "PENDING",
            ...(excludedLegacyIds.length > 0
              ? { id: { notIn: excludedLegacyIds } }
              : {}),
          },
          select: {
            id: true,
            email: true,
            user: { select: { email: true, emailVerifiedAt: true } },
          },
        }),
        activeTerm
          ? tx.studentRequestReview.count({
              where: {
                state: "PENDING",
                OR: [
                  { surveyId: null, legacyIntakeTermId: activeTerm.id },
                  { survey: { intakeTermId: activeTerm.id } },
                ],
              },
            })
          : Promise.resolve(0),
      ]);

    const assignedPairingIds = [
      ...new Set(
        [...executionBySurveyId.values()].flatMap((assignments) =>
          assignments.map((assignment) => assignment.pairingId),
        ),
      ),
    ];
    const unlinkedLegacyIds = legacyPendingRows
      .filter((row) => !row.user)
      .map((row) => row.id);

    const [assignedPairings, retainedOwners] = await Promise.all([
      assignedPairingIds.length
        ? tx.pairing.findMany({
            where: { id: { in: assignedPairingIds } },
            select: { id: true, subject: true },
          })
        : Promise.resolve([]),
      unlinkedLegacyIds.length
        ? historicalOwners(tx, unlinkedLegacyIds)
        : Promise.resolve(new Map<string, null>()),
    ]);

    const pairingSubjectById = new Map(
      assignedPairings.map((pairing) => [pairing.id, pairing.subject]),
    );

    const matchingCandidates: {
      id: string;
      tuteeId: string | null;
      name: string;
      submittedAt: Date;
      subjects: { id: string; name: string }[];
    }[] = [];

    for (const row of openConfirmedSurveys) {
      const input = surveyInput.parse(currentStudentSignupPayload(row));
      const requestedSubjects = [
        input.firstChoiceId,
        ...(input.secondChoiceId ? [input.secondChoiceId] : []),
      ].map(
        (id) =>
          subjectById.get(id) ?? {
            id,
            name: "Unavailable / 已停用",
          },
      );
      const assignments = executionBySurveyId.get(row.id) ?? [];
      const assignedSubjects = new Set(
        assignments
          .map((assignment) => pairingSubjectById.get(assignment.pairingId))
          .filter((subject): subject is string => subject !== undefined),
      );
      const droppedSubjectIds = new Set(
        activeDroppedSubjectIds(row.reviews ?? []),
      );
      const droppedSubjectNames = new Set(
        [...droppedSubjectIds]
          .map((id) => subjectById.get(id)?.name)
          .filter((name): name is string => name !== undefined),
      );
      const hasUnmatchedSubject = requestedSubjects.some(
        (subject) =>
          !assignedSubjects.has(subject.name) &&
          !droppedSubjectIds.has(subject.id) &&
          !droppedSubjectNames.has(subject.name),
      );
      if (hasUnmatchedSubject) {
        matchingCandidates.push({
          id: row.id,
          tuteeId: row.tuteeId,
          name: input.englishName,
          submittedAt: row.submittedAt,
          subjects: requestedSubjects,
        });
      }
    }

    let usernameByTuteeId = new Map<string, string | null>();
    if (options?.includeIntakeRows && matchingCandidates.length) {
      const matchingTuteeIds = matchingCandidates.flatMap((row) =>
        row.tuteeId ? [row.tuteeId] : [],
      );
      if (matchingTuteeIds.length) {
        const tutees = await tx.tutee.findMany({
          where: { id: { in: matchingTuteeIds } },
          select: { id: true, user: { select: { username: true } } },
        });
        usernameByTuteeId = new Map(
          tutees.map((t) => [t.id, t.user?.username ?? null]),
        );
      }
    }

    const matching: PendingSignupIntakeRow[] = matchingCandidates.map((row) => ({
      id: row.id,
      name: row.name,
      username: row.tuteeId ? (usernameByTuteeId.get(row.tuteeId) ?? null) : null,
      submittedAt: row.submittedAt,
      subjects: row.subjects,
    }));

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

    return {
      activeTerm,
      linkedTuteeIds,
      unverified: unverifiedSurveys,
      matching,
      unverifiedCount: unverifiedSurveys.length + unverifiedLegacyCount,
      matchingCount: matching.length + legacyPending,
      studentReviewsCount: studentReviews,
      /** Total verified pending tutee signups awaiting matching (excluding unverified and review items). */
      pendingSignupsCount: matching.length + legacyPending,
    };
  };

  if ("$transaction" in db && typeof db.$transaction === "function") {
    return inTransaction(db, compute, { isolationLevel: "RepeatableRead" });
  }
  return compute(db);
}

type RawQueueCountRow = {
  tutorApplications: number;
  tutorRequests: number;
  tuteeRequests: number;
  accountAppeals: number;
  translationDrafts: number;
  studentSupport: number;
  pendingCards: number;
  sessionFlags: number;
  crewApplications: number;
  crewRequests: number;
  approvals: number;
};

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

  let tutorApplications: number;
  let tutorRequests: number;
  let tuteeRequests: number;
  let accountAppeals: number;
  let translationDrafts: number;
  let studentSupport: number | undefined;
  let pendingCards: number | undefined;
  let sessionFlags: number | undefined;
  let crewApplications: number | undefined;
  let crewRequests: number | undefined;
  let approvals: number | undefined;

  if ("$queryRaw" in db && typeof db.$queryRaw === "function") {
    const [counts] = await db.$queryRaw<RawQueueCountRow[]>`
      SELECT
        (SELECT COUNT(*)::int FROM "TutorApplication" WHERE "invalidatedAt" IS NULL AND status IN ('PENDING', 'INTERVIEW')) AS "tutorApplications",
        (SELECT COUNT(*)::int FROM "TutorStatusRequest" WHERE state = 'PENDING') AS "tutorRequests",
        (SELECT COUNT(*)::int FROM "TuteeRemovalRequest" WHERE kind = 'VOLUNTARY' AND state = 'PENDING') AS "tuteeRequests",
        (SELECT COUNT(*)::int FROM "AccountAppeal" WHERE state = 'PENDING') AS "accountAppeals",
        (SELECT COUNT(*)::int FROM "TranslationDraft" WHERE state = 'PENDING') AS "translationDrafts",
        (CASE WHEN ${features.DISCIPLINE} THEN (SELECT COUNT(*)::int FROM "StudentAppeal" WHERE state = 'PENDING') ELSE 0 END) AS "studentSupport",
        (CASE WHEN ${features.DISCIPLINE} THEN (SELECT COUNT(*)::int FROM "DisciplinaryCard" WHERE "reviewStatus" = 'PENDING') ELSE 0 END) AS "pendingCards",
        (CASE WHEN ${features.CREW} THEN (SELECT COUNT(*)::int FROM "SessionFlag" WHERE state = 'PENDING') ELSE 0 END) AS "sessionFlags",
        (CASE WHEN ${features.CREW} THEN (SELECT COUNT(*)::int FROM "CrewApplication" WHERE status = 'PENDING') ELSE 0 END) AS "crewApplications",
        (CASE WHEN ${features.CREW} THEN (SELECT COUNT(*)::int FROM "CrewStatusRequest" WHERE state = 'PENDING') ELSE 0 END) AS "crewRequests",
        (CASE WHEN ${isAdminTier} THEN (SELECT COUNT(*)::int FROM "ApprovalRequest" WHERE state = 'PENDING') ELSE 0 END) AS "approvals"
    `;
    tutorApplications = counts?.tutorApplications ?? 0;
    tutorRequests = counts?.tutorRequests ?? 0;
    tuteeRequests = counts?.tuteeRequests ?? 0;
    accountAppeals = counts?.accountAppeals ?? 0;
    translationDrafts = counts?.translationDrafts ?? 0;
    studentSupport = features.DISCIPLINE ? (counts?.studentSupport ?? 0) : undefined;
    pendingCards = features.DISCIPLINE ? (counts?.pendingCards ?? 0) : undefined;
    sessionFlags = features.CREW ? (counts?.sessionFlags ?? 0) : undefined;
    crewApplications = features.CREW ? (counts?.crewApplications ?? 0) : undefined;
    crewRequests = features.CREW ? (counts?.crewRequests ?? 0) : undefined;
    approvals = isAdminTier ? (counts?.approvals ?? 0) : undefined;
  } else {
    [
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
  }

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
