"use client";

import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { ALL_GRADES, type ProfilePolicy } from "~/lib/profile-policy";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import {
  formatClientError,
  type ClientErrorLike,
} from "~/lib/client-error-message";
import { ProfilePolicyError } from "./profile-policy";
import { QueuedApprovalNotice } from "./queued-approval-notice";
import { Button } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { ProgramSettingsCard } from "./program-settings-section";
import { useProgramWriteAdmission } from "./program-write-admission";
import { useSafeLocale } from "./use-safe-locale";

const PROFILE_POLICY_ERROR_CODES = new Set([
  "PROFILE_LATIN_NAME_REQUIRED",
  "PROFILE_NAME_FIELDS_REQUIRED",
  "PROFILE_LATIN_LEGAL_NAME_REQUIRED",
  "PROFILE_GRADE_NOT_OFFERED",
  "PROFILE_POLICY_CHANGED",
  "PROFILE_PROGRAM_YEAR_CHANGED",
  "PROFILE_NO_CURRENT_YEAR",
]);

function LocalizedProfilePolicyError({ error }: { error: ClientErrorLike }) {
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const message = error?.message ?? "";
  if (PROFILE_POLICY_ERROR_CODES.has(message)) {
    return <ProfilePolicyError message={message} />;
  }
  return (
    <>
      {localizeAccountErrorOrFallback(
        message,
        locale,
        formatClientError(error, (key) =>
          errorRecovery(key.replace(/^errorRecovery\./, "")),
        ),
      )}
    </>
  );
}

export function ProgramProfileSettings() {
  const t = useTranslations("profilePolicy");
  const query = api.program.profilePolicySettings.useQuery();
  const [generation, setGeneration] = useState(0);
  const loadError = query.error ? (
    <StatePanel
      kind="error"
      title={t("loadFailed")}
      action={
        <Button
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          {t("retry")}
        </Button>
      }
    >
      <LocalizedProfilePolicyError error={query.error} />
    </StatePanel>
  ) : null;
  if (!query.data)
    return (
      <section className="card space-y-4 p-5 sm:p-6">
        <div>
          <h2 className="section-title">{t("title")}</h2>
          <p className="muted mt-1 text-sm">{t("help")}</p>
        </div>
        {loadError ?? <StatePanel kind="loading" title={t("loading")} />}
      </section>
    );
  return (
    <div className="space-y-4">
      {loadError}
      {/* Cached-query failures must not unmount the editor or discard its draft.
          Only an explicit, successful conflict reload replaces its snapshot. */}
      <ProfilePolicyEditor
        key={generation}
        policy={query.data}
        canEdit={query.data.canEdit}
        canApply={query.data.canApply}
        readFailed={!!query.error}
        onReload={async () => {
          const result = await query.refetch();
          if (result.isSuccess) setGeneration((value) => value + 1);
        }}
      />
    </div>
  );
}

