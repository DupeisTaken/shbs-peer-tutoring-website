"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { TimedActionDialog } from "~/app/_components/timed-action-dialog";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice } from "~/app/_components/ui/patterns";
import { StudentSignupEditor } from "~/app/_components/student-signup-editor";
import { TuteeAvailabilityDialog } from "./tutee-availability-editor";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { SUBJECT_DROP_COOLDOWN_DAYS } from "~/lib/subject-drop";
import { minimumTuteeAvailabilitySlots } from "~/lib/student-signup";
import type { CurrentRequestsController } from "./use-current-requests";

export function CurrentRequestNotices({
  requests,
  readBlocked,
}: {
  requests: CurrentRequestsController;
  readBlocked: boolean;
}) {
  const t = useTranslations("workflow");

  return (
    <>
      {requests.subjectToast && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={requests.dismissSubjectToast}
        >
          {requests.subjectToast}
        </StatusToast>
      )}
      {requests.requestToast && (
        <StatusToast
          key={`request-toast-${requests.toastSeq}`}
          tone="success"
          announcement="status"
          onDismiss={requests.dismissRequestToast}
        >
          {requests.requestToast}
        </StatusToast>
      )}
      {requests.failure && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={requests.dismissFailure}
        >
          {requests.failure}
        </StatusToast>
      )}
      {requests.subjectRefreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="status"
          action={
            <Button
              disabled={requests.busy}
              onClick={() => void requests.retrySubjectRefresh()}
            >
              {t("retryRefresh")}
            </Button>
          }
        >
          {t("subjectActionSavedRefresh")}
        </InlineNotice>
      )}
      {[...requests.unconfirmed.values()].map((attempt) => (
        <InlineNotice
          key={attempt.selected.row.id}
          tone="warning"
          announcement="status"
          action={
            <>
              <Button
                ref={requests.registerWithdrawalTarget(
                  `check:${attempt.selected.row.id}`,
                )}
                disabled={requests.busy || readBlocked}
                onClick={(event) =>
                  void requests.checkAbort(attempt, false, event.currentTarget)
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
                    disabled={requests.busy || readBlocked}
                    onClick={(event) =>
                      void requests.checkAbort(
                        attempt,
                        true,
                        event.currentTarget,
                      )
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
              : requests.context(attempt.selected.row)}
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
      {requests.recoveries.map((item) => (
        <InlineNotice
          key={item.row.id}
          tone="warning"
          announcement="status"
          action={
            <Button
              ref={requests.registerWithdrawalTarget(`retry:${item.row.id}`)}
              disabled={requests.busy}
              aria-label={
                requests.recoveries.length > 1
                  ? `${t("retryRefresh")} · ${requests.context(item.row)}`
                  : undefined
              }
              onClick={(event) =>
                void requests.recover(item, event.currentTarget)
              }
            >
              {t("retryRefresh")}
            </Button>
          }
        >
          <p className="font-medium">{requests.context(item.row)}</p>
          <p>
            {t(item.kind === "RECALL" ? "recallAccepted" : "abortAccepted")}
          </p>
        </InlineNotice>
      ))}
    </>
  );
}

export function CurrentRequestDialogs({
  requests,
  readBlocked,
  readFeedback,
}: {
  requests: CurrentRequestsController;
  readBlocked: boolean;
  readFeedback: ReactNode;
}) {
  const t = useTranslations("workflow");
  const {
    editing,
    editingAvailability,
    subjectAction,
    action,
    setConfirmationContext,
  } = requests;

  return (
    <>
      {editing && (
        <StudentSignupEditor
          key={editing.id}
          requestId={editing.id}
          requestContext={requests.context(editing)}
          onClose={requests.closeEdit}
        />
      )}
      {editingAvailability && (
        <TuteeAvailabilityDialog
          key={editingAvailability.id}
          requestId={editingAvailability.id}
          requestContext={requests.context(editingAvailability)}
          initialSlotIds={editingAvailability.slots.map((slot) => slot.id)}
          currentVersion={editingAvailability.currentVersion}
          requiredSlotCount={minimumTuteeAvailabilitySlots(
            editingAvailability.subjects.map((subject) => subject.id),
            (editingAvailability.droppedSubjects ?? []).map(
              (drop) => drop.subjectId,
            ),
          )}
          onClose={requests.closeEditAvailability}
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
          busy={requests.busy}
          error={requests.failure ?? undefined}
          hideInlineError
          canConfirm={
            !readBlocked &&
            (subjectAction.kind === "REOPEN" || !!requests.subjectReason.trim())
          }
          onCancel={requests.cancelSubjectAction}
          onConfirm={requests.confirmSubjectAction}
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
                disabled={requests.busy}
                value={requests.subjectReason}
                onChange={(event) =>
                  requests.setSubjectReason(event.target.value)
                }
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
          busy={requests.busy}
          error={requests.failure ?? undefined}
          hideInlineError
          canConfirm={requests.actionAllowed}
          onCancel={requests.cancelAction}
          onConfirm={requests.confirm}
        >
          <p ref={setConfirmationContext} className="font-medium">
            {requests.context(action.row)}
          </p>
          {readFeedback}
          {action.kind === "ABORT" && (
            <label className="block text-sm">
              {t("reason")}
              <textarea
                className="input mt-2 w-full"
                rows={3}
                maxLength={2000}
                disabled={requests.busy}
                value={requests.reason}
                onChange={(event) => requests.setReason(event.target.value)}
              />
            </label>
          )}
        </TimedActionDialog>
      )}
    </>
  );
}
