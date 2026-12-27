"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { api, type RouterInputs } from "~/trpc/react";
import { useSignupCaptcha } from "~/app/_components/signup-captcha";

const DETERMINISTIC_REJECTION_CODES = new Set([
  "BAD_REQUEST",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "METHOD_NOT_SUPPORTED",
  "CONFLICT",
  "PRECONDITION_FAILED",
  "PAYLOAD_TOO_LARGE",
  "UNPROCESSABLE_CONTENT",
  "TOO_MANY_REQUESTS",
  "PARSE_ERROR",
]);

function isDeterministicClientRejection(error: unknown): boolean {
  const data = (
    error as { data?: { code?: string; httpStatus?: number } } | null
  )?.data;
  if (!data) return false;
  if (
    typeof data.httpStatus === "number" &&
    data.httpStatus >= 400 &&
    data.httpStatus < 500
  ) {
    return true;
  }
  return (
    typeof data.code === "string" && DETERMINISTIC_REJECTION_CODES.has(data.code)
  );
}

export type CapturedSignupSubmission =
  | {
      mode: "public";
      clientKey: string;
      answers: Omit<
        RouterInputs["tutee"]["submitSurvey"],
        "captchaGrant" | "clientKey"
      >;
    }
  | {
      mode: "signedIn";
      email: string;
      clientKey: string;
      answers: Omit<RouterInputs["tutee"]["submitSignedInSurvey"], "clientKey">;
    };

export type SignupAcknowledgement = {
  email: string;
  emailSent: boolean;
  confirmed?: boolean;
  intentId?: string;
  recoveryDraftState?: "CONSUMED" | "PENDING_REVIEW" | "UNAVAILABLE";
};

/**
 * Owns tutee signup submission, CAPTCHA challenge handoff, idempotent receipt
 * recovery, and held-draft release on deterministic 4xx rejections.
 */
