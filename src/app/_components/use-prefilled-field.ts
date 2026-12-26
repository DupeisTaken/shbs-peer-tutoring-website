"use client";

import { useCallback, useState, type SetStateAction } from "react";

/**
 * Controlled string field that adopts an async prefill value once (e.g. from a
 * signed-in account query) as long as the user has not already entered or
 * restored a draft value. Once edited or prefilled, subsequent background
 * refetches never overwrite the local draft.
 */
export function usePrefilledField(
  initialValue: string,
  prefillValue: string | null | undefined,
): [string, (next: SetStateAction<string>) => void] {
  const [value, setRawValue] = useState(initialValue);
  const [touched, setTouched] = useState(Boolean(initialValue));

  if (prefillValue && !touched && !value) {
    setRawValue(prefillValue);
    setTouched(true);
  }

  const setValue = useCallback((next: SetStateAction<string>) => {
    setTouched(true);
    setRawValue(next);
  }, []);

  return [value, setValue];
}
