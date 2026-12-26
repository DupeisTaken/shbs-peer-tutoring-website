"use server";

import { AuthError, CredentialsSignin } from "next-auth";
import { cookies, headers } from "next/headers";
import { getTranslations } from "next-intl/server";

import { db } from "~/server/db";
import { signIn } from "~/server/auth";
import { trustedClientIp } from "~/server/auth/client-ip";
import {
  SIGNIN_IDENTIFIER_MAX_LENGTH,
  SIGNIN_MAX_PER_IDENTIFIER,
  SIGNIN_MAX_PER_IP,
  SIGNIN_WINDOW_MS,
  findSigninTwoFactorUser,
  verifySigninPassword,
} from "~/server/auth/credentials";
import { maskEmail } from "~/server/auth/mask";
import {
  HOST_PENDING_2FA_COOKIE,
  LEGACY_PENDING_2FA_COOKIE,
  PENDING_2FA_MAX_LIFETIME_MS,
  PENDING_2FA_MAX_RESENDS,
  parsePendingTwoFactorCookie,
  pendingTwoFactorCookieName,
  pendingTwoFactorCookieOptions,
  readPendingTwoFactorFromCookies,
  serializePendingTwoFactorCookie,
} from "~/server/auth/pending-two-factor";
import {
  issueLoginCode,
  LoginTwoFactorExpiredError,
} from "~/server/auth/two-factor";
import { isEmailDeliveryAvailable } from "~/server/email/sender";
import { getFeatures } from "~/server/program/features";
import { peekRateLimit, rateLimit } from "~/server/rate-limit";
import { withInFlightRequest } from "~/server/shutdown";
import { returnDestination } from "~/lib/return-destination";

const TWO_FACTOR_SEND_COOLDOWN_MS = 30_000;
const TWO_FACTOR_SEND_USER_MAX = 6;
const TWO_FACTOR_SEND_IP_MAX = 30;
const TWO_FACTOR_SEND_WINDOW_MS = 15 * 60_000;
const SIGNIN_LOOKUP_GLOBAL_MAX = 3_000;

function twoFactorCooldownKey(userId: string): string {
  return `signin-2fa-send:cooldown:user:${userId}`;
}

function twoFactorUserBudgetKey(userId: string): string {
  return `signin-2fa-send:user:${userId}`;
}

function twoFactorIpBudgetKey(ip: string): string {
  return `signin-2fa-send:ip:${ip}`;
}

function checkTwoFactorSendAllowance(userId: string, ip: string) {
  const ipLimit = rateLimit(twoFactorIpBudgetKey(ip), {
    max: TWO_FACTOR_SEND_IP_MAX,
    windowMs: TWO_FACTOR_SEND_WINDOW_MS,
  });
  if (!ipLimit.ok) {
    return { ok: false as const, reason: "budget" as const, retryAfterMs: ipLimit.retryAfterMs };
  }
  const userBudget = peekRateLimit(twoFactorUserBudgetKey(userId), {
    max: TWO_FACTOR_SEND_USER_MAX,
    windowMs: TWO_FACTOR_SEND_WINDOW_MS,
  });
  if (!userBudget.ok) {
    return { ok: false as const, reason: "budget" as const, retryAfterMs: userBudget.retryAfterMs };
  }
  const cooldown = peekRateLimit(twoFactorCooldownKey(userId), {
    max: 1,
    windowMs: TWO_FACTOR_SEND_COOLDOWN_MS,
  });
  if (!cooldown.ok) {
    return { ok: false as const, reason: "cooldown" as const, retryAfterMs: cooldown.retryAfterMs };
  }
  return { ok: true as const };
}

