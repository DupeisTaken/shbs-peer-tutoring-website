import { z } from "zod";
import { programCalendarDate } from "./program-calendar";
import { addPlanningDays } from "./session-planning";
import { calendarDayDiff, calendarIsoWeekday } from "./schedule-notices";

export const MAX_DATED_ROOM_SCHEDULE_DAYS = 14;

export const datedRoomScheduleInput = z
  .object({
    from: programCalendarDate,
    to: programCalendarDate,
    roomId: z.string().min(1).max(200).optional(),
  })
  .strict()
  .refine(
    ({ from, to }) => {
      const diff = calendarDayDiff(from, to);
      return diff >= 0 && diff < MAX_DATED_ROOM_SCHEDULE_DAYS;
    },
    {
      message: `Choose a room schedule range of at most ${MAX_DATED_ROOM_SCHEDULE_DAYS} days.`,
      path: ["to"],
    },
  );

export type DatedRoomEventKind =
  | "REGULAR"
  | "RESCHEDULED"
  | "EXTRA"
  | "PENDING_HOLD"
  | "BLOCKED";

export type DatedRoomEvent = {
  id: string;
  cohortId: string | null;
  roomId: string;
  date: string;
  startMin: number;
  endMin: number;
  kind: DatedRoomEventKind;
  subject: string | null;
  tutorName: string | null;
  tutorUsername: string | null;
  isMine: boolean;
  reason: string | null;
  projected: boolean;
};

export type DatedRoomScheduleDay = {
  date: string;
  civilWeekday: number;
  isSchoolDay: boolean;
  effectiveTimetableWeekday: number | null;
  tutoringPaused: boolean;
  events: DatedRoomEvent[];
};

export type AdjacentSlotSummary =
  | { status: "free" }
  | { status: "overlap"; event: DatedRoomEvent }
  | { status: "occupied"; event: DatedRoomEvent; gapMinutes: number };

/** ISO Monday–Sunday span containing `date` (YYYY-MM-DD). */
export function weekRangeForDate(date: string): {
  from: string;
  to: string;
  dates: string[];
} {
  const weekday = calendarIsoWeekday(date);
  const from = addPlanningDays(date, 1 - weekday);
  const dates = Array.from({ length: 7 }, (_, idx) =>
    addPlanningDays(from, idx),
  );
  return { from, to: dates[6]!, dates };
}

/**
 * Summarize immediate room occupancy directly before and after a session window
 * `[targetStartMin, targetEndMin)` on the same room & date.
 * Excludes the target cohort itself (when `excludeCohortId` matches).
 */
export function summarizeAdjacentOccupancy(
  events: readonly DatedRoomEvent[],
  targetStartMin: number,
  targetEndMin: number,
  excludeCohortId?: string | null,
): {
  before: AdjacentSlotSummary;
  after: AdjacentSlotSummary;
  conflicts: DatedRoomEvent[];
} {
  const others = events
    .filter(
      (event) =>
        !(excludeCohortId && event.cohortId === excludeCohortId) &&
        event.startMin < event.endMin,
    )
    .sort(
      (a, b) =>
        a.startMin - b.startMin ||
        a.endMin - b.endMin ||
        a.id.localeCompare(b.id),
    );

  const conflicts = others.filter(
    (event) => event.startMin < targetEndMin && event.endMin > targetStartMin,
  );

  let before: AdjacentSlotSummary = { status: "free" };
  let after: AdjacentSlotSummary = { status: "free" };

  // Check overlapping events first (start boundary & end boundary)
  const overlappingStart = others.find(
    (event) =>
      event.startMin < targetStartMin && event.endMin > targetStartMin,
  );
  if (overlappingStart) {
    before = { status: "overlap", event: overlappingStart };
  } else {
    const prior = others.filter((event) => event.endMin <= targetStartMin);
    if (prior.length > 0) {
      // Latest ending event before targetStartMin
      const nearest = prior.reduce((best, candidate) =>
        candidate.endMin > best.endMin ||
        (candidate.endMin === best.endMin &&
          candidate.startMin > best.startMin)
          ? candidate
          : best,
      );
      before = {
        status: "occupied",
        event: nearest,
        gapMinutes: targetStartMin - nearest.endMin,
      };
    }
  }

  const overlappingEnd = others.find(
    (event) => event.startMin < targetEndMin && event.endMin > targetEndMin,
  );
  if (overlappingEnd) {
    after = { status: "overlap", event: overlappingEnd };
  } else {
    const following = others.filter((event) => event.startMin >= targetEndMin);
    if (following.length > 0) {
      // Earliest starting event at or after targetEndMin
      const nearest = following[0]!;
      after = {
        status: "occupied",
        event: nearest,
        gapMinutes: nearest.startMin - targetEndMin,
      };
    }
  }

  return { before, after, conflicts };
}

