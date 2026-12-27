"use client";
import { CreationRiskDialog } from "~/app/_components/creation-risk-dialog";
import { StatusToast } from "~/app/_components/ui/top-toast";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
} from "~/app/_components/session-view-state";
import { useRosterSort } from "~/app/_components/roster-view-state";
import { viewEnum, viewSearch } from "~/lib/session-view-state";
import {
  ConfiguredPersonNameFields as PersonNameFields,
  hasPersonNameErrors,
  useNameFieldPresentation,
} from "~/app/_components/person-name-fields";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import {
  ParticipantName,
  participantNameLabel,
} from "~/app/_components/participant-name";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { DisciplineCardCounts } from "~/app/_components/discipline-slots";
import { nameDraft, fullPersonName } from "~/lib/person-name";
import {
  buildPersonSearchTerms,
  matchesNormalizedSearchTerms,
  normalizeSearchText,
} from "~/lib/person-search";

import { invalidateTuteeViews } from "~/lib/tutee-cache";
import {
  pairingScheduleText,
  pairingScheduleSortValue,
} from "~/lib/pairing-schedule";

import Link from "next/link";
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocale, useTranslations } from "next-intl";

import {
  useProfilePolicy,
  ProfilePolicyHint,
  ProfilePolicyError,
  OfferedGradeSelect,
} from "~/app/_components/profile-policy";
import { api, type RouterOutputs } from "~/trpc/react";
import { REFERENCE_STALE_TIME } from "~/lib/query";
import { SortHeader, compare, type Sort } from "~/app/_components/sortable";
import { useReadOnly } from "~/app/_components/read-only";
import { Button, ChoiceButton } from "~/app/_components/ui/button";
import { SectionTabs } from "~/app/_components/ui/section-tabs";
import {
  FilterToolbar,
  InlineNotice,
  StatePanel,
} from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { InvalidityBadge } from "~/app/_components/request-invalidity";
import { TuteeEditor } from "~/app/_components/tutee-editor";
import {
  SummaryTable,
  TableActions,
  TableAction,
  TableDetails,
} from "~/app/_components/ui/summary-table";
import { TuteeAcademicCell } from "~/app/_components/tutee-academic-cell";
import { TuteeDetailsDialog } from "~/app/_components/tutee-details";
import { GRADUATED_GRADE, normalizeGrade } from "~/lib/academics";
import { useActionReview } from "~/app/_components/ui/action-review";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { queuedApprovalId } from "~/lib/approval-outcome";

type Status = "PENDING" | "ACTIVE" | "INACTIVE";
const TUTEE_ROSTER_FILTERS = [
  "current",
  "historical",
  "unverified",
  "invalid",
  "all",
] as const;
type TuteeRosterFilter = (typeof TUTEE_ROSTER_FILTERS)[number];

function isUnverifiedTutee(row: {
  owner?: { emailVerifiedAt?: Date | string | null } | null;
  user?: { emailVerifiedAt?: Date | string | null } | null;
}) {
  const owner = row.owner ?? row.user;
  return !!owner && !owner.emailVerifiedAt;
}

function StatusBadge({ status, label }: { status: Status; label: string }) {
  const cls =
    status === "ACTIVE"
      ? "badge-green"
      : status === "PENDING"
        ? "badge-amber"
        : "badge-slate";
  return <span className={cls}>{label}</span>;
}

type TuteeStat = {
  sessions: number;
  present: number;
  validYellow: number;
  validRed: number;
  effectiveReds: number;
  removalPending: boolean;
};

/** Two table cells: session attendance (present/total) and discipline standing. */
function StatsCells({
  s,
  removalLabel,
}: {
  s?: TuteeStat;
  removalLabel: string;
}) {
  if (!s) {
    return (
      <>
        <td className="text-slate-600">—</td>
        <td className="text-slate-600">—</td>
      </>
    );
  }
  return (
    <>
      <td className="text-slate-600">
        {s.present}/{s.sessions}
      </td>
      <td>
        {s.removalPending ? (
          <span className="badge-red">{removalLabel}</span>
        ) : s.effectiveReds >= 1 ? (
          <span className="badge-amber">
            <DisciplineCardCounts red={s.validRed} yellow={s.validYellow} />
          </span>
        ) : (
          <span className="muted text-xs">
            <DisciplineCardCounts red={s.validRed} yellow={s.validYellow} />
          </span>
        )}
      </td>
    </>
  );
}

