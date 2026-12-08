"use client";

import * as nextIntl from "next-intl";

const readLocale: () => string = (() => {
  try {
    return typeof nextIntl.useLocale === "function"
      ? nextIntl.useLocale
      : () => "en";
  } catch {
    return () => "en";
  }
})();

/** Reads the active next-intl locale, falling back to `"en"` in isolated unit tests without a locale provider/mock. */
export function useSafeLocale(): string {
  try {
    return readLocale();
  } catch {
    return "en";
  }
}
