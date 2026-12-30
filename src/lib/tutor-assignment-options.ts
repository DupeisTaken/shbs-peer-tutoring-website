import type { QualificationOption } from "./assignment-qualification";

export type TutorWorkloadSnapshot = {
  id: string;
  count: number;
  preferredMaximum: number | null;
};

export type TutorUnavailableReason =
  | "unqualified"
  | "overCapacity"
  | "atCapacity"
  | "noSharedTimes";

export type ClassifiedAssignmentTutor<
  T extends QualificationOption = QualificationOption,
> = {
  tutor: T;
  group: "available" | "unavailable";
  qualified: boolean;
  workloadCount: number | null;
  preferredMaximum: number | null;
  workloadKnown: boolean;
  atCapacity: boolean;
  overCapacity: boolean;
  /** `true` = willing, `false` = not willing, `null` = unset or unknown. */
  willing: boolean | null;
  /** Shared active weekly slot count with the tutee, or `null` when unavailable/not applicable. */
  sharedSlotCount: number | null;
  /** True only when the tutee has active slots, matching data is ready, and overlap is zero. */
  noSharedTimes: boolean;
  /** True when matching context was provided and loaded cleanly. */
  matchingKnown: boolean;
  /** Ordered list of reasons keeping this tutor out of `available` (empty iff `group === "available"`). */
  unavailableReasons: readonly TutorUnavailableReason[];
};

export type ClassifyAssignmentTutorsInput<T extends QualificationOption> = {
  tutors: readonly T[];
  qualifiedIds: ReadonlySet<string> | undefined;
  workloadsByTutorId: ReadonlyMap<string, TutorWorkloadSnapshot> | undefined;
  workloadUnknown: boolean;
  /** Whether a matching context prop was supplied (e.g., `/admin/requests`). */
  hasMatchingContext: boolean;
  /** Whether matching context finished loading cleanly without errors. */
  matchingReady: boolean;
  willingnessByTutor: ReadonlyMap<string, boolean> | undefined;
  slotIdsByTutor: Readonly<Record<string, readonly string[]>> | undefined;
  /** Deduplicated active slot IDs for the tutee, or `null` when not matching a specific tutee. */
  uniqueTuteeSlots: readonly string[] | null;
};

export type ClassifiedAssignmentGroups<T extends QualificationOption> = {
  available: ClassifiedAssignmentTutor<T>[];
  unavailable: ClassifiedAssignmentTutor<T>[];
  anyQualified: boolean;
};

function willingnessRank(willing: boolean | null): number {
  if (willing === true) return 0;
  if (willing === null) return 1;
  return 2;
}

/**
 * Partitions assignable tutors into two clear admin-facing groups:
 * - `available`: qualified for the subject, within their preferred session capacity
 *   (when known), and sharing at least one active time slot with the tutee (when
 *   tutee availability and matching context are available). Explicitly willing
 *   tutors appear first, unset willingness next, and not-willing tutors at the
 *   bottom of this section.
 * - `unavailable`: missing qualification, at/over preferred capacity, or having no
 *   matching time slots. Qualified fallback tutors sort ahead of unqualified tutors.
 */
