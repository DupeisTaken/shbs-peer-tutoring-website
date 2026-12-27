import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  Prisma,
  type AcademicStatus,
  type Quarter,
  type SignupSource,
  type TuteeStatus,
} from "../../../generated/prisma";
import { academicSummary, normalizeGrade } from "~/lib/academics";
import { standingFromCounts } from "~/lib/discipline";
import { legacyAcademicRecordId } from "~/lib/historical-academics";
import { legacySignupDeclineView } from "~/lib/legacy-signup-decline";
import { notificationInAppEvent } from "~/lib/notification-details";
import { fullPersonName, optionalPersonNameFields } from "~/lib/person-name";
import { summarizeTuteeBlockAttendance } from "~/lib/session-blocks";
import { createMissingPhoneChecker } from "~/lib/signup-contact-config";
import { isHistoricalTutee } from "~/lib/tutee-history";
import { legacyAcademic } from "~/server/academics";
import { updateAccountProfile } from "~/server/account-profile";
import {
  activeManagementActor,
  blankToNull,
  boundedTrimmed,
  cuid,
  lockManagementAccounts,
  optionalReason,
  TUTEE_STATUS,
} from "~/server/admin/management-helpers";
import type { AdminSession } from "~/server/admin/tutor-roster";
import { enforceAssignmentQualification } from "~/server/assignment-qualification";
import { recordAudit } from "~/server/audit/log";
import { lockUsernameNamespace } from "~/server/auth/username";
import { expectedUpdatedAt, staleConflict } from "~/server/concurrency";
import { finalizeDueOptOuts } from "~/server/discipline/removal";
import { preserveHistoricalAcademics } from "~/server/historical-academics";
import { notifyUsers } from "~/server/notifications/create";
import {
  executionParticipantId,
  executionParticipantIdsBatch,
  releaseDisbandedPairingReservations,
  supersededPairingIds,
} from "~/server/participant-execution";
import { requireParticipantSourceParticipation } from "~/server/participant-source-restrictions";
import { findDatabaseErrorCode } from "~/server/pg-errors";
import { getActivePeriod, getActivePeriodOrNull } from "~/server/period";
import {
  configuredLegacyIntakeName,
  configuredNewNames,
  configuredProfileNames,
} from "~/server/program/name-fields";
import {
  assertOfferedGrade,
  assertPrimaryName,
} from "~/server/program/profile-policy";
import { getSignupSettingsBundle } from "~/server/program/signup-fields";
import { lockCatalogue } from "~/server/qualifications";
import { withRecoveryDeliverySource } from "~/server/recovery/delivery-effects";
import {
  assertTuteeInvalidityCleared,
  emptyRequestInvalidity,
  lockLegacySignupReview,
  lockStudentRequestReview,
  requestInvalidity,
} from "~/server/request-invalidity";
import {
  invalidateSessionPlansForPairings,
  lockSessionPlanning,
} from "~/server/session-planning";
import { assertNoPublishedTuteeDeletion } from "~/server/session-planning/deletion-guards";
import { assertHeadDiscretionarySignupChange } from "~/server/student-signup-management";
import { synchronizeStudentSignupAnswers } from "~/server/student-signup-revisions";
import {
  assertStudentRequestAssignable,
  lockStudentRequestsInCanonicalOrder,
  stampStudentAssignment,
} from "~/server/student-request-state";
import { isLivePrismaClient } from "~/server/db-scope";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";
import { historicalOwners } from "~/server/tutee-history";
import { assertPairingGroupsRemainEligible } from "~/server/tutor-scheduling";

async function orNullOnNotFound<T>(query: Promise<T>): Promise<T | null> {
  try {
    return await query;
  } catch (error) {
    if (findDatabaseErrorCode(error, ["P2025"]) !== null) {
      return null;
    }
    throw error;
  }
}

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

type RawTuteeListRow = {
  id: string;
  personId: string | null;
  historyIdentityRevision: number;
  signupSource: SignupSource;
  intakeTermId: string | null;
  signupSubmittedAt: Date | null;
  englishName: string;
  firstName: string | null;
  lastName: string | null;
  preferredName: string | null;
  legacyName: string | null;
  alternativeNames: string | null;
  email: string | null;
  phone: string | null;
  preferredContact: string | null;
  gradeLevel: string | null;
  academicallyGraduated: boolean;
  notes: string | null;
  status: TuteeStatus;
  firstChoiceId: string | null;
  secondChoiceId: string | null;
  signedRulebook: boolean;
  signatureName: string | null;
  signedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  userId: string | null;
  userName: string | null;
  userAlternativeNames: string | null;
  userProfileVersion: number | null;
  userUsername: string | null;
  userEmail: string | null;
  userEmailVerifiedAt: Date | null;
  apUserId: string | null;
  apStatus: AcademicStatus | null;
  apGradeLevel: number | null;
  apRawGrade: string | null;
  apSchoolYear: string | null;
  apConfirmedAt: Date | null;
  apReconfirmRequired: boolean | null;
  s1Id: string | null;
  s1Name: string | null;
  s2Id: string | null;
  s2Name: string | null;
  termSchoolYear: string | null;
  termQuarter: Quarter | null;
  invTuteeId: string | null;
  invalidReason: string | null;
  invalidatedAt: Date | null;
  invalidatedById: string | null;
  invalidatedByName: string | null;
  invalidityVersion: number | null;
  lsdTuteeId: string | null;
  lsdTermId: string | null;
  lsdResolvedAt: Date | null;
  lsdResolvedById: string | null;
  lsdResolvedByName: string | null;
  lsdIntakeSnapshot: unknown;
};

