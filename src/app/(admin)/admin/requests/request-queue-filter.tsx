"use client";

import { useTranslations } from "next-intl";
import { ChoiceButton } from "~/app/_components/ui/button";
import { FilterToolbar } from "~/app/_components/ui/patterns";

export type RequestQueueFilterValue = "open" | "unverified" | "invalid" | "all";

export const REQUEST_QUEUE_FILTER_VALUES = [
  "open",
  "unverified",
  "invalid",
  "all",
] as const satisfies readonly RequestQueueFilterValue[];

/**
 * Partition signup requests into one single-row selector:
 * - "open" (default): verified, non-invalid requests
 * - "unverified": non-invalid requests still awaiting verification
 * - "invalid": requests flagged invalid (verified or unverified)
 * - "all": every request regardless of verification or validity
 */
export function matchesRequestQueueFilter(
  { invalid, unverified }: { invalid: boolean; unverified: boolean },
  filter: RequestQueueFilterValue,
): boolean {
  if (filter === "all") return true;
  if (filter === "invalid") return invalid;
  if (filter === "unverified") return unverified && !invalid;
  return !invalid && !unverified;
}

export function RequestQueueFilter({
  value,
  onChange,
}: {
  value: RequestQueueFilterValue;
  onChange: (value: RequestQueueFilterValue) => void;
}) {
  const t = useTranslations("workflow");
  return (
    <FilterToolbar label={t("requestFilterLabel")}>
      {REQUEST_QUEUE_FILTER_VALUES.map((choice) => (
        <ChoiceButton
          key={choice}
          selected={value === choice}
          onClick={() => onChange(choice)}
        >
          {t(`requestFilter.${choice}`)}
        </ChoiceButton>
      ))}
    </FilterToolbar>
  );
}
