"use client";
import { useProfileReloadFocus } from "./use-profile-reload-focus";
import { ProfileEditSection } from "./profile-edit-section";
import { StatePanel } from "./ui/patterns";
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

import { useTranslations } from "next-intl";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import { api, type RouterOutputs } from "~/trpc/react";
import { AcademicPanel } from "./academic-profile";
import { InlineNotice } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { QueuedApprovalNotice } from "./queued-approval-notice";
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
import { QueryClientContext } from "@tanstack/react-query";
import { useDialogPending } from "./ui/modal";
import { TuteeHistoryLinkForm } from "./tutee-history";
import { invalidateTuteeViews } from "~/lib/tutee-cache";
import {
  invalidateAndReport,
  refreshAndRead,
  resolveTrpcQueryKey,
} from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { GRADUATED_GRADE } from "~/lib/academics";
import { CombineRecords } from "./combine-records";
import { DisclosureSection } from "./ui/disclosure-section";
import { useSafeLocale } from "./use-safe-locale";
import {
  localizeClientError,
  type LocalizableClientError,
} from "~/lib/account-error-message";

/** Profile correction stays separate from assignment/removal, while the version protects both. */
export function TuteeEditor({
  row,
  onClose,
  canApply = true,
  historyPermissions,
}: {
  row: RouterOutputs["admin"]["tutees"][number];
  onClose: () => void;
  canApply?: boolean;
  historyPermissions?: { canLink: boolean; canCorrectOwnership: boolean };
}) {
  const profileText = useTranslations("accountProfile");
  return (
    <ProfileDialog
      title={profileText("editProfile")}
      tone="warning"
      onClose={onClose}
    >
      <TuteeProfileForm
        row={row}
        historyPermissions={historyPermissions}
        canApply={canApply}
      />
    </ProfileDialog>
  );
}

