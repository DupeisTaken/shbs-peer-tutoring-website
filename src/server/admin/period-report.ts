import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { Prisma } from "../../../generated/prisma";
import { formatSignupReportContact } from "~/lib/contact-preference";
import { legacyAcademicRecordId } from "~/lib/historical-academics";
import {
  QUARTERS,
  type Quarter,
  quarterSemester,
  semesterQuarters,
} from "~/lib/period";
import { cleanServiceHoursSum } from "~/lib/service-hours";
import {
  consolidateSessionBlocks,
  summarizeBlockAttendance,
  summarizeTutorSessionBlocks,
} from "~/lib/session-blocks";
import { monthInput } from "~/server/admin/management-helpers";
import { getActivePeriod } from "~/server/period";
import {
  buildPeriodReportTruncation,
  foldCrewStats,
  loadCrewUsersWithMergeChains,
  PERIOD_REPORT_MAX_ROWS,
  sliceBoundedRows,
  type CrewUserNode,
} from "~/server/period-report-helpers";
import { rateLimit } from "~/server/rate-limit";
import { aggregateSessionBlocksSql } from "~/server/service-hours-summary";
import type { DomainDb } from "~/server/transactions";

const MAX_FULL_PERIOD_REPORT_CONCURRENCY = 2;
const FULL_PERIOD_REPORT_RATE_LIMIT = {
  max: 10,
  windowMs: 15 * 60_000,
} as const;
let fullPeriodReportInFlight = 0;

export function resetFullPeriodReportGuardForTest(): void {
  fullPeriodReportInFlight = 0;
}

export const periodReportInput = z.object({
  schoolYear: z.string().optional(),
  semester: z.enum(["S1", "S2"]).optional(),
  quarter: z.enum(QUARTERS).optional(),
  month: monthInput.optional(),
  depth: z.enum(["summary", "detailed", "full"]).default("summary"),
  maskPii: z.boolean().default(false),
  limit: z
    .number()
    .int()
    .min(1)
    .max(PERIOD_REPORT_MAX_ROWS)
    .default(PERIOD_REPORT_MAX_ROWS),
});

export type PeriodReportInput = z.infer<typeof periodReportInput>;

/**
 * Comprehensive program report for a period — general stats + detailed entries — backing the
 * Reports page and its print/CSV exports. Scope resolves like periodSummary (quarter / semester /
 * whole year / month). Service-hour data (sessions, adjustments) is scoped by its exact
 * schoolYear+quarter (or month) stamp; everything else (cards, meetings, applications, signups,
 * removals, requests) is scoped by a calendar window derived from the matching Term rows (a
 * term's createdAt marks its start, the next term's its end). `depth` controls how much is
 * gathered (summary → detailed → full). PII (emails/phone/contact) is masked for VIEWER or
 * whenever `maskPii` is set, so any admin can export an anonymized copy.
 */
