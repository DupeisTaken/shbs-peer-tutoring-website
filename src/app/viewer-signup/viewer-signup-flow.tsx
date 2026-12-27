"use client";
import { isEmailCodeFormat } from "~/lib/registration-code";
import { isValidEmailAddress } from "~/lib/email-validation";
import { CodeInput } from "~/app/_components/ui/code-field";
import {
  ConfiguredPersonNameFields as PersonNameFields,
  hasPersonNameErrors,
  useNameFieldPresentation,
} from "~/app/_components/person-name-fields";
import { nameDraft, fullPersonName } from "~/lib/person-name";

import { SignupError } from "~/app/_components/signup-error";
import {
  useSignupCaptcha,
  CaptchaError,
} from "~/app/_components/signup-captcha";

import { FieldRequirement } from "~/app/_components/field-requirement";

import Link from "next/link";
import { useRef, useState, useTransition } from "react";
import { Button } from "~/app/_components/ui/button";
import { FormActions, InlineNotice } from "~/app/_components/ui/patterns";
import { StatusToast } from "~/app/_components/ui/top-toast";
import {
  broadcastSessionInvalidated,
  clearLocalSignOutInProgress,
  isNextRedirectError,
  markLocalSignOutInProgress,
} from "~/lib/client-server-action";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { RegistrationProgress } from "~/app/_components/registration-progress";
import {
  InvitationReceipt,
  type InvitationReceiptData,
} from "../register/invitation-receipt";
import { useTranslations } from "next-intl";
import { signOutToSignupPath } from "~/app/_actions/auth";

import { ProfilePolicyHint } from "~/app/_components/profile-policy";
import { api } from "~/trpc/react";

type Step = "details" | "code";

type SignedInViewerSummary = {
  name: string;
  email: string;
  workspaceHref: string;
};

function SignedInViewerNotice({
  account,
}: {
  account?: SignedInViewerSummary | null;
}) {
  const t = useTranslations("public.signedInSignup");
  const errorRecovery = useTranslations("errorRecovery");
  const [signingOut, startSignOut] = useTransition();
  const [signOutFailed, setSignOutFailed] = useState(false);
  const signOutSubmittingRef = useRef(false);
  return (
    <div className="space-y-4">
      <InlineNotice tone="info" announcement="status">
        <p className="min-w-0 [overflow-wrap:anywhere]">
          {account
            ? t("viewerAlreadySignedIn", {
                name: account.name,
                email: account.email,
              })
            : t("viewerAlreadySignedInGeneric")}
        </p>
      </InlineNotice>
      <FormActions>
        <Link href={account?.workspaceHref ?? "/"} className="btn-primary">
          {t("openWorkspace")}
        </Link>
        <Button
          type="button"
          variant="secondary"
          disabled={signingOut}
          onClick={() => {
            if (signOutSubmittingRef.current || signingOut) return;
            signOutSubmittingRef.current = true;
            setSignOutFailed(false);
            startSignOut(async () => {
              markLocalSignOutInProgress();
              try {
                await signOutToSignupPath("/viewer-signup");
                broadcastSessionInvalidated();
              } catch (error) {
                if (isNextRedirectError(error)) {
                  broadcastSessionInvalidated();
                  throw error;
                }
                clearLocalSignOutInProgress("failed");
                setSignOutFailed(true);
              } finally {
                signOutSubmittingRef.current = false;
              }
            });
          }}
        >
          {signingOut ? t("signingOut") : t("switchAccountViewer")}
        </Button>
      </FormActions>
      {signOutFailed && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => setSignOutFailed(false)}
        >
          {errorRecovery("network")}
        </StatusToast>
      )}
    </div>
  );
}

/**
 * Public identity request and mailbox verification. A separate recipient invitation then
 * enters the shared account flow; an established account receives sign-in only.
 */
export function ViewerSignupFlow({
  signedIn = false,
  signedInAccount = null,
}: {
  signedIn?: boolean;
  signedInAccount?: SignedInViewerSummary | null;
}) {
  if (signedIn || signedInAccount) {
    return <SignedInViewerNotice account={signedInAccount} />;
  }
  return <PublicViewerSignupFlow />;
}

