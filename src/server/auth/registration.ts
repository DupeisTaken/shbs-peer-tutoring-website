/**
 * Self-registration via a mixed five-character authorization key (RegistrationCode).
 *
 * Admins/coordinators issue a single-use code (optionally bound to an email and/or an existing
 * roster Tutor, or generated when an application is accepted) and hand it to the intended person.
 * The registrant then, at /register: (1) enters the code, (2) verifies their email with a second
 * emailed four-digit code, and (3) sets their name / grade / password — which creates (or links) a
 * Tutor and a fully-verified login. This guarantees every account has a validated email and
 * self-set credentials.
 *
 * Security notes:
 *  - The registration code is stored in plaintext so admins can re-display it on the codes menu.
 *    It's a weak secret deliberately: single-use, a short (7-day) expiry, and per-IP + per-code
 *    rate limiting bound its value, so a DB-at-rest concern is limited to short-lived invites.
 *  - The separate emailed email-verification code IS stored hashed (HMAC keyed with AUTH_SECRET)
 *    since it's never re-displayed; see `setEmailVerification`/`confirmEmailCode`.
 *
 * Node runtime only (touches the database + Node crypto).
 *
 * Thin public facade re-exporting code lifecycle helpers (`./registration-codes`) and
 * redemption transactions (`./registration-redemption`).
 */
export {
  type EmailMatchedTutorBlockReason,
  emailMatchedTutorBlockReason,
  assertEmailMatchedTutorReusable,
  CODE_TTL_DAYS,
  EMAIL_CODE_TTL_MINUTES,
  MAX_CODE_ATTEMPTS,
  hashCode,
  freshEmailCode,
  registrationCompletionProof,
  type IssueCodeOptions,
  issueRegistrationCode,
  deliverRegistrationCodeEmail,
  assertCrewRegistrationSource,
  assertTutorRegistrationSource,
  type CodeError,
  resolveUsableCode,
  bumpCodeAttempt,
  codePrefill,
  type EmailVerificationSnapshot,
  setEmailVerification,
  confirmEmailCode,
} from "./registration-codes";

export {
  type CompleteRegistrationInput,
  lockManagementRegistrationTables,
  completeRegistration,
} from "./registration-redemption";
