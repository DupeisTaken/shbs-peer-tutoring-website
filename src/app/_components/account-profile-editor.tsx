"use client";
import { useProfileReloadFocus } from "./use-profile-reload-focus";
import { ProfileEditSection } from "./profile-edit-section";
import { InlineNotice } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { Button } from "./ui/button";
import { focusFirstInvalid } from "./ui/form-validation";
import { FieldRequirement } from "./field-requirement";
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

import { SchoolDeparturePanel } from "./school-departure";
import { MembershipEditor } from "./membership-editor";
import { AcademicPanel } from "./academic-profile";
import { AccountUsernameEditor } from "./account-username-editor";
import type { AccountMembership } from "~/lib/account-membership";
import { useContext, useRef, useState, type ComponentProps } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useVersionedDraft } from "./use-versioned-snapshot";
import { useDialogPending } from "./ui/modal";
import { useTranslations } from "next-intl";
import { ProfilePolicyError } from "~/app/_components/profile-policy";
import { useSafeLocale } from "./use-safe-locale";
import {
  localizeClientError,
  type LocalizableClientError,
} from "~/lib/account-error-message";
import { api } from "~/trpc/react";
import { ProfileDialog } from "~/app/_components/profile-dialog";

export function AccountProfileEditor({
  profile,
  onClose,
  membership,
  isHead,
  canApply = !!isHead,
  canPropose = false,
}: {
  profile: {
    userId: string;
    username?: string | null;
    name: string;
    firstName?: string | null;
    lastName?: string | null;
    preferredName?: string | null;
    legacyName?: string | null;
    alternativeNames: string | null;
    profileVersion: number;
  };
  onClose: () => void;
  membership?: AccountMembership;
  isHead?: boolean;
  canApply?: boolean;
  canPropose?: boolean;
}) {
  const t = useTranslations("accountProfile");
  const interventions = useTranslations("admin.interventions");
  return (
    <ProfileDialog title={t("editProfile")} tone="warning" onClose={onClose}>
      <div className="mb-4">
        <InlineNotice tone="warning">
          {interventions("staffProfileNotice")}
        </InlineNotice>
      </div>
      <AccountProfileForm
        profile={profile}
        membership={membership}
        isHead={isHead}
        canApply={canApply}
        canPropose={canPropose}
      />
    </ProfileDialog>
  );
}

