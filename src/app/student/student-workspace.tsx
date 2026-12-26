"use client";

import Link from "next/link";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { Button } from "~/app/_components/ui/button";
import { StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
} from "~/app/_components/session-view-state";
import { getSessionReadReceipts } from "~/lib/session-read-receipts";
import { useStudentSignupRestriction } from "./signup-restriction";
import { useCurrentRequests } from "./use-current-requests";
import { CurrentRequestCard } from "./current-request-card";
import {
  CurrentRequestDialogs,
  CurrentRequestNotices,
} from "./current-request-overlays";

const noReadSubscription = () => () => undefined;
const emptyReadSnapshot = () => 0;

export function StudentWorkspace({
  viewScope = "",
  quarterBlocked = false,
}: {
  viewScope?: string;
  quarterBlocked?: boolean;
}) {
  const restriction = useStudentSignupRestriction();
  const refreshRestriction = restriction?.refreshAfterSourceRead;
  const t = useTranslations("workflow");
  const currentHeading = useRef<HTMLHeadingElement>(null);
  const historyHeading = useRef<HTMLHeadingElement>(null);
  const appeal = useTranslations("signupAppeal");
  const recovery = useTranslations("participantRecovery");
  const queryClient = useQueryClient();
  const readReceipts = getSessionReadReceipts(queryClient);
  useSyncExternalStore(
    readReceipts?.subscribe ?? noReadSubscription,
    readReceipts?.getSnapshot ?? emptyReadSnapshot,
    emptyReadSnapshot,
  );
  const [deniedState, setDeniedState] = useState(false);
  const query = api.studentWorkflow.mine.useQuery(undefined, {
    enabled: !deniedState,
  });
  const legacy = api.studentWorkflow.legacyParticipation.useQuery(undefined, {
    enabled: !deniedState,
  });
  const denied = useSessionAccessDenied(
    {
      ...query,
      denialKey: "student-workspace-mine",
      queryKey: trpcQueryKey(api.studentWorkflow.mine, [
        "studentWorkflow",
        "mine",
      ]),
    },
    {
      ...legacy,
      denialKey: "student-workspace-legacy",
      queryKey: trpcQueryKey(api.studentWorkflow.legacyParticipation, [
        "studentWorkflow",
        "legacyParticipation",
      ]),
    },
  );
  if (deniedState !== denied) setDeniedState(denied);
  // Hide creation guidance before painting freshly read source rows; the
  // restriction still comes from its independent authoritative read.
  useLayoutEffect(() => {
    if (
      query.isSuccess &&
      legacy.isSuccess &&
      !query.error &&
      !legacy.error &&
      !query.isFetching &&
      !legacy.isFetching &&
      !denied
    )
      void refreshRestriction?.();
  }, [
    query.dataUpdatedAt,
    legacy.dataUpdatedAt,
    query.isSuccess,
    legacy.isSuccess,
    query.error,
    legacy.error,
    query.isFetching,
    legacy.isFetching,
    denied,
    refreshRestriction,
  ]);
  useSessionPageScroll({
    id: "student-requests-v1",
    scope: viewScope,
    ready: !!query.data && !!legacy.data,
    enabled: !denied,
  });
  useEffect(() => {
    if (!denied) return;
    queryClient.removeQueries({
      queryKey: trpcQueryKey(api.studentWorkflow.mine, [
        "studentWorkflow",
        "mine",
      ]),
    });
    queryClient.removeQueries({
      queryKey: trpcQueryKey(api.studentWorkflow.legacyParticipation, [
        "studentWorkflow",
        "legacyParticipation",
      ]),
    });
  }, [denied, queryClient]);
  const retry = () => {
    void query.refetch();
    void legacy.refetch();
  };
  const readBlocked =
    !!query.error || !!legacy.error || !query.data || !legacy.data;
  const sourceQuery = queryClient.getQueryCache().find({
    queryKey: trpcQueryKey(api.studentWorkflow.mine, [
      "studentWorkflow",
      "mine",
    ]),
    exact: true,
  });
  const sourceProof = sourceQuery && readReceipts?.read(sourceQuery).proof;
  // An exact review must come from a completed network read of this generation.
  // Manual cache writes and reads crossing a denial cannot release a receipt.
  const readVerified = Boolean(
    sourceProof &&
      sourceProof.firstDenialFence === undefined &&
      sourceQuery?.state.data === query.data &&
      query.isSuccess &&
      legacy.isSuccess &&
      !query.isFetching &&
      !legacy.isFetching,
  );
  const readFeedback = (
    <>
      <QueryFeedback
        hasData={!!query.data}
        loading={!query.data && !query.error}
        error={!!query.error}
        retrying={query.isFetching}
        loadingTitle={recovery("loading")}
        errorTitle={recovery(query.data ? "refreshFailed" : "loadFailed")}
        retryLabel={recovery("retry")}
        onRetry={() => void query.refetch()}
      />
      <QueryFeedback
        hasData={!!legacy.data}
        loading={!legacy.data && !legacy.error}
        error={!!legacy.error}
        retrying={legacy.isFetching}
        loadingTitle={recovery("loading")}
        errorTitle={recovery(legacy.data ? "refreshFailed" : "loadFailed")}
        retryLabel={recovery("retry")}
        onRetry={() => void legacy.refetch()}
      />
    </>
  );
  const currentRequests = useCurrentRequests({
    rows: query.data ?? [],
    readBlocked,
    readVerified,
    concealed: denied,
    focusFallback: (id) =>
      query.data?.find((row) => row.id === id)?.state === "OPEN"
        ? currentHeading.current
        : historyHeading.current,
    onRefresh: async () => {
      const fresh = await query.refetch();
      if (fresh.error || !fresh.data)
        throw new Error(recovery("refreshFailed"));
      return fresh.data;
    },
  });
  if (denied)
    return (
      <StatePanel
        kind="denied"
        title={recovery("accessDenied")}
        action={
          <Button
            size="compact"
            disabled={query.isFetching || legacy.isFetching}
            onClick={retry}
          >
            {recovery("retry")}
          </Button>
        }
      >
        {recovery("accessDeniedHelp")}
      </StatePanel>
    );
  if (!query.data) return <div className="space-y-4">{readFeedback}</div>;
  const { active } = currentRequests;
  const currentLabel = t(active.length > 1 ? "currentRequests" : "current");
  const signupBlocked = restriction?.blocked ?? quarterBlocked;
  const signupReady = restriction?.ready ?? true;
  return (
    <div className="space-y-6">
      {readFeedback}
      <nav
        aria-label={t("navigation")}
        className="flex flex-wrap gap-4 border-b border-slate-200 pb-3 text-sm"
      >
        <a className="link" href="#current-request">
          {currentLabel}
        </a>
        <a className="link" href="#request-history">
          {t("processed")}
        </a>
      </nav>
      <section id="current-request" className="space-y-4">
        <h2 ref={currentHeading} tabIndex={-1} className="section-title">
          {currentLabel}
        </h2>
        <CurrentRequestNotices
          requests={currentRequests}
          readBlocked={readBlocked}
        />
        {active.map((row) => (
          <CurrentRequestCard
            key={row.id}
            row={row}
            requestRef={currentRequests.registerWithdrawalTarget(
              `request:${row.id}`,
            )}
            context={currentRequests.context(row)}
            multiple={active.length > 1}
            readBlocked={readBlocked || currentRequests.busy}
            subjectRefreshBlocked={currentRequests.subjectRefreshFailed}
            actionAccepted={currentRequests.isActionAccepted(row)}
            onEdit={() => currentRequests.openEdit(row)}
            onEditAvailability={() => currentRequests.openEditAvailability(row)}
            onAction={(kind) => currentRequests.openAction(row, kind)}
            onSubjectDrop={(pairing) =>
              currentRequests.openSubjectDrop(row, pairing)
            }
            onSubjectReopen={(drop) =>
              currentRequests.openSubjectReopen(row, drop)
            }
          />
        ))}
        <CurrentRequestDialogs
          requests={currentRequests}
          readBlocked={readBlocked}
          readFeedback={readFeedback}
        />
        {!active.length &&
          !readBlocked &&
          (signupBlocked || signupReady) &&
          !legacy.data?.some((row) => row.status !== "INACTIVE") && (
            <div className="card space-y-3 p-6">
              <p>{t(signupBlocked ? "abortFinal" : "noActive")}</p>
              {!signupBlocked && signupReady && (
                <Link href="/tutee" className="btn-primary">
                  {t("newRequest")}
                </Link>
              )}
            </div>
          )}
      </section>
      <section id="request-history" className="space-y-3">
        <h2 ref={historyHeading} tabIndex={-1} className="section-title">
          {t("processed")}
        </h2>
        {query.data
          ?.filter((r) => r.state !== "OPEN")
          .map((row) => (
            <div key={row.id} className="card p-5">
              <span className="badge-slate">
                {row.state === "INVALID_REJECTED"
                  ? appeal("rejectedTitle")
                  : t(`state.${row.state}`)}
              </span>
              <p className="mt-2 text-sm">
                {row.subjects.map((s) => s.name).join(", ")}
              </p>
              <p className="muted mt-2 text-sm">
                {row.state === "INVALID_REJECTED"
                  ? appeal("rejected")
                  : t(row.state === "ABORTED" ? "abortFinal" : "closedFinal")}
              </p>
            </div>
          ))}
        {!query.data?.some((r) => r.state !== "OPEN") && (
          <p className="muted">{t("noHistory")}</p>
        )}
      </section>
    </div>
  );
}
