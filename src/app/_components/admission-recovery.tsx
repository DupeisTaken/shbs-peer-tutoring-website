"use client";

import { useId, useRef, useState } from "react";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import Link from "next/link";
import type {
  AdmissionRecoveryPlan,
  AdmissionRecoveryResult,
} from "~/lib/recovery";
import { api } from "~/trpc/react";
import { recoveryEvidenceMessage } from "~/lib/recovery-evidence";
import { checkpointEvidenceText } from "~/lib/checkpoint-evidence";
import { Button } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { Modal, useDialogPending } from "./ui/modal";
import { InlineNotice } from "./ui/patterns";
import { QueryFeedback } from "./ui/query-feedback";
import { DisclosureSection } from "./ui/disclosure-section";
import { SummaryTable, TableAction, TableActions } from "./ui/summary-table";
import { useSessionAccessDenied } from "./session-view-state";
import {
  RecoveryDeliveryConsequences,
  RecoveryOwnerFollowUp,
} from "./checkpoint-recovery";
import {
  ReviewCountdown,
  ReviewDelayLabel,
  useReviewDelay,
} from "./use-review-delay";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";

function RecoveryConfirmation({
  pending,
  coordinator,
  onClose,
  onApply,
}: {
  pending: boolean;
  coordinator: boolean;
  onClose: () => void;
  onApply: () => void;
}) {
  const t = useTranslations("recovery");
  const busy = useDialogPending(pending);
  const delay = useReviewDelay(INTERVENTION_REVIEW_DELAY_MS);
  return (
    <Modal
      title={t("confirmTitle")}
      description={t("confirmHelp")}
      busy={busy}
      tone="warning"
      onClose={onClose}
      footer={
        <>
          <ReviewCountdown id={delay.descriptionId} remaining={delay.remaining} />
          <Button onClick={onClose} disabled={busy}>
            {t("cancel")}
          </Button>
          <Button
            variant="danger"
            disabled={busy || delay.remaining > 0}
            aria-describedby={
              delay.remaining > 0 ? delay.descriptionId : undefined
            }
            onClick={() => {
              if (delay.ready()) onApply();
            }}
          >
            {pending ? (
              t("applying")
            ) : (
              <ReviewDelayLabel remaining={delay.remaining}>
                {t(coordinator ? "requestApproval" : "confirm")}
              </ReviewDelayLabel>
            )}
          </Button>
        </>
      }
    >
      <p>{t("preserved")}</p>
    </Modal>
  );
}

