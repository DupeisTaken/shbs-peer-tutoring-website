import { TRPCError } from "@trpc/server";
import { consolidateSessionBlocks } from "~/lib/session-blocks";
import { accountHistoryIds } from "./account-history";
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
  // Aggregate stored evidence once for the owned set, counting combined mergeGroupId
  // blocks once. Keep Date/sum columns on Prisma's native aggregate so TIMESTAMP(3)
  // values always deserialize via Prisma's UTC parser.
  const [sessions, blockCounts, meetings, amendments, periods] =
    await Promise.all([
      db.session.groupBy({
        by: ["tutorId"],
        where,
        _sum: { shCount: true },
        _min: { date: true },
        _max: { date: true },
      }),
      db.$queryRaw<{ tutorId: string; sessionCount: number }[]>`
        SELECT
          "tutorId",
          COUNT(DISTINCT COALESCE("mergeGroupId", id))::INTEGER AS "sessionCount"
        FROM "Session"
        WHERE "tutorId" = ANY(${tutorIds}::TEXT[])
        GROUP BY "tutorId"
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
      db.session.groupBy({
        by: ["tutorId", "schoolYear", "quarter"],
        where,
        orderBy: [{ schoolYear: "desc" }, { quarter: "desc" }],
      }),
    ]);
  const sessionsById = new Map(sessions.map((row) => [row.tutorId, row]));
  const sessionCountsById = new Map(
    blockCounts.map((row) => [row.tutorId, row.sessionCount]),
  );
  const meetingsById = new Map(
    meetings.map((row) => [row.tutorId, row._count._all]),
  );
  const amendmentsById = new Map(
    amendments.map((row) => [row.tutorId, row._count._all]),
  );
  return records.map((record) => {
    const summary = sessionsById.get(record.id);
    return {
      ...record,
      sessionCount: sessionCountsById.get(record.id) ?? 0,
      meetingCount: meetingsById.get(record.id) ?? 0,
      amendmentCount: amendmentsById.get(record.id) ?? 0,
      firstSessionDate: summary?._min.date ?? null,
      lastSessionDate: summary?._max.date ?? null,
      storedSessionHours: summary?._sum.shCount ?? 0,
      periods: periods
        .filter((row) => row.tutorId === record.id)
        .map((row) => `${row.schoolYear} ${row.quarter}`),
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
