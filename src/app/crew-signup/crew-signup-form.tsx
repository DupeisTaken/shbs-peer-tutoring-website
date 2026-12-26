"use client";
import { CodeInput } from "~/app/_components/ui/code-field";

import Link from "next/link";
import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "~/app/_components/ui/button";
import {
  FormActions,
  FormSection,
  InlineNotice,
} from "~/app/_components/ui/patterns";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { FormPositionBar } from "~/app/_components/ui/form-position-bar";
import { isValidEmailAddress } from "~/lib/email-validation";
import { SectionTabs } from "~/app/_components/ui/section-tabs";
import {
  ConfiguredPersonNameFields as PersonNameFields,
  hasPersonNameErrors,
  useNameFieldPresentation,
} from "~/app/_components/person-name-fields";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { RegistrationProgress } from "~/app/_components/registration-progress";
import {
  CaptchaError,
  useSignupCaptcha,
} from "~/app/_components/signup-captcha";
import {
  useProfilePolicy,
  ProfilePolicyHint,
  OfferedGradeSelect,
} from "~/app/_components/profile-policy";
import {
  InvitationReceipt,
  type InvitationReceiptData,
} from "../register/invitation-receipt";
import {
  OnboardingRequiredNotice,
  SignedInPrefilledNameFields,
  SignedInSignupNotice,
} from "~/app/_components/signed-in-signup-notice";
import { nameDraft, fullPersonName } from "~/lib/person-name";
import { normalizeEmailCode, isEmailCodeFormat } from "~/lib/registration-code";
import {
  resolveSignedInCrewView,
  type SignedInCrewPendingReceipt,
} from "~/lib/crew-signup-state";
import { api, type RouterOutputs } from "~/trpc/react";

type Mode = "new" | "existing";
type Step = "details" | "code" | "status";
type CrewStatus = RouterOutputs["crew"]["verifyApplication"];
type FormError = {
  message: string;
  data?: { retryAfterSeconds?: number | null; code?: string | null } | null;
};