function RecoveryPlan({
  plan: incomingPlan,
  refreshing = false,
  readFailed = false,
  coordinator,
  canInspectRecords,
  onApplied,
  actorId,
}: {
  plan: AdmissionRecoveryPlan;
  refreshing?: boolean;
  readFailed?: boolean;
  coordinator: boolean;
  canInspectRecords: boolean;
  onApplied: (result: AdmissionRecoveryResult) => void;
  actorId?: string;
}) {
  const t = useTranslations("recovery");
  const validationText = useTranslations("formValidation");
  const format = useFormatter();
  const locale = useLocale();
  const reasonId = useId();
  const {
    formRef: reasonContainerRef,
    attempted: reasonAttempted,
    markAttempted: markReasonAttempted,
    resetValidation: resetReasonValidation,
  } = useFormValidation<HTMLDivElement>();
  const [plan, setPlan] = useState(incomingPlan);
  const changed = incomingPlan.fingerprint !== plan.fingerprint;
  const reviewBlocked = changed || refreshing || readFailed;
  const evidenceText = (message: string) => {
    const evidence = recoveryEvidenceMessage(message);
    return evidence
      ? t(
          `evidence.${evidence.key}`,
          evidence.key === "unsupportedEvent"
            ? { kind: t("eventUnknown") }
            : evidence.values,
        )
      : checkpointEvidenceText(message, locale);
  };
  const [reason, setReason] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [failed, setFailed] = useState(false);
  const [queued, setQueued] = useState<string>();
  const [completed, setCompleted] = useState(false);
  const [copy, setCopy] = useState<"ready" | "copied" | "command" | "failed">(
    "ready",
  );
  const clientKey = useRef<string | null>(null);
  const apply = api.recovery.voidAdmission.useMutation();
  // Single quotes are portable for this deliberately narrow identifier alphabet.
  // Unexpected stored identifiers remain data in the copied JSON reference.
  const quoteIdentifier = (value: string | undefined, placeholder: string) =>
    value && /^[A-Za-z0-9_-]{1,200}$/.test(value) ? `'${value}'` : placeholder;
  const inspectCommand = `npm run recovery -- admission inspect --action-id ${quoteIdentifier(plan.actionId, "ACTION_ID")} --actor-id ${quoteIdentifier(actorId, "ADMIN_ID")} --out PLAN.json`;
  const copyCommandSafe =
    /^[A-Za-z0-9_-]{1,200}$/.test(plan.actionId) &&
    !!actorId &&
    /^[A-Za-z0-9_-]{1,200}$/.test(actorId);
  const eligible =
    plan.websiteEligible &&
    plan.coverage === "COMPLETE" &&
    plan.blockers.length === 0 &&
    Number.isInteger(plan.dependentEventCount) &&
    plan.dependentEventCount >= 0 &&
    plan.dependentEventCount <= 1 &&
    !plan.alreadyVoided &&
    !queued &&
    !completed;
  const applyPlan = async () => {
    if (reviewBlocked) return;
    setFailed(false);
    // A transport failure keeps this key. Editing the reason or receiving a new
    // fingerprint mounts a new intent, preventing accidental duplicate compensation.
    clientKey.current ??= crypto.randomUUID();
    try {
      const result = await apply.mutateAsync({
        actionId: plan.actionId,
        expectedFingerprint: plan.fingerprint,
        clientKey: clientKey.current,
        reason: reason.trim(),
      });
      setCompleted(true);
      setConfirm(false);
      onApplied(result);
    } catch (error) {
      const approval =
        error &&
        typeof error === "object" &&
        "data" in error &&
        error.data &&
        typeof error.data === "object" &&
        "approvalId" in error.data
          ? error.data.approvalId
          : undefined;
      if (typeof approval === "string") {
        setQueued(approval);
        setConfirm(false);
      } else {
        setFailed(true);
        setConfirm(false);
      }
    }
  };
  return (
    <div className="card warning-surface space-y-5 p-4 sm:p-5">
      <div>
        <h2 className="section-title">{t("preview")}</h2>
        <p className="mt-1 font-medium">
          {plan.applicantName
            ? t("admissionFor", { name: plan.applicantName })
            : t("eventAdmission")}
        </p>
        <p className="muted mt-1">{t("previewHelp")}</p>
        <div className="mt-3">
          <DisclosureSection title={t("technicalDetails")} lifetime="lazy">
            <div className="space-y-1">
              <p className="font-mono text-xs [overflow-wrap:anywhere]">
                {plan.actionId}
              </p>
              <p className="text-xs [overflow-wrap:anywhere]">
                {t("application", { id: plan.applicationId })}
              </p>
            </div>
          </DisclosureSection>
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <div>
          <p className="font-medium">{t("coverage")}</p>
          <p>
            {t(
              plan.coverage === "COMPLETE"
                ? "coverageComplete"
                : "coverageUnknown",
            )}
          </p>
        </div>
        <div>
          <p className="font-medium">{t("dependentEvents")}</p>
          <p>{plan.dependentEventCount}</p>
          <p className="muted mt-1 text-xs">{t("eventCountHelp")}</p>
        </div>
        <div>
          <p className="font-medium">{t("eligibility")}</p>
          <p>
            {t(
              plan.alreadyVoided || completed
                ? "alreadyVoided"
                : reviewBlocked ||
                    plan.coverage !== "COMPLETE" ||
                    plan.blockers.length > 0
                  ? "blocked"
                  : eligible
                    ? "websiteEligible"
                    : plan.dependentEventCount >= 2
                      ? "cliRequired"
                      : "blocked",
            )}
          </p>
        </div>
      </div>
      {changed && !completed && !queued && (
        <div
          role="status"
          className="space-y-2 rounded bg-amber-50 p-3 text-amber-900"
        >
          <p>{t("previewChanged")}</p>
          <Button
            size="compact"
            disabled={refreshing || readFailed || apply.isPending}
            onClick={() => {
              setPlan(incomingPlan);
              setConfirm(false);
              setFailed(false);
              clientKey.current = null;
            }}
          >
            {t("reviewUpdated")}
          </Button>
        </div>
      )}
      {!!plan.deliveryEffects?.length && (
        <RecoveryDeliveryConsequences effects={plan.deliveryEffects} />
      )}
      <div>
        <h3 className="font-medium">{t("effects")}</h3>
        <dl className="mt-2 grid gap-3 sm:grid-cols-2">
          <div>
            <dt>{t("registrationCodes")}</dt>
            <dd>{plan.effects.registrationCodeCount}</dd>
          </div>
          <div>
            <dt>{t("tutor")}</dt>
            <dd className="font-mono text-xs [overflow-wrap:anywhere]">
              {plan.effects.tutorId ?? t("none")}
            </dd>
          </div>
          {(["accountIds", "pairingIds", "tuteeIds"] as const).map((field) => (
            <div key={field}>
              <dt>{t(field)}</dt>
              <dd className="font-mono text-xs [overflow-wrap:anywhere]">
                <span className="mb-1 block font-sans text-sm">
                  {t("recordCount", { count: plan.effects[field].length })}
                </span>
                {plan.effects[field].length
                  ? plan.effects[field].join(", ")
                  : t("none")}
              </dd>
            </div>
          ))}
          <div>
            <dt>{t("verificationClocks")}</dt>
            <dd>
              <span>{plan.effects.verificationClockIds?.length ?? 0}</span>
              {!!plan.effects.verificationClockIds?.length && (
                <span className="mt-1 block font-mono text-xs [overflow-wrap:anywhere]">
                  {plan.effects.verificationClockIds.join(", ")}
                </span>
              )}
            </dd>
          </div>
          <div>
            <dt>{t("messageLinks")}</dt>
            <dd>
              <span>{plan.effects.messageLinkIds?.length ?? 0}</span>
              {!!plan.effects.messageLinkIds?.length && (
                <span className="mt-1 block font-mono text-xs [overflow-wrap:anywhere]">
                  {plan.effects.messageLinkIds.join(", ")}
                </span>
              )}
            </dd>
          </div>
        </dl>
      </div>
      <div className="rounded bg-slate-50 p-3">
        <h3 className="font-medium">{t("preservedTitle")}</h3>
        <p className="mt-1">{t("preserved")}</p>
        <p className="mt-2">{t("messageLinksHelp")}</p>
        {plan.warnings.length > 0 && (
          <ul className="mt-2 list-disc space-y-1 pl-5">
            {plan.warnings.map((warning) => (
              <li key={warning}>{evidenceText(warning)}</li>
            ))}
          </ul>
        )}
      </div>
      {plan.blockers.length > 0 && (
        <div className="rounded bg-amber-50 p-3 text-amber-900">
          <h3 className="font-medium">{t("blockers")}</h3>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            {plan.blockers.map((blocker) => (
              <li key={blocker}>{evidenceText(blocker)}</li>
            ))}
          </ul>
        </div>
      )}
      {plan.events.length > 0 && (
        <SummaryTable label={t("events")}>
          <thead>
            <tr>
              <th scope="col">{t("event")}</th>
              <th scope="col">{t("when")}</th>
            </tr>
          </thead>
          <tbody>
            {plan.events.map((event) => (
              <tr key={event.id}>
                <td>
                  <span className="font-medium">
                    {event.disposition === "PRESERVED"
                      ? t(
                          event.summary === "CODE_RESTRICTION"
                            ? "eventCodeRestricted"
                            : event.summary === "WORKLOAD_PREFERENCE"
                              ? "eventWorkload"
                              : "eventPreserved",
                        )
                      : event.kind === "ADMISSION"
                        ? t("eventAdmission")
                        : event.kind === "REGISTRATION"
                          ? t("eventRegistration")
                          : event.kind === "INVITATION"
                            ? t("eventInvitation")
                            : event.kind === "ASSIGNMENT"
                              ? t("eventAssignment")
                              : t("eventUnknown")}
                  </span>
                  <p className="muted mt-1 text-xs">
                    {t(
                      event.disposition === "PRESERVED"
                        ? "eventPreservedHelp"
                        : event.kind === "ADMISSION"
                          ? "eventAdmissionHelp"
                          : "eventReviewHelp",
                    )}
                  </p>
                  <div className="mt-2">
                    <DisclosureSection
                      title={t("technicalDetails")}
                      lifetime="lazy"
                    >
                      <p className="font-mono text-xs [overflow-wrap:anywhere]">
                        {event.kind} · {event.id}
                      </p>
                    </DisclosureSection>
                  </div>
                </td>
                <td>
                  {format.dateTime(new Date(event.createdAt), {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </td>
              </tr>
            ))}
          </tbody>
        </SummaryTable>
      )}
      {!eligible && !plan.alreadyVoided && !queued && !completed && (
        <div className="space-y-2">
          <h3 className="font-medium">{t("operatorTitle")}</h3>
          <p>{t("operatorHelp")}</p>
          <pre
            tabIndex={0}
            role="region"
            aria-label={t("operatorTitle")}
            className="overflow-x-auto rounded bg-slate-50 p-3 text-xs focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-hidden"
          >
            {inspectCommand}
          </pre>
          <div className="flex flex-wrap gap-2">
            <Button
              size="compact"
              onClick={() => {
                void (async () => {
                  try {
                    await navigator.clipboard.writeText(
                      JSON.stringify({ actionId: plan.actionId }),
                    );
                    setCopy("copied");
                  } catch {
                    setCopy("failed");
                  }
                })();
              }}
            >
              {t("copyReference")}
            </Button>
            <Button
              size="compact"
              disabled={!copyCommandSafe}
              onClick={() => {
                void (async () => {
                  try {
                    await navigator.clipboard.writeText(inspectCommand);
                    setCopy("command");
                  } catch {
                    setCopy("failed");
                  }
                })();
              }}
            >
              {t("copyCommand")}
            </Button>
          </div>
          {copy !== "ready" && (
            <p role="status">
              {t(
                copy === "copied"
                  ? "copied"
                  : copy === "command"
                    ? "commandCopied"
                    : "copyFailed",
              )}
            </p>
          )}
          {canInspectRecords && (
            <p>
              <Link className="link" href="/admin/database">
                {t("database")}
              </Link>
            </p>
          )}
        </div>
      )}
      {queued && (
        <p role="status">
          {t("queued")}{" "}
          <Link
            className="link"
            href={`/admin/approvals?request=${encodeURIComponent(queued)}`}
          >
            {t("viewApproval")}
          </Link>
        </p>
      )}
      {eligible && (
        <div ref={reasonContainerRef} className="space-y-2">
          <label className="block font-medium" htmlFor={reasonId}>
            {t("reason")}
          </label>
          <textarea
            id={reasonId}
            className="input min-h-24 w-full"
            value={reason}
            disabled={apply.isPending}
            maxLength={2000}
            aria-invalid={
              reasonAttempted && reason.trim().length < 5 ? true : undefined
            }
            aria-describedby={
              reasonAttempted && reason.trim().length < 5
                ? `${reasonId}-help ${reasonId}-error`
                : `${reasonId}-help`
            }
            onChange={(event) => {
              setReason(event.target.value);
              clientKey.current = null;
              setFailed(false);
            }}
          />
          <FieldError id={`${reasonId}-error`}>
            {reasonAttempted && reason.trim().length < 5
              ? reason.trim()
                ? validationText("minCharacters", { min: 5 })
                : validationText("enterReason")
              : null}
          </FieldError>
          <p id={`${reasonId}-help`} className="muted">
            {t("reasonHelp")}
          </p>
          <Button
            variant="danger"
            disabled={apply.isPending || reviewBlocked}
            onClick={() => {
              if (reason.trim().length < 5) {
                markReasonAttempted();
                return;
              }
              resetReasonValidation();
              setConfirm(true);
            }}
          >
            {t(coordinator ? "reviewRequest" : "reviewApply")}
          </Button>
        </div>
      )}
      {failed && (
        <p role="alert" className="text-red-700">
          {t("applyFailed")}
        </p>
      )}
      {confirm && eligible && !reviewBlocked && (
        <RecoveryConfirmation
          pending={apply.isPending}
          coordinator={coordinator}
          onClose={() => {
            if (!apply.isPending) setConfirm(false);
          }}
          onApply={() => {
            void applyPlan();
          }}
        />
      )}
    </div>
  );
}

export function AdmissionRecovery({
  initialAction = "",
  initialReceipt = "",
  canInspectRecords = false,
  coordinator = false,
  actorId,
}: {
  initialAction?: string;
  initialReceipt?: string;
  canInspectRecords?: boolean;
  coordinator?: boolean;
  actorId?: string;
}) {
  const t = useTranslations("recovery");
  const interventions = useTranslations("admin.interventions");
  const validationText = useTranslations("formValidation");
  const format = useFormatter();
  const actionInputId = useId();
  const {
    formRef: lookupFormRef,
    attempted: lookupAttempted,
    markAttempted: markLookupAttempted,
    resetValidation: resetLookupValidation,
  } = useFormValidation<HTMLFormElement>();
  const [actionId, setActionId] = useState(initialAction);
  const [lookup, setLookup] = useState(initialAction);
  const [receiptId, setReceiptId] = useState(initialReceipt);
  const [cursors, setCursors] = useState<string[]>([]);
  const list = api.recovery.list.useQuery(
    { cursor: cursors.at(-1) },
    { retry: false },
  );
  const inspect = api.recovery.inspect.useQuery(
    { actionId },
    { enabled: !!actionId, retry: false },
  );
  const receipt = api.recovery.receipt.useQuery(
    { id: receiptId },
    { enabled: !!receiptId, retry: false },
  );
  const denied = useSessionAccessDenied(
    list,
    ...(actionId ? [inspect] : []),
    ...(receiptId ? [receipt] : []),
  );
  const roots = !denied && !list.isError ? list.data : undefined;
  const plan = !denied ? inspect.data : undefined;
  const savedReceipt = !denied && !receipt.isError ? receipt.data : undefined;
  const feedback = {
    loadingTitle: t("loading"),
    errorTitle: t("loadFailed"),
    retryLabel: t("retry"),
  };
  return (
    <div className="space-y-6">
      <div>
        <h1 className="page-title">{t("title")}</h1>
        <p className="muted mt-1">{t("intro")}</p>
      </div>
      <InlineNotice tone="warning">
        {interventions("staffRecoveryNotice")}
      </InlineNotice>
      {denied && (
        <p role="alert" className="text-red-700">
          {t("denied")}
        </p>
      )}
      {receiptId && (
        <div className="card space-y-3 p-4 sm:p-5">
          <h2 className="section-title">{t("receipt")}</h2>
          {/* The committed write's locator survives a read/refresh failure. It
              does not disclose receipt details or override a revoked identity. */}
          {!denied && (
            <p>
              <Link
                className="link"
                href={`/admin/recovery?receipt=${encodeURIComponent(receiptId)}`}
              >
                {t("receiptLink")}
              </Link>
            </p>
          )}
          <QueryFeedback
            {...feedback}
            hasData={!!savedReceipt}
            loading={receipt.isLoading}
            error={receipt.isError}
            retrying={receipt.isFetching}
            onRetry={() => {
              void receipt.refetch();
            }}
          />
          {savedReceipt && (
            <>
              <p className="font-mono text-xs [overflow-wrap:anywhere]">
                {savedReceipt.id}
              </p>
              <p>{t("receiptHelp")}</p>
              <RecoveryOwnerFollowUp result={savedReceipt.result} />
              {savedReceipt.deliveries && (
                <RecoveryDeliveryConsequences
                  effects={savedReceipt.deliveries.effects}
                />
              )}
              <dl className="space-y-2">
                <div>
                  <dt>{t("reason")}</dt>
                  <dd>{savedReceipt.reason}</dd>
                </div>
                <div>
                  <dt>{t("actor")}</dt>
                  <dd className="font-mono text-xs">{savedReceipt.actorId}</dd>
                </div>
                <div>
                  <dt>{t("when")}</dt>
                  <dd>
                    {format.dateTime(new Date(savedReceipt.createdAt), {
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}
                  </dd>
                </div>
              </dl>
              <p>
                <Link
                  className="link"
                  href={
                    savedReceipt.checkpoint
                      ? `/admin/recovery?checkpoint=${encodeURIComponent(savedReceipt.checkpoint.id)}`
                      : `/admin/recovery?action=${encodeURIComponent(savedReceipt.actionId)}`
                  }
                >
                  {savedReceipt.checkpoint
                    ? `${savedReceipt.checkpoint.sourceEntity}: ${savedReceipt.checkpoint.sourceId}`
                    : t("sourceAction")}
                </Link>
              </p>
            </>
          )}
        </div>
      )}
      <div className="card space-y-4 p-4 sm:p-5">
        {!denied && (
          <form
            ref={lookupFormRef}
            noValidate
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!lookup.trim()) {
                markLookupAttempted();
                return;
              }
              resetLookupValidation();
              setActionId(lookup.trim());
            }}
          >
            <label className="block font-medium" htmlFor={actionInputId}>
              {t("actionId")}
            </label>
            <input
              id={actionInputId}
              className="input w-full font-mono text-base lg:text-xs"
              value={lookup}
              maxLength={200}
              aria-invalid={
                lookupAttempted && !lookup.trim() ? true : undefined
              }
              aria-describedby={
                lookupAttempted && !lookup.trim()
                  ? `${actionInputId}-help ${actionInputId}-error`
                  : `${actionInputId}-help`
              }
              onChange={(event) => setLookup(event.target.value)}
            />
            <FieldError id={`${actionInputId}-error`}>
              {lookupAttempted && !lookup.trim()
                ? validationText("requiredField")
                : null}
            </FieldError>
            <p id={`${actionInputId}-help`} className="muted">
              {t("actionIdHelp")}
            </p>
            <Button type="submit" size="compact">
              {t("inspect")}
            </Button>
          </form>
        )}
        <QueryFeedback
          {...feedback}
          hasData={!!roots}
          loading={list.isLoading}
          error={list.isError}
          retrying={list.isFetching}
          onRetry={() => {
            void list.refetch();
          }}
        />
        {roots && (
          <>
            <SummaryTable label={t("roots")}>
              <thead>
                <tr>
                  <th scope="col">{t("source")}</th>
                  <th scope="col">{t("when")}</th>
                  <th scope="col" className="table-actions-heading">{t("actions")}</th>
                </tr>
              </thead>
              <tbody>
                {roots.items.map((root) => (
                  <tr key={root.id}>
                    <td>
                      <span className="block font-medium">
                        {root.applicantName
                          ? t("admissionFor", { name: root.applicantName })
                          : t("eventAdmission")}
                      </span>
                      <span className="mt-1 block font-mono text-xs [overflow-wrap:anywhere]">
                        {root.id}
                      </span>
                    </td>
                    <td>
                      {format.dateTime(new Date(root.createdAt), {
                        dateStyle: "medium",
                        timeStyle: "short",
                      })}
                    </td>
                    <TableActions>
                      <TableAction
                        onClick={() => {
                          setActionId(root.id);
                          setLookup(root.id);
                        }}
                      >
                        {t("inspect")}
                      </TableAction>
                    </TableActions>
                  </tr>
                ))}
                {!roots.items.length && (
                  <tr>
                    <td colSpan={3}>{t("empty")}</td>
                  </tr>
                )}
              </tbody>
            </SummaryTable>
            <div className="flex flex-wrap gap-2">
              <Button
                size="compact"
                disabled={!cursors.length || list.isFetching}
                onClick={() => setCursors((value) => value.slice(0, -1))}
              >
                {t("previous")}
              </Button>
              <Button
                size="compact"
                disabled={!roots.nextCursor || list.isFetching}
                onClick={() => {
                  if (roots.nextCursor)
                    setCursors((value) => [...value, roots.nextCursor!]);
                }}
              >
                {t("next")}
              </Button>
              <Button
                size="compact"
                disabled={list.isFetching || inspect.isFetching}
                onClick={() => {
                  void list.refetch();
                  if (actionId) void inspect.refetch();
                }}
              >
                {t("refresh")}
              </Button>
            </div>
          </>
        )}
      </div>
      {actionId && (
        <QueryFeedback
          {...feedback}
          hasData={!!plan}
          loading={inspect.isLoading}
          error={inspect.isError}
          retrying={inspect.isFetching}
          onRetry={() => {
            void inspect.refetch();
          }}
        />
      )}
      {plan && (
        <RecoveryPlan
          key={plan.actionId}
          plan={plan}
          refreshing={inspect.isFetching}
          readFailed={inspect.isError}
          coordinator={coordinator}
          canInspectRecords={canInspectRecords}
          actorId={actorId}
          onApplied={(result) => {
            setReceiptId(result.receiptId);
            void inspect.refetch();
            void list.refetch();
          }}
        />
      )}
    </div>
  );
}