type TuteeListEntry = {
  id: string;
  personId: string | null;
  historyIdentityRevision: number;
  signupSource: SignupSource;
  intakeTermId: string | null;
  signupSubmittedAt: Date | null;
  englishName: string;
  firstName: string | null;
  lastName: string | null;
  preferredName: string | null;
  legacyName: string | null;
  alternativeNames: string | null;
  email: string | null;
  phone: string | null;
  preferredContact: string | null;
  gradeLevel: string | null;
  academicallyGraduated: boolean;
  notes: string | null;
  status: TuteeStatus;
  firstChoiceId: string | null;
  secondChoiceId: string | null;
  signedRulebook: boolean;
  signatureName: string | null;
  signedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  user: {
    id: string;
    name: string | null;
    alternativeNames: string | null;
    profileVersion: number;
    academicProfile: {
      userId: string;
      status: AcademicStatus;
      gradeLevel: number | null;
      rawGrade: string | null;
      schoolYear: string | null;
      confirmedAt: Date | null;
      reconfirmRequired: boolean;
    } | null;
    username: string | null;
    email: string;
    emailVerifiedAt: Date | null;
  } | null;
  firstChoice: { id: string; name: string } | null;
  secondChoice: { id: string; name: string } | null;
  availabilities: {
    tuteeId: string;
    slotId: string;
    slot: {
      id: string;
      label: string;
      dayOfWeek: number;
      startMin: number;
      endMin: number;
    };
  }[];
};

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

  let tutees: TuteeListEntry[];
  const periods = new Map<string, { schoolYear: string; quarter: Quarter }>();
  const invaliditiesByTutee = new Map<
    string,
    {
      tuteeId: string;
      invalidReason: string | null;
      invalidatedAt: Date | null;
      invalidatedById: string | null;
      invalidatedByName: string | null;
      invalidityVersion: number;
    }
  >();
  const declinesByTutee = new Map<
    string,
    ReturnType<typeof legacySignupDeclineView>
  >();
  let removed: Awaited<typeof removedPromise>;
  let signupBundle: Awaited<typeof signupBundlePromise>;
  let correctedAcademics: {
    id: string;
    tuteeId: string | null;
    rawGrade: string | null;
    schoolYear: string | null;
    academicallyGraduated: boolean;
    corrections: { rawGrade: string | null; schoolYear: string | null }[];
  }[];

  const useLiveSql = isLivePrismaClient(db);
  if (useLiveSql) {
    const currentWhereSql =
      scope === "current"
        ? active
          ? Prisma.sql`WHERE t.status <> 'INACTIVE'::"TuteeStatus" AND (t."intakeTermId" IS NULL OR t."intakeTermId" = ${active.termId})`
          : Prisma.sql`WHERE t.status <> 'INACTIVE'::"TuteeStatus" AND t."intakeTermId" IS NULL`
        : Prisma.empty;
    // Decision snapshots include private intake and ownership evidence. Observers
    // receive no property or query for this management-only retained lifecycle.
    const declineSelectSql = isViewer
      ? Prisma.sql`
          NULL::text AS "lsdTuteeId",
          NULL::text AS "lsdTermId",
          NULL::timestamp AS "lsdResolvedAt",
          NULL::text AS "lsdResolvedById",
          NULL::text AS "lsdResolvedByName",
          NULL::jsonb AS "lsdIntakeSnapshot"
        `
      : Prisma.sql`
          lsd."tuteeId" AS "lsdTuteeId",
          lsd."termId" AS "lsdTermId",
          lsd."resolvedAt" AS "lsdResolvedAt",
          lsd."resolvedById" AS "lsdResolvedById",
          lsd."resolvedByName" AS "lsdResolvedByName",
          lsd."intakeSnapshot" AS "lsdIntakeSnapshot"
        `;
    const declineJoinSql = isViewer
      ? Prisma.empty
      : Prisma.sql`LEFT JOIN "LegacySignupDecline" lsd ON lsd."tuteeId" = t.id`;

    const tuteeQuery = Prisma.sql`
      SELECT
        t.id,
        t."personId",
        t."historyIdentityRevision",
        t."signupSource"::text AS "signupSource",
        t."intakeTermId",
        t."signupSubmittedAt",
        t."englishName",
        t."firstName",
        t."lastName",
        t."preferredName",
        t."legacyName",
        t."alternativeNames",
        t.email,
        t.phone,
        t."preferredContact",
        t."gradeLevel",
        t."academicallyGraduated",
        t.notes,
        t.status::text AS status,
        t."firstChoiceId",
        t."secondChoiceId",
        t."signedRulebook",
        t."signatureName",
        t."signedAt",
        t."createdAt",
        t."updatedAt",
        u.id AS "userId",
        u.name AS "userName",
        u."alternativeNames" AS "userAlternativeNames",
        u."profileVersion" AS "userProfileVersion",
        u.username AS "userUsername",
        u.email AS "userEmail",
        u."emailVerifiedAt" AS "userEmailVerifiedAt",
        ap."userId" AS "apUserId",
        ap.status::text AS "apStatus",
        ap."gradeLevel" AS "apGradeLevel",
        ap."rawGrade" AS "apRawGrade",
        ap."schoolYear" AS "apSchoolYear",
        ap."confirmedAt" AS "apConfirmedAt",
        ap."reconfirmRequired" AS "apReconfirmRequired",
        s1.id AS "s1Id",
        s1.name AS "s1Name",
        s2.id AS "s2Id",
        s2.name AS "s2Name",
        tm."schoolYear" AS "termSchoolYear",
        tm.quarter::text AS "termQuarter",
        inv."tuteeId" AS "invTuteeId",
        inv."invalidReason",
        inv."invalidatedAt",
        inv."invalidatedById",
        inv."invalidatedByName",
        inv."invalidityVersion",
        ${declineSelectSql}
      FROM "Tutee" t
      LEFT JOIN "User" u ON u."studentId" = t.id
      LEFT JOIN "AcademicProfile" ap ON ap."userId" = u.id
      LEFT JOIN "Subject" s1 ON s1.id = t."firstChoiceId"
      LEFT JOIN "Subject" s2 ON s2.id = t."secondChoiceId"
      LEFT JOIN "Term" tm ON tm.id = t."intakeTermId"
      LEFT JOIN "TuteeRequestInvalidity" inv ON inv."tuteeId" = t.id
      ${declineJoinSql}
      ${currentWhereSql}
      ORDER BY t.status ASC, t."englishName" ASC
    `;
    const availQuery =
      scope === "current"
        ? Prisma.sql`
            SELECT ta."tuteeId", ta."slotId"
            FROM "TuteeAvailability" ta
            JOIN "Tutee" t ON t.id = ta."tuteeId"
            ${currentWhereSql}
          `
        : null;

    const [
      rawTutees,
      rawAvailabilities,
      slots,
      removedRows,
      bundle,
      allHistoricalAcademics,
    ] = await Promise.all([
      db.$queryRaw<RawTuteeListRow[]>(tuteeQuery),
      availQuery
        ? db.$queryRaw<{ tuteeId: string; slotId: string }[]>(availQuery)
        : db.tuteeAvailability.findMany({
            select: { tuteeId: true, slotId: true },
          }),
      db.timeSlot.findMany({
        select: {
          id: true,
          label: true,
          dayOfWeek: true,
          startMin: true,
          endMin: true,
        },
      }),
      removedPromise,
      signupBundlePromise,
      scope === "all"
        ? db.historicalAcademicRecord.findMany({
            where: { tuteeId: { not: null } },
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

    removed = removedRows;
    signupBundle = bundle;

    const slotById = new Map(slots.map((slot) => [slot.id, slot]));
    const availsByTutee = new Map<string, TuteeListEntry["availabilities"]>();
    for (const avail of rawAvailabilities) {
      const slot = slotById.get(avail.slotId);
      if (!slot) continue;
      let list = availsByTutee.get(avail.tuteeId);
      if (!list) {
        list = [];
        availsByTutee.set(avail.tuteeId, list);
      }
      list.push({ tuteeId: avail.tuteeId, slotId: avail.slotId, slot });
    }

    tutees = rawTutees.map((r) => {
      if (r.intakeTermId && r.termSchoolYear && r.termQuarter) {
        periods.set(r.intakeTermId, {
          schoolYear: r.termSchoolYear,
          quarter: r.termQuarter,
        });
      }
      if (r.invTuteeId !== null) {
        invaliditiesByTutee.set(r.id, {
          tuteeId: r.invTuteeId,
          invalidReason: r.invalidReason,
          invalidatedAt: r.invalidatedAt,
          invalidatedById: r.invalidatedById,
          invalidatedByName: r.invalidatedByName,
          invalidityVersion: r.invalidityVersion ?? 0,
        });
      }
      if (!isViewer && r.lsdTuteeId !== null) {
        declinesByTutee.set(
          r.id,
          legacySignupDeclineView({
            termId: r.lsdTermId!,
            resolvedAt: r.lsdResolvedAt!,
            resolvedById: r.lsdResolvedById!,
            resolvedByName: r.lsdResolvedByName,
            intakeSnapshot: r.lsdIntakeSnapshot,
          }),
        );
      }
      return {
        id: r.id,
        personId: r.personId,
        historyIdentityRevision: r.historyIdentityRevision,
        signupSource: r.signupSource,
        intakeTermId: r.intakeTermId,
        signupSubmittedAt: r.signupSubmittedAt,
        englishName: r.englishName,
        firstName: r.firstName,
        lastName: r.lastName,
        preferredName: r.preferredName,
        legacyName: r.legacyName,
        alternativeNames: r.alternativeNames,
        email: r.email,
        phone: r.phone,
        preferredContact: r.preferredContact,
        gradeLevel: r.gradeLevel,
        academicallyGraduated: r.academicallyGraduated,
        notes: r.notes,
        status: r.status,
        firstChoiceId: r.firstChoiceId,
        secondChoiceId: r.secondChoiceId,
        signedRulebook: r.signedRulebook,
        signatureName: r.signatureName,
        signedAt: r.signedAt,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        user:
          r.userId !== null
            ? {
                id: r.userId,
                name: r.userName,
                alternativeNames: r.userAlternativeNames,
                profileVersion: r.userProfileVersion ?? 0,
                academicProfile:
                  r.apUserId !== null
                    ? {
                        userId: r.apUserId,
                        status: r.apStatus!,
                        gradeLevel: r.apGradeLevel,
                        rawGrade: r.apRawGrade,
                        schoolYear: r.apSchoolYear,
                        confirmedAt: r.apConfirmedAt,
                        reconfirmRequired: r.apReconfirmRequired ?? true,
                      }
                    : null,
                username: r.userUsername,
                email: r.userEmail!,
                emailVerifiedAt: r.userEmailVerifiedAt,
              }
            : null,
        firstChoice:
          r.s1Id !== null ? { id: r.s1Id, name: r.s1Name! } : null,
        secondChoice:
          r.s2Id !== null ? { id: r.s2Id, name: r.s2Name! } : null,
        availabilities: availsByTutee.get(r.id) ?? [],
      };
    });

    if (allHistoricalAcademics !== null) {
      correctedAcademics = allHistoricalAcademics.filter(
        (row) =>
          row.tuteeId !== null &&
          row.id === legacyAcademicRecordId("TUTEE", row.tuteeId),
      );
    } else {
      correctedAcademics = [];
    }
  } else {
    const [tuteeRows, removedRows, bundle] = await Promise.all([
      db.tutee.findMany({
        where:
          scope === "current"
            ? {
                status: { not: "INACTIVE" },
                ...(active
                  ? {
                      OR: [
                        { intakeTermId: null },
                        { intakeTermId: active.termId },
                      ],
                    }
                  : { intakeTermId: null }),
              }
            : undefined,
        orderBy: [{ status: "asc" }, { englishName: "asc" }],
        include: {
          user: {
            select: {
              id: true,
              name: true,
              alternativeNames: true,
              profileVersion: true,
              academicProfile: true,
              username: true,
              email: true,
              emailVerifiedAt: true,
            },
          },
          firstChoice: { select: { id: true, name: true } },
          secondChoice: { select: { id: true, name: true } },
          availabilities: {
            include: {
              slot: {
                select: {
                  id: true,
                  label: true,
                  dayOfWeek: true,
                  startMin: true,
                  endMin: true,
                },
              },
            },
          },
        },
      }),
      removedPromise,
      signupBundlePromise,
    ]);
    tutees = tuteeRows;
    removed = removedRows;
    signupBundle = bundle;

    const tuteeIds = tutees.map((row) => row.id);
    const intakeTermIds = [
      ...new Set(
        tutees.flatMap((row) => (row.intakeTermId ? [row.intakeTermId] : [])),
      ),
    ];
    const [enrollmentTerms, academicRows, invalidities, declines] =
      await Promise.all([
        intakeTermIds.length
          ? db.term.findMany({
              where: { id: { in: intakeTermIds } },
              select: { id: true, schoolYear: true, quarter: true },
            })
          : Promise.resolve([]),
        tuteeIds.length
          ? db.historicalAcademicRecord.findMany({
              where: {
                id: {
                  in: tuteeIds.map((id) =>
                    legacyAcademicRecordId("TUTEE", id),
                  ),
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
          : Promise.resolve([]),
        // Legacy public signup review is not part of participant-facing roster scalars.
        tuteeIds.length
          ? db.tuteeRequestInvalidity.findMany({
              where: { tuteeId: { in: tuteeIds } },
            })
          : Promise.resolve([]),
        // Decision snapshots include private intake and ownership evidence. Observers
        // receive no property or query for this management-only retained lifecycle.
        isViewer || !tuteeIds.length
          ? Promise.resolve([])
          : db.legacySignupDecline.findMany({
              where: { tuteeId: { in: tuteeIds } },
            }),
      ]);
    for (const { id, ...period } of enrollmentTerms) {
      periods.set(id, period);
    }
    for (const row of invalidities) {
      invaliditiesByTutee.set(row.tuteeId, row);
    }
    for (const row of declines) {
      declinesByTutee.set(row.tuteeId, legacySignupDeclineView(row));
    }
    correctedAcademics = academicRows;
  }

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

export const createTuteeInput = z
  .object({
    ...optionalPersonNameFields,
    englishName: boundedTrimmed(200),
    email: z.string().max(254).email().nullable().optional(),
    phone: boundedTrimmed(40).nullable().optional(),
    gradeLevel: boundedTrimmed(40).nullable().optional(),
    academicallyGraduated: z.boolean().optional(),
    notes: boundedTrimmed(2000).nullable().optional(),
    status: z.enum(TUTEE_STATUS).default("ACTIVE"),
    firstChoiceId: cuid.nullable().optional(),
    secondChoiceId: cuid.nullable().optional(),
    reason: optionalReason,
  })
  .superRefine((value, ctx) => {
    if (value.academicallyGraduated && value.gradeLevel != null) {
      ctx.addIssue({
        code: "custom",
        path: ["gradeLevel"],
        message: "Graduated cannot have a current grade.",
      });
    }
  });

export type CreateTuteeInput = z.infer<typeof createTuteeInput>;

export function createTutee(
  db: DomainDb,
  session: AdminSession,
  input: CreateTuteeInput,
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await activeManagementActor(tx, session.user.id);
    if (input.academicallyGraduated && input.gradeLevel != null)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Graduated cannot have a current grade.",
      });
    if (
      input.firstName !== undefined ||
      input.lastName !== undefined ||
      input.preferredName !== undefined
    ) {
      const names = await configuredNewNames(tx, input, "STUDENT", true);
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
    await assertPrimaryName(tx, input.englishName);
    await assertOfferedGrade(tx, normalizeGrade(input.gradeLevel).gradeLevel);
    if (
      input.firstChoiceId &&
      input.firstChoiceId === input.secondChoiceId
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Choose two different subjects.",
      });
    }
    const choiceIds = [
      ...new Set(
        [input.firstChoiceId, input.secondChoiceId].filter(
          (choiceId): choiceId is string => Boolean(choiceId),
        ),
      ),
    ];
    if (choiceIds.length > 0) {
      const foundSubjects = await tx.subject.count({
        where: { id: { in: choiceIds } },
      });
      if (foundSubjects !== choiceIds.length) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Selected subject not found.",
        });
      }
    }
    const created = await tx.tutee.create({
      data: {
        personId: (await tx.person.create({ data: {} })).id,
        // Persist entry provenance at creation; subsequent edits/links retain it.
        signupSource: "STAFF",
        firstName: input.firstName,
        lastName: input.lastName,
        preferredName: input.preferredName,
        alternativeNames: input.alternativeNames,
        englishName: input.englishName,
        email: blankToNull(input.email)?.toLowerCase() ?? null,
        phone: blankToNull(input.phone),
        gradeLevel: blankToNull(input.gradeLevel),
        academicallyGraduated: input.academicallyGraduated ?? false,
        notes: blankToNull(input.notes),
        status: input.status,
        firstChoiceId: input.firstChoiceId ?? null,
        secondChoiceId: input.secondChoiceId ?? null,
      },
    });
    await recordAudit(
      {
        userId: session.user.id,
        userName: session.user.name,
        role: session.role,
        operation: "admin.createTutee",
        action: `Added tutee ${created.englishName}`,
        entity: "Tutee",
        entityId: created.id,
        after: created,
        reason: input.reason,
      },
      tx,
    );
    return created;
  });
}

