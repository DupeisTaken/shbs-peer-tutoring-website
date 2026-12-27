"use client";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
} from "~/app/_components/session-view-state";
import { useRosterSort } from "~/app/_components/roster-view-state";
import { viewSearch } from "~/lib/session-view-state";
import { Button } from "~/app/_components/ui/button";
import {
  FilterToolbar,
  InlineNotice,
  StatePanel,
} from "~/app/_components/ui/patterns";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { QueuedApprovalNotice } from "~/app/_components/queued-approval-notice";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import {
  ConfiguredPersonNameFields as PersonNameFields,
  hasPersonNameErrors,
  useNameFieldPresentation,
} from "~/app/_components/person-name-fields";
import { FieldError, useFormValidation } from "~/app/_components/ui/form-validation";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { isValidEmailAddress } from "~/lib/email-validation";
import { matchesPersonSearch } from "~/lib/person-search";
import { nameDraft } from "~/lib/person-name";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";

import { EmailDetails } from "~/app/_components/email-details";
import { AcademicDetails } from "~/app/_components/academic-profile";
import { TutorProfileEditor } from "~/app/_components/tutor-profile-editor";
import { TutorDetailsButton } from "~/app/_components/tutor-details";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import { CreationRiskDialog } from "~/app/_components/creation-risk-dialog";
import {
  useProfilePolicy,
  ProfilePolicyHint,
  ProfilePolicyError,
  OfferedGradeSelect,
} from "~/app/_components/profile-policy";
import { api } from "~/trpc/react";
import { SortHeader, compare } from "~/app/_components/sortable";
import { useReadOnly } from "~/app/_components/read-only";
import {
  SummaryTable,
  TableActions,
  TableAction,
} from "~/app/_components/ui/summary-table";
import { GRADUATED_GRADE } from "~/lib/academics";
import { EnrollmentGrade } from "~/app/_components/tutee-history";
import { isPastTutor, visibleTutors } from "~/lib/tutor-visibility";
import { PastTutorsToggle } from "~/app/_components/past-tutors-toggle";

const PROFILE_POLICY_ERROR_KEYS = new Set([
  "PROFILE_LATIN_NAME_REQUIRED",
  "PROFILE_NAME_FIELDS_REQUIRED",
  "PROFILE_LATIN_LEGAL_NAME_REQUIRED",
  "PROFILE_GRADE_NOT_OFFERED",
  "PROFILE_POLICY_CHANGED",
  "PROFILE_PROGRAM_YEAR_CHANGED",
  "PROFILE_NO_CURRENT_YEAR",
]);

