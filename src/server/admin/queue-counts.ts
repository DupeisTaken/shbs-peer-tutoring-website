import { cache } from "react";
import type { NavQueueCounts } from "~/lib/admin-nav-counts";
import { db as rootDb } from "~/server/db";
import { databaseScope } from "~/server/db-scope";
import { requestEmailStatus } from "~/lib/request-email-status";
import { bySignupPriority } from "~/lib/signup-request-groups";
import { activeDroppedSubjectIds } from "~/lib/subject-drop";
import { getFeatures } from "~/server/program/features";
import { currentStudentSignupPayload } from "~/server/student-signup-answers";
import { studentRequestExecutionAssignmentsBatch } from "~/server/student-request-execution";
import { surveyInput } from "~/server/student-survey";
import { isLivePrismaClient } from "~/server/db-scope";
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
  priorityAt: Date | null;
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
const getCachedRootPendingSignupSummary = cache((includeIntakeRows: boolean) =>
  computePendingSignupSummary(rootDb, { includeIntakeRows }),
);

export async function getPendingSignupSummary(
  db: DomainDb,
  options?: { includeIntakeRows?: boolean },
) {
  // Deduplicate repeated pending-signup reads across dashboard SSR widgets
  // (e.g. dashboardSummary + renderDashboardNeedsAttention) within a single
  // React render while bypassing React.cache for transactions and test doubles.
  if (db === rootDb && !databaseScope.getStore()) {
    return getCachedRootPendingSignupSummary(Boolean(options?.includeIntakeRows));
  }
  return computePendingSignupSummary(db, options);
}

type RawPendingSurveyRow = {
  id: string;
  tuteeId: string | null;
  intakeTermId: string;
  state: string;
  confirmedAt: Date | null;
  invalidatedAt: Date | null;
  submittedAt: Date;
  priorityAt: Date | null;
  firstChoiceId: string | null;
  secondChoiceId: string | null;
  englishName: string | null;
  droppedSubjectIds: string[];
};

type NormalizedPendingSurvey = {
  id: string;
  tuteeId: string | null;
  intakeTermId: string;
  state: string;
  confirmedAt: Date | null;
  invalidatedAt: Date | null;
  submittedAt: Date;
  priorityAt: Date | null;
  firstChoiceId: string;
  secondChoiceId: string | undefined;
  englishName: string;
  droppedSubjectIds: string[];
};