/** Freeze the original policy while editing; refetches never authorize a stale draft. */
export function ProfilePolicyEditor({
  policy,
  canEdit,
  canApply = true,
  readFailed = false,
  onReload,
}: {
  policy: ProfilePolicy;
  canEdit: boolean;
  canApply?: boolean;
  readFailed?: boolean;
  onReload: () => Promise<void>;
}) {
  const t = useTranslations("profilePolicy");
  const approvals = useTranslations("approvals");
  const utils = api.useUtils();
  const router = useRouter();
  const baseId = useId();
  const { formRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const admission = useProgramWriteAdmission(canEdit && !readFailed);
  const [expectedPolicy, setExpectedPolicy] = useState<ProfilePolicy>(() => ({
    requireLatinNames: true,
    requireLatinLegalNames: false,
    usePreferredNames: policy.usePreferredNames,
    showAlternateNames: policy.showAlternateNames,
    offeredGrades: [...policy.offeredGrades],
  }));
  const [usePreferredNames, setUsePreferredNames] = useState(
    policy.usePreferredNames,
  );
  const [offeredGrades, setOfferedGrades] = useState(policy.offeredGrades);
  const [showAlternateNames, setShowAlternateNames] = useState(
    policy.showAlternateNames,
  );
  const [saved, setSaved] = useState(false);
  const save = api.program.setProfilePolicy.useMutation({
    onSuccess: async (result) => {
      setExpectedPolicy(result);
      resetValidation();
      setSaved(true);
      // Refresh profile, roster, workspace, and signup readers affected by display/grade policy.
      await Promise.all([
        utils.program?.profilePolicy?.invalidate(),
        utils.program?.profilePolicySettings?.invalidate(),
        utils.account?.me?.invalidate(),
        utils.admin?.accounts?.invalidate(),
        utils.admin?.tutors?.invalidate(),
        utils.admin?.tutees?.invalidate(),
        utils.admin?.accountAcademics?.invalidate(),
        utils.tutor?.me?.invalidate(),
        utils.student?.me?.invalidate(),
        utils.sessionPlanning?.invalidate(),
        utils.tutee?.signupOptions?.invalidate(),
        utils.application?.options?.invalidate(),
      ]);
      router.refresh();
    },
  });
  const gradesHelpId = `${baseId}-grades-help`;
  const gradesErrorId = `${baseId}-grades-error`;
  const gradesInvalid = attempted && offeredGrades.length === 0;
  return (
    <ProgramSettingsCard
      className="card space-y-4 p-5 sm:p-6"
      title={t("title")}
      description={t("help")}
      showSensitiveHelp={canEdit && !canApply}
    >
      {!canEdit && <p className="muted text-sm">{t("readOnly")}</p>}
      <form
        ref={formRef}
        noValidate
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!admission.isAllowed() || save.isPending) return;
          if (!offeredGrades.length) {
            markAttempted();
            return;
          }
          resetValidation();
          save.mutate({
            requireLatinNames: true,
            requireLatinLegalNames: false,
            usePreferredNames,
            showAlternateNames,
            offeredGrades,
            expectedPolicy,
          });
        }}
      >
        {/* Anchor the clipped absolute legend here rather than to the document. */}
        <fieldset
          disabled={!admission.allowed || save.isPending}
          className="relative min-w-0 space-y-4"
        >
          <legend className="sr-only">{t("title")}</legend>
          <div>
            <label className="flex min-h-11 items-center gap-3 lg:min-h-10">
              <input
                type="checkbox"
                checked={usePreferredNames}
                onChange={(event) => {
                  setUsePreferredNames(event.target.checked);
                  setSaved(false);
                }}
              />
              <span className="font-medium">{t("usePreferredNames")}</span>
            </label>
            <p className="muted text-sm">{t("preferredDisplayHint")}</p>
          </div>
          <div>
            <label className="flex min-h-11 items-center gap-3 lg:min-h-10">
              <input
                type="checkbox"
                checked={showAlternateNames}
                onChange={(event) => {
                  setShowAlternateNames(event.target.checked);
                  setSaved(false);
                }}
              />
              <span className="font-medium">{t("showAlternateNames")}</span>
            </label>
            <p className="muted text-sm">{t("alternateDisplayHint")}</p>
          </div>
          <div
            className="rounded-lg border border-slate-200 bg-slate-50 p-4"
            aria-live="polite"
          >
            <p className="muted text-xs font-medium">{t("displayPreview")}</p>
            <p className="mt-1 font-semibold text-slate-900">
              <span lang="en">
                {usePreferredNames ? "Alex Chen" : "Alexander Chen"}
              </span>
              {showAlternateNames ? (
                <>
                  {" · "}
                  <span lang="zh">陈晓明</span>
                </>
              ) : null}
            </p>
          </div>
          <p className="muted text-sm">{t("latinRule")}</p>
          <p className="muted text-sm">{t("existingNames")}</p>
          <fieldset
            aria-invalid={gradesInvalid || undefined}
            aria-describedby={
              gradesInvalid ? `${gradesHelpId} ${gradesErrorId}` : gradesHelpId
            }
            className="min-w-0 space-y-2"
          >
            <legend className="label">{t("offeredGrades")}</legend>
            <p id={gradesHelpId} className="muted text-sm">
              {t("gradesHelp")}
            </p>
            <div
              data-invalid={gradesInvalid ? "true" : undefined}
              className={
                gradesInvalid ? "field-group-invalid" : "field-group-surface"
              }
            >
              <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,7.5rem),1fr))] gap-2">
                {ALL_GRADES.map((grade) => (
                  <label
                    key={grade}
                    className="flex min-h-11 items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 lg:min-h-10"
                  >
                    <input
                      type="checkbox"
                      checked={offeredGrades.includes(grade)}
                      aria-invalid={gradesInvalid || undefined}
                      aria-describedby={gradesInvalid ? gradesErrorId : undefined}
                      onChange={(event) => {
                        setOfferedGrades((values) =>
                          event.target.checked
                            ? [...values, grade].sort((a, b) => a - b)
                            : values.filter((value) => value !== grade),
                        );
                        setSaved(false);
                      }}
                    />
                    <span>{t("grade", { grade })}</span>
                  </label>
                ))}
              </div>
            </div>
            <FieldError id={gradesErrorId}>
              {gradesInvalid ? t("atLeastOne") : null}
            </FieldError>
          </fieldset>
          {canEdit && (
            <button
              type="submit"
              disabled={!admission.allowed || save.isPending}
              className="btn-primary min-h-11 lg:min-h-10"
            >
              {save.isPending
                ? t("saving")
                : canApply
                  ? t("save")
                  : approvals("requestAdmin")}
            </button>
          )}
        </fieldset>
        {save.error?.data?.approvalId && (
          <QueuedApprovalNotice approvalId={save.error.data.approvalId} />
        )}
        {save.error && !save.error.data?.approvalId && (
          <InlineNotice
            tone="error"
            announcement="alert"
            action={
              save.error.data?.code === "CONFLICT" ? (
                <Button
                  type="button"
                  size="compact"
                  onClick={() => void onReload()}
                >
                  {t("reload")}
                </Button>
              ) : undefined
            }
          >
            <LocalizedProfilePolicyError error={save.error} />
          </InlineNotice>
        )}
        {saved && (
          <StatusToast tone="success" announcement="status">
            {t("saved")}
          </StatusToast>
        )}
      </form>
    </ProgramSettingsCard>
  );
}