export function useSignupSubmission({
  email,
  canSubmitNow,
  initialCaptchaSettings,
  skipInitialCaptchaFetch = false,
}: {
  email: string;
  canSubmitNow: boolean;
  initialCaptchaSettings?: NonNullable<
    Parameters<typeof useSignupCaptcha>[2]
  >["initialSettings"];
  skipInitialCaptchaFetch?: boolean;
}) {
  const submit = api.tutee.submitSurvey.useMutation();
  const submitSignedIn = api.tutee.submitSignedInSurvey.useMutation();
  const recoverReceipt = api.tutee.signupReceipt.useMutation();
  const recoverSignedInReceipt = api.tutee.signedInSignupReceipt.useMutation();
  const captcha = useSignupCaptcha("tutee.submit", email, {
    initialSettings: initialCaptchaSettings,
    skipInitialFetch: skipInitialCaptchaFetch,
  });
  const attempt = useRef<CapturedSignupSubmission | null>(null);
  const admitted = useRef(false);
  const submissionAllowed = useRef(canSubmitNow);
  const [working, setWorking] = useState(false);
  const [held, setHeld] = useState(false);
  const [dispatched, setDispatched] = useState(false);
  const [acknowledgement, setAcknowledgement] =
    useState<SignupAcknowledgement | null>(null);

  useLayoutEffect(() => {
    submissionAllowed.current = canSubmitNow;
  }, [canSubmitNow]);

  /** Retry carries exactly the original intent and answers. Receipt recovery uses POST
   * to keep personal answers out of URLs, and does not consume CAPTCHA or mail budgets. */
  const sendSubmission = async (captured?: CapturedSignupSubmission) => {
    if (admitted.current) return;
    const retry = !captured;
    const submission = captured ?? attempt.current;
    if (!submission) return;
    admitted.current = true;
    attempt.current = submission;
    if (captured) setDispatched(false);
    setWorking(true);
    setHeld(true);
    // Only a deterministic 4xx thrown by the actual submit write itself proves
    // the intent never committed; a 4xx on receipt recovery (e.g. 429/401/403)
    // must keep an already-dispatched intent frozen to prevent duplicate writes.
    let inSubmitWrite = false;
    try {
      if (submission.mode === "signedIn") {
        if (retry) {
          const saved = await recoverSignedInReceipt.mutateAsync({
            clientKey: submission.clientKey,
            answers: submission.answers,
          });
          if (saved) {
            setAcknowledgement({
              ...saved,
              email: submission.email,
              emailSent: false,
              confirmed: true,
            });
            return;
          }
        }
        if (!submissionAllowed.current) return;
        setDispatched(true);
        inSubmitWrite = true;
        const saved = await submitSignedIn.mutateAsync({
          ...submission.answers,
          clientKey: submission.clientKey,
        });
        inSubmitWrite = false;
        setAcknowledgement({
          ...saved,
          email: submission.email,
          emailSent: false,
          confirmed: true,
        });
        return;
      }
      if (retry) {
        const saved = await recoverReceipt.mutateAsync({
          clientKey: submission.clientKey,
          answers: submission.answers,
        });
        if (saved) {
          setAcknowledgement({ ...saved, email: submission.answers.email });
          return;
        }
      }
      // Receipt recovery remains available after eligibility changes. A missing
      // receipt never authorizes another write while the current read is blocked.
      if (!submissionAllowed.current) return;
      await captcha.run(async (captchaGrant) => {
        if (!submissionAllowed.current) return;
        // Once a feature write is dispatched, a missing reply can mean success.
        // CAPTCHA cancellation on a later retry must keep this intent frozen.
        setDispatched(true);
        inSubmitWrite = true;
        const saved = await submit.mutateAsync({
          ...submission.answers,
          clientKey: submission.clientKey,
          captchaGrant,
        });
        inSubmitWrite = false;
        setAcknowledgement({ ...saved, email: submission.answers.email });
        return saved;
      });
    } catch (err) {
      // Deterministic 4xx server rejections from the submit write itself did not commit;
      // release the held draft so the user can correct fields and submit a fresh intent
      // without getting trapped in a frozen fieldset. Ambiguous failures (network drop /
      // 5xx) and receipt-check failures keep the captured snapshot and key for recovery.
      if (inSubmitWrite && isDeterministicClientRejection(err)) {
        attempt.current = null;
        setHeld(false);
        setDispatched(false);
      }
    } finally {
      admitted.current = false;
      setWorking(false);
    }
  };

  /** Returning to editing first resolves the held intent. A failed recovery leaves
   * the draft frozen; a confirmed absence keeps fields and starts a new deliberate intent. */
  const returnToEditing = async () => {
    if (
      admitted.current ||
      working ||
      captcha.pending ||
      submit.isPending ||
      submitSignedIn.isPending ||
      !attempt.current
    )
      return;
    admitted.current = true;
    setWorking(true);
    const captured = attempt.current;
    const clearHeldState = () => {
      attempt.current = null;
      setHeld(false);
      setDispatched(false);
      submit.reset?.();
      submitSignedIn.reset?.();
      recoverReceipt.reset?.();
      recoverSignedInReceipt.reset?.();
    };
    try {
      if (captured.mode === "signedIn") {
        const saved = await recoverSignedInReceipt.mutateAsync({
          clientKey: captured.clientKey,
          answers: captured.answers,
        });
        if (saved) {
          setAcknowledgement({
            ...saved,
            email: captured.email,
            emailSent: false,
            confirmed: true,
          });
        } else {
          clearHeldState();
        }
        return;
      }
      const saved = await recoverReceipt.mutateAsync({
        clientKey: captured.clientKey,
        answers: captured.answers,
      });
      if (saved) {
        setAcknowledgement({ ...saved, email: captured.answers.email });
      } else {
        clearHeldState();
      }
    } catch {
      /* Ambiguous recovery must not abandon a possibly committed intent. */
    } finally {
      admitted.current = false;
      setWorking(false);
    }
  };

  /** Escape hatch when the applicant notices an email typo on the OTP step while
   * SignupForm still owns the draft. Resets submission state without calling
   * returnToEditing(); deliberate resubmission generates a fresh UUID clientKey
   * and fresh single-use CAPTCHA grant. */
  const editEmailAfterSubmission = useCallback(() => {
    if (
      admitted.current ||
      working ||
      captcha.pending ||
      submit.isPending ||
      submitSignedIn.isPending
    ) {
      return false;
    }
    attempt.current = null;
    setAcknowledgement(null);
    setHeld(false);
    setDispatched(false);
    submit.reset?.();
    submitSignedIn.reset?.();
    recoverReceipt.reset?.();
    recoverSignedInReceipt.reset?.();
    return true;
  }, [
    working,
    captcha.pending,
    submit,
    submitSignedIn,
    recoverReceipt,
    recoverSignedInReceipt,
  ]);

  // A cancelled/rejected initial challenge never dispatched a feature write, so
  // its draft can reopen immediately. Ambiguous writes require receipt recovery.
  const holdDraft = held && (dispatched || working || captcha.pending);

  return {
    captcha,
    working,
    holdDraft,
    acknowledgement,
    submitting: submit.isPending || submitSignedIn.isPending,
    submitError: submitSignedIn.error ?? submit.error,
    receiptError: recoverSignedInReceipt.error ?? recoverReceipt.error,
    sendSubmission,
    returnToEditing,
    editEmailAfterSubmission,
  };
}
