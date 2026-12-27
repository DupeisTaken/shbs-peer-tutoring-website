"use client";

import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice } from "~/app/_components/ui/patterns";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { TimedActionDialog } from "~/app/_components/timed-action-dialog";
import { ParticipantName } from "~/app/_components/participant-name";
import { useReadOnly } from "~/app/_components/read-only";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { invalidateWorkloads } from "~/lib/workload-cache";
import type { Row } from "./board-types";

/** Review captures the complete write when opened. Background list reads cannot
 * adopt a new expected version, and refresh recovery contains only queries. */
function SignupReviewAction({
  label,
  reviewTitle = label,
  action,
  target,
  description,
  makeIntent,
  refresh,
  requireReason = false,
  wrapLabel = false,
  onAttention,
  returnFocusFallback,
}: {
  label: string;
  /** Keep the full assignment context in review without repeating it on the row button. */
  reviewTitle?: string;
  action: "SIGNUP_UNASSIGN" | "SIGNUP_APPEAL";
  target: string;
  description: string;
  makeIntent: (
    clientKey: string,
  ) => (signedTicket: string, reason?: string) => Promise<unknown>;
  refresh: () => Promise<unknown>;
  requireReason?: boolean;
  wrapLabel?: boolean;
  onAttention?: () => void;
  returnFocusFallback?: () => HTMLElement | null;
}) {
  const t = useTranslations("signupEditing");
  const locale = useSafeLocale();
  const reasonId = useId();
  const [reason, setReason] = useState("");
  const [intent, setIntent] = useState<{
    commit: (ticket: string, reason?: string) => Promise<unknown>;
    target: string;
    action: "SIGNUP_UNASSIGN" | "SIGNUP_APPEAL";
  } | null>(null);
  const [working, setWorking] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [approvalId, setApprovalId] = useState<string | null>(null);
  const admitted = useRef(false);
  useEffect(() => {
    if (needsRefresh || approvalId || error) onAttention?.();
  }, [needsRefresh, approvalId, error, onAttention]);
  const recover = async () => {
    if (admitted.current) return;
    admitted.current = true;
    setWorking(true);
    try {
      await refresh();
      setNeedsRefresh(false);
      setError(undefined);
    } catch {
      setNeedsRefresh(true);
      setError(t("refreshFailed"));
    } finally {
      admitted.current = false;
      setWorking(false);
    }
  };
  const commit = async (ticket: string) => {
    const trimmedReason = requireReason ? reason.trim() : undefined;
    if (
      admitted.current ||
      accepted ||
      !intent ||
      (requireReason && !trimmedReason)
    )
      return;
    admitted.current = true;
    setWorking(true);
    setError(undefined);
    try {
      await intent.commit(ticket, trimmedReason);
      setAccepted(true);
      setIntent(null);
      setReason("");
      try {
        await refresh();
      } catch {
        setNeedsRefresh(true);
        setError(t("refreshFailed"));
      }
    } catch (failure) {
      const queued = queuedApprovalId(failure);
      if (queued) {
        setApprovalId(queued);
        setAccepted(true);
        setIntent(null);
      } else {
        setError(failure instanceof Error ? failure.message : t("saveFailed"));
        // Failed writes release the timed admission guard even when React batches
        // an identical error; accepted/queued writes never pass through this path.
        throw failure;
      }
    } finally {
      admitted.current = false;
      setWorking(false);
    }
  };
  return (
    <div className={`space-y-2 ${wrapLabel ? "max-w-full min-w-0" : ""}`}>
      <Button
        variant="secondary"
        size="compact"
        className={
          wrapLabel
            ? "max-w-full break-words whitespace-normal lg:min-w-0 lg:whitespace-normal"
            : undefined
        }
        disabled={working || accepted}
        onClick={() => {
          setError(undefined);
          setReason("");
          const captured = makeIntent(crypto.randomUUID());
          setIntent({ commit: captured, target, action });
        }}
      >
        {label}
      </Button>
      {intent && (
        <TimedActionDialog
          action={intent.action}
          target={intent.target}
          title={reviewTitle}
          message={description}
          busy={working}
          error={error}
          canConfirm={!requireReason || reason.trim().length > 0}
          returnFocusFallback={returnFocusFallback}
          onCancel={() => {
            if (!admitted.current) {
              setIntent(null);
              setReason("");
            }
          }}
          onConfirm={commit}
        >
          {requireReason && (
            <div className="space-y-1">
              <label htmlFor={reasonId} className="label">
                {t("managedReasonLabel")}
                <FieldRequirement state="required" />
              </label>
              <textarea
                id={reasonId}
                className="input min-h-24 w-full"
                rows={3}
                required
                maxLength={1000}
                placeholder={t("managedReasonPlaceholder")}
                value={reason}
                disabled={working}
                onChange={(event) => setReason(event.target.value)}
              />
            </div>
          )}
        </TimedActionDialog>
      )}
      {needsRefresh && (
        <InlineNotice
          tone="success"
          announcement="status"
          action={
            <Button disabled={working} onClick={() => void recover()}>
              {t("retryRefresh")}
            </Button>
          }
        >
          {t("savedRefresh")}
        </InlineNotice>
      )}
      {approvalId && (
        <Link
          className="link inline-flex min-h-11 items-center lg:min-h-8"
          href={`/admin/approvals?request=${encodeURIComponent(approvalId)}`}
        >
          {t("queued")}
        </Link>
      )}
      {error && !intent && (
        <p role="alert" className="text-sm text-red-700">
          {localizeAccountErrorOrFallback(error, locale, t("saveFailed"))}
        </p>
      )}
    </div>
  );
}

