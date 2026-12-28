import { academicSummary } from "~/lib/academics";
import { standingFromCounts } from "~/lib/discipline";
import { legacyAcademicRecordId } from "~/lib/historical-academics";
import { summarizeTuteeBlockAttendance } from "~/lib/session-blocks";
import { createMissingPhoneChecker } from "~/lib/signup-contact-config";
import { isHistoricalTutee } from "~/lib/tutee-history";
import { legacyAcademic } from "~/server/academics";
import { isLivePrismaClient } from "~/server/db-scope";
import { executionParticipantIdsBatch } from "~/server/participant-execution";
import { getActivePeriodOrNull } from "~/server/period";
import { getSignupSettingsBundle } from "~/server/program/signup-fields";
import {
  emptyRequestInvalidity,
  requestInvalidity,
} from "~/server/request-invalidity";
import type { DomainDb } from "~/server/transactions";
import { historicalOwners } from "~/server/tutee-history";
import { loadTuteeListLiveSql, loadTuteeListOrm } from "./list-loaders";

/**
 * Per-tutee stats for the admin tutees view: block-deduplicated session attendance +
 * discipline standing. Aggregated in Postgres so combined `mergeGroupId` sibling rows
 * never double-count a tutee's attendance and history stays server-side.
 */
export async function getTuteeStats(db: DomainDb) {
  const [sessionGroups, cardGroups] = await Promise.all([
    typeof db.$queryRaw === "function"
      ? db.$queryRaw<{ tuteeId: string; status: string; count: number }[]>`
            WITH merged_groups AS (
              SELECT DISTINCT s."mergeGroupId" AS gid
              FROM "Session" s
              WHERE s."mergeGroupId" IS NOT NULL
            ),
            merged_session_ids AS (
              SELECT s.id
              FROM "Session" s
              JOIN merged_groups mg ON s."mergeGroupId" = mg.gid
              UNION
              SELECT s.id
              FROM "Session" s
              JOIN merged_groups mg ON s.id = mg.gid
            ),
            merged_dedup AS (
              SELECT DISTINCT ON (COALESCE(s."mergeGroupId", s.id), st."tuteeId")
                st."tuteeId",
                st.status
              FROM merged_session_ids ms
              JOIN "Session" s ON s.id = ms.id
              JOIN "SessionTutee" st ON st."sessionId" = s.id
              ORDER BY COALESCE(s."mergeGroupId", s.id), st."tuteeId", (s."mergeGroupId" IS NULL OR s."mergeGroupId" = s.id) DESC, s.id ASC
            ),
            standalone AS (
              SELECT st."tuteeId", st.status
              FROM "SessionTutee" st
              WHERE NOT EXISTS (
                SELECT 1 FROM merged_session_ids ms WHERE ms.id = st."sessionId"
              )
            )
            SELECT
              "tuteeId",
              status::text AS status,
              COUNT(*)::int AS count
            FROM (
              SELECT "tuteeId", status FROM standalone
              UNION ALL
              SELECT "tuteeId", status FROM merged_dedup
            ) combined
            GROUP BY "tuteeId", status
          `
      : db.sessionTutee
          .findMany({
            select: {
              tuteeId: true,
              status: true,
              session: { select: { id: true, mergeGroupId: true } },
            },
          })
          .then((rows) => {
            const groups: {
              tuteeId: string;
              status: string;
              count: number;
            }[] = [];
            for (const [tuteeId, counts] of summarizeTuteeBlockAttendance(
              rows,
            )) {
              for (const [status, count] of counts) {
                groups.push({ tuteeId, status, count });
              }
            }
            return groups;
          }),
    db.disciplinaryCard.groupBy({
      by: ["tuteeId", "color", "reviewStatus"],
      _count: { _all: true },
    }),
  ]);

  type Agg = {
    sessions: number;
    present: number;
    excused: number;
    unexcused: number;
    validYellow: number;
    validRed: number;
    pendingYellow: number;
    pendingRed: number;
  };
  const byTutee = new Map<string, Agg>();
  const get = (id: string): Agg => {
    const existing = byTutee.get(id);
    if (existing) return existing;
    const fresh: Agg = {
      sessions: 0,
      present: 0,
      excused: 0,
      unexcused: 0,
      validYellow: 0,
      validRed: 0,
      pendingYellow: 0,
      pendingRed: 0,
    };
    byTutee.set(id, fresh);
    return fresh;
  };

  for (const g of sessionGroups) {
    const e = get(g.tuteeId);
    const n = Number(g.count);
    e.sessions += n;
    if (g.status === "PRESENT") e.present += n;
    else if (g.status === "EXCUSED_ABSENT") e.excused += n;
    else e.unexcused += n;
  }
  const cardExecution = await executionParticipantIdsBatch(
    db,
    "TUTEE",
    cardGroups.map((row) => row.tuteeId),
  );
  for (const g of cardGroups) {
    // Attendance stays with its original evidence actor. Current discipline
    // aggregates exact execution sources and retains the source's own display.
    const currentId = cardExecution.get(g.tuteeId)!;
    const recipients =
      currentId === g.tuteeId
        ? [get(g.tuteeId)]
        : [get(g.tuteeId), get(currentId)];
    for (const e of recipients) {
      const n = g._count._all;
      if (g.reviewStatus === "VALID") {
        if (g.color === "YELLOW") e.validYellow += n;
        else e.validRed += n;
      } else if (g.reviewStatus === "PENDING") {
        if (g.color === "YELLOW") e.pendingYellow += n;
        else e.pendingRed += n;
      }
      // INVALID cards are ignored (don't count toward standing).
    }
  }

  const result: Record<
    string,
    {
      sessions: number;
      present: number;
      excused: number;
      unexcused: number;
      validYellow: number;
      validRed: number;
      effectiveReds: number;
      removalPending: boolean;
    }
  > = {};
  for (const [id, e] of byTutee) {
    const s = standingFromCounts(e);
    result[id] = {
      sessions: e.sessions,
      present: e.present,
      excused: e.excused,
      unexcused: e.unexcused,
      validYellow: s.validYellow,
      validRed: s.validRed,
      effectiveReds: s.effectiveReds,
      removalPending: s.removalPending,
    };
  }
  return result;
}

