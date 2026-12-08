"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { ToastCard } from "./ui/top-toast";

/** Queued proposals are deliberately not mutation successes: existing editors keep their
 * values instead of navigating away or pretending a live record was saved. */
export function ApprovalNotice() {
  const t = useTranslations("approvals");
  const [requestId, setRequestId] = useState<string | null>(null);
  useEffect(() => {
    const onQueued = (event: Event) =>
      setRequestId((event as CustomEvent<string>).detail);
    window.addEventListener("approval-queued", onQueued);
    return () => window.removeEventListener("approval-queued", onQueued);
  }, []);
  if (!requestId) return null;
  return (
    <ToastCard
      tone="warning"
      role="status"
      title={t("queued")}
      dismissLabel={t("dismiss")}
      onDismiss={() => setRequestId(null)}
      action={
        <Link
          className="link text-xs font-semibold"
          href={`/admin/approvals?request=${requestId}`}
          onClick={() => setRequestId(null)}
        >
          {t("viewRequest")}
        </Link>
      }
    >
      <p>{t("queuedBody")}</p>
    </ToastCard>
  );
}