/** Charge shared per-user cooldown and send budget ONLY after mail delivery succeeds so failed deliveries can recover immediately. */
function recordTwoFactorSendSuccess(userId: string): void {
  rateLimit(twoFactorCooldownKey(userId), {
    max: 1,
    windowMs: TWO_FACTOR_SEND_COOLDOWN_MS,
  });
  rateLimit(twoFactorUserBudgetKey(userId), {
    max: TWO_FACTOR_SEND_USER_MAX,
    windowMs: TWO_FACTOR_SEND_WINDOW_MS,
  });
}

export type SignInState =
  | { step: "password"; error?: string }
  | {
      step: "code";
      email: string;
      error?: string;
      notice?: string;
      resendsRemaining?: number;
      resendCooldownSeconds?: number;
      resendToken?: number;
    };

async function clientIp(): Promise<string> {
  return trustedClientIp(await headers());
}

async function clearPendingTwoFactorCookie(): Promise<void> {
  const cookieStore = await cookies();
  const clearOptions = pendingTwoFactorCookieOptions(0);
  const activeName = pendingTwoFactorCookieName();
  cookieStore.set(activeName, "", clearOptions);
  if (
    activeName === HOST_PENDING_2FA_COOKIE &&
    cookieStore.get(LEGACY_PENDING_2FA_COOKIE)
  ) {
    cookieStore.set(LEGACY_PENDING_2FA_COOKIE, "", clearOptions);
  }
}

/**
 * Server action behind the sign-in form. On success `signIn` throws a redirect (to
 * `redirectTo`) which must propagate; on bad credentials it throws an `AuthError`, which
 * we translate into a generic message (never leaking whether the email or password was wrong).
 * When `authorize` rate-limits the attempt it throws a CredentialsSignin with code
 * `rate_limited`, which we surface as a distinct "too many attempts" message.
 */
export async function signInAction(
  prevState: SignInState,
  formData: FormData,
): Promise<SignInState> {
  return withInFlightRequest(() => runSignInAction(prevState, formData));
}