/** Run the form inside its dialog so both submission and completion see sibling writes. */
function AccountProfileForm({
  profile,
  membership,
  isHead,
  canApply = !!isHead,
  canPropose = false,
}: Omit<ComponentProps<typeof AccountProfileEditor>, "onClose">) {
  const t = useTranslations("accountProfile");
  const common = useTranslations("uiPatterns");
  const approvals = useTranslations("approvals");
  const actionReview = useTranslations("actionReview");
  const locale = useSafeLocale();
  const [saved, setSaved] = useState(false);
  const [reason, setReason] = useState("");
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const committed = useRef(false);
  const [reloading, setReloading] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const reloadFocus = useProfileReloadFocus(formRef, reloading);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const reloadPending = useRef(false);
  const nameFields = useNameFieldPresentation();
  const [validationAttempted, setValidationAttempted] = useState(false);

  const queryClient = useContext(QueryClientContext);
  const utils = api.useUtils();
  // Guard the interval before mutation state renders, so one request owns this draft.
  const submitting = useRef(false);
  const save = api.admin.updateAccountProfile.useMutation({
    onSettled: () => {
      submitting.current = false;
    },
    onSuccess: async () => {
      // Synchronize only this committed section; sibling drafts retain their snapshots.
      committed.current = true;
      setSaved(true);
      setNeedsRefresh(true);
      await refreshIdentity(true);
    },
  });
  const busy = useDialogPending(save.isPending);
  const incomingIdentity = {
    names: nameDraft(profile),
    legacyName: unsplitLegacyName(profile),
  };
  const identityDraft = useVersionedDraft({
    incomingVersion: profile.profileVersion,
    incomingValue: incomingIdentity,
    canAdopt: !save.error && !needsRefresh && !save.isPending && !reloading,
    isDraftClean: (draft, base) =>
      draft.names.firstName === base.names.firstName &&
      draft.names.lastName === base.names.lastName &&
      draft.names.preferredName === base.names.preferredName &&
      draft.names.alternativeNames === base.names.alternativeNames &&
      reason === "",
    onAdopted: () => {
      setValidationAttempted(false);
    },
  });
  const names = identityDraft.value.names;
  const originalNames = identityDraft.baseline.names;
  const legacyName = identityDraft.baseline.legacyName;
  const expectedProfileVersion = identityDraft.version;
  const identity = personNameEdit(names, originalNames, legacyName);
  const name = identity.name;
  const setNames = (nextNames: ReturnType<typeof nameDraft>) => {
    identityDraft.setDraft({
      names: nextNames,
      legacyName: identityDraft.baseline.legacyName,
    });
  };
  const refreshIdentity = async (afterSave: boolean) => {
    reloadPending.current = true;
    setReloading(true);
    setReloadError(null);
    try {
      const accountsQueryKey = resolveTrpcQueryKey(
        api.admin.accounts,
        undefined,
      );
      if (afterSave) {
        // Settle sibling invalidations (and any distinct `admin.accounts` input variants,
        // excluding the exact key fetched below to prevent double-fetching) before
        // adopting the fresh row so failed invalidations never fire a premature fetch.
        await settleRefreshes([
          () =>
            invalidateAndReport(
              utils.admin.accounts,
              accountsQueryKey ? { excludeKey: accountsQueryKey } : undefined,
            ),
          () => invalidateAndReport(utils.admin.tutors),
          () => invalidateAndReport(utils.admin.tutees),
          () => invalidateAndReport(utils.tuteeHistory),
          () => invalidateAndReport(utils.account.me),
          ...(utils.admin?.accountAcademics
            ? [() => invalidateAndReport(utils.admin.accountAcademics)]
            : []),
          ...(utils.admin?.accountDetails
            ? [() => invalidateAndReport(utils.admin.accountDetails)]
            : []),
        ]);
      }
      const accounts = await refreshAndRead(
        utils.admin.accounts,
        undefined,
        [],
        {
          queryClient,
          queryKey: accountsQueryKey,
        },
      );
      const latest =
        accounts.rows.find((row) => row.userId === profile.userId) ??
        (await refreshAndRead(
          utils.admin.accountProfile,
          { userId: profile.userId },
          [],
          {
            queryClient,
            queryKey: resolveTrpcQueryKey(api.admin.accountProfile, {
              userId: profile.userId,
            }),
          },
        ));
      if (latest?.profileVersion == null) throw new Error(common("loadFailed"));
      // Adopt only a complete, matching read; failed reads never replace the draft.
      identityDraft.adoptSnapshot(latest.profileVersion, {
        names: nameDraft(latest),
        legacyName: unsplitLegacyName(latest),
      });
      if (afterSave) setReason("");
      setValidationAttempted(false);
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
          common("loadFailed"),
        ),
      );
      return false;
    } finally {
      reloadPending.current = false;
      setReloading(false);
    }
  };
  return (
    <>
      <form
        ref={formRef}
        noValidate
        className="space-y-4"
        onChangeCapture={() => {
          if (!committed.current) setSaved(false);
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (
            !nameFields.ready ||
            busy ||
            submitting.current ||
            reloadPending.current ||
            committed.current
          )
            return;
          if (
            hasPersonNameErrors(names, nameFields.states, {
              originalValue: originalNames,
              legacyName,
              showHidden: true,
            })
          ) {
            setValidationAttempted(true);
            requestAnimationFrame(() => focusFirstInvalid(formRef.current));
            return;
          }
          const trimmedReason = reason.trim();
          setValidationAttempted(false);
          submitting.current = true;
          save.mutate({
            userId: profile.userId,
            name,
            ...identity.fields,
            expectedProfileVersion,
            ...(trimmedReason ? { reason: trimmedReason } : {}),
          });
        }}
      >
        <ProfileEditSection
          title={t("name")}
          busy={save.isPending || reloading}
          saved={saved}
          refreshFailed={refreshFailed}
          readOnly={needsRefresh}
          refreshBusy={reloading}
          refreshError={saved ? reloadError : null}
          onRefresh={() => {
            if (busy || submitting.current || reloadPending.current) return;
            reloadFocus.beginReload();
            void refreshIdentity(true).then((succeeded) => {
              if (succeeded) save.reset();
              reloadFocus.finishReload(succeeded);
            });
          }}
          actions={
            <Button
              type="submit"
              variant="primary"
              disabled={save.isPending || !nameFields.ready}
            >
              {canPropose && !canApply ? approvals("requestAdmin") : t("save")}
            </Button>
          }
        >
          <p className="muted text-sm">{t("canonicalHelp")}</p>
          <PersonNameFields
            onPolicyAvailabilityChange={nameFields.observe}
            profileTarget={{ userId: profile.userId }}
            management
            showValidation={validationAttempted}
            value={names}
            onChange={setNames}
            legacyName={legacyName}
            originalValue={originalNames}
          />
          <label className="block">
            <span className="label">
              {actionReview("reasonLabel")}
              <FieldRequirement state="optional" />
            </span>
            <textarea
              className="textarea w-full"
              rows={2}
              maxLength={1000}
              placeholder={actionReview("reasonPlaceholder")}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          {save.error?.data?.approvalId && (
            <InlineNotice tone="warning" announcement="status">
              {approvals("queuedBody")}
            </InlineNotice>
          )}
          {save.error && !save.error.data?.approvalId && (
            <StatusToast tone="error" announcement="alert">
              <ProfilePolicyError message={save.error.message} />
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
                const succeeded = await refreshIdentity(false);
                // The helper reports errors through state; reset only after a matching read.
                if (succeeded) save.reset();
                reloadFocus.finishReload(succeeded);
              }}
            >
              {t("reloadIdentity")}
            </button>
          )}
          {reloadError && !saved && (
            <StatusToast tone="error" announcement="alert">
              {reloadError}
            </StatusToast>
          )}
        </ProfileEditSection>
      </form>
      <div className="mt-5">
        <AcademicPanel userId={profile.userId} canApply={canApply} />
      </div>
      {(canApply || canPropose) && (
        <AccountUsernameEditor
          userId={profile.userId}
          username={profile.username}
          profileVersion={profile.profileVersion}
          canApply={canApply}
        />
      )}
      {membership && (canApply || membership.rank === "NONE") && (
        <MembershipEditor
          userId={profile.userId}
          initial={membership}
          profileVersion={profile.profileVersion}
          isHead={isHead}
          canApply={canApply}
        />
      )}
      <SchoolDeparturePanel userId={profile.userId} />
    </>
  );
}
