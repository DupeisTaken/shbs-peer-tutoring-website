import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import {
  DEFAULT_PROGRAM_TIMING_SETTINGS,
  type VersionedProgramTimingSettings,
} from "~/lib/program-timing";
import type { DomainDb } from "~/server/transactions";

const TIMING_SELECT = {
  tuteeSessionExcuseCutoffHours: true,
  meetingExcuseCutoffMinutes: true,
  sessionResponseWindowHours: true,
  cardAppealWindowSchoolDays: true,
  subjectDropCooldownDays: true,
  optOutCooldownDays: true,
  signupVerificationWindowDays: true,
  tuteeConsecutiveExcuseAlertThreshold: true,
  timingIntervalsVersion: true,
} as const;

/**
 * Single-query reader for agenda-level ProgramSettings fields (time zone + tutee excuse cutoff).
 * Safe for the recovery CLI graph.
 */
export async function getProgramAgendaSettings(db: DomainDb): Promise<{
  timeZone: string;
  tuteeSessionExcuseCutoffHours: number;
}> {
  if (typeof db.programSettings?.findUnique !== "function") {
    return {
      timeZone: DEFAULT_TIME_ZONE,
      tuteeSessionExcuseCutoffHours:
        DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffHours,
    };
  }
  const row = await db.programSettings.findUnique({
    where: { id: "program" },
    select: {
      timeZone: true,
      tuteeSessionExcuseCutoffHours: true,
    },
  });
  return {
    timeZone: row?.timeZone ?? DEFAULT_TIME_ZONE,
    tuteeSessionExcuseCutoffHours:
      row?.tuteeSessionExcuseCutoffHours ??
      DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffHours,
  };
}

/**
 * Pure database-only reader for configurable operational deadlines and time intervals.
 * Safe for the recovery CLI graph (imports no Next.js env, auth, or audit web modules).
 */
export async function getProgramTimingSettings(
  db: DomainDb,
): Promise<VersionedProgramTimingSettings> {
  if (typeof db.programSettings?.findUnique !== "function") {
    return {
      ...DEFAULT_PROGRAM_TIMING_SETTINGS,
      version: 0,
    };
  }
  const row = await db.programSettings.findUnique({
    where: { id: "program" },
    select: TIMING_SELECT,
  });
  return {
    tuteeSessionExcuseCutoffHours:
      row?.tuteeSessionExcuseCutoffHours ??
      DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffHours,
    meetingExcuseCutoffMinutes:
      row?.meetingExcuseCutoffMinutes ??
      DEFAULT_PROGRAM_TIMING_SETTINGS.meetingExcuseCutoffMinutes,
    sessionResponseWindowHours:
      row?.sessionResponseWindowHours ??
      DEFAULT_PROGRAM_TIMING_SETTINGS.sessionResponseWindowHours,
    cardAppealWindowSchoolDays:
      row?.cardAppealWindowSchoolDays ??
      DEFAULT_PROGRAM_TIMING_SETTINGS.cardAppealWindowSchoolDays,
    subjectDropCooldownDays:
      row?.subjectDropCooldownDays ??
      DEFAULT_PROGRAM_TIMING_SETTINGS.subjectDropCooldownDays,
    optOutCooldownDays:
      row?.optOutCooldownDays ??
      DEFAULT_PROGRAM_TIMING_SETTINGS.optOutCooldownDays,
    signupVerificationWindowDays:
      row?.signupVerificationWindowDays ??
      DEFAULT_PROGRAM_TIMING_SETTINGS.signupVerificationWindowDays,
    tuteeConsecutiveExcuseAlertThreshold:
      row?.tuteeConsecutiveExcuseAlertThreshold ??
      DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeConsecutiveExcuseAlertThreshold,
    version: row?.timingIntervalsVersion ?? 0,
  };
}
