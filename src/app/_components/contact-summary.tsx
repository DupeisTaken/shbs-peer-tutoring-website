"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { MessageIcon, PhoneIcon, WarningIcon } from "./icons";
import { contactPreferenceMissingPhone } from "~/lib/contact-preference";

type ContactSummaryProps = {
  /** Phone number to display; omit or pass null when hidden (e.g. read-only viewer). */
  phone?: string | null;
  /** Preferred reach method / notes; omit or pass null when hidden. */
  contact?: string | null;
  /** Server-evaluated missing-phone flag; falls back to client heuristic when omitted. */
  contactMissingPhone?: boolean | null;
  /** Suppress phone, reach preference, and missing-phone warning while keeping the email slot. */
  hidePersonalContact?: boolean;
  /** Optional email row rendered on the same icon rail below Phone/Reach/Warning. */
  emailRow?: ReactNode;
  /** Row spacing preset: `compact` for request cards, `relaxed` for modal detail panels. */
  density?: "compact" | "relaxed";
  className?: string;
};

/**
 * Shared Contact block used on admin signup request cards (both self-service and
 * legacy staff-entered) and tutor tutee-detail dialogs so Phone, Reach, missing-phone
 * warning, and Email stay aligned on one consistent icon rail and spacing rhythm.
 */
export function ContactSummary({
  phone,
  contact,
  contactMissingPhone,
  hidePersonalContact = false,
  emailRow,
  density = "compact",
  className = "min-w-0",
}: ContactSummaryProps) {
  const requests = useTranslations("admin.requests");
  const trimmedPhone =
    !hidePersonalContact && phone?.trim() ? phone.trim() : null;
  const trimmedContact =
    !hidePersonalContact && contact?.trim() ? contact.trim() : null;
  const missingPhone =
    !hidePersonalContact &&
    !trimmedPhone &&
    (contactMissingPhone ??
      contactPreferenceMissingPhone(trimmedContact, trimmedPhone));

  return (
    <div className={className}>
      <h3 className="mb-3 text-sm font-semibold text-slate-900">
        {requests("contactHeading")}
      </h3>
      <div className={density === "relaxed" ? "space-y-2.5" : "space-y-2"}>
        {trimmedPhone && (
          <p className="flex items-start gap-2 font-medium wrap-anywhere text-slate-900 tabular-nums">
            <PhoneIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" />
            <span className="min-w-0">
              {requests("phone", { phone: trimmedPhone })}
            </span>
          </p>
        )}
        {trimmedContact && (
          <p className="flex items-start gap-2 wrap-anywhere text-slate-800">
            <MessageIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" />
            <span className="min-w-0">
              {requests("reach", { contact: trimmedContact })}
            </span>
          </p>
        )}
        {missingPhone && (
          <p className="flex items-start gap-2 text-xs font-medium text-amber-900">
            <WarningIcon className="mt-px h-3.5 w-3.5 shrink-0 text-amber-700" />
            <span className="min-w-0">{requests("missingPhoneHint")}</span>
          </p>
        )}
        {emailRow}
      </div>
    </div>
  );
}
