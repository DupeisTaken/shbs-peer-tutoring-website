"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";

/** An optional reading pause for a local review, separate from server tickets and
 * membership cooldowns. Each dialog opening mounts its own monotonic deadline. */
export function useReviewDelay(delayMs = 0) {
  const descriptionId = useId();
  const duration = Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0;
  const [deadline] = useState(() => performance.now() + duration);
  const [remaining, setRemaining] = useState(() => Math.ceil(duration / 1_000));
  useEffect(() => {
    if (!duration) return;
    let timer: ReturnType<typeof setTimeout>;
    const sample = () => {
      clearTimeout(timer);
      const left = Math.max(0, deadline - performance.now());
      setRemaining(Math.ceil(left / 1_000));
      if (left > 0)
        timer = setTimeout(sample, Math.max(1, left % 1_000 || 1_000));
    };
    sample();
    window.addEventListener("focus", sample);
    document.addEventListener("visibilitychange", sample);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", sample);
      document.removeEventListener("visibilitychange", sample);
    };
  }, [deadline, duration]);
  return {
    remaining,
    descriptionId,
    // Admission reads elapsed time again instead of trusting a delayed callback.
    ready: () => performance.now() >= deadline,
  };
}

function ReviewCountdownStatus({
  remaining,
  initialRemaining,
  id,
}: {
  remaining: number;
  initialRemaining: number;
  id: string;
}) {
  const t = useTranslations("workflow");
  const announcement =
    remaining > 0
      ? t("wait", {
          seconds: initialRemaining > 0 ? initialRemaining : remaining,
        })
      : t("confirm");
  return (
    <p
      id={id}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="sr-only"
    >
      {announcement}
    </p>
  );
}

/** Accessible milestone announcement for a local review delay. Pair with
 * ReviewDelayLabel inside the confirm button so the visible countdown appears
 * directly on the button (matching TimedActionDialog and AssignmentConfirmation). */
export function ReviewCountdown({
  remaining,
  id,
}: {
  remaining: number;
  id: string;
}) {
  const [initialRemaining] = useState(() => remaining);
  if (remaining <= 0 && initialRemaining <= 0) return null;
  return (
    <ReviewCountdownStatus
      id={id}
      remaining={remaining}
      initialRemaining={initialRemaining}
    />
  );
}

function ReviewDelayTimer({ remaining }: { remaining: number }) {
  const t = useTranslations("workflow");
  return (
    <span role="timer" aria-live="off" className="tabular-nums">
      {t("wait", { seconds: remaining })}
    </span>
  );
}

/** Render the live countdown directly inside the confirm button while waiting,
 * matching TimedActionDialog and AssignmentConfirmation. */
export function ReviewDelayLabel({
  remaining,
  children,
}: {
  remaining: number;
  children: ReactNode;
}) {
  if (remaining > 0) return <ReviewDelayTimer remaining={remaining} />;
  return <>{children}</>;
}
