import { TRPCError } from "@trpc/server";
import {
  DEFAULT_PROGRAM_TIMING_SETTINGS,
  setProgramTimingSettingsInputSchema,
  type SetProgramTimingSettingsInput,
  type VersionedProgramTimingSettings,
} from "~/lib/program-timing";
import { recordAudit } from "~/server/audit/log";
import { lockUsernameNamespace } from "~/server/auth/username";
import { assertNextRecruitmentActor } from "~/server/program/next-recruitment";
import { inTransaction, lockEntity, type DomainDb } from "~/server/transactions";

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

export async function saveProgramTimingSettings(
  db: DomainDb,
  rawInput: SetProgramTimingSettingsInput,
  actor: { id: string; name?: string | null },
): Promise<VersionedProgramTimingSettings> {
  const input = setProgramTimingSettingsInputSchema.parse(rawInput);
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "program:timing-settings");
    await assertNextRecruitmentActor(tx, actor.id, ["ADMIN", "HEAD"]);
    const current = await getProgramTimingSettings(tx);
    if (current.version !== input.expectedVersion) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Time interval settings changed. Reload and try again.",
      });
    }
    const nextValues = {
      tuteeSessionExcuseCutoffHours: input.tuteeSessionExcuseCutoffHours,
      meetingExcuseCutoffMinutes: input.meetingExcuseCutoffMinutes,
      sessionResponseWindowHours: input.sessionResponseWindowHours,
      cardAppealWindowSchoolDays: input.cardAppealWindowSchoolDays,
      subjectDropCooldownDays: input.subjectDropCooldownDays,
      optOutCooldownDays: input.optOutCooldownDays,
      signupVerificationWindowDays: input.signupVerificationWindowDays,
      tuteeConsecutiveExcuseAlertThreshold:
        input.tuteeConsecutiveExcuseAlertThreshold,
    };
    const nextVersion = current.version + 1;
    await tx.programSettings.upsert({
      where: { id: "program" },
      create: {
        id: "program",
        ...nextValues,
        timingIntervalsVersion: nextVersion,
      },
      update: {
        ...nextValues,
        timingIntervalsVersion: nextVersion,
      },
    });
    await recordAudit(
      {
        userId: actor.id,
        userName: actor.name ?? null,
        action: "Updated operational deadlines and time intervals",
        entity: "ProgramSettings",
        entityId: "program",
        operation: "program.setTimingSettings",
        before: {
          tuteeSessionExcuseCutoffHours: current.tuteeSessionExcuseCutoffHours,
          meetingExcuseCutoffMinutes: current.meetingExcuseCutoffMinutes,
          sessionResponseWindowHours: current.sessionResponseWindowHours,
          cardAppealWindowSchoolDays: current.cardAppealWindowSchoolDays,
          subjectDropCooldownDays: current.subjectDropCooldownDays,
          optOutCooldownDays: current.optOutCooldownDays,
          signupVerificationWindowDays: current.signupVerificationWindowDays,
          tuteeConsecutiveExcuseAlertThreshold:
            current.tuteeConsecutiveExcuseAlertThreshold,
        },
        after: nextValues,
      },
      tx,
    );
    return {
      ...nextValues,
      version: nextVersion,
    };
  });
}
