"use client";

import type { RefObject } from "react";
import { useTranslations } from "next-intl";
import { EmailCodeField } from "~/app/_components/email-code-field";
import { Button } from "~/app/_components/ui/button";
import { FormActions } from "~/app/_components/ui/patterns";

/**
 * Crew mailbox-verification panel. Owns only the code fieldset and action bar;
 * CAPTCHA stays mounted outside disabled fieldsets in `crew-signup-form.tsx`.
 */
export function CrewVerifyPanel({
  formRef,
  challengeEmail,
  code,
  onCodeChange,
  busy,
  hasError,
  codeAttempted,
  codeInvalid,
  onSubmit,
  onResend,
  onEditDetails,
}: {
  formRef: RefObject<HTMLFormElement | null>;
  challengeEmail: string;
  code: string;
  onCodeChange: (value: string) => void;
  busy: boolean;
  hasError: boolean;
  codeAttempted: boolean;
  codeInvalid: boolean;
  onSubmit: () => void;
  onResend: () => void;
  onEditDetails: () => void;
}) {
  const t = useTranslations("public.crewSignup");
  const validationText = useTranslations("formValidation");

  return (
    <form
      ref={formRef}
      noValidate
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      {/* Long mailbox addresses remain complete and wrap at enlarged text sizes. */}
      <p className="muted min-w-0 [overflow-wrap:anywhere]">
        {t("sent", { email: challengeEmail })}
      </p>
      <p className="muted text-sm">{t("verifyHint")}</p>
      {/* EmailCodeField supplies the visible label; this fieldset owns pending protection only. */}
      <fieldset disabled={busy} aria-busy={busy} className="min-w-0">
        <EmailCodeField
          id="crew-code"
          value={code}
          onValueChange={onCodeChange}
          invalid={hasError || (codeAttempted && codeInvalid)}
          externalErrorId={hasError ? "crew-verification-error" : undefined}
          validationErrorId="crew-code-validation-error"
          validationError={
            codeAttempted && codeInvalid
              ? validationText("enterCode")
              : undefined
          }
        />
      </fieldset>
      <FormActions>
        <Button type="submit" variant="primary" disabled={busy}>
          {t("verify")}
        </Button>
        <Button type="button" disabled={busy} onClick={onResend}>
          {t("resend")}
        </Button>
        <Button type="button" disabled={busy} onClick={onEditDetails}>
          {t("editDetails")}
        </Button>
      </FormActions>
    </form>
  );
}
