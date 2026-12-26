"use client";

import { useId, useRef, useState } from "react";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import Link from "next/link";
import type { CheckpointPlan } from "~/server/recovery/checkpoint-contract";
import { checkpointEvidenceText } from "~/lib/checkpoint-evidence";
import { Button } from "../ui/button";
import { DisclosureSection } from "../ui/disclosure-section";
import { FieldError, useFormValidation } from "../ui/form-validation";
import { CheckpointConfirmation } from "./checkpoint-confirmation";
import type {
  CheckpointReviewMemory,
  RestoreIntent,
  Role,
} from "./checkpoint-ledger";
import { RecoveryDeliveryConsequences } from "./checkpoint-receipt-panel";

export function CheckpointReview({
  incoming,
  denied,
  role,
  fetching,
  failedRead,
  pending,
  confirmedReceiptId,
  memory,
  onMemoryChange,
  onApply,
}: {
  incoming: CheckpointPlan;
  denied: boolean;
  role: Role;
  fetching: boolean;
  failedRead: boolean;
  pending: boolean;
  confirmedReceiptId: string | undefined;
  memory: CheckpointReviewMemory | undefined;
  onMemoryChange: (
    update: (current: CheckpointReviewMemory) => CheckpointReviewMemory,
  ) => CheckpointReviewMemory | undefined;
  onApply: (input: RestoreIntent) => Promise<{ receiptId: string }>;
}) {
  const t = useTranslations("checkpointRecovery");
  const validationText = useTranslations("formValidation");
  const locale = useLocale();
  const evidenceText = (message: string) =>
    checkpointEvidenceText(message, locale);
  const format = useFormatter();
  const reasonId = useId();
  const {
    formRef: reasonContainerRef,
    attempted: reasonAttempted,
    markAttempted: markReasonAttempted,
    resetValidation: resetReasonValidation,
  } = useFormValidation<HTMLDivElement>();
  const reviewed = memory?.reviewed ?? incoming;
  // Render typing synchronously; the cache still authorizes and retains every
  // accepted edit. Batched query notifications must not drop fast keystrokes.
  const [reason, setReason] = useState(memory?.reason ?? "");
  const error = memory?.error ?? false;
  const queued = memory?.approvalId;
  const accepted = !!memory?.receiptId;
  const [confirming, setConfirming] = useState(false);
  const [copied, setCopied] = useState<"copied" | "copyFailed">();
  const admitted = useRef(false);
  // A fresh receipt is authoritative even before adopting changed consequences.
  // It records this single-use checkpoint's result, including owner-review drafts.
  const completed =
    accepted ||
    !!confirmedReceiptId ||
    !!reviewed.receiptId ||
    (incoming.checkpointId === reviewed.checkpointId && !!incoming.receiptId);
  // Discard a submitted draft as soon as its terminal outcome renders, without
  // an effect-driven extra render or dependence on cache observer scheduling.
  if ((completed || queued) && reason !== "") setReason("");
  const changed = incoming.fingerprint !== reviewed.fingerprint;
  const headOnly =
    reviewed.directRoles.length === 1 && reviewed.directRoles[0] === "HEAD";
  const requestOnly = !reviewed.directRoles.includes(role as "ADMIN" | "HEAD");
  const requesterAllowed =
    !requestOnly ||
    (role === "ADMIN" && headOnly) ||
    (role === "COORDINATOR" && !headOnly);
  // Direct apply has a durable same-input receipt. Approval creation does not
  // have that replay guarantee after a proposal is decided, so uncertainty there
  // requires reconciliation rather than another submission.
  const exactRetry = !!memory?.uncertain && !!memory.attempt && !requestOnly;
  const eligible =
    reviewed.version === 1 &&
    reviewed.websiteEligible &&
    reviewed.coverage === "COMPLETE" &&
    !reviewed.blockers.length &&
    Number.isInteger(reviewed.dependentEventCount) &&
    reviewed.dependentEventCount >= 0 &&
    reviewed.dependentEventCount <= 1 &&
    !completed &&
    !queued &&
    !(memory?.uncertain && requestOnly) &&
    requesterAllowed;
  // CLI apply bypasses only the event-count bound. Unknown/blocked evidence is
  // never an invitation to repeat a committed action or bypass domain blockers.
  const unsupported =
    reviewed.version !== 1 ||
    reviewed.coverage !== "COMPLETE" ||
    reviewed.blockers.length > 0 ||
    !Number.isInteger(reviewed.dependentEventCount) ||
    reviewed.dependentEventCount < 0;
  const websiteState = completed
    ? "recorded"
    : queued
      ? "reviewPending"
      : unsupported
        ? "blockers"
        : reviewed.dependentEventCount > 1
          ? "cliOnly"
          : eligible
            ? "eligible"
            : "blockers";
  const blocked =
    denied ||
    (changed && !exactRetry) ||
    fetching ||
    failedRead ||
    pending ||
    !!memory?.pending;
  const apply = async () => {
    if (!eligible || blocked || admitted.current || reason.trim().length < 5)
      return;
    admitted.current = true;
    try {
      await onApply(
        memory?.attempt ?? {
          checkpointId: reviewed.checkpointId,
          expectedFingerprint: reviewed.fingerprint,
          clientKey: crypto.randomUUID(),
          reason: reason.trim(),
        },
      );
      setConfirming(false);
    } catch {
      // The identity-scoped ledger owns the outcome even if this child unmounts.
      setConfirming(false);
    } finally {
      admitted.current = false;
    }
  };
  // Keep the reason, accepted outcome and exact retry intent in memory while
  // authority is rechecked, but remove all private evidence from the DOM.
  if (denied) return null;
  return (
    <section
      className="card warning-surface space-y-5 p-4 sm:p-5"
      aria-label={t("preview")}
    >
      <div>
        <h3 className="section-title">{t("preview")}</h3>
        <p className="mt-1 font-medium">{t(`domains.${reviewed.adapter}`)}</p>
        <p className="muted mt-1 font-mono text-xs [overflow-wrap:anywhere]">
          {reviewed.sourceEntity}: {reviewed.sourceId}
        </p>
      </div>
      <dl className="grid gap-3 sm:grid-cols-3">
        <div>
          <dt className="muted">{t("coverage")}</dt>
          <dd className="font-semibold">
            {t(reviewed.coverage === "COMPLETE" ? "complete" : "unknown")}
          </dd>
        </div>
        <div>
          <dt className="muted">{t("events")}</dt>
          <dd className="font-semibold">{reviewed.dependentEventCount}</dd>
        </div>
        <div>
          <dt className="muted">{t("website")}</dt>
          <dd className="font-semibold">{t(websiteState)}</dd>
        </div>
      </dl>
      {headOnly && <p>{t("headOnly")}</p>}
      <div className="grid gap-4 md:grid-cols-2">
        {[
          { label: "changes" as const, items: reviewed.effects },
          { label: "preserved" as const, items: reviewed.preserved },
        ].map(({ label, items }) => (
          <section
            key={label}
            className="rounded-lg border border-slate-200 p-4"
          >
            <h4 className="font-semibold">{t(label)}</h4>
            <ul className="mt-2 list-disc space-y-2 pl-5 text-sm">
              {items.map((item, index) => (
                <li key={index}>{evidenceText(item)}</li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      {reviewed.warnings.length > 0 && (
        <section>
          <h4 className="font-semibold">{t("warnings")}</h4>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
            {reviewed.warnings.map((warning) => (
              <li key={warning}>{evidenceText(warning)}</li>
            ))}
          </ul>
        </section>
      )}
      {reviewed.blockers.length > 0 && (
        <section role="alert">
          <h4 className="font-semibold">{t("blockers")}</h4>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
            {reviewed.blockers.map((blocker) => (
              <li key={blocker}>{evidenceText(blocker)}</li>
            ))}
          </ul>
        </section>
      )}
      {reviewed.delivery.effects.length > 0 && (
        <RecoveryDeliveryConsequences effects={reviewed.delivery.effects} />
      )}
      {changed && (
        <div role="status" className="space-y-2">
          <p>{t("changed")}</p>
          <Button
            disabled={fetching || failedRead || pending || !!memory?.uncertain}
            onClick={() => {
              onMemoryChange((current) =>
                current.pending || current.uncertain
                  ? current
                  : {
                      ...current,
                      reviewed: incoming,
                      attempt: null,
                      error: false,
                    },
              );
              setConfirming(false);
            }}
          >
            {t("adopt")}
          </Button>
        </div>
      )}
      <DisclosureSection title={t("details")} lifetime="lazy">
        <p className="font-mono text-xs [overflow-wrap:anywhere]">
          {reviewed.checkpointId}
        </p>
        <ol className="mt-3 space-y-2 text-xs">
          {reviewed.chronology.map((event) => (
            <li key={event.id} className="[overflow-wrap:anywhere]">
              {format.dateTime(new Date(event.createdAt), {
                dateStyle: "medium",
                timeStyle: "short",
              })}{" "}
              · {event.kind} · <code>{event.id}</code>
            </li>
          ))}
        </ol>
        <div>
          <Button
            size="compact"
            onClick={() => {
              void navigator.clipboard
                .writeText(
                  JSON.stringify({
                    checkpointId: reviewed.checkpointId,
                    actionId: reviewed.actionId,
                  }),
                )
                .then(
                  () => setCopied("copied"),
                  () => setCopied("copyFailed"),
                );
            }}
          >
            {t("copy")}
          </Button>
        </div>
        {copied && <p role="status">{t(copied)}</p>}
      </DisclosureSection>
      {queued && !completed && (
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
      {completed && <p role="status">{t("applied")}</p>}
      <div ref={reasonContainerRef} className="space-y-2">
        <label htmlFor={reasonId} className="block font-medium">
          {t("reason")}
        </label>
        <textarea
          id={reasonId}
          className="input min-h-24 w-full"
          value={reason}
          maxLength={2000}
          aria-invalid={
            reasonAttempted && reason.trim().length < 5 ? true : undefined
          }
          aria-describedby={
            reasonAttempted && reason.trim().length < 5
              ? `${reasonId}-error`
              : undefined
          }
          disabled={pending || completed || !!queued || !!memory?.uncertain}
          onChange={(event) => {
            const value = event.target.value;
            const saved = onMemoryChange((current) =>
              current.pending ||
              current.uncertain ||
              current.receiptId ||
              current.approvalId
                ? current
                : { ...current, reason: value, attempt: null, error: false },
            );
            if (saved) setReason(saved.reason ?? "");
          }}
        />
        <FieldError id={`${reasonId}-error`}>
          {reasonAttempted && reason.trim().length < 5
            ? reason.trim()
              ? validationText("minCharacters", { count: 5 })
              : validationText("enterReason")
            : null}
        </FieldError>
        <Button
          variant="danger"
          disabled={!eligible || blocked}
          onClick={() => {
            if (reason.trim().length < 5) {
              markReasonAttempted();
              return;
            }
            resetReasonValidation();
            setConfirming(true);
          }}
        >
          {t(requestOnly ? (headOnly ? "requestHead" : "request") : "review")}
        </Button>
      </div>
      {error && <p role="alert">{t("failed")}</p>}
      {memory?.uncertain && requestOnly && !completed && (
        <Link
          className="link inline-flex min-h-11 items-center"
          href="/admin/approvals"
        >
          {t("viewApproval")}
        </Link>
      )}
      {confirming && eligible && (!changed || exactRetry) && !failedRead && (
        <CheckpointConfirmation
          pending={pending}
          requestOnly={requestOnly}
          source={`${reviewed.sourceEntity}: ${reviewed.sourceId}`}
          onClose={() => {
            if (!pending) setConfirming(false);
          }}
          onConfirm={() => {
            void apply();
          }}
        />
      )}
    </section>
  );
}
