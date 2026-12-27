"use client";
import { useProfileReloadFocus } from "./use-profile-reload-focus";
import { useDialogPending } from "./ui/modal";
import { InlineNotice } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { Button } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { ProfileEditSection } from "./profile-edit-section";
import { FieldRequirement } from "./field-requirement";

import { useRef, useState } from "react";
import { useVersionedDraft } from "./use-versioned-snapshot";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import {
  localizeClientError,
  type LocalizableClientError,
} from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { useSafeLocale } from "./use-safe-locale";

/** Admin/Head apply identity changes; Coordinator proposals keep this independent draft and version. */
export function AccountUsernameEditor({
  userId,
  username: initial,
  profileVersion,
  onSaved,
  canApply = true,
}: {
  userId: string;
  username?: string | null;
  profileVersion: number;
  onSaved?: () => void;
  canApply?: boolean;
}) {
  const t = useTranslations("accountProfile");
  const common = useTranslations("uiPatterns");
  const approvals = useTranslations("approvals");
  const actionReview = useTranslations("actionReview");
  const validationText = useTranslations("formValidation");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const {
    containerRef: validationRef,
    attempted,
    markAttempted,
    resetValidation,
  } = useFormValidation<HTMLFormElement>();
  const [reason, setReason] = useState("");
  const [saved, setSaved] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const committed = useRef(false);
  const [reloading, setReloading] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const reloadFocus = useProfileReloadFocus(formRef, reloading);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const reloadPending = useRef(false);
  const submitting = useRef(false);
  const utils = api.useUtils();
  const router = useRouter();
  const save = api.admin.updateAccountUsername.useMutation({
    onSettled: () => {
      submitting.current = false;
    },
    onSuccess: async () => {
      // This success owns only the username section, never the enclosing profile dialog.
      committed.current = true;
      setSaved(true);
      setNeedsRefresh(true);
      await reloadUsername(true);
      // Server-rendered headers also show the username, including the Head's own handle.
      router.refresh();
      onSaved?.();
    },
  });
  const busy = useDialogPending(save.isPending);
  const controlsBusy = busy || reloading;
  // Keep the version paired with its username snapshot; clean adoption updates both together.
  const usernameDraft = useVersionedDraft({
    incomingVersion: profileVersion,
    incomingValue: initial ?? "",
    canAdopt:
      !reason.trim() && !save.error && !needsRefresh && !save.isPending && !reloading,
    isDraftClean: (draft, base) => draft.trim() === base.trim(),
  });
  const username = usernameDraft.value;
  const expectedProfileVersion = usernameDraft.version;
  const setUsername = (nextUsername: string) => {
    usernameDraft.setDraft(nextUsername);
  };
  const reloadUsername = async (afterSave: boolean) => {
    reloadPending.current = true;
    setReloading(true);
    setReloadError(null);
    try {
      if (afterSave) {
        await settleRefreshes([
          () => invalidateAndReport(utils.admin.accounts),
          () => invalidateAndReport(utils.admin.tutors),
          () => invalidateAndReport(utils.account.me),
          ...(utils.admin?.accountAcademics
            ? [() => invalidateAndReport(utils.admin.accountAcademics)]
            : []),
          ...(utils.admin?.accountDetails
            ? [() => invalidateAndReport(utils.admin.accountDetails)]
            : []),
        ]);
      }
      const accounts = await utils.admin.accounts.fetch(undefined, {
        staleTime: 0,
      });
      const latest = accounts.rows.find((row) => row.userId === userId);
      if (latest?.profileVersion == null) throw new Error(common("loadFailed"));
      // Only this section adopts its fresh snapshot; sibling drafts are independent.
      usernameDraft.adoptSnapshot(latest.profileVersion, latest.username ?? "");
      if (afterSave) setReason("");
      resetValidation();
      setRefreshFailed(false);
      setNeedsRefresh(false);
      committed.current = false;
      return true;
    } catch (error) {
      // A committed write remains fenced; its recovery retries reads, never the rename.
      if (afterSave) setRefreshFailed(true);
      setReloadError(
        localizeClientError(
          error as LocalizableClientError,
          locale,
          common("loadFailed"),
        ),
      );
      return false;
    } finally {
      reloadPending.current = false;
      setReloading(false);
    }
  };
  const trimmedReason = reason.trim();
  const usernameMissing = !username.trim();
  const usernameInvalidFormat =
    !usernameMissing && !/^[A-Za-z0-9]+$/.test(username.trim());
  const usernameError =
    attempted && (usernameMissing || usernameInvalidFormat)
      ? usernameMissing
        ? validationText("enterUsername")
        : t("usernameHelp")
      : null;
  const reasonError =
    attempted && !trimmedReason ? validationText("enterReason") : null;
  return (
    <form
      ref={(node) => {
        formRef.current = node;
        validationRef.current = node;
      }}
      noValidate
      className="warning-surface mt-5 space-y-3 rounded-lg border p-4"
      onChangeCapture={() => {
        if (!committed.current) setSaved(false);
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (
          busy ||
          submitting.current ||
          reloadPending.current ||
          committed.current
        )
          return;
        if (usernameMissing || usernameInvalidFormat || !trimmedReason) {
          markAttempted();
          return;
        }
        resetValidation();
        submitting.current = true;
        save.mutate({
          userId,
          username,
          expectedProfileVersion,
          reason: trimmedReason,
        });
      }}
    >
      <ProfileEditSection
        title={t("username")}
        busy={controlsBusy}
        saved={saved}
        refreshFailed={refreshFailed}
        readOnly={needsRefresh}
        refreshBusy={controlsBusy}
        refreshError={saved ? reloadError : null}
        onRefresh={() => {
          if (busy || submitting.current || reloadPending.current) return;
          reloadFocus.beginReload();
          void reloadUsername(true).then((succeeded) => {
            if (succeeded) save.reset();
            reloadFocus.finishReload(succeeded);
          });
        }}
        actions={
          <Button type="submit" disabled={controlsBusy}>
            {canApply ? t("saveUsername") : approvals("requestAdmin")}
          </Button>
        }
      >
        <div>
          <label className="block">
            <span className="label">{t("username")}</span>
            <input
              aria-label={t("username")}
              className="input min-h-11 w-full lg:min-h-10"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              required
              maxLength={64}
              pattern="[A-Za-z0-9]+"
              autoCapitalize="none"
              autoCorrect="off"
              aria-invalid={usernameError ? true : undefined}
              aria-describedby={
                usernameError
                  ? `account-username-${userId}-help account-username-${userId}-error`
                  : `account-username-${userId}-help`
              }
            />
          </label>
          <span
            id={`account-username-${userId}-help`}
            className="muted mt-1 block text-xs"
          >
            {t("usernameHelp")}
          </span>
          <FieldError id={`account-username-${userId}-error`}>
            {usernameError}
          </FieldError>
        </div>
        <div>
          <label className="block">
            <span className="label">
              {actionReview("reasonLabel")}
              <FieldRequirement state="required" />
            </span>
            <textarea
              className="textarea w-full"
              rows={2}
              required
              maxLength={500}
              placeholder={actionReview("reasonPlaceholder")}
              aria-invalid={reasonError ? true : undefined}
              aria-describedby={
                reasonError
                  ? `account-username-reason-${userId}-error`
                  : undefined
              }
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          <FieldError id={`account-username-reason-${userId}-error`}>
            {reasonError}
          </FieldError>
        </div>
        {save.error?.data?.approvalId && <InlineNotice tone="warning" announcement="status">{approvals("queuedBody")}</InlineNotice>}
        {save.error && !save.error.data?.approvalId && (
          <StatusToast tone="error" announcement="alert">
            {localizeClientError(
              save.error,
              locale,
              formatClientError(save.error, (key) =>
                errorRecovery(key.replace(/^errorRecovery\./, "")),
              ),
            )}
          </StatusToast>
        )}
        {save.error?.data?.code === "CONFLICT" && (
          <button
            type="button"
            className="btn-secondary min-h-11 lg:min-h-10"
            onClick={async () => {
              if (
                busy ||
                submitting.current ||
                reloadPending.current ||
                committed.current
              )
                return;
              reloadFocus.beginReload();
              const succeeded = await reloadUsername(false);
              if (succeeded) save.reset();
              reloadFocus.finishReload(succeeded);
            }}
          >
            {t("reloadUsername")}
          </button>
        )}
        {reloadError && !saved && (
          <StatusToast tone="error" announcement="alert">
            {reloadError}
          </StatusToast>
        )}
      </ProfileEditSection>
    </form>
  );
}
