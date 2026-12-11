"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "~/app/_components/ui/button";
import { useActionReview } from "~/app/_components/ui/action-review";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { FormActions, StatePanel } from "~/app/_components/ui/patterns";

/** Synthetic local failures exercise the production review composition without
 * issuing a mutation or granting any management permission. */
export function ActionReviewRecipe() {
  const t = useTranslations("actionReview");
  const room = useTranslations("roomAllocation");
  const membership = useTranslations("tutor.settings");
  const interventions = useTranslations("admin.interventions");
  const review = useActionReview();
  const [sequence, setSequence] = useState(0);
  const [revoked, setRevoked] = useState(false);
  const restoreRef = useRef<HTMLButtonElement>(null);
  return (
    <section className="card space-y-4 p-5">
      <h2 className="section-title">{t("galleryTitle")}</h2>
      <p className="muted text-sm">{t("galleryHelp")}</p>
      <code className="block text-xs text-slate-500">
        useActionReview + Modal + InlineNotice
      </code>
      <FormActions>
        <Button
          variant="danger"
          disabled={revoked || review.blocked(`membership-${sequence}`)}
          onClick={() => {
            setSequence((value) => value + 1);
            review.open({
              key: `membership-${sequence}`,
              title: membership("optOutBtn"),
              description: membership("optOutReviewHelp"),
              confirmLabel: membership("optOutBtn"),
              confirmDelayMs: 3_000,
              successMessage: membership("optOutSubmitted"),
              details: <p>{t("galleryRecord")}</p>,
              // A receipt can acknowledge a request without claiming its effect happened.
              commit: async () => undefined,
              refresh: async () => undefined,
            });
          }}
        >
          {membership("optOutBtn")}
        </Button>
        <Button
          disabled={revoked || review.blocked(`allocation-${sequence}`)}
          onClick={() => {
            setSequence((value) => value + 1);
            review.open({
              key: `allocation-${sequence}`,
              title: room("autoAssignAll"),
              description: room("autoAssignHelp"),
              confirmLabel: room("autoAssignAll"),
              confirmVariant: "primary",
              details: <p>{room("autoAssignCount", { count: 3 })}</p>,
              commit: async () =>
                room("autoAssignResult", {
                  total: 3,
                  assigned: 2,
                  unassigned: 1,
                }),
              renderResult: (result) =>
                typeof result === "string" ? <p>{result}</p> : null,
              refresh: async () => undefined,
            });
          }}
        >
          {room("autoAssignAll")}
        </Button>
        <Button
          disabled={revoked || review.blocked(`example-${sequence}`)}
          onClick={() => {
            let attempts = 0;
            let refreshes = 0;
            setSequence((value) => value + 1);
            review.open({
              key: `example-${sequence}`,
              title: t("pairingTitle"),
              description: t("pairingHelp"),
              confirmLabel: t("galleryOpen"),
              details: <p>{t("galleryRecord")}</p>,
              commit: async () => {
                if (++attempts === 1) throw new Error(t("failed"));
              },
              refresh: async () => {
                if (++refreshes === 1)
                  throw new Error("Synthetic read failure");
              },
            });
          }}
        >
          {t("galleryOpen")}
        </Button>
        <Button
          disabled={revoked || review.blocked(`intervention-${sequence}`)}
          onClick={() => {
            setSequence((value) => value + 1);
            review.open({
              key: `intervention-${sequence}`,
              title: interventions("confirmPairingOverrideTitle"),
              description: interventions("confirmPairingOverride"),
              confirmLabel: interventions("confirmWillingnessSave"),
              confirmVariant: "primary",
              tone: "warning",
              confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
              reason: {
                label: t("reasonLabel"),
                placeholder: t("reasonPlaceholder"),
                required: true,
              },
              details: <p>{t("galleryRecord")}</p>,
              commit: async () => undefined,
              refresh: async () => undefined,
            });
          }}
        >
          {interventions("confirmPairingOverrideTitle")}
        </Button>
        <Button
          disabled={revoked || review.blocked(`revocation-${sequence}`)}
          onClick={() => {
            setSequence((value) => value + 1);
            review.open({
              key: `revocation-${sequence}`,
              title: t("galleryRevokeScenario"),
              returnFocusFallback: () => restoreRef.current,
              description: t("galleryHelp"),
              confirmLabel: t("galleryOpen"),
              details: (
                <div className="space-y-3">
                  <p>{t("galleryRecord")}</p>
                  <Button
                    onClick={() => {
                      setRevoked(true);
                      review.revoke();
                    }}
                  >
                    {t("galleryRevoke")}
                  </Button>
                </div>
              ),
              commit: async () => undefined,
              refresh: async () => undefined,
            });
          }}
        >
          {t("galleryRevokeScenario")}
        </Button>
      </FormActions>
      {revoked && (
        <StatePanel
          kind="denied"
          title={t("galleryRevoked")}
          action={
            <Button ref={restoreRef} onClick={() => setRevoked(false)}>
              {t("galleryRestore")}
            </Button>
          }
        />
      )}
      {!revoked && review.dialog}
    </section>
  );
}