async function runSignInAction(
  prevState: SignInState,
  formData: FormData,
): Promise<SignInState> {
  // Load auth translations lazily so successful logins skip i18n message resolution on POST.
  let cachedT: Awaited<ReturnType<typeof getTranslations<"auth">>> | undefined;
  const authError = async (
    key: Parameters<Awaited<ReturnType<typeof getTranslations<"auth">>>>[0],
  ) => {
    cachedT ??= await getTranslations("auth");
    return cachedT(key);
  };
  const step = formData.get("step");
  // Hidden fields are untrusted: validate again at the server-action boundary.
  const redirectTo = returnDestination(formData.get("callbackUrl"));

  if (step === "resend") {
    const cookieStore = await cookies();
    const pending = parsePendingTwoFactorCookie(
      readPendingTwoFactorFromCookies(cookieStore),
    );
    if (!pending) {
      await clearPendingTwoFactorCookie();
      return {
        step: "password",
        error: await authError("twoFactor.expired"),
      };
    }

    const prevEmail = prevState.step === "code" ? prevState.email : "";
    const resendsRemaining = Math.max(
      0,
      PENDING_2FA_MAX_RESENDS - pending.resendCount,
    );
    if (pending.resendCount >= PENDING_2FA_MAX_RESENDS) {
      return {
        step: "code",
        email: prevEmail,
        error: await authError("twoFactor.resendLimitReached"),
        resendsRemaining: 0,
      };
    }

    const ip = await clientIp();
    const features = await getFeatures(db);
    if (!features.EMAIL_2FA) {
      await clearPendingTwoFactorCookie();
      return {
        step: "password",
        error: await authError("twoFactor.unavailable"),
      };
    }
    if (!isEmailDeliveryAvailable("SECURITY")) {
      return {
        step: "code",
        email: prevEmail,
        error: await authError("twoFactor.unavailable"),
        resendsRemaining,
      };
    }

    const allowance = checkTwoFactorSendAllowance(pending.userId, ip);
    if (!allowance.ok) {
      if (allowance.reason === "cooldown") {
        return {
          step: "code",
          email: prevEmail,
          error: await authError("twoFactor.resendCooldownError"),
          resendsRemaining,
          resendCooldownSeconds: Math.max(
            1,
            Math.ceil(allowance.retryAfterMs / 1000),
          ),
          resendToken: Date.now(),
        };
      }
      return {
        step: "code",
        email: prevEmail,
        error: await authError("tooManyAttempts"),
        resendsRemaining,
      };
    }

    try {
      const { email, codeRowId, expiresAt } = await issueLoginCode(
        pending.userId,
        pending.sessionVersion,
        {
          expectedCodeRowId: pending.codeRowId,
          maxExpiresAt: new Date(
            pending.issuedAt + PENDING_2FA_MAX_LIFETIME_MS,
          ),
        },
      );
      recordTwoFactorSendSuccess(pending.userId);
      const nextResendCount = pending.resendCount + 1;
      const now = Date.now();
      const maxAgeSeconds = Math.max(
        1,
        Math.ceil((expiresAt.getTime() - now) / 1000),
      );
      cookieStore.set(
        pendingTwoFactorCookieName(),
        serializePendingTwoFactorCookie({
          userId: pending.userId,
          sessionVersion: pending.sessionVersion,
          codeRowId,
          expiresAt: expiresAt.getTime(),
          issuedAt: pending.issuedAt,
          resendCount: nextResendCount,
        }),
        pendingTwoFactorCookieOptions(maxAgeSeconds),
      );
      return {
        step: "code",
        email: maskEmail(email),
        notice: await authError("twoFactor.resent"),
        resendsRemaining: Math.max(
          0,
          PENDING_2FA_MAX_RESENDS - nextResendCount,
        ),
        resendCooldownSeconds: Math.ceil(TWO_FACTOR_SEND_COOLDOWN_MS / 1000),
        resendToken: now,
      };
    } catch (error) {
      await clearPendingTwoFactorCookie();
      if (error instanceof LoginTwoFactorExpiredError) {
        return {
          step: "password",
          error: await authError("twoFactor.expired"),
        };
      }
      return {
        step: "password",
        error: await authError("twoFactor.unavailable"),
      };
    }
  }

  if (step === "code") {
    const cookieStore = await cookies();
    const pending = parsePendingTwoFactorCookie(
      readPendingTwoFactorFromCookies(cookieStore),
    );
    if (!pending) {
      await clearPendingTwoFactorCookie();
      return {
        step: "password",
        error: await authError("twoFactor.expired"),
      };
    }

    const email = prevState.step === "code" ? prevState.email : "";
    const resendsRemaining = Math.max(
      0,
      PENDING_2FA_MAX_RESENDS - pending.resendCount,
    );
    try {
      await signIn("credentials", {
        intent: "login_2fa",
        code: formData.get("code"),
        redirectTo,
      });
      await clearPendingTwoFactorCookie();
    } catch (error) {
      if (error instanceof CredentialsSignin && error.code === "rate_limited") {
        return {
          step: "code",
          email,
          error: await authError("tooManyAttempts"),
          resendsRemaining,
        };
      }
      if (error instanceof AuthError) {
        return {
          step: "code",
          email,
          error: await authError("twoFactor.invalid"),
          resendsRemaining,
        };
      }
      // Clear the single-use pending 2FA cookie when Auth.js succeeds and triggers NEXT_REDIRECT.
      await clearPendingTwoFactorCookie();
      throw error; // re-throw the success redirect (NEXT_REDIRECT)
    }
    return prevState;
  }

  const identifierRaw = formData.get("identifier");
  const passwordRaw = formData.get("password");
  const identifier = typeof identifierRaw === "string" ? identifierRaw : "";
  const password = typeof passwordRaw === "string" ? passwordRaw : "";
  if (identifier.length > SIGNIN_IDENTIFIER_MAX_LENGTH) {
    return { step: "password", error: await authError("invalidCredentials") };
  }
  const normalizedIdentifier = identifier.trim().toLowerCase();
  const ip = await clientIp();
  // Short-circuit already-throttled callers/identifiers BEFORE touching PostgreSQL
  // (`getFeatures` / `findSigninTwoFactorUser`), without double-charging `signin:*`.
  const preThrottleBlocked =
    !peekRateLimit(`signin:ip:${ip}`, {
      max: SIGNIN_MAX_PER_IP,
      windowMs: SIGNIN_WINDOW_MS,
    }).ok ||
    (normalizedIdentifier.length > 0 &&
      !peekRateLimit(`signin:id:${normalizedIdentifier}`, {
        max: SIGNIN_MAX_PER_IDENTIFIER,
        windowMs: SIGNIN_WINDOW_MS,
      }).ok) ||
    !rateLimit(`signin:lookup:ip:${ip}`, {
      max: SIGNIN_MAX_PER_IP,
      windowMs: SIGNIN_WINDOW_MS,
    }).ok ||
    !rateLimit("signin:lookup:global", {
      max: SIGNIN_LOOKUP_GLOBAL_MAX,
      windowMs: SIGNIN_WINDOW_MS,
    }).ok;
  if (preThrottleBlocked) {
    return { step: "password", error: await authError("tooManyAttempts") };
  }

  const features = await getFeatures(db);
  if (features.EMAIL_2FA) {
    const candidate = await findSigninTwoFactorUser(identifier);
    if (candidate?.twoFactorEnabled) {
      const verified = await verifySigninPassword(
        identifier,
        password,
        ip,
      );
      if (!verified.ok) {
        return {
          step: "password",
          error: await authError(
            verified.reason === "rate_limited"
              ? "tooManyAttempts"
              : "invalidCredentials",
          ),
        };
      }
      if (!isEmailDeliveryAvailable("SECURITY")) {
        return {
          step: "password",
          error: await authError("twoFactor.unavailable"),
        };
      }
      const allowance = checkTwoFactorSendAllowance(verified.user.id, ip);
      if (!allowance.ok) {
        return {
          step: "password",
          error: await authError(
            allowance.reason === "cooldown"
              ? "twoFactor.resendCooldownError"
              : "tooManyAttempts",
          ),
        };
      }
      try {
        const now = Date.now();
        const { email, codeRowId, expiresAt } = await issueLoginCode(
          verified.user.id,
          verified.user.sessionVersion,
          {
            maxExpiresAt: new Date(now + PENDING_2FA_MAX_LIFETIME_MS),
          },
        );
        recordTwoFactorSendSuccess(verified.user.id);
        const maxAgeSeconds = Math.max(
          1,
          Math.ceil((expiresAt.getTime() - now) / 1000),
        );
        (await cookies()).set(
          pendingTwoFactorCookieName(),
          serializePendingTwoFactorCookie({
            userId: verified.user.id,
            sessionVersion: verified.user.sessionVersion,
            codeRowId,
            expiresAt: expiresAt.getTime(),
            issuedAt: now,
            resendCount: 0,
          }),
          pendingTwoFactorCookieOptions(maxAgeSeconds),
        );
        return {
          step: "code",
          email: maskEmail(email),
          resendsRemaining: PENDING_2FA_MAX_RESENDS,
        };
      } catch {
        return {
          step: "password",
          error: await authError("twoFactor.unavailable"),
        };
      }
    }
  }

  try {
    await signIn("credentials", {
      identifier,
      password,
      redirectTo,
    });
  } catch (error) {
    if (error instanceof CredentialsSignin && error.code === "rate_limited") {
      return { step: "password", error: await authError("tooManyAttempts") };
    }
    if (error instanceof AuthError) {
      return {
        step: "password",
        error: await authError("invalidCredentials"),
      };
    }
    throw error; // re-throw the success redirect (NEXT_REDIRECT)
  }
  return { step: "password" };
}
