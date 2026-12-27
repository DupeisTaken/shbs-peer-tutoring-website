"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { Button } from "~/app/_components/ui/button";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { InlineNotice } from "~/app/_components/ui/patterns";
import { WorkloadAssignmentConfirmation } from "~/app/_components/assignment-workload";
import {
  QualifiedTutorSelect,
  type AssignmentMatchingContext,
} from "~/app/_components/qualified-tutor-select";
import { TimedActionDialog } from "~/app/_components/timed-action-dialog";
import {
  ParticipantName,
  participantNameLabel,
} from "~/app/_components/participant-name";
import { useReadOnly } from "~/app/_components/read-only";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { invalidateWorkloads } from "~/lib/workload-cache";
import { SignupAssignmentRelease } from "./signup-review-actions";
import type { Row, Tutor } from "./board-types";

/** Assignment evidence and its existing review stay together, one row per pairing. */
export function AssignedSubject({
  row,
  pairing,
  canRelease,
  proposal,
  onAttention,
  returnFocusFallback,
}: {
  row: Row;
  pairing: Row["pairings"][number];
  canRelease: boolean;
  proposal: boolean;
  onAttention?: () => void;
  returnFocusFallback?: () => HTMLElement | null;
}) {
  return (
    <div
      role="group"
      aria-label={pairing.subject}
      className="grid min-w-0 items-center gap-x-5 gap-y-2 py-3.5 first:pt-0 last:pb-0 lg:grid-cols-[minmax(11rem,13.5rem)_minmax(0,1fr)]"
    >
      {/* Long words must wrap inside the subject track, never over its controls. */}
      <span className="max-w-full min-w-0 text-sm font-semibold wrap-anywhere whitespace-normal text-slate-900">
        {pairing.subject}
      </span>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="badge-green">
          <ParticipantName
            name={pairing.tutor.englishName}
            username={pairing.tutor.user?.username}
          />
        </span>
        {canRelease && (
          <SignupAssignmentRelease
            row={row}
            pairing={pairing}
            proposal={proposal}
            onAttention={onAttention}
            returnFocusFallback={returnFocusFallback}
          />
        )}
      </div>
    </div>
  );
}

