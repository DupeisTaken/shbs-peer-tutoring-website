"use client";

import { useRef, useState, type ReactNode } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { api } from "~/trpc/react";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import {
  formatClientError,
  type ClientErrorLike,
} from "~/lib/client-error-message";
import { graduationYear } from "~/lib/period";
import { ALL_GRADES } from "~/lib/profile-policy";
import { useSafeLocale } from "./use-safe-locale";
import {
  useProfilePolicy,
  OfferedGradeSelect,
  ProfilePolicyError,
  ProfilePolicyLoadError,
} from "./profile-policy";
import { academicInput, type AcademicSummary } from "~/lib/academics";
import { useDialogBusy, useDialogPending } from "./ui/modal";
import { InlineNotice } from "./ui/patterns";
import {
  FieldError,
  useFormValidation,
} from "./ui/form-validation";
import { StatusToast } from "./ui/top-toast";
import { FieldRequirement } from "./field-requirement";

const PROFILE_POLICY_ERROR_KEYS = new Set([
  "PROFILE_LATIN_NAME_REQUIRED",
  "PROFILE_NAME_FIELDS_REQUIRED",
  "PROFILE_LATIN_LEGAL_NAME_REQUIRED",
  "PROFILE_GRADE_NOT_OFFERED",
  "PROFILE_POLICY_CHANGED",
  "PROFILE_PROGRAM_YEAR_CHANGED",
  "PROFILE_NO_CURRENT_YEAR",
]);

/** Grade and graduation share one reference year; participation never determines academics. */
export function AcademicDetails({
  academic,
  showSchoolYear = true,
  compact = false,
}: {
  academic?: AcademicSummary;
  showSchoolYear?: boolean;
  compact?: boolean;
}) {
  const t = useTranslations("academics");
  // Compact summaries show one warning; detail views preserve the original report.
  if (
    compact &&
    (!academic ||
      academic.status === "UNKNOWN" ||
      (academic.status === "REPORTED" && academic.needsConfirmation))
  ) {
    return (
      <div className="text-sm leading-5">
        <p className="badge-amber">{t("rosterNeedsConfirmation")}</p>
      </div>
    );
  }
  return (
    <div className="space-y-1 text-sm">
      <p className="font-medium text-slate-900">
        {academic?.status === "NOT_APPLICABLE"
          ? t("notApplicable")
          : academic?.status === "GRADUATED"
            ? t("graduated")
            : academic?.status === "REPORTED" && academic.gradeLevel !== null
              ? t("gradeValue", { grade: academic.gradeLevel })
              : t("unknown")}
      </p>
      {academic?.rawGrade && academic.status === "UNKNOWN" && (
        <p className="break-words text-slate-600">
          {t("original", { value: academic.rawGrade })}
        </p>
      )}
      {showSchoolYear && academic?.schoolYear && (
        <p className="text-slate-600">
          {t("reference", { year: academic.schoolYear })}
        </p>
      )}
      {academic?.status !== "GRADUATED" && (
        <p className="text-slate-600">
          {academic?.expectedGraduationYear != null
            ? t("graduationValue", {
                year: String(academic.expectedGraduationYear),
              })
            : t("graduationUnknown")}
        </p>
      )}
      {academic?.needsConfirmation && (
        <p className="font-medium text-amber-800">{t("needsConfirmation")}</p>
      )}
    </div>
  );
}

type AcademicSnapshot = {
  academic: AcademicSummary;
  profileVersion: number;
  currentSchoolYear: string | null;
  offeredGrades?: number[];
};
type AcademicDraft = Parameters<
  ReturnType<typeof api.account.updateAcademics.useMutation>["mutate"]
>[0];

/** A draft owns its original version until saved or deliberately reloaded. Background refetches
 * cannot silently overwrite typed values or turn an old draft into an authorized fresh write. */
