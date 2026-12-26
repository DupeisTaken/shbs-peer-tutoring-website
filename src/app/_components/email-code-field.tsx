"use client";

import type { ReactNode } from "react";
import { CodeInput } from "./ui/code-field";
import { FieldError } from "./ui/form-validation";

type EmailCodeFieldProps = {
  id?: string;
  value: string;
  onValueChange: (value: string) => void;
  /** Caller-controlled validation message; this primitive does not impose a universal format rule. */
  validationError?: ReactNode;
  /** Optional id for the inline `FieldError` slot wired into `aria-describedby`. */
  validationErrorId?: string;
  /** Optional id of an external/server error alert already rendered by the parent form. */
  externalErrorId?: string;
  /** Caller-controlled invalid state; defaults to `Boolean(validationError || externalErrorId)`. */
  invalid?: boolean;
  /** Additional `aria-describedby` ids to include alongside the built-in help and error ids. */
  describedBy?: string;
  disabled?: boolean;
  required?: boolean;
  className?: string;
};

/**
 * Narrow email-code input/label/error-wiring field primitive.
 * Form submission, fieldset ownership, CAPTCHA placement, resend, focus, and
 * format validation remain owned by each caller.
 */
export function EmailCodeField({
  id,
  value,
  onValueChange,
  validationError,
  validationErrorId,
  externalErrorId,
  invalid,
  describedBy,
  disabled,
  required = true,
  className,
}: EmailCodeFieldProps) {
  const hasValidationError = Boolean(validationError);
  const ariaInvalid =
    invalid ?? (hasValidationError || Boolean(externalErrorId));
  const ariaDescribedBy =
    [
      externalErrorId,
      hasValidationError ? validationErrorId : undefined,
      describedBy,
    ]
      .filter(Boolean)
      .join(" ") || undefined;

  return (
    <div>
      <CodeInput
        id={id}
        purpose="email"
        value={value}
        onValueChange={onValueChange}
        disabled={disabled}
        required={required}
        className={className}
        aria-invalid={ariaInvalid}
        aria-describedby={ariaDescribedBy}
      />
      {(Boolean(validationErrorId) || hasValidationError) && (
        <FieldError id={validationErrorId}>
          {hasValidationError ? validationError : null}
        </FieldError>
      )}
    </div>
  );
}
