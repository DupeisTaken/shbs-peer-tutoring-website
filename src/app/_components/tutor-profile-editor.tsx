"use client";
import { useProfileReloadFocus } from "./use-profile-reload-focus";
import { ProfileEditSection } from "./profile-edit-section";
import { Button } from "./ui/button";
import { FieldError, focusFirstInvalid } from "./ui/form-validation";
import { isValidEmailAddress } from "~/lib/email-validation";
import {
  ConfiguredPersonNameFields as PersonNameFields,
  hasPersonNameErrors,
  useNameFieldPresentation,
} from "~/app/_components/person-name-fields";
import {
  nameDraft,
  personNameEdit,
  unsplitLegacyName,
} from "~/lib/person-name";
import {
  invalidateAndReport,
  refreshAndRead,
  resolveTrpcQueryKey,
} from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";

import { useTranslations } from "next-intl";
import { QueryClientContext } from "@tanstack/react-query";
import { api, type RouterOutputs } from "~/trpc/react";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import { AcademicPanel } from "./academic-profile";
import { InlineNotice } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { AcademicError } from "./academic-error";
import {
  useProfilePolicy,
  ProfilePolicyHint,
  OfferedGradeSelect,
} from "./profile-policy";
import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { useDialogPending } from "./ui/modal";
import { useActionReview } from "./ui/action-review";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { GRADUATED_GRADE } from "~/lib/academics";
import { TutorHistorySection } from "./tutor-history-link";
import { isHistoricalTutor } from "~/lib/historical-academics";
import { useSafeLocale } from "./use-safe-locale";
import {
  localizeClientError,
  type LocalizableClientError,
} from "~/lib/account-error-message";

/** One deliberate save avoids racing field-by-field corrections of the same person. */
export function TutorProfileEditor({
  row,
  onClose,
  canEditUsername = false,
  canApply = true,
}: {
  row: RouterOutputs["admin"]["tutors"][number];
  onClose: () => void;
  canEditUsername?: boolean;
  canApply?: boolean;
}) {
  const t = useTranslations();
  return (
    <ProfileDialog
      title={t("accountProfile.editProfile")}
      tone="warning"
      onClose={onClose}
    >
      <TutorProfileForm row={row} canEditUsername={canEditUsername} canApply={canApply} />
    </ProfileDialog>
  );
}