export default function TutorsPage() {
  const t = useTranslations();
  const validationText = useTranslations("formValidation");
  const locale = useLocale();
  const policy = useProfilePolicy();
  const readOnly = useReadOnly();
  const identity = api.account.me.useQuery();
  const canEditProfiles =
    !readOnly &&
    !identity.error &&
    ["HEAD", "ADMIN", "COORDINATOR"].includes(identity.data?.role ?? "");
  // Translate a tutor status outside the row map, where `t` is shadowed by the row variable.
  const statusLabel = (s: string) => t(`admin.tutorStatus.${s}`);
  const utils = api.useUtils();
  const tutors = api.admin.tutors.useQuery();
  const denied = useSessionAccessDenied(tutors, identity);
  const [showPast, setShowPast] = useSessionViewState({
    id: "tutors-past-v1",
    initialState: false,
    parse: (value) => (typeof value === "boolean" ? value : undefined),
    enabled: !denied,
  });
  const [search, setSearch] = useSessionViewState({
    id: "tutors-search-v1",
    initialState: "",
    parse: viewSearch,
    enabled: !denied,
  });
  const [names, setNames] = useState(() => nameDraft());
  const nameFields = useNameFieldPresentation();
  const {
    formRef: createFormRef,
    attempted: createAttempted,
    markAttempted: markCreateAttempted,
    resetValidation: resetCreateValidation,
  } = useFormValidation<HTMLFormElement>();
  const [email, setEmail] = useState("");
  const [grade, setGrade] = useState("");
  const [reason, setReason] = useState("");
  // Draft values belong to the page, so dismissing the dialog does not discard them.
  const [createOpen, setCreateOpen] = useState(false);
  const [creationRiskOpen, setCreationRiskOpen] = useState(false);
  const [created, setCreated] = useState(false);
  const addTrigger = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const restoreCreateFocus = useRef(false);
  const createSubmittingRef = useRef(false);
  const createRefreshingRef = useRef(false);
  const [createRefreshing, setCreateRefreshing] = useState(false);
  const [createRefreshFailed, setCreateRefreshFailed] = useState(false);

  const sort = useRosterSort(
    "tutors-sort-v1",
    ["firstName", "lastName", "username", "email", "grade", "status"],
    "lastName",
    !denied,
  );
  useSessionPageScroll({
    id: "tutors-v1",
    scope: JSON.stringify([search, showPast, sort.key, sort.dir]),
    ready: !!tutors.data && !!identity.data,
    enabled: !denied,
  });

  const recoverCreateRefresh = async () => {
    if (createRefreshingRef.current) return;
    createRefreshingRef.current = true;
    setCreateRefreshing(true);
    try {
      await invalidateAndReport(utils.admin.tutors);
      setCreateRefreshFailed(false);
    } catch {
      setCreateRefreshFailed(true);
    } finally {
      createRefreshingRef.current = false;
      setCreateRefreshing(false);
    }
  };
  const create = api.admin.createTutor.useMutation({
    onSuccess: async () => {
      setNames(nameDraft());
      setEmail("");
      setGrade("");
      setReason("");
      resetCreateValidation();
      setCreateOpen(false);
      setCreated(true);
      restoreCreateFocus.current = true;
      try {
        await recoverCreateRefresh();
      } finally {
        createSubmittingRef.current = false;
      }
    },
    onError: () => {
      createSubmittingRef.current = false;
    },
    onSettled: () => {
      createSubmittingRef.current = false;
    },
  });
  const createApprovalId = queuedApprovalId(create.error);
  useEffect(() => {
    // Success can close the dialog while invalidation still keeps its trigger disabled.
    if (!createOpen && !create.isPending && restoreCreateFocus.current) {
      restoreCreateFocus.current = false;
      addTrigger.current?.focus();
    }
  }, [createOpen, create.isPending]);
  const closeCreate = () => {
    if (create.isPending) return;
    create.reset();
    resetCreateValidation();
    restoreCreateFocus.current = true;
    setCreateOpen(false);
  };
  const [editingId, setEditingId] = useState<string | null>(null);
  const editing = tutors.data?.find((row) => row.id === editingId);

  const rows = useMemo(() => {
    const data = visibleTutors(tutors.data ?? [], showPast).filter((row) =>
      matchesPersonSearch(row, search, [row.username, row.email]),
    );
    if (sort.dir === "none") return data;
    const dir = sort.dir === "asc" ? 1 : -1;
    const compareText = (a: string, b: string) => compare(a, b, locale);
    return [...data].sort((a, b) => {
      switch (sort.key) {
        case "firstName":
          return (
            compareText(
              a.firstName ?? a.englishName,
              b.firstName ?? b.englishName,
            ) * dir
          );
        case "username":
          return compareText(a.username ?? "", b.username ?? "") * dir;
        case "email":
          return compareText(a.email ?? "", b.email ?? "") * dir;
        case "grade":
          return (
            ((a.academic.gradeLevel ?? 0) - (b.academic.gradeLevel ?? 0)) * dir
          );
        case "status":
          return compareText(a.status, b.status) * dir;
        case "lastName":
        default:
          return (
            compareText(
              a.lastName ?? a.englishName,
              b.lastName ?? b.englishName,
            ) * dir
          );
      }
    });
  }, [locale, tutors.data, sort.key, sort.dir, showPast, search]);

  if (denied)
    return (
      <StatePanel
        kind="denied"
        title={t("managementRecovery.denied", {
          section: t("admin.tutors.title"),
        })}
      />
    );
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="page-title">{t("admin.tutors.title")}</h1>
        {!readOnly && (
          <button
            ref={addTrigger}
            type="button"
            className="btn-secondary min-h-11 lg:min-h-10"
            aria-haspopup="dialog"
            disabled={create.isPending}
            onClick={() => {
              if (create.isPending) return;
              create.reset();
              resetCreateValidation();
              setCreated(false);
              setCreationRiskOpen(true);
            }}
          >
            {t("admin.tutors.addTutor")}
          </button>
        )}
      </div>
      {created && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => setCreated(false)}
        >
          {t("admin.tutors.created")}
        </StatusToast>
      )}

      {/* A fresh warning owns each entry attempt; the page retains the draft. */}
      {!readOnly && creationRiskOpen && (
        <CreationRiskDialog
          kind="tutor"
          continueDisabled={create.isPending}
          onCancel={() => setCreationRiskOpen(false)}
          onContinue={() => {
            if (create.isPending) return false;
            create.reset();
            resetCreateValidation();
            setCreationRiskOpen(false);
            setCreateOpen(true);
          }}
        />
      )}
      {!readOnly && createOpen && (
        <ProfileDialog
          title={t("admin.tutors.addTutor")}
          size="wide"
          tone="warning"
          pending={create.isPending}
          onClose={closeCreate}
        >
          <div className="mb-5 space-y-2">
            <p className="muted text-sm">{t("admin.tutors.createDraftHint")}</p>
            <p className="muted text-sm">{t("admin.tutors.help")}</p>
            <ProfilePolicyHint />
            <ProfilePolicyHint field="legal" />
          </div>
          <form
            ref={createFormRef}
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              if (
                createSubmittingRef.current ||
                create.isPending ||
                createRefreshing ||
                !nameFields.ready
              )
                return;
              const emailTrimmed = email.trim();
              const emailInvalid =
                Boolean(emailTrimmed) && !isValidEmailAddress(emailTrimmed);
              const reasonTrimmed = reason.trim();
              if (
                hasPersonNameErrors(names, nameFields.states, {
                  showHidden: true,
                }) ||
                emailInvalid ||
                !reasonTrimmed
              ) {
                markCreateAttempted();
                return;
              }
              resetCreateValidation();
              createSubmittingRef.current = true;
              create.mutate({
                ...names,
                email: emailTrimmed || undefined,
                gradeLevel:
                  grade && grade !== GRADUATED_GRADE
                    ? Number(grade)
                    : undefined,
                academicallyGraduated: grade === GRADUATED_GRADE,
                reason: reasonTrimmed,
              });
            }}
          >
            <fieldset
              disabled={create.isPending}
              className="grid min-w-0 items-start gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]"
            >
              <legend className="sr-only">{t("admin.tutors.addTutor")}</legend>
              <div className="min-w-0">
                <PersonNameFields
                  onPolicyAvailabilityChange={nameFields.observe}
                  value={names}
                  onChange={setNames}
                  showValidation={createAttempted}
                  accountType="TUTOR"
                  management
                />
              </div>
              {/* Single-line controls live inside labels, never as stretchable peers
              of the multirow name block. Labels can wrap without sizing inputs. */}
              <div className="flex min-w-0 flex-col gap-4">
                {(() => {
                  const emailInvalid =
                    Boolean(email.trim()) && !isValidEmailAddress(email);
                  return (
                    <div className="min-w-0">
                      <label className="block min-w-0">
                        <span className="label">
                          {t("admin.tutors.colEmail")}
                          <FieldRequirement state="optional" />
                        </span>
                        <input
                          name="email"
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                          type="email"
                          autoComplete="email"
                          aria-invalid={
                            createAttempted && emailInvalid ? true : undefined
                          }
                          aria-describedby={
                            createAttempted && emailInvalid
                              ? "create-tutor-email-error"
                              : undefined
                          }
                          className="input min-h-11 w-full lg:min-h-10"
                        />
                      </label>
                      <FieldError id="create-tutor-email-error">
                        {createAttempted && emailInvalid
                          ? validationText("enterValidEmail")
                          : null}
                      </FieldError>
                    </div>
                  );
                })()}
                <label className="block min-w-0">
                  <span className="label">
                    {t("admin.tutors.colGrade")}
                    <FieldRequirement state="optional" />
                  </span>
                  <OfferedGradeSelect
                    value={grade}
                    onChange={setGrade}
                    offeredGrades={policy.offeredGrades}
                    includeGraduated
                  />
                </label>
                <div className="min-w-0">
                  <label className="block min-w-0">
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
                          ? "create-tutor-reason-error"
                          : undefined
                      }
                      onChange={(e) => setReason(e.target.value)}
                      className="input min-h-24 w-full"
                    />
                  </label>
                  <FieldError id="create-tutor-reason-error">
                    {createAttempted && !reason.trim()
                      ? validationText("enterReason")
                      : null}
                  </FieldError>
                </div>
                <button
                  className="btn-primary min-h-11 self-start lg:min-h-10"
                  disabled={create.isPending || !nameFields.ready}
                >
                  {t("admin.tutors.addTutor")}
                </button>
              </div>
            </fieldset>
            {createApprovalId ? (
              <div className="mt-4">
                <QueuedApprovalNotice approvalId={createApprovalId} />
              </div>
            ) : (
              create.error && (
                <p role="alert" className="mt-4 text-sm text-red-700">
                  {PROFILE_POLICY_ERROR_KEYS.has(create.error.message) ? (
                    <ProfilePolicyError message={create.error.message} />
                  ) : (
                    localizeAccountErrorOrFallback(
                      create.error.message,
                      locale,
                      formatClientError(create.error, (key) => t(key)),
                    )
                  )}
                </p>
              )
            )}
          </form>
        </ProfileDialog>
      )}
      <p className="muted text-xs">{t("admin.tutors.accountMovedNote")}</p>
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
      {/* Search refines the authorized roster scope; it never broadens historical visibility. */}
      <FilterToolbar
        label={t("rosterSearch.label")}
        summary={
          <span role="status">
            {t("rosterSearch.results", {
              count: rows.length,
              total: visibleTutors(tutors.data ?? [], showPast).length,
            })}
          </span>
        }
      >
        <label className="min-w-0 flex-1">
          <span className="label">{t("rosterSearch.label")}</span>
          <input
            ref={searchInputRef}
            type="search"
            className="input control-compact min-h-11 w-full lg:min-h-8 lg:py-1"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t("rosterSearch.placeholder")}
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
        <PastTutorsToggle showPast={showPast} onChange={setShowPast} />
      </FilterToolbar>

      {editing && canEditProfiles && (
        <TutorProfileEditor
          key={editing.id}
          row={editing}
          canApply={["HEAD", "ADMIN"].includes(identity.data?.role ?? "")}
          canEditUsername={["HEAD", "ADMIN"].includes(identity.data?.role ?? "")}
          onClose={() => setEditingId(null)}
        />
      )}
      {/* A failed refresh keeps cached rows available; only a cold load replaces the rows. */}
      <QueryFeedback
        hasData={tutors.data !== undefined}
        loading={tutors.data === undefined && !tutors.error}
        error={!!tutors.error}
        retrying={tutors.isFetching}
        loadingTitle={t("common.loading")}
        errorTitle={t("uiPatterns.loadFailed")}
        retryLabel={t("uiPatterns.retry")}
        onRetry={() => void tutors.refetch()}
      />
      {tutors.data && tutors.isFetching && !tutors.error && (
        <p role="status" className="muted text-sm">
          {t("common.loading")}
        </p>
      )}
      <div className="card">
        <SummaryTable label={t("admin.tutors.title")}>
          <thead>
            <tr>
              <SortHeader sort={sort} sortKey="firstName">
                {t("accountProfile.name")}
              </SortHeader>
              <SortHeader sort={sort} sortKey="grade">
                {t("academics.title")}
              </SortHeader>
              <SortHeader sort={sort} sortKey="status">
                {t("admin.tutors.colStatus")}
              </SortHeader>
              <th scope="col" className="table-actions-heading">
                {t("tablePatterns.actions")}
              </th>
            </tr>
          </thead>
          <tbody>
            {tutors.data && rows.length === 0 && (
              <tr>
                <td colSpan={4}>
                  <StatePanel
                    kind="empty"
                    title={
                      search.trim()
                        ? t("rosterSearch.noMatches")
                        : t("tablePatterns.records", { count: 0 })
                    }
                    action={
                      search.trim() ? (
                        <Button
                          size="compact"
                          onClick={() => {
                            setSearch("");
                            searchInputRef.current?.focus();
                          }}
                        >
                          {t("userMultiFilters.clear")}
                        </Button>
                      ) : !showPast && (tutors.data ?? []).length > 0 ? (
                        <Button
                          size="compact"
                          onClick={() => setShowPast(true)}
                        >
                          {t("tuteeHistory.showHistorical")}
                        </Button>
                      ) : !readOnly ? (
                        <Link
                          href="/admin/applications"
                          className="btn-secondary btn-sm"
                        >
                          {t("admin.nav.links.tutorApplications")}
                        </Link>
                      ) : undefined
                    }
                  />
                </td>
              </tr>
            )}
            {rows.map((row) => (
              <tr key={row.id}>
                <td className="max-w-60 min-w-40">
                  <p className="font-medium [overflow-wrap:anywhere] text-slate-900">
                    {row.englishName}
                  </p>
                  {row.username && (
                    <p className="muted mt-1 text-xs" translate="no">
                      @{row.username}
                    </p>
                  )}
                  {!row.user && (
                    <p className="muted mt-1 text-xs">
                      {t("tuteeHistory.noAccount")}
                    </p>
                  )}
                </td>
                <td className="min-w-52">
                  {/* Keep the roster concise; full details retain the reference year. */}
                  {isPastTutor(row.status) ? (
                    <EnrollmentGrade
                      grade={row.gradeLevel?.toString()}
                      graduated={row.academicallyGraduated}
                    />
                  ) : (
                    <AcademicDetails
                      academic={row.academic}
                      showSchoolYear={false}
                      compact
                    />
                  )}
                </td>
                {/* Keep translated status badges readable inside the scrolling roster. */}
                <td className="whitespace-nowrap">
                  <span
                    className={
                      row.status === "ACTIVE" ? "badge-green" : "badge-slate"
                    }
                  >
                    {statusLabel(row.status)}
                  </span>
                </td>
                <TableActions>
                  {/* Private details remain query-on-demand; viewers retain the public identity metadata. */}
                  {!readOnly && (
                    <TutorDetailsButton
                      tutorId={row.id}
                      name={row.englishName}
                    />
                  )}
                  {!readOnly && (row.user?.email ?? row.email) && (
                    <EmailDetails
                      email={row.user?.email ?? row.email}
                      name={row.englishName}
                      verifiedAt={row.user?.emailVerifiedAt}
                      userId={row.user?.id}
                      tutorId={row.id}
                      linked={!!row.user}
                      canSendSetup={!row.user || row.user.email === row.email}
                    />
                  )}
                  {canEditProfiles && (
                    <TableAction onClick={() => setEditingId(row.id)}>
                      {t("accountProfile.editProfile")}
                    </TableAction>
                  )}
                </TableActions>
              </tr>
            ))}
          </tbody>
        </SummaryTable>
      </div>
    </div>
  );
}