export function SignupAssignmentRelease({
  row,
  pairing,
  proposal,
  onAttention,
  returnFocusFallback,
}: {
  row: Row;
  pairing: Row["pairings"][number];
  proposal: boolean;
  onAttention?: () => void;
  returnFocusFallback?: () => HTMLElement | null;
}) {
  const t = useTranslations("signupAppeal");
  const utils = api.useUtils();
  const mutation = api.studentWorkflow.headUnassign.useMutation();
  return (
    <SignupReviewAction
      label={t(proposal ? "proposeUnassign" : "unassign")}
      reviewTitle={`${t(proposal ? "proposeUnassign" : "unassign")} · ${pairing.subject}`}
      wrapLabel
      onAttention={onAttention}
      returnFocusFallback={returnFocusFallback}
      action="SIGNUP_UNASSIGN"
      target={`${row.id}:${pairing.id}`}
      description={t("unassignConsequences")}
      requireReason
      makeIntent={(clientKey) => {
        const input = {
          id: row.id,
          pairingId: pairing.id,
          expectedVersion: row.currentVersion,
          clientKey,
        };
        return (signedTicket, reason) =>
          mutation.mutateAsync({ ...input, signedTicket, reason });
      }}
      refresh={() =>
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
        ])
      }
    />
  );
}

export function SignupAppealReview({
  row,
  returnFocusFallback,
}: {
  row: Row;
  returnFocusFallback?: () => HTMLElement | null;
}) {
  const t = useTranslations("signupAppeal");
  const utils = api.useUtils();
  const readOnly = useReadOnly();
  const account = api.account.me.useQuery().data;
  const mutation = api.studentWorkflow.resolveSignupAppeal.useMutation();
  const canReview =
    !readOnly &&
    !!account &&
    ["HEAD", "ADMIN", "COORDINATOR"].includes(account.role);
  return (
    <article
      id={`request-survey-${row.id}`}
      className="card scroll-mt-6 space-y-4 p-5"
    >
      <h3 className="font-semibold">
        <ParticipantName name={row.name} username={row.username} /> ·{" "}
        {t("staffTitle")}
      </h3>
      <p className="text-sm break-words whitespace-pre-wrap">
        {row.appeal?.reason}
      </p>
      {canReview && row.appeal && (
        <div className="flex flex-wrap gap-2">
          {[true, false].map((approve) => (
            <SignupReviewAction
              key={String(approve)}
              label={t(approve ? "approve" : "reject")}
              action="SIGNUP_APPEAL"
              target={`${row.appeal!.id}:${approve}`}
              description={t(
                approve ? "approveConsequences" : "rejectConsequences",
              )}
              returnFocusFallback={returnFocusFallback}
              makeIntent={(clientKey) => {
                const input = {
                  id: row.appeal!.id,
                  approve,
                  expectedInvalidityVersion: row.invalidityVersion,
                  clientKey,
                };
                return (signedTicket) =>
                  mutation.mutateAsync({ ...input, signedTicket });
              }}
              refresh={() =>
                settleRefreshes([
                  () =>
                    invalidateAndReport(utils.studentWorkflow.adminRequests),
                  () => invalidateAndReport(utils.admin.tutees),
                  () => invalidateAndReport(utils.admin.pairings),
                  ...(utils.admin.navQueueCounts
                    ? [() => invalidateAndReport(utils.admin.navQueueCounts)]
                    : []),
                  ...(utils.admin.activitySummary
                    ? [() => invalidateAndReport(utils.admin.activitySummary)]
                    : []),
                ])
              }
            />
          ))}
        </div>
      )}
    </article>
  );
}
