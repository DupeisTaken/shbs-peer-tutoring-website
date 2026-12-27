"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { api, type RouterInputs, type RouterOutputs } from "~/trpc/react";
import { Button } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { isValidEmailAddress } from "~/lib/email-validation";
import { ChangeReview, FormSection, InlineNotice, StatePanel } from "./ui/patterns";
import { QueryFeedback } from "./ui/query-feedback";
import { SummaryTable } from "./ui/summary-table";
import { useDialogPending } from "./ui/modal";
import { useActionReview } from "./ui/action-review";
import { HistoryError } from "./tutee-history";
import {
  parseServerNowMs,
  useServerBoundaryClock,
} from "./use-server-clock";

export type HistoricalInvitationSource = { kind: "TUTOR" | "TUTEE"; id: string };
type ExactInviteIntent = RouterInputs["tuteeHistory"]["inviteExact"];
type Preview = RouterOutputs["tuteeHistory"]["previewExactInvitation"];
type Receipt = RouterOutputs["tuteeHistory"]["inviteExact"];
function denied(error: unknown) {
  const value = error as { data?: { code?: string } } | null;
  return ["UNAUTHORIZED", "FORBIDDEN"].includes(value?.data?.code ?? "");
}

/** The first opening freezes the chosen sources. A directory refresh cannot add
 * records to a draft invitation. Server revisions separately fence every write. */
