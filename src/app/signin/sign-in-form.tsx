"use client";
import { CodeInput } from "~/app/_components/ui/code-field";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { StatusToast } from "~/app/_components/ui/top-toast";

import { useActionState, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { isNextRedirectError } from "~/lib/client-server-action";
import { isEmailCodeFormat } from "~/lib/registration-code";

import { signInAction, type SignInState } from "./actions";

const SAFE_URL_FRAGMENT_RE = /^#[A-Za-z0-9._~:@!$&'()*+,;=-]+$/;

type ClientSignInState = SignInState & {
  clientNetworkError?: boolean;
  identifier?: string;
};

function resolveEffectiveCallbackUrl(callbackUrl: string): string {
  if (
    callbackUrl === "/" ||
    callbackUrl.includes("#") ||
    typeof window === "undefined"
  ) {
    return callbackUrl;
  }
  const hash = window.location.hash;
  return SAFE_URL_FRAGMENT_RE.test(hash) ? `${callbackUrl}${hash}` : callbackUrl;
}

export function SignInForm({ callbackUrl = "/" }: { callbackUrl?: string }) {
  const t = useTranslations("auth");
  const validationText = useTranslations("formValidation");
  const errorRecovery = useTranslations("errorRecovery");
  const [clientFragment, setClientFragment] = useState("");
  useEffect(() => {
    const syncHash = () => {
      const hash = window.location.hash;
      setClientFragment(SAFE_URL_FRAGMENT_RE.test(hash) ? hash : "");
    };
    syncHash();
    window.addEventListener("hashchange", syncHash);
    return () => window.removeEventListener("hashchange", syncHash);
  }, []);
  const effectiveCallbackUrl =
    callbackUrl !== "/" && !callbackUrl.includes("#") && clientFragment
      ? `${callbackUrl}${clientFragment}`
      : callbackUrl;

  const [state, formAction, pending] = useActionState<
    ClientSignInState,
    FormData
  >(
    async (prevState, formData) => {
      const rawCallback = formData.get("callbackUrl");
      if (typeof rawCallback === "string") {
        const resolved = resolveEffectiveCallbackUrl(rawCallback);
        if (resolved !== rawCallback) {
          formData.set("callbackUrl", resolved);
        }
      }
      const rawIdentifier = formData.get("identifier");
      const submittedIdentifier =
        typeof rawIdentifier === "string"
          ? rawIdentifier
          : prevState.identifier;
      const serverPrevState: SignInState =
        prevState.step === "code"
          ? {
              step: "code",
              email: prevState.email,
              errorKey: prevState.errorKey,
              noticeKey: prevState.noticeKey,
              resendsRemaining: prevState.resendsRemaining,
              resendCooldownSeconds: prevState.resendCooldownSeconds,
              resendToken: prevState.resendToken,
            }
          : {
              step: "password",
              errorKey: prevState.errorKey,
            };
      try {
        const result = await signInAction(serverPrevState, formData);
        return {
          ...result,
          identifier: submittedIdentifier,
        };
      } catch (error) {
        if (isNextRedirectError(error)) throw error;
        if (prevState.step === "code") {
          return {
            ...prevState,
            errorKey: undefined,
            noticeKey: undefined,
            clientNetworkError: true,
          };
        }
        return {
          step: "password",
          clientNetworkError: true,
          identifier: submittedIdentifier,
        };
      }
    },
    { step: "password" },
  );
  const [missingFields, setMissingFields] = useState({
    identifier: false,
    password: false,
  });
  const [code, setCode] = useState("");
  const codeValid = isEmailCodeFormat(code);
  const {
    containerRef: passwordFormRef,
    attempted: passwordAttempted,
    markAttempted: markPasswordAttempted,
  } = useFormValidation<HTMLFormElement>();
  const {
    containerRef: codeFormRef,
    attempted: codeAttempted,
    markAttempted: markCodeAttempted,
  } = useFormValidation<HTMLFormElement>();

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

  const errorMessage = state.clientNetworkError
    ? errorRecovery("network")
    : state.errorKey
      ? t(state.errorKey)
      : undefined;
  const noticeMessage =
    state.step === "code" && state.noticeKey ? t(state.noticeKey) : undefined;

  if (state.step === "code") {
    const resendsExhausted = state.resendsRemaining === 0;
    const showCodeValidation = codeAttempted && !codeValid;
    return (
      <div className="flex w-full flex-col gap-4">
        <form
          ref={codeFormRef}
          noValidate
          action={formAction}
          onSubmit={(event) => {
            if (pending) {
              event.preventDefault();
              return;
            }
            if (!codeValid) {
              event.preventDefault();
              markCodeAttempted();
            }
          }}
          className="flex w-full flex-col gap-4"
        >
          <input type="hidden" name="step" value="code" />
          <input type="hidden" name="callbackUrl" value={effectiveCallbackUrl} />

          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-slate-900">
              {t("twoFactor.title")}
            </h2>
            <p className="muted text-sm">
              {t("twoFactor.sent", { email: state.email })}
            </p>
          </div>

          <div>
            <CodeInput
              purpose="email"
              name="code"
              value={code}
              disabled={pending}
              aria-invalid={Boolean(errorMessage) || showCodeValidation}
              aria-describedby={
                [
                  errorMessage ? "signin-code-error" : null,
                  showCodeValidation ? "signin-code-validation-error" : null,
                ]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
              onValueChange={setCode}
            />
            <FieldError id="signin-code-validation-error">
              {showCodeValidation ? validationText("enterCode") : null}
            </FieldError>
          </div>

          {noticeMessage && (
            <StatusToast tone="success" announcement="status">
              {noticeMessage}
            </StatusToast>
          )}

          {errorMessage && (
            <StatusToast
              id="signin-code-error"
              tone="error"
              announcement="alert"
            >
              {errorMessage}
            </StatusToast>
          )}

          <button
            type="submit"
            disabled={pending}
            className="btn-primary mt-1 w-full"
          >
            {pending ? t("twoFactor.verifying") : t("twoFactor.verify")}
          </button>
        </form>

        <form
          action={formAction}
          onSubmit={(event) => {
            if (pending || cooldownSeconds > 0 || resendsExhausted) {
              event.preventDefault();
            }
          }}
          className="w-full"
        >
          <input type="hidden" name="step" value="resend" />
          <input type="hidden" name="callbackUrl" value={effectiveCallbackUrl} />
          <button
            type="submit"
            disabled={pending || cooldownSeconds > 0 || resendsExhausted}
            className="btn-secondary w-full"
          >
            {cooldownSeconds > 0 ? (
              <span role="timer" aria-live="off" className="tabular-nums">
                {t("twoFactor.resendCooldown", { seconds: cooldownSeconds })}
              </span>
            ) : (
              t("twoFactor.resend")
            )}
          </button>
        </form>

        <a
          href={`/signin?callbackUrl=${encodeURIComponent(effectiveCallbackUrl)}`}
          className="link text-center text-sm"
        >
          {t("twoFactor.differentAccount")}
        </a>
      </div>
    );
  }

  const identifierInvalid = passwordAttempted && missingFields.identifier;
  const passwordInvalid = passwordAttempted && missingFields.password;

  return (
    <form
      ref={passwordFormRef}
      noValidate
      action={formAction}
      onSubmit={(event) => {
        if (pending) {
          event.preventDefault();
          return;
        }
        // Read live DOM values so browser autofill without synthetic onChange submits cleanly.
        const formData = new FormData(event.currentTarget);
        const rawIdentifier = formData.get("identifier");
        const rawPassword = formData.get("password");
        const identifierMissing = !(
          typeof rawIdentifier === "string" ? rawIdentifier : ""
        ).trim();
        const passwordMissing = !(
          typeof rawPassword === "string" ? rawPassword : ""
        );
        setMissingFields({
          identifier: identifierMissing,
          password: passwordMissing,
        });
        if (identifierMissing || passwordMissing) {
          event.preventDefault();
          markPasswordAttempted();
        }
      }}
      className="flex w-full flex-col gap-4"
    >
      <input type="hidden" name="step" value="password" />
      <input type="hidden" name="callbackUrl" value={effectiveCallbackUrl} />
      <div>
        <label htmlFor="signin-identifier" className="label">
          {t("identifier")}
        </label>
        <input
          id="signin-identifier"
          name="identifier"
          type="text"
          defaultValue={state.identifier ?? ""}
          required
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          onInput={(event) => {
            if (missingFields.identifier && event.currentTarget.value.trim()) {
              setMissingFields((prev) => ({ ...prev, identifier: false }));
            }
          }}
          aria-invalid={identifierInvalid ? true : undefined}
          aria-describedby={
            identifierInvalid ? "signin-identifier-error" : undefined
          }
          className="input"
        />
        <FieldError id="signin-identifier-error">
          {identifierInvalid ? validationText("requiredField") : null}
        </FieldError>
      </div>

      <div>
        <label htmlFor="signin-password" className="label">
          {t("password")}
        </label>
        <input
          id="signin-password"
          name="password"
          type="password"
          required
          autoComplete="current-password"
          onInput={(event) => {
            if (missingFields.password && event.currentTarget.value) {
              setMissingFields((prev) => ({ ...prev, password: false }));
            }
          }}
          aria-invalid={passwordInvalid ? true : undefined}
          aria-describedby={
            passwordInvalid ? "signin-password-error" : undefined
          }
          className="input"
        />
        <FieldError id="signin-password-error">
          {passwordInvalid ? validationText("enterPassword") : null}
        </FieldError>
      </div>

      {errorMessage && (
        <p role="alert" className="text-sm text-red-700">
          {errorMessage}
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
