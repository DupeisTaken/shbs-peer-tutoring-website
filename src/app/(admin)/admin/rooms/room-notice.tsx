"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { StatusToast } from "~/app/_components/ui/top-toast";
import type { Feedback } from "./types";

export function RoomNotice({
  feedback,
  onDismiss,
}: {
  feedback: Feedback;
  onDismiss: () => void;
}) {
  const t = useTranslations("admin.rooms");
  if (!feedback) return null;
  if (feedback.requestId) {
    return (
      <StatusToast
        tone="warning"
        announcement="status"
        onDismiss={onDismiss}
        action={
          <Link
            className="link text-xs font-semibold"
            href={`/admin/approvals?request=${encodeURIComponent(feedback.requestId)}`}
            onClick={onDismiss}
          >
            {t("viewRequest")}
          </Link>
        }
      >
        {feedback.message}
      </StatusToast>
    );
  }
  return (
    <StatusToast
      tone={feedback.error ? "error" : "success"}
      announcement={feedback.error ? "alert" : "status"}
      onDismiss={onDismiss}
    >
      {feedback.message}
    </StatusToast>
  );
}