export const updateTuteeInput = z.object({
  id: cuid,
  expectedUpdatedAt,
  preferredContact: z.string().trim().max(200).nullable().optional(),
  slotIds: z.array(cuid).max(200).optional(),
  ...optionalPersonNameFields,
  englishName: boundedTrimmed(200),
  alternativeNames: z.string().trim().max(200).nullable().optional(),
  email: z.string().max(254).email().nullable().optional(),
  phone: boundedTrimmed(40).nullable().optional(),
  gradeLevel: boundedTrimmed(40).nullable().optional(),
  academicallyGraduated: z.boolean().optional(),
  notes: boundedTrimmed(2000).nullable().optional(),
  status: z.enum(TUTEE_STATUS),
  firstChoiceId: cuid.nullable().optional(),
  secondChoiceId: cuid.nullable().optional(),
});

export type UpdateTuteeInput = z.infer<typeof updateTuteeInput>;

export async function updateTutee(
  db: DomainDb,
  session: AdminSession,
  input: UpdateTuteeInput,
) {
  return inTransaction(db, async (tx) => {
    const { withParticipantLifecycleCheckpoint } =
      await import("~/server/recovery/checkpoint");
    return withParticipantLifecycleCheckpoint(
      tx,
      {
        adapter: "PARTICIPANT_TUTEE",
        sourceId: input.id,
        status: input.status,
      },
      session.user,
      async () => {
        if (input.academicallyGraduated && input.gradeLevel != null)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Graduated cannot have a current grade.",
          });
        // Serialize profile restoration with departure, including historically owned profiles.
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const linkedStudent = await tx.user.findUnique({
          where: { studentId: input.id },
          select: { id: true, email: true },
        });
        await lockManagementAccounts(
          tx,
          session.user.id,
          linkedStudent ? [linkedStudent.id] : [],
        );
        await activeManagementActor(tx, session.user.id, false, {
          prelocked: true,
        });
        await lockCatalogue(tx);
        // Take the scheduling fence before request/tutee row locks, as
        // assignment writers hold it while replacing a group's active roster.
        await lockSessionPlanning(tx);
        const signup = await tx.studentSurvey.findUnique({
          where: { tuteeId: input.id },
        });
        if (signup) await lockStudentRequestReview(tx, signup);
        await assertHeadDiscretionarySignupChange(
          tx,
          session.user.id,
          "admin.updateTutee",
          input,
        );
        if (input.status !== "INACTIVE") {
          await requireParticipantSourceParticipation(tx, "TUTEE", input.id);
          if (
            (await executionParticipantId(tx, "TUTEE", input.id)) !== input.id
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "This tutee profile was consolidated into another active profile. Review the current roster before assigning or reactivating it.",
            });
          }
        }
        await lockEntity(tx, `tutee:${input.id}`);
        const before = await orNullOnNotFound(
          tx.tutee.findUniqueOrThrow({
            where: { id: input.id },
            include: { availabilities: true },
          }),
        );
        if (!before) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Tutee not found.",
          });
        }
        if (
          input.firstName !== undefined ||
          input.lastName !== undefined ||
          input.preferredName !== undefined
        ) {
          const names = await configuredProfileNames(
            tx,
            { ...before, ...input },
            before,
            linkedStudent
              ? (
                  await tx.user.findUniqueOrThrow({
                    where: { id: linkedStudent.id },
                    select: { role: true },
                  })
                ).role
              : "STUDENT",
            true,
          );
          const latinNameChanged = (
            ["firstName", "lastName", "preferredName"] as const
          ).some(
            (key) => (names[key]?.trim() ?? "") !== (before[key]?.trim() ?? ""),
          );
          input = {
            ...input,
            firstName: latinNameChanged ? names.firstName : undefined,
            lastName: latinNameChanged ? names.lastName : undefined,
            preferredName: latinNameChanged
              ? (names.preferredName ?? undefined)
              : undefined,
            alternativeNames:
              input.alternativeNames === undefined
                ? undefined
                : (names.alternativeNames ?? null),
            englishName: latinNameChanged
              ? fullPersonName(names)
              : before.englishName,
          };
        }
        if (input.status !== "INACTIVE" && input.status !== before.status)
          await assertStudentRequestAssignable(tx, input.id);
        const historicalGradeChange =
          (input.gradeLevel !== undefined &&
            input.gradeLevel !== before.gradeLevel) ||
          (input.academicallyGraduated !== undefined &&
            input.academicallyGraduated !== before.academicallyGraduated);
        if (historicalGradeChange) {
          const activeTerm = await tx.term.findFirst({
            where: { active: true },
            select: { id: true },
          });
          if (
            isHistoricalTutee(before, activeTerm?.id ?? null) ||
            (await tx.historicalAcademicRecord.count({
              where: { id: legacyAcademicRecordId("TUTEE", before.id) },
            }))
          )
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "HISTORICAL_EDITOR_REQUIRED",
            });
        }
        if (
          (input.academicallyGraduated ?? before.academicallyGraduated) &&
          (input.gradeLevel === undefined
            ? before.gradeLevel
            : input.gradeLevel) != null
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Graduated cannot have a current grade.",
          });
        if (input.englishName !== before.englishName)
          await assertPrimaryName(
            tx,
            input.englishName,
            before.firstName
              ? before.englishName
              : (before.legacyName ?? before.englishName),
          );

        if (!linkedStudent && input.gradeLevel !== before.gradeLevel)
          await assertOfferedGrade(
            tx,
            normalizeGrade(input.gradeLevel).gradeLevel,
          );
        if (before.updatedAt.getTime() !== input.expectedUpdatedAt.getTime())
          staleConflict();
        if (
          linkedStudent &&
          input.email !== undefined &&
          (input.email?.trim().toLowerCase() ?? null) !== linkedStudent.email
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Tutee login emails must be changed through verified account settings.",
          });
        if (
          linkedStudent &&
          input.gradeLevel !== undefined &&
          input.gradeLevel !== before.gradeLevel
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "ACADEMIC_SHARED_EDITOR_REQUIRED",
          });
        if (
          linkedStudent &&
          input.academicallyGraduated !== undefined &&
          input.academicallyGraduated !== before.academicallyGraduated
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "ACADEMIC_SHARED_EDITOR_REQUIRED",
          });
        const { id, expectedUpdatedAt: _version, slotIds, ...fields } = input;
        void _version;
        const effectiveFirstChoiceId =
          fields.firstChoiceId === undefined
            ? before.firstChoiceId
            : fields.firstChoiceId;
        const effectiveSecondChoiceId =
          fields.secondChoiceId === undefined
            ? before.secondChoiceId
            : fields.secondChoiceId;
        if (
          effectiveFirstChoiceId &&
          effectiveFirstChoiceId === effectiveSecondChoiceId
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Choose two different subjects.",
          });
        const providedChoiceIds = [
          ...new Set(
            [fields.firstChoiceId, fields.secondChoiceId].filter(
              (choiceId): choiceId is string => Boolean(choiceId),
            ),
          ),
        ];
        if (providedChoiceIds.length > 0) {
          const foundSubjects = await tx.subject.count({
            where: { id: { in: providedChoiceIds } },
          });
          if (foundSubjects !== providedChoiceIds.length) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Selected subject not found.",
            });
          }
        }
        if (
          slotIds &&
          (await tx.timeSlot.count({
            where: { id: { in: [...new Set(slotIds)] }, active: true },
          })) !== new Set(slotIds).size
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Choose active time slots.",
          });
        if (input.status !== "INACTIVE" && before.status !== input.status)
          await preserveHistoricalAcademics(tx, "TUTEE", id);
        if (fields.status === "INACTIVE" && before.status !== "INACTIVE")
          await assertPairingGroupsRemainEligible(tx, {
            tuteeIds: [id],
            removeTuteeIds: [id],
          });
        if (fields.status !== "INACTIVE" && before.status === "INACTIVE")
          await assertPairingGroupsRemainEligible(tx, {
            activateTuteeIds: [id],
          });
        const updated = await tx.tutee.update({
          where: { id },
          data: {
            ...fields,
            ...(fields.email === undefined
              ? {}
              : {
                  email: blankToNull(fields.email)?.toLowerCase() ?? null,
                }),
            ...(slotIds
              ? {
                  availabilities: {
                    deleteMany: {},
                    create: [...new Set(slotIds)].map((slotId) => ({
                      slotId,
                    })),
                  },
                }
              : {}),
          },
        });
        if (signup) {
          const currentSignup = await tx.studentSurvey.findUniqueOrThrow({
            where: { id: signup.id },
          });
          await synchronizeStudentSignupAnswers(
            tx,
            currentSignup,
            session.user.id,
            {
              ...(fields.phone !== undefined
                ? { phone: fields.phone ?? undefined }
                : {}),
              ...(fields.preferredContact !== undefined
                ? { preferredContact: fields.preferredContact ?? "" }
                : {}),
              ...(fields.firstChoiceId !== undefined
                ? { firstChoiceId: fields.firstChoiceId }
                : {}),
              ...(fields.secondChoiceId !== undefined
                ? { secondChoiceId: fields.secondChoiceId ?? undefined }
                : {}),
              ...(slotIds ? { slotIds: [...new Set(slotIds)] } : {}),
            },
          );
        }
        if (linkedStudent)
          await updateAccountProfile(
            tx,
            linkedStudent.id,
            {
              firstName: fields.firstName,
              lastName: fields.lastName,
              preferredName: fields.preferredName,
              name: fields.englishName,
              alternativeNames: fields.alternativeNames,
              expectedStudentId: input.id,
            },
            { management: true },
          );
        if (fields.status === "INACTIVE") {
          const superseded = await supersededPairingIds(tx);
          const affected = await tx.pairingTutee.findMany({
            where: {
              tuteeId: id,
              pairing: {
                ...(superseded.length ? { id: { notIn: superseded } } : {}),
                term: { active: true },
              },
            },
            select: { pairingId: true },
          });
          const affectedPairingIds = affected.map((row) => row.pairingId);
          if (affectedPairingIds.length > 0) {
            await tx.pairingTutee.deleteMany({
              where: { tuteeId: id, pairingId: { in: affectedPairingIds } },
            });
            await releaseDisbandedPairingReservations(tx, affectedPairingIds);
            await invalidateSessionPlansForPairings(
              tx,
              affectedPairingIds,
              new Date(),
              { prelockedUsers: true },
            );
          }
        }
        // Re-read after updateAccountProfile so returned updatedAt and audit reflect
        // the committed row rather than the pre-sync timestamp.
        const freshUpdated = linkedStudent
          ? await tx.tutee.findUniqueOrThrow({ where: { id } })
          : updated;
        await recordAudit(
          {
            userId: session.user.id,
            userName: session.user.name,
            role: session.role,
            operation: "admin.updateTutee",
            action: "Updated tutee profile",
            entity: "Tutee",
            entityId: id,
            before,
            after: freshUpdated,
          },
          tx,
        );
        return freshUpdated;
      },
    );
  });
}

