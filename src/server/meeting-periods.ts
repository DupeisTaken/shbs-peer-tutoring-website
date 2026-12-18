import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { Prisma, PrismaClient } from "../../generated/prisma";
import { resolveTermForMeetingDate } from "~/lib/meeting-quarter";
import {
  getPeriodDisplay,
  quarterSemester,
  semesterQuarters,
  type Quarter,
} from "~/lib/period";
import { getActivePeriodOrNull } from "./period";
import { getFeatures } from "./program/features";
import { getProgramTimeZone } from "./program/time-zone-reader";
import type { DomainDb } from "./transactions";

type Db = Pick<PrismaClient, "term" | "tutorMeeting" | "programFeature">;
const recordedPeriodKey = z.string().regex(/^\d{2}-\d{2}:(Q[1-4]|S[12])$/);
export const meetingPeriodInput = z.object({
  period: z.union([
    z.literal("current"),
    z.literal("unassigned"),
    z.literal("upcomingOutside"),
    recordedPeriodKey,
  ]),
  // Bind supplemental reads to the displayed grouping, even after an applied
  // mode change. Null explicitly means the displayed catalog has no active term.
  outsideCurrent: recordedPeriodKey.nullable().optional(),
});

/** Overlap controls presentation of future actions, never private read eligibility. */
export function meetingPeriodsOverlap(left: string, right?: string) {
  if (!right || !left.includes(":")) return false;
  const [leftYear, leftPeriod] = left.split(":");
  const [rightYear, rightPeriod] = right.split(":");
  const quarters = (period: string) =>
    period.startsWith("S") ? semesterQuarters(period as "S1" | "S2") : [period];
  return (
    leftYear === rightYear &&
    !!leftPeriod &&
    !!rightPeriod &&
    quarters(leftPeriod).some((quarter) =>
      quarters(rightPeriod).includes(quarter),
    )
  );
}

/** Stored ownership determines grouping; a date never moves evidence to another term. */
function periodKey(
  period: { schoolYear: string; quarter: Quarter },
  quarters: boolean,
) {
  return `${period.schoolYear}:${quarters ? period.quarter : quarterSemester(period.quarter)}`;
}

export function recordedMeetingPeriod(
  key: string,
): Prisma.TutorMeetingWhereInput {
  if (key === "unassigned") return { termId: null };
  const [schoolYear, period] = key.split(":");
  return {
    term: {
      schoolYear,
      quarter: {
        in: period?.startsWith("S")
          ? semesterQuarters(period as "S1" | "S2")
          : [period as Quarter],
      },
    },
  };
}

export async function meetingPeriodContext(db: Db) {
  const [active, features] = await Promise.all([
    getActivePeriodOrNull(db),
    getFeatures(db),
  ]);
  const current = active
    ? {
        key: periodKey(active, features.QUARTER_SYSTEM),
        label: getPeriodDisplay(active, features.QUARTER_SYSTEM).label,
      }
    : null;
  return { current, quarters: features.QUARTER_SYSTEM };
}

export async function meetingScope(
  db: Db,
  period: string,
  now = new Date(),
  outsideCurrent?: string | null,
) {
  if (period !== "current" && period !== "upcomingOutside")
    return recordedMeetingPeriod(period);
  if (period === "upcomingOutside" && outsideCurrent !== undefined)
    return outsideMeetingScope(outsideCurrent ?? undefined, now);
  const { current } = await meetingPeriodContext(db);
  const currentWhere = current
    ? recordedMeetingPeriod(current.key)
    : { id: { in: [] } };
  // Include null-term meetings explicitly: SQL NOT of a relation filter can
  // otherwise omit unassigned legacy records.
  return period === "current"
    ? currentWhere
    : outsideMeetingScope(current?.key, now);
}

function outsideMeetingScope(
  currentKey: string | undefined,
  now: Date,
): Prisma.TutorMeetingWhereInput {
  return {
    date: { gte: now },
    ...(currentKey
      ? { OR: [{ termId: null }, { NOT: recordedMeetingPeriod(currentKey) }] }
      : {}),
  };
}

/** Catalog reads counts only. Historical attendance is fetched when its group opens.
 * Tutor history includes personal evidence only; upcoming notices remain available
 * to active participating tutors even when no attendance has been recorded yet. */
export async function meetingPeriods(
  db: Db,
  tutorId?: string,
  activeParticipant = true,
) {
  const now = new Date();
  const { current, quarters } = await meetingPeriodContext(db);
  const eligible: Prisma.TutorMeetingWhereInput = tutorId
    ? activeParticipant
      ? {
          OR: [
            { attendances: { some: { tutorId } } },
            { date: { gte: now } },
            ...(current ? [recordedMeetingPeriod(current.key)] : []),
          ],
        }
      : {
          attendances: { some: { tutorId } },
        }
    : {};
  const [counts, terms, outsideUpcoming] = await Promise.all([
    db.tutorMeeting.groupBy({
      by: ["termId"],
      where: eligible,
      _count: { _all: true },
    }),
    db.term.findMany({ select: { id: true, schoolYear: true, quarter: true } }),
    tutorId && !activeParticipant
      ? Promise.resolve(0)
      : db.tutorMeeting.count({ where: outsideMeetingScope(current?.key, now) }),
  ]);
  const byId = new Map(terms.map((term) => [term.id, term]));
  const groups = new Map<
    string,
    { key: string; label: string | null; count: number }
  >();
  for (const row of counts) {
    const term = row.termId ? byId.get(row.termId) : null;
    const key = term ? periodKey(term, quarters) : "unassigned";
    const group = groups.get(key) ?? {
      key,
      label: term ? getPeriodDisplay(term, quarters).label : null,
      count: 0,
    };
    group.count += row._count._all;
    groups.set(key, group);
  }
  return {
    quarters,
    current,
    outsideUpcoming,
    history: [...groups.values()]
      .filter((group) => group.key !== current?.key)
      .sort((a, b) =>
        a.key === "unassigned"
          ? 1
          : b.key === "unassigned"
            ? -1
            : b.key.localeCompare(a.key),
      ),
  };
}

const MEETING_TERM_SELECT = {
  id: true,
  schoolYear: true,
  quarter: true,
  name: true,
  active: true,
  startDate: true,
  endDate: true,
  createdAt: true,
} as const;

/** Management meeting catalog includes term date windows so the UI can preview
 * which quarter a new meeting date will be auto-sorted into. */
export async function adminMeetingPeriods(db: Db) {
  const [catalog, terms] = await Promise.all([
    meetingPeriods(db),
    db.term.findMany({
      select: MEETING_TERM_SELECT,
      orderBy: [{ schoolYear: "asc" }, { quarter: "asc" }],
    }),
  ]);
  return { ...catalog, terms };
}

/** Auto-sort a newly created meeting into its matching program quarter by date. */
export async function resolveMeetingTermId(
  db: DomainDb,
  date: Date,
  timeZone?: string,
): Promise<string> {
  const [terms, resolvedTimeZone] = await Promise.all([
    db.term.findMany({
      select: MEETING_TERM_SELECT,
      orderBy: [{ schoolYear: "asc" }, { quarter: "asc" }],
    }),
    timeZone ? Promise.resolve(timeZone) : getProgramTimeZone(db),
  ]);
  const matched = resolveTermForMeetingDate(date, terms, {
    timeZone: resolvedTimeZone,
  });
  if (!matched) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "No active program period. Create or seed one first.",
    });
  }
  return matched.id;
}