/** Keep this independent form inside the dialog's pending context. */
function TuteeProfileForm({
  row: initialRow,
  canApply = true,
  historyPermissions,
}: Omit<ComponentProps<typeof TuteeEditor>, "onClose">) {
  const [row, setRow] = useState(initialRow);
  // Profile refresh must not remount independent academic or historical drafts.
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
  const common = useTranslations();
  const locale = useSafeLocale();
  const emailErrorId = useId();
  const t = useTranslations("profileCorrection");
  const history = useTranslations("tuteeHistory");
  const profileText = useTranslations("accountProfile");
  const academicText = useTranslations("academics");
  const correctionText = useTranslations("historicalAcademics");
  const historicalGrade =
    row.historicalGrade || row.historical || !!row.enrollmentCorrection;
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState(row.updatedAt);
  // Keep explicit name drafts mounted while historical linking refreshes roster data.
  const historySection = useRef<HTMLDetailsElement>(null);
  const [historyLinked, setHistoryLinked] = useState(false);
  const [dismissedSaveError, setDismissedSaveError] = useState<unknown>(null);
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
  const emailInvalid =
    !row.user && Boolean(email.trim()) && !isValidEmailAddress(email);
  const utils = api.useUtils();
  const subjects = api.admin.subjects.useQuery();
  const slots = api.admin.timeSlots.useQuery();
  // Guard the interval before mutation state renders, so one request owns this draft.
  const submitting = useRef(false);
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
    // Reset only this form's uncontrolled contacts, choices and availability.
    setDraftKey((key) => key + 1);
    setValidationAttempted(false);
  };
  /** Recover committed saves with reads only, preserving independent sibling drafts. */
  const queryClient = useContext(QueryClientContext);
  const refreshProfile = async (afterSave = true) => {
    reloadPending.current = true;
    setReloading(true);
    setReloadError(null);
    try {
      const tuteesQueryKey = resolveTrpcQueryKey(api.admin.tutees, undefined);
      if (afterSave) {
        // Settle sibling invalidations (and any distinct `admin.tutees` input variants,
        // excluding the exact key fetched below to prevent double-fetching) before
        // adopting the fresh row so failed invalidations never fire a premature fetch.
        await settleRefreshes([
          async () => {
            await invalidateTuteeViews(utils, {
              reportErrors: true,
              excludeTuteesKey: tuteesQueryKey,
            });
          },
          () => invalidateAndReport(utils.admin.tutors),
          ...(utils.admin?.accountAcademics
            ? [() => invalidateAndReport(utils.admin.accountAcademics)]
            : []),
        ]);
      }
      const rows = await refreshAndRead(utils.admin.tutees, undefined, [], {
        queryClient,
        queryKey: tuteesQueryKey,
      });
      const latest = rows.find((item) => item.id === row.id);
      if (!latest) throw new Error(common("uiPatterns.loadFailed"));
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
          common("uiPatterns.loadFailed"),
        ),
      );
      return false;
    } finally {
      reloadPending.current = false;
      setReloading(false);
    }
  };
  const save = api.admin.updateTutee.useMutation({
    onSettled: () => {
      submitting.current = false;
    },
    onSuccess: async () => {
      // A completed profile must not discard an independent academic/link error or draft.
      committed.current = true;
      setSaved(true);
      setNeedsRefresh(true);
      await refreshProfile(true);
    },
  });
  const busy = useDialogPending(save.isPending);
  const isTuteeFormClean = () => {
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
      email !== (row.user?.email ?? row.email ?? "")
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
    if (str("phone") !== (row.phone ?? "")) return false;
    if (str("preferredContact") !== (row.preferredContact ?? "")) return false;
    if (str("notes") !== (row.notes ?? "")) return false;
    if (str("firstChoice") !== (row.firstChoiceId ?? "")) return false;
    if (str("secondChoice") !== (row.secondChoiceId ?? "")) return false;
    const activeSlotIds = new Set(
      (slots.data ?? []).filter((s) => s.active).map((s) => s.id),
    );
    const initialSlots = row.availabilities
      .map((a) => a.slot.id)
      .filter((id) => activeSlotIds.has(id))
      .sort();
    const currentSlots = Array.from(
      form.querySelectorAll<HTMLInputElement>('input[name="slot"]'),
    )
      .filter((input) => input.checked)
      .map((input) => input.value)
      .sort();
    if (
      initialSlots.length !== currentSlots.length ||
      initialSlots.some((id, index) => id !== currentSlots[index])
    )
      return false;
    return true;
  };
  const liveSyncRef = useRef({
    rowId: row.id,
    expectedUpdatedAt,
    // Track independent profile-save activity rather than dialog-wide `busy`,
    // which stays true while AcademicPanel awaits `onSaved` inside its own `onSuccess`.
    profileBusy: save.isPending,
    needsRefresh,
    hasSaveError: Boolean(save.error),
    isFormClean: isTuteeFormClean,
  });
  useLayoutEffect(() => {
    liveSyncRef.current = {
      rowId: row.id,
      expectedUpdatedAt,
      profileBusy: save.isPending,
      needsRefresh,
      hasSaveError: Boolean(save.error),
      isFormClean: isTuteeFormClean,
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
      !utils.admin?.tutees?.fetch
    ) {
      // AcademicPanel skipped duplicate tutees invalidation because we own it here;
      // when adopting into this form is skipped, still await the roster invalidation once.
      await utils.admin?.tutees?.invalidate?.();
      return;
    }
    const generationBeforeFetch = editGenerationRef.current;
    try {
      const rows = await refreshAndRead(utils.admin.tutees, undefined, [], {
        queryClient,
        queryKey: resolveTrpcQueryKey(api.admin.tutees, undefined),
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
      // Best-effort sync; explicit Reload on CONFLICT remains available.
    }
  };
  return (
    <>
      <div className="mb-4">
        <InlineNotice tone="warning">
          {common("admin.interventions.staffProfileNotice")}
        </InlineNotice>
      </div>
      <p className="muted text-sm">
        {row.user ? profileText("canonicalHelp") : history("noAccountHelp")}
      </p>
      {/* Cached dependencies keep the mounted draft intact during retries. */}
      {(Boolean(subjects.error) || Boolean(slots.error)) && (
        <StatePanel
          kind="error"
          title={common("uiPatterns.loadFailed")}
          action={
            <Button
              size="compact"
              disabled={subjects.isFetching || slots.isFetching}
              onClick={() =>
                void Promise.all([subjects.refetch(), slots.refetch()])
              }
            >
              {common("uiPatterns.retry")}
            </Button>
          }
        />
      )}
      {(!subjects.data || !slots.data) && !subjects.error && !slots.error && (
        <StatePanel kind="loading" title={common("common.loading")} />
      )}
      {subjects.data && slots.data && (
        <form
          ref={formRef}
          key={draftKey}
          noValidate
          className="mt-3 max-w-3xl"
          onInputCapture={() => {
            editGenerationRef.current += 1;
          }}
          onChangeCapture={() => {
            editGenerationRef.current += 1;
            if (!committed.current) setSaved(false);
          }}
          onSubmit={(e) => {
            e.preventDefault();
            if (
              !nameFields.ready ||
              busy ||
              submitting.current ||
              committed.current ||
              reloadPending.current ||
              subjects.isLoading ||
              slots.isLoading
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
            const data = new FormData(e.currentTarget);
            const value = (key: string) =>
              (typeof data.get(key) === "string"
                ? (data.get(key) as string)
                : ""
              ).trim() || null;
            submitting.current = true;
            setDismissedSaveError(null);
            save.mutate({
              id: row.id,
              expectedUpdatedAt,
              ...identity.fields,
              englishName: identity.name,
              status: row.status,
              email: value("email"),
              phone: value("phone"),
              preferredContact: value("preferredContact"),
              ...(row.user || historicalGrade
                ? {}
                : {
                    gradeLevel:
                      value("grade") === GRADUATED_GRADE
                        ? null
                        : value("grade"),
                    academicallyGraduated: value("grade") === GRADUATED_GRADE,
                  }),
              notes: value("notes"),
              firstChoiceId: value("firstChoice"),
              secondChoiceId: value("secondChoice"),
              slotIds: data.getAll("slot").map(String),
            });
          }}
        >
          <ProfileEditSection
            title={common("uiPatterns.profile")}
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
                disabled={
                  !nameFields.ready ||
                  busy ||
                  reloading ||
                  needsRefresh ||
                  subjects.isLoading ||
                  slots.isLoading
                }
              >
                {canApply ? t("save") : common("approvals.requestAdmin")}
              </Button>
            }
          >
            <div className="sm:col-span-2">
              <PersonNameFields
                onPolicyAvailabilityChange={nameFields.observe}
                profileTarget={{ tuteeId: row.id }}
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
                ["grade", academicText("legacyGrade"), row.gradeLevel],
                ["email", t("email"), row.user?.email ?? row.email],
                ["phone", t("phone"), row.phone],
                ["preferredContact", t("contact"), row.preferredContact],
              ] as const
            )
              .filter(
                ([name]) => name !== "grade" || (!row.user && !historicalGrade),
              )
              .map(([name, label, value]) =>
                name === "email" ? (
                  <div key={name}>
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
                          {profileText("emailProtected")}
                        </span>
                      )}
                    </label>
                    <FieldError id={emailErrorId}>
                      {validationAttempted && emailInvalid
                        ? common("formValidation.enterValidEmail")
                        : null}
                    </FieldError>
                  </div>
                ) : (
                  <label key={name} className="block">
                    <span className="label">{label}</span>
                    {name === "grade" ? (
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
                    ) : (
                      <input
                        className="input w-full"
                        name={name}
                        defaultValue={value ?? ""}
                        type="text"
                      />
                    )}
                  </label>
                ),
              )}
            <div className="sm:col-span-2">
              {!row.historical && (
                <>
                  <ProfilePolicyHint />
                  <ProfilePolicyHint field="legal" />
                </>
              )}
            </div>
            {(
              [
                ["firstChoice", t("first"), row.firstChoiceId],
                ["secondChoice", t("second"), row.secondChoiceId],
              ] as const
            ).map(([name, label, id]) => (
              <label key={name} className="block">
                <span className="label">{label}</span>
                <select
                  className="select w-full"
                  name={name}
                  defaultValue={id ?? ""}
                >
                  <option value="">{t("none")}</option>
                  {subjects.data?.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                      {s.active ? "" : t("inactive")}
                    </option>
                  ))}
                </select>
              </label>
            ))}
            <fieldset>
              <legend className="label">{t("availability")}</legend>
              {slots.data
                ?.filter((s) => s.active)
                .map((s) => (
                  <label
                    className="flex min-h-11 items-center gap-2 lg:min-h-8"
                    key={s.id}
                  >
                    <input
                      type="checkbox"
                      name="slot"
                      value={s.id}
                      defaultChecked={row.availabilities.some(
                        (a) => a.slot.id === s.id,
                      )}
                    />
                    {s.label}
                  </label>
                ))}
            </fieldset>
            <label className="block">
              <span className="label">{t("notes")}</span>
              <textarea
                className="input w-full"
                name="notes"
                defaultValue={row.notes ?? ""}
              />
            </label>
            {save.error?.data?.approvalId && (
              <div className="sm:col-span-2">
                <QueuedApprovalNotice approvalId={save.error.data.approvalId} />
              </div>
            )}
            {save.error &&
              !save.error.data?.approvalId &&
              dismissedSaveError !== save.error && (
                <StatusToast
                  tone="error"
                  announcement="alert"
                  onDismiss={() => {
                    if (save.error?.data?.code === "CONFLICT")
                      setDismissedSaveError(save.error);
                    else save.reset?.();
                  }}
                >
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
                    if (succeeded) {
                      setDismissedSaveError(null);
                      save.reset();
                    }
                    reloadFocus.finishReload(succeeded);
                  }}
                >
                  {profileText("reloadIdentity")}
                </button>
              </div>
            )}
            {reloadError && !saved && (
              <StatusToast
                tone="error"
                announcement="alert"
                onDismiss={() => setReloadError(null)}
              >
                {reloadError}
              </StatusToast>
            )}
          </ProfileEditSection>
        </form>
      )}
      {siblingRow.user && (
        <div className="mt-5">
          <AcademicPanel
            userId={siblingRow.user.id}
            canApply={canApply}
            skipRosterInvalidation="tutees"
            onSaved={syncAfterAcademicSave}
          />
        </div>
      )}
      {historicalGrade && (
        <p className="mt-4 rounded-lg bg-slate-50 p-3 text-sm">
          {correctionText("HISTORICAL_EDITOR_REQUIRED")}
        </p>
      )}
      {historyPermissions?.canLink && (
        <CombineRecords
          canApply={historyPermissions.canCorrectOwnership}
          initialSource={{
            kind: "TUTEE",
            id: siblingRow.id,
            name: siblingRow.englishName,
          }}
        />
      )}
      {/* An exact-record correction does not merge the former and correct owners. */}
      {siblingRow.historical &&
        (siblingRow.owner ?? siblingRow.user) &&
        historyPermissions?.canLink &&
        historyPermissions.canCorrectOwnership && (
          <DisclosureSection
            title={common("combineRecords.correctOwner")}
            lifetime="retained"
          >
            <p className="muted mb-4 text-sm">
              {common("combineRecords.correctOwnerHelp")}
            </p>
            <TuteeHistoryLinkForm
              row={siblingRow}
              canCorrectOwnership
              onLinked={() => setHistoryLinked(true)}
            />
          </DisclosureSection>
        )}
      {siblingRow.historical &&
        !siblingRow.owner &&
        !siblingRow.user &&
        historyPermissions?.canLink && (
          <section className="mt-5 border-t border-slate-200 pt-4">
            {/* Separate forms preserve unsaved profile edits and avoid nested dialogs/forms. */}
            <details ref={historySection}>
              <summary className="link flex min-h-11 cursor-pointer items-center text-sm font-medium lg:min-h-8">
                {history("invitation")}
              </summary>
              <div className="pt-4">
                <TuteeHistoryLinkForm
                  row={siblingRow}
                  canCorrectOwnership={historyPermissions.canCorrectOwnership}
                  invitationOnly
                  onLinked={() => {
                    setHistoryLinked(true);
                    if (historySection.current) {
                      historySection.current.open = false;
                      historySection.current.querySelector("summary")?.focus();
                    }
                  }}
                />
              </div>
            </details>
            {historyLinked && (
              <StatusToast
                tone="success"
                announcement="status"
                onDismiss={() => setHistoryLinked(false)}
              >
                {history("linkSaved")}
              </StatusToast>
            )}
          </section>
        )}
    </>
  );
}
