export type ScheduleView = "upcoming" | "all" | "history";

export type AgendaCohortVisibilityInput = {
  status: string;
  tutoringPaused?: boolean;
  needsAttendance: boolean;
  endsAt: Date;
  date: string;
};

/** Whether a dated session belongs in the unified Upcoming agenda view.
 * Recorded sessions leave Upcoming immediately, including same-day early submissions
 * recorded before `endsAt`. */
export function isCohortInUpcomingAgenda(
  cohort: AgendaCohortVisibilityInput,
  now: Date,
  window: { start: string; end: string },
): boolean {
  if (cohort.tutoringPaused || cohort.status !== "SCHEDULED") return false;
  return (
    cohort.needsAttendance ||
    (cohort.endsAt > now &&
      cohort.date >= window.start &&
      cohort.date <= window.end)
  );
}

/** Whether a dated session belongs in the unified History agenda view.
 * Sessions move into History once ended or as soon as attendance is recorded,
 * including early same-day attendance submitted before `endsAt`. */
export function isCohortInHistoryAgenda(
  cohort: Pick<AgendaCohortVisibilityInput, "status" | "endsAt">,
  now: Date,
): boolean {
  return cohort.endsAt <= now || cohort.status === "RECORDED";
}

/** Target unified schedule view for a `#session-<id>` deep link. */
export function sessionDeepLinkView(
  cohort: AgendaCohortVisibilityInput,
  now: Date,
  window: { start: string; end: string },
): ScheduleView {
  if (isCohortInUpcomingAgenda(cohort, now, window)) return "upcoming";
  return isCohortInHistoryAgenda(cohort, now) ? "history" : "all";
}

export type SchedulePreviewItem = {
  id: string;
  startsAt: Date | null;
  sortAt: Date;
  needsAction: boolean;
};

/** Outstanding work comes first (most recent first), then the nearest commitment.
 * The preview is independent of event filters and never claims a total count. */
export function upcomingPreview<T extends SchedulePreviewItem>(
  items: readonly T[],
) {
  const unique = [...new Map(items.map((item) => [item.id, item])).values()];
  return unique
    .sort(
      (a, b) =>
        Number(b.needsAction) - Number(a.needsAction) ||
        (a.needsAction
          ? b.sortAt.getTime() - a.sortAt.getTime()
          : (a.startsAt ?? a.sortAt).getTime() -
            (b.startsAt ?? b.sortAt).getTime()) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, 3);
}
