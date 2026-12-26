"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { EmailCodeField } from "~/app/_components/email-code-field";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { Button } from "~/app/_components/ui/button";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { FormActions } from "~/app/_components/ui/patterns";
import { isValidEmailAddress } from "~/lib/email-validation";

export function InvitationCodeEntryPanel({
  email,
  onEmailChange,
  code,
  onCodeChange,
  busy,
  hasError,
  onVerify,
  onBack,
}: {
  email: string;
  onEmailChange: (value: string) => void;
  code: string;
  onCodeChange: (value: string) => void;
  busy: boolean;
  hasError: boolean;
  onVerify: (email: string, code: string) => void;
  onBack?: () => void;
}) {
  const t = useTranslations("accountInvitation");
  const validationText = useTranslations("formValidation");
  const { containerRef, attempted, markAttempted } =
    useFormValidation<HTMLFormElement>();
  const verifyEmailInvalid = !isValidEmailAddress(email);
  const verifyCodeInvalid = !code.trim();

  return (
    <form
      ref={containerRef}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        if (verifyEmailInvalid || verifyCodeInvalid) {
          markAttempted();
          return;
        }
        onVerify(email.trim(), code);
      }}
    >
      <fieldset disabled={busy} aria-busy={busy} className="min-w-0 space-y-4">
        <p className="muted text-sm">{t("codeHelp")}</p>
        <div>
          <label className="block">
            <span className="label">
              {t("email")}
              <FieldRequirement state="required" />
            </span>
            <input
              className="input"
              type="email"
              autoComplete="email"
              spellCheck={false}
              required
              maxLength={254}
              aria-invalid={attempted && verifyEmailInvalid ? true : undefined}
              aria-describedby={
                attempted && verifyEmailInvalid
                  ? "invitation-verify-email-error"
                  : undefined
              }
              value={email}
              onChange={(event) => onEmailChange(event.target.value)}
            />
          </label>
          <FieldError id="invitation-verify-email-error">
            {attempted && verifyEmailInvalid
              ? validationText("enterValidEmail")
              : null}
          </FieldError>
        </div>
        <EmailCodeField
          value={code}
          onValueChange={onCodeChange}
          invalid={hasError || (attempted && verifyCodeInvalid)}
          externalErrorId={
            hasError ? "invitation-redemption-error" : undefined
          }
          validationErrorId="invitation-verify-code-error"
          validationError={
            attempted && verifyCodeInvalid
              ? validationText("enterCode")
              : undefined
          }
        />
        <FormActions>
          <Button type="submit">{t("verify")}</Button>
          {onBack ? (
            <Button variant="secondary" onClick={onBack}>
              {t("back")}
            </Button>
          ) : (
            <Link className="link" href="/register">
              {t("back")}
            </Link>
          )}
        </FormActions>
      </fieldset>
    </form>
  );
}
