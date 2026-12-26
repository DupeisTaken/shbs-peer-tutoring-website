"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice } from "~/app/_components/ui/patterns";
import {
  RecruitmentNotice,
  type useRecruitmentStatus,
} from "~/app/_components/recruitment-notice";
import { resolveRecruitmentNoticeWindow } from "~/lib/recruitment-notice-window";
import type {
  PublicSignupTransition,
  PublicSignupView,
} from "~/lib/public-signup-transition";
import type { RecruitmentWindow } from "~/lib/recruitment";
import { SurveyVerification } from "./survey-verification";
import { SignupTransitionNotice } from "./signup-transition-notice";
import type { SignupAcknowledgement } from "./use-signup-submission";

export function SignupAcknowledgementCard({
  acknowledgement,
  onEditEmail,
}: {
  acknowledgement: SignupAcknowledgement;
  onEditEmail?: () => void;
}) {
  const t = useTranslations();
  return (
    <div className="card space-y-4 p-5 sm:p-8">
      {acknowledgement.recoveryDraftState &&
        acknowledgement.recoveryDraftState !== "CONSUMED" && (
          <InlineNotice tone="warning" announcement="status">
            {t("recoveryWorkflow.adoptionPending")}
          </InlineNotice>
        )}
      {acknowledgement.confirmed ? (
        <div className="mx-auto max-w-md space-y-4 text-left">
          <h2 className="text-xl font-semibold text-slate-900">
            {t("public.signedInSignup.tuteeConfirmedTitle")}
          </h2>
          <p className="text-sm [overflow-wrap:anywhere] text-slate-700">
            {t("public.signedInSignup.tuteeConfirmedBody", {
              email: acknowledgement.email,
            })}
          </p>
          <div className="pt-2">
            <Link href="/student?view=requests" className="btn-primary">
              {t("tuteePortal.viewMyRequests")}
            </Link>
          </div>
        </div>
      ) : (
        <SurveyVerification
          email={acknowledgement.email}
          intentId={acknowledgement.intentId}
          emailSent={acknowledgement.emailSent}
          focusOnMount
          onEditEmail={onEditEmail}
        />
      )}
    </div>
  );
}

export function SignupStatusBanners({
  hasRecoveryDraft,
  signupBlocked,
  canOpenWorkspace,
  transition,
  transitionNow,
  refreshRecruitment,
  optionsIsError,
  policyIsError,
  optionsIsFetching,
  policyIsFetching,
  onRetryReads,
  periodChanged,
  draftTermLabel,
  working,
  holdDraft,
  reviewingPeriod,
  periodReadFailed,
  onReviewPeriod,
  readOnly,
  status,
  missing,
  signupView,
  recruitment,
  policyData,
}: {
  hasRecoveryDraft: boolean;
  signupBlocked: boolean;
  canOpenWorkspace: boolean;
  transition: PublicSignupTransition | undefined;
  transitionNow: number;
  refreshRecruitment: () => void;
  optionsIsError: boolean;
  policyIsError: boolean;
  optionsIsFetching: boolean;
  policyIsFetching: boolean;
  onRetryReads: () => void;
  periodChanged: boolean;
  draftTermLabel: string;
  working: boolean;
  holdDraft: boolean;
  reviewingPeriod: boolean;
  periodReadFailed: boolean;
  onReviewPeriod: () => void;
  readOnly: boolean;
  status: ReturnType<typeof useRecruitmentStatus>;
  missing: string[];
  signupView: PublicSignupView | null;
  recruitment: RecruitmentWindow | undefined;
  policyData: { title: string; body: string } | null | undefined;
}) {
  const t = useTranslations();
  const transitionText = useTranslations("signupTransition");

  return (
    <>
      {hasRecoveryDraft && (
        <InlineNotice announcement="status">
          {t("recoveryWorkflow.review")}
        </InlineNotice>
      )}
      {signupBlocked && (
        <InlineNotice
          announcement="status"
          action={
            canOpenWorkspace ? (
              <Link href="/student?view=requests" className="btn-secondary">
                {t("tuteePortal.viewMyRequests")}
              </Link>
            ) : undefined
          }
        >
          {t(
            transition?.current?.kind === "semester"
              ? "workflow.semesterCopy.abortFinal"
              : "workflow.abortFinal",
          )}
        </InlineNotice>
      )}
      {transition && (
        <SignupTransitionNotice
          data={transition}
          now={transitionNow}
          refresh={refreshRecruitment}
          verified={!optionsIsError}
        />
      )}
      {periodChanged && (
        <InlineNotice
          tone="warning"
          announcement="status"
          action={
            <Button
              disabled={working || holdDraft || reviewingPeriod}
              onClick={onReviewPeriod}
            >
              {transitionText("reviewPeriod", {
                period: transition?.current?.label ?? "",
              })}
            </Button>
          }
        >
          {transitionText("periodChanged", { period: draftTermLabel })}
        </InlineNotice>
      )}
      {periodReadFailed && (
        <InlineNotice tone="error" announcement="alert">
          {transitionText("reviewFailed")}
        </InlineNotice>
      )}
      {/* Cached prerequisites and controlled drafts stay mounted during recovery. */}
      {(optionsIsError || policyIsError) && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button
              disabled={optionsIsFetching || policyIsFetching}
              onClick={onRetryReads}
            >
              {t("survey.retry")}
            </Button>
          }
        >
          {t("public.signupFormLoadFailed")}
        </InlineNotice>
      )}
      {readOnly && !signupBlocked && (
        <RecruitmentNotice
          status={status}
          missing={missing}
          // The opening card already owns this date/link; retain the closing deadline below.
          window={resolveRecruitmentNoticeWindow({
            signupView,
            recruitment,
            verified: !optionsIsError,
          })}
          policy={policyData}
        />
      )}
    </>
  );
}