export default function TuteesPage() {
  const t = useTranslations();
  const validationText = useTranslations("formValidation");
  const locale = useLocale();
  const h = useTranslations("tuteeHistory");
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const permissions = api.tuteeHistory.permissions.useQuery();
  const policy = useProfilePolicy();
  const readOnly = useReadOnly();
  const identity = api.account.me.useQuery();
  const canEditProfiles =
    !readOnly &&
    !identity.error &&
    ["HEAD", "ADMIN", "COORDINATOR"].includes(identity.data?.role ?? "");
  const [creationOpen, setCreationOpen] = useState(false);
  const [creationRiskOpen, setCreationRiskOpen] = useState(false);
  const creationPanel = useRef<HTMLElement>(null);
  const focusCreation = useRef(false);
  const addTrigger = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const tutorSearchInputRef = useRef<HTMLInputElement>(null);
  const restoreAddFocus = useRef(false);
  const creationSubmitting = useRef(false);
  const [createRefreshing, setCreateRefreshing] = useState(false);
  const [createRefreshFailed, setCreateRefreshFailed] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const utils = api.useUtils();
  const tutees = api.admin.tutees.useQuery();
  const courses = api.admin.subjects.useQuery(undefined, {
    staleTime: REFERENCE_STALE_TIME,
  });
  const tutors = api.admin.tutors.useQuery();
  const pairings = api.admin.pairings.useQuery();
  const stats = api.admin.tuteeStats.useQuery();
  const denied = useSessionAccessDenied(
    identity,
    tutees,
    tutors,
    pairings,
    stats,
    permissions,
    courses,
  );
  const [rosterFilter, setRosterFilter] =
    useSessionViewState<TuteeRosterFilter>({
      id: "tutees-roster-filter-v2",
      initialState: "current",
      parse: viewEnum(TUTEE_ROSTER_FILTERS),
      enabled: !denied,
    });
  const [search, setSearch] = useSessionViewState({
    id: "tutees-search-v1",
    initialState: "",
    parse: viewSearch,
    enabled: !denied,
  });
  const [tutorSearch, setTutorSearch] = useSessionViewState({
    id: "tutees-tutor-search-v1",
    initialState: "",
    parse: viewSearch,
    enabled: !denied,
  });
  const [view, setView] = useSessionViewState<"tutees" | "tutors">({
    id: "tutees-panel-v1",
    initialState: "tutees",
    parse: viewEnum(["tutees", "tutors"]),
    enabled: !denied,
  });
  const sort = useRosterSort(
    "tutees-sort-v1",
    ["name", "grade", "courses", "sessions", "discipline", "status"],
    "name",
    !denied,
  );
  const sortToggleRef = useRef(sort.toggle);
  useLayoutEffect(() => {
    sortToggleRef.current = sort.toggle;
  }, [sort.toggle]);
  const stableSortToggle = useCallback(
    (key: string) => sortToggleRef.current(key),
    [],
  );
  const stableSort = useMemo<Sort>(
    () => ({ key: sort.key, dir: sort.dir, toggle: stableSortToggle }),
    [sort.key, sort.dir, stableSortToggle],
  );
  useSessionPageScroll({
    id: "tutees-v1",
    scope: JSON.stringify([
      view,
      rosterFilter,
      search,
      tutorSearch,
      sort.key,
      sort.dir,
    ]),
    ready: !!tutees.data && !!tutors.data && !!pairings.data && !!stats.data,
    enabled: !denied,
  });

  const invalidate = () => invalidateTuteeViews(utils, { reportErrors: true });
  const recoverCreateRefresh = async () => {
    setCreateRefreshing(true);
    try {
      await invalidate();
      setCreateRefreshFailed(false);
    } catch {
      setCreateRefreshFailed(true);
    } finally {
      setCreateRefreshing(false);
    }
  };
  const create = api.admin.createTutee.useMutation({
    onSuccess: async () => {
      await recoverCreateRefresh();
    },
  });
  const creationApprovalId = create.error?.data?.approvalId;
  const del = api.admin.deleteTutee.useMutation();
  const review = useActionReview();
  useEffect(() => {
    // Mutation callbacks can run while the trigger is still disabled. Restore
    // focus only after React renders the closed form and enabled trigger.
    if (!creationOpen && !create.isPending && restoreAddFocus.current) {
      restoreAddFocus.current = false;
      addTrigger.current?.focus();
    }
  }, [creationOpen, create.isPending]);
  useEffect(() => {
    if (creationOpen && focusCreation.current) {
      focusCreation.current = false;
      creationPanel.current
        ?.querySelector<HTMLInputElement>("input:not(:disabled)")
        ?.focus();
    }
  }, [creationOpen]);

  const [names, setNames] = useState(() => nameDraft());
  const nameFields = useNameFieldPresentation();
  const {
    formRef: createFormRef,
    attempted: createAttempted,
    markAttempted: markCreateAttempted,
    resetValidation: resetCreateValidation,
  } = useFormValidation<HTMLFormElement>();
  const name = fullPersonName(names);
  const [gradeLevel, setGradeLevel] = useState("");
  const [firstChoiceId, setFirstChoiceId] = useState("");
  const [secondChoiceId, setSecondChoiceId] = useState("");
  const [reason, setReason] = useState("");

  const all = tutees.data ?? EMPTY_TUTEES;
  const rosterLoading = tutees.isPending || (!tutees.data && !tutees.error);
  const { tuteesById, pendingCount } = useMemo(() => {
    const byId = new Map<string, TuteeListRow>();
    let pending = 0;
    for (const row of tutees.data ?? EMPTY_TUTEES) {
      byId.set(row.id, row);
      if (
        row.status === "PENDING" &&
        !row.isInvalid &&
        !isUnverifiedTutee(row)
      ) {
        pending += 1;
      }
    }
    return { tuteesById: byId, pendingCount: pending };
  }, [tutees.data]);
  const editing = editingId ? tuteesById.get(editingId) : undefined;
  const details = detailsId ? tuteesById.get(detailsId) : undefined;
  const courseList = courses.data ?? [];

  const deferredSearch = useDeferredValue(search);
  const deferredTutorSearch = useDeferredValue(tutorSearch);

  // Keep the visible roster scope separate from search so empty views and no
  // matches can explain different outcomes without bypassing visibility filters.
  const indexedScopedRows = useMemo(
    () =>
      (tutees.data ?? [])
        .filter((row) => {
          if (rosterFilter === "all") return true;
          if (rosterFilter === "invalid") return !!row.isInvalid;
          if (row.isInvalid) return false;
          const unverified = isUnverifiedTutee(row);
          if (rosterFilter === "unverified") return unverified;
          if (unverified) return false;
          return rosterFilter === "historical"
            ? row.historical
            : !row.historical;
        })
        .map((row) => {
          const owner = row.owner ?? row.user;
          return {
            row,
            terms: buildPersonSearchTerms(row, [owner?.username, owner?.email]),
          };
        }),
    [tutees.data, rosterFilter],
  );

  const statsData = stats.data;
  const rows = useMemo(() => {
    const needle = normalizeSearchText(deferredSearch);
    const rest: TuteeListRow[] = [];
    for (const entry of indexedScopedRows) {
      if (matchesNormalizedSearchTerms(entry.terms, needle)) {
        rest.push(entry.row);
      }
    }
    if (sort.dir === "none") return rest;
    const dir = sort.dir === "asc" ? 1 : -1;
    const compareText = (a: string, b: string) => compare(a, b, locale);
    return rest.sort((a, b) => {
      const sa = statsData?.[a.id];
      const sb = statsData?.[b.id];
      switch (sort.key) {
        case "grade": {
          // Sort the grade shown in the row: historical evidence is independent
          // of the linked account's current academic profile.
          const aEnrollment = a.enrollmentCorrection ?? a.enrollmentOriginal;
          const bEnrollment = b.enrollmentCorrection ?? b.enrollmentOriginal;
          return (
            ((a.historical || !(a.owner ?? a.user)
              ? (normalizeGrade(
                  aEnrollment ? aEnrollment.rawGrade : a.gradeLevel,
                ).gradeLevel ?? 0)
              : (a.academic.gradeLevel ?? 0)) -
              (b.historical || !(b.owner ?? b.user)
                ? (normalizeGrade(
                    bEnrollment ? bEnrollment.rawGrade : b.gradeLevel,
                  ).gradeLevel ?? 0)
                : (b.academic.gradeLevel ?? 0))) *
            dir
          );
        }
        case "courses":
          return (
            ([a.firstChoice, a.secondChoice].filter(Boolean).length -
              [b.firstChoice, b.secondChoice].filter(Boolean).length) *
            dir
          );
        case "sessions":
          return ((sa?.sessions ?? 0) - (sb?.sessions ?? 0)) * dir;
        case "discipline":
          return ((sa?.effectiveReds ?? 0) - (sb?.effectiveReds ?? 0)) * dir;
        case "status":
          return compareText(a.status, b.status) * dir;
        case "name":
        default:
          return compareText(a.englishName, b.englishName) * dir;
      }
    });
  }, [locale, indexedScopedRows, statsData, sort.key, sort.dir, deferredSearch]);

  // Flatten pairings to one row per tutee assignment, sorted by tutee name so
  // the Tutee Roster pairing view stays focused on individual students.
  const tutorList = tutors.data;
  const pairingList = pairings.data;
  const indexedPairingRows = useMemo(() => {
    const tutorsById = new Map<string, TuteePageTutorRow>(
      (tutorList ?? []).map((tutor) => [tutor.id, tutor]),
    );
    const flat: IndexedTuteeAssignment[] = [];
    for (const pairing of pairingList ?? []) {
      const tutor = tutorsById.get(pairing.tutorId) ?? pairing.tutor;
      const tutorTerms = tutor
        ? buildPersonSearchTerms(tutor, [
            "username" in tutor ? tutor.username : undefined,
            "email" in tutor ? tutor.email : undefined,
          ])
        : [];
      const extraTerms = [
        pairing.subject.toLowerCase(),
        pairing.timeSlot?.label?.toLowerCase() ?? "",
        pairing.scheduleConfirmed && pairing.room?.name
          ? pairing.room.name.toLowerCase()
          : "",
      ].filter(Boolean);
      if (pairing.tutees.length === 0) {
        flat.push({
          key: pairing.id,
          pairing,
          tutor,
          tutee: null,
          tuteeId: null,
          tuteeTerms: [],
          tutorTerms,
          extraTerms,
        });
        continue;
      }
      for (const item of pairing.tutees) {
        const tuteeId = item.tuteeId ?? item.tutee.id;
        flat.push({
          key: `${pairing.id}:${tuteeId}`,
          pairing,
          tutor,
          tutee: item.tutee,
          tuteeId,
          tuteeTerms: buildPersonSearchTerms(item.tutee),
          tutorTerms,
          extraTerms,
        });
      }
    }

    flat.sort((a, b) => {
      if (a.tutee && !b.tutee) return -1;
      if (!a.tutee && b.tutee) return 1;
      return (
        compare(a.tutee?.englishName ?? "", b.tutee?.englishName ?? "", locale) ||
        compare(a.pairing.subject, b.pairing.subject, locale) ||
        compare(a.tutor?.englishName ?? "", b.tutor?.englishName ?? "", locale) ||
        compare(
          pairingScheduleSortValue(a.pairing),
          pairingScheduleSortValue(b.pairing),
          locale,
        )
      );
    });
    return flat;
  }, [tutorList, pairingList, locale]);

  const { pairingRows, totalPairingRows, distinctPairedTutees } =
    useMemo(() => {
      const trimmed = deferredTutorSearch.trim();
      const needle = normalizeSearchText(trimmed);
      const lower = trimmed.toLowerCase();
      const filtered = !trimmed
        ? indexedPairingRows
        : indexedPairingRows.filter(
            (row) =>
              (row.tutee !== null &&
                matchesNormalizedSearchTerms(row.tuteeTerms, needle)) ||
              (row.tutor !== undefined &&
                matchesNormalizedSearchTerms(row.tutorTerms, needle)) ||
              row.extraTerms.some((term) => term.includes(lower)),
          );

      const tuteeIds = new Set<string>();
      for (const row of filtered) {
        if (row.tuteeId) tuteeIds.add(row.tuteeId);
      }

      return {
        pairingRows: filtered,
        totalPairingRows: indexedPairingRows.length,
        distinctPairedTutees: tuteeIds.size,
      };
    }, [indexedPairingRows, deferredTutorSearch]);

  const { open: openReview, blocked: isReviewBlocked } = review;
  const deleteTuteeMutateAsync = del.mutateAsync;
  const handleClearTutorSearch = useCallback(() => {
    setTutorSearch("");
    tutorSearchInputRef.current?.focus();
  }, [setTutorSearch]);
  const handleClearTuteeFilters = useCallback(() => {
    setSearch("");
    setRosterFilter("current");
    searchInputRef.current?.focus();
  }, [setSearch, setRosterFilter]);
  const handleDeleteTutee = useCallback(
    (t2: TuteeListRow) => {
      openReview({
        key: t2.id,
        title: t("actionReview.tuteeTitle", {
          name: participantNameLabel(
            t2.englishName,
            null,
            t("participantNames.unnamed"),
          ),
        }),
        description: t("actionReview.tuteeHelp"),
        confirmLabel: t("admin.tutees.deleteBtn"),
        confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
        reason: {
          label: t("actionReview.reasonLabel"),
          placeholder: t("actionReview.reasonPlaceholder"),
          required: true,
        },
        commit: (deleteReason) =>
          deleteTuteeMutateAsync({
            id: t2.id,
            reason: deleteReason,
          }),
        refresh: () =>
          invalidateTuteeViews(utils, {
            reportErrors: true,
          }),
        approvalId: queuedApprovalId,
      });
    },
    [openReview, t, deleteTuteeMutateAsync, utils],
  );

  if (denied)
    return (
      <StatePanel
        kind="denied"
        title={t("managementRecovery.denied", {
          section: t("admin.tutees.title"),
        })}
      />
    );
  return (
    <div className="space-y-6">
      {!readOnly && review.dialog}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="page-title">{t("admin.tutees.title")}</h1>
          {!readOnly && (
            <button
              ref={addTrigger}
              type="button"
              className="btn-secondary min-h-11 lg:min-h-10"
              aria-expanded={creationOpen}
              aria-haspopup={creationOpen ? undefined : "dialog"}
              aria-controls="add-tutee-form"
              disabled={create.isPending}
              onClick={() => {
                if (create.isPending || creationSubmitting.current) return;
                // Hiding retains the draft; opening always requires fresh consent.
                if (creationOpen) setCreationOpen(false);
                else setCreationRiskOpen(true);
              }}
            >
              {t(
                creationOpen
                  ? "admin.tutees.hideAddForm"
                  : "admin.tutees.addTutee",
              )}
            </button>
          )}
        </div>
        <p className="muted mt-1">
          {t("admin.tutees.help")}{" "}
          <Link href="/admin/requests" className="link">
            {t("admin.tutees.signupRequests")}
          </Link>
          {locale === "zh" || locale === "ja" ? "。" : "."}
          {pendingCount > 0 && (
            <span className="badge-amber ml-2 align-middle">
              {t("admin.tutees.pendingBadge", { count: pendingCount })}
            </span>
          )}
        </p>
      </div>

      {details && (
        <TuteeDetailsDialog
          key={details.id}
          row={details}
          onClose={() => setDetailsId(null)}
        />
      )}
      {!readOnly && creationRiskOpen && (
        <CreationRiskDialog
          kind="tutee"
          continueDisabled={create.isPending}
          onCancel={() => setCreationRiskOpen(false)}
          onContinue={() => {
            if (create.isPending || creationSubmitting.current) return false;
            if (create.isSuccess) create.reset();
            setCreationRiskOpen(false);
            focusCreation.current = true;
            setCreationOpen(true);
          }}
        />
      )}
      {/* Manual add */}
      {canEditProfiles && editing && (
        <TuteeEditor
          key={editing.id}
          row={editing}
          canApply={["HEAD", "ADMIN"].includes(identity.data?.role ?? "")}
          historyPermissions={permissions.data}
          onClose={() => setEditingId(null)}
        />
      )}
      {!readOnly && (
        // Keep the form mounted when hidden: names, choices and validation stay
        // intact until a successful save or navigation away from this page.
        <section
          id="add-tutee-form"
          ref={creationPanel}
          hidden={!creationOpen}
          aria-labelledby="add-tutee-title"
          className="card warning-surface space-y-3 p-5"
        >
          <div>
            <h2 id="add-tutee-title" className="section-title">
              {t("admin.tutees.addTutee")}
            </h2>
            <p className="muted mt-1 text-sm">{t("admin.tutees.addDraftHelp")}</p>
          </div>
          <ProfilePolicyHint />
          <form
            ref={createFormRef}
            noValidate
            aria-busy={create.isPending}
            onSubmit={(e) => {
              e.preventDefault();
              if (
                create.isPending ||
                !nameFields.ready ||
                creationSubmitting.current
              )
                return;
              const reasonTrimmed = reason.trim();
              if (
                hasPersonNameErrors(names, nameFields.states, {
                  showHidden: true,
                }) ||
                !reasonTrimmed
              ) {
                markCreateAttempted();
                return;
              }
              resetCreateValidation();
              // Block a second submit before the pending render disables the
              // form, so only one request owns this draft until it settles.
              creationSubmitting.current = true;
              create.mutate(
                {
                  ...names,
                  englishName: name.trim(),
                  gradeLevel:
                    gradeLevel && gradeLevel !== GRADUATED_GRADE
                      ? gradeLevel
                      : undefined,
                  academicallyGraduated: gradeLevel === GRADUATED_GRADE,
                  firstChoiceId: firstChoiceId || undefined,
                  secondChoiceId: secondChoiceId || undefined,
                  status: "ACTIVE",
                  reason: reasonTrimmed,
                },
                {
                  onSuccess: () => {
                    setNames(nameDraft());
                    setGradeLevel("");
                    setFirstChoiceId("");
                    setSecondChoiceId("");
                    setReason("");
                    restoreAddFocus.current = true;
                    setCreationOpen(false);
                  },
                  onSettled: () => {
                    creationSubmitting.current = false;
                  },
                },
              );
            }}
          >
            {/* Freeze every draft field while the submitted snapshot is saved. */}
            <fieldset
              disabled={create.isPending}
              className="grid max-w-2xl min-w-0 gap-4 [&_.input:disabled]:bg-slate-50 [&_.select:disabled]:bg-slate-50"
            >
              <PersonNameFields
                onPolicyAvailabilityChange={nameFields.observe}
                accountType="STUDENT"
                management
                showValidation={createAttempted}
                value={names}
                onChange={setNames}
              />
              {/* Keep choices in their own aligned row; wrapping the whole name
                  block beside Grade made the final name row look misaligned. */}
              <div className="grid min-w-0 items-end gap-3 sm:grid-cols-3">
                <label className="min-w-0 space-y-1">
                  <span className="label">
                    {t("admin.tutees.grade")}
                    <FieldRequirement state="optional" />
                  </span>
                  <OfferedGradeSelect
                    value={gradeLevel}
                    onChange={setGradeLevel}
                    offeredGrades={policy.offeredGrades}
                    includeGraduated
                  />
                </label>
                <label className="min-w-0 space-y-1">
                  <span className="label">
                    {t("admin.tutees.firstChoice")}
                    <FieldRequirement state="optional" />
                  </span>
                  <select
                    value={firstChoiceId}
                    onChange={(e) => setFirstChoiceId(e.target.value)}
                    className="select min-h-11 w-full lg:min-h-10"
                  >
                    <option value="">—</option>
                    {courseList.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="min-w-0 space-y-1">
                  <span className="label">
                    {t("admin.tutees.secondChoice")}
                    <FieldRequirement state="optional" />
                  </span>
                  <select
                    value={secondChoiceId}
                    onChange={(e) => setSecondChoiceId(e.target.value)}
                    className="select min-h-11 w-full lg:min-h-10"
                  >
                    <option value="">—</option>
                    {courseList
                      .filter((c) => c.id !== firstChoiceId)
                      .map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                  </select>
                </label>
              </div>
              <div className="min-w-0">
                <label className="block min-w-0 space-y-1">
                  <span className="label">
                    {t("actionReview.reasonLabel")}
                    <FieldRequirement state="required" />
                  </span>
                  <textarea
                    name="reason"
                    required
                    maxLength={1000}
                    rows={3}
                    placeholder={t("actionReview.reasonPlaceholder")}
                    value={reason}
                    aria-invalid={
                      createAttempted && !reason.trim() ? true : undefined
                    }
                    aria-describedby={
                      createAttempted && !reason.trim()
                        ? "create-tutee-reason-error"
                        : undefined
                    }
                    onChange={(e) => setReason(e.target.value)}
                    className="input min-h-24 w-full"
                  />
                </label>
                <FieldError id="create-tutee-reason-error">
                  {createAttempted && !reason.trim()
                    ? validationText("enterReason")
                    : null}
                </FieldError>
              </div>
              <div className="flex flex-wrap gap-3">
                <button
                  className="btn-primary min-h-11 lg:min-h-10"
                  disabled={create.isPending || !nameFields.ready}
                >
                  {t("admin.tutees.addTuteeBtn")}
                </button>
                <button
                  type="button"
                  className="btn-secondary min-h-11 lg:min-h-10"
                  disabled={create.isPending}
                  onClick={() => {
                    if (create.isPending || creationSubmitting.current) return;
                    setCreationOpen(false);
                    addTrigger.current?.focus();
                  }}
                >
                  {t("admin.tutees.hideAddForm")}
                </button>
              </div>
            </fieldset>
          </form>
          {create.error && (
            <StatusToast
              tone={creationApprovalId ? "warning" : "error"}
              announcement={creationApprovalId ? "status" : "alert"}
            >
              {/* Queued approval is an expected outcome, not a failed save. */}
              {creationApprovalId ? (
                t("approvals.queuedBody")
              ) : (
                <ProfilePolicyError message={create.error.message} />
              )}
            </StatusToast>
          )}
        </section>
      )}

      {!readOnly && create.isSuccess && !creationOpen && (
        <StatusToast tone="success" announcement="status">
          {t("admin.tutees.addSaved")}
        </StatusToast>
      )}
      {createRefreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="status"
          action={
            <Button
              size="compact"
              disabled={createRefreshing}
              onClick={() => void recoverCreateRefresh()}
            >
              {t("profileCompletion.retryRefresh")}
            </Button>
          }
        >
          {t("profileCompletion.refreshFailed")}
        </InlineNotice>
      )}

      {/* Bottom table — toggled between the tutee list and the tutor/pairings view */}
      <SectionTabs
        label={t("admin.tutees.title")}
        value={view}
        onChange={setView}
        items={[
          { value: "tutees", label: t("admin.tutees.viewTutees") },
          { value: "tutors", label: t("admin.tutees.viewTutors") },
        ]}
      >
        {view === "tutors" && (
          <div className="space-y-3">
            <div className="card p-4">
              <FilterToolbar
                label={t("admin.tutees.viewTutors")}
                summary={
                  <p className="muted text-xs" role="status">
                    {tutors.isFetching || pairings.isFetching
                      ? t("common.loading")
                      : pairingRows.length > 0
                        ? t("admin.tutees.pairingSummary", {
                            tutees: distinctPairedTutees,
                            sessions: pairingRows.length,
                          })
                        : t("tablePatterns.records", { count: 0 })}
                  </p>
                }
                actions={
                  <Button
                    size="compact"
                    disabled={tutors.isFetching || pairings.isFetching}
                    onClick={() =>
                      void Promise.all([tutors.refetch(), pairings.refetch()])
                    }
                  >
                    {h("refresh")}
                  </Button>
                }
              >
                <label className="min-w-0 flex-1 basis-56">
                  <span className="label">
                    {t("admin.tutees.searchTutorsPairings")}
                  </span>
                  <input
                    ref={tutorSearchInputRef}
                    className="input control-compact min-h-11 w-full lg:min-h-8 lg:py-1"
                    type="search"
                    value={tutorSearch}
                    onChange={(e) => setTutorSearch(e.target.value)}
                    placeholder={t("admin.tutees.searchTutorsPairings")}
                  />
                </label>
                {tutorSearch && (
                  <Button
                    size="compact"
                    onClick={() => {
                      setTutorSearch("");
                      tutorSearchInputRef.current?.focus();
                    }}
                  >
                    {t("rosterSearch.clear")}
                  </Button>
                )}
              </FilterToolbar>
            </div>
            <QueryFeedback
              hasData={tutors.data !== undefined && pairings.data !== undefined}
              loading={
                (tutors.data === undefined || pairings.data === undefined) &&
                !tutors.error &&
                !pairings.error
              }
              error={Boolean(tutors.error) || Boolean(pairings.error)}
              retrying={tutors.isFetching || pairings.isFetching}
              loadingTitle={t("common.loading")}
              errorTitle={t("uiPatterns.loadFailed")}
              retryLabel={t("uiPatterns.retry")}
              onRetry={() =>
                void Promise.all([tutors.refetch(), pairings.refetch()])
              }
            />
            <p className="muted text-xs lg:hidden">{h("scrollHint")}</p>
            <TuteePairingsTable
              ready={Boolean(tutors.data && pairings.data)}
              pairingRows={pairingRows}
              totalPairingRows={totalPairingRows}
              hasQuery={deferredTutorSearch.trim().length > 0}
              locale={locale}
              onClearSearch={handleClearTutorSearch}
            />
          </div>
        )}

        {view === "tutees" && (
          <section className="space-y-3" aria-label={h("filterTitle")}>
            <div className="card space-y-3 p-4">
              <FilterToolbar
                label={h("filterTitle")}
                summary={
                  <p className="muted text-xs" role="status">
                    {tutees.isFetching
                      ? h("loading")
                      : h("visibleCount", {
                          count: rows.length,
                          total: all.length,
                        })}{" "}
                    · {h("allPeriods")}
                  </p>
                }
                actions={
                  <Button
                    size="compact"
                    disabled={tutees.isFetching}
                    onClick={() => void invalidate()}
                  >
                    {h("refresh")}
                  </Button>
                }
              >
                <div
                  role="group"
                  aria-label={h("filterTitle")}
                  className="flex flex-wrap items-center gap-2"
                >
                  {TUTEE_ROSTER_FILTERS.map((value) => (
                    <ChoiceButton
                      key={value}
                      selected={rosterFilter === value}
                      onClick={() => setRosterFilter(value)}
                    >
                      {h(value)}
                    </ChoiceButton>
                  ))}
                </div>
                <label className="min-w-0 flex-1 basis-56">
                  <span className="label">{h("searchRecords")}</span>
                  <input
                    ref={searchInputRef}
                    className="input control-compact min-h-11 w-full lg:min-h-8 lg:py-1"
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={h("searchRecords")}
                  />
                </label>
                {search && (
                  <Button
                    size="compact"
                    onClick={() => {
                      setSearch("");
                      searchInputRef.current?.focus();
                    }}
                  >
                    {t("rosterSearch.clear")}
                  </Button>
                )}
              </FilterToolbar>
              <p className="muted text-xs">{h("historyHelp")}</p>
            </div>
            <QueryFeedback
              hasData={tutees.data !== undefined}
              loading={rosterLoading}
              error={Boolean(
                tutees.error ??
                  identity.error ??
                  stats.error ??
                  permissions.error ??
                  courses.error,
              )}
              retrying={
                tutees.isFetching ||
                identity.isFetching ||
                stats.isFetching ||
                permissions.isFetching ||
                courses.isFetching
              }
              loadingTitle={h("loading")}
              errorTitle={
                tutees.error && h.has(tutees.error.message)
                  ? h(tutees.error.message)
                  : h("failed")
              }
              retryLabel={t("uiPatterns.retry")}
              onRetry={() => {
                void tutees.refetch();
                if (identity.error || !identity.data) void identity.refetch();
                if (stats.error || !stats.data) void stats.refetch();
                if (permissions.error || !permissions.data)
                  void permissions.refetch();
                if (courses.error || !courses.data) void courses.refetch();
                if (tutors.error) void tutors.refetch();
                if (pairings.error) void pairings.refetch();
                if (policy.error) void policy.refetch();
              }}
            />
            <p className="muted text-xs lg:hidden">{h("scrollHint")}</p>
          </section>
        )}
        {view === "tutees" && (
          <TuteesRosterTable
            rows={rows}
            sort={stableSort}
            statsById={stats.data}
            rosterLoading={rosterLoading}
            hasData={Boolean(tutees.data)}
            hasError={Boolean(tutees.error)}
            hasScopedRows={indexedScopedRows.length > 0}
            hasQuery={deferredSearch.trim().length > 0}
            rosterFilter={rosterFilter}
            canEditProfiles={canEditProfiles}
            readOnly={readOnly}
            isReviewBlocked={isReviewBlocked}
            onOpenDetails={setDetailsId}
            onEdit={setEditingId}
            onDelete={handleDeleteTutee}
            onClearFilters={handleClearTuteeFilters}
          />
        )}
      </SectionTabs>
    </div>
  );
}

type TuteeListRow = RouterOutputs["admin"]["tutees"][number];
const EMPTY_TUTEES: TuteeListRow[] = [];
type TuteePagePairingRow = RouterOutputs["admin"]["pairings"][number];
type TuteePageTutorRow = RouterOutputs["admin"]["tutors"][number];
type IndexedTuteeAssignment = {
  key: string;
  pairing: TuteePagePairingRow;
  tutor: TuteePageTutorRow | TuteePagePairingRow["tutor"] | undefined;
  tutee: TuteePagePairingRow["tutees"][number]["tutee"] | null;
  tuteeId: string | null;
  tuteeTerms: readonly string[];
  tutorTerms: readonly string[];
  extraTerms: readonly string[];
};

const TuteePairingsTable = memo(function TuteePairingsTable({
  ready,
  pairingRows,
  totalPairingRows,
  hasQuery,
  locale,
  onClearSearch,
}: {
  ready: boolean;
  pairingRows: readonly IndexedTuteeAssignment[];
  totalPairingRows: number;
  hasQuery: boolean;
  locale: string;
  onClearSearch: () => void;
}) {
  const t = useTranslations();
  const h = useTranslations("tuteeHistory");
  return (
    <section className="card">
      <SummaryTable
        sortable
        label={t("admin.tutees.viewTutors")}
        className="[&_tbody_td]:py-2.5"
      >
        <thead>
          <tr>
            <th>{t("admin.tutees.colTutee")}</th>
            <th>{t("admin.tutees.colSubject")}</th>
            <th>{t("admin.tutees.colTutor")}</th>
            <th>{t("admin.tutees.colDayTime")}</th>
            <th scope="col" className="table-actions-heading">
              {t("tablePatterns.actions")}
            </th>
          </tr>
        </thead>
        <tbody>
          {ready && pairingRows.length === 0 && (
            <tr>
              <td colSpan={5}>
                <StatePanel
                  kind="empty"
                  title={
                    hasQuery && totalPairingRows > 0
                      ? h("noSearchMatches")
                      : t("tablePatterns.records", { count: 0 })
                  }
                  action={
                    hasQuery ? (
                      <Button size="compact" onClick={onClearSearch}>
                        {t("userMultiFilters.clear")}
                      </Button>
                    ) : undefined
                  }
                />
              </td>
            </tr>
          )}
          {pairingRows.map((row) => {
            const p = row.pairing;
            const tutorName = row.tutor?.englishName ?? "—";
            const scheduleLabel = pairingScheduleText(
              p,
              t("scheduling.awaiting"),
              locale,
            );
            const timeSlotLabel = p.timeSlot?.label ?? t("admin.tutees.tbd");
            const confirmedRoom =
              p.scheduleConfirmed && p.room?.name ? p.room.name : null;
            const detailsTitle = row.tutee
              ? `${row.tutee.englishName} · ${p.subject}`
              : `${tutorName} · ${p.subject}`;
            return (
              <tr key={row.key}>
                <td
                  data-sort-value={row.tutee?.englishName ?? ""}
                  className="font-medium text-slate-900"
                >
                  {row.tutee ? (
                    <ParticipantName name={row.tutee.englishName} />
                  ) : (
                    <span className="font-normal text-slate-500">—</span>
                  )}
                </td>
                <td className="font-medium text-slate-800">{p.subject}</td>
                <td className="text-slate-700">{tutorName}</td>
                <td
                  data-sort-value={pairingScheduleSortValue(p)}
                  className="text-slate-600"
                >
                  {scheduleLabel}
                </td>
                <TableActions>
                  <TableDetails title={detailsTitle}>
                    <dl className="space-y-3">
                      {row.tutee && (
                        <div>
                          <dt className="muted">{t("admin.tutees.colTutee")}</dt>
                          <dd>
                            <ParticipantName name={row.tutee.englishName} />
                          </dd>
                        </div>
                      )}
                      <div>
                        <dt className="muted">{t("admin.tutees.colTutor")}</dt>
                        <dd>{tutorName}</dd>
                      </div>
                      <div>
                        <dt className="muted">
                          {t("admin.tutees.colSubject")}
                        </dt>
                        <dd>{p.subject}</dd>
                      </div>
                      <div>
                        <dt className="muted">
                          {t("admin.tutees.colDayTime")}
                        </dt>
                        <dd>{scheduleLabel}</dd>
                      </div>
                      <div>
                        <dt className="muted">
                          {t("admin.tutees.colTimeSlot")}
                        </dt>
                        <dd>{timeSlotLabel}</dd>
                      </div>
                      {confirmedRoom && (
                        <div>
                          <dt className="muted">
                            {t("admin.pairings.colRoom")}
                          </dt>
                          <dd>{confirmedRoom}</dd>
                        </div>
                      )}
                    </dl>
                  </TableDetails>
                </TableActions>
              </tr>
            );
          })}
        </tbody>
      </SummaryTable>
    </section>
  );
});

const TuteesRosterTable = memo(function TuteesRosterTable({
  rows,
  sort,
  statsById,
  rosterLoading,
  hasData,
  hasError,
  hasScopedRows,
  hasQuery,
  rosterFilter,
  canEditProfiles,
  readOnly,
  isReviewBlocked,
  onOpenDetails,
  onEdit,
  onDelete,
  onClearFilters,
}: {
  rows: readonly TuteeListRow[];
  sort: Sort;
  statsById: Record<string, TuteeStat> | undefined;
  rosterLoading: boolean;
  hasData: boolean;
  hasError: boolean;
  hasScopedRows: boolean;
  hasQuery: boolean;
  rosterFilter: TuteeRosterFilter;
  canEditProfiles: boolean;
  readOnly: boolean;
  isReviewBlocked: (key: string) => boolean;
  onOpenDetails: (id: string) => void;
  onEdit: (id: string) => void;
  onDelete: (row: TuteeListRow) => void;
  onClearFilters: () => void;
}) {
  const t = useTranslations();
  const h = useTranslations("tuteeHistory");
  const unnamed = t("participantNames.unnamed");
  return (
    <section className="card">
      <SummaryTable label={t("admin.tutees.viewTutees")}>
        <thead>
          <tr>
            <SortHeader sort={sort} sortKey="name">
              {t("admin.tutees.colName")}
            </SortHeader>
            <SortHeader sort={sort} sortKey="grade">
              {h("gradeClass")}
            </SortHeader>
            <SortHeader sort={sort} sortKey="courses">
              {t("admin.tutees.colCourses")}
            </SortHeader>
            <SortHeader sort={sort} sortKey="sessions">
              {t("admin.tutees.colSessions")}
            </SortHeader>
            <SortHeader sort={sort} sortKey="discipline">
              {t("admin.tutees.colDiscipline")}
            </SortHeader>
            <SortHeader sort={sort} sortKey="status">
              {t("admin.tutees.colStatus")}
            </SortHeader>
            <th scope="col" className="table-actions-heading">
              {t("tablePatterns.actions")}
            </th>
          </tr>
        </thead>
        <tbody aria-busy={rosterLoading}>
          {rows.map((t2) => (
            <tr key={t2.id}>
              <td className="max-w-52 min-w-40">
                <p className="font-medium [overflow-wrap:anywhere] text-slate-900">
                  <ParticipantName name={t2.englishName} />
                </p>
                {/* The display name already applies the program's additional-name setting. */}
                {(t2.owner ?? t2.user)?.username && (
                  <p className="muted text-xs" translate="no">
                    @{(t2.owner ?? t2.user)?.username}
                  </p>
                )}
              </td>
              <td className="min-w-40 text-slate-600">
                <TuteeAcademicCell row={t2} />
              </td>
              <td className="text-slate-600">
                {[t2.firstChoice, t2.secondChoice].filter(Boolean).length}
              </td>
              <StatsCells
                s={statsById?.[t2.id]}
                removalLabel={t("admin.tutees.removalBadge")}
              />
              {/* Status is read-only here — transitions follow the procedures: assignment on
                /admin/requests, removal & reinstatement on /admin/tutee-requests. */}
              <td>
                <div className="flex flex-wrap items-center gap-1.5">
                  <StatusBadge
                    status={t2.status}
                    label={t(`admin.tutees.status.${t2.status}`)}
                  />
                  {t2.isInvalid && <InvalidityBadge />}
                </div>
              </td>
              <TableActions>
                {/* One reader owns the presentation; private sections retain their own access boundary. */}
                <TableAction
                  aria-label={`${t("tablePatterns.details")}: ${participantNameLabel(t2.englishName, null, unnamed)}`}
                  aria-haspopup="dialog"
                  onClick={() => onOpenDetails(t2.id)}
                >
                  {t("tablePatterns.details")}
                </TableAction>
                {((statsById?.[t2.id]?.removalPending ?? false) ||
                  (statsById?.[t2.id]?.effectiveReds ?? 0) >= 1) && (
                  <Link href="/admin/discipline" className="table-action-link">
                    {t("admin.tutees.colDiscipline")}
                  </Link>
                )}
                {canEditProfiles && (
                  <TableAction onClick={() => onEdit(t2.id)}>
                    {t("accountProfile.editProfile")}
                  </TableAction>
                )}
                {!readOnly && (
                  <TableAction
                    variant="danger"
                    disabled={isReviewBlocked(t2.id)}
                    onClick={() => onDelete(t2)}
                  >
                    {t("admin.tutees.deleteBtn")}
                  </TableAction>
                )}
              </TableActions>
            </tr>
          ))}
          {rosterLoading && (
            <tr>
              <td colSpan={7}>
                <StatePanel kind="loading" title={h("loading")} />
              </td>
            </tr>
          )}
          {/* Failed reads, including refetches with an empty cache, do not prove the roster is empty. */}
          {hasData && !rosterLoading && !hasError && rows.length === 0 && (
            <tr>
              <td colSpan={7}>
                <StatePanel
                  kind="empty"
                  title={h(
                    hasScopedRows && hasQuery
                      ? "noSearchMatches"
                      : rosterFilter === "historical"
                        ? "emptyHistory"
                        : rosterFilter === "unverified"
                          ? "emptyUnverified"
                          : rosterFilter === "invalid"
                            ? "emptyInvalid"
                            : rosterFilter === "current"
                              ? "emptyCurrent"
                              : "emptyAll",
                  )}
                  action={
                    hasQuery || rosterFilter !== "current" ? (
                      <Button size="compact" onClick={onClearFilters}>
                        {t("userMultiFilters.clear")}
                      </Button>
                    ) : !readOnly ? (
                      <Link
                        href="/admin/requests"
                        className="btn-secondary btn-sm"
                      >
                        {t("admin.tutees.signupRequests")}
                      </Link>
                    ) : undefined
                  }
                />
              </td>
            </tr>
          )}
        </tbody>
      </SummaryTable>
    </section>
  );
});
