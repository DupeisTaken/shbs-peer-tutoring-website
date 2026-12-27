"use client";

import Link from "next/link";
import { useState, useRef, useEffect, useId, useLayoutEffect } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";

import { api, type RouterInputs, type RouterOutputs } from "~/trpc/react";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { Button } from "~/app/_components/ui/button";
import { AcademicError } from "~/app/_components/academic-error";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { useActionReview } from "~/app/_components/ui/action-review";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";
import { useUnsavedChangesGuard } from "~/app/_components/use-unsaved-changes-guard";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { localizeClientError } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { formatSchoolHours } from "~/lib/school-hours-format";

type Headcount = "ZERO" | "ONE" | "TWO" | "THREE" | "FOUR_PLUS";
const BUCKETS: { value: Headcount; label: string }[] = [
  { value: "ZERO", label: "0" },
  { value: "ONE", label: "1" },
  { value: "TWO", label: "2" },
  { value: "THREE", label: "3" },
  { value: "FOUR_PLUS", label: "4+" },
];

/**
 * Crew patrol portal: walk the rooms (in the set patrol order), tap each room's student count, and
 * submit the sweep. An eligible sweep credits 0.5h within the server-enforced 20-minute budget.
 * Only ACTIVE crew (or elevated admins) can patrol; opted-out / paused members see a read-only
 * notice and can request reentry.
 */
