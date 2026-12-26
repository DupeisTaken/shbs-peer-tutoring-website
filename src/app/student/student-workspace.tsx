"use client";
import { pairingScheduleText } from "~/lib/pairing-schedule";
import Link from "next/link";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { TimedActionDialog } from "~/app/_components/timed-action-dialog";
import { formatWeekday, minToHm } from "~/lib/time";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
} from "~/app/_components/session-view-state";
import { ParticipantName } from "~/app/_components/participant-name";
import { StudentSignupEditor } from "~/app/_components/student-signup-editor";
import { TuteeAvailabilityDialog } from "./tutee-availability-editor";
import { StatusToast } from "~/app/_components/ui/top-toast";
import {
  SUBJECT_DROP_COOLDOWN_DAYS,
  canReopenSubjectDrop,
  canRequestSubjectDrop,
  requiresQuarterWithdrawal,
} from "~/lib/subject-drop";
import { minimumTuteeAvailabilitySlots } from "~/lib/student-signup";
import { getSessionReadReceipts } from "~/lib/session-read-receipts";
import { studentAbortReasonHash } from "~/lib/student-abort-intent";
import { useStudentSignupRestriction } from "./signup-restriction";
import {
  parseServerNowMs,
  useServerBoundaryClock,
} from "~/app/_components/use-server-clock";

type Request = RouterOutputs["studentWorkflow"]["mine"][number];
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
    readFeedback,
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
  const active = query.data.filter((r) => r.state === "OPEN");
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
        {currentRequests}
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
type RequestAction = { row: Request; kind: "RECALL" | "ABORT" };
type SubjectAction =
  | {
      kind: "DROP";
      row: Request;
      pairing: Request["pairings"][number];
    }
  | {
      kind: "REOPEN";
      row: Request;
      drop: NonNullable<Request["droppedSubjects"]>[number];
    };
type AcceptedRequestAction =
  { kind: "RECALL" } | { kind: "ABORT"; reviewId: string };
type UnconfirmedAbort = {
  selected: RequestAction;
  ticket: string;
  reason: string;
  checked: boolean;
  retired: boolean;
  notAccepted?: boolean;
  canRetire?: boolean;
  unavailable?: "pending" | "unassigned" | "closed" | "missing";
  error?: string;
};
type WithdrawalFocus = {
  id: string;
  origin: HTMLElement;
  scope?: Element | null;
  ready: boolean;
  moved: boolean;
};

/** Dialogs and accepted receipts belong to the list, not a removable OPEN card.
 * Source IDs keep actions stable when reads reorder or close another request. */
