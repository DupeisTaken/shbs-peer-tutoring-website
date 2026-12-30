"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { participantNameLabel } from "./participant-name";
import {
  AssignmentWorkloadFeedback,
  useAssignmentWorkloads,
} from "./assignment-workload";
import { ChevronDownIcon } from "./icons";
import { useIdentityChecking } from "./identity-curtain";
import { shouldIgnorePopoverEscape } from "./popover-escape";
import {
  QualifiedTutorListboxPanel,
  isIgnoredNavKeyEvent,
} from "./qualified-tutor-listbox-panel";
import type {
  QualificationOption,
  RecordedGrant,
} from "~/lib/assignment-qualification";
import {
  classifyAndSortAssignmentTutors,
  formatTutorWorkloadCompact,
  type TutorWorkloadSnapshot,
} from "~/lib/tutor-assignment-options";

export type AssignmentMatchingContext = {
  data?: {
    willingness: { tutorId: string; subjectId: string; willing: boolean }[];
    slotIdsByTutor: Record<string, string[]>;
  };
  isLoading?: boolean;
  isFetching?: boolean;
  error?: unknown;
};

type SubjectRow = {
  id: string;
  active: boolean;
  level?: { active: boolean } | null;
};

const workloadIndexCache = new WeakMap<
  readonly TutorWorkloadSnapshot[],
  Map<string, TutorWorkloadSnapshot>
>();
const subjectIndexCache = new WeakMap<
  readonly SubjectRow[],
  Map<string, SubjectRow>
>();
const grantIndexCache = new WeakMap<
  readonly RecordedGrant[],
  Map<string, Set<string>>
>();