async function computePendingSignupSummary(
  db: DomainDb,
  options?: { includeIntakeRows?: boolean },
) {
  const includeIntakeRows = Boolean(options?.includeIntakeRows);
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

    // On live Prisma clients, extract only the 2-3 needed JSONB answer fields
    // inside Postgres instead of transferring full payloads and running Zod on
    // every survey row.
    const useSqlSurveyProjection = isLivePrismaClient(tx);

    const surveys: NormalizedPendingSurvey[] = activeTerm
      ? useSqlSurveyProjection
        ? (
            await tx.$queryRaw<RawPendingSurveyRow[]>`
              WITH drops AS (
                SELECT
                  r."surveyId",
                  ARRAY_AGG(r."subjectId") AS "droppedSubjectIds"
                FROM "StudentRequestReview" r
                JOIN "StudentSurvey" s2 ON s2.id = r."surveyId"
                WHERE s2."intakeTermId" = ${activeTerm.id}
                  AND r.kind = 'SUBJECT_DROP'::"StudentReviewKind"
                  AND r.state = 'APPROVED'::"TuteeRequestState"
                  AND r."reopenedAt" IS NULL
                  AND r."subjectId" IS NOT NULL
                  AND r."subjectId" <> ''
                GROUP BY r."surveyId"
              )
              SELECT
                s.id,
                s."tuteeId",
                s."intakeTermId",
                s.state::text AS state,
                s."confirmedAt",
                s."invalidatedAt",
                s."submittedAt",
                s."priorityAt",
                (CASE
                  WHEN s."currentPayload" IS NOT NULL AND jsonb_typeof(s."currentPayload") = 'object'
                    THEN s."currentPayload"
                  ELSE s.payload
                END)->>'firstChoiceId' AS "firstChoiceId",
                (CASE
                  WHEN s."currentPayload" IS NOT NULL AND jsonb_typeof(s."currentPayload") = 'object'
                    THEN s."currentPayload"
                  ELSE s.payload
                END)->>'secondChoiceId' AS "secondChoiceId",
                CASE
                  WHEN ${includeIntakeRows} THEN
                    (CASE
                      WHEN s."currentPayload" IS NOT NULL AND jsonb_typeof(s."currentPayload") = 'object'
                        THEN s."currentPayload"
                      ELSE s.payload
                    END)->>'englishName'
                  ELSE NULL
                END AS "englishName",
                COALESCE(d."droppedSubjectIds", ARRAY[]::text[]) AS "droppedSubjectIds"
              FROM "StudentSurvey" s
              LEFT JOIN drops d ON d."surveyId" = s.id
              WHERE s."intakeTermId" = ${activeTerm.id}
              ORDER BY s."submittedAt" ASC, s.id ASC
            `
          ).map((row) => {
            const trimmedSecond = row.secondChoiceId?.trim();
            return {
              id: row.id,
              tuteeId: row.tuteeId,
              intakeTermId: row.intakeTermId,
              state: row.state,
              confirmedAt: row.confirmedAt,
              invalidatedAt: row.invalidatedAt,
              submittedAt: row.submittedAt,
              priorityAt: row.priorityAt,
              firstChoiceId: row.firstChoiceId ?? "",
              secondChoiceId: trimmedSecond?.length ? trimmedSecond : undefined,
              englishName: (row.englishName ?? "").trim(),
              droppedSubjectIds: row.droppedSubjectIds ?? [],
            };
          })
        : (
            await tx.studentSurvey.findMany({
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
                priorityAt: true,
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
          ).map((row) => {
            const isOpenConfirmed =
              !row.invalidatedAt &&
              row.state === "OPEN" &&
              row.confirmedAt != null;
            const parsed = isOpenConfirmed
              ? surveyInput.parse(currentStudentSignupPayload(row))
              : null;
            return {
              id: row.id,
              tuteeId: row.tuteeId,
              intakeTermId: row.intakeTermId,
              state: row.state,
              confirmedAt: row.confirmedAt,
              invalidatedAt: row.invalidatedAt,
              submittedAt: row.submittedAt,
              priorityAt: row.priorityAt ?? null,
              firstChoiceId: parsed?.firstChoiceId ?? "",
              secondChoiceId: parsed?.secondChoiceId,
              englishName: parsed?.englishName ?? "",
              droppedSubjectIds: activeDroppedSubjectIds(row.reviews ?? []),
            };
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

    const invalidLegacyTuteeIds = invalidLegacy.map((row) => row.tuteeId);
    const excludedLegacyIds = [
      ...new Set([...linkedTuteeIds, ...invalidLegacyTuteeIds]),
    ];

    const [executionBySurveyId, legacyPendingRows, studentReviews] =
      await Promise.all([
        studentRequestExecutionAssignmentsBatch(
          tx,
          openConfirmedSurveys,
          undefined,
          { includePairingSubject: true },
        ),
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

    const pairingSubjectById = new Map<string, string>();
    const missingSubjectPairingIds = new Set<string>();
    for (const assignments of executionBySurveyId.values()) {
      for (const assignment of assignments) {
        if (assignment.pairingSubject !== undefined) {
          pairingSubjectById.set(assignment.pairingId, assignment.pairingSubject);
        } else {
          missingSubjectPairingIds.add(assignment.pairingId);
        }
      }
    }
    const unlinkedLegacyIds = legacyPendingRows
      .filter((row) => !row.user)
      .map((row) => row.id);

    const [assignedPairings, retainedOwners] = await Promise.all([
      missingSubjectPairingIds.size
        ? tx.pairing.findMany({
            where: { id: { in: [...missingSubjectPairingIds] } },
            select: { id: true, subject: true },
          })
        : Promise.resolve([]),
      unlinkedLegacyIds.length
        ? historicalOwners(tx, unlinkedLegacyIds)
        : Promise.resolve(
            new Map<
              string,
              Awaited<ReturnType<typeof historicalOwners>> extends Map<
                string,
                infer V
              >
                ? V
                : never
            >(),
          ),
    ]);

    for (const pairing of assignedPairings) {
      pairingSubjectById.set(pairing.id, pairing.subject);
    }

    const matchingCandidates: {
      id: string;
      tuteeId: string | null;
      name: string;
      submittedAt: Date;
      priorityAt: Date | null;
      subjects: { id: string; name: string }[];
    }[] = [];

    for (const row of openConfirmedSurveys) {
      const requestedSubjects = [
        row.firstChoiceId,
        ...(row.secondChoiceId ? [row.secondChoiceId] : []),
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
      const droppedSubjectIds = new Set(row.droppedSubjectIds);
      const droppedSubjectNames = new Set(
        [...droppedSubjectIds]
          .map((id) => subjectById.get(id)?.name)
          .filter((name): name is string => name !== undefined),
      );
      const activeSubjects = requestedSubjects.filter(
        (subject) =>
          !droppedSubjectIds.has(subject.id) &&
          !droppedSubjectNames.has(subject.name),
      );
      const hasUnmatchedSubject =
        activeSubjects.length === 0 ||
        activeSubjects.some((subject) => !assignedSubjects.has(subject.name));
      if (hasUnmatchedSubject) {
        matchingCandidates.push({
          id: row.id,
          tuteeId: row.tuteeId,
          name: row.englishName,
          submittedAt: row.submittedAt,
          priorityAt: row.priorityAt ?? null,
          subjects: requestedSubjects,
        });
      }
    }

    let usernameByTuteeId = new Map<string, string | null>();
    if (includeIntakeRows && matchingCandidates.length) {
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

    const matching: PendingSignupIntakeRow[] = bySignupPriority(
      matchingCandidates.map((row) => ({
        id: row.id,
        name: row.name,
        username: row.tuteeId ? (usernameByTuteeId.get(row.tuteeId) ?? null) : null,
        submittedAt: row.submittedAt,
        priorityAt: row.priorityAt,
        subjects: row.subjects,
      })),
    );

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
      invalidLegacyTuteeIds,
      retainedLegacyOwners: retainedOwners,
      resolvedLegacyOwnerIds: new Set(unlinkedLegacyIds),
      unverified: unverifiedSurveys,
      matching,
      unverifiedCount: unverifiedSurveys.length + unverifiedLegacyCount,
      matchingCount: matching.length + legacyPending,
      studentReviewsCount: studentReviews,
      /** Total verified pending tutee signups awaiting matching (excluding unverified and review items). */
      pendingSignupsCount: matching.length + legacyPending,
    };
  };

  return inTransaction(db, compute, { isolationLevel: "RepeatableRead" });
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

  const [counts] = await db.$queryRaw<RawQueueCountRow[]>`
    SELECT
      (SELECT COUNT(*)::int FROM "TutorApplication" WHERE "invalidatedAt" IS NULL AND status IN ('PENDING', 'INTERVIEW')) AS "tutorApplications",
      (SELECT COUNT(*)::int FROM "TutorStatusRequest" WHERE state = 'PENDING') AS "tutorRequests",
      (SELECT COUNT(*)::int FROM "TuteeRemovalRequest" WHERE kind = 'VOLUNTARY' AND state = 'PENDING') AS "tuteeRequests",
      (SELECT COUNT(*)::int FROM "AccountAppeal" WHERE state = 'PENDING') AS "accountAppeals",
      (SELECT COUNT(*)::int FROM "TranslationDraft" WHERE state = 'PENDING') AS "translationDrafts",
      (CASE WHEN ${features.DISCIPLINE} THEN (SELECT COUNT(*)::int FROM "StudentAppeal" WHERE state = 'PENDING') ELSE 0 END) AS "studentSupport",
      (CASE WHEN ${features.DISCIPLINE} THEN (SELECT COUNT(*)::int FROM "DisciplinaryCard" WHERE "reviewStatus" = 'PENDING') ELSE 0 END) AS "pendingCards",
      (SELECT COUNT(*)::int FROM "SessionFlag" WHERE state = 'PENDING') AS "sessionFlags",
      (CASE WHEN ${features.CREW} THEN (SELECT COUNT(*)::int FROM "CrewApplication" WHERE status = 'PENDING') ELSE 0 END) AS "crewApplications",
      (CASE WHEN ${features.CREW} THEN (SELECT COUNT(*)::int FROM "CrewStatusRequest" WHERE state = 'PENDING') ELSE 0 END) AS "crewRequests",
      (CASE WHEN ${isAdminTier} THEN (SELECT COUNT(*)::int FROM "ApprovalRequest" WHERE state = 'PENDING') ELSE 0 END) AS "approvals"
  `;
  const tutorApplications = counts?.tutorApplications ?? 0;
  const tutorRequests = counts?.tutorRequests ?? 0;
  const tuteeRequests = counts?.tuteeRequests ?? 0;
  const accountAppeals = counts?.accountAppeals ?? 0;
  const translationDrafts = counts?.translationDrafts ?? 0;
  const studentSupport = features.DISCIPLINE ? (counts?.studentSupport ?? 0) : undefined;
  const pendingCards = features.DISCIPLINE ? (counts?.pendingCards ?? 0) : undefined;
  const sessionFlags = counts?.sessionFlags ?? 0;
  const crewApplications = features.CREW ? (counts?.crewApplications ?? 0) : undefined;
  const crewRequests = features.CREW ? (counts?.crewRequests ?? 0) : undefined;
  const approvals = isAdminTier ? (counts?.approvals ?? 0) : undefined;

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
    sessionFlags +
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
    sessionFlags: breakdown.sessionFlags,
  };
  if (breakdown.studentSupport !== undefined)
    counts.studentSupport = breakdown.studentSupport;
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
    {
      key: "flags",
      labelKey: "admin.activity.counters.sessionFlags",
      count: breakdown.sessionFlags,
      href: "/admin/session-flags",
      tone: "red" as const,
    },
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