export default function PatrolPage() {
  const programFormat = useFormatter();
  const locale = useSafeLocale();
  const t = useTranslations();
  const fieldId = useId();
  const queryClient = useQueryClient();
  const routeSheetRef = useRef<HTMLElement>(null);
  const submitButtonRef = useRef<HTMLButtonElement>(null);
  const membershipAdmitted = useRef(false);
  const toolbarButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const [focusedBucket, setFocusedBucket] = useState<Record<string, number>>(
    {},
  );
  const [deniedState, setDeniedState] = useState({
    status: false,
    config: false,
    history: false,
  });
  const utils = api.useUtils();
  const myStatus = api.crew.myStatus.useQuery(undefined, {
    enabled: !deniedState.status,
  });
  const statusHidden = useSessionAccessDenied({
    ...myStatus,
    denialKey: "patrol-status",
    queryKey: trpcQueryKey(api.crew.myStatus, ["crew", "myStatus"]),
  });

  const status = myStatus.data?.status ?? null;
  const pending = myStatus.data?.pendingRequest ?? null;
  // ACTIVE crew patrol; elevated admins (no crewStatus) also reach here and may patrol.
  // A missing read is not an elevated administrator. Keep authority explicit even with cache.
  const canPatrol =
    myStatus.data !== undefined &&
    !statusHidden &&
    (status === "ACTIVE" || status === null);

  const config = api.crew.patrolConfig.useQuery(undefined, {
    enabled: canPatrol && !deniedState.config,
  });
  const history = api.crew.myPatrols.useQuery(undefined, {
    enabled: canPatrol && !deniedState.history,
  });
  const configDenied = useSessionAccessDenied({
    ...config,
    denialKey: "patrol-config",
    queryKey: trpcQueryKey(api.crew.patrolConfig, ["crew", "patrolConfig"]),
  });
  const historyDenied = useSessionAccessDenied({
    ...history,
    denialKey: "patrol-history",
    queryKey: trpcQueryKey(api.crew.myPatrols, ["crew", "myPatrols"]),
  });
  const configHidden = statusHidden || configDenied;
  const historyHidden = statusHidden || historyDenied;
  const canEditPatrol =
    canPatrol &&
    !myStatus.error &&
    config.data !== undefined &&
    !configHidden &&
    !config.error;
  if (
    deniedState.status !== statusHidden ||
    deniedState.config !== configHidden ||
    deniedState.history !== historyHidden
  ) {
    setDeniedState({
      status: statusHidden,
      config: configHidden,
      history: historyHidden,
    });
  }
  useEffect(() => {
    if (statusHidden)
      queryClient.removeQueries({
        queryKey: trpcQueryKey(api.crew.myStatus, ["crew", "myStatus"]),
        exact: true,
      });
    if (configHidden)
      queryClient.removeQueries({
        queryKey: trpcQueryKey(api.crew.patrolConfig, ["crew", "patrolConfig"]),
        exact: true,
      });
    if (historyHidden)
      queryClient.removeQueries({
        queryKey: trpcQueryKey(api.crew.myPatrols, ["crew", "myPatrols"]),
        exact: true,
      });
  }, [statusHidden, configHidden, historyHidden, queryClient]);
  // Keep a submitted intent intact across uncertain network outcomes. A changed payload gets
  // a new key; an unchanged retry reuses the original observations, timestamps and request.
  const lastSubmission = useRef<{
    fingerprint: string;
    input: RouterInputs["crew"]["submitPatrol"];
  } | null>(null);
  // React's pending state renders the disabled controls; this synchronous guard also fences
  // rapid/programmatic events before that render and throughout the success refresh.
  const submissionInFlight = useRef(false);

  // roomId -> chosen headcount + the time it was recorded.
  const [counts, setCounts] = useState<
    Record<string, { headcount: Headcount; at: string }>
  >({});
  const [note, setNote] = useState("");
  const [optOutReason, setOptOutReason] = useState("");
  const [showOptOut, setShowOptOut] = useState(false);
  const optOutReview = useActionReview();
  const optOutKey = "crew-membership:opt-out";
  const draftRevoked = statusHidden || configHidden;
  const [wasDraftRevoked, setWasDraftRevoked] = useState(draftRevoked);
  if (draftRevoked !== wasDraftRevoked) {
    setWasDraftRevoked(draftRevoked);
  }
  if (draftRevoked && !wasDraftRevoked) {
    // Revocation releases private drafts before descendants can observe them.
    setCounts({});
    setNote("");
    setOptOutReason("");
    setShowOptOut(false);
  }
  useEffect(() => {
    if (draftRevoked) lastSubmission.current = null;
  }, [draftRevoked]);
  useUnsavedChangesGuard(
    !draftRevoked && (Object.keys(counts).length > 0 || note.trim().length > 0),
  );

  const [submitSeq, setSubmitSeq] = useState(0);
  const [recallSaved, setRecallSaved] = useState(false);
  const [reentrySaved, setReentrySaved] = useState(false);
  const refetchStatus = () => utils.crew.myStatus.invalidate();
  const optOut = api.crew.requestOptOut.useMutation();
  const recall = api.crew.recallOptOut.useMutation({
    onSuccess: async () => {
      setRecallSaved(true);
      await refetchStatus();
    },
    onSettled: () => {
      membershipAdmitted.current = false;
    },
  });
  const reentry = api.crew.requestReentry.useMutation({
    onSuccess: async () => {
      setReentrySaved(true);
      await refetchStatus();
    },
    onSettled: () => {
      membershipAdmitted.current = false;
    },
  });
  const membershipBusy =
    optOut.isPending ||
    recall.isPending ||
    reentry.isPending ||
    optOutReview.busy;
  const optOutAllowed =
    !statusHidden &&
    !draftRevoked &&
    myStatus.data !== undefined &&
    status === "ACTIVE" &&
    !pending &&
    !myStatus.error &&
    !myStatus.isError &&
    !membershipBusy;
  const optOutAllowedNow = useRef(false);
  useLayoutEffect(() => {
    optOutAllowedNow.current = optOutAllowed;
  }, [optOutAllowed]);
  const { revoke: revokeOptOut } = optOutReview;
  useEffect(() => {
    if (statusHidden || draftRevoked) revokeOptOut();
  }, [statusHidden, draftRevoked, revokeOptOut]);
  const hadOptOutDialog = useRef(false);
  const resetOptOut = optOut.reset;
  useEffect(() => {
    const isOpen = Boolean(optOutReview.dialog);
    if (hadOptOutDialog.current && !isOpen) {
      resetOptOut?.();
    }
    hadOptOutDialog.current = isOpen;
  }, [optOutReview.dialog, resetOptOut]);
  const optOutBlocked = !optOutAllowed || optOutReview.blocked(optOutKey);
  const reviewOptOut = () => {
    if (optOutBlocked || !optOutAllowedNow.current) return;
    const reason = optOutReason.trim();
    const cooldownDays = myStatus.data?.optOutCooldownDays;
    optOutReview.open({
      key: optOutKey,
      title: t("crew.patrol.optOut.request"),
      description:
        cooldownDays !== undefined
          ? t("tutor.settings.optOutReviewHelpWithCooldown", {
              days: cooldownDays,
            })
          : t("tutor.settings.optOutReviewHelp"),
      confirmLabel: t("crew.patrol.optOut.submit"),
      confirmVariant: "danger",
      confirmDelayMs: 3_000,
      successMessage: t("tutor.settings.optOutSubmitted"),
      details: reason ? (
        <div className="space-y-1">
          <p className="label">{t("crew.patrol.optOut.reasonLabel")}</p>
          <p className="text-sm wrap-anywhere whitespace-pre-wrap">{reason}</p>
        </div>
      ) : undefined,
      // Capture the reviewed reason, but recheck current eligibility when confirming.
      commit: () => {
        if (!optOutAllowedNow.current)
          throw new Error(t("participantRecovery.loadFailed"));
        return optOut.mutateAsync({ reason: reason || undefined });
      },
      refresh: () => invalidateAndReport(utils.crew.myStatus),
      renderResult: (result) => {
        const request = result as
          | RouterOutputs["crew"]["requestOptOut"]
          | undefined;
        return (
          <p>
            {request?.eligibleAt && request.cooldownActive !== false
              ? t("tutor.settings.optOutPending", {
                  date: programFormat.dateTime(new Date(request.eligibleAt), {
                    dateStyle: "medium",
                  }),
                })
              : t("crew.patrol.optOut.pending")}
          </p>
        );
      },
      repeatAfterRefresh: true,
    });
  };

  const submit = api.crew.submitPatrol.useMutation({
    onSuccess: async () => {
      const shouldHandoffFocus =
        !document.activeElement ||
        document.activeElement === document.body ||
        document.activeElement === submitButtonRef.current;
      lastSubmission.current = null;
      setCounts({});
      setNote("");
      setSubmitSeq((value) => value + 1);
      if (shouldHandoffFocus) {
        requestAnimationFrame(() => {
          routeSheetRef.current?.focus();
        });
      }
      await Promise.all([
        utils.crew.patrolConfig.invalidate(),
        utils.crew.myPatrols.invalidate(),
      ]);
    },
    onSettled: () => {
      submissionInFlight.current = false;
    },
  });

  const pick = (roomId: string, headcount: Headcount) => {
    if (!canEditPatrol || submissionInFlight.current || submit.isPending)
      return;
    setCounts((c) => {
      if (c[roomId]?.headcount === headcount) {
        const next = { ...c };
        delete next[roomId];
        return next;
      }
      return {
        ...c,
        [roomId]: { headcount, at: new Date().toISOString() },
      };
    });
  };

  const rooms = configHidden ? [] : (config.data?.rooms ?? []);
  const recorded = Object.keys(counts).length;

  const onSubmit = () => {
    if (!canEditPatrol || submissionInFlight.current || submit.isPending)
      return;
    const observations = Object.entries(counts).map(([roomId, v]) => ({
      roomId,
      headcount: v.headcount,
      observedAt: new Date(v.at),
    }));
    if (observations.length === 0) return;
    const trimmed = note.trim();
    const payload = {
      note: trimmed.length > 0 ? trimmed : undefined,
      observations,
    };
    const fingerprint = JSON.stringify(payload);
    if (lastSubmission.current?.fingerprint !== fingerprint) {
      lastSubmission.current = {
        fingerprint,
        input: { submissionKey: crypto.randomUUID(), ...payload },
      };
    }
    submissionInFlight.current = true;
    submit.mutate(lastSubmission.current.input);
  };
  const readFeedback = (
    scope: "status" | "config" | "history",
    title: string,
  ) => {
    const query =
      scope === "status" ? myStatus : scope === "config" ? config : history;
    const hidden =
      scope === "status"
        ? statusHidden
        : scope === "config"
          ? configHidden
          : historyHidden;
    const retry = () => {
      void query.refetch();
    };
    return hidden ? (
      <StatePanel
        kind="denied"
        title={t("managementRecovery.denied", { section: title })}
        action={
          <Button
            size="compact"
            variant="secondary"
            disabled={query.isFetching}
            onClick={retry}
          >
            {t("managementRecovery.retry", { section: title })}
          </Button>
        }
      />
    ) : (
      <QueryFeedback
        hasData={query.data !== undefined}
        loading={query.isLoading}
        error={!!query.error}
        retrying={query.isFetching}
        loadingTitle={t("managementRecovery.loading", { section: title })}
        errorTitle={t(
          query.data === undefined
            ? "managementRecovery.loadFailed"
            : "managementRecovery.refreshFailed",
          { section: title },
        )}
        retryLabel={t("managementRecovery.retry", { section: title })}
        onRetry={retry}
      />
    );
  };

  const optOutSection = status === "ACTIVE" && (
    <section className="border-t border-slate-200/80 pt-3">
      {pending?.kind === "OPT_OUT" ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs leading-5 text-slate-600">
            {pending.eligibleAt && pending.cooldownActive !== false
              ? t("tutor.settings.optOutPending", {
                  date: programFormat.dateTime(new Date(pending.eligibleAt), {
                    dateStyle: "medium",
                  }),
                })
              : t("crew.patrol.optOut.pending")}
          </span>
          <button
            type="button"
            className="btn-secondary btn-sm"
            disabled={membershipBusy || !!myStatus.error}
            onClick={() => {
              if (membershipAdmitted.current || membershipBusy || myStatus.error)
                return;
              membershipAdmitted.current = true;
              recall.mutate();
            }}
          >
            {t("crew.patrol.optOut.recall")}
          </button>
        </div>
      ) : showOptOut ? (
        <div
          data-tone="warning"
          className="warning-surface space-y-3 rounded-xl border bg-white p-4"
        >
          <label
            className="block text-sm font-medium text-slate-700"
            htmlFor={`${fieldId}-reason`}
          >
            {t("crew.patrol.optOut.reasonLabel")}
          </label>
          <textarea
            id={`${fieldId}-reason`}
            disabled={optOutBlocked}
            value={optOutReason}
            onChange={(e) => setOptOutReason(e.target.value)}
            placeholder={t("crew.patrol.optOut.reason")}
            rows={2}
            maxLength={500}
            className="textarea"
          />
          <div className="flex flex-wrap gap-2">
            <Button
              variant="danger"
              size="compact"
              disabled={optOutBlocked}
              onClick={reviewOptOut}
            >
              {t("crew.patrol.optOut.submit")}
            </Button>
            <Button
              variant="secondary"
              size="compact"
              disabled={membershipBusy}
              onClick={() => setShowOptOut(false)}
            >
              {t("common.close")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-slate-600">{t("crew.role")}</span>
          <Button
            variant="danger"
            size="compact"
            disabled={optOutBlocked}
            onClick={() => setShowOptOut(true)}
          >
            {t("crew.patrol.optOut.request")}
          </Button>
        </div>
      )}
    </section>
  );

  const recentPatrolsSection = !historyHidden && (history.data?.length ?? 0) > 0 && (
    <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
      <div className="border-b border-slate-100 px-4 py-3">
        <h2 className="text-sm font-semibold text-slate-900">
          {t("crew.patrol.recent")}
        </h2>
      </div>
      <div className="divide-y divide-slate-100">
        {(history.data ?? []).map((p) => (
          <div key={p.id} className="space-y-2 px-4 py-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-slate-700">
                {programFormat.dateTime(new Date(p.createdAt), {
                  dateStyle: "medium",
                  timeStyle: "short",
                })}
              </p>
              <span className="badge-slate tabular-nums">
                {t("common.hoursCompact", {
                  hours: formatSchoolHours(p.hours),
                })}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {p.observations.map((o, idx) => (
                <span
                  key={`${p.id}-${idx}`}
                  className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-700 tabular-nums"
                >
                  {o.room.name}:{" "}
                  <strong className="font-semibold text-slate-900">
                    {BUCKETS.find((b) => b.value === o.headcount)?.label ??
                      o.headcount}
                  </strong>
                </span>
              ))}
            </div>
            {p.note && (
              <p className="text-xs break-words whitespace-pre-wrap text-slate-600">
                {p.note}
              </p>
            )}
          </div>
        ))}
      </div>
    </section>
  );

  return (
    <div className="space-y-5">
      {/* Hero + crew service-hours card matching the tutor dashboard summary */}
      <section className="border-accent-100 bg-accent-50/45 rounded-xl border p-4 sm:p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1">
            <h1 className="page-title">{t("crew.patrol.title")}</h1>
            <p className="muted mt-1 max-w-prose">
              {t("crew.patrol.subtitle")}
            </p>
          </div>
          {canPatrol && !configHidden && config.data !== undefined && (
            <div className="grid w-full min-w-0 gap-3 sm:flex sm:w-auto sm:shrink-0 sm:flex-wrap">
              <section
                aria-label={t("crew.patrol.myHours")}
                className="min-w-0 rounded-lg border border-slate-200 bg-white p-4 text-right sm:min-w-48 sm:max-w-full"
              >
                <div className="space-y-1 text-xs leading-4 text-slate-600">
                  <h2 className="font-medium tracking-wide uppercase">
                    {t("crew.patrol.myHours")}
                  </h2>
                  {config.data.periodLabel && (
                    <p className="break-words">{config.data.periodLabel}</p>
                  )}
                </div>
                <p className="mt-2 text-4xl leading-none font-bold tracking-tight [overflow-wrap:anywhere] text-slate-900 tabular-nums">
                  {formatSchoolHours(config.data.myHours)}{" "}
                  <span>{t("common.hourUnit")}</span>
                </p>
                <p className="mt-3 border-t border-slate-100 pt-2 text-sm leading-5 text-slate-600 tabular-nums">
                  {t("crew.patrol.patrolCount", {
                    count: config.data.myPatrols,
                  })}
                </p>
              </section>
            </div>
          )}
        </div>
      </section>
      {readFeedback("status", t("crew.patrol.statusLabel"))}

      {/* Opted-out / paused / pending membership banner with direct action & Account Settings deep-link */}
      {!statusHidden && status === "ACTIVE" && pending?.kind === "OPT_OUT" && (
        <InlineNotice
          tone="warning"
          announcement="status"
          action={
            <Link
              href="/my-account?tab=access#crew-membership"
              className="link inline-flex min-h-11 items-center text-sm lg:min-h-8"
            >
              {t("crew.patrol.manageInAccount")}
            </Link>
          }
        >
          {pending.eligibleAt && pending.cooldownActive !== false
            ? t("tutor.settings.optOutPending", {
                date: programFormat.dateTime(new Date(pending.eligibleAt), {
                  dateStyle: "medium",
                }),
              })
            : t("crew.patrol.optOut.pending")}
        </InlineNotice>
      )}
      {!statusHidden && status === "OPTED_OUT" && (
        <section
          data-tone="warning"
          className="card warning-surface px-5 py-4 text-slate-900"
        >
          <p className="font-semibold">{t("crew.patrol.optedOut.title")}</p>
          <p className="mt-1 text-sm text-slate-700">
            {t("crew.patrol.optedOut.body")}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            {pending?.kind === "REENTRY" ? (
              <span className="text-sm">
                {t("crew.patrol.reentry.pending")}
              </span>
            ) : (
              <button
                type="button"
                className="btn-primary btn-sm"
                disabled={reentry.isPending || !!myStatus.error}
                onClick={() => {
                  if (
                    membershipAdmitted.current ||
                    reentry.isPending ||
                    myStatus.error
                  )
                    return;
                  membershipAdmitted.current = true;
                  reentry.mutate();
                }}
              >
                {t("crew.patrol.reentry.request")}
              </button>
            )}
            <Link
              href="/my-account?tab=access#crew-membership"
              className="link inline-flex min-h-11 items-center text-sm lg:min-h-8"
            >
              {t("crew.patrol.manageInAccount")}
            </Link>
          </div>
        </section>
      )}
      {!statusHidden && status === "INACTIVE" && (
        <section className="rounded-xl border border-slate-200 bg-slate-50 px-5 py-4 text-slate-700">
          <p className="font-semibold">{t("crew.patrol.inactive.title")}</p>
          <p className="mt-1 text-sm">{t("crew.patrol.inactive.body")}</p>
          <div className="mt-2">
            <Link
              href="/my-account?tab=access#crew-membership"
              className="link inline-flex min-h-11 items-center text-sm lg:min-h-8"
            >
              {t("crew.patrol.manageInAccount")}
            </Link>
          </div>
        </section>
      )}

      {canPatrol && (
        <>
          {readFeedback("config", t("crew.patrol.title"))}
          {!configHidden &&
            config.data?.earliestNextCreditAt && (
              <InlineNotice tone="info">
                {t("crew.patrol.creditHint", {
                  time: programFormat.dateTime(
                    new Date(config.data.earliestNextCreditAt),
                    { timeStyle: "short" },
                  ),
                })}
              </InlineNotice>
            )}
          {!configHidden && config.data !== undefined && (
            <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
              {/* Primary workbench: connected patrol route sheet */}
              <section
                ref={routeSheetRef}
                tabIndex={-1}
                aria-label={t("crew.patrol.title")}
                className="overflow-hidden rounded-xl border border-slate-200 bg-white focus:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-2 lg:col-start-1 lg:row-span-3 lg:row-start-1"
              >
                {rooms.length > 0 && (
                  <div className="flex items-center gap-3 border-b border-slate-100 px-4 py-3 sm:px-5">
                    {/* Per-room stop progress strip: each segment mirrors an exact room along the route. */}
                    <div
                      className="flex flex-1 items-center gap-1"
                      aria-hidden="true"
                    >
                      {rooms.map((room) => (
                        <span
                          key={room.id}
                          className={`h-1.5 flex-1 rounded-full transition-colors duration-200 ${
                            counts[room.id]
                              ? "bg-[var(--action-background)]"
                              : "bg-slate-200/80"
                          }`}
                        />
                      ))}
                    </div>
                    <span className="shrink-0 text-xs font-semibold text-slate-600 tabular-nums">
                      {recorded} / {rooms.length}
                    </span>
                  </div>
                )}

                {rooms.length === 0 && !config.error ? (
                  <p className="muted p-5">{t("crew.patrol.noRooms")}</p>
                ) : (
                  <ol className="divide-y divide-slate-100">
                    {rooms.map((room, i) => {
                      const entry = counts[room.id];
                      const chosen = entry?.headcount;
                      const chosenIdx = chosen
                        ? BUCKETS.findIndex((b) => b.value === chosen)
                        : -1;
                      const activeBucketIdx =
                        focusedBucket[room.id] ??
                        (chosenIdx >= 0 ? chosenIdx : 0);
                      const isFirst = i === 0;
                      const isLast = i === rooms.length - 1;
                      const nextChosen =
                        !isLast && rooms[i + 1]
                          ? Boolean(counts[rooms[i + 1]!.id])
                          : false;
                      const prevChosen =
                        !isFirst && rooms[i - 1]
                          ? Boolean(counts[rooms[i - 1]!.id])
                          : false;
                      return (
                        <li
                          key={room.id}
                          className={`relative flex flex-col gap-2.5 px-4 py-3.5 transition-colors sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:px-5 ${
                            chosen ? "bg-accent-50/25" : ""
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-3">
                            {/* Vertical route rail showing real hallway walk order */}
                            <div
                              className="relative flex w-5 shrink-0 items-center justify-center self-stretch"
                              aria-hidden="true"
                            >
                              {!isFirst && (
                                <span
                                  className={`absolute -top-4 bottom-1/2 left-1/2 hidden w-px -translate-x-1/2 transition-colors sm:block ${
                                    chosen && prevChosen
                                      ? "bg-accent-400"
                                      : "bg-slate-200"
                                  }`}
                                />
                              )}
                              {!isLast && (
                                <span
                                  className={`absolute top-1/2 -bottom-4 left-1/2 hidden w-px -translate-x-1/2 transition-colors sm:block ${
                                    chosen && nextChosen
                                      ? "bg-accent-400"
                                      : "bg-slate-200"
                                  }`}
                                />
                              )}
                              <span
                                className={`relative z-10 h-2.5 w-2.5 rounded-full border-2 transition-colors ${
                                  chosen
                                    ? "border-[var(--action-background)] bg-[var(--action-background)]"
                                    : "border-slate-300 bg-white"
                                }`}
                              />
                            </div>
                            <span className="w-5 shrink-0 text-xs font-medium text-slate-500 tabular-nums">
                              {String(i + 1).padStart(2, "0")}
                            </span>
                            <div className="min-w-0">
                              <span className="block break-words leading-snug text-[15px] font-semibold text-slate-900">
                                {room.name}
                              </span>
                              {entry && (
                                <span className="block text-xs text-slate-600 tabular-nums">
                                  {t("crew.patrol.recordedAt", {
                                    time: programFormat.dateTime(
                                      new Date(entry.at),
                                      { timeStyle: "short" },
                                    ),
                                  })}
                                </span>
                              )}
                            </div>
                          </div>

                          {/* Per-room roving-tabindex headcount toolbar (RTL-aware Arrow/Home/End move focus only) */}
                          <div
                            role="toolbar"
                            aria-label={room.name}
                            className="grid w-full grid-cols-5 gap-0.5 rounded-lg bg-slate-100 p-1 sm:w-64 sm:shrink-0"
                          >
                            {BUCKETS.map((b, bIdx) => {
                              const selected = chosen === b.value;
                              return (
                                <button
                                  key={b.value}
                                  ref={(node) => {
                                    const key = `${room.id}:${bIdx}`;
                                    if (node)
                                      toolbarButtonRefs.current.set(key, node);
                                    else toolbarButtonRefs.current.delete(key);
                                  }}
                                  type="button"
                                  tabIndex={activeBucketIdx === bIdx ? 0 : -1}
                                  aria-pressed={selected}
                                  disabled={submit.isPending || !canEditPatrol}
                                  onFocus={() =>
                                    setFocusedBucket((current) =>
                                      current[room.id] === bIdx
                                        ? current
                                        : { ...current, [room.id]: bIdx },
                                    )
                                  }
                                  onKeyDown={(event) => {
                                    const isRtl =
                                      event.currentTarget
                                        .closest("[dir]")
                                        ?.getAttribute("dir") === "rtl" ||
                                      document.documentElement.dir === "rtl";
                                    let nextIdx: number | null = null;
                                    if (event.key === "ArrowRight") {
                                      nextIdx =
                                        (bIdx + (isRtl ? -1 : 1) + BUCKETS.length) %
                                        BUCKETS.length;
                                    } else if (event.key === "ArrowLeft") {
                                      nextIdx =
                                        (bIdx + (isRtl ? 1 : -1) + BUCKETS.length) %
                                        BUCKETS.length;
                                    } else if (event.key === "Home") {
                                      nextIdx = 0;
                                    } else if (event.key === "End") {
                                      nextIdx = BUCKETS.length - 1;
                                    }
                                    if (nextIdx !== null) {
                                      event.preventDefault();
                                      setFocusedBucket((current) => ({
                                        ...current,
                                        [room.id]: nextIdx,
                                      }));
                                      toolbarButtonRefs.current
                                        .get(`${room.id}:${nextIdx}`)
                                        ?.focus();
                                    }
                                  }}
                                  onClick={() => pick(room.id, b.value)}
                                  className={`focus-visible:ring-accent-500 inline-flex min-h-11 items-center justify-center rounded-md text-sm font-semibold tabular-nums transition focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:outline-hidden forced-colors:focus-visible:outline-2 disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-8 ${
                                    selected
                                      ? "bg-[var(--action-background)] text-white shadow-xs forced-colors:border-2 forced-colors:border-[Highlight] forced-colors:bg-[Highlight] forced-colors:text-[HighlightText]"
                                      : "text-slate-700 hover:bg-white/80 hover:text-slate-900 forced-colors:border forced-colors:border-[ButtonText]"
                                  }`}
                                >
                                  {b.label}
                                </button>
                              );
                            })}
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                )}
              </section>

              {/* Sweep note card */}
              <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 lg:col-start-2 lg:row-start-1">
                <div className="space-y-3">
                  <label
                    className="block text-sm font-medium text-slate-800"
                    htmlFor={`${fieldId}-note`}
                  >
                    {t("crew.patrol.noteLabel")}
                  </label>
                  <textarea
                    id={`${fieldId}-note`}
                    value={note}
                    disabled={submit.isPending || !canEditPatrol}
                    onChange={(e) => {
                      if (
                        canEditPatrol &&
                        !submissionInFlight.current &&
                        !submit.isPending
                      )
                        setNote(e.target.value);
                    }}
                    placeholder={t("crew.patrol.notePlaceholder")}
                    rows={3}
                    maxLength={500}
                    className="textarea bg-slate-50/50 focus:bg-white"
                  />
                </div>
              </section>

              {/* Single sticky mobile (<lg) bottom Submit bar with safe-area padding; static card in desktop right rail */}
              <div className="sticky bottom-0 z-20 -mx-4 border-t border-slate-200 bg-white/95 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-xs lg:static lg:col-start-2 lg:row-start-2 lg:mx-0 lg:rounded-xl lg:border lg:border-slate-200 lg:bg-white lg:p-4 lg:backdrop-blur-none">
                <div className="space-y-2">
                  <button
                    ref={submitButtonRef}
                    type="button"
                    className="btn-primary w-full"
                    disabled={
                      recorded === 0 || submit.isPending || !canEditPatrol
                    }
                    onClick={onSubmit}
                  >
                    {submit.isPending
                      ? t("crew.patrol.submitting")
                      : t("crew.patrol.submit", { count: recorded })}
                  </button>
                  {submit.isSuccess && (
                    <StatusToast
                      key={`patrol-submit-${submitSeq}`}
                      tone="success"
                      announcement="status"
                      onDismiss={() => submit.reset?.()}
                    >
                      {t(
                        submit.data?.hours === 0
                          ? "crew.patrol.recordedWithoutCredit"
                          : "crew.patrol.submitted",
                      )}
                    </StatusToast>
                  )}
                  {submit.error && (
                    <StatusToast
                      tone="error"
                      announcement="alert"
                      onDismiss={() => submit.reset?.()}
                    >
                      {localizeClientError(
                        submit.error,
                        locale,
                        formatClientError(submit.error, (key) => t(key)),
                      )}
                    </StatusToast>
                  )}
                </div>
              </div>

              {/* Recent log + quiet membership controls */}
              <div className="space-y-4 lg:col-start-2 lg:row-start-3">
                {readFeedback("history", t("crew.patrol.recent"))}
                {recentPatrolsSection}
                {optOutSection}
              </div>
            </div>
          )}

          {/* Fallback when patrol config is hidden/failed: keep history & opt-out reachable */}
          {(configHidden || config.data === undefined) && (
            <>
              {readFeedback("history", t("crew.patrol.recent"))}
              {recentPatrolsSection}
              {optOutSection}
            </>
          )}
        </>
      )}
      {recallSaved && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => setRecallSaved(false)}
        >
          {t("workflows.saved")}
        </StatusToast>
      )}
      {reentrySaved && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => setReentrySaved(false)}
        >
          {t("crew.patrol.reentry.pending")}
        </StatusToast>
      )}
      {optOut.error && !optOutReview.dialog && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => optOut.reset?.()}
        >
          {localizeClientError(
            optOut.error,
            locale,
            formatClientError(optOut.error, (key) => t(key)),
          )}
        </StatusToast>
      )}
      {recall.error && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => recall.reset?.()}
        >
          {localizeClientError(
            recall.error,
            locale,
            formatClientError(recall.error, (key) => t(key)),
          )}
        </StatusToast>
      )}
      {reentry.error && (
        <StatusToast
          key={reentry.error.message}
          tone="error"
          announcement="alert"
          autoDismiss={reentry.error.message !== "ACADEMIC_CONFIRMATION_REQUIRED"}
          onDismiss={() => reentry.reset?.()}
        >
          <AcademicError message={reentry.error.message} selfService />
        </StatusToast>
      )}
      {!statusHidden && !draftRevoked && optOutReview.dialog}
    </div>
  );
}