export const assignTuteeToTutorInput = z.object({
  overrideTicket: z.string().optional(),
  tuteeId: cuid,
  tutorId: cuid,
  termId: cuid,
  subject: z.string().trim().min(1).optional(),
  expectedUpdatedAt: expectedUpdatedAt.optional(),
});

export type AssignTuteeToTutorInput = z.infer<typeof assignTuteeToTutorInput>;

/**
 * Review action: assign a tutee to a tutor. Creates a pairing (subject defaults to the
 * tutee's first-choice subject) in the given term and marks the tutee ACTIVE. The tutor
 * then picks the default time slot from their own dashboard.
 */
export async function assignTuteeToTutor(
  db: DomainDb,
  session: AdminSession,
  input: AssignTuteeToTutorInput,
) {
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await activeManagementActor(tx, session.user.id);
    await lockCatalogue(tx);
    const initialTutee = await tx.tutee.findUnique({
      where: { id: input.tuteeId },
      select: { id: true, firstChoice: { select: { name: true } } },
    });
    if (!initialTutee) {
      if (input.expectedUpdatedAt !== undefined) staleConflict();
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Tutee not found.",
      });
    }
    const term = await tx.term.findUnique({
      where: { id: input.termId },
      select: { id: true, active: true },
    });
    if (!term) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Term not found.",
      });
    }
    if (!term.active) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Cannot assign pairings in an inactive term.",
      });
    }
    const subject = input.subject ?? initialTutee.firstChoice?.name;
    if (!subject) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "No subject: pick a subject for this tutee or pass a subject.",
      });
    }
    await enforceAssignmentQualification(
      tx,
      session.user.id,
      "admin.assignTuteeToTutor",
      input,
    );
    await assertStudentRequestAssignable(tx, input.tuteeId, { subject });
    await preserveHistoricalAcademics(tx, "TUTEE", input.tuteeId);
    if (input.expectedUpdatedAt !== undefined) {
      const currentTutee = await tx.tutee.findUnique({
        where: { id: input.tuteeId },
        select: { updatedAt: true },
      });
      if (
        currentTutee?.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
      ) {
        staleConflict();
      }
    }

    const pairing = await tx.pairing.create({
      data: {
        tutorId: input.tutorId,
        termId: input.termId,
        subject,
        // Placeholder schedule — the tutor sets the real time when they pick a slot.
        scheduleConfirmed: false,
        dayOfWeek: 1,
        startMin: 15 * 60 + 30,
        endMin: 16 * 60 + 30,
        tutees: { create: [{ tuteeId: input.tuteeId }] },
      },
      select: { id: true },
    });
    await tx.tutee.update({
      where: { id: input.tuteeId },
      data: { status: "ACTIVE" },
    });
    await stampStudentAssignment(tx, input.tuteeId);
    return pairing;
  });
}