export async function generatePeriodReport(
  db: DomainDb,
  input: PeriodReportInput,
  options: { maskManagementData: boolean; userId: string },
) {
  let acquiredFullSlot = false;
  if (input.depth === "full") {
    if (fullPeriodReportInFlight >= MAX_FULL_PERIOD_REPORT_CONCURRENCY) {
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message:
          "Another full period report is already running. Try again shortly.",
      });
    }
    const limit = rateLimit(
      `admin:periodReport:full:${options.userId}`,
      FULL_PERIOD_REPORT_RATE_LIMIT,
    );
    if (!limit.ok) {
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message:
          "Too many full period report exports. Please wait before trying again.",
      });
    }
    fullPeriodReportInFlight += 1;
    acquiredFullSlot = true;
  }
  try {
  const rowLimit = input.limit;
  const queryTake = rowLimit + 1;
  // Calendar window (for createdAt/date-scoped sections) + active term from one query.
  const allTerms = await db.term.findMany({
    orderBy: [{ schoolYear: "asc" }, { quarter: "asc" }, { id: "asc" }],
    select: {
      id: true,
      schoolYear: true,
      quarter: true,
      active: true,
      createdAt: true,
    },
  });
  const activeTerm = allTerms.reduce<(typeof allTerms)[number] | null>(
    (best, tm) =>
      tm.active && (!best || tm.createdAt > best.createdAt) ? tm : best,
    null,
  );
  const active = activeTerm
    ? {
        schoolYear: activeTerm.schoolYear,
        semester: quarterSemester(activeTerm.quarter),
      }
    : await getActivePeriod(db);
  const schoolYear = input.schoolYear ?? active.schoolYear;
  let quarters: Quarter[];
  let label: string;
  if (input.quarter) {
    quarters = [input.quarter];
    label = `${schoolYear} ${input.quarter}`;
  } else if (input.semester) {
    quarters = semesterQuarters(input.semester);
    label = `${schoolYear} ${input.semester}`;
  } else if (input.schoolYear) {
    quarters = [...QUARTERS];
    label = schoolYear;
  } else {
    quarters = semesterQuarters(active.semester);
    label = `${schoolYear} ${active.semester}`;
  }
  if (input.month) label = input.month;

  const mask = input.maskPii || options.maskManagementData;
  const maskContact = (v: string | null | undefined): string | null =>
    mask ? null : (v ?? null);

  let windowStart: Date | null = null;
  let windowEnd: Date | null = null;
  let termIds: string[] = [];
  if (input.month) {
    const [y, m] = input.month.split("-").map(Number);
    windowStart = new Date(Date.UTC(y!, (m ?? 1) - 1, 1));
    windowEnd = new Date(Date.UTC(y!, m ?? 1, 1));
  } else {
    const selected = allTerms.filter(
      (tm) => tm.schoolYear === schoolYear && quarters.includes(tm.quarter),
    );
    termIds = selected.map((tm) => tm.id);
    if (selected.length > 0) {
      windowStart = selected.reduce((a, b) =>
        a.createdAt < b.createdAt ? a : b,
      ).createdAt;
      const latest = selected.reduce((a, b) =>
        a.createdAt > b.createdAt ? a : b,
      );
      const idx = allTerms.findIndex((tm) => tm.id === latest.id);
      windowEnd =
        idx >= 0 && idx + 1 < allTerms.length
          ? allTerms[idx + 1]!.createdAt
          : null;
    }
  }
  const wq = windowStart
    ? {
        createdAt: {
          gte: windowStart,
          ...(windowEnd ? { lt: windowEnd } : {}),
        },
      }
    : null;
  const periodWhere = input.month
    ? { month: input.month }
    : { schoolYear, quarter: { in: quarters } };

  const meetingWhere = input.month
    ? { date: { gte: windowStart!, lt: windowEnd! } }
    : { termId: { in: termIds } };
  const patrolWhere = input.month
    ? { createdAt: { gte: windowStart!, lt: windowEnd! } }
    : { termId: { in: termIds } };

  // ---- Always: per-tutor service hours + program attendance + headline counts ----
  type PeriodReportCountsRow = {
    signups: number;
    cards: number;
    meetings: number;
    applications: number;
    removals: number;
    statusRequests: number;
    patrols: number;
    flags: number;
  };
  let tutors: { id: string; englishName: string; status: string }[];
  let adjAgg: {
    tutorId: string;
    type: string;
    _sum: { amount: number | null };
  }[];
  let sessionSummary: Map<string, { sessions: number; earned: number }>;
  let attendanceCounts: Map<string, number>;
  let servedCount: number;
  let countsRow: PeriodReportCountsRow | undefined;

  if (typeof db.$queryRaw === "function") {
    const wqCond = windowStart
      ? windowEnd
        ? Prisma.sql`"createdAt" >= ${windowStart} AND "createdAt" < ${windowEnd}`
        : Prisma.sql`"createdAt" >= ${windowStart}`
      : null;
    const signupsSql = wqCond
      ? Prisma.sql`(SELECT COUNT(*)::int FROM "Tutee" WHERE ${wqCond})`
      : Prisma.sql`0::int`;
    const cardsSql = wqCond
      ? Prisma.sql`(SELECT COUNT(*)::int FROM "DisciplinaryCard" WHERE ${wqCond})`
      : Prisma.sql`0::int`;
    const meetingsSql = input.month
      ? Prisma.sql`(SELECT COUNT(*)::int FROM "TutorMeeting" WHERE "date" >= ${windowStart!} AND "date" < ${windowEnd!})`
      : termIds.length > 0
        ? Prisma.sql`(SELECT COUNT(*)::int FROM "TutorMeeting" WHERE "termId" = ANY(${termIds}::text[]))`
        : Prisma.sql`0::int`;
    const appsSql = wqCond
      ? Prisma.sql`(SELECT COUNT(*)::int FROM "TutorApplication" WHERE ${wqCond})`
      : Prisma.sql`0::int`;
    const removalsSql = wqCond
      ? Prisma.sql`(SELECT COUNT(*)::int FROM "TuteeRemovalRequest" WHERE ${wqCond})`
      : Prisma.sql`0::int`;
    const statusReqsSql = wqCond
      ? Prisma.sql`(SELECT COUNT(*)::int FROM "TutorStatusRequest" WHERE ${wqCond})`
      : Prisma.sql`0::int`;
    const patrolsSql = input.month
      ? Prisma.sql`(SELECT COUNT(*)::int FROM "Patrol" WHERE "createdAt" >= ${windowStart!} AND "createdAt" < ${windowEnd!})`
      : termIds.length > 0
        ? Prisma.sql`(SELECT COUNT(*)::int FROM "Patrol" WHERE "termId" = ANY(${termIds}::text[]))`
        : Prisma.sql`0::int`;
    const flagsScopeSql = input.month
      ? Prisma.sql`s.month = ${input.month}`
      : quarters.length > 0
        ? Prisma.sql`s."schoolYear" = ${schoolYear} AND s.quarter = ANY(${quarters}::"Quarter"[])`
        : Prisma.sql`FALSE`;
    const flagsSql = Prisma.sql`(SELECT COUNT(*)::int FROM "SessionFlag" sf JOIN "Session" s ON s.id = sf."sessionId" WHERE ${flagsScopeSql})`;
    const countsQuery = Prisma.sql`
      SELECT
        ${signupsSql} AS signups,
        ${cardsSql} AS cards,
        ${meetingsSql} AS meetings,
        ${appsSql} AS applications,
        ${removalsSql} AS removals,
        ${statusReqsSql} AS "statusRequests",
        ${patrolsSql} AS patrols,
        ${flagsSql} AS flags
    `;

    // Order aggregateSessionBlocksSql before countsQuery so mock-$queryRaw tests
    // staging 2 session/attendance results resolve them first and fall back to
    // the Prisma count mocks when the 3rd $queryRaw returns [].
    const [tutorRows, adjRows, agg, countsRows] = await Promise.all([
      db.tutor.findMany({
        orderBy: [{ englishName: "asc" }, { id: "asc" }],
        select: { id: true, englishName: true, status: true },
      }),
      db.serviceHourAdjustment.groupBy({
        by: ["tutorId", "type"],
        where: periodWhere,
        _sum: { amount: true },
      }),
      aggregateSessionBlocksSql(db, periodWhere, {
        includeServedCount: true,
      }),
      db.$queryRaw<PeriodReportCountsRow[]>(countsQuery),
    ]);
    tutors = tutorRows;
    adjAgg = adjRows;
    sessionSummary = agg.sessionSummary;
    attendanceCounts = agg.attendanceCounts;
    servedCount = agg.servedCount;
    const candidateCounts = countsRows[0];
    countsRow =
      candidateCounts &&
      typeof candidateCounts === "object" &&
      "signups" in candidateCounts &&
      "flags" in candidateCounts
        ? candidateCounts
        : undefined;
  } else {
    const [tutorRows, sessionRows, adjRows, attendanceRows] =
      await Promise.all([
        db.tutor.findMany({
          orderBy: [{ englishName: "asc" }, { id: "asc" }],
          select: { id: true, englishName: true, status: true },
        }),
        db.session.findMany({
          where: periodWhere,
          select: {
            id: true,
            tutorId: true,
            mergeGroupId: true,
            shCount: true,
          },
        }),
        db.serviceHourAdjustment.groupBy({
          by: ["tutorId", "type"],
          where: periodWhere,
          _sum: { amount: true },
        }),
        db.sessionTutee.findMany({
          where: { session: periodWhere },
          select: {
            tuteeId: true,
            status: true,
            session: { select: { id: true, mergeGroupId: true } },
          },
        }),
      ]);
    tutors = tutorRows;
    adjAgg = adjRows;
    sessionSummary = summarizeTutorSessionBlocks(sessionRows);
    attendanceCounts = summarizeBlockAttendance(attendanceRows);
    servedCount = new Set(attendanceRows.map((row) => row.tuteeId)).size;
  }

  const punishBy = new Map<string, number>();
  const extraBy = new Map<string, number>();
  for (const a of adjAgg) {
    const m = a.type === "PUNISHMENT" ? punishBy : extraBy;
    m.set(a.tutorId, (m.get(a.tutorId) ?? 0) + (a._sum.amount ?? 0));
  }
  const tutorRows = tutors
    .map((t) => {
      const stats = sessionSummary.get(t.id);
      const earned = cleanServiceHoursSum(stats?.earned ?? 0);
      const extras = cleanServiceHoursSum(extraBy.get(t.id) ?? 0);
      const punishments = cleanServiceHoursSum(punishBy.get(t.id) ?? 0);
      return {
        tutorId: t.id,
        englishName: t.englishName,
        active: t.status === "ACTIVE",
        sessions: stats?.sessions ?? 0,
        earned,
        extras,
        punishments,
        total: cleanServiceHoursSum(earned - punishments + extras),
      };
    })
    .filter(
      (r) =>
        r.sessions > 0 ||
        r.earned !== 0 ||
        r.extras !== 0 ||
        r.punishments !== 0,
    );

  const att = {
    present: attendanceCounts.get("PRESENT") ?? 0,
    excused: attendanceCounts.get("EXCUSED_ABSENT") ?? 0,
    unexcused: attendanceCounts.get("UNEXCUSED_ABSENT") ?? 0,
  };
  const rawHours = tutorRows.reduce(
    (acc, r) => ({
      earned: acc.earned + r.earned,
      extras: acc.extras + r.extras,
      punishments: acc.punishments + r.punishments,
      total: acc.total + r.total,
    }),
    { earned: 0, extras: 0, punishments: 0, total: 0 },
  );
  const hours = {
    earned: cleanServiceHoursSum(rawHours.earned),
    extras: cleanServiceHoursSum(rawHours.extras),
    punishments: cleanServiceHoursSum(rawHours.punishments),
    total: cleanServiceHoursSum(rawHours.total),
  };

  const [
    signupCount,
    cardCount,
    meetingCount,
    appCount,
    removalCount,
    statusReqCount,
    patrolCount,
    flagCount,
  ] = countsRow
    ? [
        Number(countsRow.signups),
        Number(countsRow.cards),
        Number(countsRow.meetings),
        Number(countsRow.applications),
        Number(countsRow.removals),
        Number(countsRow.statusRequests),
        Number(countsRow.patrols),
        Number(countsRow.flags),
      ]
    : await Promise.all([
        wq ? db.tutee.count({ where: wq }) : Promise.resolve(0),
        wq ? db.disciplinaryCard.count({ where: wq }) : Promise.resolve(0),
        input.month || termIds.length
          ? db.tutorMeeting.count({ where: meetingWhere })
          : Promise.resolve(0),
        wq ? db.tutorApplication.count({ where: wq }) : Promise.resolve(0),
        wq ? db.tuteeRemovalRequest.count({ where: wq }) : Promise.resolve(0),
        wq ? db.tutorStatusRequest.count({ where: wq }) : Promise.resolve(0),
        input.month || termIds.length
          ? db.patrol.count({ where: patrolWhere })
          : Promise.resolve(0),
        db.sessionFlag.count({ where: { session: periodWhere } }),
      ]);

  const summary = {
    sessions: tutorRows.reduce((n, r) => n + r.sessions, 0),
    hours,
    attendance: att,
    counts: {
      tutorsServed: tutorRows.length,
      tuteesServed: servedCount,
      signups: signupCount,
      cards: cardCount,
      meetings: meetingCount,
      applications: appCount,
      removals: removalCount,
      statusRequests: statusReqCount,
      patrols: patrolCount,
      flags: flagCount,
    },
  };
  const base = {
    scope: {
      label,
      schoolYear,
      quarters,
      masked: mask,
      window: windowStart ? { start: windowStart, end: windowEnd } : null,
    },
    summary,
    tutors: tutorRows,
  };
  const empty = {
    meetingStats: [] as never[],
    crewStats: [] as never[],
    flags: [] as never[],
    sessions: [] as never[],
    cards: [] as never[],
    meetings: [] as never[],
    adjustments: [] as never[],
    applications: [] as never[],
    signups: [] as never[],
    removals: [] as never[],
    statusRequests: [] as never[],
  };
  if (input.depth === "summary") {
    return {
      ...base,
      ...empty,
      truncation: buildPeriodReportTruncation(rowLimit),
    };
  }

  // ---- Detailed: sessions, cards, meetings, adjustments, crew tallies, flags ----
  const sessionDetailSelect = {
    id: true,
    mergeGroupId: true,
    createdAt: true,
    date: true,
    tutorStatus: true,
    shCount: true,
    comments: true,
    tutor: { select: { englishName: true } },
    pairing: { select: { subject: true } },
    tutees: {
      select: {
        tuteeId: true,
        status: true,
        tutee: { select: { englishName: true } },
      },
    },
  } as const;
  const hasTermOrMonthScope = Boolean(input.month) || termIds.length > 0;
  const hasMeetingAttendanceGroupBy =
    typeof (db as { meetingAttendance?: { groupBy?: unknown } })
      .meetingAttendance?.groupBy === "function";

  type MeetingReportRow = {
    id: string;
    title: string;
    date: Date;
    attendances?: { status: string; tutorId: string }[];
  };
  const meetingsPromise: Promise<MeetingReportRow[]> = hasTermOrMonthScope
    ? hasMeetingAttendanceGroupBy
      ? db.tutorMeeting.findMany({
          where: meetingWhere,
          orderBy: [{ date: "desc" }, { id: "asc" }],
          take: queryTake,
          select: {
            id: true,
            title: true,
            date: true,
          },
        })
      : db.tutorMeeting.findMany({
          where: meetingWhere,
          orderBy: [{ date: "desc" }, { id: "asc" }],
          take: queryTake,
          select: {
            id: true,
            title: true,
            date: true,
            attendances: { select: { status: true, tutorId: true } },
          },
        })
    : Promise.resolve([]);

  const [
    rawSessions,
    rawCards,
    rawMeetings,
    meetingTutorAgg,
    rawAdjustments,
    patrolAgg,
    rawFlags,
  ] = await Promise.all([
    db.session.findMany({
      where: periodWhere,
      orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "asc" }],
      take: queryTake,
      select: sessionDetailSelect,
    }),
    wq
      ? db.disciplinaryCard.findMany({
          where: wq,
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          take: queryTake,
          select: {
            id: true,
            createdAt: true,
            color: true,
            source: true,
            reviewStatus: true,
            reason: true,
            tutee: { select: { englishName: true } },
            issuedByTutor: { select: { englishName: true } },
          },
        })
      : Promise.resolve([]),
    meetingsPromise,
    hasTermOrMonthScope && hasMeetingAttendanceGroupBy
      ? db.meetingAttendance.groupBy({
          by: ["tutorId", "status"],
          where: { meeting: meetingWhere },
          _count: { _all: true },
        })
      : Promise.resolve(null),
    db.serviceHourAdjustment.findMany({
      where: periodWhere,
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: queryTake,
      select: {
        id: true,
        createdAt: true,
        type: true,
        amount: true,
        reason: true,
        tutor: { select: { englishName: true } },
      },
    }),
    hasTermOrMonthScope
      ? db.patrol.groupBy({
          by: ["crewUserId"],
          where: patrolWhere,
          _count: { _all: true },
          _sum: { hours: true },
        })
      : Promise.resolve(
          [] as {
            crewUserId: string;
            _count: { _all: number };
            _sum: { hours: number | null };
          }[],
        ),
    db.sessionFlag.findMany({
      where: { session: periodWhere },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: queryTake,
      select: {
        id: true,
        createdAt: true,
        expected: true,
        observed: true,
        state: true,
        tutor: { select: { englishName: true } },
        session: {
          select: { date: true, pairing: { select: { subject: true } } },
        },
      },
    }),
  ]);

  const boundedSessions = sliceBoundedRows(rawSessions, rowLimit);
  const boundedCards = sliceBoundedRows(rawCards, rowLimit);
  const boundedMeetings = sliceBoundedRows(rawMeetings, rowLimit);
  const boundedAdjustments = sliceBoundedRows(rawAdjustments, rowLimit);
  const boundedFlags = sliceBoundedRows(rawFlags, rowLimit);

  // If the session row cap truncated results, any combined mergeGroupId block on
  // the boundary date could have siblings beyond the cutoff (even if interleaved
  // by createdAt/id with another session on the same date). Complete only those
  // boundary-date groups using a scoped notIn list and an explicit take cap.
  const boundarySession =
    boundedSessions.truncated && boundedSessions.items.length > 0
      ? boundedSessions.items[boundedSessions.items.length - 1]
      : undefined;
  const boundaryDateMs = boundarySession?.date.getTime();
  const boundaryMergeGroupIds =
    boundaryDateMs !== undefined
      ? [
          ...new Set(
            boundedSessions.items
              .filter(
                (s): s is typeof s & { mergeGroupId: string } =>
                  s.mergeGroupId !== null &&
                  s.date.getTime() === boundaryDateMs,
              )
              .map((s) => s.mergeGroupId),
          ),
        ]
      : [];
  const boundaryCandidateGroupSet = new Set(boundaryMergeGroupIds);
  const loadedBoundarySiblingIds =
    boundaryCandidateGroupSet.size > 0
      ? boundedSessions.items
          .filter(
            (s) =>
              s.mergeGroupId !== null &&
              boundaryCandidateGroupSet.has(s.mergeGroupId),
          )
          .map((s) => s.id)
      : [];

  const [rawBoundarySiblings, meetingCountsAgg, crewUsersById] =
    await Promise.all([
      boundaryMergeGroupIds.length > 0
        ? db.session.findMany({
            where: {
              ...periodWhere,
              mergeGroupId: { in: boundaryMergeGroupIds },
              id: { notIn: loadedBoundarySiblingIds },
            },
            orderBy: [{ id: "asc" }],
            take: queryTake,
            select: sessionDetailSelect,
          })
        : Promise.resolve([]),
      hasMeetingAttendanceGroupBy && boundedMeetings.items.length > 0
        ? db.meetingAttendance.groupBy({
            by: ["meetingId", "status"],
            where: {
              meetingId: { in: boundedMeetings.items.map((m) => m.id) },
            },
            _count: { _all: true },
          })
        : Promise.resolve(null),
      patrolAgg.length > 0
        ? loadCrewUsersWithMergeChains(
            db,
            patrolAgg.map((p) => p.crewUserId),
          )
        : Promise.resolve(new Map<string, CrewUserNode>()),
    ]);

  const boundedBoundarySiblings = sliceBoundedRows(
    rawBoundarySiblings,
    rowLimit,
  );
  const consolidatedSessions = consolidateSessionBlocks(
    boundedBoundarySiblings.items.length > 0
      ? [...boundedSessions.items, ...boundedBoundarySiblings.items]
      : boundedSessions.items,
  );
  const sessionsTruncated =
    boundedBoundarySiblings.truncated ||
    (boundedSessions.truncated &&
      (summary.sessions === 0 ||
        consolidatedSessions.length < summary.sessions));

  // Per-tutor meeting attendance summary for the period (present / excused / unexcused).
  // Uses DB-side GROUP BY when available so period-wide totals stay exact even if
  // the detailed meetings list is capped.
  const mTally = new Map<
    string,
    { present: number; excused: number; unexcused: number }
  >();
  if (meetingTutorAgg !== null) {
    for (const row of meetingTutorAgg) {
      const e = mTally.get(row.tutorId) ?? {
        present: 0,
        excused: 0,
        unexcused: 0,
      };
      if (row.status === "PRESENT") e.present += row._count._all;
      else if (row.status === "EXCUSED_ABSENT") e.excused += row._count._all;
      else if (row.status === "UNEXCUSED_ABSENT")
        e.unexcused += row._count._all;
      mTally.set(row.tutorId, e);
    }
  } else {
    for (const m of boundedMeetings.items) {
      for (const r of m.attendances ?? []) {
        const e = mTally.get(r.tutorId) ?? {
          present: 0,
          excused: 0,
          unexcused: 0,
        };
        if (r.status === "PRESENT") e.present++;
        else if (r.status === "EXCUSED_ABSENT") e.excused++;
        else if (r.status === "UNEXCUSED_ABSENT") e.unexcused++;
        mTally.set(r.tutorId, e);
      }
    }
  }
  const tutorNameById = new Map(tutors.map((t) => [t.id, t.englishName]));
  const meetingStats = [...mTally.entries()]
    .map(([id, c]) => ({
      tutorId: id,
      tutor: tutorNameById.get(id) ?? "?",
      ...c,
    }))
    .filter((x) => x.present + x.excused + x.unexcused > 0)
    .sort(
      (a, b) =>
        b.unexcused - a.unexcused ||
        b.excused - a.excused ||
        a.tutor.localeCompare(b.tutor),
    );

  const meetingCountsById = new Map<
    string,
    { present: number; excused: number; unexcused: number }
  >();
  if (meetingCountsAgg !== null) {
    for (const row of meetingCountsAgg) {
      const counts = meetingCountsById.get(row.meetingId) ?? {
        present: 0,
        excused: 0,
        unexcused: 0,
      };
      if (row.status === "PRESENT") counts.present += row._count._all;
      else if (row.status === "EXCUSED_ABSENT")
        counts.excused += row._count._all;
      else if (row.status === "UNEXCUSED_ABSENT")
        counts.unexcused += row._count._all;
      meetingCountsById.set(row.meetingId, counts);
    }
  }

  // Fold multi-hop User.mergedIntoId chains so consolidated crew members appear
  // as a single aggregated row in crewStats and the exported Crew CSV.
  const crewStats = foldCrewStats(patrolAgg, crewUsersById);
  const flags = boundedFlags.items.map((f) => ({
    id: f.id,
    date: f.session.date,
    tutor: f.tutor.englishName,
    subject: f.session.pairing.subject,
    expected: f.expected,
    observed: f.observed,
    state: f.state,
  }));

  const detailedTruncation = {
    sessions: sessionsTruncated,
    cards: boundedCards.truncated,
    meetings: boundedMeetings.truncated,
    adjustments: boundedAdjustments.truncated,
    flags: boundedFlags.truncated,
  };

  const detailed = {
    ...base,
    meetingStats,
    crewStats,
    flags,
    sessions: consolidatedSessions.map((s) => ({
      id: s.id,
      date: s.date,
      tutor: s.tutor.englishName,
      subject: s.pairing.subject,
      tutorStatus: s.tutorStatus,
      shCount: s.shCount,
      // Free-text comments are withheld when the report is masked (incl. for VIEWER).
      comments: mask ? null : s.comments,
      tutees: s.tutees.map((tt) => ({
        name: tt.tutee.englishName,
        status: tt.status,
      })),
    })),
    cards: boundedCards.items.map((c) => ({
      id: c.id,
      date: c.createdAt,
      tutee: c.tutee.englishName,
      color: c.color,
      source: c.source,
      reviewStatus: c.reviewStatus,
      reason: mask ? null : c.reason,
      issuedBy: c.issuedByTutor?.englishName ?? null,
    })),
    meetings: boundedMeetings.items.map((m) => {
      if (meetingCountsAgg !== null) {
        const counts = meetingCountsById.get(m.id) ?? {
          present: 0,
          excused: 0,
          unexcused: 0,
        };
        return { id: m.id, title: m.title, date: m.date, ...counts };
      }
      const a = { present: 0, excused: 0, unexcused: 0 };
      for (const r of m.attendances ?? []) {
        if (r.status === "PRESENT") a.present++;
        else if (r.status === "EXCUSED_ABSENT") a.excused++;
        else if (r.status === "UNEXCUSED_ABSENT") a.unexcused++;
      }
      return { id: m.id, title: m.title, date: m.date, ...a };
    }),
    adjustments: boundedAdjustments.items.map((a) => ({
      id: a.id,
      date: a.createdAt,
      tutor: a.tutor.englishName,
      type: a.type,
      amount: a.amount,
      reason: mask ? null : a.reason,
    })),
  };
  if (input.depth === "detailed") {
    return {
      ...detailed,
      applications: [] as never[],
      signups: [] as never[],
      removals: [] as never[],
      statusRequests: [] as never[],
      truncation: buildPeriodReportTruncation(rowLimit, detailedTruncation),
    };
  }

  // ---- Full: recruitment + roster changes ----
  const [rawApplications, rawSignups, rawRemovals, rawStatusRequests] =
    await Promise.all([
      wq
        ? db.tutorApplication.findMany({
            where: wq,
            orderBy: [{ createdAt: "desc" }, { id: "asc" }],
            take: queryTake,
            select: {
              id: true,
              createdAt: true,
              name: true,
              status: true,
              email: true,
              preferredContact: true,
            },
          })
        : Promise.resolve([]),
      wq
        ? db.tutee.findMany({
            where: wq,
            orderBy: [{ createdAt: "desc" }, { id: "asc" }],
            take: queryTake,
            select: {
              id: true,
              createdAt: true,
              englishName: true,
              gradeLevel: true,
              status: true,
              email: true,
              phone: true,
              preferredContact: true,
              firstChoice: { select: { name: true } },
              secondChoice: { select: { name: true } },
            },
          })
        : Promise.resolve([]),
      wq
        ? db.tuteeRemovalRequest.findMany({
            where: wq,
            orderBy: [{ createdAt: "desc" }, { id: "asc" }],
            take: queryTake,
            select: {
              id: true,
              createdAt: true,
              kind: true,
              state: true,
              tutee: { select: { englishName: true } },
            },
          })
        : Promise.resolve([]),
      wq
        ? db.tutorStatusRequest.findMany({
            where: wq,
            orderBy: [{ createdAt: "desc" }, { id: "asc" }],
            take: queryTake,
            select: {
              id: true,
              createdAt: true,
              kind: true,
              state: true,
              tutor: { select: { englishName: true } },
            },
          })
        : Promise.resolve([]),
    ]);

  const boundedApplications = sliceBoundedRows(rawApplications, rowLimit);
  const boundedSignups = sliceBoundedRows(rawSignups, rowLimit);
  const boundedRemovals = sliceBoundedRows(rawRemovals, rowLimit);
  const boundedStatusRequests = sliceBoundedRows(rawStatusRequests, rowLimit);

  // Reports project effective enrollment evidence without rewriting the archive
  // or borrowing a linked account's current grade. A preserved null is meaningful.
  const signupAcademics = boundedSignups.items.length
    ? await db.historicalAcademicRecord.findMany({
        where: {
          id: {
            in: boundedSignups.items.map((s) =>
              legacyAcademicRecordId("TUTEE", s.id),
            ),
          },
        },
        select: {
          tuteeId: true,
          rawGrade: true,
          corrections: {
            orderBy: { revision: "desc" },
            take: 1,
            select: { rawGrade: true },
          },
        },
      })
    : [];
  const signupGrades = new Map(
    signupAcademics.map((record) => [
      record.tuteeId,
      record.corrections[0] ? record.corrections[0].rawGrade : record.rawGrade,
    ]),
  );

  return {
    ...detailed,
    applications: boundedApplications.items.map((a) => ({
      id: a.id,
      date: a.createdAt,
      name: a.name,
      status: a.status,
      contact: maskContact(a.preferredContact ?? a.email),
    })),
    signups: boundedSignups.items.map((s) => ({
      id: s.id,
      date: s.createdAt,
      name: s.englishName,
      grade: signupGrades.has(s.id) ? signupGrades.get(s.id)! : s.gradeLevel,
      status: s.status,
      firstChoice: s.firstChoice?.name ?? null,
      secondChoice: s.secondChoice?.name ?? null,
      contact: maskContact(formatSignupReportContact(s)),
    })),
    removals: boundedRemovals.items.map((r) => ({
      id: r.id,
      date: r.createdAt,
      tutee: r.tutee.englishName,
      kind: r.kind,
      state: r.state,
    })),
    statusRequests: boundedStatusRequests.items.map((r) => ({
      id: r.id,
      date: r.createdAt,
      tutor: r.tutor.englishName,
      kind: r.kind,
      state: r.state,
    })),
    truncation: buildPeriodReportTruncation(rowLimit, {
      ...detailedTruncation,
      applications: boundedApplications.truncated,
      signups: boundedSignups.truncated,
      removals: boundedRemovals.truncated,
      statusRequests: boundedStatusRequests.truncated,
    }),
  };
  } finally {
    if (acquiredFullSlot) {
      fullPeriodReportInFlight = Math.max(0, fullPeriodReportInFlight - 1);
    }
  }
}
