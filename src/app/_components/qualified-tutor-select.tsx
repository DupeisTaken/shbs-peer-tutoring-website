"use client";
import { useId, useMemo, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { participantNameLabel } from "./participant-name";
import {
  AssignmentWorkloadFeedback,
  useAssignmentWorkloads,
} from "./assignment-workload";
import type {
  QualificationOption,
  RecordedGrant,
} from "~/lib/assignment-qualification";

export type AssignmentMatchingContext = {
  data?: {
    willingness: { tutorId: string; subjectId: string; willing: boolean }[];
    slotIdsByTutor: Record<string, string[]>;
  };
  isLoading?: boolean;
  isFetching?: boolean;
  error?: unknown;
};

type WorkloadRow = {
  id: string;
  count: number;
  preferredMaximum: number | null;
};
type SubjectRow = {
  id: string;
  active: boolean;
  level?: { active: boolean } | null;
};

const workloadIndexCache = new WeakMap<
  readonly WorkloadRow[],
  Map<string, WorkloadRow>
>();
const subjectIndexCache = new WeakMap<
  readonly SubjectRow[],
  Map<string, SubjectRow>
>();
const grantIndexCache = new WeakMap<
  readonly RecordedGrant[],
  Map<string, Set<string>>
>();

function getWorkloadIndex(rows: readonly WorkloadRow[] | undefined) {
  if (!rows) return undefined;
  let index = workloadIndexCache.get(rows);
  if (!index) {
    index = new Map();
    for (const row of rows) index.set(row.id, row);
    workloadIndexCache.set(rows, index);
  }
  return index;
}

function getSubjectIndex(rows: readonly SubjectRow[] | undefined) {
  if (!rows) return undefined;
  let index = subjectIndexCache.get(rows);
  if (!index) {
    index = new Map();
    for (const row of rows) index.set(row.id, row);
    subjectIndexCache.set(rows, index);
  }
  return index;
}

function getGrantIndex(grants: readonly RecordedGrant[] | undefined) {
  if (!grants) return undefined;
  let index = grantIndexCache.get(grants);
  if (!index) {
    index = new Map();
    for (const grant of grants) {
      let set = index.get(grant.subjectId);
      if (!set) {
        set = new Set();
        index.set(grant.subjectId, set);
      }
      set.add(grant.tutorId);
    }
    grantIndexCache.set(grants, index);
  }
  return index;
}
/** Native optgroups retain keyboard navigation and announce the meaning of each group. */
export function QualifiedTutorSelect({
  tutors,
  subjectId,
  value,
  onChange,
  label,
  disabled = false,
  optionLabel,
  retainedTutor,
  leading,
  actions,
  labelClassName = "label mb-0",
  className = "",
  matchingContext,
  tuteeSlotIds,
  invalid = false,
  errorId,
}: {
  tutors: QualificationOption[];
  subjectId: string;
  value: string;
  onChange: (value: string) => void;
  label: string;
  disabled?: boolean;
  optionLabel?: (id: string) => string;
  retainedTutor?: QualificationOption;
  /** Row companions align with the select box, excluding its label and guidance. */
  leading?: ReactNode;
  actions?: ReactNode;
  /** Allows callers with a prominent sibling subject heading to step down the label scale. */
  labelClassName?: string;
  /** A caller may place the complete field in its own grid without changing other layouts. */
  className?: string;
  /** Optional authorized staff matching context (willingness + tutor slot IDs) for /admin/requests. */
  matchingContext?: AssignmentMatchingContext;
  /** Active slot IDs for the tutee being matched; used with matchingContext for mutual slot counts. */
  tuteeSlotIds?: readonly string[];
  /** Marks the native select invalid for inline form validation. */
  invalid?: boolean;
  /** Associates an external FieldError ID via aria-describedby. */
  errorId?: string;
}) {
  const t = useTranslations("assignmentQualification");
  const workloadText = useTranslations("tutorWorkload");
  const workloads = useAssignmentWorkloads();
  const names = useTranslations("participantNames");
  const helpId = useId();
  const workloadId = useId();
  const matchingWillingness = matchingContext?.data?.willingness;
  const willingnessByTutor = useMemo(() => {
    const map = new Map<string, boolean>();
    if (!matchingWillingness || !subjectId) return map;
    for (const row of matchingWillingness) {
      if (row.subjectId === subjectId) map.set(row.tutorId, row.willing);
    }
    return map;
  }, [matchingWillingness, subjectId]);
  const uniqueTuteeSlots = useMemo(
    () => (tuteeSlotIds ? [...new Set(tuteeSlotIds)] : null),
    [tuteeSlotIds],
  );
  const workloadsByTutorId = useMemo(
    () => getWorkloadIndex(workloads.data?.tutors),
    [workloads.data?.tutors],
  );
  const grants = api.admin.subjectEligibility.useQuery();
  const subjects = api.admin.subjects.useQuery();
  const subject = useMemo(
    () => getSubjectIndex(subjects.data)?.get(subjectId),
    [subjects.data, subjectId],
  );
  const unavailable = !subject?.active || subject.level?.active === false;
  const groups = useMemo(() => {
    const qualifiedIds = getGrantIndex(grants.data)?.get(subjectId);
    const qualified: QualificationOption[] = [];
    const unqualified: QualificationOption[] = [];
    for (const tutor of tutors) {
      if (qualifiedIds?.has(tutor.id)) qualified.push(tutor);
      else unqualified.push(tutor);
    }
    return { qualified, unqualified };
  }, [tutors, subjectId, grants.data]);
  const unnamedLabel = names("unnamed");
  // Keep caller-owned workload decorations, but never leave a native option unnamed.
  const displayName = (tutor: QualificationOption) =>
    participantNameLabel(tutor.englishName, tutor.username, unnamedLabel);
  const optionName = (tutor: QualificationOption) => {
    const supplied = optionLabel?.(tutor.id);
    return supplied?.trim() ? supplied : displayName(tutor);
  };
  const workloadUnknown = Boolean(workloads.error) || workloads.isFetching;
  const tutorLabel = (tutor: QualificationOption) => {
    const workload = workloadsByTutorId?.get(tutor.id);
    // Keep subject/name space available. Unknown or stale data never looks like zero.
    const suffix =
      !workload || workloadUnknown
        ? "(?)"
        : workload.preferredMaximum === null
          ? `(${workload.count})`
          : `(${workload.count}/${workload.preferredMaximum})`;
    const base = `${optionName(tutor)} ${suffix}`;
    if (!matchingContext) return base;
    if (
      !matchingContext.data ||
      matchingContext.error ||
      matchingContext.isLoading ||
      matchingContext.isFetching
    ) {
      return `${base} · ${t("matchingUnknown")}`;
    }
    const willing = willingnessByTutor.get(tutor.id);
    const willingnessLabel =
      willing === undefined
        ? t("willingnessUnknown")
        : willing
          ? t("willing")
          : t("unwilling");
    if (uniqueTuteeSlots === null) {
      return `${base} · ${willingnessLabel}`;
    }
    const tutorSlots = new Set(
      matchingContext.data.slotIdsByTutor[tutor.id] ?? [],
    );
    let overlap = 0;
    for (const slotId of uniqueTuteeSlots) {
      if (tutorSlots.has(slotId)) overlap += 1;
    }
    return `${base} · ${willingnessLabel} · ${t("mutualSlots", { count: overlap })}`;
  };
  return (
    // Explicit rows support wrapped labels without language-dependent offsets.
    // Spacing lives on visible slots rather than grid gap-y so an empty workload
    // row never injects phantom space below the helper text.
    <div
      className={`grid w-full min-w-0 gap-x-3 gap-y-0 ${leading ? "lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_auto]" : actions ? "lg:grid-cols-[minmax(0,1fr)_auto]" : ""} ${className}`}
    >
      {leading && (
        <div className="min-w-0 pb-2 text-sm lg:col-start-1 lg:row-start-2 lg:self-center lg:pb-0">
          {leading}
        </div>
      )}
      <label
        className={`grid min-w-0 grid-rows-subgrid text-sm ${leading ? "row-span-2 lg:col-start-2" : "row-span-2"}`}
      >
        <span className={`${labelClassName} pb-1.5`}>{label}</span>
        <select
          className="select min-h-11 lg:min-h-10"
          value={value}
          aria-label={label}
          aria-invalid={invalid ? true : undefined}
          aria-describedby={[helpId, workloadId, errorId].filter(Boolean).join(" ")}
          disabled={
            disabled ||
            !subjectId ||
            unavailable ||
            grants.isLoading ||
            subjects.isLoading ||
            !!grants.error ||
            !!subjects.error
          }
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">{t("choose")}</option>
          {value === retainedTutor?.id &&
            !tutors.some((tu) => tu.id === value) && (
              <option value={retainedTutor.id} disabled>
                {tutorLabel(retainedTutor)}
              </option>
            )}
          <optgroup label={t("qualified")}>
            {groups.qualified.map((tu) => (
              <option key={tu.id} value={tu.id}>
                {tutorLabel(tu)}
              </option>
            ))}
          </optgroup>
          <option disabled aria-hidden="true">
            ──────────
          </option>
          <optgroup label={t("unqualified")}>
            {groups.unqualified.map((tu) => (
              <option key={tu.id} value={tu.id}>
                {tutorLabel(tu)}
              </option>
            ))}
          </optgroup>
        </select>
      </label>
      <p
        id={helpId}
        className={`pt-1.5 text-xs text-slate-500 ${leading ? "lg:col-start-2" : "lg:col-start-1"} lg:row-start-3`}
        role={grants.error || subjects.error ? "alert" : undefined}
      >
        {grants.error || subjects.error
          ? t("loadError")
          : grants.isLoading || subjects.isLoading
            ? t("loading")
            : !subjectId
              ? t("chooseCourse")
              : unavailable
                ? t("unavailableCourse")
                : !groups.qualified.length
                  ? t("noneQualified")
                  : t("groupHelp")}
      </p>
      {actions && (
        <div
          className={`flex flex-wrap items-center gap-2 pt-2.5 ${leading ? "lg:col-start-3" : "lg:col-start-2"} lg:row-start-2 lg:pt-0`}
        >
          {actions}
        </div>
      )}
      {/* Contain the clipped absolute helper locally so its static position cannot
          enlarge the document beyond a bounded management pane. */}
      <div
        id={workloadId}
        className={`relative min-w-0 [&>:not(.sr-only)]:mt-2 ${leading ? "lg:col-span-2 lg:col-start-2" : "lg:col-span-full lg:col-start-1"} lg:row-start-4`}
      >
        <p className="sr-only">{workloadText("compactHelp")}</p>
        <AssignmentWorkloadFeedback />
      </div>
    </div>
  );
}