export const assignSignupInput = z.object({
  overrideTicket: z.string().optional(),
  tuteeId: cuid,
  expectedUpdatedAt,
  assignments: z
    .array(
      z.object({
        subject: z.string().trim().min(1),
        subjectId: cuid.optional(),
        tutorId: cuid,
      }),
    )
    .min(1, "Pick a tutor for at least one subject")
    .max(50),
});

export type AssignSignupInput = z.infer<typeof assignSignupInput>;

/**
 * Assign a pending signup's subject choices to tutors in one go — e.g. their first choice
 * (Chemistry) to tutor A and second choice (Biology) to tutor B. Creates a pairing per
 * assignment and flips the tutee ACTIVE. Each tutor then picks the real time slot.
 */
export async function assignSignup(
  db: DomainDb,
  session: AdminSession,
  input: AssignSignupInput,
) {
  return inTransaction(db, async (tx) => {
    // Canonical lock order: program:period -> username-namespace -> User(actor) FOR SHARE
    // -> course-catalogue -> signup review lock (inside assertStudentRequestAssignable) -> tutee:<id>.
    // Active period is resolved inside the transaction after program:period so a
    // concurrent period rollover cannot pair into a stale term.
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await activeManagementActor(tx, session.user.id);
    await lockCatalogue(tx);
    await enforceAssignmentQualification(
      tx,
      session.user.id,
      "admin.assignSignup",
      input,
    );
    await assertStudentRequestAssignable(tx, input.tuteeId, {
      subjects: input.assignments.map((a) => a.subject),
      subjectIds: input.assignments.flatMap((a) =>
        a.subjectId ? [a.subjectId] : [],
      ),
    });
    await lockEntity(tx, `tutee:${input.tuteeId}`);
    const period = await getActivePeriod(tx);
    const tutee = await tx.tutee.findUnique({
      where: { id: input.tuteeId },
      select: {
        status: true,
        englishName: true,
        firstChoice: { select: { name: true } },
        secondChoice: { select: { name: true } },
      },
    });
    if (tutee?.status !== "PENDING") staleConflict();
    await preserveHistoricalAcademics(tx, "TUTEE", input.tuteeId);

    // Subjects this tutee already has a current tutor for — re-assigns of the same
    // subject are skipped so a partially-processed request can be finished without
    // duplicating pairings, while superseded transferred pairings do not block reassignment.
    const superseded = await supersededPairingIds(tx);
    const existing = await tx.pairingTutee.findMany({
      where: {
        tuteeId: input.tuteeId,
        ...(superseded.length ? { pairingId: { notIn: superseded } } : {}),
        pairing: { termId: period.termId },
      },
      select: { pairing: { select: { subject: true } } },
    });
    const assignedSubjects = new Set(existing.map((e) => e.pairing.subject));

    const addedAssignments: { tutorName: string; subject: string }[] = [];
    for (const a of input.assignments) {
      const choices = [tutee.firstChoice?.name, tutee.secondChoice?.name];
      if (
        !choices.includes(a.subject) ||
        !(await tx.tutor.count({
          where: { id: a.tutorId, status: "ACTIVE" },
        }))
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Choose a requested subject and an active tutor.",
        });
      }
      if (assignedSubjects.has(a.subject)) continue;

      await tx.pairing.create({
        data: {
          tutorId: a.tutorId,
          termId: period.termId,
          subject: a.subject,
          // Placeholder schedule — the tutor sets the real time when they pick a slot.
          scheduleConfirmed: false,
          dayOfWeek: 1,
          startMin: 15 * 60 + 30,
          endMin: 16 * 60 + 30,
          tutees: { create: [{ tuteeId: input.tuteeId }] },
        },
      });
      assignedSubjects.add(a.subject);
      const assignedTutor = await tx.tutor.findUniqueOrThrow({
        where: { id: a.tutorId },
        select: { englishName: true },
      });
      addedAssignments.push({
        tutorName: assignedTutor.englishName,
        subject: a.subject,
      });
    }

    // A request is "fulfilled" once every subject choice the tutee actually provided has
    // a tutor. Only then does it leave the queue (→ ACTIVE); partial assignments keep it
    // PENDING so the remaining choice can still be processed.
    const provided = [
      tutee.firstChoice?.name,
      tutee.secondChoice?.name,
    ].filter((n): n is string => !!n);
    const fulfilled =
      provided.length > 0 && provided.every((c) => assignedSubjects.has(c));

    // Concurrency guard: the version match + still-PENDING status both must hold, or another
    // coordinator got there first. The status flip (or no-op touch) bumps updatedAt.
    const flip = await tx.tutee.updateMany({
      where: {
        id: input.tuteeId,
        status: "PENDING",
        updatedAt: input.expectedUpdatedAt,
      },
      data: { status: fulfilled ? "ACTIVE" : "PENDING" },
    });
    if (flip.count === 0) staleConflict();

    // Notify live direct and retained profile owners (deduplicated), excluding
    // suspended, merged, or recovery-voided accounts.
    const retainedOwner =
      typeof tx.studentProfileOwnership?.findUnique === "function"
        ? await tx.studentProfileOwnership.findUnique({
            where: { tuteeId: input.tuteeId },
            select: { userId: true },
          })
        : null;
    const recipientUsers = await tx.user.findMany({
      where: {
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        OR: [
          { studentId: input.tuteeId },
          ...(retainedOwner ? [{ id: retainedOwner.userId }] : []),
        ],
      },
      select: { id: true },
    });
    const recipientIds = [...new Set(recipientUsers.map((u) => u.id))];
    if (recipientIds.length > 0)
      await withRecoveryDeliverySource(
        tx,
        { entity: "Tutee", recordId: input.tuteeId },
        () =>
          notifyUsers(
            recipientIds,
            {
              ...notificationInAppEvent(
                "student_assignment_updated",
                undefined,
                {
                  en: addedAssignments.length
                    ? `You were matched with ${addedAssignments.map((a) => `${a.tutorName} (${a.subject})`).join("; ")}. Your tutor will confirm the weekly time.`
                    : "Your assignment review is complete.",
                  zh: addedAssignments.length
                    ? `你已匹配到 ${addedAssignments.map((a) => `${a.tutorName}（${a.subject}）`).join("；")}，辅导伙伴将确认每周辅导时间。`
                    : "你的分配审核已完成。",
                },
              ),
              title: "Your tutoring assignment was updated",
              link: "/student",
            },
            tx,
          ),
      );
    await stampStudentAssignment(tx, input.tuteeId);
    return { ok: true, fulfilled };
  });
}

