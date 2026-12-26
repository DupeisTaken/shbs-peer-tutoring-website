"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useFormValidation } from "~/app/_components/ui/form-validation";
import { isValidEmailAddress } from "~/lib/email-validation";
import {
  hasPersonNameErrors,
  useNameFieldPresentation,
} from "~/app/_components/person-name-fields";
import { RegistrationProgress } from "~/app/_components/registration-progress";
import {
  CaptchaError,
  useSignupCaptcha,
} from "~/app/_components/signup-captcha";
import { useProfilePolicy } from "~/app/_components/profile-policy";
import { nameDraft, fullPersonName } from "~/lib/person-name";
import { normalizeEmailCode, isEmailCodeFormat } from "~/lib/registration-code";
import { resolveSignupErrorKey } from "~/lib/signup-error-key";
import { api } from "~/trpc/react";
import { CrewApplyPanel, type CrewSignupMode } from "./crew-apply-panel";
import { CrewStatusPanel, type CrewStatusResult } from "./crew-status-panel";
import { CrewVerifyPanel } from "./crew-verify-panel";
import { SignedInCrewSignup } from "./signed-in-crew-signup";

type Step = "details" | "code" | "status";
type FormError = {
  message: string;
  data?: { retryAfterSeconds?: number | null; code?: string | null } | null;
};

/** Verification submits a staged application for review; only an approved grant
 * yields a receipt. Checking existing applications also proves mailbox ownership. */
export function CrewSignupForm({ signedIn = false }: { signedIn?: boolean }) {
  if (signedIn) {
    return (
      <SignedInCrewSignup publicFallback={<PublicCrewSignupForm signedIn />} />
    );
  }
  return <PublicCrewSignupForm signedIn={false} />;
}