export function HistoricalRecordInvitation({
  sources: initialSources,
  unavailable = false,
  accessDenied = false,
  onCancelled,
  onPendingChange,
}: {
  sources: HistoricalInvitationSource[];
  unavailable?: boolean;
  accessDenied?: boolean;
  /** Invalidate an enclosing participation preview after an accepted cancellation. */
  onCancelled?: () => void;
  /** Standalone hosts also fence sibling actions while delivery is unresolved. */
  onPendingChange?: (pending: boolean) => void;
}) {
  const t = useTranslations("historicalInvitation");
  const history = useTranslations("tuteeHistory");
  const records = useTranslations("combineRecords");
  const ui = useTranslations("uiPatterns");
  const validationText = useTranslations("formValidation");
  const format = useFormatter();
  const id = useId();
  const utils = api.useUtils();
  const { formRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const [sources] = useState(() => initialSources.map((source) => ({ ...source })));
  const [email, setEmail] = useState("");
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [refreshRequired, setRefreshRequired] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [uncertainRevision, setUncertainRevision] = useState<string | null>(null);
  const [missingReceipt, setMissingReceipt] = useState(false);
  const [accessLost, setAccessLost] = useState(false);
  const [frozenIntent, setFrozenIntent] = useState<ExactInviteIntent | null>(null);
  const admitted = useRef(false);
  const readAdmission = useRef(false);
  const operation = useRef<string | null>(null);
  const retryingExact = useRef(false);
  const status = api.tuteeHistory.exactInvitationStatus.useQuery(
    { sources },
    { refetchOnMount: "always", gcTime: 0, enabled: !accessDenied },
  );
  const rawInvitation = status.data?.invitation ?? null;
  const invitationExpiresAtMs = rawInvitation
    ? new Date(rawInvitation.expiresAt).getTime()
    : undefined;
  const invitationBoundaries = useMemo(
    () =>
      invitationExpiresAtMs !== undefined &&
      Number.isFinite(invitationExpiresAtMs)
        ? [invitationExpiresAtMs]
        : [],
    [invitationExpiresAtMs],
  );
  const invitationClockNowMs = useServerBoundaryClock(
    parseServerNowMs(status.data?.serverNow),
    invitationBoundaries,
  );
  const activeInvitation =
    rawInvitation &&
    (invitationClockNowMs === undefined ||
      invitationExpiresAtMs === undefined ||
      invitationExpiresAtMs > invitationClockNowMs)
      ? rawInvitation
      : null;
  const concealed = accessDenied || accessLost || denied(status.error);
  const cancellation = useActionReview();
  const revoke = cancellation.revoke;
  const statusDenied = accessDenied || denied(status.error);
  const [observedStatusDenial, setObservedStatusDenial] = useState(false);
  if (statusDenied !== observedStatusDenial) {
    setObservedStatusDenial(statusDenied);
    if (statusDenied) setAccessLost(true);
  }
  useEffect(() => {
    if (statusDenied) revoke();
  }, [statusDenied, revoke]);

  const refresh = async (knownReceipt = receipt) => {
    const result = await status.refetch({ throwOnError: true });
    if (result.error) {
      // Refetch can return a serialized tRPC error; preserve its authority code
      // when normalizing the thrown value for recovery and evidence concealment.
      throw Object.assign(new Error(result.error.message), { data: result.error.data });
    }
    // A durable admitted attempt can be explicitly superseded. Confirm its exact
    // identity in a fresh scope read before releasing the unknown-outcome fence.
    setUncertainRevision(
      knownReceipt?.status === "UNCERTAIN" &&
      result.data?.attempt?.attemptId === knownReceipt.attemptId &&
      result.data.attempt.status === "UNCERTAIN"
        ? result.data.revision
        : null,
    );
    setRefreshRequired(false);
    setAccessLost(false);
  };
  const recover = async () => {
    if (readAdmission.current || admitted.current) return;
    readAdmission.current = true;
    setReading(true);
    try {
      let knownReceipt = receipt;
      if (uncertain && operation.current) {
        const saved = await utils.tuteeHistory.exactInvitationReceipt.fetch(
          { operationId: operation.current },
          { staleTime: 0 },
        );
        // No receipt is not proof of failure: a delivery may still be running.
        if (!saved) {
          setMissingReceipt(true);
          setUncertainRevision(null);
          return;
        }
        setReceipt(saved);
        knownReceipt = saved;
        const stillUncertain = saved.status === "UNCERTAIN";
        setUncertain(stillUncertain);
        setMissingReceipt(false);
        if (!stillUncertain) {
          setFrozenIntent(null);
          operation.current = null;
        }
      }
      await refresh(knownReceipt);
      setError(null);
    } catch (cause) {
      setRefreshRequired(true);
      if (denied(cause)) setAccessLost(true);
      setError(cause instanceof Error ? cause.message : "failed");
    } finally {
      readAdmission.current = false;
      setReading(false);
    }
  };
  const send = api.tuteeHistory.inviteExact.useMutation({
    onSuccess: async (saved) => {
      const stillUncertain = saved.status === "UNCERTAIN";
      setReceipt(saved);
      setUncertain(stillUncertain);
      setUncertainRevision(null);
      setMissingReceipt(false);
      if (!stillUncertain) {
        setFrozenIntent(null);
        operation.current = null;
      }
      setPreview(null);
      setAcknowledged(false);
      setRefreshRequired(true);
      try { await refresh(saved); } catch (cause) {
        if (denied(cause)) setAccessLost(true);
      }
    },
    onError: (failure) => {
      // Rate-limiting an exact retry cannot prove the original request never
      // arrived; keep the frozen operation so receipt checks remain available.
      const rejectedCodes = [
        "BAD_REQUEST",
        "CONFLICT",
        "PRECONDITION_FAILED",
        "FORBIDDEN",
        "UNAUTHORIZED",
        "NOT_FOUND",
        ...(retryingExact.current ? [] : ["TOO_MANY_REQUESTS"]),
      ];
      const rejected = rejectedCodes.includes(failure.data?.code ?? "");
      setUncertain(!rejected);
      setUncertainRevision(null);
      setMissingReceipt(false);
      if (rejected) {
        setFrozenIntent(null);
        operation.current = null;
      }
      setRefreshRequired(true);
      setPreview(null);
      setAcknowledged(false);
      setError(failure.message);
      if (denied(failure)) setAccessLost(true);
    },
    onSettled: () => {
      admitted.current = false;
      retryingExact.current = false;
    },
  });
  const cancel = api.tuteeHistory.cancelExactInvitation.useMutation();
  const cancelDenied = denied(cancel.error);
  const [observedCancelDenial, setObservedCancelDenial] = useState(false);
  if (cancelDenied !== observedCancelDenial) {
    setObservedCancelDenial(cancelDenied);
    if (cancelDenied) setAccessLost(true);
  }
  // Unknown delivery keeps its receipt reader mounted. A confirmed durable
  // attempt instead permits a nested cancellation review; keeping that fence
  // registered would disable the child modal through its inherited busy state.
  const ownPending = send.isPending || cancel.isPending;
  const unresolved = uncertain && !uncertainRevision;
  const dismissalPending = ownPending || unresolved;
  const aggregatePending = useDialogPending(dismissalPending);
  const busy = ownPending || (!unresolved && aggregatePending);
  useEffect(() => {
    onPendingChange?.(dismissalPending);
    return () => onPendingChange?.(false);
  }, [dismissalPending, onPendingChange]);
  useEffect(() => {
    if (cancelDenied) revoke();
  }, [cancelDenied, revoke]);
  const unavailableForAction = busy || cancellation.busy || reading || unavailable || concealed;
  const disabled = unavailableForAction || uncertain;
  const ready = status.data !== undefined && !status.error && !refreshRequired;
  const cancellationDisabled = unavailableForAction || !ready || (uncertain && (
    !uncertainRevision || uncertainRevision !== status.data?.revision ||
    status.data?.attempt?.attemptId !== receipt?.attemptId ||
    status.data?.attempt?.status !== "UNCERTAIN"
  ));
  const clearReview = () => {
    setPreview(null);
    setAcknowledged(false);
    operation.current = null;
    setFrozenIntent(null);
    setMissingReceipt(false);
    retryingExact.current = false;
    setUncertainRevision(null);
    setError(null);
  };
  // Exact same-operation retry must remain reachable even when parent status
  // is stale or temporarily unavailable, so a pre-admission drop cannot trap the dialog.
  const canRetryExact =
    uncertain &&
    missingReceipt &&
    !!frozenIntent &&
    !concealed &&
    !ownPending &&
    !cancellation.busy &&
    !reading;
  const retryExact = () => {
    if (!canRetryExact || !frozenIntent || admitted.current || readAdmission.current) return;
    admitted.current = true;
    retryingExact.current = true;
    setMissingReceipt(false);
    setError(null);
    send.mutate(frozenIntent);
  };

  return (
    <section aria-labelledby={`${id}-title`} className="min-w-0 space-y-4">
      <h3 id={`${id}-title`} className="font-semibold">{t("title")}</h3>
      <p className="muted text-sm">{t("help")}</p>
      <QueryFeedback
        hasData={!concealed && status.data !== undefined}
        loading={status.isLoading}
        error={concealed || !!status.error || refreshRequired || uncertain}
        retrying={reading || busy}
        loadingTitle={history("loading")}
        errorTitle={history(concealed ? "invitationDenied" : "invitationRefreshFailed")}
        retryLabel={uncertain ? t("checkReceipt") : history("refreshInvitation")}
        onRetry={() => void recover()}
      />
      {uncertain && (
        <InlineNotice
          tone="warning"
          announcement="status"
          action={
            uncertain && missingReceipt && frozenIntent && !concealed ? (
              <Button disabled={!canRetryExact} onClick={retryExact}>
                {t("retryExact")}
              </Button>
            ) : undefined
          }
        >
          <p>{t("uncertain")}</p>
          {frozenIntent && (
            <p className="mt-1 [overflow-wrap:anywhere]">
              {records("operationReference", { id: frozenIntent.operationId })}
            </p>
          )}
          {missingReceipt && <p className="mt-2">{t("notRecorded")}</p>}
          {missingReceipt && frozenIntent && !concealed && (
            <p className="mt-2">{t("exactRetryHelp")}</p>
          )}
        </InlineNotice>
      )}
      {!concealed && <>
        {receipt && <InlineNotice tone={receipt.status === "PUBLISHED" ? "success" : "warning"} announcement="status">
          {history(`invitation_${receipt.status}`)}
        </InlineNotice>}
        {activeInvitation && <div className="space-y-2 rounded-lg bg-slate-50 p-3 text-sm">
          <p className="[overflow-wrap:anywhere]">{history("invitationRecipient", { email: activeInvitation.email })}</p>
          <p>{history("invitationExpiry", { date: format.dateTime(activeInvitation.expiresAt, { dateStyle: "medium", timeStyle: "short" }) })}</p>
        </div>}
        {status.data?.attempt && !receipt && <InlineNotice announcement="status">
          <p>{history(`invitation_${status.data.attempt.status}`)}</p>
          <p className="[overflow-wrap:anywhere]">{history("invitationAttemptRecipient", { email: status.data.attempt.email })}</p>
        </InlineNotice>}
        {(!!activeInvitation || status.data?.attempt?.status === "UNCERTAIN") && <Button
          disabled={cancellationDisabled || cancellation.blocked("cancel-history-invitation")}
          onClick={() => {
            if (!status.data || cancellationDisabled) return;
            const revision = status.data.revision;
            cancellation.open({
              key: "cancel-history-invitation",
              title: history("cancelInvitation"),
              description: history("cancelInvitationHelp"),
              confirmLabel: history("cancelInvitation"),
              commit: async () => {
                const result = await cancel.mutateAsync({ sources, revision });
                // Acceptance resolves this attempt even if the next read fails.
                // ActionReview retains that result and retries only its refresh.
                setUncertain(false);
                setMissingReceipt(false);
                setReceipt(null);
                clearReview();
                setRefreshRequired(true);
                onCancelled?.();
                return result;
              },
              refresh: async () => { setRefreshRequired(true); await refresh(null); },
              repeatAfterRefresh: true,
            });
          }}
        >{history("cancelInvitation")}</Button>}
        <FormSection title={t("recipient")} disabled={disabled || !ready}>
          {(() => {
            const emailTrimmed = email.trim();
            const emailInvalid = !isValidEmailAddress(emailTrimmed);
            const reasonInvalid = reason.trim().length < 10;
            return (
              <form
                ref={formRef}
                noValidate
                className="space-y-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (disabled || !ready || admitted.current || readAdmission.current) return;
                  if (emailInvalid || reasonInvalid) {
                    markAttempted();
                    return;
                  }
                  resetValidation();
                  readAdmission.current = true;
                  setReading(true);
                  clearReview();
                  void utils.tuteeHistory.previewExactInvitation.fetch({ sources, email: emailTrimmed }, { staleTime: 0 })
                    .then((result) => { setPreview(result); setReceipt(null); })
                    .catch((cause: unknown) => { if (denied(cause)) setAccessLost(true); setError(cause instanceof Error ? cause.message : "failed"); })
                    .finally(() => { readAdmission.current = false; setReading(false); });
                }}
              >
                <div>
                  <label className="block"><span className="label">{history("email")}</span>
                    <input
                      className="input w-full"
                      type="email"
                      required
                      maxLength={254}
                      aria-invalid={attempted && emailInvalid ? true : undefined}
                      aria-describedby={attempted && emailInvalid ? `${id}-email-err` : undefined}
                      value={email}
                      onChange={(event) => { setEmail(event.target.value); clearReview(); }}
                    />
                  </label>
                  <FieldError id={`${id}-email-err`}>
                    {attempted && emailInvalid
                      ? validationText("enterValidEmail")
                      : null}
                  </FieldError>
                </div>
                <div>
                  <label className="block"><span className="label">{records("evidence")}</span>
                    <textarea
                      className="input w-full"
                      rows={3}
                      required
                      minLength={10}
                      maxLength={1000}
                      aria-invalid={attempted && reasonInvalid ? true : undefined}
                      aria-describedby={attempted && reasonInvalid ? `${id}-reason-err` : undefined}
                      value={reason}
                      onChange={(event) => { setReason(event.target.value); clearReview(); }}
                    />
                  </label>
                  <FieldError id={`${id}-reason-err`}>
                    {attempted && reasonInvalid
                      ? reason.trim()
                        ? validationText("minCharacters", { min: 10 })
                        : validationText("enterReason")
                      : null}
                  </FieldError>
                </div>
                <Button type="submit">{t("review")}</Button>
              </form>
            );
          })()}
        </FormSection>
        {preview && <ChangeReview
          title={t("reviewTitle")}
          evidence={<div className="space-y-3">
            <p className="[overflow-wrap:anywhere]">{history("invitationRecipient", { email })}</p>
            <SummaryTable label={t("exactSources")}>
              <thead><tr><th scope="col">{records("record")}</th><th scope="col">{records("type")}</th><th scope="col">{records("reference")}</th></tr></thead>
              <tbody>{preview.sources.map((source) => <tr key={`${source.kind}:${source.id}`}>
                <td>{source.name}</td><td>{records(`kind.${source.kind}`)}</td><td className="text-xs break-all">{source.id}</td>
              </tr>)}</tbody>
            </SummaryTable>
            {preview.blocked.map((code) => <InlineNotice key={code} tone="warning">{t.has(`blocked.${code}`) ? t(`blocked.${code}`) : t("blocked.UNKNOWN")}</InlineNotice>)}
          </div>}
          consequences={<p className="text-sm">{t("consequences")}</p>}
          acknowledgement={<label className="flex min-h-11 items-start gap-3 text-sm">
            <input type="checkbox" className="mt-1 h-5 w-5 shrink-0" checked={acknowledged} disabled={disabled}
              onChange={(event) => setAcknowledged(event.target.checked)} />{t("acknowledge")}
          </label>}
          actions={<Button variant="primary" disabled={disabled || !ready || !preview.canInvite || !acknowledged}
            onClick={() => {
              if (disabled || !ready || !preview.canInvite || !acknowledged || admitted.current || readAdmission.current) return;
              admitted.current = true;
              operation.current ??= crypto.randomUUID();
              retryingExact.current = false;
              const intent: ExactInviteIntent = {
                sources: sources.map((source) => ({ ...source })),
                email: email.trim(),
                reason,
                fingerprint: preview.fingerprint,
                operationId: operation.current,
              };
              setFrozenIntent(intent);
              setMissingReceipt(false);
              setError(null);
              send.mutate(intent);
            }}
          >{history("sendInvitation")}</Button>}
        />}
        {error && <HistoryError message={error} />}
      </>}
      {concealed && <StatePanel kind="denied" title={ui("loadFailed")} />}
      {cancellation.dialog}
    </section>
  );
}