export const setTuteeStatusInput = z.object({
  id: cuid,
  status: z.enum(TUTEE_STATUS),
  expectedUpdatedAt,
});

export type SetTuteeStatusInput = z.infer<typeof setTuteeStatusInput>;

/** Quick status change (e.g. approve a PENDING signup → ACTIVE). */
export async function setTuteeStatus(
  db: DomainDb,
  session: AdminSession,
  input: SetTuteeStatusInput,
) {
  return inTransaction(db, async (tx) => {
    const { withParticipantLifecycleCheckpoint } =
      await import("~/server/recovery/checkpoint");
    return withParticipantLifecycleCheckpoint(
      tx,
      {
        adapter: "PARTICIPANT_TUTEE",
        sourceId: input.id,
        status: input.status,
      },
      session.user,
      async () => {
        // Keep status, current roster removal and audit atomic; historical assignments survive.
        await lockEntity(tx, "program:period");
        const actor = await activeManagementActor(tx, session.user.id, false, {
          prelocked: true,
        });
        await lockCatalogue(tx);
        await lockSessionPlanning(tx);
        // Acquire student-survey:* -> tutee:* / Tutee FOR UPDATE in canonical order even
        // on same-status saves where withParticipantLifecycleCheckpoint skips lockParticipantDomain.
        await lockStudentRequestsInCanonicalOrder(tx, [input.id]);
        await assertHeadDiscretionarySignupChange(
          tx,
          session.user.id,
          "admin.setTuteeStatus",
          input,
        );
        if (input.status !== "INACTIVE")
          await assertStudentRequestAssignable(tx, input.id, undefined, {
            prelocked: true,
          });
        const prev = await orNullOnNotFound(
          tx.tutee.findUniqueOrThrow({
            where: { id: input.id },
            select: { status: true, englishName: true },
          }),
        );
        if (!prev) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Tutee not found.",
          });
        }
        if (input.status !== "INACTIVE" && prev.status !== input.status)
          await preserveHistoricalAcademics(tx, "TUTEE", input.id);
        const updated = await tx.tutee.updateMany({
          where: { id: input.id, updatedAt: input.expectedUpdatedAt },
          data: { status: input.status },
        });
        if (updated.count === 0) staleConflict();
        // Removing a tutee (→ INACTIVE) detaches them from current (non-superseded)
        // active-term pairings so they drop off tutors' rosters/attendance immediately
        // while preserving historical and superseded transfer evidence.
        if (input.status === "INACTIVE" && prev.status !== "INACTIVE") {
          const superseded = await supersededPairingIds(tx);
          const affected = await tx.pairingTutee.findMany({
            where: {
              tuteeId: input.id,
              pairing: {
                ...(superseded.length ? { id: { notIn: superseded } } : {}),
                term: { active: true },
              },
            },
            select: { pairingId: true },
          });
          const affectedPairingIds = affected.map((row) => row.pairingId);
          if (affectedPairingIds.length > 0) {
            await tx.pairingTutee.deleteMany({
              where: {
                tuteeId: input.id,
                pairingId: { in: affectedPairingIds },
              },
            });
            await releaseDisbandedPairingReservations(tx, affectedPairingIds);
            await invalidateSessionPlansForPairings(
              tx,
              affectedPairingIds,
              new Date(),
              { prelockedUsers: true },
            );
          }
        }
        if (prev.status !== input.status) {
          const after = await tx.tutee.findUniqueOrThrow({
            where: { id: input.id },
            select: { updatedAt: true },
          });
          await recordAudit(
            {
              userId: actor.id,
              userName: actor.name ?? actor.username ?? session.user.name,
              role: actor.role,
              action: `Set ${prev.englishName} to ${input.status.toLowerCase()}`,
              entity: "Tutee",
              entityId: input.id,
              undo: {
                kind: "tutee.status",
                payload: {
                  id: input.id,
                  status: prev.status,
                  expectedUpdatedAt: after.updatedAt.toISOString(),
                },
              },
            },
            tx,
          );
        }
        return { ok: true };
      },
    );
  });
}

