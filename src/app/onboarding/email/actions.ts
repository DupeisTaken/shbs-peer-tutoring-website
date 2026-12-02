"use server";

import { redirect } from "next/navigation";
import { auth } from "~/server/auth";
import { db } from "~/server/db";
import * as passwordReset from "~/server/auth/password-reset";
import { isEmailDeliveryAvailable } from "~/server/email/sender";
import { rateLimit } from "~/server/rate-limit";
import { withInFlightRequest } from "~/server/shutdown";

export type OnboardingState =
  | { sent: true }
  | { sent: false; reason?: "rate_limited"; retryAfterSeconds?: number };

/** Legacy accounts finish setup through the existing single-use mailbox-proof flow.
 * Never accept posted email, password or 2FA fields as proof of ownership. In particular,
 * this action cannot overwrite credentials after another browser has recovered the account. */
export async function completeOnboardingAction(
  _prevState: OnboardingState | undefined,
  _formData: FormData,
): Promise<OnboardingState> {
  return withInFlightRequest(runCompleteOnboardingAction);
}

async function runCompleteOnboardingAction(): Promise<OnboardingState> {
  const session = await auth();
  if (!session?.user) redirect("/signin");
  const user = await db.user.findUnique({
    where: { id: session.user.id },
    select: {
      email: true,
      emailVerifiedAt: true,
      mustChangePassword: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
      historyAccessRevision: true,
    },
  });
  if (
    !user ||
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    user.historyAccessRevision !== (session.historyAccessRevision ?? 0)
  )
    redirect("/signin");
  if (user.suspendedAt) redirect("/suspended");
  if (
    (user.emailVerifiedAt && !user.mustChangePassword) ||
    !isEmailDeliveryAvailable("SECURITY")
  )
    return { sent: false };

  // Isolate authenticated onboarding quotas from unauthenticated recovery traffic
  // and prevent repeated clicks from flooding the mailbox.
  const cooldown = rateLimit(`onboarding:${session.user.id}`, {
    max: 1,
    windowMs: 60_000,
  });
  if (!cooldown.ok) {
    return {
      sent: false,
      reason: "rate_limited",
      retryAfterSeconds: Math.max(1, Math.ceil(cooldown.retryAfterMs / 1000)),
    };
  }
  const hourlyLimit = rateLimit(`onboarding:hourly:${session.user.id}`, {
    max: 3,
    windowMs: 60 * 60_000,
  });
  if (!hourlyLimit.ok) {
    return {
      sent: false,
      reason: "rate_limited",
      retryAfterSeconds: Math.max(1, Math.ceil(hourlyLimit.retryAfterMs / 1000)),
    };
  }

  try {
    if (
      Object.prototype.hasOwnProperty.call(
        passwordReset,
        "issueOnboardingSetup",
      ) &&
      typeof passwordReset.issueOnboardingSetup === "function"
    ) {
      const receipt = await passwordReset.issueOnboardingSetup(session.user.id);
      return { sent: receipt.emailed };
    }
    await passwordReset.issuePasswordReset(user.email, { mode: "setup" });
    return { sent: true };
  } catch {
    return { sent: false };
  }
}