function PublicCrewSignupForm({ signedIn = false }: { signedIn?: boolean }) {
  const t = useTranslations("public.crewSignup");
  const policy = useProfilePolicy();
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
  const [mode, setMode] = useState<CrewSignupMode>("new");
  const [step, setStep] = useState<Step>("details");
  const [names, setNames] = useState(() => nameDraft());
  const {
    ready: namePolicyReady,
    states: nameFieldStates,
    hasLatinFields,
    observe: observeNamePolicy,
  } = useNameFieldPresentation();
  const [applicationEmail, setApplicationEmail] = useState("");
  const [lookupEmail, setLookupEmail] = useState("");
  const [grade, setGrade] = useState("");
  const [contact, setContact] = useState("");
  const [message, setMessage] = useState("");
  const [challengeEmail, setChallengeEmail] = useState("");
  const [code, setCode] = useState("");
  const [result, setResult] = useState<CrewStatusResult | null>(null);
  const [proofStale, setProofStale] = useState(false);
  const [receiptUsable, setReceiptUsable] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const [working, setWorking] = useState(false);
  const admitted = useRef(false);
  const email = mode === "new" ? applicationEmail : lookupEmail;
  const captcha = useSignupCaptcha(
    step === "details" && mode === "new" ? "crew.submit" : "crew.status",
    step === "details" ? email : challengeEmail,
  );
  const apply = api.crew.submitApplication.useMutation();
  const request = api.crew.requestStatus.useMutation();
  const verify = api.crew.verifyApplication.useMutation();
  const refresh = api.crew.applicationStatus.useMutation();
  const busy = working || captcha.pending;
  const name = fullPersonName(names);
  const validEmail = isValidEmailAddress(email);
  const namesInvalid =
    mode === "new" && hasPersonNameErrors(names, nameFieldStates);
  const gradeInvalid =
    mode === "new" &&
    Boolean(grade) &&
    !policy.offeredGrades.includes(Number(grade));
  const emailInvalid = !validEmail;
  const policyBlocked = mode === "new" && !namePolicyReady;
  const valid = !policyBlocked && !namesInvalid && !emailInvalid && !gradeInvalid;
  const codeInvalid = !isEmailCodeFormat(code);

  function failed(failure: unknown) {
    const next =
      failure instanceof Error
        ? (failure as FormError)
        : { message: "SIGNUP_CREW_INVALID" };
    setError(next);
    if (next.message === "SIGNUP_CREW_INVALID") setProofStale(true);
  }

  /** One admission lock covers every operation before React rerenders. CAPTCHA
   * remains outside disabled fieldsets and separately owns its captured intent. */
  async function perform(
    work: (grant?: string) => Promise<unknown>,
    protectedSend = false,
  ) {
    if (admitted.current || busy) return;
    admitted.current = true;
    setWorking(true);
    setError(null);
    setReceiptUsable(false);
    const attempt = async (grant?: string) => {
      try {
        await work(grant);
      } catch (failure) {
        failed(failure);
      }
    };
    try {
      if (protectedSend) await captcha.run(attempt);
      else await attempt();
    } finally {
      admitted.current = false;
      setWorking(false);
    }
  }

  function received(next: CrewStatusResult) {
    setResult(next);
    setProofStale(false);
    setReceiptUsable(true);
    setStep("status");
  }

  function edit(nextMode = mode) {
    if (admitted.current || busy) return;
    setMode(nextMode);
    setStep("details");
    setCode("");
    setResult(null);
    setProofStale(true);
    setReceiptUsable(false);
    setError(null);
    resetDetailsValidation();
    resetCodeValidation();
  }

  async function send() {
    if (policyBlocked) return;
    if (!valid) {
      markDetailsAttempted();
      return;
    }
    const recipient = email.trim().toLowerCase();
    await perform(async (captchaGrant) => {
      if (mode === "new") {
        await apply.mutateAsync({
          ...names,
          name: name.trim(),
          email: recipient,
          gradeLevel: grade.trim() ? Number(grade) : null,
          preferredContact: contact.trim() || undefined,
          message: message.trim() || undefined,
          captchaGrant,
        });
      } else await request.mutateAsync({ email: recipient, captchaGrant });
      setChallengeEmail(recipient);
      setCode("");
      setResult(null);
      setProofStale(true);
      resetCodeValidation();
      setStep("code");
    }, true);
  }

  async function resend() {
    if (admitted.current || busy) return;
    // A resend may invalidate the proof before delivery fails. Cached status can
    // stay visible, but its old receipt/proof must no longer authorize actions.
    setProofStale(true);
    await perform(async (captchaGrant) => {
      await request.mutateAsync({
        email: challengeEmail,
        captchaGrant,
        resend: true,
      });
      setCode("");
      setResult(null);
      setStep("code");
    }, true);
  }

  const current = step === "details" ? 0 : step === "code" ? 1 : 2;
  const steps = [t("steps.application"), t("steps.email"), t("steps.review")];
  const resolvedCrewError = error ? resolveSignupErrorKey(error) : null;

  return (
    <div className="card space-y-5 p-6">
      <RegistrationProgress
        steps={steps}
        current={current}
        title={
          step === "details"
            ? t("detailsTitle")
            : step === "code"
              ? t("verifyTitle")
              : t("statusTitle")
        }
        busy={busy}
      />
      {step === "details" && (
        <CrewApplyPanel
          mode={mode}
          onModeChange={edit}
          formRef={detailsFormRef}
          busy={busy}
          policyBlocked={policyBlocked}
          detailsAttempted={detailsAttempted}
          names={names}
          onNamesChange={setNames}
          observeNamePolicy={observeNamePolicy}
          hasLatinFields={hasLatinFields}
          email={email}
          onEmailChange={(next) =>
            mode === "new" ? setApplicationEmail(next) : setLookupEmail(next)
          }
          emailInvalid={emailInvalid}
          grade={grade}
          onGradeChange={setGrade}
          gradeInvalid={gradeInvalid}
          offeredGrades={policy.offeredGrades}
          contact={contact}
          onContactChange={setContact}
          message={message}
          onMessageChange={setMessage}
          onSubmit={() => void send()}
        />
      )}
      {step === "code" && (
        <CrewVerifyPanel
          formRef={codeFormRef}
          challengeEmail={challengeEmail}
          code={code}
          onCodeChange={setCode}
          busy={busy}
          hasError={Boolean(error)}
          codeAttempted={codeAttempted}
          codeInvalid={codeInvalid}
          onSubmit={() => {
            if (codeInvalid) {
              markCodeAttempted();
              return;
            }
            void perform(async () =>
              received(
                await verify.mutateAsync({
                  email: challengeEmail,
                  code: normalizeEmailCode(code),
                }),
              ),
            );
          }}
          onResend={() => void resend()}
          onEditDetails={() => edit()}
        />
      )}
      {step === "status" && result && (
        <CrewStatusPanel
          challengeEmail={challengeEmail}
          result={result}
          signedIn={signedIn}
          mode={mode}
          proofStale={proofStale}
          receiptUsable={receiptUsable}
          busy={busy}
          onRefresh={() => {
            void perform(async () =>
              received(
                await refresh.mutateAsync({
                  email: challengeEmail,
                  statusProof: result.statusProof,
                }),
              ),
            );
          }}
          onResend={() => void resend()}
          onEdit={(nextMode) => edit(nextMode)}
        />
      )}
      {error && (
        <p
          role="alert"
          id="crew-verification-error"
          className="text-sm text-red-700"
        >
          {resolvedCrewError?.namespace === "public.crewSignup" ? (
            t(resolvedCrewError.key)
          ) : (
            <CaptchaError error={error} />
          )}
        </p>
      )}
      {/* CAPTCHA remains outside disabled fieldsets so verification controls stay interactive. */}
      {captcha.panel}
    </div>
  );
}
