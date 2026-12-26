"use client";

import { useId, useState, type ComponentProps } from "react";
import { useTranslations } from "next-intl";
import {
  EMAIL_CODE_PATTERN,
  normalizeRegCodeDraft,
} from "~/lib/registration-code";
import { FieldRequirement } from "../field-requirement";

type CodePurpose = "invitation" | "email";
type CodeInputProps = Omit<
  ComponentProps<"input">,
  "value" | "defaultValue" | "onChange" | "type" | "size"
> & {
  purpose: CodePurpose;
  value?: string;
  onValueChange?: (value: string) => void;
};

/** Keep the legacy single text box. Purpose scopes its surface, border,
 * placeholder and ink tokens; one native editor preserves selection, paste and
 * autofill. Compatibility limits deliberately accept complete outstanding codes. */
export function CodeInput({
  purpose,
  value,
  onValueChange,
  id,
  required = true,
  className = "",
  ...props
}: CodeInputProps) {
  const t = useTranslations("codes");
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const [draft, setDraft] = useState("");
  const [textKeyboard, setTextKeyboard] = useState(false);
  const code = value ?? draft;
  const keyboard =
    purpose === "invitation" || textKeyboard || /[A-Z]/i.test(code)
      ? "text"
      : "numeric";
  const positions = purpose === "invitation" ? 5 : 6;
  const update = (raw: string) => {
    // Do not reinterpret digit 1 while a partially typed legacy code grows.
    const next = normalizeRegCodeDraft(raw, true);
    setDraft(next);
    onValueChange?.(next);
  };
  return (
    <div
      className={`code-field min-w-0 ${className}`}
      data-code-purpose={purpose}
    >
      <label className="label" htmlFor={inputId}>
        {t(`${purpose}Label`)}
        {required && <FieldRequirement state="required" />}
      </label>
      <input
        {...props}
        id={inputId}
        dir="ltr"
        className={`input code-native w-full text-center uppercase ${
          code.length > 5
            ? "text-lg tracking-[0.15em]"
            : "text-2xl tracking-[0.4em]"
        }`}
        type="text"
        inputMode={keyboard}
        autoComplete="one-time-code"
        autoCapitalize="characters"
        spellCheck={false}
        required={required}
        placeholder={"X".repeat(positions)}
        minLength={purpose === "invitation" ? 5 : 4}
        pattern={
          purpose === "email"
            ? EMAIL_CODE_PATTERN
            : "(?:[0-9A-Z]{5}|[0-9A-F]{12})"
        }
        maxLength={30}
        value={code}
        aria-describedby={[`${inputId}-help`, props["aria-describedby"]]
          .filter(Boolean)
          .join(" ")}
        onChange={(event) => update(event.target.value)}
        onPaste={(event) => {
          // Full-code paste may contain spaces/hyphens; never let maxlength
          // remove the last digit before normalization.
          event.preventDefault();
          const input = event.currentTarget;
          update(
            code.slice(0, input.selectionStart ?? 0) +
              event.clipboardData.getData("text") +
              code.slice(input.selectionEnd ?? code.length),
          );
        }}
      />
      <div className="mt-1.5 flex items-center justify-between gap-2">
        <p id={`${inputId}-help`} className="text-xs text-slate-600">
          {t(`${purpose}Help`)}
        </p>
        {purpose === "email" && (
          <button
            type="button"
            className="link control-compact inline-flex shrink-0 items-center text-xs font-medium"
            aria-label={t(
              keyboard === "text" ? "numericKeyboard" : "lettersKeyboard",
            )}
            onClick={() => setTextKeyboard((current) => !current)}
          >
            {keyboard === "text" ? "0–9" : "A–Z"}
          </button>
        )}
      </div>
    </div>
  );
}

/** Keep copy/export text intact, including leading zeros and issued legacy codes.
 * Labels need normal-text contrast against both purpose backgrounds. */
export function CodeDisplay({
  code,
  purpose = "invitation",
  className = "",
}: {
  code: string;
  purpose?: CodePurpose;
  className?: string;
}) {
  const t = useTranslations("codes");
  return (
    <div className={`code-display ${className}`} data-code-purpose={purpose}>
      <p className="code-label mb-2 text-sm">{t(`${purpose}Label`)}</p>
      <p
        dir="ltr"
        translate="no"
        className="code-ink text-2xl font-semibold tracking-[0.4em] break-all"
      >
        {code}
      </p>
    </div>
  );
}
