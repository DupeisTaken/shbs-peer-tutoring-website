import { TRPCError } from "@trpc/server";
import { consolidateSessionBlocks } from "~/lib/session-blocks";
import { accountHistoryIds } from "./account-history";
import { isLivePrismaClient } from "./db-scope";
import type { DomainDb } from "./transactions";

/** A revoked tutor capability does not erase an explicit identity link. Read only personal
 * evidence here; no email matching, profile synchronization or meeting recalculation occurs. */
export async function ownedTutorHistory(db: DomainDb, userId: string) {
  const ownerIds = await accountHistoryIds(db, userId);
  const records = await db.tutor.findMany({
    where: {
      OR: [
        { user: { id: { in: ownerIds } } },
        { retainedOwner: { userId: { in: ownerIds } } },
      ],
    },
    select: { id: true, englishName: true },
    orderBy: { id: "asc" },
  });
  if (!records.length) return [];
  const tutorIds = records.map((record) => record.id);
  const where = { tutorId: { in: tutorIds } };
  type TutorSessionSummaryRow = {
    tutorId: string;
    sessionCount: number;
    storedSessionHours: number;
    firstSessionDate: Date | null;
    lastSessionDate: Date | null;
    periods: string[];
  };
  let summaryByTutor: Map<string, TutorSessionSummaryRow>;
  let meetings: { tutorId: string; _count: { _all: number } }[];
  let amendments: { tutorId: string; _count: { _all: number } }[];

  if (isLivePrismaClient(db)) {
    // Collapse the 3 Session scans (totals/dates, distinct merge blocks, distinct
    // periods) into 1 CTE scan; `AT TIME ZONE 'UTC'` guarantees UTC Date parsing
    // for TIMESTAMP(3) without time zone regardless of host TZ.
    const [sessionRows, meetingRows, amendmentRows] = await Promise.all([
      db.$queryRaw<TutorSessionSummaryRow[]>`
        WITH scoped AS (
          SELECT "tutorId", id, "mergeGroupId", "shCount", "date", "schoolYear", quarter
          FROM "Session"
          WHERE "tutorId" = ANY(${tutorIds}::TEXT[])
        ),
        stats AS (
          SELECT
            "tutorId",
            COUNT(DISTINCT COALESCE("mergeGroupId", id))::INTEGER AS "sessionCount",
            COALESCE(SUM("shCount"), 0)::DOUBLE PRECISION AS "storedSessionHours",
            (MIN("date") AT TIME ZONE 'UTC') AS "firstSessionDate",
            (MAX("date") AT TIME ZONE 'UTC') AS "lastSessionDate"
          FROM scoped
          GROUP BY "tutorId"
        ),
        period_list AS (
          SELECT
            "tutorId",
            ARRAY_AGG("schoolYear" || ' ' || quarter::text ORDER BY "schoolYear" DESC, quarter DESC) AS periods
          FROM (
            SELECT DISTINCT "tutorId", "schoolYear", quarter
            FROM scoped
          ) p
          GROUP BY "tutorId"
        )
        SELECT
          st."tutorId",
          st."sessionCount",
          st."storedSessionHours",
          st."firstSessionDate",
          st."lastSessionDate",
          COALESCE(pl.periods, ARRAY[]::TEXT[]) AS periods
        FROM stats st
        LEFT JOIN period_list pl ON pl."tutorId" = st."tutorId"
      `,
      db.meetingAttendance.groupBy({
        by: ["tutorId"],
        where,
        _count: { _all: true },
      }),
      db.serviceHourAdjustment.groupBy({
        by: ["tutorId"],
        where,
        _count: { _all: true },
      }),
    ]);
    summaryByTutor = new Map(
      sessionRows.map((row) => [
        row.tutorId,
        {
          tutorId: row.tutorId,
          sessionCount: Number(row.sessionCount),
          storedSessionHours: Number(row.storedSessionHours),
          firstSessionDate: row.firstSessionDate
            ? new Date(row.firstSessionDate)
            : null,
          lastSessionDate: row.lastSessionDate
            ? new Date(row.lastSessionDate)
            : null,
          periods: Array.isArray(row.periods) ? row.periods : [],
        },
      ]),
    );
    meetings = meetingRows;
    amendments = amendmentRows;
  } else {
    const [sessions, rawSessions, meetingRows, amendmentRows, periods] =
      await Promise.all([
        db.session.groupBy({
          by: ["tutorId"],
          where,
          _sum: { shCount: true },
          _min: { date: true },
          _max: { date: true },
        }),
        db.session.findMany({
          where,
          select: { id: true, tutorId: true, mergeGroupId: true },
        }),
        db.meetingAttendance.groupBy({
          by: ["tutorId"],
          where,
          _count: { _all: true },
        }),
        db.serviceHourAdjustment.groupBy({
          by: ["tutorId"],
          where,
          _count: { _all: true },
        }),
        db.session.groupBy({
          by: ["tutorId", "schoolYear", "quarter"],
          where,
          orderBy: [{ schoolYear: "desc" }, { quarter: "desc" }],
        }),
      ]);
    const blocksByTutor = new Map<string, Set<string>>();
    for (const row of rawSessions) {
      let blocks = blocksByTutor.get(row.tutorId);
      if (!blocks) {
        blocks = new Set<string>();
        blocksByTutor.set(row.tutorId, blocks);
      }
      blocks.add(row.mergeGroupId ?? row.id);
    }
    const periodsByTutor = new Map<string, string[]>();
    for (const row of periods) {
      let list = periodsByTutor.get(row.tutorId);
      if (!list) {
        list = [];
        periodsByTutor.set(row.tutorId, list);
      }
      list.push(`${row.schoolYear} ${row.quarter}`);
    }
    summaryByTutor = new Map(
      sessions.map((row) => [
        row.tutorId,
        {
          tutorId: row.tutorId,
          sessionCount: blocksByTutor.get(row.tutorId)?.size ?? 0,
          storedSessionHours: row._sum.shCount ?? 0,
          firstSessionDate: row._min.date ?? null,
          lastSessionDate: row._max.date ?? null,
          periods: periodsByTutor.get(row.tutorId) ?? [],
        },
      ]),
    );
    meetings = meetingRows;
    amendments = amendmentRows;
  }

  const meetingsById = new Map(
    meetings.map((row) => [row.tutorId, row._count._all]),
  );
  const amendmentsById = new Map(
    amendments.map((row) => [row.tutorId, row._count._all]),
  );
  return records.map((record) => {
    const summary = summaryByTutor.get(record.id);
    return {
      ...record,
      sessionCount: summary?.sessionCount ?? 0,
      meetingCount: meetingsById.get(record.id) ?? 0,
      amendmentCount: amendmentsById.get(record.id) ?? 0,
      firstSessionDate: summary?.firstSessionDate ?? null,
      lastSessionDate: summary?.lastSessionDate ?? null,
      storedSessionHours: summary?.storedSessionHours ?? 0,
      periods: summary?.periods ?? [],
    };
  });
}
export async function personalTutorHistory(
  db: DomainDb,
  userId: string,
  tutorId: string,
  page: number,
  meetingPage = page,
  amendmentPage = page,
) {
  const ownerIds = await accountHistoryIds(db, userId);
  // Detail authorization uses the exact record; it does not load every summary.
  const record = await db.tutor.findFirst({
    where: {
      id: tutorId,
      OR: [
        { user: { id: { in: ownerIds } } },
        { retainedOwner: { userId: { in: ownerIds } } },
      ],
    },
    select: { id: true, englishName: true },
  });
  if (!record)
    throw new TRPCError({ code: "NOT_FOUND", message: "HISTORY_NOT_FOUND" });
  const where = { tutorId };
  const [
    pageBlocks,
    meetings,
    amendments,
    sessionSummary,
    sessionCountRows,
    meetingCount,
    amendmentCount,
    periods,
  ] = await Promise.all([
    // Paginate over distinct session blocks so combined blocks never split across pages
    // or display duplicate 0-hour sibling cards.
    db.$queryRaw<{ blockKey: string }[]>`
      SELECT COALESCE("mergeGroupId", id) AS "blockKey"
      FROM "Session"
      WHERE "tutorId" = ${tutorId}
      GROUP BY COALESCE("mergeGroupId", id)
      ORDER BY MAX("date") DESC, COALESCE("mergeGroupId", id) ASC
      OFFSET ${page * 50}
      LIMIT 50
    `,
    db.meetingAttendance.findMany({
      where,
      skip: meetingPage * 50,
      take: 50,
      orderBy: [{ meeting: { date: "desc" } }, { id: "asc" }],
      select: {
        id: true,
        status: true,
        meeting: { select: { title: true, date: true } },
      },
    }),
    db.serviceHourAdjustment.findMany({
      where,
      skip: amendmentPage * 50,
      take: 50,
      orderBy: [{ schoolYear: "desc" }, { quarter: "desc" }, { id: "asc" }],
      select: {
        id: true,
        type: true,
        amount: true,
        reason: true,
        schoolYear: true,
        quarter: true,
      },
    }),
    db.session.aggregate({
      where,
      _min: { date: true },
      _max: { date: true },
    }),
    db.$queryRaw<{ sessionCount: number }[]>`
      SELECT COUNT(DISTINCT COALESCE("mergeGroupId", id))::INTEGER AS "sessionCount"
      FROM "Session"
      WHERE "tutorId" = ${tutorId}
    `,
    db.meetingAttendance.count({ where }),
    db.serviceHourAdjustment.count({ where }),
    db.session.groupBy({
      by: ["schoolYear", "quarter"],
      where,
      orderBy: [{ schoolYear: "desc" }, { quarter: "desc" }],
    }),
  ]);
  const blockKeys = pageBlocks.map((row) => row.blockKey);
  const rawSessions = blockKeys.length
    ? await db.session.findMany({
        where: {
          tutorId,
          OR: [{ id: { in: blockKeys } }, { mergeGroupId: { in: blockKeys } }],
        },
        orderBy: [{ date: "desc" }, { id: "asc" }],
        select: {
          id: true,
          mergeGroupId: true,
          date: true,
          schoolYear: true,
          quarter: true,
          startMin: true,
          endMin: true,
          shCount: true,
          tutorStatus: true,
          pairing: { select: { subject: true } },
        },
      })
    : [];
  const sessions = consolidateSessionBlocks(rawSessions).map(
    ({ mergeGroupId: _mergeGroupId, ...rest }) => rest,
  );
  const sessionCount = sessionCountRows[0]?.sessionCount ?? 0;
  return {
    record,
    // Detail refreshes must update metadata alongside the evidence rows.
    periods: periods.map((row) => `${row.schoolYear} ${row.quarter}`),
    firstSessionDate: sessionSummary._min.date,
    lastSessionDate: sessionSummary._max.date,
    counts: {
      sessions: sessionCount,
      meetings: meetingCount,
      amendments: amendmentCount,
    },
    sessions,
    meetings,
    amendments,
    sessionMore: sessionCount > (page + 1) * 50,
    meetingMore: meetingCount > (meetingPage + 1) * 50,
    amendmentMore: amendmentCount > (amendmentPage + 1) * 50,
    more:
      Math.max(sessionCount, meetingCount, amendmentCount) > (page + 1) * 50,
  };
}
