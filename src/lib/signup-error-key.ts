export type SignupErrorResolution =
  | {
      namespace: "accountInvitation";
      key:
        | "invalid"
        | "accountChanged"
        | "signInRequired"
        | "restricted"
        | "passwordRequired";
    }
  | {
      namespace: "signupProtection";
      key: "retry";
      params: { seconds: number };
    }
  | {
      namespace: "signupProtection";
      key: "mailFailed";
    }
  | {
      namespace: "public.crewSignup";
      key: "disabled" | "invalidCode";
    }
  | {
      namespace: "public.signedInSignup";
      key: "finishOnboarding";
    };

export type SignupErrorLike = {
  message: string;
  data?: { retryAfterSeconds?: number | null; code?: string | null } | null;
};

const INVITATION_ERROR_KEYS = {
  INVITATION_INVALID: "invalid",
  INVITATION_ACCOUNT_CHANGED: "accountChanged",
  INVITATION_SIGN_IN_REQUIRED: "signInRequired",
  INVITATION_PARTICIPATION_RESTRICTED: "restricted",
  INVITATION_PASSWORD_REQUIRED: "passwordRequired",
  // Retain compatibility with outstanding staff-key endpoints while presenting
  // the same translated failure at the shared invitation entry.
  "That registration code isn't valid.": "invalid",
  "This registration code has already been used.": "invalid",
  "This registration code has expired. Ask for a new one.": "invalid",
  "Too many attempts on this code. Ask for a new one.": "invalid",
  "This code is tied to a different email address.": "invalid",
} as const;

/**
 * Maps only stable known signup/invitation error codes (plus legacy staff-key
 * messages) to their translation namespace/key while preserving `SIGNUP_RETRY`
 * interpolation. Unknown messages return `null` so callers retain their fallback.
 */
export function resolveSignupErrorKey(
  error: SignupErrorLike,
): SignupErrorResolution | null {
  if (!error || typeof error.message !== "string") {
    return null;
  }
  if (Object.hasOwn(INVITATION_ERROR_KEYS, error.message)) {
    return {
      namespace: "accountInvitation",
      key: INVITATION_ERROR_KEYS[
        error.message as keyof typeof INVITATION_ERROR_KEYS
      ],
    };
  }
  if (error.message === "SIGNUP_RETRY") {
    const rawSeconds = error.data?.retryAfterSeconds;
    const seconds =
      typeof rawSeconds === "number" &&
      Number.isFinite(rawSeconds) &&
      rawSeconds > 0
        ? rawSeconds
        : 60;
    return {
      namespace: "signupProtection",
      key: "retry",
      params: { seconds },
    };
  }
  if (error.message === "SIGNUP_MAIL_FAILED") {
    return { namespace: "signupProtection", key: "mailFailed" };
  }
  if (error.message === "CREW_DISABLED") {
    return { namespace: "public.crewSignup", key: "disabled" };
  }
  if (error.message === "SIGNUP_CREW_INVALID") {
    return { namespace: "public.crewSignup", key: "invalidCode" };
  }
  if (error.message === "EMAIL_VERIFICATION_REQUIRED") {
    return { namespace: "public.signedInSignup", key: "finishOnboarding" };
  }
  return null;
}