/**
 * Compute clean whole-hour timeline bounds `[startHour, endHour]` (in hours 0..24)
 * tightly fitted around the day's actual events and optional focus window, trimming
 * dead empty morning/night hours while ensuring at least a 4-hour readable span.
 */
export function computeTimelineBounds(
  events: readonly Pick<DatedRoomEvent, "startMin" | "endMin">[],
  focus?: { startMin: number; endMin: number } | null,
): { startHour: number; endHour: number } {
  const validEvents = events.filter((event) => event.startMin < event.endMin);
  if (validEvents.length === 0 && !focus) {
    return { startHour: 14, endHour: 19 };
  }

  let minMin = focus ? focus.startMin : Number.POSITIVE_INFINITY;
  let maxMin = focus ? focus.endMin : Number.NEGATIVE_INFINITY;

  for (const event of validEvents) {
    if (event.startMin < minMin) minMin = event.startMin;
    if (event.endMin > maxMin) maxMin = event.endMin;
  }

  let startHour = Math.max(0, Math.min(23, Math.floor((minMin - 60) / 60)));
  let endHour = Math.max(
    startHour + 1,
    Math.min(24, Math.ceil((maxMin + 60) / 60)),
  );

  // Ensure at least a 4-hour canvas so single sessions still show clear before/after room.
  while (endHour - startHour < 4) {
    if (startHour > 0) startHour -= 1;
    if (endHour - startHour < 4 && endHour < 24) endHour += 1;
    if (startHour === 0 && endHour === 24) break;
  }

  return { startHour, endHour };
}

/** Assign side-by-side layout columns to overlapping intervals on a vertical day timeline. */
export function layoutOverlappingEvents<
  T extends Pick<DatedRoomEvent, "id" | "startMin" | "endMin">,
>(
  events: readonly T[],
): { event: T; column: number; columnCount: number }[] {
  const valid = events.filter((event) => event.startMin < event.endMin);
  if (valid.length === 0) return [];
  const sorted = [...valid].sort(
    (a, b) =>
      a.startMin - b.startMin ||
      b.endMin - a.endMin ||
      a.id.localeCompare(b.id),
  );

  // Partition into connected overlap clusters so non-overlapping events use full width.
  const clusters: T[][] = [];
  let currentCluster: T[] = [];
  let clusterEnd = -1;

  for (const event of sorted) {
    if (currentCluster.length === 0 || event.startMin < clusterEnd) {
      currentCluster.push(event);
      clusterEnd = Math.max(clusterEnd, event.endMin);
    } else {
      clusters.push(currentCluster);
      currentCluster = [event];
      clusterEnd = event.endMin;
    }
  }
  if (currentCluster.length > 0) clusters.push(currentCluster);

  const result: { event: T; column: number; columnCount: number }[] = [];
  for (const cluster of clusters) {
    const colEnds: number[] = [];
    const assigned: { event: T; column: number }[] = [];
    for (const event of cluster) {
      let col = colEnds.findIndex((end) => end <= event.startMin);
      if (col === -1) {
        col = colEnds.length;
        colEnds.push(event.endMin);
      } else {
        colEnds[col] = event.endMin;
      }
      assigned.push({ event, column: col });
    }
    const columnCount = colEnds.length;
    for (const item of assigned) {
      result.push({ ...item, columnCount });
    }
  }
  return result;
}
