"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { api } from "~/trpc/react";
import {
  InterviewApprovalDialog,
  type InterviewApprovalDraft,
  type InterviewApprovalEvidence,
} from "~/app/_components/interview-approval-dialog";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";

import { type TutorInterview } from "./interview-shared";

/** This mutation observer mounts only after an authorized chair opens approval. */
export function TutorInterviewApproval({
  approval,
  current,
  initialDraft,
  onClose,
  onSaved,
}: {
  approval: { evidence: InterviewApprovalEvidence; comment: string };
  current: TutorInterview | undefined;
  initialDraft?: InterviewApprovalDraft;
  onClose: (draft?: InterviewApprovalDraft) => void;
  onSaved: () => void;
}) {
  const t = useTranslations();
  const utils = api.useUtils();
  const router = useRouter();
  const approve = api.tutor.decideInterview.useMutation();
  return (
    <InterviewApprovalDialog
      evidence={current ?? approval.evidence}
      initialComment={approval.comment}
      initialEvidence={approval.evidence}
      initialDraft={initialDraft}
      authorized={!!current?.canChair && !current.isInvalid}
      canApprove={
        !!current &&
        current.status === "INTERVIEW" &&
        current.tally.accepts + current.tally.rejects ===
          current.panel.length &&
        current.tally.accepts >= current.tally.rejects
      }
      canRetrySubmitted={current?.status === "ACCEPTED"}
      commit={async (input) => {
        const result = await approve.mutateAsync({
          applicationId: approval.evidence.id,
          accept: true,
          ...input,
        });
        onSaved();
        return result;
      }}
      refresh={() =>
        settleRefreshes([
          () => invalidateAndReport(utils.tutor.myInterviews),
          ...(utils.personalSchedule?.interviews
            ? [() => invalidateAndReport(utils.personalSchedule.interviews)]
            : []),
          () => invalidateAndReport(utils.notification.list),
          () => invalidateAndReport(utils.notification.unreadCount),
          () => utils.admin.registrationCodes.invalidate(),
          () => utils.admin.tutorApplications.invalidate(),
          ...(utils.admin?.navQueueCounts
            ? [() => invalidateAndReport(utils.admin.navQueueCounts)]
            : []),
          ...(utils.admin?.activitySummary
            ? [() => invalidateAndReport(utils.admin.activitySummary)]
            : []),
          () => utils.interviewManagement.options.invalidate(),
          ...(utils.subjectAvailability?.options
            ? [() => utils.subjectAvailability.options.invalidate()]
            : []),
          async () => {
            // The dashboard total is server-rendered. Verify a fresh read, then
            // replace that payload while preserving independent client drafts.
            await utils.tutor.myMonthlyTotal.fetch(undefined, { staleTime: 0 });
            router.refresh();
          },
        ])
      }
      reload={async () => {
        const rows = await utils.tutor.myInterviews.fetch(undefined, {
          staleTime: 0,
        });
        const row = rows.find((item) => item.id === approval.evidence.id);
        if (!row?.canChair || row.isInvalid || row.status !== "INTERVIEW")
          throw new Error(t("interviewApproval.unavailable"));
        return row;
      }}
      onClose={onClose}
    />
  );
}