export function AcademicForm({
  snapshot,
  pending,
  disabled = false,
  canApply = true,
  requireReason = false,
  error,
  errorIsConflict = false,
  onDismissError,
  onSave,
  onCancel,
}: {
  snapshot: AcademicSnapshot;
  pending: boolean;
  disabled?: boolean;
  canApply?: boolean;
  requireReason?: boolean;
  error?: string;
  errorIsConflict?: boolean;
  onDismissError?: () => void;
  onSave: (draft: AcademicDraft) => void;
  onCancel: () => void;
}) {
  const t = useTranslations("academics");
  const approvals = useTranslations("approvals");
  const validationText = useTranslations("formValidation");
  const { containerRef, attempted, markAttempted } =
    useFormValidation<HTMLFormElement>();
  const dialogBusy = useDialogBusy();
  const busy = pending || dialogBusy || disabled;
  const [status, setStatus] = useState(snapshot.academic.status);
  const [grade, setGrade] = useState(
    snapshot.academic.gradeLevel?.toString() ?? "",
  );
  const [rawGrade, setRawGrade] = useState(snapshot.academic.rawGrade ?? "");
  // Capture the program year with this draft; a rollover requires explicit review before retrying.
  const [schoolYear] = useState(snapshot.currentSchoolYear);
  const offeredGrades = snapshot.offeredGrades ?? ALL_GRADES;
  const [reason, setReason] = useState("");
  const [expectedProfileVersion] = useState(snapshot.profileVersion);
  const draft: AcademicDraft = {
    status,
    gradeLevel: status === "REPORTED" && grade ? Number(grade) : null,
    rawGrade: status === "UNKNOWN" ? rawGrade.trim() || null : null,
    schoolYear: status === "REPORTED" ? schoolYear : null,
    expectedSchoolYear: schoolYear,
    reason: reason.trim() || undefined,
    expectedProfileVersion,
  };
  const gradeInvalid =
    status === "REPORTED" &&
    (!grade || !offeredGrades.includes(Number(grade)));
  const reasonInvalid = requireReason && !reason.trim();
  const yearMissing = status === "REPORTED" && !schoolYear;
  const valid =
    academicInput.safeParse(draft).success &&
    (status !== "REPORTED" ||
      (!!schoolYear && offeredGrades.includes(Number(grade)))) &&
    (!requireReason || reason.trim().length > 0);
  const graduation =
    status === "REPORTED" &&
    schoolYear &&
    grade &&
    offeredGrades.includes(Number(grade))
      ? graduationYear(Number(grade), schoolYear)
      : null;
  return (
    <form
      ref={containerRef}
      noValidate
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || yearMissing) return;
        if (!valid) {
          markAttempted();
          return;
        }
        onSave(draft);
      }}
    >
      {/* Keep the clipped absolute legend inside this form's scroll boundary. */}
      <fieldset disabled={busy} aria-busy={busy} className="relative space-y-4">
        <legend className="sr-only">{t("edit")}</legend>
        <label className="block">
          <span className="label">{t("status")}</span>
          <select
            className="select min-h-11 w-full lg:min-h-10"
            value={status}
            onChange={(event) =>
              setStatus(event.target.value as AcademicSummary["status"])
            }
          >
            <option value="REPORTED">{t("reported")}</option>
            <option value="UNKNOWN">{t("unknown")}</option>
            <option value="GRADUATED">{t("graduated")}</option>
            <option value="NOT_APPLICABLE">{t("notApplicable")}</option>
          </select>
        </label>
        {status === "REPORTED" && (
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="block">
                <span className="label">{t("grade")}</span>
                <OfferedGradeSelect
                  required
                  invalid={attempted && gradeInvalid}
                  describedBy={
                    attempted && gradeInvalid ? "academic-grade-error" : undefined
                  }
                  value={grade}
                  onChange={setGrade}
                  offeredGrades={offeredGrades}
                />
              </label>
              <FieldError id="academic-grade-error">
                {attempted && gradeInvalid
                  ? validationText("selectGrade")
                  : null}
              </FieldError>
            </div>
            <div className="space-y-1">
              <p className="label">{t("schoolYear")}</p>
              <p className="text-sm text-slate-700">
                {schoolYear
                  ? t("autoYear", { year: schoolYear })
                  : t("noCurrentYear")}
              </p>
              <p className="text-sm font-medium text-slate-700">
                {graduation
                  ? t("graduationValue", { year: String(graduation) })
                  : t("graduationUnknown")}
              </p>
            </div>
          </div>
        )}
        {status === "UNKNOWN" && (
          <label className="block">
            <span className="label">{t("rawGrade")}</span>
            <input
              className="input min-h-11 w-full lg:min-h-10"
              value={rawGrade}
              maxLength={200}
              onChange={(event) => setRawGrade(event.target.value)}
            />
            <span className="muted mt-1 block text-xs">{t("rawHelp")}</span>
          </label>
        )}
        <div>
          <label className="block">
            <span className="label">
              {t("reason")}
              {requireReason && <FieldRequirement state="required" />}
            </span>
            <textarea
              className="textarea w-full"
              rows={2}
              required={requireReason}
              aria-invalid={attempted && reasonInvalid ? true : undefined}
              aria-describedby={
                attempted && reasonInvalid ? "academic-reason-error" : undefined
              }
              value={reason}
              maxLength={500}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          <FieldError id="academic-reason-error">
            {attempted && reasonInvalid ? validationText("enterReason") : null}
          </FieldError>
        </div>
        {!requireReason && <p className="muted text-sm">{t("confirmHelp")}</p>}
        <div className="flex flex-wrap gap-2">
          <button
            type="submit"
            className="btn-primary min-h-11 lg:min-h-10"
            disabled={busy || yearMissing}
          >
            {pending
              ? t("saving")
              : canApply
                ? t("confirm")
                : approvals("requestAdmin")}
          </button>
          <button
            type="button"
            className="btn-secondary min-h-11 lg:min-h-10"
            disabled={busy}
            onClick={() => {
              if (!busy) onCancel();
            }}
          >
            {t("cancel")}
          </button>
        </div>
      </fieldset>
      {error && (
        <StatusToast
          key={error}
          tone="error"
          announcement="alert"
          autoDismiss={!errorIsConflict}
          onDismiss={errorIsConflict ? undefined : onDismissError}
        >
          <ProfilePolicyError message={error} />
        </StatusToast>
      )}
    </form>
  );
}

