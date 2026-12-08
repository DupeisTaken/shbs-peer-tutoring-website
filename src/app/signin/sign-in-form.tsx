"use client";
import { CodeInput } from "~/app/_components/ui/code-field";
import { StatusToast } from "~/app/_components/ui/top-toast";

import { useActionState, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { isEmailCodeFormat } from "~/lib/registration-code";

import { signInAction } from "./actions";

export function SignInForm({ callbackUrl = "/" }: { callbackUrl?: string }) {
  const t = useTranslations("auth");
  const [state, formAction, pending] = useActionState(signInAction, {
    step: "password",
  });
  const [codeValid, setCodeValid] = useState(false);

  const stateCooldown =
    state.step === "code" ? (state.resendCooldownSeconds ?? 0) : 0;
  const stateResendKey =
    state.step === "code"
      ? `${state.resendToken ?? ""}:${stateCooldown}`
      : "";
  const [cooldownState, setCooldownState] = useState({
    key: stateResendKey,
    seconds: stateCooldown,
  });
  if (cooldownState.key !== stateResendKey) {
    setCooldownState({ key: stateResendKey, seconds: stateCooldown });
  }
  const cooldownSeconds = cooldownState.seconds;
  const cooldownActive = cooldownSeconds > 0;

  useEffect(() => {
    if (!cooldownActive) return;
    const timer = setInterval(() => {
      setCooldownState((prev) =>
        prev.seconds > 1
          ? { ...prev, seconds: prev.seconds - 1 }
          : { ...prev, seconds: 0 },
      );
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldownActive]);

  if (state.step === "code") {
    const resendsExhausted = state.resendsRemaining === 0;
    return (
      <div className="flex w-full flex-col gap-4">
        <form action={formAction} className="flex w-full flex-col gap-4">
          <input type="hidden" name="step" value="code" />
          <input type="hidden" name="callbackUrl" value={callbackUrl} />

          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-slate-900">
              {t("twoFactor.title")}
            </h2>
            <p className="muted text-sm">
              {t("twoFactor.sent", { email: state.email })}
            </p>
          </div>

          <CodeInput
            purpose="email"
            name="code"
            disabled={pending}
            aria-invalid={Boolean(state.error)}
            aria-describedby={state.error ? "signin-code-error" : undefined}
            onValueChange={(code) => setCodeValid(isEmailCodeFormat(code))}
          />

          {state.notice && (
            <StatusToast tone="success" announcement="status">
              {state.notice}
            </StatusToast>
          )}

          {state.error && (
            <StatusToast
              id="signin-code-error"
              tone="error"
              announcement="alert"
            >
              {state.error}
            </StatusToast>
          )}

          <button
            type="submit"
            disabled={pending || !codeValid}
            className="btn-primary mt-1 w-full"
          >
            {pending ? t("twoFactor.verifying") : t("twoFactor.verify")}
          </button>
        </form>

        <form action={formAction} className="w-full">
          <input type="hidden" name="step" value="resend" />
          <input type="hidden" name="callbackUrl" value={callbackUrl} />
          <button
            type="submit"
            disabled={pending || cooldownSeconds > 0 || resendsExhausted}
            className="btn-secondary w-full"
          >
            {cooldownSeconds > 0
              ? t("twoFactor.resendCooldown", { seconds: cooldownSeconds })
              : t("twoFactor.resend")}
          </button>
        </form>

        <a
          href={`/signin?callbackUrl=${encodeURIComponent(callbackUrl)}`}
          className="link text-center text-sm"
        >
          {t("twoFactor.differentAccount")}
        </a>
      </div>
    );
  }

  return (
    <form action={formAction} className="flex w-full flex-col gap-4">
      <input type="hidden" name="step" value="password" />
      <input type="hidden" name="callbackUrl" value={callbackUrl} />
      <label className="space-y-1">
        <span className="label">{t("identifier")}</span>
        <input
          name="identifier"
          type="text"
          required
          autoComplete="username"
          className="input"
        />
      </label>

      <label className="space-y-1">
        <span className="label">{t("password")}</span>
        <input
          name="password"
          type="password"
          required
          autoComplete="current-password"
          className="input"
        />
      </label>

      {state.error && (
        <p role="alert" className="text-sm text-red-700">
          {state.error}
        </p>
      )}

      <button
        type="submit"
        disabled={pending}
        className="btn-primary mt-1 w-full"
      >
        {pending ? t("signingIn") : t("signIn")}
      </button>
    </form>
  );
}