export const deleteTuteeInput = z.object({
  id: cuid,
  reason: optionalReason,
});

export type DeleteTuteeInput = z.infer<typeof deleteTuteeInput>;

export function deleteTutee(
  db: DomainDb,
  session: AdminSession,
  input: DeleteTuteeInput,
) {
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await activeManagementActor(tx, session.user.id);
    await lockCatalogue(tx);
    await lockSessionPlanning(tx);
    await assertTuteeInvalidityCleared(tx, input.id);
    await lockEntity(tx, `tutee:${input.id}`);
    await assertHeadDiscretionarySignupChange(
      tx,
      session.user.id,
      "admin.deleteTutee",
      input,
    );
    const existing = await tx.tutee.findUnique({
      where: { id: input.id },
      select: { id: true },
    });
    if (!existing) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Tutee not found.",
      });
    }
    if (
      await tx.legacySignupDecline.findUnique({
        where: { tuteeId: input.id },
      })
    )
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "This signup has a retained decline decision and cannot be deleted.",
      });
    if (
      await tx.participantConsolidation.count({
        where: {
          kind: "TUTEE",
          OR: [{ sourceId: input.id }, { targetId: input.id }],
        },
      })
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Cannot delete a tutee with participation consolidation history. Set them inactive instead.",
      });
    }
    if (
      await tx.studentRequestExecutionAssignment.count({
        where: {
          OR: [{ tuteeId: input.id }, { sourceTuteeId: input.id }],
        },
      })
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Cannot delete a tutee with student signup assignment provenance. Set them inactive instead.",
      });
    }
    if (
      await tx.studentContinuationAssignment.count({
        where: {
          OR: [{ tuteeId: input.id }, { sourceTuteeId: input.id }],
        },
      })
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Cannot delete a tutee with continuation assignment history. Set them inactive instead.",
      });
    }
    if (
      await tx.historicalAcademicRecord.count({
        where: { tuteeId: input.id },
      })
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Cannot delete a tutee with historical academic records. Set them inactive instead.",
      });
    }
    await assertNoPublishedTuteeDeletion(tx, input.id);
    const sessions = await tx.sessionTutee.count({
      where: { tuteeId: input.id },
    });
    if (sessions > 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Cannot delete a tutee with attendance history. Set them inactive instead.",
      });
    }
    const superseded = await supersededPairingIds(tx);
    const retainedPairings = await tx.pairingTutee.count({
      where: {
        tuteeId: input.id,
        OR: [
          { pairing: { term: { active: false } } },
          ...(superseded.length ? [{ pairingId: { in: superseded } }] : []),
        ],
      },
    });
    if (retainedPairings > 0) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Cannot delete a tutee with historical or superseded pairing records. Set them inactive instead.",
      });
    }
    const affected = await tx.pairingTutee.findMany({
      where: {
        tuteeId: input.id,
        pairing: {
          term: { active: true },
          ...(superseded.length ? { id: { notIn: superseded } } : {}),
        },
      },
      select: { pairingId: true },
    });
    const affectedPairingIds = [
      ...new Set(affected.map((row) => row.pairingId)),
    ];
    if (affectedPairingIds.length > 0) {
      await tx.pairingTutee.deleteMany({
        where: {
          tuteeId: input.id,
          pairingId: { in: affectedPairingIds },
        },
      });
      await releaseDisbandedPairingReservations(tx, affectedPairingIds);
    }
    const deleted = await (async () => {
      try {
        return await tx.tutee.delete({ where: { id: input.id } });
      } catch (error) {
        if (findDatabaseErrorCode(error, ["P2025"]) !== null) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Tutee not found.",
            cause: error,
          });
        }
        throw error;
      }
    })();
    await recordAudit(
      {
        userId: session.user.id,
        userName: session.user.name,
        role: session.role,
        operation: "admin.deleteTutee",
        action: `Deleted tutee ${deleted.englishName}`,
        entity: "Tutee",
        entityId: deleted.id,
        before: deleted,
        after: null,
        reason: input.reason,
      },
      tx,
    );
    return deleted;
  });
}

/**
 * Two lists for the combined page: `pendingOptOuts` (relayed opt-outs still in their recall
 * window — an admin can cancel them, or they auto-approve) and `finalized` (tutees currently
 * removed: opted-out or discipline-removed, each reinstatable). Finalizes any due opt-outs first
 * so the page reflects auto-approvals lazily (no scheduler).
 */
export async function listTuteeRemovalRequests(
  db: DomainDb,
  maskManagementData: boolean,
) {
  const isViewer = maskManagementData;
  await finalizeDueOptOuts(db);
  const [pending, finalized] = await Promise.all([
    db.tuteeRemovalRequest.findMany({
      where: { kind: "VOLUNTARY", state: "PENDING" },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        reason: true,
        createdAt: true,
        eligibleAt: true,
        pairingId: true,
        requestedByTutorId: true,
        tutee: { select: { id: true, englishName: true } },
      },
    }),
    db.tuteeRemovalRequest.findMany({
      where: { state: "APPROVED", tutee: { is: { status: "INACTIVE" } } },
      orderBy: { resolvedAt: "desc" },
      select: {
        id: true,
        kind: true,
        reason: true,
        resolvedAt: true,
        removedPeriodKey: true,
        requestedByTutorId: true,
        tutee: { select: { id: true, englishName: true } },
      },
    }),
  ]);

  // Resolve tutor names + pairing subjects in batch (requests store scalar ids).
  const tutorIds = [
    ...new Set(
      [...pending, ...finalized]
        .map((r) => r.requestedByTutorId)
        .filter(Boolean) as string[],
    ),
  ];
  const pairingIds = [
    ...new Set(pending.map((r) => r.pairingId).filter(Boolean) as string[]),
  ];
  const [tutors, pairings] = await Promise.all([
    tutorIds.length
      ? db.tutor.findMany({
          where: { id: { in: tutorIds } },
          select: { id: true, englishName: true },
        })
      : Promise.resolve([]),
    pairingIds.length
      ? db.pairing.findMany({
          where: { id: { in: pairingIds } },
          select: { id: true, subject: true },
        })
      : Promise.resolve([]),
  ]);
  const tutorName = new Map(tutors.map((t) => [t.id, t.englishName]));
  const subject = new Map(pairings.map((p) => [p.id, p.subject]));

  return {
    pendingOptOuts: pending.map((r) => ({
      id: r.id,
      // Withhold the removal reason free-text from VIEWER.
      reason: isViewer ? null : r.reason,
      createdAt: r.createdAt,
      eligibleAt: r.eligibleAt,
      tutee: r.tutee,
      tutorName: r.requestedByTutorId
        ? (tutorName.get(r.requestedByTutorId) ?? null)
        : null,
      subject: r.pairingId ? (subject.get(r.pairingId) ?? null) : null,
    })),
    finalized: finalized.map((r) => ({
      id: r.id,
      kind: r.kind,
      reason: isViewer ? null : r.reason,
      resolvedAt: r.resolvedAt,
      period: r.removedPeriodKey,
      tutee: r.tutee,
      tutorName: r.requestedByTutorId
        ? (tutorName.get(r.requestedByTutorId) ?? null)
        : null,
    })),
  };
}

