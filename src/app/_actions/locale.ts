"use server";

import { cookies } from "next/headers";

import { resolveActiveLocale } from "~/i18n/config";
import { listLanguages } from "~/server/i18n/languages";

/** Persist the chosen UI locale in the `NEXT_LOCALE` cookie (read by src/i18n/request.ts). */
export async function setLocale(locale: string): Promise<void> {
  // Validate on the server so stale clients cannot persist a hidden, unknown, or Intl-invalid language.
  const languages = await listLanguages();
  const value = resolveActiveLocale(
    locale,
    new Set(languages.map((language) => language.code)),
  );
  const store = await cookies();
  store.set("NEXT_LOCALE", value, {
    path: "/",
    maxAge: 60 * 60 * 24 * 365,
    sameSite: "lax",
  });
}
