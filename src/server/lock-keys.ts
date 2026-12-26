/**
 * Shared cross-domain PostgreSQL advisory transaction lock keys (`lockEntity`).
 *
 * Keep this module pure and CLI-safe (no `server-only`, no DB/env imports) so both
 * server workflows and operational scripts share identical barrier names.
 *
 * Canonical partial order (strictly acquire higher tiers before lower tiers):
 *   1. Period lifecycle: `PROGRAM_PERIOD_LOCK` ("program:period")
 *   2. Identity namespace fence: `USERNAME_NAMESPACE_LOCK` ("identity:username-namespace")
 *   3. Settings / translation barriers (after namespace, before User rows):
 *      `EMAIL_NOTIFICATIONS_SETTING_LOCK`, `SECONDARY_EMAIL_BINDING_SETTING_LOCK`,
 *      `TRANSLATION_DESTINATIONS_LOCK`
 *   4. Account profiles & User rows:
 *      sorted `account-profile:<userId>` -> sorted `User` row locks
 *   5. Scheduling barriers (after User rows):
 *      `PLANNED_ROOM_SCHEDULE_LOCK` -> `SESSION_PLANNING_LOCK`
 */

export const PROGRAM_PERIOD_LOCK = "program:period" as const;

export const USERNAME_NAMESPACE_LOCK = "identity:username-namespace" as const;

export const EMAIL_NOTIFICATIONS_SETTING_LOCK =
  "email-notifications-setting" as const;
export const SECONDARY_EMAIL_BINDING_SETTING_LOCK =
  "secondary-email-binding-setting" as const;
export const TRANSLATION_DESTINATIONS_LOCK =
  "translation:destinations" as const;

export const PLANNED_ROOM_SCHEDULE_LOCK = "planned-room-schedule" as const;
export const SESSION_PLANNING_LOCK = "session-planning" as const;
