import { Prisma } from "../../generated/prisma";
import type { Quarter } from "~/lib/period";
import { cleanServiceHoursSum } from "~/lib/service-hours";
import {
  summarizeBlockAttendance,
  summarizeTutorSessionBlocks,
} from "~/lib/session-blocks";
import type { DomainDb } from "~/server/transactions";

export type ServiceHoursScope =
  { month: string } | { schoolYear: string; quarter: { in: Quarter[] } };

/**
 * Shared SQL-side aggregation for service-hour session blocks and block-deduplicated
 * tutee attendance. Keeps multi-term summaries in PostgreSQL instead of streaming
 * thousands of raw `Session` and `SessionTutee` rows into Node memory.
 */
export async function aggregateSessionBlocksSql(
  db: Pick<DomainDb, "$queryRaw">,
  scope: ServiceHoursScope,
) {
  const scopeSql =
    "month" in scope
      ? Prisma.sql`s.month = ${scope.month}`
      : scope.quarter.in.length
        ? Prisma.sql`s."schoolYear" = ${scope.schoolYear} AND s.quarter = ANY(${scope.quarter.in}::"Quarter"[])`
        : Prisma.sql`FALSE`;

  // Compose the full Prisma.sql query before calling $queryRaw(query) so nested
  // Sql fragments never rely on cross-bundle `instanceof Sql` checks inside
  // PrismaClient's tagged-template wrapper.
  const [sessionAgg, attendanceAgg] = await Promise.all([
    db.$queryRaw<{ tutorId: string; sessions: number; earned: number }[]>(
      Prisma.sql`
        SELECT
          s."tutorId",
          COUNT(DISTINCT COALESCE(s."mergeGroupId", s.id))::int AS sessions,
          COALESCE(SUM(s."shCount"), 0)::double precision AS earned
        FROM "Session" s
        WHERE ${scopeSql}
        GROUP BY s."tutorId"
      `,
    ),
    db.$queryRaw<{ status: string; count: number; distinctTutees: number }[]>(
      Prisma.sql`
        WITH dedup AS (
          SELECT DISTINCT ON (COALESCE(s."mergeGroupId", s.id), st."tuteeId")
            st."tuteeId",
            st.status::text AS status
          FROM "SessionTutee" st
          JOIN "Session" s ON s.id = st."sessionId"
          WHERE ${scopeSql}
          ORDER BY
            COALESCE(s."mergeGroupId", s.id),
            st."tuteeId",
            (s."mergeGroupId" IS NULL OR s."mergeGroupId" = s.id) DESC
        )
        SELECT
          status,
          COUNT(*)::int AS count,
          (SELECT COUNT(DISTINCT "tuteeId")::int FROM dedup) AS "distinctTutees"
        FROM dedup
        GROUP BY status
      `,
    ),
  ]);

  const sessionSummary = new Map(
    sessionAgg.map((row) => [
      row.tutorId,
      { sessions: Number(row.sessions), earned: Number(row.earned) },
    ]),
  );
  const attendanceCounts = new Map<string, number>();
  let servedCount = 0;
  for (const row of attendanceAgg) {
    attendanceCounts.set(row.status, Number(row.count));
    servedCount = Number(row.distinctTutees);
  }
  return { sessionSummary, attendanceCounts, servedCount };
}

/** Aggregate recorded credit independently of today's membership and UI filters.
 * A month uses its stored UTC bucket; a program period uses its recorded stamps. */