export const cancelTuteeOptOutInput = z.object({
  requestId: cuid,
  reason: optionalReason,
});

export type CancelTuteeOptOutInput = z.infer<typeof cancelTuteeOptOutInput>;

/**
 * Cancel an in-flight opt-out during its recall window (admin override; the tutor can also
 * recall). Closes the request as DENIED — the tutee stays active. Notifies the relaying tutor.
 */
export async function cancelTuteeOptOut(
  db: DomainDb,
  session: AdminSession,
  input: CancelTuteeOptOutInput,
) {
  return inTransaction(db, async (tx) => {
    // Canonical order: program:period -> username-namespace -> actor FOR SHARE -> tutee:<id>.
    // Recheck actor authority before reading domain rows to prevent revoked-actor writes and existence oracles.
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await activeManagementActor(tx, session.user.id);
    const initial = await orNullOnNotFound(
      tx.tuteeRemovalRequest.findUniqueOrThrow({
        where: { id: input.requestId },
        select: { id: true, tuteeId: true },
      }),
    );
    if (!initial) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Removal request not found.",
      });
    }
    await lockEntity(tx, `tutee:${initial.tuteeId}`);
    const req = await orNullOnNotFound(
      tx.tuteeRemovalRequest.findUniqueOrThrow({
        where: { id: input.requestId },
        select: {
          id: true,
          state: true,
          kind: true,
          requestedByTutorId: true,
          tutee: { select: { englishName: true } },
        },
      }),
    );
    if (!req) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Removal request not found.",
      });
    }
    if (req.state !== "PENDING" || req.kind !== "VOLUNTARY") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "There is no active withdrawal request to cancel.",
      });
    }
    const cancelled = await tx.tuteeRemovalRequest.updateMany({
      where: { id: req.id, kind: "VOLUNTARY", state: "PENDING" },
      data: {
        state: "DENIED",
        resolvedAt: new Date(),
        resolvedById: session.user.id,
        resolvedByName: session.user.name,
      },
    });
    if (cancelled.count !== 1) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "There is no active withdrawal request to cancel.",
      });
    }
    if (req.requestedByTutorId) {
      const tutor = await tx.tutor.findUnique({
        where: { id: req.requestedByTutorId },
        select: { user: { select: { id: true } } },
      });
      if (tutor?.user?.id) {
        await notifyUsers(
          [tutor.user.id],
          {
            ...notificationInAppEvent("tutee_optout_cancelled", undefined, {
              en: `Management cancelled the withdrawal request for tutee ${req.tutee.englishName}.`,
              zh: `管理人员已取消学习伙伴 ${req.tutee.englishName} 的退出申请。`,
            }),
            title: "Tutee withdrawal cancelled",
            body: `An admin cancelled the withdrawal for ${req.tutee.englishName}.`,
            link: "/dashboard",
          },
          tx,
        );
      }
    }
    await recordAudit(
      {
        userId: session.user.id,
        userName: session.user.name,
        action: `Cancelled opt-out for ${req.tutee.englishName}`,
        entity: "TuteeRemovalRequest",
        entityId: req.id,
        reason: input.reason,
      },
      tx,
    );
    return { ok: true };
  });
}

export const reinstateTuteeInput = z.object({
  requestId: cuid,
  reason: optionalReason,
});

export type ReinstateTuteeInput = z.infer<typeof reinstateTuteeInput>;

/**
 * Reinstate a removed tutee (opted-out or discipline-removed): set them ACTIVE again and mark
 * the removal REINSTATED, which lifts any same-quarter re-signup flag. Pairings are NOT
 * restored automatically — reassign on /admin/requests.
 */
export async function reinstateTutee(
  db: DomainDb,
  session: AdminSession,
  input: ReinstateTuteeInput,
) {
  return inTransaction(db, async (tx) => {
    // Canonical order: program:period -> username-namespace -> actor FOR SHARE
    // -> signup review lock (student-survey:<email> / legacy tutee:<id>) -> tutee:<id>.
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await activeManagementActor(tx, session.user.id);
    const initial = await orNullOnNotFound(
      tx.tuteeRemovalRequest.findUniqueOrThrow({
        where: { id: input.requestId },
        select: { id: true, tuteeId: true },
      }),
    );
    if (!initial) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Removal request not found.",
      });
    }
    const survey = await tx.studentSurvey.findUnique({
      where: { tuteeId: initial.tuteeId },
      select: { id: true, email: true },
    });
    if (survey) await lockStudentRequestReview(tx, survey);
    else await lockLegacySignupReview(tx, initial.tuteeId);
    await lockEntity(tx, `tutee:${initial.tuteeId}`);
    const req = await orNullOnNotFound(
      tx.tuteeRemovalRequest.findUniqueOrThrow({
        where: { id: input.requestId },
        select: {
          id: true,
          state: true,
          tuteeId: true,
          tutee: { select: { englishName: true, status: true } },
        },
      }),
    );
    if (!req) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Removal request not found.",
      });
    }
    if (req.state !== "APPROVED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This removal isn't in effect.",
      });
    }
    if (req.tutee.status !== "INACTIVE") {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This tutee is not inactive and cannot be reinstated.",
      });
    }
    await assertStudentRequestAssignable(tx, req.tuteeId);
    await preserveHistoricalAcademics(tx, "TUTEE", req.tuteeId);
    const transitioned = await tx.tuteeRemovalRequest.updateMany({
      where: { id: req.id, state: "APPROVED" },
      data: {
        state: "REINSTATED",
        resolvedAt: new Date(),
        resolvedById: session.user.id,
        resolvedByName: session.user.name,
      },
    });
    if (transitioned.count !== 1) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This removal isn't in effect.",
      });
    }
    const reactivated = await tx.tutee.updateMany({
      where: { id: req.tuteeId, status: "INACTIVE" },
      data: { status: "PENDING" },
    });
    if (reactivated.count !== 1) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This tutee is not inactive and cannot be reinstated.",
      });
    }
    await recordAudit(
      {
        userId: session.user.id,
        userName: session.user.name,
        action: `Reinstated ${req.tutee.englishName}`,
        entity: "TuteeRemovalRequest",
        entityId: req.id,
        reason: input.reason,
      },
      tx,
    );
    return { ok: true };
  });
}