export async function listTutees(
  db: DomainDb,
  maskManagementData: boolean,
  scope: "current" | "all" = "all",
) {
  const isViewer = maskManagementData;
  const active = await getActivePeriodOrNull(db);
  const periodKey = active ? `${active.schoolYear} ${active.quarter}` : null;

  const removedPromise = periodKey
    ? db.tuteeRemovalRequest.findMany({
        where: {
          kind: "PUNISHMENT",
          state: "APPROVED",
          removedPeriodKey: periodKey,
          tutee: { is: { status: "INACTIVE" } },
        },
        select: {
          tutee: {
            select: {
              id: true,
              englishName: true,
              email: true,
              phone: true,
            },
          },
        },
      })
    : Promise.resolve([]);
  const signupBundlePromise = isViewer
    ? Promise.resolve(null)
    : getSignupSettingsBundle(db);

  const useLiveSql = isLivePrismaClient(db);
  const loaded = useLiveSql
    ? await loadTuteeListLiveSql(db, {
        isViewer,
        scope,
        active,
        removedPromise,
        signupBundlePromise,
      })
    : await loadTuteeListOrm(db, {
        isViewer,
        scope,
        active,
        removedPromise,
        signupBundlePromise,
      });

  const {
    tutees,
    periods,
    invaliditiesByTutee,
    declinesByTutee,
    removed,
    signupBundle,
  } = loaded;
  let { correctedAcademics } = loaded;

  const norm = (s: string | null | undefined) => {
    const v = s?.trim().toLowerCase();
    if (!v) return null;
    return v;
  };
  const bannedNames = new Set(
    removed.map((r) => norm(r.tutee.englishName)).filter(Boolean),
  );
  const bannedEmails = new Set(
    removed.map((r) => norm(r.tutee.email)).filter(Boolean),
  );
  const bannedPhones = new Set(
    removed.map((r) => norm(r.tutee.phone)).filter(Boolean),
  );

  const unlinkedTuteeIds = tutees
    .filter((t) => !t.user)
    .map((t) => t.id);
  const needsCurrentHistoricalAcademics =
    useLiveSql &&
    scope === "current" &&
    tutees.length > 0;
  // Only current flag generations can move a legacy signup into Needs review.
  // Observers receive no appeal evidence or pending-review signal.
  const flagged = [...invaliditiesByTutee.values()].filter(
    (row) => row.invalidatedAt,
  );

  const [retainedOwners, pendingAppeals, currentHistoricalAcademics] =
    await Promise.all([
      unlinkedTuteeIds.length
        ? historicalOwners(db, unlinkedTuteeIds)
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
      !isViewer && flagged.length
        ? db.requestInvalidityAppeal.findMany({
            where: {
              status: "PENDING",
              notice: {
                requestKind: "signup",
                OR: flagged.map((row) => ({
                  requestId: row.tuteeId,
                  requestVersion: row.invalidityVersion,
                })),
              },
            },
            select: { notice: { select: { requestId: true } } },
          })
        : Promise.resolve([]),
      needsCurrentHistoricalAcademics
        ? db.historicalAcademicRecord.findMany({
            where: {
              id: {
                in: tutees.map((row) => legacyAcademicRecordId("TUTEE", row.id)),
              },
            },
            select: {
              id: true,
              tuteeId: true,
              rawGrade: true,
              schoolYear: true,
              academicallyGraduated: true,
              corrections: {
                orderBy: { revision: "desc" },
                take: 1,
                select: { rawGrade: true, schoolYear: true },
              },
            },
          })
        : Promise.resolve(null),
    ]);

  if (currentHistoricalAcademics !== null) {
    correctedAcademics = currentHistoricalAcademics;
  }

  const correctionsByTutee = new Map(
    correctedAcademics.map((row) => [row.tuteeId, row.corrections[0] ?? null]),
  );
  // Current-account synchronization can change roster mirrors after preservation.
  // Summaries must prefer the saved original, including deliberately unknown values.
  const originalsByTutee = new Map(
    correctedAcademics.map(
      ({ tuteeId, rawGrade, schoolYear, academicallyGraduated }) => [
        tuteeId,
        { rawGrade, schoolYear, academicallyGraduated },
      ],
    ),
  );
  const pendingAppealIds = new Set(
    pendingAppeals.map((row) => row.notice.requestId),
  );
  const checkMissingPhone = signupBundle
    ? createMissingPhoneChecker(signupBundle.contactConfig)
    : null;
  const projectAccount = (
    acct: {
      id: string;
      name: string | null;
      alternativeNames?: string | null;
      profileVersion: number;
      username: string | null;
      email: string | null;
      emailVerifiedAt: Date | null;
    } | null,
  ) =>
    acct
      ? {
          id: acct.id,
          name: acct.name,
          alternativeNames: acct.alternativeNames ?? null,
          profileVersion: acct.profileVersion,
          username: acct.username,
          email: acct.email,
          emailVerifiedAt: acct.emailVerifiedAt,
        }
      : null;
  return tutees.map((t) => {
    // Flag a (still-pending) re-signup that matches a banned identity this quarter — by exact
    // name / email / phone — so an admin can vet it. Never auto-blocks; it just labels.
    const match =
      t.status === "PENDING"
        ? {
            name: !!norm(t.englishName) && bannedNames.has(norm(t.englishName)),
            email: !!norm(t.email) && bannedEmails.has(norm(t.email)),
            phone: !!norm(t.phone) && bannedPhones.has(norm(t.phone)),
          }
        : null;
    const bannedMatch =
      match && (match.name || match.email || match.phone) ? match : null;
    // Withhold staff free-text (notes) and the tutee's typed legal-name signature from VIEWER.
    const rawOwner = t.user ?? retainedOwners.get(t.id) ?? null;
    const historical = isHistoricalTutee(t, active?.termId ?? null);
    const historicalGrade = historical || correctionsByTutee.has(t.id);
    const enrollmentPeriod = t.intakeTermId
      ? (periods.get(t.intakeTermId) ?? null)
      : null;
    const academic = academicSummary(
      rawOwner?.academicProfile ??
        legacyAcademic(t.gradeLevel, t.academicallyGraduated),
      active?.schoolYear,
    );
    const enrollmentCorrection = correctionsByTutee.get(t.id) ?? null;
    const enrollmentOriginal = originalsByTutee.get(t.id) ?? null;
    const user = projectAccount(t.user);
    const owner = projectAccount(rawOwner);
    return isViewer
      ? {
          ...t,
          user,
          hasPendingInvalidityAppeal: false,
          ...requestInvalidity(
            invaliditiesByTutee.get(t.id) ?? emptyRequestInvalidity,
            false,
          ),
          notes: null,
          signatureName: null,
          contactMissingPhone: null,
          bannedMatch,
          academic,
          owner,
          historical,
          historicalGrade,
          enrollmentPeriod,
          enrollmentCorrection,
          enrollmentOriginal,
        }
      : {
          ...t,
          user,
          signupDecline: declinesByTutee.get(t.id) ?? null,
          hasPendingInvalidityAppeal: pendingAppealIds.has(t.id),
          ...requestInvalidity(
            invaliditiesByTutee.get(t.id) ?? emptyRequestInvalidity,
          ),
          contactMissingPhone: checkMissingPhone
            ? checkMissingPhone(t.preferredContact, t.phone)
            : false,
          bannedMatch,
          academic,
          owner,
          historical,
          historicalGrade,
          enrollmentPeriod,
          enrollmentCorrection,
          enrollmentOriginal,
        };
  });
}
