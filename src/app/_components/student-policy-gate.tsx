"use client";
import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { usePathname, useSearchParams, useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { api, useIdentityFocus } from "~/trpc/react";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { Markdown } from "./markdown";
import { TimedActionDialog } from "./timed-action-dialog";
import { InlineNotice } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { policyActionTarget, type PolicySlug } from "~/lib/policy-evidence";
import { hasOnlyPresentationQueryChanges } from "~/lib/gate-query-params";

/** The root layout persists across navigation. Refresh on visits and focus, and
 * prompt for published revisions only. Dismissal never grants participation. */
export function StudentPolicyGate({
  onBlockingChange,
}: {
  onBlockingChange?: (blocking: boolean) => void;
} = {}) {
  const t = useTranslations("workflow");
  const workflows = useTranslations("workflows");
  const path = usePathname();
  const search = useSearchParams().toString();
  const focusVersion = useIdentityFocus();
  const [acceptedToast, setAcceptedToast] = useState(false);
  const [dismissed, setDismissed] = useState<{
    policy: string;
    focusVersion: number;
    gateVisit: number;
  } | null>(null);
  // Credential setup and recovery must stay usable before policy participation.
  const skipPolicyGate =
    [
      // Public overview and privacy notices must stay readable even when participation consent is due.
      "/about",
      "/privacy",
      // Reading/claiming old records does not enroll someone in the current program.
      "/history",
      "/history/claim",
      "/signup",
      "/signup/account",
      "/register",
      "/register-account",
      "/tutee",
      "/tutee/account",
      "/tutee-signup",
      "/tutee-signup/account",
      "/tutee-signup/appeal",
      "/tutor",
      "/viewer",
      "/signin",
      "/onboarding/email",
      "/forgot-password",
      "/reset-password",
      // Email preferences must remain reachable without participation consent.
      "/unsubscribe",
      // A narrow request appeal must not require account participation consent.
      "/request-appeal",
      "/suspended",
      "/tutor-signup",
      "/crew-signup",
      "/crew",
      "/viewer-signup",
    ].includes(path) ||
    path === "/help" ||
    path.startsWith("/help/");
  const status = api.studentWorkflow.policyStatus.useQuery(
    { tuteeEntry: path === "/student" || path.startsWith("/student/") },
    {
      enabled: !skipPolicyGate,
      staleTime: 0,
      refetchOnWindowFocus: false,
    },
  );
  const { refetch } = status;
  // Dismissal belongs to this focus/participation visit, not just the policy.
  // A visit to a bypass route ends it without resetting an active review on focus.
  const [gateVisit, setGateVisit] = useState({
    skipped: skipPolicyGate,
    version: 0,
  });
  if (gateVisit.skipped !== skipPolicyGate)
    setGateVisit({ skipped: skipPolicyGate, version: gateVisit.version + 1 });
  // Path/focus refreshes belong to the identity provider. Only query-only tabs
  // need a local refresh; mounting/enabling this query already fetches once.
  const previousVisit = useRef({ path, search });
  useEffect(() => {
    const previous = previousVisit.current;
    previousVisit.current = { path, search };
    if (
      !skipPolicyGate &&
      previous.path === path &&
      previous.search !== search &&
      !hasOnlyPresentationQueryChanges(previous.search, search)
    )
      void refetch({ cancelRefetch: false });
  }, [path, search, skipPolicyGate, refetch]);
  const policy = status.data?.state === "review" ? status.data : null;
  const isDismissed = Boolean(
    policy &&
      dismissed?.policy === `${policy.slug}:${policy.revision}` &&
      dismissed.focusVersion === focusVersion &&
      dismissed.gateVisit === gateVisit.version,
  );
  // While the policy check is in flight or actively showing its dialog, ask sibling gates
  // to yield so two top-level dialogs never stack on top of each other.
  const blocking =
    !skipPolicyGate &&
    !status.error &&
    (status.isPending || (Boolean(policy) && !isDismissed));
  useEffect(() => {
    onBlockingChange?.(blocking);
    return () => onBlockingChange?.(false);
  }, [blocking, onBlockingChange]);

  const acceptedToastNode = acceptedToast ? (
    <StatusToast
      tone="success"
      announcement="status"
      onDismiss={() => setAcceptedToast(false)}
    >
      {workflows("accepted")}
    </StatusToast>
  ) : null;

  // A disabled query can still expose cached data or an earlier error.
  if (skipPolicyGate) return acceptedToastNode;
  // Setup is successful query data, so it needs neither retries nor a consent dialog.
  if (!status.error && status.data?.state === "setup")
    return (
      <>
        {acceptedToastNode}
        <aside
          aria-label={t("policyTitle")}
          className="mx-auto mt-4 w-[calc(100%-2rem)] max-w-5xl"
        >
          <InlineNotice
            tone="warning"
            announcement="status"
            action={
              status.data.canManagePolicies ? (
                <Link
                  className="btn-secondary min-h-11 lg:min-h-9"
                  href="/admin/policies"
                >
                  {t("policySetupAction")}
                </Link>
              ) : undefined
            }
          >
            <p className="font-semibold">{t("policySetupTitle")}</p>
            <p className="mt-1 text-sm">
              {t(
                status.data.canManagePolicies
                  ? "policySetupManager"
                  : "policySetupParticipant",
              )}
            </p>
          </InlineNotice>
        </aside>
      </>
    );
  if (status.error || isDismissed)
    return (
      <>
        {acceptedToastNode}
        <aside
          aria-label={t("policyTitle")}
          className="mx-auto mt-4 w-[calc(100%-2rem)] max-w-5xl"
        >
          <InlineNotice
            tone="warning"
            announcement="status"
            action={
              <button
                type="button"
                className="btn-secondary min-h-11 lg:min-h-9"
                disabled={status.isFetching}
                onClick={() => {
                  if (status.error) void refetch();
                  else setDismissed(null);
                }}
              >
                {t(status.error ? "retry" : "policyTitle")}
              </button>
            }
          >
            {t(status.error ? "policyLoadError" : "policyHistoryAccess")}
          </InlineNotice>
        </aside>
      </>
    );
  return policy ? (
    <>
      {acceptedToastNode}
      <PolicyPrompt
        key={`${policy.slug}:${policy.revision}`}
        policy={policy}
        onRetryLoad={() => void refetch()}
        onAccepted={() => setAcceptedToast(true)}
        onDismiss={() =>
          setDismissed({
            policy: `${policy.slug}:${policy.revision}`,
            focusVersion,
            gateVisit: gateVisit.version,
          })
        }
      />
    </>
  ) : (
    acceptedToastNode
  );
}

function PolicyPrompt({
  policy,
  onRetryLoad,
  onAccepted,
  onDismiss,
}: {
  policy: {
    slug: string;
    revision: string;
    documents: {
      locale: string;
      title: string;
      body: string;
      version?: string | null;
    }[];
  };
  onRetryLoad: () => void;
  onAccepted: () => void;
  onDismiss: () => void;
}) {
  const t = useTranslations("workflow");
  const locale = useLocale();
  const doc =
    policy.documents.find((d) => d.locale === locale) ??
    policy.documents.find((d) => d.locale === "en") ??
    policy.documents[0];
  if (!doc) {
    return (
      <aside
        aria-label={t("policyTitle")}
        className="mx-auto mt-4 w-[calc(100%-2rem)] max-w-5xl"
      >
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <button
              type="button"
              className="btn-secondary min-h-11 lg:min-h-9"
              onClick={onRetryLoad}
            >
              {t("retry")}
            </button>
          }
        >
          {t("policyLoadError")}
        </InlineNotice>
      </aside>
    );
  }
  // Remount the review when the displayed document changes, including translations.
  // Refetching the same content must not discard an in-progress review.
  return (
    <PolicyReview
      key={JSON.stringify([
        policy.slug,
        policy.revision,
        doc.locale,
        doc.title,
        doc.version,
        doc.body,
      ])}
      slug={policy.slug as PolicySlug}
      revision={policy.revision}
      doc={doc}
      onAccepted={onAccepted}
      onDismiss={onDismiss}
    />
  );
}

