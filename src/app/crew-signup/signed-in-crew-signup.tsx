"use client";

import Link from "next/link";
import { useRef, useState, type ReactNode } from "react";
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
import { FieldRequirement } from "~/app/_components/field-requirement";
import { CaptchaError } from "~/app/_components/signup-captcha";
import {
  useProfilePolicy,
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
import { usePrefilledField } from "~/app/_components/use-prefilled-field";
import { resolveSignupErrorKey } from "~/lib/signup-error-key";
import {
  resolveSignedInCrewView,
  type SignedInCrewPendingReceipt,
} from "~/lib/crew-signup-state";
import { api } from "~/trpc/react";

type FormError = {
  message: string;
  data?: { retryAfterSeconds?: number | null; code?: string | null } | null;
};

/** Signed-in verified accounts apply and check status directly without email challenges. */
export function SignedInCrewSignup({
  publicFallback,
}: {
  publicFallback: ReactNode;
}) {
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
  const account = statusQuery.data;
  const [grade, setGrade] = usePrefilledField(
    "",
    account?.ready ? account.gradeLevel : undefined,
  );
  const [contact, setContact] = usePrefilledField(
    "",
    account?.ready ? account.preferredContact : undefined,
  );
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
          failure instanceof Error ? failure : { message: t("refreshFailed") },
        dataUpdatedAt: statusQuery.dataUpdatedAt ?? errorUpdatedAt,
      });
    }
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
    return <>{publicFallback}</>;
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
      resolveSignupErrorKey(activeRefreshError) !== null ||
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
            <SignedInPrefilledNameFields accountType="CREW" account={account} />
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
                onChange={setGrade}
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
                onChange={(event) => setContact(event.target.value)}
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
