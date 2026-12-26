"use client";

import { useFormatter, useTranslations } from "next-intl";
import Link from "next/link";
import type { RouterOutputs } from "~/trpc/react";
import { DisclosureSection } from "../ui/disclosure-section";
import { QueryFeedback } from "../ui/query-feedback";
import type { RecoveryFeedbackLabels } from "./checkpoint-ledger";

/** The wording keeps already-observed and already-sent effects distinct from
 * pending cancellation. The original outcome remains visible in receipts. */
const deliveryDispositions = [
  "PENDING",
  "LEASED",
  "PRIOR_ATTEMPT_UNKNOWN",
  "IN_FLIGHT_OR_UNKNOWN",
  "SENT",
  "STOPPED",
  "IN_APP_VISIBLE",
  "OBSERVED_NOTICE",
  "UNKNOWN",
] as const;

export function RecoveryDeliveryConsequences({
  effects,
}: {
  effects: Array<{
    id: string;
    deliveryId: string | null;
    notificationId: string | null;
    disposition: string;
  }>;
}) {
  const t = useTranslations("checkpointRecovery");
  return (
    <section className="space-y-2">
      <h3 className="font-semibold">{t("delivery")}</h3>
      <p className="muted">{t("notice")}</p>
      <ul className="space-y-1 text-sm">
        {effects.map((effect) => (
          <li key={effect.id} className="flex flex-wrap gap-x-2">
            <span>
              {t(
                `deliveryStates.${deliveryDispositions.includes(effect.disposition as (typeof deliveryDispositions)[number]) ? (effect.disposition as (typeof deliveryDispositions)[number]) : "UNKNOWN"}`,
              )}
            </span>
            <code className="text-xs [overflow-wrap:anywhere]">
              {effect.deliveryId ?? effect.notificationId ?? effect.id}
            </code>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function RecoveryOwnerFollowUp({
  result,
}: {
  result: {
    outcome: "AWAITING_OWNER_ACTION";
    drafts: Array<{
      draftId: string;
      ownerUserId: string;
      version: number;
      state: string | null;
      destination: string | null;
    }>;
  } | null;
}) {
  const t = useTranslations("checkpointRecovery");
  if (!result) return null;
  const pending = result.drafts.some((draft) => draft.state !== "CONSUMED");
  return (
    <section
      className="space-y-3 rounded-lg border border-amber-200 bg-amber-50 p-4"
      aria-label={t("awaitingOwner")}
    >
      <h4 className="font-semibold">
        {t(pending ? "awaitingOwner" : "ownerActionRecorded")}
      </h4>
      <p className="text-sm">{t("ownerActionHelp")}</p>
      <ul className="space-y-3 text-sm">
        {result.drafts.map((draft) => (
          <li key={draft.draftId}>
            <p>
              {t(
                draft.state === "CONSUMED"
                  ? "consumed"
                  : draft.state === "PENDING_OWNER_REVIEW"
                    ? "pendingOwnerDraft"
                    : "stateUnknown",
              )}
            </p>
            <p className="text-xs [overflow-wrap:anywhere]">
              {t("ownerId")}: <code>{draft.ownerUserId}</code> ·{" "}
              <code>{draft.draftId}</code>
            </p>
            {draft.destination && (
              <Link
                className="link mt-1 inline-flex min-h-11 items-center"
                href={draft.destination}
              >
                {t("ownerFollowUp")}
              </Link>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function CheckpointReceiptPanel({
  checkpointId,
  receiptId,
  feedback,
  data,
  isLoading,
  isError,
  isFetching,
  onRetry,
}: {
  checkpointId: string;
  receiptId: string;
  feedback: RecoveryFeedbackLabels;
  data: RouterOutputs["recovery"]["receipt"] | undefined;
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  onRetry: () => void;
}) {
  const t = useTranslations("checkpointRecovery");
  const format = useFormatter();
  return (
    <section className="card space-y-3 p-4 sm:p-5" aria-label={t("receipt")}>
      <h3 className="section-title">{t("receipt")}</h3>
      <p className="muted">{t("receiptHelp")}</p>
      <p>
        <Link
          className="link font-mono text-xs [overflow-wrap:anywhere]"
          href={`/admin/recovery?checkpoint=${encodeURIComponent(checkpointId)}&receipt=${encodeURIComponent(receiptId)}`}
        >
          {receiptId}
        </Link>
      </p>
      <QueryFeedback
        {...feedback}
        hasData={!!data}
        loading={isLoading}
        error={isError}
        retrying={isFetching}
        onRetry={onRetry}
      />
      {!isError && data && (
        <>
          <p>{data.reason}</p>
          <p>
            {format.dateTime(new Date(data.createdAt), {
              dateStyle: "medium",
              timeStyle: "short",
            })}
          </p>
          <RecoveryOwnerFollowUp result={data.result} />
          {data.deliveries && (
            <RecoveryDeliveryConsequences effects={data.deliveries.effects} />
          )}
          <DisclosureSection title={t("details")} lifetime="lazy">
            <div className="space-y-1">
              <p className="text-xs">{t("fingerprint")}</p>
              <code className="block text-xs [overflow-wrap:anywhere]">
                {data.fingerprint}
              </code>
            </div>
            <pre className="text-xs [overflow-wrap:anywhere] whitespace-pre-wrap">
              {JSON.stringify(
                {
                  version: data.version,
                  actionId: data.actionId,
                  actorId: data.actorId,
                  channel: data.channel,
                  checkpoint: data.checkpoint,
                  effects: data.effects,
                  preserved: data.preserved,
                },
                null,
                2,
              )}
            </pre>
          </DisclosureSection>
        </>
      )}
    </section>
  );
}