function PolicyReview({
  slug,
  revision,
  doc,
  onAccepted,
  onDismiss,
}: {
  slug: PolicySlug;
  revision: string;
  doc: { locale: string; title: string; body: string; version?: string | null };
  onAccepted: () => void;
  onDismiss: () => void;
}) {
  const t = useTranslations("workflow");
  const utils = api.useUtils();
  const router = useRouter();
  const [agreed, setAgreed] = useState(false);
  const [hasRead, setHasRead] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [accepted, setAccepted] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<"saved" | "manual" | null>(
    null,
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const hintId = useId();
  const titleId = useId();
  const canAccept = hasRead && agreed && !accepted && !refreshing;

  useEffect(() => {
    const container = scrollRef.current;
    const content = contentRef.current;
    if (!container || !content) return;
    const checkBottom = () => {
      // Ignore unlaid-out/hidden regions. A fully visible short policy needs no scroll.
      // Latch once reached so scrolling back up does not revoke this review.
      if (
        container.clientHeight > 0 &&
        container.scrollTop + container.clientHeight >=
          container.scrollHeight - 4
      ) {
        setHasRead(true);
      }
    };
    checkBottom();
    container.addEventListener("scroll", checkBottom, { passive: true });
    const observer = new ResizeObserver(checkBottom);
    observer.observe(container);
    observer.observe(content);
    return () => {
      container.removeEventListener("scroll", checkBottom);
      observer.disconnect();
    };
  }, [attempt]);
  const refreshAfterAccept = async () => {
    setRefreshing(true);
    try {
      // Refresh both the global popup and local participation forms.
      await settleRefreshes([
        () => invalidateAndReport(utils.studentWorkflow.policyStatus),
        () => invalidateAndReport(utils.student.policy),
        () => invalidateAndReport(utils.account.me),
      ]);
      setRefreshError(null);
      router.refresh();
    } catch {
      setRefreshError("saved");
    } finally {
      setRefreshing(false);
    }
  };
  const refreshPolicy = async () => {
    // Refresh preserves the original recovery semantics: renew the ticket,
    // reset read/consent evidence, and reread the published revision.
    accept.reset();
    setAgreed(false);
    setHasRead(false);
    setAttempt((value) => value + 1);
    setRefreshing(true);
    try {
      await invalidateAndReport(utils.studentWorkflow.policyStatus);
      setRefreshError(null);
    } catch {
      setRefreshError("manual");
    } finally {
      setRefreshing(false);
    }
  };
  const accept = api.studentWorkflow.acceptPolicy.useMutation({
    onSuccess: async () => {
      setAccepted(true);
      onAccepted();
      await refreshAfterAccept();
    },
  });
  return (
    <TimedActionDialog
      key={attempt}
      action="POLICY"
      target={policyActionTarget(slug, revision)}
      title={t("policyTitle")}
      message={t("policyConsequences")}
      canConfirm={canAccept}
      busy={accept.isPending || (accepted && refreshing)}
      error={accept.error?.message}
      footerActions={
        accepted ? (
          <button
            type="button"
            className="btn-secondary"
            disabled={refreshing}
            onClick={() => void refreshAfterAccept()}
          >
            {t("retry")}
          </button>
        ) : (
          <button
            type="button"
            className="btn-secondary"
            disabled={accept.isPending || refreshing}
            onClick={() => void refreshPolicy()}
          >
            {t("policyRefresh")}
          </button>
        )
      }
      onCancel={onDismiss}
      onConfirm={(ticket) => {
        if (!canAccept) return;
        return accept.mutateAsync({
          slug,
          revision,
          ticket,
          agreed: true,
        });
      }}
    >
      <p className="text-sm text-slate-600">{t("policyHistoryAccess")}</p>
      {refreshError && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={refreshing}
              onClick={() =>
                void (refreshError === "saved"
                  ? refreshAfterAccept()
                  : refreshPolicy())
              }
            >
              {t("retry")}
            </button>
          }
        >
          {t("policyLoadError")}
        </InlineNotice>
      )}
      <div
        ref={scrollRef}
        role="region"
        aria-labelledby={titleId}
        aria-describedby={!hasRead ? hintId : undefined}
        className="focus-visible:ring-focus-ring max-h-[25dvh] overflow-y-auto overscroll-contain rounded-lg border border-slate-200 bg-slate-50 p-4 focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-hidden forced-colors:focus-visible:-outline-offset-2 sm:max-h-[40dvh]"
        tabIndex={0}
      >
        <div ref={contentRef}>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <h3 id={titleId} className="font-semibold">
              {doc.title}
            </h3>
            {doc.version && <span className="badge-slate">{doc.version}</span>}
          </div>
          <Markdown>{doc.body}</Markdown>
        </div>
      </div>
      {!hasRead && (
        <p id={hintId} className="text-sm text-slate-600">
          {t("policyScrollHint")}
        </p>
      )}
      <label className="flex min-h-11 items-start gap-3 text-sm">
        <input
          type="checkbox"
          checked={agreed}
          disabled={!hasRead || accepted}
          aria-describedby={!hasRead ? hintId : undefined}
          onChange={(e) => {
            if (hasRead && !accepted) setAgreed(e.target.checked);
          }}
          className="mt-1"
        />
        <span className={hasRead ? "text-slate-900" : "text-slate-600"}>
          {t("policyAgree")}
        </span>
      </label>
    </TimedActionDialog>
  );
}
