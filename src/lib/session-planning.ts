import { z } from "zod";
import {
  resolveSchoolCalendarDay,
  type SchoolCalendarOverride,
} from "./school-calendar";
import {
  parseProgramDateTime,
  programDateKey,
  programDayStart,
} from "./program-time";

export const PLANNED_SESSION_MINUTES = 45;
export const UNUSUAL_SESSION_DURATION_MAX_MIN = PLANNED_SESSION_MINUTES * 3;
export const NORMAL_TUTORING_START_MIN = 6 * 60;
export const NORMAL_TUTORING_END_MIN = 22 * 60;
export const DEFAULT_EXTRA_START_MIN = 15 * 60;
/** Projected agenda DTO kind for non-scheduled pairing-backed extra anchors.
 * Persisted SessionPlan rows use kind="EXTRA" (matching SessionPlan_kind_check)
 * and are identified by the `extra-source:` generationKey prefix. */
export const EXTRA_SOURCE_PLAN_KIND = "EXTRA_SOURCE";
export const EXTRA_SOURCE_GENERATION_PREFIX = "extra-source:";
export function isExtraSourcePlan(
  plan: { generationKey?: string | null } | null | undefined,
): boolean {
  return Boolean(
    plan?.generationKey?.startsWith(EXTRA_SOURCE_GENERATION_PREFIX),
  );
}
export const SESSION_REFRESH_BOUNDARY_ERROR = "SESSION_REFRESH_BOUNDARY";
export const PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR =
  "Every participating tutee must read and accept the current tutee policy before formal scheduling.";
export const RESPONSE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const RECURRING_CUTOFF_TIME = "22:00";

export type AttendanceSubmissionWarning =
  | "stale_cohort_version"
  | "source_changed"
  | "session_date_mismatch"
  | "group_needs_repair"
  | "room_missing"
  | "overlapping_attendance"
  | "unusual_duration"
  | "roster_mismatch";

/** Flag unusual hours (outside 06:00–22:00, e.g. 01:00) so callers can prompt for intent without blocking. */
export function isOddSessionTime(
  startMin: number,
  endMin = startMin + PLANNED_SESSION_MINUTES,
): boolean {
  return startMin < NORMAL_TUTORING_START_MIN || endMin > NORMAL_TUTORING_END_MIN;
}
export const planningTimeInput = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  startMin: z.number().int().min(0).max(1395),
  roomId: z.string().min(1).max(200).nullable().optional(),
  online: z.boolean().default(false),
});
export type PlanningTime = z.infer<typeof planningTimeInput>;

