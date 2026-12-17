import { z } from "zod";

/**
 * Configurable operational deadlines, cutoffs, and cooldown intervals.
 * Defaults preserve the program's established rules when unconfigured.
 */
export const DEFAULT_PROGRAM_TIMING_SETTINGS = {
  tuteeSessionExcuseCutoffDays: 1,
  tuteeSessionExcuseCutoffTimeEnabled: true,
  tuteeSessionExcuseCutoffMinutes: 22 * 60,
  meetingExcuseCutoffMinutes: 45,
  sessionResponseWindowHours: 24,
  cardAppealWindowSchoolDays: 5,
  subjectDropCooldownDays: 14,
  optOutCooldownDays: 7,
  signupVerificationWindowDays: 7,
  tuteeConsecutiveExcuseAlertThreshold: 4,
} as const;

export const PROGRAM_TIMING_BOUNDS = {
  tuteeSessionExcuseCutoffDays: { min: 0, max: 7 },
  tuteeSessionExcuseCutoffMinutes: { min: 0, max: 1439 },
  meetingExcuseCutoffMinutes: { min: 0, max: 1440 },
  sessionResponseWindowHours: { min: 1, max: 168 },
  cardAppealWindowSchoolDays: { min: 1, max: 30 },
  subjectDropCooldownDays: { min: 0, max: 90 },
  optOutCooldownDays: { min: 0, max: 90 },
  signupVerificationWindowDays: { min: 1, max: 30 },
  tuteeConsecutiveExcuseAlertThreshold: { min: 2, max: 20 },
} as const;

export type ProgramTimingSettings = {
  tuteeSessionExcuseCutoffDays: number;
  tuteeSessionExcuseCutoffTimeEnabled: boolean;
  tuteeSessionExcuseCutoffMinutes: number;
  meetingExcuseCutoffMinutes: number;
  sessionResponseWindowHours: number;
  cardAppealWindowSchoolDays: number;
  subjectDropCooldownDays: number;
  optOutCooldownDays: number;
  signupVerificationWindowDays: number;
  tuteeConsecutiveExcuseAlertThreshold: number;
};

export type VersionedProgramTimingSettings = ProgramTimingSettings & {
  version: number;
};

export const programTimingSettingsSchema = z
  .object({
    tuteeSessionExcuseCutoffDays: z
      .number()
      .int()
      .min(PROGRAM_TIMING_BOUNDS.tuteeSessionExcuseCutoffDays.min)
      .max(PROGRAM_TIMING_BOUNDS.tuteeSessionExcuseCutoffDays.max),
    tuteeSessionExcuseCutoffTimeEnabled: z.boolean(),
    tuteeSessionExcuseCutoffMinutes: z
      .number()
      .int()
      .min(PROGRAM_TIMING_BOUNDS.tuteeSessionExcuseCutoffMinutes.min)
      .max(PROGRAM_TIMING_BOUNDS.tuteeSessionExcuseCutoffMinutes.max),
    meetingExcuseCutoffMinutes: z
      .number()
      .int()
      .min(PROGRAM_TIMING_BOUNDS.meetingExcuseCutoffMinutes.min)
      .max(PROGRAM_TIMING_BOUNDS.meetingExcuseCutoffMinutes.max),
    sessionResponseWindowHours: z
      .number()
      .int()
      .min(PROGRAM_TIMING_BOUNDS.sessionResponseWindowHours.min)
      .max(PROGRAM_TIMING_BOUNDS.sessionResponseWindowHours.max),
    cardAppealWindowSchoolDays: z
      .number()
      .int()
      .min(PROGRAM_TIMING_BOUNDS.cardAppealWindowSchoolDays.min)
      .max(PROGRAM_TIMING_BOUNDS.cardAppealWindowSchoolDays.max),
    subjectDropCooldownDays: z
      .number()
      .int()
      .min(PROGRAM_TIMING_BOUNDS.subjectDropCooldownDays.min)
      .max(PROGRAM_TIMING_BOUNDS.subjectDropCooldownDays.max),
    optOutCooldownDays: z
      .number()
      .int()
      .min(PROGRAM_TIMING_BOUNDS.optOutCooldownDays.min)
      .max(PROGRAM_TIMING_BOUNDS.optOutCooldownDays.max),
    signupVerificationWindowDays: z
      .number()
      .int()
      .min(PROGRAM_TIMING_BOUNDS.signupVerificationWindowDays.min)
      .max(PROGRAM_TIMING_BOUNDS.signupVerificationWindowDays.max),
    tuteeConsecutiveExcuseAlertThreshold: z
      .number()
      .int()
      .min(PROGRAM_TIMING_BOUNDS.tuteeConsecutiveExcuseAlertThreshold.min)
      .max(PROGRAM_TIMING_BOUNDS.tuteeConsecutiveExcuseAlertThreshold.max),
  })
  .strict();

export const setProgramTimingSettingsInputSchema =
  programTimingSettingsSchema.extend({
    expectedVersion: z.number().int().nonnegative(),
  });

export type SetProgramTimingSettingsInput = z.infer<
  typeof setProgramTimingSettingsInputSchema
>;

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Parse a 24-hour "HH:MM" wall-clock time string into minutes from midnight (0..1439). */
export function parseCutoffTimeInput(value: string): number | null {
  const match = HHMM_RE.exec(value.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function meetingExcuseCutoffMs(
  cutoffMinutes: number = DEFAULT_PROGRAM_TIMING_SETTINGS.meetingExcuseCutoffMinutes,
): number {
  return cutoffMinutes * 60_000;
}

export function sessionResponseWindowMs(
  windowHours: number = DEFAULT_PROGRAM_TIMING_SETTINGS.sessionResponseWindowHours,
): number {
  return windowHours * HOUR_MS;
}

export function signupVerificationWindowMs(
  windowDays: number = DEFAULT_PROGRAM_TIMING_SETTINGS.signupVerificationWindowDays,
): number {
  return windowDays * DAY_MS;
}

export function optOutCooldownMs(
  cooldownDays: number = DEFAULT_PROGRAM_TIMING_SETTINGS.optOutCooldownDays,
): number {
  return cooldownDays * DAY_MS;
}
