"use client";
import {
  NEW_PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
} from "~/lib/password-contract";
import { CodeInput } from "~/app/_components/ui/code-field";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
} from "~/app/_components/session-view-state";
import {
  ConfiguredPersonNameFields as PersonNameFields,
  useNameFieldPresentation,
} from "~/app/_components/person-name-fields";
import {
  nameDraft,
  personNameEdit,
  unsplitLegacyName,
} from "~/lib/person-name";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";

import { api, type RouterOutputs } from "~/trpc/react";
import { Button } from "~/app/_components/ui/button";
import { useActionReview } from "~/app/_components/ui/action-review";
import {
  FormSection,
  FormActions,
  InlineNotice,
  StatePanel,
} from "~/app/_components/ui/patterns";
import { SectionTabs } from "~/app/_components/ui/section-tabs";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { SYMBOLS } from "~/lib/symbols";
import { useQueryClient } from "@tanstack/react-query";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { SchoolDepartureAction } from "~/app/_components/school-departure";
import { AcademicPanel } from "~/app/_components/academic-profile";
import { ProfilePolicyError } from "~/app/_components/profile-policy";
import { AcademicError } from "~/app/_components/academic-error";
import { signInAfterPasswordChange } from "~/lib/password-session";
import { TwoFactorSettings } from "~/app/_components/two-factor-settings";
import {
  AccountEmails,
  EmailPreferences,
} from "~/app/_components/account-emails";

type TutorSettingsSection =
  | "profile"
  | "security"
  | "notifications"
  | "membership";

