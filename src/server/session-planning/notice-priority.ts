/**
 * Priority tiers for `SessionNotice` delivery (`ORDER BY priority DESC, "createdAt", id`).
 * Higher numbers are claimed first so time-critical actionable consent requests
 * (whose 24-hour auto-accept clock cannot start until SMTP delivery and which face
 * hard `cutoffAt` deadlines) are never starved behind bulk publication notices.
 */
export const SESSION_NOTICE_PRIORITY = {
  /** Actionable consent proposals/counteroffers/cancellation requests awaiting reply. */
  ACTIONABLE: 200,
  /** Standard interactive updates, receipts, suggestions, and legacy default rows. */
  STANDARD: 100,
  /** Bulk informational schedule/cancellation/terminal notices. */
  INFORMATIONAL: 50,
} as const;

const ACTIONABLE_CONSENT_EVENTS = new Set([
  "proposed",
  "countered",
  "cancellation_proposed",
]);

const INFORMATIONAL_NOTICE_EVENTS = new Set([
  "schedule_updated",
  "cancelled",
  "expired",
  "stale",
]);

/**
 * Compute the explicit delivery priority for a `SessionNotice` event.
 *
 * - Actionable consent requests (`proposed`, `countered`, `cancellation_proposed`,
 *   or any notice explicitly marked `isActionable: true`) receive `ACTIONABLE` (200).
 * - Non-actionable copies of proposal events and interactive updates (`accepted`,
 *   `autoaccepted`, `response_accepted`, `response_autoaccepted`,
 *   `cancellation_rejected`, `split_requested`, `split`, `deadline_missed`,
 *   `suggestion`, or unknown events) receive `STANDARD` (100).
 * - Bulk informational notices (`schedule_updated`, `cancelled`, `expired`, `stale`)
 *   receive `INFORMATIONAL` (50).
 */
export function sessionNoticePriority(
  event: string,
  options?: { isActionable?: boolean },
): number {
  if (options?.isActionable === true) {
    return SESSION_NOTICE_PRIORITY.ACTIONABLE;
  }
  if (ACTIONABLE_CONSENT_EVENTS.has(event)) {
    return options?.isActionable === false
      ? SESSION_NOTICE_PRIORITY.STANDARD
      : SESSION_NOTICE_PRIORITY.ACTIONABLE;
  }
  if (INFORMATIONAL_NOTICE_EVENTS.has(event)) {
    return SESSION_NOTICE_PRIORITY.INFORMATIONAL;
  }
  return SESSION_NOTICE_PRIORITY.STANDARD;
}
