"use client";
import { CodeInput } from "~/app/_components/ui/code-field";
import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { Button } from "~/app/_components/ui/button";
import { SignupError } from "~/app/_components/signup-error";
import { InvitationReceipt } from "../register/invitation-receipt";
import { SignupProgress } from "./signup-progress";
import {
  useSignupCaptcha,
  CaptchaError,
} from "~/app/_components/signup-captcha";

/** The application is already saved. Only mailbox verification is retried here. */
export function SurveyVerification({
  email,
  intentId,
  emailSent = true,
  focusOnMount = false,
  onEditEmail,
}: {
  email: string;
  intentId?: string;
  emailSent?: boolean;
  focusOnMount?: boolean;
  onEditEmail?: () => void;
}) {
  const survey = useTranslations("survey");
  const utils = api.useUtils();
  const [code, setCode] = useState("");
  const admitted = useRef(false);
  const captcha = useSignupCaptcha("tutee.resend", email);
  const resend = api.tutee.resendSurvey.useMutation();
  const verify = api.accountInvitation.verifySurvey.useMutation({
    onSuccess: () => {
      // Discard the old eligible snapshot so returning to the portal cannot flash
      // its shortcut while the authoritative post-confirmation read is pending.
      void utils.studentWorkflow.continuationStatus
        .reset()
        .catch(() => undefined);
    },
    onSettled: () => {
      admitted.current = false;
    },
  });
  // Verification and resend own the same challenge. One shared admission boundary
  // prevents a resend rotating the source while verification issues its receipt.
  const busy = verify.isPending || resend.isPending || captcha.pending;
  if (verify.data)
    return <InvitationReceipt invitation={verify.data} tuteeSignup />;
  // A successful resend supersedes the initial delivery failure without resubmitting answers.
  const deliveryFailed = !(resend.data?.emailSent ?? emailSent);
  return (
    <div className="mx-auto max-w-md space-y-5 text-left">
      <SignupProgress
        current={1}
        title={survey("savedTitle")}
        focusOnMount={focusOnMount}
      />
      <p className="break-words">{survey("savedBody", { email })}</p>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (admitted.current || busy) return;
          admitted.current = true;
          verify.mutate({ email, code, ...(intentId ? { intentId } : {}) });
        }}
      >
        <fieldset disabled={busy} className="space-y-4">
          <CodeInput
            purpose="email"
            value={code}
            onValueChange={setCode}
            aria-invalid={Boolean(verify.error)}
            aria-describedby={
              verify.error ? "survey-verification-error" : undefined
            }
          />
          <Button type="submit" variant="primary" className="w-full">
            {survey("verifyContinue")}
          </Button>
          <p className="text-sm text-slate-600">{survey("mailboxHelp")}</p>
          {deliveryFailed && (
            <p
              role="alert"
              className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900"
            >
              {survey("mailFailed")}
            </p>
          )}
          <Button
            variant="secondary"
            className="w-full"
            onClick={() => {
              if (busy || admitted.current) return;
              admitted.current = true;
              void captcha
                .run((captchaGrant) =>
                  resend.mutateAsync({
                    email,
                    captchaGrant,
                    ...(intentId ? { intentId } : {}),
                  }),
                )
                .finally(() => {
                  admitted.current = false;
                });
            }}
          >
            {survey("resend")}
          </Button>
          {onEditEmail && (
            <div className="space-y-1.5 border-t border-slate-100 pt-3">
              <Button
                type="button"
                variant="secondary"
                className="w-full"
                disabled={busy}
                onClick={() => {
                  if (busy || admitted.current) return;
                  onEditEmail();
                }}
              >
                {survey("wrongEmailAction")}
              </Button>
              <p className="muted text-xs">{survey("wrongEmailNotice")}</p>
            </div>
          )}
        </fieldset>
        {captcha.panel}
        {verify.error && (
          <p
            role="alert"
            id="survey-verification-error"
            className="text-sm text-red-700"
          >
            <SignupError error={verify.error} />
          </p>
        )}
      </form>
      {resend.data?.emailSent && (
        <p role="status" className="muted text-sm">
          {survey("resent")}
        </p>
      )}
      {intentId && (verify.error ?? resend.error) && (
        <p className="text-sm text-slate-600">
          {survey("verificationRecovery")}
        </p>
      )}
      <p className="muted text-sm">{survey("priority")}</p>
      {resend.error && (
        <p role="alert" className="text-sm text-red-700">
          <CaptchaError error={resend.error} />
        </p>
      )}
    </div>
  );
}
