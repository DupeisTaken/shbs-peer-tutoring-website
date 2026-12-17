import { TRPCError } from "@trpc/server";
import {
  setProgramTimingSettingsInputSchema,
  type SetProgramTimingSettingsInput,
  type VersionedProgramTimingSettings,
} from "~/lib/program-timing";
import { recordAudit } from "~/server/audit/log";
import { lockUsernameNamespace } from "~/server/auth/username";
import { assertNextRecruitmentActor } from "~/server/program/next-recruitment";
import { inTransaction, lockEntity, type DomainDb } from "~/server/transactions";
import { getProgramTimingSettings } from "./timing-settings-reader";

export { getProgramTimingSettings };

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
      tuteeSessionExcuseCutoffDays: input.tuteeSessionExcuseCutoffDays,
      tuteeSessionExcuseCutoffTimeEnabled:
        input.tuteeSessionExcuseCutoffTimeEnabled,
      tuteeSessionExcuseCutoffMinutes: input.tuteeSessionExcuseCutoffMinutes,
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
          tuteeSessionExcuseCutoffDays: current.tuteeSessionExcuseCutoffDays,
          tuteeSessionExcuseCutoffTimeEnabled:
            current.tuteeSessionExcuseCutoffTimeEnabled,
          tuteeSessionExcuseCutoffMinutes:
            current.tuteeSessionExcuseCutoffMinutes,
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
