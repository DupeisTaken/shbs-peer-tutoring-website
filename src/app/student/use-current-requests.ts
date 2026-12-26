"use client";

import { useCallback, useRef, useState } from "react";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { requiresQuarterWithdrawal } from "~/lib/subject-drop";
import { studentAbortReasonHash } from "~/lib/student-abort-intent";
import { useWithdrawalFocus } from "./use-withdrawal-focus";

export type StudentRequest = RouterOutputs["studentWorkflow"]["mine"][number];
export type RequestAction = { row: StudentRequest; kind: "RECALL" | "ABORT" };
export type SubjectAction =
  | {
      kind: "DROP";
      row: StudentRequest;
      pairing: StudentRequest["pairings"][number];
    }
  | {
      kind: "REOPEN";
      row: StudentRequest;
      drop: NonNullable<StudentRequest["droppedSubjects"]>[number];
    };
export type AcceptedRequestAction =
  | { kind: "RECALL" }
  | { kind: "ABORT"; reviewId: string };
export type UnconfirmedAbort = {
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

/** Dialogs and accepted receipts belong to the list, not a removable OPEN card.
 * Source IDs keep actions stable when reads reorder or close another request. */
export function useCurrentRequests({
  rows,
  readBlocked,
  readVerified,
  concealed,
  onRefresh,
  focusFallback,
}: {
  rows: StudentRequest[];
  readBlocked: boolean;
  readVerified: boolean;
  concealed: boolean;
  onRefresh: () => Promise<StudentRequest[]>;
  focusFallback: (id: string) => HTMLElement | null;
}) {
  const format = useFormatter();
  const locale = useLocale();
  const t = useTranslations("workflow");
  const workflows = useTranslations("workflows");
  const [editing, setEditing] = useState<StudentRequest | null>(null);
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

  const { registerWithdrawalTarget, beginWithdrawalFocus } = useWithdrawalFocus(
    {
      busy,
      hasActiveAction: Boolean(action),
      concealed,
      readBlocked,
      hasUnconfirmed: (id) => unconfirmed.has(id),
      hasRecovery: (id) => recoveries.some((item) => item.row.id === id),
      focusFallback,
    },
  );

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
  const context = (row: StudentRequest) =>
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

  const retrySubjectRefresh = async () => {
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

  const isActionAccepted = (row: StudentRequest) =>
    accepted.has(row.id) ||
    (unconfirmed.has(row.id) &&
      (!unconfirmed.get(row.id)?.notAccepted ||
        requiresQuarterWithdrawal(row)));

  const openEdit = (row: StudentRequest) => {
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
  };

  const openEditAvailability = (row: StudentRequest) => {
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
  };

  const openAction = (row: StudentRequest, kind: "RECALL" | "ABORT") => {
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
  };

  const openSubjectDrop = (
    row: StudentRequest,
    pairing: StudentRequest["pairings"][number],
  ) => {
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
  };

  const openSubjectReopen = (
    row: StudentRequest,
    drop: NonNullable<StudentRequest["droppedSubjects"]>[number],
  ) => {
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
  };

  const cancelAction = () => {
    if (!admitted.current && !busy) {
      setFailure(null);
      setAction(null);
    }
  };

  const cancelSubjectAction = () => {
    if (!admitted.current && !busy) {
      setFailure(null);
      setSubjectAction(null);
    }
  };

  const setConfirmationContext = useCallback(
    (node: HTMLParagraphElement | null) => {
      confirmationContext.current = node;
    },
    [],
  );

  return {
    active,
    busy,
    context,
    editing,
    editingAvailability,
    action,
    subjectAction,
    reason,
    setReason,
    subjectReason,
    setSubjectReason,
    subjectToast,
    requestToast,
    toastSeq,
    subjectRefreshFailed,
    failure,
    recoveries,
    unconfirmed,
    actionAllowed,
    setConfirmationContext,
    registerWithdrawalTarget,
    isActionAccepted,
    recover,
    retrySubjectRefresh,
    checkAbort,
    confirm,
    confirmSubjectAction,
    openEdit,
    closeEdit: () => setEditing(null),
    openEditAvailability,
    closeEditAvailability: () => setEditingAvailabilityId(null),
    openAction,
    cancelAction,
    openSubjectDrop,
    openSubjectReopen,
    cancelSubjectAction,
    dismissSubjectToast: () => setSubjectToast(null),
    dismissRequestToast: () => setRequestToast(null),
    dismissFailure: () => setFailure(null),
  };
}

export type CurrentRequestsController = ReturnType<typeof useCurrentRequests>;
