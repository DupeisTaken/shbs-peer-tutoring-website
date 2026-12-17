import { z } from "zod";

/**
 * Configurable operational deadlines, cutoffs, and cooldown intervals.
 * Defaults preserve the program's established rules when unconfigured.
 */
export const DEFAULT_PROGRAM_TIMING_SETTINGS = {
  tuteeSessionExcuseCutoffHours: 24,
  meetingExcuseCutoffMinutes: 45,
  sessionResponseWindowHours: 24,
  cardAppealWindowSchoolDays: 5,
  subjectDropCooldownDays: 14,
  optOutCooldownDays: 7,
  signupVerificationWindowDays: 7,
  tuteeConsecutiveExcuseAlertThreshold: 4,
} as const;

export const PROGRAM_TIMING_BOUNDS = {
  tuteeSessionExcuseCutoffHours: { min: 0, max: 168 },
  meetingExcuseCutoffMinutes: { min: 0, max: 1440 },
  sessionResponseWindowHours: { min: 1, max: 168 },
  cardAppealWindowSchoolDays: { min: 1, max: 30 },
  subjectDropCooldownDays: { min: 0, max: 90 },
  optOutCooldownDays: { min: 0, max: 90 },
  signupVerificationWindowDays: { min: 1, max: 30 },
  tuteeConsecutiveExcuseAlertThreshold: { min: 2, max: 20 },
} as const;

export type ProgramTimingSettings = {
  tuteeSessionExcuseCutoffHours: number;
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
    tuteeSessionExcuseCutoffHours: z
      .number()
      .int()
      .min(PROGRAM_TIMING_BOUNDS.tuteeSessionExcuseCutoffHours.min)
      .max(PROGRAM_TIMING_BOUNDS.tuteeSessionExcuseCutoffHours.max),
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

export function tuteeSessionExcuseCutoffMs(
  cutoffHours: number = DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffHours,
): number {
  return cutoffHours * HOUR_MS;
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
