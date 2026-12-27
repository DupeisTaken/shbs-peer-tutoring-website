"use client";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
} from "~/app/_components/session-view-state";
import { viewEnum } from "~/lib/session-view-state";
import {
  REGISTRATION_KINDS,
  registrationKindLabel,
  type RegistrationKind,
} from "~/lib/registration-kind";
import { EmailDetails } from "~/app/_components/email-details";

import Link from "next/link";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { useFormatter, useTranslations } from "next-intl";

import { api } from "~/trpc/react";
import { ShareCard } from "./share-card";
import {
  parseServerNowMs,
  useServerBoundaryClockState,
} from "~/app/_components/use-server-clock";
import { focusVisibleContext } from "~/app/_components/focus-visible-context";
import { DisclosureIcon } from "~/app/_components/icons";
import { useReadOnly } from "~/app/_components/read-only";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { FilterToolbar, StatePanel } from "~/app/_components/ui/patterns";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { Button, ChoiceButton } from "~/app/_components/ui/button";
import { useActionReview } from "~/app/_components/ui/action-review";
import { localizeClientError } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import {
  invalidateAndReport,
  type InvalidationTarget,
} from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { queuedApprovalId } from "~/lib/approval-outcome";

const invalidateIfPresent = (target?: InvalidationTarget) =>
  target ? invalidateAndReport(target) : Promise.resolve();
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";

// Origin is browser-owned, immutable for this document, and absent during SSR.
const subscribeOrigin = () => () => undefined;
const browserOrigin = () => window.location.origin;
const serverOrigin = () => "";

const CODE_FILTERS = ["active", "used", "inactive", "all"] as const;
type CodeFilter = (typeof CODE_FILTERS)[number];

function matchesCodeFilter(status: string, filter: CodeFilter) {
  if (filter === "all") return true;
  if (filter === "active") return status === "active";
  if (filter === "used") return status === "used";
  return status !== "active" && status !== "used";
}

/**
 * Registration codes: issue single-use five-character mixed security keys for new tutors and track their
 * status. Active codes remain re-viewable from their expandable cards until they expire, are used,
 * or are revoked.
 * Head issues directly; Admin also issues Tutor/Crew codes directly. Other eligible
 * issuance and non-Head revocation actions require Head review. VIEWER is read-only.
 */