export async function serviceHoursSummary(
  db: Pick<
    DomainDb,
    "tutor" | "session" | "serviceHourAdjustment" | "sessionTutee"
  > &
    Partial<Pick<DomainDb, "$queryRaw">>,
  scope: ServiceHoursScope,
) {
  let tutors: { id: string; englishName: string; status: string }[];
  let adjustments: {
    tutorId: string;
    type: string;
    _sum: { amount: number | null };
    _count: { _all: number };
  }[];
  let sessionSummary: Map<string, { sessions: number; earned: number }>;
  let attendanceCounts: Map<string, number>;

  if (typeof db.$queryRaw === "function") {
    const [tutorRows, adjRows, agg] = await Promise.all([
      db.tutor.findMany({
        // Keep distinct same-name records deterministic across refreshes and reports.
        orderBy: [{ englishName: "asc" }, { id: "asc" }],
        select: { id: true, englishName: true, status: true },
      }),
      db.serviceHourAdjustment.groupBy({
        by: ["tutorId", "type"],
        where: scope,
        _sum: { amount: true },
        _count: { _all: true },
      }),
      aggregateSessionBlocksSql(
        { $queryRaw: db.$queryRaw.bind(db) },
        scope,
      ),
    ]);
    tutors = tutorRows;
    adjustments = adjRows;
    sessionSummary = agg.sessionSummary;
    attendanceCounts = agg.attendanceCounts;
  } else {
    const [tutorRows, sessionRows, adjRows, attendanceRows] = await Promise.all([
      db.tutor.findMany({
        // Keep distinct same-name records deterministic across refreshes and reports.
        orderBy: [{ englishName: "asc" }, { id: "asc" }],
        select: { id: true, englishName: true, status: true },
      }),
      db.session.findMany({
        where: scope,
        select: { id: true, tutorId: true, mergeGroupId: true, shCount: true },
      }),
      db.serviceHourAdjustment.groupBy({
        by: ["tutorId", "type"],
        where: scope,
        _sum: { amount: true },
        _count: { _all: true },
      }),
      db.sessionTutee.findMany({
        where: { session: scope },
        select: {
          tuteeId: true,
          status: true,
          session: { select: { id: true, mergeGroupId: true } },
        },
      }),
    ]);
    tutors = tutorRows;
    adjustments = adjRows;
    sessionSummary = summarizeTutorSessionBlocks(sessionRows);
    attendanceCounts = summarizeBlockAttendance(attendanceRows);
  }
  const punishBy = new Map<string, number>();
  const extraBy = new Map<string, number>();
  const adjustmentCounts = new Map<string, number>();
  for (const adjustment of adjustments) {
    const target = adjustment.type === "PUNISHMENT" ? punishBy : extraBy;
    target.set(
      adjustment.tutorId,
      (target.get(adjustment.tutorId) ?? 0) + (adjustment._sum.amount ?? 0),
    );
    adjustmentCounts.set(
      adjustment.tutorId,
      (adjustmentCounts.get(adjustment.tutorId) ?? 0) + adjustment._count._all,
    );
  }

  const rows = tutors.map((tutor) => {
    const stats = sessionSummary.get(tutor.id);
    const earned = cleanServiceHoursSum(stats?.earned ?? 0);
    const punishments = cleanServiceHoursSum(punishBy.get(tutor.id) ?? 0);
    const extras = cleanServiceHoursSum(extraBy.get(tutor.id) ?? 0);
    return {
      tutorId: tutor.id,
      englishName: tutor.englishName,
      active: tutor.status === "ACTIVE",
      earned,
      extras,
      punishments,
      total: cleanServiceHoursSum(earned - punishments + extras),
      sessions: stats?.sessions ?? 0,
      // Net zero can still contain attendance, offsetting adjustments or a
      // retained zero-valued adjustment. Evidence counts drive activity filters.
      adjustmentCount: adjustmentCounts.get(tutor.id) ?? 0,
    };
  });

  const attendanceTotals = {
    present: attendanceCounts.get("PRESENT") ?? 0,
    excused: attendanceCounts.get("EXCUSED_ABSENT") ?? 0,
    unexcused: attendanceCounts.get("UNEXCUSED_ABSENT") ?? 0,
  };
  const rawHours = rows.reduce(
    (totals, row) => ({
      earned: totals.earned + row.earned,
      extras: totals.extras + row.extras,
      punishments: totals.punishments + row.punishments,
      total: totals.total + row.total,
      sessions: totals.sessions + row.sessions,
    }),
    { earned: 0, extras: 0, punishments: 0, total: 0, sessions: 0 },
  );
  const hours = {
    earned: cleanServiceHoursSum(rawHours.earned),
    extras: cleanServiceHoursSum(rawHours.extras),
    punishments: cleanServiceHoursSum(rawHours.punishments),
    total: cleanServiceHoursSum(rawHours.total),
    sessions: rawHours.sessions,
  };
  return { rows, totals: { ...hours, ...attendanceTotals } };
}