export function Assignment({
  row,
  subject,
  tutors,
  tutorOptionLabel,
  assigned,
  matchingContext,
  onAttention,
  returnFocusFallback,
}: {
  row: Row;
  subject: { id: string; name: string };
  tutors: Tutor[];
  tutorOptionLabel: (id: string) => string;
  assigned: boolean;
  matchingContext?: AssignmentMatchingContext;
  onAttention?: () => void;
  returnFocusFallback?: () => HTMLElement | null;
}) {
  const t = useTranslations("workflow");
  const editing = useTranslations("signupEditing");
  const names = useTranslations("participantNames");
  const validationText = useTranslations("formValidation");
  const tutorErrorId = useId();
  const {
    containerRef: assignContainerRef,
    attempted: assignAttempted,
    markAttempted: markAssignAttempted,
    resetValidation: resetAssignValidation,
  } = useFormValidation<HTMLDivElement>();
  const tuteeSlotIds = useMemo(
    () => row.slots.map((slot) => slot.id),
    [row.slots],
  );
  const utils = api.useUtils();
  const [tutorId, setTutorId] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  const reviewSequence = useRef(0);
  const activeReview = useRef<number | null>(null);
  const [consequenceTicket, setConsequenceTicket] = useState<string | null>(
    null,
  );
  const readOnly = useReadOnly();
  const assign = api.studentWorkflow.assign.useMutation();
  const allowed = !readOnly && !row.isInvalid;
  const canWrite = useRef(allowed);
  const [previousAllowed, setPreviousAllowed] = useState(allowed);
  const activeTicket = useRef<string | null>(null);
  const admitted = useRef(false);
  const accepted = useRef(false);
  const [working, setWorking] = useState(false);
  const assignBusy = working || Boolean(assign.isPending);
  const [emailFailed, setEmailFailed] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [approvalId, setApprovalId] = useState<string | null>(null);
  const assignmentError = assign.error?.message;
  useEffect(() => {
    if (needsRefresh || emailFailed || approvalId || assignmentError)
      onAttention?.();
  }, [
    needsRefresh,
    emailFailed,
    approvalId,
    assignmentError,
    assigned,
    onAttention,
  ]);
  const refresh = () =>
    settleRefreshes([
      () => invalidateAndReport(utils.studentWorkflow.adminRequests),
      () => invalidateAndReport(utils.admin.tutees),
      () => invalidateAndReport(utils.admin.pairings),
      () => invalidateWorkloads(utils, true),
      ...(utils.admin.navQueueCounts
        ? [() => invalidateAndReport(utils.admin.navQueueCounts)]
        : []),
      ...(utils.admin.activitySummary
        ? [() => invalidateAndReport(utils.admin.activitySummary)]
        : []),
    ]);
  if (previousAllowed !== allowed) {
    setPreviousAllowed(allowed);
    if (!allowed) {
      // Unsubmitted proof is revoked without discarding accepted-write recovery.
      setOpen(null);
      setConsequenceTicket(null);
    }
  }
  useEffect(() => {
    canWrite.current = allowed;
    if (!allowed) {
      activeReview.current = null;
      activeTicket.current = null;
    }
  }, [allowed]);
  const recover = async () => {
    if (admitted.current) return;
    admitted.current = true;
    setWorking(true);
    try {
      await refresh();
      setNeedsRefresh(false);
    } catch {
      setNeedsRefresh(true);
    } finally {
      admitted.current = false;
      setWorking(false);
    }
  };
  const commit = async (overrideTicket?: string) => {
    if (
      !canWrite.current ||
      admitted.current ||
      accepted.current ||
      !consequenceTicket ||
      activeTicket.current !== consequenceTicket
    )
      return;
    admitted.current = true;
    setWorking(true);
    try {
      try {
        const result = await assign.mutateAsync({
          id: row.id,
          subjectId: subject.id,
          tutorId,
          ticket: consequenceTicket,
          overrideTicket,
        });
        setEmailFailed(!result.emailSent);
      } catch (failure) {
        const queued = queuedApprovalId(failure);
        if (!queued) throw failure;
        assign.reset();
        setApprovalId(queued);
      }
      // Acceptance closes the write lifecycle before reads. A failed refresh
      // offers only read recovery, never another submission of the saved intent.
      accepted.current = true;
      setOpen(null);
      activeTicket.current = null;
      setConsequenceTicket(null);
      try {
        await refresh();
        setNeedsRefresh(false);
      } catch {
        setNeedsRefresh(true);
      }
    } finally {
      admitted.current = false;
      setWorking(false);
    }
  };
  const approvalLink = approvalId ? (
    <Link
      className="link inline-flex min-h-11 items-center lg:min-h-8"
      href={`/admin/approvals?request=${encodeURIComponent(approvalId)}`}
    >
      {editing("queued")}
    </Link>
  ) : null;
  return (
    <>
      {!assigned && (
        <div
          ref={assignContainerRef}
          role="group"
          aria-label={subject.name}
          className="grid min-w-0 gap-x-5 gap-y-0 py-4 first:pt-0 last:pb-0 lg:grid-cols-[minmax(11rem,13.5rem)_minmax(0,1fr)]"
        >
          {/* Share the field's four rows so the subject centers on the select,
           * independently of wrapped labels and workload guidance. The select
           * keeps its control height when a long subject makes that row taller. */}
          <span
            className={`max-w-full min-w-0 text-sm font-semibold wrap-anywhere whitespace-normal text-slate-900 lg:col-start-1 lg:self-center ${!readOnly && !row.isInvalid ? "mb-2 lg:row-start-2 lg:mb-0" : ""}`}
          >
            {subject.name}
          </span>
          {!readOnly && !row.isInvalid && (
            <div className="min-w-0 lg:col-start-2 lg:row-span-4 lg:row-start-1 lg:grid lg:grid-rows-subgrid">
              <QualifiedTutorSelect
                className="lg:row-span-4 lg:row-start-1 lg:grid-rows-subgrid lg:[&_select]:self-center"
                labelClassName="block text-xs font-medium text-slate-600"
                invalid={assignAttempted && !tutorId}
                errorId={assignAttempted && !tutorId ? tutorErrorId : undefined}
                matchingContext={matchingContext}
                tuteeSlotIds={tuteeSlotIds}
                actions={
                  <button
                    type="button"
                    className="btn-primary min-h-11 w-full sm:w-auto lg:min-h-10 lg:min-w-[7.5rem]"
                    disabled={assignBusy || needsRefresh}
                    onClick={() => {
                      if (assignBusy || admitted.current || needsRefresh) return;
                      if (!tutorId) {
                        markAssignAttempted();
                        return;
                      }
                      resetAssignValidation();
                      // A later explicit reassignment starts a new review only after
                      // the previous write has synchronized; background reads cannot.
                      assign.reset();
                      accepted.current = false;
                      setEmailFailed(false);
                      setApprovalId(null);
                      activeReview.current = ++reviewSequence.current;
                      setOpen(activeReview.current);
                    }}
                  >
                    {t("assign")}
                  </button>
                }
                label={t("chooseTutor", { subject: subject.name })}
                tutors={tutors}
                optionLabel={tutorOptionLabel}
                subjectId={subject.id}
                value={tutorId}
                disabled={assignBusy || needsRefresh}
                onChange={(value) => {
                  if (assignBusy || admitted.current || needsRefresh) return;
                  resetAssignValidation();
                  assign.reset();
                  setOpen(null);
                  activeReview.current = null;
                  activeTicket.current = null;
                  setConsequenceTicket(null);
                  setTutorId(value);
                }}
              />
              <FieldError id={tutorErrorId} className="lg:col-start-1">
                {assignAttempted && !tutorId
                  ? validationText("selectOption")
                  : null}
              </FieldError>
            </div>
          )}
        </div>
      )}
      {emailFailed && (
        <p role="status" className="pt-3 text-sm text-amber-800">
          {t("resendFailed")}
        </p>
      )}
      {needsRefresh && (
        <InlineNotice
          tone="success"
          announcement="status"
          action={
            <Button disabled={working} onClick={() => void recover()}>
              {editing("retryRefresh")}
            </Button>
          }
        >
          {approvalLink ?? editing("savedRefresh")}
        </InlineNotice>
      )}
      {!needsRefresh && approvalLink}
      {consequenceTicket && !readOnly && !row.isInvalid && (
        <WorkloadAssignmentConfirmation
          operation="studentWorkflow.assign"
          payload={{
            id: row.id,
            subjectId: subject.id,
            tutorId,
            ticket: consequenceTicket,
          }}
          busy={assignBusy}
          tutorId={tutorId}
          error={assign.error?.message}
          onCancel={() => {
            if (assignBusy || admitted.current) return;
            assign.reset();
            activeTicket.current = null;
            setConsequenceTicket(null);
          }}
          onConfirm={commit}
        />
      )}
      {open && !readOnly && !row.isInvalid && (
        <TimedActionDialog
          key={`${row.id}:${subject.id}:${tutorId}`}
          action="ASSIGN"
          target={row.id}
          title={t("assignTitle", {
            name: participantNameLabel(
              row.name,
              row.username,
              names("unnamed"),
            ),
          })}
          message={`${subject.name} → ${participantNameLabel(tutors.find((tu) => tu.id === tutorId)?.englishName, tutors.find((tu) => tu.id === tutorId)?.user?.username, names("unnamed"))}\n\n${t(row.confirmedAt ? "assignVerifiedConsequences" : "assignConsequences")}`}
          busy={assignBusy}
          error={assign.error?.message}
          returnFocusFallback={returnFocusFallback}
          onCancel={() => {
            if (assignBusy || admitted.current) return;
            assign.reset();
            activeReview.current = null;
            setOpen(null);
          }}
          onConfirm={(ticket) => {
            if (
              !canWrite.current ||
              activeReview.current !== open ||
              assignBusy ||
              admitted.current
            )
              return;
            assign.reset();
            activeReview.current = null;
            setOpen(null);
            activeTicket.current = ticket;
            setConsequenceTicket(ticket);
          }}
        />
      )}
    </>
  );
}
