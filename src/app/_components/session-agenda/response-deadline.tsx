"use client";

import { useFormatter, useTranslations } from "next-intl";

/** The clock explains a persisted deadline. Only a server read can settle consent. */
export function SessionResponseDeadline({
  deadline,
  deliveredAt,
  cutoffAt,
  now,
  requiresExplicitAcceptance = false,
}: {
  deadline: Date | null;
  deliveredAt: Date | null;
  cutoffAt?: Date;
  now: Date;
  requiresExplicitAcceptance?: boolean;
}) {
  const t = useTranslations("sessionPlanning");
  const format = useFormatter();
  // Exception consent is required even before transport accepts its notice.
  if (!deliveredAt && !requiresExplicitAcceptance)
    return <p className="text-sm text-amber-900">{t("deliveryPending")}</p>;
  if (!deadline || requiresExplicitAcceptance)
    return (
      <p className="text-sm text-amber-900">
        {requiresExplicitAcceptance && (
          <span className="mb-1 block font-medium">
            {t("requiresExplicit")}
          </span>
        )}
        {t("explicitBy", {
          deadline: cutoffAt
            ? format.dateTime(cutoffAt, {
                dateStyle: "medium",
                timeStyle: "short",
              })
            : "—",
        })}
      </p>
    );
  const minutes = Math.max(
    0,
    Math.ceil((deadline.getTime() - now.getTime()) / 60_000),
  );
  return (
    <div className="space-y-1 text-sm">
      <p>
        {t("respondBy", {
          deadline: format.dateTime(deadline, {
            dateStyle: "medium",
            timeStyle: "short",
          }),
        })}
      </p>
      <p className="muted">
        {minutes
          ? t("remaining", {
              hours: Math.floor(minutes / 60),
              minutes: minutes % 60,
            })
          : t("checking")}
      </p>
    </div>
  );
}