function sectionForTutorHash(hash: string): TutorSettingsSection | null {
  switch (hash.replace(/^#/, "")) {
    case "notification-preferences":
      return "notifications";
    case "account-password":
    case "associated-emails":
    case "account-twofactor":
      return "security";
    case "tutor-membership":
      return "membership";
    case "academic-details":
      return "profile";
    default:
      return null;
  }
}

function initialsOf(
  name?: string | null,
  username?: string | null,
  email?: string | null,
): string {
  const display = (name ?? "").trim();
  if (display) {
    const parts = display.split(/\s+/).filter(Boolean);
    if (parts.length >= 2)
      return (parts[0]![0]! + parts[parts.length - 1]![0]!).toUpperCase();
    return display.slice(0, 2).toUpperCase();
  }
  const handle = (username ?? email ?? "").trim();
  return handle.slice(0, 2).toUpperCase() || "··";
}

export default function SettingsPage() {
  const programFormat = useFormatter();
  const t = useTranslations();
  const utils = api.useUtils();
  const queryClient = useQueryClient();
  const [section, setSection] = useState<TutorSettingsSection>("profile");
  const [profileDeniedState, setProfileDeniedState] = useState(false);

  useEffect(() => {
    const syncHash = () => {
      const hash = window.location.hash;
      const target = sectionForTutorHash(hash);
      if (!target) return;
      setSection(target);
      const id = hash.slice(1);
      if (id) {
        requestAnimationFrame(() => {
          document.getElementById(id)?.scrollIntoView?.({ block: "start" });
        });
      }
    };
    syncHash();
    window.addEventListener("hashchange", syncHash);
    return () => window.removeEventListener("hashchange", syncHash);
  }, []);
  const profile = api.tutor.myProfile.useQuery(undefined, {
    enabled: !profileDeniedState,
  });
  const me = api.tutor.me.useQuery();
  const statusReq = api.tutor.myStatusRequest.useQuery();
  const features = api.program.features.useQuery();
  const email2fa = features.data?.EMAIL_2FA;
  const recovery = useTranslations("participantRecovery");
  const profileAdmission = useRef(false);
  const passwordAdmission = useRef(false);
  const membershipAdmission = useRef(false);
  const optOutReview = useActionReview();
  const optOutKey = `tutor-membership:${me.data?.id ?? "unknown"}:opt-out`;
  const [profileReloading, setProfileReloading] = useState(false);
  const [profileCommitted, setProfileCommitted] = useState(false);
  const [profileSyncError, setProfileSyncError] = useState(false);
  const profileQueryKey = trpcQueryKey(api.tutor.myProfile, [
    "tutor",
    "myProfile",
  ]);
  const profileDenied = useSessionAccessDenied({
    ...profile,
    denialKey: "tutor-settings-profile",
    queryKey: profileQueryKey,
  });
  if (profileDeniedState !== profileDenied)
    setProfileDeniedState(profileDenied);
  useSessionPageScroll({
    id: "tutor-settings-v1",
    ready: !!profile.data && !!me.data,
    enabled: !profileDenied,
  });
  const denialEvicted = useRef(false);
  useEffect(() => {
    if (!profileDenied) {
      denialEvicted.current = false;
      return;
    }
    if (denialEvicted.current) return;
    denialEvicted.current = true;
    queryClient.removeQueries({
      queryKey: trpcQueryKey(api.tutor.myProfile, ["tutor", "myProfile"]),
    });
  }, [profileDenied, queryClient]);

  const updateProfile = api.tutor.updateProfile.useMutation({
    onSuccess: async () => {
      // Acceptance locks only this section until a fresh authoritative snapshot is adopted.
      setProfileCommitted(true);
      await refreshProfile();
    },
    onSettled: () => {
      profileAdmission.current = false;
    },
  });

  const refreshMembership = async () => {
    await Promise.all([
      utils.tutor.me.invalidate(),
      utils.tutor.myStatusRequest.invalidate(),
    ]);
  };
  // The review owns synchronization: an accepted request must never become a
  // retryable write merely because the following membership reads fail.
  const optOut = api.tutor.requestOptOut.useMutation();
  const reentry = api.tutor.requestReentry.useMutation({
    onSuccess: refreshMembership,
    onSettled: () => {
      membershipAdmission.current = false;
    },
  });
  const recall = api.tutor.recallStatusRequest.useMutation({
    onSuccess: refreshMembership,
    onSettled: () => {
      membershipAdmission.current = false;
    },
  });

  // Profile form — seeded from the loaded profile.
  const [names, setNames] = useState(() => nameDraft(profile.data));
  const {
    ready: namePolicyReady,
    hasFields: editableNames,
    observe: observeNamePolicy,
  } = useNameFieldPresentation();
  const [originalNames, setOriginalNames] = useState(() =>
    nameDraft(profile.data),
  );
  const [legacyName, setLegacyName] = useState(() =>
    profile.data ? unsplitLegacyName(profile.data) : undefined,
  );
  const identity = personNameEdit(names, originalNames, legacyName);
  const [profileVersion, setProfileVersion] = useState(
    profile.data?.profileVersion,
  );
  const [profileDirty, setProfileDirty] = useState(false);
  const [optOutReason, setOptOutReason] = useState("");
  const [observedProfile, setObservedProfile] = useState(profile.data);
  // A pristine form follows newly delivered data; edited and accepted sections
  // retain their snapshot until their explicit reload/refresh adopts a new one.
  if (profile.data !== observedProfile) {
    setObservedProfile(profile.data);
    if (
      profile.data &&
      !profileDirty &&
      !profileCommitted &&
      !profileReloading
    ) {
      setNames(nameDraft(profile.data));
      setOriginalNames(nameDraft(profile.data));
      setLegacyName(unsplitLegacyName(profile.data));
      setProfileVersion(profile.data.profileVersion);
    }
  }
  const profileBlocked =
    profileDenied ||
    !profile.data ||
    !!profile.error ||
    profileCommitted ||
    profileReloading ||
    updateProfile.isPending;
  function adoptProfile(snapshot: RouterOutputs["tutor"]["myProfile"]) {
    setNames(nameDraft(snapshot));
    setOriginalNames(nameDraft(snapshot));
    setLegacyName(unsplitLegacyName(snapshot));
    setProfileVersion(snapshot.profileVersion);
    setProfileDirty(false);
  }
  async function refreshProfile() {
    setProfileReloading(true);
    try {
      await settleRefreshes([() => invalidateAndReport(utils.tutor.myProfile)]);
      const snapshot = await utils.tutor.myProfile.fetch(undefined, {
        staleTime: 0,
      });
      adoptProfile(snapshot);
      setProfileCommitted(false);
      setProfileSyncError(false);
    } catch {
      setProfileSyncError(true);
    } finally {
      setProfileReloading(false);
    }
  }
  async function reloadProfile() {
    if (
      profileAdmission.current ||
      profileReloading ||
      updateProfile.isPending ||
      profileCommitted
    )
      return;
    profileAdmission.current = true;
    setProfileReloading(true);
    try {
      const snapshot = await utils.tutor.myProfile.fetch(undefined, {
        staleTime: 0,
      });
      adoptProfile(snapshot);
      updateProfile.reset();
      setProfileSyncError(false);
    } catch {
      setProfileSyncError(true);
    } finally {
      profileAdmission.current = false;
      setProfileReloading(false);
    }
  }

  // Password form — two-step: verify the current password to get an emailed code, then submit
  // the code with the new password (step-up email 2FA).
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [code, setCode] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [pwError, setPwError] = useState<string | null>(null);

  const resetPasswordForm = () => {
    setCurrent("");
    setNext("");
    setConfirm("");
    setCode("");
    setSentTo(null);
    setPwError(null);
  };

  const requestCode = api.tutor.requestPasswordChangeCode.useMutation({
    onSuccess: (data) => setSentTo(data.email),
    onSettled: () => {
      passwordAdmission.current = false;
    },
  });
  const changePassword = api.tutor.changePassword.useMutation({
    onSuccess: () => {
      resetPasswordForm();
      signInAfterPasswordChange();
    },
    onSettled: () => {
      passwordAdmission.current = false;
    },
  });

  // Step 1: validate the new password locally, then ask for the emailed code.
  const sendCode = () => {
    if (
      passwordAdmission.current ||
      email2fa === undefined ||
      features.error ||
      requestCode.isPending ||
      changePassword.isPending
    )
      return;
    setPwError(null);
    if (next.length < NEW_PASSWORD_MIN_LENGTH) {
      setPwError(t("tutor.settings.pwTooShort"));
      return;
    }
    if (next.length > PASSWORD_MAX_LENGTH) {
      setPwError(t("tutor.settings.pwTooLong", { max: PASSWORD_MAX_LENGTH }));
      return;
    }
    if (next !== confirm) {
      setPwError(t("tutor.settings.pwMismatch"));
      return;
    }
    if (email2fa) {
      passwordAdmission.current = true;
      requestCode.mutate({ currentPassword: current });
    } else {
      // Email 2FA off — no emailed code step; change directly with the current password.
      passwordAdmission.current = true;
      changePassword.mutate({ currentPassword: current, newPassword: next });
    }
  };

  // Step 2: submit the new password with the emailed code.
  const submitPassword = () => {
    if (
      passwordAdmission.current ||
      email2fa === undefined ||
      features.error ||
      changePassword.isPending ||
      requestCode.isPending ||
      !code.trim()
    )
      return;
    if (next.length < NEW_PASSWORD_MIN_LENGTH) {
      setPwError(t("tutor.settings.pwTooShort"));
      return;
    }
    if (next.length > PASSWORD_MAX_LENGTH) {
      setPwError(t("tutor.settings.pwTooLong", { max: PASSWORD_MAX_LENGTH }));
      return;
    }
    if (next !== confirm) {
      setPwError(t("tutor.settings.pwMismatch"));
      return;
    }
    passwordAdmission.current = true;
    setPwError(null);
    changePassword.mutate({
      currentPassword: current,
      newPassword: next,
      code: code.trim(),
    });
  };
  const passwordBusy = requestCode.isPending || changePassword.isPending;
  const securityBlocked = email2fa === undefined || !!features.error;
  const membershipBusy =
    optOut.isPending || reentry.isPending || recall.isPending;
  const membershipBlocked =
    membershipBusy ||
    optOutReview.blocked(optOutKey) ||
    !!me.error ||
    !!statusReq.error ||
    !me.data ||
    statusReq.data === undefined;
  const optOutAllowedNow = useRef(false);
  const membershipIdentity = me.data?.id;
  const membershipIdentityNow = useRef(membershipIdentity);
  const optOutAllowed =
    !membershipBusy &&
    !me.error &&
    !statusReq.error &&
    !me.isFetching &&
    !statusReq.isFetching &&
    me.data?.status === "ACTIVE" &&
    statusReq.data === null;
  useLayoutEffect(() => {
    // Retained review callbacks read the latest committed authorization before
    // browser interaction; an abandoned render must not change their admission.
    membershipIdentityNow.current = membershipIdentity;
    optOutAllowedNow.current = optOutAllowed;
  }, [membershipIdentity, optOutAllowed]);
  const membershipDenied = [me.error, statusReq.error].some(
    (error) =>
      error?.data?.code === "FORBIDDEN" || error?.data?.code === "UNAUTHORIZED",
  );
  const { revoke: revokeOptOutReview } = optOutReview;
  useEffect(() => {
    if (membershipDenied) revokeOptOutReview();
  }, [membershipDenied, revokeOptOutReview]);
  const reviewOptOut = () => {
    if (
      membershipBlocked ||
      membershipAdmission.current ||
      !optOutAllowedNow.current
    )
      return;
    const tutor = me.data;
    if (!tutor) return;
    const reason = optOutReason.trim();
    optOutReview.open({
      key: optOutKey,
      title: t("tutor.settings.optOutBtn"),
      description: t("tutor.settings.optOutReviewHelp"),
      confirmLabel: t("tutor.settings.optOutBtn"),
      confirmVariant: "danger",
      confirmDelayMs: 3_000,
      successMessage: t("tutor.settings.optOutSubmitted"),
      details: (
        <div className="space-y-1">
          <p className="font-medium text-slate-900">{tutor.englishName}</p>
          {reason && (
            <>
              <p className="label">{t("tutor.settings.optOutReasonLabel")}</p>
              <p className="text-sm wrap-anywhere whitespace-pre-wrap">
                {reason}
              </p>
            </>
          )}
        </div>
      ),
      // The opening captures the reviewed reason, while final admission uses
      // current reads so a status/error change cannot submit a stale review.
      commit: async () => {
        if (
          !optOutAllowedNow.current ||
          membershipIdentityNow.current !== tutor.id ||
          membershipAdmission.current
        )
          throw new Error(recovery("loadFailed"));
        membershipAdmission.current = true;
        try {
          return await optOut.mutateAsync({ reason: reason || undefined });
        } finally {
          membershipAdmission.current = false;
        }
      },
      refresh: () =>
        settleRefreshes([
          () => invalidateAndReport(utils.tutor.me),
          () => invalidateAndReport(utils.tutor.myStatusRequest),
        ]),
      renderResult: (result) => {
        const request = result as RouterOutputs["tutor"]["requestOptOut"];
        return (
          <p>
            {request.eligibleAt
              ? t("tutor.settings.optOutPending", {
                  date: programFormat.dateTime(new Date(request.eligibleAt), {
                    dateStyle: "medium",
                  }),
                })
              : t("tutor.settings.optOutPendingNoDate")}
          </p>
        );
      },
      // A fresh request may be meaningful after the existing recall flow.
      repeatAfterRefresh: true,
    });
  };

  const initials = initialsOf(
    profile.data?.englishName,
    profile.data?.username,
    profile.data?.email,
  );

  return (
    <main
      id="main-content"
      className="mx-auto max-w-3xl space-y-6 px-4 py-6 sm:py-8 lg:px-6"
    >
      <div className="space-y-1">
        <Link
          href="/dashboard"
          className="link inline-flex min-h-11 items-center text-sm lg:min-h-8"
        >
          ← {t("tutor.settings.backToDashboard")}
        </Link>
        <h1 className="page-title">{t("tutor.settings.title")}</h1>
        <p className="muted">{t("tutor.settings.subtitle")}</p>
      </div>

      <SectionTabs
        label={t("tutor.settings.title")}
        value={section}
        onChange={setSection}
        items={[
          { value: "profile", label: t("account.sections.profile") },
          { value: "security", label: t("account.sections.security") },
          {
            value: "notifications",
            label: t("account.sections.notifications"),
          },
          { value: "membership", label: t("account.sections.membership") },
        ]}
      >
        {/* Hidden panels stay mounted so unsaved profile/password/membership drafts survive tab switches. */}
        <div hidden={section !== "profile"} className="space-y-6">
          {/* Profile */}
          <section className="card overflow-hidden">
            {(profileDenied || !profile.data || profile.error) && (
              <div className="px-5 py-5 sm:px-6">
                {profileDenied ? (
                  <StatePanel
                    kind="denied"
                    title={recovery("accessDenied")}
                    action={
                      <Button
                        disabled={profileReloading}
                        onClick={() => void reloadProfile()}
                      >
                        {recovery("retry")}
                      </Button>
                    }
                  >
                    {recovery("accessDeniedHelp")}
                  </StatePanel>
                ) : (
                  <QueryFeedback
                    hasData={!!profile.data}
                    loading={!profile.data && !profile.error}
                    error={!!profile.error}
                    retrying={profile.isFetching}
                    loadingTitle={recovery("loading")}
                    errorTitle={recovery(
                      profile.data ? "refreshFailed" : "loadFailed",
                    )}
                    retryLabel={recovery("retry")}
                    onRetry={() => void profile.refetch()}
                  />
                )}
              </div>
            )}
            {profile.data && !profileDenied && (
              <>
                <div className="from-accent-50 bg-gradient-to-br to-white px-5 py-5 sm:px-6">
                  <div className="flex items-start gap-4">
                    <div
                      aria-hidden
                      className="bg-accent-600 grid h-14 w-14 shrink-0 place-items-center rounded-full text-lg font-bold text-white shadow-sm ring-2 ring-white"
                    >
                      {initials}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <h2 className="truncate text-xl font-bold tracking-tight text-slate-900">
                          {profile.data.englishName || "—"}
                        </h2>
                        <span className="badge-slate">
                          {t("admin.users.roles.TUTOR")}
                        </span>
                      </div>
                      <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
                        <span className="text-accent-700 font-mono font-medium [overflow-wrap:anywhere]">
                          {profile.data.username
                            ? `@${profile.data.username}`
                            : t("academics.usernameMissing")}
                        </span>
                        {profile.data.email && (
                          <>
                            <span className="text-slate-300" aria-hidden>
                              {SYMBOLS.dot}
                            </span>
                            <span className="truncate text-slate-500">
                              {profile.data.email}
                            </span>
                          </>
                        )}
                      </p>
                    </div>
                  </div>
                </div>
                <div className="space-y-4 border-t border-slate-100 px-5 py-5 sm:px-6">
                  <form
                    aria-label={t("tutor.settings.profileHeading")}
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (
                        profileBlocked ||
                        profileAdmission.current ||
                        !namePolicyReady ||
                        !editableNames
                      )
                        return;
                      profileAdmission.current = true;
                      updateProfile.mutate({
                        ...identity.fields,
                        expectedProfileVersion: profileVersion,
                      });
                    }}
                  >
                    <FormSection
                      title={t("tutor.settings.profileHeading")}
                      busy={updateProfile.isPending || profileReloading}
                      disabled={profileBlocked}
                      actions={
                        editableNames ? (
                          <>
                            <Button
                              type="submit"
                              variant="primary"
                              disabled={profileBlocked || !namePolicyReady}
                            >
                              {t(
                                updateProfile.isPending
                                  ? "tutor.settings.saving"
                                  : "tutor.settings.save",
                              )}
                            </Button>
                            <Button
                              onClick={() => {
                                if (
                                  profileBlocked ||
                                  profileAdmission.current ||
                                  !profile.data
                                )
                                  return;
                                // Cancel explicitly discards this section only; sibling forms keep their drafts.
                                adoptProfile(profile.data);
                                updateProfile.reset();
                              }}
                            >
                              {t("uiPatterns.cancel")}
                            </Button>
                          </>
                        ) : undefined
                      }
                    >
                      <PersonNameFields
                        onPolicyAvailabilityChange={observeNamePolicy}
                        value={names}
                        legacyName={legacyName}
                        originalValue={originalNames}
                        onChange={(value) => {
                          setNames(value);
                          setProfileDirty(true);
                          updateProfile.reset();
                        }}
                      />
                    </FormSection>
                  </form>
                  {updateProfile.isSuccess && (
                    <p role="status" className="text-sm text-green-700">
                      {t("tutor.settings.saved")}
                    </p>
                  )}
                  {updateProfile.error && (
                    <p role="alert" className="text-sm text-red-600">
                      <ProfilePolicyError
                        message={updateProfile.error.message}
                      />
                    </p>
                  )}
                  {updateProfile.error?.data?.code === "CONFLICT" && (
                    <Button
                      disabled={profileReloading || updateProfile.isPending}
                      onClick={() => void reloadProfile()}
                    >
                      {t("accountProfile.reloadIdentity")}
                    </Button>
                  )}
                  {profileSyncError && (
                    <InlineNotice
                      tone="error"
                      announcement="alert"
                      action={
                        <Button
                          disabled={profileReloading}
                          onClick={() =>
                            void (profileCommitted
                              ? refreshProfile()
                              : reloadProfile())
                          }
                        >
                          {t("accountProfile.retryRefresh")}
                        </Button>
                      }
                    >
                      {t(
                        profileCommitted
                          ? "tutor.settings.profileSyncFailed"
                          : "participantRecovery.loadFailed",
                      )}
                    </InlineNotice>
                  )}
                </div>
              </>
            )}
          </section>

          <AcademicPanel actions={<SchoolDepartureAction />} />
        </div>

        <div hidden={section !== "security"} className="space-y-6">
          {/* Password — two-step: verify current password to email a code, then submit code + new pw. */}
          <section
            id="account-password"
            className="card scroll-mt-24 space-y-4 p-5 sm:p-6"
          >
        <div>
          <h2 className="section-title">
            {t("tutor.settings.passwordHeading")}
          </h2>
          {email2fa && (
            <p className="muted mt-1 text-sm">
              {t("account.password.twoFactorHint")}
            </p>
          )}
        </div>

        <QueryFeedback
          hasData={!!features.data}
          loading={!features.data && !features.error}
          error={!!features.error}
          retrying={features.isFetching}
          loadingTitle={recovery("loading")}
          errorTitle={recovery("loadFailed")}
          retryLabel={recovery("retry")}
          onRetry={() => void features.refetch()}
        />
        <fieldset
          disabled={passwordBusy || securityBlocked}
          className="min-w-0 space-y-4"
        >
          <label className="block space-y-1">
            <span className="label">{t("tutor.settings.currentPassword")}</span>
            <input
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
              type="password"
              autoComplete="current-password"
              disabled={!!sentTo}
              className="input"
            />
          </label>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="label">{t("tutor.settings.newPassword")}</span>
              <input
                value={next}
                onChange={(e) => setNext(e.target.value)}
                type="password"
                autoComplete="new-password"
                minLength={NEW_PASSWORD_MIN_LENGTH}
                maxLength={PASSWORD_MAX_LENGTH}
                disabled={!!sentTo}
                className="input"
              />
              <span className="muted text-xs">{t("tutor.settings.pwHelp")}</span>
            </label>
            <label className="block space-y-1">
              <span className="label">
                {t("tutor.settings.confirmPassword")}
              </span>
              <input
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                type="password"
                autoComplete="new-password"
                minLength={NEW_PASSWORD_MIN_LENGTH}
                maxLength={PASSWORD_MAX_LENGTH}
                disabled={!!sentTo}
                className="input"
              />
            </label>
          </div>

          {/* Step 2 appears once the code is emailed. */}
          {sentTo && (
            <div className="border-accent-200 bg-accent-50/60 space-y-2 rounded-lg border p-4">
              <p className="text-sm text-slate-700">
                {t("account.password.codeSent", { email: sentTo })}
              </p>
              <CodeInput
                purpose="email"
                value={code}
                onValueChange={setCode}
                aria-invalid={Boolean(
                  pwError ?? changePassword.error ?? requestCode.error,
                )}
                aria-describedby={
                  (pwError ?? changePassword.error ?? requestCode.error)
                    ? "tutor-password-error"
                    : undefined
                }
              />
              <button
                type="button"
                className="link text-xs"
                disabled={requestCode.isPending}
                onClick={() => {
                  if (passwordBusy || passwordAdmission.current) return;
                  passwordAdmission.current = true;
                  requestCode.mutate({ currentPassword: current });
                }}
              >
                {t("account.password.resend")}
              </button>
            </div>
          )}

          <FormActions>
            {!sentTo ? (
              <Button
                variant="primary"
                disabled={
                  (email2fa
                    ? requestCode.isPending
                    : changePassword.isPending) ||
                  !current ||
                  !next ||
                  !confirm
                }
                onClick={sendCode}
              >
                {email2fa
                  ? requestCode.isPending
                    ? t("account.password.sending")
                    : t("account.password.sendCode")
                  : changePassword.isPending
                    ? t("tutor.settings.changing")
                    : t("tutor.settings.changePasswordBtn")}
              </Button>
            ) : (
              <>
                <Button
                  variant="primary"
                  disabled={passwordBusy || !code.trim()}
                  onClick={submitPassword}
                >
                  {changePassword.isPending
                    ? t("tutor.settings.changing")
                    : t("tutor.settings.changePasswordBtn")}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={passwordBusy}
                  onClick={resetPasswordForm}
                >
                  {t("account.password.cancel")}
                </Button>
              </>
            )}
            {changePassword.isSuccess && (
              <span className="text-sm text-green-700">
                {t("tutor.settings.passwordChanged")}
              </span>
            )}
            {(pwError ?? changePassword.error ?? requestCode.error) && (
              <span
                id="tutor-password-error"
                role="alert"
                className="text-sm text-red-700"
              >
                {pwError ??
                  changePassword.error?.message ??
                  (requestCode.error?.data?.emailDeliveryFailed
                    ? t("account.password.deliveryFailed")
                    : requestCode.error?.message)}
              </span>
            )}
          </FormActions>
        </fieldset>
      </section>

          <AccountEmails />
          <TwoFactorSettings />
        </div>

        <div hidden={section !== "notifications"} className="space-y-6">
          <EmailPreferences />
        </div>

        <div
          id="tutor-membership"
          hidden={section !== "membership"}
          className="scroll-mt-24 space-y-6"
        >
          {/* Membership — opt-out / reentry */}
          <section
            data-tone={
              !statusReq.data && me.data?.status === "ACTIVE"
                ? "warning"
                : undefined
            }
            className={`card space-y-4 p-5 sm:p-6 ${!statusReq.data && me.data?.status === "ACTIVE" ? "warning-surface" : ""}`}
          >
        <h2 className="section-title">
          {t("tutor.settings.membershipHeading")}
        </h2>
        <QueryFeedback
          hasData={!!me.data && statusReq.data !== undefined}
          loading={!me.data || statusReq.data === undefined}
          error={!!me.error || !!statusReq.error}
          retrying={me.isFetching || statusReq.isFetching}
          loadingTitle={recovery("loading")}
          errorTitle={recovery("loadFailed")}
          retryLabel={recovery("retry")}
          onRetry={() => {
            if (me.error) void me.refetch();
            if (statusReq.error) void statusReq.refetch();
          }}
        />

        {statusReq.data === undefined || !me.data ? null : statusReq.data ? (
          // There's an open request — show its state + a recall control.
          <div className="space-y-3">
            <p className="text-sm text-slate-700">
              {statusReq.data.kind === "OPT_OUT"
                ? statusReq.data.eligibleAt
                  ? t("tutor.settings.optOutPending", {
                      date: programFormat.dateTime(
                        new Date(statusReq.data.eligibleAt),
                        { dateStyle: "medium" },
                      ),
                    })
                  : t("tutor.settings.optOutPendingNoDate")
                : t("tutor.settings.reentryPending")}
            </p>
            <button
              className="btn-secondary"
              disabled={membershipBlocked}
              onClick={() => {
                if (
                  membershipBlocked ||
                  membershipAdmission.current ||
                  !statusReq.data
                )
                  return;
                membershipAdmission.current = true;
                recall.mutate({ requestId: statusReq.data.id });
              }}
            >
              {t("tutor.settings.recall")}
            </button>
            {recall.error && (
              <p className="text-sm text-red-600">{recall.error.message}</p>
            )}
          </div>
        ) : me.data?.status === "ACTIVE" ? (
          // Active tutor — offer opt-out (with optional reason).
          <div className="space-y-3">
            <p id="tutor-opt-out-help" className="muted text-sm">
              {t("tutor.settings.optOutHelp")}
            </p>
            <label className="block space-y-1" htmlFor="tutor-opt-out-reason">
              <span className="label">
                {t("tutor.settings.optOutReasonLabel")}
              </span>
              <textarea
                id="tutor-opt-out-reason"
                aria-describedby="tutor-opt-out-help"
                disabled={membershipBlocked}
                value={optOutReason}
                onChange={(e) => setOptOutReason(e.target.value)}
                className="textarea w-full"
                rows={2}
                maxLength={1000}
              />
            </label>
            <button
              className="btn-danger"
              disabled={membershipBlocked}
              onClick={reviewOptOut}
            >
              {t("tutor.settings.optOutBtn")}
            </button>
          </div>
        ) : me.data?.status === "OPTED_OUT" ? (
          // Opted out — offer reentry.
          <div className="space-y-3">
            <p className="muted text-sm">{t("tutor.settings.reentryHelp")}</p>
            <button
              className="btn-primary"
              disabled={membershipBlocked}
              onClick={() => {
                if (membershipBlocked || membershipAdmission.current) return;
                membershipAdmission.current = true;
                reentry.mutate({});
              }}
            >
              {t("tutor.settings.reentryBtn")}
            </button>
            {reentry.error && (
              <p role="alert" className="text-sm text-red-600">
                <AcademicError message={reentry.error.message} selfService />
              </p>
            )}
          </div>
        ) : (
          // Graduated / archived — informational only.
          <p className="muted text-sm">
            {t("tutor.settings.statusNote", {
              status: me.data ? t(`tutor.status.${me.data.status}`) : "",
            })}
          </p>
        )}
          </section>
          <section className="card space-y-3 p-5 sm:p-6">
            <h2 className="section-title">
              {t("accountInvitation.addAccess")}
            </h2>
            <p className="muted text-sm">
              {t("accountInvitation.addAccessHelp")}
            </p>
            <Link className="btn-secondary" href="/register">
              {t("accountInvitation.code")}
            </Link>
          </section>
        </div>
      </SectionTabs>
      {!membershipDenied && optOutReview.dialog}
    </main>
  );
}
