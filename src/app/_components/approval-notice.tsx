"use client";

import Link from "next/link";
import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { api, useTRPCProviderIdentity } from "~/trpc/react";
import { ToastCard, useMandatoryGateActive } from "./ui/top-toast";

function LiveApprovalRequestLink({
  requestId,
  label,
  onNavigate,
}: {
  requestId: string;
  label: string;
  onNavigate: () => void;
}) {
  const state = api.departure.state.useQuery(
    {},
    { staleTime: 0, refetchOnMount: "always" },
  );
  if (!state.data?.access.canReadManagement) return null;
  return (
    <Link
      className="link text-xs font-semibold"
      href={`/admin/approvals?request=${encodeURIComponent(requestId)}`}
      onClick={onNavigate}
    >
      {label}
    </Link>
  );
}

/** Queued proposals are deliberately not mutation successes: existing editors keep their
 * values instead of navigating away or pretending a live record was saved.
 * The `/admin/approvals?request=...` deep link is gated on live management-reader
 * capability (defaulting conservatively to hidden when unknown), without ever
 * suppressing the queued-approval notice itself. */
export function ApprovalNotice({
  canReadManagement,
}: {
  /** Optional explicit override for callers/tests; when omitted, live management-reader access is queried and defaults conservatively to hidden. */
  canReadManagement?: boolean;
} = {}) {
  const t = useTranslations("approvals");
  const queryClient = useContext(QueryClientContext);
  const providerIdentity = useTRPCProviderIdentity();
  const mandatoryGateActive = useMandatoryGateActive();
  const [requestId, setRequestId] = useState<string | null>(null);
  useEffect(() => {
    const onQueued = (event: Event) =>
      setRequestId((event as CustomEvent<string>).detail);
    window.addEventListener("approval-queued", onQueued);
    return () => window.removeEventListener("approval-queued", onQueued);
  }, []);
  if (!requestId) return null;

  const canQueryLiveAccess =
    canReadManagement === undefined &&
    Boolean(queryClient) &&
    providerIdentity !== null &&
    providerIdentity !== "anonymous";

  const action = mandatoryGateActive ? undefined : canReadManagement === true ? (
    <Link
      className="link text-xs font-semibold"
      href={`/admin/approvals?request=${encodeURIComponent(requestId)}`}
      onClick={() => setRequestId(null)}
    >
      {t("viewRequest")}
    </Link>
  ) : canQueryLiveAccess ? (
    <LiveApprovalRequestLink
      requestId={requestId}
      label={t("viewRequest")}
      onNavigate={() => setRequestId(null)}
    />
  ) : undefined;

  return (
    <ToastCard
      tone="warning"
      role="status"
      title={t("queued")}
      dismissLabel={t("dismiss")}
      onDismiss={() => setRequestId(null)}
      action={action}
    >
      <p>{t("queuedBody")}</p>
    </ToastCard>
  );
}