/** Keep this independent form inside the dialog's pending context. */
function TutorProfileForm({
  row: initialRow,
  canEditUsername = false,
  canApply = true,
}: Omit<ComponentProps<typeof TutorProfileEditor>, "onClose">) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const emailErrorId = useId();
  const [row, setRow] = useState(initialRow);
  // Independent editors keep their original lifetime and version ownership.
  const [siblingRow] = useState(initialRow);
  const [draftKey, setDraftKey] = useState(0);
  const [reloading, setReloading] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const reloadFocus = useProfileReloadFocus(formRef, reloading);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const reloadPending = useRef(false);
  const [saved, setSaved] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const committed = useRef(false);
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState(row.updatedAt);
  const [names, setNames] = useState(() => nameDraft(row));
  const nameFields = useNameFieldPresentation();
  const [validationAttempted, setValidationAttempted] = useState(false);
  const [originalNames, setOriginalNames] = useState(() => nameDraft(row));
  const [legacyName, setLegacyName] = useState(unsplitLegacyName(row));
  const identity = personNameEdit(names, originalNames, legacyName);
  const policy = useProfilePolicy();
  const [grade, setGrade] = useState(
    row.academicallyGraduated
      ? GRADUATED_GRADE
      : (row.gradeLevel?.toString() ?? ""),
  );
  const [email, setEmail] = useState(row.user?.email ?? row.email ?? "");
  const [status, setStatus] = useState(row.status);
  const emailInvalid =
    !row.user && Boolean(email.trim()) && !isValidEmailAddress(email);
  const utils = api.useUtils();
  const review = useActionReview();
  // Guard the interval before mutation state renders, so one request owns this draft.
  const submitting = useRef(false);
  const reviewOwned = useRef(false);
  const mountedRef = useRef(true);
  const editGenerationRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const applySnapshot = (latest: typeof row) => {
    editGenerationRef.current += 1;
    setRow(latest);
    setExpectedUpdatedAt(latest.updatedAt);
    setEmail(latest.user?.email ?? latest.email ?? "");
    setNames(nameDraft(latest));
    setOriginalNames(nameDraft(latest));
    setLegacyName(unsplitLegacyName(latest));
    setGrade(
      latest.academicallyGraduated
        ? GRADUATED_GRADE
        : (latest.gradeLevel?.toString() ?? ""),
    );
    setStatus(latest.status);
    // Only primary uncontrolled fields remount; sibling drafts retain their lifetime.
    setDraftKey((key) => key + 1);
    setValidationAttempted(false);
  };
  /** A committed write is never replayed: recovery reads and replaces only this form. */
  const queryClient = useContext(QueryClientContext);
  const refreshProfile = async (afterSave = true) => {
    reloadPending.current = true;
    setReloading(true);
    setReloadError(null);
    try {
      const tutorsQueryKey = resolveTrpcQueryKey(api.admin.tutors, undefined);
      if (afterSave) {
        // Settle sibling invalidations (and any distinct `admin.tutors` input variants,
        // excluding the exact key fetched below to prevent double-fetching) before
        // adopting the fresh row so failed invalidations never fire a premature fetch.
        await settleRefreshes([
          () =>
            invalidateAndReport(
              utils.admin.tutors,
              tutorsQueryKey ? { excludeKey: tutorsQueryKey } : undefined,
            ),
          () => invalidateAndReport(utils.admin.tutees),
          () => invalidateAndReport(utils.admin.accounts),
          ...(utils.admin?.accountAcademics
            ? [() => invalidateAndReport(utils.admin.accountAcademics)]
            : []),
        ]);
      }
      // Account mirrors may advance the fence after the initial roster write.
      const rows = await refreshAndRead(utils.admin.tutors, undefined, [], {
        queryClient,
        queryKey: tutorsQueryKey,
      });
      const latest = rows.find((item) => item.id === row.id);
      if (!latest) throw new Error(t("uiPatterns.loadFailed"));
      applySnapshot(latest);
      setRefreshFailed(false);
      setNeedsRefresh(false);
      committed.current = false;
      return true;
    } catch (error) {
      if (afterSave) setRefreshFailed(true);
      setReloadError(
        localizeClientError(
          error as LocalizableClientError,
          locale,
          t("uiPatterns.loadFailed"),
        ),
      );
      return false;
    } finally {
      reloadPending.current = false;
      setReloading(false);
    }
  };
  const save = api.admin.updateTutor.useMutation({
    onSettled: () => {
      if (!reviewOwned.current) submitting.current = false;
    },
    onSuccess: async () => {
      if (reviewOwned.current) return;
      // Preserve sibling outcomes; only deliberate Close dismisses the editor.
      committed.current = true;
      setSaved(true);
      setNeedsRefresh(true);
      await refreshProfile(true);
    },
  });
  const busy = useDialogPending(save.isPending || review.busy);
  const isTutorFormClean = () => {
    const namesClean =
      names.firstName === originalNames.firstName &&
      names.lastName === originalNames.lastName &&
      names.preferredName === originalNames.preferredName &&
      names.alternativeNames === originalNames.alternativeNames;
    const initialGrade = row.academicallyGraduated
      ? GRADUATED_GRADE
      : (row.gradeLevel?.toString() ?? "");
    if (
      !namesClean ||
      grade !== initialGrade ||
      email !== (row.user?.email ?? row.email ?? "") ||
      status !== row.status
    )
      return false;
    if (!formRef.current) return true;
    // Read DOM control values directly rather than `new FormData(form)` because
    // HTML FormData omits disabled controls while AcademicPanel's dialog busy
    // state disables the sibling profile fieldset during `onSuccess`.
    const form = formRef.current;
    const str = (key: string) => {
      const control = form.elements.namedItem(key);
      if (
        control instanceof HTMLInputElement ||
        control instanceof HTMLTextAreaElement ||
        control instanceof HTMLSelectElement
      ) {
        return control.value;
      }
      return "";
    };
    if (!row.user && str("username") !== (row.username ?? "")) return false;
    if (str("status") !== row.status) return false;
    return true;
  };
  const liveSyncRef = useRef({
    rowId: row.id,
    expectedUpdatedAt,
    // Track independent profile-save/review activity rather than dialog-wide `busy`,
    // which stays true while AcademicPanel awaits `onSaved` inside its own `onSuccess`.
    profileBusy: save.isPending || review.busy,
    needsRefresh,
    hasSaveError: Boolean(save.error),
    isFormClean: isTutorFormClean,
  });
  useLayoutEffect(() => {
    liveSyncRef.current = {
      rowId: row.id,
      expectedUpdatedAt,
      profileBusy: save.isPending || review.busy,
      needsRefresh,
      hasSaveError: Boolean(save.error),
      isFormClean: isTutorFormClean,
    };
  });
  const syncAfterAcademicSave = async () => {
    const before = liveSyncRef.current;
    if (
      before.profileBusy ||
      submitting.current ||
      committed.current ||
      reloadPending.current ||
      before.needsRefresh ||
      before.hasSaveError ||
      !before.isFormClean() ||
      !utils.admin?.tutors?.fetch
    ) {
      // AcademicPanel skipped duplicate tutors invalidation because we own it here;
      // when adopting into this form is skipped, still await the roster invalidation once.
      await utils.admin?.tutors?.invalidate?.();
      return;
    }
    const generationBeforeFetch = editGenerationRef.current;
    try {
      const rows = await refreshAndRead(utils.admin.tutors, undefined, [], {
        queryClient,
        queryKey: resolveTrpcQueryKey(api.admin.tutors, undefined),
      });
      if (!mountedRef.current) return;
      const after = liveSyncRef.current;
      const latest = rows.find((item) => item.id === after.rowId);
      if (
        !latest ||
        latest.updatedAt.getTime() < after.expectedUpdatedAt.getTime() ||
        after.profileBusy ||
        after.needsRefresh ||
        after.hasSaveError ||
        submitting.current ||
        committed.current ||
        reloadPending.current ||
        editGenerationRef.current !== generationBeforeFetch ||
        !after.isFormClean()
      )
        return;
      // Atomically adopt both controlled fields, uncontrolled inputs (draftKey), and fence.
      applySnapshot(latest);
    } catch {
      // Background sync is best-effort; explicit Reload on CONFLICT remains available.
    }
  };
  return (
    <>
      <div className="mb-4">
        <InlineNotice tone="warning">
          {t("admin.interventions.staffProfileNotice")}
        </InlineNotice>
      </div>
      <form
        ref={formRef}
        key={draftKey}
        noValidate
        onInputCapture={() => {
          editGenerationRef.current += 1;
        }}
        onChangeCapture={() => {
          editGenerationRef.current += 1;
          if (!committed.current) setSaved(false);
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (
            !nameFields.ready ||
            busy ||
            submitting.current ||
            committed.current ||
            reloadPending.current
          )
            return;
          if (
            hasPersonNameErrors(names, nameFields.states, {
              originalValue: originalNames,
              legacyName,
              showHidden: true,
            }) ||
            emailInvalid
          ) {
            setValidationAttempted(true);
            requestAnimationFrame(() => focusFirstInvalid(formRef.current));
            return;
          }
          setValidationAttempted(false);
          const data = new FormData(event.currentTarget);
          const value = (key: string) => {
            const field = data.get(key);
            return typeof field === "string" ? field.trim() : "";
          };
          const nextStatus = value("status") as typeof row.status;
          const payload = {
            id: row.id,
            expectedUpdatedAt,
            ...identity.fields,
            email: value("email") || null,
            // Unlinked handles still share the login namespace and Admin/Head authority.
            ...(!row.user &&
            canEditUsername &&
            value("username") !== (row.username ?? "")
              ? { username: value("username") }
              : {}),
            ...(row.user || row.historicalGrade
              ? {}
              : {
                  gradeLevel:
                    value("grade") && value("grade") !== GRADUATED_GRADE
                      ? Number(value("grade"))
                      : null,
                  academicallyGraduated: value("grade") === GRADUATED_GRADE,
                }),
            status: nextStatus,
          };

          if (status !== row.status) {
            review.open({
              key: `tutor-status:${row.id}:${expectedUpdatedAt.toISOString()}:${nextStatus}`,
              title: t("admin.interventions.confirmSaveProfileTitle"),
              description: t("admin.interventions.confirmSaveProfile"),
              confirmLabel: canApply
                ? t("accountProfile.save")
                : t("approvals.requestAdmin"),
              confirmVariant: "primary",
              tone: "warning",
              confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
              reason: {
                label: t("actionReview.reasonLabel"),
                placeholder: t("actionReview.reasonPlaceholder"),
                required: true,
              },
              commit: async (reason) => {
                reviewOwned.current = true;
                submitting.current = true;
                try {
                  return await save.mutateAsync({ ...payload, reason });
                } finally {
                  reviewOwned.current = false;
                  submitting.current = false;
                }
              },
              refresh: async () => {
                committed.current = true;
                setSaved(true);
                setNeedsRefresh(true);
                if (!(await refreshProfile()))
                  throw new Error(t("uiPatterns.loadFailed"));
              },
              approvalId: queuedApprovalId,
              renderError: (message) => <AcademicError message={message} />,
              repeatAfterRefresh: true,
            });
            return;
          }

          submitting.current = true;
          save.mutate(payload);
        }}
      >
        <ProfileEditSection
          title={t("uiPatterns.profile")}
          busy={save.isPending || reloading}
          saved={saved}
          refreshFailed={refreshFailed}
          readOnly={needsRefresh}
          refreshBusy={reloading}
          refreshError={saved ? reloadError : null}
          onRefresh={() => {
            if (busy || submitting.current || reloadPending.current) return;
            reloadFocus.beginReload();
            void refreshProfile(true).then((refreshed) => {
              reloadFocus.finishReload(refreshed);
              if (refreshed) save.reset();
            });
          }}
          className="grid gap-4 sm:grid-cols-2"
          actions={
            <Button
              type="submit"
              variant="primary"
              disabled={busy || reloading || needsRefresh || !nameFields.ready}
            >
              {canApply ? t("accountProfile.save") : t("approvals.requestAdmin")}
            </Button>
          }
        >
          <p className="muted text-sm sm:col-span-2">
            {t(
              row.user
                ? "accountProfile.canonicalHelp"
                : "tuteeHistory.noAccountHelp",
            )}
          </p>
          {!row.user && (
            <label className="block">
              <span className="label">{t("accountProfile.username")}</span>
              <input
                className="input w-full"
                name="username"
                defaultValue={row.username ?? ""}
                readOnly={!canEditUsername}
                autoCapitalize="none"
                autoCorrect="off"
                maxLength={64}
              />
            </label>
          )}
          <div className="sm:col-span-2">
            <PersonNameFields
              onPolicyAvailabilityChange={nameFields.observe}
              profileTarget={{ tutorId: row.id }}
              management
              showValidation={validationAttempted}
              value={names}
              onChange={(next) => {
                editGenerationRef.current += 1;
                setNames(next);
              }}
              legacyName={legacyName}
              originalValue={originalNames}
            />
          </div>
          {(
            [
              [
                "email",
                t("admin.tutors.colEmail"),
                row.user?.email ?? row.email,
              ],
              ["grade", t("academics.legacyGrade"), row.gradeLevel],
            ] as const
          )
            .filter(
              ([key]) => key !== "grade" || (!row.user && !row.historicalGrade),
            )
            .map(([key, label]) =>
              key === "grade" ? (
                <label key={key} className="block">
                  <span className="label">{label}</span>
                  <OfferedGradeSelect
                    name="grade"
                    value={grade}
                    onChange={(next) => {
                      editGenerationRef.current += 1;
                      setGrade(next);
                    }}
                    offeredGrades={policy.offeredGrades}
                    preserveLegacy
                    includeGraduated
                  />
                </label>
              ) : (
                <div key={key}>
                  <label className="block">
                    <span className="label">{label}</span>
                    <input
                      className="input w-full"
                      name="email"
                      value={email}
                      onChange={(event) => {
                        editGenerationRef.current += 1;
                        setEmail(event.target.value);
                      }}
                      type="email"
                      readOnly={!!row.user}
                      aria-invalid={
                        validationAttempted && emailInvalid ? true : undefined
                      }
                      aria-describedby={
                        validationAttempted && emailInvalid
                          ? emailErrorId
                          : undefined
                      }
                    />
                    {row.user && (
                      <span className="muted text-xs">
                        {t("accountProfile.emailProtected")}
                      </span>
                    )}
                  </label>
                  <FieldError id={emailErrorId}>
                    {validationAttempted && emailInvalid
                      ? t("formValidation.enterValidEmail")
                      : null}
                  </FieldError>
                </div>
              ),
            )}
          <div className="sm:col-span-2">
            <ProfilePolicyHint />
            <ProfilePolicyHint field="legal" />
          </div>
          <label className="block">
            <span className="label">{t("admin.tutors.colStatus")}</span>
            <select
              className="select w-full"
              name="status"
              value={status}
              onChange={(event) => {
                editGenerationRef.current += 1;
                setStatus(event.target.value as typeof row.status);
              }}
            >
              {(
                [
                  "ACTIVE",
                  "PENDING",
                  "GRADUATED",
                  "TRANSFERRED",
                  "OPTED_OUT",
                  "ARCHIVED",
                ] as const
              ).map((status) => (
                <option key={status} value={status}>
                  {t(`admin.tutorStatus.${status}`)}
                </option>
              ))}
            </select>
          </label>
          {!review.alertActive && save.error?.data?.approvalId && (
            <InlineNotice tone="warning" announcement="status">
              {t("approvals.queuedBody")}
            </InlineNotice>
          )}
          {!review.alertActive && save.error && !save.error.data?.approvalId && (
            <StatusToast tone="error" announcement="alert">
              <AcademicError message={save.error.message} />
            </StatusToast>
          )}
          {save.error?.data?.code === "CONFLICT" && (
            <div className="sm:col-span-2">
              <button
                type="button"
                className="btn-secondary min-h-11 lg:min-h-10"
                disabled={busy || reloading}
                onClick={async () => {
                  if (
                    busy ||
                    submitting.current ||
                    reloadPending.current ||
                    committed.current
                  )
                    return;
                  reloadFocus.beginReload();
                  const succeeded = await refreshProfile(false);
                  if (succeeded) save.reset();
                  reloadFocus.finishReload(succeeded);
                }}
              >
                {t("accountProfile.reloadIdentity")}
              </button>
            </div>
          )}
          {reloadError && !saved && (
            <StatusToast tone="error" announcement="alert">
              {reloadError}
            </StatusToast>
          )}
        </ProfileEditSection>
      </form>
      {siblingRow.user && (
        <div className="mt-5">
          <AcademicPanel
            userId={siblingRow.user.id}
            canApply={canApply}
            skipRosterInvalidation="tutors"
            onSaved={syncAfterAcademicSave}
          />
        </div>
      )}
      {siblingRow.historicalGrade && (
        <p className="mt-4 rounded-lg bg-slate-50 p-3 text-sm">
          {t("historicalAcademics.HISTORICAL_EDITOR_REQUIRED")}
        </p>
      )}
      <TutorHistorySection
        tutorId={siblingRow.id}
        name={siblingRow.englishName}
        historical={isHistoricalTutor(siblingRow)}
        unified
      />
      {review.dialog}
    </>
  );
}