export function AcademicPanel({
  userId,
  canApply = true,
  actions,
  onSaved,
  skipRosterInvalidation,
}: {
  userId?: string;
  canApply?: boolean;
  /** The account owner may compose related actions without changing staff editors. */
  actions?: ReactNode;
  onSaved?: () => void | Promise<unknown>;
  /** When a parent editor owns fetching its own roster after `onSaved`, skip
   * invalidating that specific roster here to avoid a duplicate network fetch. */
  skipRosterInvalidation?: "tutees" | "tutors";
}) {
  const t = useTranslations("academics");
  const ui = useTranslations("uiPatterns");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const localizeError = (err: ClientErrorLike) =>
    localizeAccountErrorOrFallback(
      err?.message,
      locale,
      formatClientError(err, (key) =>
        errorRecovery(key.replace(/^errorRecovery\./, "")),
      ),
    );
  const format = useFormatter();
  const utils = api.useUtils();
  const router = useRouter();
  const policy = useProfilePolicy();
  const self = api.account.me.useQuery(undefined, { enabled: !userId });
  const staff = api.admin.accountAcademics.useQuery(
    { userId: userId ?? "" },
    { enabled: !!userId },
  );
  const [showHistory, setShowHistory] = useState(false);
  const selfHistory = api.account.academicHistory.useQuery(undefined, {
    enabled: !userId && showHistory,
  });
  const data = userId ? staff.data : self.data;
  const history = userId ? staff.data?.history : selfHistory.data;
  const [snapshot, setSnapshot] = useState<AcademicSnapshot | null>(null);
  const [saved, setSaved] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reloadFailed, setReloadFailed] = useState(false);
  // Own refs exclude a second submit/reload before mutation state reaches a render.
  const submitting = useRef(false);
  const reloadPending = useRef(false);
  const settled = () => {
    submitting.current = false;
  };
  const refresh = async () => {
    // These records also appear in rosters, workspaces and server-rendered headers.
    await Promise.all([
      utils.account.me.invalidate(),
      utils.account.academicHistory.invalidate(),
      utils.admin.accountAcademics.invalidate(),
      utils.admin.accounts.invalidate(),
      utils.admin.accountDetails?.invalidate(),
      ...(skipRosterInvalidation === "tutors"
        ? []
        : [utils.admin.tutors.invalidate()]),
      ...(skipRosterInvalidation === "tutees"
        ? []
        : [utils.admin.tutees.invalidate()]),
      utils.tuteeHistory.invalidate(),
      utils.tutor.me.invalidate(),
      utils.tutor.myProfile.invalidate(),
      utils.tutorDetails.invalidate(),
      ...(onSaved ? [Promise.resolve().then(() => onSaved())] : []),
    ]);
    setSnapshot(null);
    setSaved(true);
    router.refresh();
  };
  const ownSave = api.account.updateAcademics.useMutation({
    onSuccess: refresh,
    onSettled: settled,
  });
  const staffSave = api.admin.updateAccountAcademics.useMutation({
    onSuccess: refresh,
    onSettled: settled,
  });
  const mutation = userId ? staffSave : ownSave;
  // The panel outlives its editable snapshot, so registration covers the whole
  // write and awaited refresh, plus both required explicit Reload reads.
  // Never register the inherited dialog busy state.
  const pending = useDialogPending(mutation.isPending || reloading);
  const query = userId ? staff : self;
  const beginEdit = () => {
    if (pending || submitting.current || reloadPending.current) return;
    if (data && policy.data) {
      mutation.reset();
      setReloadFailed(false);
      setSaved(false);
      setSnapshot({
        academic: data.academic,
        // Always pair academic fields with the exact version from the same query read.
        profileVersion: data.profileVersion,
        currentSchoolYear: policy.currentSchoolYear,
        offeredGrades: policy.offeredGrades,
      });
    }
  };
  const editAction =
    !snapshot && data ? (
      <button
        type="button"
        className="btn-secondary min-h-11 lg:min-h-10"
        disabled={!policy.data || pending}
        onClick={beginEdit}
      >
        {t(data.academic.needsConfirmation ? "review" : "edit")}
      </button>
    ) : null;
  return (
    <section
      id="academic-details"
      className="card scroll-mt-24 space-y-3.5 p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="section-title">{t("title")}</h2>
          {!userId && (
            <p className="muted mt-1 max-w-prose text-sm">{t("help")}</p>
          )}
        </div>
        {!actions && editAction}
      </div>
      {userId && (
        <InlineNotice tone="warning">
          {t("staffOverrideNotice")}
        </InlineNotice>
      )}
      {actions && (
        <div className="flex flex-wrap items-center gap-3">
          {editAction}
          {actions}
        </div>
      )}
      <ProfilePolicyLoadError
        error={policy.error}
        onRetry={() => void policy.refetch()}
      />
      {(query.isLoading || policy.isLoading) && (
        <p role="status" className="muted text-sm">
          {t("loading")}
        </p>
      )}
      {query.error && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <button
              type="button"
              className="btn-secondary control-compact"
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
            >
              {ui("retry")}
            </button>
          }
        >
          <p>{localizeError(query.error)}</p>
        </InlineNotice>
      )}
      {snapshot ? (
        <AcademicForm
          snapshot={snapshot}
          pending={mutation.isPending}
          canApply={canApply}
          requireReason={!!userId}
          disabled={reloading}
          error={
            mutation.error?.data?.approvalId
              ? undefined
              : mutation.error?.data?.code === "CONFLICT" &&
                  !PROFILE_POLICY_ERROR_KEYS.has(mutation.error.message)
                ? t("conflict")
                : PROFILE_POLICY_ERROR_KEYS.has(mutation.error?.message ?? "")
                  ? mutation.error?.message
                  : mutation.error
                    ? localizeError(mutation.error)
                    : undefined
          }
          errorIsConflict={mutation.error?.data?.code === "CONFLICT"}
          onDismissError={() => mutation.reset?.()}
          onSave={(draft) => {
            if (pending || submitting.current || reloadPending.current) return;
            submitting.current = true;
            if (userId) staffSave.mutate({ ...draft, userId });
            else ownSave.mutate(draft);
          }}
          onCancel={() => {
            if (pending || submitting.current || reloadPending.current) return;
            setSnapshot(null);
            mutation.reset();
            setReloadFailed(false);
          }}
        />
      ) : (
        data && <AcademicDetails academic={data.academic} />
      )}
      {snapshot && mutation.error?.data?.code === "CONFLICT" && (
        <button
          type="button"
          className="btn-secondary min-h-11 lg:min-h-10"
          disabled={pending}
          onClick={async () => {
            if (pending || submitting.current || reloadPending.current) return;
            // Reload is explicit because it discards the conflicting academic draft only.
            reloadPending.current = true;
            setReloading(true);
            setReloadFailed(false);
            try {
              // Failed refetches can retain cached data. Both reads must report
              // success before discarding the draft; wait for both even if one throws.
              const [academicRead, policyRead] = await Promise.allSettled([
                (async () => query.refetch())(),
                (async () => policy.refetch())(),
              ]);
              if (
                academicRead.status === "fulfilled" &&
                policyRead.status === "fulfilled" &&
                academicRead.value.isSuccess &&
                policyRead.value.isSuccess &&
                academicRead.value.data &&
                policyRead.value.data
              ) {
                setSnapshot(null);
                mutation.reset();
              } else {
                setReloadFailed(true);
              }
            } catch {
              setReloadFailed(true);
            } finally {
              reloadPending.current = false;
              setReloading(false);
            }
          }}
        >
          {t("reload")}
        </button>
      )}
      {snapshot && reloadFailed && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => setReloadFailed(false)}
        >
          {t("reloadFailed")}
        </StatusToast>
      )}
      {saved && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => setSaved(false)}
        >
          {t("saved")}
        </StatusToast>
      )}
      {mutation.error?.data?.approvalId && (
        <StatusToast
          tone="warning"
          announcement="status"
          onDismiss={() => mutation.reset?.()}
        >
          {t("requested")}
        </StatusToast>
      )}
      {data?.academic.confirmedAt && (
        <p className="muted text-xs">
          {t("confirmed", {
            date: format.dateTime(new Date(data.academic.confirmedAt), {
              dateStyle: "medium",
            }),
          })}
        </p>
      )}
      <details
        className="border-t border-slate-100 pt-3"
        onToggle={(event) => setShowHistory(event.currentTarget.open)}
      >
        <summary className="min-h-11 cursor-pointer py-2 text-sm font-medium text-slate-700 lg:min-h-8">
          {t("history")}
        </summary>
        {showHistory && (
          <div className="mt-2 space-y-3">
            {selfHistory.isFetching && !userId && (
              <p role="status" className="muted text-sm">
                {t("loading")}
              </p>
            )}
            {selfHistory.error && !userId && (
              <InlineNotice
                tone="error"
                announcement="alert"
                action={
                  <button
                    type="button"
                    className="btn-secondary control-compact"
                    disabled={selfHistory.isFetching}
                    onClick={() => void selfHistory.refetch()}
                  >
                    {ui("retry")}
                  </button>
                }
              >
                <p>{localizeError(selfHistory.error)}</p>
              </InlineNotice>
            )}
            {history?.length === 0 && (
              <p className="muted text-sm">{t("noHistory")}</p>
            )}
            {history?.map((item) => (
              <div
                key={item.id}
                className="border-l-2 border-slate-200 pl-3 text-sm"
              >
                <p className="font-medium">
                  {item.status === "REPORTED" && item.gradeLevel !== null
                    ? t("gradeValue", { grade: item.gradeLevel })
                    : t(
                        item.status === "NOT_APPLICABLE"
                          ? "notApplicable"
                          : item.status === "GRADUATED"
                            ? "graduated"
                            : "unknown",
                      )}
                  {item.schoolYear ? ` · ${item.schoolYear}` : ""}
                </p>
                <p className="muted">
                  {format.dateTime(new Date(item.confirmedAt), {
                    dateStyle: "medium",
                  })}{" "}
                  ·{" "}
                  {t(
                    item.source === "STAFF"
                      ? "staffSource"
                      : item.source === "SELF_SERVICE"
                        ? "selfSource"
                        : "intakeSource",
                  )}
                </p>
                {item.rawGrade && (
                  <p className="break-words">
                    {t("original", { value: item.rawGrade })}
                  </p>
                )}
                {item.reason && (
                  <p className="break-words text-slate-600">{item.reason}</p>
                )}
              </div>
            ))}
          </div>
        )}
      </details>
    </section>
  );
}
