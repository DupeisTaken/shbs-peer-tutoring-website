"use client";
import { useEffect, useRef, useState } from "react";

/** Explicit declined-admission return values release the submission lock immediately
 * instead of treating a refused handoff as an in-flight write. */
export type ConfirmationSubmissionResult =
  | boolean
  | { admitted: boolean }
  | void;

function isDeclinedAdmission(value: unknown): boolean {
  return (
    value === false ||
    (typeof value === "object" &&
      value !== null &&
      "admitted" in value &&
      (value as { admitted?: unknown }).admitted === false)
  );
}

/** Admit once before pending props can render. Returned mutation promises release
 * the guard even for fast identical-error rejections whose pending render was batched away.
 * Void callbacks support dialog handoffs; returning `false` or `{ admitted: false }`
 * (synchronously or from a resolved promise) explicitly declines admission without locking. */
export function useConfirmationSubmission(busy: boolean, error?: string) {
  const submitted = useRef(false);
  const previous = useRef({ busy, error });
  const [admitted, setAdmitted] = useState(false);
  useEffect(() => {
    const prior = previous.current;
    previous.current = { busy, error };
    if (
      submitted.current &&
      !busy &&
      error &&
      (prior.busy || prior.error !== error)
    ) {
      submitted.current = false;
      setAdmitted(false);
    }
  }, [busy, error]);
  return {
    submitted,
    admitted,
    run: (
      callback: () => unknown,
      options?: { onDeclined?: () => void },
    ) => {
      if (submitted.current) return false;
      submitted.current = true;
      const release = () => {
        submitted.current = false;
        setAdmitted(false);
      };
      try {
        const result = callback();
        if (isDeclinedAdmission(result)) {
          submitted.current = false;
          options?.onDeclined?.();
          return false;
        }
        setAdmitted(true);
        // Feature mutations retain their own error display and transaction recovery.
        void Promise.resolve(result).then((resolved) => {
          if (isDeclinedAdmission(resolved)) {
            release();
            options?.onDeclined?.();
          }
        }, release);
      } catch (error) {
        release();
        throw error;
      }
      return true;
    },
  };
}