export function addPlanningDays(date: string, days: number) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** Dates, weekly clocks and instants are deliberately separate. DST never invents a clock. */
export function plannedWindow(
  input: PlanningTime,
  timeZone: string,
  parseDateTime: typeof parseProgramDateTime = parseProgramDateTime,
) {
  const parsed = planningTimeInput.parse(input);
  const date = new Date(`${parsed.date}T00:00:00Z`);
  if (
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 10) !== parsed.date
  )
    throw new Error("Choose a valid session date.");
  const clock = (minute: number) =>
    `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
  const endMin = parsed.startMin + PLANNED_SESSION_MINUTES;
  const startsAt = parseDateTime(
    `${parsed.date}T${clock(parsed.startMin)}`,
    timeZone,
  );
  const endsAt =
    endMin === 1440
      ? programDayStart(addPlanningDays(parsed.date, 1), timeZone)
      : parseDateTime(`${parsed.date}T${clock(endMin)}`, timeZone);
  if (endsAt <= startsAt) throw new Error("Choose an increasing session time.");
  if (
    endsAt.getTime() - startsAt.getTime() !==
    PLANNED_SESSION_MINUTES * 60_000
  )
    throw new Error(
      "A planned session must be 45 elapsed minutes as well as 45 clock minutes.",
    );
  return {
    ...parsed,
    roomId: parsed.online ? null : (parsed.roomId ?? null),
    endMin,
    startsAt,
    endsAt,
  };
}

export function resolvePlanningCalendarDay(
  date: string,
  overrides: readonly SchoolCalendarOverride[],
) {
  return resolveSchoolCalendarDay(date, overrides);
}

/** Sunday prepares the coming Monday window; visible dates advance only on Monday. */
export function planningWeeks(now: Date, timeZone: string) {
  const today = programDateKey(now, timeZone);
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay() || 7;
  const start = addPlanningDays(today, 1 - weekday);
  return {
    today,
    start,
    end: addPlanningDays(start, 13),
    prepareEnd: addPlanningDays(start, weekday === 7 ? 20 : 13),
  };
}

/**
 * Last school day (YYYY-MM-DD) in the Mon–Fri school week starting at `weekMonday`,
 * falling back to Friday (`weekMonday + 4`) when all Mon–Fri dates are closed.
 * For example, when Thursday and Friday are non-school days, the cutoff moves to Wednesday.
 */
export function weekCutoffDate(
  weekMonday: string,
  overrides: readonly SchoolCalendarOverride[] = [],
): string {
  for (let offset = 4; offset >= 0; offset--) {
    const date = addPlanningDays(weekMonday, offset);
    if (resolveSchoolCalendarDay(date, overrides).isSchoolDay) return date;
  }
  return addPlanningDays(weekMonday, 4);
}

/**
 * Monday (YYYY-MM-DD) when a recurring schedule change takes effect under the
 * end-of-week cutoff (22:00 in the program time zone on the last school day
 * before the weekend). Edits before cutoff keep the current week and start
 * next Monday; edits at or after cutoff also keep the coming week and start
 * the Monday after next.
 */
export function nextRecurringEffectiveDate(
  now: Date,
  timeZone: string,
  overrides: readonly SchoolCalendarOverride[] = [],
  parseDateTime: typeof parseProgramDateTime = parseProgramDateTime,
): string {
  const { start: thisMonday } = planningWeeks(now, timeZone);
  const cutoffDate = weekCutoffDate(thisMonday, overrides);
  const cutoffAt = parseDateTime(`${cutoffDate}T${RECURRING_CUTOFF_TIME}`, timeZone);
  return addPlanningDays(thisMonday, now >= cutoffAt ? 14 : 7);
}

export function responseDeadline(
  deliveredAt: Date,
  cutoffAt: Date,
  responseWindowMs: number = RESPONSE_WINDOW_MS,
) {
  const deadline = new Date(deliveredAt.getTime() + responseWindowMs);
  return deadline < cutoffAt ? deadline : null;
}

export function oneNegotiationAction(
  stage: number,
  decision: "ACCEPT" | "REJECT",
) {
  if (decision === "ACCEPT") return "AGREE" as const;
  return stage >= 3 ? ("CANCEL" as const) : ("COUNTER" as const);
}

/**
 * Determine whether an active-term pairing/group can still schedule a future
 * 45-minute extra session (for example during a multi-week school holiday break
 * when no regular occurrences are published in the two-week window) and return
 * the clamped default YYYY-MM-DD date in the program time zone, or `null` when
 * the term or its scheduled refresh has already closed.
 */
export function eligibleExtraPairingDefaultDate(input: {
  today: string;
  termStartDate: string | null;
  termEndDate: string | null;
  refreshExecuteAt?: Date | null;
  now: Date;
  timeZone: string;
}): string | null {
  if (input.termEndDate && input.today > input.termEndDate) return null;
  if (
    input.termStartDate &&
    input.termEndDate &&
    input.termStartDate > input.termEndDate
  ) {
    return null;
  }
  const latestStartToday = (() => {
    for (let startMin = 1395; startMin >= 0; startMin--) {
      try {
        return plannedWindow(
          { date: input.today, startMin, online: true },
          input.timeZone,
        ).startsAt;
      } catch {
        // DST spring-forward/fall-back near 23:15–00:00 (e.g. America/Santiago,
        // Africa/Cairo, America/Godthab) invalidates startMin 1395; scan down to
        // the true latest schedulable 45-minute window on `today`.
      }
    }
    return null;
  })();
  const earliestDate =
    latestStartToday !== null && latestStartToday.getTime() > input.now.getTime()
      ? input.today
      : addPlanningDays(input.today, 1);
  if (input.termEndDate && earliestDate > input.termEndDate) return null;
  const defaultDate =
    input.termStartDate && input.termStartDate > earliestDate
      ? input.termStartDate
      : earliestDate;
  if (input.termEndDate && defaultDate > input.termEndDate) return null;
  if (input.refreshExecuteAt) {
    const latestEndDate = programDateKey(
      input.refreshExecuteAt,
      input.timeZone,
    );
    if (defaultDate > latestEndDate) return null;
    // Planned sessions start on whole minutes strictly after `now` (`startsAt > now`)
    // and must finish at or before `refreshExecuteAt`.
    const nextMinuteMs =
      Math.floor(input.now.getTime() / 60_000) * 60_000 + 60_000;
    const earliestStartMs = Math.max(
      programDayStart(defaultDate, input.timeZone).getTime(),
      nextMinuteMs,
    );
    if (
      earliestStartMs + PLANNED_SESSION_MINUTES * 60_000 >
      input.refreshExecuteAt.getTime()
    ) {
      return null;
    }
  }
  return defaultDate;
}

export type ExtraSessionClosedReason = "term_ended" | "refresh_cutoff" | null;

/**
 * Evaluate whether adding an extra session is currently available for a term
 * given its calendar boundaries (`termStartDate`, `termEndDate`) and any
 * independent `SCHEDULED` refresh boundary (`refreshExecuteAt`).
 *
 * Extra sessions are only available while at least one future 45-minute slot
 * fits on or before `termEndDate` (inclusive) and at or before `refreshExecuteAt`.
 */
export function extraSessionWindowStatus(input: {
  today: string;
  termStartDate: string | null;
  termEndDate: string | null;
  refreshExecuteAt?: Date | null;
  now: Date;
  timeZone: string;
}): {
  allowed: boolean;
  defaultDate: string | null;
  closedReason: ExtraSessionClosedReason;
} {
  const withoutRefresh = eligibleExtraPairingDefaultDate({
    today: input.today,
    termStartDate: input.termStartDate,
    termEndDate: input.termEndDate,
    refreshExecuteAt: null,
    now: input.now,
    timeZone: input.timeZone,
  });
  if (!withoutRefresh) {
    return { allowed: false, defaultDate: null, closedReason: "term_ended" };
  }
  const withRefresh = eligibleExtraPairingDefaultDate(input);
  if (!withRefresh) {
    return {
      allowed: false,
      defaultDate: null,
      closedReason: "refresh_cutoff",
    };
  }
  return { allowed: true, defaultDate: withRefresh, closedReason: null };
}

/** Original publication remains immutable; later explicit enrollments are separate evidence,
 * and explicit per-pairing releases (`releasedAt !== null`) exclude the released learner
 * from both the original snapshot and continuation rows (matching `expectedAssignmentRoster`).
 * When `asOf` (e.g. a cohort's `startsAt`) is supplied, only releases that took effect
 * before `asOf` (`releasedAt < asOf`) exclude the learner from that lesson, preserving
 * already-started/ended lessons whose membership was released only afterwards. */
export function assignmentRoster(
  plan: {
    continuationMembers: readonly {
      pairingId: string;
      tuteeId: string;
      releasedAt: Date | null;
    }[];
  },
  assignment: {
    pairingId: string;
    tuteeIds: unknown;
  },
  asOf?: Date,
): string[] {
  const isReleased = (member: { releasedAt: Date | null }) =>
    member.releasedAt !== null &&
    (asOf === undefined || member.releasedAt.getTime() < asOf.getTime());
  const released = new Set(
    plan.continuationMembers
      .filter(
        (member) =>
          member.pairingId === assignment.pairingId && isReleased(member),
      )
      .map((member) => member.tuteeId),
  );
  const originalIds = Array.isArray(assignment.tuteeIds)
    ? assignment.tuteeIds.filter(
        (item): item is string => typeof item === "string",
      )
    : [];
  return [
    ...new Set([
      ...originalIds.filter((id) => !released.has(id)),
      ...plan.continuationMembers
        .filter(
          (member) =>
            member.pairingId === assignment.pairingId &&
            !isReleased(member) &&
            !released.has(member.tuteeId),
        )
        .map((member) => member.tuteeId),
    ]),
  ];
}

/**
 * Whether an unswept `PENDING` response has an elapsed non-explicit reply
 * deadline and will auto-accept on settlement. Cutoff precedence and
 * explicit-only pauses both block automatic timeout acceptance.
 */
export function isPendingResponseDueTimeout(
  response: {
    state: string;
    deliveredAt: Date | null;
    deadline: Date | null;
  },
  options: {
    now: Date;
    requiresExplicitAcceptance: boolean;
    cutoffReached?: boolean;
  },
): boolean {
  return (
    response.state === "PENDING" &&
    !options.requiresExplicitAcceptance &&
    !options.cutoffReached &&
    response.deliveredAt !== null &&
    response.deadline !== null &&
    response.deadline.getTime() <= options.now.getTime()
  );
}

/**
 * Deterministic priority order across an account's owned responses on one
 * offer: open `PENDING` responses first, then due-timeout `PENDING` responses
 * (about to auto-accept on settlement), then already-resolved responses,
 * tie-broken lexicographically by `actorKey`.
 */
export function compareOwnedOfferResponses(
  a: {
    actorKey: string;
    state: string;
    deliveredAt: Date | null;
    deadline: Date | null;
  },
  b: {
    actorKey: string;
    state: string;
    deliveredAt: Date | null;
    deadline: Date | null;
  },
  options?: {
    now: Date;
    requiresExplicitAcceptance: boolean;
    cutoffReached?: boolean;
  },
): number {
  const rank = (row: typeof a) => {
    if (row.state !== "PENDING") return 2;
    if (options && isPendingResponseDueTimeout(row, options)) return 1;
    return 0;
  };
  const rankDiff = rank(a) - rank(b);
  if (rankDiff !== 0) return rankDiff;
  return a.actorKey < b.actorKey ? -1 : a.actorKey > b.actorKey ? 1 : 0;
}

/**
 * Select the authorized suggestion learner for an account on a dated cohort.
 * Mirrors agenda visibility: `pausedOnly` restricts to active paused learners;
 * otherwise scheduled learners take precedence over paused learners regardless
 * of lexical ID order. When `requestedTuteeId` is supplied, it must belong to
 * the active eligible roster.
 */
export function selectOwnedSuggestionTutee(input: {
  scheduledOwnedIds: readonly string[];
  pausedOwnedIds: readonly string[];
  policyPaused: boolean;
  pausedOnly: boolean;
  requestedTuteeId?: string;
  requestedCandidateIds?: readonly string[];
}): string | null {
  const scheduled = [...new Set(input.scheduledOwnedIds)].sort();
  const activePaused = input.policyPaused
    ? [...new Set(input.pausedOwnedIds)].sort()
    : [];
  const eligible = input.pausedOnly
    ? activePaused
    : scheduled.length > 0
      ? scheduled
      : activePaused;
  if (!eligible.length) return null;
  if (input.requestedCandidateIds !== undefined) {
    const candidates = [...new Set(input.requestedCandidateIds)].sort();
    return candidates.find((id) => eligible.includes(id)) ?? null;
  }
  if (input.requestedTuteeId !== undefined) {
    return eligible.includes(input.requestedTuteeId)
      ? input.requestedTuteeId
      : null;
  }
  return eligible[0] ?? null;
}