function useCurrentRequests({
  rows,
  readBlocked,
  readVerified,
  readFeedback,
  concealed,
  onRefresh,
  focusFallback,
}: {
  rows: Request[];
  readBlocked: boolean;
  readVerified: boolean;
  readFeedback: ReactNode;
  concealed: boolean;
  onRefresh: () => Promise<Request[]>;
  focusFallback: (id: string) => HTMLElement | null;
}) {
  const format = useFormatter();
  const locale = useLocale();
  const t = useTranslations("workflow");
  const workflows = useTranslations("workflows");
  const [editing, setEditing] = useState<Request | null>(null);
  const [editingAvailabilityId, setEditingAvailabilityId] = useState<
    string | null
  >(null);
  const editingAvailability = editingAvailabilityId
    ? (rows.find((row) => row.id === editingAvailabilityId) ?? null)
    : null;
  const [action, setAction] = useState<RequestAction | null>(null);
  const [subjectAction, setSubjectAction] = useState<SubjectAction | null>(
    null,
  );
  const [reason, setReason] = useState("");
  const [subjectReason, setSubjectReason] = useState("");
  const [subjectToast, setSubjectToast] = useState<string | null>(null);
  const [requestToast, setRequestToast] = useState<string | null>(null);
  const [toastSeq, setToastSeq] = useState(0);
  const [subjectRefreshFailed, setSubjectRefreshFailed] = useState(false);
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [accepted, setAccepted] = useState<Map<string, AcceptedRequestAction>>(
    () => new Map(),
  );
  const [recoveries, setRecoveries] = useState<RequestAction[]>([]);
  const [unconfirmed, setUnconfirmed] = useState<Map<string, UnconfirmedAbort>>(
    () => new Map(),
  );
  const admitted = useRef(false);
  const confirmationContext = useRef<HTMLParagraphElement>(null);
  const withdrawalFocus = useRef<WithdrawalFocus | null>(null);
  const withdrawalTargets = useRef(new Map<string, HTMLElement>());
  const registerWithdrawalTarget =
    (key: string) => (node: HTMLElement | null) => {
      if (node) withdrawalTargets.current.set(key, node);
      else withdrawalTargets.current.delete(key);
    };
  const beginWithdrawalFocus = (
    id: string,
    origin?: HTMLElement,
    scope?: Element | null,
  ) => {
    if (!origin || origin === document.body) return null;
    const intent = { id, origin, scope, ready: false, moved: false };
    withdrawalFocus.current = intent;
    return intent;
  };
  const utils = api.useUtils();
  const recall = api.studentWorkflow.recall.useMutation();
  const abort = api.studentWorkflow.applyAbort.useMutation({ retry: false });
  const dropSubject = api.studentWorkflow.applySubjectDrop.useMutation({
    retry: false,
  });
  const reopenSubject = api.studentWorkflow.reopenDroppedSubject.useMutation({
    retry: false,
  });
  const cancel = api.studentWorkflow.cancelAction.useMutation({ retry: false });
  const busy =
    working ||
    recall.isPending ||
    abort.isPending ||
    dropSubject.isPending ||
    reopenSubject.isPending;
  useEffect(() => {
    const moved = (event: FocusEvent) => {
      const intent = withdrawalFocus.current;
      const target = event.target;
      if (
        intent &&
        target instanceof HTMLElement &&
        target.isConnected &&
        target !== document.body &&
        target !== intent.origin &&
        !intent.scope?.contains(target)
      )
        intent.moved = true;
    };
    document.addEventListener("focusin", moved);
    return () => document.removeEventListener("focusin", moved);
  }, []);
  useEffect(() => {
    const intent = withdrawalFocus.current;
    if (!intent?.ready || busy) return;
    if (action || concealed || (unconfirmed.has(intent.id) && readBlocked)) {
      withdrawalFocus.current = null;
      return;
    }
    // TimedActionDialog releases native modality in passive cleanup. Wait until
    // that finishes; a usable opener or a deliberate move elsewhere keeps focus.
    const frame = requestAnimationFrame(() => {
      if (withdrawalFocus.current !== intent) return;
      withdrawalFocus.current = null;
      const active = document.activeElement;
      if (
        intent.moved ||
        (active?.isConnected &&
          active !== document.body &&
          active !== intent.origin &&
          !intent.scope?.contains(active))
      )
        return;
      const target = unconfirmed.has(intent.id)
        ? withdrawalTargets.current.get(`check:${intent.id}`)
        : recoveries.some((item) => item.row.id === intent.id)
          ? withdrawalTargets.current.get(`retry:${intent.id}`)
          : (withdrawalTargets.current
              .get(`request:${intent.id}`)
              ?.querySelector<HTMLElement>("[data-withdrawal-status]") ??
            withdrawalTargets.current
              .get(`request:${intent.id}`)
              ?.querySelector<HTMLElement>("h3") ??
            focusFallback(intent.id));
      if (
        !target?.isConnected ||
        target.matches(':disabled, [aria-disabled="true"]') ||
        target.closest("[hidden], [inert], dialog:not([open])")
      )
        return;
      target.focus();
    });
    return () => cancelAnimationFrame(frame);
  });
  // Reconcile denial before committing private children. An in-flight action
  // keeps its captured source/admission and accepted receipt in this owner.
  if (
    concealed &&
    (editing || editingAvailabilityId || action || subjectAction)
  ) {
    setEditing(null);
    setEditingAvailabilityId(null);
    setAction(null);
    setSubjectAction(null);
  }
  if (readVerified && !readBlocked && !concealed) {
    const nextAccepted = new Map(accepted);
    const observed = new Set<string>();
    for (const [id, receipt] of accepted) {
      const row = rows.find((item) => item.id === id);
      const review =
        receipt.kind === "ABORT"
          ? row?.reviews.find(
              (item) =>
                item.id === receipt.reviewId && item.kind === "STUDENT_ABORT",
            )
          : undefined;
      if (review || (receipt.kind === "RECALL" && row?.state === "RECALLED"))
        observed.add(id);
      // A decline of this exact submission permits a fresh ticketed attempt,
      // even if no intervening PENDING snapshot reached the mounted workspace.
      if (row?.state === "OPEN" && review?.state === "DENIED")
        nextAccepted.delete(id);
    }
    if (nextAccepted.size !== accepted.size) setAccepted(nextAccepted);
    if (recoveries.some((item) => observed.has(item.row.id)))
      setRecoveries(recoveries.filter((item) => !observed.has(item.row.id)));
  }
  const active = rows.filter((row) => row.state === "OPEN");
  const context = (row: Request) =>
    `${row.name ? `${row.name} · ` : ""}${row.subjects.map((subject) => subject.name).join(" · ")} · ${t(
      "priority",
      {
        time: format.dateTime(new Date(row.submittedAt), {
          dateStyle: "medium",
          timeStyle: "short",
        }),
      },
    )}`;
  const recover = async (item: RequestAction, origin: HTMLElement) => {
    if (admitted.current || busy) return;
    admitted.current = true;
    const focus =
      item.kind === "ABORT" ? beginWithdrawalFocus(item.row.id, origin) : null;
    setWorking(true);
    try {
      await onRefresh();
    } catch {
      // The accepted source keeps its own read-only recovery; never replay it.
    } finally {
      if (focus) focus.ready = true;
      admitted.current = false;
      setWorking(false);
    }
  };
  const liveAction = action && rows.find((row) => row.id === action.row.id);
  const actionAllowed = Boolean(
    action &&
    liveAction?.state === "OPEN" &&
    !accepted.has(action.row.id) &&
    (!unconfirmed.has(action.row.id) ||
      (action.kind === "RECALL" &&
        unconfirmed.get(action.row.id)?.notAccepted)) &&
    !readBlocked &&
    (action.kind === "RECALL"
      ? !liveAction.pairings.length
      : liveAction.pairings.length &&
        !liveAction.reviews.some(
          (review) =>
            review.kind === "STUDENT_ABORT" && review.state === "PENDING",
        ) &&
        reason.trim()),
  );
  const checkAbort = async (
    attempt: UnconfirmedAbort,
    restart = false,
    origin?: HTMLElement,
  ) => {
    if (admitted.current || busy || concealed || readBlocked) return;
    admitted.current = true;
    const focus = beginWithdrawalFocus(attempt.selected.row.id, origin);
    setWorking(true);
    const id = attempt.selected.row.id;
    let retired = attempt.retired;
    let notAccepted = attempt.notAccepted ?? false;
    let receiptChecked = false;
    try {
      // Retiring an unused proof fences a delayed original POST. A missing/used
      // proof alone never establishes rejection of an old, unreceipted write.
      if (restart && !retired && !notAccepted) {
        const result = await cancel.mutateAsync({ ticket: attempt.ticket });
        retired = result.count === 1;
      }
      const receipt = await utils.studentWorkflow.abortReceipt.fetch(
        {
          id,
          ticket: attempt.ticket,
          reasonHash: await studentAbortReasonHash(attempt.reason),
        },
        { staleTime: 0 },
      );
      receiptChecked = true;
      if (receipt.status === "ACCEPTED") {
        setUnconfirmed((previous) => {
          const next = new Map(previous);
          next.delete(id);
          return next;
        });
        setAccepted((previous) =>
          new Map(previous).set(id, {
            kind: "ABORT",
            reviewId: receipt.reviewId,
          }),
        );
        setRecoveries((previous) => [...previous, attempt.selected]);
        try {
          await onRefresh();
          setRequestToast(workflows("saved"));
          setToastSeq((value) => value + 1);
        } catch {
          /* Exact accepted receipt retains read-only refresh. */
        }
      } else {
        notAccepted =
          notAccepted || retired || receipt.status === "NOT_ACCEPTED";
        let unavailable = attempt.unavailable;
        if (notAccepted) {
          const fresh = (await onRefresh()).find((row) => row.id === id);
          unavailable = !fresh
            ? "missing"
            : fresh.state !== "OPEN"
              ? "closed"
              : fresh.reviews.some(
                    (review) =>
                      review.kind === "STUDENT_ABORT" &&
                      review.state === "PENDING",
                  )
                ? "pending"
                : !requiresQuarterWithdrawal(fresh)
                  ? "unassigned"
                  : undefined;
          if (restart && fresh && !unavailable) {
            setUnconfirmed((previous) => {
              const next = new Map(previous);
              next.delete(id);
              return next;
            });
            setReason(attempt.reason);
            setFailure(null);
            setAction({ row: fresh, kind: "ABORT" });
            return;
          }
        }
        setUnconfirmed((previous) =>
          new Map(previous).set(id, {
            ...attempt,
            checked: true,
            retired,
            notAccepted,
            canRetire: receipt.status === "UNCONFIRMED" && receipt.canRetire,
            unavailable,
            error: undefined,
          }),
        );
      }
    } catch {
      setUnconfirmed((previous) =>
        new Map(previous).set(id, {
          ...attempt,
          retired,
          notAccepted,
          error: t(
            receiptChecked && notAccepted
              ? "abortRefreshFailed"
              : "abortCheckFailed",
          ),
        }),
      );
    } finally {
      if (focus) focus.ready = true;
      admitted.current = false;
      setWorking(false);
    }
  };
  const confirm = async (ticket: string) => {
    if (admitted.current || busy || !action || !actionAllowed) return;
    admitted.current = true;
    const selected = action;
    const origin = document.activeElement;
    const scope = confirmationContext.current?.closest(
      "dialog, [role='dialog']",
    );
    const focus =
      selected.kind === "ABORT" &&
      origin instanceof HTMLElement &&
      scope?.contains(origin)
        ? beginWithdrawalFocus(selected.row.id, origin, scope)
        : null;
    setWorking(true);
    setFailure(null);
    const submittedReason = reason.trim();
    try {
      let receipt: AcceptedRequestAction;
      if (selected.kind === "ABORT") {
        const result = await abort.mutateAsync({
          id: selected.row.id,
          reason: submittedReason,
          ticket,
        });
        receipt = { kind: "ABORT", reviewId: result.reviewId };
      } else {
        await recall.mutateAsync({ id: selected.row.id, ticket });
        receipt = { kind: "RECALL" };
      }
      setAccepted((previous) =>
        new Map(previous).set(selected.row.id, receipt),
      );
      setRecoveries((previous) => [...previous, selected]);
      setAction(null);
      try {
        await onRefresh();
        setRequestToast(workflows("saved"));
        setToastSeq((value) => value + 1);
      } catch {
        // Keep read-only recovery until the exact accepted result is observed.
      }
    } catch (error) {
      if (selected.kind === "ABORT") {
        // Preserve the exact intent even when a transport retry reports a used
        // ticket. This source cannot submit again until its outcome is resolved.
        setUnconfirmed((previous) =>
          new Map(previous).set(selected.row.id, {
            selected,
            ticket,
            reason: submittedReason,
            checked: false,
            retired: false,
          }),
        );
        setAction(null);
      } else
        setFailure(
          error instanceof Error
            ? localizeAccountErrorOrFallback(
                error.message,
                locale,
                t("actionFailed"),
              )
            : t("actionFailed"),
        );
    } finally {
      if (focus) focus.ready = true;
      admitted.current = false;
      setWorking(false);
    }
  };
  const confirmSubjectAction = async (ticket: string) => {
    if (admitted.current || busy || !subjectAction || readBlocked) return;
    if (subjectAction.kind === "DROP" && !subjectReason.trim()) return;
    admitted.current = true;
    const selected = subjectAction;
    setWorking(true);
    setFailure(null);
    setSubjectToast(null);
    setSubjectRefreshFailed(false);
    try {
      if (selected.kind === "DROP") {
        await dropSubject.mutateAsync({
          id: selected.row.id,
          pairingId: selected.pairing.id,
          reason: subjectReason.trim(),
          ticket,
        });
      } else {
        await reopenSubject.mutateAsync({
          id: selected.row.id,
          reviewId: selected.drop.reviewId,
          ticket,
        });
      }
      setSubjectAction(null);
      setSubjectReason("");
      try {
        await onRefresh();
        setSubjectToast(
          selected.kind === "DROP"
            ? t("subjectDropSubmitted", { subject: selected.pairing.subject })
            : t("reopenSubjectSubmitted", {
                subject: selected.drop.subjectName,
              }),
        );
      } catch {
        setSubjectRefreshFailed(true);
      }
    } catch (error) {
      setFailure(
        error instanceof Error
          ? localizeAccountErrorOrFallback(
              error.message,
              locale,
              t("actionFailed"),
            )
          : t("actionFailed"),
      );
    } finally {
      admitted.current = false;
      setWorking(false);
    }
  };
  if (concealed) return null;
  return (
    <>
      {subjectToast && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => setSubjectToast(null)}
        >
          {subjectToast}
        </StatusToast>
      )}
      {requestToast && (
        <StatusToast
          key={`request-toast-${toastSeq}`}
          tone="success"
          announcement="status"
          onDismiss={() => setRequestToast(null)}
        >
          {requestToast}
        </StatusToast>
      )}
      {failure && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => setFailure(null)}
        >
          {failure}
        </StatusToast>
      )}
      {subjectRefreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="status"
          action={
            <Button
              disabled={busy}
              onClick={async () => {
                if (admitted.current || busy) return;
                admitted.current = true;
                setWorking(true);
                try {
                  await onRefresh();
                  setSubjectRefreshFailed(false);
                } catch {
                  // Retain read-only recovery notice.
                } finally {
                  admitted.current = false;
                  setWorking(false);
                }
              }}
            >
              {t("retryRefresh")}
            </Button>
          }
        >
          {t("subjectActionSavedRefresh")}
        </InlineNotice>
      )}
      {[...unconfirmed.values()].map((attempt) => (
        <InlineNotice
          key={attempt.selected.row.id}
          tone="warning"
          announcement="status"
          action={
            <>
              <Button
                ref={registerWithdrawalTarget(
                  `check:${attempt.selected.row.id}`,
                )}
                disabled={busy || readBlocked}
                onClick={(event) =>
                  void checkAbort(attempt, false, event.currentTarget)
                }
              >
                {t("checkAbortSubmission")}
              </Button>
              {attempt.checked &&
                !attempt.unavailable &&
                (attempt.canRetire === true ||
                  attempt.retired ||
                  attempt.notAccepted === true) && (
                  <Button
                    disabled={busy || readBlocked}
                    onClick={(event) =>
                      void checkAbort(attempt, true, event.currentTarget)
                    }
                  >
                    {t("freshAbortReview")}
                  </Button>
                )}
            </>
          }
        >
          <p className="font-medium">
            {attempt.unavailable === "missing"
              ? t("abortFreshMissing")
              : context(attempt.selected.row)}
          </p>
          <p>
            {t(
              attempt.notAccepted
                ? "abortNotAccepted"
                : attempt.checked
                  ? attempt.canRetire || attempt.retired
                    ? "abortNotConfirmed"
                    : "abortStillUnknown"
                  : "abortUnconfirmed",
            )}
          </p>
          {attempt.unavailable && attempt.unavailable !== "missing" && (
            <p>{t(`abortFreshUnavailable.${attempt.unavailable}`)}</p>
          )}
          {attempt.error && <p role="alert">{attempt.error}</p>}
        </InlineNotice>
      ))}
      {recoveries.map((item) => (
        <InlineNotice
          key={item.row.id}
          tone="warning"
          announcement="status"
          action={
            <Button
              ref={registerWithdrawalTarget(`retry:${item.row.id}`)}
              disabled={busy}
              aria-label={
                recoveries.length > 1
                  ? `${t("retryRefresh")} · ${context(item.row)}`
                  : undefined
              }
              onClick={(event) => void recover(item, event.currentTarget)}
            >
              {t("retryRefresh")}
            </Button>
          }
        >
          <p className="font-medium">{context(item.row)}</p>
          <p>
            {t(item.kind === "RECALL" ? "recallAccepted" : "abortAccepted")}
          </p>
        </InlineNotice>
      ))}
      {active.map((row) => (
        <CurrentRequest
          key={row.id}
          row={row}
          requestRef={registerWithdrawalTarget(`request:${row.id}`)}
          context={context(row)}
          multiple={active.length > 1}
          readBlocked={readBlocked || busy}
          subjectRefreshBlocked={subjectRefreshFailed}
          actionAccepted={
            accepted.has(row.id) ||
            (unconfirmed.has(row.id) &&
              (!unconfirmed.get(row.id)?.notAccepted ||
                requiresQuarterWithdrawal(row)))
          }
          onEdit={() => {
            if (
              editing ||
              editingAvailability ||
              action ||
              subjectAction ||
              admitted.current ||
              busy ||
              readBlocked ||
              (unconfirmed.has(row.id) && !unconfirmed.get(row.id)?.notAccepted)
            )
              return;
            setEditing(row);
          }}
          onEditAvailability={() => {
            if (
              editing ||
              editingAvailability ||
              action ||
              subjectAction ||
              admitted.current ||
              busy ||
              readBlocked ||
              (unconfirmed.has(row.id) && !unconfirmed.get(row.id)?.notAccepted)
            )
              return;
            setEditingAvailabilityId(row.id);
          }}
          onAction={(kind) => {
            if (
              editing ||
              editingAvailability ||
              action ||
              subjectAction ||
              admitted.current ||
              busy ||
              readBlocked ||
              accepted.has(row.id) ||
              (unconfirmed.has(row.id) &&
                !(kind === "RECALL" && unconfirmed.get(row.id)?.notAccepted))
            )
              return;
            setReason("");
            setFailure(null);
            setAction({ row, kind });
          }}
          onSubjectDrop={(pairing) => {
            if (
              editing ||
              editingAvailability ||
              action ||
              subjectAction ||
              admitted.current ||
              busy ||
              readBlocked ||
              subjectRefreshFailed ||
              accepted.has(row.id) ||
              unconfirmed.has(row.id)
            )
              return;
            setSubjectReason("");
            setFailure(null);
            setSubjectAction({ kind: "DROP", row, pairing });
          }}
          onSubjectReopen={(drop) => {
            if (
              editing ||
              editingAvailability ||
              action ||
              subjectAction ||
              admitted.current ||
              busy ||
              readBlocked ||
              subjectRefreshFailed ||
              accepted.has(row.id) ||
              unconfirmed.has(row.id)
            )
              return;
            setFailure(null);
            setSubjectAction({ kind: "REOPEN", row, drop });
          }}
        />
      ))}
      {editing && (
        <StudentSignupEditor
          key={editing.id}
          requestId={editing.id}
          requestContext={context(editing)}
          onClose={() => setEditing(null)}
        />
      )}
      {editingAvailability && (
        <TuteeAvailabilityDialog
          key={editingAvailability.id}
          requestId={editingAvailability.id}
          requestContext={context(editingAvailability)}
          initialSlotIds={editingAvailability.slots.map((slot) => slot.id)}
          currentVersion={editingAvailability.currentVersion}
          requiredSlotCount={minimumTuteeAvailabilitySlots(
            editingAvailability.subjects.map((subject) => subject.id),
            (editingAvailability.droppedSubjects ?? []).map(
              (drop) => drop.subjectId,
            ),
          )}
          onClose={() => setEditingAvailabilityId(null)}
        />
      )}
      {subjectAction && (
        <TimedActionDialog
          action={
            subjectAction.kind === "DROP" ? "SUBJECT_DROP" : "SUBJECT_REOPEN"
          }
          target={
            subjectAction.kind === "DROP"
              ? `${subjectAction.row.id}:${subjectAction.pairing.id}`
              : `${subjectAction.row.id}:${subjectAction.drop.reviewId}`
          }
          title={
            subjectAction.kind === "DROP"
              ? t("subjectDropTitle", {
                  subject: subjectAction.pairing.subject,
                })
              : t("reopenSubjectTitle", {
                  subject: subjectAction.drop.subjectName,
                })
          }
          message={
            subjectAction.kind === "DROP"
              ? t("subjectDropConsequences", {
                  subject: subjectAction.pairing.subject,
                  days:
                    subjectAction.row.subjectDropCooldownDays ??
                    SUBJECT_DROP_COOLDOWN_DAYS,
                })
              : t("reopenSubjectConsequences", {
                  subject: subjectAction.drop.subjectName,
                })
          }
          busy={busy}
          error={failure ?? undefined}
          hideInlineError
          canConfirm={
            !readBlocked &&
            (subjectAction.kind === "REOPEN" || !!subjectReason.trim())
          }
          onCancel={() => {
            if (!admitted.current && !busy) {
              setFailure(null);
              setSubjectAction(null);
            }
          }}
          onConfirm={confirmSubjectAction}
        >
          <p className="font-medium">
            {subjectAction.kind === "DROP"
              ? `${subjectAction.pairing.subject} · ${subjectAction.pairing.tutor.englishName}`
              : subjectAction.drop.subjectName}
          </p>
          {readFeedback}
          {subjectAction.kind === "DROP" && (
            <label className="block text-sm">
              {t("reason")}
              <textarea
                className="input mt-2 w-full"
                rows={3}
                maxLength={2000}
                disabled={busy}
                value={subjectReason}
                onChange={(event) => setSubjectReason(event.target.value)}
              />
            </label>
          )}
        </TimedActionDialog>
      )}
      {action && (
        <TimedActionDialog
          action={action.kind === "ABORT" ? "SURVEY_ABORT" : action.kind}
          target={action.row.id}
          title={t(action.kind === "ABORT" ? "applyAbort" : "recall")}
          message={t(
            action.kind === "ABORT"
              ? "abortConsequences"
              : "recallConsequences",
          )}
          busy={busy}
          error={failure ?? undefined}
          hideInlineError
          canConfirm={actionAllowed}
          onCancel={() => {
            if (!admitted.current && !busy) {
              setFailure(null);
              setAction(null);
            }
          }}
          onConfirm={confirm}
        >
          <p ref={confirmationContext} className="font-medium">
            {context(action.row)}
          </p>
          {readFeedback}
          {action.kind === "ABORT" && (
            <label className="block text-sm">
              {t("reason")}
              <textarea
                className="input mt-2 w-full"
                rows={3}
                maxLength={2000}
                disabled={busy}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
            </label>
          )}
        </TimedActionDialog>
      )}
    </>
  );
}

