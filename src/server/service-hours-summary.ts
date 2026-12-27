import { Prisma } from "../../generated/prisma";
import type { Quarter } from "~/lib/period";
import { cleanServiceHoursSum, sumServiceHours } from "~/lib/service-hours";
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
  options?: { includeServedCount?: boolean },
) {
  const includeServedCount = options?.includeServedCount ?? true;
  const scopeSql =
    "month" in scope
      ? Prisma.sql`s.month = ${scope.month}`
      : scope.quarter.in.length
        ? Prisma.sql`s."schoolYear" = ${scope.schoolYear} AND s.quarter = ANY(${scope.quarter.in}::"Quarter"[])`
        : Prisma.sql`FALSE`;

  // Split standalone (`mergeGroupId IS NULL` and not referenced as another row's
  // `mergeGroupId`) from merged blocks via `NOT MATERIALIZED` scope inlining +
  // `UNION ALL`, so standalone sessions aggregate via HashAggregate without sorting
  // every row for `COUNT(DISTINCT ...)` or `DISTINCT ON`. Keeping `scopeSql` inside
  // one `NOT MATERIALIZED` CTE preserves single-binding parameter parity while PG16
  // pushes `mergeGroupId IS NULL` / `IS NOT NULL` directly into each scan.
  const sessionQuery = Prisma.sql`
    WITH merged_ids AS MATERIALIZED (
      SELECT DISTINCT m."mergeGroupId" AS gid
      FROM "Session" m
      WHERE m."mergeGroupId" IS NOT NULL
    ),
    scoped AS NOT MATERIALIZED (
      SELECT s.id, s."tutorId", s."mergeGroupId", s."shCount"
      FROM "Session" s
      WHERE ${scopeSql}
    ),
    merged_sessions AS (
      SELECT sc.id, sc."tutorId", sc."mergeGroupId", sc."shCount"
      FROM scoped sc
      WHERE sc."mergeGroupId" IS NOT NULL
      UNION ALL
      SELECT sc.id, sc."tutorId", sc."mergeGroupId", sc."shCount"
      FROM scoped sc
      JOIN merged_ids mi ON mi.gid = sc.id
      WHERE sc."mergeGroupId" IS NULL
    ),
    parts AS (
      SELECT
        sc."tutorId",
        COUNT(*)::int AS sessions,
        COALESCE(SUM(sc."shCount"), 0)::double precision AS earned
      FROM scoped sc
      WHERE sc."mergeGroupId" IS NULL
        AND NOT EXISTS (SELECT 1 FROM merged_ids mi WHERE mi.gid = sc.id)
      GROUP BY sc."tutorId"
      UNION ALL
      SELECT
        ms."tutorId",
        COUNT(DISTINCT COALESCE(ms."mergeGroupId", ms.id))::int AS sessions,
        COALESCE(SUM(ms."shCount"), 0)::double precision AS earned
      FROM merged_sessions ms
      GROUP BY ms."tutorId"
    )
    SELECT
      "tutorId",
      SUM(sessions)::int AS sessions,
      COALESCE(SUM(earned), 0)::double precision AS earned
    FROM parts
    GROUP BY "tutorId"
  `;

  const attendanceQuery = includeServedCount
    ? Prisma.sql`
        WITH merged_ids AS MATERIALIZED (
          SELECT DISTINCT m."mergeGroupId" AS gid
          FROM "Session" m
          WHERE m."mergeGroupId" IS NOT NULL
        ),
        scoped AS NOT MATERIALIZED (
          SELECT s.id, s."mergeGroupId"
          FROM "Session" s
          WHERE ${scopeSql}
        ),
        merged_sessions AS (
          SELECT sc.id, sc."mergeGroupId"
          FROM scoped sc
          WHERE sc."mergeGroupId" IS NOT NULL
          UNION ALL
          SELECT sc.id, sc."mergeGroupId"
          FROM scoped sc
          JOIN merged_ids mi ON mi.gid = sc.id
          WHERE sc."mergeGroupId" IS NULL
        ),
        att_rows AS MATERIALIZED (
          SELECT
            st."tuteeId",
            st.status::text AS status
          FROM "SessionTutee" st
          JOIN scoped sc ON sc.id = st."sessionId"
          WHERE sc."mergeGroupId" IS NULL
            AND NOT EXISTS (SELECT 1 FROM merged_ids mi WHERE mi.gid = sc.id)
          UNION ALL
          SELECT
            "tuteeId",
            status
          FROM (
            SELECT DISTINCT ON (COALESCE(ms."mergeGroupId", ms.id), st."tuteeId")
              st."tuteeId",
              st.status::text AS status
            FROM "SessionTutee" st
            JOIN merged_sessions ms ON ms.id = st."sessionId"
            ORDER BY
              COALESCE(ms."mergeGroupId", ms.id),
              st."tuteeId",
              (ms."mergeGroupId" IS NULL OR ms."mergeGroupId" = ms.id) DESC,
              ms.id ASC
          ) merged_dedup
        )
        SELECT
          status,
          COUNT(*)::int AS count,
          (SELECT COUNT(*)::int FROM (SELECT "tuteeId" FROM att_rows GROUP BY "tuteeId") t) AS "distinctTutees"
        FROM att_rows
        GROUP BY status
      `
    : Prisma.sql`
        WITH merged_ids AS MATERIALIZED (
          SELECT DISTINCT m."mergeGroupId" AS gid
          FROM "Session" m
          WHERE m."mergeGroupId" IS NOT NULL
        ),
        scoped AS NOT MATERIALIZED (
          SELECT s.id, s."mergeGroupId"
          FROM "Session" s
          WHERE ${scopeSql}
        ),
        merged_sessions AS (
          SELECT sc.id, sc."mergeGroupId"
          FROM scoped sc
          WHERE sc."mergeGroupId" IS NOT NULL
          UNION ALL
          SELECT sc.id, sc."mergeGroupId"
          FROM scoped sc
          JOIN merged_ids mi ON mi.gid = sc.id
          WHERE sc."mergeGroupId" IS NULL
        ),
        att_counts AS (
          SELECT
            st.status::text AS status,
            COUNT(*)::int AS count
          FROM "SessionTutee" st
          JOIN scoped sc ON sc.id = st."sessionId"
          WHERE sc."mergeGroupId" IS NULL
            AND NOT EXISTS (SELECT 1 FROM merged_ids mi WHERE mi.gid = sc.id)
          GROUP BY st.status
          UNION ALL
          SELECT
            status,
            COUNT(*)::int AS count
          FROM (
            SELECT DISTINCT ON (COALESCE(ms."mergeGroupId", ms.id), st."tuteeId")
              st.status::text AS status
            FROM "SessionTutee" st
            JOIN merged_sessions ms ON ms.id = st."sessionId"
            ORDER BY
              COALESCE(ms."mergeGroupId", ms.id),
              st."tuteeId",
              (ms."mergeGroupId" IS NULL OR ms."mergeGroupId" = ms.id) DESC,
              ms.id ASC
          ) merged_dedup
          GROUP BY status
        )
        SELECT
          status,
          SUM(count)::int AS count,
          0::int AS "distinctTutees"
        FROM att_counts
        GROUP BY status
      `;

  // Compose the full Prisma.sql query before calling $queryRaw(query) so nested
  // Sql fragments never rely on cross-bundle `instanceof Sql` checks inside
  // PrismaClient's tagged-template wrapper.
  const [sessionAgg, attendanceAgg] = await Promise.all([
    db.$queryRaw<{ tutorId: string; sessions: number; earned: number }[]>(
      sessionQuery,
    ),
    db.$queryRaw<{ status: string; count: number; distinctTutees: number }[]>(
      attendanceQuery,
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
    if (includeServedCount) {
      servedCount = Number(row.distinctTutees);
    }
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
        { includeServedCount: false },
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
  const punishBy = new Map<string, number[]>();
  const extraBy = new Map<string, number[]>();
  const adjustmentCounts = new Map<string, number>();
  for (const adjustment of adjustments) {
    const target = adjustment.type === "PUNISHMENT" ? punishBy : extraBy;
    const amounts = target.get(adjustment.tutorId) ?? [];
    amounts.push(adjustment._sum.amount ?? 0);
    target.set(adjustment.tutorId, amounts);
    adjustmentCounts.set(
      adjustment.tutorId,
      (adjustmentCounts.get(adjustment.tutorId) ?? 0) + adjustment._count._all,
    );
  }

  const rows = tutors.map((tutor) => {
    const stats = sessionSummary.get(tutor.id);
    const earned = cleanServiceHoursSum(stats?.earned ?? 0);
    const punishments = sumServiceHours(punishBy.get(tutor.id) ?? []);
    const extras = sumServiceHours(extraBy.get(tutor.id) ?? []);
    return {
      tutorId: tutor.id,
      englishName: tutor.englishName,
      active: tutor.status === "ACTIVE",
      earned,
      extras,
      punishments,
      total: sumServiceHours([earned, -punishments, extras]),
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
  const hours = {
    earned: sumServiceHours(rows.map((row) => row.earned)),
    extras: sumServiceHours(rows.map((row) => row.extras)),
    punishments: sumServiceHours(rows.map((row) => row.punishments)),
    total: sumServiceHours(rows.map((row) => row.total)),
    sessions: rows.reduce((sum, row) => sum + row.sessions, 0),
  };
  return { rows, totals: { ...hours, ...attendanceTotals } };
}
