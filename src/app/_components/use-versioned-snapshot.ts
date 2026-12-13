"use client";

import { useState } from "react";

/**
 * Holds an atomic `{ version, value }` server baseline paired with an optional
 * local `draft`. Optimistic-concurrency fences can never advance ahead of the
 * displayed baseline: adopting a newer prop snapshot while clean always
 * replaces both `version` and `value` together and clears `draft`.
 */
export function useVersionedDraft<T>({
  incomingVersion,
  incomingValue,
  canAdopt,
  isDraftClean,
  onAdopted,
}: {
  incomingVersion: number;
  incomingValue: T;
  canAdopt: boolean;
  isDraftClean: (draft: T, baseline: T) => boolean;
  onAdopted?: () => void;
}) {
  const [baseline, setBaseline] = useState<{ version: number; value: T }>(
    () => ({
      version: incomingVersion,
      value: incomingValue,
    }),
  );
  const [draft, setDraft] = useState<T | null>(null);

  const isClean = draft === null || isDraftClean(draft, baseline.value);
  if (incomingVersion > baseline.version && isClean && canAdopt) {
    setBaseline({ version: incomingVersion, value: incomingValue });
    if (draft !== null) setDraft(null);
    onAdopted?.();
  }

  const adoptSnapshot = (version: number, value: T) => {
    setBaseline({ version, value });
    setDraft(null);
  };

  return {
    version: baseline.version,
    baseline: baseline.value,
    value: draft ?? baseline.value,
    draft,
    isClean,
    setDraft,
    adoptSnapshot,
  };
}
