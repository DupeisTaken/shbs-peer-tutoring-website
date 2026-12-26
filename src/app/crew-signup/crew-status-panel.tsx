"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { Button } from "~/app/_components/ui/button";
import { FormActions, InlineNotice } from "~/app/_components/ui/patterns";
import { InvitationReceipt } from "../register/invitation-receipt";
import type { RouterOutputs } from "~/trpc/react";
import type { CrewSignupMode } from "./crew-apply-panel";

export type CrewStatusResult = RouterOutputs["crew"]["verifyApplication"];

export function CrewStatusPanel({
  challengeEmail,
  result,
  signedIn,
  mode,
  proofStale,
  receiptUsable,
  busy,
  onRefresh,
  onResend,
  onEdit,
}: {
  challengeEmail: string;
  result: CrewStatusResult;
  signedIn: boolean;
  mode: CrewSignupMode;
  proofStale: boolean;
  receiptUsable: boolean;
  busy: boolean;
  onRefresh: () => void;
  onResend: () => void;
  onEdit: (nextMode: CrewSignupMode) => void;
}) {
  const t = useTranslations("public.crewSignup");
  const shared = useTranslations();

  const acceptedState =
    result.status === "ACCEPTED"
      ? (result.invitationState ?? "UNAVAILABLE")
      : null;
  const statusKey = acceptedState ?? result.status ?? "PENDING";
  const receipt =
    result.status === "ACCEPTED" &&
    acceptedState === "AVAILABLE" &&
    receiptUsable &&
    !proofStale &&
    !busy
      ? result.invitation
      : undefined;

  return (
    <div className="space-y-4">
      <p className="muted min-w-0 text-sm [overflow-wrap:anywhere]">
        {challengeEmail}
      </p>
      <InlineNotice
        tone={
          statusKey === "AVAILABLE"
            ? "success"
            : statusKey === "PENDING"
              ? "info"
              : "warning"
        }
      >
        <p className="font-semibold">{t(`statuses.${statusKey}.title`)}</p>
        <p className="mt-1">{t(`statuses.${statusKey}.body`)}</p>
      </InlineNotice>
      {result.status === "PENDING" && (
        <p className="muted text-sm">
          {shared("public.applicationRetryNotice")}
        </p>
      )}
      {proofStale && <p className="muted text-sm">{t("proofExpired")}</p>}
      {receipt && (
        <InvitationReceipt key={receipt.invitationId} invitation={receipt} />
      )}
      {acceptedState === "USED" && !signedIn && (
        <Link
          className="text-link inline-flex min-h-11 items-center"
          href="/signin"
        >
          {t("signIn")}
        </Link>
      )}
      <FormActions>
        {!proofStale && (
          <Button
            type="button"
            variant="primary"
            disabled={busy}
            onClick={onRefresh}
          >
            {t("refreshStatus")}
          </Button>
        )}
        <Button type="button" disabled={busy} onClick={onResend}>
          {t("verifyAgain")}
        </Button>
        <Button
          type="button"
          disabled={busy}
          onClick={() => onEdit(result.status === "NOT_FOUND" ? "new" : mode)}
        >
          {result.status === "NOT_FOUND"
            ? t("newApplication")
            : t("editDetails")}
        </Button>
      </FormActions>
    </div>
  );
}
