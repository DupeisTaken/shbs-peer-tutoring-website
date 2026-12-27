import { isEffectiveTuteeExcuse, type TuteeExcuseStatus } from "./tutee-excuse";

/** RFC 5545 §3.3.8 / §3.8.7.4 SEQUENCE is a non-negative 32-bit signed integer. */
export const MAX_ICS_SEQUENCE = 2_147_483_647;

/** Calendar serialization has no database or private roster dependency. Audience-specific
 * stable IDs come from committed plans, never a mutable date, title or group label. */
export interface SessionCalendarEvent {
  uid: string;
  revision: number;
  startsAt: Date;
  endsAt: Date;
  updatedAt: Date;
  cancelled: boolean;
  location?: string | null;
}

/** Combine monotonic source versions (cohort/participant, scheduled refresh, and
 * retained tutee-excuse rows) into a bounded RFC 5545 32-bit signed SEQUENCE. */
export function computeSessionCalendarRevision(parts: {
  baseVersion: number;
  refreshVersion?: number;
  excuseVersions?: readonly number[];
}): number {
  let total =
    (Number.isFinite(parts.baseVersion)
      ? Math.max(0, Math.floor(parts.baseVersion))
      : 0) +
    (Number.isFinite(parts.refreshVersion ?? 0)
      ? Math.max(0, Math.floor(parts.refreshVersion ?? 0))
      : 0);
  for (const version of parts.excuseVersions ?? []) {
    if (Number.isFinite(version) && version > 0) {
      total += Math.floor(version);
    }
  }
  return Math.min(MAX_ICS_SEQUENCE, total);
}

/** True when any candidate tutee ID (original or execution-transferred) for a
 * participant has an effective (EXCUSED or APPROVED) excuse on the cohort. */
export function isParticipantEffectivelyExcused(
  participantTuteeIds: readonly string[],
  cohortExcuses: readonly { tuteeId: string; status: TuteeExcuseStatus }[],
): boolean {
  if (participantTuteeIds.length === 0 || cohortExcuses.length === 0) {
    return false;
  }
  const idSet = new Set(participantTuteeIds);
  return cohortExcuses.some(
    (excuse) =>
      idSet.has(excuse.tuteeId) && isEffectiveTuteeExcuse(excuse.status),
  );
}

/** True when a cohort has at least one scheduled participant and every scheduled
 * participant has an effective excuse (matching original or execution-transferred IDs). */
export function areAllScheduledCohortParticipantsExcused(
  scheduledParticipants: readonly { tuteeIds: readonly string[] }[],
  cohortExcuses: readonly { tuteeId: string; status: TuteeExcuseStatus }[],
): boolean {
  if (scheduledParticipants.length === 0) return false;
  return scheduledParticipants.every((participant) =>
    isParticipantEffectivelyExcused(participant.tuteeIds, cohortExcuses),
  );
}

function calendarText(value: string): string {
  return value
    // Strip RFC 5545 §3.3.11 disallowed control characters (preserving HTAB, LF, CR).
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

function instant(value: Date): string {
  if (!Number.isFinite(value.getTime())) throw new Error("Invalid calendar instant.");
  return value.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/** RFC 5545 folds at 75 octets, not 75 JS characters. Never split a UTF-8 code point. */
function foldLine(value: string): string {
  // Most properties already fit; retain the code-point folding path for long lines.
  if (Buffer.byteLength(value, "utf8") <= 75) return value;
  const lines: string[] = [];
  let line = "";
  let bytes = 0;
  for (const character of value) {
    const length = Buffer.byteLength(character, "utf8");
    if (bytes + length > 75) {
      lines.push(line);
      line = " ";
      bytes = 1;
    }
    line += character;
    bytes += length;
  }
  lines.push(line);
  return lines.join("\r\n");
}

/** A subscription publishes confirmed state, not iTIP invitations or response actions.
 * Cancelled components remain as tombstones with their original identity and newer sequence. */
export function renderSessionCalendar(events: readonly SessionCalendarEvent[]): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//SHBS Peer Tutoring//Private Session Schedule//EN",
    "CALSCALE:GREGORIAN",
    "X-WR-CALNAME:Tutoring sessions / 辅导课",
  ];
  const identities = new Set<string>();
  for (const event of events) {
    const uid = calendarText(event.uid);
    if (
      !uid ||
      identities.has(uid) ||
      !Number.isSafeInteger(event.revision) ||
      event.revision < 0 ||
      event.revision > MAX_ICS_SEQUENCE ||
      event.endsAt.getTime() <= event.startsAt.getTime()
    ) {
      throw new Error("Invalid calendar event identity or revision.");
    }
    identities.add(uid);
    lines.push(
      "BEGIN:VEVENT",
      `UID:${uid}`,
      `SEQUENCE:${event.revision}`,
      `DTSTAMP:${instant(event.updatedAt)}`,
      `LAST-MODIFIED:${instant(event.updatedAt)}`,
      `DTSTART:${instant(event.startsAt)}`,
      `DTEND:${instant(event.endsAt)}`,
      `STATUS:${event.cancelled ? "CANCELLED" : "CONFIRMED"}`,
      "CLASS:PRIVATE",
      "SUMMARY:Tutoring session / 辅导课",
      "DESCRIPTION:Check the tutoring portal for the current schedule. / 请在辅导平台查看最新安排。",
      ...(event.location ? [`LOCATION:${calendarText(event.location)}`] : []),
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(foldLine).join("\r\n")}\r\n`;
}