/** Signed-in verified accounts apply and check status directly without email challenges. */
function SignedInCrewSignup() {
  const t = useTranslations("public.crewSignup");
  const signedInCopy = useTranslations("public.signedInSignup");
  const shared = useTranslations();
  const validationText = useTranslations("formValidation");
  const policy = useProfilePolicy();
  const { containerRef, attempted, markAttempted } =
    useFormValidation<HTMLFormElement>();
  const statusQuery = api.crew.myApplication.useQuery();
  const submitSignedIn = api.crew.submitSignedInApplication.useMutation();
  const claimInvitation = api.crew.claimMyInvitation.useMutation();
  const [grade, setGrade] = useState("");
  const [gradeTouched, setGradeTouched] = useState(false);
  const [contact, setContact] = useState("");
  const [contactTouched, setContactTouched] = useState(false);
  const [message, setMessage] = useState("");
  const [claimedReceipt, setClaimedReceipt] =
    useState<InvitationReceiptData | null>(null);
  const [pendingReceipt, setPendingReceipt] =
    useState<SignedInCrewPendingReceipt | null>(null);
  const [refreshError, setRefreshError] = useState<{
    error: FormError;
    dataUpdatedAt: number;
  } | null>(null);
  const refreshSeqRef = useRef(0);
  const admitted = useRef(false);

  async function refreshStatus(options?: { explicit?: boolean }) {
    const seq = ++refreshSeqRef.current;
    const errorUpdatedAt = statusQuery.dataUpdatedAt ?? 0;
    setRefreshError(null);
    claimInvitation.reset?.();
    if (options?.explicit) {
      submitSignedIn.reset?.();
    }
    try {
      const result = await statusQuery.refetch();
      if (seq !== refreshSeqRef.current) return;
      if (result?.isError || result?.error) {
        setRefreshError({
          error: result.error ?? {
            message: t("refreshFailed"),
          },
          dataUpdatedAt: statusQuery.dataUpdatedAt ?? errorUpdatedAt,
        });
        return;
      }
      if (result?.isSuccess && result.data !== undefined) {
        const nextAccount = result.data;
        setPendingReceipt((current) => {
          if (!current) return null;
          if (options?.explicit) return null;
          if (
            !nextAccount ||
            !nextAccount.ready ||
            nextAccount.crewStatus != null ||
            nextAccount.departed
          ) {
            return null;
          }
          const nextApp = nextAccount.application;
          if (
            nextApp != null &&
            (nextApp.id === current.applicationId ||
              nextApp.id !== current.previousApplicationId)
          ) {
            return null;
          }
          return current;
        });
        submitSignedIn.reset?.();
      }
    } catch (failure) {
      if (seq !== refreshSeqRef.current) return;
      setRefreshError({
        error:
          failure instanceof Error
            ? failure
            : { message: t("refreshFailed") },
        dataUpdatedAt: statusQuery.dataUpdatedAt ?? errorUpdatedAt,
      });
    }
  }

  const account = statusQuery.data;
  if (
    account?.ready &&
    account.gradeLevel &&
    !gradeTouched &&
    !grade
  ) {
    setGrade(account.gradeLevel);
    setGradeTouched(true);
  }
  if (
    account?.ready &&
    account.preferredContact &&
    !contactTouched &&
    !contact
  ) {
    setContact(account.preferredContact);
    setContactTouched(true);
  }

  if (statusQuery.isLoading && !account) {
    return (
      <p role="status" className="card p-6">
        {shared("workflows.loading")}
      </p>
    );
  }

  if (statusQuery.isError && !account) {
    return (
      <section className="card space-y-4 p-6">
        <p role="alert">{shared("public.signupFormLoadFailed")}</p>
        <Button
          type="button"
          variant="secondary"
          onClick={() => void statusQuery.refetch()}
        >
          {shared("survey.retry")}
        </Button>
      </section>
    );
  }

  if (!account) {
    return <PublicCrewSignupForm signedIn />;
  }

  if (account.needsOnboarding) {
    return <OnboardingRequiredNotice />;
  }

  if (account.departed) {
    return (
      <InlineNotice
        tone="warning"
        announcement="status"
        action={
          <Link href="/my-account" className="btn-secondary">
            {signedInCopy("openAccountSettings")}
          </Link>
        }
      >
        <p>{signedInCopy("crewDeparted")}</p>
      </InlineNotice>
    );
  }

  if (account.crewStatus === "ACTIVE") {
    if (account.canParticipate === false) {
      return (
        <InlineNotice tone="warning" announcement="status">
          <p>{signedInCopy("crewSuspended")}</p>
        </InlineNotice>
      );
    }
    return (
      <InlineNotice
        tone="success"
        announcement="status"
        action={
          <Link href="/patrol" className="btn-primary">
            {signedInCopy("openPatrol")}
          </Link>
        }
      >
        <p>{signedInCopy("crewAlreadyActive")}</p>
      </InlineNotice>
    );
  }

  if (account.crewStatus === "OPTED_OUT") {
    if (account.canParticipate === false) {
      return (
        <InlineNotice tone="warning" announcement="status">
          <p>{signedInCopy("crewSuspended")}</p>
        </InlineNotice>
      );
    }
    return (
      <InlineNotice
        announcement="status"
        action={
          <Link href="/patrol" className="btn-primary">
            {signedInCopy("openPatrol")}
          </Link>
        }
      >
        <p>{signedInCopy("crewOptedOut")}</p>
      </InlineNotice>
    );
  }

  if (account.crewStatus === "INACTIVE") {
    return (
      <InlineNotice tone="warning" announcement="status">
        <p>{signedInCopy("crewSuspended")}</p>
      </InlineNotice>
    );
  }

  if (claimedReceipt) {
    return (
      <div className="card space-y-4 p-6">
        <InvitationReceipt
          key={claimedReceipt.invitationId}
          invitation={claimedReceipt}
        />
      </div>
    );
  }

  const queryUpdatedAt = statusQuery.dataUpdatedAt ?? 0;
  const liveRefreshError =
    refreshError && queryUpdatedAt <= refreshError.dataUpdatedAt
      ? refreshError.error
      : null;
  const activeRefreshError: FormError | null =
    liveRefreshError ??
    (statusQuery.isError
      ? (statusQuery.error ?? {
          message: t("refreshFailed"),
        })
      : null);

  const renderRefreshError = () => {
    if (!activeRefreshError) return null;
    const knownCode =
      activeRefreshError.message === "CREW_DISABLED" ||
      activeRefreshError.message === "SIGNUP_RETRY" ||
      activeRefreshError.message === "SIGNUP_MAIL_FAILED" ||
      activeRefreshError.message === "SIGNUP_CREW_INVALID" ||
      activeRefreshError.message === "EMAIL_VERIFICATION_REQUIRED" ||
      activeRefreshError.message === "UNAUTHORIZED" ||
      activeRefreshError.message === "FORBIDDEN";
    const authCode =
      !knownCode &&
      (activeRefreshError.data?.code === "UNAUTHORIZED" ||
        activeRefreshError.data?.code === "FORBIDDEN")
        ? activeRefreshError.data.code
        : null;
    return (
      <p role="alert" className="text-sm text-red-700">
        {knownCode ? (
          <CaptchaError error={activeRefreshError} />
        ) : authCode ? (
          <CaptchaError error={{ ...activeRefreshError, message: authCode }} />
        ) : (
          t("refreshFailed")
        )}
      </p>
    );
  };

  const view = resolveSignedInCrewView({
    application: account.application,
    pendingReceipt,
  });

  if (view.kind === "pending") {
    return (
      <div className="card space-y-4 p-6">
        <SignedInSignupNotice
          name={account.name}
          email={account.email}
          returnTo="/crew-signup"
        />
        <InlineNotice tone="info" announcement="status">
          <p className="font-semibold">{t("statuses.PENDING.title")}</p>
          <p className="mt-1">{t("statuses.PENDING.body")}</p>
        </InlineNotice>
        {renderRefreshError()}
        <FormActions>
          <Button
            type="button"
            variant="secondary"
            disabled={statusQuery.isFetching}
            onClick={() => void refreshStatus({ explicit: true })}
          >
            {t("refreshStatus")}
          </Button>
        </FormActions>
      </div>
    );
  }

  if (view.kind === "accepted") {
    const stateKey = view.invitationState;
    return (
      <div className="card space-y-4 p-6">
        <SignedInSignupNotice
          name={account.name}
          email={account.email}
          returnTo="/crew-signup"
        />
        <InlineNotice
          tone={stateKey === "AVAILABLE" ? "success" : "warning"}
          announcement="status"
        >
          <p className="font-semibold">{t(`statuses.${stateKey}.title`)}</p>
          <p className="mt-1">{t(`statuses.${stateKey}.body`)}</p>
        </InlineNotice>
        {claimInvitation.error && (
          <p role="alert" className="text-sm text-red-700">
            <CaptchaError error={claimInvitation.error} />
          </p>
        )}
        {renderRefreshError()}
        <FormActions>
          {stateKey === "AVAILABLE" && (
            <Button
              type="button"
              variant="primary"
              disabled={claimInvitation.isPending || statusQuery.isFetching}
              onClick={async () => {
                if (admitted.current || claimInvitation.isPending) return;
                admitted.current = true;
                try {
                  const receipt = await claimInvitation.mutateAsync();
                  setClaimedReceipt(receipt);
                } catch {
                  // Mutation error renders inline above.
                } finally {
                  admitted.current = false;
                }
              }}
            >
              {signedInCopy("activateCrewAccess")}
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            disabled={statusQuery.isFetching || claimInvitation.isPending}
            onClick={() => void refreshStatus({ explicit: true })}
          >
            {t("refreshStatus")}
          </Button>
        </FormActions>
      </div>
    );
  }

  const busy = submitSignedIn.isPending;
  const gradeValid = !grade || policy.offeredGrades.includes(Number(grade));

  return (
    <div className="card space-y-5 p-6">
      {view.priorOutcome === "REJECTED" && (
        <InlineNotice tone="warning" announcement="status">
          <p className="font-semibold">{t("statuses.REJECTED.title")}</p>
          <p className="mt-1">{t("statuses.REJECTED.body")}</p>
        </InlineNotice>
      )}
      {view.priorOutcome === "EXPIRED" && (
        <InlineNotice
          tone="warning"
          announcement="status"
          action={
            <Button
              type="button"
              variant="secondary"
              disabled={statusQuery.isFetching || busy}
              onClick={() => void refreshStatus({ explicit: true })}
            >
              {t("refreshStatus")}
            </Button>
          }
        >
          <p className="font-semibold">{t("statuses.EXPIRED.title")}</p>
          <p className="mt-1">{signedInCopy("crewExpiredReapply")}</p>
        </InlineNotice>
      )}
      {renderRefreshError()}
      <fieldset disabled={busy} aria-busy={busy} className="min-w-0">
        <form
          ref={containerRef}
          noValidate
          className="relative space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (busy || statusQuery.isFetching || admitted.current) return;
            if (!gradeValid) {
              markAttempted();
              return;
            }
            admitted.current = true;
            const previousApplicationId = account.application?.id ?? null;
            setRefreshError(null);
            void submitSignedIn
              .mutateAsync({
                gradeLevel: grade.trim() ? Number(grade) : null,
                preferredContact: contact.trim() || undefined,
                message: message.trim() || undefined,
              })
              .then((result) => {
                // Supersede any earlier in-flight refresh so it cannot clear this receipt.
                refreshSeqRef.current += 1;
                setPendingReceipt({
                  applicationId: result.applicationId,
                  previousApplicationId,
                });
                void refreshStatus();
              })
              .catch(() => undefined)
              .finally(() => {
                admitted.current = false;
              });
          }}
        >
          <FormPositionBar
            formRef={containerRef}
            marginOffsetClass="me-13"
            sections={[
              {
                id: "crew-signedin-identity",
                label: shared("signupSections.identityTitle"),
              },
              {
                id: "crew-signedin-application",
                label: shared("signupSections.applicationTitle"),
              },
            ]}
          />
          <FormSection
            id="crew-signedin-identity"
            title={shared("signupSections.identityTitle")}
            busy={busy}
          >
            <SignedInSignupNotice
              name={account.name}
              email={account.email}
              returnTo="/crew-signup"
              disabled={busy}
            />
            {account.role === "VIEWER" && (
              <InlineNotice tone="info" announcement="status">
                {signedInCopy("viewerToCrewNote")}
              </InlineNotice>
            )}
            <SignedInPrefilledNameFields
              accountType="CREW"
              account={account}
            />
            <div>
              <label className="label" htmlFor="crew-email">
                {t("fields.email")}
                <FieldRequirement state="required" />
              </label>
              <input
                id="crew-email"
                type="email"
                autoComplete="email"
                value={account.email}
                readOnly
                required
                className="input w-full"
              />
            </div>
            <div>
              <label className="label" htmlFor="crew-grade">
                {t("fields.grade")}
                <FieldRequirement state="optional" />
              </label>
              <OfferedGradeSelect
                id="crew-grade"
                invalid={attempted && !gradeValid}
                describedBy={
                  attempted && !gradeValid
                    ? "crew-signedin-grade-error"
                    : undefined
                }
                value={grade}
                onChange={(next) => {
                  setGradeTouched(true);
                  setGrade(next);
                }}
                offeredGrades={policy.offeredGrades}
              />
              <FieldError id="crew-signedin-grade-error">
                {attempted && !gradeValid
                  ? validationText("selectGrade")
                  : null}
              </FieldError>
            </div>
            <div>
              <label className="label" htmlFor="crew-contact">
                {t("fields.contact")}
                <FieldRequirement state="optional" />
              </label>
              <input
                id="crew-contact"
                value={contact}
                maxLength={200}
                onChange={(event) => {
                  setContactTouched(true);
                  setContact(event.target.value);
                }}
                className="input w-full"
              />
            </div>
          </FormSection>
          <FormSection
            id="crew-signedin-application"
            title={shared("signupSections.applicationTitle")}
            busy={busy}
          >
            <div>
              <label className="label" htmlFor="crew-message">
                {t("fields.message")}
                <FieldRequirement state="optional" />
              </label>
              <textarea
                id="crew-message"
                rows={3}
                value={message}
                maxLength={1000}
                onChange={(event) => setMessage(event.target.value)}
                className="textarea w-full"
              />
            </div>
          </FormSection>
          {submitSignedIn.error && (
            <p role="alert" className="text-sm text-red-700">
              <CaptchaError error={submitSignedIn.error} />
            </p>
          )}
          <FormActions>
            <Button
              type="submit"
              variant="primary"
              className="w-full"
              disabled={busy || statusQuery.isFetching}
            >
              {busy ? t("submitting") : signedInCopy("crewSubmit")}
            </Button>
          </FormActions>
        </form>
      </fieldset>
    </div>
  );
}

