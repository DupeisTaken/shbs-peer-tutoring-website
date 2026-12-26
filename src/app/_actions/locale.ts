"use server";

import { cookies, headers } from "next/headers";

import { resolveActiveLocale } from "~/i18n/config";
import { trustedClientIp } from "~/server/auth/client-ip";
import { listLanguages } from "~/server/i18n/languages";
import { rateLimit } from "~/server/rate-limit";
import { withInFlightRequest } from "~/server/shutdown";

const LOCALE_ACTION_WINDOW_MS = 60_000;
const LOCALE_ACTION_MAX_PER_IP = 120;
const LOCALE_ACTION_MAX_GLOBAL = 600;

/** Persist the chosen UI locale in the `NEXT_LOCALE` cookie (read by src/i18n/request.ts). */
export async function setLocale(locale: string): Promise<void> {
  return withInFlightRequest(async () => {
    const ip = trustedClientIp(await headers());
    if (
      !rateLimit(`locale-action:ip:${ip}`, {
        max: LOCALE_ACTION_MAX_PER_IP,
        windowMs: LOCALE_ACTION_WINDOW_MS,
      }).ok ||
      !rateLimit("locale-action:global", {
        max: LOCALE_ACTION_MAX_GLOBAL,
        windowMs: LOCALE_ACTION_WINDOW_MS,
      }).ok
    ) {
      return;
    }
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
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
    });
  });
}
