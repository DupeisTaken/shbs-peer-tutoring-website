"use server";

import { headers } from "next/headers";

import { trustedClientIp } from "~/server/auth/client-ip";
import { issuePasswordReset } from "~/server/auth/password-reset";
import { rateLimit } from "~/server/rate-limit";
import { withInFlightRequest } from "~/server/shutdown";
import { isEmailDeliveryAvailable } from "~/server/email/sender";

export type ForgotPasswordState = { sent: boolean; unavailable?: boolean };

const MAX_IDENTIFIER_LENGTH = 320;

async function clientIp(): Promise<string> {
  return trustedClientIp(await headers());
}

/**
 * Server action behind the forgot-password form. Always returns the same success state
 * (whether or not an account matched) so the form can't be used to enumerate accounts.
 *
 * Throttled to stop abuse now that it sends real email: at most 40 requests per IP / 15 min
 * (sized for shared campus NAT), 3 per identifier / hour, and 100 globally / 15 min. Over the
 * limit we silently skip issuing (still returning the generic "sent" state) — no email is sent
 * and nothing about account existence is revealed.
 */
export async function forgotPasswordAction(
  _prevState: ForgotPasswordState | undefined,
  formData: FormData,
): Promise<ForgotPasswordState> {
  return withInFlightRequest(() => runForgotPasswordAction(formData));
}

async function runForgotPasswordAction(
  formData: FormData,
): Promise<ForgotPasswordState> {
  // This state is identical for every identifier, preserving the anti-enumeration guarantee.
  if (!isEmailDeliveryAvailable("SECURITY")) return { sent: false, unavailable: true };

  const raw = formData.get("identifier");
  const identifier = typeof raw === "string" ? raw : "";
  const id = identifier.trim().toLowerCase();
  if (!id || identifier.length > MAX_IDENTIFIER_LENGTH) return { sent: true };

  const ip = await clientIp();
  const ipOk = rateLimit(`pwreset:ip:${ip}`, { max: 40, windowMs: 15 * 60_000 }).ok;
  const idOk = ipOk
    ? rateLimit(`pwreset:id:${id}`, { max: 3, windowMs: 60 * 60_000 }).ok
    : false;
  const globalOk = idOk
    ? rateLimit("pwreset:global", { max: 100, windowMs: 15 * 60_000 }).ok
    : false;

  if (ipOk && idOk && globalOk) {
    try {
      await issuePasswordReset(id);
    } catch {
      // A configured provider can still fail. Keep the same public receipt for
      // matched and unmatched accounts; the sender owns sanitized diagnostics.
      // Never log the identifier, token or caught provider/database exception here.
    }
  }
  return { sent: true };
}
