"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import { useTranslations } from "next-intl";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { isNextRedirectError } from "~/lib/client-server-action";

import { resetPasswordAction, type ResetState } from "./actions";
import {
  NEW_PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
} from "~/lib/password-contract";

type ClientResetState = ResetState | { ok?: false; clientNetworkError: true };

export function ResetPasswordForm({ token }: { token: string }) {
  const t = useTranslations();
  const validationText = useTranslations("formValidation");
  const [state, formAction, pending] = useActionState<
    ClientResetState,
    FormData
  >(async (prevState, formData) => {
    const serverPrev: ResetState =
      prevState && "clientNetworkError" in prevState ? undefined : prevState;
    try {
      return await resetPasswordAction(serverPrev, formData);
    } catch (error) {
      if (isNextRedirectError(error)) throw error;
      return { clientNetworkError: true };
    }
  }, undefined);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const { containerRef, attempted, markAttempted } =
    useFormValidation<HTMLFormElement>();
  const passwordTooShort = password.length < NEW_PASSWORD_MIN_LENGTH;
  const confirmInvalid = !confirm || password !== confirm;

  if (state?.ok) {
    return (
      <div className="space-y-4 text-center">
        <p className="text-slate-700">{t("auth.reset.success")}</p>
        {/* Remind them which username this email signs in with (handy if they forgot it). */}
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm">
          <p className="muted">{t("auth.reset.yourUsername")}</p>
          <p className="mt-0.5 font-semibold text-slate-900">
            {state.username ?? state.email}
          </p>
        </div>
        <Link
          href="/signin?reason=password-changed"
          className="btn-primary inline-block"
        >
          {t("auth.reset.goToSignIn")}
        </Link>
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
        if (passwordTooShort || confirmInvalid) {
          event.preventDefault();
          markAttempted();
        }
      }}
      className="flex w-full flex-col gap-4"
    >
      <input type="hidden" name="token" value={token} />

      <div className="space-y-1">
        <label className="block space-y-1">
          <span className="label">{t("auth.reset.fields.newPassword")}</span>
          <input
            name="password"
            type="password"
            required
            minLength={NEW_PASSWORD_MIN_LENGTH}
            maxLength={PASSWORD_MAX_LENGTH}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            aria-invalid={attempted && passwordTooShort ? true : undefined}
            aria-describedby={
              attempted && passwordTooShort
                ? "reset-password-length reset-password-error"
                : "reset-password-length"
            }
            autoComplete="new-password"
            className="input"
          />
        </label>
        <span id="reset-password-length" className="muted block text-xs">
          {t("auth.reset.passwordLength", {
            min: NEW_PASSWORD_MIN_LENGTH,
            max: PASSWORD_MAX_LENGTH,
          })}
        </span>
        <FieldError id="reset-password-error">
          {attempted && passwordTooShort
            ? password.length === 0
              ? validationText("enterPassword")
              : validationText("passwordMinLength", {
                  min: NEW_PASSWORD_MIN_LENGTH,
                })
            : null}
        </FieldError>
      </div>

      <div>
        <label className="block space-y-1">
          <span className="label">
            {t("auth.reset.fields.confirmPassword")}
          </span>
          <input
            name="confirm"
            type="password"
            required
            minLength={NEW_PASSWORD_MIN_LENGTH}
            maxLength={PASSWORD_MAX_LENGTH}
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
            aria-invalid={attempted && confirmInvalid ? true : undefined}
            aria-describedby={
              attempted && confirmInvalid ? "reset-confirm-error" : undefined
            }
            autoComplete="new-password"
            className="input"
          />
        </label>
        <FieldError id="reset-confirm-error">
          {attempted && confirmInvalid
            ? !confirm
              ? validationText("enterPassword")
              : validationText("passwordsMustMatch")
            : null}
        </FieldError>
      </div>

      {state && "clientNetworkError" in state && state.clientNetworkError ? (
        <p role="alert" className="text-sm text-red-700">
          {t("errorRecovery.network")}
        </p>
      ) : (
        state &&
        "error" in state &&
        state.error && (
          <p role="alert" className="text-sm text-red-700">
            {state.code === "password-length"
              ? t("auth.reset.passwordLength", {
                  min: NEW_PASSWORD_MIN_LENGTH,
                  max: PASSWORD_MAX_LENGTH,
                })
              : state.code === "password-too-common"
                ? t("auth.reset.errors.passwordTooCommon")
                : state.code === "password-matches-identity"
                  ? t("auth.reset.errors.passwordMatchesIdentity")
                  : state.code === "password-policy"
                    ? t("auth.reset.errors.passwordPolicy")
                    : state.code === "mismatch"
                      ? t("auth.reset.errors.mismatch")
                      : state.code === "rate-limited"
                        ? t("auth.reset.errors.rateLimited")
                        : state.code === "invalid-link"
                          ? t("auth.reset.errors.invalidLink")
                          : state.error}
          </p>
        )
      )}

      <button
        type="submit"
        disabled={pending}
        className="btn-primary mt-1 w-full"
      >
        {pending ? t("auth.reset.saving") : t("auth.reset.submit")}
      </button>
    </form>
  );
}
