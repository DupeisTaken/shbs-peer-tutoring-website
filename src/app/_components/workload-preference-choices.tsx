"use client";

import { useId } from "react";
import { useTranslations } from "next-intl";
import { FieldRequirement } from "./field-requirement";
import { ChoiceButton } from "./ui/button";
import { FieldError } from "./ui/form-validation";

/** A staged preference control shared with the gallery. A bounded 0–4 preference
 * is required (zero means prefer no assignments); the owning form retains all
 * save/version/authority rules. */
export function WorkloadPreferenceChoices({
  value,
  disabled = false,
  emptyLabel,
  invalid = false,
  hideHeading = false,
  errorId,
  onChange,
}: {
  value: number | null;
  disabled?: boolean;
  emptyLabel?: string;
  invalid?: boolean;
  hideHeading?: boolean;
  errorId?: string;
  onChange: (value: number) => void;
}) {
  const t = useTranslations("tutorWorkload");
  const helpId = useId();
  const fallbackErrorId = useId();
  const resolvedErrorId = errorId ?? fallbackErrorId;
  const describedBy = invalid ? `${helpId} ${resolvedErrorId}` : helpId;
  return (
    <div
      className={`space-y-3 ${invalid ? "field-group-invalid" : "field-group-surface"}`}
      data-invalid={invalid ? "true" : undefined}
    >
      {!hideHeading && (
        <p className="text-sm font-medium">
          {t("preference")} <FieldRequirement state="required" />
        </p>
      )}
      <div
        role="group"
        aria-label={t("choices")}
        aria-describedby={describedBy}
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
      {invalid ? (
        <FieldError id={resolvedErrorId} className="mt-0">
          {value === null
            ? (emptyLabel ?? t("unset"))
            : t("draftPreference", { count: value })}
        </FieldError>
      ) : (
        <p role="status" className="text-xs font-medium text-slate-600">
          {value === null
            ? (emptyLabel ?? t("unset"))
            : t("draftPreference", { count: value })}
        </p>
      )}
    </div>
  );
}
