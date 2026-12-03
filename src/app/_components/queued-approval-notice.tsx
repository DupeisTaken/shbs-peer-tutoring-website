"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { InlineNotice } from "./ui/patterns";

/** Standard queued-proposal notice with an encoded deep link to the exact approval request. */
export function QueuedApprovalNotice({
  approvalId,
  children,
  showLink = true,
}: {
  approvalId?: string | null;
  children?: ReactNode;
  /** Self-service views without admin access omit the /admin/approvals deep link. */
  showLink?: boolean;
}) {
  const approvals = useTranslations("approvals");
  return (
    <InlineNotice
      tone="warning"
      announcement="status"
      action={
        showLink && approvalId ? (
          <Link
            className="link inline-flex min-h-11 items-center lg:min-h-8"
            href={`/admin/approvals?request=${encodeURIComponent(approvalId)}`}
          >
            {approvals("viewRequest")}
          </Link>
        ) : undefined
      }
    >
      {children ?? approvals("queuedBody")}
    </InlineNotice>
  );
}
