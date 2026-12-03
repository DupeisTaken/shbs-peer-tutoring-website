"use server";

import { headers } from "next/headers";

import { trustedClientIp } from "~/server/auth/client-ip";
import { resetPassword } from "~/server/auth/password-reset";
import { rateLimit } from "~/server/rate-limit";
import { withInFlightRequest } from "~/server/shutdown";
import { newPasswordLengthError } from "~/lib/password-contract";

export type ResetErrorCode =
  | "invalid-link"
  | "mismatch"
  | "password-length"
  | "rate-limited";

export type ResetState =
  | { ok: true; username: string | null; email: string }
  | { ok?: false; error: string; code: ResetErrorCode }
  | undefined;

const PASSWORD_RESET_TOKEN_RE = /^[a-f0-9]{64}$/i;
const RESET_COMPLETE_WINDOW_MS = 15 * 60_000;
const RESET_COMPLETE_MAX_PER_IP = 20;
const RESET_COMPLETE_MAX_GLOBAL = 120;

/**
 * Server action behind the reset-password form. Validates the token + new password and,
 * on success, updates the password (the token is single-use). See password-reset.ts.
 */
export async function resetPasswordAction(
  _prevState: ResetState,
  formData: FormData,
): Promise<ResetState> {
  return withInFlightRequest(() => runResetPasswordAction(formData));
}

async function runResetPasswordAction(formData: FormData): Promise<ResetState> {
  const ip = trustedClientIp(await headers());
  const ipLimit = rateLimit(`pwreset:complete:ip:${ip}`, {
    max: RESET_COMPLETE_MAX_PER_IP,
    windowMs: RESET_COMPLETE_WINDOW_MS,
  });
  if (!ipLimit.ok) {
    return {
      error: "Too many attempts. Please wait a few minutes and try again.",
      code: "rate-limited",
    };
  }

  const tokenRaw = formData.get("token");
  const passwordRaw = formData.get("password");
  const confirmRaw = formData.get("confirm");
  const token = typeof tokenRaw === "string" ? tokenRaw.trim() : "";
  const password = typeof passwordRaw === "string" ? passwordRaw : "";
  const confirm = typeof confirmRaw === "string" ? confirmRaw : "";

  if (!PASSWORD_RESET_TOKEN_RE.test(token)) {
    return {
      error: "This reset link is invalid or has expired.",
      code: "invalid-link",
    };
  }
  const passwordError = newPasswordLengthError(password);
  if (passwordError) return { error: passwordError, code: "password-length" };
  if (password !== confirm) {
    return { error: "Passwords don't match.", code: "mismatch" };
  }

  const globalLimit = rateLimit("pwreset:complete:global", {
    max: RESET_COMPLETE_MAX_GLOBAL,
    windowMs: RESET_COMPLETE_WINDOW_MS,
  });
  if (!globalLimit.ok) {
    return {
      error: "Too many attempts. Please wait a few minutes and try again.",
      code: "rate-limited",
    };
  }

  const result = await resetPassword(token, password);
  if (!result) {
    return {
      error: "This reset link is invalid or has expired.",
      code: "invalid-link",
    };
  }
  return { ok: true, username: result.username, email: result.email };
}
