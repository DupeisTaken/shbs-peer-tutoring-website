"use client";

import { useTranslations } from "next-intl";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { Button } from "../ui/button";
import { Modal, useDialogPending } from "../ui/modal";
import {
  ReviewCountdown,
  ReviewDelayLabel,
  useReviewDelay,
} from "../use-review-delay";

export function CheckpointConfirmation({
  pending,
  requestOnly,
  onClose,
  onConfirm,
  source,
}: {
  pending: boolean;
  requestOnly: boolean;
  onClose: () => void;
  onConfirm: () => void;
  source: string;
}) {
  const t = useTranslations("checkpointRecovery");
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
          <ReviewCountdown
            id={delay.descriptionId}
            remaining={delay.remaining}
          />
          <Button disabled={busy} onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button
            variant="danger"
            disabled={busy || delay.remaining > 0}
            aria-describedby={
              delay.remaining > 0 ? delay.descriptionId : undefined
            }
            onClick={() => {
              if (delay.ready()) onConfirm();
            }}
          >
            {pending ? (
              t("pending")
            ) : (
              <ReviewDelayLabel remaining={delay.remaining}>
                {t(requestOnly ? "request" : "confirm")}
              </ReviewDelayLabel>
            )}
          </Button>
        </>
      }
    >
      <p className="font-mono text-sm [overflow-wrap:anywhere]">{source}</p>
    </Modal>
  );
}