export default function RegistrationCodesPage() {
  const programFormat = useFormatter();
  const t = useTranslations();
  const locale = useSafeLocale();
  const readOnly = useReadOnly();
  const utils = api.useUtils();
  const fieldId = useId();
  const queryClient = useQueryClient();
  const [denialLatch, setDenialLatch] = useState(false);
  const codes = api.admin.registrationCodes.useQuery(undefined, {
    enabled: !denialLatch,
  });
  const identity = api.account.me.useQuery(undefined, {
    enabled: !denialLatch,
  });
  const codesDenied =
    codes.error?.data?.code === "FORBIDDEN" ||
    codes.error?.data?.code === "UNAUTHORIZED";
  const identityDenied =
    identity.error?.data?.code === "FORBIDDEN" ||
    identity.error?.data?.code === "UNAUTHORIZED";
  const authorizationDenied = codesDenied || identityDenied;
  const denied = useSessionAccessDenied(codes, identity);
  if (denialLatch !== denied) setDenialLatch(denied);
  useEffect(() => {
    if (authorizationDenied) {
      if (codesDenied)
        queryClient.removeQueries({
          queryKey: getQueryKey(
            api.admin.registrationCodes,
            undefined,
            "query",
          ),
        });
      if (identityDenied)
        queryClient.removeQueries({
          queryKey: getQueryKey(api.account.me, undefined, "query"),
        });
    }
  }, [authorizationDenied, codesDenied, identityDenied, queryClient]);
  const readBlocked =
    codes.data === undefined ||
    !identity.data ||
    !!codes.error ||
    !!identity.error;
  const section = t(
    codes.error || codes.data === undefined
      ? "admin.registrationCodes.title"
      : "account.title",
  );
  const retry = () => {
    if (codes.error || codes.data === undefined || denied) void codes.refetch();
    if (identity.error || !identity.data || denied) void identity.refetch();
  };
  const role = identity.data?.role;
  const [filter, setFilter, reconcileFilter] = useSessionViewState<CodeFilter>({
    id: "registration-codes.filter.v1",
    initialState: "active",
    parse: viewEnum(CODE_FILTERS),
    enabled: !denied && !codesDenied && !identityDenied,
  });
  useSessionPageScroll({
    id: "registration-codes-v1",
    scope: filter,
    ready:
      codes.data !== undefined &&
      !!identity.data &&
      !denied &&
      !codesDenied &&
      !identityDenied,
    enabled: !denied && !codesDenied && !identityDenied,
  });
  const isHead = role === "HEAD";
  const canSubmitManagement = isHead || role === "ADMIN";
  const kinds = REGISTRATION_KINDS.filter(
    (value) =>
      canSubmitManagement || (value !== "ADMIN" && value !== "COORDINATOR"),
  );

  const [email, setEmail] = useState("");
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<RegistrationKind>("TUTOR");
  // Match issuance authority for the selected kind without broadening revocation.
  const canIssueDirectly = isHead || role === "ADMIN";
  const [issued, setIssued] = useState<{
    code: string;
    label: string | null;
    email: string | null;
    expiresAt: Date;
    serverNow?: Date | string | number | null;
    kind: RegistrationKind;
  } | null>(null);
  const listServerNowMs = parseServerNowMs(codes.data?.[0]?.serverNow);
  const listBoundaries = useMemo(
    () =>
      (codes.data ?? []).flatMap((c) => {
        if (c.status !== "active" && c.status !== "unavailable") return [];
        const ms = new Date(c.expiresAt).getTime();
        return Number.isFinite(ms) ? [ms] : [];
      }),
    [codes.data],
  );
  const {
    nowMs: listNowMs,
    readNowMs: readListNowMs,
    syncNow: syncListNow,
  } = useServerBoundaryClockState(listServerNowMs, listBoundaries);
  const issuedExpiresAtMs = issued
    ? new Date(issued.expiresAt).getTime()
    : undefined;
  const issuedBoundaries = useMemo(
    () =>
      issuedExpiresAtMs !== undefined && Number.isFinite(issuedExpiresAtMs)
        ? [issuedExpiresAtMs]
        : [],
    [issuedExpiresAtMs],
  );
  const {
    nowMs: issuedNowMs,
    readNowMs: readIssuedNowMs,
    syncNow: syncIssuedNow,
  } = useServerBoundaryClockState(
    parseServerNowMs(issued?.serverNow),
    issuedBoundaries,
  );
  const issuedExpired =
    issued !== null &&
    issuedNowMs !== undefined &&
    issuedExpiresAtMs !== undefined &&
    issuedExpiresAtMs <= issuedNowMs;
  const effectiveCodeStatus = (
    c: NonNullable<typeof codes.data>[number],
  ): "active" | "used" | "expired" | "unavailable" => {
    if (
      c.status === "active" &&
      listNowMs !== undefined &&
      new Date(c.expiresAt).getTime() <= listNowMs
    ) {
      return "expired";
    }
    return c.status;
  };
  const [copyResult, setCopyResult] = useState<{
    target: string;
    status: "copied" | "copyFailed";
  } | null>(null);
  const copyCode = async (
    target: string,
    code: string,
    expiresAt?: Date,
    scope: "list" | "issued" = "list",
  ) => {
    if (expiresAt) {
      const liveNowMs = scope === "issued" ? readIssuedNowMs() : readListNowMs();
      if (liveNowMs !== undefined && new Date(expiresAt).getTime() <= liveNowMs) {
        if (scope === "issued") syncIssuedNow();
        else syncListNow();
        return;
      }
    }
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard unavailable");
      }
      await navigator.clipboard.writeText(code);
      setCopyResult({ target, status: "copied" });
    } catch {
      setCopyResult({ target, status: "copyFailed" });
    }
  };
  const refreshCodeCaches = () =>
    settleRefreshes([
      () => invalidateAndReport(utils.admin.registrationCodes),
      () => invalidateIfPresent(utils.admin?.crewApplications),
      () => invalidateIfPresent(utils.admin?.crewIssuedCodes),
      () => invalidateIfPresent(utils.admin?.tutorApplications),
      () => invalidateIfPresent(utils.admin?.navQueueCounts),
      () => invalidateIfPresent(utils.admin?.activitySummary),
    ]);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const revealedCode = useRef("");
  // Contextual interview links reveal only a record returned by this authorized read.
  // Handle arrival after loading and same-page hash changes without reopening a
  // card the user deliberately collapsed on a later background refresh.
  useEffect(() => {
    if (denied || codesDenied || identityDenied || readBlocked) return;
    let frame: number | undefined;
    const reveal = () => {
      const hash = window.location.hash;
      if (hash === revealedCode.current) return;
      const code = codes.data?.find(
        (row) => `#registration-code-${row.id}` === hash,
      );
      if (!code) return;
      if (
        !matchesCodeFilter(
          code.status === "active" &&
            listNowMs !== undefined &&
            new Date(code.expiresAt).getTime() <= listNowMs
            ? "expired"
            : code.status,
          filter,
        )
      ) {
        reconcileFilter("all");
        return;
      }
      revealedCode.current = hash;
      setExpandedId(code.id);
      frame = requestAnimationFrame(() =>
        focusVisibleContext(
          document.getElementById(`registration-code-${code.id}`),
        ),
      );
    };
    reveal();
    window.addEventListener("hashchange", reveal);
    return () => {
      window.removeEventListener("hashchange", reveal);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [codes.data, denied, codesDenied, identityDenied, readBlocked, filter, reconcileFilter, listNowMs]);
  // Site origin (client-only) for the full /register URL shown to tutors.
  const origin = useSyncExternalStore(
    subscribeOrigin,
    browserOrigin,
    serverOrigin,
  );
  const registerUrl = `${origin}/register`;

  const issue = api.admin.issueRegistrationCode.useMutation({
    onSuccess: (data) => {
      setIssued({
        code: data.code,
        kind: data.kind,
        label: label.trim() || email.trim() || null,
        email: email.trim() || null,
        expiresAt: data.expiresAt,
        serverNow: data.serverNow,
      });
      setEmail("");
      setLabel("");
      setCopyResult(null);
    },
  });
  const revoke = api.admin.revokeRegistrationCode.useMutation({
    onSuccess: (_data, { id }) => {
      // Stop sharing a freshly issued card when its record is revoked here.
      const revokedIssued =
        codes.data?.some((c) => c.id === id && c.code === issued?.code) ??
        false;
      if (revokedIssued) {
        setIssued(null);
      }
      setCopyResult((prev) =>
        prev &&
        (prev.target === id || (revokedIssued && prev.target === "issued"))
          ? null
          : prev,
      );
    },
  });
  const review = useActionReview();
  if (denied || codesDenied || identityDenied)
    return (
      <div className="space-y-6">
        <h1 className="page-title">{t("admin.registrationCodes.title")}</h1>
        <StatePanel
          kind="denied"
          title={t("managementRecovery.denied", { section })}
          action={
            <Button
              size="compact"
              disabled={codes.isFetching || identity.isFetching}
              onClick={retry}
            >
              {t("managementRecovery.retry", { section })}
            </Button>
          }
        />
      </div>
    );

  const statusBadge = (status: string) =>
    status === "active"
      ? "badge-green"
      : status === "used"
        ? "badge-slate"
        : "badge-amber";

  return (
    <div className="space-y-6">
      {!readOnly && review.dialog}
      <div>
        <h1 className="page-title">{t("admin.registrationCodes.title")}</h1>
        <p className="muted mt-1">{t("admin.registrationCodes.help")}</p>
        <p className="muted mt-2 text-sm">
          {t("admin.registrationCodes.managementHelp")}
        </p>
      </div>

      <QueryFeedback
        hasData={codes.data !== undefined && !!identity.data}
        loading={codes.data === undefined || !identity.data}
        error={!!codes.error || !!identity.error}
        retrying={codes.isFetching || identity.isFetching}
        loadingTitle={t("managementRecovery.loading", { section })}
        errorTitle={t(
          codes.data !== undefined && identity.data
            ? "managementRecovery.refreshFailed"
            : "managementRecovery.loadFailed",
          { section },
        )}
        retryLabel={t("managementRecovery.retry", { section })}
        onRetry={retry}
      />

      {!readOnly && (
        <section className="card warning-surface space-y-3 p-4">
          <h2 className="text-sm font-semibold text-slate-900">
            {t("admin.interventions.staffManualIssuance")}
          </h2>
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (
                readBlocked ||
                !role ||
                issue.isPending ||
                !kinds.includes(kind) ||
                review.blocked("issue-code")
              )
                return;
              const trimmedEmail = email.trim() || undefined;
              const trimmedLabel = label.trim() || undefined;
              const selectedKind = kind;
              review.open({
                key: "issue-code",
                title: t("admin.interventions.confirmIssueCodeTitle"),
                description: t("admin.interventions.confirmIssueCode"),
                confirmLabel: canIssueDirectly
                  ? t("admin.registrationCodes.issue")
                  : t("approvals.requestAdmin"),
                confirmVariant: "primary",
                tone: "warning",
                confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
                reason: {
                  label: t("actionReview.reasonLabel"),
                  placeholder: t("actionReview.reasonPlaceholder"),
                  required: true,
                },
                approvalId: queuedApprovalId,
                repeatAfterRefresh: true,
                commit: (reason) =>
                  issue.mutateAsync({
                    email: trimmedEmail,
                    label: trimmedLabel,
                    kind: selectedKind,
                    reason,
                  }),
                refresh: refreshCodeCaches,
              });
            }}
          >
            {/* Bound each flex item as well as its content-sized control; otherwise
                a long draft gives the wrapper an overflowing intrinsic width. */}
            <div className="max-w-full min-w-0">
              <label className="label" htmlFor={`${fieldId}-kind`}>
                {t("admin.registrationCodes.kindField")}
              </label>
              <select
                id={`${fieldId}-kind`}
                value={kind}
                onChange={(e) => setKind(e.target.value as RegistrationKind)}
                className="select field-auto-bounded min-h-11 [--field-min-width:8rem] lg:min-h-10"
              >
                {kinds.map((value) => (
                  <option key={value} value={value}>
                    {t(
                      `admin.registrationCodes.${registrationKindLabel[value]}`,
                    )}
                  </option>
                ))}
              </select>
            </div>
            <div className="max-w-full min-w-0">
              <label className="label" htmlFor={`${fieldId}-label`}>
                {t("admin.registrationCodes.labelField")}
              </label>
              <input
                id={`${fieldId}-label`}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder={t("admin.registrationCodes.labelPlaceholder")}
                className="input field-auto-bounded min-h-11 [--field-min-width:11rem] lg:min-h-10"
              />
            </div>
            <div className="max-w-full min-w-0">
              <label className="label" htmlFor={`${fieldId}-email`}>
                {t("admin.registrationCodes.emailField")}
              </label>
              <input
                id={`${fieldId}-email`}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                type="email"
                spellCheck={false}
                placeholder={t("admin.registrationCodes.emailPlaceholder")}
                className="input field-auto-bounded min-h-11 [--field-min-width:13rem] lg:min-h-10"
              />
            </div>
            <button
              type="submit"
              className="btn-secondary min-h-11 lg:min-h-10"
              disabled={
                readBlocked ||
                issue.isPending ||
                !role ||
                !kinds.includes(kind) ||
                review.blocked("issue-code")
              }
            >
              {canIssueDirectly
                ? t("admin.registrationCodes.issue")
                : t("approvals.requestAdmin")}
            </button>
          </form>
        </section>
      )}
      {!review.alertActive && queuedApprovalId(issue.error) && (
        <StatusToast
          tone="warning"
          announcement="status"
          onDismiss={() => issue.reset?.()}
          action={
            <Link
              className="link text-xs font-semibold"
              href={`/admin/approvals?request=${encodeURIComponent(queuedApprovalId(issue.error)!)}`}
              onClick={() => issue.reset?.()}
            >
              {t("approvals.viewRequest")}
            </Link>
          }
        >
          {t("approvals.queuedBody")}
        </StatusToast>
      )}
      {!review.alertActive && issue.error && !queuedApprovalId(issue.error) && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => issue.reset?.()}
        >
          {localizeClientError(
            issue.error,
            locale,
            formatClientError(issue.error, (key) => t(key)),
          )}
        </StatusToast>
      )}

      {/* Just issued — show the screenshot-ready panel immediately. */}
      {issued && !readOnly && (
        <div className="space-y-2">
          <p className="text-sm font-medium text-slate-700">
            {t("admin.registrationCodes.issuedTitle", {
              who: issued.label ?? "—",
            })}
          </p>
          <ShareCard
            key={issued.code}
            code={issued.code}
            kind={issued.kind}
            expiresAt={issued.expiresAt}
            serverNow={issued.serverNow}
            readNowMs={readIssuedNowMs}
            onExpired={() => {
              syncIssuedNow();
            }}
            inactive={issuedExpired}
            registerUrl={registerUrl}
            actions={
              <>
                <Button
                  size="compact"
                  onClick={() =>
                    void copyCode(
                      "issued",
                      issued.code,
                      issued.expiresAt,
                      "issued",
                    )
                  }
                >
                  {t("admin.registrationCodes.copy")}
                </Button>
                <Button
                  variant="ghost"
                  size="compact"
                  onClick={() => {
                    setIssued(null);
                    setCopyResult((prev) =>
                      prev?.target === "issued" ? null : prev,
                    );
                  }}
                >
                  {t("common.dismiss")}
                </Button>
              </>
            }
          />
          {issuedExpired && (
            <div className="flex justify-end">
              <Button
                variant="ghost"
                size="compact"
                onClick={() => {
                  setIssued(null);
                  setCopyResult((prev) =>
                    prev?.target === "issued" ? null : prev,
                  );
                }}
              >
                {t("common.dismiss")}
              </Button>
            </div>
          )}
          {!issuedExpired && copyResult?.target === "issued" && (
            <p
              role={copyResult.status === "copyFailed" ? "alert" : "status"}
              className={
                copyResult.status === "copyFailed"
                  ? "text-sm text-red-600"
                  : "text-sm text-slate-700"
              }
            >
              {t(`applicationAccountSetup.${copyResult.status}`)}
            </p>
          )}
        </div>
      )}

      {codes.data !== undefined && (
        <FilterToolbar label={t("admin.registrationCodes.filterLabel")}>
          {CODE_FILTERS.map((choice) => (
            <ChoiceButton
              key={choice}
              selected={filter === choice}
              onClick={() => setFilter(choice)}
            >
              {t(`admin.registrationCodes.filter.${choice}`)}
            </ChoiceButton>
          ))}
        </FilterToolbar>
      )}

      <div className="space-y-2">
        {(codes.data ?? [])
          .filter((c) => matchesCodeFilter(effectiveCodeStatus(c), filter))
          .map((c) => {
          const status = effectiveCodeStatus(c);
          const open = expandedId === c.id;
          const expiresAtExpired =
            listNowMs !== undefined &&
            new Date(c.expiresAt).getTime() <= listNowMs;
          const dateSummary =
            status === "active"
              ? t("admin.registrationCodes.expiresOn", {
                  date: programFormat.dateTime(new Date(c.expiresAt), {
                    dateStyle: "medium",
                  }),
                })
              : status === "expired" ||
                  (status === "unavailable" && expiresAtExpired)
                ? t("admin.registrationCodes.expiredOn", {
                    date: programFormat.dateTime(new Date(c.expiresAt), {
                      dateStyle: "medium",
                    }),
                  })
                : status === "used" && c.usedAt
                  ? t("admin.registrationCodes.usedOn", {
                      date: programFormat.dateTime(new Date(c.usedAt), {
                        dateStyle: "medium",
                      }),
                    })
                  : null;
          const sourceBadge =
            c.source === "interview"
              ? t("admin.registrationCodes.source.interview")
              : c.source === "application" || (!c.source && c.fromApplication)
                ? t("admin.registrationCodes.source.application")
                : c.source === "crewApplication"
                  ? t("admin.registrationCodes.source.crewApplication")
                  : null;
          const issuerLabel =
            !c.issuedByEmail && c.issuedByName === "Accepted application"
              ? t("admin.registrationCodes.source.application")
              : (c.issuedByName ?? "—");
          return (
            <div key={c.id} className="rounded-lg border border-slate-200 p-4">
              {/* Both groups may shrink and wrap: long labels must never push record actions offscreen. */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                {/* Center the identity block on the chevron, then center badges
                    on the name line. Inline baselines drift when the trigger is taller. */}
                <div className="flex max-w-full min-w-0 items-center gap-2">
                  <Button
                    variant="ghost"
                    size="compact"
                    className="shrink-0 px-2 text-slate-500 hover:text-slate-700"
                    aria-expanded={open}
                    aria-controls={`registration-code-${c.id}`}
                    aria-label={`${
                      open
                        ? t("admin.registrationCodes.collapse")
                        : t("admin.registrationCodes.expand")
                    }: ${c.label ?? c.tutorName ?? "—"}`}
                    onClick={() => setExpandedId(open ? null : c.id)}
                  >
                    <DisclosureIcon open={open} />
                  </Button>
                  <div className="min-w-0">
                    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 font-medium [overflow-wrap:anywhere] text-slate-900">
                      <span className="min-w-0">
                        {c.label ?? c.tutorName ?? "—"}
                      </span>
                      <span className={statusBadge(status)}>
                        {t(`admin.registrationCodes.status.${status}`)}
                      </span>
                      <span className="badge-slate">
                        {t(
                          `admin.registrationCodes.${registrationKindLabel[c.kind]}`,
                        )}
                      </span>
                      {sourceBadge && (
                        <span className="badge bg-accent-100 text-accent-700">
                          {sourceBadge}
                        </span>
                      )}
                    </p>
                    {c.email && (
                      <p className="mt-1 text-xs [overflow-wrap:anywhere] text-slate-500">
                        {t("admin.registrationCodes.boundEmail", {
                          email: c.email,
                        })}
                      </p>
                    )}
                    {status === "unavailable" && c.statusReason && (
                      <p className="mt-1 text-xs text-amber-800">
                        {t(
                          `admin.registrationCodes.unavailableReason.${c.statusReason}`,
                        )}
                      </p>
                    )}
                  </div>
                </div>
                <div className="flex w-full min-w-0 flex-wrap items-center gap-3 lg:w-auto lg:justify-end">
                  {/* Issuer account + source application link, to the left of the expiry. */}
                  <div className="flex min-w-0 flex-wrap items-center gap-1 text-xs text-slate-500">
                    <span>{t("admin.registrationCodes.colIssuedBy")}:</span>
                    {c.issuedByEmail ? (
                      <EmailDetails
                        contactOnly
                        triggerLabel={issuerLabel}
                        email={c.issuedByEmail}
                        name={issuerLabel}
                      />
                    ) : (
                      <span>{issuerLabel}</span>
                    )}
                  </div>
                  {!readOnly && c.applicationId && (
                    <Link
                      href={`/admin/applications#application-${c.applicationId}`}
                      className="link text-xs"
                    >
                      {t("admin.registrationCodes.viewApplication")}
                    </Link>
                  )}
                  {dateSummary && (
                    <p className="text-xs text-slate-500">{dateSummary}</p>
                  )}
                  {!readOnly && status === "active" && c.code && (
                    <button
                      type="button"
                      className="btn-secondary btn-sm"
                      onClick={() => void copyCode(c.id, c.code!, c.expiresAt)}
                    >
                      {t("admin.registrationCodes.copy")}
                    </button>
                  )}
                  {!readOnly && status === "active" && (
                    <button
                      type="button"
                      className="btn-danger btn-sm"
                      onClick={() =>
                        review.open({
                          key: c.id,
                          title: t("actionReview.revokeTitle"),
                          description: t("actionReview.revokeHelp"),
                          confirmLabel: t("admin.registrationCodes.revoke"),
                          confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
                          reason: {
                            label: t("actionReview.reasonLabel"),
                            placeholder: t("actionReview.reasonPlaceholder"),
                            required: true,
                          },
                          details: (
                            <p>
                              {c.label ??
                                c.tutorName ??
                                c.email ??
                                `${t(`admin.registrationCodes.${registrationKindLabel[c.kind]}`)} · ${c.id}`}{" "}
                              ·{" "}
                              {programFormat.dateTime(new Date(c.expiresAt), {
                                dateStyle: "medium",
                              })}
                            </p>
                          ),
                          commit: (reason) =>
                            revoke.mutateAsync({ id: c.id, reason }),
                          refresh: refreshCodeCaches,
                          approvalId: queuedApprovalId,
                        })
                      }
                      disabled={readBlocked || review.blocked(c.id)}
                    >
                      {t("admin.registrationCodes.revoke")}
                    </button>
                  )}
                </div>
              </div>
              {status === "active" && copyResult?.target === c.id && (
                <p
                  role={copyResult.status === "copyFailed" ? "alert" : "status"}
                  className={
                    copyResult.status === "copyFailed"
                      ? "mt-2 text-sm text-red-600"
                      : "mt-2 text-sm text-slate-700"
                  }
                >
                  {t(`applicationAccountSetup.${copyResult.status}`)}
                </p>
              )}

              <div
                id={`registration-code-${c.id}`}
                tabIndex={-1}
                hidden={!open}
                className="mt-3 space-y-3 border-t border-slate-100 pt-3"
              >
                {open &&
                  (c.code ? (
                    <ShareCard
                      key={c.code}
                      code={c.code}
                      kind={c.kind}
                      expiresAt={c.expiresAt}
                      serverNow={c.serverNow}
                      readNowMs={readListNowMs}
                      onExpired={() => {
                        syncListNow();
                      }}
                      registerUrl={registerUrl}
                      inactive={status !== "active"}
                    />
                  ) : (
                    <p className="muted text-sm">
                      {t("admin.registrationCodes.noCode")}
                    </p>
                  ))}
              </div>
            </div>
          );
        })}
        {!codes.error &&
          codes.data &&
          codes.data.length > 0 &&
          codes.data.filter((c) =>
            matchesCodeFilter(effectiveCodeStatus(c), filter),
          ).length === 0 && (
            <p className="muted py-4 text-center">
              {t("admin.registrationCodes.emptyFiltered")}
            </p>
          )}
        {!codes.error && codes.data?.length === 0 && (
          <p className="muted py-4 text-center">
            {t("admin.registrationCodes.empty")}
          </p>
        )}
      </div>
    </div>
  );
}
