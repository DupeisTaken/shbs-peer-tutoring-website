"use client";
import {
  NEW_PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
} from "~/lib/password-contract";
import { CodeInput } from "~/app/_components/ui/code-field";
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

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { useSessionAccessDenied } from "./session-view-state";

import { Button } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { FormSection, InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { SectionTabs } from "./ui/section-tabs";
import { QueryFeedback } from "./ui/query-feedback";
import { MembershipEditor } from "./membership-editor";
import { TutorMembershipSection } from "./tutor-membership-section";
import { CrewMembershipSection } from "./crew-membership-section";
import { useSafeLocale } from "./use-safe-locale";
import {
  localizeAccountErrorOrFallback,
  localizeClientError,
} from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { useSessionPageScroll } from "./session-view-state";
import { SchoolDepartureAction } from "~/app/_components/school-departure";
import { AcademicPanel } from "./academic-profile";
import { accountMembership } from "~/lib/account-membership";
import { ProfilePolicyError } from "~/app/_components/profile-policy";
import { api } from "~/trpc/react";
import { SYMBOLS } from "~/lib/symbols";
import { signInAfterPasswordChange } from "~/lib/password-session";
import { TwoFactorSettings } from "~/app/_components/two-factor-settings";
import {
  AccountEmails,
  EmailPreferences,
} from "~/app/_components/account-emails";

/** Monogram initials for the identity pass — first+last initial, else the first two characters
 *  of whatever handle we have. Always uppercase; never empty. */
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

type AccountSection = "profile" | "security" | "notifications" | "access";

function sectionForAccountHash(hash: string): AccountSection | null {
  switch (hash.replace(/^#/, "")) {
    case "notification-preferences":
      return "notifications";
    case "account-password":
    case "associated-emails":
    case "account-twofactor":
      return "security";
    case "account-access":
    case "account-roles":
    case "tutor-membership":
    case "crew-membership":
      return "access";
    case "academic-details":
      return "profile";
    default:
      return null;
  }
}

/**
 * Unified self-service account settings for every role at `/my-account`.
 * Combines Profile, Security & Emails, Notifications, and Access & Membership
 * (including Tutor opt-out / recall / reentry when the account has an eligible
 * linked Tutor record).
 */
export function AccountSettings({ embedded = false }: { embedded?: boolean }) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const router = useRouter();
  const queryClient = useQueryClient();
  const recovery = useTranslations("participantRecovery");
  const [section, setSection] = useState<AccountSection>("profile");
  const [identityDeniedState, setIdentityDeniedState] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<AccountSection>(section);
  useLayoutEffect(() => {
    sectionRef.current = section;
  }, [section]);
  const pendingHashRef = useRef<{ id: string; section: AccountSection } | null>(
    null,
  );
  const scrollCleanupRef = useRef<(() => void) | null>(null);

  const cancelPendingHashScroll = useCallback(() => {
    pendingHashRef.current = null;
    scrollCleanupRef.current?.();
    scrollCleanupRef.current = null;
  }, []);

  const schedulePendingHashScroll = useCallback(() => {
    scrollCleanupRef.current?.();
    scrollCleanupRef.current = null;
    const pending = pendingHashRef.current;
    if (!pending) return;

    let cancelled = false;
    let frame: number | undefined;
    let observer: MutationObserver | null = null;
    let timeout: ReturnType<typeof setTimeout> | undefined;

    const detach = () => {
      if (cancelled) return;
      cancelled = true;
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      if (timeout !== undefined) clearTimeout(timeout);
      observer?.disconnect();
      observer = null;
      window.removeEventListener("wheel", cancelOnGesture);
      window.removeEventListener("touchstart", cancelOnGesture);
      window.removeEventListener("pointerdown", cancelOnGesture);
      window.removeEventListener("keydown", cancelOnGesture);
      if (scrollCleanupRef.current === detach) {
        scrollCleanupRef.current = null;
      }
    };

    const cancelOnGesture = () => {
      if (pendingHashRef.current === pending) {
        pendingHashRef.current = null;
      }
      detach();
    };

    const tryScroll = (): boolean => {
      if (
        cancelled ||
        pendingHashRef.current !== pending ||
        window.location.hash.replace(/^#/, "") !== pending.id
      ) {
        detach();
        return true;
      }
      if (sectionRef.current !== pending.section) return false;
      const element = document.getElementById(pending.id);
      if (!element || element.closest("[hidden]")) return false;
      observer?.disconnect();
      observer = null;
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        if (
          cancelled ||
          pendingHashRef.current !== pending ||
          window.location.hash.replace(/^#/, "") !== pending.id
        ) {
          detach();
          return;
        }
        const currentElement = document.getElementById(pending.id);
        if (!currentElement || currentElement.closest("[hidden]")) {
          detach();
          return;
        }
        currentElement.scrollIntoView?.({ block: "start" });
        pendingHashRef.current = null;
        detach();
      });
      return true;
    };

    scrollCleanupRef.current = detach;
    window.addEventListener("wheel", cancelOnGesture, { passive: true });
    window.addEventListener("touchstart", cancelOnGesture, { passive: true });
    window.addEventListener("pointerdown", cancelOnGesture, { passive: true });
    window.addEventListener("keydown", cancelOnGesture, { passive: true });

    if (!tryScroll()) {
      if (typeof MutationObserver === "function") {
        observer = new MutationObserver(() => {
          tryScroll();
        });
        observer.observe(rootRef.current ?? document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["id", "hidden"],
        });
      }
      timeout = setTimeout(cancelOnGesture, 5_000);
    }
  }, []);

  useEffect(() => {
    const syncHash = () => {
      const hash = window.location.hash;
      const target = sectionForAccountHash(hash);
      if (!target) {
        const tabParam = new URLSearchParams(window.location.search).get("tab");
        if (
          tabParam === "profile" ||
          tabParam === "security" ||
          tabParam === "notifications" ||
          tabParam === "access"
        ) {
          setSection(tabParam);
        }
        cancelPendingHashScroll();
        return;
      }
      const id = hash.slice(1);
      if (!id) {
        cancelPendingHashScroll();
        return;
      }
      pendingHashRef.current = { id, section: target };
      setSection(target);
      schedulePendingHashScroll();
    };
    syncHash();
    window.addEventListener("hashchange", syncHash);
    return () => {
      window.removeEventListener("hashchange", syncHash);
      cancelPendingHashScroll();
    };
  }, [cancelPendingHashScroll, schedulePendingHashScroll]);
  const me = api.account.me.useQuery(undefined, {
    enabled: !identityDeniedState,
  });
  const features = api.program.features.useQuery();
  const email2fa = features.data?.EMAIL_2FA;
  const passwordSubmitting = useRef(false);

  // A synchronous guard covers the interval before mutation state disables the form.
  const nameSubmitting = useRef(false);
  const [nameReloading, setNameReloading] = useState(false);
  const [nameCommitted, setNameCommitted] = useState(false);
  const [nameSyncError, setNameSyncError] = useState(false);
  const meQueryKey = trpcQueryKey(api.account.me, ["account", "me"]);
  const identityDenied = useSessionAccessDenied({
    ...me,
    denialKey: "account-settings-me",
    queryKey: meQueryKey,
  });
  if (identityDeniedState !== identityDenied)
    setIdentityDeniedState(identityDenied);
  useSessionPageScroll({
    id: "account-settings-v1",
    ready: !!me.data && !!features.data,
    enabled: !identityDenied,
  });
  const denialEvicted = useRef(false);
  useEffect(() => {
    // Sibling academic/security owners subscribe to this query. Evict once per denial
    // episode so an enabled sibling cannot turn recreated denied reads into a loop.
    if (!identityDenied) {
      denialEvicted.current = false;
      return;
    }
    if (denialEvicted.current) return;
    denialEvicted.current = true;
    queryClient.removeQueries({
      queryKey: trpcQueryKey(api.account.me, ["account", "me"]),
    });
  }, [identityDenied, queryClient]);
  const updateName = api.account.updateName.useMutation({
    onSettled: () => {
      nameSubmitting.current = false;
    },
    onSuccess: async () => {
      // A committed write stays locked until its refreshed authoritative version is adopted.
      setNameCommitted(true);
      await refreshIdentity(true);
    },
  });

  // A pristine form is derived from the account read. The first edit captures
  // names and version together; background reads cannot replace that draft.
  const [draft, setDraft] = useState<{
    ownerId: string;
    names: ReturnType<typeof nameDraft>;
    originalNames: ReturnType<typeof nameDraft>;
    legacyName: string | null | undefined;
    version: number;
  } | null>(null);
  if (draft && me.data && draft.ownerId !== me.data.id) setDraft(null);
  const isDraftClean =
    !!draft &&
    draft.names.firstName === draft.originalNames.firstName &&
    draft.names.lastName === draft.originalNames.lastName &&
    draft.names.preferredName === draft.originalNames.preferredName &&
    draft.names.alternativeNames === draft.originalNames.alternativeNames;
  const names = draft?.names ?? nameDraft(me.data);
  const originalNames = draft?.originalNames ?? nameDraft(me.data);
  const legacyName = draft
    ? draft.legacyName
    : me.data && unsplitLegacyName(me.data);
  const nameDraftVersion = draft?.version ?? me.data?.profileVersion;
  const accountId = me.data?.id;
  const owner = useRef(accountId);
  const active = useRef(true);
  useLayoutEffect(() => {
    if (accountId) owner.current = accountId;
  }, [accountId]);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const {
    ready: namePolicyReady,
    states: nameStates,
    hasFields: editableNames,
    observe: observeNamePolicy,
  } = useNameFieldPresentation();
  const {
    formRef: nameFormRef,
    attempted: nameAttempted,
    markAttempted: markNameAttempted,
    resetValidation: resetNameValidation,
  } = useFormValidation<HTMLFormElement>();
  const {
    formRef: pwFieldsetRef,
    attempted: pwAttempted,
    markAttempted: markPwAttempted,
    resetValidation: resetPwValidation,
  } = useFormValidation<HTMLFieldSetElement>();
  const validationText = useTranslations("formValidation");
  const identity = personNameEdit(names, originalNames, legacyName);
  const name = identity.name;
  const nameBusy =
    !me.data ||
    updateName.isPending ||
    nameReloading ||
    nameCommitted ||
    identityDenied ||
    !!me.error;
  if (
    draft &&
    me.data &&
    me.data.profileVersion > draft.version &&
    isDraftClean &&
    !updateName.error &&
    !nameCommitted &&
    !updateName.isPending &&
    !nameReloading
  ) {
    // Discard the reverted clean draft so names and version both adopt fresh me.data atomically.
    setDraft(null);
  }
  async function refreshIdentity(afterWrite = false) {
    if (nameReloading || (!afterWrite && nameSubmitting.current)) return;
    if (!afterWrite) nameSubmitting.current = true;
    const requestedOwner = owner.current;
    setNameReloading(true);
    try {
      const result = await me.refetch();
      // Cached data returned with a failed read never authorizes discarding a draft.
      if (!result.isSuccess || !result.data)
        throw new Error("Identity refresh failed");
      if (
        !active.current ||
        (requestedOwner &&
          (owner.current !== requestedOwner ||
            result.data.id !== requestedOwner)) ||
        (!requestedOwner && owner.current && result.data.id !== owner.current)
      )
        return;
      setDraft(null);
      setNameCommitted(false);
      setNameSyncError(false);
      if (!afterWrite) updateName.reset();
      router.refresh();
    } catch {
      setNameSyncError(true);
    } finally {
      if (!afterWrite) nameSubmitting.current = false;
      setNameReloading(false);
    }
  }
  const cancelNameDraft = () => {
    if (nameBusy || nameSubmitting.current) return;
    // Cancel is an explicit discard. Background refreshes alone never adopt a new version.
    setDraft(null);
    updateName.reset();
  };

  // Password form — a two-step flow: verify the current password to get an emailed code, then
  // submit the code with the new password (step-up email 2FA).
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
    resetPwValidation();
  };

  const [codeSentSeq, setCodeSentSeq] = useState(0);
  const requestCode = api.account.requestPasswordChangeCode.useMutation({
    onSuccess: (data) => {
      setSentTo(data.email);
      setCodeSentSeq((value) => value + 1);
    },
    onSettled: () => {
      passwordSubmitting.current = false;
    },
  });
  const changePassword = api.account.changePassword.useMutation({
    onSuccess: () => {
      resetPasswordForm();
      signInAfterPasswordChange();
    },
    onSettled: () => {
      passwordSubmitting.current = false;
    },
  });

  const currentPasswordMissing = !current;
  const nextPasswordError = !next
    ? validationText("enterPassword")
    : next.length < NEW_PASSWORD_MIN_LENGTH
      ? t("tutor.settings.pwTooShort")
      : next.length > PASSWORD_MAX_LENGTH
        ? t("tutor.settings.pwTooLong", { max: PASSWORD_MAX_LENGTH })
        : null;
  const confirmPasswordError = !confirm
    ? validationText("enterPassword")
    : next !== confirm
      ? t("tutor.settings.pwMismatch")
      : null;
  const codeMissing = Boolean(sentTo) && !code.trim();

  // Step 1: validate the new password locally, then ask for the emailed code.
  const sendCode = () => {
    if (
      passwordSubmitting.current ||
      email2fa === undefined ||
      features.error ||
      requestCode.isPending ||
      changePassword.isPending
    )
      return;
    setPwError(null);
    if (currentPasswordMissing || nextPasswordError || confirmPasswordError) {
      markPwAttempted();
      return;
    }
    resetPwValidation();
    passwordSubmitting.current = true;
    if (email2fa) {
      requestCode.mutate({ currentPassword: current });
    } else {
      // Email 2FA off — no emailed code step; change directly with the current password.
      changePassword.mutate({ currentPassword: current, newPassword: next });
    }
  };

  // Step 2: submit the new password with the emailed code.
  const submitPassword = () => {
    if (
      passwordSubmitting.current ||
      email2fa === undefined ||
      features.error ||
      requestCode.isPending ||
      changePassword.isPending
    )
      return;
    if (codeMissing || nextPasswordError || confirmPasswordError) {
      markPwAttempted();
      return;
    }
    resetPwValidation();
    passwordSubmitting.current = true;
    setPwError(null);
    changePassword.mutate({
      currentPassword: current,
      newPassword: next,
      code: code.trim(),
    });
  };

  const role = me.data?.role;
  const roleBadge = role === "HEAD" ? "badge-green" : "badge-slate";
  const initials = initialsOf(me.data?.name, me.data?.username, me.data?.email);
  const passwordBusy = requestCode.isPending || changePassword.isPending;
  const hasEligibleTutor =
    !!me.data?.tutor &&
    !me.data.tutorAccessRevoked &&
    (!["HEAD", "ADMIN", "COORDINATOR", "VIEWER"].includes(me.data.role) ||
      me.data.tutor.status !== "ARCHIVED");
  const hasEligibleCrew = Boolean(
    features.data?.CREW &&
      me.data?.crewStatus !== null &&
      me.data?.crewStatus !== undefined,
  );

  useEffect(() => {
    const pending = pendingHashRef.current;
    if (!pending) return;
    if (
      pending.id === "account-roles" &&
      (identityDenied ||
        (me.data !== undefined && accountMembership(me.data).rank !== "NONE"))
    ) {
      cancelPendingHashScroll();
      return;
    }
    if (
      pending.id === "tutor-membership" &&
      (identityDenied || (me.data !== undefined && !hasEligibleTutor))
    ) {
      cancelPendingHashScroll();
      return;
    }
    if (
      pending.id === "crew-membership" &&
      (identityDenied ||
        (me.data !== undefined &&
          features.data !== undefined &&
          !hasEligibleCrew))
    ) {
      cancelPendingHashScroll();
      return;
    }
    if (section === pending.section) {
      schedulePendingHashScroll();
    }
  }, [
    section,
    me.data,
    features.data,
    identityDenied,
    hasEligibleTutor,
    hasEligibleCrew,
    cancelPendingHashScroll,
    schedulePendingHashScroll,
  ]);

  return (
    // A VIEWER may still manage their OWN login here — this self-service page is intentionally
    // interactive for everyone (the read-only treatment hides cross-program mutation panels, not
    // your own account controls).
    <div ref={rootRef} className="max-w-3xl space-y-5">
      {/* Embedded workspaces own the page title and navigation; the security flows are shared. */}
      {!embedded && (
        <div>
          <h1 className="page-title">{t("account.title")}</h1>
          <p className="muted mt-1">{t("account.subtitle")}</p>
        </div>
      )}

      <SectionTabs
        label={t("account.title")}
        value={section}
        onChange={(next) => {
          cancelPendingHashScroll();
          if (typeof window !== "undefined" && window.location.hash) {
            window.history.replaceState(
              window.history.state,
              "",
              `${window.location.pathname}${window.location.search}`,
            );
          }
          setSection(next);
        }}
        items={[
          { value: "profile", label: t("account.sections.profile") },
          { value: "security", label: t("account.sections.security") },
          {
            value: "notifications",
            label: t("account.sections.notifications"),
          },
          { value: "access", label: t("account.sections.access") },
        ]}
      >
        {/* Hidden panels stay mounted so switching sections never discards unsaved drafts. */}
        <div hidden={section !== "profile"} className="space-y-5">
          {/* Identity pass — the account's monogram, name, @handle (its call-sign) and role. */}
          <section className="card overflow-hidden">
        {(identityDenied || !me.data || me.error) && (
          <div className="p-4 sm:p-5">
            {identityDenied ? (
              <StatePanel
                kind="denied"
                title={recovery("accessDenied")}
                action={
                  <Button
                    disabled={nameReloading}
                    onClick={() => void refreshIdentity()}
                  >
                    {recovery("retry")}
                  </Button>
                }
              >
                {recovery("accessDeniedHelp")}
              </StatePanel>
            ) : (
              <QueryFeedback
                hasData={!!me.data}
                loading={!me.data && !me.error}
                error={!!me.error}
                retrying={me.isFetching}
                loadingTitle={recovery("loading")}
                errorTitle={recovery(me.data ? "refreshFailed" : "loadFailed")}
                retryLabel={recovery("retry")}
                onRetry={() => void me.refetch()}
              />
            )}
          </div>
        )}
        {me.data && !identityDenied && (
          <>
            <div className="from-accent-50 bg-gradient-to-br to-white px-4 py-4 sm:px-5">
              <div className="flex items-center gap-3.5">
                <div
                  aria-hidden
                  className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-[color:var(--action-background)] text-base font-bold text-white shadow-sm ring-2 ring-white"
                >
                  {initials}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <h2 className="truncate text-lg font-bold tracking-tight text-slate-900">
                      {me.data?.name ?? "—"}
                    </h2>
                    {role && (
                      <span className={roleBadge}>
                        {t(`admin.users.roles.${role}`)}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
                    <span
                      translate="no"
                      className="text-accent-700 font-mono font-medium"
                    >
                      {me.data?.username
                        ? `@${me.data.username}`
                        : t("academics.usernameMissing")}
                    </span>
                    {me.data?.email && (
                      <>
                        <span className="text-slate-300" aria-hidden>
                          {SYMBOLS.dot}
                        </span>
                        <span className="truncate text-slate-600">
                          {me.data.email}
                        </span>
                      </>
                    )}
                  </p>
                  {me.data?.username && (
                    <p className="muted mt-1 text-xs">
                      {t("account.usernameManagedByStaff")} (
                      <span translate="no" className="font-mono">
                        @{me.data.username}
                      </span>
                      )
                    </p>
                  )}
                </div>
              </div>
            </div>

            {/* Identity uses one deliberate commit; security and membership retain independent authority. */}
            <div className="space-y-4 border-t border-slate-100 p-4 sm:p-5">
              <form
                ref={nameFormRef}
                noValidate
                onSubmit={(event) => {
                  event.preventDefault();
                  if (
                    nameBusy ||
                    nameSubmitting.current ||
                    !namePolicyReady ||
                    !editableNames ||
                    !me.data
                  )
                    return;
                  if (
                    hasPersonNameErrors(names, nameStates, {
                      originalValue: originalNames,
                      legacyName,
                    })
                  ) {
                    markNameAttempted();
                    return;
                  }
                  resetNameValidation();
                  if (!draft) {
                    setDraft({
                      ownerId: me.data.id,
                      names,
                      originalNames,
                      legacyName,
                      version: me.data.profileVersion,
                    });
                  }
                  nameSubmitting.current = true;
                  updateName.mutate(
                    {
                      ...identity.fields,
                      name,
                      expectedProfileVersion: nameDraftVersion,
                    },
                    {},
                  );
                }}
              >
                <FormSection
                  title={t("uiPatterns.profile")}
                  busy={nameBusy}
                  disabled={nameBusy}
                  actions={
                    editableNames ? (
                      <>
                        <Button
                          type="submit"
                          variant="primary"
                          disabled={!me.data || !namePolicyReady}
                        >
                          {t(
                            updateName.isPending
                              ? "tutor.settings.saving"
                              : "uiPatterns.saveProfile",
                          )}
                        </Button>
                        <Button
                          onClick={() => {
                            resetNameValidation();
                            cancelNameDraft();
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
                    showValidation={nameAttempted}
                    onChange={(value) => {
                      if (!me.data) return;
                      setDraft({
                        ownerId: me.data.id,
                        names: value,
                        originalNames,
                        legacyName,
                        version: nameDraftVersion ?? me.data.profileVersion,
                      });
                      if (updateName.isSuccess) updateName.reset();
                    }}
                    legacyName={legacyName}
                    originalValue={originalNames}
                  />
                  {updateName.isSuccess && (
                    <StatusToast
                      tone="success"
                      announcement="status"
                      onDismiss={() => updateName.reset?.()}
                    >
                      {t("tutor.settings.saved")}
                    </StatusToast>
                  )}
                  {updateName.error && (
                    <StatusToast
                      key={updateName.error.message}
                      tone="error"
                      announcement="alert"
                      autoDismiss={updateName.error.data?.code !== "CONFLICT"}
                      onDismiss={
                        updateName.error.data?.code === "CONFLICT"
                          ? undefined
                          : () => updateName.reset?.()
                      }
                    >
                      <ProfilePolicyError message={updateName.error.message} />
                    </StatusToast>
                  )}
                  {updateName.error?.data?.code === "CONFLICT" && (
                    <Button onClick={() => void refreshIdentity()}>
                      {t("accountProfile.reloadIdentity")}
                    </Button>
                  )}
                </FormSection>
              </form>
              {nameSyncError && (
                <InlineNotice
                  tone="error"
                  announcement="alert"
                  action={
                    <Button
                      disabled={nameReloading || updateName.isPending}
                      onClick={() => void refreshIdentity()}
                    >
                      {t("accountProfile.retryRefresh")}
                    </Button>
                  }
                >
                  {t(
                    nameCommitted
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

        <div hidden={section !== "security"} className="space-y-5">
          {/* Password — two-step: verify current password to email a code, then submit code + new pw. */}
          <section
            id="account-password"
            className="card scroll-mt-24 space-y-4 p-4 sm:p-5"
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
          ref={pwFieldsetRef}
          disabled={passwordBusy || email2fa === undefined || !!features.error}
          className="min-w-0 space-y-4"
        >
          <div className="sm:max-w-[calc(50%-0.5rem)]">
            <label className="block space-y-1">
              <span className="label">{t("tutor.settings.currentPassword")}</span>
              <input
                value={current}
                onChange={(e) => setCurrent(e.target.value)}
                type="password"
                autoComplete="current-password"
                disabled={!!sentTo}
                aria-invalid={
                  pwAttempted && currentPasswordMissing ? true : undefined
                }
                aria-describedby={
                  pwAttempted && currentPasswordMissing
                    ? "account-current-pw-error"
                    : undefined
                }
                className="input min-h-11 lg:min-h-10"
              />
            </label>
            <FieldError id="account-current-pw-error">
              {pwAttempted && currentPasswordMissing
                ? validationText("enterPassword")
                : null}
            </FieldError>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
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
                  aria-invalid={
                    pwAttempted && Boolean(nextPasswordError) ? true : undefined
                  }
                  aria-describedby={
                    pwAttempted && Boolean(nextPasswordError)
                      ? "account-new-pw-help account-new-pw-error"
                      : "account-new-pw-help"
                  }
                  className="input min-h-11 lg:min-h-10"
                />
              </label>
              <FieldError id="account-new-pw-error">
                {pwAttempted ? nextPasswordError : null}
              </FieldError>
              <span id="account-new-pw-help" className="muted mt-1 block text-xs">
                {t("tutor.settings.pwHelp")}
              </span>
            </div>
            <div>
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
                  aria-invalid={
                    pwAttempted && Boolean(confirmPasswordError)
                      ? true
                      : undefined
                  }
                  aria-describedby={
                    pwAttempted && Boolean(confirmPasswordError)
                      ? "account-confirm-pw-error"
                      : undefined
                  }
                  className="input min-h-11 lg:min-h-10"
                />
              </label>
              <FieldError id="account-confirm-pw-error">
                {pwAttempted ? confirmPasswordError : null}
              </FieldError>
            </div>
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
                  (pwAttempted && codeMissing) ||
                    Boolean(pwError ?? changePassword.error ?? requestCode.error),
                )}
                aria-describedby={
                  pwAttempted && codeMissing
                    ? "account-pw-code-error"
                    : (pwError ?? changePassword.error ?? requestCode.error)
                      ? "account-password-error"
                      : undefined
                }
              />
              <FieldError id="account-pw-code-error">
                {pwAttempted && codeMissing
                  ? validationText("enterCode")
                  : null}
              </FieldError>
              <button
                type="button"
                className="link text-xs"
                disabled={requestCode.isPending}
                onClick={() => {
                  if (passwordBusy || passwordSubmitting.current) return;
                  passwordSubmitting.current = true;
                  requestCode.mutate({ currentPassword: current });
                }}
              >
                {t("account.password.resend")}
              </button>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3 border-t border-slate-100 pt-4">
            {!sentTo ? (
              <button
                type="button"
                className="btn-primary control-standard"
                disabled={
                  email2fa
                    ? requestCode.isPending
                    : changePassword.isPending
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
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="btn-primary control-standard"
                  disabled={changePassword.isPending}
                  onClick={submitPassword}
                >
                  {changePassword.isPending
                    ? t("tutor.settings.changing")
                    : t("tutor.settings.changePasswordBtn")}
                </button>
                <button
                  type="button"
                  className="btn-secondary control-standard"
                  onClick={resetPasswordForm}
                  disabled={passwordBusy}
                >
                  {t("account.password.cancel")}
                </button>
              </>
            )}
          </div>
        </fieldset>
        {codeSentSeq > 0 && sentTo && !changePassword.isSuccess && (
          <StatusToast
            key={`pw-code-${codeSentSeq}`}
            tone="success"
            announcement="status"
            onDismiss={() => setCodeSentSeq(0)}
          >
            {t("account.password.codeSent", { email: sentTo })}
          </StatusToast>
        )}
        {changePassword.isSuccess && (
          <StatusToast
            tone="success"
            announcement="status"
            onDismiss={() => changePassword.reset?.()}
          >
            {t("tutor.settings.passwordChanged")}
          </StatusToast>
        )}
        {(pwError ?? changePassword.error ?? requestCode.error) && (
          <StatusToast
            id="account-password-error"
            tone="error"
            announcement="alert"
            onDismiss={() => {
              setPwError(null);
              changePassword.reset?.();
              requestCode.reset?.();
            }}
          >
            {pwError
              ? localizeAccountErrorOrFallback(
                  pwError,
                  locale,
                  formatClientError({ message: pwError }, t),
                )
              : changePassword.error
                ? localizeClientError(
                    changePassword.error,
                    locale,
                    formatClientError(changePassword.error, t),
                  )
                : requestCode.error?.data?.emailDeliveryFailed
                  ? t("account.password.deliveryFailed")
                  : requestCode.error
                    ? localizeClientError(
                        requestCode.error,
                        locale,
                        formatClientError(requestCode.error, t),
                      )
                    : null}
          </StatusToast>
        )}
      </section>

          <AccountEmails />
          <TwoFactorSettings />
        </div>

        <div hidden={section !== "notifications"} className="space-y-5">
          <EmailPreferences />
        </div>

        <div
          id="account-access"
          className={section === "access" ? "scroll-mt-24 space-y-5" : ""}
        >
          {/* Participant badge requests cannot carry a management rank. Staff edits use Users & Roles. */}
          {me.data &&
            !identityDenied &&
            accountMembership(me.data).rank === "NONE" && (
              <div hidden={section !== "access"}>
                <MembershipEditor
                  id="account-roles"
                  userId={me.data.id}
                  initial={accountMembership(me.data)}
                  selfService
                />
              </div>
            )}
          {hasEligibleTutor && !identityDenied && (
            <TutorMembershipSection hidden={section !== "access"} />
          )}
          {hasEligibleCrew && !identityDenied && (
            <CrewMembershipSection hidden={section !== "access"} />
          )}
          <section
            hidden={section !== "access"}
            className="card p-4 sm:p-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="min-w-0 flex-1">
                <h2 className="section-title">
                  {t("accountInvitation.addAccess")}
                </h2>
                <p className="muted mt-1 text-sm">
                  {t("accountInvitation.addAccessHelp")}
                </p>
              </div>
              <Link
                className="btn-secondary control-standard shrink-0"
                href="/register?returnTo=%2Fmy-account"
              >
                {t("accountInvitation.redeemCode")}
              </Link>
            </div>
          </section>
        </div>
      </SectionTabs>
    </div>
  );
}