function CurrentRequest({
  row,
  requestRef,
  context,
  multiple,
  readBlocked,
  subjectRefreshBlocked,
  actionAccepted,
  onEdit,
  onEditAvailability,
  onAction,
  onSubjectDrop,
  onSubjectReopen,
}: {
  row: Request;
  requestRef: (node: HTMLElement | null) => void;
  context: string;
  multiple: boolean;
  readBlocked: boolean;
  subjectRefreshBlocked: boolean;
  actionAccepted: boolean;
  onEdit: () => void;
  onEditAvailability: () => void;
  onAction: (kind: "RECALL" | "ABORT") => void;
  onSubjectDrop: (pairing: Request["pairings"][number]) => void;
  onSubjectReopen: (drop: NonNullable<Request["droppedSubjects"]>[number]) => void;
}) {
  const format = useFormatter();
  const locale = useLocale();
  const t = useTranslations("workflow");
  const signupEditing = useTranslations("signupEditing");
  const tuteeAvailability = useTranslations("tuteePortal.availability");
  const appeals = useTranslations("signupAppeal");
  const scheduling = useTranslations("scheduling");
  const headingId = useId();
  const submissionId = useId();
  const abortPending = row.reviews.some(
    (r) => r.kind === "STUDENT_ABORT" && r.state === "PENDING",
  );
  const droppedSubjects = useMemo(
    () => row.droppedSubjects ?? [],
    [row.droppedSubjects],
  );
  const droppedSubjectIds = droppedSubjects.map((drop) => drop.subjectId);
  const dropBoundaries = useMemo(
    () =>
      droppedSubjects.flatMap((drop) => {
        if (!drop.reopenEligibleAt) return [];
        const ms = new Date(drop.reopenEligibleAt).getTime();
        return Number.isFinite(ms) ? [ms] : [];
      }),
    [droppedSubjects],
  );
  const clockNowMs = useServerBoundaryClock(
    parseServerNowMs(row.serverNow),
    dropBoundaries,
  );
  const effectiveNow = useMemo(
    () => (clockNowMs === undefined ? undefined : new Date(clockNowMs)),
    [clockNowMs],
  );
  const pendingDropSubjectIds = row.reviews.flatMap((review) => {
    if (review.kind !== "SUBJECT_DROP" || review.state !== "PENDING") return [];
    if (review.subjectId) return [review.subjectId];
    const matchedPairing = row.pairings.find(
      (pairing) => pairing.id === review.pairingId,
    );
    const matchedSubject = matchedPairing
      ? row.subjects.find((subject) => subject.name === matchedPairing.subject)
      : undefined;
    return matchedSubject ? [matchedSubject.id] : [];
  });
  const choiceIds = row.subjects.map((subject) => subject.id);
  const needsWithdrawal = requiresQuarterWithdrawal(row);
  return (
    <article
      ref={requestRef}
      className="space-y-4"
      aria-labelledby={headingId}
      aria-describedby={submissionId}
    >
      <div className="card space-y-4 p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="badge-green">{t("verified")}</span>
            {row.editedAt && <span className="badge-slate">{t("edited")}</span>}
            {row.priorityAt && (
              <span className="badge-amber">{t("priorityResetBadge")}</span>
            )}
          </div>
          <Button
            variant="secondary"
            size="compact"
            disabled={readBlocked}
            aria-label={
              multiple ? `${signupEditing("edit")} · ${context}` : undefined
            }
            aria-describedby={`${headingId} ${submissionId}`}
            onClick={onEdit}
          >
            {signupEditing("edit")}
          </Button>
        </div>
        <h3 id={headingId} tabIndex={-1} className="text-lg font-semibold">
          {row.subjects.map((s) => s.name).join(" · ")}
        </h3>
        {multiple && row.name && <p className="text-sm">{row.name}</p>}
        <div id={submissionId} className="space-y-1">
          {row.priorityAt && (
            <p className="text-sm font-medium text-amber-800">
              {t("priorityReset", {
                time: format.dateTime(new Date(row.priorityAt), {
                  dateStyle: "medium",
                  timeStyle: "short",
                }),
              })}
            </p>
          )}
          <p className="muted text-sm">
            {t("priority", {
              time: format.dateTime(new Date(row.submittedAt), {
                dateStyle: "medium",
                timeStyle: "short",
              }),
            })}
          </p>
        </div>
        {(row.canAppeal || row.appeal) && (
          <InlineNotice
            tone="warning"
            announcement="status"
            action={
              <Button
                variant="secondary"
                size="compact"
                disabled={readBlocked}
                aria-label={
                  multiple ? `${appeals("staffTitle")} · ${context}` : undefined
                }
                aria-describedby={`${headingId} ${submissionId}`}
                onClick={onEdit}
              >
                {appeals("action")}
              </Button>
            }
          >
            <p className="font-semibold">{appeals("title")}</p>
            <p className="mt-1">
              {row.appeal
                ? appeals(
                    row.appeal.state === "PENDING"
                      ? "pending"
                      : row.appeal.state === "ACCEPTED"
                        ? "accepted"
                        : "rejected",
                  )
                : appeals("help")}
            </p>
          </InlineNotice>
        )}
        <div className="border-t border-slate-100 pt-4">
          <h4 className="font-semibold">{t("assignments")}</h4>
          {row.pairings.length ? (
            <ul className="mt-2 divide-y divide-slate-100">
              {row.pairings.map((p) => {
                const matchedSubject = row.subjects.find(
                  (subject) => subject.name === p.subject,
                );
                const dropPending = row.reviews.some(
                  (review) =>
                    review.kind === "SUBJECT_DROP" &&
                    review.state === "PENDING" &&
                    (review.pairingId === p.id ||
                      (review.subjectId != null &&
                        review.subjectId === matchedSubject?.id)),
                );
                const canDrop =
                  !abortPending &&
                  !dropPending &&
                  !!matchedSubject &&
                  canRequestSubjectDrop(choiceIds, matchedSubject.id, [
                    ...droppedSubjectIds,
                    ...pendingDropSubjectIds,
                  ]);
                return (
                  <li
                    key={p.id}
                    className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm first:pt-1 last:pb-0"
                  >
                    <div className="min-w-0">
                      <span className="font-medium">{p.subject}</span> ·{" "}
                      <ParticipantName
                        name={p.tutor.englishName}
                        username={p.tutor.user?.username}
                      />{" "}
                      · {pairingScheduleText(p, scheduling("awaiting"), locale)}
                    </div>
                    {dropPending ? (
                      <span className="badge-amber">
                        {t("subjectDropPending")}
                      </span>
                    ) : canDrop ? (
                      <Button
                        variant="danger"
                        size="compact"
                        disabled={
                          readBlocked || actionAccepted || subjectRefreshBlocked
                        }
                        aria-label={t("dropSubjectAria", {
                          subject: p.subject,
                        })}
                        onClick={() => onSubjectDrop(p)}
                      >
                        {t("dropSubjectAction")}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="muted mt-2">{t("waitingMatch")}</p>
          )}
          {droppedSubjects.length > 0 && (
            <div className="mt-4 space-y-2 border-t border-slate-100 pt-4">
              <h5 className="text-sm font-semibold">
                {t("droppedSubjectsHeading")}
              </h5>
              <ul className="divide-y divide-slate-100">
                {droppedSubjects.map((drop) => {
                  const cooldownEnded = canReopenSubjectDrop(
                    {
                      kind: "SUBJECT_DROP",
                      state: "APPROVED",
                      subjectId: drop.subjectId,
                      reopenEligibleAt: drop.reopenEligibleAt,
                      reopenedAt: null,
                    },
                    effectiveNow,
                  );
                  const reopenable = !abortPending && cooldownEnded;
                  return (
                    <li
                      key={drop.reviewId}
                      className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm first:pt-1 last:pb-0"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">
                            {drop.subjectName}
                          </span>
                          <span className="badge-slate">
                            {t("subjectDroppedBadge")}
                          </span>
                        </div>
                        <p className="muted text-xs">
                          {cooldownEnded
                            ? t(
                                abortPending
                                  ? "subjectDropReopenBlockedByAbort"
                                  : "subjectDropReopenReady",
                              )
                            : drop.reopenEligibleAt
                              ? t("subjectDropLockedUntil", {
                                  date: format.dateTime(
                                    new Date(drop.reopenEligibleAt),
                                    { dateStyle: "medium", timeStyle: "short" },
                                  ),
                                })
                              : t("subjectDropLockedGeneric")}
                        </p>
                      </div>
                      {reopenable && (
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            variant="secondary"
                            size="compact"
                            disabled={
                              readBlocked ||
                              actionAccepted ||
                              subjectRefreshBlocked
                            }
                            aria-label={t("reopenSubjectAria", {
                              subject: drop.subjectName,
                            })}
                            onClick={() => onSubjectReopen(drop)}
                          >
                            {t("reopenSubjectAction")}
                          </Button>
                          <Button
                            variant="secondary"
                            size="compact"
                            disabled={
                              readBlocked ||
                              actionAccepted ||
                              subjectRefreshBlocked
                            }
                            onClick={onEdit}
                          >
                            {t("changeSubjectAction")}
                          </Button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      </div>
      <section className="card space-y-4 p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h4 className="font-semibold">{t("availability")}</h4>
          <Button
            variant="secondary"
            size="compact"
            disabled={readBlocked}
            aria-label={
              multiple ? `${tuteeAvailability("edit")} · ${context}` : undefined
            }
            aria-describedby={`${headingId} ${submissionId}`}
            onClick={onEditAvailability}
          >
            {tuteeAvailability("edit")}
          </Button>
        </div>
        <p className="muted text-sm">{tuteeAvailability("cardHelp")}</p>
        <ul className="grid gap-2 text-sm sm:grid-cols-2">
          {row.slots.map((slot) => (
            <li key={slot.id}>
              {formatWeekday(slot.dayOfWeek, locale)} {minToHm(slot.startMin)}–
              {minToHm(slot.endMin)}
            </li>
          ))}
        </ul>
      </section>
      <section data-tone="warning" className="card warning-surface p-6">
        <h4 className="font-semibold">{t("participation")}</h4>
        <p className="mt-2 text-sm text-slate-600">
          {t(needsWithdrawal ? "abortHelp" : "recallHelp")}
        </p>
        {abortPending ? (
          <p
            role="status"
            tabIndex={-1}
            data-withdrawal-status
            className="mt-3 font-medium"
          >
            {t("abortPending")}
          </p>
        ) : (
          <button
            className="btn-danger btn-sm mt-4"
            disabled={readBlocked || actionAccepted}
            aria-label={
              multiple
                ? `${t(needsWithdrawal ? "applyAbort" : "recall")} · ${context}`
                : undefined
            }
            aria-describedby={`${headingId} ${submissionId}`}
            onClick={() => onAction(needsWithdrawal ? "ABORT" : "RECALL")}
          >
            {t(needsWithdrawal ? "applyAbort" : "recall")}
          </button>
        )}
      </section>
    </article>
  );
}
