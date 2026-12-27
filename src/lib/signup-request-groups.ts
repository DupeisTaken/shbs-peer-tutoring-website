export type RequestTab = "matching" | "assigned" | "reviews" | "processed";

/** Historical rows without explicit entry evidence must never be attributed to staff. */
export function signupSourceLabel(source: string | null | undefined) {
  return source === "STAFF"
    ? "manualSource"
    : source === "SELF_SERVICE"
      ? "selfServiceSource"
      : "unknownSource";
}

/** Explicit intake terms win; a legacy active signup needs current pairing evidence. */
export function isCurrentManualSignup(
  row: {
    status: string;
    intakeTermId: string | null;
    signupSubmittedAt: Date | null;
    firstChoiceId?: string | null;
    secondChoiceId?: string | null;
  },
  termId: string | undefined,
  hasCurrentPairing: boolean,
  retained: boolean,
) {
  if (!termId || (row.intakeTermId !== null && row.intakeTermId !== termId))
    return false;
  if (row.status === "PENDING") return true;
  if (row.status !== "ACTIVE") return false;
  return (
    retained ||
    (!!row.signupSubmittedAt && row.intakeTermId === termId) ||
    (hasCurrentPairing &&
      !!(row.signupSubmittedAt ?? row.firstChoiceId ?? row.secondChoiceId))
  );
}

/** Review work wins over the general Closed group. `processed` is retained as
 * the stored view key; grouping never changes lifecycle state or assignments. */
export function signupRequestGroup(
  state: string,
  subjects: readonly string[],
  assignedSubjects: readonly string[],
  options: {
    invalid?: boolean;
    needsReview?: boolean;
    droppedSubjects?: readonly string[];
  } = {},
): RequestTab {
  if (options.needsReview) return "reviews";
  if (state !== "OPEN" || options.invalid) return "processed";
  const dropped = options.droppedSubjects ?? [];
  const activeSubjects = subjects.filter((s) => !dropped.includes(s));
  return activeSubjects.length > 0 &&
    activeSubjects.every((s) => assignedSubjects.includes(s))
    ? "assigned"
    : "matching";
}

function priorityTimestamp(row: {
  submittedAt: Date;
  priorityAt?: Date | null;
}): number | null {
  const time = new Date(row.priorityAt ?? row.submittedAt).getTime();
  return Number.isFinite(time) ? time : null;
}

/** Combine intake sources without changing their original submission priority,
 * honoring explicit priority resets (e.g. reopening a dropped subject). */
export function bySignupPriority<
  T extends { id: string; submittedAt: Date; priorityAt?: Date | null },
>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    const aTime = priorityTimestamp(a);
    const bTime = priorityTimestamp(b);
    const timeOrder =
      aTime === null
        ? bTime === null
          ? 0
          : 1
        : bTime === null
          ? -1
          : aTime - bTime;
    return timeOrder || a.id.localeCompare(b.id);
  });
}