/** Verification submits a staged application for review; only an approved grant
 * yields a receipt. Checking existing applications also proves mailbox ownership. */
export function CrewSignupForm({ signedIn = false }: { signedIn?: boolean }) {
  if (signedIn) return <SignedInCrewSignup />;
  return <PublicCrewSignupForm signedIn={false} />;
}

function PublicCrewSignupForm({ signedIn = false }: { signedIn?: boolean }) {
  const t = useTranslations("public.crewSignup");
  const shared = useTranslations();
  const validationText = useTranslations("formValidation");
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
  const [mode, setMode] = useState<Mode>("new");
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
  const [result, setResult] = useState<CrewStatus | null>(null);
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

  function received(next: CrewStatus) {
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
  const acceptedState =
    result?.status === "ACCEPTED"
      ? (result.invitationState ?? "UNAVAILABLE")
      : null;
  const statusKey = acceptedState ?? result?.status ?? "PENDING";
  const receipt =
    result?.status === "ACCEPTED" &&
    acceptedState === "AVAILABLE" &&
    receiptUsable &&
    !proofStale &&
    !busy
      ? result.invitation
      : undefined;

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
        <fieldset disabled={busy} className="min-w-0">
          <SectionTabs<Mode>
            label={t("modeLabel")}
            value={mode}
            onChange={edit}
            items={[
              { value: "new", label: t("newApplication") },
              { value: "existing", label: t("checkApplication") },
            ]}
          >
            <form
              ref={detailsFormRef}
              noValidate
              className="relative space-y-4"
              onSubmit={(event) => {
                event.preventDefault();
                void send();
              }}
            >
              {mode === "existing" && (
                <p className="muted">{t("lookupHint")}</p>
              )}
              {mode === "new" && (
                <FormPositionBar
                  formRef={detailsFormRef}
                  marginOffsetClass="me-13"
                  sections={[
                    {
                      id: "crew-signup-identity",
                      label: shared("signupSections.identityTitle"),
                    },
                    {
                      id: "crew-signup-application",
                      label: shared("signupSections.applicationTitle"),
                    },
                  ]}
                />
              )}
              <FormSection
                id="crew-signup-identity"
                title={shared("signupSections.identityTitle")}
                busy={busy}
              >
                {mode === "new" && (
                  <>
                    <PersonNameFields
                      onPolicyAvailabilityChange={observeNamePolicy}
                      accountType="CREW"
                      value={names}
                      onChange={setNames}
                      showValidation={detailsAttempted}
                    />
                    {hasLatinFields && <ProfilePolicyHint />}
                  </>
                )}
                <div>
                  <label className="label" htmlFor="crew-email">
                    {t("fields.email")}
                    <FieldRequirement state="required" />
                  </label>
                  <input
                    id="crew-email"
                    type="email"
                    autoComplete="email"
                    spellCheck={false}
                    required
                    maxLength={254}
                    aria-invalid={
                      detailsAttempted && emailInvalid ? true : undefined
                    }
                    aria-describedby={
                      detailsAttempted && emailInvalid
                        ? "crew-email-error"
                        : undefined
                    }
                    value={email}
                    onChange={(event) =>
                      mode === "new"
                        ? setApplicationEmail(event.target.value)
                        : setLookupEmail(event.target.value)
                    }
                    className="input w-full"
                  />
                  <FieldError id="crew-email-error">
                    {detailsAttempted && emailInvalid
                      ? validationText("enterValidEmail")
                      : null}
                  </FieldError>
                </div>
                {mode === "new" && (
                  <>
                    <div>
                      <label className="label" htmlFor="crew-grade">
                        {t("fields.grade")}
                        <FieldRequirement state="optional" />
                      </label>
                      <OfferedGradeSelect
                        id="crew-grade"
                        invalid={detailsAttempted && gradeInvalid}
                        describedBy={
                          detailsAttempted && gradeInvalid
                            ? "crew-grade-error"
                            : undefined
                        }
                        value={grade}
                        onChange={setGrade}
                        offeredGrades={policy.offeredGrades}
                      />
                      <FieldError id="crew-grade-error">
                        {detailsAttempted && gradeInvalid
                          ? validationText("selectGrade")
                          : null}
                      </FieldError>
                    </div>
                    <div>
                      <label className="label" htmlFor="crew-contact">
                        {t("fields.contact")}
                        <FieldRequirement state="optional" />
                      </label>
                      <input
                        id="crew-contact"
                        value={contact}
                        maxLength={200}
                        onChange={(event) => setContact(event.target.value)}
                        className="input w-full"
                      />
                    </div>
                  </>
                )}
              </FormSection>
              {mode === "new" && (
                <FormSection
                  id="crew-signup-application"
                  title={shared("signupSections.applicationTitle")}
                  busy={busy}
                >
                  <div>
                    <label className="label" htmlFor="crew-message">
                      {t("fields.message")}
                      <FieldRequirement state="optional" />
                    </label>
                    <textarea
                      id="crew-message"
                      rows={3}
                      value={message}
                      maxLength={1000}
                      onChange={(event) => setMessage(event.target.value)}
                      className="textarea w-full"
                    />
                  </div>
                </FormSection>
              )}
              <FormActions>
                <Button
                  type="submit"
                  variant="primary"
                  className="w-full"
                  disabled={policyBlocked || busy}
                >
                  {busy
                    ? t("submitting")
                    : mode === "new"
                      ? t("submit")
                      : t("sendCode")}
                </Button>
              </FormActions>
            </form>
          </SectionTabs>
        </fieldset>
      )}
      {step === "code" && (
        <form
          ref={codeFormRef}
          noValidate
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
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
        >
          {/* Long mailbox addresses remain complete and wrap at enlarged text sizes. */}
          <p className="muted min-w-0 [overflow-wrap:anywhere]">
            {t("sent", { email: challengeEmail })}
          </p>
          <p className="muted text-sm">{t("verifyHint")}</p>
          {/* CodeInput supplies the visible label; this fieldset owns pending protection only. */}
          <fieldset disabled={busy} aria-busy={busy} className="min-w-0">
            <div>
              <CodeInput
                id="crew-code"
                purpose="email"
                value={code}
                onValueChange={setCode}
                aria-invalid={
                  Boolean(error) || (codeAttempted && codeInvalid)
                }
                aria-describedby={
                  [
                    error ? "crew-verification-error" : null,
                    codeAttempted && codeInvalid
                      ? "crew-code-validation-error"
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" ") || undefined
                }
              />
              <FieldError id="crew-code-validation-error">
                {codeAttempted && codeInvalid
                  ? validationText("enterCode")
                  : null}
              </FieldError>
            </div>
          </fieldset>
          <FormActions>
            <Button
              type="submit"
              variant="primary"
              disabled={busy}
            >
              {t("verify")}
            </Button>
            <Button type="button" disabled={busy} onClick={() => void resend()}>
              {t("resend")}
            </Button>
            <Button type="button" disabled={busy} onClick={() => edit()}>
              {t("editDetails")}
            </Button>
          </FormActions>
        </form>
      )}
      {step === "status" && result && (
        <div className="space-y-4">
          <p className="muted min-w-0 text-sm [overflow-wrap:anywhere]">
            {challengeEmail}
          </p>
          <InlineNotice
            tone={
              statusKey === "AVAILABLE"
                ? "success"
                : statusKey === "PENDING"
                  ? "info"
                  : "warning"
            }
          >
            <p className="font-semibold">{t(`statuses.${statusKey}.title`)}</p>
            <p className="mt-1">{t(`statuses.${statusKey}.body`)}</p>
          </InlineNotice>
          {result.status === "PENDING" && (
            <p className="muted text-sm">
              {shared("public.applicationRetryNotice")}
            </p>
          )}
          {proofStale && <p className="muted text-sm">{t("proofExpired")}</p>}
          {receipt && (
            <InvitationReceipt
              key={receipt.invitationId}
              invitation={receipt}
            />
          )}
          {acceptedState === "USED" && !signedIn && (
            <Link
              className="link inline-flex min-h-11 items-center"
              href="/signin"
            >
              {t("signIn")}
            </Link>
          )}
          <FormActions>
            {!proofStale && (
              <Button
                type="button"
                variant="primary"
                disabled={busy}
                onClick={() => {
                  void perform(async () =>
                    received(
                      await refresh.mutateAsync({
                        email: challengeEmail,
                        statusProof: result.statusProof,
                      }),
                    ),
                  );
                }}
              >
                {t("refreshStatus")}
              </Button>
            )}
            <Button type="button" disabled={busy} onClick={() => void resend()}>
              {t("verifyAgain")}
            </Button>
            <Button
              type="button"
              disabled={busy}
              onClick={() => edit(result.status === "NOT_FOUND" ? "new" : mode)}
            >
              {result.status === "NOT_FOUND"
                ? t("newApplication")
                : t("editDetails")}
            </Button>
          </FormActions>
        </div>
      )}
      {error && (
        <p
          role="alert"
          id="crew-verification-error"
          className="text-sm text-red-700"
        >
          {error.message === "SIGNUP_CREW_INVALID" ? (
            t("invalidCode")
          ) : error.message === "CREW_DISABLED" ? (
            t("disabled")
          ) : (
            <CaptchaError error={error} />
          )}
        </p>
      )}
      {captcha.panel}
    </div>
  );
}
