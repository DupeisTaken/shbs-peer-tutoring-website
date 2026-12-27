"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import { useTranslations } from "next-intl";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { isNextRedirectError } from "~/lib/client-server-action";

import { forgotPasswordAction, type ForgotPasswordState } from "./actions";

type ClientForgotPasswordState =
  | (ForgotPasswordState & {
      clientNetworkError?: false;
      identifier?: string;
    })
  | {
      sent: false;
      unavailable?: false;
      clientNetworkError: true;
      identifier?: string;
    };

export function ForgotPasswordForm({
  emailAvailable = true,
  signedIn = false,
}: {
  emailAvailable?: boolean;
  signedIn?: boolean;
}) {
  const t = useTranslations();
  const validationText = useTranslations("formValidation");
  const [state, formAction, pending] = useActionState<
    ClientForgotPasswordState | undefined,
    FormData
  >(async (prevState, formData) => {
    const raw = formData.get("identifier");
    const identifier = typeof raw === "string" ? raw : prevState?.identifier;
    const serverPrev: ForgotPasswordState | undefined = prevState
      ? {
          sent: prevState.sent,
          ...(prevState.unavailable ? { unavailable: true } : {}),
        }
      : undefined;
    try {
      const result = await forgotPasswordAction(serverPrev, formData);
      return result ? { ...result, identifier } : undefined;
    } catch (error) {
      if (isNextRedirectError(error)) throw error;
      return { sent: false, clientNetworkError: true, identifier };
    }
  }, undefined);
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
            defaultValue={state?.identifier ?? ""}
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
      {state?.clientNetworkError ? (
        <p role="alert" className="text-sm text-red-700">
          {t("errorRecovery.network")}
        </p>
      ) : (
        state?.unavailable && (
          <p role="alert" className="text-sm text-red-700">
            {t("auth.forgot.unavailable")}
          </p>
        )
      )}
    </form>
  );
}
