import { recruitmentStatus, type RecruitmentWindow } from "./recruitment";

export type PublicRefreshScheduleState =
  | "SCHEDULED"
  | "COMPLETED"
  | "CANCELLED"
  | "BLOCKED"
  | "FAILED";

export type PublicRefreshScheduleSummary = {
  destinationSchoolYear: string;
  destinationQuarter: string;
  semesterMode: boolean;
  executeAt: Date;
  state: PublicRefreshScheduleState;
  valid: boolean;
};

export type PublicTransitionTarget = {
  destinationSchoolYear: string;
  destinationQuarter: string;
};

/** Only public intake metadata crosses this boundary; approval evidence stays server-side. */
export type PublicSignupTransition = {
  serverNow: string;
  timeZone: string;
  current: {
    termId: string;
    label: string;
    kind: "quarter" | "semester";
    window: RecruitmentWindow;
  } | null;
  next: {
    label: string;
    opensAt: string | null;
    closesAt: string | null;
    enabled: boolean;
    previewUrl: string | null;
    preparationValid: boolean;
    refresh: null | {
      executeAt: string;
      state: PublicRefreshScheduleState;
      valid: boolean;
    };
  } | null;
};

/** Terminal schedules (CANCELLED, COMPLETED) belonging to a prior target are
 * historical records and must not poison preparationValid or mislabel the
 * current next-quarter target. Unresolved schedules (SCHEDULED, BLOCKED,
 * FAILED) for a mismatched target continue to fail closed into needsReview. */
export function resolvePublicTransitionSchedule(
  schedule: PublicRefreshScheduleSummary | null,
  target: PublicTransitionTarget,
): {
  matchesSchedule: boolean;
  refresh: NonNullable<PublicSignupTransition["next"]>["refresh"];
} {
  if (!schedule) {
    return { matchesSchedule: true, refresh: null };
  }
  const matchesTarget =
    schedule.destinationSchoolYear === target.destinationSchoolYear &&
    schedule.destinationQuarter === target.destinationQuarter &&
    !schedule.semesterMode;
  const terminal =
    schedule.state === "CANCELLED" || schedule.state === "COMPLETED";
  if (!matchesTarget && terminal) {
    return { matchesSchedule: true, refresh: null };
  }
  return {
    matchesSchedule: matchesTarget,
    refresh: {
      executeAt: schedule.executeAt.toISOString(),
      state: schedule.state,
      valid: schedule.valid,
    },
  };
}

export type PublicSignupView = {
  label: string | null;
  next: boolean;
  state:
    | "open"
    | "currentScheduled"
    | "closed"
    | "planned"
    | "scheduled"
    | "pendingActivation"
    | "awaitingSchedule"
    | "unavailable"
    | "needsReview"
    | "cancelled";
  opensAt: string | null;
  previewUrl: string | null;
};

/** A clock transition changes the announcement, never the active enrollment target. */
export function publicSignupView(
  data: PublicSignupTransition,
  now: number,
): PublicSignupView {
  const current = data.current;
  const status = current ? recruitmentStatus(current.window, now) : "paused";
  const base = {
    label: current?.label ?? null,
    next: false,
    opensAt: null,
    previewUrl: null,
  };
  if (status === "open") return { ...base, state: "open" };
  if (status === "scheduled" && current?.window.opensAt)
    return {
      ...base,
      state: "currentScheduled",
      opensAt: new Date(current.window.opensAt).toISOString(),
      previewUrl: current.window.previewUrl,
    };
  const next = data.next;
  if (!next) return { ...base, state: "closed" };
  const target = {
    label: next.label,
    next: true,
    opensAt: next.opensAt,
    previewUrl: next.previewUrl,
  };
  // A stale preparation may belong to another quarter or semester. Never label
  // its instant as configuration for the current next-period target.
  if (!next.preparationValid)
    return { ...target, opensAt: null, state: "needsReview" };
  // Retain a target-bound configured instant as context. State, rather than the
  // presence of a date, decides whether the UI may promise an opening/countdown.
  if (next.refresh?.state === "CANCELLED")
    return { ...target, state: "cancelled" };
  if (
    next.refresh &&
    (!next.refresh.valid ||
      next.refresh.state === "BLOCKED" ||
      next.refresh.state === "FAILED")
  )
    return { ...target, state: "needsReview" };
  if (!next.enabled) return { ...target, state: "unavailable" };
  const closing = next.closesAt ? new Date(next.closesAt).getTime() : null;
  if (closing !== null && !Number.isFinite(closing))
    return { ...target, state: "needsReview" };
  if (closing !== null && now >= closing)
    return { ...target, state: "unavailable" };
  if (!next.opensAt) return { ...target, state: "awaitingSchedule" };
  const opening = new Date(next.opensAt).getTime();
  if (!Number.isFinite(opening))
    return { ...target, opensAt: null, state: "needsReview" };
  if (closing !== null && opening >= closing)
    return { ...target, state: "needsReview" };
  const executeAt =
    next.refresh?.state === "SCHEDULED"
      ? new Date(next.refresh.executeAt).getTime()
      : null;
  if (executeAt !== null && !Number.isFinite(executeAt))
    return { ...target, state: "needsReview" };
  // A promised opening cannot precede the approved activation. Keep the schedule
  // in review until activation is due rather than flipping to pendingActivation
  // while executeAt is still in the future.
  if (executeAt !== null && executeAt > opening && now < executeAt)
    return { ...target, state: "needsReview" };
  if (now >= opening || (executeAt !== null && now >= executeAt))
    return { ...target, state: "pendingActivation" };
  return {
    ...target,
    state: next.refresh?.state === "SCHEDULED" ? "scheduled" : "planned",
  };
}
