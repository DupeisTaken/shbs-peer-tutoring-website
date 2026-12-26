/**
 * Shared client/server wire error constants and exact-match localization adapters.
 * Kept independent of server-only code while preserving both `ACCOUNT_ERROR_CATALOG`
 * and `messages/*.json` localization systems.
 */

function matchExactWireMessage<K extends string>(
  message: string | undefined,
  expected: string,
  key: K,
  translate: (key: K) => string,
): string | undefined {
  return message === expected ? translate(key) : undefined;
}

/** Shared wire text; keep this display adapter independent of server-only code. */
export const STALE_RECORD_MESSAGE =
  "This changed since you loaded it — refresh and try again.";

/** Translate only this complete instruction during render. It is shared across
 * operations, so guidance stays generic and unmatched messages retain their fallback. */
export function localizedStaleRecordError(
  message: string | undefined,
  translate: (key: "staleRecord") => string,
): string | undefined {
  return matchExactWireMessage(
    message,
    STALE_RECORD_MESSAGE,
    "staleRecord",
    translate,
  );
}

/** Match only this known refusal without importing server code or snapshot schemas. */
export const PUBLISHED_SESSION_DECLINE_MESSAGE =
  "Cannot decline a signup with published dated-session records. Review its participation controls instead.";

/** Both display owners share the exact match; undefined preserves their own fallbacks. */
export function localizedLegacySignupDeclineError(
  message: string | undefined,
  translate: (key: "publishedSessionRecords") => string,
): string | undefined {
  return matchExactWireMessage(
    message,
    PUBLISHED_SESSION_DECLINE_MESSAGE,
    "publishedSessionRecords",
    translate,
  );
}

export const PATROL_CHANGED_MESSAGE =
  "Patrol changed. Reload before correcting it.";

/** Both display owners translate this exact refusal during render, retaining the wire text
 * in state so a language change updates existing feedback. Other errors keep their fallback. */
export function localizedPatrolCorrectionError(
  message: string | undefined,
  translate: (key: "patrolChanged") => string,
): string | undefined {
  return matchExactWireMessage(
    message,
    PATROL_CHANGED_MESSAGE,
    "patrolChanged",
    translate,
  );
}

/** Stable domain code shared by inline recovery and global mutation feedback. */
export const TRANSLATION_PAGE_MISSING = "TRANSLATION_PAGE_MISSING";

/** Shared wording identifies this domain refusal without coupling client UI to
 * the server-only promotion helper. Other failures keep their own recovery. */
export const TUTOR_ACCESS_REVOKED_PROMOTION_MESSAGE =
  "Tutoring access was revoked. Ask Head to restore tutoring access before approving this application.";