export function classifyAndSortAssignmentTutors<T extends QualificationOption>(
  input: ClassifyAssignmentTutorsInput<T>,
): ClassifiedAssignmentGroups<T> {
  const {
    tutors,
    qualifiedIds,
    workloadsByTutorId,
    workloadUnknown,
    hasMatchingContext,
    matchingReady,
    willingnessByTutor,
    slotIdsByTutor,
    uniqueTuteeSlots,
  } = input;

  const matchingKnown = hasMatchingContext && matchingReady;
  // Distinguish an explicitly empty student schedule (`[]`, no shared times possible)
  // from absent schedule matching (`null`, e.g. /admin/pairings without a tutee).
  const checkSchedule = matchingKnown && uniqueTuteeSlots !== null;

  type Indexed = ClassifiedAssignmentTutor<T> & { originalIndex: number };
  const available: Indexed[] = [];
  const unavailable: Indexed[] = [];
  let anyQualified = false;

  for (let index = 0; index < tutors.length; index += 1) {
    const tutor = tutors[index]!;
    const qualified = Boolean(qualifiedIds?.has(tutor.id));
    if (qualified) anyQualified = true;

    const workload = workloadUnknown
      ? undefined
      : workloadsByTutorId?.get(tutor.id);
    const workloadKnown = Boolean(workload);
    const workloadCount = workload ? workload.count : null;
    const preferredMaximum = workload ? workload.preferredMaximum : null;
    const overCapacity =
      workload !== undefined &&
      workload.preferredMaximum !== null &&
      workload.count > workload.preferredMaximum;
    const atCapacity =
      workload !== undefined &&
      workload.preferredMaximum !== null &&
      workload.count >= workload.preferredMaximum;

    let willing: boolean | null = null;
    if (matchingKnown && willingnessByTutor?.has(tutor.id)) {
      willing = willingnessByTutor.get(tutor.id) ?? null;
    }

    let sharedSlotCount: number | null = null;
    let noSharedTimes = false;
    if (checkSchedule && uniqueTuteeSlots) {
      const tutorSlots = new Set(slotIdsByTutor?.[tutor.id] ?? []);
      let overlap = 0;
      for (const slotId of uniqueTuteeSlots) {
        if (tutorSlots.has(slotId)) overlap += 1;
      }
      sharedSlotCount = overlap;
      noSharedTimes = overlap === 0;
    }

    const unavailableReasons: TutorUnavailableReason[] = [];
    if (!qualified) unavailableReasons.push("unqualified");
    if (overCapacity) unavailableReasons.push("overCapacity");
    else if (atCapacity) unavailableReasons.push("atCapacity");
    if (noSharedTimes) unavailableReasons.push("noSharedTimes");

    const group: "available" | "unavailable" =
      unavailableReasons.length === 0 ? "available" : "unavailable";

    const entry: Indexed = {
      tutor,
      group,
      qualified,
      workloadCount,
      preferredMaximum,
      workloadKnown,
      atCapacity,
      overCapacity,
      willing,
      sharedSlotCount,
      noSharedTimes,
      matchingKnown,
      unavailableReasons,
      originalIndex: index,
    };

    if (group === "available") available.push(entry);
    else unavailable.push(entry);
  }

  available.sort(
    (a, b) =>
      willingnessRank(a.willing) - willingnessRank(b.willing) ||
      (b.sharedSlotCount ?? -1) - (a.sharedSlotCount ?? -1) ||
      a.originalIndex - b.originalIndex,
  );

  unavailable.sort((a, b) => {
    const qualDiff = Number(b.qualified) - Number(a.qualified);
    if (qualDiff !== 0) return qualDiff;
    if (a.qualified && b.qualified) {
      return (
        Number(a.noSharedTimes) - Number(b.noSharedTimes) ||
        Number(a.atCapacity) - Number(b.atCapacity) ||
        Number(a.overCapacity) - Number(b.overCapacity) ||
        willingnessRank(a.willing) - willingnessRank(b.willing) ||
        (b.sharedSlotCount ?? -1) - (a.sharedSlotCount ?? -1) ||
        a.originalIndex - b.originalIndex
      );
    }
    return a.originalIndex - b.originalIndex;
  });

  const stripIndex = ({
    originalIndex: _index,
    ...rest
  }: Indexed): ClassifiedAssignmentTutor<T> => rest;

  return {
    available: available.map(stripIndex),
    unavailable: unavailable.map(stripIndex),
    anyQualified,
  };
}

export function formatTutorWorkloadCompact(
  workloadCount: number | null,
  preferredMaximum: number | null,
  workloadKnown: boolean,
): string {
  if (!workloadKnown || workloadCount === null) return "(?)";
  return preferredMaximum === null
    ? `(${workloadCount})`
    : `(${workloadCount}/${preferredMaximum})`;
}
