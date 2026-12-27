"use client";

import { useRef, useState, useTransition } from "react";
import { useTranslations } from "next-intl";

import { signOutAction } from "~/app/_actions/auth";
import { StatusToast } from "~/app/_components/ui/top-toast";
import {
  broadcastSessionInvalidated,
  clearLocalSignOutInProgress,
  isNextRedirectError,
  markLocalSignOutInProgress,
} from "~/lib/client-server-action";

/**
 * Client wrapper for voluntary sign-out that broadcasts cross-tab session
 * invalidation on success and catches transient 5xx/offline Server Action
 * errors without crashing the route into the error boundary.
 */
export function SignOutButtonClient({
  label,
  className,
}: {
  label: string;
  className?: string;
}) {
  const errorRecovery = useTranslations("errorRecovery");
  const [pending, startTransition] = useTransition();
  const [failed, setFailed] = useState(false);
  const submittingRef = useRef(false);

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submittingRef.current || pending) return;
    submittingRef.current = true;
    setFailed(false);
    startTransition(async () => {
      markLocalSignOutInProgress();
      try {
        await signOutAction();
        broadcastSessionInvalidated();
      } catch (error) {
        if (isNextRedirectError(error)) {
          broadcastSessionInvalidated();
          throw error;
        }
        clearLocalSignOutInProgress("failed");
        setFailed(true);
      } finally {
        submittingRef.current = false;
      }
    });
  };

  return (
    <>
      <form onSubmit={handleSubmit}>
        <button
          type="submit"
          disabled={pending}
          className={className ?? "btn-secondary btn-sm w-full"}
        >
          {label}
        </button>
      </form>
      {failed && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => setFailed(false)}
        >
          {errorRecovery("network")}
        </StatusToast>
      )}
    </>
  );
}
