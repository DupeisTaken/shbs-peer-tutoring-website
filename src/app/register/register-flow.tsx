"use client";
import { CodeInput } from "~/app/_components/ui/code-field";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { normalizeRegCode } from "~/lib/registration-code";
import { isValidEmailAddress } from "~/lib/email-validation";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { RegistrationProgress } from "~/app/_components/registration-progress";
import { Button } from "~/app/_components/ui/button";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { SignupError } from "~/app/_components/signup-error";
import { resolveRememberedInvitation } from "./actions";
import { InvitationRedemption } from "./invitation-redemption";

/** A recipient handoff skips repeated mailbox verification; an authorization code alone cannot. */
export function RegisterFlow({
  invitationId: initialInvitation,
  initialCode = "",
  initialProof = "",
  signedIn = false,
}: {
  invitationId?: string;
  initialCode?: string;
  initialProof?: string;
  signedIn?: boolean;
  viewerSignupAvailable?: boolean;
}) {
  const t = useTranslations("accountInvitation");
  const validationText = useTranslations("formValidation");
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const normalizedInitialCode = normalizeRegCode(initialCode);
  // A verified same-browser handoff carries both the invitation id and its HttpOnly
  // proof cookie, so skip the redundant pre-filled code screen and go straight to review.
  const hasVerifiedHandoff = Boolean(initialInvitation && initialProof);
  const [invitationId, setInvitationId] = useState(
    hasVerifiedHandoff
      ? initialInvitation!
      : normalizedInitialCode
        ? ""
        : (initialInvitation ?? ""),
  );
  const [proof, setProof] = useState(hasVerifiedHandoff ? initialProof : "");
  const [code, setCode] = useState(normalizedInitialCode);
  const [email, setEmail] = useState("");
  const [checked, setChecked] = useState(false);
  const [displayedId, setDisplayedId] = useState("");
  const [boundEmail, setBoundEmail] = useState(false);
  const [resolvingProof, setResolvingProof] = useState(false);
  const admitted = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const settled = () => {
    admitted.current = false;
  };
  const enter = api.accountInvitation.enter.useMutation({
    onSuccess: (data) => {
      if (data.kind === "staff") {
        setEmail(data.boundEmail ?? "");
        setBoundEmail(Boolean(data.boundEmail));
        resetValidation();
        setChecked(true);
      } else if (data.proof) {
        setProof(data.proof);
        setInvitationId(data.invitationId);
      } else {
        // Manual code entry in the same browser lacks ?invitation= in the URL; check
        // whether this browser already holds the scoped HttpOnly proof cookie for it.
        setResolvingProof(true);
        void resolveRememberedInvitation(data.invitationId)
          .catch(() => null)
          .then((cookieProof) => {
            if (!mounted.current) return;
            if (cookieProof) {
              setProof(cookieProof);
              setInvitationId(data.invitationId);
            } else {
              setDisplayedId(data.invitationId);
              resetValidation();
              setChecked(true);
            }
          })
          .finally(() => {
            settled();
            if (mounted.current) setResolvingProof(false);
          });
      }
    },
    onSettled: (data) => {
      if (data && data.kind !== "staff" && !data.proof) return;
      settled();
    },
  });
  const send = api.registration.sendEmailCode.useMutation({
    onSuccess: (data) => setInvitationId(data.invitationId),
    onSettled: settled,
  });
  const sendDisplayed = api.accountInvitation.sendVerification.useMutation({
    onSuccess: (data) => setInvitationId(data.invitationId),
    onSettled: settled,
  });
  const busy =
    enter.isPending ||
    resolvingProof ||
    send.isPending ||
    sendDisplayed.isPending;
  const error = enter.error ?? send.error ?? sendDisplayed.error;
  const canonicalCode = normalizeRegCode(code);
  const codeInvalid = !canonicalCode;
  const emailInvalid = checked && !isValidEmailAddress(email);
  if (invitationId)
    return (
      <InvitationRedemption
        invitationId={invitationId}
        signedIn={signedIn}
        initialProof={proof}
        initialEmail={email}
        onBack={() => {
          setInvitationId("");
          setProof("");
        }}
        focusOnMount
      />
    );
  return (
    <form
      ref={containerRef}
      noValidate
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || admitted.current) return;
        if (checked ? emailInvalid : codeInvalid) {
          markAttempted();
          return;
        }
        resetValidation();
        admitted.current = true;
        if (checked) {
          const trimmedEmail = email.trim();
          if (displayedId)
            sendDisplayed.mutate({
              invitationId: displayedId,
              code: canonicalCode,
              email: trimmedEmail,
            });
          else send.mutate({ code: canonicalCode, email: trimmedEmail });
        } else
          enter.mutate({
            code: canonicalCode,
            ...(initialProof && canonicalCode === normalizedInitialCode
              ? { proof: initialProof }
              : {}),
          });
      }}
    >
      {checked && (
        <RegistrationProgress
          steps={[t("code"), t("email"), t("reviewTitle")]}
          current={1}
          title={t("emailTitle")}
          busy={busy}
          focusOnMount
        />
      )}
      <fieldset disabled={busy} aria-busy={busy} className="space-y-5">
        {checked ? (
          <>
            <p className="muted text-sm">{t("verifyEmailHelp")}</p>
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
                  required
                  maxLength={254}
                  aria-invalid={attempted && emailInvalid ? true : undefined}
                  aria-describedby={
                    attempted && emailInvalid
                      ? "registration-email-error"
                      : undefined
                  }
                  value={email}
                  readOnly={boundEmail}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </label>
              <FieldError id="registration-email-error">
                {attempted && emailInvalid
                  ? validationText("enterValidEmail")
                  : null}
              </FieldError>
            </div>
          </>
        ) : (
          <div>
            <CodeInput
              purpose="invitation"
              value={code}
              onValueChange={setCode}
              aria-invalid={Boolean(error) || (attempted && codeInvalid)}
              aria-describedby={
                [
                  error ? "registration-entry-error" : null,
                  attempted && codeInvalid ? "registration-code-error" : null,
                ]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
            />
            <FieldError id="registration-code-error">
              {attempted && codeInvalid
                ? validationText("enterInvitationCode")
                : null}
            </FieldError>
          </div>
        )}
        {error && (
          <p
            role="alert"
            id="registration-entry-error"
            className="text-sm text-red-700"
          >
            <SignupError error={error} />
          </p>
        )}
        <Button type="submit" variant="primary" className="w-full">
          {t(checked ? "sendVerification" : "continue")}
        </Button>
        {checked && (
          <Button
            className="w-full"
            variant="secondary"
            onClick={() => {
              setChecked(false);
              setDisplayedId("");
              setBoundEmail(false);
              enter.reset();
              send.reset();
              sendDisplayed.reset();
              resetValidation();
            }}
          >
            {t("back")}
          </Button>
        )}
      </fieldset>
    </form>
  );
}
