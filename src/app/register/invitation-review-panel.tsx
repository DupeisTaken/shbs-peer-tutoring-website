"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import type { RouterOutputs } from "~/trpc/react";
import {
  ConfiguredPersonNameFields as PersonNameFields,
  hasPersonNameErrors,
  useNameFieldPresentation,
} from "~/app/_components/person-name-fields";
import type { PersonNameDraft } from "~/lib/person-name";
import { participantNameLabel } from "~/app/_components/participant-name";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { Button } from "~/app/_components/ui/button";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { InlineNotice } from "~/app/_components/ui/patterns";
import {
  OfferedGradeSelect,
  ProfilePolicyLoadError,
  type useProfilePolicy,
} from "~/app/_components/profile-policy";
import { InvitationSignupReview } from "./invitation-signup-review";

export type InvitationReviewInfo = RouterOutputs["accountInvitation"]["review"];

export function InvitationReviewPanel({
  info,
  signedIn,
  busy,
  previewFailed,
  signInUrl,
  policy,
  names,
  onNamesChange,
  grade,
  onGradeChange,
  password,
  onPasswordChange,
  confirm,
  onConfirmChange,
  reviewed,
  onReviewedChange,
  loginFailed,
  onSubmitComplete,
  onSwitchAccount,
  onRetryLogin,
}: {
  info: InvitationReviewInfo;
  signedIn: boolean;
  busy: boolean;
  previewFailed: boolean;
  signInUrl: string;
  policy: ReturnType<typeof useProfilePolicy>;
  names: PersonNameDraft;
  onNamesChange: (next: PersonNameDraft) => void;
  grade: string;
  onGradeChange: (next: string) => void;
  password: string;
  onPasswordChange: (next: string) => void;
  confirm: string;
  onConfirmChange: (next: string) => void;
  reviewed: boolean;
  onReviewedChange: (next: boolean) => void;
  loginFailed: boolean;
  onSubmitComplete: (editableIdentity: boolean) => void;
  onSwitchAccount: () => void;
  onRetryLogin: () => void;
}) {
  const t = useTranslations("accountInvitation");
  const participantText = useTranslations("participantNames");
  const validationText = useTranslations("formValidation");
  const { containerRef, attempted, markAttempted } =
    useFormValidation<HTMLFormElement>();
  const {
    ready: namePolicyReady,
    states: nameFieldStates,
    observe: observeNamePolicy,
  } = useNameFieldPresentation();

  const editableIdentity = Boolean(
    !info.acceptedIdentity &&
      !info.existing &&
      ["TUTOR", "CREW", "ADMIN", "COORDINATOR"].includes(info.kind),
  );
  const reviewSystemBlocked =
    busy ||
    previewFailed ||
    (editableIdentity && !namePolicyReady) ||
    Boolean(editableIdentity && (policy.isLoading || policy.error));
  const namesInvalid =
    editableIdentity &&
    hasPersonNameErrors(names, nameFieldStates, {
      legacyName: info.legacyName,
    });
  const passwordInvalid = Boolean(info.needsPassword && password.length < 8);
  const confirmInvalid = Boolean(
    info.needsPassword && (!confirm || password !== confirm),
  );
  const reviewedInvalid = !reviewed;
  const reviewHasIssues =
    namesInvalid || passwordInvalid || confirmInvalid || reviewedInvalid;

  return (
    <form
      ref={containerRef}
      noValidate
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (reviewSystemBlocked) return;
        if (reviewHasIssues) {
          markAttempted();
          return;
        }
        onSubmitComplete(editableIdentity);
      }}
    >
      <fieldset
        disabled={busy || previewFailed}
        aria-busy={busy}
        className="min-w-0 space-y-5"
      >
        <div className="rounded-xl border border-slate-200/90 bg-slate-50/80 p-4 break-words">
          <span className="badge bg-accent-100 text-accent-800">
            {t(`kind.${info.kind}`)}
          </span>
          <p className="mt-2.5 text-base font-semibold text-slate-900">
            {participantNameLabel(
              info.name || `${info.firstName} ${info.lastName}`.trim(),
              null,
              participantText("unnamed"),
            )}
          </p>
          <p className="mt-0.5 text-sm break-all text-slate-600">
            {info.email}
          </p>
          <p className="mt-3 border-t border-slate-200/80 pt-2.5 text-xs leading-5 text-slate-600">
            {t(info.existing ? "preserveIdentity" : "newAccount")}
          </p>
        </div>
        {info.signupRequest && (
          <InvitationSignupReview request={info.signupRequest} />
        )}
        {info.requiresSignIn && info.existing && !info.needsPassword ? (
          <InlineNotice tone="warning">
            <div className="space-y-3">
              <p>{t(info.mfaRequired ? "mfaRequired" : "signInRequired")}</p>
              <div className="flex flex-wrap gap-2">
                <Link className="btn-primary" href={signInUrl}>
                  {t("signIn")}
                </Link>
                {signedIn && (
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={onSwitchAccount}
                  >
                    {t("switchAccount")}
                  </Button>
                )}
              </div>
            </div>
          </InlineNotice>
        ) : (
          <>
            {editableIdentity && (
              <>
                <ProfilePolicyLoadError
                  error={policy.error}
                  onRetry={() => void policy.refetch()}
                />
                <PersonNameFields
                  onPolicyAvailabilityChange={observeNamePolicy}
                  accountType={
                    info.kind === "CREW"
                      ? "CREW"
                      : info.kind === "ADMIN"
                        ? "ADMIN"
                        : info.kind === "COORDINATOR"
                          ? "COORDINATOR"
                          : "TUTOR"
                  }
                  value={names}
                  onChange={onNamesChange}
                  legacyName={info.legacyName}
                  showValidation={attempted}
                />
                {!info.existing && (
                  <label className="block">
                    <span className="label">
                      {t("grade")}
                      <FieldRequirement state="optional" />
                    </span>
                    <OfferedGradeSelect
                      value={grade}
                      onChange={onGradeChange}
                      offeredGrades={policy.offeredGrades}
                    />
                  </label>
                )}
              </>
            )}
            {info.needsPassword && (
              <div className="space-y-4">
                <div>
                  <label className="block">
                    <span className="label">
                      {t("password")}
                      <FieldRequirement state="required" />
                    </span>
                    <input
                      className="input"
                      type="password"
                      autoComplete="new-password"
                      required
                      minLength={8}
                      maxLength={200}
                      aria-invalid={
                        attempted && passwordInvalid ? true : undefined
                      }
                      aria-describedby={
                        attempted && passwordInvalid
                          ? "invitation-password-error"
                          : undefined
                      }
                      value={password}
                      onChange={(event) => onPasswordChange(event.target.value)}
                    />
                  </label>
                  <FieldError id="invitation-password-error">
                    {attempted && passwordInvalid
                      ? password.length === 0
                        ? validationText("enterPassword")
                        : validationText("passwordMinLength", { min: 8 })
                      : null}
                  </FieldError>
                </div>
                <div>
                  <label className="block">
                    <span className="label">
                      {t("confirmPassword")}
                      <FieldRequirement state="required" />
                    </span>
                    <input
                      className="input"
                      type="password"
                      autoComplete="new-password"
                      required
                      minLength={8}
                      maxLength={200}
                      aria-invalid={
                        (confirm && password !== confirm) ||
                        (attempted && confirmInvalid)
                          ? true
                          : undefined
                      }
                      aria-describedby={
                        (confirm && password !== confirm) ||
                        (attempted && confirmInvalid)
                          ? "invitation-confirm-error"
                          : undefined
                      }
                      value={confirm}
                      onChange={(event) => onConfirmChange(event.target.value)}
                    />
                  </label>
                  {((confirm && password !== confirm) ||
                    (attempted && confirmInvalid)) && (
                    <FieldError id="invitation-confirm-error">
                      {!confirm
                        ? validationText("enterPassword")
                        : t("mismatch")}
                    </FieldError>
                  )}
                </div>
              </div>
            )}
            {!(info.kind === "LOGIN" && !info.needsPassword) && (
              <>
                <div
                  data-invalid={
                    attempted && reviewedInvalid ? "true" : undefined
                  }
                  className={
                    attempted && reviewedInvalid
                      ? "field-group-invalid rounded-xl"
                      : "rounded-xl border border-slate-200 bg-white px-3.5 py-2.5"
                  }
                >
                  <label className="flex min-h-11 cursor-pointer items-start gap-3 text-sm leading-6 text-slate-700">
                    <input
                      className="mt-1.5"
                      type="checkbox"
                      required
                      aria-invalid={
                        attempted && reviewedInvalid ? true : undefined
                      }
                      aria-describedby={
                        attempted && reviewedInvalid
                          ? "invitation-review-error"
                          : undefined
                      }
                      checked={reviewed}
                      onChange={(event) =>
                        onReviewedChange(event.target.checked)
                      }
                    />
                    {t(info.kind === "LOGIN" ? "reviewLogin" : "reviewAccess")}
                  </label>
                  <FieldError id="invitation-review-error">
                    {attempted && reviewedInvalid
                      ? validationText("confirmReview")
                      : null}
                  </FieldError>
                </div>
                <Button
                  type="submit"
                  variant="primary"
                  className="w-full"
                  disabled={
                    (editableIdentity && !namePolicyReady) ||
                    Boolean(
                      editableIdentity && (policy.isLoading || policy.error),
                    )
                  }
                >
                  {t("accept")}
                </Button>
              </>
            )}
            {info.kind === "LOGIN" && !info.needsPassword && loginFailed && (
              <div role="alert" className="space-y-3">
                <p>{t("signInRequired")}</p>
                <div className="flex flex-wrap items-center gap-3">
                  <Link className="link" href={signInUrl}>
                    {t("signIn")}
                  </Link>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={onRetryLogin}
                  >
                    {t("retry")}
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </fieldset>
    </form>
  );
}