function PublicViewerSignupFlow() {
  const t = useTranslations();
  const flow = useTranslations("registrationFlow");
  const validationText = useTranslations("formValidation");
  const {
    containerRef: detailsFormRef,
    attempted: detailsAttempted,
    markAttempted: markDetailsAttempted,
    resetValidation: resetDetailsValidation,
  } = useFormValidation<HTMLFormElement>();
  const {
    containerRef: codeFormRef,
    attempted: codeAttempted,
    markAttempted: markCodeAttempted,
    resetValidation: resetCodeValidation,
  } = useFormValidation<HTMLFormElement>();
  const [step, setStep] = useState<Step>("details");

  const [names, setNames] = useState(() => nameDraft());
  const {
    ready: namePolicyReady,
    states: nameFieldStates,
    hasLatinFields,
    observe: observeNamePolicy,
  } = useNameFieldPresentation();
  const name = fullPersonName(names);
  const [affiliation, setAffiliation] = useState("");
  const [email, setEmail] = useState("");
  const captcha = useSignupCaptcha("viewer.start", email);
  const [code, setCode] = useState("");
  const [invitationId, setInvitationId] = useState("");
  const [receipt, setReceipt] = useState<InvitationReceiptData | null>(null);
  const sending = useRef(false);
  const verifying = useRef(false);

  const start = api.viewer.start.useMutation({
    onSuccess: () => {
      setInvitationId("");
      setReceipt(null);
      setCode("");
      verify.reset();
      resetCodeValidation();
      setStep("code");
    },
    onSettled: () => {
      sending.current = false;
    },
  });
  const verify = api.viewer.verify.useMutation({
    onSuccess: (data) => {
      setInvitationId(data.invitationId);
      setReceipt(data);
    },
    onSettled: () => {
      verifying.current = false;
    },
  });

  const namesInvalid = hasPersonNameErrors(names, nameFieldStates);
  const affiliationInvalid = affiliation.trim().length === 0;
  const emailInvalid = !isValidEmailAddress(email);
  const detailsValid =
    namePolicyReady && !namesInvalid && !affiliationInvalid && !emailInvalid;
  const codeInvalid = !isEmailCodeFormat(code);

  const busy = start.isPending || verify.isPending || captcha.pending;
  const steps: Step[] = ["details", "code"];
  const titles = [flow("identityTitle"), flow("verifyTitle")];
  function returnTo(next: Step) {
    if (busy || sending.current || verifying.current) return;
    // Details are restaged through viewer.start; a proof for the old identity
    // cannot authorize completion after editing.
    setInvitationId("");
    setReceipt(null);
    setCode("");
    start.reset();
    verify.reset();
    resetDetailsValidation();
    resetCodeValidation();
    setStep(next);
  }
  function sendIdentityCode() {
    if (busy || !namePolicyReady || sending.current) return;
    if (!detailsValid) {
      markDetailsAttempted();
      return;
    }
    sending.current = true;
    let pendingRun: Promise<unknown>;
    try {
      pendingRun = Promise.resolve(
        captcha.run((captchaGrant) =>
          start.mutateAsync({
            ...names,
            name: name.trim(),
            affiliation: affiliation.trim(),
            email: email.trim(),
            captchaGrant,
          }),
        ),
      );
    } catch (error) {
      sending.current = false;
      throw error;
    }
    void pendingRun
      .catch(() => undefined)
      .finally(() => {
        sending.current = false;
      });
  }

  if (invitationId && receipt)
    return <InvitationReceipt invitation={receipt} />;
  return (
    <div className="space-y-5">
      <fieldset
        disabled={busy}
        aria-busy={busy}
        aria-label={flow("progressTitle")}
        className="min-w-0 space-y-5"
      >
        <RegistrationProgress
          steps={titles}
          current={steps.indexOf(step)}
          title={titles[steps.indexOf(step)]!}
          busy={busy}
        />
        {/* Step 1 — identity + email */}
        {step === "details" && (
          <form
            ref={detailsFormRef}
            noValidate
            className="space-y-5"
            onSubmit={(e) => {
              e.preventDefault();
              sendIdentityCode();
            }}
          >
            <PersonNameFields
              onPolicyAvailabilityChange={observeNamePolicy}
              accountType="VIEWER"
              value={names}
              onChange={setNames}
              showValidation={detailsAttempted}
            />
            {hasLatinFields && <ProfilePolicyHint />}
            <div>
              <label className="label" htmlFor="obs-aff">
                {t("public.viewerSignup.fields.affiliation")}
                <FieldRequirement state="required" />
              </label>
              <input
                id="obs-aff"
                required
                maxLength={200}
                value={affiliation}
                onChange={(e) => setAffiliation(e.target.value)}
                aria-invalid={
                  detailsAttempted && affiliationInvalid ? true : undefined
                }
                aria-describedby={
                  detailsAttempted && affiliationInvalid
                    ? "obs-aff-hint obs-aff-error"
                    : "obs-aff-hint"
                }
                className="input w-full"
              />
              <FieldError id="obs-aff-error">
                {detailsAttempted && affiliationInvalid
                  ? validationText("requiredField")
                  : null}
              </FieldError>
              {/* Examples wrap below the field instead of being clipped in a mobile placeholder. */}
              <p
                id="obs-aff-hint"
                className="mt-1.5 text-xs leading-5 text-slate-600"
              >
                {t("public.viewerSignup.fields.affiliationPlaceholder")}
              </p>
            </div>
            <div>
              <label className="label" htmlFor="obs-email">
                {t("public.viewerSignup.fields.email")}
                <FieldRequirement state="required" />
              </label>
              <input
                id="obs-email"
                required
                autoComplete="email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                aria-invalid={
                  detailsAttempted && emailInvalid ? true : undefined
                }
                aria-describedby={
                  detailsAttempted && emailInvalid
                    ? "obs-email-error"
                    : undefined
                }
                className="input w-full"
              />
              <FieldError id="obs-email-error">
                {detailsAttempted && emailInvalid
                  ? validationText("enterValidEmail")
                  : null}
              </FieldError>
            </div>
            {start.error && (
              <p role="alert" className="text-sm text-red-700">
                <CaptchaError error={start.error} />
              </p>
            )}
            <Button
              type="submit"
              variant="primary"
              className="w-full"
              disabled={!namePolicyReady || start.isPending || captcha.pending}
            >
              {start.isPending
                ? t("public.viewerSignup.sending")
                : t("public.viewerSignup.sendCode")}
            </Button>
          </form>
        )}

        {/* Step 2 — email code */}
        {step === "code" && (
          <form
            ref={codeFormRef}
            noValidate
            className="space-y-5"
            onSubmit={(e) => {
              e.preventDefault();
              if (busy || verifying.current) return;
              if (codeInvalid) {
                markCodeAttempted();
                return;
              }
              verifying.current = true;
              verify.mutate({ email: email.trim(), code });
            }}
          >
            <p className="text-sm text-slate-700">
              {t("public.viewerSignup.sent", { email })}
            </p>
            <div>
              <CodeInput
                id="obs-code"
                purpose="email"
                value={code}
                onValueChange={setCode}
                aria-invalid={
                  Boolean(verify.error) || (codeAttempted && codeInvalid)
                }
                aria-describedby={
                  [
                    verify.error ? "viewer-verification-error" : null,
                    codeAttempted && codeInvalid
                      ? "viewer-code-validation-error"
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" ") || undefined
                }
              />
              <FieldError id="viewer-code-validation-error">
                {codeAttempted && codeInvalid
                  ? validationText("enterCode")
                  : null}
              </FieldError>
            </div>
            {verify.error && (
              <p
                role="alert"
                id="viewer-verification-error"
                className="text-sm text-red-700"
              >
                <SignupError error={verify.error} />
              </p>
            )}
            {start.error && (
              <p role="alert" className="text-sm text-red-700">
                <CaptchaError error={start.error} />
              </p>
            )}
            <Button
              type="submit"
              variant="primary"
              className="w-full"
              disabled={verify.isPending}
            >
              {t("public.viewerSignup.verify")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={sendIdentityCode}
              disabled={start.isPending || captcha.pending}
            >
              {t("public.viewerSignup.resend")}
            </Button>
            <FormActions>
              <Button onClick={() => returnTo("details")}>
                {flow("editIdentity")}
              </Button>
            </FormActions>
            <p className="muted text-xs">{flow("reverifyHelp")}</p>
          </form>
        )}
      </fieldset>
      {/* The staged identity stays frozen while the challenge remains operable.
        One panel serves identity submission and both resend locations. */}
      {captcha.panel}
    </div>
  );
}
