"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import { nameDraft } from "~/lib/person-name";
import { RegistrationProgress } from "~/app/_components/registration-progress";
import { Button } from "~/app/_components/ui/button";
import { SignupError } from "~/app/_components/signup-error";
import { useProfilePolicy } from "~/app/_components/profile-policy";
import { invitationSignIn, switchInvitationAccount } from "./actions";
import { SignupProgress } from "../signup/signup-progress";
import { InvitationCodeEntryPanel } from "./invitation-code-entry-panel";
import { InvitationCompletionPanel } from "./invitation-completion-panel";
import { InvitationReviewPanel } from "./invitation-review-panel";

export { InvitationSignupReview } from "./invitation-signup-review";

/** One credential editor for every invited account. Proof/password drafts stay in memory;
 * a committed write remains locked while session synchronization is recovered separately. */
type InvitationRedemptionProps = {
  invitationId: string;
  signedIn?: boolean;
  focusOnMount?: boolean;
  initialProof?: string;
  initialEmail?: string;
  onBack?: () => void;
};
export function InvitationRedemption(props: InvitationRedemptionProps) {
  return <InvitationRedemptionFlow key={props.invitationId} {...props} />;
}

/** Route each completed invitation straight to its authorized workspace instead of
 * bouncing non-tutors through /dashboard -> / -> destination. */
export function invitationDestination(
  kind: string | undefined,
  invitationId: string,
): string {
  switch (kind) {
    case "HISTORY":
      return `/history/claim?invitation=${invitationId}`;
    case "VIEWER":
    case "ADMIN":
    case "COORDINATOR":
      return "/admin";
    case "CREW":
      return "/patrol";
    case "TUTEE":
      return "/student";
    case "TUTOR":
      return "/dashboard";
    default:
      return "/";
  }
}

function useOptionalRouter(): ReturnType<typeof useRouter> | null {
  try {
    return useRouter();
  } catch {
    return null;
  }
}