function getWorkloadIndex(rows: readonly TutorWorkloadSnapshot[] | undefined) {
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

/**
 * Grouped tutor picker separating qualified, available tutors (with unwilling
 * tutors sorted to the bottom of Available) from unavailable tutors (missing
 * qualification, at/over session capacity, or without matching schedule times).
 */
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
  /** Row companions align with the control box, excluding its label and guidance. */
  leading?: ReactNode;
  actions?: ReactNode;
  /** Allows callers with a prominent sibling subject heading to step down the label scale. */
  labelClassName?: string;
  /** A caller may place the complete field in its own grid without changing other layouts. */
  className?: string;
  /** Optional authorized staff matching context (willingness + tutor slot IDs) for /admin/requests. */
  matchingContext?: AssignmentMatchingContext;
  /** Active slot IDs for the tutee being matched; used with matchingContext for shared schedule counts. */
  tuteeSlotIds?: readonly string[];
  /** Marks the combobox invalid for inline form validation. */
  invalid?: boolean;
  /** Associates an external FieldError ID via aria-describedby. */
  errorId?: string;
}) {
  const t = useTranslations("assignmentQualification");
  const workloadText = useTranslations("tutorWorkload");
  const workloads = useAssignmentWorkloads();
  const names = useTranslations("participantNames");
  const checkingIdentity = useIdentityChecking();

  const triggerId = useId();
  const labelId = useId();
  const valueId = useId();
  const listboxId = useId();
  const helpId = useId();
  const workloadId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const labelRef = useRef<HTMLLabelElement>(null);

  const [open, setOpen] = useState(false);
  const [initialFocus, setInitialFocus] = useState<
    "selected" | "first" | "last"
  >("selected");
  const [focusRequestSeq, setFocusRequestSeq] = useState(0);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);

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
  const unavailableCourse = !subject?.active || subject.level?.active === false;

  const workloadUnknown = Boolean(workloads.error) || workloads.isFetching;
  const hasMatchingContext = Boolean(matchingContext);
  const matchingLoading = Boolean(
    matchingContext &&
      !matchingContext.error &&
      (Boolean(matchingContext.isLoading) ||
        Boolean(matchingContext.isFetching) ||
        !matchingContext.data),
  );
  const matchingError = Boolean(matchingContext?.error);
  const matchingReady = Boolean(
    matchingContext?.data && !matchingLoading && !matchingError,
  );
  const scheduleActive = Boolean(matchingReady && uniqueTuteeSlots !== null);
  const availabilityConfidence: "verified" | "checking" | "unverified" =
    workloads.error || workloads.unavailable || matchingError
      ? "unverified"
      : workloads.isLoading || workloads.isFetching || matchingLoading
        ? "checking"
        : "verified";

  const classified = useMemo(
    () =>
      classifyAndSortAssignmentTutors({
        tutors,
        qualifiedIds: getGrantIndex(grants.data)?.get(subjectId),
        workloadsByTutorId,
        workloadUnknown,
        hasMatchingContext,
        matchingReady,
        willingnessByTutor,
        slotIdsByTutor: matchingContext?.data?.slotIdsByTutor,
        uniqueTuteeSlots,
      }),
    [
      tutors,
      grants.data,
      subjectId,
      workloadsByTutorId,
      workloadUnknown,
      hasMatchingContext,
      matchingReady,
      willingnessByTutor,
      matchingContext?.data?.slotIdsByTutor,
      uniqueTuteeSlots,
    ],
  );

  const unnamedLabel = names("unnamed");
  const optionName = useCallback(
    (tutor: QualificationOption) => {
      const supplied = optionLabel?.(tutor.id);
      return supplied?.trim()
        ? supplied
        : participantNameLabel(tutor.englishName, tutor.username, unnamedLabel);
    },
    [optionLabel, unnamedLabel],
  );

  const controlDisabled =
    disabled ||
    !subjectId ||
    unavailableCourse ||
    grants.isLoading ||
    subjects.isLoading ||
    !!grants.error ||
    !!subjects.error;

  const isOpen = open && !controlDisabled;
  if (open && controlDisabled) {
    setOpen(false);
  }

  // Prevent clicking the associated <label> while open from blurring the panel
  // onto an outer scroll container (closing via focus-exit) right before the
  // label's synthesized button click immediately reopens the menu.
  useEffect(() => {
    const labelEl = labelRef.current;
    if (!isOpen || !labelEl) return;
    const preventFocusExitOnLabelClick = (event: MouseEvent) => {
      event.preventDefault();
    };
    labelEl.addEventListener("mousedown", preventFocusExitOnLabelClick);
    return () =>
      labelEl.removeEventListener("mousedown", preventFocusExitOnLabelClick);
  }, [isOpen]);

  const selectedEntry = useMemo(() => {
    if (!value) return undefined;
    return (
      classified.available.find((entry) => entry.tutor.id === value) ??
      classified.unavailable.find((entry) => entry.tutor.id === value)
    );
  }, [classified.available, classified.unavailable, value]);

  const showingRetained =
    Boolean(value) &&
    value === retainedTutor?.id &&
    !selectedEntry &&
    !tutors.some((tu) => tu.id === value);

  const retainedWorkloadSuffix = useMemo(() => {
    if (!retainedTutor) return "?";
    const row = workloadUnknown
      ? undefined
      : workloadsByTutorId?.get(retainedTutor.id);
    return formatTutorWorkloadCompact(
      row?.count ?? null,
      row?.preferredMaximum ?? null,
      Boolean(row),
    );
  }, [retainedTutor, workloadUnknown, workloadsByTutorId]);

  const isEffectivelyDisabled = useCallback(() => {
    if (controlDisabled) return true;
    const trigger = triggerRef.current;
    return (
      Boolean(trigger?.disabled) || Boolean(trigger?.closest("fieldset:disabled"))
    );
  }, [controlDisabled]);

  const restoreTriggerFocus = useCallback((preventScroll = false) => {
    const trigger = triggerRef.current;
    if (!trigger?.isConnected || trigger.disabled) return;
    if (preventScroll) trigger.focus({ preventScroll: true });
    else trigger.focus();
  }, []);

  const closeMenu = useCallback(
    (restoreFocus = false, preventScroll = false) => {
      setOpen(false);
      if (restoreFocus) restoreTriggerFocus(preventScroll);
    },
    [restoreTriggerFocus],
  );

  const openMenu = useCallback(
    (preferred: "selected" | "first" | "last" = "selected") => {
      if (checkingIdentity || isEffectivelyDisabled()) return;
      setInitialFocus(preferred);
      setPortalTarget(triggerRef.current?.closest("dialog") ?? document.body);
      setOpen(true);
    },
    [checkingIdentity, isEffectivelyDisabled],
  );

  const selectTutor = useCallback(
    (tutorId: string) => {
      if (checkingIdentity || isEffectivelyDisabled()) return;
      closeMenu(true, true);
      onChange(tutorId);
    },
    [checkingIdentity, isEffectivelyDisabled, closeMenu, onChange],
  );

  const handleTriggerKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ) => {
    if (
      checkingIdentity ||
      isEffectivelyDisabled() ||
      isIgnoredNavKeyEvent(event)
    ) {
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (isOpen) {
        setFocusRequestSeq((seq) => seq + 1);
      } else {
        openMenu(event.key === "ArrowUp" ? "last" : "first");
      }
    } else if (event.key === "Escape" && isOpen) {
      if (shouldIgnorePopoverEscape(triggerRef.current, event.nativeEvent)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true, true);
    } else if (event.key === "Tab" && isOpen) {
      closeMenu(false);
    }
  };

  const selectedWorkloadSuffix = selectedEntry
    ? formatTutorWorkloadCompact(
        selectedEntry.workloadCount,
        selectedEntry.preferredMaximum,
        selectedEntry.workloadKnown,
      )
    : showingRetained
      ? retainedWorkloadSuffix
      : "";

  const selectedWarningLabel = selectedEntry
    ? selectedEntry.group === "unavailable"
      ? t("unavailableGroup")
      : selectedEntry.matchingKnown && selectedEntry.willing === false
        ? t("unwilling")
        : null
    : null;

  const hasSelectedValue = Boolean(selectedEntry) || showingRetained;

  const helpMessage =
    grants.error || subjects.error
      ? t("loadError")
      : grants.isLoading || subjects.isLoading
        ? t("loading")
        : !subjectId
          ? t("chooseCourse")
          : unavailableCourse
            ? t("unavailableCourse")
            : !classified.anyQualified
              ? t("noneQualified")
              : classified.available.length === 0
                ? t("noneAvailable")
                : scheduleActive
                  ? t("groupHelpMatching")
                  : t("groupHelp");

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
      <div
        className={`grid min-w-0 grid-rows-subgrid text-sm ${leading ? "row-span-2 lg:col-start-2" : "row-span-2"}`}
      >
        <label
          ref={labelRef}
          id={labelId}
          htmlFor={triggerId}
          className={`${labelClassName} pb-1.5`}
        >
          {label}
        </label>
        <button
          ref={triggerRef}
          id={triggerId}
          type="button"
          role="combobox"
          data-value={value}
          aria-labelledby={
            hasSelectedValue ? `${labelId} ${valueId}` : labelId
          }
          aria-haspopup="listbox"
          aria-expanded={isOpen}
          aria-controls={isOpen ? listboxId : undefined}
          aria-invalid={invalid ? true : undefined}
          aria-describedby={[helpId, workloadId, errorId]
            .filter(Boolean)
            .join(" ")}
          disabled={controlDisabled}
          onClick={() => {
            if (isOpen) closeMenu(false);
            else openMenu("selected");
          }}
          onKeyDown={handleTriggerKeyDown}
          className={`group flex min-h-11 w-full items-center justify-between gap-2 rounded-lg border bg-white px-3 py-2 text-start text-base shadow-xs transition-[border-color,box-shadow,background-color] focus:outline-hidden enabled:cursor-pointer disabled:cursor-not-allowed disabled:border-slate-200 disabled:bg-slate-50 disabled:text-slate-500 disabled:shadow-none lg:min-h-10 lg:self-center lg:text-sm ${
            invalid
              ? "border-red-600/80 focus:border-red-600 focus:shadow-[0_0_0_3px_color-mix(in_srgb,var(--color-red-600)_14%,transparent)]"
              : "focus:border-focus-ring border-slate-300 focus:shadow-[0_0_0_3px_color-mix(in_srgb,var(--color-focus-ring)_14%,transparent)] enabled:hover:border-slate-400 enabled:hover:bg-slate-50/70"
          }`}
        >
          <span id={valueId} className="flex min-w-0 flex-1 items-center gap-1.5">
            {selectedEntry ? (
              <>
                <span className="min-w-0 truncate font-medium text-slate-900 group-disabled:text-slate-500">
                  {optionName(selectedEntry.tutor)}
                </span>{" "}
                <span
                  aria-hidden="true"
                  className="shrink-0 text-xs text-slate-400"
                >
                  ·
                </span>{" "}
                <span
                  className={`shrink-0 text-xs font-medium tabular-nums group-disabled:text-slate-500 ${
                    selectedEntry.atCapacity
                      ? "text-amber-800"
                      : "text-slate-600"
                  }`}
                >
                  {selectedWorkloadSuffix}
                </span>
                {selectedWarningLabel && (
                  <>
                    {" "}
                    <span
                      aria-hidden="true"
                      className="shrink-0 text-xs text-slate-400"
                    >
                      ·
                    </span>{" "}
                    <span className="shrink-0 text-xs font-medium text-amber-800 group-disabled:text-slate-500">
                      {selectedWarningLabel}
                    </span>
                  </>
                )}
              </>
            ) : showingRetained && retainedTutor ? (
              <>
                <span className="min-w-0 truncate font-medium text-slate-700 group-disabled:text-slate-500">
                  {optionName(retainedTutor)}
                </span>{" "}
                <span
                  aria-hidden="true"
                  className="shrink-0 text-xs text-slate-400"
                >
                  ·
                </span>{" "}
                <span className="shrink-0 text-xs font-medium text-slate-600 tabular-nums group-disabled:text-slate-500">
                  {selectedWorkloadSuffix}
                </span>
              </>
            ) : (
              <span className="min-w-0 truncate text-slate-500">
                {t("choose")}
              </span>
            )}
          </span>
          <ChevronDownIcon
            className={`h-4 w-4 shrink-0 text-slate-500 transition-transform duration-150 motion-reduce:transition-none ${isOpen ? "rotate-180" : ""}`}
          />
        </button>
      </div>
      <p
        id={helpId}
        className={`pt-1.5 text-xs text-slate-600 ${leading ? "lg:col-start-2" : "lg:col-start-1"} lg:row-start-3`}
        role={grants.error || subjects.error ? "alert" : undefined}
      >
        {helpMessage}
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
      {isOpen && portalTarget && (
        <QualifiedTutorListboxPanel
          listboxId={listboxId}
          label={label}
          value={value}
          totalTutorCount={tutors.length}
          available={classified.available}
          unavailable={classified.unavailable}
          optionName={optionName}
          retainedTutor={retainedTutor}
          showingRetained={showingRetained}
          retainedWorkloadSuffix={retainedWorkloadSuffix}
          availabilityConfidence={availabilityConfidence}
          hasMatchingContext={hasMatchingContext}
          matchingLoading={matchingLoading}
          matchingError={matchingError}
          initialFocus={initialFocus}
          focusRequestSeq={focusRequestSeq}
          triggerRef={triggerRef}
          labelRef={labelRef}
          portalTarget={portalTarget}
          onSelect={selectTutor}
          onClose={closeMenu}
        />
      )}
    </div>
  );
}
