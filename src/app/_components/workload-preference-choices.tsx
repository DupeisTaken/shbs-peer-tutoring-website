"use client";

import { useId } from "react";
import { useTranslations } from "next-intl";
import { FieldRequirement } from "./field-requirement";
import { ChoiceButton } from "./ui/button";

/** A staged preference control shared with the gallery. A bounded 0–4 preference
 * is required (zero means prefer no assignments); the owning form retains all
 * save/version/authority rules. */
export function WorkloadPreferenceChoices({
  value,
  disabled = false,
  emptyLabel,
  onChange,
}: {
  value: number | null;
  disabled?: boolean;
  emptyLabel?: string;
  onChange: (value: number) => void;
}) {
  const t = useTranslations("tutorWorkload");
  const helpId = useId();
  return (
    <div className="space-y-3">
      <p className="text-sm font-medium">
        {t("preference")} <FieldRequirement state="required" />
      </p>
      <div
        role="group"
        aria-label={t("choices")}
        aria-describedby={helpId}
        className="flex flex-wrap gap-2"
      >
        {[0, 1, 2, 3, 4].map((count) => (
          <ChoiceButton
            key={count}
            selected={value === count}
            disabled={disabled}
            onClick={() => onChange(count)}
          >
            {count}
          </ChoiceButton>
        ))}
      </div>
      <p id={helpId} className="muted text-xs">
        {t("zeroHelp")}
      </p>
      <p role="status" className="text-sm text-slate-700">
        {value === null
          ? (emptyLabel ?? t("unset"))
          : t("draftPreference", { count: value })}
      </p>
    </div>
  );
}
