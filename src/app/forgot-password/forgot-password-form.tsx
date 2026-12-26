"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import { useTranslations } from "next-intl";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";

import { forgotPasswordAction } from "./actions";

export function ForgotPasswordForm({
  emailAvailable = true,
  signedIn = false,
}: {
  emailAvailable?: boolean;
  signedIn?: boolean;
}) {
  const t = useTranslations();
  const validationText = useTranslations("formValidation");
  const [state, formAction, pending] = useActionState(forgotPasswordAction, undefined);
  const [identifierMissing, setIdentifierMissing] = useState(false);
  const { containerRef, attempted, markAttempted } =
    useFormValidation<HTMLFormElement>();
  const identifierInvalid = attempted && identifierMissing;

  if (state?.sent) {
    return (
      <div className="space-y-4 text-center">
        <p className="text-slate-700">{t("auth.forgot.sent")}</p>
        {!emailAvailable && (
          <p className="muted text-xs">{t("auth.forgot.sentEmailNote")}</p>
        )}
        {!signedIn && (
          <Link href="/signin" className="link">
            {t("auth.forgot.backToSignIn")}
          </Link>
        )}
      </div>
    );
  }

  return (
    <form
      ref={containerRef}
      noValidate
      action={formAction}
      onSubmit={(event) => {
        if (pending) {
          event.preventDefault();
          return;
        }
        const raw = new FormData(event.currentTarget).get("identifier");
        const missing = !(typeof raw === "string" ? raw : "").trim();
        setIdentifierMissing(missing);
        if (missing) {
          event.preventDefault();
          markAttempted();
        }
      }}
      className="flex w-full flex-col gap-4"
    >
      <div>
        <label className="block space-y-1">
          <span className="label">{t("auth.forgot.fields.identifier")}</span>
          <input
            name="identifier"
            type="text"
            required
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            onInput={(event) => {
              if (identifierMissing && event.currentTarget.value.trim()) {
                setIdentifierMissing(false);
              }
            }}
            aria-invalid={identifierInvalid ? true : undefined}
            aria-describedby={
              identifierInvalid ? "forgot-identifier-error" : undefined
            }
            className="input"
          />
        </label>
        <FieldError id="forgot-identifier-error">
          {identifierInvalid ? validationText("requiredField") : null}
        </FieldError>
      </div>

      <button type="submit" disabled={pending} className="btn-primary mt-1 w-full">
        {pending ? t("auth.forgot.sending") : t("auth.forgot.submit")}
      </button>
      {state?.unavailable && (
        <p role="alert" className="text-sm text-red-700">
          {t("auth.forgot.unavailable")}
        </p>
      )}
    </form>
  );
}