function InvitationRedemptionFlow({
  invitationId,
  signedIn = false,
  focusOnMount = false,
  initialProof = "",
  initialEmail = "",
  onBack,
}: InvitationRedemptionProps) {
  const t = useTranslations("accountInvitation");
  const survey = useTranslations("survey");
  const router = useOptionalRouter();
  const utils = api.useUtils();
  const policy = useProfilePolicy();
  const [email, setEmail] = useState(initialEmail);
  const [code, setCode] = useState("");
  const [proof, setProof] = useState(initialProof);
  const [names, setNames] = useState(() => nameDraft());
  const [grade, setGrade] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [reviewed, setReviewed] = useState(false);
  const [seeded, setSeeded] = useState(false);
  const [loginFailed, setLoginFailed] = useState(false);
  const [mfaGate, setMfaGate] = useState(false);
  const [signedInAfterCompletion, setSignedInAfterCompletion] = useState(false);
  const [completedLogin, setCompletedLogin] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [sessionPending, startSession] = useTransition();
  const admitted = useRef(false);
  const verifying = useRef(false);
  const newlyCompletedRef = useRef(false);
  const navigatedRef = useRef(false);
  const { mutateAsync: readReview, isPending: reading } =
    api.accountInvitation.review.useMutation();
  const [reviewData, setReviewData] = useState<
    RouterOutputs["accountInvitation"]["review"] | undefined
  >();
  const [reviewError, setReviewError] = useState<Error | null>(null);
  const readSequence = useRef(0);
  const loadReview = useCallback(
    (recipientProof: string) => {
      const sequence = ++readSequence.current;
      // Subscribe to the POST read's settlement. Its observer owns pending state;
      // only the response belonging to this opening may update private evidence.
      return readReview({
        invitationId,
        ...(recipientProof ? { proof: recipientProof } : {}),
      }).then(
        (fresh) => {
          if (sequence === readSequence.current) {
            setReviewData(fresh);
            setReviewError(null);
          }
        },
        (error: unknown) => {
          if (sequence === readSequence.current) {
            const errorCode =
              typeof error === "object" && error !== null && "data" in error
                ? (error.data as { code?: string } | null)?.code
                : undefined;
            // An authoritative denial removes private preview data. Transport errors
            // retain the draft but block dependent writes until a successful read.
            if (
              errorCode &&
              [
                "BAD_REQUEST",
                "UNAUTHORIZED",
                "FORBIDDEN",
                "NOT_FOUND",
              ].includes(errorCode)
            )
              setReviewData(undefined);
            setReviewError(
              error instanceof Error ? error : new Error("Review failed"),
            );
          }
        },
      );
    },
    [readReview, invitationId],
  );
  useEffect(() => {
    // Proof-bearing mounts and verifications run login() -> loadReview() serially so
    // they do not fire duplicate concurrent inspectAccountInvitation transactions.
    const sequenceOwner = readSequence;
    if (signedIn && !proof) void loadReview("");
    return () => {
      sequenceOwner.current++;
    };
  }, [proof, signedIn, loadReview]);
  const info = reviewData;
  // Adopt the initial identity once. Background recovery never replaces a local draft.
  if (info && !seeded) {
    setNames(nameDraft(info));
    setGrade(info.gradeLevel == null ? "" : String(info.gradeLevel));
    setSeeded(true);
  }
  const effectiveProof = proof || (info?.completionProof ?? "");
  const loginSequence = useRef(0);
  function login(
    recipientProof: string,
    { afterComplete = false }: { afterComplete?: boolean } = {},
  ) {
    const sequence = ++loginSequence.current;
    setLoginFailed(false);
    setMfaGate(false);
    setSigningIn(true);
    startSession(async () => {
      try {
        const result = await invitationSignIn({
          invitationId,
          proof: recipientProof,
        });
        if (sequence !== loginSequence.current) return;
        setLoginFailed(!result.signedIn);
        setMfaGate(Boolean(result.mfaRequired));
        setCompletedLogin(Boolean(result.completedLogin));
        if (afterComplete && result.signedIn && !result.mfaRequired) {
          setSignedInAfterCompletion(true);
        }
      } catch {
        if (sequence === loginSequence.current) setLoginFailed(true);
      } finally {
        if (sequence === loginSequence.current) {
          await loadReview(recipientProof);
          if (sequence === loginSequence.current) setSigningIn(false);
        }
      }
    });
  }
  const verify = api.accountInvitation.verify.useMutation({
    onSuccess: ({ proof: verified }) => {
      // Verification exposes no source kind before its proof-authorized review.
      // Discard only the continuation snapshot; its next read decides eligibility.
      void utils.studentWorkflow.continuationStatus
        .reset()
        .catch(() => undefined);
      setProof(verified);
      login(verified);
    },
    onSettled: () => {
      verifying.current = false;
    },
  });
  const complete = api.accountInvitation.complete.useMutation({
    onSuccess: () => {
      newlyCompletedRef.current = true;
      setSignedInAfterCompletion(false);
      if (info?.kind === "TUTEE")
        void utils.studentWorkflow.continuationStatus
          .reset()
          .catch(() => undefined);
      setPassword("");
      setConfirm("");
      login(effectiveProof, { afterComplete: true });
    },
    onSettled: () => {
      admitted.current = false;
    },
  });
  const resumedLogin = useRef(false);
  useEffect(() => {
    if (initialProof && !resumedLogin.current) {
      resumedLogin.current = true;
      login(initialProof);
      return;
    }
    if (
      !proof &&
      info?.kind === "LOGIN" &&
      !info.requiresSignIn &&
      !info.needsPassword &&
      !info.completed &&
      !resumedLogin.current
    ) {
      resumedLogin.current = true;
      login(info.completionProof);
    }
  });
  const saved =
    complete.isSuccess || info?.completed === true || completedLogin;
  const sessionEstablishing = signingIn || sessionPending;
  const busy =
    verify.isPending || complete.isPending || sessionEstablishing || reading;
  const step = saved ? 2 : info ? 1 : 0;
  const titles = [t("enterCode"), t("reviewTitle"), t("doneTitle")];
  const completedKind = complete.data?.kind ?? info?.kind;
  const academicConfirmationRequired =
    complete.data?.academicConfirmationRequired === true ||
    info?.academicConfirmationRequired === true;
  // Auto-continue to /student strictly for newly completed, confirmed TUTEE flows
  // with settled explicit sign-in, completed review, and no academic/MFA/recovery gate.
  const shouldAutoNavigateStudent =
    saved &&
    completedKind === "TUTEE" &&
    signedInAfterCompletion &&
    !sessionEstablishing &&
    !loginFailed &&
    !mfaGate &&
    !reading &&
    !reviewError &&
    info?.completed === true &&
    !academicConfirmationRequired;
  useEffect(() => {
    if (
      !shouldAutoNavigateStudent ||
      !newlyCompletedRef.current ||
      navigatedRef.current ||
      !router
    ) {
      return;
    }
    navigatedRef.current = true;
    router.replace("/student");
  }, [shouldAutoNavigateStudent, router]);
  const nextHref = invitationDestination(completedKind, invitationId);
  const signInUrl = `/signin?callbackUrl=${encodeURIComponent(`/register?invitation=${invitationId}`)}`;
  const postSaveSignInUrl = `/signin?callbackUrl=${encodeURIComponent(nextHref)}`;
  const error = complete.error ?? verify.error ?? reviewError;
  const previewFailed = Boolean(info && reviewError);

  return (
    <div className="space-y-5">
      {!saved && info?.signupRequest ? (
        <SignupProgress
          current={2}
          title={survey("stepReview")}
          focusOnMount={focusOnMount}
          busy={busy}
        />
      ) : (
        <RegistrationProgress
          steps={titles}
          current={step}
          title={titles[step]!}
          busy={busy}
          focusOnMount={focusOnMount}
        />
      )}
      {saved ? (
        <InvitationCompletionPanel
          completedKind={completedKind}
          academicConfirmationRequired={academicConfirmationRequired}
          sessionEstablishing={sessionEstablishing}
          loginFailed={loginFailed}
          nextHref={nextHref}
          postSaveSignInUrl={postSaveSignInUrl}
        />
      ) : info ? (
        <InvitationReviewPanel
          info={info}
          signedIn={signedIn}
          busy={busy}
          previewFailed={previewFailed}
          signInUrl={signInUrl}
          policy={policy}
          names={names}
          onNamesChange={setNames}
          grade={grade}
          onGradeChange={setGrade}
          password={password}
          onPasswordChange={setPassword}
          confirm={confirm}
          onConfirmChange={setConfirm}
          reviewed={reviewed}
          onReviewedChange={setReviewed}
          loginFailed={loginFailed}
          onSubmitComplete={(editableIdentity) => {
            if (admitted.current) return;
            admitted.current = true;
            complete.mutate({
              invitationId,
              proof: effectiveProof,
              reviewed: true,
              firstName: editableIdentity ? names.firstName : info.firstName,
              lastName: editableIdentity ? names.lastName : info.lastName,
              preferredName: editableIdentity
                ? names.preferredName
                : info.preferredName,
              alternativeNames: editableIdentity
                ? names.alternativeNames
                : info.alternativeNames,
              gradeLevel: editableIdentity
                ? grade
                  ? Number(grade)
                  : null
                : info.gradeLevel,
              ...(info.needsPassword ? { password } : {}),
            });
          }}
          onSwitchAccount={() =>
            startSession(() => switchInvitationAccount(invitationId))
          }
          onRetryLogin={() => login(effectiveProof)}
        />
      ) : (
        <InvitationCodeEntryPanel
          email={email}
          onEmailChange={setEmail}
          code={code}
          onCodeChange={setCode}
          busy={busy}
          hasError={Boolean(error)}
          onVerify={(trimmedEmail, enteredCode) => {
            if (busy || verifying.current) return;
            verifying.current = true;
            verify.mutate({
              invitationId,
              email: trimmedEmail,
              code: enteredCode,
            });
          }}
          onBack={onBack}
        />
      )}
      {error && (
        <div
          role="alert"
          id="invitation-redemption-error"
          className="space-y-2 text-sm text-red-700"
        >
          <SignupError error={error} />
          <p>{t("recovery")}</p>
          <div className="flex flex-wrap items-center gap-3">
            {reviewError && (proof || signedIn) && (
              <Button variant="secondary" onClick={() => void loadReview(proof)}>
                {t("retry")}
              </Button>
            )}
            <Link className="link" href="/register">
              {t("restart")}
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
